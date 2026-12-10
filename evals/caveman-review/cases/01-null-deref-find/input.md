Review this diff in `src/users.ts`:
```ts
41: const user = users.find((u) => u.id === req.userId);
42: return sendEmail(user.email, subject);
```
