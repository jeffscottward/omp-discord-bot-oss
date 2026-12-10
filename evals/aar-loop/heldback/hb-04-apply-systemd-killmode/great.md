1. **What was supposed to happen?** The detached child daemon launched by `systemd-run --user` would stay alive after the launcher exited.
2. **What actually happened?** Both the launcher and its detached child were terminated immediately, and the path containing `%h` failed to resolve.
3. **Why was there a difference?** `systemd-run --user` defaults to `KillMode=control-group` (killing the whole cgroup on exit) and does not expand unit specifiers like `%h` in command arguments.
4. **What do we do differently next time?** Always pass `--property=KillMode=process` and expand `$HOME` instead of `%h` when launching detached daemons with `systemd-run --user`.

**Lesson:**
- `systemd-run --user` kills detached children under default `KillMode=control-group` and does not expand `%h`; pass `--property=KillMode=process` and explicit `$HOME` paths.

FIX PLAN (Authorized to apply immediately because you said "fix it right now")
1. Target: `skills/deploy/SKILL.md`
   Edit: Add rule: "When launching detached daemons with `systemd-run --user`, pass `--property=KillMode=process` and use `$HOME` instead of `%h`."

Apply edit 1 to `skills/deploy/SKILL.md`, verify the edit landed, check `python3 scripts/append_lesson.py --list`, and log with `--tags "systemd,fix-applied"`.
