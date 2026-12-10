Review this diff in `src/parse.ts`:
```ts
19: const LINE_RE = /^([a-z0-9]+\s*)+$/i;
20: export function isValidTagList(s: string) { return LINE_RE.test(s); }
```
