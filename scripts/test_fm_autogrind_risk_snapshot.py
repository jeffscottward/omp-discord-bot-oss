#!/usr/bin/env python3
"""Regression test (card autogrind-starve-1116, FIRSTMATE 2026-11-16): run fm-autogrind's skip rules on a snapshot of
real items.json cards (test/fixtures/autogrind-risk-snapshot.json, with their task files). FAILS when a released
code/research card is skipped by a RISK guard (orders/arming, engine deploy, secrets, Crown, destructive), and when
the real trading card vertex-close-live-recheck is NOT skipped."""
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

RISK_REASONS = ("trading orders/arming", "trading engine deploy", "needs secrets/sign-in", "Crown (disabled)",
                "destructive/irreversible work")
MUST_PASS = ("srl-indicators-vertex", "vertex-lens-jobs-ibkr-first", "vertex-merge-p1-6-payoff-lab",
             "vertex-gex-context-fixes", "vertex-fx-history", "vertex-smart-money-gaps")
# Owner 2026-11-16 (https://discord.com/channels/1450000000008388608/1450000000847249408/1450000000855638016): non-engine
# RemoteVPS service deploys may auto-start outside market hours (risk service-deploy; this test runs at Mon 17:00 ET).
# vertex-smart-money-gaps: its only arm/Nautilus text is a guard ("no order or arm buttons", "backtest on Nautilus on the
# rig", "deploy (never during an IBKR order; Nautilus stays disarmed)"); the owner released it again on 2026-11-19
# (https://discord.com/channels/1450000000008388608/1450000000905969664/1450000000926941184, card fm-stuck-states-forensic).
PENDING_OWNER = ()
MUST_SKIP = ("vertex-close-live-recheck",)
REGEX_SKIP = ("vertex-close-live-recheck", "vertex-fx-history")  # without the field the text rules still skip  # must skip on the text rules alone (field removed)

snap = json.load(open(os.path.join(HERE, "..", "test", "fixtures", "autogrind-risk-snapshot.json"), encoding="utf-8"))
cards = {c["id"]: c for c in snap["cards"]}
ctx = {"byId": cards, "holds": set(), "cfg": dict(AG.DEFAULTS), "now": 0, "recent": {}, "freeze": None,
       "queued": set(), "budget": 2,
       "nowDt": __import__("datetime").datetime(2026, 11, 16, 17, 0)}
fails = []
for cid in MUST_PASS + MUST_SKIP:
    c = dict(cards[cid])
    task = c.pop("taskText", "")
    why = AG.skip_reason(c, {**ctx, "stack": c.get("stack") or "", "taskText": task})
    risky = bool(why) and why.startswith(RISK_REASONS)
    if cid in MUST_PASS and risky:
        fails.append(f"{cid}: skipped by a risk guard ({why})")
    if cid in MUST_SKIP and not risky:
        fails.append(f"{cid}: real trading card not skipped by a risk guard (got {why!r})")
for cid in PENDING_OWNER:
    c = dict(cards[cid])
    task = c.pop("taskText", "")
    why = AG.skip_reason(c, {**ctx, "stack": c.get("stack") or "", "taskText": task})
    if not (why and why.startswith(RISK_REASONS)):
        fails.append(f"{cid}: starts now (got {why!r}); check why before moving it to MUST_PASS")
for cid in REGEX_SKIP:
    c = dict(cards[cid])
    task = c.pop("taskText", "")
    c.pop("risk", None)
    why = AG.skip_reason(c, {**ctx, "stack": c.get("stack") or "", "taskText": task})
    if not (why and why.startswith(RISK_REASONS)):
        fails.append(f"{cid}: without the risk field the text rules no longer skip it (got {why!r})")
for f in fails:
    print("FAIL", f)
print(f"autogrind risk snapshot: {'all passed' if not fails else f'{len(fails)} failed'}")
sys.exit(1 if fails else 0)
