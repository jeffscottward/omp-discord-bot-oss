#!/usr/bin/env python3
"""Give disk space back without deleting a file: identical large files share one copy on btrfs (card rig-disk-headroom-1228b).

scripts/btrfs-root-balance.sh runs it as root on omarchy-rig, daily, before the balance. Install:
  sudo install -m 755 scripts/btrfs-dedupe.py /usr/local/bin/btrfs-root-dedupe.py

Why: three uv caches, the old checkouts and the CI runner homes each kept their own copy of the same Python and npm
packages (79 GiB of files on 2026-12-28).

Safety: the only change is the FIDEDUPERANGE ioctl. The kernel locks both ranges, compares every byte, and shares the
blocks only when they are equal. File content, times, owner and mode stay the same; a later write to one file does not
change the other (copy on write). Root reads folders here that users and CI jobs can write to, so a file is opened read-only, never
through a symlink in any part of its path, and only when it is still the regular file that the scan saw.
"""
import argparse
import collections
import errno
import fcntl
import hashlib
import os
import stat
import struct
import sys
import time

FIDEDUPERANGE = 0xC0189436
FS_IOC_FIEMAP = 0xC020660B
FIEMAP_EXTENT_LAST, FIEMAP_EXTENT_ENCODED = 0x1, 0x8
CHUNK = 16 << 20  # the kernel shortens a larger request
SAMPLE = 64 << 10
FIEMAP_BATCH = 512
UNSUPPORTED = (errno.EOPNOTSUPP, errno.ENOTTY)  # the file system cannot do it: stop. Other errors concern one file


def open_regular(path, inode=None):
    """Read-only descriptor of a regular file, else OSError. `path` is absolute. O_PATH opens nothing by itself, so a path
    that now leads to a device or a FIFO has no effect. `inode`: (device, inode number) that the file must still have."""
    *folders, name = path.strip("/").split("/")
    at = os.open("/", os.O_PATH | os.O_DIRECTORY | os.O_CLOEXEC)
    try:
        for flags, part in [*((os.O_DIRECTORY, f) for f in folders), (0, name)]:
            below = os.open(part, os.O_PATH | os.O_NOFOLLOW | os.O_CLOEXEC | flags, dir_fd=at)
            os.close(at)
            at = below
        st = os.fstat(at)
        if not stat.S_ISREG(st.st_mode) or inode not in (None, (st.st_dev, st.st_ino)):
            raise OSError(errno.ESTALE, "not the regular file of the scan", path)
        return os.open(f"/proc/self/fd/{at}", os.O_RDONLY | os.O_NONBLOCK | os.O_CLOEXEC)  # no wait for a file lease
    finally:
        os.close(at)


def merge_extents(extents):
    """Join neighbours that are one run on disk, because a dedupe in CHUNK steps splits the extents of the target.
    `extents`: (logical, physical, length, encoded). A compressed extent reports its start for each of its parts."""
    out = []
    for logical, physical, length, encoded in extents:
        if out:
            l0, p0, n0, e0 = out[-1]
            if e0 == encoded and l0 + n0 == logical and physical == (p0 if encoded else p0 + n0):
                out[-1] = (l0, p0, n0 + length, e0)
                continue
        out.append((logical, physical, length, encoded))
    return out


def extents_of(fd):
    """Where the file is on disk. Equal results for two files mean that they already share every block."""
    out, start = [], 0
    while True:
        buf = bytearray(struct.pack("=QQLLLL", start, 2**64 - 1 - start, 0, 0, FIEMAP_BATCH, 0) + b"\0" * 56 * FIEMAP_BATCH)
        fcntl.ioctl(fd, FS_IOC_FIEMAP, buf)
        n = struct.unpack_from("=L", buf, 20)[0]
        flags = FIEMAP_EXTENT_LAST
        for i in range(n):
            logical, physical, length, _, _, flags = struct.unpack_from("=QQQQQL", buf, 32 + 56 * i)
            out.append((logical, physical, length, bool(flags & FIEMAP_EXTENT_ENCODED)))
        if not n or flags & FIEMAP_EXTENT_LAST:
            return merge_extents(out)
        start = out[-1][0] + out[-1][2]


def shared_prefix(a, b):
    """Bytes from the start of two files that are already on the same blocks (from their extent lists)."""
    for (l0, p0, n0, e0), (l1, p1, n1, e1) in zip(a, b):
        if (l0, p0, e0) != (l1, p1, e1):
            return min(l0, l1)
        if n0 != n1:
            return l0 + min(n0, n1)
    both = min(len(a), len(b))
    if len(a) != len(b):
        return max(a, b, key=len)[both][0]  # up to the first extent that only one file has
    return a[-1][0] + a[-1][2] if a else 0


def dedupe_range(src, dst, offset, length):
    """Bytes of dst that now share the blocks of src; None when the content differs."""
    buf = bytearray(struct.pack("=QQHHL", offset, length, 1, 0, 0) + struct.pack("=qQQlL", dst, offset, 0, 0, 0))
    fcntl.ioctl(src, FIDEDUPERANGE, buf)
    _, _, done, status, _ = struct.unpack_from("=qQQlL", buf, 24)
    if status < 0:
        raise OSError(-status, os.strerror(-status))
    return None if status else done


def dedupe_file(src, dst, size, dedupe=dedupe_range, late=lambda: False, offset=0):
    """(end of the shared part, True when all of dst now shares src). A file that `late` cuts short continues in the
    next run. `offset`: the part before it is shared already."""
    while offset < size and not late():
        done = dedupe(src, dst, offset, min(CHUNK, size - offset))
        if not done:
            return offset, False
        offset += done
    return offset, offset >= size


def scan(roots, min_size, min_age_s, now):
    """{size: {(device, inode): (links, path)}}. Stays on the device of each root. Skips files that changed recently."""
    sizes = collections.defaultdict(dict)
    for root in roots:
        dev = os.stat(root).st_dev
        stack = [root]
        while stack:
            try:
                entries = list(os.scandir(stack.pop()))
            except OSError:  # gone, or not readable
                continue
            for e in entries:
                try:
                    st = e.stat(follow_symlinks=False)
                except OSError:
                    continue
                if st.st_dev != dev:
                    continue
                if stat.S_ISDIR(st.st_mode):
                    stack.append(e.path)
                elif (stat.S_ISREG(st.st_mode) and st.st_size >= min_size and st.st_blocks
                      and now - max(st.st_mtime, st.st_ctime) >= min_age_s):
                    sizes[st.st_size].setdefault((st.st_dev, st.st_ino), (st.st_nlink, e.path))
    return sizes


def sample_key(file, size):
    """Hash of the start, middle and end: a cheap filter. The kernel compares all bytes later."""
    fd = open_regular(*file)
    try:
        h = hashlib.blake2b(digest_size=16)
        for offset in (0, size // 2, max(0, size - SAMPLE)):
            h.update(os.pread(fd, SAMPLE, offset))
        return h.digest()
    finally:
        os.close(fd)


def run(roots, *, min_size, min_age_s, budget_s, dry_run, dedupe=dedupe_range, extents=extents_of, clock=time.monotonic):
    """Counters of the run. Largest files first, so that a time budget stops at the least useful work."""
    end = clock() + budget_s
    n = collections.Counter()

    def late():
        n["stopped"] = int(n["stopped"] or clock() > end)
        return n["stopped"]

    sizes = scan(roots, min_size, min_age_s, time.time())
    for size in sorted((s for s, files in sizes.items() if len(files) > 1), reverse=True):
        groups = collections.defaultdict(list)
        # Most hard links first: that file keeps its blocks and the others move to it.
        for inode, (_, path) in sorted(sizes[size].items(), key=lambda f: f[1], reverse=True):
            if late():
                return n
            try:
                groups[sample_key((path, inode), size)].append((path, inode))
            except OSError:
                n["errors"] += 1
        for files in groups.values():
            sources = []  # (file, extents): one file for each different content
            for file in files:
                if late():
                    return n
                try:
                    share_one(file, size, sources, n, dry_run, dedupe, extents, late)
                except OSError as e:
                    if e.errno in UNSUPPORTED:
                        raise
                    n["errors"] += 1
    return n


def share_one(file, size, sources, n, dry_run, dedupe, extents, late):
    dst = open_regular(*file)
    try:
        if os.fstat(dst).st_size != size:
            return
        mine = extents(dst)
        if any(mine == theirs for _, theirs in sources):
            n["shared_before"] += 1
            return
        if dry_run and sources:
            n["files"] += 1
            n["bytes"] += size
            return
        for source, theirs in sources:
            try:
                src = open_regular(*source)
            except OSError:  # gone since the scan
                continue
            try:
                start = shared_prefix(mine, theirs)
                done, whole = dedupe_file(src, dst, size, dedupe, late, start)
            except OSError as e:  # this pair cannot share, for example a file without checksums (chattr +C)
                if e.errno in UNSUPPORTED:
                    raise
                n["errors"] += 1
                continue
            finally:
                os.close(src)
            n["bytes"] += done - start
            if whole:
                n["files"] += 1
                return
            mine = extents(dst)  # its first part can now be on the blocks of this source
        sources.append((file, extents(dst)))
    finally:
        os.close(dst)


def free_gib(path):
    v = os.statvfs(path)
    return v.f_bavail * v.f_frsize / 2**30


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("roots", nargs="+", help="folders to search; a nested subvolume needs its own entry")
    ap.add_argument("--min-size-kib", type=int, default=1024)
    ap.add_argument("--min-age-min", type=float, default=30, help="skip files that changed in the last N minutes")
    ap.add_argument("--budget-s", type=float, default=1800, help="stop after this many seconds; the scan itself is not cut short")
    ap.add_argument("--dry-run", action="store_true", help="report only; the count includes files that only look equal")
    a = ap.parse_args(argv)
    roots = []
    for root in a.roots:
        if os.path.isdir(root):
            roots.append(os.path.realpath(root))
        else:
            print(f"WARNING: root skipped, no such folder: {root}", file=sys.stderr)
    if not roots:
        return 1
    before = free_gib(roots[0])
    try:
        n = run(roots, min_size=max(1, a.min_size_kib) << 10, min_age_s=a.min_age_min * 60, budget_s=a.budget_s, dry_run=a.dry_run)
    except OSError as e:
        print(f"ERROR: this file system cannot share blocks: {e}", file=sys.stderr)
        return 1
    print(f"{'DRY would share' if a.dry_run else 'shared'} {n['files']} files, {n['bytes'] / 2**30:.1f} GiB of content; "
          f"{n['shared_before']} shared before, {n['errors']} errors; free {before:.1f} -> {free_gib(roots[0]):.1f} GiB"
          + ("; time budget reached" if n["stopped"] else ""))
    return 0


if __name__ == "__main__":
    sys.exit(main())
