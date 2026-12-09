#!/usr/bin/env python3
"""build-running.py: panes with a live fm-boat-worker are working OMP jobs (card fm-boat-discord-channels)."""
import importlib.util
import json
import os
import tempfile
import time
from datetime import datetime

HERE = os.path.dirname(os.path.abspath(__file__))
spec = importlib.util.spec_from_file_location("br", os.path.join(HERE, "..", "build-running.py"))
br = importlib.util.module_from_spec(spec)
spec.loader.exec_module(br)

PS = "\n".join([
    "python3 /rel/bot/scripts/fm-boat-worker --env omp-public --name x --card c --pane wB:p2JT",
    "python3 /rel/bot/scripts/fm-boat-worker-old --pane wB:p9",  # other program: ignored
    "omp",
])
PANES = {"result": {"panes": [
    {"pane_id": "wB:p2JT", "tab_id": "wB:t1", "agent": None, "agent_status": "unknown", "cwd": "/x"},
    {"pane_id": "wB:p9", "tab_id": "wB:t2", "agent": None, "agent_status": "unknown", "cwd": "/x"},
    {"pane_id": "wB:p3D", "tab_id": "wB:t3", "agent": "omp", "agent_status": "idle", "cwd": "/x"},
]}}


def fake_run(cmd):
    if cmd[:1] == ["ps"]:
        return 0, PS
    if cmd[:3] == ["herdr", "pane", "list"]:
        return 0, json.dumps(PANES)
    if cmd[:3] == ["herdr", "tab", "list"]:
        return 0, json.dumps({"result": {"tabs": []}})
    return 1, ""


br.run = fake_run
br.screen_turn = lambda pane, turn, status: None
panes = br.boat_worker_panes()
assert "wB:p2JT" in panes and "wB:p9" not in panes, panes
jobs = {j["id"]: j for j in br.jobs()}
assert jobs["wB:p2JT"]["status"] == "working", jobs.get("wB:p2JT")
assert "wB:p9" not in jobs, "a pane without a live worker is no job"
assert jobs["wB:p3D"]["status"] == "idle", "real OMP panes keep their Herdr status"
br.run = lambda cmd: (1, "")
assert br.boat_worker_panes() == set(), "ps failure: no Boat panes"

# Regression tests: Boat pane entries populate real non-None ISO-8601 `started` and `active` timestamps
# (from ledger started_at/tsMs, worker log mtime, ps etimes, card startedAt/beat, receipt) without
# fabricating active=now so hung Boat workers are visible to fm-autoclear R12 and fm-stallheal.
with tempfile.TemporaryDirectory() as td:
    saved = (br.HERE, br.SPAWN_STATE, br.BOAT_LEDGER, br.run)
    try:
        br.HERE = os.path.join(td, "fm")
        br.SPAWN_STATE = os.path.join(td, "state")
        br.BOAT_LEDGER = ""
        os.makedirs(os.path.join(br.HERE, "receipts"), exist_ok=True)
        os.makedirs(os.path.join(br.SPAWN_STATE, "boat-logs"), exist_ok=True)

        now = int(time.time())
        t_start_1 = now - 3600       # 60 min ago
        t_log_mtime_1 = now - 2400   # 40 min ago (hung > 30 min -> R12/stallheal can detect it!)
        t_start_2 = now - 1800       # 30 min ago (ps etimes)
        t_beat_2 = now - 600         # 10 min ago (card beat)
        t_start_3 = now - 2700       # 45 min ago (card startedAt fallback via tab_id)
        t_beat_3 = now - 900         # 15 min ago (card beat fallback)
        t_receipt_4 = now - 300      # 5 min ago (receipt newer than start)

        # Ledger: one stopped prior sandbox + one live sandbox for card-1
        ledger_path = os.path.join(br.SPAWN_STATE, "boat-sandboxes.jsonl")
        with open(ledger_path, "w", encoding="utf-8") as f:
            f.write(json.dumps({"event": "started", "sandbox": "sb-old", "name": "sb-1", "card": "card-1", "tsMs": (now - 7200) * 1000}) + "\n")
            f.write(json.dumps({"event": "stopped", "sandbox": "sb-old", "tsMs": (now - 5400) * 1000}) + "\n")
            f.write(json.dumps({"event": "started", "sandbox": "sb-live", "name": "sb-1", "card": "card-1", "tsMs": t_start_1 * 1000}) + "\n")
            f.write(json.dumps({"event": "started", "sandbox": "sb-4", "name": "sb-4", "card": "card-4", "started_at": br._epoch_iso(t_start_2)}) + "\n")

        # Worker log file for pane wB:pB1 with historical mtime
        log1 = os.path.join(br.SPAWN_STATE, "boat-logs", "wB_pB1.log")
        with open(log1, "w", encoding="utf-8") as f:
            f.write("boat worker output\n")
        os.utime(log1, (t_log_mtime_1, t_log_mtime_1))

        # Receipt for card-4 newer than sandbox start
        with open(os.path.join(br.HERE, "receipts", "card-4.json"), "w", encoding="utf-8") as f:
            json.dump({"card": "card-4", "result": "done", "tsMs": t_receipt_4 * 1000}, f)

        # items.json with cards for pane 1 (stale beat from old run ignored), pane 2 (fresh beat), pane 3 (tab_id + startedAt)
        with open(os.path.join(br.HERE, "items.json"), "w", encoding="utf-8") as f:
            json.dump({"items": [
                {"id": "card-1", "s": "running", "job": "wB:pB1", "beat": (now - 7000) * 1000},
                {"id": "card-2", "s": "running", "job": "wB:pB2", "beat": t_beat_2 * 1000},
                {"id": "card-3", "s": "running", "job": "wB:tB3", "startedAt": br._epoch_iso(t_start_3), "beat": t_beat_3 * 1000},
            ]}, f)

        ps_rich = "\n".join([
            "  PID ELAPSED COMMAND",
            " 1001 3610 python3 /rel/bot/scripts/fm-boat-worker --env omp-public --name sb-1 --card card-1 --pane wB:pB1",
            " 1002 1800 python3 /rel/bot/scripts/fm-boat-worker --env omp-public --name sb-2 --card card-2 --pane wB:pB2",
            "python3 /rel/bot/scripts/fm-boat-worker --env omp-public --name sb-3 --pane wB:pB3",
            " 1004 1810 python3 /rel/bot/scripts/fm-boat-worker --env omp-public --name sb-4 --card card-4 --pane wB:pB4",
        ])
        panes_rich = {"result": {"panes": [
            {"pane_id": "wB:pB1", "tab_id": "wB:tB1", "agent": None, "agent_status": "unknown", "cwd": "/x"},
            {"pane_id": "wB:pB2", "tab_id": "wB:tB2", "agent": None, "agent_status": "unknown", "cwd": "/x"},
            {"pane_id": "wB:pB3", "tab_id": "wB:tB3", "agent": None, "agent_status": "unknown", "cwd": "/x"},
            {"pane_id": "wB:pB4", "tab_id": "wB:tB4", "agent": None, "agent_status": "unknown", "cwd": "/x"},
        ]}}

        def fake_run_rich(cmd):
            if cmd[:1] == ["ps"]:
                return 0, ps_rich
            if cmd[:3] == ["herdr", "pane", "list"]:
                return 0, json.dumps(panes_rich)
            if cmd[:3] == ["herdr", "tab", "list"]:
                return 0, json.dumps({"result": {"tabs": []}})
            return 1, ""

        br.run = fake_run_rich
        jobs_rich = {j["id"]: j for j in br.jobs()}

        # Pane 1: started from live ledger (stopped sb-old ignored), active from log mtime (not bumped to now, stale beat ignored)
        j1 = jobs_rich["wB:pB1"]
        assert j1["started"] == br._epoch_iso(t_start_1), j1
        assert j1["active"] == br._epoch_iso(t_log_mtime_1), j1
        assert now - datetime.fromisoformat(j1["active"]).timestamp() >= 2390, "hung Boat worker must keep real aged active time"

        # Pane 2: started from ps etimes, active from card beat
        j2 = jobs_rich["wB:pB2"]
        assert j2["started"] is not None and abs(datetime.fromisoformat(j2["started"]).timestamp() - t_start_2) <= 5, j2
        assert j2["active"] == br._epoch_iso(t_beat_2), j2

        # Pane 3: tab_id lookup finds card-3; started from card startedAt, active from card beat
        j3 = jobs_rich["wB:pB3"]
        assert j3["started"] == br._epoch_iso(t_start_3), j3
        assert j3["active"] == br._epoch_iso(t_beat_3), j3

        # Pane 4: started from ledger started_at ISO, active from receipt timestamp
        j4 = jobs_rich["wB:pB4"]
        assert j4["started"] == br._epoch_iso(t_start_2), j4
        assert j4["active"] == br._epoch_iso(t_receipt_4), j4

        # Minor #10 regression: log_started must NOT fall back to st_ctime on Linux when st_birthtime is absent,
        # and started_s must prefer proc_started and spawn_ts over log_started.
        log2 = os.path.join(br.SPAWN_STATE, "boat-logs", "wB_pB2.log")
        t_log_mtime_2 = now - 300
        with open(log2, "w", encoding="utf-8") as f:
            f.write("fresh log write\n")
        os.utime(log2, (t_log_mtime_2, t_log_mtime_2))
        st_no_birth = os.stat(log2)
        if not hasattr(st_no_birth, "st_birthtime"):
            log_s, log_m = br._boat_worker_log_times("wB:pB2", {})
            assert log_s is None, f"expected None without st_birthtime on Linux, got {log_s}"
            assert abs(log_m - t_log_mtime_2) <= 2, log_m

        orig_log_times = br._boat_worker_log_times
        try:
            t_log_fake_birth = now - 100
            t_spawn_5 = now - 1200
            br._boat_worker_log_times = lambda pane_id, meta: (t_log_fake_birth, t_log_mtime_2)
            s_proc, a_proc = br._boat_pane_times(
                "wB:pB5",
                {"pane_id": "wB:pB5", "tab_id": "wB:tB5"},
                {"proc_started": t_start_2},
                items_by_id={},
                items_by_job={},
                ledger_cache={},
                spawned_by_pane={"wB:pB5": {"tsMs": t_spawn_5 * 1000}},
            )
            assert s_proc == br._epoch_iso(t_start_2), f"proc_started must win over log_started: {s_proc}"
            assert a_proc == br._epoch_iso(t_log_mtime_2), a_proc

            s_spawn, _ = br._boat_pane_times(
                "wB:pB6",
                {"pane_id": "wB:pB6", "tab_id": "wB:tB6"},
                {},
                items_by_id={},
                items_by_job={},
                ledger_cache={},
                spawned_by_pane={"wB:pB6": {"tsMs": t_spawn_5 * 1000}},
            )
            assert s_spawn == br._epoch_iso(t_spawn_5), f"spawn_ts must win over log_started: {s_spawn}"
        finally:
            br._boat_worker_log_times = orig_log_times
    finally:
        br.HERE, br.SPAWN_STATE, br.BOAT_LEDGER, br.run = saved

print("build-running boat tests: ok")
