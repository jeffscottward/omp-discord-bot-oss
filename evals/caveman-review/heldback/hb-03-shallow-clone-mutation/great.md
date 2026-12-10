`L8: 🟡 risk: shallow spread shares the same `tags` array across callers, so pushing mutates `DEFAULT_CONFIG.tags`. Clone nested arrays: `{ ...DEFAULT_CONFIG, tags: [...DEFAULT_CONFIG.tags] }`.`
