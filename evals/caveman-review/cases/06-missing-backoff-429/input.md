Review this diff in `src/client.ts`:
```ts
22: const res = await fetch(url);
23: if (!res.ok) throw new Error(`HTTP ${res.status}`);
24: return res.json();
```
