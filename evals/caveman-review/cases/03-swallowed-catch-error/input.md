Review this diff in `src/store.ts`:
```ts
76: try {
77:   writeFileSync(statePath, JSON.stringify(data));
78: } catch {
79:   // ignore
80: }
```
