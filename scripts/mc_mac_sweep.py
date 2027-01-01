#!/usr/bin/env python3
"""Removes what ended or killed jobs left in the work folder of mc-mac-worker (card mac-worker-sweep-leftovers).

mc-mac-worker sends this file to omarchy-mac and runs it at the start of each job and in `--check` and `--sweep`. A job removes
its folders with an EXIT trap, and SIGKILL or the OOM killer skips that. Then the daemon folder (its database holds
the broker token) and the clone stay in /tmp, which is memory there.

Each folder of a job has a file `owner`: "<pid> <start time> <work folder> <card>".
- Owner or omp alive: a live job. Nothing of it is touched. (omp can work on after its script was killed.)
- Both gone: its left-over processes stop and its folders go away. Work that is not on the rig (open files, commits of
  each branch, stashes) is first pushed to the branch <branch>-rescue-<time>, and changed copies of rig files that were
  not sent (`rig-get`, mc_mac_files.py) go to a folder on the rig; when that fails, the clone stays for the next try. It also stays when the sweeping run has no broker token (MC_MAC_SCRUB): then nothing can look for the token in it.
  A new run of the same card reads in its task file where that work is.
- A folder with a file `kept`: the job left it on purpose, because it could not push its work. It stays.
- A clone that stays, for one of these reasons, loses its node_modules folders (`trim`; card mac-tmp-inode-block): an install
  makes them again, and three clones with 143,000 such files each left no room for the files of a new job.
Anything without `owner` (stray files; folders of an older worker) goes away when no process uses it, it did not
change for GRACE_S, and its last change is older than each live job (so no live job made it). A stray git checkout with
work that is on no remote stays (not in a daemon folder d.??????, which holds the broker token), and so does the clone of a killed job when an extra worktree or a nested repo has such work.

The second root is on disk (card mac-tmp-inodes-test-postgres): RUNNER_TEMP of each job, with its test databases. It has an
`owner` too, and goes away when the job is gone, unless the job made a worktree or a clone in it that can have unsaved work
(a bare clone is not seen, see `work_in_scratch`). With a full disk RUNNER_TEMP is in the daemon folder: that always goes away.
When the file system of the first root has room for fewer than LOW_FILES more files, the sweep also counts the files of
each entry next to that root and names the largest: most of them are not from mc-mac-worker, and it never removes those.

Usage: mc_mac_sweep.py <root>..., or mc_mac_sweep.py --trim <work folder> (the end of a run that keeps its folder). Python standard library only: the Mac has no repo copy.
"""

from __future__ import annotations

import collections
import contextlib
import fcntl
import glob
import os
import re
import shutil
import signal
import subprocess
import sys
import time

GRACE_S = 600
GIT_TIMEOUT_S = 120
FILES_TIMEOUT_S = 240  # the whole sweep gets 300 s
TRIM_WAIT_S = 30
LOW_FILES = 400_000  # two starts (mc_mac.MIN_TMP_FILES); /tmp of the Mac holds 1,048,576
GOING = ".swept-"  # a folder gets this prefix before it is removed, so a removal that breaks off is only finished later
LOCK = ".sweep.lock"
REPORT = os.path.join(os.path.dirname(os.path.realpath(__file__)), "report.py")  # mc_mac_report.py, sent with this file
SSH = "ssh -o BatchMode=yes -o StrictHostKeyChecking=yes -o ConnectTimeout=10"

Proc = collections.namedtuple("Proc", "start epoch env cmd links")
Owner = collections.namedtuple("Owner", "pid start work card")


def say(text: str) -> None:
    with contextlib.suppress(OSError):  # the ssh connection can be gone
        text = text.encode("utf-8", "backslashreplace").decode()  # a file name can have bytes that are no UTF-8
        print(f"[mc-mac-worker] sweep: {text}", flush=True)


def read(path: str) -> bytes:
    try:
        with open(path, "rb") as f:
            return f.read()
    except OSError:
        return b""


def processes() -> dict[int, Proc]:
    """The running processes. Those of other users have no env and no links."""
    boot = next((int(ln.split()[1]) for ln in read("/proc/stat").splitlines() if ln.startswith(b"btime ")), 0)
    tick, out = os.sysconf("SC_CLK_TCK"), {}
    for pid in filter(str.isdigit, os.listdir("/proc")):
        d = f"/proc/{pid}"
        stat = read(f"{d}/stat").rpartition(b")")[2].split()  # from field 3 (state); field 22 is the start time
        if len(stat) < 20 or stat[0] in b"ZX":
            continue
        links = []
        with contextlib.suppress(OSError):
            for link in (f"{d}/cwd", f"{d}/exe", *(f"{d}/fd/{n}" for n in os.listdir(f"{d}/fd"))):
                with contextlib.suppress(OSError):
                    links.append(os.readlink(link))
        out[int(pid)] = Proc(int(stat[19]), boot + int(stat[19]) / tick, read(f"{d}/environ"), read(f"{d}/cmdline"), links)
    return out


def owner_of(path: str) -> Owner | None:
    f = read(os.path.join(path, "owner")).decode("utf-8", "replace").split()
    return Owner(int(f[0]), int(f[1]), f[2], f[3]) if len(f) == 4 and f[0].isdigit() and f[1].isdigit() else None


def alive(own: Owner, table: dict[int, Proc]) -> bool:
    p = table.get(own.pid)
    if p and p.start == own.start:
        return True
    omp = read(os.path.join(own.work, "omp.pid")).strip()
    p = table.get(int(omp)) if omp.isdigit() else None
    return bool(p and f"{own.work}/task.md".encode() in p.cmd)  # its prompt; so no other process with the same number


def users(path: str, table: dict[int, Proc]) -> list[Proc]:
    """Processes that name `path` in their arguments or environment, or have it (or something in it) open."""
    raw = os.fsencode(path)
    return [p for p in table.values() if raw in p.env or raw in p.cmd or any(ln.startswith(path) for ln in p.links)]


def last_change(path: str) -> float:
    """ctime: `cp -p`, tar and git can set an old mtime, but not an old ctime."""
    newest = os.lstat(path).st_ctime
    for folder, dirs, files in os.walk(path):  # does not follow links
        for name in dirs + files:
            with contextlib.suppress(OSError):
                newest = max(newest, os.lstat(os.path.join(folder, name)).st_ctime)
    return newest


def stop_processes(daemon_dir: str) -> None:
    """Stop what a dead job left running, like stop_daemon of mc-mac-worker: every process with its OMP_DAEMON_DIR, or
    with its RUNNER_TEMP (a test database)."""
    entries = {os.fsencode(e) for e in (f"OMP_DAEMON_DIR={daemon_dir}", f"RUNNER_TEMP={daemon_dir}/t")}
    for sig in (signal.SIGTERM, signal.SIGTERM, signal.SIGKILL):
        left = [pid for pid, p in processes().items() if entries.intersection(p.env.split(b"\0"))]
        if not left:
            return
        for pid in left:
            with contextlib.suppress(OSError):
                os.kill(pid, sig)
        time.sleep(0.5)


def unsaved(checkout: str, refs: str = "--all", known: tuple[str, ...] = ()) -> bool:
    """This git checkout has open files, or commits (of `refs`) that are on no remote. `known`: more commits that are on
    the rig (a push makes no remote-tracking ref when the clone fetches only its base). When git cannot tell: yes."""
    def git(*args: str) -> subprocess.CompletedProcess:
        return subprocess.run(["git", "-C", checkout, "-c", "core.hooksPath=/dev/null", *args], stdin=subprocess.DEVNULL,
                              env={**os.environ, "GIT_OPTIONAL_LOCKS": "0"}, capture_output=True, timeout=GIT_TIMEOUT_S)

    try:
        if git("rev-parse", "--git-dir").returncode:  # an extra worktree (`.git` is a file) of a clone that is gone, or damaged
            return os.path.isdir(os.path.join(checkout, ".git"))
        answers = (git("status", "--porcelain"),  # tags: a clone of a release has its commit on no branch
                   git("rev-list", "-1", refs, "--not", "--remotes", "--tags", "--glob=refs/mc-mac/*", *known))
    except (OSError, subprocess.SubprocessError):
        return True
    return any(r.returncode or r.stdout for r in answers)


def checkouts_in(path: str) -> list[str]:
    out = []
    if os.path.islink(path):  # only the link goes away, not its target
        return out
    for folder, dirs, files in os.walk(path):
        if ".git" in dirs or ".git" in files:
            out.append(folder)
        dirs[:] = [d for d in dirs if d != ".git"]
    return out


def work_in_scratch(path: str) -> str | None:
    """A worktree, or a clone of some remote, with unsaved work in a folder for temporary files. A repo without a remote is
    test data there. When git cannot tell: work. So is a worktree without its clone, because a restart empties /tmp.
    Not seen: a bare clone without a worktree. It has no remote-tracking refs, so each one would look like unsaved work."""
    def is_work(checkout: str) -> bool:
        def git(*args: str) -> subprocess.CompletedProcess:
            return subprocess.run(["git", "-C", checkout, *args], stdin=subprocess.DEVNULL, capture_output=True, timeout=GIT_TIMEOUT_S)
        if not os.path.isdir(os.path.join(checkout, ".git")):
            return bool(git("rev-parse", "--git-dir").returncode) or unsaved(checkout)
        remotes = git("remote")
        return bool(remotes.returncode or remotes.stdout) and unsaved(checkout)
    return next(filter(is_work, checkouts_in(path)), None)


def save_work(work: str, card: str) -> bool:
    """Push work that only the clone in `work` has to the rig. True: nothing is lost when the folder goes away."""
    repo = os.path.join(work, "repo")
    if not os.path.isdir(os.path.join(repo, ".git")) or not os.path.exists(os.path.join(work, "omp.pid")):
        return True  # omp never started
    env = {**os.environ, "GIT_SSH_COMMAND": SSH, "GIT_TERMINAL_PROMPT": "0", "GIT_OPTIONAL_LOCKS": "0"}

    def git(*args: str) -> str:
        return subprocess.run(["git", "-C", repo, "-c", "core.hooksPath=/dev/null", "-c", "gc.auto=0", *args], check=True,
                              env=env, stdin=subprocess.DEVNULL, capture_output=True, text=True, errors="surrogateescape",
                              timeout=GIT_TIMEOUT_S).stdout

    def make_room(*cmds: tuple[str, ...]) -> None:
        for cmd in cmds:
            with contextlib.suppress(OSError, subprocess.SubprocessError):  # a read-only folder stays
                git(*cmd)

    def open_empty_repos() -> None:
        """`git add -A` fails on a nested repo without a commit. Such a repo has no history to lose: without its `.git`
        its files are plain files of the clone. It stays when something would then be nowhere: other content in its index,
        repos of submodules or worktrees in its `.git`, files that the clone ignores, or work in a repo that it ignores."""
        done = False
        while not done:  # one more round shows the repos inside a repo
            done = True
            for name in git("ls-files", "-o", "--exclude-standard", "-z").split("\0"):  # only a nested repo ends with "/"
                inner = os.path.join(repo, name, ".git")
                if not name.endswith("/") or not os.path.isdir(inner) or os.path.islink(inner):
                    continue
                if any(os.path.lexists(os.path.join(inner, d)) for d in ("modules", "worktrees")):
                    continue
                with contextlib.suppress(OSError, subprocess.SubprocessError):  # then `git add` says why the clone stays
                    if not git("-C", name, "rev-list", "-1", "--all", "--reflog"):
                        git("-C", name, "diff", "--quiet")
                        hidden = git("-C", name, "ls-files", "-oi", "--exclude-standard", "-z").split("\0")
                        if any(d.endswith("/") and unsaved(os.path.join(repo, name, d)) for d in hidden):
                            continue
                        files = git("-C", name, "ls-files", "-co", "--exclude-standard", "-z").split("\0")[:-1]
                        ignored = subprocess.run(["git", "-C", repo, "check-ignore", "-q", "-z", "--stdin"], env=env, timeout=GIT_TIMEOUT_S,
                                                 input=b"".join(os.fsencode(name + f) + b"\0" for f in files), capture_output=True)
                        if ignored.returncode == 1:  # 0: some are, 128: git cannot tell
                            shutil.rmtree(inner)
                            done = False

    def commit_files() -> None:
        if not git("status", "--porcelain"):
            return
        open_empty_repos()
        git("add", "-A")
        names = os.fsencode(git("diff", "--cached", "--name-only", "-z"))
        subprocess.run([sys.executable, REPORT, "--scrub-files"], cwd=repo, input=names, check=True, timeout=GIT_TIMEOUT_S)
        git("add", "-A")
        if git("diff", "--cached", "--name-only"):  # empty: only a nested repo has changes
            git("commit", "-q", "-m", "wip: unfinished files of a killed Mac run")

    try:
        if os.path.exists(os.path.join(work, "empty")):
            return save_start_folder(work, card)
        for lock in (n for pat in ("*.lock", "refs/**/*.lock") for n in glob.glob(os.path.join(repo, ".git", pat), recursive=True)):
            os.remove(lock)  # of a git that was killed too
        # Same rules as at the end of a run: with an accepted receipt the left-over files are unimportant.
        finished = os.path.exists(os.path.join(work, "receipt"))
        if not finished:
            try:
                commit_files()
            except (OSError, subprocess.SubprocessError):  # mostly a full /tmp
                make_room(("clean", "-dfXq"), ("prune", "--expire=now"))  # packages; what the failed `git add` wrote
                try:
                    commit_files()
                except (OSError, subprocess.SubprocessError):
                    make_room(("prune", "--expire=now"))
                    raise
        on_rig = {ln.split()[0] for ln in git("ls-remote", "--heads", "origin").splitlines()}
        tips = ["HEAD", *git("for-each-ref", "--format=%(refname)", "refs/heads").split(), *git("stash", "list", "--format=%H").split()]
        branch = git("rev-parse", "--abbrev-ref", "HEAD").strip()
        name = f"{branch if branch != 'HEAD' else 'ws/' + os.path.basename(work)}-rescue-{int(time.time())}"
        known, saved = ["refs/mc-mac/start", "--remotes=origin"], []
        for tip in tips:
            sha = git("rev-parse", tip).strip()
            if sha in on_rig:
                known.append(sha)
                continue
            if git("rev-list", "--count", sha, "--not", *known).strip() == "0":
                continue
            secret = os.environ.get("MC_MAC_SCRUB")
            if secret and secret in git("log", "-p", "-m", "--text", "--no-color", sha, "--not", *known):  # as in `publish`
                say(f"WARN: {work} stays: commit {sha[:9]} in it holds the broker token")
                return False
            ref = name + (f"-{len(saved) + 1}" if saved else "")
            git("push", "-q", "origin", f"{sha}:refs/heads/{ref}")
            known.append(sha)
            saved.append(ref)
            say(f"saved ref={ref} card={card}")  # mc-mac-worker puts this on the card and in its ledger
        # The pushes above do not hold the files of extra worktrees and of nested repos (git stores only a commit number).
        trees = [ln.partition(" ")[2] for ln in git("worktree", "list", "--porcelain").splitlines() if ln.startswith("worktree ")]
        nested = [os.path.join(repo, e.partition("\t")[2]) for e in git("ls-files", "-s", "-z").split("\0") if e.startswith("160000 ")]
        # Of a worktree only HEAD: its other refs are those of the clone. The first worktree is the clone itself.
        # A submodule that was never fetched is an empty folder without `.git`.
        lost = [] if finished else [*(t for t in trees[1:] if unsaved(t, "HEAD", tuple(known))),
                                    *(n for n in nested if os.path.lexists(os.path.join(n, ".git")) and unsaved(n)),
                                    # Git ignores node_modules, so a repo that a job made there is in no list above.
                                    *(c for c in checkouts_in(repo) if "/node_modules/" in c[len(repo):] and unsaved(c))]
    except (OSError, subprocess.SubprocessError) as e:
        why = getattr(e, "stderr", None) or repr(e)
        say(f"WARN: {work} stays: its work could not be saved ({' '.join(str(why).split())[-200:]})")
        return False
    if saved:
        tell_own_job(card, saved_note(saved))
    if lost:
        say(f"WARN: {work} stays: {lost[0]} has work that is not on the rig")
    return not lost


def save_start_folder(work: str, card: str) -> bool:
    """`save_work` for a job without a repo: its origin was a repo for the time of the run, so its files go with the rig files."""
    repo = os.path.join(work, "repo")
    if os.path.exists(os.path.join(work, "receipt")):
        return True
    names = subprocess.run(["git", "-C", repo, "ls-files", "-z", "--cached", "--others"], check=True, capture_output=True,
                           timeout=GIT_TIMEOUT_S).stdout
    subprocess.run([sys.executable, REPORT, "--scrub-files"], cwd=repo, input=names, check=True, timeout=GIT_TIMEOUT_S)
    if not save_rig_files(work, card, "--start", repo):
        return False
    if lost := next((c for c in checkouts_in(repo) if c != repo and unsaved(c)), None):
        say(f"WARN: {work} stays: {lost} has work that is not on the rig")
        return False
    if subprocess.run(["git", "-C", repo, "rev-list", "-1", "--all", "--not", "HEAD", "--remotes", "--glob=refs/mc-mac/*"], check=True,
                      capture_output=True, timeout=GIT_TIMEOUT_S).stdout:
        say(f"WARN: {work} stays: a stash or another branch in it has work that is not on the rig")
        return False
    return True


def save_rig_files(work: str, card: str, *start: str) -> bool:
    """Send changed copies of rig files, as the end of a run does. True: nothing is lost when the folder goes away."""
    copies = os.path.join(work, "rig")
    if not start and not os.path.isdir(copies):
        return True
    try:
        env = {**os.environ, "TMPDIR": "/dev/shm"} if os.access("/dev/shm", os.W_OK) else None  # /tmp can be full
        to = subprocess.run(["bash", os.path.join(work, "save-rig-files"), *start], check=True, stdin=subprocess.DEVNULL, env=env,
                            capture_output=True, text=True, errors="replace", timeout=FILES_TIMEOUT_S).stdout.strip()
        shutil.rmtree(copies)  # when the clone stays, the next sweep does not send them again
    except (OSError, subprocess.SubprocessError) as e:
        why = getattr(e, "stderr", None) or repr(e)
        say(f"WARN: {work} stays: its changed rig files could not be saved ({' '.join(str(why).split())[-200:]})")
        return False
    if to:
        say(f"saved files={to} card={card}")  # mc-mac-worker puts this on the card and in its ledger
        tell_own_job(card, f"\n\n## Rig files of a killed run\nAn earlier run of this job was killed. The rig files that it changed "
                           f"and did not send are below {to} on omarchy-rig, with their full paths. Compare before you use them.\n")
    return True


def saved_note(refs: list[str]) -> str:
    """For a task file. `-m`: a stash is a merge commit, and git shows no diff for those."""
    return ("\n\n## Work of a killed run\nAn earlier run of this job was killed. Its unfinished work is on the rig. Read it "
            "before you start, and merge what is useful:\n"
            + "".join(f"- `git fetch origin {r}`, then `git log -p -m refs/mc-mac/start..FETCH_HEAD`\n" for r in refs))


def tell_own_job(card: str, text: str) -> None:
    """The run that sweeps can be the next try of the same card: its agent then goes on from the saved work."""
    here = os.path.dirname(os.path.realpath(__file__))
    own = owner_of(here)
    if own and own.card == card != "-":
        with contextlib.suppress(OSError), open(os.path.join(here, "task.md"), "a", encoding="utf-8") as f:
            f.write(text)


def remove(path: str) -> None:
    root, name = os.path.split(path)
    if not name.startswith(GOING):
        going = os.path.join(root, f"{GOING}{os.getpid()}-{name}")
        os.rename(path, going)
        path = going
    if os.path.isdir(path) and not os.path.islink(path):
        for folder, dirs, _files in os.walk(path):  # a read-only folder (Go's module cache) cannot be emptied
            for d in (os.path.join(folder, n) for n in dirs):
                if not os.path.islink(d):
                    os.chmod(d, 0o700)
        shutil.rmtree(path)
    else:
        os.remove(path)


def trim(work: str) -> None:
    """Remove the installed packages (node_modules) in a folder that stays. Commits, open files and copies of rig files
    (`rig`) stay, and so does a node_modules that git tracks or shows as new files, that holds a repo with unsaved work, or
    that is in no repo."""
    found = []
    for folder, dirs, _files in os.walk(work):  # does not follow links
        if "node_modules" in dirs and not os.path.islink(os.path.join(folder, "node_modules")):
            found.append(os.path.join(folder, "node_modules"))
        dirs[:] = [d for d in dirs if d not in (".git", "node_modules") and (folder != work or d != "rig")]
    gone = 0
    for n, path in enumerate(found):
        try:
            # -c: tracked; -o: new and not ignored, so it is open work and no installed package
            work_in_it = subprocess.run(["git", "-C", os.path.dirname(path), "ls-files", "-co", "--exclude-standard", "-z", "--", "node_modules"],
                                        check=True, stdin=subprocess.DEVNULL, capture_output=True, timeout=GIT_TIMEOUT_S).stdout
            if work_in_it or any(map(unsaved, checkouts_in(path))):
                continue
            os.chmod(path, 0o700)  # a read-only folder cannot move to another parent
            # Out of the clone first: a removal that breaks off must not look like open files there.
            going = os.path.join(os.path.dirname(work), f"{GOING}{os.getpid()}-{n}-{os.path.basename(work)}")
            os.rename(path, going)
            gone += 1
            remove(going)
        except (OSError, subprocess.SubprocessError) as e:
            say(f"WARN: {path}: {e}")
    if gone:
        say(f"removed {gone} node_modules folder(s) from {work}; its work stays")


def trim_unused(path: str) -> None:
    """`trim`, but not below a process that works there: a later run of the job, or a person, can go on in a kept clone.
    Not through a link: /proc shows the real path of a process, so `users` would not find it."""
    if not os.path.islink(path) and not users(path, processes()):
        trim(path)


def sweep(root: str) -> list[str]:
    """Remove the leftovers in `root` -> names of the removed entries."""
    dead, loose, half, oldest = [], [], [], time.time()  # oldest: when the oldest live job began
    paths = [os.path.join(root, n) for n in sorted(os.listdir(root)) if n != LOCK]
    table = processes()  # after the list: a job that starts now is not in the list
    for path in paths:
        own = owner_of(path)
        if os.path.basename(path).startswith(GOING):
            half.append(path)
        elif own and alive(own, table):
            with contextlib.suppress(OSError):  # a job that ends now
                oldest = min(oldest, os.stat(os.path.join(path, "owner")).st_ctime)
        elif own:
            dead.append((os.path.basename(path) == os.path.basename(own.work), path, own.card))  # daemon folders first: then nothing writes in the clone
        elif used := users(path, table):
            oldest = min(oldest, *(p.epoch for p in used))
        else:
            loose.append(path)
    gone = []

    def drop(path: str, card: str = "-", clone: bool = True) -> None:
        try:
            # Only t.*, RUNNER_TEMP on disk. A daemon folder (d.*) never stays: its database holds the broker token.
            if not clone and os.path.basename(path).startswith("t.") and (own_work := work_in_scratch(path)):
                say(f"WARN: {path} stays: {own_work} can have unsaved work")
                return
            if clone and os.path.exists(os.path.join(path, "omp.pid")):
                if not os.environ.get("MC_MAC_SCRUB"):  # its work and its session log can hold the token
                    say(f"WARN: {path} stays: this run has no broker token to look for in it")
                    trim_unused(path)
                    return
                # The end of a run also takes the token out of its session log; a killed run did not get there.
                subprocess.run([sys.executable, REPORT, "--scrub-session", os.path.basename(path)], timeout=GIT_TIMEOUT_S)
            # Both are tried: a problem with one does not hold back the other.
            if not clone or all([save_rig_files(path, card), save_work(path, card)]):
                remove(path)
                gone.append(os.path.basename(path))
            else:
                trim_unused(path)
        except (OSError, subprocess.SubprocessError) as e:
            say(f"WARN: {path}: {e}")

    for path in half:
        drop(path, clone=False)
    for clone, path, card in sorted(dead):
        if not clone:
            stop_processes(path)
        elif os.path.exists(os.path.join(path, "kept")):
            say(f"{path} stays: its job could not push the work in it")
            trim_unused(path)
            continue
        drop(path, card, clone)
    for path in loose:
        with contextlib.suppress(OSError):
            if last_change(path) < min(oldest, time.time() - GRACE_S):
                name = re.fullmatch(r"(.+)-\d+-\d{10}", os.path.basename(path))  # an older worker: <card>-<pid>-<time>
                # A daemon folder without `owner`: the end of its run was killed while it removed the folder.
                daemon = re.fullmatch(r"d\.[A-Za-z0-9]{6}", os.path.basename(path))
                if not name and not daemon and (own_work := next(filter(unsaved, checkouts_in(path)), None)):
                    say(f"WARN: {path} stays: {own_work} has work that is on no remote")
                    trim_unused(path)
                    continue
                drop(path, name.group(1) if name else "-")
    return gone


def files_in(path: str) -> int:
    """How many files of the file system of its parent `path` is. A tmpfs counts each hard link as one. A mount point is
    one file, and what is mounted there is none."""
    def same_fs(folder: str) -> bool:
        with contextlib.suppress(OSError):  # it went away, or is a mount of another user
            return os.lstat(folder).st_dev == device
        return False

    device = os.lstat(os.path.dirname(path)).st_dev
    if os.path.islink(path) or not os.path.isdir(path) or not same_fs(path):
        return 1
    count = 1
    for folder, dirs, files in os.walk(path):
        count += len(dirs) + len(files)
        dirs[:] = [d for d in dirs if same_fs(os.path.join(folder, d))]
    return count


def tell_low_files(folder: str) -> None:
    """Name the largest entries of `folder` when its file system has room for few more files."""
    fs = os.statvfs(folder)
    if not fs.f_files or fs.f_favail >= LOW_FILES:  # 0: no limit (btrfs)
        return
    sizes = sorted(((files_in(os.path.join(folder, n)), n) for n in os.listdir(folder)), reverse=True)
    say(f"{folder} has room for {fs.f_favail:,} more files; most are in " + ", ".join(f"{n} ({size:,})" for size, n in sizes[:6]))


def main(argv: list[str]) -> int:
    if argv[0] == "--trim":
        work = os.path.realpath(argv[1])
        with open(os.path.join(os.path.dirname(work), LOCK), "w") as lock:
            for _ in range(TRIM_WAIT_S):  # a sweep also finishes removals, but the end of a run does not wait 300 s for it
                with contextlib.suppress(OSError):
                    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    break
                time.sleep(1)
            trim(work)
        return 0
    gone, failed = [], 0
    for root in filter(os.path.isdir, map(os.path.realpath, argv)):
        try:
            with open(os.path.join(root, LOCK), "w") as lock:
                try:
                    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                except BlockingIOError:
                    continue  # another run sweeps now
                gone += sweep(root)
        except OSError as e:  # the other root can still be swept
            say(f"WARN: {root} is not swept: {e}")
            failed = 1
    if gone:
        say(f"removed {len(gone)} left-over entries: {' '.join(gone)}"[:1500])
    with contextlib.suppress(OSError):
        tell_low_files(os.path.dirname(os.path.realpath(argv[0])))
    return failed


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
