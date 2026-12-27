#!/usr/bin/env python3
"""Text copied from the task template must not match a hold rule; the task's own words must (card fm-autogrind-template-text-hold)."""
import contextlib
import io
import os
import sys
import tempfile
import unittest

import fm_autogrind_template as T
from fm_autogrind_text import RELEASE_NOTE
from test_fm_autogrind_matcher import AG, CLEAN_TASK, skip

HERE = os.path.dirname(os.path.abspath(__file__))
CID = "game-katamari-11-pickup-library"
# The public export leaves out config/autogrind-task-template.md (scripts/oss-sync.py) and .gitlab-ci.yml.
FILES = [p for p in T.TEMPLATE_FILES if os.path.exists(p)]
with open(FILES[-1], encoding="utf-8") as _f:
    TIME_LINE = next(s for s in sorted(T.template_lines(_f.read())) if s.startswith("- Blocked on") and "--window remotevps-deploy" in s)
RISK_LINE = next((s for s in T.TEMPLATE_LINES if s.startswith("- Risk (card fm-stuck-states-forensic):")), None)
HOLD = "RemoteVPS deploy in a code/research card"


def template_task(path, cid=CID, own=""):
    """A task file made from a whole template copy, as FIRSTMATE makes one: header values chosen, card id filled in."""
    with open(path, encoding="utf-8") as f:
        text = f.read()
    out = []
    for line in text.splitlines():
        head = line.split(":", 1)[0]
        out.append({"Flow": "Flow: full", "Risk": "Risk: code", "Deploy": "Deploy: none"}.get(head, line))
    return "\n".join(out).replace("<card-id>", cid).replace("## Steps\n", "## Steps\n" + own + "\n")


class TemplateTextTests(unittest.TestCase):
    def held(self, body, **kw):
        why, hit = skip(CLEAN_TASK + body + "\n", cid=CID, t="Pickup popup and library", stack="fun", risk="code", **kw)
        return why, hit

    def test_both_shipped_copies_load(self):
        if os.path.exists(os.path.join(os.path.dirname(HERE), ".gitlab-ci.yml")):
            self.assertEqual(FILES, list(T.TEMPLATE_FILES))
        for path in FILES:
            with open(path, encoding="utf-8") as f:
                self.assertGreater(len(T.template_lines(f.read())), 15, path)

    def test_boilerplate_alone_does_not_hold(self):
        for line in sorted(T.TEMPLATE_LINES):
            for text in (line, line.replace("<card-id>", CID), line.replace("<card-id>", CID).replace("<card>", CID), line + "  "):
                self.assertEqual(self.held(text), (None, ""), text)

    def test_lines_from_before_the_chief_rename_are_still_cut(self):
        if not RISK_LINE:
            self.skipTest("public export: no reviewed copy")
        risk = [s for s in T.TEMPLATE_LINES if s.startswith("- Risk (card fm-stuck-states-forensic):")]
        self.assertEqual({n for n in ("FIRSTMATE sets", "Chief sets") for s in risk if n in s}, {"FIRSTMATE sets", "Chief sets"})
        for old in (s for s in T.TEMPLATE_LINES if "FIRSTMATE" in s):
            self.assertIn(old.replace("FIRSTMATE", "Chief"), T.TEMPLATE_LINES)
            self.assertEqual(self.held(old), (None, ""), old)

    def test_release_note_accepts_both_names(self):
        for name, want in (("owner", True), ("FIRSTMATE", True), ("Chief", True), ("chiefly a bot", False)):
            self.assertEqual(bool(RELEASE_NOTE.search(f"Released by {name} 12-27")), want, name)

    def test_whole_template_does_not_hold(self):
        for path in FILES:
            for stack in ("fun", "firstmate", "vertex"):
                why, hit = skip(template_task(path), cid=CID, t="Pickup popup and library", stack=stack, risk="code")
                self.assertIsNone(why, f"{path} {stack}: {hit}")

    def test_own_words_still_hold(self):
        for own in ("- Deploy vertex-web to RemoteVPS.",
                    "- Run the remotevps-deploy step and restart vertex-history.",
                    "- A job that deploys a RemoteVPS service is this job."):
            for path in FILES:
                why, _ = skip(template_task(path, own=own), cid=CID, t="Pickup popup", stack="fun", risk="code")
                self.assertIn(HOLD, why or "", f"{path}: {own}")
        self.assertIn(HOLD, self.held("- Release it --window remotevps-deploy")[0] or "")

    def test_edited_template_line_holds(self):
        base = TIME_LINE.replace("<card-id>", CID)
        for text in (base + " Then deploy vertex-web to RemoteVPS.",
                     "Deploy to RemoteVPS now. " + base,
                     base.replace("; ", "; deploy it to RemoteVPS; ", 1),
                     (RISK_LINE or base + " A job that deploys to RemoteVPS.").replace("A job that deploys", "This job deploys")):
            self.assertIn(HOLD, self.held(text)[0] or "", text)

    def test_only_the_own_card_id_fills_a_placeholder(self):
        for cid in ("other-card", "x> now deploy to RemoteVPS <y"):
            line = TIME_LINE.replace("<card-id>", cid)
            self.assertEqual(T.strip_template_text(line, CID), line)
        line = TIME_LINE.replace("<card-id>", "a b")
        self.assertEqual(T.strip_template_text(line, "a b"), line)

    def test_real_gates_stay_with_the_template_around_them(self):
        path = FILES[-1]
        for own, want in (("- Restart the exec-node.", "trading engine deploy"),
                          ("- Run ./arm-engine.sh on the host.", "trading orders/arming"),
                          ("- Delete the repo vertex-old from GitHub.", "destructive")):
            why, _ = skip(template_task(path, own=own), cid=CID, t="Pickup popup", stack="vertex", risk="code")
            self.assertIn(want, why or "", own)
        why, _ = skip(template_task(path).replace("Deploy: none", "Deploy: remotevps:vertex-web"), cid=CID, t="x", stack="fun", risk="code")
        self.assertIn(HOLD, why or "")

    def test_structure_lines_are_never_cut(self):
        with open(FILES[-1], encoding="utf-8") as f:
            text = f.read()
        cut = T.strip_template_text(text, CID).split("\n")
        self.assertEqual(len(cut), len(text.split("\n")))
        for a, b in zip(text.split("\n"), cut):
            if a.startswith(("#", "Flow:", "Risk:", "Deploy:", "Hard limit:")) or "fm:limits" in a:
                self.assertEqual(a, b)
        self.assertEqual(T.strip_template_text(AG.limits_block(), CID), AG.limits_block())

    def test_follow_up_card_gate_gets_the_same_result(self):
        """kit/bin/fm_orphans.py passes the raw task file to skip_reason() before a follow-up card inherits a release."""
        sys.path.insert(0, os.path.join(os.path.dirname(HERE), "kit", "bin"))
        import fm_orphans
        card = {"id": CID, "t": "Fix the chart label", "s": "done", "risk": "code", "stack": "trading", "autostart": "1"}
        for path in FILES:
            self.assertFalse(fm_orphans._autogrind_prose_gated(card, task_text=template_task(path)), path)
            own = template_task(path, own="- Deploy vertex-web to RemoteVPS.")
            self.assertTrue(fm_orphans._autogrind_prose_gated(card, task_text=own), path)

    def test_missing_or_broken_template_file_cuts_nothing(self):
        with tempfile.TemporaryDirectory() as d:
            bad = os.path.join(d, "bad.md")
            with open(bad, "wb") as f:
                f.write(b"\xff\xfe" + b"x" * 80)
            self.assertEqual(T.load_lines((bad, os.path.join(d, "none.md"))), frozenset())

    def test_drift_check_names_new_live_lines(self):
        def check(text):
            with tempfile.NamedTemporaryFile("w", suffix=".md", encoding="utf-8") as f:
                f.write(text)
                f.flush()
                out = io.StringIO()
                with contextlib.redirect_stdout(out):
                    return T.main(["--check", f.name]), out.getvalue()
        self.assertEqual(check(TIME_LINE + "\n- <step>\n")[0], 0)
        new = "- A new rule for every job that is long enough to be cut: deploy to RemoteVPS."
        rc, out = check(TIME_LINE + "\n" + new + "\n")
        self.assertEqual(rc, 1)
        self.assertIn(new, out)


if __name__ == "__main__":
    unittest.main()
