#!/usr/bin/env python3
"""Unit tests for splitting unblock/start.html into Ready to start vs Force start (card fm-start-split-force-start)."""
import datetime
import importlib.machinery
import importlib.util
import json
import pathlib
import sys
import tempfile
import unittest

SCRIPTS_DIR = pathlib.Path(__file__).resolve().parent
if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))

import fm_gates  # noqa: E402


def _load_fm_unblock():
    path = SCRIPTS_DIR / "fm-unblock"
    loader = importlib.machinery.SourceFileLoader("fm_unblock_force_test_mod", str(path))
    spec = importlib.util.spec_from_loader("fm_unblock_force_test_mod", loader)
    mod = importlib.util.module_from_spec(spec)
    loader.exec_module(mod)
    return mod


UB = _load_fm_unblock()
KINDS = fm_gates.load_gate_kinds()


def _g(rid, reason="gate reason", eta=None):
    kind, clears = fm_gates.gate_kind(rid, KINDS)
    return {"rule": rid, "kind": kind, "clears": clears, "reason": reason, "matched": "", "eta": eta}


def _trace(cid, **overrides):
    base = {
        "id": cid,
        "title": f"Card {cid}",
        "s": "partial",
        "stack": "vertex",
        "verdict": "owner",
        "eta": None,
        "gates": [],
        "wall": None,
        "waitsFor": [],
        "blocks": [],
        "chain": [],
        "start": False,
        "startRefused": None,
        "approve": None,
        "armed": False,
        "armedInfo": None,
        "armable": None,
        "autogrindOff": False,
        "q": "",
        "src": "",
        "pri": "p2",
        "prio": 2,
        "created": 10,
        "hash": "0123456789abcdef",
    }
    base.update(overrides)
    return base


class TestStartSplitForceStart(unittest.TestCase):
    def test_ungated_card_appears_only_in_ready_to_start(self):
        t = _trace("ready-1", s="partial", gates=[], waitsFor=[], verdict="owner")
        self.assertTrue(UB.startable(t))
        self.assertFalse(UB.force_startable(t))

        # Autogrind runtime capacity throttle (slot/budget/lane) is not a card gate
        cap_t = _trace("ready-cap", s="partial", gates=[_g("slot", "no free job slot in the vertex stack")], verdict="owner")
        self.assertTrue(UB.startable(cap_t))
        self.assertFalse(UB.force_startable(cap_t))

    def test_calendar_gated_cards_filtered_out_of_ready_into_force_start(self):
        until_partial = _trace(
            "cal-partial",
            s="partial",
            gates=[
                _g("until", "waits until 2026-12-09T16:00:00-05:00", "2026-12-09T16:00:00-05:00"),
                _g("date-text", "waits until 2026-12-09T16:00:00-05:00 (date in the card)", "2026-12-09T16:00:00-05:00"),
            ],
            verdict="owner",
        )
        until_planned = _trace(
            "cal-planned",
            s="planned",
            gates=[_g("until", "waits until 2026-12-09T22:00:00Z", "2026-12-09T22:00:00Z")],
            verdict="starts",
        )
        trading_days = _trace(
            "cal-td",
            s="partial",
            gates=[
                _g("until", "waits until 2026-12-09T22:00:00Z", "2026-12-09T22:00:00Z"),
                _g("job", "already has a job (fm-gate-cal-td.timer)"),
                _g("unit-trading-days", "waits for 10 trading days of data"),
            ],
            verdict="owner",
        )
        for t in (until_partial, until_planned, trading_days):
            self.assertFalse(UB.startable(t), f"{t['id']} must not be in Ready to start")
            self.assertTrue(UB.force_startable(t), f"{t['id']} must be in Force start")

        # Duplicate prefix reason from date-text is collapsed cleanly
        self.assertEqual(UB._force_reason(until_partial), "waits until 2026-12-09T16:00:00-05:00")

    def test_dependency_blocked_cards_filtered_out_of_ready_into_force_start(self):
        dep_gate = _trace(
            "dep-1",
            s="blocked",
            gates=[_g("blocked-by", "blocked by vertex-leveraged-etf-gate-v2-session-review")],
            waitsFor=["vertex-leveraged-etf-gate-v2-session-review"],
            verdict="owner",
        )
        dep_planned = _trace(
            "dep-2",
            s="planned",
            gates=[_g("blocked-by", "blocked by parent-card")],
            waitsFor=["parent-card"],
            verdict="starts",
        )
        dep_waits_only = _trace(
            "dep-3",
            s="partial",
            gates=[],
            waitsFor=["upstream-card"],
            verdict="owner",
        )
        for t in (dep_gate, dep_planned, dep_waits_only):
            self.assertFalse(UB.startable(t), f"{t['id']} must not be in Ready to start")
            self.assertTrue(UB.force_startable(t), f"{t['id']} must be in Force start")
        self.assertIn("upstream-card", UB._force_reason(dep_waits_only))

    def test_owner_and_risk_gated_cards_filtered_out_of_ready(self):
        # Owner / soft risk-conflict / park-gate holds move to Force start
        for rid, reason in (
            ("owner-question", "open owner question"),
            ("owner-action", "owner step: review"),
            ("paused", "paused/stopped by owner"),
            ("pause-gate", "paused (vertex-ui-pause)"),
            ("park-gate", "parked pending owner review"),
            ("risk-conflict", "card risk conflicts with task file"),
        ):
            t = _trace(f"hold-{rid}", s="planned", gates=[_g(rid, reason)], verdict="owner")
            self.assertFalse(UB.startable(t), f"{rid} must be filtered out of Ready to start")
            self.assertTrue(UB.force_startable(t), f"{rid} must appear in Force start")

        # Hard unsafe risk gates, startRefused, armed, and running are excluded from BOTH tables
        for label, t in (
            ("arming", _trace("hard-arm", gates=[_g("arming", "trading orders/arming")])),
            ("secrets", _trace("hard-sec", gates=[_g("secrets", "needs secrets/sign-in not on the rig")])),
            ("unknown", _trace("hard-unk", gates=[{"rule": "unknown", "kind": "owner", "clears": "owner", "reason": "unknown"}])),
            ("refused", _trace("refused-1", startRefused="🔐 Release first: unreleased")),
            ("armed", _trace("armed-1", armed=True)),
            ("running", _trace("run-1", s="running", verdict="running")),
        ):
            self.assertFalse(UB.startable(t), f"{label} must not be Ready")
            self.assertFalse(UB.force_startable(t), f"{label} must not be Force start")

    def test_autogrind_off_surfaces_ungated_planned_and_backlog_in_ready_to_start(self):
        now = int(datetime.datetime(2026, 12, 6, 12, 0, tzinfo=datetime.timezone.utc).timestamp() * 1000)
        cards = [
            {"id": "p-ungated", "s": "planned", "t": "Planned ungated card"},
            {"id": "b-ungated", "s": "backlog", "t": "Backlog ungated card"},
            {"id": "p-until", "s": "planned", "t": "Planned future card", "until": "2099-12-09T16:00:00Z"},
        ]
        base_inp = {
            "cards": cards,
            "byId": {c["id"]: c for c in cards},
            "receipts": {},
            "gates": {"updatedMs": now, "cards": {}},
            "units": [],
            "kinds": KINDS,
            "now": now,
            "itemsMtime": now,
        }
        # Autogrind ON: ungated planned/backlog wait for autogrind (verdict starts), while until goes to Force start
        tr_on = UB.build_traces({**base_inp, "autogrindOff": False})
        self.assertEqual([t["id"] for t in UB.start_list(tr_on)], [])
        self.assertEqual([t["id"] for t in UB.force_start_list(tr_on)], ["p-until"])

        # Autogrind OFF: ungated planned + backlog appear in Ready to start; until stays in Force start
        tr_off = UB.build_traces({**base_inp, "autogrindOff": True})
        self.assertEqual([t["id"] for t in UB.start_list(tr_off)], ["b-ungated", "p-ungated"])
        self.assertEqual([t["id"] for t in UB.force_start_list(tr_off)], ["p-until"])

    def test_render_start_and_write_pages_split_tables_and_index_json(self):
        traces = {
            "ready-a": _trace("ready-a", prio=1, created=5),
            "cal-b": _trace(
                "cal-b",
                prio=1,
                created=2,
                gates=[_g("until", "waits until 2026-12-09T16:00:00-05:00", "2026-12-09T16:00:00-05:00")],
            ),
            "dep-c": _trace(
                "dep-c",
                s="blocked",
                prio=2,
                created=3,
                gates=[_g("blocked-by", "blocked by cal-b")],
                waitsFor=["cal-b"],
            ),
        }
        html_out = UB.render_start(traces, "https://dash.example/firstmate/")
        ready_tbl = html_out.split("<table id=ready-start-table>")[1].split("</table>")[0]
        force_tbl = html_out.split("<table id=force-start-table>")[1].split("</table>")[0]

        self.assertIn("<h1>▶️ Ready to start (1)</h1>", html_out)
        self.assertIn("<h2 id=force-start>⚠️ Force start (2)</h2>", html_out)
        self.assertIn('data-card="ready-a"', ready_tbl)
        self.assertNotIn('data-card="cal-b"', ready_tbl)
        self.assertNotIn('data-card="dep-c"', ready_tbl)
        self.assertIn('data-card="cal-b"', force_tbl)
        self.assertIn("waits until 2026-12-09T16:00:00-05:00", force_tbl)
        self.assertIn('data-card="dep-c"', force_tbl)
        self.assertIn("blocked by cal-b", force_tbl)
        self.assertNotIn('data-card="ready-a"', force_tbl)

        # write_pages outputs separate startable and forceStartable arrays in index.json and both links in index.html
        old_out = UB.OUT_DIR
        try:
            with tempfile.TemporaryDirectory() as d:
                UB.OUT_DIR = d
                inp = {"now": 1000, "gates": {"updatedMs": 1000}, "byId": {}}
                idx = UB.write_pages(traces, inp, "https://dash.example/firstmate/")
                self.assertEqual(idx["startable"], ["ready-a"])
                self.assertEqual(idx["forceStartable"], ["cal-b", "dep-c"])
                saved = json.loads((pathlib.Path(d) / "index.json").read_text(encoding="utf-8"))
                self.assertEqual(saved["startable"], ["ready-a"])
                self.assertEqual(saved["forceStartable"], ["cal-b", "dep-c"])
                index_html = (pathlib.Path(d) / "index.html").read_text(encoding="utf-8")
                self.assertIn("▶️ Ready to start (1)", index_html)
                self.assertIn('href="start.html#force-start">⚠️ Force start (2)', index_html)
        finally:
            UB.OUT_DIR = old_out


if __name__ == "__main__":
    unittest.main()
