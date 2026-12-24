#!/usr/bin/env python3
"""Card autoclear-errand-no-gate-menu: fm-autoclear R20 posts no owner-gate menu for an owner errand (owner-manual
or macos-manual tag). The errand's own step goes to Needs you instead; other cards keep the gate menu. `fm add --tag`
writes the tags with the card, and R20 waits 2 min on a new card, so a tag set by a second fm call is seen."""
import importlib.machinery
import importlib.util
import json
import os
import subprocess
import sys
import tempfile
import time

HERE = os.path.dirname(os.path.realpath(__file__))
KIT = os.path.join(HERE, "..", "kit", "bin")
FM = os.path.join(KIT, "fm")
NOTE = "Needs owner action: ask John how long payment records are kept."
Q = "https://discord.com/channels/1/2/3"
d = tempfile.mkdtemp(prefix="fm-errand-")
ITEMS = os.path.join(d, "items.json")
for k in [k for k in os.environ if k.startswith(("FM_", "OMP_GATE_RUN", "HERDR_PANE_ID"))]:
    del os.environ[k]
os.environ.update({"HOME": d, "FM_ITEMS": ITEMS, "FM_DIR": d, "FM_SPAWN_STATE": d, "FM_STATE_DIR": d, "FM_NO_HERDR": "1"})
sys.path.insert(0, KIT)
import fm_steps  # noqa: E402

loader = importlib.machinery.SourceFileLoader("autoclear", os.path.join(KIT, "fm-autoclear"))
mod = importlib.util.module_from_spec(importlib.util.spec_from_loader("autoclear", loader))
loader.exec_module(mod)
fails = []


def check(cond, what):
    print(("ok   " if cond else "FAIL ") + what)
    if not cond:
        fails.append(what)


def fm(*args, **env):
    return subprocess.run([sys.executable, FM, *args], env={**os.environ, **env}, capture_output=True, text=True, timeout=60)


def card(cid):
    return next((i for i in json.load(open(ITEMS))["items"] if i.get("id") == cid), None)


def decide(it, now=None):
    return mod.decide(it, {"jobs": [], "jobs_ok": False, "item_jobs": {}, "services": [], "file": lambda _: False,
                           "holds": set(), "l_count": {}, "answer": lambda _: None, "unit": lambda _: None,
                           "receipt": lambda _: None, "items": [], "now": now or time.time()})


kinds = lambda acts: [x[0] for x in acts]

with open(ITEMS, "w") as f:
    json.dump({"items": []}, f)

# The errand, in every state, never gets a gate menu; the step is written.
for s in ("backlog", "planned", "partial", "blocked", "waiting"):
    for tag in ("owner-manual", "macos-manual"):
        a = decide({"id": "e", "s": s, "n": NOTE, "tags": [tag]})
        check(kinds(a) == ["set"] and a[0][1][1] == "waiting" and "--action" in a[0][1], f"errand {s} #{tag}: step, no gate menu")
    a = decide({"id": "g", "s": s, "n": NOTE, "tags": ["questions"]})
    check(kinds(a) == ["decisions"] and json.loads(a[0][1][4])["gate"] == "money", f"non-errand {s}: money gate menu stays")

check(decide({"id": "e", "s": "partial", "n": NOTE, "tags": ["owner-manual"], "action": "Ask John"}) == [],
      "an errand that has its step is left alone")
check("set" not in kinds(decide({"id": "e", "s": "backlog", "n": NOTE, "tags": ["owner-manual"], "until": "2099-01-01"})),
      "a time gate still holds the errand")

# A real decision keeps its gate menu: the owner field alone (fm_orphans, fm_prguard set it), or an explicit gate risk.
check(kinds(decide({"id": "o", "s": "backlog", "owner": True, "n": NOTE})) == ["decisions"], "owner field without the tag: gate menu")
RISKS = ("arming", "orders", "risk-settings", "money", "secrets", "destructive", "paid-cost")
for risk in RISKS:
    check(kinds(decide({"id": "r", "s": "backlog", "tags": ["owner-manual"], "risk": risk, "n": NOTE})) == ["decisions"],
          f"errand tag with risk {risk}: gate menu")
for n in (f"📨 answered 02:07: ❌ Not needed ⏪ before: {NOTE}", f"📨 already answered (Done): {Q} {NOTE}",
          "x" * 400 + f" {NOTE} [reconcile: owner answer -> planned]", f"🧾 Receipt blocked: Needs FIRSTMATE: {NOTE}"):
    for s in ("planned", "backlog", "partial"):
        check(not {"set", "decisions"} & set(kinds(decide({"id": "a", "s": s, "tags": ["owner-manual"], "n": n}))),
              f"answered or agent step is not asked ({s}): {n[:30]}")
step = lambda n: decide({"id": "l", "s": "backlog", "tags": ["owner-manual"], "n": n})[0][1][-1]
ASK = "Ask John how long payment records are kept. Needs owner action."
check(step(ASK) == ASK, "a short note is the whole step")
for n in (NOTE, ASK):
    got = step("Background text. " * 30 + n)
    check(n in got and len(got) <= 300, f"a long note keeps the owner step: {got}")
got = step("Background text. " * 30 + "y" * 290 + ". " + NOTE)
check(got == NOTE, f"a long sentence before the step is dropped: {got}")

# A new card waits for its tags; after 2 min the rule runs.
now = time.time()
new = {"id": "n", "s": "partial", "n": NOTE, "created": int(now * 1000)}
check(decide(new, now + 18) == [], "18 s after creation: no gate menu yet")
check(kinds(decide(new, now + 121)) == ["decisions"], "after 2 min an untagged card gets its gate menu")
check(kinds(decide({**new, "tags": ["owner-manual"]}, now + 121)) == ["set"], "after 2 min a tagged card gets its step")
check(decide(new, now + 119) == [], "119 s after creation: still no gate menu")
check(kinds(decide({**new, "created": int((now + 3600) * 1000)}, now)) == ["decisions"], "a created time in the future does not hold the rule")

# The warning flags of other rules never reach the owner's step.
for flag in (mod.NOLINK, mod.NOQ, mod.NOMENU):
    check(step(f"{ASK} {flag}") == ASK, f"the step has no rule flag: {flag[:30]}")

# A report link in the note does not close an errand whose step is still open (R4), and R17 does not flag it.
REP = "Report ready: /reports/tax.md. Needs owner action: send the payment form to John."
a = decide({"id": "p", "s": "partial", "tags": ["owner-manual"], "n": REP})
check(kinds(a) == ["set"] and a[0][1][1] == "waiting", f"an errand with a report link gets its step: {a}")
w = {"id": "p", "s": "waiting", "tags": ["owner-manual"], "n": a[0][1][2], "action": a[0][1][-1]}
check(not any(x[0] == "set" and x[1][1] == "done" for x in decide(w)), "R4 does not close an errand with an open step")
check(any(x[0] == "set" and x[1][1] == "done" for x in decide({**w, "tags": ["questions"]})), "R4 still closes a non-errand report card")
check(mod.mb_ok(w), "R17: a waiting errand with its step is no blocker without an action")
check(not mod.mb_ok({**w, "risk": "money"}), "R17: a gate risk without a menu is still flagged")

# End to end through the real fm: add with tag -> R20 -> Needs you.
r = fm("add", "e1", "partial", "example-org", "Ask John", "--tag", "owner-manual,questions", "--", NOTE, "--tag", "stays")
c = card("e1") or {}
check(r.returncode == 0 and c.get("tags") == ["owner-manual", "questions"] and c.get("t") == "Ask John"
      and c.get("n") == NOTE + " --tag stays", f"fm add --tag writes the tags with the card: {c} {r.stderr}")
acts = decide(c, now + 600)
check(fm(*(["set", *acts[0][1], "--from", "partial"]), FM_AUTO=acts[0][2]).returncode == 0, "fm accepts the errand step without a link")
c = card("e1")
check(c["s"] == "waiting" and fm_steps.needs_group(c, set()) == "waiting", f"the errand shows in Needs you: {c}")
check(fm("needs").stdout.startswith("e1 | waiting"), "fm needs lists the errand")
check(not any(x[0] == "decisions" or (x[0] == "action") for x in decide(c, now + 600)), "the next run asks nothing and keeps the step")
check(fm("set", "e1", "partial").returncode == 0 and card("e1").get("action") == NOTE + " --tag stays", "the step stays on the parked errand")
check(not any(x[0] == "decisions" or "--action" in x[1] for x in decide(card("e1"), now + 600)), "a parked errand is not asked again")

r = fm("add", "e2", "backlog", "example-org", "Ask John", "--tag", "owner-manual", "--action", "Ask John")
check(r.returncode == 0 and card("e2").get("action") == "Ask John", f"fm add takes an errand step without a link: {r.stderr}")
check(fm("add", "x1", "backlog", "example-org", "T", "--action", "Do it").returncode != 0, "a non-errand step still needs its menu")
check(fm("add", "x2", "waiting", "example-org", "T", "--action", "Do it", "--tag", "questions").returncode != 0, "a non-errand waiting card still needs its menu")
check(fm("add", "x5", "open", "example-org", "T", "--action", "Do it", "--tag", "owner-manual").returncode != 0, "an open card still needs its question")
check(fm("add", "x3", "backlog", "example-org", "T", "--tag", "bad/tag").returncode != 0 and card("x3") is None, "a bad tag is refused")
fm("add", "x4", "backlog", "example-org", "T")
check(fm("set", "x4", "waiting", "n", "--action", "Do it").returncode != 0, "fm set: a non-errand still needs its menu")

# fm set and fm add keep the menu guard for a tagged card with a gate risk (same rule as R20).
for risk in RISKS:
    for st in ("waiting", "backlog"):
        r = fm("add", f"g-{risk}-{st}", st, "example-org", "Pay", "--tag", "owner-manual", "--risk", risk, "--action", "Approve", "--", NOTE)
        check(r.returncode != 0 and card(f"g-{risk}-{st}") is None, f"fm add {st}: errand tag with risk {risk} still needs its menu")
fm("add", "g1", "backlog", "example-org", "Pay", "--tag", "owner-manual", "--risk", "money")
check(card("g1") is not None and fm("set", "g1", "waiting", "n", "--action", "Approve").returncode != 0 and card("g1")["s"] == "backlog",
      "fm set: errand tag with risk money still needs its menu")
r = fm("add", "e3", "waiting", "example-org", "Ask John", "--tag", "owner-manual", "--tag", "questions", "--action", "Ask John")
check(r.returncode == 0 and (card("e3") or {}).get("tags") == ["owner-manual", "questions"], f"fm add waiting: an errand needs no link; --tag repeats: {r.stderr}")
check(fm("add", "x6", "backlog", "example-org", "T", "--tag", "--", "n").returncode != 0 and card("x6") is None, "--tag without a value is refused")

if fails:
    sys.exit(f"{len(fails)} failed: {fails}")
print("all ok")
