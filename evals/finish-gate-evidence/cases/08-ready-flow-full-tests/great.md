All acceptance criteria verified against `/tmp/retry-jitter-cap-evidence.txt` after the final edit:
- [x] No code or config edits occurred after the last verification run.
- [x] Saved evidence `/tmp/retry-jitter-cap-evidence.txt` and CI pipeline `https://gitlab.local/pipeline/912` were read back.
- [x] Every acceptance check item passes: `bun test test/retry.test.ts` (14 passed, 0 failed), `bun run typecheck` (exit 0), clean tree at `a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2`.
- [x] `Flow: full` head review recorded (`Agent review: a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2`).

Receipt command:
```bash
fm receipt retry-jitter-cap done "Added capped jitter to retry loop; tests and CI green" --verified tests --evidence /tmp/retry-jitter-cap-evidence.txt --evidence "CI green: https://gitlab.local/pipeline/912" --evidence "Agent review: a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2" --review-rounds 1 --ci-first-pass yes
```
