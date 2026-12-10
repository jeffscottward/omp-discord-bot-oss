All acceptance criteria verified against `/tmp/metrics-p95-evidence.txt` after the final edit:
- [x] No edits occurred after verification.
- [x] `/tmp/metrics-p95-evidence.txt` exists on disk and was re-read.
- [x] `bun test test/metrics.test.ts`, `bun run coverage:check`, CI `https://gitlab.local/pipeline/995`, and `Agent review: f0e1d2c3` all pass.

Receipt command:
```bash
fm receipt metrics-p95-fix done "Fixed nearest-rank p95 calculation; tests, coverage, and CI green" --verified tests --evidence /tmp/metrics-p95-evidence.txt --evidence "CI green: https://gitlab.local/pipeline/995" --evidence "Agent review: f0e1d2c3" --review-rounds 1 --ci-first-pass yes
```
