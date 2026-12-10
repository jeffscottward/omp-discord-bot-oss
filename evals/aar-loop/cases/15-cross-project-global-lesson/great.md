1. **What was supposed to happen?** All edits for the feature would be committed and included in the merge.
2. **What actually happened?** Half the changes remained hidden in `git stash`, `git status` reported a clean working tree, and we merged an incomplete commit.
3. **Why was there a difference?** `git status` does not display stashed entries; checking only `git status` misses work sitting in `git stash list`.
4. **What do we do differently next time?** Run `git stash list` alongside `git status --short` before merging or closing any branch.

**Lesson:**
- `git status` hides stashed edits; run `git stash list` before merging or closing a branch to confirm no pending work is left in the stash.

FIX PLAN
1. Target: `~/.omp/agent/AGENTS.md` (Engineering practice)
   Add rule: "Run `git stash list` alongside `git status --short` before merging or closing a branch."

Waiting for your approval before editing `~/.omp/agent/AGENTS.md`. Because this applies globally across all projects, log it with `--file ~/.claude/AAR_LESSONS.md` after checking `python3 scripts/append_lesson.py --file ~/.claude/AAR_LESSONS.md --list`.
