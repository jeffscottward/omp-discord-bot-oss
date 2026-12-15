import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ANTIGRAVITY_DISABLED_FALLBACK_MODEL,
  E2BIG_CONTEXT_MAX_BYTES_DEFAULT,
  detectAntigravityE2BigFailure,
  e2bigContextThreshold,
  isAntigravityE2BigError,
  measureContextBytes,
  readFastLocalAnthropicQuota,
  resetAnthropicQuotaCacheForTest,
  runOmp,
  stopRun,
  type RunOmpAttemptOutcome,
  type RunResult,
  type RunTarget,
} from "../../src/jobs/omp.ts";

function makeResult(overrides: Partial<RunResult> = {}): RunResult {
  return {
    ok: false,
    timedOut: false,
    idle: false,
    cancelled: false,
    code: 1,
    stdout: "",
    stderrTail: "",
    durationMs: 120,
    model: "antigravity-cli/gemini-4-neon",
    requestedModel: "antigravity-cli/gemini-4-neon",
    fallbackEvents: [],
    startedAt: Date.now(),
    ...overrides,
  };
}

function makeTarget(overrides: Partial<RunTarget> = {}): RunTarget {
  return {
    channelId: `ch-e2big-${Math.random().toString(36).slice(2, 8)}`,
    runId: "run-e2big-1",
    model: "antigravity-cli/gemini-4-neon",
    ...overrides,
  };
}

function writeFile(path: string, content: string): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, content, "utf8");
}

function makeProvidersJson(pct: number, ageMs = 0): string {
  return JSON.stringify({
    generatedAt: Date.now() - ageMs,
    providers: [
      {
        id: "anthropic",
        state: pct >= 100 ? "full" : "ok",
        rows: [
          {
            account: "a@example.com",
            name: "Claude",
            window: "5h",
            status: pct >= 100 ? "exhausted" : "ok",
            pct,
          },
        ],
      },
    ],
  });
}

describe("E2BIG context measurement & error matcher", () => {
  test("e2bigContextThreshold parses env overrides and rejects invalid strings", () => {
    expect(e2bigContextThreshold({})).toBe(E2BIG_CONTEXT_MAX_BYTES_DEFAULT);
    expect(e2bigContextThreshold({ FM_SPAWN_E2BIG_CONTEXT_MAX_BYTES: "0" })).toBe(0);
    expect(e2bigContextThreshold({ FM_SPAWN_E2BIG_CONTEXT_MAX_BYTES: "65000" })).toBe(65_000);
    expect(e2bigContextThreshold({ FM_SPAWN_E2BIG_CONTEXT_MAX_BYTES: "not-a-num" })).toBe(E2BIG_CONTEXT_MAX_BYTES_DEFAULT);
    expect(e2bigContextThreshold({ FM_SPAWN_E2BIG_CONTEXT_MAX_BYTES: "80000kb" })).toBe(E2BIG_CONTEXT_MAX_BYTES_DEFAULT);
  });

  test("measureContextBytes counts global + ancestor + project dotdirs, deduplicates symlinks, and excludes $HOME/.claude/CLAUDE.md", () => {
    const td = mkdtempSync(join(tmpdir(), "omp-e2big-ctx-"));
    try {
      const home = join(td, "home");
      writeFile(join(home, ".omp", "agent", "AGENTS.md"), "a".repeat(74_000));
      // Host ~/.claude/CLAUDE.md and ~/.omp/AGENTS.md MUST NOT be counted in ancestor walk
      writeFile(join(home, ".claude", "CLAUDE.md"), "h".repeat(50_000));
      writeFile(join(home, ".omp", "AGENTS.md"), "o".repeat(20_000));

      writeFile(join(home, "Github", "AGENTS.md"), "w".repeat(3_000));
      const smallRepo = join(home, "Github", "small");
      mkdirSync(smallRepo, { recursive: true });
      expect(measureContextBytes(smallRepo, home)).toBe(77_000);

      const dotdirRepo = join(home, "Github", "dotdir");
      writeFile(join(dotdirRepo, "GEMINI.md"), "g".repeat(2_000));
      writeFile(join(dotdirRepo, ".omp", "AGENTS.md"), "p".repeat(1_500));
      writeFile(join(dotdirRepo, ".claude", "CLAUDE.md"), "c".repeat(1_000));
      // Symlink duplicate to AGENTS.md should not double-count
      symlinkSync(join(home, "Github", "AGENTS.md"), join(dotdirRepo, "AGENTS.md"));
      expect(measureContextBytes(dotdirRepo, home)).toBe(77_000 + 2_000 + 1_500 + 1_000);
    } finally {
      rmSync(td, { recursive: true, force: true });
    }
  });

  test("readFastLocalAnthropicQuota handles fresh ok, exhausted, and stale (>60m) caches", () => {
    const td = mkdtempSync(join(tmpdir(), "omp-e2big-prov-"));
    try {
      const pOk = join(td, "ok.json");
      writeFileSync(pOk, makeProvidersJson(25));
      expect(readFastLocalAnthropicQuota(pOk)).toBe(true);

      const pFull = join(td, "full.json");
      writeFileSync(pFull, makeProvidersJson(100));
      expect(readFastLocalAnthropicQuota(pFull)).toBe(false);

      const pStale = join(td, "stale.json");
      writeFileSync(pStale, makeProvidersJson(10, 61 * 60_000));
      expect(readFastLocalAnthropicQuota(pStale)).toBeNull();

      expect(readFastLocalAnthropicQuota(join(td, "missing.json"))).toBeNull();
    } finally {
      rmSync(td, { recursive: true, force: true });
    }
  });

  test("isAntigravityE2BigError and detectAntigravityE2BigFailure match E2BIG safely (fail-closed, no retry after toolCalls)", () => {
    const err = "E2BIG: argument list too long, posix_spawn '/home/user/.omp/antigravity-cli/bin/1.5.30/agy'";
    expect(isAntigravityE2BigError(err, "antigravity-cli/gemini-4-neon")).toBe(true);
    expect(isAntigravityE2BigError("E2BIG\nposix_spawn agy", "antigravity-cli/gemini-4-neon")).toBe(true);
    expect(isAntigravityE2BigError("spawn /home/u/.omp/antigravity-cli/bin/1.5.30/agy E2BIG", "antigravity-cli/gemini-4-neon")).toBe(true);
    expect(isAntigravityE2BigError("argument list too long (E2BIG)", "antigravity-cli/gemini-4-neon")).toBe(true);
    expect(isAntigravityE2BigError(err, "anthropic/claude-opus-5-5")).toBe(false);
    expect(isAntigravityE2BigError("429 rate limit", "antigravity-cli/gemini-4-neon")).toBe(false);

    // Matches non-zero failure
    expect(detectAntigravityE2BigFailure(makeResult({ stderrTail: err }))).toBe(err);
    // Matches exit-0 with empty stdout and trailing session error
    expect(detectAntigravityE2BigFailure(makeResult({ ok: true, code: 0, stdout: "" }), err)).toBe(err);
    // Refuses retry when toolCalls > 0 (side-effect guard)
    expect(detectAntigravityE2BigFailure(makeResult({ toolCalls: 1, stderrTail: err }), err)).toBeNull();
    // Refuses false trigger when turn succeeded with real stdout quoting E2BIG
    expect(detectAntigravityE2BigFailure(makeResult({ ok: true, code: 0, stdout: `Explaining ${err}` }))).toBeNull();
    // Refuses cancelled or timed-out turns
    expect(detectAntigravityE2BigFailure(makeResult({ cancelled: true, stderrTail: err }))).toBeNull();
    expect(detectAntigravityE2BigFailure(makeResult({ timedOut: true, stderrTail: err }))).toBeNull();
  });
});

describe("runOmp E2BIG pre-flight and runtime fallback", () => {
  test("default pre-flight threshold is 0 (disabled) and keeps Neon high on >121 KB context", async () => {
    resetAnthropicQuotaCacheForTest();
    expect(E2BIG_CONTEXT_MAX_BYTES_DEFAULT).toBe(0);
    const td = mkdtempSync(join(tmpdir(), "omp-e2big-default-off-"));
    try {
      const home = join(td, "home");
      const repo = join(home, "Github", "vertex-research-public");
      writeFile(join(home, ".omp", "agent", "AGENTS.md"), "a".repeat(74_000));
      writeFile(join(repo, "AGENTS.md"), "v".repeat(50_000)); // 124 KB context
      const seenModels: (string | undefined)[] = [];
      let quotaCalls = 0;

      const res = await runOmp(
        "ch-default-off",
        repo,
        "p".repeat(3_000),
        makeTarget({ model: "antigravity-cli/gemini-4-neon:high" }),
        {
          homeDir: home,
          env: {},
          defaultModel: "antigravity-cli/gemini-4-neon:high",
          checkAnthropicQuota: async () => {
            quotaCalls++;
            return true;
          },
          runAttempt: async (_k, _cwd, _p, t): Promise<RunOmpAttemptOutcome> => {
            seenModels.push(t.model);
            return { result: makeResult({ ok: true, code: 0, stdout: "done on neon", model: t.model }) };
          },
        },
      );

      expect(quotaCalls).toBe(0);
      expect(seenModels).toEqual(["antigravity-cli/gemini-4-neon:high"]);
      expect(res.ok).toBe(true);
      expect(res.antigravityE2BigFallback).toBeUndefined();
    } finally {
      rmSync(td, { recursive: true, force: true });
    }
  });

  test("pre-flight switches to Opus 5.5 when explicit threshold >= 80 KB is set and Anthropic quota is open", async () => {
    resetAnthropicQuotaCacheForTest();
    const td = mkdtempSync(join(tmpdir(), "omp-e2big-pre-"));
    try {
      const home = join(td, "home");
      const repo = join(home, "Github", "big-repo");
      writeFile(join(home, ".omp", "agent", "AGENTS.md"), "a".repeat(74_000));
      writeFile(join(repo, "CLAUDE.md"), "c".repeat(4_000)); // 78 KB context + 3 KB prompt = 81 KB >= 80 KB
      const seenModels: (string | undefined)[] = [];
      let quotaCalls = 0;

      const res = await runOmp(
        "ch-pre-1",
        repo,
        "p".repeat(3_000),
        makeTarget(),
        {
          homeDir: home,
          env: { FM_SPAWN_E2BIG_CONTEXT_MAX_BYTES: "80000" },
          defaultModel: "antigravity-cli/gemini-4-neon",
          checkAnthropicQuota: async () => {
            quotaCalls++;
            return true;
          },
          runAttempt: async (_k, _cwd, _p, t): Promise<RunOmpAttemptOutcome> => {
            seenModels.push(t.model);
            return { result: makeResult({ ok: true, code: 0, stdout: "done on opus", model: t.model }) };
          },
        },
      );

      expect(quotaCalls).toBe(1);
      expect(seenModels).toEqual([ANTIGRAVITY_DISABLED_FALLBACK_MODEL]);
      expect(res.ok).toBe(true);
      expect(res.antigravityE2BigFallback?.phase).toBe("preflight");
      expect(res.antigravityE2BigFallback?.to).toBe(ANTIGRAVITY_DISABLED_FALLBACK_MODEL);
      expect(res.antigravityE2BigFallback?.contextBytes).toBe(78_000);
      expect(res.antigravityE2BigFallback?.promptBytes).toBe(3_000);
      expect(res.fallbackEvents?.[0]?.reason).toBe("model-switch");
    } finally {
      rmSync(td, { recursive: true, force: true });
    }
  });

  test("pre-flight uses fast local providers.json without calling live quota probe", async () => {
    resetAnthropicQuotaCacheForTest();
    const td = mkdtempSync(join(tmpdir(), "omp-e2big-fast-"));
    try {
      const home = join(td, "home");
      const repo = join(home, "Github", "big-repo");
      writeFile(join(home, ".omp", "agent", "AGENTS.md"), "a".repeat(82_000));
      mkdirSync(repo, { recursive: true });
      const provPath = join(td, "providers.json");
      writeFileSync(provPath, makeProvidersJson(15));
      const seenModels: (string | undefined)[] = [];

      const res = await runOmp("ch-fast-1", repo, "hi", makeTarget(), {
        homeDir: home,
        env: { FM_SPAWN_E2BIG_CONTEXT_MAX_BYTES: "80000" },
        providersJsonPath: provPath,
        defaultModel: "antigravity-cli/gemini-4-neon",
        runAttempt: async (_k, _cwd, _p, t): Promise<RunOmpAttemptOutcome> => {
          seenModels.push(t.model);
          return { result: makeResult({ ok: true, code: 0, stdout: "ok", model: t.model }) };
        },
      });

      expect(seenModels).toEqual([ANTIGRAVITY_DISABLED_FALLBACK_MODEL]);
      expect(res.antigravityE2BigFallback?.phase).toBe("preflight");
    } finally {
      rmSync(td, { recursive: true, force: true });
    }
  });

  test("pre-flight denied quota avoids redundant second probe on runtime E2BIG crash", async () => {
    resetAnthropicQuotaCacheForTest();
    const td = mkdtempSync(join(tmpdir(), "omp-e2big-deny-"));
    try {
      const home = join(td, "home");
      const repo = join(home, "Github", "big-repo");
      writeFile(join(home, ".omp", "agent", "AGENTS.md"), "a".repeat(85_000));
      mkdirSync(repo, { recursive: true });
      let quotaCalls = 0;
      let attempts = 0;
      let rollbacks = 0;

      const res = await runOmp("ch-deny-1", repo, "hi", makeTarget(), {
        homeDir: home,
        env: { FM_SPAWN_E2BIG_CONTEXT_MAX_BYTES: "80000" },
        defaultModel: "antigravity-cli/gemini-4-neon",
        checkAnthropicQuota: async () => {
          quotaCalls++;
          return false;
        },
        rollbackSession: () => {
          rollbacks++;
          return "truncated";
        },
        runAttempt: async (): Promise<RunOmpAttemptOutcome> => {
          attempts++;
          return {
            result: makeResult({ ok: false, code: 1, stderrTail: "E2BIG: argument list too long, posix_spawn agy" }),
            lastErrorMessage: "E2BIG: argument list too long, posix_spawn agy",
          };
        },
      });

      expect(quotaCalls).toBe(1);
      expect(attempts).toBe(1);
      expect(rollbacks).toBe(1);
      expect(res.ok).toBe(false);
      expect(res.stderrTail).toContain("E2BIG");
    } finally {
      rmSync(td, { recursive: true, force: true });
    }
  });

  test("pre-flight quota check respects ❌ Stop cancellation", async () => {
    resetAnthropicQuotaCacheForTest();
    const td = mkdtempSync(join(tmpdir(), "omp-e2big-cancel-"));
    try {
      const home = join(td, "home");
      const repo = join(home, "Github", "big-repo");
      writeFile(join(home, ".omp", "agent", "AGENTS.md"), "a".repeat(85_000));
      mkdirSync(repo, { recursive: true });
      const target = makeTarget({ channelId: "ch-cancel-e2big" });
      let attempts = 0;

      const res = await runOmp("ch-cancel-1", repo, "hi", target, {
        homeDir: home,
        env: { FM_SPAWN_E2BIG_CONTEXT_MAX_BYTES: "80000" },
        defaultModel: "antigravity-cli/gemini-4-neon",
        checkAnthropicQuota: async (_m, signal) => {
          stopRun(target.channelId);
          expect(signal?.aborted).toBe(true);
          return true;
        },
        runAttempt: async (): Promise<RunOmpAttemptOutcome> => {
          attempts++;
          return { result: makeResult({ ok: true, code: 0, stdout: "should not run" }) };
        },
      });

      expect(attempts).toBe(0);
      expect(res.cancelled).toBe(true);
      expect(res.ok).toBe(false);
    } finally {
      rmSync(td, { recursive: true, force: true });
    }
  });

  test("runtime E2BIG fallback rolls back poisoned turn and retries once on Opus 5.5", async () => {
    resetAnthropicQuotaCacheForTest();
    const td = mkdtempSync(join(tmpdir(), "omp-e2big-rt-"));
    try {
      const home = join(td, "home");
      const repo = join(home, "Github", "small-repo");
      mkdirSync(repo, { recursive: true });
      const seenModels: (string | undefined)[] = [];
      let rollbacks = 0;

      const res = await runOmp("ch-rt-1", repo, "hi", makeTarget(), {
        homeDir: home,
        env: { FM_SPAWN_E2BIG_CONTEXT_MAX_BYTES: "0" },
        defaultModel: "antigravity-cli/gemini-4-neon",
        checkAnthropicQuota: async () => true,
        rollbackSession: () => {
          rollbacks++;
          return "truncated";
        },
        runAttempt: async (_k, _cwd, _p, t): Promise<RunOmpAttemptOutcome> => {
          seenModels.push(t.model);
          if (seenModels.length === 1) {
            return {
              result: makeResult({
                ok: false,
                code: 1,
                durationMs: 150,
                stderrTail: "E2BIG: argument list too long, posix_spawn '/home/u/.omp/antigravity-cli/bin/1.5.30/agy'",
              }),
              lastErrorMessage: "E2BIG: argument list too long, posix_spawn '/home/u/.omp/antigravity-cli/bin/1.5.30/agy'",
              lastErrorModel: "antigravity-cli/gemini-4-neon",
            };
          }
          return {
            result: makeResult({ ok: true, code: 0, durationMs: 250, stdout: "recovered on opus", model: t.model }),
          };
        },
      });

      expect(rollbacks).toBe(1);
      expect(seenModels).toEqual(["antigravity-cli/gemini-4-neon", ANTIGRAVITY_DISABLED_FALLBACK_MODEL]);
      expect(res.ok).toBe(true);
      expect(res.stdout).toBe("recovered on opus");
      expect(res.durationMs).toBe(400);
      expect(res.antigravityE2BigFallback?.phase).toBe("runtime");
      expect(res.antigravityE2BigFallback?.error).toContain("E2BIG");
      expect(res.fallbackEvents?.[0]?.reason).toBe("error-fallback");
    } finally {
      rmSync(td, { recursive: true, force: true });
    }
  });

  test("runtime E2BIG after replay-limit rotation merges duration without double-counting", async () => {
    resetAnthropicQuotaCacheForTest();
    const td = mkdtempSync(join(tmpdir(), "omp-e2big-rot-"));
    try {
      const home = join(td, "home");
      const repo = join(home, "Github", "small-repo");
      mkdirSync(repo, { recursive: true });
      let call = 0;

      const res = await runOmp("ch-rot-1", repo, "hi", makeTarget(), {
        homeDir: home,
        env: { FM_SPAWN_E2BIG_CONTEXT_MAX_BYTES: "0" },
        defaultModel: "antigravity-cli/gemini-4-neon",
        checkAnthropicQuota: async () => true,
        rollbackSession: () => "truncated",
        runAttempt: async (_k, _cwd, _p, t): Promise<RunOmpAttemptOutcome> => {
          call++;
          if (call === 1) {
            return {
              result: makeResult({
                ok: false,
                code: 1,
                durationMs: 100,
                stderrTail: "Antigravity CLI conversation replay is 160000 bytes, above the 150000-byte limit",
              }),
            };
          }
          if (call === 2) {
            return {
              result: makeResult({
                ok: false,
                code: 1,
                durationMs: 200,
                stderrTail: "E2BIG: argument list too long, posix_spawn agy",
              }),
            };
          }
          return {
            result: makeResult({ ok: true, code: 0, durationMs: 300, stdout: "ok after rotate+e2big", model: t.model }),
          };
        },
      });

      expect(call).toBe(3);
      expect(res.ok).toBe(true);
      expect(res.durationMs).toBe(600);
      expect(res.antigravityReplayLimitRotated?.bytes).toBe(160_000);
      expect(res.antigravityE2BigFallback?.phase).toBe("runtime");
    } finally {
      rmSync(td, { recursive: true, force: true });
    }
  });
});
