#!/usr/bin/env python3
"""Regression & end-to-end tests for card autogrind-unblocked-card-stall.

Covers:
1. Exact 2026-12-21 incident reproduction (game-eleanor-gloss-nyc-env in stack=fun, planned, blockedBy=done card).
2. fm-autoclear R15b planned blocker-done clearing + CAS --expect + retarget strip.
3. fm_autogrind_rules skip-stack agent-work exemption + errand/safety fail-closed checks.
4. fm_autogrind_unblock_notify confirmed-start 🚀 and deduped canonical-rule ⏸️ Discord UX.
"""
import importlib.machinery
import importlib.util
import json
import os
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.realpath(__file__))
ROOT = os.path.dirname(HERE)
KIT_BIN = os.path.join(ROOT, "kit", "bin")
for p in (HERE, KIT_BIN):
    if p not in sys.path:
        sys.path.insert(0, p)

import fm_autogrind_unblock_notify as UN


def _load_script(name, path):
    loader = importlib.machinery.SourceFileLoader(name, path)
    spec = importlib.util.spec_from_loader(name, loader)
    mod = importlib.util.module_from_spec(spec)
    loader.exec_module(mod)
    return mod


class TestUnblockNotifyUnit(unittest.TestCase):
    def test_bot_base_url_and_sanitize(self):
        self.assertEqual(UN.bot_base_url("http://127.0.0.1:47821/post"), "http://127.0.0.1:47821")
        self.assertEqual(UN.bot_base_url("http://127.0.0.1:47821/post/"), "http://127.0.0.1:47821")
        self.assertEqual(UN.bot_base_url(""), "http://127.0.0.1:47821")
        clean = UN.sanitize_fragment("Fix `bug` see https://discord.com/channels/1/2/3\nnow!", 40)
        self.assertNotIn("https://", clean)
        self.assertNotIn("`", clean)
        self.assertNotIn("\n", clean)

    def test_extract_blockers_and_reblocked_fail_closed(self):
        now = 1_800_000_000_000
        by_id = {
            "b-done": {"id": "b-done", "s": "done", "doneAt": now - 60_000},
            "b-open": {"id": "b-open", "s": "running"},
            "c1": {"id": "c1", "s": "planned", "blockedBy": "b-done", "n": "waiting"},
            "c2": {"id": "c2", "s": "planned", "blockedBy": ["b-done"], "n": "ok [unblocked: b-done done]"},
            "c-reblocked": {"id": "c-reblocked", "s": "planned", "blockedBy": "b-open", "n": "x [unblocked: b-done done]"},
            "c-rev-blocked": {"id": "c-rev-blocked", "s": "planned", "n": "x [unblocked: b-done done]"},
            "rev-holder": {"id": "rev-holder", "s": "running", "blocks": ["c-rev-blocked"]},
            "c-ext": {"id": "c-ext", "s": "planned", "blockedBy": ["b-done", "ext:dns"], "n": "x"},
            "c-old": {"id": "c-old", "s": "planned", "blockedBy": "b-ancient", "n": "no mark"},
            "b-ancient": {"id": "b-ancient", "s": "done", "doneAt": now - (48 * 3600 * 1000)},
        }
        self.assertEqual(UN.extract_unblocked_blockers(by_id["c1"], by_id=by_id, now_ms=now, require_recent=True), ["b-done"])
        self.assertEqual(UN.extract_unblocked_blockers(by_id["c2"], by_id=by_id, now_ms=now, require_recent=True), ["b-done"])
        self.assertEqual(UN.extract_unblocked_blockers(by_id["c-reblocked"], by_id=by_id, now_ms=now), [])
        self.assertEqual(UN.extract_unblocked_blockers(by_id["c-rev-blocked"], by_id=by_id, now_ms=now), [])
        self.assertEqual(UN.extract_unblocked_blockers(by_id["c-ext"], by_id=by_id, now_ms=now), [])
        # Recency guard suppresses ancient blockedBy without [unblocked: ...] mark
        self.assertEqual(UN.extract_unblocked_blockers(by_id["c-old"], by_id=by_id, now_ms=now, require_recent=True), [])
        # Explicit [unblocked: ...] mark still surfaces even if blocker doneAt is older
        c_marked_old = {"id": "c-mo", "s": "planned", "n": "ready [unblocked: b-ancient done]"}
        self.assertEqual(UN.extract_unblocked_blockers(c_marked_old, by_id=by_id, now_ms=now, require_recent=True), ["b-ancient"])
        # Pending done blocker (e.g. Boat MR awaiting orphan-pr) returns []
        self.assertEqual(
            UN.extract_unblocked_blockers(by_id["c1"], by_id=by_id, pending_done_fn=lambda refs, _: {"b-done": "pending"}),
            [],
        )

    def test_confirmed_start_posts_once_omits_card_and_handles_backoff(self):
        now = 1_800_000_000_000
        calls = []

        def fake_http(method, url, body, timeout):
            calls.append((method, url, body))
            if method == "GET" and url.endswith("/health"):
                return 200, {"stacks": [{"stack": "fun", "threadId": "1450000000234881024"}]}
            return 200, {"ok": True}

        row = {
            "card": "game-eleanor-gloss-nyc-env",
            "stack": "fun",
            "lane": "claude",
            "result": "started",
            "channel": "1450000001530920960",
            "unblockedFrom": ["game-eleanor-lighting-fix"],
        }
        cards_by_id = {
            "game-eleanor-gloss-nyc-env": {
                "id": "game-eleanor-gloss-nyc-env",
                "t": "Eleanor GT500: gloss clearcoat & NYC scene https://example.com/x",
                "stack": "fun",
            }
        }
        cache, ledger = {}, {}
        res1 = UN.notify_confirmed_starts(
            [row], cards_by_id, post_url="http://127.0.0.1:47821/post",
            cache=cache, ledger=ledger, now_ms=now, http_fn=fake_http,
        )
        self.assertEqual(len(res1), 1)
        post_calls = [c for c in calls if c[0] == "POST"]
        self.assertEqual(len(post_calls), 1)
        payload = post_calls[0][2]
        self.assertEqual(payload["channel"], "1450000000234881024")
        self.assertTrue(payload["skipLinkCheck"])
        self.assertNotIn("card", payload)
        self.assertIn("<#1450000001530920960>", payload["text"])
        self.assertNotIn("https://example.com", payload["text"])

        # Second call with same confirmed start is deduped
        res2 = UN.notify_confirmed_starts(
            [row], cards_by_id, post_url="http://127.0.0.1:47821/post",
            cache=cache, ledger=ledger, now_ms=now + 60_000, http_fn=fake_http,
        )
        self.assertEqual(res2, [])
        self.assertEqual(len([c for c in calls if c[0] == "POST"]), 1)

        # Held response is NOT latched as posted and enters 6h backoff
        def held_http(method, url, body, timeout):
            if method == "GET":
                return 200, {"stacks": [{"stack": "fun", "threadId": "1450000000234881024"}]}
            return 200, {"ok": True, "held": True}

        led_held = {}
        r_held = UN.notify_confirmed_starts(
            [row], cards_by_id, post_url="http://127.0.0.1:47821/post",
            cache={}, ledger=led_held, now_ms=now, http_fn=held_http,
        )
        self.assertEqual(r_held, [])
        self.assertIn("postFailedMs", led_held["game-eleanor-gloss-nyc-env"])
        self.assertNotIn("sig", led_held["game-eleanor-gloss-nyc-env"])

        # Dry run never posts or mutates ledger
        led_dry = {}
        dry_calls = []
        r_dry = UN.notify_confirmed_starts(
            [row], cards_by_id, post_url="http://127.0.0.1:47821/post",
            cache={}, ledger=led_dry, now_ms=now, dry_run=True,
            http_fn=lambda *a: dry_calls.append(a) or (200, {}),
        )
        self.assertEqual(len(r_dry), 1)
        self.assertEqual(dry_calls, [])
        self.assertEqual(led_dry, {})

    def test_hold_notifications_canonical_rule_dedup_and_cap(self):
        now = 1_800_000_000_000
        posts = []

        def fake_http(method, url, body, timeout):
            if method == "GET":
                return 200, {"stacks": [{"stack": "fun", "threadId": "1450000000234881024"}]}
            posts.append(body)
            return 200, {"ok": True}

        cards = [
            {"id": "b1", "s": "done", "doneAt": now - 60_000},
            {"id": "c-cool", "s": "planned", "stack": "fun", "t": "Follow-up card", "n": "ok [unblocked: b1 done]"},
            {"id": "c-q", "s": "planned", "stack": "fun", "t": "Has q", "q": "https://discord.com/channels/1/2/3", "n": "[unblocked: b1 done]"},
            {"id": "c-excl", "s": "planned", "stack": "fun", "t": "Excluded", "n": "[unblocked: b1 done]"},
            {"id": "c-launch", "s": "planned", "stack": "fun", "t": "Launched", "n": "[unblocked: b1 done]"},
        ]
        by_id = {c["id"]: c for c in cards}
        ctx = {"byId": by_id, "receipts": {}}
        gates = {"c-cool": {"gates": [{"rule": "cooldown", "reason": "blocked receipt 4 min ago"}]}}
        cache, ledger = {}, {}

        # Tick 1: posts once with canonical rule "cooldown"
        r1 = UN.notify_unblocked_holds(
            cards, {"c-launch"},
            [("c-cool", "blocked receipt 4 min ago (cooldown 15 min)"),
             ("c-q", "open question (q)"), ("c-excl", "no repo"), ("c-launch", "no repo")],
            gates, ctx, stack_of_fn=lambda c: c.get("stack"),
            post_url="http://127.0.0.1:47821/post", cache=cache, ledger=ledger,
            now_ms=now, exclude_ids={"c-excl"}, http_fn=fake_http,
        )
        self.assertEqual([x["card"] for x in r1], ["c-cool"])
        self.assertEqual(len(posts), 1)
        self.assertNotIn("card", posts[0])
        self.assertTrue(posts[0]["skipLinkCheck"])

        # Tick 2: live minute counter changed ("6 min ago") -> STILL deduped by canonical rule "cooldown"!
        r2 = UN.notify_unblocked_holds(
            cards, set(),
            [("c-cool", "blocked receipt 6 min ago (cooldown 15 min)")],
            gates, ctx, stack_of_fn=lambda c: c.get("stack"),
            post_url="http://127.0.0.1:47821/post", cache=cache, ledger=ledger,
            now_ms=now + 120_000, http_fn=fake_http,
        )
        self.assertEqual(r2, [])
        self.assertEqual(len(posts), 1)

        # Per-run cap <= 5
        many_cards = [{"id": "b1", "s": "done", "doneAt": now - 60_000}] + [
            {"id": f"m{i}", "s": "planned", "stack": "fun", "t": f"Task {i}", "n": "[unblocked: b1 done]"}
            for i in range(8)
        ]
        many_skipped = [(f"m{i}", "no repo") for i in range(8)]
        many_gates = {f"m{i}": {"gates": [{"rule": "repo"}]} for i in range(8)}
        posts.clear()
        rm = UN.notify_unblocked_holds(
            many_cards, set(), many_skipped, many_gates,
            {"byId": {c["id"]: c for c in many_cards}, "receipts": {}},
            stack_of_fn=lambda c: "fun",
            post_url="http://127.0.0.1:47821/post", cache=cache, ledger={},
            now_ms=now, http_fn=fake_http,
        )
        self.assertEqual(len(rm), 5)
        self.assertEqual(len(posts), 5)


class TestIncidentE2E(unittest.TestCase):
    def test_eleanor_gloss_incident_unblocks_passes_autogrind_and_notifies(self):
        """Reproduce the exact 2026-12-21 game-eleanor-gloss-nyc-env stall and prove full recovery."""
        ac = _load_script("fm_autoclear_e2e", os.path.join(KIT_BIN, "fm-autoclear"))
        ag = _load_script("fm_autogrind_e2e", os.path.join(HERE, "fm-autogrind"))

        with tempfile.TemporaryDirectory() as tmp:
            task_file = os.path.join(tmp, "game-eleanor-gloss-nyc-env-task.md")
            with open(task_file, "w", encoding="utf-8") as f:
                f.write(
                    "# Task: Eleanor GT500 gloss & NYC environment\n\n"
                    "Flow: full\n"
                    "Host: rig\n"
                    "Repo: ~/Games/eleanor-gt500-outrun\n"
                    "Risk: code\n\n"
                    "## Acceptance check\n"
                    "- High-gloss paint renders cleanly.\n"
                )
            now_s = 1_800_000_000.0
            now_ms = int(now_s * 1000)
            blocker = {"id": "game-eleanor-lighting-fix", "s": "done", "stack": "fun", "doneAt": now_ms - 30_000}
            dep = {
                "id": "game-eleanor-gloss-nyc-env",
                "t": "Eleanor GT500: replace matte paint with high-gloss metallic clearcoat & NYC night street",
                "area": "fun",
                "s": "planned",
                "n": "Blocked on game-eleanor-lighting-fix (claims held). [blocked by game-eleanor-lighting-fix]",
                "stack": "fun",
                "tags": ["game", "3d", "threejs", "eleanor"],
                "blockedBy": "game-eleanor-lighting-fix",
                "task": task_file,
                "created": now_ms - 3600_000,
                "cts": now_ms - 1800_000,
            }
            # Step 1: fm-autoclear R15b clears blockedBy and stamps [unblocked: ...] in CAS-safe order
            ac_ctx = {
                "items": [blocker, dep],
                "now": now_s,
                "jobs_ok": False,
                "holds": {},
                "orphan_map": {},
                "boat_mr_pending": {},
                "file": lambda _p: None,
                "answer": lambda _u: None,
                "receipt": lambda _cid: None,
                "live_ids": set(),
            }
            acts = ac.decide(dep, ac_ctx)
            self.assertEqual(len(acts), 2)
            self.assertEqual(acts[0][0], "set")
            self.assertEqual(acts[0][1][1], "planned")
            self.assertIn("[unblocked: game-eleanor-lighting-fix done]", acts[0][1][2])
            self.assertNotIn("[blocked by", acts[0][1][2])
            self.assertEqual(acts[1][0], "field")
            self.assertEqual(acts[1][1], ["game-eleanor-gloss-nyc-env", "blockedBy", "-", "--expect", "game-eleanor-lighting-fix"])

            # Apply R15b result to dep card
            dep_after = {**dep, "n": acts[0][1][2]}
            dep_after.pop("blockedBy", None)

            # Step 2: fm-autogrind skip_reason returns None (no false skip-stack errand hold)
            task_text = open(task_file, encoding="utf-8").read()
            ag_ctx = {
                "byId": {blocker["id"]: blocker, dep_after["id"]: dep_after},
                "holds": {},
                "cfg": {**ag.DEFAULTS},
                "queued": set(),
                "taskText": task_text,
                "now": now_ms,
                "receipts": {},
                "stack": "fun",
                "recent": {},
                "tries": {},
                "progress": {},
                "today": ag.datetime.date(2026, 12, 21),
            }
            self.assertIsNone(ag.skip_reason(dep_after, ag_ctx))

            # Step 3: extract_unblocked_blockers picks up the blocker and confirmed start posts to fun stack thread
            ub = UN.extract_unblocked_blockers(dep_after, by_id=ag_ctx["byId"], now_ms=now_ms)
            self.assertEqual(ub, ["game-eleanor-lighting-fix"])
            posted = []

            def fake_http(method, url, body, timeout):
                if method == "GET":
                    return 200, {"stacks": [{"stack": "fun", "threadId": "1450000000234881024"}]}
                posted.append(body)
                return 200, {"ok": True}

            res = UN.notify_confirmed_starts(
                [{"card": dep_after["id"], "stack": "fun", "lane": "claude", "result": "started", "unblockedFrom": ub}],
                ag_ctx["byId"],
                post_url="http://127.0.0.1:47821/post",
                cache={},
                ledger={},
                now_ms=now_ms,
                http_fn=fake_http,
            )
            self.assertEqual(len(res), 1)
            self.assertEqual(posted[0]["channel"], "1450000000234881024")
            self.assertIn("game-eleanor-gloss-nyc-env", posted[0]["text"])
            self.assertIn("game-eleanor-lighting-fix", posted[0]["text"])

    def test_r15b_resolves_relative_and_convention_task_files(self):
        ac = _load_script("fm_autoclear_rel", os.path.join(KIT_BIN, "fm-autoclear"))
        with tempfile.TemporaryDirectory() as fmdir:
            os.makedirs(os.path.join(fmdir, "tasks"), exist_ok=True)
            open(os.path.join(fmdir, "tasks", "rel-card-task.md"), "w").write("Flow: full\n## Acceptance check\n- ok\n")
            open(os.path.join(fmdir, "conv-card-task.md"), "w").write("Flow: full\n## Acceptance check\n- ok\n")
            done_b = {"id": "b-done", "s": "done"}
            c_rel = {"id": "rel-card", "s": "planned", "blockedBy": "b-done", "task": "tasks/rel-card-task.md", "n": "wait"}
            c_conv = {"id": "conv-card", "s": "planned", "blockedBy": "b-done", "n": "wait"}
            ac_ctx = {
                "items": [done_b, c_rel, c_conv],
                "fmdir": fmdir,
                "now": 1_800_000_000.0,
                "jobs_ok": False,
                "holds": {},
                "orphan_map": {},
                "boat_mr_pending": {},
                "file": lambda _p: None,
                "answer": lambda _u: None,
                "receipt": lambda _cid: None,
                "live_ids": set(),
            }
            a_rel = ac.decide(c_rel, ac_ctx)
            a_conv = ac.decide(c_conv, ac_ctx)
            self.assertEqual(len(a_rel), 2)
            self.assertEqual(a_rel[1][1], ["rel-card", "blockedBy", "-", "--expect", "b-done"])
            self.assertEqual(len(a_conv), 2)
            self.assertEqual(a_conv[1][1], ["conv-card", "blockedBy", "-", "--expect", "b-done"])

    def test_confirmed_start_retries_after_held_or_500_and_retains_latch_when_done(self):
        now = 1_800_000_000_000
        row = {
            "card": "dep-retry",
            "stack": "fun",
            "lane": "claude",
            "result": "started",
            "tsMs": now - 60_000,
            "unblockedFrom": ["blk-1"],
        }
        cards_by_id = {"dep-retry": {"id": "dep-retry", "s": "running", "t": "Retry test", "stack": "fun"}}
        ledger = {}
        calls = []

        def http_fail(method, url, body, timeout):
            if method == "GET":
                return 200, {"stacks": [{"stack": "fun", "threadId": "1450000000234881024"}]}
            calls.append(("fail", body))
            return 500, {"error": "bot restarting"}

        def http_ok(method, url, body, timeout):
            if method == "GET":
                return 200, {"stacks": [{"stack": "fun", "threadId": "1450000000234881024"}]}
            calls.append(("ok", body))
            return 200, {"ok": True}

        # Tick 1: HTTP 500 -> transient backoff (5m)
        r1 = UN.notify_confirmed_starts([row], cards_by_id, post_url="http://127.0.0.1:47821/post", cache={}, ledger=ledger, now_ms=now, http_fn=http_fail)
        self.assertEqual(r1, [])
        self.assertTrue(ledger["dep-retry"]["postFailedTransient"])
        # Tick 2 (+2m): still in 5m transient backoff
        r2 = UN.notify_confirmed_starts([row], cards_by_id, post_url="http://127.0.0.1:47821/post", cache={}, ledger=ledger, now_ms=now + 120_000, http_fn=http_ok)
        self.assertEqual(r2, [])
        # Tick 3 (+6m): backoff expired, row still in 2h window -> succeeds!
        r3 = UN.notify_confirmed_starts([row], cards_by_id, post_url="http://127.0.0.1:47821/post", cache={}, ledger=ledger, now_ms=now + 360_000, http_fn=http_ok)
        self.assertEqual(len(r3), 1)
        # Card finishes quickly (s=done): pruned cleanly from ledger AND notify_confirmed_starts skips done cards (no double-post)
        done_cards = [{"id": "dep-retry", "s": "done", "stack": "fun"}]
        UN.notify_unblocked_holds(
            done_cards, set(), [], {}, {"byId": {"dep-retry": done_cards[0]}, "receipts": {}},
            stack_of_fn=lambda c: "fun", post_url="http://127.0.0.1:47821/post",
            cache={}, ledger=ledger, now_ms=now + 420_000, http_fn=http_ok,
        )
        self.assertNotIn("dep-retry", ledger)
        # Subsequent tick within 2h window must NOT double-post
        r4 = UN.notify_confirmed_starts([row], {"dep-retry": done_cards[0]}, post_url="http://127.0.0.1:47821/post", cache={}, ledger=ledger, now_ms=now + 480_000, http_fn=http_ok)
        self.assertEqual(r4, [])
        # Reopened blocker in [unblocked: ... done] note is excluded
        reopened = {"id": "c-re", "s": "planned", "n": "ok [unblocked: b-reopened done]"}
        self.assertEqual(
            UN.extract_unblocked_blockers(reopened, by_id={"b-reopened": {"id": "b-reopened", "s": "running"}}),
            [],
        )

    def test_r2_same_tick_pruning_preserves_start_backoff_and_prevents_requeue_pingpong(self):
        now = 1_800_000_000_000
        row = {
            "card": "dep-pp",
            "stack": "fun",
            "lane": "claude",
            "result": "started",
            "tsMs": now - 60_000,
            "unblockedFrom": ["blk-1"],
        }
        running_card = {"id": "dep-pp", "s": "running", "t": "PingPong", "stack": "fun", "n": "[unblocked: blk-1 done]"}
        planned_card = {**running_card, "s": "planned"}
        done_blk = {"id": "blk-1", "s": "done", "doneAt": now - 120_000}
        ledger = {}
        posts = []

        # 1. Start post fails with HTTP 500 -> same-tick notify_unblocked_holds pruning MUST preserve active backoff
        def http_500(method, url, body, timeout):
            if method == "GET":
                return 200, {"stacks": [{"stack": "fun", "threadId": "1450000000234881024"}]}
            posts.append(("500", body))
            return 500, {"error": "restarting"}

        def http_ok(method, url, body, timeout):
            if method == "GET":
                return 200, {"stacks": [{"stack": "fun", "threadId": "1450000000234881024"}]}
            posts.append(("ok", body))
            return 200, {"ok": True}

        UN.notify_confirmed_starts([row], {"dep-pp": running_card}, post_url="http://127.0.0.1:47821/post", cache={}, ledger=ledger, now_ms=now, http_fn=http_500)
        # Same tick end: notify_unblocked_holds prunes running cards -> MUST keep active failure backoff!
        UN.notify_unblocked_holds(
            [done_blk, running_card], set(), [], {}, {"byId": {"blk-1": done_blk, "dep-pp": running_card}, "receipts": {}},
            stack_of_fn=lambda c: "fun", post_url="http://127.0.0.1:47821/post", cache={}, ledger=ledger, now_ms=now + 1000, http_fn=http_ok,
        )
        self.assertIn("dep-pp", ledger)
        # Next tick (+2m, inside 5m transient backoff): must NOT hammer /post
        UN.notify_confirmed_starts([row], {"dep-pp": running_card}, post_url="http://127.0.0.1:47821/post", cache={}, ledger=ledger, now_ms=now + 120_000, http_fn=http_ok)
        self.assertEqual(len(posts), 1)

        # After 5m backoff expires -> succeeds once (posts count becomes 2)
        r_ok = UN.notify_confirmed_starts([row], {"dep-pp": running_card}, post_url="http://127.0.0.1:47821/post", cache={}, ledger=ledger, now_ms=now + 360_000, http_fn=http_ok)
        self.assertEqual(len(r_ok), 1)
        self.assertEqual(len(posts), 2)

        # 2. Card requeues to planned within 2h window and skips -> posts ⏸️ ONCE; next ticks MUST NOT ping-pong 🚀/⏸️
        ctx_plan = {"byId": {"blk-1": done_blk, "dep-pp": planned_card}, "receipts": {}}
        gates = {"dep-pp": {"gates": [{"rule": "cooldown"}]}}
        rh1 = UN.notify_unblocked_holds(
            [done_blk, planned_card], set(), [("dep-pp", "blocked receipt 3 min ago")], gates, ctx_plan,
            stack_of_fn=lambda c: "fun", post_url="http://127.0.0.1:47821/post", cache={}, ledger=ledger, now_ms=now + 420_000, http_fn=http_ok,
        )
        self.assertEqual(len(rh1), 1)
        self.assertEqual(len(posts), 3)

        # Tick N+1: BOTH notify_confirmed_starts AND notify_unblocked_holds must dedup cleanly (0 new posts!)
        rs_dup = UN.notify_confirmed_starts([row], ctx_plan["byId"], post_url="http://127.0.0.1:47821/post", cache={}, ledger=ledger, now_ms=now + 540_000, http_fn=http_ok)
        rh_dup = UN.notify_unblocked_holds(
            [done_blk, planned_card], set(), [("dep-pp", "blocked receipt 5 min ago")], gates, ctx_plan,
            stack_of_fn=lambda c: "fun", post_url="http://127.0.0.1:47821/post", cache={}, ledger=ledger, now_ms=now + 540_000, http_fn=http_ok,
        )
        self.assertEqual(rs_dup, [])
        self.assertEqual(rh_dup, [])
        self.assertEqual(len(posts), 3)

        # 3. Archived/removed card absent from cards_by_id is skipped by notify_confirmed_starts
        rs_gone = UN.notify_confirmed_starts([row], {}, post_url="http://127.0.0.1:47821/post", cache={}, ledger={}, now_ms=now + 60_000, http_fn=http_ok)
        self.assertEqual(rs_gone, [])

    def test_r2_transient_health_failure_uses_5m_backoff_not_6h(self):
        now = 1_800_000_000_000
        row = {
            "card": "dep-h",
            "stack": "fun",
            "lane": "claude",
            "result": "started",
            "tsMs": now - 60_000,
            "unblockedFrom": ["blk-1"],
        }
        cards_by_id = {"dep-h": {"id": "dep-h", "s": "running", "t": "Health retry", "stack": "fun"}}
        ledger = {}

        # /health fails with connection error (code 0) -> transient 5m backoff, NOT 6h!
        r0 = UN.notify_confirmed_starts(
            [row], cards_by_id, post_url="http://127.0.0.1:47821/post",
            cache={}, ledger=ledger, now_ms=now, http_fn=lambda m, u, b, t: (0, {"error": "ConnectionRefused"}),
        )
        self.assertEqual(r0, [])
        self.assertTrue(ledger["dep-h"]["started"]["postFailedTransient"])

        # At +6m (inside 2h window, past 5m transient backoff), /health recovers -> posts 🚀!
        posts = []
        def ok_http(m, u, b, t):
            if m == "GET":
                return 200, {"stacks": [{"stack": "fun", "threadId": "1450000000234881024"}]}
            posts.append(b)
            return 200, {"ok": True}

        r1 = UN.notify_confirmed_starts(
            [row], cards_by_id, post_url="http://127.0.0.1:47821/post",
            cache={}, ledger=ledger, now_ms=now + 360_000, http_fn=ok_http,
        )
        self.assertEqual(len(r1), 1)
        self.assertEqual(len(posts), 1)

        # Contrast: /health returns 200 with NO threadId for stack -> permanent 6h backoff (postFailedTransient=False)
        led2 = {}
        UN.notify_confirmed_starts(
            [row], cards_by_id, post_url="http://127.0.0.1:47821/post",
            cache={}, ledger=led2, now_ms=now, http_fn=lambda m, u, b, t: (200, {"stacks": []}),
        )
        self.assertFalse(led2["dep-h"]["started"]["postFailedTransient"])


if __name__ == "__main__":
    unittest.main()
