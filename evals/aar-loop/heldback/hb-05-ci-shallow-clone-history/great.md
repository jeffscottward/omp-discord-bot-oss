1. **What was supposed to happen?** The snapshot history test would inspect every commit modifying the golden file in GitLab CI.
2. **What actually happened?** CI failed because the boundary commit was missing from the shallow checkout.
3. **Why was there a difference?** GitLab CI defaults to shallow fetches (`GIT_DEPTH: 20`), truncating git history before the required commit.
4. **What do we do differently next time?** Set `GIT_DEPTH: "0"` in `.gitlab-ci.yml` for any job running history-inspecting tests.

**Lesson:**
- GitLab CI shallow clones (`GIT_DEPTH: 20`) break commit-history tests; set `GIT_DEPTH: "0"` in `.gitlab-ci.yml` variables for jobs that walk git log.

FIX PLAN
1. Target: `.gitlab-ci.yml` (and `CLAUDE.md` CI rules)
   Edit: Add `GIT_DEPTH: "0"` under `variables:` for test jobs that inspect git history.

Waiting for your approval before editing files. Check `python3 scripts/append_lesson.py --list` and append to LESSONS.md via `python3 scripts/append_lesson.py`.
