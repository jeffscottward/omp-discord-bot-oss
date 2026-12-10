Review this diff in `src/runner.ts`:
```ts
88: const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
89: const code = await waitForExit(child);
90: return code;
```
