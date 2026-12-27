#!/usr/bin/env python3
"""Unit & integration tests for card autogrind-releasable-auto-check:
1. Expired time-gate auto-release (until passed / fm-audit F8 wait-over clears stale TIME_GATE & time-only COND_GATE).
2. False-positive guard bypass (read-only ibkr-monitor) with fail-closed security tests.
3. Off-hours service-deploy clock consistency & automatic Release owner-menu surfacing.
4. Releasable-card classification, dark PNG infographic rendering, card-bound /post + fm wiring, dedupe & rollback.
"""
import datetime
import importlib.machinery
import importlib.util
import io
import json
import os
import sys
import tempfile
import time
import unittest
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)

import fm_gates  # noqa: E402
import fm_releasable  # noqa: E402
import fm_release_store  # noqa: E402


def _load(name, rel):
    loader = importlib.machinery.SourceFileLoader(name, os.path.join(HERE, rel))
    spec = importlib.util.spec_from_loader(name, loader)
    mod = importlib.util.module_from_spec(spec)
    loader.exec_module(mod)
    return mod


AG = _load("fm_autogrind_rel_test", "fm-autogrind")
AUDIT = _load("fm_audit_rel_test", "fm-audit")

# Fixed timestamps (America/New_York):
# Fri 2026-12-04 19:30 ET (off-hours, service_start_ok=True)
OFF_HOURS_ET = datetime.datetime(2026, 12, 4, 19, 30, tzinfo=datetime.timezone(datetime.timedelta(hours=-5)))
OFF_HOURS_MS = int(OFF_HOURS_ET.timestamp() * 1000)
# Mon 2026-12-07 11:00 ET (market hours, service_start_ok=False)
MKT_HOURS_ET = datetime.datetime(2026, 12, 7, 11, 0, tzinfo=datetime.timezone(datetime.timedelta(hours=-5)))
MKT_HOURS_MS = int(MKT_HOURS_ET.timestamp() * 1000)

SAFO_CARD = {
    "id": "safo-review-sha-ci-rollout-more",
    "t": (
        "Review freshness check: roll out to more repos (GitLab MR job in self-healing-harness, oil, "
        "firstmate-dashboard, example-org-title-factory, darkfactory, ibkr-monitor; GitHub template in low-activity repos)"
    ),
    "area": "meta-dev",
    "s": "planned",
    "n": (
        "Install steps: omp-discord-bot docs/review-freshness-mr-pr-ci/README.md (copy scripts/fm_review.py + "
        "kit/ci/review-freshness.github.yml; GitLab job: check-body --gitlab-mr, test also in MR pipelines when a "
        "project has auto-merge). GitHub left out: example-org-title-factory, surplus-funds-recovery, vertex-quant "
        "(no current PR runs), roth-bot, moby-cli, pr-visual, omp-discord-bot-oss (<10 PRs/30d). "
        "Not fixed on the spot (too-large): 6 GitLab projects (some CI via owner/ci-config) and 8 GitHub "
        "repos, each its own PR/MR and CI wait; card safo-review-sha-ci-mr did omp-discord-bot plus market-watch-bot, "
        "example-org-os, darkfactory"
    ),
    "stack": "meta-dev",
    "autostart": "1",
    "staleOk": "1",
}


def _ctx(cards=None, *, now_ms=OFF_HOURS_MS, stack="infra", task_text="", **extra):
    by_id = {c["id"]: c for c in (cards or []) if c.get("id")}
    return {
        "byId": by_id,
        "holds": set(),
        "cfg": dict(AG.DEFAULTS),
        "now": now_ms,
        "today": datetime.datetime.fromtimestamp(now_ms / 1000, tz=datetime.timezone.utc).date(),
        "recent": {},
        "freeze": None,
        "queued": set(),
        "budget": 2,
        "stack": stack,
        "taskText": task_text,
        "explain": {},
        **extra,
    }


def _release_question(cid, qid, rule="svc-release", **card):
    """The release menu question as the bot stores it (src/ask/ask-parse.ts)."""
    q = fm_releasable.releasable_ask_payload({"id": cid, "t": "Deploy", **card}, rule, "waits")[1]["questions"][0]
    opts = [o if isinstance(o, dict) else {"label": o, "description": ""} for o in q["options"]]
    return {"id": qid, "question": q["question"], "options": [o["label"] for o in opts], "descriptions": [o["description"] for o in opts]}


class ExpiredTimeGateTests(unittest.TestCase):
    def test_expired_until_bypasses_text_time_park_time_and_time_cond_wait(self):
        c = {
            "id": "soak-review-1",
            "s": "planned",
            "t": "Review the 24h dry-run log and enable alerts",
            "n": "Parked until 2026-12-03 after 24h soak period completes for dry-run verification.",
            "until": "2026-12-03T16:00:00-05:00",
        }
        ctx = _ctx([c], now_ms=OFF_HOURS_MS)
        self.assertIsNone(AG.skip_reason(c, ctx))
        self.assertEqual(AG.gates_of(c, ctx), [])

    def test_audit_wait_over_marker_bypasses_stale_time_gate(self):
        c = {
            "id": "soak-review-2",
            "s": "planned",
            "t": "Review the 24h dry-run log for router metrics",
            "n": "Wait 24 hours of soak data then verify router metrics and publish summary report. [reconcile: wait over -> planned]",
        }
        ctx = _ctx([c], now_ms=OFF_HOURS_MS)
        self.assertIsNone(AG.skip_reason(c, ctx))

    def test_future_until_and_unreadable_until_still_hold(self):
        c_future = {
            "id": "future-wait",
            "s": "planned",
            "t": "Review 24h dry-run log after soak",
            "n": "Wait until Dec 10",
            "until": "2026-12-10T16:00:00-05:00",
        }
        why = AG.skip_reason(c_future, _ctx([c_future], now_ms=OFF_HOURS_MS))
        self.assertTrue(str(why).startswith("waits until 2026-12-10"), why)

        c_bad = {**c_future, "id": "bad-until", "until": "next week"}
        why_bad = AG.skip_reason(c_bad, _ctx([c_bad], now_ms=OFF_HOURS_MS))
        self.assertTrue(str(why_bad).startswith("waits until next week"), why_bad)

    def test_expired_until_still_honors_non_time_cond_wait_future_date_and_owner_gate(self):
        c_cond = {
            "id": "cond-node26",
            "s": "planned",
            "t": "Oil MR !2 @types/node 26: hold until runtime is Node 26",
            "n": "Wait for Node 26 runtime upgrade.",
            "until": "2026-12-01T00:00:00Z",
        }
        self.assertEqual(AG.skip_reason(c_cond, _ctx([c_cond])), "condition wait in the card (hold until ...)")

        c_date = {
            "id": "new-future-date",
            "s": "planned",
            "t": "Check metrics after soak",
            "n": "Old soak ended; not before 2099-12-15 to run final step.",
            "until": "2026-12-01T00:00:00Z",
        }
        why_date = AG.skip_reason(c_date, _ctx([c_date]))
        self.assertIn("2099-12-15", str(why_date))

        c_owner = {
            "id": "expired-but-money",
            "s": "planned",
            "t": "Parked: transfer funds after 24h dry-run",
            "n": "Deferred until after 24h soak: send wire transfer of $500 to broker account.",
            "until": "2026-12-01T00:00:00Z",
        }
        why_owner = AG.skip_reason(c_owner, _ctx([c_owner]))
        self.assertIn("owner gate in a park note", str(why_owner))


class FalsePositiveGuardTests(unittest.TestCase):
    def test_safo_rollout_clears_ibkr_engine_deploy(self):
        ctx = _ctx([SAFO_CARD], stack="meta-dev")
        self.assertIsNone(AG.skip_reason(SAFO_CARD, ctx))
        self.assertEqual(AG.gates_of(SAFO_CARD, ctx), [])


    def test_ibkr_monitor_clears_but_real_ibkr_gateway_still_blocks(self):
        c_ok = {
            "id": "ci-ibkr-mon",
            "s": "planned",
            "t": "Roll out GitLab CI check to ibkr-monitor and oil",
            "n": "Copy review freshness workflow to ibkr-monitor repository.",
            "area": "meta-dev",
        }
        self.assertIsNone(AG.skip_reason(c_ok, _ctx([c_ok], stack="meta-dev")))

        for cid, title in (
            ("real-gw", "Roll out changes to ibkr-gateway on RemoteVPS"),
            ("real-ibkr", "Deploy new patch to IBKR bridge"),
            ("mixed", "Roll out CI to ibkr-monitor and restart ibkr-gateway"),
        ):
            c_bad = {"id": cid, "s": "planned", "t": title, "n": "Production update for trading infra.", "area": "infra"}
            self.assertEqual(AG.skip_reason(c_bad, _ctx([c_bad], stack="infra")), "trading engine deploy", cid)


class ServiceDeployOffHoursTests(unittest.TestCase):
    def test_released_service_deploy_uses_ctx_now_and_starts_off_hours(self):
        c = {
            "id": "svc-web-deploy",
            "s": "planned",
            "t": "Deploy vertex-web bundle after 24h dry-run soak",
            "n": "Wait 24h dry-run soak before deploying vertex-web static bundle on RemoteVPS.",
            "risk": "service-deploy",
            "autostart": "1",
            "until": "2026-12-03T16:00:00-05:00",
        }
        with mock.patch.object(fm_release_store, "card_profile_released", return_value=True):
            # Off-hours (Fri 19:30 ET via ctx["now"] alone, no nowDt): auto-starts!
            self.assertIsNone(AG.skip_reason(c, _ctx([c], now_ms=OFF_HOURS_MS, stack="vertex")))
            # Market hours (Mon 11:00 ET via ctx["now"] alone, no nowDt): waits for svc-window!
            why_mkt = AG.skip_reason(c, _ctx([c], now_ms=MKT_HOURS_MS, stack="vertex"))
            self.assertIn("no deploy in market hours", str(why_mkt))

    def test_unreleased_service_deploy_surfaces_menu_only_off_hours(self):
        c = {
            "id": "svc-unreleased",
            "s": "planned",
            "t": "Deploy vertex-history service update",
            "n": "Non-engine vertex-history service deploy on RemoteVPS after build verification passes.",
            "risk": "service-deploy",
        }
        with mock.patch.object(fm_release_store, "card_profile_released", return_value=False):
            gs = AG.gates_of(c, _ctx([c], now_ms=OFF_HOURS_MS, stack="vertex"))
            self.assertEqual([g["rule"] for g in gs], ["svc-release"])
            # During market hours: calendar-wait (no owner nag)
            v_mkt = fm_releasable.classify_card(c, gates=gs, now_s=MKT_HOURS_MS / 1000)
            self.assertEqual(v_mkt["verdict"], "calendar-wait")
            self.assertEqual(v_mkt["rule"], "svc-window")
            # During off-hours: surface-menu immediately!
            v_off = fm_releasable.classify_card(c, gates=gs, now_s=OFF_HOURS_MS / 1000)
            self.assertEqual(v_off["verdict"], "surface-menu")
            self.assertEqual(v_off["rule"], "svc-release")
            # Release button label is directly accepted by fm-autogrind apply_releases()
            _, ask = fm_releasable.releasable_ask_payload(c, "svc-release", v_off["reason"])
            lbl = ask["questions"][0]["options"][0]["label"]
            self.assertTrue(AG._is_release_answer(lbl), f"label {lbl!r} must match apply_releases")


    def test_unreleased_service_deploy_with_real_engine_stays_required_gate(self):
        c = {
            "id": "svc-real-engine",
            "s": "planned",
            "t": "Deploy exec-node and Nautilus trading engine update",
            "n": "Restart exec-node and Nautilus on RemoteVPS after release verification completes.",
            "risk": "service-deploy",
        }
        with mock.patch.object(fm_release_store, "card_profile_released", return_value=False):
            gs = AG.gates_of(c, _ctx([c], now_ms=OFF_HOURS_MS, stack="vertex"))
            self.assertIn("engine-deploy", [g["rule"] for g in gs])
            v = fm_releasable.classify_card(c, gates=gs, now_s=OFF_HOURS_MS / 1000)
            self.assertEqual(v["verdict"], "required-gate")

class ReleasableClassificationAndMenuTests(unittest.TestCase):
    def test_safo_verdict_auto_start_vs_surface_menu(self):
        ctx = _ctx([SAFO_CARD], stack="meta-dev")
        gs = AG.gates_of(SAFO_CARD, ctx)
        self.assertEqual(gs, [])
        # When repo is resolved -> auto-start!
        v_start = fm_releasable.classify_card(SAFO_CARD, gates=gs, skipped_why="", now_s=OFF_HOURS_MS / 1000)
        self.assertEqual(v_start["verdict"], "auto-start")
        # When repo is ambiguous -> surface-menu with repo options!
        why_repo = "no repo (ambiguous: ~/Github/tools/omp-discord-bot, ~/Github/tools/darkfactory; add a `Repo: ~/Github/<repo>` line)"
        v_menu = fm_releasable.classify_card(SAFO_CARD, gates=gs, skipped_why=why_repo, now_s=OFF_HOURS_MS / 1000)
        self.assertEqual(v_menu["verdict"], "surface-menu")
        self.assertEqual(v_menu["rule"], "repo")
        _, ask = fm_releasable.releasable_ask_payload(SAFO_CARD, "repo", why_repo)
        labels = [o["label"] if isinstance(o, dict) else o for o in ask["questions"][0]["options"]]
        self.assertIn("Start in omp-discord-bot", labels)
        self.assertIn("Start repoless (/tmp)", labels)
        self.assertEqual(ask["questions"][0]["gate"], "owner-fact")

    def test_required_owner_gates_and_blockers_never_surface_non_required_menu(self):
        for req_rule in ("arming", "engine-deploy", "secrets", "destructive", "owner-manual", "kb", "gate-card"):
            v = fm_releasable.classify_card(
                {"id": f"c-{req_rule}", "s": "planned", "t": "Test"},
                gates=[{"rule": "repo", "kind": "fix", "clears": "agent", "reason": "no repo"},
                       {"rule": req_rule, "kind": "unsafe", "clears": "owner", "reason": req_rule}],
                now_s=OFF_HOURS_MS / 1000,
            )
            self.assertEqual(v["verdict"], "required-gate", req_rule)

        v_bb = fm_releasable.classify_card(
            {"id": "c-bb", "s": "planned", "t": "Test"},
            gates=[{"rule": "blocked-by", "kind": "card", "clears": "auto", "reason": "blocked by x"},
                   {"rule": "svc-release", "kind": "owner", "clears": "owner", "reason": "release"}],
            now_s=OFF_HOURS_MS / 1000,
        )
        self.assertEqual(v_bb["verdict"], "blocked")

        v_cap = fm_releasable.classify_card(
            {"id": "c-cap", "s": "planned", "t": "Test"},
            gates=[{"rule": "slot", "kind": "cap", "clears": "auto", "reason": "no free job slot"}],
            now_s=OFF_HOURS_MS / 1000,
        )
        self.assertEqual(v_cap["verdict"], "calendar-wait")

    def test_dark_infographic_png_and_xml_escaping(self):
        with tempfile.TemporaryDirectory() as td:
            c = {"id": "c-xml&<>", "t": 'Fix "quotes" & <tags> > all', "stack": "meta-dev"}
            png = fm_releasable.render_releasable_infographic(c, "repo", "no repo (<ambiguous> & tie)", "hit <x>", out_dir=td)
            self.assertIsNotNone(png)
            self.assertTrue(os.path.isfile(png))
            with open(png, "rb") as f:
                self.assertEqual(f.read(8), fm_releasable.PNG_MAGIC)

    def test_ask_releasable_posts_with_png_sets_waiting_and_dedupes(self):
        with tempfile.TemporaryDirectory() as td:
            c = dict(SAFO_CARD)
            why_repo = "no repo (ambiguous: ~/Github/tools/omp-discord-bot, ~/Github/tools/darkfactory)"
            gates_out = {c["id"]: {"gates": [{"rule": "repo", "kind": "fix", "clears": "agent", "reason": why_repo}]}}
            led = {}
            due = fm_releasable.releasable_menu_due(
                [c], [], [(c["id"], why_repo)], gates_out, {}, led, OFF_HOURS_MS, service_ok=True
            )
            self.assertEqual(len(due), 1)
            self.assertEqual(due[0][1], "repo")

            posted_bodies = []

            class _FakeResp:
                def __init__(self, payload):
                    self._b = json.dumps(payload).encode("utf-8")

                def read(self):
                    return self._b

                def __enter__(self):
                    return self

                def __exit__(self, *a):
                    return False

            def fake_open(req, timeout=60):
                body = json.loads(req.data.decode("utf-8"))
                posted_bodies.append(body)
                ask_blk = json.loads(body["text"].split("```ask\n", 1)[1].rsplit("\n```", 1)[0])
                qid = ask_blk["questions"][0]["id"]
                return _FakeResp({
                    "url": "https://discord.com/channels/1/2/990",
                    "asks": [{"setId": "s1", "questions": [{"id": qid, "url": "https://discord.com/channels/1/2/999"}]}],
                })
            fm_calls = []
            real_run = fm_releasable.subprocess.run

            def fake_run(argv, **kw):
                if argv and argv[0] == "fm":
                    fm_calls.append(argv)
                    return mock.Mock(returncode=0, stdout="", stderr="")
                return real_run(argv, **kw)

            with mock.patch.object(fm_releasable.subprocess, "run", side_effect=fake_run):
                res = fm_releasable.ask_releasable(
                    due, led, dry_run=False, visual_dir=td, now_ms_fn=lambda: OFF_HOURS_MS, opener=fake_open
                )
            self.assertEqual(len(res), 1)
            self.assertEqual(posted_bodies[0]["card"], c["id"])
            self.assertTrue(posted_bodies[0].get("files"), "dark PNG must be attached to /post")
            self.assertTrue(os.path.isfile(posted_bodies[0]["files"][0]))
            self.assertEqual(fm_calls[0][1:], ["q", c["id"], "https://discord.com/channels/1/2/999"])
            self.assertEqual(fm_calls[1][1:4], ["set", c["id"], "waiting"])
            self.assertIn("--from", fm_calls[1])
            # Verify fm-audit recognizes our releasable-card note and action!
            self.assertTrue(AUDIT.AUTOGRIND_ASK.search(fm_calls[1][4]))
            self.assertTrue(AUDIT.AUTOGRIND_ACTION.search(fm_calls[1][6]))

            # Second tick: already asked -> NOT due again!
            due2 = fm_releasable.releasable_menu_due(
                [c], [], [(c["id"], why_repo)], gates_out, {}, led, OFF_HOURS_MS + 120_000, service_ok=True
            )
            self.assertEqual(due2, [])

    def test_ask_releasable_rolls_back_q_on_fm_set_failure(self):
        with tempfile.TemporaryDirectory() as td:
            c = {"id": "c-rollback", "s": "planned", "t": "Test card"}
            led = {}
            due = [(c, "text-time", "time gate in the card (waits for elapsed time)", "")]

            class _FakeResp:
                def read(self):
                    qid = fm_releasable._ask_qid("c-rollback", "text-time")
                    return json.dumps({
                        "url": "https://discord.com/channels/1/2/880",
                        "asks": [{"setId": "s2", "questions": [{"id": qid, "url": "https://discord.com/channels/1/2/888"}]}],
                    }).encode()
                def __enter__(self):
                    return self

                def __exit__(self, *a):
                    return False

            fm_calls = []
            real_run = fm_releasable.subprocess.run

            def fake_run(argv, **kw):
                if argv and argv[0] == "fm":
                    fm_calls.append(argv)
                    if argv[1] == "set":
                        return mock.Mock(returncode=3, stdout="", stderr="CAS mismatch")
                    return mock.Mock(returncode=0, stdout="", stderr="")
                return real_run(argv, **kw)

            with mock.patch.object(fm_releasable.subprocess, "run", side_effect=fake_run):
                res = fm_releasable.ask_releasable(
                    due, led, dry_run=False, visual_dir=td, now_ms_fn=lambda: OFF_HOURS_MS, opener=lambda req, timeout=60: _FakeResp()
                )
            self.assertEqual(res, [])
            self.assertEqual(fm_calls[-1][1:], ["q", "c-rollback", "-"])
            self.assertEqual(led["c-rollback"]["postFailedMs"], OFF_HOURS_MS)



class ReviewRegressionTests(unittest.TestCase):

    def test_blocker2_unreleased_service_deploy_with_prose_secrets_stays_required_gate(self):
        c = {
            "id": "svc-needs-key",
            "s": "planned",
            "t": "Deploy vertex-web update",
            "n": "Update vertex-web on RemoteVPS and rotate the API keys in .env secrets.",
            "risk": "service-deploy",
        }
        with mock.patch.object(fm_release_store, "card_profile_released", return_value=False):
            gs = AG.gates_of(c, _ctx([c], now_ms=OFF_HOURS_MS, stack="vertex"))
            self.assertIn("secrets", [g["rule"] for g in gs])
            v = fm_releasable.classify_card(c, gates=gs, now_s=OFF_HOURS_MS / 1000)
            self.assertEqual(v["verdict"], "required-gate")

    def test_blocker3_classify_card_fail_closed_boundaries(self):
        c = {"id": "c-bound", "s": "planned", "t": "Boundary test"}
        for name, gates in (
            ("unknown", [{"rule": "unknown", "kind": "stuck", "clears": "heal", "reason": "trace error"}]),
            ("cut", [{"rule": "repo", "kind": "fix", "clears": "agent", "reason": "no repo", "cut": True}]),
            ("unsafe", [{"rule": "new-unsafe-rule", "kind": "unsafe", "clears": "owner", "reason": "danger"}]),
            ("park-unreadable", [{"rule": "park-unreadable", "kind": "stuck", "clears": "heal", "reason": "unreadable"}]),
            ("unlisted", [{"rule": "some-future-rule", "kind": "fix", "clears": "owner", "reason": "new"}]),
        ):
            v = fm_releasable.classify_card(c, gates=gates, now_s=OFF_HOURS_MS / 1000)
            self.assertEqual(v["verdict"], "required-gate", f"{name} must fail closed, got {v}")


    def test_major6_compound_cond_time_clauses_and_10m_users_stay_held(self):
        for cid, note in (
            ("cmp-1", "Hold until 2026-12-03 and Node 26 lands on the rig."),
            ("cmp-2", "Hold until 24h after PR #99 merges into main branch."),
            ("cmp-3", "Hold for 10m users load-test milestone before switching."),
        ):
            c = {"id": cid, "s": "planned", "t": "Upgrade runtime", "n": note, "until": "2026-12-01T00:00:00Z"}
            self.assertEqual(AG.skip_reason(c, _ctx([c])), "condition wait in the card (hold until ...)", cid)

    def test_major7_and_minor12_hash_only_png_name_and_control_chars(self):
        with tempfile.TemporaryDirectory() as td:
            c = {"id": "fix-secret-token-key", "t": "Fix \x1b[31mred\x1b[0m \x00\x07 title", "stack": "meta-dev"}
            png = fm_releasable.render_releasable_infographic(c, "repo", "no repo \x0b bad", out_dir=td)
            self.assertIsNotNone(png)
            base = os.path.basename(png)
            self.assertRegex(base, r"^autogrind-rel-[0-9a-f]{16}\.png$")
            for forbidden in ("secret", "token", "key"):
                self.assertNotIn(forbidden, base)
            with open(png, "rb") as f:
                self.assertEqual(f.read(8), fm_releasable.PNG_MAGIC)

    def test_major8_ask_releasable_handles_subprocess_timeout_gracefully(self):
        with tempfile.TemporaryDirectory() as td:
            c = {"id": "c-timeout", "s": "planned", "t": "Timeout resilience test"}
            led = {}
            due = [(c, "repo", "no repo", "")]

            class _FakeResp:
                def read(self):
                    qid = fm_releasable._ask_qid("c-timeout", "repo")
                    return json.dumps({
                        "url": "https://discord.com/channels/1/2/770",
                        "asks": [{"setId": "s3", "questions": [{"id": qid, "url": "https://discord.com/channels/1/2/777"}]}],
                    }).encode()
                def __enter__(self):
                    return self

                def __exit__(self, *a):
                    return False

            real_run = fm_releasable.subprocess.run

            def timeout_fm(argv, **kw):
                if argv and argv[0] == "fm":
                    raise fm_releasable.subprocess.TimeoutExpired(argv, 30)
                return real_run(argv, **kw)

            with mock.patch.object(fm_releasable.subprocess, "run", side_effect=timeout_fm):
                res = fm_releasable.ask_releasable(
                    due, led, dry_run=False, visual_dir=td, now_ms_fn=lambda: OFF_HOURS_MS,
                    opener=lambda req, timeout=60: _FakeResp()
                )
            self.assertEqual(res, [])
            self.assertEqual(led["c-timeout"]["postFailedMs"], OFF_HOURS_MS)

    def test_major10_elevated_release_due_when_autostart_lacks_host_record(self):
        c = {"id": "svc-no-rec", "s": "planned", "risk": "service-deploy", "autostart": "1",
             "q": "https://discord.com/channels/1/2/555"}
        with mock.patch.object(fm_release_store, "card_profile_released", return_value=False):
            self.assertEqual(AG.elevated_release_due(c, {"svc-no-rec": {"555"}}, {}, {"svc-no-rec": {"service-deploy": ("555", 1)}}), ("555", 1))

    def test_major11_missing_gates_out_skipped_and_state_bounce_resurfaces(self):
        c = {"id": "c-missing", "s": "planned", "t": "Test missing from gates_out"}
        led = {}
        # Absent from gates_out -> skipped (never fail-open!)
        self.assertEqual(fm_releasable.releasable_menu_due([c], [], [], {}, {}, led, OFF_HOURS_MS), [])
        # State bounce: askedMs < card cts while back in planned with no q/action -> re-surfaces!
        c_bounce = {"id": "c-bounce", "s": "planned", "t": "Bounced card", "cts": OFF_HOURS_MS + 5000}
        led_b = {"c-bounce": {"askedMs": OFF_HOURS_MS, "rule": "repo", "reason": "no repo"}}
        gates_out = {"c-bounce": {"gates": [{"rule": "repo", "kind": "fix", "clears": "agent", "reason": "no repo"}]}}
        due = fm_releasable.releasable_menu_due([c_bounce], [], [("c-bounce", "no repo")], gates_out, {}, led_b, OFF_HOURS_MS + 10000)
        self.assertEqual(len(due), 1)
        self.assertEqual(due[0][0]["id"], "c-bounce")

    def test_minor13_minor14_minor15_audit_ibkr_compound_and_post_marker_time_gate(self):
        self.assertTrue(AUDIT.AUTOGRIND_ANSWER.search("📨 answered 19:30: Release: start it"))
        c_ibkr = {"id": "c-gw-2", "s": "planned", "t": "Deploy ibkr-monitor-gateway service",
                  "n": "Roll out ibkr-monitor-gateway container to production host."}
        self.assertEqual(AG.skip_reason(c_ibkr, _ctx([c_ibkr], stack="infra")), "trading engine deploy")
        c_post = {"id": "c-post-time", "s": "planned", "t": "Check router logs",
                  "n": "Old 24h dry-run [reconcile: wait over -> planned] | Now wait 48 hours for second soak."}
        self.assertEqual(AG.skip_reason(c_post, _ctx([c_post], stack="infra")), "time gate in the card (waits for elapsed time)")

    def test_r2_major_non_releasable_states_return_not_candidate(self):
        for st in ("backlog", "waiting", "blocked", "partial"):
            c = {"id": f"c-{st}", "s": st, "t": "Plain non-releasable card"}
            v = fm_releasable.classify_card(
                c,
                gates=[{"rule": "repo", "kind": "fix", "clears": "agent", "reason": "no repo"}],
                now_s=OFF_HOURS_MS / 1000,
            )
            self.assertEqual(v["verdict"], "not-candidate", f"state {st} must return not-candidate, got {v}")
        # Backlog card WITH autostart or expired until IS releasable
        for cid, kw in (
            ("c-bl-auto", {"autostart": "1"}),
            ("c-bl-exp", {"until": "2026-12-03T16:00:00-05:00"}),
        ):
            c = {"id": cid, "s": "backlog", "t": "Releasable backlog card", **kw}
            v = fm_releasable.classify_card(
                c,
                gates=[{"rule": "repo", "kind": "fix", "clears": "agent", "reason": "no repo"}],
                now_s=OFF_HOURS_MS / 1000,
            )
            self.assertEqual(v["verdict"], "surface-menu", cid)

    def test_advisory1_headless_chrome_fallback_renders_png(self):
        real_which = fm_releasable.shutil.which
        chrome_bin = real_which("chromium") or real_which("chromium-browser") or real_which("google-chrome")
        self.assertIsNotNone(chrome_bin, "chromium/google-chrome must be installed in test environment")

        def chrome_only_which(name):
            if name in ("rsvg-convert", "convert", "magick"):
                return None
            return real_which(name)

        with tempfile.TemporaryDirectory() as td:
            with mock.patch.object(fm_releasable.shutil, "which", side_effect=chrome_only_which):
                png = fm_releasable.render_releasable_infographic(
                    {"id": "c-chrome", "t": "Chrome fallback infographic", "stack": "meta-dev"},
                    "repo",
                    "no repo (ambiguous: omp-discord-bot, darkfactory)",
                    out_dir=td,
                )
            self.assertIsNotNone(png)
            self.assertTrue(os.path.isfile(png))
            with open(png, "rb") as pf:
                self.assertEqual(pf.read(8), fm_releasable.PNG_MAGIC)

    def test_advisory2_tries_defers_to_skipheal_instead_of_preempting(self):
        c = {"id": "c-tries", "s": "planned", "t": "Retry cap card"}
        v = fm_releasable.classify_card(
            c,
            gates=[{"rule": "tries", "kind": "fix", "clears": "owner", "reason": "auto-started 4 times already (needs a person)"}],
            now_s=OFF_HOURS_MS / 1000,
        )
        self.assertEqual(v["verdict"], "calendar-wait")

    def test_advisory3_reconciled_wait_over_cond_wait_split(self):
        c_clear = {
            "id": "c-rec-time",
            "s": "planned",
            "t": "Verify router latency after soak",
            "n": "Hold until 2026-12-03 after 24h soak completes. [reconcile: wait over -> planned] Ready for final check.",
        }
        self.assertIsNone(AG.skip_reason(c_clear, _ctx([c_clear], stack="infra")))

        c_non_time = {
            "id": "c-rec-node",
            "s": "planned",
            "t": "Upgrade @types/node",
            "n": "Hold until runtime is Node 26 on the host. [reconcile: wait over -> planned]",
        }
        self.assertEqual(AG.skip_reason(c_non_time, _ctx([c_non_time], stack="infra")), "condition wait in the card (hold until ...)")

        c_post = {
            "id": "c-rec-post",
            "s": "planned",
            "t": "Verify router latency",
            "n": "Old wait [reconcile: wait over -> planned] | Hold until 2026-12-10 before re-enabling.",
        }
        self.assertEqual(AG.skip_reason(c_post, _ctx([c_post], stack="infra")), "condition wait in the card (hold until ...)")

    def test_advisory4_audit_read_skipheal_preserves_asked_ms(self):
        with tempfile.TemporaryDirectory() as td:
            rel_p = os.path.join(td, "rel.json")
            sh_p = os.path.join(td, "sh.json")
            with open(rel_p, "w", encoding="utf-8") as f:
                json.dump({"c-shared": {"askedMs": OFF_HOURS_MS, "rule": "repo"}}, f)
            with open(sh_p, "w", encoding="utf-8") as f:
                json.dump({"c-shared": {"sinceMs": OFF_HOURS_MS + 1000, "reason": "retry"}}, f)
            with mock.patch.object(AUDIT, "RELEASABLE_LEDGER", rel_p), mock.patch.object(AUDIT, "SKIPHEAL_LEDGER", sh_p):
                merged = AUDIT.read_skipheal()
            self.assertEqual(merged["c-shared"].get("askedMs"), OFF_HOURS_MS)

    def test_advisory5_apply_releases_transitions_partial_svc_card_to_planned(self):
        with tempfile.TemporaryDirectory() as td:
            asks_p = os.path.join(td, "asks.json")
            led_p = os.path.join(td, "rel-led.json")
            q_url = "https://discord.com/channels/1/2/901"
            with open(asks_p, "w", encoding="utf-8") as f:
                json.dump({"sets": [], "closed": [{
                    "card": "svc-rt",
                    "answerVia": "pick",
                    "answeredAt": 5,
                    "questions": [_release_question("svc-rt", "rel-svc-rt")],
                    "messageIds": {"0": "901"},
                    "answers": {"rel-svc-rt": ["Release: start it"]},
                    "answered": True,
                }]}, f)
            card = {
                "id": "svc-rt",
                "s": "partial",
                "t": "Deploy vertex-web static bundle on RemoteVPS",
                "n": "Non-engine vertex-web bundle deploy on RemoteVPS after CI passes cleanly.",
                "risk": "service-deploy",
                "q": q_url,
                "action": "Answer the autogrind releasable-card menu: release/start, park or drop",
            }
            calls = []

            def fake_run(argv, **kw):
                calls.append(argv)
                return mock.Mock(returncode=0, stdout="", stderr="")

            with mock.patch.object(AG.subprocess, "run", side_effect=fake_run),                  mock.patch.object(fm_release_store, "card_profile_released", return_value=False),                  mock.patch.object(fm_release_store, "is_released", return_value=True), mock.patch.object(fm_release_store, "host_risk", return_value="service-deploy"):
                released = AG.apply_releases([card], dry_run=False, path=asks_p, ledger_path=led_p)
            self.assertEqual(released, ["svc-rt"])
            self.assertEqual(card["autostart"], "1")
            self.assertEqual(card["s"], "planned")
            self.assertNotIn("q", card)
            self.assertNotIn("action", card)
            self.assertTrue(any(argv[1:4] == ["set", "svc-rt", "planned"] for argv in calls), calls)
            self.assertTrue(any(argv[1:] == ["q", "svc-rt", "-"] for argv in calls), calls)
            self.assertTrue(any(argv[1:] == ["action", "svc-rt", "-"] for argv in calls), calls)
            # And now with host release record granted, card passes skip_reason off-hours immediately!
            with mock.patch.object(fm_release_store, "card_profile_released", return_value=True):
                self.assertIsNone(AG.skip_reason(card, _ctx([card], now_ms=OFF_HOURS_MS, stack="vertex")))

    def test_apply_releases_preserves_unrelated_q_action_and_handles_fm_failure(self):
        with tempfile.TemporaryDirectory() as td:
            asks_p = os.path.join(td, "asks.json")
            led_p = os.path.join(td, "rel-led.json")
            with open(asks_p, "w", encoding="utf-8") as f:
                json.dump({"sets": [], "closed": [{
                    "card": "svc-otherq",
                    "answerVia": "pick",
                    "answeredAt": 5,
                    "questions": [_release_question("svc-otherq", "rel-1")],
                    "messageIds": {"0": "901"},
                    "answers": {"rel-1": ["Release: start it"]},
                    "answered": True,
                }, {
                    "card": "svc-failset",
                    "answerVia": "pick",
                    "answeredAt": 5,
                    "questions": [_release_question("svc-failset", "rel-2")],
                    "messageIds": {"0": "902"},
                    "answers": {"rel-2": ["Release: start it"]},
                    "answered": True,
                }]}, f)
            # Card 1: Release pick is on `src` (901), but `q` points to a DIFFERENT open question (999): the pick waits
            c_other = {
                "id": "svc-otherq",
                "s": "waiting",
                "t": "Deploy vertex-web static bundle on RemoteVPS",
                "risk": "service-deploy",
                "src": "https://discord.com/channels/1/2/901",
                "q": "https://discord.com/channels/1/2/999",
                "action": "Manual owner confirmation needed for firewall rule",
            }
            # Card 2: released, but `fm set` returns rc=3 -> s/q/action stay, and the move is tried again next tick
            c_fail = {
                "id": "svc-failset",
                "s": "partial",
                "t": "Deploy vertex-web static bundle on RemoteVPS",
                "risk": "service-deploy",
                "q": "https://discord.com/channels/1/2/902",
                "action": "Answer the autogrind releasable-card menu: release/start, park or drop",
            }

            def fake_run(argv, **kw):
                if len(argv) >= 3 and argv[1] == "set" and argv[2] == "svc-failset":
                    return mock.Mock(returncode=3, stdout="", stderr="CAS mismatch")
                return mock.Mock(returncode=0, stdout="", stderr="")

            with mock.patch.object(AG.subprocess, "run", side_effect=fake_run),                  mock.patch.object(fm_release_store, "card_profile_released", return_value=False),                  mock.patch.object(fm_release_store, "is_released", return_value=True), mock.patch.object(fm_release_store, "host_risk", return_value="service-deploy"):
                released = AG.apply_releases([c_other, c_fail], dry_run=False, path=asks_p, ledger_path=led_p)
            self.assertEqual(released, ["svc-failset"])
            self.assertEqual(c_other["s"], "waiting")
            self.assertEqual(c_other["q"], "https://discord.com/channels/1/2/999")
            self.assertEqual(c_other["action"], "Manual owner confirmation needed for firewall rule")
            self.assertEqual(c_fail["s"], "partial")
            self.assertEqual(c_fail["q"], "https://discord.com/channels/1/2/902")
            self.assertIn("action", c_fail)
            with open(led_p, encoding="utf-8") as lf:
                led_data = json.load(lf)
            self.assertEqual(led_data, {"svc-failset": ["902"]})
            with open(os.path.join(td, "release-moves.json"), encoding="utf-8") as mf:
                self.assertEqual(json.load(mf), {"svc-failset": {"menu": "902", "s": "partial"}})


class ReleaseQuestionTests(unittest.TestCase):
    """Card autogrind-linked-pick-profile-check: only the whole fixed release question names a release."""

    def test_release_questions_round_trip(self):
        for rule in fm_releasable.PLAIN_WALL:
            for why in ("", "Deploy the web unit. Restart it.", "a || b ~~c~~\nd.", "x" * 900):
                _, ask = fm_releasable.releasable_ask_payload({"id": "c.1", "t": "Deploy **it** ||now|| ~~x~~\n\u202eok 👷\u200d♂️"}, rule, "waits", why)
                q = ask["questions"][0]
                self.assertEqual(fm_releasable.plain_question_rule(q["question"], "c.1"), rule)
                self.assertEqual(fm_releasable.plain_question_rule(q["question"], "cx1"), "")
                self.assertEqual(q["options"][0]["label"], fm_releasable.RELEASE_LABEL)
                self.assertRegex(q["options"][0]["description"], fm_releasable.RELEASE_DESCRIPTION)
        for rule in ("isolate-off", "task-lint", "repo"):
            _, ask = fm_releasable.releasable_ask_payload({"id": "c.1", "t": "T"}, rule, "waits")
            self.assertEqual(fm_releasable.plain_question_rule(ask["questions"][0]["question"], "c.1"), "")
        self.assertEqual(fm_releasable.plain_question_rule(None, "c.1"), "")


class UxAuditQRegressionTests(unittest.TestCase):
    """Card ux-audit-q: qid <= 40 chars, strict menu-only URL extraction, and state-change latching."""

    def test_ask_qid_strictly_at_most_40_chars_on_long_card_ids(self):
        long_ids = [
            "deploy-firstmate-dashboard-878daef",
            "deploy-firstmate-dashboard-7c8abda",
            "harness-tick-install-fea623c",
            "omp-notify-host-sync-5fc8eb5e",
            "firstmate-dashboard-sync-force-start",
            "fm-isolate-service-deploy-restart-lock",
            "autogrind-vertex-only-block-live-arm",
            "vertex-bookmap-tape-bubbles",
            "a" * 70,
        ]
        seen = set()
        for cid in long_ids:
            q1 = fm_releasable._ask_qid(cid, "svc-release")
            q2 = fm_releasable._ask_qid(cid, "qvps-in-code")
            self.assertLessEqual(len(q1), 40, (cid, q1))
            self.assertLessEqual(len(q2), 40, (cid, q2))
            self.assertNotEqual(q1, q2)
            self.assertNotIn(q1, seen)
            seen.add(q1)

    def test_long_card_id_links_real_menu_url_never_prose_header(self):
        cid = "deploy-firstmate-dashboard-878daef"
        c = {"id": cid, "s": "planned", "t": "Deploy firstmate-dashboard", "risk": "service-deploy"}
        led = {}
        due = [(c, "svc-release", "service deploy waits for the owner's release (autostart)", "")]

        class _Resp:
            def __init__(self, payload):
                self._p = payload
            def read(self):
                return json.dumps(self._p).encode()
            def __enter__(self):
                return self
            def __exit__(self, *a):
                return False

        def fake_open(req, timeout=60):
            body = json.loads(req.data.decode("utf-8"))
            ask_blk = json.loads(body["text"].split("```ask\n", 1)[1].rsplit("\n```", 1)[0])
            qid = ask_blk["questions"][0]["id"]
            return _Resp({
                "url": "https://discord.com/channels/1/2/100",
                "asks": [{"setId": "s1", "questions": [{"id": qid[:40], "url": "https://discord.com/channels/1/2/200"}]}],
            })

        fm_calls = []
        real_run = fm_releasable.subprocess.run
        def fake_run(argv, **kw):
            if argv and argv[0] == "fm":
                fm_calls.append(argv)
                return mock.Mock(returncode=0, stdout="", stderr="")
            return real_run(argv, **kw)

        with tempfile.TemporaryDirectory() as td, mock.patch.object(fm_releasable.subprocess, "run", side_effect=fake_run):
            res = fm_releasable.ask_releasable(due, led, dry_run=False, visual_dir=td, now_ms_fn=lambda: OFF_HOURS_MS, opener=fake_open)
        self.assertEqual(len(res), 1)
        self.assertEqual(fm_calls[0][1:], ["q", cid, "https://discord.com/channels/1/2/200"])
        self.assertEqual(led[cid]["url"], "https://discord.com/channels/1/2/200")

    def test_already_answered_latches_permanently_and_never_sets_waiting_or_prose_q(self):
        """Regression for vertex-bookmap-tape-bubbles 12-min spam loop."""
        cid = "vertex-bookmap-tape-bubbles"
        c = {"id": cid, "s": "planned", "t": "Bookmap chart", "cts": OFF_HOURS_MS}
        led = {}
        due = [(c, "qvps-in-code", "trading engine deploy (RemoteVPS deploy in a code/research card)", "")]
        gates_out = {cid: {"gates": [{"rule": "qvps-in-code", "kind": "risk", "clears": "owner", "reason": "qvps", "matched": "", "eta": None}]}}

        class _Resp:
            def read(self):
                return json.dumps({
                    "url": "https://discord.com/channels/1/2/300",
                    "alreadyAnswered": [{"question": "q", "answer": ["Release: start it"], "url": "https://discord.com/channels/1/2/50"}],
                }).encode()
            def __enter__(self):
                return self
            def __exit__(self, *a):
                return False

        fm_calls = []
        real_run = fm_releasable.subprocess.run
        def fake_run(argv, **kw):
            if argv and argv[0] == "fm":
                fm_calls.append(argv)
                return mock.Mock(returncode=0, stdout="", stderr="")
            return real_run(argv, **kw)

        with tempfile.TemporaryDirectory() as td, mock.patch.object(fm_releasable.subprocess, "run", side_effect=fake_run):
            res = fm_releasable.ask_releasable(due, led, dry_run=False, visual_dir=td, now_ms_fn=lambda: OFF_HOURS_MS, opener=lambda r, timeout=60: _Resp())
        self.assertEqual(res, [])
        self.assertEqual(fm_calls, [])
        self.assertEqual(led[cid].get("alreadyAnsweredMs"), OFF_HOURS_MS)
        self.assertNotIn("askedMs", led[cid])
        self.assertNotIn("url", led[cid])

        c["cts"] = OFF_HOURS_MS + 12 * 60_000
        self.assertEqual(fm_releasable.releasable_menu_due([c], [], [], gates_out, {}, led, OFF_HOURS_MS + 12 * 60_000, service_ok=True), [])
        self.assertEqual(fm_releasable.releasable_menu_due([c], [], [], gates_out, {}, led, OFF_HOURS_MS + 48 * 3600_000, service_ok=True), [])

        gates_new = {cid: {"gates": [{"rule": "repo", "kind": "fix", "clears": "agent", "reason": "no repo", "matched": "", "eta": None}]}}
        due_new = fm_releasable.releasable_menu_due([c], [], [(cid, "no repo")], gates_new, {}, led, OFF_HOURS_MS + 49 * 3600_000, service_ok=True)
        self.assertEqual(len(due_new), 1)
        self.assertEqual(due_new[0][1], "repo")

    def test_still_open_adopted_decided_and_prose_only_never_set_waiting(self):
        class _Resp:
            def __init__(self, payload):
                self._p = payload
            def read(self):
                return json.dumps(self._p).encode()
            def __enter__(self):
                return self
            def __exit__(self, *a):
                return False

        fm_calls = []
        real_run = fm_releasable.subprocess.run
        def fake_run(argv, **kw):
            if argv and argv[0] == "fm":
                fm_calls.append(argv)
                return mock.Mock(returncode=0, stdout="", stderr="")
            return real_run(argv, **kw)

        with tempfile.TemporaryDirectory() as td, mock.patch.object(fm_releasable.subprocess, "run", side_effect=fake_run):
            led1 = {}
            c1 = {"id": "c-so", "s": "planned", "t": "Still open card"}
            r1 = fm_releasable.ask_releasable(
                [(c1, "repo", "no repo", "")], led1, dry_run=False, visual_dir=td, now_ms_fn=lambda: OFF_HOURS_MS,
                opener=lambda r, timeout=60: _Resp({"url": "https://discord.com/channels/1/2/10", "stillOpen": [{"question": "q", "url": "https://discord.com/channels/1/2/20"}]}),
            )
            self.assertEqual(len(r1), 1)
            self.assertEqual(fm_calls[0][1:], ["q", "c-so", "https://discord.com/channels/1/2/20"])

            fm_calls.clear()
            led2 = {}
            c2 = {"id": "c-dec", "s": "planned", "t": "Decided card"}
            r2 = fm_releasable.ask_releasable(
                [(c2, "repo", "no repo", "")], led2, dry_run=False, visual_dir=td, now_ms_fn=lambda: OFF_HOURS_MS,
                opener=lambda r, timeout=60: _Resp({"url": "https://discord.com/channels/1/2/30", "decided": [{"setId": "d1", "id": "q1", "question": "q", "choice": "Start", "kind": "pick", "url": "https://discord.com/channels/1/2/31"}]}),
            )
            self.assertEqual(r2, [])
            self.assertEqual(fm_calls, [])
            self.assertEqual(led2["c-dec"].get("decidedMs"), OFF_HOURS_MS)
            self.assertNotIn("askedMs", led2["c-dec"])

            fm_calls.clear()
            led3 = {}
            c3 = {"id": "c-prose", "s": "planned", "t": "Prose only"}
            r3 = fm_releasable.ask_releasable(
                [(c3, "repo", "no repo", "")], led3, dry_run=False, visual_dir=td, now_ms_fn=lambda: OFF_HOURS_MS,
                opener=lambda r, timeout=60: _Resp({"url": "https://discord.com/channels/1/2/40"}),
            )
            self.assertEqual(r3, [])
            self.assertEqual(fm_calls, [])
            self.assertEqual(led3["c-prose"].get("postFailedMs"), OFF_HOURS_MS)

    def test_skipheal_latched_card_not_resurfaced_by_releasable(self):
        c = {"id": "c-cross", "s": "planned", "t": "Cross latch"}
        gates_out = {"c-cross": {"gates": [{"rule": "qvps-in-code", "kind": "risk", "clears": "owner", "reason": "qvps", "matched": "", "eta": None}]}}
        for sh_entry in ({"alreadyAnsweredMs": OFF_HOURS_MS}, {"decidedMs": OFF_HOURS_MS}):
            led = {}
            due = fm_releasable.releasable_menu_due([c], [], [], gates_out, {}, led, OFF_HOURS_MS + 60_000, skipheal_led={"c-cross": sh_entry}, service_ok=True)
            self.assertEqual(due, [], sh_entry)

    def test_is_entry_latched_covers_cli_postfailed_backoff_and_rule_change(self):
        self.assertTrue(fm_releasable.is_entry_latched({"alreadyAnsweredMs": OFF_HOURS_MS, "answeredRule": "qvps-in-code"}, rule="qvps-in-code"))
        self.assertFalse(fm_releasable.is_entry_latched({"alreadyAnsweredMs": OFF_HOURS_MS, "answeredRule": "qvps-in-code"}, rule="repo"))
        self.assertTrue(fm_releasable.is_entry_latched({"postFailedMs": OFF_HOURS_MS}, now_ms=OFF_HOURS_MS + 60_000, include_failed=True))
        self.assertFalse(fm_releasable.is_entry_latched({"postFailedMs": OFF_HOURS_MS}, now_ms=OFF_HOURS_MS + 7 * 3600_000, include_failed=True))

    def test_ux_audit_c_partial_isolate_off_surfaces_menu_and_transitions_with_partial_from(self):
        c_iso = {
            "id": "gr-simbox-iso",
            "s": "partial",
            "t": "Install simbox on rig",
            "n": "🧾 Receipt blocked (12-11 12:16): Needs host run [waits for host run outside sandbox]",
            "cts": OFF_HOURS_MS + 120_000,
        }
        v = fm_releasable.classify_card(
            c_iso,
            gates=[{"rule": "isolate-off", "kind": "fix", "clears": "owner", "reason": fm_gates.ISOLATE_OFF_TRACE_MSG}],
            now_s=OFF_HOURS_MS / 1000,
        )
        self.assertEqual(v["verdict"], "surface-menu")
        self.assertEqual(v["rule"], "isolate-off")

        # SVG badge uses "Release & Start" for isolate-off.
        svg = fm_releasable.build_releasable_svg(c_iso, "isolate-off", fm_gates.ISOLATE_OFF_TRACE_MSG)
        self.assertIn("Release &amp; Start", svg)
        self.assertIn("Automatic Hold", svg)
        self.assertNotIn("Non-Required Hold", svg)

        # Copy hygiene: no raw CLI/flag jargon or double-negative "non-required guard" in menus or SVGs.
        for name in ("Chief", "FIRSTMATE"):  # a stored reason may hold the old name
            raw_svc_reason = f"service deploy waits: autostart has no host release record ({name}: fm field <id> autostart 1 on the host)"
            svc_txt, _ = fm_releasable.releasable_ask_payload({"id": "c-svc-copy", "t": "Deploy web"}, "svc-release", raw_svc_reason)
            self.assertIn("Release: start it", svc_txt)
            self.assertNotIn("autostart 1", svc_txt)
            self.assertNotIn("`autostart`", svc_txt)
            self.assertNotIn("card field `risk`", svc_txt)
            self.assertNotIn("non-required guard", svc_txt)
            svc_svg = fm_releasable.build_releasable_svg({"id": "c-svc-copy", "t": "Deploy web"}, "svc-release", raw_svc_reason)
            self.assertNotIn("autostart 1", svc_svg)
            self.assertNotIn("fm field", svc_svg)
            self.assertIn("service deploy waits for a verified host release", svc_svg)

        gen_txt, _ = fm_releasable.releasable_ask_payload({"id": "c-gen-copy", "t": "Gen"}, "isolate-off", "held by automatic hold")
        self.assertNotIn("non-required guard", gen_txt)
        self.assertNotIn("non-required hold", gen_txt)
        self.assertIn("May this job go ahead?", gen_txt)
        for wall in ("isolate-off", "host-ro-path", "svc-release", "ingest-release"):
            txt, ask = fm_releasable.releasable_ask_payload(
                {"id": "c-plain", "t": "Install the page"}, wall,
                "needs unsandboxed host run (FIRSTMATE: fm-spawn --isolate off)", "fm-spawn «--isolate off»" if wall in ("isolate-off", "host-ro-path") else "")
            svg = fm_releasable.build_releasable_svg({"id": "c-plain", "t": "Install the page"}, wall, "needs unsandboxed host run (FIRSTMATE: fm-spawn --isolate off)")
            for word in ("sandbox", "isolate", "autogrind", "bwrap", "host release", "eligible"):
                self.assertNotIn(word, txt.lower())
                if word != "autogrind":
                    self.assertNotIn(word, svg.lower())
            self.assertEqual(ask["questions"][0]["options"][0]["label"], "Release: start it")
        why_txt, _ = fm_releasable.releasable_ask_payload(
            {"id": "c-plain", "t": "Install the page"}, "isolate-off", "needs your yes: it touches keys or a sign-in (x)")
        self.assertIn("Why I ask: it touches keys or a sign-in (x)", why_txt)

        repo_txt, _ = fm_releasable.releasable_ask_payload({"id": "c-repo-copy", "t": "Multi"}, "repo", "multiple repos match")
        self.assertNotIn("Repo: none", repo_txt)

        # Latch resets when partial isolate-off card returns with newer cts and no q/action.
        led = {"gr-simbox-iso": {"askedMs": OFF_HOURS_MS, "rule": "isolate-off", "reason": "old"}}
        gates_out = {"gr-simbox-iso": {"gates": [{"rule": "isolate-off", "kind": "fix", "clears": "owner", "reason": fm_gates.ISOLATE_OFF_TRACE_MSG}]}}
        due = fm_releasable.releasable_menu_due([c_iso], [], [], gates_out, {}, led, OFF_HOURS_MS + 180_000)
        self.assertEqual([x[0]["id"] for x in due], ["gr-simbox-iso"])

        # ask_releasable passes --from planned,backlog,partial so partial cards do not fail MOVED.
        class _Resp:
            def __init__(self, body):
                self._b = json.dumps(body).encode("utf-8")
            def read(self):
                return self._b
            def __enter__(self):
                return self
            def __exit__(self, *a):
                return False

        fm_calls = []
        real_run = fm_releasable.subprocess.run
        def fake_run(argv, **kw):
            if argv and argv[0] == "fm":
                fm_calls.append(argv)
                return mock.Mock(returncode=0, stdout="", stderr="")
            return real_run(argv, **kw)

        with tempfile.TemporaryDirectory() as td, mock.patch.object(fm_releasable.subprocess, "run", side_effect=fake_run):
            led2 = {}
            res = fm_releasable.ask_releasable(
                [(c_iso, "isolate-off", fm_gates.ISOLATE_OFF_TRACE_MSG, "")],
                led2,
                dry_run=False,
                visual_dir=td,
                now_ms_fn=lambda: OFF_HOURS_MS,
                opener=lambda r, timeout=60: _Resp({"asks": [{"questions": [{"url": "https://discord.com/channels/1/2/99"}]}]}),
            )
            self.assertEqual(len(res), 1)
            set_call = next(a for a in fm_calls if len(a) > 1 and a[1] == "set")
            self.assertIn("--from", set_call)
            from_val = set_call[set_call.index("--from") + 1]
            self.assertIn("partial", from_val.split(","))


if __name__ == "__main__":
    unittest.main()
