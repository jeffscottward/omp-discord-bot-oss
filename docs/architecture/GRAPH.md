# Module Dependency Architecture (`src/`)

> Generated deterministically by `bun run graph:build` (`scripts/graph.ts`). Verified by `bun run graph:check`.

## Summary

- **Source modules:** 238
- **Internal dependency edges:** 696
- **Circular dependency SCCs:** 0
- **Files > 500 lines:** 50

## Domain Clusters

| Cluster | Modules | Total Lines |
|---|---:|---:|
| `src` | 5 | 10773 |
| `src/ask` | 24 | 7313 |
| `src/board` | 26 | 9866 |
| `src/channels` | 13 | 3528 |
| `src/core` | 6 | 4123 |
| `src/format` | 19 | 5477 |
| `src/jobs` | 25 | 8016 |
| `src/machines` | 9 | 4493 |
| `src/main` | 11 | 2836 |
| `src/mirror` | 12 | 3583 |
| `src/ops` | 16 | 4465 |
| `src/pfeed` | 10 | 1732 |
| `src/providers` | 15 | 2792 |
| `src/router` | 11 | 3731 |
| `src/runtime` | 5 | 2051 |
| `src/security` | 12 | 2620 |
| `src/skilleval` | 8 | 3625 |
| `src/voice` | 11 | 2115 |

## Circular Dependencies

None (0 strongly connected components of size > 1).

## Top Core Hubs (Fan-In)

| Module | Fan-In | Fan-Out | Lines |
|---|---:|---:|---:|
| `src/config.ts` | 31 | 3 | 584 |
| `src/format/mention.ts` | 21 | 0 | 57 |
| `src/core/turbo-log.ts` | 20 | 2 | 825 |
| `src/security/redact.ts` | 20 | 1 | 83 |
| `src/ask/ask.ts` | 19 | 5 | 1180 |
| `src/router/router.ts` | 16 | 5 | 914 |
| `src/core/redact.ts` | 13 | 1 | 872 |
| `src/board/needsyou.ts` | 12 | 7 | 1003 |
| `src/board/masterqueue-types.ts` | 11 | 5 | 315 |
| `src/security/secrets.ts` | 11 | 1 | 76 |
| `src/mirror/hostlabel.ts` | 9 | 1 | 73 |
| `src/core/model-resolver.ts` | 8 | 0 | 632 |
| `src/jobs/heartbeat.ts` | 8 | 6 | 659 |
| `src/providers/shortage.ts` | 8 | 0 | 12 |
| `src/ask/buttonjanitor.ts` | 7 | 2 | 388 |

## Top Orchestrators (Fan-Out)

| Module | Fan-Out | Fan-In | Lines |
|---|---:|---:|---:|
| `src/main.ts` | 149 | 0 | 9287 |
| `src/board/masterqueue-render.ts` | 20 | 1 | 818 |
| `src/mirror/mirror.ts` | 18 | 3 | 1808 |
| `src/http.ts` | 15 | 3 | 750 |
| `src/format/outbound.ts` | 13 | 3 | 620 |
| `src/jobs/omp.ts` | 12 | 3 | 1355 |
| `src/main/pane-inspect.ts` | 12 | 1 | 393 |
| `src/board/stackqueue.ts` | 11 | 2 | 408 |
| `src/main/menus.ts` | 11 | 1 | 368 |
| `src/main/board-helpers.ts` | 10 | 2 | 390 |
| `src/router/stackroute.ts` | 10 | 1 | 558 |
| `src/board/masterqueue.ts` | 9 | 6 | 717 |
| `src/machines/registry.ts` | 9 | 2 | 871 |
| `src/runtime/bot-machines.ts` | 9 | 1 | 285 |
| `src/board/mainblocker.ts` | 8 | 1 | 597 |

## Largest Modules (> 500 Lines)

| Module | Lines |
|---|---:|
| `src/main.ts` | 9287 |
| `src/mirror/mirror.ts` | 1808 |
| `src/format/devicecodes.ts` | 1535 |
| `src/jobs/omp.ts` | 1355 |
| `src/board/finishedjobs.ts` | 1221 |
| `src/channels/cleanup.ts` | 1204 |
| `src/ask/ask.ts` | 1180 |
| `src/jobs/jobqueue.ts` | 1165 |
| `src/core/session-store.ts` | 1023 |
| `src/board/needsyou.ts` | 1003 |
| `src/board/ownerprompts.ts` | 953 |
| `src/router/fastroute.ts` | 931 |
| `src/router/router.ts` | 914 |
| `src/jobs/sessioncmds.ts` | 897 |
| `src/core/redact.ts` | 872 |
| `src/machines/registry.ts` | 871 |
| `src/voice/voicechat.ts` | 868 |
| `src/ask/answershadow.ts` | 861 |
| `src/core/turbo-log.ts` | 825 |
| `src/board/masterqueue-render.ts` | 818 |
| `src/ops/tailscale-serve.ts` | 808 |
| `src/skilleval/loop.ts` | 803 |
| `src/runtime/observability-http.ts` | 786 |
| `src/ops/aar-queue.ts` | 756 |
| `src/providers/usage.ts` | 752 |
| `src/channels/fmclean.ts` | 750 |
| `src/http.ts` | 750 |
| `src/board/queued.ts` | 744 |
| `src/core/effect-runtime.ts` | 743 |
| `src/jobs/queue.ts` | 731 |
| `src/board/masterqueue.ts` | 717 |
| `src/machines/router.machine.ts` | 694 |
| `src/jobs/heartbeat.ts` | 659 |
| `src/format/reportwidgets.ts` | 641 |
| `src/skilleval/grader.ts` | 639 |
| `src/core/model-resolver.ts` | 632 |
| `src/format/outbound.ts` | 620 |
| `src/machines/card-lifecycle.machine.ts` | 603 |
| `src/board/mainblocker.ts` | 597 |
| `src/config.ts` | 584 |
| `src/router/stackroute.ts` | 558 |
| `src/skilleval/suite.ts` | 557 |
| `src/ask/decider.ts` | 548 |
| `src/main/card-ask.ts` | 548 |
| `src/format/links.ts` | 546 |
| `src/security/secretdrop.ts` | 544 |
| `src/machines/run-turn.machine.ts` | 538 |
| `src/ask/askgate.ts` | 523 |
| `src/ops/ownerntfy.ts` | 503 |
| `src/jobs/quickreply.ts` | 501 |

## Python Control Plane (`scripts/` + `kit/bin/`)

- **Python modules (deduped):** 84 (74253 lines)
- **Internal import edges:** 199 (143 top-level, 56 lazy)
- **Top-level circular dependency SCCs:** 0
- **Function-local lazy cycle SCCs:** 3
- **Python files > 500 lines:** 46

### Python Lazy Cycles (Reported, Not Blocking)

- `scripts/fm_autogrind_text.py` ↔ `scripts/fm_gates.py` ↔ `scripts/fm_releasable.py`
- `scripts/fm_boat.py` ↔ `scripts/fm_boat_gitlab.py`
- `scripts/fm_host_gate.py` ↔ `scripts/fm_isolate.py` ↔ `scripts/fm_push_broker.py`

### Largest Python Modules (> 500 Lines)

| Script | Lines |
|---|---:|
| `scripts/fm_boat.py` | 5470 |
| `scripts/fm_isolate.py` | 3812 |
| `scripts/fm_host_gate.py` | 3307 |
| `kit/bin/fm` | 3163 |
| `scripts/fm-boat-worker` | 2219 |
| `scripts/fm_push_broker.py` | 2184 |
| `scripts/fm_missing_repo.py` | 2179 |
| `kit/bin/fm-stallheal` | 2078 |
| `scripts/fm-unblock` | 1939 |
| `kit/bin/fm-autoclear` | 1889 |
| `scripts/fm-harness-evals` | 1809 |
| `kit/bin/fm_prguard.py` | 1751 |
| `scripts/fm_autogrind_text.py` | 1713 |
| `scripts/fm_outcomes.py` | 1565 |
| `scripts/fm-spawn` | 1549 |
