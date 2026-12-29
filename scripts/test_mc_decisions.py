#!/usr/bin/env python3
"""Tests for scripts/mc_decisions.py (card decisions-to-firstmate). Run: python3 scripts/test_mc_decisions.py"""
import json, os, sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import mc_decisions as d

n = 0
def ok(cond, msg=""):
    global n
    n += 1
    if not cond:
        sys.exit(f"FAIL {n}: {msg}")

REPORT = """# R
## Result
done
## Decisions for you

- **Live NLV:** gates read NLV from the feed.
- **Media hosting:** R2 or static assets is still open.

## Limits
- x
"""
ok(d.sections(REPORT) == ["Live NLV: gates read NLV from the feed.", "Media hosting: R2 or static assets is still open."], d.sections(REPORT))
ok(d.sections("## Decisions for you\n\nNone.\n## Next\n- a") == [], "an empty (None) section is closed")
ok(d.sections("## Open questions\n- n/a\n") == [], "n/a bullet")
ok(d.sections("## Needs you\nPick a host for the media.\n") == ["Pick a host for the media."], "a paragraph is one question")
ok(d.sections("### Owner decision\n1. Keep A?\n2) Drop B?\n") == ["Keep A?", "Drop B?"], "numbered bullets")
ok(d.sections("# Result\nNo owner work.\n") == [], "no section")
ok(d.sections(d.html_to_md("<h2>Decisions for you</h2><ul><li>Use R2?</li></ul><h2>Limits</h2>")) == ["Use R2?"], "html")
ok(d.summary_decisions("Built it. Decisions for you: pick R2 or Pages?") == ["pick R2 or Pages?"], "inline summary")
ok(d.summary_decisions("Built it. Decisions for you: none.") == [], "inline none")
ok(d.summary_decisions("Built it; nothing needs you.") == [], "plain words are no section")
ok(d.evidence_paths(["see ~/a/report.md and /x/y.html", "commit abc", "docs/rel.md"], home="/h") == ["/h/a/report.md", "/x/y.html"])
opts = d.options_for("Media hosting: R2 or static assets?")
ok(opts == ["R2", "Static assets", d.LATER, d.OTHER], opts)
ok(d.choices_in("Should we use R2 or Pages?") == ["Use R2", "Pages"], d.choices_in("Should we use R2 or Pages?"))
ok(d.choices_in("Is it R2 or Pages?") == ["R2", "Pages"], d.choices_in("Is it R2 or Pages?"))
ok(d.choices_in("It could not decide whether to retry or skip the flaky test, so it stopped.") == ["Retry", "Skip the flaky test"],
   d.choices_in("It could not decide whether to retry or skip the flaky test, so it stopped."))
ok(d.choices_in("Choose between R2, Pages and S3.") == ["R2", "Pages", "S3"], d.choices_in("Choose between R2, Pages and S3."))
ok(d.choices_in("Owner decision: iOS build or npm-ci only.") == ["iOS build", "npm-ci only"], d.choices_in("Owner decision: iOS build or npm-ci only."))
ok(d.options_for("Options: R2; Pages")[:2] == ["R2", "Pages"], d.options_for("Options: R2; Pages"))
ok(d.options_for("Keep the feed.") == [d.GO_AHEAD, d.LATER, d.OTHER], d.options_for("Keep the feed."))
ok(all("as written" not in json.dumps(o) for o in d.DEFAULT_OPTS), "no 'Accept as written' default (card fm-menu-real-options)")
ok(all(isinstance(o, dict) and o["description"] for o in d.DEFAULT_OPTS[:-1]), "default options say what a tap does")
# Card fm-menu-real-options: the owner-gate menu of card kbchat-spreadstrader-kb-not-approved (msg 1450000001237319680)
# showed "Accept as written" although its note named the two choices.
KB = ("Found by card vertex-calendar-spread-checklist-spreadstrader on 2026-11-29: POST /agui for agent kb-spreadstrader "
      "returns 403 'Cloud inference is blocked'. The KB holds public Instagram reel transcripts. Owner decision: approve it "
      "for the chat service or keep it local. (note shortened; full card: https://x/?item=c) "
      "→ This card names an owner gate. How should it go on?")
ok(d.options_for(KB) == ["Approve it for the chat service", "Keep it local", d.LATER, d.OTHER], d.options_for(KB))
ok(d.choices_in("Owner decision: approve the deploy.") == ["Approve the deploy"], d.choices_in("Owner decision: approve the deploy."))
ok(d.choices_in("We must decide whether to merge it now or wait for CI. More text.") == ["Merge it now", "Wait for CI"],
   d.choices_in("We must decide whether to merge it now or wait for CI. More text."))
ok(d.choices_in("Choose between R2 and Pages for media.") == ["R2", "Pages for media"], d.choices_in("Choose between R2 and Pages for media."))
ok(d.choices_in("Owner decisions: drop it; keep it; split it, or park it.") == ["Drop it", "Keep it", "Split it", "Park it"],
   d.choices_in("Owner decisions: drop it; keep it; split it, or park it."))
ok(d.choices_in("The job ran. Nothing to pick here.") == [], "no choices named")
ok(d.choices_in("Owner decision: " + "x" * 200 + " or keep it.") == [], "prose-long part is no choice list")
# Real notes (2026-11-29): a recorded pick, a question after the lead and a cut bracket are no choices.
ok(d.choices_in("page verified live; owner pick: 5 timers removed, backups in ~/x/") == [], "owner pick is a made choice")
ok(d.choices_in("Waiting on one owner decision: which form of ETFs is allowed (shares conflict). Queued.") == [], "a question")
ok(d.choices_in("sectors not run (owner decision: only if a broad ETF passes). PR merged") == [], "unbalanced bracket")
ok(d.choices_in("Option: port bot auction/profile.py volume_profile/value_area. Evidence: https://x/y") == [], "a path is no list")
ok(d.choices_in("Options: R2 / Pages. More.") == ["R2", "Pages"], d.choices_in("Options: R2 / Pages. More."))
t = d.ask_text("c2", [KB])
blk = json.loads(t.split("```ask\n", 1)[1].rsplit("\n```", 1)[0])
ok(blk["questions"][0]["options"][:2] == ["Approve it for the chat service", "Keep it local"], blk)
t = d.ask_text("c1", ["q%d" % i for i in range(7)])
blk = json.loads(t.split("```ask\n", 1)[1].rsplit("\n```", 1)[0])
ok(len(blk["questions"]) == 5 and "q5; q6" in t and t.count("```ask") == 1, t)
ok(d.bullets_hash("c", ["a"]) == d.bullets_hash("c", ["a"]) != d.bullets_hash("c", ["b"]))
files = {"/r/report.md": REPORT}
rec = {"summary": "built", "evidence": ["/r/report.md", "/r/missing.md"]}
ok(len(d.receipt_decisions(rec, read=files.get)) == 2, "evidence file read")

# Card gate-menu-shortened-note-same-text (2026-12-27): two notes that differ only in the part left out are two texts.
CUT = "The table has old rows. Needs owner approval. Next step: drop the production table "
LONG = "The table has old rows. " * 70 + "Next step: drop the production table "
for base, end in ((CUT, ""), (LONG, ".")):
    a, b = (d.whole_note(base + x + end, "c1", version=True) for x in ("leads", "customers"))
    ok("note shortened, version " in a and "leads" not in a, a[-200:])
    ok(a != b, "each ending has its own version")
    ok(a == d.whole_note((base + "leads" + end).replace(". ", ".  \n") + " ", "c1", version=True), "extra spaces are the same note")
    ok(d.whole_note(base + "leads" + end, "c1") == d.whole_note(base + "customers" + end, "c1"), "other texts stay as they were")
ok(d.whole_note("Approve the paid plan.", "c1", version=True) == "Approve the paid plan.", "a whole note gets no version")

# Replay: the receipt that started this card must be caught (only when the real files exist on this host).
real = os.path.expanduser("~/Documents/reports/web/chief/receipts/vertex-dyr-academy.json")
# A later receipt for the same card overwrites the file; replay only while it still names a report file.
if os.path.exists(real) and any(str(e).endswith((".md", ".html")) for e in json.load(open(real)).get("evidence") or []):
    got = d.receipt_decisions(json.load(open(real)))
    ok(len(got) == 3 and got[0].startswith("Live NLV"), got)
    print("replay vertex-dyr-academy: caught", len(got), "decisions")
print(f"all tests passed ({n})")
