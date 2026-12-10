1. **What was supposed to happen?** All 500 CRM records would be written in a single POST to `/bulk`.
2. **What actually happened?** The API returned HTTP 200 OK, our job marked all 500 synced, and 400 rows were silently dropped.
3. **Why was there a difference?** The CRM `/bulk` endpoint caps writes at 100 rows per request and returns 200 OK on partial writes without raising an error.
4. **What do we do differently next time?** Chunk `/bulk` writes to <= 100 rows per request and assert `response.writtenCount === batch.length` instead of trusting HTTP 200 alone.

**Lesson:**
- CRM `/bulk` silently drops rows past 100 while returning HTTP 200 OK; chunk requests to <= 100 rows and assert the returned written row count matches the batch length.

FIX PLAN
1. Target: `CLAUDE.md` (CRM sync rules)
   Add rule: "Cap CRM `/bulk` requests at 100 rows and verify returned `writtenCount === batch.length` (do not trust HTTP 200 alone)."

Waiting for your approval before editing `CLAUDE.md`. Check `python3 scripts/append_lesson.py --list` and log to LESSONS.md with `python3 scripts/append_lesson.py`.
