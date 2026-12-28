"""Old environment names (card chief-internal-rename): a job, a unit or a shell that started before the rename still
sets FM_X, FIRSTMATE_X or OMP_FM_X. Import this module first in a command. The import moves each old name to its new
name (MC_X, CHIEF_X, OMP_MC_X), so the rest of the code and every child process see one name only.

When both names are set, the old name wins: each new process removes the old names, so an old name beside a new one was
set later, by an old script (`FM_DIR=/tmp/x fm ...`). The new name can be the inherited live value."""

import os
import re
from collections.abc import MutableMapping

# mc_isolate exports these under both names to a pane or sandbox, so an old name there says nothing about the order: a
# new name that is set wins.
LAUNCHER = ("MC_ISOLATE", "MC_AUTOGRIND_ISOLATED", "MC_CAPABILITY_PROFILE", "MC_TAILSCALE_",
            "MC_PUSH_BROKER_", "MC_GH_TOKEN_FILE")

_WORDS = (("FM", "MC"), ("FIRSTMATE", "CHIEF"))


def new_name(key: str) -> str:
    """The environment name after the rename: MC_X for FM_X, OMP_BOT_CHIEF_PANE for OMP_BOT_FIRSTMATE_PANE."""
    for old, new in _WORDS:
        key = re.sub(rf"(?:(?<=_)|^){old}(?=_|$)", new, key)
    return key


def adopt(env: MutableMapping[str, str]) -> None:
    """Move the old names in `env` to the new names, in place."""
    for key in [k for k in env if new_name(k) != k]:
        val, new = env.pop(key), new_name(key)
        if new not in env or not new.startswith(LAUNCHER):
            env[new] = val


adopt(os.environ)
