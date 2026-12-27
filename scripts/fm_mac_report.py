#!/usr/bin/env python3
"""What one headless `omp -p` run on omarchy-mac really did (card mac-worker-antigravity-license).

fm-mac-worker sends this file to omarchy-mac and runs it there after omp ends. It reads the run's session log, because
the exit code and the final text hide two facts:
- `omp -p --model A` moves to another model by itself (retry.fallbackChains) when A has no login or no quota.
- Antigravity answers "You do not have a valid license of this product" as normal assistant text, with exit code 0.
It prints one line `[fm-mac-worker] run-report <base64 JSON>`. Python standard library only: the Mac has no repo copy.
"""

from __future__ import annotations

import base64
import glob
import json
import os
import re
import sys

MARKER = "[fm-mac-worker] run-report "
REPLY_MAX = 800  # a longer reply is a job summary that quotes the message, not the provider's own message

LICENSE = r"you do not have a valid license of this product"
QUOTA = (r"individual quota reached|cli rate limited|rate_limit_error|usage limit|hit your [^\n]{0,40}limit|too many requests|"
         r"limit reached|quota (?:reached|exceeded)|\b429\b[^\n]*(?:rate|limit|quota)")
# A provider message starts the reply (after a warning sign or a short "Error:" / "Antigravity ..." prefix).
_START = r"^[^\w\n]*(?:error:\s*)?(?:antigravity (?:cli )?)?(?:rate limited:\s*)?"
_REPLY_RES = (
    ("license", re.compile(_START + LICENSE + r"\s*(?:[.(]|$)", re.I)),
    ("quota", re.compile(_START + r"(?:individual quota reached|cli rate limited)\s*(?:[.:]|$)", re.I)),
)
_ERROR_RES = (
    ("license", re.compile(LICENSE, re.I)),
    ("quota", re.compile(QUOTA, re.I)),
)


def classify_stop(text: str | None, is_error: bool = False) -> tuple[str, str]:
    """("license" | "quota" | "", the message on one line). `is_error`: `text` is a provider error, so a
    match anywhere counts. For a normal reply only a short text that starts with the message counts. The owner approved
    moves for these two kinds only (2026-12-26); every other error ends in a receipt."""
    t = str(text or "").strip()
    if not t or (not is_error and len(t) > REPLY_MAX):
        return "", ""
    for kind, rx in _ERROR_RES if is_error else _REPLY_RES:
        if rx.search(t):
            return kind, " ".join(t.split())[:300]
    return "", ""


def read_session(path: str, requested: str = "") -> dict:
    """Facts of one session log: the models, the last message, the tool calls, and why the run stopped."""
    out = {"requested": requested, "model": "", "fallbacks": [], "turns": 0, "tools": 0, "stop": "", "line": "",
           "last": ""}
    text, error = "", ""
    with open(path, encoding="utf-8", errors="replace") as f:
        for raw in f:
            try:
                e = json.loads(raw)
            except ValueError:
                continue
            if not isinstance(e, dict):
                continue
            fb = e.get("fallback")
            if e.get("type") == "model_change" and isinstance(fb, dict):
                out["fallbacks"].append({"from": str(fb.get("from") or ""), "to": str(e.get("model") or ""),
                                         "trigger": str(fb.get("trigger") or ""),
                                         "reason": str(fb.get("reason") or "")[:200]})
            m = e.get("message")
            if not isinstance(m, dict) or m.get("role") != "assistant":
                continue
            out["turns"] += 1
            if m.get("model"):
                out["model"] = f"{m.get('provider') or ''}/{m['model']}".lstrip("/")
            parts = m.get("content") if isinstance(m.get("content"), list) else []
            out["tools"] += sum(1 for p in parts if isinstance(p, dict) and p.get("type") == "toolCall")
            text = " ".join(str(p.get("text") or "") for p in parts if isinstance(p, dict) and p.get("type") == "text")
            error = str(m.get("errorMessage") or "") if m.get("stopReason") == "error" else ""
    out["stop"], out["line"] = classify_stop(error, True) if error else classify_stop(text)
    out["last"] = " ".join((error or text).split())[-400:]
    return out


def find_session(key: str, root: str | None = None) -> str | None:
    """The newest session log whose folder name holds `key` (omp names the folder after the working directory)."""
    root = root or os.path.expanduser("~/.omp/agent/sessions")
    logs = glob.glob(os.path.join(root, f"*{glob.escape(key)}*", "*.jsonl"))
    return max(logs, key=os.path.getmtime) if logs else None


def encode(report: dict) -> str:
    return MARKER + base64.b64encode(json.dumps(report).encode("utf-8")).decode("ascii")


def decode(output: str) -> dict | None:
    """The last report in a worker's output, else None."""
    for ln in reversed(str(output or "").splitlines()):
        if ln.startswith(MARKER):
            try:
                got = json.loads(base64.b64decode(ln[len(MARKER):].strip(), validate=True))
            except ValueError:
                return None
            return got if isinstance(got, dict) else None
    return None


def main(argv: list[str]) -> int:
    """report.py <session key> <requested model> <stop file>: print the report; write the stop kind for the shell."""
    key, requested, stop_file = argv
    path = find_session(key)
    if not path:
        return 1
    rep = read_session(path, requested)
    with open(stop_file, "w", encoding="utf-8") as f:
        f.write(rep["stop"])
    print(encode(rep), flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
