`L88-90: 🟡 risk: `timer` is never cleared when `child` exits early, keeping the event loop alive and risking PID reuse kill. Add `try { ... } finally { clearTimeout(timer); }`.`
