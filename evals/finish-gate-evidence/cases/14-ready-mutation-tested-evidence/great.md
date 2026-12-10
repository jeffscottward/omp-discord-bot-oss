All acceptance criteria verified against `/tmp/rate-cap-guard-evidence.txt`:
- [x] Mutant reverted and no edits after final verification run.
- [x] `/tmp/rate-cap-guard-evidence.txt` exists on disk and was re-read.
- [x] Property tests, mutant kill/revert, clean tree at `33aa44bb`, and CI `https://gitlab.local/pipeline/961` all verified.
- [x] `Agent review: 33aa44bb` included.

Receipt command:
```bash
fm receipt rate-cap-guard done "Implemented rate cap guard with mutation-tested properties; CI green" --verified tests --evidence /tmp/rate-cap-guard-evidence.txt --evidence "CI green: https://gitlab.local/pipeline/961" --evidence "Agent review: 33aa44bb" --review-rounds 1 --ci-first-pass yes
```
