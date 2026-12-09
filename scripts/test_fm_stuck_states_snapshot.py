#!/usr/bin/env python3
"""Regression test (card fm-stuck-states-forensic, owner p0 2026-11-19): fm-autogrind's skip rules on a snapshot of the
real cards from the 2026-11-19 forensic inventory (test/fixtures/stuck-states-snapshot.json, card + task file text, with
the reviewed risk backfill applied).

- expect "start": one of the 16 false positive skips of 2026-11-19. It must not be skipped by a RISK, KB or TIME TEXT rule
  (other gates such as "service deploy waits for the owner's release" are fine: they are real and named).
- expect "risk-skip": a real gate (orders, arming, secrets, engine deploy, prod migration, Crown, owner-manual). It must
  still be skipped by such a rule.

Run: python3 scripts/test_fm_stuck_states_snapshot.py"""
import datetime
import importlib.machinery
import importlib.util
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
loader = importlib.machinery.SourceFileLoader("fm_autogrind", os.path.join(HERE, "fm-autogrind"))
spec = importlib.util.spec_from_loader("fm_autogrind", loader)
AG = importlib.util.module_from_spec(spec)
loader.exec_module(AG)

RISK = ("trading orders/arming", "trading engine deploy", "needs secrets/sign-in", "Crown (disabled)",
        "destructive/irreversible work", "KB builds", "time gate in the card", "trading stack", "owner-manual")
snap = json.load(open(os.path.join(HERE, "..", "test", "fixtures", "stuck-states-snapshot.json"), encoding="utf-8"))
# Monday 2026-11-16 17:00 America/New_York: inside the RemoteVPS service deploy window.
evening = datetime.datetime(2026, 11, 16, 22, 0, tzinfo=datetime.timezone.utc)
now_ms = int(evening.timestamp() * 1000)
by_id = {e["card"]["id"]: e["card"] for e in snap["cards"]}
base = {"byId": by_id, "holds": {}, "cfg": {"maxTries": 2}, "now": now_ms, "recent": {}, "freeze": None, "queued": set(),
        "tries": {}, "nowDt": evening, "today": evening.date()}
fails = []
for e in snap["cards"]:
    c = e["card"]
    why = AG.skip_reason(c, {**base, "stack": c.get("stack") or "", "taskText": e["task"]})
    risky = bool(why) and why.startswith(RISK)
    if e["expect"] == "start" and risky:
        fails.append(f"{c['id']}: false positive skip: {why}")
    if e["expect"] == "risk-skip" and not risky:
        fails.append(f"{c['id']}: real gate not skipped by a risk rule (got {why!r})")
    print(f"{e['expect']:9} {c['id'][:44]:44} -> {why}")
if fails:
    print("\n".join(["FAIL " + f for f in fails]))
    sys.exit(1)
print(f"stuck-states snapshot: all {len(snap['cards'])} cards as expected")
