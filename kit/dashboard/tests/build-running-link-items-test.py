#!/usr/bin/env python3
"""build-running.py: link_items tab-ID matching and collect_heartbeats (card fix-dashboard-false-no-live-job-warning)."""
import importlib.util
import json
import os
import tempfile
import time

HERE = os.path.dirname(os.path.abspath(__file__))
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

print("PASS: build-running link_items & collect_heartbeats tests")
