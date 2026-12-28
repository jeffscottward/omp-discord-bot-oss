"""Tests of scripts/btrfs-dedupe.py (card rig-disk-headroom-1228b). The ioctls are fakes: CI has no btrfs."""
import errno
import fcntl
import importlib.util
import os
import signal
import struct
import tempfile
import unittest
from unittest import mock

_spec = importlib.util.spec_from_file_location("btrfs_dedupe", os.path.join(os.path.dirname(os.path.abspath(__file__)), "btrfs-dedupe.py"))
dd = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(dd)

SIZE = 300 << 10


STEP = 100 << 10  # small steps, so that a test file has more than one


class FakeDisk:
    """`at` maps (inode, step) to the inode that holds the blocks of that step."""

    def __init__(self):
        self.at, self.calls = {}, 0

    def where(self, ino, offset):
        return self.at.get((ino, offset), ino)

    def extents(self, fd):
        ino, size = os.fstat(fd).st_ino, os.fstat(fd).st_size
        return dd.merge_extents([(o, self.where(ino, o) * 2**32 + o, min(STEP, size - o), False) for o in range(0, size, STEP)])

    def dedupe(self, src, dst, offset, length):
        self.calls += 1
        if os.pread(src, length, offset) != os.pread(dst, length, offset):
            return None
        s, d = os.fstat(src).st_ino, os.fstat(dst).st_ino
        self.at[(d, offset)] = self.where(s, offset)
        return length


class DedupeTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        step = mock.patch.object(dd, "CHUNK", STEP)
        step.start()
        self.addCleanup(step.stop)
        self.root, self.disk = os.path.realpath(tmp.name), FakeDisk()

    def file(self, name, data):
        path = os.path.join(self.root, name)
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "wb") as f:
            f.write(data)
        return path

    def run_dd(self, **kw):
        args = {"min_size": 1024, "min_age_s": -60, "budget_s": 60, "dry_run": False,
                "dedupe": self.disk.dedupe, "extents": self.disk.extents, **kw}
        return dd.run([self.root], **args)

    def test_equal_files_share_and_the_second_run_has_nothing_to_do(self):
        a, b = self.file("a", b"x" * SIZE), self.file("d/b", b"x" * SIZE)
        os.link(b, os.path.join(self.root, "b2"))
        n = self.run_dd()
        self.assertEqual((n["files"], n["bytes"]), (1, SIZE))
        # The file with more hard links keeps its blocks: moving it would touch more names for the same gain.
        self.assertEqual(self.disk.at, {(os.stat(a).st_ino, o): os.stat(b).st_ino for o in range(0, SIZE, STEP)})
        calls = self.disk.calls
        again = self.run_dd()
        self.assertEqual((again["files"], again["shared_before"], self.disk.calls), (0, 1, calls))

    def test_a_difference_outside_the_samples_is_not_counted_and_becomes_a_new_source(self):
        one = bytearray(b"x" * SIZE)
        one[STEP] = 0  # between the start and the middle sample
        for name in ("a", "b"):
            self.file(name, b"x" * SIZE)
        for name in ("c", "d"):
            self.file(name, bytes(one))
        n = self.run_dd()
        # Two whole files, and the equal first step of the file that differs later.
        self.assertEqual((n["files"], n["bytes"]), (2, 2 * SIZE + STEP))
        again = self.run_dd()  # the equal part is not shared, read or counted again
        self.assertEqual((again["files"], again["bytes"], again["shared_before"]), (0, 0, 2))

    def test_shared_prefix(self):
        a = [(0, 10, 4, False), (4, 90, 4, False)]
        for b, want in ((a, 8), ([], 0), (a[:1], 4), ([(0, 10, 2, False), (2, 50, 6, False)], 2),
                        ([(0, 11, 8, False)], 0), ([a[0], (4, 91, 4, False)], 4)):
            self.assertEqual((dd.shared_prefix(a, b), dd.shared_prefix(b, a)), (want, want))

    def test_dry_run_changes_nothing(self):
        self.file("a", b"x" * SIZE), self.file("b", b"x" * SIZE)
        self.assertEqual(self.run_dd(dry_run=True)["files"], 1)
        self.assertEqual(self.disk.calls, 0)

    def test_small_new_and_linked_paths_are_skipped(self):
        self.file("a", b"x" * SIZE)
        with tempfile.NamedTemporaryFile() as outside:
            outside.write(b"x" * SIZE)
            outside.flush()
            os.symlink(outside.name, os.path.join(self.root, "link"))
            self.assertEqual(sum(self.run_dd().values()), 0)
        self.file("s1", b"x" * 100), self.file("s2", b"x" * 100)
        self.assertEqual(sum(self.run_dd().values()), 0)
        self.file("b", b"x" * SIZE)
        self.assertEqual(sum(self.run_dd(min_age_s=3600).values()), 0)

    def test_open_refuses_a_link_in_any_part_a_fifo_and_a_replaced_file(self):
        real = self.file("d/f", b"x")
        os.symlink("d", os.path.join(self.root, "link"))
        os.symlink("f", os.path.join(self.root, "d", "link"))
        os.mkfifo(os.path.join(self.root, "fifo"))
        for path in ("link/f", "d/link", "fifo"):
            with self.assertRaises(OSError, msg=path):
                dd.open_regular(os.path.join(self.root, path))
        st = os.stat(real)
        os.close(dd.open_regular(real, (st.st_dev, st.st_ino)))
        with self.assertRaises(OSError):
            dd.open_regular(real, (st.st_dev, st.st_ino + 1))

    def test_open_does_not_wait_for_a_file_lease(self):
        path = self.file("leased", b"x")
        self.addCleanup(signal.signal, signal.SIGIO, signal.signal(signal.SIGIO, signal.SIG_IGN))
        with open(path, "r+b") as holder:
            fcntl.fcntl(holder, fcntl.F_SETLEASE, fcntl.F_WRLCK)
            with self.assertRaises(BlockingIOError):
                dd.open_regular(path)

    def test_the_time_budget_stops_after_the_largest_files(self):
        for name in ("big1", "big2"):
            self.file(name, b"x" * SIZE * 2)
        for name in ("small1", "small2"):
            self.file(name, b"x" * SIZE)
        done = []
        # The clock passes the limit when all steps of the first copy are shared.
        n = self.run_dd(budget_s=2, clock=lambda: 9 if len(done) == 2 * SIZE // STEP else 0,
                        dedupe=lambda *a: done.append(1) or self.disk.dedupe(*a))
        self.assertEqual((n["files"], n["bytes"], n["stopped"]), (1, 2 * SIZE, 1))
        answers = iter((False, True))  # one large file stops between two steps
        self.assertEqual(dd.dedupe_file(0, 1, 4 * STEP, lambda *a: a[3], lambda: next(answers)), (STEP, False))

    def test_one_failed_file_does_not_stop_the_run_but_an_unsupported_disk_does(self):
        for name in ("a", "b", "c"):
            self.file(name, b"x" * SIZE)
        real, codes = self.disk.dedupe, [errno.EPERM]

        def flaky(*a):
            if codes:
                raise OSError(codes.pop(), "fake")
            return real(*a)
        n = self.run_dd(dedupe=flaky)  # the failed file becomes a source; the third file shares the first one
        self.assertEqual((n["errors"], n["files"]), (1, 1))
        self.disk.at.clear()
        codes.append(errno.EOPNOTSUPP)
        with self.assertRaises(OSError):
            self.run_dd(dedupe=flaky)

    def test_a_source_that_cannot_share_does_not_block_the_others(self):
        files = [self.file(name, b"x" * SIZE) for name in "abcd"]
        bad = os.stat(files[-1]).st_ino  # first in the order

        def dedupe(src, *a):
            if os.fstat(src).st_ino == bad:
                raise OSError(errno.EINVAL, "fake")
            return self.disk.dedupe(src, *a)
        self.assertEqual(self.run_dd(dedupe=dedupe)["files"], 2)

    def test_the_kernel_calls_have_the_layout_of_linux_fs_h(self):
        def dedupe_ioctl(fd, code, buf):
            self.assertEqual((fd, code, len(buf)), (3, 0xC0189436, 56))
            self.assertEqual(struct.unpack_from("=QQH", buf), (4096, 8192, 1))
            self.assertEqual(struct.unpack_from("=qQ", buf, 24), (4, 4096))
            struct.pack_into("=Qi", buf, 40, 8192, self.status)
        with mock.patch.object(dd.fcntl, "ioctl", dedupe_ioctl):
            for self.status, want in ((0, 8192), (1, None)):
                self.assertEqual(dd.dedupe_range(3, 4, 4096, 8192), want)
            self.status = -errno.EPERM
            with self.assertRaises(PermissionError):
                dd.dedupe_range(3, 4, 4096, 8192)

        def fiemap_ioctl(_fd, code, buf):
            self.assertEqual((code, len(buf)), (0xC020660B, 32 + 56 * 512))
            start = struct.unpack_from("=Q", buf)[0]
            struct.pack_into("=L", buf, 20, 1)
            struct.pack_into("=QQQ", buf, 32, start, 7 << 20, 4096)
            struct.pack_into("=L", buf, 32 + 40, 0x9 if start else 0x8)  # second answer: the last extent
        with mock.patch.object(dd.fcntl, "ioctl", fiemap_ioctl):
            self.assertEqual(dd.extents_of(3), [(0, 7 << 20, 8192, True)])

    def test_missing_roots_are_reported_and_do_not_crash(self):
        with mock.patch("sys.stderr"), mock.patch("builtins.print"):
            self.assertEqual(dd.main([self.root + "/none"]), 1)
            self.assertEqual(dd.main([self.root + "/none", self.root]), 0)

    def test_a_short_answer_of_the_kernel_continues_at_the_next_byte(self):
        seen = []

        def short(_src, _dst, offset, length):
            seen.append((offset, length))
            return min(length, 60 << 10)
        size = 150 << 10
        self.assertEqual(dd.dedupe_file(0, 1, size, short), (size, True))
        self.assertEqual(seen, [(0, STEP), (60 << 10, 90 << 10), (120 << 10, 30 << 10)])
        self.assertEqual(dd.dedupe_file(0, 1, size, lambda *_: 0), (0, False))  # no progress must not loop

    def test_extents_that_the_dedupe_split_compare_equal(self):
        whole = [(0, 1000, 64, False)]
        self.assertEqual(dd.merge_extents([(0, 1000, 16, False), (16, 1016, 48, False)]), whole)
        self.assertEqual(dd.merge_extents([(0, 1000, 16, True), (16, 1000, 48, True)]), [(0, 1000, 64, True)])
        for other in ([(0, 1000, 16, False), (16, 2000, 48, False)], [(0, 1000, 16, False), (32, 1016, 32, False)]):
            self.assertEqual(len(dd.merge_extents(other)), 2)


if __name__ == "__main__":
    unittest.main()
