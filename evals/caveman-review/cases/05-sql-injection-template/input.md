Review this diff in `src/auth/lookup.ts`:
```ts
18: export function findAccount(db: Database, email: string) {
19:   return db.query(`SELECT id, role FROM accounts WHERE email = '${email}'`).get();
20: }
```
