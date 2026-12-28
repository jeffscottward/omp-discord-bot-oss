#!/usr/bin/env python3
"""Focused regression & fail-closed suite for card gate-fp-service-deploy-redesign (Rule 1 + structured headers).

Verifies:
1. Bare `arm record(s)` noun compound clears on horizontal whitespace only across Vertex, non-Vertex, and undeclared cards.
2. Cross-line `Arm\nRecord`, hyphenated/underscored compounds (`arm record-keeping`, `arm record_id`), inflected/prefixed
   forms (`arms`, `armed`, `arming`, `re-arm`, `unarm`, `disarm`), and undeclared title+note splits stay fail-closed.
3. Structured `<!-- mc:limits v1 -->` canonical blocks and `Deploy: none` headers work without prose regex carve-outs,
   while tampered limits blocks and real engine deploys still hold fail-closed.
4. Linear-time (no ReDoS) bounds on 120k-char adversarial inputs across all updated arm regexes.
"""
import datetime
import importlib.machinery
import importlib.util
import pathlib
import sys
import time
import unittest
import zoneinfo

ROOT = pathlib.Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scripts"))

_loader = importlib.machinery.SourceFileLoader("mc_autogrind", str(ROOT / "scripts" / "mc-autogrind"))
_spec = importlib.util.spec_from_loader("mc_autogrind", _loader)
mca = importlib.util.module_from_spec(_spec)
_loader.exec_module(mca)

SAT = datetime.datetime(2026, 11, 28, 12, 0, tzinfo=zoneinfo.ZoneInfo("America/New_York"))
BASE_TASK = "Flow: short\n## Acceptance check\n- Tests pass.\n"


def _skip(card, task_text, *, stack="vertex"):
    ctx = {
        "byId": {},
        "holds": set(),
        "cfg": {},
        "stack": stack,
        "taskText": task_text,
        "now": 1_796_140_800_000,
        "today": datetime.date(2026, 12, 1),
        "nowDt": SAT,
        "riskOnly": True,
    }
    return mca.skip_reason(card, ctx)


class TestRule1ArmRecord(unittest.TestCase):
    def test_signed_arm_record_and_plural_clear(self):
        c_vertex = {
            "id": "vertex-arm-record-signing",
            "s": "planned",
            "risk": "code",
            "t": "Vertex exec node: signed arm record with a 7-day lifetime",
        }
        self.assertIsNone(_skip(c_vertex, BASE_TASK + "Validate signed arm record expiry and audit arm records.\n"))

        c_non_vertex = {
            "id": "infra-arm-records",
            "s": "planned",
            "risk": "code",
            "t": "Audit signed arm records in storage",
        }
        self.assertIsNone(_skip(c_non_vertex, BASE_TASK + "Read arm record metadata.\n", stack="infra"))

        c_undec = {
            "id": "undec-arm-record",
            "s": "planned",
            "t": "Inspect arm records",
            "n": "Verify signed arm record schema",
        }
        self.assertIsNone(_skip(c_undec, BASE_TASK + "Check arm record fields.\n", stack="infra"))
        self.assertIsNone(_skip(c_undec, BASE_TASK + "Check arm record fields.\n", stack="vertex"))

    def test_cross_line_benchmark_control_robot_holds(self):
        c_v = {"id": "v-bench", "s": "planned", "risk": "code", "t": "Vertex work"}
        for body in (
            "Run benchmark\nArm the strategy.",
            "Fix control\nArm the strategy.",
            "Check robot\nArm the strategy.",
            "Run benchmark\nRe-arm the strategy.",
            "Fix control\nDisarm the strategy.",
        ):
            with self.subTest(body=body):
                self.assertEqual(_skip(c_v, BASE_TASK + body + "\n", stack="vertex"), "trading orders/arming")

    def test_real_arm_newline_hyphen_and_inflected_hold(self):
        cases = (
            "Arm the engine before open.",
            "Re-arm trading on Monday.",
            "Unarm the live strategy.",
            "Disarm the strategy.",
            "Arm\nRecord the fill ID.",
            "Arm\r\nRecord the fill ID.",
            "Arm\t\nRecord the fill ID.",
            "Arm record-keeping mode on SPY.",
            "Arm record_id for live orders.",
            "Arm record.foo now.",
            "Arms record the event.",
            "Armed record check.",
            "Arming record workflow.",
            "Re-arm record flow.",
            "Disarm record flow.",
        )
        for stack in ("vertex", "infra"):
            for body in cases:
                with self.subTest(stack=stack, body=body):
                    c = {"id": "arm-keep", "s": "planned", "risk": "code", "t": "Work item"}
                    self.assertEqual(_skip(c, BASE_TASK + body + "\n", stack=stack), "trading orders/arming")

    def test_undeclared_title_note_newline_join_holds(self):
        for card in (
            {"id": "u1", "s": "planned", "t": "Arm", "n": "Record the fill ID"},
            {"id": "u2", "s": "planned", "t": "Check and arm", "n": "Record the result"},
        ):
            for stack in ("vertex", "infra"):
                with self.subTest(card=card["id"], stack=stack):
                    self.assertEqual(_skip(card, "", stack=stack), "trading orders/arming")


class TestStructuredHeadersAndCanonicalLimits(unittest.TestCase):
    def test_canonical_limits_block_clears_and_tampered_holds(self):
        c = {"id": "canon-limits", "s": "planned", "risk": "code", "t": "UI polish"}
        canon = f"{BASE_TASK}{mca.LIMITS_OPEN}\n{mca.LIMITS_TEXT}\n{mca.LIMITS_CLOSE}\n"
        self.assertIsNone(_skip(c, canon))

        tampered = f"{BASE_TASK}{mca.LIMITS_OPEN}\n{mca.LIMITS_TEXT} Also arm the engine.\n{mca.LIMITS_CLOSE}\n"
        self.assertEqual(_skip(c, tampered), "trading orders/arming")

    def test_deploy_none_header_does_not_hide_real_engine_deploy(self):
        c = {"id": "deploy-hdr", "s": "planned", "risk": "code", "t": "Docs update"}
        safe = BASE_TASK + "Deploy: none\nUpdate docs describing the RemoteVPS status endpoint.\n"
        self.assertIsNone(_skip(c, safe))

        unsafe = BASE_TASK + "Deploy: none\nRestart the exec-node service after editing.\n"
        self.assertEqual(_skip(c, unsafe), "trading engine deploy")


class TestRule1LinearTime(unittest.TestCase):
    def test_120k_char_linear_time(self):
        # "arm records" never matches, so each regex must scan all 120k characters.
        payload = "arm records " * 10000
        for name, rx in (
            ("ARM_ANY", mca.ARM_ANY),
            ("_ARM_RAW_NON_VERTEX", mca._ARM_RAW_NON_VERTEX),
            ("NON_VERTEX_TRADING_CTX", mca.NON_VERTEX_TRADING_CTX),
            ("TRADING_ORDERS", mca.TRADING_ORDERS),
        ):
            with self.subTest(regex=name):
                t0 = time.process_time()
                self.assertIsNone(rx.search(payload))
                self.assertLess(time.process_time() - t0, 0.2)  # CPU time: the CI host is loaded


if __name__ == "__main__":
    unittest.main()
