"""Extracted self-test suite for scripts/fm-unblock (card arch-f8x9-py-monolith-split, P0-3).

Run standalone: python3 -B scripts/test_fm_unblock_selftest.py
Or via CLI shim: python3 -B scripts/fm-unblock --test
"""
import importlib.machinery
import importlib.util
import json
import os
import re
import sys

_HERE = os.path.dirname(os.path.realpath(__file__))
_SCRIPT_PATH = os.path.join(_HERE, "fm-unblock")


def run_selftest(mod, script_path=None):
    if script_path is None:
        script_path = os.path.realpath(getattr(mod, "__file__", _SCRIPT_PATH))
    pass  # global bound via mod
    import tempfile
    import fm_release_store
    fails = []
    # Card bwrap-elevated-profile-release-store: every card here has its host-only release record; the fields decide.
    fm_release_store.is_released = lambda card, profile, home=None: True

    def check(name, got, want):
        if got != want:
            fails.append(f"{name}: got {got!r}, want {want!r}")

    kinds = mod.fm_gates.load_gate_kinds()
    g = lambda rid, reason="r", eta=None: {"rule": rid, "kind": mod.fm_gates.gate_kind(rid, kinds)[0],  # noqa: E731
                                          "clears": mod.fm_gates.gate_kind(rid, kinds)[1], "reason": reason, "matched": "", "eta": eta}
    now = int(mod.datetime.datetime(2026, 11, 26, 12, 0, tzinfo=mod.datetime.timezone.utc).timestamp() * 1000)
    cards = [{"id": "a", "s": "planned", "t": "A card", "blockedBy": "b"},
             {"id": "b", "s": "planned", "t": "B card"},
             {"id": "c", "s": "planned", "t": "C card", "blockedBy": "ghost-card"},
             {"id": "d", "s": "planned", "t": "D card", "blockedBy": "e"},
             {"id": "e", "s": "planned", "t": "E card", "blockedBy": "d"},
             {"id": "f", "s": "running", "t": "F card", "job": "wB:p1"},
             {"id": "h", "s": "planned", "t": "H card", "blockedBy": "f"},
             {"id": "w", "s": "waiting", "t": "W card", "action": "pick one", "q": "https://discord.com/x"},
             {"id": "z", "s": "done", "t": "Z card"}]
    gates = {"updatedMs": now, "cards": {
        "a": {"gates": [g("blocked-by", "blocked by b")]},
        "b": {"gates": [g("svc-window", "service deploy ...", "2026-11-26T16:00:00-05:00"), g("arming", "trading orders/arming")]},
        "c": {"gates": [g("blocked-by", "blocked by ghost-card")]},
        "d": {"gates": [g("blocked-by", "blocked by e")]}, "e": {"gates": [g("blocked-by", "blocked by d")]},
        "h": {"gates": [g("blocked-by", "blocked by f")]}}}
    inp = {"cards": cards, "byId": {c["id"]: c for c in cards}, "receipts": {}, "gates": gates, "units": [], "kinds": kinds,
           "now": now, "itemsMtime": now}
    tr = mod.build_traces(inp)
    check("owner hold behind a window = owner", tr["b"]["verdict"], "owner")
    check("waits for an owner-held card = owner", tr["a"]["verdict"], "owner")
    check("missing blocker = stuck", tr["c"]["verdict"], "stuck")
    check("cycle = stuck", tr["d"]["verdict"], "stuck")
    check("waits for a running card = starts", tr["h"]["verdict"], "starts")
    check("running card that blocks = running", tr["f"]["verdict"], "running")
    check("running card lists who waits", tr["f"]["blocks"], ["h"])
    check("owner card", tr["w"]["verdict"], "owner")
    check("done card has no trace", "z" in tr, False)
    check("wall", tr["b"]["wall"], "svc-window")
    # review r1: a passed exact time hold is a bad state, but never judged from an old (stopped) hold list
    pg = {**gates, "cards": {**gates["cards"], "p": {"gates": [g("until", "waits until 2026-11-25T10:00", "2026-11-25T10:00:00+00:00")]}}}
    pc = cards + [{"id": "p", "s": "planned", "t": "P card"}]
    pinp = {**inp, "cards": pc, "byId": {c["id"]: c for c in pc}, "gates": pg}
    check("passed time hold = stuck", mod.build_traces(pinp)["p"]["verdict"], "stuck")
    check("old hold list: not stuck", mod.build_traces({**pinp, "gatesStale": True})["p"]["verdict"], "starts")
    check("actors pause when autogrind stopped", bool(mod.actors_paused({"gates": {"run": {"stop": "quiet hours"}}})), True)
    check("actors pause on an old list", bool(mod.actors_paused({"gates": {"run": {}}, "gatesStale": True})), True)
    check("actors run on a fresh list", mod.actors_paused({"gates": {"run": {}}, "gatesStale": False}) if not os.path.exists(os.path.join(mod.STATE, "off")) else "", "")
    check("heal id short", mod.heal_id("heal-x-y"), "heal-x-y")
    check("heal ids of long cards differ", mod.heal_id("heal-a-" + "x" * 90) != mod.heal_id("heal-a-" + "x" * 89 + "y"), True)
    check("heal id max 80", len(mod.heal_id("heal-a-" + "x" * 200)), 80)
    hc = cards + [{"id": "heal-x-y", "s": "planned", "t": "heal", "blockedBy": "ghost-2"}]
    hinp = {**inp, "cards": hc, "byId": {c["id"]: c for c in hc}}
    check("no heal card about a heal card", any("heal-x-y" in h[0] for h in mod.findings(mod.build_traces(hinp), hinp)), False)
    fs = mod.findings(tr, inp)
    check("heal for missing blocker", any(h[0] == "heal-missing-blocker-c" for h in fs), True)
    page = mod.render_html(tr["b"], tr, inp, {}, [], "https://x/")
    check("page bottom line", "Needs you" in page, True)
    check("page escapes", "<script>alert" in mod.render_html({**tr["b"], "title": "<script>alert(1)</script>"}, tr, inp, {}, [], ""), False)
    check("redact amounts", "$" in mod.redact("buy 2 contracts for $4,000 at https://x.y/z"), False)
    # gate units
    with tempfile.TemporaryDirectory() as d:
        os.makedirs(os.path.join(d, "timers.target.wants"))
        open(os.path.join(d, "fm-gate-b.timer"), "w").write("[Timer]\nOnCalendar=Mon..Fri *-*-* 16:30:00 America/New_York\n")
        open(os.path.join(d, "fm-gate-b.service"), "w").write("[Unit]\nX-FmGate-Kind=market-closed\nX-FmGate-After=z\n")
        os.symlink(os.path.join(d, "fm-gate-b.timer"), os.path.join(d, "timers.target.wants", "fm-gate-b.timer"))
        open(os.path.join(d, "fm-gate-old.timer"), "w").write("[Unit]\nX-FmGate-Card=z\n[Timer]\nOnCalendar=2026-11-06 16:30:00 America/New_York\n")
        us = mod.gate_units(d)
        check("unit kinds", [(u["name"], u["kind"], u["enabled"]) for u in us],
              [("fm-gate-b", "market-closed", True), ("fm-gate-old", "date", False)])
        inp2 = {**inp, "units": list(us), "unitDir": d}
        check("leftover unit does not emit bwrap heal card", any(h[0] == "heal-gate-unit-old" for h in mod.findings(mod.build_traces(inp2), inp2)), False)
        old_state, old_sc = mod.STATE, mod.SYSTEMCTL
        mod.STATE = os.path.join(d, "state")
        mod.SYSTEMCTL = "true"
        try:
            cleaned, fb = mod.cleanup_gate_units(inp2, unit_dir=d, bin_dir=os.path.join(d, "bin"), backup_dir=os.path.join(d, "bak"))
            check("host cleanup removes done leftover unit", (cleaned, fb, os.path.exists(os.path.join(d, "fm-gate-old.timer"))), (["fm-gate-old"], [], False))
            check("fast-forward on a holiday", mod.fast_forward(inp2), ["fm-gate-b"])
            check("fast-forward once per day", mod.fast_forward(inp2), [])
            mon = int(mod.datetime.datetime(2026, 11, 30, 15, 0, tzinfo=mod.datetime.timezone.utc).timestamp() * 1000)
            mod.STATE = os.path.join(d, "state2")
            check("no fast-forward in market hours", mod.fast_forward({**inp2, "now": mon}), [])
            data_u = [{**us[0], "kind": "trading-days"}]
            check("data unit never fires early", mod.fast_forward({**inp2, "units": data_u}), [])

            class R:
                def __init__(self, b):
                    self.b = b

                def read(self):
                    return self.b

                def __enter__(self):
                    return self

                def __exit__(self, *a):
                    return False
            calls = []

            def opener(req, timeout=0):
                calls.append(json.loads(req.data))
                return R(json.dumps({"answers": {"verdict": {"choice": "false-positive", "confidence": 0.8}}}).encode())
            n = mod.judge(tr, now, key_fn=lambda: "k", opener=opener)
            check("judge run cap", n, mod.RUN_CAP)
            check("judge payload redacted, no urls", "https://" in json.dumps(calls), False)
            n2 = mod.judge(tr, now, key_fn=lambda: "k", opener=opener)
            check("judge skips unchanged traces", n2, min(mod.RUN_CAP, len([t for t in tr.values() if t["verdict"] != "running"]) - mod.RUN_CAP))
        finally:
            mod.STATE, mod.SYSTEMCTL = old_state, old_sc
    # Card trace-page-start-button: Start button only when the owner can start it; hard gates and live jobs refuse.
    tb = {"id": "x", "s": "waiting", "gates": [g("owner-question")], "q": "https://discord.com/channels/1/2/3", "src": "http://evil"}
    check("start button on owner-held card", 'data-card="x"' in mod.start_block(tb), True)
    check("question link shown, non-discord src hidden", ("discord.com/channels/1/2/3" in mod.start_block(tb), "evil" in mod.start_block(tb)), (True, False))
    check("hard gate: no button", "data-card" in mod.start_block({**tb, "gates": [g("arming", "trading orders/arming")]}), False)
    check("running: no button", "data-card" in mod.start_block({**tb, "s": "running"}), False)
    check("done: no button", "data-card" in mod.start_block({**tb, "s": "done"}), False)
    # Card trace-start-owner-gate: stopped card -> Start; owner-approvable gate -> Start anyway; trading -> nothing.
    stopped = {**tb, "s": "partial", "gates": [g("paused", "paused/stopped by owner")]}
    check("stopped card: Start", ('data-card="x"' in mod.start_block(stopped), "data-approve" in mod.start_block(stopped)), (True, False))
    sec = {**tb, "gates": [g("secrets", "needs secrets/sign-in not on the rig")]}
    check("secrets gate: Start anyway with confirm", ('data-approve="secrets"' in mod.start_block(sec), "Start anyway (I approve)" in mod.start_block(sec),
                                                      "confirm(" in mod.START_JS), (True, True, True))
    both = {**tb, "gates": [g("secrets", "needs secrets/sign-in not on the rig"), g("arming", "trading orders/arming")]}
    check("secrets + arming: no button", "data-card" in mod.start_block(both), False)
    for rid, why in (("arming", "trading orders/arming"), ("engine-deploy", "trading engine deploy"),
                     ("risk-declared", "owner gate: money movement")):
        check(f"{rid}: no Start anyway", "data-card" in mod.start_block({**tb, "gates": [g(rid, why)]}), False)
    paid = {**tb, "gates": [g("risk-declared", "owner gate: new paid costs")]}
    check("paid cost: Start anyway", 'data-approve="paid-cost"' in mod.start_block(paid), True)
    check("tables scroll in a box", ".tw{overflow-x:auto" in mod.CSS and "html,body{overflow-x:hidden}" in mod.CSS, True)
    # Card fm-start-split-force-start: ungated Ready to start vs gated Force start (disjoint).
    ready_base = {"id": "r", "s": "partial", "title": "R", "stack": "", "gates": [], "verdict": "owner",
                  "waitsFor": [], "q": "", "src": "", "pri": "p2", "created": 2}
    gated_base = {"id": "s", "s": "planned", "title": "S", "stack": "", "gates": [g("owner-question", "open owner question")],
                  "verdict": "owner", "waitsFor": [], "q": "", "src": "", "pri": "p2", "created": 2}
    check("ungated partial card in Ready to start", (mod.startable(ready_base), mod.force_startable(ready_base)), (True, False))
    check("owner-held card moves to Force start", (mod.startable(gated_base), mod.force_startable(gated_base)), (False, True))
    check("hard gate excluded from both", (mod.startable({**gated_base, "gates": [g("arming", "trading orders/arming")]}),
                                           mod.force_startable({**gated_base, "gates": [g("arming", "trading orders/arming")]})), (False, False))
    check("running excluded from both", (mod.startable({**ready_base, "s": "running", "verdict": "running"}),
                                         mod.force_startable({**gated_base, "s": "running", "verdict": "running"})), (False, False))
    check("verdict starts ungated excluded when autogrind on", mod.startable({**ready_base, "s": "planned", "verdict": "starts"}), False)
    check("verdict starts ungated included when autogrind off", mod.startable({**ready_base, "s": "planned", "verdict": "starts", "autogrindOff": True}), True)
    check("ready and force lists disjoint", all(not (mod.startable(t) and mod.force_startable(t)) for t in tr.values()), True)
    check("force list = gated Start button cards", all(('data-card' in mod.start_block(t)) and mod.is_gated(t)
                                                       for t in mod.force_start_list(tr)) and bool(mod.force_start_list(tr)), True)
    sl = {"a": {**ready_base, "id": "a", "prio": 2, "created": 1}, "b": {**ready_base, "id": "b", "prio": 1, "created": 9},
          "c": {**ready_base, "id": "c", "prio": 2, "created": 0},
          "g1": {**gated_base, "id": "g1", "prio": 1, "created": 5, "gates": [g("until", "waits until 2099-12-09")]}}
    check("priority like autogrind", [mod._prio({"priority": x}) for x in ("P0", "high", "1", "low", "zz", None)], [0, 1, 1, 3, 2, 2])
    check("bad created stamp -> 0, no crash", (mod._created({"created": "2026-11-01"}), mod._created({"cts": "17"})), (0, 17))
    check("sort priority then oldest", [t["id"] for t in mod.start_list(sl)], ["b", "c", "a"])
    check("force list contains gated card only", [t["id"] for t in mod.force_start_list(sl)], ["g1"])
    sp = mod.render_start(sl, "")
    check("per-row result cell", ('data-res="res0"' in sp and "id=res2" in sp and 'data-res="fres0"' in sp and 'b.dataset.res' in sp), True)
    # Card start-queue-btn-left + fm-start-split-force-start: two separate tables, Start-first headers.
    check("start-queue header order (ready + force)",
          "<table id=ready-start-table><tr><th>Start</th><th>Card</th><th>Stack</th><th>Status</th><th>Links</th></tr>" in sp
          and "<table id=force-start-table><tr><th>Force start</th><th>Card</th><th>Stack</th><th>Gate reason</th><th>Links</th></tr>" in sp,
          True)
    ready_section = sp.split("<table id=ready-start-table>")[1].split("</table>")[0]
    force_section = sp.split("<table id=force-start-table>")[1].split("</table>")[0]
    ready_tds = re.findall(r"<tr>(<td.*?</tr>)", ready_section)
    force_tds = re.findall(r"<tr>(<td.*?</tr>)", force_section)
    check("start-queue ready & force row counts", (len(ready_tds), len(force_tds)), (3, 1))
    check("ready rows have bucket=ready Start button",
          all(re.match(
              r'^<td class=go><button data-card="[^"]+" data-bucket="ready" data-res="res\d+" onclick="startCard\(this\)">▶️ Start it</button>'
              r'<div id=res\d+ class=res></div></td>'
              r'<td><a href="[^"]+\.html">.*?</a><div class=ev>.*?</div></td>'
              r'<td class=ev>.*?</td>'
              r'<td class=ev>.*?</td>'
              r'<td class=links>.*?</td></tr>$',
              r,
          ) for r in ready_tds),
          True)
    check("force rows have bucket=force Force start button and gate reason",
          all(re.match(
              r'^<td class=go><button class=force-btn data-card="[^"]+" data-bucket="force" data-res="fres\d+" onclick="startCard\(this\)">⚠️ Force start</button>'
              r'<div id=fres\d+ class=res></div></td>'
              r'<td><a href="[^"]+\.html">.*?</a><div class=ev>.*?</div></td>'
              r'<td class=ev>.*?</td>'
              r'<td class=ev>.*?waits until 2099-12-09.*?</td>'
              r'<td class=links>.*?</td></tr>$',
              r,
          ) for r in force_tds),
          True)
    sp_empty = mod.render_start({}, "")
    check("start-queue empty state keeps both table headers",
          "<table id=ready-start-table><tr><th>Start</th><th>Card</th><th>Stack</th><th>Status</th><th>Links</th></tr>"
          "<tr><td colspan=5>No ungated cards are waiting to start.</td></tr>" in sp_empty
          and "<table id=force-start-table><tr><th>Force start</th><th>Card</th><th>Stack</th><th>Gate reason</th><th>Links</th></tr>"
          "<tr><td colspan=5>No gated cards available to force start.</td></tr>" in sp_empty,
          True)
    # Card start-queue-start-all-btn: top-left START ALL button counts ONLY ready rows, omitted when ready is empty.
    check("start-all button rendered with ready count only and handler",
          '<button id=start-all class=start-all-btn type=button onclick="startAll(this)">▶️ START ALL (3)</button>' in sp
          and '<span id=start-all-status class=start-all-status aria-live=polite></span>' in sp,
          True)
    check("start-all button appears in top-left before heading and ready table",
          sp.index('id=start-all') < sp.index('<h1>▶️ Ready to start (3)</h1>') < sp.index('<table id=ready-start-table>') < sp.index('<h2 id=force-start>⚠️ Force start (1)</h2>'),
          True)
    check("start-all scoped to ready table only and uses inline confirm",
          '#ready-start-table td.go button[data-card][data-bucket="ready"]' in mod.START_ALL_JS
          and "confirm(" not in mod.START_ALL_JS and "await startCard(" in mod.START_ALL_JS and "function startAll(" in sp,
          True)
    sp_force_only = mod.render_start({"g1": sl["g1"]}, "")
    check("start-all button omitted when ready is empty (even with force rows)",
          'id=start-all' not in sp_empty and 'class=start-all-bar' not in sp_empty
          and 'id=start-all' not in sp_force_only and 'class=start-all-bar' not in sp_force_only,
          True)
    # Card start-now-unreleased-ingest-profile: no Start button (and no start list row) for an unreleased elevated card.
    ing_c = {"id": "i", "s": "planned", "risk": "ingest-install"}
    ing_t = {**gated_base, "id": "i", "startRefused": mod.start_refusal(ing_c, [g("ingest-release", "ingest install waits for a release (autostart)")])}
    check("unreleased ingest: release first, no button", (ing_t["startRefused"].startswith("🔐 Release first"),
                                                           "data-card" in mod.start_block(ing_t), "Release first" in mod.start_block(ing_t)), (True, False, True))
    check("unreleased ingest: not in ready or force list", (mod.startable(ing_t), mod.force_startable(ing_t)), (False, False))
    sat_s = mod.datetime.datetime(2026, 11, 28, 17, 0, tzinfo=mod.datetime.timezone.utc).timestamp()  # Sat 12:00 ET
    tue_s = mod.datetime.datetime(2026, 11, 24, 16, 0, tzinfo=mod.datetime.timezone.utc).timestamp()  # Tue 11:00 ET
    check("released ingest: button", mod.start_refusal({**ing_c, "autostart": "1"}, [], sat_s), None)
    rules = lambda c, t=sat_s: [h["rule"] for h in mod.fm_start_policy.field_press_holds(c, t)]  # noqa: E731
    check("service deploy field without release", rules({"risk": "service-deploy"}), ["svc-release"])
    check("service deploy autostart tag is no release", rules({"risk": "service-deploy", "tags": ["autostart"]}), ["svc-release"])
    check("service deploy padded string tag is no release", rules({"risk": "service-deploy", "tags": " Autostart ,kb"}), ["svc-release"])
    check("autostart:no tag is no release", rules({"risk": "service-deploy", "tags": "autostart:no"}), ["svc-release"])
    check("ingest autostart tag does not release", rules({"risk": "ingest-install", "tags": ["autostart"]}), ["ingest-release"])
    check("released service deploy in market hours: window", rules({"risk": "service-deploy", "autostart": "1"}, tue_s), ["svc-window"])
    check("svc-window: no button, opening time shown",
          "(2026-11-24T16:00:00-05:00)" in (mod.start_refusal({"id": "s"}, [g("svc-window", "service deploy starts only after the close",
                                                                          "2026-11-24T16:00:00-05:00")]) or ""), True)
    oinp = {"kinds": mod.fm_gates.load_gate_kinds(), "gates": {"cards": {}}, "now": sat_s * 1000, "receipts": {}, "byId": {}, "cards": [], "units": []}
    check("non-candidate unreleased ingest gets the release hold",
          [x["rule"] for x in mod.own_gates({"id": "i", "s": "partial", "risk": "ingest-install"}, oinp, {})], ["ingest-release"])
    check("running card: no release hold", [x["rule"] for x in mod.own_gates({"id": "i", "s": "running", "risk": "ingest-install"}, oinp, {})], [])
    check("non-candidate released service deploy in market hours gets the window hold",
          [x["rule"] for x in mod.own_gates({"id": "i", "s": "waiting", "risk": "service-deploy", "autostart": "1"}, {**oinp, "now": tue_s * 1000}, {})],
          ["svc-window"])
    check("closed remotevps-deploy window: one window hold, not two",
          [x["rule"] for x in mod.own_gates({"id": "i", "s": "partial", "window": "remotevps-deploy"}, {**oinp, "now": tue_s * 1000}, {})], ["window"])
    # Card fm-unblock-token-redaction-fix: long hyphenated card IDs not redacted to [token], no duplicate summary wording,
    # and Waits for: never contradicts Hold #1 (including backlog blockers and missing blockedBy cards).
    long_id = "vertex-option-chain-extended-rig-install"
    snap_id = "vertex-option-chain-extended-snapshots"
    fix_cards = [
        {"id": snap_id, "s": "partial", "t": "Vertex option chain: collect extended snapshots", "stack": "vertex",
         "blockedBy": long_id},
        {"id": long_id, "s": "backlog", "t": "Vertex option chain: bump rig ticks-runner & install timers", "stack": "vertex"},
        {"id": "missing-blocker-card", "s": "partial", "t": "Card with absent blocker", "stack": "vertex",
         "blockedBy": "vertex-missing-blocker-card-not-in-items-json"},
        {"id": "plain-partial-card", "s": "partial", "t": "Plain partial card with no blockers", "stack": "vertex"},
    ]
    fix_gates = {
        "updatedMs": now,
        "cards": {
            snap_id: {"gates": [g("blocked-by", f"blocked by {long_id}")]},
            long_id: {"gates": [g("isolate-off", "requires host write access on omarchy-rig")]},
            "missing-blocker-card": {"gates": [g("blocked-by", "blocked by vertex-missing-blocker-card-not-in-items-json")]},
        },
    }
    fix_inp = {"cards": fix_cards, "byId": {c["id"]: c for c in fix_cards}, "receipts": {}, "gates": fix_gates,
               "units": [], "kinds": kinds, "now": now, "itemsMtime": now}
    fix_tr = mod.build_traces(fix_inp)
    snap_html = mod.render_html(fix_tr[snap_id], fix_tr, fix_inp, {}, set(), "https://x/")
    check("long hyphenated card ID not redacted in Hold #1",
          f"blocked by {long_id}" in snap_html and "blocked by [token]" not in snap_html, True)
    check("real secret still redacted",
          mod.redact("key sk-abcdefghijklmnop1234 and a8a7c891-934c-416e-886b-bc9681d664e4"),
          "key [token] and [token]")
    snap_bl = mod.bottom_line(fix_tr[snap_id], fix_tr, set())
    check("no duplicate 'it waits for a card it waits for' wording",
          "it waits for a card it waits for" not in snap_bl and "it waits for Vertex option chain:" in snap_bl, True)
    plain_bl = mod.bottom_line(fix_tr["plain-partial-card"], fix_tr, set())
    check("plain partial card has no duplicate wait wording",
          "it waits for a card it waits for" not in plain_bl and "Needs you:" in plain_bl, True)
    check("backlog blockedBy appears in waitsFor and Waits for section",
          fix_tr[snap_id]["waitsFor"] == [long_id]
          and f'<h2>Waits for:</h2><ul class=rel-list><li><a href="{long_id}.html">' in snap_html
          and f"<code>{long_id}</code>" in snap_html
          and "<h2>Waits for:</h2><div class=ev>none</div>" not in snap_html, True)
    miss_html = mod.render_html(fix_tr["missing-blocker-card"], fix_tr, fix_inp, {}, set(), "https://x/")
    check("missing blockedBy shown with (not found) and not redacted",
          "blocked by vertex-missing-blocker-card-not-in-items-json" in miss_html
          and "<code>vertex-missing-blocker-card-not-in-items-json</code> (not found)" in miss_html
          and "<h2>Waits for:</h2><div class=ev>none</div>" not in miss_html, True)
    # Additional regression tests from review: active vs stale receipt blockedBy, non-card refs (.timer/ext:),
    # by_id-not-in-traces, multi-waitsFor/chain-owner/gates bottom_line, and mermaid post-redaction truncation.
    rec_cards = [
        {"id": "rec-active", "s": "partial", "t": "Active receipt blocked", "stack": "vertex", "receipt": str(now)},
        {"id": "rec-stale", "s": "partial", "t": "Stale receipt blocked", "stack": "vertex", "receipt": str(now + 1000)},
        {"id": "timer-wait", "s": "planned", "t": "Waits on timer unit", "stack": "vertex", "blockedBy": "foo.timer"},
        {"id": "ext-wait", "s": "planned", "t": "Waits on ext ref", "stack": "vertex", "blockedBy": "ext:dns-propagation"},
        {"id": "multi-wait", "s": "partial", "t": "Waits on two cards", "stack": "vertex", "blockedBy": [long_id, "done-card-holder"]},
        {"id": "done-card-holder", "s": "backlog", "t": "Second backlog blocker", "stack": "vertex"},
        {"id": long_id, "s": "backlog", "t": "Vertex option chain: bump rig ticks-runner & install timers", "stack": "vertex"},
        {"id": "CUSTOM_UPPER_CARD_ID_123456789012345", "s": "backlog", "t": "Upper ID blocker", "stack": "vertex"},
        {"id": "upper-parent", "s": "partial", "t": "Waits on upper ID", "stack": "vertex",
         "blockedBy": "CUSTOM_UPPER_CARD_ID_123456789012345"},
    ]
    rec_receipts = {
        "rec-active": {"card": "rec-active", "result": "blocked", "tsMs": now, "blockedBy": long_id, "summary": "waiting"},
        "rec-stale": {"card": "rec-stale", "result": "blocked", "tsMs": now - 5000, "blockedBy": long_id, "summary": "old"},
    }
    rec_gates = {
        "updatedMs": now,
        "cards": {
            "upper-parent": {"gates": [g("blocked-by", "blocked by CUSTOM_UPPER_CARD_ID_123456789012345")]},
        },
    }
    rec_inp = {"cards": rec_cards, "byId": {c["id"]: c for c in rec_cards}, "receipts": rec_receipts, "gates": rec_gates,
               "units": [], "kinds": kinds, "now": now, "itemsMtime": now}
    rec_tr = mod.build_traces(rec_inp)
    check("active blocked receipt blockedBy included in waitsFor", rec_tr["rec-active"]["waitsFor"], [long_id])
    check("stale blocked receipt blockedBy excluded from waitsFor", rec_tr["rec-stale"]["waitsFor"], [])
    check("timer unit ref is not a missing-blocker stuck hold",
          rec_tr["timer-wait"]["verdict"] == "starts"
          and not any(x["rule"] == "missing-blocker" for x in rec_tr["timer-wait"]["gates"]), True)
    timer_html = mod.render_html(rec_tr["timer-wait"], rec_tr, rec_inp, {}, set(), "https://x/")
    ext_html = mod.render_html(rec_tr["ext-wait"], rec_tr, rec_inp, {}, set(), "https://x/")
    check("non-card refs shown without (not found)",
          "<code>foo.timer</code></li>" in timer_html and "(not found)" not in timer_html
          and "<code>ext:dns-propagation</code></li>" in ext_html and "(not found)" not in ext_html, True)
    # by_id card that is absent from traces renders card ID + title (not "(not found)")
    no_dep_traces = {k: v for k, v in rec_tr.items() if k != long_id}
    no_dep_html = mod.render_html(rec_tr["rec-active"], no_dep_traces, rec_inp, {}, set(), "https://x/")
    check("byId card not in traces shows id and title without (not found)",
          f"<code>{long_id}</code> — Vertex option chain:" in no_dep_html and "(not found)" not in no_dep_html, True)
    # bottom_line variants: multi-waitsFor (+1 more), upstream owner in chain, and gates fallback
    multi_bl = mod.bottom_line(rec_tr["multi-wait"], rec_tr, set())
    check("multi waitsFor shows (+1 more) without duplicate text",
          "(+1 more)" in multi_bl and "it waits for a card it waits for" not in multi_bl, True)
    check("upstream owner in chain mentions blocker reason",
          "it waits for B card (trading orders/arming)" in mod.bottom_line(tr["a"], tr, set()), True)
    gate_only_t = {"id": "go", "s": "partial", "verdict": "owner", "eta": None,
                   "gates": [g("until", "waits until tomorrow")], "waitsFor": [], "blocks": [], "chain": []}
    check("owner verdict with non-owner gate falls back to gate reason",
          mod.bottom_line(gate_only_t, {}, set()), "✍️ Starts by itself: no. Needs you: waits until tomorrow")
    # mermaid post-redaction truncation preserves known non-slug card IDs (no false [token])
    m_upper = mod.mermaid(rec_tr["upper-parent"], rec_tr)
    check("mermaid redacts before truncating known non-slug ID",
          "blocked by CUSTOM_UPPER_CARD_ID_1234567890" in m_upper and "token" not in m_upper, True)
    for f in fails:
        print("FAIL " + f)
    print(f"fm-unblock self-test: {'all checks passed' if not fails else str(len(fails)) + ' failed'}")
    return 1 if fails else 0


def _load_target():
    loader = importlib.machinery.SourceFileLoader("fm_unblock_selftest_target", _SCRIPT_PATH)
    spec = importlib.util.spec_from_loader(loader.name, loader)
    mod = importlib.util.module_from_spec(spec)
    loader.exec_module(mod)
    return mod


if __name__ == "__main__":
    sys.exit(run_selftest(_load_target(), _SCRIPT_PATH))
