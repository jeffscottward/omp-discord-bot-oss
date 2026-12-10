Review this diff in `src/webhook.ts`:
```ts
5: process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
6: export async function sendHook(url: string, body: string) { return fetch(url, { method: 'POST', body }); }
```
