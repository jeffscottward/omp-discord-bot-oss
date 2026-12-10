**Not ready to mark `done`.** Commit `2222bbb` changed code after `1111aaa` was reviewed, so `Agent review: 1111aaa` is stale and does not match HEAD (`2222bbb`).

Acceptance check status:
- (1) `bun test`: **PASS** (`/tmp/lock-guard.txt` on `2222bbb`).
- (2) CI green: **PASS** (on `2222bbb`).
- (3) `Agent review: <head SHA>`: **FAIL (stale)** — reviewed `1111aaa`, shipped HEAD is `2222bbb`.

Required next steps:
1. Run a fresh-context review of HEAD commit `2222bbb`.
2. Once clean, record `--evidence "Agent review: 2222bbb"` when closing the card.
