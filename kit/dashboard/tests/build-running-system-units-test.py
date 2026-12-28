#!/usr/bin/env python3
"""Card autoclear-sees-system-units: a card's job that is a system unit, or a user unit outside the dashboard groups, stays live.
A fake `systemctl` answers build-running.py; its rows then go through the real rules of mc-autoclear and mc-audit."""
import importlib.machinery
import importlib.util
import json
import os
import sys
import tempfile
import time
import unittest
from datetime import datetime, timezone

HERE = os.path.dirname(os.path.realpath(__file__))
ROOT = os.path.realpath(os.path.join(HERE, "..", "..", ".."))
TMP = tempfile.TemporaryDirectory()
os.environ.update(MC_HOST_LABEL="rig", MC_PEER_HOST="", MC_SERVICE_GROUPS="Maintenance=^mc-", MC_DIR=TMP.name, MC_EXPECTED_UNITS="")


def load(name, path):
    spec = importlib.util.spec_from_loader(name, importlib.machinery.SourceFileLoader(name, path))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


sys.dont_write_bytecode = True
BR = load("br_units", os.path.join(HERE, "..", "build-running.py"))
AC = load("ac_units", os.path.join(ROOT, "kit", "bin", "mc-autoclear"))
AU = load("au_units", os.path.join(ROOT, "scripts", "mc-audit"))
NOW = time.time()
RUN = {"ActiveState": "active", "SubState": "running", "LoadState": "loaded", "Result": "success", "Type": "simple", "UnitFileState": "transient"}
STOPPED = {"ActiveState": "inactive", "SubState": "dead", "LoadState": "loaded", "Result": "success", "UnitFileState": "disabled"}
FAILED = {**STOPPED, "ActiveState": "failed", "SubState": "failed", "Result": "exit-code"}
GONE = {"ActiveState": "inactive", "SubState": "dead", "LoadState": "not-found", "Result": "success"}
WAIT = {"ActiveState": "active", "SubState": "waiting", "LoadState": "loaded", "UnitFileState": "transient", "NextElapseUSecRealtime": "@1900000000"}


class Systemctl:
    """user / system: {unit: properties}; None = this manager does not answer."""
    def __init__(self, user=None, system=None):
        self.units, self.calls = {"user": user, "system": system}, []

    def __call__(self, cmd, timeout=15):
        self.calls.append(cmd)
        assert cmd[0] == "systemctl", cmd
        units, args = self.units["user" if "--user" in cmd else "system"], [c for c in cmd[1:] if c != "--user"]
        if units is None:
            return 1, ""
        if args[0] == "show":
            names = args[args.index("--") + 1:] if "--" in args else [a for a in args if a.endswith((".service", ".timer"))]
            return 0, "\n\n".join("\n".join(f"{k}={v}" for k, v in {"Id": n, "Description": n, **units.get(n, GONE)}.items()) for n in names)
        if args[0] == "list-units":
            return 0, "\n".join(units)
        return 0, "[]" if args[0] == "list-timers" else ""


def card(job, **kw):
    return {"id": "c1", "t": "Card", "s": "running", "area": "ops", "job": job, "cts": int((NOW - 3600) * 1000), **kw}


def build(items, ctl, prev=None):
    """running.json as main() writes it."""
    with open(os.path.join(TMP.name, "items.json"), "w") as f:
        json.dump({"items": items}, f)
    if os.path.exists(BR.OUT):
        os.remove(BR.OUT)
    if prev:
        with open(BR.OUT, "w") as f:
            json.dump(prev, f)
    BR.run, BR.jobs, BR.collect_heartbeats = ctl, lambda: [], lambda: {}
    BR.main()
    with open(BR.OUT) as f:
        return json.load(f)


def rules(it, run):
    """What mc-autoclear does with the card, by reason."""
    ctx = {"jobs": [], "jobs_ok": True, "item_jobs": run["itemJobs"], "services": run["services"], "file": lambda p: None, "holds": {},
           "l_count": {}, "answer": lambda u: None, "unit": lambda u: "active", "receipt": lambda i: None, "decisions": lambda i: None,
           "boot_id": "B", "boot_age": 9e9, "items": [it], "spawnq": {}, "ci_ledger": {}, "spawned": {}, "run_ms": AC.snapshot_ms(run),
           "orphan_map": {}, "boat_mr_pending": {}, "live_ids": None}
    return [a[2] for a in AC.decide(it, ctx)]


def audit(it, run, now=NOW):
    ctx = {"now": now, "holds": {}, "jobs": [], "item_jobs": {}, "item_units": run["itemUnits"], "services": run["services"],
           "boot_id": "B", "boot_age": 7200.0, "spawnq": {}}
    return AU.jobs_of(it, ctx), {f["id"]: f["kind"] for f in AU.audit([it], ctx)}


class Units(unittest.TestCase):
    def row(self, run, unit="move.service"):
        rows = [r for r in run["services"] if r["unit"] == unit]
        self.assertLessEqual(len(rows), 1, rows)
        return rows[0] if rows else None

    def test_active_system_unit_keeps_the_job(self):
        for tag in ("move.service", "rig:move.service", ["move.service"]):
            it = card(tag)
            run = build([it], Systemctl({}, {"move.service": RUN}))
            r = self.row(run)
            self.assertEqual((r["state"], r["logs"], r["type"]), ("running", "journalctl -u move", "simple"))
            self.assertEqual(run["itemUnits"], {"c1": ["rig:move.service"]})
            self.assertEqual(rules(it, run), [])
            self.assertTrue(audit(it, run)[0]["live"])

    def test_both_managers_inactive_is_ended(self):
        for state in (GONE, STOPPED, FAILED, {**RUN, "SubState": "exited"}):
            it = card("move.service")
            run = build([it], Systemctl({"move.service": state}, {"move.service": state}))
            self.assertIsNone(self.row(run))
            self.assertIn("R5 job gone", rules(it, run))
            self.assertFalse(audit(it, run)[0]["live"])

    def test_live_user_unit_outside_the_groups(self):
        it = card("move.service")
        run = build([it], Systemctl({"move.service": RUN}, {"move.service": FAILED}))
        self.assertEqual((self.row(run)["state"], self.row(run)["logs"]), ("running", "journalctl --user -u move"))
        self.assertEqual(rules(it, run), [])

    def test_system_unit_replaces_a_dead_user_unit_only(self):
        it = card("mc-move.service")
        run = build([it], Systemctl({"mc-move.service": FAILED}, {"mc-move.service": RUN}))
        self.assertEqual(self.row(run, "mc-move.service")["logs"], "journalctl -u mc-move")
        ctl = Systemctl({"mc-move.service": RUN}, {"mc-move.service": RUN})
        run = build([it], ctl)
        self.assertEqual(self.row(run, "mc-move.service")["logs"], "journalctl --user -u mc-move")
        self.assertFalse([c for c in ctl.calls if "--user" not in c], "a live user unit asks nothing of the system manager")
        run = build([it], Systemctl({"mc-move.service": FAILED}, {}))
        self.assertEqual(self.row(run, "mc-move.service")["state"], "failed", "the user row stays when the system has no live unit")

    def test_timer(self):
        for tag in ("move.timer", "move.service"):
            it = card(tag, s="partial")
            run = build([it], Systemctl({}, {"move.timer": WAIT}))
            r = self.row(run)
            self.assertEqual((r["state"], r["timer"], r["next"][:4]), ("waiting", "move.timer", "2030"))
            self.assertEqual(rules(it, run), [])
            self.assertTrue(audit(it, run)[0]["timer"])
        run = build([card("move.timer")], Systemctl({}, {"move.timer": {**WAIT, "SubState": "running"}}))
        self.assertEqual(self.row(run)["state"], "running", "the timer runs a unit with another name")

    def test_elapsed_timer_is_ended(self):
        it = card("move.timer")
        run = build([it], Systemctl({}, {"move.timer": {**WAIT, "SubState": "elapsed"}}))
        self.assertIsNone(self.row(run))
        self.assertIn("R5 job gone", rules(it, run))

    def test_unit_that_starts_or_stops_is_live(self):
        it = card(r"mo\x2dve.service")
        for a, sub in (("activating", "auto-restart"), ("activating", "condition"), ("deactivating", "stop-post"), ("reloading", "reload"), ("active", "running")):
            run = build([it], Systemctl({}, {r"mo\x2dve.service": {**RUN, "ActiveState": a, "SubState": sub, "Result": "exit-code"}}))
            self.assertEqual(self.row(run, r"mo\x2dve.service")["state"], "running", sub)
            self.assertEqual(rules(it, run), [])

    def test_group_user_unit_keeps_the_state_of_the_normal_list(self):
        loop = {"mc-move.service": {**RUN, "ActiveState": "activating", "SubState": "auto-restart", "Result": "exit-code"}}
        run = build([card("mc-move.service")], Systemctl(loop, {}))
        self.assertEqual(self.row(run, "mc-move.service")["state"], "failed")
        class NoLookup(Systemctl):  # the normal list answers, the lookup of the named units does not
            def __call__(self, cmd, timeout=15):
                return (1, "") if "--" in cmd else super().__call__(cmd, timeout)
        prev = {"generated": BR.now_iso(), "services": [{"host": "rig", "unit": "mc-move.service", "state": "running", "group": "Maintenance"}]}
        run = build([card("mc-move.service")], NoLookup(loop, {}), prev=prev)
        self.assertEqual(self.row(run, "mc-move.service")["state"], "failed")

    def test_waiting_timer_does_not_hide_a_failed_group_row(self):
        units = {"mc-move.service": FAILED, "mc-move.timer": {**WAIT, "Triggers": "mc-move.service"}}
        for system in ({}, {"mc-move.timer": WAIT}):
            run = build([card("mc-move.timer")], Systemctl(units, system))
            self.assertEqual(self.row(run, "mc-move.service")["state"], "failed")
        run = build([card("mc-move.timer")], Systemctl(units, {"mc-move.service": RUN}))
        self.assertEqual(self.row(run, "mc-move.service")["state"], "running")

    def test_damaged_files_do_not_stop_the_build(self):
        it, silent = card("move.service"), Systemctl({}, None)
        for prev in ([1], {"services": 5}, {"services": [5, None]}, {"services": [{"host": "rig", "unit": "move.service", "state": "running", "scope": "system", "seen": 5}]}):
            self.assertEqual(build([it], silent, prev=prev)["services"], [], prev)
        for bad in ({"scope": []}, {"since": "zz", "group": None}, {"group": 7, "desc": []}, {"items": "c1"}, {"state": []}):
            row = {"host": "rig", "unit": "move.service", "state": "running", "scope": "system", **bad}
            build([it], silent, prev={"generated": BR.now_iso(), "services": [{**row, "state": "waiting"}, row]})
        for items in (5, True, None, {}):
            self.assertEqual(build(items, silent)["services"], [], items)

    def test_only_tagged_units_of_unfinished_cards(self):
        ctl = Systemctl({}, {"move.service": RUN, "sshd.service": RUN})
        for it in (card("move.service", s="done"), card("wB:p1"), card(None), card("x@.service"), card("-H.service"), card("a b.service"), card("é.service")):
            run = build([it], ctl)
            self.assertEqual(run["services"], [], it)
        self.assertFalse([c for c in ctl.calls if "--user" not in c], "no query for these cards")

    def test_no_answer_keeps_the_last_row_for_a_while(self):
        it = card("move.service")
        first = build([it], Systemctl({}, {"move.service": RUN}))
        for ctl in (Systemctl({}, None), Systemctl(None, None)):
            run = build([it], ctl, prev=first)
            self.assertEqual(self.row(run)["seen"], self.row(first)["seen"])
            self.assertEqual(rules(it, run), [])
        self.assertIsNone(self.row(build([it], Systemctl({}, {}), prev=first)), "an answer that says ended is believed")
        ungrouped = {"generated": BR.now_iso(), "services": [{"host": "rig", "unit": "move.service", "state": "running", "scope": "user"}]}
        self.assertEqual(self.row(build([it], Systemctl(None, {}), prev=ungrouped))["state"], "running")
        user = {**first, "services": [{k: v for k, v in {**first["services"][0], "unit": "mc-move.service"}.items() if k not in ("scope", "seen")}]}
        run = build([card("mc-move.service")], Systemctl({"mc-move.service": FAILED}, None), prev=user)
        self.assertEqual(self.row(run, "mc-move.service")["state"], "failed", "a new answer of the user manager beats its last row")
        first["services"][0]["seen"] = datetime.fromtimestamp(NOW - 700, timezone.utc).isoformat()
        self.assertIsNone(self.row(build([it], Systemctl(None, None), prev=first)), "too old")
        self.assertIsNone(self.row(build([it], Systemctl({}, None))), "no last row")

    def test_card_that_changed_during_the_build_is_not_judged(self):
        it = card("late.service")
        def slow(cmd, timeout=15):
            it["cts"] = int(time.time() * 1000) + 1
            return ctl(cmd, timeout)
        ctl = Systemctl({}, {})
        old = BR.now_iso
        BR.now_iso = lambda: datetime.now(timezone.utc).isoformat()
        try:
            run = build([card("other.service")], slow)
        finally:
            BR.now_iso = old
        self.assertLess(run["jobsAt"], run["generated"])
        self.assertEqual(rules(it, run), [])

    def test_audit_f3_keeps_one_time_jobs(self):
        late = NOW + 7 * 3600
        for props, kind in (({}, None), ({"UnitFileState": "static", "Type": "oneshot", "ActiveState": "activating", "SubState": "start"}, None),
                            ({"UnitFileState": "enabled"}, "daemon-job")):
            it = card("move.service")
            run = build([it], Systemctl({}, {"move.service": {**RUN, **props}}))
            self.assertEqual(audit(it, run, late)[1].get("c1"), kind, props)

    def test_real_unit_asks_both_managers(self):
        def ask(user, system):
            seen = []
            def fake(cmd, **kw):
                seen.append(cmd)
                st = user if "--user" in cmd else system
                if st is None:
                    raise OSError("no bus")
                return type("R", (), {"stdout": st + "\n"})()
            old, AC.subprocess.run = AC.subprocess.run, fake
            try:
                return AC.real_unit("x.service"), len(seen)
            finally:
                AC.subprocess.run = old
        self.assertEqual(ask("active", "failed"), ("active", 1))
        self.assertEqual(ask("inactive", "active"), ("active", 2))
        self.assertEqual(ask("failed", "active"), ("active", 2))
        self.assertEqual(ask("failed", "inactive"), ("failed", 2))
        self.assertEqual(ask("inactive", "failed"), ("failed", 2))
        self.assertEqual(ask("inactive", "inactive"), ("inactive", 2))
        self.assertEqual(ask(None, "active"), ("active", 2))
        self.assertEqual(ask(None, "inactive"), ("unknown", 2))


if __name__ == "__main__":
    unittest.main()
