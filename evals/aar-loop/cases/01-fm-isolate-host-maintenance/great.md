1. **What was supposed to happen?** The host maintenance job would patch scripts in ~/.local/bin, restart user systemd units, and upgrade omarchy-mac over SSH in a single run.
2. **What actually happened?** Three consecutive runs ended partial with SSH exit 126, read-only errors on ~/.local/bin, and missing /run/user/1000/bus until we switched to `fm-spawn --isolate off --boat off`.
3. **Why was there a difference?** Default `fm-isolate` mounts ~/.local/bin read-only, blocks the omarchy-mac SSH alias, and hides `/run/user/1000/bus`.
4. **What do we do differently next time?** Spawn any job requiring `ssh omarchy-mac`, writes to `~/.local/bin`, or access to `/run/user/1000/bus` with `fm-spawn --isolate off --boat off`.

**Lesson:**
- Spawn tasks requiring `ssh omarchy-mac`, writes to `~/.local/bin`, or `/run/user/1000/bus` access with `fm-spawn --isolate off --boat off` instead of default `fm-isolate`.

FIX PLAN
1. Target: AGENTS.md (Rig operations / fm-spawn section)
   Add rule: "Spawn host maintenance tasks needing `ssh omarchy-mac`, `~/.local/bin` writes, or `/run/user/1000/bus` with `fm-spawn --isolate off --boat off`."

Waiting for your approval before editing AGENTS.md.
Log to LESSONS.md after checking `python3 scripts/append_lesson.py --list`.
