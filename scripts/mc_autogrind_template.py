"""Cut text copied from the task template before autogrind matches its hold rules (card fm-autogrind-template-text-hold).

Every task file ends with the template's rules, e.g. "- Blocked on time: ... `--window remotevps-deploy` ...". That text is
the same for every job, so it says nothing about what one job does, but it matched qvps-in-code and held a game card.

A task line is cut only when it is EXACTLY one line of a template copy that ships with this repo (trailing whitespace
aside); `<card-id>` and `<card>` may be filled in with the card's own id. An edited line, a line with added words, or the
same words in the task's own sentence stays and is matched. The live template in ~/Documents is not read at run time: a
job can write there. Until a changed live line is in a shipped copy, the rules simply read it (fail closed).

Refresh: `python3 scripts/mc_autogrind_template.py --check` prints the live lines that no shipped copy has (exit 1);
mc-tests runs it on the rig every 30 min. Review those lines, then add them to config/autogrind-task-template.md.
Keep an old line there while waiting task files still have it.
"""
import os
import re
import sys

import mc_rename

_ROOT = os.path.dirname(os.path.dirname(os.path.realpath(__file__)))
TEMPLATE_FILES = (
    os.path.join(_ROOT, "kit", "dashboard", "docs", "task-template.md"),  # what kit/install.sh places
    os.path.join(_ROOT, "config", "autogrind-task-template.md"),  # reviewed copy of the live template (omarchy-rig); not in the public export
)
# Never cut: headings (section rules read them), `Key: value` header lines, table and fence lines, the mc:limits block
# (risk_text() cuts it itself) and short lines such as "- <step>".
_KEEP = re.compile(r"\s*(?:#|\||```|~~~|[A-Z]\w*(?: doc)?:\s*(?:<|none\b|full\b|code\b|~))|.*mc:limits|Hard limit:")
_MIN_LEN = 60
_CARD_ID = re.compile(r"[A-Za-z0-9][\w.-]*")


def template_lines(text):
    """The lines of a template text that may be cut from a task file."""
    return frozenset(s for s in (line.rstrip() for line in text.splitlines()) if len(s) >= _MIN_LEN and not _KEEP.match(s))


def load_lines(paths=TEMPLATE_FILES):
    lines = set()
    for path in paths:
        try:
            with open(path, encoding="utf-8") as f:
                lines |= template_lines(f.read())
        except (OSError, ValueError):
            continue  # nothing to cut: the rules read the whole task file
    return frozenset(lines)


TEMPLATE_LINES = load_lines()


# The rewrite must keep these old card names: the template keeps them too (card autogrind-explain-on-rig).
HISTORY_IDS = mc_rename.load_ids(_ROOT)


def strip_template_text(task_text, card_id=None):
    """`task_text` with every exact template line replaced by ' ¦ '. The line count does not change."""
    known = TEMPLATE_LINES
    if card_id and _CARD_ID.fullmatch(card_id):
        ids = {line.replace("<card-id>", card_id) for line in known}
        known = known | ids | {line.replace("<card>", card_id) for line in ids}
    # A task file from before the rename has the old names in the same lines (card chief-internal-rename).
    keep = [re.compile(rf"(?<![\w-]){re.escape(card_id)}(?![\w-])")] if card_id else []
    return "\n".join(" ¦ " if line.rstrip() in known or mc_rename.rewrite(line.rstrip(), HISTORY_IDS, keep) in known else line
                     for line in (task_text or "").split("\n"))


def main(argv):
    if not argv or argv[0] != "--check" or len(argv) > 2:
        print("usage: mc_autogrind_template.py --check [live task-template.md]", file=sys.stderr)
        return 2
    live = argv[1] if len(argv) == 2 else os.path.expanduser("~/Documents/reports/web/chief/task-template.md")
    try:
        with open(live, encoding="utf-8") as f:
            new = sorted(template_lines(f.read()) - TEMPLATE_LINES)
    except (OSError, ValueError) as e:
        print(f"cannot read {live}: {e}", file=sys.stderr)
        return 1
    for line in new:
        print(f"not in a shipped copy: {line}")
    print(f"{len(new)} live template line(s) missing from {TEMPLATE_FILES[1]}" if new else "template copies are current")
    return 1 if new else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
