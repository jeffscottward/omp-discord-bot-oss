#!/usr/bin/env python3
"""Unit tests for card-append-answers: fm receipt done, append-answer, multiple answers, and fm-autoclear."""
import json
import os
import subprocess
import sys
import tempfile
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
FM = str(ROOT / "bin" / "fm")
AUTOCLEAR = str(ROOT / "bin" / "fm-autoclear")


def run_fm(env, *args):
    return subprocess.run([FM, *args], env=env, capture_output=True, text=True)


def make_env(tmp):
    items_path = Path(tmp) / "items.json"
    items_path.write_text(json.dumps({
        "updated": "2026-12-01 20:00 EST",
        "items": [
            {
                "id": "card-report",
                "t": "Blueprint cancellation vs Barbera report",
                "area": "example-org",
                "s": "running",
                "n": "working on report",
                "changed": "2026-12-01 19:00",
                "cts": 1700000000000,
                "by": "fm",
            },
            {
                "id": "card-autoclear",
                "t": "Autoclear receipt card",
                "area": "tools",
                "s": "running",
                "n": "working",
                "changed": "2026-12-01 19:00",
                "cts": 1700000000000,
                "by": "fm",
            },
        ],
    }))
    env = dict(os.environ)
    env["FM_ITEMS"] = str(items_path)
    env["FM_OUTCOME_LOG"] = "0"
    env["FM_COORD_DISABLE"] = "1"
    return env, items_path


def load_card(items_path, cid):
    d = json.loads(items_path.read_text())
    return next(x for x in d["items"] if x["id"] == cid)


def test_receipt_done_appends_and_preserves_history():
    with tempfile.TemporaryDirectory() as tmp:
        env, items_path = make_env(tmp)
        # First done receipt with report URL + PDF path
        r1 = run_fm(
            env, "receipt", "card-report", "done",
            "3 answered, 3 partly, 4 not covered; thin deals fit",
            "--verified", "tests",
            "--evidence", "https://omarchy-rig.tail000000.ts.net/reports/example-org-blueprint-double-close/",
            "--evidence", "/home/owner/Documents/reports/example-org/blueprint-double-close-report.pdf",
            "--decisions-none",
        )
        assert r1.returncode == 0, f"r1 failed: {r1.stderr}\n{r1.stdout}"
        c1 = load_card(items_path, "card-report")
        ans1 = c1.get("answers") or []
        assert len(ans1) == 1, f"expected 1 answer, got {ans1}"
        assert ans1[0]["summary"] == "3 answered, 3 partly, 4 not covered; thin deals fit"
        assert ans1[0]["links"] == ["https://omarchy-rig.example-tailnet.ts.net/reports/example-org-blueprint-double-close/"]
        assert ans1[0]["artifacts"] == ["/home/owner/Documents/reports/example-org/blueprint-double-close-report.pdf"]
        assert c1.get("l") == "https://omarchy-rig.example-tailnet.ts.net/reports/example-org-blueprint-double-close/"

        # Second done receipt appends without clobbering the first
        time.sleep(0.05)
        r2 = run_fm(
            env, "receipt", "card-report", "done",
            "Added follow-up addendum with state fee table",
            "--verified", "live",
            "--evidence", "https://omarchy-rig.example-tailnet.ts.net/reports/example-org-blueprint-double-close/addendum.html",
            "--decisions-none",
        )
        assert r2.returncode == 0, f"r2 failed: {r2.stderr}\n{r2.stdout}"
        c2 = load_card(items_path, "card-report")
        ans2 = c2.get("answers") or []
        assert len(ans2) == 2, f"expected 2 answers, got {ans2}"
        assert ans2[0]["summary"] == "3 answered, 3 partly, 4 not covered; thin deals fit"
        assert ans2[1]["summary"] == "Added follow-up addendum with state fee table"
        assert ans2[1]["links"] == ["https://omarchy-rig.example-tailnet.ts.net/reports/example-org-blueprint-double-close/addendum.html"]
        # Existing `l` is preserved (not overwritten)
        assert c2.get("l") == "https://omarchy-rig.example-tailnet.ts.net/reports/example-org-blueprint-double-close/"

        # Deduplication via append-answer with same tsMs
        dup = run_fm(env, "append-answer", "card-report", json.dumps(ans2[0]))
        assert dup.returncode == 0, dup.stderr
        assert "already recorded" in dup.stdout
        c3 = load_card(items_path, "card-report")
        assert len(c3.get("answers") or []) == 2

        # Unsafe URL schemes (javascript:, data:) and non-list links are sanitized
        bad = run_fm(env, "append-answer", "card-autoclear", json.dumps({
            "ts": "2026-12-01T21:10:00-0500",
            "tsMs": 1796177400000,
            "summary": "Sanitize test",
            "links": ["javascript:alert(1)", "data:text/html,hi", "https://example.com/ok"],
        }))
        assert bad.returncode == 0, bad.stderr
        ca = load_card(items_path, "card-autoclear")
        assert ca["answers"][0]["links"] == ["https://example.com/ok"], ca["answers"]
        assert ca.get("l") == "https://example.com/ok"


def test_autoclear_apply_receipt_emits_append_answer():
    # Import apply_receipt from fm-autoclear and verify it emits append-answer once and skips when tsMs already present
    import importlib.machinery
    import importlib.util
    loader = importlib.machinery.SourceFileLoader("fm_autoclear_mod", AUTOCLEAR)
    spec = importlib.util.spec_from_loader(loader.name, loader)
    mod = importlib.util.module_from_spec(spec)
    loader.exec_module(mod)

    rms = int(time.time() * 1000)
    rec = {
        "card": "card-autoclear",
        "result": "done",
        "summary": "Shipped report",
        "evidence": ["https://omarchy-rig.example-tailnet.ts.net/reports/demo/", "/tmp/demo.pdf"],
        "verified": "tests",
        "ts": "2026-12-01T21:00:00-0500",
        "tsMs": rms,
        "pane": "wB:p1",
    }
    it = {"id": "card-autoclear", "s": "running", "cts": 1700000000000}
    acts = mod.r11(it, rec, rms)
    aa = [a for a in acts if a[0] == "append-answer"]
    assert len(aa) == 1, f"expected 1 append-answer action, got {acts}"
    payload = json.loads(aa[0][1][1])
    assert payload["summary"] == "Shipped report"
    assert payload["links"] == ["https://omarchy-rig.example-tailnet.ts.net/reports/demo/"]
    assert payload["artifacts"] == ["/tmp/demo.pdf"]

    # If answer with same tsMs is already on the card, fm-autoclear does not emit a duplicate append-answer
    it_with = dict(it, answers=[payload])
    acts2 = mod.r11(it_with, rec, rms)
    assert not any(a[0] == "append-answer" for a in acts2), f"unexpected duplicate append-answer: {acts2}"


if __name__ == "__main__":
    test_receipt_done_appends_and_preserves_history()
    print("ok   fm receipt done appends structured answers + preserves multiple + dedupes")
    test_autoclear_apply_receipt_emits_append_answer()
    print("ok   fm-autoclear emits append-answer idempotently")
    print("PASS: card-answers unit tests, 0 failed")
