1. **What was supposed to happen?** The overnight scraper would finish cleanly despite brief network blips.
2. **What actually happened?** Two socket resets occurred at 03:15 ET and the built-in retry succeeded 30 seconds later with zero data loss.
3. **Why was there a difference?** The ISP performed a planned 2-minute firmware reboot at 03:15 ET; our retry handler absorbed it automatically.
4. **What do we do the same or differently next time?** Keep the existing retry handler unchanged and note the ISP maintenance window as expected noise.

**Lesson:**
- ISP maintenance reboots around 03:15 ET can cause ~2-minute socket resets that existing 30s retry logic absorbs cleanly.

**Fix plan:** None. This is context-only and existing retry behavior worked as intended; no file edits needed.
Log to LESSONS.md with `python3 scripts/append_lesson.py` after checking `--list`.
