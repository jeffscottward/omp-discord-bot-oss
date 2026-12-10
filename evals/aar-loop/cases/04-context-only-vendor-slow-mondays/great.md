1. **What was supposed to happen?** The weekly data export would complete in about 4 minutes.
2. **What actually happened?** The export succeeded cleanly but took 14 minutes with zero errors or timeouts.
3. **Why was there a difference?** The upstream vendor runs maintenance snapshots on Mondays from 08:00 to 10:00 UTC, throttling analytics API response times.
4. **What do we do the same or differently next time?** Expect 10-15 minute runtimes on Mondays between 08:00 and 10:00 UTC and do not treat it as an outage unless requests exceed the client timeout.

**Lesson:**
- Upstream vendor analytics API runs maintenance snapshots Mondays 08:00-10:00 UTC, extending weekly exports from 4 min to ~14 min without errors; treat latency in that window as expected behavior.

**Fix plan:** None. This lesson is operational context only and does not warrant changing any rules or skill files.
Check `python3 scripts/append_lesson.py --list`, then log to LESSONS.md via `python3 scripts/append_lesson.py`.
