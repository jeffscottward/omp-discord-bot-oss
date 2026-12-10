Review this diff in `src/notify.ts`:
```ts
60: export async function notifyAll(urls: string[], body: string) {
61:   urls.forEach(async (u) => {
62:     await fetch(u, { method: 'POST', body });
63:   });
64:   return { sent: urls.length };
65: }
```
