import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  blocked,
  command,
  detail,
  detailRows,
  formatList,
  hashOf,
  isTrading,
  line,
  parseCollect,
  parseShow,
  pickRows,
  state,
  type Timer,
} from "../../src/ops/automations.ts";
import {
  ANTIGRAVITY_DISABLED_FALLBACK_MODEL,
  defaultModel,
  hasSession,
  isAntigravityDisabledError,
  isAntigravityModel,
  isSmallContextModel,
  isolatedTag,
  modelArgs,
  ompArgs,
  qwenSessionKey,
  resetSession,
  resolvePostRunSessionFile,
  runModel,
  runOmp,
  stopRun,
  storedModel,
  veniceOverlay,
  waitSessionFreeOrCancel,
  type RunResult,
} from "../../src/jobs/omp.ts";
import {
  ago,
  bar as sessionBar,
  clip,
  forkFile,
  kTokens,
  modeArgs,
  modeOverlay,
  modePreamble,
  parseTodoText,
  readTodos,
  sessionLocked,
  StateStore,
  trashFile,
  waitSessionFree,
  withSessionLock,
} from "../../src/jobs/ompsession.ts";
import {
  bar,
  collectCpu,
  collectMem,
  cpuBusyPct,
  formatCpu,
  formatGpu,
  formatMem,
  header,
  parseGpuLine,
  parseMeminfo,
  procCpuShare,
  progName,
  rigReport,
  topByName,
} from "../../src/ops/rigstats.ts";
import { VoiceDebug } from "../../src/voice/voicedebug.ts";

describe("src/rigstats.ts live Linux collectors & formatters", () => {
  test("collectCpu, collectMem, rigReport, and pure helpers work end-to-end", async () => {
    expect(cpuBusyPct("cpu  100 0 50 850 0 0 0 0", "cpu  120 0 60 920 0 0 0 0")).toBeCloseTo(30, 0);
    const mem = parseMeminfo("MemTotal: 16000000 kB\nMemAvailable: 8000000 kB\nSwapTotal: 2000000 kB\nSwapFree: 1000000 kB\n");
    expect(mem.totalMiB).toBeGreaterThan(15000);
    const gpu = parseGpuLine("RTX 5090, 42, 4096, 32768, 55, 180.5, 575.0, 35");
    expect(gpu.name).toBe("RTX 5090");
    expect(progName("/usr/bin/python3")).toBe("python3");
    expect(topByName([{ name: "bun", value: 10 }, { name: "bun", value: 15 }, { name: "node", value: 5 }], 2)).toEqual([
      { name: "bun", value: 25 },
      { name: "node", value: 5 },
    ]);
    expect(bar(50, 10)).toHaveLength(10);
    expect(formatCpu({ model: "Ryzen", usagePct: 25, cores: 16, load: [1, 1.5, 2], tempC: 55, top: [{ name: "bun", value: 12 }] })).toContain("CPU");
    expect(formatMem({ ...mem, top: [{ name: "bun", value: 512 }] })).toContain("Memory");
    expect(formatGpu({ ...gpu, procs: [{ name: "python3", value: 2048 }] })).toContain("RTX 5090");
    expect(header("rig", 90061)).toContain("rig");

    const shares = procCpuShare(
      new Map([["10", ["bun", 100]]]),
      new Map([["10", ["bun", 140]]]),
      100,
    );
    expect(shares[0]?.name).toBe("bun");

    const cpuLive = await collectCpu(10);
    expect(cpuLive.cores).toBeGreaterThan(0);
    const memLive = await collectMem();
    expect(memLive.totalMiB).toBeGreaterThan(0);

    const repCpu = await rigReport("cpu");
    expect(repCpu).toContain("CPU");
    const repMem = await rigReport("memory");
    expect(repMem).toContain("Memory");
    const repGpu = await rigReport("gpu");
    expect(repGpu.length).toBeGreaterThan(0);
    const repAll = await rigReport("stats");
    expect(repAll).toContain("CPU");
    expect(repAll).toContain("Memory");
  });
});

describe("src/automations.ts formatting, controls, and rules", () => {
  test("parseShow, parseCollect, state, line, formatList, detail, detailRows, pickRows, blocked, command", () => {
    const raw = [
      JSON.stringify([
        { unit: "fm-tick.timer", activates: "fm-tick.service", next: 1800000000000000, last: 1799999000000000 },
        { unit: "weekly-update.timer", activates: "weekly-update.service", next: 0, last: 0 },
      ]),
      "@@@",
      "Id=fm-tick.timer",
      "Description=FIRSTMATE tick",
      "Triggers=fm-tick.service",
      "ActiveState=active",
      "SubState=waiting",
      "UnitFileState=enabled",
      "NextElapseUSecRealtime=1800000000000000",
      "LastTriggerUSec=1799999000000000",
      "",
      "Id=weekly-update.timer",
      "Description=Weekly update",
      "Triggers=weekly-update.service",
      "ActiveState=inactive",
      "SubState=dead",
      "UnitFileState=disabled",
      "",
      "@@@",
      "Id=fm-tick.service",
      "ActiveState=inactive",
      "SubState=dead",
      "Result=success",
      "ExecMainStatus=0",
      "",
      "Id=weekly-update.service",
      "ActiveState=failed",
      "SubState=failed",
      "Result=exit-code",
      "ExecMainStatus=1",
    ].join("\n");

    expect(parseShow("Id=a.timer\nActiveState=active\n")).toHaveLength(1);
    const timers = parseCollect("rig", raw);
    expect(timers.length).toBeGreaterThanOrEqual(2);
    const okTimer = timers.find((t) => t.timer === "fm-tick.timer")!;
    const pausedTimer = timers.find((t) => t.timer === "weekly-update.timer")!;
    expect(state(okTimer)).toBe("ok");
    expect(state(pausedTimer)).toBe("paused");
    expect(line(okTimer, 1_799_999_500_000)).toContain("fm-tick");
    expect(line(pausedTimer, 1_799_999_500_000)).toContain("paused");

    const tradingTimer: Timer = {
      ...okTimer,
      host: "remote-vps",
      timer: "ibkr-order.timer",
      service: "ibkr-order.service",
    };
    expect(isTrading(tradingTimer)).toBe(true);
    expect(blocked(pausedTimer, "run")).not.toBeNull();
    expect(command(okTimer, "run")).toEqual(["start", "--no-block", "fm-tick.service"]);
    expect(command(okTimer, "pause")).toEqual(["disable", "--now", "fm-tick.timer"]);
    expect(command(okTimer, "resume")).toEqual(["enable", "--now", "fm-tick.timer"]);

    const pages = formatList([
      { host: "rig", timers: [...timers, { ...okTimer, timer: "systemd-tmpfiles.timer", os: true, service: "systemd-tmpfiles.service" }] },
      { host: "remote-vps", timers: [tradingTimer], error: "ssh unreachable" },
    ], 1_799_999_500_000);
    expect(pages.join("\n")).toContain("Automations");
    expect(pages.join("\n")).toContain("OS timers");
    expect(pages.join("\n")).toContain("ssh unreachable");

    expect(detail(tradingTimer)).toContain("Trading unit");
    expect(detail(pausedTimer)).toContain("paused");
    expect(detailRows(okTimer)).toHaveLength(1);
    expect(pickRows([{ host: "rig", timers }])).toHaveLength(1);
    expect(hashOf("fm-tick.timer")).toHaveLength(10);
  });
});

describe("src/voicedebug.ts isolated recorder lifecycle", () => {
  test("VoiceDebug records events, owner packets, bot clips, prunes old dirs, and finishes cleanly in tmpdir", () => {
    const dir = mkdtempSync(join(tmpdir(), "vd-test-"));
    try {
      const flag = join(dir, "flag");
      const root = join(dir, "captures");
      expect(VoiceDebug.start(() => {}, { flagPath: flag, rootDir: root })).toBeNull();

      writeFileSync(flag, "1");
      mkdirSync(join(root, "2026-01-01"), { recursive: true });
      mkdirSync(join(root, "2026-01-02"), { recursive: true });
      mkdirSync(join(root, "2026-01-03"), { recursive: true });

      const logs: string[] = [];
      const rec = VoiceDebug.start((m) => logs.push(m), { flagPath: flag, rootDir: root, keep: 2 })!;
      expect(rec).not.toBeNull();
      // Oldest captures pruned down to keep-1 before creating new capture
      expect(readdirSync(root).length).toBeLessThanOrEqual(2);

      rec.ev("join", { channel: "voice" });
      rec.packet(Buffer.from([0x11, 0x22, 0x33, 0x44]), false);
      rec.packet(Buffer.from([0x55, 0x66, 0x77, 0x88]), true);

      const sampleClip = join(dir, "clip.ogg");
      writeFileSync(sampleClip, Buffer.from("OggS-fake"));
      rec.clip(sampleClip, "greeting");
      rec.finish("owner-left");

      expect(existsSync(join(rec.dir, "events.jsonl"))).toBe(true);
      expect(existsSync(join(rec.dir, "summary.json"))).toBe(true);
      expect(existsSync(join(rec.dir, "owner.ogg"))).toBe(true);
      expect(existsSync(join(rec.dir, "bot-001.ogg"))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("src/ompsession.ts helpers, locks, todos, and file ops", () => {
  test("parseTodoText, readTodos, forkFile, trashFile, StateStore, modeOverlay, and session locks", async () => {
    const parsed = parseTodoText("Overall: 1/2 done\n  Phase 1:\n- [x] Done task\n- [ ] Open task\n");
    expect(parsed.items).toHaveLength(2);
    expect(parsed.summary).toContain("1/2");

    const dir = mkdtempSync(join(tmpdir(), "ompsess-extra-"));
    try {
      const f = join(dir, "s1.jsonl");
      writeFileSync(
        f,
        JSON.stringify({
          type: "message",
          message: { role: "assistant", content: [{ type: "toolCall", name: "todo_write", arguments: { ops: [{ op: "add", content: "Ship", status: "in_progress" }] } }] },
        }) + "\n",
      );
      const todos = readTodos(f);
      expect(todos === null || Array.isArray(todos.items)).toBe(true);

      const dest = join(dir, "forked");
      const forked = forkFile(f, dest);
      expect(existsSync(forked)).toBe(true);
      trashFile(forked);
      expect(existsSync(forked)).toBe(false);

      const store = new StateStore(join(dir, "state.json"));
      store.update("k1", (s) => ({ ...s, mode: { effort: "high", plan: true, advisor: false, extendedContext: true, goal: "Win" } }));
      const mode = store.get("k1").mode!;
      const ov = modeOverlay(join(dir, "overlays"), "k1", mode);
      expect(ov && existsSync(ov)).toBe(true);
      expect(modeArgs(mode, ov, false)).toContain("--thinking");
      expect(modePreamble(mode)).toContain("Win");

      expect(kTokens(1500)).toBe("1.5k");
      expect(sessionBar(50, 10)).toHaveLength(10);
      expect(ago(Date.now() - 120_000)).toContain("m");
      expect(clip("a".repeat(50), 20).length).toBeLessThanOrEqual(20);

      expect(sessionLocked("lock-k")).toBe(false);
      await withSessionLock("lock-k", async () => {
        expect(sessionLocked("lock-k")).toBe(true);
      });
      await waitSessionFree("lock-k");
      expect(sessionLocked("lock-k")).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("src/omp.ts runOmp fallback orchestration & session helpers", () => {
  function baseResult(overrides: Partial<RunResult> = {}): RunResult {
    return {
      ok: true,
      code: 0,
      stdout: "ok",
      stderrTail: "",
      durationMs: 100,
      timedOut: false,
      cancelled: false,
      model: "antigravity-cli/gemini-4-neon",
      ...overrides,
    };
  }

  test("runOmp passes through normal result, skips fallback when no quota, switches when quota available, and honors stopRun cancel", async () => {
    const okRes = await runOmp("k1", "/tmp", "hi", { channelId: "ch-omp-1" }, {
      runAttempt: async () => ({ result: baseResult() }),
    });
    expect(okRes.ok).toBe(true);

    // Antigravity disabled error + quota unavailable -> returns original failure
    const disabledFirst = baseResult({ ok: false, code: 1, stderrTail: "This model is temporarily disabled due to violation of terms of service" });
    const skipped = await runOmp("k2", "/tmp", "hi", { channelId: "ch-omp-2" }, {
      runAttempt: async () => ({ result: disabledFirst, lastErrorMessage: "temporarily disabled", lastErrorModel: "antigravity-cli/gemini-4-neon" }),
      checkAnthropicQuota: async () => false,
    });
    expect(skipped.ok).toBe(false);
    expect(skipped.antigravityDisabledFallback).toBeUndefined();

    // Antigravity disabled error + quota available -> switches to fallback model
    let attempts = 0;
    const switched = await runOmp("k3", "/tmp", "hi", { channelId: "ch-omp-3" }, {
      runAttempt: async (_k, _c, _p, t) => {
        attempts++;
        if (attempts === 1) {
          return { result: disabledFirst, lastErrorMessage: "temporarily disabled", lastErrorModel: "antigravity-cli/gemini-4-neon" };
        }
        return { result: baseResult({ ok: true, model: t.model, stdout: "recovered on claude" }) };
      },
      checkAnthropicQuota: async () => true,
    });
    expect(switched.ok).toBe(true);
    expect(switched.model).toBe(ANTIGRAVITY_DISABLED_FALLBACK_MODEL);
    expect(switched.antigravityDisabledFallback?.to).toBe(ANTIGRAVITY_DISABLED_FALLBACK_MODEL);
    expect(switched.fallbackEvents?.length).toBe(1);

    // User cancels during quota check via stopRun
    const cancelled = await runOmp("k4", "/tmp", "hi", { channelId: "ch-omp-4" }, {
      runAttempt: async () => ({ result: disabledFirst, lastErrorMessage: "temporarily disabled" }),
      checkAnthropicQuota: async (_m, signal) => {
        expect(stopRun("ch-omp-4")).toBe(true);
        expect(signal?.aborted).toBe(true);
        return true;
      },
    });
    expect(cancelled.cancelled).toBe(true);
  });

  test("omp pure helpers: model resolution, args, overlays, session file selection", async () => {
    expect(isAntigravityModel("antigravity-cli/gemini-4-neon")).toBe(true);
    expect(isAntigravityModel("anthropic/claude-opus-5-5")).toBe(false);
    expect(isAntigravityDisabledError("account temporarily disabled", "antigravity-cli/gemini-4-neon")).toBe(true);
    expect(isSmallContextModel("inkling/small-v1")).toBe(true);
    expect(isSmallContextModel("venice/venice-uncensored")).toBe(false);
    expect(qwenSessionKey("ch1", "nous/qwen/qwen4-max:free")).toBe("ch1-nous");
    expect(isolatedTag("venice/venice-uncensored")).toBe("venice");
    expect(runModel("anthropic/claude-sonnet-4-6", "anthropic/claude-opus-5-5", "anthropic/claude-opus-5-5")).toBe("anthropic/claude-sonnet-4-6");
    expect(runModel(undefined, "anthropic/claude-opus-5-5", "anthropic/claude-sonnet-4-6")).toBe("anthropic/claude-opus-5-5");
    expect(modelArgs("anthropic/claude-opus-5-5", [], "high")).toContain("--thinking");
    expect(ompArgs("k", "hello", true, undefined, "anthropic/claude-opus-5-5")).toContain("--continue");
    expect(veniceOverlay("venice/venice-uncensored")).toContain("venice");
    expect(await waitSessionFreeOrCancel("free-key", "ch-free")).toBe(true);

    const dir = mkdtempSync(join(tmpdir(), "omp-helper-"));
    try {
      const cfg = join(dir, "config.yml");
      writeFileSync(cfg, "modelRoles:\n  default: anthropic/claude-opus-5-5\n");
      expect(defaultModel(cfg)).toBe("anthropic/claude-opus-5-5");

      const sf = join(dir, "s1.jsonl");
      writeFileSync(sf, JSON.stringify({ type: "model_change", model: "anthropic/claude-opus-5-5" }) + "\n");
      expect(storedModel(sf)).toBe("anthropic/claude-opus-5-5");
      expect(
        resolvePostRunSessionFile({
          resumeFile: sf,
          cont: false,
          postNewest: sf,
        }),
      ).toBe(sf);
      expect(hasSession("definitely-absent-session-key-xyz")).toBe(false);
      resetSession("definitely-absent-session-key-xyz");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
