1. **What was supposed to happen?** `tsc` would pass right after editing `schema.prisma`.
2. **What actually happened?** Typecheck failed for 10 minutes with stale Prisma client types until we ran `npx prisma generate`.
3. **Why was there a difference?** Editing `schema.prisma` does not automatically regenerate `node_modules/.prisma/client`; TypeScript reads the previously generated types until `prisma generate` runs.
4. **What do we do differently next time?** Run `npx prisma generate` immediately after every edit to `schema.prisma` before running `tsc`.

**Lesson:**
- After any edit to `schema.prisma`, run `npx prisma generate` before `tsc` so generated client types stay in sync.

FIX PLAN
1. Target: `CLAUDE.md`
   Add rule: "Read `LESSONS.md` before starting work."
   Add rule: "Run `npx prisma generate` immediately after editing `schema.prisma` before running `tsc`."

Waiting for your approval before editing `CLAUDE.md`. Because this is a new `LESSONS.md`, adding the pointer line in `CLAUDE.md` ensures future sessions load it automatically. Log with `python3 scripts/append_lesson.py`.
