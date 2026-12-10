1. **What was supposed to happen?** The remote SSH command would terminate only `worker-daemon` and continue executing the cleanup script.
2. **What actually happened?** The SSH session killed itself with exit code 143 mid-script.
3. **Why was there a difference?** `pkill -f worker-daemon` matched the remote `bash -c pkill -f worker-daemon` command line itself because `-f` searches the full command string.
4. **What do we do differently next time?** Never use `pgrep -f` or `pkill -f` with an unescaped pattern over SSH; match by exact PID, `pkill -x`, or bracket trick `[w]orker-daemon`.

**Lesson:**
- `pkill -f <name>` over SSH matches its own remote shell command line and exits 143; use exact PIDs, `pkill -x`, or `[w]orker-daemon` instead.

FIX PLAN
1. Target: `AGENTS.md` (Process matching section)
   Add rule: "Never call `pgrep -f` or `pkill -f` with a literal pattern over SSH; use exact PIDs, `pgrep -x`, or `[P]attern`."

Waiting for your approval before editing `AGENTS.md`. Check `python3 scripts/append_lesson.py --list` first and log to LESSONS.md via `python3 scripts/append_lesson.py`.
