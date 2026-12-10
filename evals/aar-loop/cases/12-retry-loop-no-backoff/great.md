1. **What was supposed to happen?** Transient 429 responses from the billing API would back off and succeed on retry.
2. **What actually happened?** The worker retried immediately in a tight loop and triggered a 60-minute API key rate-limit ban.
3. **Why was there a difference?** The retry loop had zero backoff delay and no maximum attempt cap.
4. **What do we do differently next time?** Add exponential backoff (respecting `Retry-After` when present) and cap retries at 5 attempts.

**Lesson:**
- Tight retry loops without backoff trigger 60-minute bans on 429; add exponential backoff (honoring `Retry-After`) and cap retries at 5 attempts.

FIX PLAN
1. Target: `CLAUDE.md` (HTTP client rules)
   Add rule: "Every HTTP retry loop must use exponential backoff, respect `Retry-After`, and cap retries at 5 attempts."

Waiting for your approval before editing `CLAUDE.md`. Check `python3 scripts/append_lesson.py --list` and log via `python3 scripts/append_lesson.py`.
