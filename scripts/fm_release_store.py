#!/usr/bin/env python3
"""Host-only release records for elevated sandbox profiles (card bwrap-elevated-profile-release-store, H5 of
bwrap-harden-review-4).

The card fields `risk` and `autostart` live in items.json, which a sandboxed job can write. A job could therefore
give its own card `risk service-deploy|ingest-install` + `autostart 1` and get an elevated profile at its next start.
The proof of a release now lives in RELEASES_DIR (~/.local/state/fm-spawn/releases/<card>.<profile>.json). The
fm-isolate bwrap profile binds ~/.local/state/fm-spawn read-only (HOME_RW_EXCEPT_RO_RELS), so only a host process
(FIRSTMATE `fm field`, fm-autogrind on the host) can write a record. fm_isolate.profile_for_card and fm-autogrind
grant an elevated profile only when the card fields AND a matching record agree.

CLI (host): fm_release_store.py grant <card> <profile> [--by WHO] | revoke <card> | show <card>
"""
from __future__ import annotations

import json
import os
import re
import stat
import sys
import time
from typing import Any

ELEVATED_PROFILES = ("service-deploy", "ingest-install")
_ON = ("1", "true", "yes", "on")
_CARD_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,159}$")


def releases_dir(home: str | None = None) -> str:
    # No environment override: a host process whose env a job influenced must not read records from a writable dir.
    return os.path.join(home or os.path.expanduser("~"), ".local", "state", "fm-spawn", "releases")


def _path(card: str, profile: str, home: str | None = None) -> str | None:
    if not _CARD_RE.match(card or "") or profile not in ELEVATED_PROFILES:
        return None
    return os.path.join(releases_dir(home), f"{card}.{profile}.json")


def in_sandbox() -> bool:
    return os.environ.get("FM_ISOLATE_ACTIVE") == "1"


def is_released(card: str, profile: str, home: str | None = None) -> bool:
    """True when a host-written record releases `profile` for `card`. A symlink, a file or dir owned by another
    user, a group/world-writable file or dir, or a record whose card/profile differ does not count."""
    p = _path(card, profile, home)
    if not p:
        return False
    uid = os.getuid()
    try:
        dst = os.lstat(os.path.dirname(p))
        if not stat.S_ISDIR(dst.st_mode) or dst.st_uid != uid or dst.st_mode & 0o022:
            return False
        st = os.lstat(p)
        if not stat.S_ISREG(st.st_mode) or st.st_uid != uid or st.st_mode & 0o022 or st.st_nlink != 1:
            return False
        fd = os.open(p, os.O_RDONLY | os.O_NOFOLLOW)
        with os.fdopen(fd) as f:
            fst = os.fstat(f.fileno())  # the opened file, not the name checked above
            if (fst.st_dev, fst.st_ino) != (st.st_dev, st.st_ino) or fst.st_nlink != 1:
                return False
            rec = json.load(f)
    except (OSError, ValueError):
        return False
    return isinstance(rec, dict) and rec.get("card") == card and rec.get("profile") == profile


def card_profile_released(card: dict[str, Any] | None, profile: str, home: str | None = None) -> bool:
    """Card field `autostart` on AND a host record for (card id, profile)."""
    c = card or {}
    if str(c.get("autostart") or "").strip().lower() not in _ON:
        return False
    return is_released(str(c.get("id") or ""), profile, home)


def grant(card: str, profile: str, by: str = "host", home: str | None = None) -> str:
    """Write the record. Raises PermissionError inside the job sandbox (the bwrap bind makes the dir read-only too)."""
    if in_sandbox():
        raise PermissionError("release records are written only on the host (FM_ISOLATE_ACTIVE=1)")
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
        raise PermissionError("release records are changed only on the host (FM_ISOLATE_ACTIVE=1)")
    n = 0
    for prof in ELEVATED_PROFILES:
        p = _path(card, prof, home)
        if p and os.path.lexists(p):
            os.unlink(p)
            n += 1
    return n


def _marker(card: str, home: str | None = None) -> str | None:
    return os.path.join(releases_dir(home), f"{card}.risk") if _CARD_RE.match(card or "") else None


def host_risk(card: str, home: str | None = None) -> str:
    """The risk a HOST `fm field <id> risk` last wrote (releases/<card>.risk). items.json alone is job-writable."""
    p = _marker(card, home)
    if not p:
        return ""
    try:
        st = os.lstat(p)
        if not stat.S_ISREG(st.st_mode) or st.st_uid != os.getuid() or st.st_mode & 0o022 or st.st_nlink != 1:
            return ""
        fd = os.open(p, os.O_RDONLY | os.O_NOFOLLOW)
        with os.fdopen(fd) as f:
            return f.read(64).strip().lower()
    except OSError:
        return ""


def set_host_risk(card: str, risk: str, home: str | None = None) -> str:
    """Record the risk a host `fm field risk` wrote. Returns a note; never raises."""
    try:
        if in_sandbox():
            raise PermissionError("FM_ISOLATE_ACTIVE=1")
        p = _marker(card, home)
        if not p:
            raise ValueError(f"bad card id {card!r}")
        if not risk:
            if os.path.lexists(p):
                os.unlink(p)
            return ""
        os.makedirs(os.path.dirname(p), mode=0o700, exist_ok=True)
        tmp = f"{p}.tmp{os.getpid()}"
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
        with os.fdopen(fd, "w") as f:
            f.write(risk)
        os.replace(tmp, p)
        return ""
    except (OSError, ValueError) as e:
        return f"host risk marker NOT written ({e})"


def sync_card(card: dict[str, Any], by: str = "fm field", home: str | None = None, *, grant_ok: bool = True) -> str:
    """After a host `fm field` change of risk/autostart: revoke every record when autostart is off and every record of
    another profile than the current risk; with grant_ok (the command set autostart) record the current elevated risk.
    Returns a short note; never raises."""
    cid = str(card.get("id") or "")
    try:
        if str(card.get("autostart") or "").strip().lower() not in _ON:
            n = revoke(cid, home)
            return f"release records revoked: {n}" if n else ""
        risk = str(card.get("risk") or "").strip().lower()
        stale = 0
        for p in ELEVATED_PROFILES:  # a risk change drops the release of the old profile
            path = _path(cid, p, home)
            if p != risk and path and os.path.lexists(path):
                os.unlink(path)
                stale += 1
        # Only the host setting `autostart` itself grants (grant_ok). A risk change never grants: a job could have
        # written autostart into items.json first (diff review of card bwrap-elevated-profile-release-store).
        if risk in ELEVATED_PROFILES and grant_ok:
            # The risk must come from a host `fm field risk` (marker), not from a job's write to items.json.
            if host_risk(cid, home) != risk:
                return (f"release NOT recorded: risk {risk} was not set on the host; run `fm field {cid} risk {risk}` "
                        f"on the host first, then `fm field {cid} autostart 1`")
            grant(cid, risk, by=by, home=home)
            return f"release recorded: {risk} (host-only store)"
        return f"release records revoked: {stale}" if stale else ""
    except (OSError, ValueError) as e:
        return f"release record NOT written ({e}); a sandboxed job cannot release its own card"


def main(argv: list[str]) -> int:
    if len(argv) >= 3 and argv[0] == "grant":
        by = argv[argv.index("--by") + 1] if "--by" in argv else "host"
        print(grant(argv[1], argv[2], by=by))
        return 0
    if len(argv) == 2 and argv[0] == "revoke":
        print(f"revoked {revoke(argv[1])}")
        return 0
    if len(argv) == 2 and argv[0] == "show":
        for prof in ELEVATED_PROFILES:
            print(f"{prof}: {'released' if is_released(argv[1], prof) else '-'}")
        return 0
    print(__doc__, file=sys.stderr)
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
