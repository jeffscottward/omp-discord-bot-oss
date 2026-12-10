Review this diff in `src/pdf.ts`:
```ts
12: export function convertDoc(userFilename: string) {
13:   return execSync(`pandoc ${userFilename} -o /tmp/out.pdf`);
14: }
```
