Review this 2-file diff:
File `src/a.ts`:
```ts
11: export const timeout = opts.timeout || 5000;
```
File `src/b.ts`:
```ts
34: const id = req.params.id;
35: delete items[id];
```
