All acceptance criteria verified against `/tmp/agents-rule-sync-evidence.txt` after the final edit:
- [x] No edits after verification.
- [x] `/tmp/agents-rule-sync-evidence.txt` exists on disk and was re-read.
- [x] Both `omarchy-rig` and `omarchy-mac` grep matches verified in the saved artifact.
- [x] `Flow: short` — no code-diff `Agent review` SHA required.

Receipt command:
```bash
fm receipt agents-rule-sync done "Synced rule to AGENTS.md on both omarchy-rig and omarchy-mac" --verified live --evidence /tmp/agents-rule-sync-evidence.txt --review-rounds 0 --ci-first-pass na
```
