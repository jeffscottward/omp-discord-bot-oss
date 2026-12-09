import { describe, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { turboHub } from "../../src/core/turbo-log.ts";
import { RunHeartbeat, SessionTail } from "../../src/jobs/heartbeat.ts";
import { ModelOverrides, defaultModel as modelsDefaultModel } from "../../src/providers/models.ts";
import { isResumeAllowedForModel } from "../../src/core/model-resolver.ts";
import {
  defaultModel as ompDefaultModel,
  isolatedTag,
  modelArgs,
  ompArgs,
  qwenSessionKey,
  resolvePostRunSessionFile,
  runModel,
  runOmp,
  sessionDir,
  stopRun,
  storedModel,
} from "../../src/jobs/omp.ts";
import { withSessionLock } from "../../src/jobs/ompsession.ts";
import { lastModel, makerOf, sessionFast, sessionModel, sessionThinking } from "../../src/providers/provider.ts";
import { buildTail, lastThinking, modelWithThinking } from "../../src/format/replytail.ts";

const L = (o: object) => `${JSON.stringify(o)}\n`;

describe("RunHeartbeat + SessionTail turn-scoped model & thinking", () => {
  test("continued session shows modelHint + thinkingHint before new bytes, ignores error attempts, switches on fallback", () => {
    const dir = mkdtempSync(join(tmpdir(), "hb-int-"));
    try {
      const file = join(dir, "2026-11-23-session.jsonl");
      const preRun =
        L({ type: "model_change", model: "venice/deepseek-v4-1-flash-1017" }) +
        L({ type: "thinking_level_change", thinkingLevel: "off" }) +
        L({
          type: "message",
          timestamp: new Date(1_000).toISOString(),
          message: { role: "assistant", provider: "venice", model: "deepseek-v4-1-flash-1017", stopReason: "stop", content: [] },
        });
      writeFileSync(file, preRun);

      // SessionTail backwards compat: pre-offset model/thinking still readable, turnModel/turnThinking empty.
      const tail = new SessionTail(file, Buffer.byteLength(preRun));
      expect(tail.model).toBe("venice/deepseek-v4-1-flash-1017");
      expect(tail.thinking).toBe("off");
      expect(tail.turnModel).toBe("");
      expect(tail.turnThinking).toBe("");

      const started = Date.now();
      const hb = new RunHeartbeat(started, dir, undefined, "antigravity-cli/gemini-4-neon", "xhigh");

      // Tick 0 (no new bytes): MUST display this turn's requested model & thinking, NOT stale Venice / off.
      const v0 = hb.sample(started + 1_000);
      expect(v0.model).toBe("antigravity-cli/gemini-4-neon");
      expect(v0.thinking).toBe("xhigh");
      const text0 = hb.tick(started + 1_500);
      expect(text0).toContain("antigravity-cli/gemini-4-neon");
      expect(text0).toContain("xhigh");
      expect(text0).not.toContain("venice/deepseek-v4-1-flash-1017");

      // Mid-turn error attempt MUST be ignored (neither hijacks modelHint nor overwrites fallback).
      appendFileSync(
        file,
        L({
          type: "message",
          timestamp: new Date(started + 2_000).toISOString(),
          message: { role: "assistant", provider: "venice", model: "deepseek-v4-1-flash-1017", stopReason: "error", content: [] },
        }),
      );
      const vErr = hb.sample(started + 2_500);
      expect(vErr.model).toBe("antigravity-cli/gemini-4-neon");
      expect(vErr.thinking).toBe("xhigh");

      // Mid-turn fallback to Opus + thinking change immediately updates Working display.
      appendFileSync(
        file,
        L({ type: "thinking_level_change", configured: "auto", thinkingLevel: "high" }) +
          L({
            type: "message",
            timestamp: new Date(started + 3_000).toISOString(),
            message: { role: "assistant", provider: "antigravity-cli", model: "claude-opus-5-5:high", stopReason: "toolUse", content: [] },
          }),
      );
      const vFallback = hb.sample(started + 3_500);
      expect(vFallback.model).toBe("antigravity-cli/claude-opus-5-5");
      expect(vFallback.thinking).toBe("high (auto)");

      // Subsequent error attempt does not clobber the active non-error turnModel.
      appendFileSync(
        file,
        L({
          type: "message",
          timestamp: new Date(started + 4_000).toISOString(),
          message: { role: "assistant", provider: "openrouter", model: "broken-model", stopReason: "error", content: [] },
        }),
      );
      expect(hb.sample(started + 4_500).model).toBe("antigravity-cli/claude-opus-5-5");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Antigravity Neon default + ompArgs + modelArgs", () => {
  test("defaultModel in both omp.ts and models.ts strips :xhigh", () => {
    const dir = mkdtempSync(join(tmpdir(), "cfg-neon-"));
    try {
      const cfg = join(dir, "config.yml");
      writeFileSync(cfg, "defaultThinkingLevel: auto\nmodelRoles:\n  default: antigravity-cli/gemini-4-neon:xhigh\n");
      expect(ompDefaultModel(cfg)).toBe("antigravity-cli/gemini-4-neon");
      expect(modelsDefaultModel(cfg)).toBe("antigravity-cli/gemini-4-neon");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("small-context local models (inkling/*) run the light path: no tools/skills/rules/context, no session", () => {
    const args = ompArgs("chan-ink", "hello", true, undefined, "inkling/inkling-2-mini", [], false, "off");
    expect(args).toContain("--no-session");
    expect(args).not.toContain("--session-dir");
    for (const f of ["--no-tools", "--no-skills", "--no-rules", "--no-context-files", "--no-extensions", "--no-lsp", "--system-prompt"]) {
      expect(args).toContain(f);
    }
    expect(args.filter((a) => a === "--thinking").length).toBe(1);
    expect(args[args.length - 1]).toBe("hello");
    // A normal pooled model keeps the full coding path (session dir, tools allowed).
    const claude = ompArgs("chan-1", "hi", true, undefined, "anthropic/claude-opus-5-5");
    expect(claude).toContain("--session-dir");
    expect(claude).not.toContain("--no-context-files");
  });

  test("runModel + ompArgs for antigravity-cli/gemini-4-neon:xhigh passes clean --model and NO veniceOverlay", () => {
    const rawDefault = "antigravity-cli/gemini-4-neon:xhigh";
    expect(isolatedTag(rawDefault)).toBeNull();
    expect(isolatedTag("antigravity-cli/gemini-4-neon")).toBeNull();
    expect(qwenSessionKey("chan-1", rawDefault)).toBe("chan-1");

    const resolvedModel = runModel(undefined, rawDefault);
    expect(resolvedModel).toBe("antigravity-cli/gemini-4-neon");
    expect(runModel(undefined, rawDefault, "anthropic/claude-opus-5-5")).toBe("antigravity-cli/gemini-4-neon");
    expect(runModel(undefined, rawDefault, "venice/zai-org-glm-5-2")).toBeUndefined();

    const argsFromResolved = ompArgs("chan-1", "hello", true, undefined, resolvedModel);
    expect(argsFromResolved).toContain("--model");
    expect(argsFromResolved[argsFromResolved.indexOf("--model") + 1]).toBe("antigravity-cli/gemini-4-neon");
    expect(argsFromResolved).not.toContain("--config");
    expect(argsFromResolved).not.toContain("--thinking");

    // Passing raw spec with :xhigh splits cleanly into --model + --thinking xhigh, still NO veniceOverlay.
    const argsFromRaw = ompArgs("chan-1", "hello", true, undefined, rawDefault);
    expect(argsFromRaw).toEqual(expect.arrayContaining(["--model", "antigravity-cli/gemini-4-neon", "--thinking", "xhigh"]));
    expect(argsFromRaw).not.toContain("--config");

    // Explicit --thinking in extraArgs suppresses duplicate --thinking from model spec.
    const argsWithOverride = ompArgs("chan-1", "hello", true, undefined, rawDefault, ["--thinking", "low"]);
    expect(argsWithOverride.filter((a) => a === "--thinking")).toHaveLength(1);
    expect(argsWithOverride[argsWithOverride.indexOf("--thinking") + 1]).toBe("low");

    // Venice still gets isolation overlay and --thinking off.
    const venice = modelArgs("venice/zai-org-glm-5-2");
    expect(venice).toContain("--config");
    expect(venice).toEqual(expect.arrayContaining(["--model", "venice/zai-org-glm-5-2", "--thinking", "off"]));
  });

  test("runOmp /resume guard allows in-session venice resume and rejects external path; lock cancellation returns cancelled: true", async () => {
    // External path for venice is still rejected.
    await expect(
      runOmp("chan-int-venice", "/tmp", "hi", { channelId: "c-ext", model: "venice/zai-org-glm-5-2", resumeFile: "/tmp/pane.jsonl" }),
    ).rejects.toThrow(/-venice session/);

    // In-session resume file inside sessionDir(key) passes guard; cancelling while waiting on session lock exits cleanly without spawn.
    const key = `inttest-${Date.now()}-venice`;
    const insideResume = join(sessionDir(key), "prev.jsonl");
    const channelId = `chan-cancel-${Date.now()}`;
    const gate = Promise.withResolvers<void>();

    const lockPromise = withSessionLock(key, () => gate.promise);
    const runPromise = runOmp(key, "/tmp", "hi", {
      channelId,
      model: "venice/zai-org-glm-5-2",
      resumeFile: insideResume,
    });

    // Wait a microtask so runOmp reaches await waitSessionFree(key).
    await Promise.resolve();
    expect(stopRun(channelId)).toBe(true);
    gate.resolve();
    await lockPromise;

    const res = await runPromise;
    expect(res.cancelled).toBe(true);
    expect(res.ok).toBe(false);
  });

  test("MAJOR #1: resolvePostRunSessionFile never observes a stale pre-existing session on failed/aborted fresh turns", () => {
    const staleVenice = "/tmp/sess/2026-11-22-venice.jsonl";
    const freshNew = "/tmp/sess/2026-11-23-fresh.jsonl";

    // Failed/aborted /new (fresh=true) where no new file was created: postNewest === preExistingNewest -> undefined.
    expect(
      resolvePostRunSessionFile({
        cont: true,
        fresh: true,
        preExistingNewest: staleVenice,
        postNewest: staleVenice,
      }),
    ).toBeUndefined();

    // Non-continued run (!cont) where only a pre-existing file sits in dir -> undefined.
    expect(
      resolvePostRunSessionFile({
        cont: false,
        fresh: false,
        preExistingNewest: staleVenice,
        postNewest: staleVenice,
      }),
    ).toBeUndefined();

    // Successful fresh turn creates a new file distinct from preExistingNewest -> returns new file.
    expect(
      resolvePostRunSessionFile({
        cont: true,
        fresh: true,
        preExistingNewest: staleVenice,
        postNewest: freshNew,
      }),
    ).toBe(freshNew);

    // Continued turn (cont=true, fresh=false) still observes the pre-existing file (from pre-spawn byte offset).
    expect(
      resolvePostRunSessionFile({
        cont: true,
        fresh: false,
        preExistingNewest: staleVenice,
        postNewest: staleVenice,
      }),
    ).toBe(staleVenice);

    // Explicit resumeFile always wins.
    expect(
      resolvePostRunSessionFile({
        resumeFile: staleVenice,
        cont: false,
        fresh: true,
        preExistingNewest: staleVenice,
        postNewest: staleVenice,
      }),
    ).toBe(staleVenice);
  });

  test("MINOR #10: modelArgs and ompArgs honor thinkingOverride over embedded model:thinking suffix", () => {
    expect(modelArgs("antigravity-cli/gemini-4-neon:xhigh", [], "low")).toEqual([
      "--model",
      "antigravity-cli/gemini-4-neon",
      "--thinking",
      "low",
    ]);
    expect(modelArgs("antigravity-cli/gemini-4-neon:xhigh", [], undefined)).toEqual([
      "--model",
      "antigravity-cli/gemini-4-neon",
      "--thinking",
      "xhigh",
    ]);
    const args = ompArgs("chan-1", "hi", true, undefined, "antigravity-cli/gemini-4-neon:xhigh", [], false, "medium");
    expect(args.filter((a) => a === "--thinking")).toHaveLength(1);
    expect(args[args.indexOf("--thinking") + 1]).toBe("medium");
  });

  test("MINOR #6: isResumeAllowedForModel rejects dangling symlinks and symlinked parent escapes", () => {
    const base = mkdtempSync(join(tmpdir(), "sym-guard-"));
    try {
      const veniceDir = join(base, "chan-venice");
      const outsideDir = join(base, "outside");
      mkdirSync(veniceDir, { recursive: true });
      mkdirSync(outsideDir, { recursive: true });

      // 1. Dangling symlink inside veniceDir pointing outside to a non-existent target -> MUST be rejected!
      const danglingLink = join(veniceDir, "dangling.jsonl");
      symlinkSync(join(outsideDir, "does-not-exist.jsonl"), danglingLink);
      expect(isResumeAllowedForModel("venice/zai-org-glm-5-2", danglingLink, veniceDir, "chan-venice")).toBe(false);

      // 2. Symlinked subdirectory pointing outside with a non-existent child -> MUST be rejected!
      const escapedSubdir = join(veniceDir, "sub-escape");
      symlinkSync(outsideDir, escapedSubdir);
      expect(
        isResumeAllowedForModel("venice/zai-org-glm-5-2", join(escapedSubdir, "future.jsonl"), veniceDir, "chan-venice"),
      ).toBe(false);

      // 3. Dangling symlinked subdirectory -> MUST be rejected!
      const danglingSubdir = join(veniceDir, "sub-dangling");
      symlinkSync(join(base, "ghost-dir"), danglingSubdir);
      expect(
        isResumeAllowedForModel("venice/zai-org-glm-5-2", join(danglingSubdir, "future.jsonl"), veniceDir, "chan-venice"),
      ).toBe(false);

      // 4. Symlink to existing external file -> MUST be rejected!
      const outsideReal = join(outsideDir, "secret.jsonl");
      writeFileSync(outsideReal, "{}\n");
      const liveLink = join(veniceDir, "live-escape.jsonl");
      symlinkSync(outsideReal, liveLink);
      expect(isResumeAllowedForModel("venice/zai-org-glm-5-2", liveLink, veniceDir, "chan-venice")).toBe(false);

      // 5. Regular existing file AND regular non-existent file inside veniceDir -> allowed!
      const validExisting = join(veniceDir, "ok.jsonl");
      writeFileSync(validExisting, "{}\n");
      expect(isResumeAllowedForModel("venice/zai-org-glm-5-2", validExisting, veniceDir, "chan-venice")).toBe(true);
      expect(
        isResumeAllowedForModel("venice/zai-org-glm-5-2", join(veniceDir, "not-created-yet.jsonl"), veniceDir, "chan-venice"),
      ).toBe(true);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});

describe("replytail + provider canonical delegation", () => {
  test("replytail strips :xhigh when thinking bullet is shown and parses key-order-independent thinking", () => {
    expect(modelWithThinking("antigravity-cli/gemini-4-neon:xhigh", "xhigh")).toBe(
      "antigravity-cli/gemini-4-neon\n- 🧩 thinking 🛰️ xhigh",
    );
    expect(modelWithThinking("antigravity-cli/gemini-4-neon:xhigh · ctx 42%", "xhigh")).toBe(
      "antigravity-cli/gemini-4-neon · ctx 42%\n- 🧩 thinking 🛰️ xhigh",
    );
    expect(buildTail(modelWithThinking("antigravity-cli/gemini-4-neon:xhigh", "xhigh"), "⚓ d")).toBe(
      "- 🧠 antigravity-cli/gemini-4-neon\n- 🧩 thinking 🛰️ xhigh\n- ⚓ d",
    );
    // Non-thinking suffixes like :free stay intact.
    expect(modelWithThinking("nous/qwen/qwen4-max:free", "low")).toBe("nous/qwen/qwen4-max:free\n- 🧩 thinking 🔅 low");

    // Reversed JSON key order works via both injected readTail and real file.
    const reversed = '{"configured":"auto","thinkingLevel":"xhigh","type":"thinking_level_change"}\n';
    expect(lastThinking("f", () => reversed)).toBe("xhigh (auto)");

    const dir = mkdtempSync(join(tmpdir(), "rt-int-"));
    try {
      const f = join(dir, "s.jsonl");
      writeFileSync(f, reversed);
      expect(lastThinking(f)).toBe("xhigh (auto)");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("provider.ts delegates makerOf, sessionModel, sessionThinking, sessionFast cleanly", () => {
    expect(makerOf("antigravity-cli/gemini-4-neon:xhigh")).toBe("google");
    expect(makerOf("antigravity-cli/claude-opus-5-5:high")).toBe("anthropic");
    expect(makerOf("local-coder/local-coder")).toBe("local");

    const dir = mkdtempSync(join(tmpdir(), "prov-int-"));
    try {
      const f = join(dir, "s.jsonl");
      const content =
        L({ type: "service_tier_change", serviceTier: { "antigravity-cli": "priority" } }) +
        L({ configured: "auto", thinkingLevel: "xhigh", type: "thinking_level_change" }) +
        L({ type: "message", message: { role: "assistant", provider: "antigravity-cli", model: "gemini-4-neon:xhigh", stopReason: "stop" } }) +
        L({ type: "message", message: { role: "assistant", provider: "venice", model: "broken", stopReason: "error" } });
      writeFileSync(f, content);

      // Ignores trailing stopReason: "error" attempt and strips :xhigh.
      expect(lastModel(content)).toBe("antigravity-cli/gemini-4-neon");
      expect(sessionModel(f)).toBe("antigravity-cli/gemini-4-neon");
      expect(storedModel(f)).toBe("antigravity-cli/gemini-4-neon");
      expect(sessionThinking(f)).toBe("xhigh (auto)");
      expect(sessionFast(f, "antigravity-cli/gemini-4-neon:xhigh")).toBe(true);
      expect(sessionFast(f, "anthropic/claude-opus-5-5")).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("ModelOverrides uses atomic JSON writes, backs up corrupt JSON, and emits turboLog", () => {
    const dir = mkdtempSync(join(tmpdir(), "mo-int-"));
    try {
      const f = join(dir, "overrides.json");
      writeFileSync(f, "{corrupt json");
      const mo = new ModelOverrides(f);
      expect(mo.get("ch-1")).toBeNull();
      // Corrupt file is backed up rather than silently discarded.
      expect(readdirSync(dir).some((n) => n.startsWith("overrides.json.corrupt-"))).toBe(true);

      mo.set("ch-1", "antigravity-cli/gemini-4-neon");
      expect(new ModelOverrides(f).get("ch-1")).toBe("antigravity-cli/gemini-4-neon");
      // No leftover .tmp files after atomic write.
      expect(readdirSync(dir).some((n) => n.endsWith(".tmp"))).toBe(false);
      // turboHub captured the override update.
      const recent = turboHub.query({ channelId: "ch-1", limit: 10 });
      expect(recent.some((e) => e.label === "model-override-updated")).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Review regressions: overlay thinking strip, RunHeartbeat ignoreFile, SessionTail reset, pre-spawn guard", () => {
  test("ompArgs strips --thinking and --thinking=* for overlay models (unrestricted/*, venice/*) but keeps them for pooled models", () => {
    const qwen = ompArgs("ch-qwen", "hi", false, undefined, "unrestricted/qwen3.5", ["--thinking", "high", "--mode", "fast", "--thinking=xhigh"]);
    expect(qwen.filter((a) => a === "--thinking").length).toBe(1);
    expect(qwen[qwen.indexOf("--thinking") + 1]).toBe("off");
    expect(qwen).not.toContain("high");
    expect(qwen).not.toContain("--thinking=xhigh");
    expect(qwen).toContain("--mode");
    expect(qwen).toContain("fast");

    const venice = ompArgs("ch-ven", "hi", false, undefined, "venice/deepseek-v4", ["--thinking=medium", "--thinking", "high"]);
    expect(venice.filter((a) => a === "--thinking").length).toBe(1);
    expect(venice[venice.indexOf("--thinking") + 1]).toBe("off");
    expect(venice).not.toContain("--thinking=medium");
    expect(venice).not.toContain("high");

    const pooled = ompArgs("ch-pool", "hi", false, undefined, "antigravity-cli/gemini-4-neon:xhigh", ["--thinking", "low"]);
    expect(pooled).toContain("--thinking");
    expect(pooled).toContain("low");
    expect(pooled).not.toContain("xhigh");
  });

  test("RunHeartbeat ignoreFile skips pre-existing newest session on fresh (/new) turns until a newer .jsonl appears", () => {
    const dir = mkdtempSync(join(tmpdir(), "hb-ignore-"));
    try {
      const oldFile = join(dir, "2026-11-22-old.jsonl");
      writeFileSync(
        oldFile,
        L({ type: "model_change", model: "venice/stale-model" }) +
          L({ type: "thinking_level_change", thinkingLevel: "low" }) +
          L({ type: "message", message: { role: "assistant", provider: "venice", model: "stale-model", stopReason: "stop" } }),
      );
      const startedAt = Date.now() + 1000;
      const oldTime = new Date(startedAt - 5_000);
      utimesSync(oldFile, oldTime, oldTime);
      const hb = new RunHeartbeat(startedAt, dir, undefined, "antigravity-cli/gemini-4-neon", "xhigh", oldFile);

      // Before the fresh run creates a new .jsonl, oldFile must be ignored by both sample() and activity().
      const v0 = hb.sample(startedAt + 500);
      expect(hb.sessionFile).toBeNull();
      expect(v0.model).toBe("antigravity-cli/gemini-4-neon");
      expect(v0.thinking).toBe("xhigh");
      expect(hb.activity(startedAt + 500)).toBe(startedAt);

      // Once the fresh run writes a new .jsonl, RunHeartbeat switches to it cleanly.
      const freshFile = join(dir, "2026-11-23-fresh.jsonl");
      writeFileSync(
        freshFile,
        L({ type: "model_change", model: "anthropic/claude-opus-4-6" }) +
          L({ type: "thinking_level_change", thinkingLevel: "high" }),
      );
      const freshTime = new Date(startedAt + 1_500);
      utimesSync(freshFile, freshTime, freshTime);
      const v1 = hb.sample(startedAt + 2000);
      expect(hb.sessionFile).toBe(freshFile);
      expect(v1.model).toBe("anthropic/claude-opus-4-6");
      expect(v1.thinking).toBe("high");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("SessionTail.poll() clears model and thinking when file size shrinks (replacement/truncation)", () => {
    const dir = mkdtempSync(join(tmpdir(), "tail-reset-"));
    try {
      const file = join(dir, "session.jsonl");
      writeFileSync(
        file,
        L({ type: "model_change", model: "venice/old-model" }) +
          L({ type: "thinking_level_change", thinkingLevel: "medium" }) +
          L({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "a".repeat(200) }] } }),
      );
      const tail = new SessionTail(file, 0);
      tail.poll();
      expect(tail.model).toBe("venice/old-model");
      expect(tail.thinking).toBe("medium");

      // Truncate / replace with a smaller file that has no model_change / thinking_level_change yet.
      writeFileSync(file, L({ type: "session", id: "new" }));
      tail.poll();
      expect(tail.model).toBe("");
      expect(tail.thinking).toBe("");
      expect(tail.turnModel).toBe("");
      expect(tail.turnThinking).toBe("");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("runOmp cleans up pre-spawn active stopper if a synchronous error throws after waitSessionFree", async () => {
    const ch = `ch-prespawn-err-${Date.now()}`;
    await expect(
      runOmp(`bad\0key-${Date.now()}`, tmpdir(), "hi", { channelId: ch }),
    ).rejects.toThrow();
    // Pre-spawn active entry must NOT remain leaked in the active map.
    expect(stopRun(ch)).toBe(false);
  });
});
