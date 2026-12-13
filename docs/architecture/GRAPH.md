# Module Dependency Architecture (`src/`)

> Generated deterministically by `bun run graph:build` (`scripts/graph.ts`). Verified by `bun run graph:check`.

## Summary

- **Source modules:** 220
- **Internal dependency edges:** 601
- **Circular dependency SCCs:** 0
- **Files > 500 lines:** 41

## Domain Clusters

| Cluster | Modules | Total Lines |
|---|---:|---:|
| `src` | 5 | 10419 |
| `src/ask` | 21 | 6606 |
| `src/board` | 24 | 7959 |
| `src/channels` | 12 | 2247 |
| `src/core` | 5 | 3902 |
| `src/format` | 16 | 3275 |
| `src/jobs` | 25 | 7588 |
| `src/machines` | 9 | 4493 |
| `src/main` | 4 | 923 |
| `src/mirror` | 11 | 3369 |
| `src/ops` | 18 | 3964 |
| `src/pfeed` | 10 | 1729 |
| `src/providers` | 14 | 2837 |
| `src/router` | 10 | 3596 |
| `src/runtime` | 5 | 2051 |
| `src/security` | 12 | 2462 |
| `src/skilleval` | 8 | 3625 |
| `src/voice` | 11 | 2116 |

## Circular Dependencies

None (0 strongly connected components of size > 1).

## Top Core Hubs (Fan-In)

| Module | Fan-In | Fan-Out | Lines |
|---|---:|---:|---:|
| `src/config.ts` | 30 | 3 | 559 |
| `src/core/turbo-log.ts` | 19 | 2 | 825 |
| `src/format/mention.ts` | 17 | 0 | 57 |
| `src/security/redact.ts` | 17 | 1 | 73 |
| `src/router/router.ts` | 14 | 4 | 903 |
| `src/ask/ask.ts` | 13 | 5 | 1048 |
| `src/board/masterqueue-types.ts` | 9 | 5 | 311 |
| `src/core/redact.ts` | 9 | 1 | 679 |
| `src/mirror/hostlabel.ts` | 9 | 1 | 73 |
| `src/board/needsyou.ts` | 8 | 6 | 957 |
| `src/core/model-resolver.ts` | 8 | 0 | 632 |
| `src/providers/shortage.ts` | 8 | 0 | 12 |
| `src/ask/reask.ts` | 7 | 0 | 405 |
| `src/board/masterqueue.ts` | 7 | 12 | 784 |
| `src/core/effect-runtime.ts` | 7 | 1 | 743 |

## Top Orchestrators (Fan-Out)

| Module | Fan-Out | Fan-In | Lines |
|---|---:|---:|---:|
| `src/main.ts` | 148 | 0 | 8994 |
| `src/board/masterqueue-render.ts` | 21 | 2 | 822 |
| `src/mirror/mirror.ts` | 17 | 2 | 1758 |
| `src/http.ts` | 13 | 2 | 714 |
| `src/board/masterqueue.ts` | 12 | 7 | 784 |
| `src/format/outbound.ts` | 12 | 3 | 650 |
| `src/jobs/omp.ts` | 11 | 3 | 1015 |
| `src/machines/registry.ts` | 9 | 2 | 871 |
| `src/main/pane-inspect.ts` | 9 | 1 | 358 |
| `src/runtime/bot-machines.ts` | 9 | 1 | 285 |
| `src/board/mainblocker.ts` | 8 | 2 | 597 |
| `src/board/stackqueue.ts` | 8 | 2 | 257 |
| `src/router/stackroute.ts` | 8 | 1 | 517 |
| `src/router/fastroute.ts` | 7 | 4 | 931 |
| `src/board/needsyou.ts` | 6 | 8 | 957 |

## Largest Modules (> 500 Lines)

| Module | Lines |
|---|---:|
| `src/main.ts` | 8994 |
| `src/mirror/mirror.ts` | 1758 |
| `src/jobs/jobqueue.ts` | 1165 |
| `src/ask/ask.ts` | 1048 |
| `src/core/session-store.ts` | 1023 |
| `src/jobs/omp.ts` | 1015 |
| `src/board/needsyou.ts` | 957 |
| `src/router/fastroute.ts` | 931 |
| `src/router/router.ts` | 903 |
| `src/jobs/sessioncmds.ts` | 897 |
| `src/machines/registry.ts` | 871 |
| `src/voice/voicechat.ts` | 868 |
| `src/ask/answershadow.ts` | 861 |
| `src/core/turbo-log.ts` | 825 |
| `src/board/masterqueue-render.ts` | 822 |
| `src/ops/tailscale-serve.ts` | 808 |
| `src/skilleval/loop.ts` | 803 |
| `src/runtime/observability-http.ts` | 786 |
| `src/board/masterqueue.ts` | 784 |
| `src/ops/aar-queue.ts` | 756 |
| `src/channels/fmclean.ts` | 750 |
| `src/board/queued.ts` | 744 |
| `src/core/effect-runtime.ts` | 743 |
| `src/providers/usage.ts` | 742 |
| `src/jobs/queue.ts` | 731 |
| `src/http.ts` | 714 |
| `src/machines/router.machine.ts` | 694 |
| `src/core/redact.ts` | 679 |
| `src/board/finishedjobs.ts` | 655 |
| `src/format/outbound.ts` | 650 |
| `src/skilleval/grader.ts` | 639 |
| `src/core/model-resolver.ts` | 632 |
| `src/machines/card-lifecycle.machine.ts` | 603 |
| `src/board/mainblocker.ts` | 597 |
| `src/jobs/heartbeat.ts` | 582 |
| `src/config.ts` | 559 |
| `src/skilleval/suite.ts` | 557 |
| `src/format/links.ts` | 546 |
| `src/machines/run-turn.machine.ts` | 538 |
| `src/security/secretdrop.ts` | 528 |
| `src/router/stackroute.ts` | 517 |
