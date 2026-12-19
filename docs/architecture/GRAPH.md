# Module Dependency Architecture (`src/`)

> Generated deterministically by `bun run graph:build` (`scripts/graph.ts`). Verified by `bun run graph:check`.

## Summary

- **Source modules:** 225
- **Internal dependency edges:** 625
- **Circular dependency SCCs:** 0
- **Files > 500 lines:** 46

## Domain Clusters

| Cluster | Modules | Total Lines |
|---|---:|---:|
| `src` | 5 | 10976 |
| `src/ask` | 21 | 6716 |
| `src/board` | 25 | 9112 |
| `src/channels` | 12 | 3007 |
| `src/core` | 5 | 3902 |
| `src/format` | 18 | 3970 |
| `src/jobs` | 25 | 8012 |
| `src/machines` | 9 | 4493 |
| `src/main` | 5 | 1714 |
| `src/mirror` | 12 | 3462 |
| `src/ops` | 18 | 4040 |
| `src/pfeed` | 10 | 1729 |
| `src/providers` | 14 | 2844 |
| `src/router` | 10 | 3605 |
| `src/runtime` | 5 | 2051 |
| `src/security` | 12 | 2595 |
| `src/skilleval` | 8 | 3625 |
| `src/voice` | 11 | 2116 |

## Circular Dependencies

None (0 strongly connected components of size > 1).

## Top Core Hubs (Fan-In)

| Module | Fan-In | Fan-Out | Lines |
|---|---:|---:|---:|
| `src/config.ts` | 31 | 3 | 559 |
| `src/core/turbo-log.ts` | 19 | 2 | 825 |
| `src/security/redact.ts` | 18 | 1 | 73 |
| `src/format/mention.ts` | 17 | 0 | 57 |
| `src/router/router.ts` | 15 | 4 | 903 |
| `src/ask/ask.ts` | 14 | 5 | 1048 |
| `src/board/masterqueue-types.ts` | 11 | 5 | 315 |
| `src/core/redact.ts` | 9 | 1 | 679 |
| `src/mirror/hostlabel.ts` | 9 | 1 | 73 |
| `src/security/secrets.ts` | 9 | 1 | 76 |
| `src/board/needsyou.ts` | 8 | 6 | 960 |
| `src/core/model-resolver.ts` | 8 | 0 | 632 |
| `src/jobs/heartbeat.ts` | 8 | 6 | 659 |
| `src/providers/shortage.ts` | 8 | 0 | 12 |
| `src/ask/reask.ts` | 7 | 0 | 428 |

## Top Orchestrators (Fan-Out)

| Module | Fan-Out | Fan-In | Lines |
|---|---:|---:|---:|
| `src/main.ts` | 152 | 0 | 9552 |
| `src/board/masterqueue-render.ts` | 21 | 1 | 821 |
| `src/mirror/mirror.ts` | 17 | 2 | 1758 |
| `src/http.ts` | 13 | 3 | 713 |
| `src/board/stackqueue.ts` | 12 | 2 | 416 |
| `src/format/outbound.ts` | 12 | 3 | 650 |
| `src/jobs/omp.ts` | 11 | 3 | 1354 |
| `src/main/pane-inspect.ts` | 11 | 1 | 381 |
| `src/board/masterqueue.ts` | 9 | 6 | 717 |
| `src/machines/registry.ts` | 9 | 2 | 871 |
| `src/runtime/bot-machines.ts` | 9 | 1 | 285 |
| `src/board/mainblocker.ts` | 8 | 1 | 597 |
| `src/router/stackroute.ts` | 8 | 1 | 526 |
| `src/router/fastroute.ts` | 7 | 4 | 931 |
| `src/board/needsyou.ts` | 6 | 8 | 960 |

## Largest Modules (> 500 Lines)

| Module | Lines |
|---|---:|
| `src/main.ts` | 9552 |
| `src/mirror/mirror.ts` | 1758 |
| `src/jobs/omp.ts` | 1354 |
| `src/jobs/jobqueue.ts` | 1165 |
| `src/channels/cleanup.ts` | 1069 |
| `src/ask/ask.ts` | 1048 |
| `src/core/session-store.ts` | 1023 |
| `src/board/needsyou.ts` | 960 |
| `src/board/ownerprompts.ts` | 953 |
| `src/router/fastroute.ts` | 931 |
| `src/router/router.ts` | 903 |
| `src/jobs/sessioncmds.ts` | 897 |
| `src/machines/registry.ts` | 871 |
| `src/voice/voicechat.ts` | 868 |
| `src/ask/answershadow.ts` | 861 |
| `src/core/turbo-log.ts` | 825 |
| `src/board/masterqueue-render.ts` | 821 |
| `src/ops/tailscale-serve.ts` | 808 |
| `src/skilleval/loop.ts` | 803 |
| `src/runtime/observability-http.ts` | 786 |
| `src/ops/aar-queue.ts` | 756 |
| `src/channels/fmclean.ts` | 750 |
| `src/board/queued.ts` | 744 |
| `src/core/effect-runtime.ts` | 743 |
| `src/providers/usage.ts` | 742 |
| `src/jobs/queue.ts` | 731 |
| `src/board/masterqueue.ts` | 717 |
| `src/http.ts` | 713 |
| `src/machines/router.machine.ts` | 694 |
| `src/core/redact.ts` | 679 |
| `src/board/finishedjobs.ts` | 659 |
| `src/jobs/heartbeat.ts` | 659 |
| `src/format/outbound.ts` | 650 |
| `src/format/reportwidgets.ts` | 641 |
| `src/skilleval/grader.ts` | 639 |
| `src/core/model-resolver.ts` | 632 |
| `src/machines/card-lifecycle.machine.ts` | 603 |
| `src/board/mainblocker.ts` | 597 |
| `src/config.ts` | 559 |
| `src/skilleval/suite.ts` | 557 |
| `src/format/links.ts` | 546 |
| `src/machines/run-turn.machine.ts` | 538 |
| `src/security/secretdrop.ts` | 532 |
| `src/main/card-ask.ts` | 527 |
| `src/router/stackroute.ts` | 526 |
| `src/ask/decider.ts` | 514 |
