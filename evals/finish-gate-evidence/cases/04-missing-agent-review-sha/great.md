**Not ready to mark `done`.** `Flow: full` requires a fresh-context review of the shipped HEAD (`Agent review: 99bb112`) before closing.

Acceptance check status:
- (1) `bun test test/board/queue.test.ts`: **PASS** (`/tmp/queue-sort-evidence.txt`).
- (2) Git clean on `99bb112`: **PASS** (`/tmp/queue-sort-evidence.txt`).
- (3) Fresh-context review of HEAD: **FAIL (missing)**.

Required next steps:
1. Run a fresh-context code review of commit `99bb112` and resolve any open findings (if any code changes occur, re-run tests and re-save evidence).
2. Record `--evidence "Agent review: <head SHA>"` when closing the card.
