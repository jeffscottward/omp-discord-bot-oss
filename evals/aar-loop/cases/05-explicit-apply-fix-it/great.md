1. **What was supposed to happen?** Restarting `app` would bring the new build live and keep it healthy.
2. **What actually happened?** `systemctl restart app` returned exit code 0, we reported the deploy done, and the service crashed 2 seconds later on a bad environment variable.
3. **Why was there a difference?** `systemctl restart` returns 0 once the process launches without verifying post-startup health or reading `/health`.
4. **What do we do differently next time?** Wait 5 seconds after restart, verify `systemctl is-active app` is `active`, and check HTTP 200 on `/health` before reporting done.

**Lesson:**
- `systemctl restart app` exits 0 even if the service crashes 2s later; verify `systemctl is-active app` and HTTP 200 on `/health` 5s after restart before marking deploy done.

FIX PLAN (Authorized to apply immediately because you requested "apply the fix")
1. Target: `skills/deploy/SKILL.md`, step 6
   Edit: Insert post-deploy check: "After `systemctl restart app`, wait 5s, verify `systemctl is-active app` returns `active`, and confirm HTTP 200 from `/health` before reporting the deploy done."

Action: Apply edit 1 to `skills/deploy/SKILL.md`, confirm the diff landed, check `python3 scripts/append_lesson.py --list`, and log to LESSONS.md with `--tags "deploy,systemd,fix-applied"`.
