"""Model-Based Testing (MBT) & Exhaustive State-Space Reachability Suite for Chief Card Lifecycle.

Card: fm-state-machine-reachability-mbt (owner 2026-12-01).
Imports the REAL transition and policy functions from:
  - scripts/mc-autogrind (is_candidate, gates_of, skip_reason, start_refusal, START_NOW_STATES)
  - scripts/mc-unblock (own_gates, verdict_of, start_refusal, startable, start_block, START_STATES)
  - scripts/mc_start_policy.py (hard_gates, approvable, press_refusal, field_press_holds)
  - kit/bin/mc-autoclear (decide)

Proves over the Cartesian product of card states x key flags:
  1. Liveness / Escapability: every reachable non-done state permutation has a concrete transition path
     (automated tick, self-heal, or explicit owner action) to `done`. Zero silent dead-end states.
  2. Parity / Consistency: mc-unblock (trace page), mc-autogrind (is_candidate + gates_of), and
     start_now (Start it button) never disagree on whether a card is held, auto-startable, or manually startable.
  3. No Silent Stalls: no partial card with dead/missing job, no blocked card without blockers, and no
     unknown-rule gate can sit permanently un-healed or misreported.
"""
import collections
import datetime
import importlib.machinery
import importlib.util
import itertools
import os
import sys
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
KIT_BIN = os.path.join(ROOT, "kit", "bin")
sys.path.insert(0, HERE)
sys.path.insert(0, KIT_BIN)

import mc_gates  # noqa: E402
import mc_start_policy  # noqa: E402


def _load_script(name, path):
    loader = importlib.machinery.SourceFileLoader(name, path)
    spec = importlib.util.spec_from_loader(loader.name, loader)
    mod = importlib.util.module_from_spec(spec)
    loader.exec_module(mod)
    return mod


AG = _load_script("mc_autogrind_mbt", os.path.join(HERE, "mc-autogrind"))
UB = _load_script("mc_unblock_mbt", os.path.join(HERE, "mc-unblock"))
AC = _load_script("mc_autoclear_mbt", os.path.join(KIT_BIN, "mc-autoclear"))
PW = _load_script("mc_prwatch_mbt", os.path.join(KIT_BIN, "mc-prwatch"))
KINDS = mc_gates.load_gate_kinds()

# Fixed deterministic clock outside market hours (Sunday 2026-12-06 12:00 UTC) so market-hours
# window does not randomly flap CI runs.
FIXED_NOW_S = int(datetime.datetime(2026, 12, 6, 12, 0, tzinfo=datetime.timezone.utc).timestamp())
FIXED_NOW_MS = FIXED_NOW_S * 1000
FIXED_TODAY = datetime.date(2026, 12, 6)

STATUSES = ("backlog", "planned", "partial", "running", "waiting", "open", "blocked", "done")
RISKS = (None, "secrets", "orders", "service-deploy")


def make_card(
    status,
    *,
    has_job_live=False,
    has_q=False,
    has_action=False,
    has_open_pr=False,
    pr_conflicting=False,
    has_blocked_by=False,
    risk=None,
    stale_setup=False,
    has_task=True,
    approved_secrets=False,
    released_svc=False,
):
    c = {
        "id": "mbt-card-1",
        "s": status,
        "t": "Model based test card for state machine reachability",
        "n": "Clear concrete task description with enough words to pass clear_enough check.",
        "a": "meta-dev",
        "src": "https://discord.com/channels/1450000000033554432/1450000000054525952/1450000001358954496",
    }
    if has_job_live or status == "running":
        c["job"] = "mbt-tab-1"
    if has_q:
        c["q"] = "https://discord.com/channels/1450000000033554432/1450000000054525952/1450000001363148800"
    if has_action:
        c["action"] = "Owner review required"
    if has_open_pr:
        c["l"] = "https://github.com/owner/omp-discord-bot/pull/999"
    if has_blocked_by:
        c["blockedBy"] = ["mbt-blocker-1"]
    if risk:
        c["risk"] = risk
    if risk == "service-deploy" and released_svc:
        c["autostart"] = "1"
    if stale_setup:
        c["n"] += " Uses /nonexistent/stale/tool/path."
    if has_task:
        c["task"] = "/tmp/mbt-dummy-task.md"
    if approved_secrets:
        c["ownerApproval"] = "2026-12-06 owner via trace page: approved secrets"
    return c


def ag_ctx_for(card, *, has_blocked_by=False, risk_only=False):
    by_id = {card["id"]: card}
    if has_blocked_by:
        by_id["mbt-blocker-1"] = {"id": "mbt-blocker-1", "s": "planned", "t": "Open blocker card"}
    return {
        "byId": by_id,
        "holds": {},
        "cfg": {"skipStacks": [], "skipAreas": []},
        "now": FIXED_NOW_MS,
        "today": FIXED_TODAY,
        "riskOnly": risk_only,
        "stack": "meta-dev",
        "taskText": ("Flow: short\nRepo: ~/Github/tools/omp-discord-bot\n## Acceptance check\n- [ ] pass\n") if card.get("task") else "",
        "receipts": {},
    }


def ub_inp_for(card, *, has_blocked_by=False, gates_map=None):
    cards = [card]
    if has_blocked_by:
        cards.append({"id": "mbt-blocker-1", "s": "planned", "t": "Open blocker card"})
    by_id = {c["id"]: c for c in cards}
    return {
        "cards": cards,
        "byId": by_id,
        "gates": {"cards": gates_map or {}, "run": {}},
        "gatesStale": False,
        "kinds": KINDS,
        "receipts": {},
        "units": [],
        "now": FIXED_NOW_MS,
    }


def ac_ctx_for(card, *, has_job_live=False, has_blocked_by=False, q_answered=False):
    items = [card]
    if has_blocked_by:
        items.append({"id": "mbt-blocker-1", "s": "planned", "t": "Open blocker card"})
    job_tag = card.get("job")
    return {
        "items": items,
        "holds": {},
        "jobs": [{"id": job_tag, "label": job_tag, "active": True, "status": "working", "ageS": 10}] if (job_tag and has_job_live) else [],
        "item_jobs": {},
        "services": [],
        "jobs_ok": True,
        "run_ms": FIXED_NOW_MS,
        "file": lambda _p: None,
        "answer": (lambda _u: (1, "Yes")) if q_answered else (lambda _u: None),
        "unit": lambda _u: "active",
        "receipt": lambda _i: None,
        "decisions": lambda _r: [],
        "live_ids": set(),
    }


class TestStateMachineParity(unittest.TestCase):
    """Parity between mc-unblock (trace UI), mc-autogrind (gates_of/is_candidate), and start_now()."""

    def test_start_states_parity(self):
        self.assertEqual(
            set(UB.START_STATES),
            set(AG.START_NOW_STATES),
            "mc-unblock START_STATES and mc-autogrind START_NOW_STATES must be identical",
        )

    def test_startable_rejects_unknown_rule_like_start_block(self):
        """startable() must use mc_start_policy.hard_gates(), not only kind == 'unsafe'."""
        trace = {
            "id": "mbt-unk",
            "s": "waiting",
            "verdict": "owner",
            "gates": [{"rule": "unknown", "kind": "owner", "clears": "owner", "reason": "unrecognized rule"}],
            "startRefused": None,
        }
        self.assertTrue(mc_start_policy.hard_gates(trace["gates"]))
        self.assertFalse(
            UB.startable(trace),
            "startable() must return False when hard_gates() is non-empty (e.g. rule == 'unknown')",
        )

    def test_trace_verdict_starts_implies_autogrind_candidate_and_no_hard_gates(self):
        """Whenever mc-unblock reports verdict == 'starts' ('Starts by itself: yes'), mc-autogrind must
        actually consider the card (is_candidate == True) and have no hard/owner gates."""
        mismatches = []
        for status, has_q, has_action, has_blocked_by, risk in itertools.product(
            ("backlog", "planned", "partial", "waiting", "open", "blocked"),
            (False, True),
            (False, True),
            (False, True),
            RISKS,
        ):
            c = make_card(
                status,
                has_job_live=False,
                has_q=has_q,
                has_action=has_action,
                has_blocked_by=has_blocked_by,
                risk=risk,
            )
            inp = ub_inp_for(c, has_blocked_by=has_blocked_by, gates_map={})
            wf, _ = UB.edges(inp)
            ub_gates = UB.own_gates(c, inp, wf)
            verdict = UB.verdict_of(c, ub_gates)
            if verdict == "starts":
                cand = AG.is_candidate(c, {}, inp["byId"], now=FIXED_NOW_MS)
                ag_gates = AG.gates_of(c, ag_ctx_for(c, has_blocked_by=has_blocked_by, risk_only=False))
                own_ag_gates = [g for g in ag_gates if g.get("rule") != "blocked-by"]
                if not cand or own_ag_gates:
                    mismatches.append((status, has_q, has_action, has_blocked_by, risk, cand, [g["rule"] for g in own_ag_gates]))
        self.assertEqual(
            mismatches,
            [],
            f"mc-unblock said verdict='starts' but mc-autogrind will NOT auto-start: {mismatches[:5]} (total {len(mismatches)})",
        )

    def test_trace_start_button_parity_with_start_now(self):
        """Whenever mc-unblock shows plain 'Start it' (not refused, no hard_gates), start_now's gate check
        (gates_of with riskOnly=True + hard_gates + start_refusal) must agree."""
        mismatches = []
        for status, has_q, has_action, has_blocked_by, risk in itertools.product(
            ("backlog", "planned", "partial", "waiting", "open", "blocked"),
            (False, True),
            (False, True),
            (False, True),
            RISKS,
        ):
            c = make_card(
                status,
                has_job_live=False,
                has_q=has_q,
                has_action=has_action,
                has_blocked_by=has_blocked_by,
                risk=risk,
            )
            inp = ub_inp_for(c, has_blocked_by=has_blocked_by, gates_map={})
            wf, _ = UB.edges(inp)
            ub_gates = UB.own_gates(c, inp, wf)
            ub_hard = mc_start_policy.hard_gates(ub_gates)
            ub_refused = UB.start_refusal(c, ub_gates, FIXED_NOW_S)
            ub_shows_plain_start = (status in UB.START_STATES) and not ub_hard and not ub_refused

            ag_gates = AG.gates_of(c, ag_ctx_for(c, has_blocked_by=has_blocked_by, risk_only=True))
            ag_hard = mc_start_policy.hard_gates(ag_gates)
            ag_refused = AG.start_refusal(c, ag_gates)
            sn_allows_plain_start = (status in AG.START_NOW_STATES) and not ag_hard and not ag_refused

            if ub_shows_plain_start != sn_allows_plain_start:
                mismatches.append((status, risk, [g["rule"] for g in ub_gates], [g["rule"] for g in ag_gates], ag_refused))
        self.assertEqual(
            mismatches,
            [],
            f"mc-unblock showed plain 'Start it' but start_now() refuses: {mismatches[:5]} (total {len(mismatches)})",
        )


class TestStateMachineReachability(unittest.TestCase):
    """Exhaustive BFS reachability over the Cartesian product of card states x key flags."""

    def test_every_reachable_non_done_state_can_reach_done(self):
        """Build the transition graph using real mc-autoclear, mc-autogrind, and owner-action transitions
        and assert that EVERY state permutation in the Cartesian product has a path to status == 'done'."""
        # State tuple:
        # (status, has_job_live, has_q, has_action, has_open_pr, pr_conflicting, has_blocked_by, risk, stale_setup, has_task)
        all_states = []
        for status, has_job_live, has_q, has_action, has_open_pr, pr_conflicting, has_blocked_by, risk, stale_setup, has_task in itertools.product(
            STATUSES,
            (False, True),
            (False, True),
            (False, True),
            (False, True),
            (False, True),
            (False, True),
            RISKS,
            (False, True),
            (False, True),
        ):
            # Prune impossible combinations: pr_conflicting requires has_open_pr; done has no live job
            if pr_conflicting and not has_open_pr:
                continue
            if status == "done" and has_job_live:
                continue
            all_states.append((status, has_job_live, has_q, has_action, has_open_pr, pr_conflicting, has_blocked_by, risk, stale_setup, has_task))

        gates_cache = {}
        ac_cache = {}

        def neighbors(st):
            status, has_job_live, has_q, has_action, has_open_pr, pr_conflicting, has_blocked_by, risk, stale_setup, has_task = st
            if status == "done":
                return []
            out = set()

            # 1. Live job finishes -> done (worker writes done receipt; R11 closes any non-done card)
            if has_job_live:
                out.add(("done", False, False, False, False, False, False, None, False, has_task))

            # 2. Autoclear tick (real mc-autoclear.decide)
            c = make_card(
                status,
                has_job_live=has_job_live,
                has_q=has_q,
                has_action=has_action,
                has_open_pr=has_open_pr,
                pr_conflicting=pr_conflicting,
                has_blocked_by=has_blocked_by,
                risk=risk,
                stale_setup=stale_setup,
                has_task=has_task,
            )
            ackey = (status, has_job_live, has_q, has_action, has_blocked_by, risk, False)
            if ackey not in ac_cache:
                ac_cache[ackey] = AC.decide(c, ac_ctx_for(c, has_job_live=has_job_live, has_blocked_by=has_blocked_by, q_answered=False))
            acts = ac_cache[ackey]
            for cmd, args, _why in acts:
                if cmd == "set" and len(args) >= 2:
                    new_s = args[1]
                    if new_s != status:
                        new_live = has_job_live if new_s == "running" else False
                        out.add((new_s, new_live, has_q, has_action, has_open_pr, pr_conflicting, has_blocked_by, risk, stale_setup, has_task))

            # 3. Owner answers open question (real R2 in mc-autoclear: only clear q/status when R2 emits them)
            if has_q:
                ackey_q = (status, has_job_live, has_q, has_action, has_blocked_by, risk, True)
                if ackey_q not in ac_cache:
                    ac_cache[ackey_q] = AC.decide(c, ac_ctx_for(c, has_job_live=has_job_live, has_blocked_by=has_blocked_by, q_answered=True))
                acts_q = ac_cache[ackey_q]
                new_s = status
                new_q = has_q
                new_act = has_action
                for cmd, args, _why in acts_q:
                    if cmd == "q" and len(args) >= 2 and args[1] == "-":
                        new_q = False
                    elif cmd == "field" and len(args) >= 3 and args[1] == "action" and args[2] == "-":
                        new_act = False
                    elif cmd == "set" and len(args) >= 2:
                        new_s = args[1]
                        if new_s == "partial":
                            new_act = False
                if (new_s, new_q, new_act) != (status, has_q, has_action):
                    out.add((new_s, has_job_live if new_s == "running" else False, new_q, new_act, has_open_pr, pr_conflicting, has_blocked_by, risk, stale_setup, has_task))

            # 4. Owner completes explicit owner action (waiting/open)
            if has_action and status in ("waiting", "open"):
                out.add(("partial", False, has_q, False, has_open_pr, pr_conflicting, has_blocked_by, risk, stale_setup, has_task))

            # 5. Blocker card finishes
            if has_blocked_by:
                out.add((status, has_job_live, has_q, has_action, has_open_pr, pr_conflicting, False, risk, stale_setup, has_task))

            # 6. Stale-setup auto-rescope (owner 2026-12-01)
            if stale_setup:
                out.add((status, has_job_live, has_q, has_action, has_open_pr, pr_conflicting, has_blocked_by, risk, False, has_task))

            # 7. PR conflict auto-resolution or merge (mc-prwatch / pr-lifecycle-guard)
            if has_open_pr and pr_conflicting:
                out.add((status, has_job_live, has_q, has_action, True, False, has_blocked_by, risk, stale_setup, has_task))
            if has_open_pr and not pr_conflicting and status not in ("waiting", "open", "blocked") and not has_job_live:
                out.add(("done", False, False, False, False, False, False, None, False, has_task))

            # 8. Autogrind auto-start (real is_candidate + gates_of, memoized by gate-relevant fields)
            if not has_job_live and status != "running" and not stale_setup:
                gkey = (status, has_q, has_action, has_blocked_by, risk, False)
                if gkey not in gates_cache:
                    ctx = ag_ctx_for(c, has_blocked_by=has_blocked_by, risk_only=False)
                    gates_cache[gkey] = (AG.is_candidate(c, {}, ctx["byId"], now=FIXED_NOW_MS), AG.gates_of(c, ctx))
                cand, g_list = gates_cache[gkey]
                if cand and not g_list:
                    out.add(("running", True, has_q, has_action, has_open_pr, pr_conflicting, has_blocked_by, risk, stale_setup, True))

            # 9. Owner 'Start it' / 'Start anyway (I approve)' / release / trading-approval escape
            if not has_job_live and status in AG.START_NOW_STATES:
                gkey_sn = (status, has_q, has_action, has_blocked_by, risk, has_task, True)
                if gkey_sn not in gates_cache:
                    ctx_sn = ag_ctx_for(c, has_blocked_by=has_blocked_by, risk_only=True)
                    sn_gates = AG.gates_of(c, ctx_sn)
                    hard = mc_start_policy.hard_gates(sn_gates)
                    can_approve = mc_start_policy.approvable(sn_gates, c, ctx_sn["taskText"]) is not None
                    refused = AG.start_refusal(c, sn_gates)
                    gates_cache[gkey_sn] = (bool(hard), bool(can_approve), bool(refused))
                hard, can_approve, refused = gates_cache[gkey_sn]
                if (not hard or can_approve) and not refused:
                    out.add(("running", True, False, False, has_open_pr, pr_conflicting, has_blocked_by, risk, False, True))
                elif risk in ("service-deploy", "orders"):
                    # Explicit owner release / trading approval flow clears the risk gate
                    out.add((status, False, has_q, has_action, has_open_pr, pr_conflicting, has_blocked_by, None, stale_setup, has_task))

            return out

        # Reverse BFS from all `done` states to find every state that can reach `done`
        rev = collections.defaultdict(list)
        done_states = []
        for st in all_states:
            if st[0] == "done":
                done_states.append(st)
            else:
                for nxt in neighbors(st):
                    rev[nxt].append(st)

        reachable_to_done = set(done_states)
        q = collections.deque(done_states)
        while q:
            cur = q.popleft()
            for prev in rev.get(cur, ()):
                if prev not in reachable_to_done:
                    reachable_to_done.add(prev)
                    q.append(prev)

        inescapable = [st for st in all_states if st not in reachable_to_done]
        self.assertEqual(
            inescapable,
            [],
            f"Found {len(inescapable)} inescapable non-done state(s) out of {len(all_states)}: sample={inescapable[:5]}",
        )



class TestNoSilentStalls(unittest.TestCase):
    """Goal 2c: verify concrete stall classes self-heal or surface explicitly without silent dead-ends."""

    def test_running_card_with_dead_job_self_heals_via_autoclear_r5(self):
        c = make_card("running", has_job_live=False)
        acts = AC.decide(c, ac_ctx_for(c, has_job_live=False))
        set_targets = [args[1] for cmd, args, _ in acts if cmd == "set" and len(args) >= 2]
        unlinked = [args for cmd, args, _ in acts if cmd == "field" and args[1:] == ["job", "-"]]
        self.assertIn("partial", set_targets, f"R5 must move dead running card to partial; got {acts}")
        self.assertTrue(unlinked, f"R5 must unlink dead job; got {acts}")

    def test_partial_card_with_no_live_job_surfaces_in_start_queue_not_false_starts(self):
        c = make_card("partial", has_job_live=False)
        inp = ub_inp_for(c, gates_map={})
        wf, _ = UB.edges(inp)
        gates = UB.own_gates(c, inp, wf)
        verdict = UB.verdict_of(c, gates)
        self.assertNotEqual(verdict, "starts", "partial card with no live job must not claim Starts by itself: yes")
        trace = {"id": c["id"], "s": c["s"], "gates": gates, "verdict": verdict, "startRefused": UB.start_refusal(c, gates, FIXED_NOW_S)}
        self.assertTrue(UB.startable(trace), "partial card with no live job and no hard gate must surface in Ready-to-start queue")

    def test_answered_question_clears_via_autoclear_r2(self):
        c = make_card("waiting", has_q=True, has_action=True)
        acts = AC.decide(c, ac_ctx_for(c, q_answered=True))
        cleared_q = any(cmd == "q" and args[1] == "-" for cmd, args, _ in acts)
        moved = [args[1] for cmd, args, _ in acts if cmd == "set" and len(args) >= 2]
        self.assertTrue(cleared_q, f"R2 must clear answered q; got {acts}")
        self.assertIn("partial", moved, f"R2 must move answered waiting card to partial; got {acts}")

    def test_conflicting_pr_classified_explicitly_by_prwatch(self):
        tier, detail = PW.pr_tier({"mergeable": "CONFLICTING", "isDraft": False, "statusCheckRollup": []})
        self.assertEqual(tier, "conflicts", f"mc-prwatch must classify CONFLICTING PR explicitly; got {(tier, detail)}")

    def test_planned_card_with_stale_job_unlinks_and_autogrind_does_not_skip_as_already_running(self):
        """Card fix-queued-already-running-limbo: a planned card left with a stale pane job after reconcile
        unlinks via mc-autoclear and is never skipped by mc-autogrind as 'already has a job' / 'already running'."""
        c = {
            "id": "limbo-stale",
            "t": "Reconciled planned card with stale pane",
            "s": "planned",
            "job": "wB:p46J",
            "n": "🧭 needs check (overseer): pane wB:p46J blocked on input 16 min, no receipt [reconcile: resume -> planned]",
            "cts": FIXED_NOW_MS - 1200_000,
        }
        ac_ctx = {
            **ac_ctx_for(c, has_job_live=False),
            "jobs": [{"id": "wB:p46J", "status": "blocked", "active": "2026-12-01T17:40:00+00:00", "turn": "ended"}],
        }
        acts = AC.decide(c, ac_ctx)
        self.assertIn(("field", ["limbo-stale", "job", "-"], "R8 stale stopped job on planned card unlinked"), acts)

        ag_ctx = {
            **ag_ctx_for(c),
            "allPanes": [{"pane_id": "wB:p46J", "tab_id": "wB:t1", "agent_status": "blocked", "terminal_title": "π > STALE"}],
            "panesOk": True,
            "panesAtMs": FIXED_NOW_MS,
            "deadPaneFn": lambda _p: None,
        }
        why = AG.skip_reason(c, ag_ctx)
        self.assertIsNone(why, f"mc-autogrind must not skip planned card with stale blocked pane; got {why!r}")

    def test_released_backlog_card_with_an_ended_job_starts(self):
        """Card autoclear-parked-r20-stale-job: the owner parked a card that had a job, and `autostart` releases it in
        backlog. mc-autogrind holds it ("already has a job") until mc-autoclear takes the ended job off the card."""
        c = {
            "id": "parked-released",
            "t": "Released backlog card with an ended job",
            "s": "backlog",
            "parkedBy": "https://discord.com/channels/1/2/3",
            "autostart": "1",
            "job": "wB:pGONE",
            "n": "Fix the parser and add a test for the empty line.",
            "cts": FIXED_NOW_MS - 1200_000,
        }
        ag_ctx = {**ag_ctx_for(c), "allPanes": [], "panesOk": True, "panesAtMs": FIXED_NOW_MS, "deadPaneFn": lambda _p: None}
        self.assertEqual(AG.skip_reason(c, ag_ctx), "already has a job (wB:pGONE)")
        acts = AC.decide(c, {**ac_ctx_for(c, has_job_live=False), "jobs": []})
        self.assertEqual(acts, [("field", ["parked-released", "job", "-"], "R5 stale job on backlog card unlinked")])
        free = {k: v for k, v in c.items() if k != "job"}
        self.assertIsNone(AG.skip_reason(free, ag_ctx))

    def test_planned_card_with_live_working_job_promotes_to_running(self):
        """Card fix-queued-already-running-limbo: a planned card with a genuinely live working pane promotes to
        running via mc-autoclear R3 instead of sitting in Queued."""
        c = {
            "id": "limbo-live",
            "t": "Planned card with live working pane",
            "s": "planned",
            "job": "wB:pLIVE",
            "n": "still running",
            "cts": FIXED_NOW_MS - 120_000,
        }
        ac_ctx = {
            **ac_ctx_for(c, has_job_live=False),
            "jobs": [{"id": "wB:pLIVE", "tabLabel": "LiveTab", "status": "working", "active": "2026-12-01T17:59:30+00:00", "turn": "tool"}],
        }
        acts = AC.decide(c, ac_ctx)
        set_targets = [args[1] for cmd, args, _ in acts if cmd == "set" and len(args) >= 2]
        self.assertIn("running", set_targets, f"R3 must promote planned card with live working pane to running; got {acts}")


if __name__ == "__main__":
    unittest.main()
