#!/usr/bin/env python3
"""Comprehensive adversarial boundary & edge-case tests for autogrind unblock UX.

Covers:
1. kit/bin/fm-autoclear decide() on planned cards with blockedBy (R15b + R15 retarget).
2. scripts/fm-autogrind skip_reason() & gates_of() on skipStacks (fun, personal, medical, home).
3. scripts/fm_autogrind_unblock_notify.py dedup, re-blocking, backoff, held, /health, payload,
   sanitization, ledger pruning, and --dry-run zero-side-effect invariants.
"""
import copy
import datetime
import importlib.machinery
import importlib.util
import os
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.realpath(__file__))
ROOT = os.path.dirname(HERE)
KIT_BIN = os.path.join(ROOT, "kit", "bin")
for _p in (HERE, KIT_BIN):
    if _p not in sys.path:
        sys.path.insert(0, _p)

import fm_autogrind_unblock_notify as UN


def _load_script(name, path):
    loader = importlib.machinery.SourceFileLoader(name, path)
    spec = importlib.util.spec_from_loader(name, loader)
    mod = importlib.util.module_from_spec(spec)
    loader.exec_module(mod)
    return mod


AC = _load_script("fm_autoclear_edge_cases", os.path.join(KIT_BIN, "fm-autoclear"))
AG = _load_script("fm_autogrind_edge_cases", os.path.join(HERE, "fm-autogrind"))

NOW_S = 1_800_000_000.0
NOW_MS = int(NOW_S * 1000)


def _fm_expect_value(raw):
    """Mirror kit/bin/fm --expect normalization semantics for assertions."""
    if isinstance(raw, list):
        return ",".join(str(x).strip() for x in raw if str(x).strip())
    if raw is None:
        return ""
    return str(raw).strip()


class TestAutoclearPlannedUnblockEdgeCases(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.task_file = os.path.join(self._tmp.name, "dep-task.md")
        with open(self.task_file, "w", encoding="utf-8") as f:
            f.write(
                "# Task: Follow-up\n\n"
                "Flow: full\n"
                "Repo: ~/Games/eleanor-gt500-outrun\n\n"
                "## Acceptance check\n"
                "- Works cleanly.\n"
            )

    def tearDown(self):
        self._tmp.cleanup()

    def _ctx(self, items, **overrides):
        ctx = {
            "items": items,
            "now": NOW_S,
            "jobs_ok": False,
            "holds": {},
            "orphan_map": {},
            "boat_mr_pending": {},
            "file": lambda _p: None,
            "answer": lambda _u: None,
            "receipt": lambda _cid: None,
            "live_ids": set(),
        }
        ctx.update(overrides)
        return ctx

    def _dep(self, **overrides):
        card = {
            "id": "dep-card",
            "t": "Dependent Task Title",
            "s": "planned",
            "stack": "fun",
            "n": "Waiting on upstream [blocked by b1]",
            "task": self.task_file,
            "blockedBy": "b1",
        }
        card.update(overrides)
        return card

    def test_whitespace_and_comma_blockedby_strings(self):
        b1 = {"id": "b1", "s": "done"}
        b2 = {"id": "b2", "s": "done"}
        for raw_bb in ("b1, b2", "  b1 ,  b2  ", "b1 b2", "b1, , b2"):
            with self.subTest(raw_bb=raw_bb):
                dep = self._dep(blockedBy=raw_bb)
                acts = AC.decide(dep, self._ctx([b1, b2, dep]))
                self.assertEqual(len(acts), 2, acts)
                self.assertEqual(acts[0][0], "set")
                self.assertEqual(acts[0][1][1], "planned")
                self.assertIn("[unblocked: b1, b2 done]", acts[0][1][2])
                self.assertNotIn("[blocked by", acts[0][1][2])
                self.assertEqual(acts[1][0], "field")
                self.assertEqual(
                    acts[1][1],
                    ["dep-card", "blockedBy", "-", "--expect", _fm_expect_value(raw_bb)],
                )

        # Whitespace-only or empty blockedBy must be a no-op
        for empty_bb in ("   ", "\t\n", ""):
            with self.subTest(empty_bb=repr(empty_bb)):
                dep = self._dep(blockedBy=empty_bb, n="clean note")
                self.assertEqual(AC.decide(dep, self._ctx([b1, dep])), [])

    def test_list_blockedby_and_expect_serialization(self):
        b1 = {"id": "b1", "s": "done"}
        b2 = {"id": "b2", "s": "done"}
        for raw_bb in (["b1", "b2"], [" b1 ", " b2 ", ""]):
            with self.subTest(raw_bb=raw_bb):
                dep = self._dep(blockedBy=raw_bb)
                acts = AC.decide(dep, self._ctx([b1, b2, dep]))
                self.assertEqual(len(acts), 2, acts)
                self.assertEqual(
                    acts[1][1],
                    ["dep-card", "blockedBy", "-", "--expect", "b1,b2"],
                )

        dep_blank = self._dep(blockedBy=[" ", ""], n="clean")
        self.assertEqual(AC.decide(dep_blank, self._ctx([b1, dep_blank])), [])

    def test_multiword_title_blocker_resolves_done_and_blocks_open(self):
        done_blocker = {"id": "game-eleanor-lighting-fix", "t": "Eleanor Lighting Fix", "s": "done"}
        open_blocker = {"id": "game-eleanor-open", "t": "Eleanor Open Physics", "s": "running"}

        # Open multi-word title blocker must NOT clear
        dep_open = self._dep(blockedBy="Eleanor Open Physics", n="waiting")
        self.assertEqual(AC.decide(dep_open, self._ctx([done_blocker, open_blocker, dep_open])), [])

        # Done multi-word title blocker SHOULD resolve via fm_links.resolver and clear
        dep_done = self._dep(blockedBy="Eleanor Lighting Fix", n="waiting")
        acts = AC.decide(dep_done, self._ctx([done_blocker, dep_done]))
        self.assertEqual(len(acts), 2, f"multi-word title done blocker failed to clear: {acts}")
        self.assertEqual(acts[0][0], "set")
        self.assertEqual(acts[1][0], "field")
        self.assertEqual(
            acts[1][1],
            ["dep-card", "blockedBy", "-", "--expect", "Eleanor Lighting Fix"],
        )

    def test_more_than_four_blockers_truncation_and_600_char_note_limit(self):
        blockers = [{"id": f"b{i}", "s": "done"} for i in range(1, 7)]
        long_note = (
            "Detailed context " + ("word " * 140)
            + " [blocked by b1, b2] [unblocked: old-card done]"
        )
        dep = self._dep(blockedBy=[b["id"] for b in blockers], n=long_note)
        acts = AC.decide(dep, self._ctx(blockers + [dep]))
        self.assertEqual(len(acts), 2, acts)
        new_note = acts[0][1][2]
        self.assertIn("[unblocked: b1, b2, b3, b4 +2 done]", new_note)
        self.assertNotIn("[blocked by", new_note)
        self.assertNotIn("old-card", new_note)
        self.assertLessEqual(len(new_note), 600, f"note exceeded 600 chars: len={len(new_note)}")

    def test_600_char_note_limit_sentence_boundary_and_huge_tag(self):
        with self.subTest(case="sentence-boundary-budget-minus-1"):
            tag = "[unblocked: b1 done]"
            budget = 600 - len(tag) - 1
            crafted = ("x" * (budget - 2)) + ". trailing words beyond cap"
            b1 = {"id": "b1", "s": "done"}
            dep = self._dep(blockedBy="b1", n=crafted)
            acts = AC.decide(dep, self._ctx([b1, dep]))
            self.assertEqual(len(acts), 2)
            new_note = acts[0][1][2]
            self.assertLessEqual(
                len(new_note),
                600,
                f"sentence-boundary _unblocked_note overflowed 600 chars: len={len(new_note)}",
            )

        with self.subTest(case="huge-tag-with-non-empty-base"):
            huge_blockers = [{"id": f"blocker-{'z' * 160}-{i}", "s": "done"} for i in range(4)]
            dep_huge = self._dep(blockedBy=[b["id"] for b in huge_blockers], n="non-empty base")
            acts_huge = AC.decide(dep_huge, self._ctx(huge_blockers + [dep_huge]))
            self.assertEqual(len(acts_huge), 2)
            self.assertLessEqual(
                len(acts_huge[0][1][2]),
                600,
                f"huge-tag _unblocked_note overflowed 600 chars: len={len(acts_huge[0][1][2])}",
            )

    def test_missing_unknown_and_mixed_done_open_blockers(self):
        b_done = {"id": "b-done", "s": "done"}
        for st in ("planned", "running", "partial", "blocked", "waiting", "backlog"):
            b_open = {"id": "b-open", "s": st}
            with self.subTest(open_state=st):
                dep_mix_list = self._dep(blockedBy=["b-done", "b-open"], n="x")
                self.assertEqual(AC.decide(dep_mix_list, self._ctx([b_done, b_open, dep_mix_list])), [])
                dep_mix_str = self._dep(blockedBy="b-done, b-open", n="x")
                self.assertEqual(AC.decide(dep_mix_str, self._ctx([b_done, b_open, dep_mix_str])), [])

        for unknown_bb in ("ghost-card", ["b-done", "ghost-card"], "b-done, ghost-card"):
            with self.subTest(unknown_bb=unknown_bb):
                dep = self._dep(blockedBy=unknown_bb, n="x")
                self.assertEqual(AC.decide(dep, self._ctx([b_done, dep])), [])

    def test_ext_and_time_blockers_never_clear(self):
        b_done = {"id": "b-done", "s": "done"}
        cases = [
            "ext:dns",
            "EXT:vendor-approval",
            "time:2026-12-31",
            "TIME:2026-12-31T12:00Z",
            ["b-done", "ext:dns"],
            ["b-done", "time:2026-12-31"],
            "b-done, ext:dns",
            "ext:dns, b-done",
            "b-done, TIME:2026-12-31",
        ]
        for bb in cases:
            with self.subTest(bb=bb):
                dep = self._dep(blockedBy=bb, n="waiting")
                self.assertEqual(AC.decide(dep, self._ctx([b_done, dep])), [])

    def test_reverse_blocks_edges_hold_while_open_and_clear_when_done(self):
        b_done = {"id": "b-done", "s": "done"}
        dep = self._dep(blockedBy="b-done", n="ready")

        # Open reverse blockers (list, single string, title ref, comma string)
        for label, blocks_val in [
            ("list-id", ["dep-card"]),
            ("str-id", "dep-card"),
            ("list-title", ["Dependent Task Title"]),
            ("comma-str", "unrelated-card, dep-card"),
        ]:
            with self.subTest(label=label, blocks=blocks_val):
                holder = {"id": "rev-holder", "s": "running", "blocks": blocks_val}
                acts = AC.decide(dep, self._ctx([b_done, holder, dep]))
                self.assertEqual(acts, [], f"open reverse blocks ({label}) should prevent R15b clear: {acts}")

        # Once reverse holder is done, R15b clears
        holder_done = {"id": "rev-holder", "s": "done", "blocks": ["dep-card"]}
        acts = AC.decide(dep, self._ctx([b_done, holder_done, dep]))
        self.assertEqual(len(acts), 2)
        self.assertEqual(acts[1][0], "field")

    def test_isolate_off_and_missing_task_file_cards_keep_blockedby(self):
        b_done = {"id": "b-done", "s": "done"}
        iso_cases = [
            ("isolate-off-note", {"n": "needs host run: fm-spawn --isolate off"}),
            ("rigneed-host", {"rigNeed": "systemctl --user restart", "n": "clean"}),
            ("host-only-title", {"t": "Host bot-install refresh", "n": "clean"}),
            ("mac-ssh-note", {"n": "needs ssh to the Mac host"}),
            ("no-task-field", {"task": "", "n": "clean"}),
            ("missing-task-file", {"task": os.path.join(self._tmp.name, "does-not-exist.md"), "n": "clean"}),
        ]
        for label, extra in iso_cases:
            with self.subTest(label=label):
                dep = self._dep(blockedBy="b-done", **extra)
                acts = AC.decide(dep, self._ctx([b_done, dep]))
                r15b = [a for a in acts if a[2].startswith("R15 planned")]
                self.assertEqual(r15b, [], f"{label} should not trigger R15b: {acts}")

    def test_job_attached_and_stopnote_cards_keep_blockedby(self):
        b_done = {"id": "b-done", "s": "done"}

        for job_val in ("p1", ["p1"]):
            with self.subTest(job=job_val):
                dep = self._dep(blockedBy="b-done", job=job_val, n="clean")
                acts = AC.decide(dep, self._ctx([b_done, dep]))
                r15b = [a for a in acts if a[2].startswith("R15 planned")]
                self.assertEqual(r15b, [], f"job-attached card should not trigger R15b: {acts}")

        stop_notes = [
            "⏹️ Stopped by owner",
            "⏹️ Paused pending check",
            "⏸️ frozen by dev-freeze-gate",
            "stopped by the owner yesterday",
        ]
        for sn in stop_notes:
            with self.subTest(stop_note=sn):
                dep = self._dep(blockedBy="b-done", n=sn)
                acts = AC.decide(dep, self._ctx([b_done, dep]))
                r15b = [a for a in acts if a[2].startswith("R15 planned")]
                self.assertEqual(r15b, [], f"STOPNOTE card should not trigger R15b: {acts}")

    def test_boat_mr_pending_and_orphan_pr_retarget_holds(self):
        b_done = {
            "id": "b-done",
            "s": "done",
            "l": "https://github.com/org/repo/pull/42",
        }
        orphan = {
            "id": "orphan-pr-repo-42",
            "s": "planned",
            "t": "PR #42: left open after card b-done ended",
            "l": "https://github.com/org/repo/pull/42",
        }

        # 1. Active orphan-pr-* retargets blockedBy and strips stale [unblocked: ...] mark
        dep_rt = self._dep(blockedBy="b-done", n="ready [unblocked: b-done done]")
        acts_rt = AC.decide(
            dep_rt,
            self._ctx([b_done, orphan, dep_rt], orphan_map=None),
        )
        self.assertTrue(acts_rt, "expected retarget action")
        self.assertEqual(acts_rt[0][0], "field")
        self.assertEqual(acts_rt[0][1][:3], ["dep-card", "blockedBy", "orphan-pr-repo-42"])
        self.assertTrue(
            any(a[0] == "set" and "[unblocked:" not in a[1][2] for a in acts_rt),
            f"expected retarget to strip stale [unblocked: ...] from planned note: {acts_rt}",
        )

        # 2. Boat MR pending holds R15b without clearing blockedBy
        dep_boat = self._dep(blockedBy="b-done", n="waiting")
        acts_boat = AC.decide(
            dep_boat,
            self._ctx([b_done, dep_boat], orphan_map={}, boat_mr_pending={"b-done": "pending Boat MR"}),
        )
        self.assertEqual(acts_boat, [])

    def test_idempotency_on_second_pass_and_partial_apply(self):
        b_done = {"id": "b-done", "s": "done"}
        dep = self._dep(blockedBy="b-done", n="Wait for upstream [blocked by b-done]")
        acts1 = AC.decide(dep, self._ctx([b_done, dep]))
        self.assertEqual(len(acts1), 2)
        new_note = acts1[0][1][2]

        # Full apply -> second pass is a complete no-op
        dep_after = {**dep, "n": new_note}
        dep_after.pop("blockedBy")
        self.assertEqual(AC.decide(dep_after, self._ctx([b_done, dep_after])), [])

        # Partial apply (note updated, field clear not yet applied) -> no duplicate [unblocked: ...] tag
        dep_partial = {**dep, "n": new_note}
        acts_retry = AC.decide(dep_partial, self._ctx([b_done, dep_partial]))
        self.assertEqual(len(acts_retry), 2)
        self.assertEqual(acts_retry[0][1][2].count("[unblocked:"), 1)
        self.assertEqual(acts_retry[0][1][2], new_note)


class TestAutogrindSkipStackEdgeCases(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()

    def tearDown(self):
        self._tmp.cleanup()

    def _write_task(self, name, content):
        p = os.path.join(self._tmp.name, name)
        with open(p, "w", encoding="utf-8") as f:
            f.write(content)
        return p

    def _ctx(self, card, task_text, stack=None, **overrides):
        ctx = {
            "byId": {card["id"]: card},
            "holds": {},
            "cfg": copy.deepcopy(AG.DEFAULTS),
            "queued": set(),
            "taskText": task_text,
            "now": NOW_MS,
            "receipts": {},
            "stack": stack or card.get("stack") or "fun",
            "recent": {},
            "tries": {},
            "progress": {},
            "today": datetime.date(2026, 12, 21),
        }
        ctx.update(overrides)
        return ctx

    def _card(self, task_path, **overrides):
        c = {
            "id": "game-test-card",
            "t": "Build glossy metallic shader for Eleanor GT500",
            "s": "planned",
            "stack": "fun",
            "n": "Clean coding task",
            "task": task_path,
        }
        c.update(overrides)
        return c

    def test_valid_fun_task_headers_plain_and_markdown_variants(self):
        variants = [
            ("plain-full", "# Task\n\nFlow: full\nRepo: ~/Games/eleanor\n\n## Acceptance check\n- ok\n"),
            ("plain-short", "# Task\n\nFlow: short\nRepo: ~/Games/eleanor\n\n## Acceptance check\n- ok\n"),
            ("bullet-bold-colon-in", "# Task\n- **Flow:** full\n- **Repo:** ~/Games/eleanor\n\n## Acceptance check\n- ok\n"),
            ("bullet-bold-colon-out", "# Task\n- **Flow**: short\n- **Repo**: ~/Games/eleanor\n\n## Acceptance check\n- ok\n"),
            ("star-backtick-repo", "# Task\n* **Flow:** full\n* **Repo:** `~/Games/eleanor`\n\n## Acceptance check\n- ok\n"),
            ("bold-no-bullet", "# Task\n**Flow:** full\n**Repo:** ~/Games/eleanor\n\n## Acceptance check\n- ok\n"),
        ]
        for label, text in variants:
            with self.subTest(label=label):
                tp = self._write_task(f"{label}.md", text)
                c = self._card(tp, id=f"fun-{label}")
                self.assertIsNone(AG.skip_reason(c, self._ctx(c, text, stack="fun")))

    def test_non_fun_skip_stacks_hold_unless_code_field_or_autostart(self):
        text = "# Task\n\nFlow: full\nRepo: ~/Github/app\nRisk: code\n\n## Acceptance check\n- ok\n"
        tp = self._write_task("non-fun.md", text)
        for stack in ("personal", "medical", "home"):
            with self.subTest(stack=stack, mode="task-header-only"):
                c = self._card(tp, id=f"task-{stack}", stack=stack)
                ctx = self._ctx(c, text, stack=stack)
                why = AG.skip_reason(c, ctx)
                self.assertEqual(why, f"owner's own errand ({stack} stack)")
                self.assertEqual(ctx.get("fired"), "skip-stack")
            with self.subTest(stack=stack, mode="card-risk-code"):
                c = self._card(tp, id=f"task-{stack}-code", stack=stack, risk="code")
                self.assertIsNone(AG.skip_reason(c, self._ctx(c, text, stack=stack)))
            with self.subTest(stack=stack, mode="card-autostart"):
                c = self._card(tp, id=f"task-{stack}-auto", stack=stack, autostart=True)
                self.assertIsNone(AG.skip_reason(c, self._ctx(c, text, stack=stack)))

    def test_invalid_repo_values_held_in_fun(self):
        for bad_repo in ("none", "n/a", "na", "-", "tbd", "null", "unknown", "N/A", "TBD", "`none`"):
            with self.subTest(repo=bad_repo):
                text = f"# Task\n\nFlow: full\nRepo: {bad_repo}\n\n## Acceptance check\n- ok\n"
                tp = self._write_task(f"bad-repo-{abs(hash(bad_repo))}.md", text)
                c = self._card(tp, id="fun-bad-repo")
                ctx = self._ctx(c, text, stack="fun")
                self.assertEqual(AG.skip_reason(c, ctx), "owner's own errand (fun stack)")
                self.assertEqual(ctx.get("fired"), "skip-stack")

    def test_template_flow_full_pipe_short_rejected(self):
        for flow_line in ("Flow: full|short", "Flow: full | short", "- **Flow:** full|short"):
            with self.subTest(flow_line=flow_line):
                text = f"# Task\n\n{flow_line}\nRepo: ~/Games/eleanor\n\n## Acceptance check\n- ok\n"
                tp = self._write_task(f"tpl-{abs(hash(flow_line))}.md", text)
                c = self._card(tp, id="fun-template-flow")
                ctx = self._ctx(c, text, stack="fun")
                self.assertEqual(AG.skip_reason(c, ctx), "owner's own errand (fun stack)")
                self.assertEqual(ctx.get("fired"), "skip-stack")

    def test_body_only_headers_after_line_25_rejected(self):
        # Lines 1..25 are filler -> Flow/Repo on lines 26-27 must be ignored
        filler25 = "\n".join(f"Line {i}" for i in range(1, 26))
        body_only = f"{filler25}\nFlow: full\nRepo: ~/Games/eleanor\n\n## Acceptance check\n- ok\n"
        tp_late = self._write_task("late.md", body_only)
        c_late = self._card(tp_late, id="fun-late-hdr")
        ctx_late = self._ctx(c_late, body_only, stack="fun")
        self.assertEqual(AG.skip_reason(c_late, ctx_late), "owner's own errand (fun stack)")
        self.assertEqual(ctx_late.get("fired"), "skip-stack")

        # Exact boundary: Flow on line 24, Repo on line 25 -> inside [:25] -> passes
        filler23 = "\n".join(f"Line {i}" for i in range(1, 24))
        boundary_ok = f"{filler23}\nFlow: full\nRepo: ~/Games/eleanor\n\n## Acceptance check\n- ok\n"
        tp_ok = self._write_task("boundary-ok.md", boundary_ok)
        c_ok = self._card(tp_ok, id="fun-boundary-ok")
        self.assertIsNone(AG.skip_reason(c_ok, self._ctx(c_ok, boundary_ok, stack="fun")))

        # Exact boundary: Flow on line 25, Repo on line 26 -> Repo cut off -> held
        filler24 = "\n".join(f"Line {i}" for i in range(1, 25))
        boundary_cut = f"{filler24}\nFlow: full\nRepo: ~/Games/eleanor\n\n## Acceptance check\n- ok\n"
        tp_cut = self._write_task("boundary-cut.md", boundary_cut)
        c_cut = self._card(tp_cut, id="fun-boundary-cut")
        ctx_cut = self._ctx(c_cut, boundary_cut, stack="fun")
        self.assertEqual(AG.skip_reason(c_cut, ctx_cut), "owner's own errand (fun stack)")
        self.assertEqual(ctx_cut.get("fired"), "skip-stack")

    def test_backlog_vs_planned_in_fun(self):
        text = "# Task\n\nFlow: full\nRepo: ~/Games/eleanor\n\n## Acceptance check\n- ok\n"
        tp = self._write_task("state-check.md", text)
        c_planned = self._card(tp, s="planned")
        self.assertIsNone(AG.skip_reason(c_planned, self._ctx(c_planned, text, stack="fun")))

        for st in ("backlog", "partial"):
            with self.subTest(state=st):
                c_other = self._card(tp, s=st)
                ctx = self._ctx(c_other, text, stack="fun")
                self.assertEqual(AG.skip_reason(c_other, ctx), "owner's own errand (fun stack)")
                self.assertEqual(ctx.get("fired"), "skip-stack")

    def test_owner_signals_and_gates_of_peeling_with_owner_manual_waived(self):
        text = "# Task\n\nFlow: full\nRepo: ~/Games/eleanor\n\n## Acceptance check\n- ok\n"
        tp = self._write_task("owner-peel.md", text)

        # 1. owner=True / "true" / "1" / 1: hits owner-field AND skip-stack when peeled
        for oval in (True, "true", "1", 1):
            with self.subTest(owner=oval):
                c = self._card(tp, owner=oval, risk="code", autostart=True)
                ctx = self._ctx(c, text, stack="fun")
                self.assertEqual(AG.skip_reason(c, ctx), "owner task (owner field)")
                rules = [g["rule"] for g in AG.gates_of(c, ctx)]
                self.assertIn("owner-field", rules)
                self.assertIn("skip-stack", rules)

        # 2. #owner-manual tag: hits owner-manual AND skip-stack even when owner-manual is waived
        c_tag = self._card(tp, tags=["owner-manual"], risk="code", autostart=True)
        ctx_tag = self._ctx(c_tag, text, stack="fun")
        self.assertEqual(AG.skip_reason(c_tag, ctx_tag), "owner-manual")
        waived_ctx = {**ctx_tag, "waive": frozenset({"owner-manual"})}
        self.assertEqual(AG.skip_reason(c_tag, waived_ctx), "owner's own errand (fun stack)")
        self.assertEqual(waived_ctx.get("fired"), "skip-stack")
        rules_tag = [g["rule"] for g in AG.gates_of(c_tag, ctx_tag)]
        self.assertIn("owner-manual", rules_tag)
        self.assertIn("skip-stack", rules_tag)

        # 3. owner- id prefix: hits owner-manual AND skip-stack even when owner-manual is waived
        c_pref = self._card(tp, id="owner-eleanor-gloss", risk="code", autostart=True)
        ctx_pref = self._ctx(c_pref, text, stack="fun")
        self.assertEqual(AG.skip_reason(c_pref, ctx_pref), "owner-manual")
        waived_pref = {**ctx_pref, "waive": frozenset({"owner-manual"})}
        self.assertEqual(AG.skip_reason(c_pref, waived_pref), "owner's own errand (fun stack)")
        rules_pref = [g["rule"] for g in AG.gates_of(c_pref, ctx_pref)]
        self.assertIn("owner-manual", rules_pref)
        self.assertIn("skip-stack", rules_pref)

    def test_risk_research_vs_risk_code(self):
        text = "# Task\n\nFlow: full\nRepo: ~/Github/tool\n\n## Acceptance check\n- ok\n"
        tp = self._write_task("risk-cmp.md", text)

        # In personal/medical/home: risk="research" stays held; risk="code" passes
        for stack in ("personal", "medical", "home"):
            with self.subTest(stack=stack):
                c_res = self._card(tp, id=f"{stack}-res", stack=stack, risk="research")
                ctx_res = self._ctx(c_res, text, stack=stack)
                self.assertEqual(AG.skip_reason(c_res, ctx_res), f"owner's own errand ({stack} stack)")
                self.assertEqual(ctx_res.get("fired"), "skip-stack")

                c_code = self._card(tp, id=f"{stack}-code", stack=stack, risk="code")
                self.assertIsNone(AG.skip_reason(c_code, self._ctx(c_code, text, stack=stack)))

        # In fun backlog: risk="research" stays held; risk="code" passes
        c_fun_bl_res = self._card(tp, id="fun-bl-res", stack="fun", s="backlog", risk="research")
        self.assertEqual(AG.skip_reason(c_fun_bl_res, self._ctx(c_fun_bl_res, text, stack="fun")), "owner's own errand (fun stack)")
        c_fun_bl_code = self._card(tp, id="fun-bl-code", stack="fun", s="backlog", risk="code")
        self.assertIsNone(AG.skip_reason(c_fun_bl_code, self._ctx(c_fun_bl_code, text, stack="fun")))

        # In fun planned with no valid repo: risk="research" stays held; risk="code" passes
        no_repo_text = "# Task\n\nFlow: full\nRepo: none\n\n## Acceptance check\n- ok\n"
        tp_nr = self._write_task("fun-no-repo.md", no_repo_text)
        c_nr_res = self._card(tp_nr, id="fun-nr-res", stack="fun", s="planned", risk="research")
        self.assertEqual(AG.skip_reason(c_nr_res, self._ctx(c_nr_res, no_repo_text, stack="fun")), "owner's own errand (fun stack)")
        c_nr_code = self._card(tp_nr, id="fun-nr-code", stack="fun", s="planned", risk="code")
        self.assertIsNone(AG.skip_reason(c_nr_code, self._ctx(c_nr_code, no_repo_text, stack="fun")))

    def test_downstream_risk_and_secrets_gates_not_shadowed_by_skip_stack(self):
        base_text = "# Task\n\nFlow: full\nRepo: ~/Games/eleanor\n\n## Acceptance check\n- ok\n"
        tp = self._write_task("downstream.md", base_text)

        cases = [
            ("risk-secrets", self._card(tp, risk="secrets"), base_text, "risk-declared"),
            ("tag-secrets", self._card(tp, tags=["secrets"]), base_text, "secrets"),
            ("risk-destructive", self._card(tp, risk="destructive"), base_text, "risk-declared"),
            ("risk-arming", self._card(tp, risk="arming"), base_text, "risk-declared"),
            ("risk-service-deploy", self._card(tp, risk="service-deploy"), base_text, "svc-release"),
            ("personal-code-secrets-tag", self._card(tp, stack="personal", risk="code", tags=["api-keys"]), base_text, "secrets"),
        ]
        for label, card, ttxt, expected_rule in cases:
            with self.subTest(label=label):
                ctx = self._ctx(card, ttxt, stack=card["stack"])
                why = AG.skip_reason(card, ctx)
                self.assertIsNotNone(why)
                self.assertNotEqual(ctx.get("fired"), "skip-stack", f"{label} was shadowed by skip-stack: {why}")
                self.assertEqual(ctx.get("fired"), expected_rule, f"{label}: got {ctx.get('fired')} ({why})")

        # Prose secret request in fun planned valid-header card (not declared safe)
        sec_text = (
            "# Task\n\nFlow: full\nRepo: ~/Games/eleanor\n\n"
            "Needs an API key and OAuth sign-in from the owner.\n\n"
            "## Acceptance check\n- ok\n"
        )
        tp_sec = self._write_task("sec-prose.md", sec_text)
        c_sec = self._card(tp_sec, id="fun-sec-prose")
        ctx_sec = self._ctx(c_sec, sec_text, stack="fun")
        why_sec = AG.skip_reason(c_sec, ctx_sec)
        self.assertEqual(ctx_sec.get("fired"), "secrets", f"expected secrets, got {ctx_sec.get('fired')} ({why_sec})")

        # Engine deploy line in fun planned valid-header card
        dep_text = (
            "# Task\n\nFlow: full\nRepo: ~/Games/eleanor\nDeploy: exec-node\n\n"
            "## Acceptance check\n- ok\n"
        )
        tp_dep = self._write_task("eng-dep.md", dep_text)
        c_dep = self._card(tp_dep, id="fun-eng-dep")
        ctx_dep = self._ctx(c_dep, dep_text, stack="fun")
        why_dep = AG.skip_reason(c_dep, ctx_dep)
        self.assertEqual(ctx_dep.get("fired"), "engine-deploy", f"expected engine-deploy, got {ctx_dep.get('fired')} ({why_dep})")


class TestUnblockNotifyEdgeCases(unittest.TestCase):
    def _ok_http(self, posts, health_stacks=None):
        stacks = [{"stack": "fun", "threadId": "1450000000243269632"}] if health_stacks is None else health_stacks

        def fn(method, url, body, timeout):
            if method == "GET" and url.endswith("/health"):
                return 200, {"stacks": stacks}
            posts.append((method, url, body))
            return 200, {"ok": True}

        return fn

    def test_more_than_four_blockers_canonical_dedup_before_and_after_sorted(self):
        blockers = [{"id": f"b{i}", "s": "done", "doneAt": NOW_MS - 30_000} for i in range(1, 7)]
        dep_before = {
            "id": "dep-6",
            "s": "planned",
            "stack": "fun",
            "t": "Follow-up 6",
            "blockedBy": [b["id"] for b in blockers],
            "n": "waiting",
        }
        dep_after = {
            "id": "dep-6",
            "s": "planned",
            "stack": "fun",
            "t": "Follow-up 6",
            "n": "waiting [unblocked: b1, b2, b3, b4 +2 done]",
        }
        posts, cache, ledger = [], {}, {}
        http_fn = self._ok_http(posts)
        gates = {"dep-6": {"gates": [{"rule": "repo"}]}}

        # Before R15b clears blockedBy (6 blockers present)
        r1 = UN.notify_unblocked_holds(
            blockers + [dep_before], set(), [("dep-6", "no repo")], gates,
            {"byId": {c["id"]: c for c in blockers + [dep_before]}, "receipts": {}},
            stack_of_fn=lambda c: "fun", post_url="http://127.0.0.1:47821/post",
            cache=cache, ledger=ledger, now_ms=NOW_MS, http_fn=http_fn,
        )
        self.assertEqual(len(r1), 1)
        self.assertEqual(len(posts), 1)

        # After R15b stamps [unblocked: b1, b2, b3, b4 +2 done] and removes blockedBy
        r2 = UN.notify_unblocked_holds(
            blockers + [dep_after], set(), [("dep-6", "no repo")], gates,
            {"byId": {c["id"]: c for c in blockers + [dep_after]}, "receipts": {}},
            stack_of_fn=lambda c: "fun", post_url="http://127.0.0.1:47821/post",
            cache=cache, ledger=ledger, now_ms=NOW_MS + 60_000, http_fn=http_fn,
        )
        self.assertEqual(r2, [])
        self.assertEqual(len(posts), 1)

    def test_more_than_four_blockers_canonical_dedup_unsorted_end_to_end(self):
        """Adversarial: 6 unsorted blockers before vs after fm-autoclear R15b must produce the same dedup sig."""
        with tempfile.TemporaryDirectory() as tmp:
            tf = os.path.join(tmp, "dep.md")
            with open(tf, "w", encoding="utf-8") as f:
                f.write("# Task\n\nFlow: full\nRepo: ~/Games/eleanor\n\n## Acceptance check\n- ok\n")
            ids = ["z6", "z5", "m4", "m3", "a2", "a1"]
            blockers = [{"id": bid, "s": "done", "doneAt": NOW_MS - 30_000} for bid in ids]
            dep_before = {
                "id": "dep-unsorted",
                "s": "planned",
                "stack": "fun",
                "t": "Follow-up unsorted",
                "blockedBy": list(ids),
                "n": "waiting",
                "task": tf,
            }
            posts, cache, ledger = [], {}, {}
            http_fn = self._ok_http(posts)
            gates = {"dep-unsorted": {"gates": [{"rule": "repo"}]}}

            # Tick 1 (before fm-autoclear clears blockedBy)
            r1 = UN.notify_unblocked_holds(
                blockers + [dep_before], set(), [("dep-unsorted", "no repo")], gates,
                {"byId": {c["id"]: c for c in blockers + [dep_before]}, "receipts": {}},
                stack_of_fn=lambda c: "fun", post_url="http://127.0.0.1:47821/post",
                cache=cache, ledger=ledger, now_ms=NOW_MS, http_fn=http_fn,
            )
            self.assertEqual(len(r1), 1)

            # Run real fm-autoclear R15b to generate [unblocked: ... +2 done]
            ac_ctx = {
                "items": blockers + [dep_before],
                "now": NOW_S,
                "jobs_ok": False,
                "holds": {},
                "orphan_map": {},
                "boat_mr_pending": {},
                "file": lambda _p: None,
                "answer": lambda _u: None,
                "receipt": lambda _cid: None,
                "live_ids": set(),
            }
            acts = AC.decide(dep_before, ac_ctx)
            self.assertEqual(len(acts), 2)
            dep_after = {**dep_before, "n": acts[0][1][2]}
            dep_after.pop("blockedBy")

            # Tick 2 (after fm-autoclear clears blockedBy): must STILL dedup!
            r2 = UN.notify_unblocked_holds(
                blockers + [dep_after], set(), [("dep-unsorted", "no repo")], gates,
                {"byId": {c["id"]: c for c in blockers + [dep_after]}, "receipts": {}},
                stack_of_fn=lambda c: "fun", post_url="http://127.0.0.1:47821/post",
                cache=cache, ledger=ledger, now_ms=NOW_MS + 60_000, http_fn=http_fn,
            )
            self.assertEqual(
                r2,
                [],
                f"unsorted >4 blockers broke canonical dedup after R15b note={dep_after['n']!r}, ledger={ledger!r}",
            )
            self.assertEqual(len(posts), 1)

    def test_reblocked_cards_forward_reverse_receipt_and_pending_done(self):
        by_id = {
            "b-done": {"id": "b-done", "s": "done", "doneAt": NOW_MS - 30_000},
            "b-open": {"id": "b-open", "s": "running", "t": "Open Upstream Work"},
            "rev-open": {"id": "rev-open", "s": "planned", "blocks": "other, dep-rev"},
            "rev-done": {"id": "rev-done", "s": "done", "blocks": ["dep-rev-done"]},
            "dep-fwd": {"id": "dep-fwd", "s": "planned", "blockedBy": "b-open", "n": "[unblocked: b-done done]"},
            "dep-fwd-title": {"id": "dep-fwd-title", "s": "planned", "blockedBy": "Open Upstream Work", "n": "[unblocked: b-done done]"},
            "dep-fwd-ext": {"id": "dep-fwd-ext", "s": "planned", "blockedBy": "b-done, ext:dns", "n": "[unblocked: b-done done]"},
            "dep-fwd-missing": {"id": "dep-fwd-missing", "s": "planned", "blockedBy": "ghost", "n": "[unblocked: b-done done]"},
            "dep-rev": {"id": "dep-rev", "s": "planned", "n": "[unblocked: b-done done]"},
            "dep-rev-done": {"id": "dep-rev-done", "s": "planned", "n": "[unblocked: b-done done]"},
            "dep-rec-partial": {"id": "dep-rec-partial", "s": "partial", "n": "[unblocked: b-done done]"},
            "dep-rec-blocked": {"id": "dep-rec-blocked", "s": "blocked", "n": "[unblocked: b-done done]"},
            "dep-rec-ext": {"id": "dep-rec-ext", "s": "partial", "n": "[unblocked: b-done done]"},
            "dep-rec-done": {"id": "dep-rec-done", "s": "partial", "n": "no mark"},
            "dep-pend-bb": {"id": "dep-pend-bb", "s": "planned", "blockedBy": "b-done", "n": "x"},
            "dep-pend-mark": {"id": "dep-pend-mark", "s": "planned", "n": "[unblocked: b-done done]"},
        }
        receipts = {
            "dep-rec-partial": {"result": "blocked", "blockedBy": ["b-open"]},
            "dep-rec-blocked": {"result": "blocked", "blockedBy": "b-done, b-open"},
            "dep-rec-ext": {"result": "blocked", "blockedBy": ["ext:vendor"]},
            "dep-rec-done": {"result": "blocked", "blockedBy": ["b-done"]},
        }

        # Forward re-blocked
        for cid in ("dep-fwd", "dep-fwd-title", "dep-fwd-ext", "dep-fwd-missing"):
            with self.subTest(forward=cid):
                self.assertEqual(UN.extract_unblocked_blockers(by_id[cid], by_id=by_id, now_ms=NOW_MS), [])

        # Reverse re-blocked (open blocks -> []; done blocks -> unblocked)
        self.assertEqual(UN.extract_unblocked_blockers(by_id["dep-rev"], by_id=by_id, now_ms=NOW_MS), [])
        self.assertEqual(UN.extract_unblocked_blockers(by_id["dep-rev-done"], by_id=by_id, now_ms=NOW_MS), ["b-done"])

        # Active receipt re-blocked
        for cid in ("dep-rec-partial", "dep-rec-blocked", "dep-rec-ext"):
            with self.subTest(receipt=cid):
                self.assertEqual(
                    UN.extract_unblocked_blockers(by_id[cid], by_id=by_id, receipts=receipts, now_ms=NOW_MS),
                    [],
                )
        # Receipt with all-done blockers + pick_why="blockers done" surfaces b-done
        self.assertEqual(
            UN.extract_unblocked_blockers(
                by_id["dep-rec-done"], by_id=by_id, receipts=receipts, pick_why="blockers done", now_ms=NOW_MS
            ),
            ["b-done"],
        )

        # Pending done blocker: truthy return AND raising exception fail closed
        self.assertEqual(
            UN.extract_unblocked_blockers(
                by_id["dep-pend-bb"], by_id=by_id, pending_done_fn=lambda refs, _: {"b-done": "pending"}
            ),
            [],
        )
        self.assertEqual(
            UN.extract_unblocked_blockers(
                by_id["dep-pend-bb"], by_id=by_id, pending_done_fn=lambda refs, _: (_ for _ in ()).throw(RuntimeError("boom"))
            ),
            [],
        )
        # Adversarial: pending done blocker when card only carries [unblocked: b-done done] (no blockedBy field)
        self.assertEqual(
            UN.extract_unblocked_blockers(
                by_id["dep-pend-mark"], by_id=by_id, pending_done_fn=lambda refs, _: {"b-done": "orphan-pr-1"}
            ),
            [],
            "pending_done_fn should also guard blockers parsed from [unblocked: ...] mark",
        )

    def test_cooldown_refused_recent_live_counter_churn_dedup(self):
        cards = [
            {"id": "b1", "s": "done", "doneAt": NOW_MS - 30_000},
            {"id": "c-cool", "s": "planned", "stack": "fun", "t": "Cooldown card", "n": "[unblocked: b1 done]"},
            {"id": "c-ref", "s": "planned", "stack": "fun", "t": "Refused card", "n": "[unblocked: b1 done]"},
            {"id": "c-rec", "s": "planned", "stack": "fun", "t": "Recent card", "n": "[unblocked: b1 done]"},
            {"id": "c-bb", "s": "planned", "stack": "fun", "t": "Blocked-by rule", "n": "[unblocked: b1 done]"},
        ]
        ctx = {"byId": {c["id"]: c for c in cards}, "receipts": {}}
        gates = {
            "c-cool": {"gates": [{"rule": "cooldown"}]},
            "c-ref": {"gates": [{"rule": "refused"}]},
            "c-rec": {"gates": [{"rule": "recent"}]},
            "c-bb": {"gates": [{"rule": "blocked-by"}]},
        }
        posts, cache, ledger = [], {}, {}
        http_fn = self._ok_http(posts)

        # Tick 1
        r1 = UN.notify_unblocked_holds(
            cards, set(),
            [
                ("c-cool", "blocked receipt 2 min ago (cooldown 15 min)"),
                ("c-ref", "fm-spawn refused it 1 min ago (tab cap)"),
                ("c-rec", "auto-started 0.2 h ago (launched)"),
                ("c-bb", "blocked by something"),
            ],
            gates, ctx, stack_of_fn=lambda c: "fun",
            post_url="http://127.0.0.1:47821/post", cache=cache, ledger=ledger,
            now_ms=NOW_MS, http_fn=http_fn,
        )
        self.assertEqual([x["card"] for x in r1], ["c-cool", "c-ref", "c-rec"])
        self.assertEqual(len(posts), 3)

        # Tick 2: every live counter changed -> 0 new posts
        r2 = UN.notify_unblocked_holds(
            cards, set(),
            [
                ("c-cool", "blocked receipt 11 min ago (cooldown 15 min)"),
                ("c-ref", "fm-spawn refused it 4 min ago (tab cap)"),
                ("c-rec", "auto-started 0.9 h ago (launched)"),
            ],
            gates, ctx, stack_of_fn=lambda c: "fun",
            post_url="http://127.0.0.1:47821/post", cache=cache, ledger=ledger,
            now_ms=NOW_MS + 300_000, http_fn=http_fn,
        )
        self.assertEqual(r2, [])
        self.assertEqual(len(posts), 3)

        # Tick 3: canonical rule transitions cooldown -> repo -> posts once for c-cool
        gates_changed = {**gates, "c-cool": {"gates": [{"rule": "repo"}]}}
        r3 = UN.notify_unblocked_holds(
            cards, set(),
            [("c-cool", "no repo (add a Repo: line)")],
            gates_changed, ctx, stack_of_fn=lambda c: "fun",
            post_url="http://127.0.0.1:47821/post", cache=cache, ledger=ledger,
            now_ms=NOW_MS + 600_000, http_fn=http_fn,
        )
        self.assertEqual([x["card"] for x in r3], ["c-cool"])
        self.assertEqual(r3[0]["rule"], "repo")
        self.assertEqual(len(posts), 4)

    def test_post_failed_ms_6h_backoff_expiration_and_retry(self):
        row = {
            "card": "dep-start",
            "stack": "fun",
            "lane": "claude",
            "result": "started",
            "unblockedFrom": ["b1"],
        }
        cards_by_id = {"dep-start": {"id": "dep-start", "t": "Dep Start", "stack": "fun"}}
        fail_mode = [True]
        post_attempts = []

        def flaky_http(method, url, body, timeout):
            if method == "GET":
                return 200, {"stacks": [{"stack": "fun", "threadId": "1450000000243269632"}]}
            post_attempts.append((url, body))
            if fail_mode[0]:
                return 400, {"error": "unknown channel"}
            return 200, {"ok": True}

        ledger, cache = {}, {}
        # T=0: fails -> enters 6h backoff
        r0 = UN.notify_confirmed_starts(
            [row], cards_by_id, post_url="http://127.0.0.1:47821/post",
            cache=cache, ledger=ledger, now_ms=NOW_MS, http_fn=flaky_http,
        )
        self.assertEqual(r0, [])
        self.assertEqual(len(post_attempts), 1)
        self.assertEqual(ledger["dep-start"]["postFailedMs"], NOW_MS)
        self.assertNotIn("sig", ledger["dep-start"])

        # T = 6h - 1ms: still inside backoff -> 0 retries
        fail_mode[0] = False
        r_before = UN.notify_confirmed_starts(
            [row], cards_by_id, post_url="http://127.0.0.1:47821/post",
            cache=cache, ledger=ledger, now_ms=NOW_MS + UN.BOT_FAILED_BACKOFF_MS - 1, http_fn=flaky_http,
        )
        self.assertEqual(r_before, [])
        self.assertEqual(len(post_attempts), 1)

        # T = 6h exact: backoff expired -> retries and latches sig
        r_after = UN.notify_confirmed_starts(
            [row], cards_by_id, post_url="http://127.0.0.1:47821/post",
            cache=cache, ledger=ledger, now_ms=NOW_MS + UN.BOT_FAILED_BACKOFF_MS, http_fn=flaky_http,
        )
        self.assertEqual(len(r_after), 1)
        self.assertEqual(len(post_attempts), 2)
        self.assertEqual(ledger["dep-start"]["sig"], "started:b1")
        self.assertNotIn("postFailedMs", ledger["dep-start"])

        # Hold notifications: same 6h backoff + immediate retry on rule change
        cards = [
            {"id": "b1", "s": "done", "doneAt": NOW_MS - 10_000},
            {"id": "dep-hold", "s": "planned", "stack": "fun", "t": "Dep Hold", "n": "[unblocked: b1 done]"},
        ]
        ctx = {"byId": {c["id"]: c for c in cards}, "receipts": {}}
        h_led, h_cache = {}, {}
        fail_mode[0] = True
        post_attempts.clear()

        self.assertEqual(
            UN.notify_unblocked_holds(
                cards, set(), [("dep-hold", "no repo")], {"dep-hold": {"gates": [{"rule": "repo"}]}},
                ctx, stack_of_fn=lambda c: "fun", post_url="http://127.0.0.1:47821/post",
                cache=h_cache, ledger=h_led, now_ms=NOW_MS, http_fn=flaky_http,
            ),
            [],
        )
        self.assertEqual(len(post_attempts), 1)

        # Same sig at 6h - 1ms -> still suppressed
        fail_mode[0] = False
        self.assertEqual(
            UN.notify_unblocked_holds(
                cards, set(), [("dep-hold", "no repo")], {"dep-hold": {"gates": [{"rule": "repo"}]}},
                ctx, stack_of_fn=lambda c: "fun", post_url="http://127.0.0.1:47821/post",
                cache=h_cache, ledger=h_led, now_ms=NOW_MS + UN.BOT_FAILED_BACKOFF_MS - 1, http_fn=flaky_http,
            ),
            [],
        )
        self.assertEqual(len(post_attempts), 1)

        # Different canonical rule during 6h backoff -> retries immediately
        r_new_sig = UN.notify_unblocked_holds(
            cards, set(), [("dep-hold", "host mac")], {"dep-hold": {"gates": [{"rule": "other-host"}]}},
            ctx, stack_of_fn=lambda c: "fun", post_url="http://127.0.0.1:47821/post",
            cache=h_cache, ledger=h_led, now_ms=NOW_MS + 60_000, http_fn=flaky_http,
        )
        self.assertEqual(len(r_new_sig), 1)
        self.assertEqual(len(post_attempts), 2)

    def test_held_true_response_handling(self):
        held_flag = [True]

        def http_fn(method, url, body, timeout):
            if method == "GET":
                return 200, {"stacks": [{"stack": "fun", "threadId": "1450000000243269632"}]}
            return 200, ({"ok": True, "held": True} if held_flag[0] else {"ok": True})

        ok, detail = UN.post_stack_message("1450000000243269632", "hello", post_url="http://127.0.0.1:47821/post", http_fn=http_fn)
        self.assertFalse(ok)
        self.assertEqual(detail, "held")

        cards = [
            {"id": "b1", "s": "done", "doneAt": NOW_MS - 10_000},
            {"id": "c-held", "s": "planned", "stack": "fun", "t": "Held Card", "n": "[unblocked: b1 done]"},
        ]
        ctx = {"byId": {c["id"]: c for c in cards}, "receipts": {}}
        ledger, cache = {}, {}
        r1 = UN.notify_unblocked_holds(
            cards, set(), [("c-held", "no repo")], {"c-held": {"gates": [{"rule": "repo"}]}},
            ctx, stack_of_fn=lambda c: "fun", post_url="http://127.0.0.1:47821/post",
            cache=cache, ledger=ledger, now_ms=NOW_MS, http_fn=http_fn,
        )
        self.assertEqual(r1, [])
        self.assertIn("postFailedMs", ledger["c-held"])
        self.assertNotIn("sig", ledger["c-held"])

        # Retries and latches after 6h once bot stops returning held=True
        held_flag[0] = False
        r2 = UN.notify_unblocked_holds(
            cards, set(), [("c-held", "no repo")], {"c-held": {"gates": [{"rule": "repo"}]}},
            ctx, stack_of_fn=lambda c: "fun", post_url="http://127.0.0.1:47821/post",
            cache=cache, ledger=ledger, now_ms=NOW_MS + UN.BOT_FAILED_BACKOFF_MS, http_fn=http_fn,
        )
        self.assertEqual(len(r2), 1)
        self.assertEqual(ledger["c-held"]["sig"], "skipped:b1:repo")

    def test_missing_and_malformed_health_stacks(self):
        # Empty/None stack never calls HTTP
        calls = []
        self.assertIsNone(UN.resolve_stack_thread("", post_url="http://127.0.0.1:47821/post", cache={}, http_fn=lambda *a: calls.append(a) or (200, {})))
        self.assertIsNone(UN.resolve_stack_thread(None, post_url="http://127.0.0.1:47821/post", cache={}, http_fn=lambda *a: calls.append(a) or (200, {})))
        self.assertEqual(calls, [])

        # HTTP error caches empty mapping and avoids repeated /health calls
        hcalls = []
        cache_err = {}
        err_http = lambda *a: hcalls.append(a) or (503, {"error": "down"})
        self.assertIsNone(UN.resolve_stack_thread("fun", post_url="http://127.0.0.1:47821/post", cache=cache_err, http_fn=err_http))
        self.assertIsNone(UN.resolve_stack_thread("tools", post_url="http://127.0.0.1:47821/post", cache=cache_err, http_fn=err_http))
        self.assertEqual(len(hcalls), 1)

        # Non-dict bodies and mixed/invalid stack rows
        for payload in ([], "bad", None, {}, {"stacks": None}):
            with self.subTest(payload=payload):
                self.assertIsNone(
                    UN.resolve_stack_thread("fun", post_url="http://127.0.0.1:47821/post", cache={}, http_fn=lambda *a, p=payload: (200, p))
                )

        mixed_cache = {}
        mixed_payload = {
            "stacks": [
                None,
                "not-a-dict",
                {"stack": "blank", "threadId": "   "},
                {"stack": "num", "threadId": 12345},
                {"stack": 99, "threadId": "111"},
                {"stack": "ok", "threadId": " 999888 "},
            ]
        }
        mixed_http = lambda *a: (200, mixed_payload)
        self.assertIsNone(UN.resolve_stack_thread("blank", post_url="http://127.0.0.1:47821/post", cache=mixed_cache, http_fn=mixed_http))
        self.assertIsNone(UN.resolve_stack_thread("num", post_url="http://127.0.0.1:47821/post", cache=mixed_cache, http_fn=mixed_http))
        self.assertEqual(UN.resolve_stack_thread("ok", post_url="http://127.0.0.1:47821/post", cache=mixed_cache, http_fn=mixed_http), "999888")

        # Adversarial: non-iterable stacks value (e.g. int 123 or bool True) must fail closed without TypeError
        for bad_stacks in (123, True):
            with self.subTest(bad_stacks=bad_stacks):
                self.assertIsNone(
                    UN.resolve_stack_thread(
                        "fun",
                        post_url="http://127.0.0.1:47821/post",
                        cache={},
                        http_fn=lambda *a, bs=bad_stacks: (200, {"stacks": bs}),
                    )
                )

    def test_post_payload_contract_bot_base_url_and_expect_field_str(self):
        self.assertEqual(UN.bot_base_url("http://127.0.0.1:47821/post"), "http://127.0.0.1:47821")
        self.assertEqual(UN.bot_base_url("http://127.0.0.1:47821/post/"), "http://127.0.0.1:47821")
        self.assertEqual(UN.bot_base_url("http://127.0.0.1:47821/a/b?x=1"), "http://127.0.0.1:47821")
        self.assertEqual(UN.bot_base_url(""), "http://127.0.0.1:47821")
        self.assertEqual(UN.bot_base_url(None), "http://127.0.0.1:47821")
        self.assertEqual(UN.bot_base_url("not-a-url"), "http://127.0.0.1:47821")

        self.assertEqual(UN.expect_field_str(None), "")
        self.assertEqual(UN.expect_field_str("  a, b  "), "a, b")
        self.assertEqual(UN.expect_field_str(["a", " b ", "", "  ", "c"]), "a,b,c")

        captured = []
        ok, detail = UN.post_stack_message(
            "1450000000243269632",
            "status text",
            post_url="http://127.0.0.1:47821/post",
            http_fn=lambda m, u, b, t: captured.append((m, u, b, t)) or (200, {"ok": True}),
        )
        self.assertTrue(ok)
        self.assertEqual(detail, "ok")
        self.assertEqual(captured[0][0], "POST")
        self.assertEqual(captured[0][1], "http://127.0.0.1:47821/post")
        self.assertEqual(
            captured[0][2],
            {"channel": "1450000000243269632", "text": "status text", "skipLinkCheck": True, "status": True},
        )
        self.assertNotIn("card", captured[0][2])

        # Non-digit channel in confirmed start must not render <#...> mention
        posts = []
        UN.notify_confirmed_starts(
            [{"card": "c1", "stack": "fun", "lane": "claude", "result": "started", "channel": "bad-ch\n@everyone", "unblockedFrom": ["b1"]}],
            {"c1": {"id": "c1", "t": "Title", "stack": "fun"}},
            post_url="http://127.0.0.1:47821/post",
            cache={},
            ledger={},
            now_ms=NOW_MS,
            http_fn=self._ok_http(posts),
        )
        self.assertEqual(len(posts), 1)
        self.assertNotIn("<#", posts[0][2]["text"])
        self.assertNotIn("card", posts[0][2])
        self.assertTrue(posts[0][2]["skipLinkCheck"])

    def test_sanitize_fragment_urls_backticks_control_chars_and_truncation(self):
        raw = "Check `code` at https://example.com/a/b and HTTP://foo.bar/c\x00\x07\n\r\t\x1b[31mred\x7f end"
        clean = UN.sanitize_fragment(raw, max_len=90)
        self.assertNotIn("https://", clean.lower())
        self.assertNotIn("http://", clean.lower())
        self.assertNotIn("`", clean)
        self.assertIn("'code'", clean)
        for ch in ("\x00", "\x07", "\n", "\r", "\t", "\x1b", "\x7f"):
            self.assertNotIn(ch, clean)

        # Word-boundary truncation
        long_sentence = "alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi"
        trunc = UN.sanitize_fragment(long_sentence, max_len=32)
        self.assertTrue(trunc.endswith("…"))
        self.assertLessEqual(len(trunc), 33)
        self.assertNotIn("epsil…", trunc)  # should cut cleanly at word boundary

        # Single giant unbroken token
        token = "a" * 120
        trunc_tok = UN.sanitize_fragment(token, max_len=30)
        self.assertEqual(trunc_tok, ("a" * 30) + "…")

    def test_ledger_pruning_done_running_removed_vs_fresh_started_latch(self):
        cards = [
            {"id": "c-done", "s": "done"},
            {"id": "c-run-fresh", "s": "running"},
            {"id": "c-run-exact", "s": "running"},
            {"id": "c-run-stale", "s": "running"},
            {"id": "c-run-skip", "s": "running"},
            {"id": "c-planned", "s": "planned", "stack": "fun"},
        ]
        ledger = {
            "c-removed": {"event": "skipped", "sig": "skipped:b1:repo", "tsMs": NOW_MS - 1000},
            "c-done": {"event": "started", "sig": "started:b1", "tsMs": NOW_MS - 1000},
            "c-run-fresh": {"event": "started", "sig": "started:b1", "tsMs": NOW_MS - (UN.STARTED_KEEP_MS - 1)},
            "c-run-exact": {"event": "started", "sig": "started:b1", "tsMs": NOW_MS - UN.STARTED_KEEP_MS},
            "c-run-stale": {"event": "started", "sig": "started:b1", "tsMs": NOW_MS - UN.STARTED_KEEP_MS - 60_000},
            "c-run-skip": {"event": "skipped", "sig": "skipped:b1:repo", "tsMs": NOW_MS - 1000},
            "c-planned": {"event": "skipped", "sig": "skipped:b1:repo", "tsMs": NOW_MS - 1000},
        }
        UN.notify_unblocked_holds(
            cards, set(), [], {}, {"byId": {c["id"]: c for c in cards}, "receipts": {}},
            stack_of_fn=lambda c: "fun", post_url="http://127.0.0.1:47821/post",
            cache={}, ledger=ledger, now_ms=NOW_MS,
            http_fn=lambda *a: self.fail("no HTTP expected when nothing skipped"),
        )
        self.assertNotIn("c-removed", ledger)
        self.assertNotIn("c-done", ledger)
        self.assertIn("c-run-fresh", ledger)
        self.assertNotIn("c-run-exact", ledger)
        self.assertNotIn("c-run-stale", ledger)
        self.assertNotIn("c-run-skip", ledger)
        self.assertIn("c-planned", ledger)

    def test_dry_run_zero_side_effect_invariant(self):
        http_calls = []
        fail_http = lambda *a: http_calls.append(a) or (200, {})

        # 1. notify_confirmed_starts dry_run=True
        start_ledger = {"existing": {"event": "skipped", "sig": "skipped:x:repo", "tsMs": NOW_MS}}
        start_ledger_before = copy.deepcopy(start_ledger)
        start_cache = {}
        r_start = UN.notify_confirmed_starts(
            [{"card": "c1", "stack": "fun", "lane": "claude", "result": "started", "unblockedFrom": ["b1"]}],
            {"c1": {"id": "c1", "t": "Start Me", "stack": "fun"}},
            post_url="http://127.0.0.1:47821/post",
            cache=start_cache,
            ledger=start_ledger,
            now_ms=NOW_MS,
            dry_run=True,
            http_fn=fail_http,
        )
        self.assertEqual(len(r_start), 1)
        self.assertTrue(r_start[0]["dryRun"])
        self.assertEqual(http_calls, [])
        self.assertEqual(start_ledger, start_ledger_before)
        self.assertEqual(start_cache, {})

        # 2. notify_unblocked_holds dry_run=True (must NOT even prune done/running/removed entries!)
        cards = [
            {"id": "b1", "s": "done", "doneAt": NOW_MS - 10_000},
            {"id": "c-done", "s": "done"},
            {"id": "c-run", "s": "running"},
        ] + [
            {"id": f"c{i}", "s": "planned", "stack": "fun", "t": f"Card {i}", "n": "[unblocked: b1 done]"}
            for i in range(7)
        ]
        hold_ledger = {
            "c-removed": {"event": "skipped", "sig": "skipped:x:repo", "tsMs": NOW_MS - 1000},
            "c-done": {"event": "started", "sig": "started:b1", "tsMs": NOW_MS - 1000},
            "c-run": {"event": "skipped", "sig": "skipped:b1:repo", "tsMs": NOW_MS - 1000},
        }
        hold_ledger_before = copy.deepcopy(hold_ledger)
        hold_cache = {}
        r_hold = UN.notify_unblocked_holds(
            cards,
            set(),
            [(f"c{i}", "no repo") for i in range(7)],
            {f"c{i}": {"gates": [{"rule": "repo"}]} for i in range(7)},
            {"byId": {c["id"]: c for c in cards}, "receipts": {}},
            stack_of_fn=lambda c: "fun",
            post_url="http://127.0.0.1:47821/post",
            cache=hold_cache,
            ledger=hold_ledger,
            now_ms=NOW_MS,
            dry_run=True,
            http_fn=fail_http,
        )
        self.assertEqual(len(r_hold), UN.MAX_HOLD_POSTS_PER_RUN)
        self.assertTrue(all(x.get("dryRun") for x in r_hold))
        self.assertEqual(http_calls, [])
        self.assertEqual(hold_ledger, hold_ledger_before)
        self.assertEqual(hold_cache, {})


if __name__ == "__main__":
    unittest.main()
