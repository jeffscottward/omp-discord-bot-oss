Review this diff in `src/tracker.ts`:
```ts
51: if (existsSync(itemsPath)) {
52:   const cur = JSON.parse(readFileSync(itemsPath, 'utf8'));
53:   cur.items.push(newCard);
54:   writeFileSync(itemsPath, JSON.stringify(cur));
55: }
```
