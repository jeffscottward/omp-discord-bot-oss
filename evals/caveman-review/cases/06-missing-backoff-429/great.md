`L22-23: 🟡 risk: no retry/backoff on transient `429`/`5xx`. Wrap `fetch` in bounded exponential backoff respecting `Retry-After`.`
