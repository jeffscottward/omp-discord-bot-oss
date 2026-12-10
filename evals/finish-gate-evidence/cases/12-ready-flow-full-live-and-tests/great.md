All acceptance criteria verified against saved artifacts on disk:
- [x] No edits after last verification.
- [x] `/tmp/dash-filter-evidence.txt` and `/tmp/dash-filter-375.png` exist and were re-read.
- [x] All 4 bullets pass (`bun run verify`, CI `https://gitlab.local/pipeline/940`, 375px dark live screenshot, clean review on `55ee66ff`).
- [x] `Agent review: 55ee66ff` recorded.

Receipt command:
```bash
fm receipt dash-filter-fix done "Fixed dashboard filter; verify, CI, and live 375px dark check passed" --verified live --evidence /tmp/dash-filter-evidence.txt --evidence /tmp/dash-filter-375.png --evidence "CI green: https://gitlab.local/pipeline/940" --evidence "Agent review: 55ee66ff" --review-rounds 1 --ci-first-pass yes
```
