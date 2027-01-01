# Module Dependency Architecture (`src/`)

> Generated deterministically by `bun run graph:build` (`scripts/graph.ts`). Verified by `bun run graph:check`.

## Summary

- **Source modules:** 249
- **Internal dependency edges:** 751
- **Circular dependency SCCs:** 0
- **Files > 500 lines:** 51

## Domain Clusters

| Cluster | Modules | Total Lines |
|---|---:|---:|
| `src` | 5 | 10800 |
| `src/ask` | 27 | 8678 |
| `src/board` | 27 | 10374 |
| `src/channels` | 13 | 3533 |
| `src/core` | 8 | 4163 |
| `src/format` | 21 | 5891 |
| `src/jobs` | 25 | 8033 |
| `src/machines` | 9 | 4493 |
| `src/main` | 13 | 3104 |
| `src/mirror` | 12 | 3621 |
| `src/ops` | 16 | 4465 |
| `src/pfeed` | 10 | 1732 |
| `src/providers` | 15 | 2820 |
| `src/router` | 11 | 3751 |
| `src/runtime` | 5 | 2053 |
| `src/security` | 13 | 2716 |
| `src/skilleval` | 8 | 3625 |
| `src/voice` | 11 | 2122 |

## Circular Dependencies

None (0 strongly connected components of size > 1).

## Top Core Hubs (Fan-In)

| Module | Fan-In | Fan-Out | Lines |
|---|---:|---:|---:|
| `src/config.ts` | 31 | 4 | 589 |
| `src/ask/ask.ts` | 22 | 7 | 1441 |
| `src/core/turbo-log.ts` | 21 | 2 | 825 |
| `src/format/mention.ts` | 21 | 0 | 57 |
| `src/security/redact.ts` | 20 | 1 | 83 |
| `src/router/router.ts` | 17 | 5 | 917 |
| `src/board/needsyou.ts` | 13 | 9 | 1032 |
| `src/core/redact.ts` | 13 | 1 | 872 |
| `src/board/masterqueue-types.ts` | 11 | 5 | 317 |
| `src/security/secrets.ts` | 11 | 1 | 76 |
| `src/core/chief.ts` | 10 | 0 | 27 |
| `src/ask/reask.ts` | 9 | 1 | 465 |
| `src/board/queued.ts` | 9 | 7 | 912 |
| `src/mirror/hostlabel.ts` | 9 | 1 | 73 |
| `src/ask/buttonjanitor.ts` | 8 | 2 | 388 |

## Top Orchestrators (Fan-Out)

| Module | Fan-Out | Fan-In | Lines |
|---|---:|---:|---:|
| `src/main.ts` | 149 | 0 | 9294 |
| `src/board/masterqueue-render.ts` | 20 | 1 | 822 |
| `src/mirror/mirror.ts` | 18 | 3 | 1837 |
| `src/http.ts` | 16 | 3 | 765 |
| `src/format/outbound.ts` | 13 | 4 | 620 |
| `src/jobs/omp.ts` | 12 | 3 | 1355 |
| `src/main/pane-inspect.ts` | 12 | 1 | 393 |
| `src/board/stackqueue.ts` | 11 | 2 | 408 |
| `src/main/menus.ts` | 11 | 1 | 368 |
| `src/board/masterqueue.ts` | 10 | 6 | 723 |
| `src/main/board-helpers.ts` | 10 | 2 | 390 |
| `src/main/owner-questions.ts` | 10 | 1 | 343 |
| `src/router/stackroute.ts` | 10 | 1 | 558 |
| `src/board/needsyou.ts` | 9 | 13 | 1032 |
| `src/machines/registry.ts` | 9 | 2 | 871 |

## Largest Modules (> 500 Lines)

| Module | Lines |
|---|---:|
| `src/main.ts` | 9294 |
| `src/mirror/mirror.ts` | 1837 |
| `src/format/devicecodes.ts` | 1535 |
| `src/ask/ask.ts` | 1441 |
| `src/jobs/omp.ts` | 1355 |
| `src/board/finishedjobs.ts` | 1221 |
| `src/channels/cleanup.ts` | 1204 |
| `src/jobs/jobqueue.ts` | 1170 |
| `src/board/needsyou.ts` | 1032 |
| `src/core/session-store.ts` | 1023 |
| `src/board/ownerprompts.ts` | 960 |
| `src/router/fastroute.ts` | 932 |
| `src/router/router.ts` | 917 |
| `src/board/queued.ts` | 912 |
| `src/jobs/sessioncmds.ts` | 903 |
| `src/core/redact.ts` | 872 |
| `src/machines/registry.ts` | 871 |
| `src/voice/voicechat.ts` | 869 |
| `src/ask/answershadow.ts` | 861 |
| `src/core/turbo-log.ts` | 825 |
| `src/board/masterqueue-render.ts` | 822 |
| `src/ops/tailscale-serve.ts` | 808 |
| `src/skilleval/loop.ts` | 803 |
| `src/runtime/observability-http.ts` | 786 |
| `src/http.ts` | 765 |
| `src/ops/aar-queue.ts` | 756 |
| `src/providers/usage.ts` | 752 |
| `src/channels/mcclean.ts` | 750 |
| `src/core/effect-runtime.ts` | 743 |
| `src/jobs/queue.ts` | 731 |
| `src/board/masterqueue.ts` | 723 |
| `src/machines/router.machine.ts` | 694 |
| `src/jobs/heartbeat.ts` | 659 |
| `src/format/reportwidgets.ts` | 641 |
| `src/skilleval/grader.ts` | 639 |
| `src/ask/decider.ts` | 635 |
| `src/core/model-resolver.ts` | 632 |
| `src/format/chartrender.ts` | 621 |
| `src/format/outbound.ts` | 620 |
| `src/board/mainblocker.ts` | 603 |
| `src/machines/card-lifecycle.machine.ts` | 603 |
| `src/security/secretdrop.ts` | 593 |
| `src/config.ts` | 589 |
| `src/ask/askgate.ts` | 586 |
| `src/router/stackroute.ts` | 558 |
| `src/skilleval/suite.ts` | 557 |
| `src/main/card-ask.ts` | 551 |
| `src/format/links.ts` | 546 |
| `src/machines/run-turn.machine.ts` | 538 |
| `src/ops/ownerntfy.ts` | 503 |
| `src/jobs/quickreply.ts` | 501 |

## Python Control Plane (`scripts/` + `kit/bin/`)

- **Python modules (deduped):** 100 (84258 lines)
- **Internal import edges:** 284 (209 top-level, 75 lazy)
- **Top-level circular dependency SCCs:** 0
- **Function-local lazy cycle SCCs:** 4
- **Python files > 500 lines:** 49

### Python Lazy Cycles (Reported, Not Blocking)

- `kit/bin/mc_orphans.py` ↔ `kit/bin/mc_pr_harness.py`
- `scripts/mc_autogrind_text.py` ↔ `scripts/mc_dev_detail.py` ↔ `scripts/mc_gates.py` ↔ `scripts/mc_releasable.py`
- `scripts/mc_boat.py` ↔ `scripts/mc_boat_gitlab.py` ↔ `scripts/mc_mac.py` ↔ `scripts/mc_mac_files.py` ↔ `scripts/mc_spawn_git.py`
- `scripts/mc_host_gate.py` ↔ `scripts/mc_isolate.py` ↔ `scripts/mc_push_broker.py`

### Largest Python Modules (> 500 Lines)

| Script | Lines |
|---|---:|
| `scripts/mc_boat.py` | 6143 |
| `scripts/mc_isolate.py` | 3859 |
| `scripts/mc_host_gate.py` | 3317 |
| `kit/bin/mc` | 3289 |
| `scripts/mc-boat-worker` | 2404 |
| `scripts/mc_missing_repo.py` | 2297 |
| `scripts/mc_gates.py` | 2224 |
| `scripts/mc_push_broker.py` | 2196 |
| `kit/bin/mc-autoclear` | 2116 |
| `kit/bin/mc-stallheal` | 2112 |
| `scripts/mc-unblock` | 1942 |
| `scripts/mc_autogrind_text.py` | 1919 |
| `scripts/mc-harness-evals` | 1809 |
| `kit/bin/mc_prguard.py` | 1791 |
| `kit/bin/mc_orphans.py` | 1625 |
