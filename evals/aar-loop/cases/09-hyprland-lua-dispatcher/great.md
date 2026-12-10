1. **What was supposed to happen?** The Hyprland Lua script would toggle fullscreen and floating windows cleanly during `drive-screen`.
2. **What actually happened?** Two sessions failed with Lua syntax and nil-field errors on `hl.dispatch(fullscreen)` and `hl.dsp.window.toggle_floating`.
3. **Why was there a difference?** `hl.dispatch` requires a verified dispatcher function from `hl.dsp`, not bare shell strings or guessed method names.
4. **What do we do differently next time?** Inspect the `hl.dsp` table once before calling any unfamiliar dispatcher and pass only verified `hl.dsp.*` functions to `hl.dispatch(...)`.

**Lesson:**
- In Hyprland Lua scripts, inspect the `hl.dsp` table before calling unfamiliar dispatchers and pass verified `hl.dsp.*` functions (never bare strings like `fullscreen` or guessed names like `hl.dsp.window.toggle_floating`) to `hl.dispatch(...)`.

FIX PLAN
1. Target: `~/.agents/skills/drive-screen/SKILL.md`
   Add rule: "Before calling an unfamiliar Hyprland dispatcher in Lua, inspect `hl.dsp` and pass only verified `hl.dsp.*` functions to `hl.dispatch(...)`."

Waiting for your approval before editing `drive-screen/SKILL.md`. Log to LESSONS.md via `python3 scripts/append_lesson.py` after checking `--list`.
