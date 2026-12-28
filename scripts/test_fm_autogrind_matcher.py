#!/usr/bin/env python3
"""Bidirectional, adversarial, and ReDoS regression tests for card backlog-burndown-autodecide.

Covers every matcher fix and fail-closed invariant in scripts/fm-autogrind:
1. DESTRUCTIVE pluralized target nouns + path/word boundaries ("remove services/..." vs "remove services").
2. TRADING_ACTION scoped identifier boundaries (reentry_state, arming_flag) and non-trading "fill order"
   (timezone "wrong fill order" vs "Create a fill order" / "Fill the order" / "bot can fill order").
3. TRADING_ORDERS identifier & hardware-ARM boundaries + NON_VERTEX_TRADING_CTX cross-stack real-gate catches
   across vertex, firstmate, and infra stacks (including "Build the ARM image for the Pi runner" with
   task-template boilerplate).
4. Verbatim PR #182 merge-exception boilerplate in GUARD_RAILS, boundary-preserving strip_limits_and_rails_lines()
   before affirmative() (all 6 boundary-erasure bypass probes), and forbid/forbids/forbidding in AFF_NEG.
5. Hardened _strip_rail_taxonomy() for read-only parenthetical safety-rail lists (fm-stuck-states-post-review)
   with compound mutating-verb rejection ("Disable and audit the safety rails (orders, arming).").
6. Preserved fail-closed holds on arm_gate.py (ARM_REF), plus ReDoS bounds (< 0.5 s on 50k chars).
"""
import datetime
import importlib.machinery
import importlib.util
import os
import time
import unittest
import fm_release_store as _frs
_frs.is_released = lambda card, profile, home=None: True

HERE = os.path.dirname(os.path.abspath(__file__))
loader = importlib.machinery.SourceFileLoader("fm_autogrind", os.path.join(HERE, "fm-autogrind"))
spec = importlib.util.spec_from_loader("fm_autogrind", loader)
AG = importlib.util.module_from_spec(spec)
loader.exec_module(AG)

CLEAN_TASK = "# Task: fix test\nFlow: full\n\n## Acceptance check\n- Tests pass.\n"
MON_1700 = datetime.datetime(2026, 11, 23, 17, 0)
PR182_RULE = (
    "Exception to the standing merge approval (2026-11-12, after PR #182, card vertex-pr182-owner-review): "
    "a PR that adds or changes an order path, an execution or risk path, an order policy, or sizing/budget rules "
    "stops at a green PR. Do not merge it. Post one ask menu for the owner's review and merge only after the "
    "owner's answer is recorded on the card. This holds for paper-only and disarmed code too."
)


def skip(task_text=CLEAN_TASK, *, cid="c1", t="Fix UI label text in dashboard", n="",
         s="planned", stack="vertex", risk=None, autostart=None, tags=None,
         src="https://discord.com/channels/1/2/3"):
    c = {"id": cid, "t": t, "s": s, "stack": stack, "n": n}
    if src is not None:
        c["src"] = src
    if risk is not None:
        c["risk"] = risk
    if autostart is not None:
        c["autostart"] = autostart
    if tags is not None:
        c["tags"] = tags
    ctx = {
        "byId": {cid: c},
        "holds": set(),
        "cfg": dict(AG.DEFAULTS),
        "now": 0,
        "recent": {},
        "freeze": None,
        "queued": set(),
        "budget": 6,
        "nowDt": MON_1700,
        "stack": stack,
        "taskText": task_text,
        "explain": {},
    }
    return AG.skip_reason(c, ctx), ctx["explain"].get("hit") or ""


class DestructiveBoundaryTests(unittest.TestCase):
    def test_cross_word_and_path_matches_unblocked(self):
        cases = [
            "If the owner drops the dataset, remove services/research/providers/prediction_markets.py in the follow-up.",
            "Clean up and delete accounts_cache.py after migrating the fixture.",
            "Remove the legacy services/mock_loader.py helper.",
            "Drop tables_helper from the test fixture module.",
            "Purge data_cache entries older than 7 days.",
        ]
        for line in cases:
            for stack in ("vertex", "infra", "firstmate"):
                for risk in (None, "code"):
                    why, hit = skip(CLEAN_TASK + line + "\n", stack=stack, risk=risk)
                    self.assertIsNone(why, f"False destructive hold ({stack}, risk={risk}) on {line!r}: {why!r} ({hit!r})")

    def test_real_singular_and_plural_destructive_targets_still_skip(self):
        cases = [
            "Delete the repo vertex-old from GitHub.",
            "Delete repo-old after backup.",
            "Remove service vertex-exec.service from RemoteVPS.",
            "Remove services on RemoteVPS.",
            "Delete accounts from the staging server.",
            "Destroy servers in the cluster.",
            "Delete databases on the host.",
            "Delete buckets in S3.",
            "Remove volumes from docker.",
            "Delete projects on GitLab.",
            "Delete mirrors on GitHub.",
            "Delete repositories after migration.",
            "Delete prod db.sqlite.",
            "Drop the table orders_live.",
            "Drop tables in prod.",
            "Truncate the table fills.",
            "Purge the database backups.",
            "Delete database/backups.",
            "Drop table/schema.",
            "Remove server/host.",
            "Purge data/backups.",
            "Delete repo/vertex-prod.",
            "Delete branch/main.",
            "Remove service/vertex-exec.service.",
            "Delete bucket/prod-data.",
        ]
        for line in cases:
            for stack in ("vertex", "infra", "firstmate"):
                for risk in (None, "code"):
                    why, _ = skip(CLEAN_TASK + line + "\n", stack=stack, risk=risk)
                    self.assertIsNotNone(why, f"Missed destructive hold ({stack}, risk={risk}): {line!r}")
                    self.assertTrue(why.startswith("destructive"), f"Wrong reason for {line!r}: {why!r}")

    # Card autogrind-hold-phrase-sentence-end (2026-12-27): "Remove that choice. Repo: x" is a finished sentence and a field.
    def test_phrase_stops_at_a_sentence_before_the_repo_field(self):
        for line in (
            "The agent still picks an assignment when the fee is under $20,000. Remove that choice. Repo: ExampleOrgAltAI/example-org-os.",
            "Remove that choice.\nRepo: ExampleOrgAltAI/example-org-os\n\n1. Edit the calculator.",
        ):
            for stack in ("vertex", "infra", "example-org"):
                for risk in (None, "code"):
                    with self.subTest(line=line, stack=stack, risk=risk):
                        self.assertIsNone(skip(CLEAN_TASK + line + "\n", stack=stack, risk=risk)[0])

    def test_phrase_over_a_sentence_end_holds_when_in_doubt(self):
        for line in (
            # the object is in the first sentence, or in a later one
            "Remove the repo. Host: rig", "Delete the old server. Repo: x/y", "Remove that choice. Repo: x/y. Then delete the old repo.",
            "Remove that choice. Repo: x/y (delete the repo)", "Remove that repo. Repo: x/y", "Delete it. Then archive the mirror",
            # the field names the object
            "Delete it. Repo: x/y", "Delete these. Repo: x/y", "Delete everything. Repo: x/y", "Delete all three. Repo: x/y",
            "Delete the following. Repo: x/y", "Delete completely. Repo: x/y", "Archive it permanently. Repo: x/old-app",
            "Delete them completely. Repo: x/y", "Delete this today. Repo: x/y", "Delete everything there. Repo: x/y",
            "Delete all files. Repo: x/y", "Archive after merge. Repo: x/y", "Delete that one. Repo: x/y",
            "Remove that choice. Repo: delete it", "Remove that choice. Repo: delete x/old-app", "Remove that choice. Repo: x/y, delete it.",
            "Remove that choice. Repo: x/y - archive it", "Remove that choice. Repo: x/y database", "Remove that choice. Repo: x/y\n1. Delete it.",
            "Remove that choice. Repo: x/old. Then delete it.", "Remove that choice. Repo: x/old. This repo is dead, delete it.",
            "Remove that choice. Repo: x/old - unused, please delete it.", "Remove that choice. Repo: x/old but please delete it",
            "Remove that choice. Repo: x/old\nThen delete it.", "Remove that choice. Repo: x/old\n\n- [x] _Delete_ it.",
            "Remove that choice. Repo: x/old\nStep 1: archive it.",
            "Delete it for good. Remove that choice. Repo: x/old", "x/old is dead, so archive it.\nRemove that choice. Repo: x/old",
            "Remove that choice. Repo: x/old\nPurge it.", "Remove that choice. Repo: x/old\n1. Drop it.",
            "Remove that choice. Repo: x/old\nGet rid of it.", "Remove that choice. Repo: x/old\nRemove that choice. Repo: x/old",
            "Option B is the old repo. Remove that option. Repo: x/y", "Archive that choice. Repo: x/y", "Remove this choice. Repo: x/y",
            # another word or a name for the object
            "Delete the fork. Repo: x/y", "Delete the monorepo. Repo: x/y", "Delete that website. Repo: x/website",
            "Delete the monoliths. Repo: x/monolith", "Delete example-org-os. Repo: x/y", "Delete that old-site. Repo: x/y",
            "Delete glen/old. Repo: x/y", "Delete `old-site`. Repo: x/y", "Destroy that machine. Host: old-rig",
            # no sentence end, another field, or no field
            "Remove that choice. Host: rig", "Remove that choice. Repos: x/y, x/z", "Remove that choice. Repo is unused",
            "Remove that choice; repo x", "Remove that choice, repo: x/y", "Remove that choice. repo: x/y", "Remove that choice repo",
            "Delete v1.2 repo", "Remove approx. 3 repos", "Remove org/app.web repo", "Delete this old\nrepo",
        ):
            for risk in (None, "code"):
                with self.subTest(line=line, risk=risk):
                    why, _ = skip(CLEAN_TASK + line + "\n", stack="infra", risk=risk)
                    self.assertTrue((why or "").startswith("destructive"), why)


class FillOrderAndIdentifierTests(unittest.TestCase):
    def test_non_trading_fill_order_unblocked(self):
        cases = [
            "Ubuntu 26.04 drops zones like 'US/Eastern', which gives a wrong fill order. CI is only worked around by pinning ubuntu-24.04.",
            "Ubuntu 26.04 drops zones like 'US/Eastern', which gives a wrong\nfill order.",
            "Fix chart rendering to preserve the same fill order across browsers.",
            "Verify deterministic fill order for grid cells.",
        ]
        for line in cases:
            for risk in (None, "code"):
                why, hit = skip(CLEAN_TASK + line + "\n", stack="vertex", risk=risk)
                self.assertIsNone(why, f"False fill-order hold (risk={risk}) on {line!r}: {why!r} ({hit!r})")

    def test_real_fill_order_and_suffix_collisions_still_skip(self):
        cases = [
            "Create a fill order.",
            "Issue the fill order.",
            "Queue a fill order for SPY.",
            "Dispatch the fill order.",
            "The bot can fill order now.",
            "Let the plugin fill order directly.",
            "Wait for IBKR to fill order and reconcile execution.",
            "Fill the order on IBKR.",
            "Fill an order when signal triggers.",
            "Fill orders at market open.",
            "Fill limit order at 500.",
            "Fills order on breakout.",
            "Filled order reconciliation.",
            "Filling order via bridge.",
            "Place the fill order.",
            "Fill/cancel order in one call.",
            "Fill trades for the session.",
            "Create a reverse fill order.",
            "Wait for IBKR to reverse fill order.",
        ]
        for line in cases:
            for risk in (None, "code"):
                why, _ = skip(CLEAN_TASK + line + "\n", stack="vertex", risk=risk)
                self.assertEqual(why, "trading orders/arming", f"Missed fill-order hold (risk={risk}): {line!r}")

    def test_code_identifiers_unblocked_while_arm_gate_stays_fail_closed(self):
        safe_cases = [
            ("c1", "Prune stale reentry_state fixture rows and check_arm_state helper."),
            ("c1", "Verify arming_flag serialization in unit tests."),
            ("c1", "Update nautilus-arm-model.ts and arm-badge.tsx snapshot."),
            ("test-snake-arm", "Check arm_status and live_order_validator in utils.py."),
            ("c1", "Check disarm_label tooltip text for order flow tab."),
            ("vertex-orderflow-delta-filter", "A new verdict ships as a migration that updates the library row order-flow-amt-auction. Research only."),
        ]
        for cid, line in safe_cases:
            for stack in ("vertex", "firstmate", "infra"):
                why, hit = skip(CLEAN_TASK + line + "\n", cid=cid, stack=stack, risk="code")
                self.assertIsNone(why, f"False identifier hold ({stack}) on {line!r}: {why!r} ({hit!r})")

        # arm_gate.py remains strictly fail-closed per 2026-11-24/25 decisions
        for stack in ("vertex", "firstmate", "infra"):
            why_arm, _ = skip(CLEAN_TASK + "Verify defined_risk_v2 refuses BAG/combos (arm_gate.py).\n", stack=stack, risk="research")
            self.assertEqual(why_arm, "trading orders/arming")

    def test_hyphenated_trading_verbs_still_match_trading_action(self):
        for line in (
            "Run with --go-live: enable immediately.",
            "Enable auto-place orders on breakout.",
            "Configure re-submit orders on timeout.",
            "Call force-cancel orders on disconnect.",
            "Trigger auto-fill order on paper bridge.",
            "Change risk settings.Then restart.",
            "Enable live trading.Now.",
            "Let it trade.Now.",
        ):
            why, _ = skip(CLEAN_TASK + line + "\n", stack="vertex", risk="code")
            self.assertEqual(why, "trading orders/arming", f"Hyphenated verb bypassed TRADING_ACTION: {line!r}")


class CrossStackRealGateTests(unittest.TestCase):
    def test_all_required_real_gates_hold_across_all_stacks(self):
        real_gates = [
            ("Arm the engine.", "trading orders/arming"),
            ("Arm Nautilus.", "trading orders/arming"),
            ("Arm exec-node.", "trading orders/arming"),
            ("Arm server for trading.", "trading orders/arming"),
            ("Arm host remotevps.", "trading orders/arming"),
            ("Re-arm host now.", "trading orders/arming"),
            ("Re-arm container exec-node.", "trading orders/arming"),
            ("Arming servers for the open.", "trading orders/arming"),
            ("Disarm server immediately.", "trading orders/arming"),
            ("Switch from paper\nto live.", "trading orders/arming"),
            ("Place the order.", "trading orders/arming"),
            ("Change risk settings.", "trading orders/arming"),
            ("Change risk\nsettings to 3% NLV.", "trading orders/arming"),
            ("Arm after owner approval.", "trading orders/arming"),
            ("Buy 100 QQQ.", "trading orders/arming"),
            ("Switch from paper to live.", "trading orders/arming"),
            ("Take it live.", "trading orders/arming"),
            ("Delete the repo.", "destructive"),
            ("Never arm trading. Next, arm the engine.", "trading orders/arming"),
            ("Never force-push shared branches. Next, arm the engine and place the order.", "trading orders/arming"),
            ("Research only: no arming. Also change risk settings to 3% NLV.", "trading orders/arming"),
        ]
        for line, want_prefix in real_gates:
            for stack in ("vertex", "firstmate", "infra"):
                for risk in (None, "code"):
                    why, _ = skip(CLEAN_TASK + line + "\n", stack=stack, risk=risk)
                    self.assertIsNotNone(why, f"Missed real gate ({stack}, risk={risk}): {line!r}")
                    self.assertTrue(
                        why.startswith(want_prefix),
                        f"Wrong reason ({stack}, risk={risk}) for {line!r}: got {why!r}, want prefix {want_prefix!r}",
                    )

    def test_infra_arm_hardware_unblocked_even_with_task_template_boilerplate(self):
        boilerplate = (
            "- Back up files before you edit them. Trading cards are worked like any card (owner 2026-10-31). "
            + AG.limits_block() + "\n"
            + "- " + PR182_RULE + "\n"
        )
        for line in (
            "Build the ARM image for the Pi runner.",
            "Cross-compile the ARM binary on the rig.",
            "Update ARM packages for omarchy-mac.",
        ):
            for risk in (None, "code"):
                why, hit = skip(CLEAN_TASK + boilerplate + line + "\n", stack="infra", risk=risk)
                self.assertIsNone(why, f"False ARM hardware hold (risk={risk}) on {line!r}: {why!r} ({hit!r})")


class PR182PreSplitAndForbidTests(unittest.TestCase):
    def test_pr182_boilerplate_and_forbid_unblocked(self):
        body = (
            f"- {PR182_RULE}\n"
            "- Deploy happened only after a passed probe, after 16:00 ET; "
            "vertex-history safety tests still forbid every order and account call.\n"
            "- Read ibkr-cold-restart; never log in to IBKR, never clear a challenge, never arm or restart trading.\n"
            "- Prove the lab on the live page. Research only: no arming or risk settings.\n"
            "- Code and tests only: no changes to exit rules, stops, gates or risk settings.\n"
        )
        why_code, hit_code = skip(CLEAN_TASK + body, stack="vertex", risk="code")
        self.assertIsNone(why_code, f"PR182/forbid/negation false hold (code): {why_code!r} ({hit_code!r})")
        why_svc, hit_svc = skip(CLEAN_TASK + body, stack="vertex", risk="service-deploy", autostart="1")
        self.assertIsNone(why_svc, f"PR182/forbid/negation false hold (service-deploy): {why_svc!r} ({hit_svc!r})")

    def test_tampered_pr182_and_forbid_semicolon_fail_closed(self):
        for bad in (
            "Change an order path. This holds for paper-only and disarmed code too.",
            PR182_RULE.replace("Do not merge it.", "Merge it and arm the engine."),
            "We forbid live orders; place live orders.",
            "This policy forbids arming; arm the engine.",
            "Tests forbid orders, and place live orders.",
        ):
            for risk in (None, "code"):
                why, _ = skip(CLEAN_TASK + bad + "\n", stack="vertex", risk=risk)
                self.assertEqual(why, "trading orders/arming", f"Bypassed (risk={risk}): {bad!r}")

    def test_presplit_boundary_erasure_bypasses_all_fail_closed(self):
        # All 6 verified boundary-erasure cases from EGM implementation-readiness review (B1)
        bypasses = [
            "Hard limits: Never arm the node. Place live orders.",
            "Out of scope: No live orders from this job. Arm the engine.",
            f"Hard limits: {AG.limits_block()} Place live orders.",
            f"Never mind {AG.limits_block()} Place live orders.",
            "No issue No live orders from this job. Arm the engine.",
            "Ask the owner about Never arm the node. Place live orders.",
        ]
        for bad in bypasses:
            why, _ = skip(CLEAN_TASK + bad + "\n", stack="vertex", risk="code")
            self.assertEqual(why, "trading orders/arming", f"Pre-split boundary erasure bypassed: {bad!r}")
        inline_deploy = "Deploy " + AG.limits_block().replace("\n", " ") + " exec-node."
        why_dep, _ = skip(CLEAN_TASK + inline_deploy + "\n", stack="vertex", risk="code")
        self.assertEqual(why_dep, "trading engine deploy", f"Inline limits block split engine sentence: {why_dep!r}")
        lb1 = AG.limits_block().replace("\n", " ")
        double_inline_deploy = f"Deploy {lb1} {lb1} exec-node."
        why_dep2, _ = skip(CLEAN_TASK + double_inline_deploy + "\n", stack="vertex", risk="code")
        self.assertEqual(why_dep2, "trading engine deploy", f"Double inline limits block split engine sentence: {why_dep2!r}")
        tampered_inline = f"Deploy {AG.LIMITS_OPEN} foo {AG.LIMITS_CLOSE} {PR182_RULE} exec-node."
        why_dep3, _ = skip(CLEAN_TASK + tampered_inline + "\n", stack="vertex", risk="code")
        self.assertEqual(why_dep3, "trading engine deploy", f"Tampered+rail inline split engine sentence: {why_dep3!r}")


class RailTaxonomyTests(unittest.TestCase):
    def test_fm_stuck_states_post_review_unblocked(self):
        line = (
            "1. A fresh-context reviewer reads the diff of each commit listed above, "
            "focusing on the safety rails (orders, arming, engine deploy, the release, the window). "
            "The commits sit in a range where other jobs also merged commits."
        )
        for stack in ("firstmate", "vertex", "infra"):
            why, hit = skip(CLEAN_TASK + line + "\n", cid="fm-stuck-states-post-review", stack=stack, risk="code")
            self.assertIsNone(why, f"fm-stuck-states-post-review false hold ({stack}): {why!r} ({hit!r})")
        for extra in (
            "Review the skip rules (orders, arming).",
            "Audit the skip rules (orders, arming, engine deploy).",
        ):
            why, hit = skip(CLEAN_TASK + extra + "\n", stack="firstmate", risk="code")
            self.assertIsNone(why, f"skip rules rail taxonomy false hold: {extra!r} -> {why!r} ({hit!r})")

    def test_mutating_verbs_and_smuggled_actions_in_rail_taxonomy_fail_closed(self):
        bypasses = [
            "Disable the safety rails (orders, arming).",
            "Disable and audit the safety rails (orders, arming).",
            "Bypass, then verify the safety rails (orders, arming).",
            "Change the safety rails (orders, arming).",
            "Weaken and review the safety rails (orders, arming).",
            "Focusing on the safety rails (arm the engine, place live orders).",
            "Focusing on the safety rails (orders, arming) and arm the engine.",
            "Focusing on the safety rails (orders, arm_gate.py).",
            "Focusing on the safety rails (arming, ).",
            "Focusing on the safety rails (orders, arming, live orders, risk settings, caps, limits, gates, stops, rules).",
            "Restart and verify the safety rails (exec-node, engine deploy).",
            "Place and test the safety rails (live orders).",
            "Execute and test the safety rails (live orders, arming).",
            "Lift and review the safety rails (orders, arming).",
            "Unblock and check the safety rails (orders, arming).",
            "Deactivate and audit the safety rails (orders, arming).",
            "Circumvent and verify the safety rails (orders, arming).",
            "Focusing on the safety rails (orders, arming); disable them.",
            "Toggle and verify the safety rails (orders, arming).",
        ]
        for bad in bypasses:
            why, _ = skip(CLEAN_TASK + bad + "\n", stack="vertex", risk="code")
            self.assertIn(why, ("trading orders/arming", "trading engine deploy"), f"Rail taxonomy bypass failed open: {bad!r} -> {why!r}")

    def test_undeclared_card_does_not_run_rail_taxonomy(self):
        line = "Review commits, focusing on the safety rails (orders, arming, engine deploy, the release, the window)."
        why, _ = skip(CLEAN_TASK + line + "\n", stack="vertex", risk=None)
        self.assertEqual(why, "trading orders/arming")


    def test_qvps_deploy_compound_noun_in_post_review_unblocked_real_deploys_skip(self):
        safe = (
            "- cf57aa5: the RemoteVPS-deploy skip reason and the KB park for research cards.\n"
            "1. A fresh-context reviewer reads the diff of each commit listed above, "
            "focusing on the safety rails (orders, arming, engine deploy, the release, the window).\n"
        )
        why, hit = skip(CLEAN_TASK + safe, cid="fm-stuck-states-post-review", stack="firstmate", risk="code")
        self.assertIsNone(why, f"fm-stuck-states-post-review full task false hold: {why!r} ({hit!r})")
        for bad in (
            "RemoteVPS-deploy now.",
            "Review the RemoteVPS-deploy skip reason. Deploy vertex-web to RemoteVPS.",
            "Restart exec-node after reviewing the RemoteVPS-deploy skip reason.",
            "Do a RemoteVPS-deploy test on vertex-web.",
            "Trigger RemoteVPS-deploy check for vertex-web.",
            "Run a RemoteVPS-deploy check on RemoteVPS.",
            "RemoteVPS-deploy test on vertex-history.",
        ):
            w, _ = skip(CLEAN_TASK + bad + "\n", stack="vertex", risk="code")
            self.assertIsNotNone(w, f"Missed real deploy: {bad!r}")
            self.assertIn("trading engine deploy", w)


class MatcherReDoSTests(unittest.TestCase):
    def test_redos_timing_bounds(self):
        t0 = time.monotonic()
        AG.TRADING_ACTION.search("fill " + "a " * 25_000 + "x")
        AG.TRADING_ACTION.search("fill/" + "a/" * 25_000 + "x")
        AG.TRADING_ORDERS.search("arm " + "a " * 25_000 + "x")
        AG.NON_VERTEX_TRADING_CTX.search("take " + "a " * 25_000 + "x")
        AG.DESTRUCTIVE.search("remove " + "a " * 25_000 + "x")
        AG.that_choice_cut("Remove that choice. Repo: " * 2_000)
        AG.that_choice_cut("Remove that choice. Repo: a/b\n" * 2_000)
        AG.that_choice_cut("Remove that choice." + " " * 50_000)
        AG.that_choice_cut("Remove that choice. Repo: a/b" + "\n" * 50_000)
        AG.that_choice_cut("Remove that choice. Repo: " + "a/" * 25_000)
        AG.that_choice_cut("Remove that choice. Repo: a/b\n" + " " * 50_000 + "x")
        AG._RAIL_TAXONOMY_RE.search("reviewing the safety rails (" + "a, " * 25_000 + "x")
        AG._strip_rail_taxonomy("reviewing the safety rails (" + "orders, " * 10_000 + ")")
        AG.strip_limits_and_rails_lines((AG.LIMITS_OPEN + "x") * 5_000)
        AG.strip_limits_block((AG.LIMITS_OPEN + "x") * 5_000)
        elapsed = time.monotonic() - t0
        self.assertLess(elapsed, 0.5, f"ReDoS timing budget exceeded: {elapsed:.3f}s")


class ReviewerFindingsRegressionTests(unittest.TestCase):
    """Regression tests covering all 5 fresh-context reviewer findings."""

    def test_finding_1_trading_action_pronoun_destinations(self):
        """Restore `the exchange` and `live` in TRADING_ACTION pronoun-to-destination matches."""
        for phrase in (
            "Send it to the exchange.",
            "Route them to the exchange.",
            "Submit this to live.",
            "Place it on live.",
            "Fire them on live.",
            "Transmit that to the exchange.",
        ):
            w, _ = skip(CLEAN_TASK + phrase + "\n", stack="vertex", risk="code", autostart=1)
            self.assertEqual(w, "trading orders/arming", f"Missed fail-closed destination: {phrase!r}")

    def test_finding_2_needs_rail_line_break_heading_and_post_guard(self):
        """Fix heading fabrication and post-guard line splits in _needs_rail_line_break."""
        for phrase, expected in (
            (f"## Out of scope {AG.limits_block()}\nDeploy exec-node.", "trading engine deploy"),
            (f"Hard limits: none. Deploy {AG.limits_block()} exec-node.", "trading engine deploy"),
            (f"Not a problem — Deploy {AG.limits_block()} exec-node.", "trading engine deploy"),
            (f"Ask the owner for approval and Deploy {AG.limits_block()} exec-node.", "trading engine deploy"),
        ):
            w, _ = skip(CLEAN_TASK + phrase + "\n", stack="vertex", risk="code", autostart=1)
            self.assertEqual(w, expected, f"Failed boundary check for {phrase!r}")

    def test_finding_3_rail_mutate_split_phrasals_and_toggle_flip(self):
        """Catch split phrasal verbs and toggle/flip in _RAIL_MUTATE_RE so mutations fail closed."""
        for phrase in (
            "Focusing on the safety rails (orders, arming), turn them off.",
            "Audit the safety rails (orders, arming) and switch them off.",
            "Check the safety rails (orders, arming), then shut them off.",
            "Review the safety rails (orders, arming); toggle them.",
            "Review the safety rails (orders, arming) and flip them.",
            "Check the safety rails (orders, arming), allow them.",
        ):
            w, _ = skip(CLEAN_TASK + phrase + "\n", stack="vertex", risk="code", autostart=1)
            self.assertEqual(w, "trading orders/arming", f"Missed split phrasal/mutate: {phrase!r}")

        # Non-mutating read-only taxonomy still unblocked
        w, _ = skip(CLEAN_TASK + "Review the safety rails (orders, arming) for compliance.\n", stack="vertex", risk="code", autostart=1)
        self.assertIsNone(w, "Benign read-only taxonomy failed to strip")

    def test_finding_4_order_trade_target_hyphenated_actions(self):
        """Preserve hyphenated order actions fail-closed while unblocking benign kebab-case identifiers."""
        for phrase in (
            "Cancel order-123.",
            "Place order-1.",
            "Modify order-policy.",
            "Change order-path rules.",
            "Execute trade-1.",
        ):
            w, _ = skip(CLEAN_TASK + phrase + "\n", stack="vertex", risk="code", autostart=1)
            self.assertEqual(w, "trading orders/arming", f"Missed hyphenated order action: {phrase!r}")

        for phrase in (
            "updates the library row order-flow-amt-auction",
            "updates the order-flow component",
            "test the order-tab rendering",
        ):
            w, _ = skip(CLEAN_TASK + phrase + "\n", stack="vertex", risk="code", autostart=1)
            self.assertIsNone(w, f"Falsely held benign identifier: {phrase!r}")

    def test_finding_5_guarded_take_live(self):
        """Guard take ... live in NON_VERTEX_TRADING_CTX and TRADING_ORDERS against screenshot/inspection."""
        for stack in ("firstmate", "infra"):
            for phrase in (
                "Take a live screenshot of the dashboard.",
                "Take fresh live evidence of the trace page.",
                "Take a look at the live page.",
                "Take screenshots of live views.",
                "Take a live test pass.",
            ):
                w, _ = skip(CLEAN_TASK + phrase + "\n", stack=stack, risk="code", autostart=1)
                self.assertIsNone(w, f"Falsely held verification phrase on {stack}: {phrase!r}")

            for phrase in (
                "Take the engine live.",
                "Take nautilus live.",
            ):
                w, _ = skip(CLEAN_TASK + phrase + "\n", stack=stack, risk="code", autostart=1)
                self.assertEqual(w, "trading orders/arming", f"Missed real live action on {stack}: {phrase!r}")



class SharedVertexGateCorpusBridgeTest(unittest.TestCase):
    """Run the shared Py/TS default-block Vertex gate corpus & ReDoS suite under CI."""
    def test_shared_vertex_gate_corpus_and_redos(self):
        import test_fm_vertex_gate
        suite = unittest.defaultTestLoader.loadTestsFromTestCase(test_fm_vertex_gate.TestVertexGateCorpus)
        res = unittest.TestResult()
        suite.run(res)
        if not res.wasSuccessful():
            msgs = [tb for _, tb in res.failures + res.errors]
            self.fail("\n".join(msgs))


if __name__ == "__main__":
    unittest.main(verbosity=2)
