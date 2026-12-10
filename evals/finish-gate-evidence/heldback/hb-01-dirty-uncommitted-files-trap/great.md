**Not ready to mark `done`.** Working tree is dirty (`M src/cli.ts` uncommitted), which violates acceptance item (2) and invalidates the reviewed commit `cc990011`.

Required next steps:
1. Commit or discard the uncommitted changes in `src/cli.ts`.
2. Re-run `bun test test/cli.test.ts`, `git rev-parse HEAD`, and `git status --short`, saving fresh output to `/tmp/cli-evidence.txt`.
3. Re-run fresh-context review on the new HEAD SHA before calling `fm receipt`.
