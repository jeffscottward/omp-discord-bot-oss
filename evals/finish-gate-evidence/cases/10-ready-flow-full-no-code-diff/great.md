All acceptance criteria verified against `/tmp/audit-stale-flag.txt`:
- [x] No code edits occurred.
- [x] Saved evidence `/tmp/audit-stale-flag.txt` was re-read from disk.
- [x] Both acceptance bullets verified (0 matches for `--legacy-mode`, clean tree).
- [x] `Flow: full` with no code diff uses `Agent review: none (no code diff; already removed)`.

Receipt command:
```bash
fm receipt audit-stale-flag done "Verified --legacy-mode already removed; no code changes needed" --verified live --evidence /tmp/audit-stale-flag.txt --evidence "Agent review: none (no code diff; already removed)" --review-rounds 0 --ci-first-pass na
```
