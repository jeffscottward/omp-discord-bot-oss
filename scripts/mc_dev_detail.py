"""Developer details are no owner question (card ask-no-developer-detail, owner 2026-12-29,
https://discord.com/channels/1450000000033554432/1450000000297795584/1450000001749024768).

is_dev_detail(text) is the Python twin of src/ask/dev-detail.ts isDevDetail: True only when each sentence of a text has one of
the fixed forms for the cleanup of test leftovers or a test run. Both read the forms from src/ask/dev-detail.json;
test/fixtures/dev-detail.json holds the cases that both must agree on. A file that cannot be read decides nothing (the owner
gets his menu).

mc_releasable.py uses it for a card that is held only because its step needs the rig itself. Then the bot posts a decided
line with Reverse instead of a menu, and Chief starts the job. The bot's own decision log (decisions.jsonl, which a job
sandbox cannot write) is the record. A job can post such a line itself, so the card's text is always checked again too.
"""
from __future__ import annotations

import hashlib
import json
import os
import re
import unicodedata
from typing import Any

import mc_gates

_FORMS: dict[str, Any] | None = None
_PATH = re.compile(r"(?<![\w/~.}$-])(?:~|\$home|\$\{home\}|/[a-z][\w.-]*)(?:/[\w.@+*$-]+)+/?", re.A)
_FILE = re.compile(r"(?<![\w/.-])[\w-]+\.(?:env|pw|json|log|txt|py|ts|js|sh|png)\b", re.A)
_NAME = re.compile(r"(?<![\w/.-])[a-z0-9]+(?:[-_][a-z0-9]+)+(?![\w/-])", re.A)
_GUARDED = re.compile(r"^~/\.(?:config|local/(?:share|state))/(?:omp-|mc-)")  # the state of the Discord bot and the dashboard is live
_NOT_THIS = re.compile("[❌🚫⛔🛑✋]")  # "🚫 Delete ...": the opposite
_REPORT = re.compile(r"^~/documents/reports/([\w.-]+)/(?:(clean-?up\.sh)|[a-z]+\.md)$", re.A)
# Lines of a task file that say nothing about the work: its headings, its header fields with a plain value, and the fixed
# lines that write_task_from_card (mc_autogrind_repo.py) puts into every task (test_mc_dev_detail.py runs that writer).
_FIXED = (
    "1. Find the repo, the current state and whether the card is still needed (it may be done already: then say so with evidence).",
    "2. Do the work in a worktree, with tests; follow ~/Documents/reports/web/chief/flow.md.",
    "1. Check whether the card is still needed (it may be done already: then say so with evidence).",
    "2. This card changes files on the rig itself (Host: line above): edit the rig files the card names as targets in place on "
    "omarchy-rig (files it only cites as sources stay as they are), with a backup next to each changed file first "
    "(`<file>.bak-<YYYYMMDD>`). The folder the job starts in is only a start folder: commit nothing there.",
    "3. When the card says both hosts or the Mac: that needs a run outside the job sandbox (Chief: mc-spawn --isolate off; a "
    "sandboxed job writes a blocked receipt instead). There: verify the host first (`ssh omarchy-mac hostname`), back up and make "
    "the same change, adapted to that machine.",
    "- The card's goal is met and verified (tests or a live check), with evidence (commit, file or URL) in the receipt.",
    "Repo: none (rig files only; the folder the job starts in is only a start folder)",
)
_TASK_FRAME = re.compile(
    r"(?m)^(?:#{1,6} (?:Goal|Context(?: \(card note\))?|Links|Steps|Acceptance check)|Flow: (?:full|short)|Risk: (?:code|research)|Priority: p[0-3]"
    r"|(?:Stack|Card): [\w-]+|Tags: [\w-]+(?:, ?[\w-]+)*|Repo: \S+(?: \(chosen by mc-autogrind; the job works in a worktree of it\))?"
    r"|Written by mc-autogrind from the card on [\d-]+ \(no task file existed; owner rule 2026-11-07: https://discord\.com/\S+\)\."
    r"|- (?:Owner request \(src\)|Open question \(q\)|Report/PR \(l\)): https://\S+"
    r"|\d\. Anything that needs an owner decision or access the rig lacks: one ```ask block in this job's channel and a blocked receipt with --q\."
    r"|mc receipt [\w.-]+ done\|failed\|blocked \"<summary>\" --verified live\|tests --evidence <commit/file/URL> --review-rounds <N> --ci-first-pass yes\|no\|na|"
    + "|".join(map(re.escape, _FIXED)) + r")[ \t]*$", re.A)
# What the board and mc-spawn write around a receipt in the note.
_NOTE_FRAME = re.compile(r"🧾 Receipt (?:blocked|failed) ?(?:\((?:[\d-]+ [\d:]+)?(?:, )?(?:pane )?[\w:]*\))?:|\[waits for host run outside sandbox\]", re.A)
_CUT_TEXT = re.compile(r"…\s*$|longer than its stored text")

def _forms() -> dict[str, Any]:
    """The compiled forms of src/ask/dev-detail.json; {} when unreadable (then nothing is a developer detail)."""
    global _FORMS
    if _FORMS is None:
        try:
            with open(os.path.join(os.path.dirname(mc_gates._decider_path()), "dev-detail.json"), encoding="utf-8") as f:
                d = json.load(f)

            def expand(x: str) -> str:
                y = re.sub(r"\{([a-z]+)\}", lambda m: f"(?:{d['parts'][m.group(1)]})", x)
                return y if y == x else expand(y)
            one_of = lambda xs: re.compile("(?:" + "|".join(f"(?:{expand(x)})" for x in xs) + ")", re.A)
            places = "|".join(p.replace(" ", "-") for p in d["projects"])
            _FORMS = {"work": one_of(d["work"]), "named": one_of(d["named"]),
                      # Where the leftovers of a test can be: /tmp and the folders of our projects.
                      "place": re.compile(rf"^(?:/tmp/|~/\.(?:config|cache|local/share|local/state)/(?:{places})/)"), "context": one_of(d["context"]), "real": re.compile(d["real"], re.A),
                      "project": re.compile(rf"\b(?:{'|'.join(d['projects'])})\b", re.A)}
        except (OSError, ValueError, KeyError, TypeError, re.error, RecursionError):
            _FORMS = {}
    return _FORMS


def _home(p: str) -> str:
    return re.sub(r"(?<![./])\.$", "", re.sub(r"/+$", "", re.sub(r"^(?:\$home|\$\{home\}|/home/[\w.-]+)(?=/|$)", "~", p, flags=re.A)))


def _is_test(s: str) -> bool:
    return any(re.fullmatch(r"e2e|tests?", x) for x in re.split(r"[-_.]", s))


def _test_path(p: str) -> bool:
    """A path that belongs to a test, in a place where such leftovers are."""
    return bool(_forms()["place"].search(p)) and not _GUARDED.search(p) and not re.search(r"(?:^|/)\.\.?(?:/|$)|[$*]", p) and any(map(_is_test, p.split("/")[1:]))


def _gate(text: str) -> bool:
    """True when `text` names a hard gate other than a deletion (is_dev_detail checks itself what is deleted): the words of
    decider.ts GATE_WORDS and the trading controls of card-gate.ts."""
    trading, words = mc_gates._trading_words(), mc_gates.gate_words()
    if trading is None or words is None or mc_gates.harness_change(text):
        return True
    plain = mc_gates.plain_words(text)
    return any(kind != "deletion" and rx.search(mc_gates.gate_target(kind, text)) for kind, rx in [*words, *trading[0]]) \
        or any(kind in ("live-orders", "risk") and rx.search(plain) for kind, rx in trading[0]) or bool(trading[1].search(plain))


def is_dev_detail(text: str) -> bool:
    """src/ask/dev-detail.ts isDevDetail."""
    return bool(work_of(text))


def work_of(text: str) -> list[str]:
    """The sentences of `text` that name the work, then those that name other files or places, when all of `text` is a
    developer detail, else []."""
    w = _forms()
    if not w or _NOT_THIS.search(str(text or "")):
        return []
    text = "".join(ch for ch in unicodedata.normalize("NFKC", str(text or "")) if unicodedata.category(ch) not in ("Cf", "So", "Mn"))
    said_text = re.sub(r"[`\"“”«»]|\*\*", "", text)
    plain = said_text.lower()
    tests = [p for p in (_home(m.group(0)) for m in _PATH.finditer(plain)) if _test_path(p)]

    def kind(m: re.Match[str]) -> str:
        raw, p = m.group(0), _home(m.group(0))
        end = "." if raw.endswith(".") and not p.endswith(".") else ""
        report = _REPORT.search(p)
        if _test_path(p):
            return ("testfile" if re.search(r"\.[a-z0-9]{1,5}$", p) else "testdir") + end
        if report and _is_test(report.group(1)):
            return ("testscript" if report.group(2) else "testreport") + end
        return ("parentdir" if any(t.startswith(p + "/") for t in tests) else "otherpath") + end

    found: list[str] = []
    named: list[str] = []
    for said_raw in re.split(r"(?<=[.!?;])\s+|\n+", said_text):
        raw = said_raw.lower()
        s = re.sub(r"(?a)\bsudo(?: -n)?(?: for)? docker\b|\bdocker needs sudo\b", "docker", _PATH.sub(kind, raw))
        s = _FILE.sub(lambda m: "jsonfile" if m.group(0).endswith(".json") else "filename", w["project"].sub("project", re.sub(r"(?a)\bdocker rm\b", "rm", s)))
        s = _NAME.sub(lambda m: "testid" if _is_test(m.group(0)) and not re.match(r"(?:non|un)[-_]", m.group(0)) else m.group(0), s)
        s = re.sub(r"[.!?;]$", "", re.sub(r"\s+", " ", s).strip())
        if not s or w["context"].fullmatch(s):
            continue
        work = bool(w["work"].fullmatch(s))
        # Names and paths must hold no gate word and no real data ("arm-e2e", "customer-test").
        said = re.sub(r"(?a)\bsudo(?: -n)? docker\b|\bdocker needs sudo\b", "docker", raw)
        if not (work or w["named"].fullmatch(s)) or any(_gate(x) or w["real"].search(x) for x in (said, re.sub(r"[-_./]+", " ", said))):
            return []
        (found if work else named).append(said_raw.strip())
    return found and [*found, *named]


def card_text(card: dict[str, Any], receipt: str, task: str) -> str:
    """Everything that says what this card's rig step does: title, note, whole blocked receipt, the rig fields and the task
    file, without their fixed frames. "" when a part of it is cut."""
    note = _NOTE_FRAME.sub(" ", mc_gates._own_note(str(card.get("n") or "")))
    if _CUT_TEXT.search(receipt) or len(task) >= 200_000:  # mc_releasable._task_text reads no more
        return ""
    if _CUT_TEXT.search(note):
        # The board cuts the note. The copy of a receipt that is known in full loses nothing then, and what stands behind it
        # is the board's own "(job ...)" text.
        words, copy = " ".join(note.split()), " ".join(receipt.split())
        at = words.find(copy[:80]) if len(copy) >= 80 else -1
        shown = re.sub(r"\s*…$", "", words)
        if at >= 0 and copy.startswith(shown[at:]):
            note = words[:at]
        elif re.search(r"\(j(?:ob?)?…$", words):
            note = re.sub(r"\s*\(j(?:ob?)?…$", "", words)
        else:
            return ""
    own = re.sub(r"(?m)^# (?:Auto-started|Task): (.*?)(?: \(card [\w.-]+\))?[ \t]*$", r"\1", _TASK_FRAME.sub("", mc_gates._own_task_text(task, card.get("id"))))
    fields = [f"Host: {card[k]}" for k in ("host", "rigNeed") if card.get(k)]
    return "\n".join([str(card.get("t") or ""), note, receipt, *fields, own])


def card_is_dev_detail(card: dict[str, Any], receipt: str, task: str) -> bool:
    """True when the whole rig step of this card is a developer detail (card_text), and the card is no owner work, no
    trading, harness or gate card, and has no answer of his (an answer is for Chief to read, also a yes with a condition)."""
    note = str(card.get("n") or "")
    if str(card.get("risk") or "").strip().lower() not in ("", *mc_gates.SAFE) or card.get("gateSeen") or mc_gates.is_gate(card) \
            or mc_gates.has_errand_tag(card) or card.get("owner") in (True, "true", "1", 1) \
            or str(card.get("stack") or card.get("area") or "").strip().lower() in mc_gates.ERRAND_STACKS \
            or mc_gates._STOPPED.search(note) or mc_gates.HIS_ANSWER.search(note) or mc_gates.answer_is_no(note) or mc_gates.owner_said_no(note) \
            or mc_gates.approval_block(card, f"{task}\n{receipt}"):
        return False
    return is_dev_detail(card_text(card, receipt, task))


MAX_PER_DAY = 2  # the same card asks a third time: the job is stuck, so the owner gets his menu


def version(text: str) -> str:
    """Names the text that a decided line was made for: another step needs another line."""
    return "version " + hashlib.sha256(" ".join(text.split()).encode()).hexdigest()[:12]


def decision(card: dict[str, Any], need_line: str, text_version: str, held_ms: int, now_ms: float, bot_dir: str | None = None) -> str:
    """What the bot's log says about the decided lines for this card's rig step (their question holds `need_line`): the link
    of the line that covers the step now, "post" = none yet, "" = the owner decides (he reversed one, too many, or the log
    cannot be read). A line covers one start outside the sandbox, the text that it was made for (`text_version` in its
    sources), and only a blocked receipt (`held_ms`) before it."""
    cid, last = str(card.get("id") or ""), {}
    try:  # the owner's switch: "every question comes to me" (decisionlog.ts off())
        with open(os.path.join(mc_gates._bot_dir(bot_dir), "decider-state.json"), encoding="utf-8") as f:
            if json.load(f).get("off") is True:
                return ""
    except FileNotFoundError:
        pass
    except (OSError, ValueError, AttributeError):
        return ""
    try:
        with open(os.path.join(mc_gates._bot_dir(bot_dir), "decisions.jsonl"), encoding="utf-8") as f:
            for line in f:
                if f'"{cid}"' not in line:
                    continue
                try:
                    e = json.loads(line)
                except ValueError:
                    return ""
                if isinstance(e, dict) and e.get("card") == cid and e.get("reversedAt") and e.get("kind") in ("pick", "agent"):
                    return ""  # he took a decision on this card back
                if isinstance(e, dict) and e.get("card") == cid and e.get("kind") == "agent" and need_line in str(e.get("question") or ""):
                    last[e.get("id")] = e  # a Reverse writes the entry again
    except FileNotFoundError:
        pass
    except (OSError, UnicodeDecodeError):
        return ""
    today = sum(now_ms - mc_gates._num(x, "at") < 86_400_000 for x in last.values())
    if today > MAX_PER_DAY:
        return ""
    e = max(last.values(), key=lambda x: mc_gates._num(x, "at"), default={})
    if mc_gates._num(e, "at") > max(held_ms, mc_gates.last_host_run_ms(cid)) and e.get("messageId") and text_version in (e.get("sources") or []):
        guild = re.search(r"^https://discord\.com/channels/(\d+)/", str(card.get("src") or ""))
        return f"https://discord.com/channels/{guild.group(1) if guild else '@me'}/{e.get('channelId')}/{e['messageId']}"
    return "post" if today < MAX_PER_DAY else ""
