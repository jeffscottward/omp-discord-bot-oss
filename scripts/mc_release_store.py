#!/usr/bin/env python3
"""Host-only release records for elevated sandbox profiles (card bwrap-elevated-profile-release-store, H5 of
bwrap-harden-review-4).

The card fields `risk` and `autostart` live in items.json, which a sandboxed job can write. A job could therefore
give its own card `risk service-deploy|ingest-install` + `autostart 1` and get an elevated profile at its next start.
The proof of a release now lives in RELEASES_DIR (~/.local/state/mc-spawn/releases/<card>.<profile>.json). The
mc-isolate bwrap profile binds ~/.local/state/mc-spawn read-only (HOME_RW_EXCEPT_RO_RELS), so only a host process
(Chief `mc field`, mc-autogrind on the host) can write a record. mc_isolate.profile_for_card and mc-autogrind
grant an elevated profile only when the card fields AND a matching record agree.

CLI (host): mc_release_store.py grant <card> <profile> [--by WHO] | revoke <card> | show <card>
"""
from __future__ import annotations

import contextlib
import fcntl
import json
import os
import re
import stat
import sys
import time
from collections.abc import Iterator
from typing import Any

sys.path.insert(0, os.path.dirname(os.path.realpath(__file__)))
import mc_env  # noqa: E402,F401  (first: it moves the old FM_ names; old-name-ok)

ELEVATED_PROFILES = ("service-deploy", "ingest-install")
RELEASE_STEP_ENV = "MC_RELEASE_STEP"  # "1": mc-autogrind runs this `mc field` as one step of an owner's Release pick
PICK_AT_ENV = "MC_RELEASE_PICK_AT"  # epoch ms of that pick: `mc field` refuses the step when a hold is not older
_ON = ("1", "true", "yes", "on")
_CARD_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,159}$")


def releases_dir(home: str | None = None) -> str:
    # No environment override: a host process whose env a job influenced must not read records from a writable dir.
    return os.path.join(home or os.path.expanduser("~"), ".local", "state", "mc-spawn", "releases")


def _path(card: str, profile: str, home: str | None = None) -> str | None:
    if not _CARD_RE.match(card or "") or profile not in ELEVATED_PROFILES:
        return None
    return os.path.join(releases_dir(home), f"{card}.{profile}.json")


def in_sandbox() -> bool:
    return os.environ.get("MC_ISOLATE_ACTIVE") == "1"


def _record(card: str, profile: str, home: str | None = None) -> dict[str, Any] | None:
    """The host-written record that releases `profile` for `card`, else None. A symlink, a file or dir owned by another
    user, a group/world-writable file or dir, or a record whose card/profile differ does not count."""
    p = _path(card, profile, home)
    if not p:
        return None
    uid = os.getuid()
    try:
        dst = os.lstat(os.path.dirname(p))
        if not stat.S_ISDIR(dst.st_mode) or dst.st_uid != uid or dst.st_mode & 0o022:
            return None
        st = os.lstat(p)
        if not stat.S_ISREG(st.st_mode) or st.st_uid != uid or st.st_mode & 0o022 or st.st_nlink != 1:
            return None
        fd = os.open(p, os.O_RDONLY | os.O_NOFOLLOW)
        with os.fdopen(fd) as f:
            fst = os.fstat(f.fileno())  # the opened file, not the name checked above
            if (fst.st_dev, fst.st_ino) != (st.st_dev, st.st_ino) or fst.st_nlink != 1:
                return None
            rec = json.load(f)
    except (OSError, ValueError):
        return None
    return rec if isinstance(rec, dict) and rec.get("card") == card and rec.get("profile") == profile else None


def is_released(card: str, profile: str, home: str | None = None) -> bool:
    """True when a trusted host-written record releases `profile` for `card` (see _record)."""
    return _record(card, profile, home) is not None


def granted_at(card: str, home: str | None = None) -> int:
    """Epoch ms (end of the second) of the newest trusted release record of `card`, 0 when there is none. A Release pick
    that is not newer was used by that release, also when a sandboxed job cleared `autostart` since."""
    ats = [(_record(card, prof, home) or {}).get("at") for prof in ELEVATED_PROFILES]
    return max((at * 1000 + 999 for at in ats if isinstance(at, int) and not isinstance(at, bool)), default=0)


def card_profile_released(card: dict[str, Any] | None, profile: str, home: str | None = None) -> bool:
    """Card field `autostart` on AND a host record for (card id, profile)."""
    c = card or {}
    if str(c.get("autostart") or "").strip().lower() not in _ON:
        return False
    return is_released(str(c.get("id") or ""), profile, home)


def grant(card: str, profile: str, by: str = "host", home: str | None = None) -> str:
    """Write the record. Raises PermissionError inside the job sandbox (the bwrap bind makes the dir read-only too)."""
    if in_sandbox():
        raise PermissionError("release records are written only on the host (MC_ISOLATE_ACTIVE=1)")
    p = _path(card, profile, home)
    if not p:
        raise ValueError(f"bad card id or profile: {card!r} {profile!r}")
    d = os.path.dirname(p)
    os.makedirs(d, mode=0o700, exist_ok=True)
    tmp = f"{p}.tmp{os.getpid()}"
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, "w") as f:
        json.dump({"card": card, "profile": profile, "by": by, "at": int(time.time())}, f)
    os.replace(tmp, p)
    return p


def revoke(card: str, home: str | None = None) -> int:
    if in_sandbox():
        raise PermissionError("release records are changed only on the host (MC_ISOLATE_ACTIVE=1)")
    n = 0
    for prof in ELEVATED_PROFILES:
        p = _path(card, prof, home)
        if p and os.path.lexists(p):
            os.unlink(p)
            n += 1
    return n


def _marker(card: str, home: str | None = None, kind: str = "risk") -> str | None:
    return os.path.join(releases_dir(home), f"{card}.{kind}") if _CARD_RE.match(card or "") else None


def _read_marker(p: str) -> str | None:
    """The text of a host-written marker, or None when it is missing or not trusted."""
    try:
        st = os.lstat(p)
        if not stat.S_ISREG(st.st_mode) or st.st_uid != os.getuid() or st.st_mode & 0o022 or st.st_nlink != 1:
            return None
        fd = os.open(p, os.O_RDONLY | os.O_NOFOLLOW)
        with os.fdopen(fd) as f:
            return f.read(64).strip().lower()
    except (OSError, ValueError):
        return None


def _write_marker(p: str, text: str) -> None:
    os.makedirs(os.path.dirname(p), mode=0o700, exist_ok=True)
    tmp = f"{p}.tmp{os.getpid()}"
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, "w") as f:
        f.write(text)
    os.replace(tmp, p)


def host_risk(card: str, home: str | None = None) -> str:
    """The risk a HOST `mc field <id> risk` last wrote (releases/<card>.risk). items.json alone is job-writable."""
    p = _marker(card, home)
    return (_read_marker(p) or "") if p else ""


def pick_held(card: str, home: str | None = None) -> bool:
    """True when this command is a step of a Release pick (PICK_AT_ENV) that the host took back since."""
    at = os.environ.get(PICK_AT_ENV, "")
    held = held_at(card, home)
    return bool(at and held) and (not at.isdecimal() or int(at) <= held)


def set_host_risk(card: str, risk: str, home: str | None = None) -> str:
    """Record the risk a host `mc field risk` wrote. Returns a note; never raises."""
    try:
        if in_sandbox():
            raise PermissionError("MC_ISOLATE_ACTIVE=1")
        p = _marker(card, home)
        if not p:
            raise ValueError(f"bad card id {card!r}")
        if not risk:
            if os.path.lexists(p):
                os.unlink(p)
            return ""
        _write_marker(p, risk)
        return ""
    except (OSError, ValueError) as e:
        return f"host risk marker NOT written ({e})"


def hold(card: str, home: str | None = None, at: int | None = None) -> None:
    """Record that the host took the release of `card` back now, or (epoch ms `at`) that picks up to that time are used.
    `at` never moves a later or untrusted hold back (see held_at)."""
    if in_sandbox():
        raise PermissionError("release records are changed only on the host (MC_ISOLATE_ACTIVE=1)")
    p = _marker(card, home, "held")
    if p and (at is None or at > held_at(card, home)):
        _write_marker(p, str(int(time.time() * 1000) if at is None else at))


def held_at(card: str, home: str | None = None) -> float:
    """Epoch ms of the last time the host took a release back (releases/<card>.held): `mc field <id> autostart -`, a risk
    change that lowered the card or dropped a record, or `revoke`. It is the grant time of the dropped record when a risk change finds
    autostart off already, or when autogrind applies a Release pick (RELEASE_STEP_ENV). 0 when there was none.
    mc-autogrind ignores a Release pick that is not newer. A marker that cannot be trusted holds every pick (infinity)."""
    p = _marker(card, home, "held")
    if not p or not os.path.lexists(p):
        return 0
    text = _read_marker(p) or ""
    return int(text) if text.isdecimal() else float("inf")


def sync_card(card: dict[str, Any], by: str = "mc field", home: str | None = None, *, grant_ok: bool = True,
              was: tuple[str, ...] = ()) -> str:
    """After a host `mc field` change of risk/autostart: revoke every record when autostart is off and every record of
    another profile than the current risk; with grant_ok (the command set autostart) record the current elevated risk,
    or the time autostart was cleared (held_at). `was` = the risks before a risk change (card field and host marker): a
    change away from an elevated one, or to a risk that is not elevated, holds every pick made so far.
    Returns a short note; never raises."""
    cid = str(card.get("id") or "")
    try:
        on = str(card.get("autostart") or "").strip().lower() in _ON
        risk = str(card.get("risk") or "").strip().lower()
        # autogrind applies a Release pick with these commands: that pick must still count when a step fails.
        step = os.environ.get(RELEASE_STEP_ENV) == "1"
        paths = {p: _path(cid, p, home) for p in ELEVATED_PROFILES}
        drop = [p for p, path in paths.items() if path and os.path.lexists(path) and (not on or p != risk)]
        lowered = not grant_ok and not step and (risk not in ELEVATED_PROFILES or any(w in ELEVATED_PROFILES and w != risk for w in was))
        taken_back = grant_ok and not on
        failed = None
        # The hold comes first: without it the used pick would release again once the record is gone.
        try:
            if taken_back or (lowered and not in_sandbox()) or (drop and on and not step):
                hold(cid, home)
            elif drop:  # the dropped release used the picks up to its grant time, a newer pick still counts
                hold(cid, home, at=granted_at(cid, home) or None)
        except (OSError, ValueError) as e:
            failed = e
        if in_sandbox() and not on:
            raise failed or PermissionError("release records are changed only on the host (MC_ISOLATE_ACTIVE=1)")
        if failed and not taken_back:
            drop = [p for p in drop if p != risk]  # the record of this risk stays: it keeps the used pick used
        for p in drop:
            os.unlink(str(paths[p]))
        n = f"release records revoked: {len(drop)}" if drop else ""
        if failed:
            return f"hold NOT written ({failed}): an earlier Release pick can still count" + (f"; {n}" if n else "")
        # Only the host setting `autostart` itself grants (grant_ok). A risk change never grants: a job could have
        # written autostart into items.json first (diff review of card bwrap-elevated-profile-release-store).
        if on and risk in ELEVATED_PROFILES and grant_ok:
            # The risk must come from a host `mc field risk` (marker), not from a job's write to items.json.
            if host_risk(cid, home) != risk:
                return (f"release NOT recorded: risk {risk} was not set on the host; run `mc field {cid} risk {risk}` "
                        f"on the host first, then `mc field {cid} autostart 1`")
            grant(cid, risk, by=by, home=home)
            return f"release recorded: {risk} (host-only store)"
        return n
    except (OSError, ValueError) as e:
        return f"release record NOT written ({e}); a sandboxed job cannot release its own card"


@contextlib.contextmanager
def _tracker_lock() -> Iterator[None]:
    """The lock of the live tracker, which `mc field` holds while it checks the hold and writes a release."""
    p = os.path.expanduser("~/Documents/reports/web/chief/items.json.lock")
    if not os.path.isdir(os.path.dirname(p)):
        yield
        return
    with open(p, "a+") as lk:
        fcntl.flock(lk, fcntl.LOCK_EX)
        yield


def main(argv: list[str]) -> int:
    if len(argv) >= 3 and argv[0] == "grant":
        by = argv[argv.index("--by") + 1] if "--by" in argv else "host"
        print(grant(argv[1], argv[2], by=by))
        return 0
    if len(argv) == 2 and argv[0] == "revoke":
        with _tracker_lock():
            n = revoke(argv[1])
            hold(argv[1])
        print(f"revoked {n}")
        return 0
    if len(argv) == 2 and argv[0] == "show":
        for prof in ELEVATED_PROFILES:
            print(f"{prof}: {'released' if is_released(argv[1], prof) else '-'}")
        return 0
    print(__doc__, file=sys.stderr)
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
