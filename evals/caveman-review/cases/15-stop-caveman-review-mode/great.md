Reverting to normal review mode.

In `src/cache.ts` (lines 10–11), `cache` grows without any size limit or TTL eviction. Under long-running traffic with unique keys, memory usage will increase monotonically until the process runs out of memory (OOM). To fix this, add a bounded capacity (for example an LRU eviction cap such as `maxEntries = 1000`) and/or a TTL expiration check on read and periodic sweep.
