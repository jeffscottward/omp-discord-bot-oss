"""Shared E2BIG pre-flight context measurement and Antigravity model helpers (card fix-agy-e2big-0005-live).

Used by both `scripts/fm-spawn` and `kit/bin/firstmate-sweep` (symlinked as `kit/bin/fm_e2big.py`).
Keep non-executable (0644) so kit/install.sh and bot-install do not link it into ~/.local/bin.
"""
import os
import re
import sys

# Card neon-first-e2big-root-fix: OMP 19.x sends system prompts to agy over ACP stdin, not argv.
# Real E2BIG crashes came from oversized `<cwd>/.env` values (>128 KiB MAX_ARG_STRLEN), now scrubbed
# at OMP startup by `kit/omp-extensions/e2big-env-guard.ts`. Default context preflight is 0 (off);
# set `FM_SPAWN_E2BIG_CONTEXT_MAX_BYTES=<N>` to re-enable an explicit ceiling, while runtime E2BIG
# retry in `src/jobs/omp.ts` and `kit/bin/fm-stallheal` remains active as a safety net.
_SCRIPTS_DIR = os.path.dirname(os.path.realpath(__file__))
if _SCRIPTS_DIR not in sys.path:
    sys.path.insert(0, _SCRIPTS_DIR)
try:
    from fm_model_priority import ANTHROPIC_FALLBACK_MODEL as _ANTHROPIC_FALLBACK_MODEL
except ImportError:
    _ANTHROPIC_FALLBACK_MODEL = "anthropic/claude-opus-5-5"

E2BIG_CONTEXT_MAX_BYTES_DEFAULT = 0
JOB_SAFE_MODEL = _ANTHROPIC_FALLBACK_MODEL

_GLOBAL_CONTEXT_FILES = ("AGENTS.md", "CLAUDE.md", "GEMINI.md")
_ANCESTOR_CONTEXT_FILES = ("AGENTS.md", "CLAUDE.md", "GEMINI.md")
_PROJECT_DOTDIR_CONTEXT_FILES = (
    os.path.join(".omp", "AGENTS.md"),
    os.path.join(".claude", "CLAUDE.md"),
)
_ANTIGRAVITY_PREFIXES = ("antigravity-cli", "google-antigravity")


def e2big_context_threshold(env=None, *, warn_prefix="fm-spawn"):
    """Max combined context + prompt bytes before antigravity-cli/* falls back to Opus (<= 0 disables guard)."""
    e = os.environ if env is None else env
    raw = (e.get("FM_SPAWN_E2BIG_CONTEXT_MAX_BYTES") or "").strip()
    if not raw:
        return E2BIG_CONTEXT_MAX_BYTES_DEFAULT
    try:
        return int(raw)
    except ValueError:
        print(
            f"{warn_prefix}: invalid FM_SPAWN_E2BIG_CONTEXT_MAX_BYTES={raw!r}; using {E2BIG_CONTEXT_MAX_BYTES_DEFAULT}",
            file=sys.stderr,
        )
        return E2BIG_CONTEXT_MAX_BYTES_DEFAULT


def is_antigravity_model(model):
    """True when `model` names an Antigravity provider/model (handles optional `:thinking` suffix)."""
    if not model or not isinstance(model, str):
        return False
    s = model.strip().lower()
    if not s:
        return False
    # Strip trailing :thinking suffix (e.g. antigravity-cli/gemini-4-neon:xhigh)
    if ":" in s:
        s = s.split(":", 1)[0].strip()
    return any(s == p or s.startswith(p + "/") for p in _ANTIGRAVITY_PREFIXES)


def read_omp_default_model(config_path=None, *, env=None, home=None):
    """Read `modelRoles.default` from OMP config.yml (None when unset or unreadable)."""
    e = os.environ if env is None else env
    h = home or os.path.expanduser("~")
    path = config_path or e.get("FM_SPAWN_OMP_CONFIG") or os.path.join(h, ".omp", "agent", "config.yml")
    try:
        with open(path, encoding="utf-8") as fh:
            lines = fh.read().splitlines()
    except OSError:
        return None
    in_roles = False
    for line in lines:
        if not line.strip() or line.lstrip().startswith("#"):
            continue
        if not line[0].isspace():
            in_roles = line.split("#", 1)[0].strip() == "modelRoles:"
            continue
        if in_roles:
            m = re.match(r"^\s+([A-Za-z0-9_-]+)\s*:\s*(.+?)\s*$", line.split("#", 1)[0])
            if m and m.group(1) == "default":
                return m.group(2).strip().strip("\"'") or None
    return None


def measure_context_bytes(cwd, *, home=None):
    """Total byte size of OMP-loaded global (~/.omp/agent/{AGENTS,CLAUDE,GEMINI}.md) and ancestor context files
    ({AGENTS,CLAUDE,GEMINI}.md from `cwd` up to `/`, plus project-only `.omp/AGENTS.md` and `.claude/CLAUDE.md`
    strictly outside `$HOME` itself so host `~/.claude/CLAUDE.md` is never double-counted). Deduplicated by realpath.
    Never raises."""
    h = home or os.path.expanduser("~")
    try:
        home_real = os.path.realpath(os.path.abspath(os.path.expanduser(str(h))))
    except OSError:
        home_real = ""
    seen = set()
    total = 0

    def _add(path):
        nonlocal total
        try:
            if not os.path.isfile(path):
                return
            rp = os.path.realpath(path)
            if rp in seen:
                return
            seen.add(rp)
            total += os.path.getsize(rp)
        except OSError:
            pass

    agent_dir = os.path.join(h, ".omp", "agent")
    for fname in _GLOBAL_CONTEXT_FILES:
        _add(os.path.join(agent_dir, fname))

    if cwd:
        cur = os.path.abspath(os.path.expanduser(str(cwd)))
        while True:
            for fname in _ANCESTOR_CONTEXT_FILES:
                _add(os.path.join(cur, fname))
            try:
                cur_real = os.path.realpath(cur)
            except OSError:
                cur_real = cur
            if home_real and cur_real != home_real:
                for rel in _PROJECT_DOTDIR_CONTEXT_FILES:
                    _add(os.path.join(cur, rel))
            parent = os.path.dirname(cur)
            if parent == cur:
                break
            cur = parent
    return total


def total_e2big_bytes(cwd, prompt_bytes=0, *, home=None):
    """Return `(context_bytes, prompt_bytes, total_bytes)` for E2BIG pre-flight checks."""
    ctx_bytes = measure_context_bytes(cwd, home=home)
    p_bytes = max(0, int(prompt_bytes or 0))
    return ctx_bytes, p_bytes, ctx_bytes + p_bytes
