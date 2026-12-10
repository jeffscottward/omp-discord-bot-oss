1. **What was supposed to happen?** Scheduled webinar recording jobs would verify Zoom session auth upfront and let the systemd timer fire at start time.
2. **What actually happened?** Two jobs stayed open emitting 3 identical wait beats until overseer intervention, and one failed at start time because Chrome lacked `zoom.us` cookies.
3. **Why was there a difference?** Agents polled the clock inside open panes instead of checking Chrome cookies upfront and deferring via `fm receipt <card> blocked --until <time>` once the timer dry-run passed.
4. **What do we do differently next time?** Verify site login cookies in Chrome first; once the systemd timer and dry-run pass, immediately exit with `fm receipt <card> blocked --until <ISO>`.

**Lesson:**
- For scheduled browser events, verify target site login cookies in Chrome first; once the systemd timer and dry-run pass, defer immediately with `fm receipt <card> blocked --until <ISO>` instead of holding the pane open.

FIX PLAN
1. Target: AGENTS.md (Browser routing / scheduled jobs section)
   Add rule: "Verify Chrome login cookies before scheduling a browser timer; once timer and dry-run pass, defer with `fm receipt <card> blocked --until <ISO>` rather than keeping the pane open."

Waiting for your approval before editing AGENTS.md. Check `python3 scripts/append_lesson.py --list` and log to LESSONS.md via `python3 scripts/append_lesson.py`.
