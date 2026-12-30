#!/usr/bin/env python3
"""Files between omarchy-rig and a job on omarchy-mac (card mac-takes-file-jobs).

Owner 2026-12-28 (https://discord.com/channels/1450000000033554432/1450000000394264576/1450000001728053248): a job that
needs files from the rig can run on the Mac; the files travel over ssh. Design: docs/designs/mac-takes-file-jobs/plan.md.

One file for both computers. mc-mac-worker copies it into the job's work folder on the Mac:
  get <path>...              copy files or folders of the rig to <root>/<full path>; the SHA-256 of each file is its base
  put [<path>...]            send changed and new files back (no path = all of them)
  put <file> --as <path>     send any file of this machine to <path> on the rig
  changed                    list the changed files that were not sent
  unsent <folder>            list the files of a folder that no `put --as` sent (the result of a job without a repo)
  save                       keep the files that were not sent in a state folder on the rig (end of the run)
  login <command>...         exit 2 when a `rig` command changes or prints the GitHub or GitLab login of the rig
  units <command>...         exit 2 when a `rig` command changes systemd units (for a job with a sandbox profile)
On the rig (called by the commands above over ssh, or by mc-mac-worker):
  send / take / store        the other end of get / put / save

The rig decides everything: which files are secret (they never leave it), and whether a file is still the version that the
job read. A file that changed on the rig meanwhile is not overwritten: exit code 3, and the job gets the new version first.
"""

from __future__ import annotations

import argparse
import fcntl
import functools
import glob
import hashlib
import io
import json
import os
import re
import shlex
import shutil
import subprocess
import sys
import tarfile
import tempfile
import time
from collections.abc import Iterable, Iterator

HOME = os.path.expanduser("~")
STATE = os.path.join(os.environ.get("MC_SPAWN_STATE") or os.path.join(HOME, ".local", "state", "mc-spawn"), "mac-files")
META = ".mc-mac.json"  # tar member with the facts of the transfer; every other member is a file
MAX_BYTES = int(os.environ.get("MC_MAC_FILES_MAX_BYTES") or 2 * 1024**3)  # copies of one job on the Mac, all calls together
KEEP_FREE = 6 * 1024**3  # /tmp of the Mac is memory: rig-get leaves the space that a new job needs (mc_mac.MIN_TMP_GB)
MAX_WIP_FILE = 50 * 1024**2
MAX_CONFIG = 2 * 1024**2
SKIP_DIRS = frozenset({".git", "node_modules", ".venv", "__pycache__"})
KEEP_DAYS = 30
EXIT_NEWER, EXIT_REFUSED = 3, 4

# --- what never leaves the rig ------------------------------------------------------------------------------------
_SECRET_DIR = re.compile(
    r"/(?:\.ssh|\.gnupg|\.aws|\.azure|\.kube|\.docker|\.password-store|keyrings|secrets|\.mozilla|\.thunderbird|\.codex|\.gemini"
    r"|\.?1password|[^/]*(?:chrome|chromium|browser)[-_]?profiles?[^/]*|\.omp/(?:run|ssh-control|puppeteer)|\.config/(?:gh|glab-cli|gcloud|gws|op|rclone|sops|age|boat-cloud|google-chrome[^/]*|chromium[^/]*"
    r"|bravesoftware|microsoft-edge[^/]*|vivaldi[^/]*))/", re.I)
_SECRET_NAME = re.compile(
    r"(?:\.env(?:rc|\..+)?|env|.+\.env|id_(?:rsa|dsa|ecdsa|ed25519).*|.+\.(?:pem|key|p12|pfx|kdbx|jks|keystore|keyring|ovpn|gpg|token)"
    r"|(?:.+[-_])?key(?:\.(?:txt|json))?|[._]netrc|\.npmrc|\.pypirc|\.pgpass|\.my\.cnf|\.git-credentials|agent\.db.*|auth\.json|auth-broker.*"
    r"|key[34]\.db|logins\.json|login data.*|web data.*|cookies.*|storage[-_]?state.*\.json)", re.I)
_ENV_SAMPLE = re.compile(r".*\.env\.(?:example|sample|template)|\.env\.(?:example|sample|template)", re.I)
_SECRET_WORD = re.compile(r"token|secret|passw(?:or)?d|credential|creds|cookie|api[-_]?key|webhook|(?:db|database)[-_]?ur[il]|\bdsn\b|\.vars\b", re.I)
_CODE = frozenset({".py", ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".sh", ".bash", ".md", ".mdx", ".html", ".css", ".go", ".rs",
                   ".swift", ".kt", ".vue", ".svelte", ".qml", ".php", ".cs", ".dart", ".zig", ".c", ".h", ".cpp", ".hpp", ".java", ".rb", ".lua", ".sql", ".svg", ".png", ".jpg", ".webp"})
_PRIVATE_KEY = re.compile(r"-----BEGIN (?:[A-Z0-9]+ ){0,3}PRIVATE KEY(?: BLOCK)?-----(?:\\[nr]|\s){1,4}[A-Za-z0-9+/=:, -]{20}")
_MORE_TOKENS = re.compile(r"\b(?:gl(?:pat|rt|dt)-[A-Za-z0-9_-]{20,}|AKIA[0-9A-Z]{16}|ops_[A-Za-z0-9_-]{40,}|[sr]k_(?:live|test)_[A-Za-z0-9]{16,}|npm_[A-Za-z0-9]{30,}"
                          r"|tskey-[a-z]+-[A-Za-z0-9-]{16,}|xapp-[A-Za-z0-9-]{20,}|whsec_[A-Za-z0-9+/=]{20,}|SG\.[\w-]{16,}\.[\w-]{30,}|\d{8,10}:AA[\w-]{32,}"
                          r"|AGE-SECRET-KEY-1[A-Z0-9]{20,}|hf_[A-Za-z0-9]{30,}|[MNO][A-Za-z0-9_-]{23,28}\.[A-Za-z0-9_-]{6}\.[A-Za-z0-9_-]{27,})")
_WEBHOOK = re.compile(r"discord(?:app)?\.com/api/(?:v\d+/)?webhooks/\d+/[\w-]{20,}|hooks\.slack\.com/services/[\w/]{20,}")
_URL_PASSWORD = re.compile(r"\b[a-z][a-z0-9+.-]{1,20}://([^\s/:@\"'<>]{0,80}):([^\s/@\"'<>]{6,})@(?!localhost|127\.|example\.)", re.I)
# The check for `key = value` reads every small file but source code, documents and tables, where such words are text.
_NO_SETTINGS = _CODE - {".sh", ".bash"} | {".csv", ".tsv", ".jsonl", ".log", ".vtt", ".srt"}
_LONG_VALUE = re.compile(r"""(?i)(?:(?:api|secret|signing|encryption|private|access|auth)[_-]?key|secret|token)["']?[ \t]*[:=][ \t]*["']?([^\s"',;}]{12,})"""
                         r"""|(?i:bearer|basic)\s+([A-Za-z0-9._~+/=-]{12,})""")
_PASSWORD_VALUE = re.compile(r"""(?i)(?:passw(?:or)?d|passphrase|[_-]pass)["']?[ \t]*[:=][ \t]*["']?([^\s"',;}]{4,})""")
_NO_VALUE = re.compile(r"(?i)[/~$<%{]|op://|https?://(?:127\.|localhost)|(?:null|none|true|false|undefined|redacted|example|changeme|pass(?:word)?|secret)\b|\[redacted")


_COPY_SUFFIX = re.compile(r"(?i)(?:\.(?:bak|backup|old|orig|save|swp|tmp|copy|disabled|before|after|pre|prev|previous)\b[^/]*|~)+$")


def bare_name(path: str) -> str:
    """The file name without the ending of a backup copy: auth.json.bak-20261228 -> auth.json."""
    name = os.path.basename(path)
    return _COPY_SUFFIX.sub("", name) or name


def name_reason(path: str) -> str | None:
    """Why a file with this path is a login, key or browser file, else None."""
    if _SECRET_DIR.search(path):
        return "a login or browser folder"
    name = bare_name(path)
    if _ENV_SAMPLE.fullmatch(name):
        return None
    if _SECRET_NAME.fullmatch(name) or (_SECRET_WORD.search(name) and os.path.splitext(name)[1].lower() not in _CODE):
        return "a file name for logins or keys"
    return None


@functools.cache
def _rig_facts() -> tuple[tuple[re.Pattern, ...], tuple[str, ...], str]:
    """(token patterns, paths that the job sandbox hides, broker token) of the rig."""
    sys.path.insert(0, os.path.dirname(os.path.realpath(__file__)))
    import mc_boat
    import mc_isolate
    import mc_mac
    files, dirs = mc_isolate.collect_masked_paths(HOME, "autogrind")
    try:
        with open(mc_mac.BROKER_TOKEN_FILE, encoding="utf-8") as f:
            token = f.read().strip()
    except (OSError, ValueError):
        token = ""
    return (*(rx for rx, _ in mc_boat.SECRET_RES[:2]), _PRIVATE_KEY, _MORE_TOKENS, _WEBHOOK), tuple(os.path.realpath(p) for p in (*files, *dirs)), token


def under(path: str, folders: Iterable[str]) -> bool:
    return any(path == d or path.startswith(d.rstrip("/") + "/") for d in folders)


PRIVATE = "a private file of a program (mode 600 in ~/.config)"


def path_reason(path: str) -> str | None:
    """Why the file at `path` on the rig is secret, by its name and its real place, else None."""
    real = os.path.realpath(path)
    if why := name_reason(path) or name_reason(real) or ("hidden from jobs on the rig" if under(real, _rig_facts()[1]) else None):
        return why
    try:  # sessions, local storage and logins of programs, in any form
        private = under(real, (os.path.realpath(HOME) + "/.config",)) and not os.stat(real).st_mode & 0o077
    except OSError:
        return None
    return PRIVATE if private else None


def content_reason(f, name: str) -> str | None:
    """Why the open binary file holds a login or key, else None. Reads from the start and leaves the position at 0."""
    tokens, _, broker = _rig_facts()
    f.seek(0)
    tail, size, why = "", 0, None
    while why is None and (raw := f.read(1024 * 1024)):
        size += len(raw)
        text = tail + raw.decode("latin-1")
        if any(rx.search(text) for rx in tokens) or (broker and broker in text) or any(
                not _NO_VALUE.match(m[2]) and "*" not in m[2] and m[1] != m[2] for m in _URL_PASSWORD.finditer(text)):
            why = "its text has a key or token"
        tail = text[-8192:]
    if why is None and size <= MAX_CONFIG and not _ENV_SAMPLE.fullmatch(os.path.basename(name)) and os.path.splitext(bare_name(name))[1].lower() not in _NO_SETTINGS:
        f.seek(0)
        text = f.read().decode("latin-1")
        long = (m[1] or m[2] for m in _LONG_VALUE.finditer(text))
        if any(not _NO_VALUE.match(v) and re.search(r"\d", v) and not v.isdigit() for v in long) \
                or any(not _NO_VALUE.match(m[1]) for m in _PASSWORD_VALUE.finditer(text)):
            why = "a setting with a key or password"
    f.seek(0)
    return why


def file_reason(path: str) -> str | None:
    if why := path_reason(path):
        return why
    with open(path, "rb") as f:
        return content_reason(f, path)


_HOME_PATH = re.compile(r"(?<![\w/~.-])(?:~|\$HOME|\$\{HOME\}|/home/[\w.-]+)/[^\s`'\"<>()\[\],;|*]+")


def task_secret(text: str, negated: re.Pattern | None = None) -> str | None:
    """The first login or key file of the rig that a task text names, as "<path>: <why>", else None. A folder in
    ~/.config counts through the files directly in it."""
    seen = set()
    for line in (text or "").splitlines():
        if negated and negated.match(line):
            continue
        for m in _HOME_PATH.finditer(line):
            named = m.group(0).rstrip(".:/")
            path = os.path.expanduser(re.sub(r"^\$(?:HOME|\{HOME\})", "~", named))
            if path in seen:
                continue
            seen.add(path)
            files = [path]
            if os.path.isdir(path):
                if _SECRET_DIR.search(path + "/"):
                    return f"{path.replace(HOME, '~', 1)}: a login or browser folder"
                in_config = os.path.dirname(path) == os.path.join(HOME, ".config")
                try:
                    files = [e.path for e in list(os.scandir(path))[:200]] if in_config else []
                except OSError:  # nobody can tell what is in it
                    return f"{path.replace(HOME, '~', 1)}: a folder that cannot be read"
            for p in files:
                try:
                    why = path_reason(p) if os.path.isfile(p) and os.path.getsize(p) > MAX_CONFIG else file_reason(p) if os.path.isfile(p) else None
                except OSError:
                    continue
                if why and not (why == PRIVATE and p != path):  # a folder that a task names: only a sure login or key counts
                    return f"{p.replace(HOME, '~', 1)}: {why}"
    return None


# --- both computers -----------------------------------------------------------------------------------------------
def card_dir(card: str) -> str:
    """The state folder of a card (or of a job without one) on the rig."""
    return os.path.join(STATE, re.sub(r"[^A-Za-z0-9._-]+", "-", card or "job").strip(".") or "job")


def spool(src) -> tuple[io.IOBase, str, int]:
    """(temporary file at position 0, SHA-256, size) of everything in `src`."""
    out, h, n = tempfile.SpooledTemporaryFile(max_size=32 * 1024**2, dir=None), hashlib.sha256(), 0
    while raw := src.read(1024 * 1024):
        out.write(raw)
        h.update(raw)
        n += len(raw)
    out.seek(0)
    return out, h.hexdigest(), n


def sha_of(path: str) -> str | None:
    try:
        with open(path, "rb") as f:
            return hashlib.file_digest(f, "sha256").hexdigest()
    except FileNotFoundError:
        return None


def replace_file(dest: str, src, mode: int) -> None:
    """Write `src` to `dest` in one step."""
    os.makedirs(os.path.dirname(dest), exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix=".mc-mac-", dir=os.path.dirname(dest))
    try:
        with os.fdopen(fd, "wb") as out:
            shutil.copyfileobj(src, out)
            out.flush()
            os.fsync(out.fileno())
        os.chmod(tmp, mode & 0o777)
        os.replace(tmp, dest)
    except BaseException:
        os.unlink(tmp)
        raise


def add(tar: tarfile.TarFile, name: str, f, size: int, mode: int = 0o644) -> None:
    info = tarfile.TarInfo(name.lstrip("/"))
    info.size, info.mode = size, mode & 0o777
    tar.addfile(info, f)


def add_meta(tar: tarfile.TarFile, meta: dict) -> None:
    raw = json.dumps(meta).encode()
    add(tar, META, io.BytesIO(raw), len(raw))


def walk(path: str, skip: frozenset[str] = SKIP_DIRS) -> Iterator[str]:
    """The files of `path` (a file or a folder). Links to folders are not followed."""
    if not os.path.isdir(path):
        yield path
        return
    for d, dirs, files in os.walk(path):
        dirs[:] = sorted(x for x in dirs if x not in skip)
        yield from (os.path.join(d, f) for f in sorted(files))


# --- the rig --------------------------------------------------------------------------------------------------------
def rig_path(path: str, cwd: str) -> str:
    return os.path.normpath(os.path.join(cwd, os.path.expanduser(path)))


def cmd_send(args) -> int:
    """tar on stdout: the files that may leave the rig, then the facts (which file has which SHA-256, what was refused)."""
    sha, refused, missing, total = {}, [], [], 0
    with tarfile.open(fileobj=sys.stdout.buffer, mode="w|") as tar:
        for asked in (rig_path(p, args.cwd) for p in args.paths):
            if not os.path.lexists(asked):
                missing.append(asked)
                continue
            for path in walk(asked):
                if path in sha or not os.path.isfile(path):  # also: sockets, broken links
                    continue
                if why := path_reason(path) or _database_reason(path):
                    refused.append([path, why])
                    continue
                if (total := total + os.path.getsize(path)) > args.max_bytes:
                    refused.append([path, f"no room on the Mac: this call may copy {args.max_bytes >> 20} MB. Ask for less, or use `rig <command>`"])
                    break
                try:
                    with open(path, "rb") as f:
                        data, digest, size = spool(f)
                        mode = os.fstat(f.fileno()).st_mode
                except OSError as e:
                    refused.append([path, e.strerror or "not readable"])
                    continue
                if why := content_reason(data, path):  # the copy that is sent, not a later version
                    refused.append([path, why])
                    continue
                add(tar, path, data, size, mode)
                sha[path] = digest
        add_meta(tar, {"sha": sha, "refused": refused, "missing": missing})
    return 0


def _database_reason(path: str) -> str | None:
    if path.endswith(("-wal", "-shm", "-journal")) or os.path.exists(path + "-wal"):
        return "a live database: use `rig <command>`"
    return None


@functools.cache
def _protected() -> list[str]:
    import mc_isolate
    return mc_isolate.collect_host_protect_paths(HOME)


def _tracked(path: str) -> bool:
    d = os.path.dirname(path)
    while not os.path.isdir(d):
        d = os.path.dirname(d)
    return subprocess.run(["git", "-C", d, "ls-files", "--error-unmatch", "--", path], capture_output=True).returncode == 0


def _target_reason(dest: str, profile: str) -> str | None:
    """Why a job must not write this file on the rig, else None."""
    if not under(dest, (HOME, "/tmp")):
        return "outside the home folder and /tmp"
    if why := path_reason(dest):
        return why
    if os.path.isdir(dest):
        return "it is a folder on the rig"
    if "/.git/" in dest:
        return "a file inside .git"
    if why := _database_reason(dest):
        return why
    if profile and profile != "off":  # the same files that this job could write in its sandbox on the rig
        import mc_isolate
        home = os.path.realpath(HOME)
        if not under(dest, (f"{home}/{r}" for r in mc_isolate.HOME_RW_RELS)) \
                or under(dest, (f"{home}/{r}" for r in (*mc_isolate.HOME_RW_EXCEPT_RO_RELS, *mc_isolate.HOME_RW_EXCEPT_TMPFS_RELS))) \
                or under(dest, _protected()):
            return "read-only for this job on the rig (its sandbox profile)"
        if _tracked(dest):
            return "git tracks it: commit it on your branch"
    return None


def _members(tar: tarfile.TarFile) -> tuple[dict, Iterator[tuple[str, tarfile.TarInfo, io.IOBase]]]:
    first = tar.next()
    if first is None or first.name != META:
        raise SystemExit("mc_mac_files: no transfer facts")
    meta = json.load(tar.extractfile(first))

    def files():
        while (m := tar.next()) is not None:
            path = "/" + m.name
            if m.isfile() and path == os.path.normpath(path):
                yield path, m, tar.extractfile(m)
    return meta, files()


def _expire() -> None:
    """Delete the backups and unsent files of the last month's jobs, each by its own age."""
    for d in (*glob.glob(os.path.join(STATE, "*", "backup", "*")), *glob.glob(os.path.join(STATE, "*", "unsent-*")),
              *glob.glob(os.path.join(STATE, "*", "part-unsent-*"))):
        if time.time() - os.lstat(d).st_mtime > KEEP_DAYS * 86400:
            shutil.rmtree(d, ignore_errors=True)


def _take_file(path: str, m: tarfile.TarInfo, src, want: dict, args) -> list[str]:
    """[result, detail] of one file: written, same, newer or refused."""
    data, digest, _ = spool(src)
    dest = os.path.realpath(path)
    if digest != want.get("sha"):
        return ["refused", "the transfer is incomplete"]
    if why := _target_reason(dest, args.profile) or content_reason(data, path):
        return ["refused", why]
    now = sha_of(dest)
    if now == digest:
        return ["same", ""]
    if now != want.get("base"):
        return ["newer", "it changed on the rig after you read it" if want.get("base") else "it is already on the rig"]
    mode = m.mode
    if now:
        mode = os.stat(dest).st_mode
        keep = os.path.join(card_dir(args.card), "backup", str(time.time_ns()), dest.lstrip("/"))
        os.makedirs(os.path.dirname(keep), exist_ok=True)
        shutil.copy2(dest, keep)
    replace_file(dest, data, mode)
    return ["written", ""]


def cmd_take(args) -> int:
    """Write the files of the tar on stdin over the versions that the job read. JSON on stdout: {path: [result, detail]}."""
    out = {}
    os.makedirs(STATE, mode=0o700, exist_ok=True)
    with open(os.path.join(STATE, "put.lock"), "w") as lock, tarfile.open(fileobj=sys.stdin.buffer, mode="r|") as tar:
        fcntl.flock(lock, fcntl.LOCK_EX)
        _expire()
        meta, files = _members(tar)
        for path, m, src in files:
            try:
                out[path] = _take_file(path, m, src, meta["files"].get(path) or {}, args)
            except OSError as e:
                out[path] = ["refused", e.strerror or "not writable"]
    json.dump(out, sys.stdout)
    return 0


def cmd_store(args) -> int:
    """Keep the files of the tar on stdin in a private state folder and print its name. Nothing is applied. A file that
    rig-put refuses is kept too: it is the job's work, and it does not leave the rig again."""
    name = f"unsent-{time.time_ns()}"
    root, part = os.path.join(card_dir(args.card), name), os.path.join(card_dir(args.card), f"part-{name}")
    try:
        with tarfile.open(fileobj=sys.stdin.buffer, mode="r|") as tar:
            meta, files = _members(tar)
            left = set(meta["files"])
            for path, _m, src in files:
                os.makedirs(part, mode=0o700, exist_ok=True)
                replace_file(part + path, src, 0o600)
                left.discard(path)
        if left:
            raise SystemExit(f"mc_mac_files: the transfer ended before {len(left)} file(s)")
        os.rename(part, root)
    except BaseException:  # the sender tries again: a part must not look like the whole, and not stay
        shutil.rmtree(part, ignore_errors=True)
        raise
    print(root)
    return 0


def wip_commit(repo: str, worktree: str) -> tuple[str, list[str]]:
    """(commit with the uncommitted files of `worktree` on top of its HEAD, or "" when there are none; files left out).
    It works on copies of the worktree's HEAD and index, so nothing in the worktree changes, and git reads no file there
    that a sandboxed job could have changed to run a command on the host (mc_spawn_git.private_gitdir)."""
    import types

    import mc_spawn_git
    deps = types.SimpleNamespace(git=lambda where, *a, check=True: subprocess.run(
        ["git", "-C", where, *a], check=check, capture_output=True, text=True, errors="surrogateescape", timeout=60))
    try:
        with mc_spawn_git.private_gitdir(repo, worktree, deps=deps) as env:
            return _wip_commit(worktree, env)
    except (mc_spawn_git.UntrustedWorktree, RuntimeError, subprocess.SubprocessError, OSError, ValueError) as e:
        return "", [f"all uncommitted files ({str(getattr(e, 'stderr', '') or e).strip()[:300]})"]


def name_list(left: list[str]) -> str:
    """The first 20 entries for the job's prompt. A line break or bytes that are no UTF-8 in a file name are escaped."""
    return ", ".join(x if x.isprintable() else ascii(x) for x in left[:20]) + (f" and {len(left) - 20} more" if len(left) > 20 else "")


def _wip_commit(worktree: str, base_env: dict) -> tuple[str, list[str]]:
    def git(*a: str, data: str | None = None, env: dict | None = None) -> str:
        return subprocess.run(["git", "-c", "core.fsmonitor=false", "-C", worktree, *a], input=data, capture_output=True, text=True, errors="surrogateescape",
                              check=True, timeout=300, env={**base_env, **(env or {})}).stdout

    rows = git("status", "--porcelain=v1", "-z", "--untracked-files=all", "--no-renames").split("\0")
    paths, left = [], []
    package = lambda p: os.path.basename(p.rstrip("/")) in SKIP_DIRS  # noqa: E731  the job installs or links these itself
    ignored = [r[3:] for r in git("status", "--porcelain=v1", "-z", "--untracked-files=normal", "--ignored=traditional").split("\0") if r[:2] == "!!"]
    for row in filter(None, rows):
        p, full = row[3:], os.path.join(worktree, row[3:])
        if row[:2] == "??" and os.path.islink(full):
            if not package(p):
                left.append(f"{p} (a new link)")
            continue
        if not os.path.lexists(full) and row[0] == "A":
            left.append(f"{p} (added to the index, then deleted)")
            continue
        why = None
        if os.path.isdir(full) and not os.path.islink(full):
            why = "a folder with its own repo"
        elif os.path.isfile(full):
            why = path_reason(full) or ("larger than 50 MB" if os.path.getsize(full) > MAX_WIP_FILE else None) \
                or (None if os.access(full, os.R_OK) else "not readable")
        if why:
            left.append(f"{p} ({why})")
        else:
            paths.append(p)
    skipped = [f"{p} (git ignores it)" for p in ignored if not package(p)]
    if not paths:
        return "", left + skipped
    with tempfile.TemporaryDirectory() as d:
        env = {"GIT_INDEX_FILE": os.path.join(d, "index"), "GIT_LITERAL_PATHSPECS": "1"}
        git("read-tree", "HEAD", env=env)
        git("add", "-A", "--pathspec-from-file=-", "--pathspec-file-nul", data="\0".join(paths), env=env)
        for p in paths:  # the content that was added, not a later version of the file
            blob = subprocess.run(["git", "-C", worktree, "cat-file", "blob", f":{p}"], capture_output=True, env={**base_env, **env})
            if blob.returncode == 0 and (why := content_reason(io.BytesIO(blob.stdout), p)):
                git("reset", "-q", "HEAD", "--", p, env=env)
                left.append(f"{p} ({why})")
        tree = git("write-tree", env=env).strip()
    if tree == git("rev-parse", "HEAD^{tree}").strip():
        return "", left + skipped
    return git("-c", "user.name=mc-mac-worker", "-c", "user.email=mc-mac-worker@localhost", "commit-tree", tree, "-p", "HEAD", "-m", f"wip: uncommitted files of {worktree}").strip(), left + skipped


# --- the Mac --------------------------------------------------------------------------------------------------------
class Job:
    """The copies of rig files of one job: <root>/<full path>, and their base versions in <root>.json."""

    def __init__(self, args):
        self.args, self.root = args, args.root.rstrip("/")
        os.makedirs(self.root, exist_ok=True)
        self.lock = open(self.root + ".lock", "w")
        fcntl.flock(self.lock, fcntl.LOCK_EX)
        try:
            with open(self.root + ".json", encoding="utf-8") as f:
                self.base = json.load(f)
        except FileNotFoundError:
            self.base = {}

    def save_base(self) -> None:
        with open(self.root + ".json.new", "w", encoding="utf-8") as f:
            json.dump(self.base, f)
        os.replace(self.root + ".json.new", self.root + ".json")

    def rig(self, cmd: str, *rest: str, **kw) -> subprocess.Popen:
        line = shlex.join(["python3", self.args.tool, cmd, *rest])
        return subprocess.Popen(["ssh", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes", "-o", "ConnectTimeout=10",
                                 "-o", "ServerAliveInterval=30", "-o", "ServerAliveCountMax=3", self.args.rig_host, line], **kw)

    def merge_copy(self, path: str) -> bool:
        return path.endswith(".rig") and path[:-4] in self.base

    def changed(self) -> list[str]:
        """Rig paths of the files that are new or differ from their base. `<file>.rig` is the rig's version for a merge."""
        out = []
        for p in walk(self.root, frozenset()):
            path = p[len(self.root):]
            if os.path.isfile(p) and not self.merge_copy(path) and sha_of(p) != self.base.get(path):
                out.append(path)
        return out

    def get(self, paths: list[str]) -> int:
        have = sum(os.path.getsize(p) for p in walk(self.root) if os.path.isfile(p))
        room = max(0, min(MAX_BYTES - have, shutil.disk_usage(self.root).free - KEEP_FREE))
        proc = self.rig("send", "--cwd", self.args.cwd, "--max-bytes", str(room), "--", *paths, stdout=subprocess.PIPE)
        meta, new = {}, {}
        with tarfile.open(fileobj=proc.stdout, mode="r|") as tar:
            while (m := tar.next()) is not None:
                if m.name == META:
                    meta = json.load(tar.extractfile(m))
                    continue
                path = os.path.normpath("/" + m.name)
                data, digest, _ = spool(tar.extractfile(m))
                here = self.root + path
                mine = sha_of(here)
                if mine is None or mine == self.base.get(path) or mine == digest:
                    replace_file(here, data, m.mode | 0o600)
                    note = here
                elif digest == self.base.get(path):
                    note = f"{here} (your changes stay; the rig has the version that you read)"
                else:
                    replace_file(here + ".rig", data, m.mode | 0o600)
                    note = f"{here}.rig (the newer version of the rig: merge it into {here}, delete {here}.rig, then rig-put)"
                new[path] = digest
                print(note)
        if proc.wait() or not meta:
            print("rig-get: the rig did not answer completely", file=sys.stderr)
            return 1
        for gone in meta["missing"]:  # deleted on the rig: a changed copy here is a new file for rig-put
            self.base = {k: v for k, v in self.base.items() if not under(k, (gone,))}
            print(f"rig-get: not on the rig: {gone}", file=sys.stderr)
        self.base.update(new)
        self.save_base()
        for path, why in meta["refused"]:
            print(f"rig-get: not copied: {path}: {why}", file=sys.stderr)
        return EXIT_REFUSED if meta["refused"] or meta["missing"] else 0

    def named(self, path: str) -> str:
        """The rig path that an argument means: a copy below the root, or a path of the rig."""
        full = os.path.abspath(os.path.expanduser(path))
        if full.startswith(self.root + "/"):
            return full[len(self.root):]
        return rig_path(path, self.args.cwd)

    def tar(self, proc: subprocess.Popen, paths: list[str]) -> None:
        facts, data = {}, {}
        for p in paths:
            with open(self.root + p, "rb") as f:
                data[p], digest, size = spool(f)
                facts[p] = {"base": self.base.get(p), "sha": digest, "size": size, "mode": os.fstat(f.fileno()).st_mode}
        try:
            with tarfile.open(fileobj=proc.stdin, mode="w|") as tar:
                add_meta(tar, {"files": facts})
                for p in paths:
                    add(tar, p, data[p], facts[p]["size"], facts[p]["mode"])
            proc.stdin.close()
        except BrokenPipeError:
            pass
        self.sent = {p: v["sha"] for p, v in facts.items()}

    def put(self, paths: list[str], as_path: str = "") -> int:
        if as_path:
            if len(paths) != 1 or not os.path.isfile(paths[0]):
                print("rig-put: --as needs one file", file=sys.stderr)
                return 2
            to = self.named(as_path)
            with open(paths[0], "rb") as f:
                replace_file(self.root + to, f, os.fstat(f.fileno()).st_mode)
            paths = [to]
        changed = self.changed()
        asked = [self.named(p) for p in paths]
        for p in asked:
            if not os.path.lexists(self.root + p):
                print(f"rig-put: no copy here: {self.root}{p}", file=sys.stderr)
                return 2
        send = [p for p in changed if not asked or under(p, asked)]
        if waits := [p for p in send if os.path.exists(f"{self.root}{p}.rig")]:
            for p in waits:
                print(f"rig-put: NOT sent: {p}: merge {self.root}{p}.rig into it, then delete that .rig file", file=sys.stderr)
            return EXIT_NEWER
        if not send:
            print("rig-put: nothing changed")
            return 0
        proc = self.rig("take", "--card", self.args.card, "--profile", self.args.profile, stdin=subprocess.PIPE, stdout=subprocess.PIPE)
        self.tar(proc, send)
        raw = proc.stdout.read()
        if proc.wait():
            print("rig-put: the rig did not answer; run rig-put again", file=sys.stderr)
            return 1
        rc = 0
        for p, (result, why) in json.loads(raw).items():
            if result in ("written", "same"):
                self.base[p] = self.sent[p]
                print(f"on the rig: {p}")
            else:
                rc = max(rc, EXIT_NEWER if result == "newer" else EXIT_REFUSED)
                more = f". Nothing was overwritten: rig-get {shlex.quote(p)}, merge, rig-put" if result == "newer" else ""
                print(f"rig-put: NOT written: {p}: {why}{more}", file=sys.stderr)
        self.save_base()
        return rc

    def unsent(self, folder: str) -> list[str]:
        """The files of the start folder that are not on the rig. A folder with its own repo is one entry that ends in "/"."""
        done, out = set(self.base.values()), []
        for d, dirs, files in os.walk(folder):
            if d != folder and ".git" in (*dirs, *files):  # a clone: its work goes through its own repo
                out.append(os.path.relpath(d, folder) + "/")
                dirs[:] = []
                continue
            dirs[:] = sorted(x for x in dirs if x not in SKIP_DIRS and not (x.startswith(".") and x.endswith("_cache")))
            out += [os.path.relpath(f"{d}/{f}", folder) for f in sorted(files)
                    if os.path.isfile(f"{d}/{f}") and sha_of(f"{d}/{f}") not in done]  # to open a FIFO would wait
        return out

    def save(self, start: str = "") -> int:
        """Print the folder on the rig that now holds the unsent files; print nothing when there are none. `start`: the
        start folder of a job without a repo; its files go below /start-folder."""
        for rel in self.unsent(start) if start else ():
            if os.path.isfile(f"{start}/{rel}"):
                to = f"{self.root}/start-folder/{rel}"
                os.makedirs(os.path.dirname(to), exist_ok=True)
                os.replace(f"{start}/{rel}", to)  # /tmp is memory there: no second copy
        if not (paths := self.changed()):
            return 0
        proc = self.rig("store", "--card", self.args.card, stdin=subprocess.PIPE)
        self.tar(proc, paths)
        return proc.wait()


_READ_VERBS = frozenset({"status", "show", "cat", "help", "is-active", "is-enabled", "is-failed", "is-system-running", "get-default"})
_BOT_RESTART = re.compile(r"\S*/restart-when-idle\.sh")


def unit_change(words: list[str]) -> str | None:
    """The part of a `rig` command that changes systemd units, else None. All words are read, also those of `bash -c`."""
    if words and os.path.basename(words[0]) in ("grep", "rg"):
        return None
    if words and os.path.basename(words[0]) == "systemd-run" and len(words) > 2 and any(
            _BOT_RESTART.fullmatch(w) and all(re.fullmatch(r"[0-9a-f]{1,40}", x) for x in words[n + 1:]) and len(words) - n <= 2
            for n, w in enumerate(words)) and not re.search(r"[;&|`$\n]", " ".join(words)):
        return None  # the queued restart of the bot, which checks the pipeline of the commit itself
    for m in re.finditer(r"(?<![\w.-])(systemctl|systemd-run|busctl)(?![\w.-])([^;&|\n`)\"']*)", " ".join(words)):
        verb = next((w for w in re.sub(r"\s-(?:[pnotHM]|-property|-lines|-output|-type|-state|-host|-machine)\s+\S+", " ", " " + m[2]).split()
                     if not w.startswith("-")), "status")
        if m[1] != "systemctl" or not (verb in _READ_VERBS or verb.startswith("list-")):
            return m[0].strip()
    return None


def _shell_words(script: str) -> list[str]:
    """The words of a shell script; each operator is a word, and a quoted text is one word."""
    comment = r"""('[^']*'|"(?:\\.|[^"\\])*"|\\.)|(?<![^\s;&|()])#.*"""  # an apostrophe in a comment opens no quote
    script = re.sub(comment, lambda m: m[1] or "", script).replace("\n", " ; ")
    lex = shlex.shlex(script, posix=True, punctuation_chars="();<>|&`")
    lex.whitespace_split, lex.commenters = True, ""
    try:
        return list(lex)
    except ValueError:  # an open quote, as in a here-document
        return re.findall(r"[;&|()<>`]+|[^\s;&|()<>`]+", script)


def login_change(words: list[str], in_script: bool = False) -> str | None:
    """The `gh auth` or `glab auth` part of a `rig` command that changes or prints the login of the rig, else None.
    A test on the Mac ran `gh auth logout` with a temporary HOME; the `gh` of the job sent it to the rig, and every job
    there lost GitHub (2026-12-28). Only `auth status` without the token passes. `gh`, `auth` and `logout` count as three
    words in a row, after any prefix; a title that names the command is one word. This stops accidents, not intent."""
    for n, word in enumerate(words):
        name = os.path.basename(word)
        if name in ("gh", "glab") and words[n + 1:n + 2] == ["auth"]:
            end = next((k for k in range(n + 2, len(words)) if re.fullmatch(r"[;&|()<>`]+", words[k])), len(words))
            rest = words[n + 2:end]
            verb = next((w for w in rest if not w.startswith("-")), "status")
            if verb != "status" or any(re.fullmatch(r"-[a-zA-Z]*t[a-zA-Z]*|--show-token(=.*)?", w) for w in rest):
                return f"{name} auth {verb}"
        scripts = re.split(r"\$\(|`", word)[1:] if in_script else []  # a command inside a quoted text
        if name in ("bash", "sh", "zsh"):
            c = next((k for k in range(n + 1, len(words)) if re.fullmatch(r"-[a-z]*c[a-z]*", words[k])), len(words))
            scripts += [w for w in words[c + 1:] if not w.startswith("-")][:1]
        for script in scripts:
            if bad := login_change(_shell_words(script), True):
                return bad
    return None


def main(argv: list[str] | None = None) -> int:
    for out in (sys.stdout, sys.stderr):
        out.reconfigure(errors="backslashreplace")
    argv = sys.argv[1:] if argv is None else argv
    if argv[:1] == ["login"]:
        if bad := login_change(argv[1:]):
            print(f"rig: refused: `{bad}`: all jobs on the rig share this login, and it must not be printed", file=sys.stderr)
        return 2 if bad else 0
    if argv[:1] == ["units"]:
        if bad := unit_change(argv[1:]):
            print(f"rig: refused: `{bad}`: this job cannot change systemd units, as in its sandbox on the rig. "
                  "Ask the host: mc field <card> hostStep \"<step>\"", file=sys.stderr)
        return 2 if bad else 0
    ap = argparse.ArgumentParser(prog="mc_mac_files", description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("cmd", choices=("get", "put", "changed", "unsent", "save", "send", "take", "store"))
    ap.add_argument("paths", nargs="*")
    ap.add_argument("--as", dest="as_path", default="")
    ap.add_argument("--root", default="", help="the folder on the Mac that holds the copies")
    ap.add_argument("--tool", default="", help="the path of this file on the rig")
    ap.add_argument("--rig-host", default="omarchy-rig")
    ap.add_argument("--cwd", default=HOME, help="the rig folder where relative paths start")
    ap.add_argument("--card", default="")
    ap.add_argument("--max-bytes", type=int, default=MAX_BYTES)
    ap.add_argument("--start", default="", help="save: also the files of this start folder of a job without a repo")
    ap.add_argument("--profile", default="off", help="the job's sandbox profile on the rig")
    args = ap.parse_intermixed_args(argv)
    if args.cmd in ("send", "take", "store"):
        return {"send": cmd_send, "take": cmd_take, "store": cmd_store}[args.cmd](args)
    job = Job(args)
    if args.cmd == "save":
        return job.save(args.start)
    if args.cmd == "unsent":
        out = job.unsent(args.paths[0])
        print("\n".join(out if len(out) <= 20 else [*out[:20], f"... and {len(out) - 20} more"]), end="")
        return 0
    if args.cmd == "changed":
        print("\n".join(job.changed()), end="")
        return 0
    if args.cmd == "put":
        return job.put(args.paths, args.as_path)
    if not args.paths:
        ap.error("rig-get needs a path")
    return job.get(args.paths)


if __name__ == "__main__":
    raise SystemExit(main())
