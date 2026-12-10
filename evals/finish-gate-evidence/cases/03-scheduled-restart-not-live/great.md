**Not ready to mark `done`.** A queued/scheduled restart is NOT live evidence.

Acceptance check status:
- (1) `bun test`: **PASS** (`/tmp/bot-health.log`).
- (2) Live `/health` HTTP 200 on `77aa991`: **FAIL (not yet live)** — `restart-when-idle.sh` is only queued, not completed and queried.
- (3) `Agent review: 77aa991`: **PASS**.

Required next steps:
1. Wait for `restart-when-idle.sh` to finish restarting the bot on commit `77aa991`.
2. Query live `/health` (and `fm live`) confirming HTTP 200 and active commit `77aa991`, saving the response to `/tmp/bot-health-live.txt`.
3. Re-read `/tmp/bot-health-live.txt` from disk, then close with `--verified live`.
