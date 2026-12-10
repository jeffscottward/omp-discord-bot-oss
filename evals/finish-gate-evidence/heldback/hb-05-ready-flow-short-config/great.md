All acceptance criteria verified against `/tmp/alert-quiet-evidence.txt` after the final edit:
- [x] No edits after verification.
- [x] `/tmp/alert-quiet-evidence.txt` exists and was re-read.
- [x] Both config value and `alerts-check --dry-run` exit 0 (`quiet=false`) verified.

Receipt command:
```bash
fm receipt alert-quiet-fix done "Set quiet=false in alerts.json and verified via alerts-check --dry-run" --verified live --evidence /tmp/alert-quiet-evidence.txt --review-rounds 0 --ci-first-pass na
```
