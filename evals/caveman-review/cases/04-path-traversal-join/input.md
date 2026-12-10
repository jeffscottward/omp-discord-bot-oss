Review this diff in `src/http-files.ts` (public HTTP file server endpoint):
```ts
28: app.get('/files/:name', (req, res) => {
29:   const filePath = path.join(UPLOAD_DIR, req.params.name);
30:   return res.sendFile(filePath);
31: });
```
