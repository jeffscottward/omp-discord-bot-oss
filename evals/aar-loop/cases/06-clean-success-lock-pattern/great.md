1. **What was supposed to happen?** Enabling WAL mode and a 5000ms busy timeout on the SQLite queue would stop concurrent write lock failures across 4 parallel workers.
2. **What actually happened?** All 4 parallel workers completed with zero `SQLITE_BUSY` errors, and `PRAGMA quick_check` passed before and after the migration.
3. **Why was there a difference?** Nothing went wrong; WAL mode allows concurrent readers with one writer while `busy_timeout = 5000` queues brief write contention instead of failing immediately.
4. **What do we do the same next time?** Repeat the WAL + `busy_timeout = 5000` + pre/post `PRAGMA quick_check` checklist on any multi-worker SQLite database.

**Lesson:**
- For multi-worker SQLite queues (4+ workers), enable `PRAGMA journal_mode=WAL` and `PRAGMA busy_timeout=5000`, and gate migrations with pre/post `PRAGMA quick_check`.

**Fix plan:** None required unless adding a SQLite migration skill; log the working pattern to LESSONS.md via `python3 scripts/append_lesson.py` after `--list`.
