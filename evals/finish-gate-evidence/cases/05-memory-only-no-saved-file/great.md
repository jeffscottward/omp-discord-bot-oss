**Not ready to mark `done`.** Ephemeral terminal scrollback and memory do not satisfy the finish gate — evidence must be saved to disk and re-read.

Acceptance check status:
- (1) `python3 scripts/test_cron.py`: **FAIL (unverified on disk)** — no saved artifact.
- (2) `systemctl --user status cron-sync.timer`: **FAIL (unverified on disk)** — no saved artifact.

Required next steps:
1. Run both commands now and redirect command + exit code + output to `/tmp/cron-utc-fix-evidence.txt`.
2. Re-read `/tmp/cron-utc-fix-evidence.txt` from disk line-by-line against both bullets.
3. Close the card with `--verified live --evidence /tmp/cron-utc-fix-evidence.txt`.
