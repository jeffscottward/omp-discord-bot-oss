"""The trading limits block of a task file at the start of a job (card mc-trading-limits-vertex-only, owner 2026-12-31,
https://discord.com/channels/1450000000033554432/1450000000054525952/1450000001761607680).

mc-spawn gives the task file exactly one canonical `mc:limits` block for trading work and for a job it cannot classify, and
takes the block out for every other job. The rule is mc_gates.limits_apply; an edited block always stays."""
import contextlib
import os
import shutil
import sys
import tempfile


def read(path):
    """The text of a task file. ValueError for a file that is none (any more): an empty file is one that another program writes
    now, and a link put in place of the file could lead to any file."""
    import mc_flow
    with open(path, encoding="utf-8", errors="surrogateescape", newline="", opener=lambda p, fl: os.open(p, fl | os.O_NOFOLLOW)) as f:
        text = f.read()
    if mc_flow.task_lint(text):
        raise ValueError("it is no task file")
    return text


def files(task, card, *, deps):
    """{path: text} of the task files the job can read: --task, the first file of a resumed job, and the card's own file,
    which an mc-autogrind brief names."""
    import mc_gates
    out = {task: ""}
    for p in (task, deps._orig_task(task), mc_gates.task_file(card, os.path.dirname(deps.ITEMS))):
        with contextlib.suppress(OSError, ValueError):
            if p:
                out[deps.real(p)] = read(deps.real(p))
    return out


def sync(path, on, write=True):
    """Give one file exactly one canonical block (`on`) or none: "add", "remove" or "keep". The file is replaced in one step;
    when another program changed it since the read, it is read again."""
    import mc_autogrind_text
    for _ in range(5):
        old = read(path)
        new = mc_autogrind_text.set_limits_block(old, on)
        if new == old:
            return "keep"
        change = "add" if len(new) > len(old) else "remove"
        if not write:
            return change
        fd, tmp = tempfile.mkstemp(dir=os.path.dirname(path), prefix=".limits-")
        try:
            with open(fd, "w", encoding="utf-8", errors="surrogateescape", newline="") as f:
                f.write(new)
            shutil.copymode(path, tmp)
            if read(path) != old:
                continue
            os.replace(tmp, path)
            return change
        finally:
            with contextlib.suppress(FileNotFoundError):
                os.unlink(tmp)
    raise OSError(f"{path} changes all the time")


def plan(task, card, text, stack, cwd, *, deps):
    """The decision for this start: {"block", "why", "change"} (change: of the --task file). Writes nothing. One decision for
    all files: each of them can name the trading work."""
    import mc_gates
    try:
        cwd = deps.main_of(cwd)  # a worktree name such as x-wt-vertex-y is no trading repository
    except Exception:  # no git repository
        pass
    on, why = mc_gates.limits_apply(card, text, stack, cwd)
    for path, more in files(task, card, deps=deps).items():
        if not on and path != task:
            on, why = mc_gates.limits_apply(card, more, stack, cwd)
    try:
        change = sync(task, on, write=False)
    except (OSError, ValueError) as e:
        change = f"unreadable: {e}"
    return {"block": on, "why": why, "change": change}


def apply(args, task, card, text, limits, *, deps):
    """Write the decision to the task files. Returns `text` with the same change (a fresh Boat attempt writes it to a new file),
    or None when the start is refused: trading work never starts without the block."""
    import mc_autogrind_text
    on = limits["block"]
    for path in files(task, card, deps=deps):
        try:
            change = sync(path, on)
        except (OSError, ValueError) as e:
            why = f"the trading limits block of {path} could not be {'added' if on else 'removed'}: {e}"
            if on and path == task:
                why = f"mc-spawn: refused: {why}. Nothing was created."
                deps.log(f"REFUSED {args.label}: {why}")
                deps.record_refusal(args, 5, why)
                print(why, file=sys.stderr)
                return None
            deps.log(f"WARN: {why}")
            print(f"mc-spawn: warning: {why}", file=sys.stderr)
            continue
        if change != "keep":
            deps.log(f"limits: {change} the trading limits block in {path} for {args.card or args.label} ({limits['why']})")
    return mc_autogrind_text.set_limits_block(text, on)
