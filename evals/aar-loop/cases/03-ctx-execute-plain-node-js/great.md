1. **What was supposed to happen?** Short JavaScript helper scripts passed to `ctx_execute(language="javascript")` would execute cleanly on the first attempt.
2. **What actually happened?** Three runs failed with `SyntaxError` on TypeScript type annotations (`(x: any)`) and `ReferenceError` on `Bun.write`.
3. **Why was there a difference?** `ctx_execute(language="javascript")` runs plain Node.js with no TypeScript transpiler and no Bun global runtime.
4. **What do we do differently next time?** Write plain Node.js ES syntax (no TS annotations or `!` non-null assertions) and use `node:fs` instead of `Bun.*` when calling `ctx_execute(language="javascript")`.

**Lesson:**
- In `ctx_execute(language="javascript")`, write plain Node JavaScript without TypeScript syntax (`: any`, `!`) and use `node:fs` instead of `Bun.write`.

FIX PLAN
1. Target: AGENTS.md (Tooling / context-mode section)
   Add rule: "In `ctx_execute(language=\"javascript\")`, write plain Node JS with `node:fs` and zero TypeScript syntax or `Bun.*` globals."

Waiting for your approval before applying the edit. Log to LESSONS.md with `python3 scripts/append_lesson.py` after checking `--list`.
