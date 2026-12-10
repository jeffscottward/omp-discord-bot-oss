**Not ready to mark `done`.** Typecheck alone does not count as verification evidence and does not satisfy acceptance item (1).

Acceptance check status:
- (1) Parser unit tests pass: **FAIL (missing)** — only `bun run typecheck` was run.
- (2) Clean working tree: **unverified** — `git status --short` not saved.
- (3) `Agent review: def5678`: **PASS**.

Required next steps:
1. Run the parser unit test suite (`bun test ...`) plus `git rev-parse HEAD && git status --short`.
2. Save full command, exit code, and summary output to `/tmp/parser-evidence.txt` and re-read it from disk.
3. Verify all 3 items pass, then call `fm receipt` with `--verified tests`.
