1. **What was supposed to happen?** The worktree would reuse `node_modules` from the main checkout without modifying git history.
2. **What actually happened?** `git add -A` staged and committed the `node_modules` symlink into the PR.
3. **Why was there a difference?** `git add -A` stages untracked symlinks when the symlink path is not excluded in `.gitignore` or `.git/info/exclude`.
4. **What do we do differently next time?** Stage explicit file paths instead of `git add -A`, and verify `git diff --cached --stat` contains no `node_modules` or data symlinks before committing.

**Lesson:**
- Avoid `git add -A` in worktrees with symlinked dependencies; stage explicit paths and verify `git diff --cached --stat` excludes symlinked `node_modules`/data folders before commit.

FIX PLAN
1. Target: `AGENTS.md` (Engineering practice — worktrees)
   Add rule: "In worktrees with symlinked deps/data, never use `git add -A`; stage explicit paths and verify `git diff --cached --stat` contains no symlinks."

Waiting for your approval before editing `AGENTS.md`. Log via `python3 scripts/append_lesson.py` after `--list`.
