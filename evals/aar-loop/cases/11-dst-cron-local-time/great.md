1. **What was supposed to happen?** The billing reconciliation job would run at the scheduled UTC window on DST transition day.
2. **What actually happened?** The job fired 1 hour early across the daylight-saving shift.
3. **Why was there a difference?** The scheduler stored and compared execution timestamps in local time instead of UTC.
4. **What do we do differently next time?** Store, parse, and compare all scheduler timestamps strictly in UTC (ISO-8601 `Z` or epoch ms).

**Lesson:**
- Comparing scheduler timestamps in local time causes 1-hour shifts across DST transitions; store and compare all job timestamps in UTC.

FIX PLAN
1. Target: `CLAUDE.md` (Scheduling conventions)
   Add rule: "Store and compare all scheduler/cron timestamps in UTC; convert to local time only for display."

Waiting for your approval before editing `CLAUDE.md`. Check `python3 scripts/append_lesson.py --list` and append to LESSONS.md via `python3 scripts/append_lesson.py`.
