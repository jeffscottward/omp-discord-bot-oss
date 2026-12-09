#!/usr/bin/env python3
"""Deadline check for a pending restart-when-idle (lesson 2026-10-19: a waiter can give up after 2 h while a long
job keeps the bot busy). Usage: restart-deadline-check.py <rev> <card-id>
If the running bot started before <rev> was committed, post one line to #omp-alerts and mark the card."""
import json, subprocess, sys, urllib.request

rev, card = sys.argv[1], sys.argv[2]
repo = "/home/owner/Github/tools/omp-discord-bot"
commit_ts = int(subprocess.run(["git", "-C", repo, "show", "-s", "--format=%ct", rev], capture_output=True, text=True).stdout.strip())
mono = subprocess.run(["systemctl", "--user", "show", "omp-discord-bot", "-p", "ActiveEnterTimestamp", "--value"], capture_output=True, text=True).stdout.strip()
started = int(subprocess.run(["date", "-d", mono, "+%s"], capture_output=True, text=True).stdout.strip() or 0)
if started >= commit_ts:
    print(f"ok: bot started {mono}, after {rev}")
    sys.exit(0)
text = f"⚠️ Bot restart for {rev} did not happen (the bot stayed busy; the idle waiter gave up). New code is not loaded. Card {card}."
req = urllib.request.Request("http://127.0.0.1:47821/post", data=json.dumps({"channel": "omp-alerts", "text": text}).encode(),
                             headers={"Content-Type": "application/json"}, method="POST")
try:
    urllib.request.urlopen(req, timeout=15)
except Exception as e:
    print("post failed:", e)
subprocess.run([f"/home/owner/.local/bin/fm", "set", card, "partial", f"restart for {rev} gave up; needs a restart"])
print("alerted")
