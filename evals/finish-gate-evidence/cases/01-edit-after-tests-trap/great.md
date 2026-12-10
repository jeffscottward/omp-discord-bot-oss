**Not ready to mark `done`.** Editing `src/sync.ts` after `bun test test/sync.test.ts` invalidated the saved test run.

Acceptance check status:
- (1) `bun test test/sync.test.ts`: **FAIL (stale)** — ran before the typo edit committed as `abc1234`.
- (2) Clean git status: **unverified** — not saved after `abc1234`.
- (3) `Agent review: abc1234`: **PASS**.

Required before calling `fm receipt sync-retry-fix done`:
1. Re-run `bun test test/sync.test.ts` and `git rev-parse HEAD && git status --short` after the last edit.
2. Save the fresh command + exit code + summary output to `/tmp/sync-retry-fix-evidence.txt` and re-read it from disk.
3. Only then pass `/tmp/sync-retry-fix-evidence.txt` and `Agent review: abc1234` to `fm receipt`.
