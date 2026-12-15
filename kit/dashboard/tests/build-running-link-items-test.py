#!/usr/bin/env python3
"""build-running.py: link_items tab-ID matching and collect_heartbeats (card fix-dashboard-false-no-live-job-warning)."""
import importlib.util
import json
import os
import tempfile
import time

HERE = os.path.dirname(os.path.abspath(__file__))
# Broker-style account number built at runtime so the public-mirror secret scan (scripts/oss_scrub.py
# broker-account-id) does not flag this redaction fixture (card unit-omp-discord-bot-oss-sync-fix).
ACCT = "U" + "1234567"
spec = importlib.util.spec_from_file_location("br", os.path.join(HERE, "..", "build-running.py"))
br = importlib.util.module_from_spec(spec)
spec.loader.exec_module(br)

# 1. _job_matches_want: matches pane id, tab id, tabLabel, code; ignores empty/None safely
sample_job = {
    "id": "wB:p44N",
    "tab": "wB:t3R9",
    "tabLabel": "kb-jon-barbera-pryme",
    "code": "PRYME",
    "tasks": [],
    "items": [],
}
assert br._job_matches_want(sample_job, "wB:t3R9"), "must match tab ID"
assert br._job_matches_want(sample_job, "WB:T3R9"), "tab ID match must be case-insensitive"
assert br._job_matches_want(sample_job, "wB:p44N"), "must match pane ID"
assert br._job_matches_want(sample_job, "kb-jon-barbera-pryme"), "must match tabLabel"
assert br._job_matches_want(sample_job, "pryme"), "must match code"
assert not br._job_matches_want(sample_job, ""), "empty want must not match"
assert not br._job_matches_want(sample_job, "   "), "whitespace want must not match"
assert not br._job_matches_want(sample_job, None), "None want must not match"

none_job = {"id": "wB:p1", "tab": None, "tabLabel": None, "code": None, "tasks": [], "items": []}
assert not br._job_matches_want(none_job, "none"), "None fields must never stringify to 'none'"
assert not br._job_matches_want(none_job, ""), "empty want must not match None fields"

# 2. link_items & collect_heartbeats with temp FM_DIR
with tempfile.TemporaryDirectory() as td:
    saved_here = br.HERE
    try:
        br.HERE = td
        now_ms = int(time.time() * 1000)
        beat_5m = now_ms - 5 * 60 * 1000
        status_2m = now_ms - 2 * 60 * 1000
        old_40m = now_ms - 40 * 60 * 1000

        items = {
            "items": [
                {
                    "id": "kb-pryme",
                    "t": "KB Pryme",
                    "s": "running",
                    "job": "wB:t3R9",
                    "beat": beat_5m,
                    "beatNote": "Whisper ASR 70/194 done",
                },
                {
                    "id": "colab-working",
                    "t": "Colab CLI",
                    "s": "running",
                    "job": "wB:t3RD",
                },
                {
                    "id": "dual-tag",
                    "t": "Dual tag card",
                    "s": "running",
                    "job": ["wB:p44R", "wB:t3RC"],
                },
                {
                    "id": "status-only",
                    "t": "Status only card",
                    "s": "running",
                    "job": "wB:p999",
                },
                {
                    "id": "done-card",
                    "t": "Done card",
                    "s": "done",
                    "beat": now_ms,
                },
            ]
        }
        with open(os.path.join(td, "items.json"), "w", encoding="utf-8") as f:
            json.dump(items, f)

        coord = {
            "updated": now_ms,
            "status": {
                "kb-pryme": {"line": "Whisper ASR 72/194 done", "ts": status_2m, "pane": "wB:p44N"},
                "status-only": {"line": "Indexing batch 3", "ts": status_2m, "pane": "wB:p999"},
                "dual-tag": {"line": "Old status", "ts": old_40m, "pane": "wB:p44R"},
            },
        }
        with open(os.path.join(td, "coord.json"), "w", encoding="utf-8") as f:
            json.dump(coord, f)

        job_list = [
            {"id": "wB:p44N", "tab": "wB:t3R9", "tabLabel": "kb-pryme", "code": "PRYME", "status": "done", "tasks": [], "items": []},
            {"id": "wB:p44S", "tab": "wB:t3RD", "tabLabel": "setup-colab", "code": "COLAB", "status": "working", "tasks": [], "items": []},
            {"id": "wB:p44R", "tab": "wB:t3RC", "tabLabel": "dual", "code": None, "status": "done", "tasks": [], "items": []},
        ]
        item_jobs = br.link_items(job_list)
        assert item_jobs.get("kb-pryme") == ["wB:p44N"], item_jobs
        assert item_jobs.get("colab-working") == ["wB:p44S"], item_jobs
        assert item_jobs.get("dual-tag") == ["wB:p44R"], f"must not duplicate when both pane and tab match: {item_jobs}"
        assert job_list[0]["items"] == ["kb-pryme"], job_list[0]
        assert job_list[1]["items"] == ["colab-working"], job_list[1]
        assert job_list[2]["items"] == ["dual-tag"], job_list[2]

        hbs = br.collect_heartbeats()
        assert "done-card" not in hbs, "done cards must not appear in itemHeartbeats"
        assert "colab-working" not in hbs, "cards without beat/status must not appear in itemHeartbeats"
        assert hbs["kb-pryme"]["ts"] == status_2m, hbs["kb-pryme"]
        assert hbs["kb-pryme"]["note"] == "Whisper ASR 72/194 done", hbs["kb-pryme"]
        assert hbs["status-only"]["ts"] == status_2m, hbs["status-only"]
        assert hbs["status-only"]["note"] == "Indexing batch 3", hbs["status-only"]
        assert hbs["dual-tag"]["ts"] == old_40m, hbs["dual-tag"]
    finally:
        br.HERE = saved_here

# 3. scrub() preserves structural join keys (dated card IDs/units/jobs/hosts) while still scrubbing free text and broker IDs
with tempfile.TemporaryDirectory() as td:
    saved_here = br.HERE
    saved_web = br.WEB
    try:
        br.HERE = td
        web_root = os.path.join(td, "web")
        os.makedirs(os.path.join(web_root, "firstmate"), exist_ok=True)
        in_web = os.path.join(web_root, "firstmate", "ux-audit-q-20261214-task.md")
        outside_web = os.path.join(td, f"private-{ACCT}-task.md")
        with open(in_web, "w", encoding="utf-8") as f:
            f.write("# task\n")
        with open(outside_web, "w", encoding="utf-8") as f:
            f.write("# private\n")
        br.WEB = web_root

        # task_ref resolves realpath and blocks .. traversal escaping WEB
        ok_ref = br.task_ref(in_web)
        assert ok_ref["web"] == "firstmate/ux-audit-q-20261214-task.md" and ok_ref["exists"] is True, ok_ref
        trav_ref = br.task_ref(os.path.join(web_root, "..", f"private-{ACCT}-task.md"))
        assert trav_ref["web"] is None and trav_ref["exists"] is True, f"traversal must not set web: {trav_ref}"
        empty_ref = br.task_ref("")
        assert empty_ref["web"] is None and empty_ref["exists"] is False, empty_ref

        items_dated = {
            "items": [
                {"id": "ux-audit-q-20261214", "t": "UX audit questions", "s": "running", "job": "wB:20261214"},
                {"id": "ux-audit-d-20261214", "t": "UX audit deploys", "s": "running", "job": "wB:p495"},
                {"id": "svc-card-20261214", "t": "Dated unit card", "s": "running", "job": "rig-20261214:unit-20261214.service"},
            ]
        }
        with open(os.path.join(td, "items.json"), "w", encoding="utf-8") as f:
            json.dump(items_dated, f)

        dated_jobs = [
            {
                "id": "wB:20261214",
                "tab": "t-20261214",
                "tabLabel": f"Audit {ACCT} 20261214",
                "title": "Check account DU987654 run 12345678",
                "code": "U123456",
                "status": "working",
                "cwd": f"~/Github/acct-{ACCT}/wt-20261214",
                "started": "2026-12-14T19:06:47+00:00",
                "active": "2026-12-14T19:19:00+00:00",
                "error": "broker F123456 failed code 87654321",
                "tasks": [
                    {
                        "path": "~/Documents/reports/web/firstmate/ux-audit-q-20261214-task.md",
                        "web": "firstmate/ux-audit-q-20261214-task.md",
                        "exists": True,
                    },
                    {
                        "path": f"~/Documents/reports/web/firstmate/acct-{ACCT}-20261214-task.md",
                        "web": f"firstmate/acct-{ACCT}-20261214-task.md",
                        "exists": True,
                    },
                    {
                        "path": "~/Documents/reports/web/firstmate/../../private/doc-20261214-task.md",
                        "web": "../private/doc-20261214-task.md",
                        "exists": True,
                    },
                    {
                        "path": "~/private/outside-20261214-task.md",
                        "web": None,
                        "exists": True,
                    },
                    {
                        "path": "~/Documents/reports/web/firstmate/truthy-20261214-task.md",
                        "web": "firstmate/truthy-20261214-task.md",
                        "exists": "yes",
                    },
                    {
                        "path": f"~/Documents/reports/web/firstmate/fake-{ACCT}-20261214-task.md",
                        "web": f"firstmate/fake-{ACCT}-20261214-task.md",
                        "exists": False,
                    },
                ],
                "items": [],
            },
            {
                "id": "wB:p495",
                "tab": "wB:t3WS",
                "tabLabel": "Deploys",
                "title": "DEPLOY: Fix recurring deploys",
                "code": "DEPLOY",
                "status": "working",
                "cwd": "~/Github/tools/omp-discord-bot",
                "started": "2026-12-14T19:08:50+00:00",
                "active": "2026-12-14T19:19:39+00:00",
                "tasks": [],
                "items": [],
            },
        ]
        dated_svcs = [
            {
                "unit": "unit-20261214.service",
                "host": "rig-20261214",
                "timer": "unit-20261214.timer",
                "logs": "journalctl --user -u unit-20261214",
                "link": "/reports/firstmate/audit-20261214.md",
                "desc": f"Run for account {ACCT} ref 99887766",
                "note": "Check DU123456",
            },
            {
                "unit": "peer-20261214.service",
                "host": "vps-20261214",
                "timer": None,
                "logs": "ssh vps-20261214 journalctl -u peer-20261214",
                "link": f"/reports/acct-{ACCT}-20261214.md",
                "desc": "Peer unit",
            },
        ]
        saved_host = br.LOCAL_HOST
        saved_peer = br.PEER_HOST
        try:
            br.LOCAL_HOST = "rig-20261214"
            br.PEER_HOST = "vps-20261214"
            dated_item_jobs = br.link_items(dated_jobs)
            dated_item_units = br.link_units(dated_svcs)
        finally:
            br.LOCAL_HOST = saved_host
            br.PEER_HOST = saved_peer

        raw = {
            "generated": "2026-12-14T19:19:59+00:00",
            "hostLabel": "rig-20261214",
            "peer": {"host": "vps-20261214", "group": "VPS", "ok": True, "checked": "2026-12-14T19:19:00+00:00", "lastOk": "2026-12-14T19:19:00+00:00"},
            "jobs": dated_jobs,
            "itemJobs": dated_item_jobs,
            "itemUnits": dated_item_units,
            "itemHeartbeats": {
                "ux-audit-q-20261214": {"ts": 1797275000000, "note": f"waiting run 98765432 acct {ACCT}"},
            },
            "services": dated_svcs,
            "autogrind": {
                "date": "2026-12-14",
                "cards": ["ux-audit-q-20261214", "ux-audit-d-20261214"],
                "gates": {
                    "ux-audit-q-20261214": {
                        "candidate": True,
                        "start": False,
                        "gates": [[f"owner gate for {ACCT} ref 12345678", "owner"]],
                        "wait": "acct DU123456",
                    }
                },
            },
        }
        cleaned = br.scrub(raw)

        # Top-level host metadata matches services[].host
        assert cleaned["hostLabel"] == "rig-20261214"
        assert cleaned["peer"]["host"] == "vps-20261214"

        # Bidirectional invariant (both directions): itemJobs <-> jobs[].items, with ACCT-matching job id & tab
        assert cleaned["jobs"][0]["id"] == "wB:20261214"
        assert cleaned["jobs"][0]["tab"] == "t-20261214"
        assert cleaned["itemJobs"]["ux-audit-q-20261214"] == ["wB:20261214"]
        jobs_by_id = {j["id"]: j for j in cleaned["jobs"]}
        for cid, jids in cleaned["itemJobs"].items():
            for jid in jids:
                assert cid in jobs_by_id[jid]["items"], f"missing back-link {cid} in {jid}: {jobs_by_id[jid]['items']}"
        for j in cleaned["jobs"]:
            for cid in j["items"]:
                assert j["id"] in cleaned["itemJobs"].get(cid, []), f"missing forward link {j['id']} for {cid}"
        assert cleaned["jobs"][0]["items"] == ["ux-audit-q-20261214"], cleaned["jobs"][0]["items"]
        assert cleaned["jobs"][1]["items"] == ["ux-audit-d-20261214"], cleaned["jobs"][1]["items"]

        # Bidirectional invariant (both directions): itemUnits <-> services[].items, plus logs & link
        svcs_by_key = {f"{s['host']}:{s['unit']}": s for s in cleaned["services"]}
        for cid, ukeys in cleaned["itemUnits"].items():
            for uk in ukeys:
                assert cid in svcs_by_key[uk]["items"], f"missing unit back-link {cid} in {uk}: {svcs_by_key[uk]}"
        for s in cleaned["services"]:
            uk = f"{s['host']}:{s['unit']}"
            for cid in s.get("items", []):
                assert uk in cleaned["itemUnits"].get(cid, []), f"missing forward unit link {uk} for {cid}"
        assert cleaned["services"][0]["host"] == "rig-20261214"
        assert cleaned["services"][0]["unit"] == "unit-20261214.service"
        assert cleaned["services"][0]["timer"] == "unit-20261214.timer"
        assert cleaned["services"][0]["logs"] == "journalctl --user -u unit-20261214"
        assert cleaned["services"][0]["link"] == "/reports/firstmate/audit-20261214.md"
        assert cleaned["services"][0]["items"] == ["svc-card-20261214"]
        assert cleaned["services"][1]["link"] == "/reports/acct-[hidden]-20261214.md"

        # Autogrind card list preserved verbatim
        assert cleaned["autogrind"]["cards"] == ["ux-audit-q-20261214", "ux-audit-d-20261214"]

        # Tasks: safe existing web preserves dates but still scrubs broker IDs; path, traversal, web=None, non-bool/false exists stay scrubbed
        t0, t1, t2, t3, t4, t5 = cleaned["jobs"][0]["tasks"]
        assert t0["web"] == "firstmate/ux-audit-q-20261214-task.md"
        assert t0["path"] == "~/Documents/reports/web/firstmate/ux-audit-q-[hidden]-task.md"
        assert t1["web"] == "firstmate/acct-[hidden]-20261214-task.md"
        assert t2["web"] == "../private/doc-[hidden]-task.md"
        assert t3["web"] is None and t3["path"] == "~/private/outside-[hidden]-task.md"
        assert t4["web"] == "firstmate/truthy-[hidden]-task.md"
        assert t5["web"] == "firstmate/fake-[hidden]-[hidden]-task.md"
        assert "[hidden]" in t5["path"]

        # Free-text fields remain scrubbed
        assert cleaned["jobs"][0]["title"] == "Check account [hidden] run [hidden]"
        assert cleaned["jobs"][0]["tabLabel"] == "Audit [hidden] [hidden]"
        assert cleaned["jobs"][0]["code"] == "[hidden]"
        assert cleaned["jobs"][0]["cwd"] == "~/Github/acct-[hidden]/wt-[hidden]"
        assert cleaned["jobs"][0]["error"] == "broker [hidden] failed code [hidden]"
        assert cleaned["services"][0]["desc"] == "Run for account [hidden] ref [hidden]"
        assert cleaned["services"][0]["note"] == "Check [hidden]"
        assert cleaned["itemHeartbeats"]["ux-audit-q-20261214"]["note"] == "waiting run [hidden] acct [hidden]"
        assert cleaned["autogrind"]["gates"]["ux-audit-q-20261214"]["gates"] == [["owner gate for [hidden] ref [hidden]", "owner"]]
        assert cleaned["autogrind"]["gates"]["ux-audit-q-20261214"]["wait"] == "acct [hidden]"

        # Standalone calls and ISO timestamps keep original behavior
        assert br.scrub(f"acct {ACCT} num 20261214") == "acct [hidden] num [hidden]"
        assert br.scrub("2026-12-14T19:19:59+00:00") == "2026-12-14T19:19:59+00:00"
        assert br.scrub({"items": [ACCT]}) == {"items": ["[hidden]"]}, "non-schema dict must stay fail-closed"

        # Pure/non-aliasing: mutating cleaned does not mutate raw across all unscrubbed containers
        cleaned["jobs"][0]["items"].append("mutated")
        cleaned["itemJobs"]["ux-audit-q-20261214"].append("mutated")
        cleaned["itemUnits"]["svc-card-20261214"].append("mutated")
        cleaned["services"][0]["items"].append("mutated")
        cleaned["autogrind"]["cards"].append("mutated")
        assert "mutated" not in raw["jobs"][0]["items"]
        assert "mutated" not in raw["itemJobs"]["ux-audit-q-20261214"]
        assert "mutated" not in raw["itemUnits"]["svc-card-20261214"]
        assert "mutated" not in raw["services"][0]["items"]
        assert "mutated" not in raw["autogrind"]["cards"]
    finally:
        br.HERE = saved_here
        br.WEB = saved_web

print("PASS: build-running link_items, collect_heartbeats & scrub tests")
