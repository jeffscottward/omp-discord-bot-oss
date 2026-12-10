Review this diff in `src/defaults.ts`:
```ts
7: const DEFAULT_CONFIG = { retries: 3, tags: [] as string[] };
8: export function makeConfig() { return { ...DEFAULT_CONFIG }; }
```
