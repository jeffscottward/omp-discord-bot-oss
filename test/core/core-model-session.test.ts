import { afterEach, describe, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  POOLED_PROVIDERS,
  UNRESTRICTED_QWEN_MODEL,
  canonicalIsolatedTag,
  canonicalMakerOf,
  canonicalRunModel,
  isPooledProvider,
  isResumeAllowedForModel,
  needsIsolationOverlay,
  parseModelSpec,
  parseOmpConfigText,
  readOmpDefaultConfig,
  resolveTurnModel,
  sessionKeyForModel,
  shouldEmitThinkingFlag,
} from "../../src/core/model-resolver.ts";
import {
  TurnStreamObserver,
  fileByteSize,
  newestSessionFile,
  observeTurnFromOffset,
  parseSessionEntry,
  readLastSessionModel,
  readLastSessionThinking,
  readSessionContextStats,
  readSessionFastTier,
} from "../../src/core/session-store.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix = "core-model-session-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("parseModelSpec", () => {
  test("splits trailing thinking suffixes from model selectors", () => {
    expect(parseModelSpec("antigravity-cli/gemini-4-neon:xhigh")).toEqual({
      raw: "antigravity-cli/gemini-4-neon:xhigh",
      model: "antigravity-cli/gemini-4-neon",
      provider: "antigravity-cli",
      modelId: "gemini-4-neon",
      thinking: "xhigh",
    });

    for (const level of ["off", "minimal", "low", "medium", "high", "xhigh", "max", "auto"]) {
      const parsed = parseModelSpec(`anthropic/claude-opus-5-5:${level}`);
      expect(parsed).toEqual({
        raw: `anthropic/claude-opus-5-5:${level}`,
        model: "anthropic/claude-opus-5-5",
        provider: "anthropic",
        modelId: "claude-opus-5-5",
        thinking: level,
      });
    }

    expect(parseModelSpec("  antigravity-cli/gemini-4-neon:XHIGH  ")).toEqual({
      raw: "antigravity-cli/gemini-4-neon:XHIGH",
      model: "antigravity-cli/gemini-4-neon",
      provider: "antigravity-cli",
      modelId: "gemini-4-neon",
      thinking: "xhigh",
    });
  });

  test("preserves non-thinking colons such as :free and handles double colons", () => {
    expect(parseModelSpec("openrouter/foo:free")).toEqual({
      raw: "openrouter/foo:free",
      model: "openrouter/foo:free",
      provider: "openrouter",
      modelId: "foo:free",
    });
    expect(parseModelSpec("nous/qwen/qwen4-max:free")).toEqual({
      raw: "nous/qwen/qwen4-max:free",
      model: "nous/qwen/qwen4-max:free",
      provider: "nous",
      modelId: "qwen/qwen4-max:free",
    });
    expect(parseModelSpec("openrouter/foo:free:high")).toEqual({
      raw: "openrouter/foo:free:high",
      model: "openrouter/foo:free",
      provider: "openrouter",
      modelId: "foo:free",
      thinking: "high",
    });
  });

  test("handles bare model ids and empty/nullish inputs", () => {
    expect(parseModelSpec("claude-opus-5-5:medium")).toEqual({
      raw: "claude-opus-5-5:medium",
      model: "claude-opus-5-5",
      provider: "",
      modelId: "claude-opus-5-5",
      thinking: "medium",
    });
    expect(parseModelSpec(undefined)).toBeUndefined();
    expect(parseModelSpec(null)).toBeUndefined();
    expect(parseModelSpec("   ")).toBeUndefined();
    expect(parseModelSpec("provider/")).toBeUndefined();
  });
});

describe("readOmpDefaultConfig & parseOmpConfigText", () => {
  test("parses antigravity-cli/gemini-4-neon:xhigh default and defaultThinkingLevel from config.yml", () => {
    const dir = makeTempDir();
    const cfg = join(dir, "config.yml");
    writeFileSync(
      cfg,
      [
        "setupVersion: 2",
        'defaultThinkingLevel: "auto" # router default',
        "modelRoles:",
        "  # comment inside modelRoles",
        "  smol: anthropic/claude-haiku-4-5",
        "",
        "  default: antigravity-cli/gemini-4-neon:xhigh # promo pool",
        "  slow: anthropic/claude-opus-5-5",
        "advisor:",
        "  enabled: true",
      ].join("\n"),
    );

    expect(readOmpDefaultConfig(cfg)).toEqual({
      rawDefault: "antigravity-cli/gemini-4-neon:xhigh",
      model: "antigravity-cli/gemini-4-neon",
      provider: "antigravity-cli",
      defaultThinkingFromModel: "xhigh",
      defaultThinkingLevel: "auto",
    });
  });

  test("handles quoted values, CRLF, and missing config files gracefully", () => {
    expect(
      parseOmpConfigText('modelRoles:\r\n  default: "anthropic/claude-opus-5-5:high"\r\ndefaultThinkingLevel: \'medium\'\r\n'),
    ).toEqual({
      rawDefault: "anthropic/claude-opus-5-5:high",
      model: "anthropic/claude-opus-5-5",
      provider: "anthropic",
      defaultThinkingFromModel: "high",
      defaultThinkingLevel: "medium",
    });

    expect(readOmpDefaultConfig(join(makeTempDir(), "does-not-exist.yml"))).toEqual({});
  });
});

describe("RC-1 & RC-2: pooled vs isolated providers", () => {
  test("POOLED_PROVIDERS includes anthropic and antigravity-cli", () => {
    expect(POOLED_PROVIDERS.has("anthropic")).toBe(true);
    expect(POOLED_PROVIDERS.has("antigravity-cli")).toBe(true);
    expect(POOLED_PROVIDERS.has("venice")).toBe(false);
    expect(isPooledProvider("antigravity-cli/gemini-4-neon:xhigh")).toBe(true);
    expect(isPooledProvider("anthropic/claude-opus-5-5")).toBe(true);
    expect(isPooledProvider("venice/deepseek-v4-1-flash-1017")).toBe(false);
  });

  test("canonicalIsolatedTag returns null for pooled providers and canonical slugs for isolated providers", () => {
    // Pooled providers (including with :thinking suffix) are NEVER isolated
    expect(canonicalIsolatedTag("anthropic/claude-opus-5-5")).toBeNull();
    expect(canonicalIsolatedTag("anthropic/claude-opus-5-5:high")).toBeNull();
    expect(canonicalIsolatedTag("antigravity-cli/gemini-4-neon")).toBeNull();
    expect(canonicalIsolatedTag("antigravity-cli/gemini-4-neon:xhigh")).toBeNull();
    expect(canonicalIsolatedTag("antigravity-cli/claude-opus-5-5:medium")).toBeNull();
    expect(canonicalIsolatedTag(undefined)).toBeNull();
    expect(canonicalIsolatedTag(null)).toBeNull();

    // Known isolated providers
    expect(canonicalIsolatedTag("unrestricted/qwen3.8-27b-uncensored")).toBe("qwen");
    expect(canonicalIsolatedTag("venice/deepseek-v4-1-flash-1017")).toBe("venice");
    expect(canonicalIsolatedTag("venice/deepseek-v4-1-flash-1017:off")).toBe("venice");
    expect(canonicalIsolatedTag("openai-codex/gpt-6-astra")).toBe("codex");
    expect(canonicalIsolatedTag("openrouter/~x/y-latest")).toBe("openrouter");
    expect(canonicalIsolatedTag("local-coder/local-coder")).toBe("local");

    // Arbitrary third-party providers preserve existing test/models.test.ts sanitization
    expect(canonicalIsolatedTag("nous/qwen/qwen4-max:free")).toBe("nous");
    expect(canonicalIsolatedTag("openai/gpt-5")).toBe("openai");
    expect(canonicalIsolatedTag("google/gemini-3-pro")).toBe("google");
    expect(canonicalIsolatedTag("Weird_Prov/x")).toBe("weird-prov");
    expect(canonicalIsolatedTag("Weird_Prov/x:high")).toBe("weird-prov");

    expect(sessionKeyForModel("ch-1", "antigravity-cli/gemini-4-neon:xhigh")).toBe("ch-1");
    expect(sessionKeyForModel("ch-1", "venice/deepseek-v4-1-flash-1017")).toBe("ch-1-venice");
    expect(sessionKeyForModel("ch-1", "openai-codex/gpt-6-astra")).toBe("ch-1-codex");
  });

  test("needsIsolationOverlay is false for pooled providers and codex/openrouter/local, true for venice/qwen/nous", () => {
    expect(needsIsolationOverlay("anthropic/claude-opus-5-5")).toBe(false);
    expect(needsIsolationOverlay("antigravity-cli/gemini-4-neon:xhigh")).toBe(false);
    expect(needsIsolationOverlay("openai-codex/gpt-6-astra")).toBe(false);
    expect(needsIsolationOverlay("openrouter/~x/y-latest")).toBe(false);
    expect(needsIsolationOverlay("local-coder/local-coder")).toBe(false);
    expect(needsIsolationOverlay(undefined)).toBe(false);

    expect(needsIsolationOverlay("venice/deepseek-v4-1-flash-1017")).toBe(true);
    expect(needsIsolationOverlay("unrestricted/qwen3.8-27b-uncensored")).toBe(true);
    expect(needsIsolationOverlay("nous/qwen/qwen4-max:free")).toBe(true);
    expect(needsIsolationOverlay("google/gemini-3-pro")).toBe(true);
  });

  test("shouldEmitThinkingFlag avoids duplicating --thinking already present in extraArgs", () => {
    expect(shouldEmitThinkingFlag("xhigh", [])).toBe(true);
    expect(shouldEmitThinkingFlag("xhigh", ["--config", "/tmp/overlay.yml"])).toBe(true);
    expect(shouldEmitThinkingFlag("xhigh", ["--thinking", "low"])).toBe(false);
    expect(shouldEmitThinkingFlag("xhigh", ["--thinking=low"])).toBe(false);
    expect(shouldEmitThinkingFlag(undefined, [])).toBe(false);
  });
});

describe("canonicalRunModel", () => {
  test("incident fix: config.yml default antigravity-cli/gemini-4-neon:xhigh resolves cleanly as config-default", () => {
    expect(canonicalRunModel(undefined, "antigravity-cli/gemini-4-neon:xhigh")).toEqual({
      model: "antigravity-cli/gemini-4-neon",
      thinking: "xhigh",
      source: "config-default",
    });

    // Pooled stored sessions (Claude OR Antigravity) move cleanly to the configured pooled default
    expect(canonicalRunModel(undefined, "antigravity-cli/gemini-4-neon:xhigh", "anthropic/claude-opus-5-5")).toEqual({
      model: "antigravity-cli/gemini-4-neon",
      thinking: "xhigh",
      source: "config-default",
    });
    expect(canonicalRunModel(undefined, "anthropic/claude-fable-5-2", "antigravity-cli/gemini-4-neon")).toEqual({
      model: "anthropic/claude-fable-5-2",
      source: "config-default",
    });
  });

  test("preserves existing test/models.test.ts stored-session and isolated-default invariants", () => {
    const def = "anthropic/claude-fable-5-2";

    // Explicit override always wins (even over isolated stored session)
    expect(canonicalRunModel("anthropic/claude-sonnet-5-5:high", def, "openai-codex/gpt-5.2")).toEqual({
      model: "anthropic/claude-sonnet-5-5",
      thinking: "high",
      source: "override",
    });
    expect(canonicalRunModel("venice/deepseek-v4-1-flash-1017", def)).toEqual({
      model: "venice/deepseek-v4-1-flash-1017",
      source: "override",
    });

    // Legacy paid-route OpenRouter Claude fallback (no "/~") still moves to default
    expect(canonicalRunModel(undefined, def, "openrouter/anthropic/claude-opus-5.5")).toEqual({
      model: def,
      source: "config-default",
    });
    expect(
      canonicalRunModel(undefined, "antigravity-cli/gemini-4-neon:xhigh", "openrouter/anthropic/claude-opus-5.5"),
    ).toEqual({
      model: "antigravity-cli/gemini-4-neon",
      thinking: "xhigh",
      source: "config-default",
    });

    // Strictly isolated stored sessions are NEVER overwritten by a pooled default
    expect(canonicalRunModel(undefined, def, "nous/~anthropic/claude-opus-latest")).toEqual({
      source: "stored-isolated",
    });
    expect(canonicalRunModel(undefined, def, "openrouter/~anthropic/claude-opus-latest")).toEqual({
      source: "stored-isolated",
    });
    expect(canonicalRunModel(undefined, def, "openai-codex/gpt-5.2")).toEqual({
      source: "stored-isolated",
    });
    expect(canonicalRunModel(undefined, "antigravity-cli/gemini-4-neon:xhigh", "venice/deepseek-v4-1-flash-1017")).toEqual({
      source: "stored-isolated",
    });

    // Unreadable or isolated configured defaults are never forced
    expect(canonicalRunModel(undefined, undefined)).toEqual({ source: "none" });
    expect(canonicalRunModel(undefined, "venice/zai-org-glm-5-2")).toEqual({ source: "none" });
    expect(canonicalRunModel(undefined, "openrouter/~x")).toEqual({ source: "none" });
  });
});

describe("resolveTurnModel", () => {
  test("stack-discord & firstmate default turn with Neon :xhigh uses pooled session with no overlay", () => {
    const res = resolveTurnModel({
      channelId: "1478000001",
      configuredDefault: "antigravity-cli/gemini-4-neon:xhigh",
      storedSessionModel: "anthropic/claude-opus-5-5",
    });
    expect(res).toEqual({
      source: "config-default",
      requestedModel: "antigravity-cli/gemini-4-neon",
      requestedThinking: "xhigh",
      isolationTag: null,
      sessionKeySuffix: "",
      useOverlay: false,
      warnings: [],
    });
  });

  test("explicit Venice /models override stays isolated with overlay and thinking=off", () => {
    const res = resolveTurnModel({
      channelId: "1478000002",
      channelOverride: "venice/deepseek-v4-1-flash-1017",
      configuredDefault: "antigravity-cli/gemini-4-neon:xhigh",
      askedEffort: "high",
    });
    expect(res.source).toBe("channel-override");
    expect(res.requestedModel).toBe("venice/deepseek-v4-1-flash-1017");
    expect(res.requestedThinking).toBe("off");
    expect(res.isolationTag).toBe("venice");
    expect(res.sessionKeySuffix).toBe("-venice");
    expect(res.useOverlay).toBe(true);
    expect(res.warnings.length).toBe(1);
    expect(res.warnings[0]).toContain("forces thinking=off");
  });

  test("enforces full precedence: pinnedQwen > channelOverride > parentOverride > stackModel > configDefault", () => {
    const pinned = resolveTurnModel({
      channelId: "c1",
      pinnedQwen: true,
      channelOverride: "anthropic/claude-opus-5-5",
      configuredDefault: "antigravity-cli/gemini-4-neon:xhigh",
    });
    expect(pinned.source).toBe("pinned-qwen");
    expect(pinned.requestedModel).toBe(UNRESTRICTED_QWEN_MODEL);
    expect(pinned.isolationTag).toBe("qwen");
    expect(pinned.sessionKeySuffix).toBe("-qwen");
    expect(pinned.useOverlay).toBe(true);
    expect(pinned.requestedThinking).toBe("off");

    const parent = resolveTurnModel({
      channelId: "thread-1",
      parentId: "parent-99",
      parentOverride: "antigravity-cli/gemini-4-neon:high",
      stackModel: "anthropic/claude-fable-5-2",
      modeThinking: "medium",
    });
    expect(parent.source).toBe("parent-override");
    expect(parent.inheritedFrom).toBe("parent-99");
    expect(parent.requestedModel).toBe("antigravity-cli/gemini-4-neon");
    expect(parent.requestedThinking).toBe("medium"); // modeThinking overrides model suffix

    const asked = resolveTurnModel({
      channelId: "c2",
      stackModel: "anthropic/claude-fable-5-2",
      modeThinking: "low",
      askedEffort: "max",
    });
    expect(asked.source).toBe("stack-model");
    expect(asked.requestedModel).toBe("anthropic/claude-fable-5-2");
    expect(asked.requestedThinking).toBe("max"); // askedEffort overrides modeThinking
  });

  test("warns when stored session is isolated or configured default is isolated", () => {
    const storedIso = resolveTurnModel({
      channelId: "c3",
      configuredDefault: "antigravity-cli/gemini-4-neon:xhigh",
      storedSessionModel: "openai-codex/gpt-5.2",
    });
    expect(storedIso.source).toBe("stored-isolated");
    expect(storedIso.requestedModel).toBeUndefined();
    expect(storedIso.warnings.length).toBeGreaterThan(0);

    const cfgIso = resolveTurnModel({
      channelId: "c4",
      configuredDefault: "venice/deepseek-v4-1-flash-1017",
    });
    expect(cfgIso.source).toBe("none");
    expect(cfgIso.requestedModel).toBeUndefined();
    expect(cfgIso.warnings.length).toBeGreaterThan(0);
  });
});

describe("canonicalMakerOf", () => {
  test.each([
    ["anthropic/claude-opus-5-5", "anthropic"],
    ["anthropic/claude-opus-5-5:high", "anthropic"],
    ["antigravity-cli/claude-sonnet-4-6", "anthropic"],
    ["antigravity-cli/gemini-4-neon", "google"],
    ["antigravity-cli/gemini-4-neon:xhigh", "google"],
    ["antigravity-cli/gpt-oss-120b", "openai"],
    ["openai-codex/gpt-5.5", "openai"],
    ["openai/gpt-5", "openai"],
    ["openrouter/openai/gpt-5", "openai"],
    ["openrouter/anthropic/claude-x", "anthropic"],
    ["openrouter/some-lab/model-x", undefined],
    ["nous/qwen/qwen4-max:free", undefined],
    ["nous/hermes-4-405b", "nous"],
    ["venice/venice-uncensored", "venice"],
    ["venice/deepseek-v4-1-flash-1017", "venice"],
    ["local/qwen3-coder", "local"],
    ["local-coder/local-coder", "local"],
    ["mystery/foo", undefined],
    [undefined, undefined],
    [null, undefined],
  ])("%s -> %s", (model, expected) => {
    expect(canonicalMakerOf(model)).toBe(expected as never);
  });
});

describe("RC-8: isResumeAllowedForModel", () => {
  test("allows /resume inside matching -venice session dir while blocking cross-session Claude resume", () => {
    const root = makeTempDir("resume-guard-");
    const claudeDir = join(root, "ch-1");
    const veniceDir = join(root, "ch-1-venice");
    const qwenDir = join(root, "mirror-123-qwen");
    const evilPrefixDir = join(root, "ch-1-venice-evil");
    for (const d of [claudeDir, veniceDir, qwenDir, evilPrefixDir]) mkdirSync(d, { recursive: true });

    const veniceSession = join(veniceDir, "2026-11-23.jsonl");
    const claudeSession = join(claudeDir, "2026-11-23.jsonl");
    const evilSession = join(evilPrefixDir, "2026-11-23.jsonl");
    const escapedLink = join(veniceDir, "escape.jsonl");
    writeFileSync(veniceSession, "{}\n");
    writeFileSync(claudeSession, "{}\n");
    writeFileSync(evilSession, "{}\n");
    symlinkSync(claudeSession, escapedLink);

    // Allowed: /resume inside -venice dir
    expect(isResumeAllowedForModel("venice/deepseek-v4-1-flash-1017", veniceSession, veniceDir)).toBe(true);
    // Allowed: no resumeFile
    expect(isResumeAllowedForModel("venice/deepseek-v4-1-flash-1017", undefined, veniceDir)).toBe(true);
    // Allowed: pooled providers (Claude / Antigravity Neon) can resume normally
    expect(isResumeAllowedForModel("antigravity-cli/gemini-4-neon:xhigh", claudeSession, claudeDir)).toBe(true);
    expect(isResumeAllowedForModel("anthropic/claude-opus-5-5", "/tmp/pane.jsonl", claudeDir)).toBe(true);

    // Blocked: cross-session resume of Claude file under Venice
    expect(isResumeAllowedForModel("venice/deepseek-v4-1-flash-1017", claudeSession, veniceDir)).toBe(false);
    // Blocked: external /tmp/pane.jsonl under Qwen (preserves test/models.test.ts:122)
    expect(isResumeAllowedForModel(UNRESTRICTED_QWEN_MODEL, "/tmp/pane.jsonl", qwenDir)).toBe(false);
    // Blocked: path traversal out of -venice dir
    expect(isResumeAllowedForModel("venice/deepseek-v4-1-flash-1017", join(veniceDir, "..", "ch-1", "2026-11-23.jsonl"), veniceDir)).toBe(false);
    // Blocked: prefix trap dir (-venice-evil)
    expect(isResumeAllowedForModel("venice/deepseek-v4-1-flash-1017", evilSession, veniceDir)).toBe(false);
    // Blocked: symlink inside -venice pointing to Claude session
    expect(isResumeAllowedForModel("venice/deepseek-v4-1-flash-1017", escapedLink, veniceDir)).toBe(false);
    // Blocked: expectedSessionDir itself does not end with -venice
    expect(isResumeAllowedForModel("venice/deepseek-v4-1-flash-1017", claudeSession, claudeDir)).toBe(false);
    // Blocked: resumeFile equals expectedSessionDir (not strictly inside)
    expect(isResumeAllowedForModel("venice/deepseek-v4-1-flash-1017", veniceDir, veniceDir)).toBe(false);
  });
});

describe("session-store: parseSessionEntry, fileByteSize, newestSessionFile", () => {
  test("parseSessionEntry is JSON key-order independent for thinking_level_change", () => {
    const entry = parseSessionEntry('{"configured":"auto","thinkingLevel":"high","type":"thinking_level_change","timestamp":"2026-11-23T14:00:00Z"}');
    expect(entry).toEqual({
      kind: "thinking_level_change",
      thinkingLevel: "high",
      configured: "auto",
      formatted: "high (auto)",
      timestamp: Date.parse("2026-11-23T14:00:00Z"),
    });

    const fixed = parseSessionEntry('{"thinkingLevel":"xhigh","type":"thinking_level_change"}');
    expect(fixed).toEqual({
      kind: "thinking_level_change",
      thinkingLevel: "xhigh",
      formatted: "xhigh",
    });

    const sameConfigured = parseSessionEntry('{"configured":"high","thinkingLevel":"high","type":"thinking_level_change"}');
    expect(sameConfigured).toEqual({
      kind: "thinking_level_change",
      thinkingLevel: "high",
      configured: "high",
      formatted: "high",
    });
  });

  test("parseSessionEntry parses model_change, assistant (errors/tools/usage), user, toolResult, and invalid lines", () => {
    expect(parseSessionEntry('{"type":"model_change","model":"antigravity-cli/gemini-4-neon:xhigh"}')).toEqual({
      kind: "model_change",
      model: "antigravity-cli/gemini-4-neon",
      rawModel: "antigravity-cli/gemini-4-neon:xhigh",
    });

    const assistant = parseSessionEntry(
      JSON.stringify({
        type: "message",
        timestamp: "2026-11-23T14:05:00Z",
        message: {
          role: "assistant",
          provider: "antigravity-cli",
          model: "gemini-4-neon:xhigh",
          stopReason: "toolUse",
          usage: { input: 1200, output: 300, cacheRead: 4000, cacheWrite: 500 },
          content: [
            { type: "text", text: "checking" },
            { type: "toolCall", id: "tc1", name: "bash", arguments: { i: "Check git status" } },
          ],
        },
      }),
    );
    expect(assistant).toEqual({
      kind: "assistant",
      model: "antigravity-cli/gemini-4-neon",
      rawModel: "gemini-4-neon:xhigh",
      provider: "antigravity-cli",
      stopReason: "toolUse",
      isError: false,
      usage: { input: 1200, output: 300, cacheRead: 4000, cacheWrite: 500, totalContext: 5700 },
      toolCalls: [{ id: "tc1", name: "bash", intent: "Check git status" }],
      timestamp: Date.parse("2026-11-23T14:05:00Z"),
    });

    const errAssistant = parseSessionEntry(
      JSON.stringify({
        type: "message",
        message: { role: "assistant", provider: "anthropic", model: "claude-opus-5-5", stopReason: "error" },
      }),
    );
    expect(errAssistant).toMatchObject({
      kind: "assistant",
      model: "anthropic/claude-opus-5-5",
      stopReason: "error",
      isError: true,
    });

    expect(parseSessionEntry('{"type":"message","message":{"role":"user"}}')).toEqual({ kind: "user" });
    expect(parseSessionEntry('{"type":"message","message":{"role":"toolResult","toolCallId":"tc1","toolName":"bash","isError":false}}')).toEqual({
      kind: "tool_result",
      toolCallId: "tc1",
      toolName: "bash",
      isError: false,
    });
    expect(parseSessionEntry("{broken json")).toBeNull();
    expect(parseSessionEntry("")).toBeNull();
  });

  test("fileByteSize and newestSessionFile handle missing dirs and break equal-mtime ties deterministically", () => {
    const dir = makeTempDir("newest-");
    expect(fileByteSize(join(dir, "missing.jsonl"))).toBe(0);
    expect(fileByteSize(dir)).toBe(0);
    expect(newestSessionFile(dir)).toBeNull();
    expect(newestSessionFile(join(dir, "nope"))).toBeNull();

    const a = join(dir, "2026-11-23T10-00-00_a.jsonl");
    const b = join(dir, "2026-11-23T10-00-00_b.jsonl");
    const note = join(dir, "readme.txt");
    writeFileSync(a, "hello\n");
    writeFileSync(b, "world!\n");
    writeFileSync(note, "ignore");
    expect(fileByteSize(a)).toBe(6);

    // Equal mtime: deterministic tie-break picks b over a
    const sameTime = new Date("2026-11-23T12:00:00Z");
    utimesSync(a, sameTime, sameTime);
    utimesSync(b, sameTime, sameTime);
    expect(newestSessionFile(dir)).toBe(b);

    // Strictly newer mtime on a wins over b
    const newer = new Date("2026-11-23T13:00:00Z");
    utimesSync(a, newer, newer);
    expect(newestSessionFile(dir)).toBe(a);
  });
});

describe("RC-3, RC-4, RC-6: observeTurnFromOffset & TurnStreamObserver", () => {
  test("incident reproduction: pre-run Venice + thinking:off NEVER leaks into Neon turn before new bytes arrive", () => {
    const dir = makeTempDir("venice-leak-");
    const sessionFile = join(dir, "session.jsonl");

    // Pre-run historical session entries from an earlier Venice turn
    writeFileSync(
      sessionFile,
      [
        JSON.stringify({ type: "model_change", model: "venice/deepseek-v4-1-flash-1017" }),
        JSON.stringify({ type: "thinking_level_change", thinkingLevel: "off" }),
        JSON.stringify({
          type: "message",
          timestamp: "2026-11-23T10:00:00Z",
          message: {
            role: "assistant",
            provider: "venice",
            model: "deepseek-v4-1-flash-1017",
            stopReason: "stop",
            content: [{ type: "toolCall", id: "old1", name: "read" }],
          },
        }),
      ].join("\n") + "\n",
    );

    // Recorded right before spawning the new Neon turn
    const startOffset = fileByteSize(sessionFile);
    const requested = { model: "antigravity-cli/gemini-4-neon", thinking: "xhigh" };

    // Before OMP writes any new bytes: ZERO stale Venice / thinking:off leakage!
    const before = observeTurnFromOffset(sessionFile, startOffset, requested);
    expect(before.hasTurnData).toBe(false);
    expect(before.observedModel).toBeUndefined();
    expect(before.observedThinking).toBeUndefined();
    expect(before.effectiveModel).toBe("antigravity-cli/gemini-4-neon");
    expect(before.effectiveThinking).toBe("xhigh");
    expect(before.toolCalls).toBe(0);
    expect(before.nextOffset).toBe(startOffset);

    // Now the new Neon turn writes its own thinking_level_change and assistant reply
    appendFileSync(
      sessionFile,
      [
        JSON.stringify({ configured: "auto", thinkingLevel: "xhigh", type: "thinking_level_change" }),
        JSON.stringify({
          type: "message",
          timestamp: "2026-11-23T14:10:00Z",
          message: {
            role: "assistant",
            provider: "antigravity-cli",
            model: "gemini-4-neon",
            stopReason: "stop",
            content: [{ type: "toolCall", id: "new1", name: "bash", intent: "Run tests" }],
          },
        }),
      ].join("\n") + "\n",
    );

    const after = observeTurnFromOffset(sessionFile, startOffset, requested);
    expect(after.hasTurnData).toBe(true);
    expect(after.observedModel).toBe("antigravity-cli/gemini-4-neon");
    expect(after.effectiveModel).toBe("antigravity-cli/gemini-4-neon");
    expect(after.observedThinking).toBe("xhigh (auto)");
    expect(after.effectiveThinking).toBe("xhigh (auto)");
    expect(after.toolCalls).toBe(1); // counts ONLY this turn's tool call, not pre-run old1
    expect(after.fallbackEvents).toEqual([]);
    expect(after.nextOffset).toBe(fileByteSize(sessionFile));
  });

  test("incident reproduction: mid-turn Opus error followed by Neon fallback reports Neon and records fallback event", () => {
    const dir = makeTempDir("fallback-");
    const sessionFile = join(dir, "session.jsonl");
    writeFileSync(
      sessionFile,
      [
        JSON.stringify({
          type: "message",
          timestamp: "2026-11-23T14:20:00Z",
          message: {
            role: "assistant",
            provider: "anthropic",
            model: "claude-opus-5-5",
            stopReason: "error",
          },
        }),
        JSON.stringify({
          type: "message",
          timestamp: "2026-11-23T14:20:05Z",
          message: {
            role: "assistant",
            provider: "antigravity-cli",
            model: "gemini-4-neon",
            stopReason: "stop",
          },
        }),
      ].join("\n") + "\n",
    );

    const obs = observeTurnFromOffset(sessionFile, 0, { model: "anthropic/claude-opus-5-5", thinking: "high" });
    expect(obs.observedModel).toBe("antigravity-cli/gemini-4-neon");
    expect(obs.effectiveModel).toBe("antigravity-cli/gemini-4-neon");
    expect(obs.lastAttemptModel).toBe("antigravity-cli/gemini-4-neon");
    expect(obs.errorAttempts).toBe(1);
    expect(obs.fallbackEvents).toEqual([
      {
        from: "anthropic/claude-opus-5-5",
        to: "antigravity-cli/gemini-4-neon",
        reason: "error-fallback",
        at: Date.parse("2026-11-23T14:20:05Z"),
      },
    ]);
  });

  test("error-only assistant falls back to model_change, then error assistant only when nothing else exists", () => {
    const dir = makeTempDir("err-precedence-");
    const f1 = join(dir, "with-model-change.jsonl");
    writeFileSync(
      f1,
      [
        JSON.stringify({ type: "model_change", model: "antigravity-cli/gemini-4-neon" }),
        JSON.stringify({
          type: "message",
          message: { role: "assistant", provider: "anthropic", model: "claude-opus-5-5", stopReason: "error" },
        }),
      ].join("\n") + "\n",
    );
    const o1 = observeTurnFromOffset(f1, 0);
    expect(o1.observedModel).toBe("antigravity-cli/gemini-4-neon");
    expect(o1.lastAttemptModel).toBe("anthropic/claude-opus-5-5");

    const f2 = join(dir, "error-only.jsonl");
    writeFileSync(
      f2,
      JSON.stringify({
        type: "message",
        message: { role: "assistant", provider: "anthropic", model: "claude-opus-5-5", stopReason: "aborted" },
      }) + "\n",
    );
    const o2 = observeTurnFromOffset(f2, 0);
    expect(o2.observedModel).toBe("anthropic/claude-opus-5-5");
    expect(o2.errorAttempts).toBe(1);
  });

  test("TurnStreamObserver handles partial trailing writes and file truncation cleanly", () => {
    const dir = makeTempDir("stream-");
    const sessionFile = join(dir, "stream.jsonl");
    writeFileSync(sessionFile, '{"type":"model_change","model":"venice/deepseek-v4-1-flash-1017"}\n');
    const startOffset = fileByteSize(sessionFile);

    const observer = new TurnStreamObserver(sessionFile, startOffset, {
      model: "antigravity-cli/gemini-4-neon",
      thinking: "xhigh",
    });

    // Write a partial (incomplete) JSON line mid-flush
    appendFileSync(sessionFile, '{"type":"thinking_level_change","thinkingLevel":"hi');
    const partialObs = observer.poll();
    expect(partialObs.hasTurnData).toBe(false);
    expect(partialObs.nextOffset).toBe(startOffset); // held before incomplete line
    expect(partialObs.effectiveThinking).toBe("xhigh");

    // Finish flushing the line
    appendFileSync(sessionFile, 'gh","configured":"auto"}\n');
    const flushedObs = observer.poll();
    expect(flushedObs.hasTurnData).toBe(true);
    expect(flushedObs.observedThinking).toBe("high (auto)");
    expect(flushedObs.effectiveThinking).toBe("high (auto)");
    expect(flushedObs.nextOffset).toBe(fileByteSize(sessionFile));

    // Truncate / rotate file smaller than current offset -> resets to 0
    const rotatedLine = JSON.stringify({ type: "model_change", model: "anthropic/claude-opus-5-5" }) + "\n";
    writeFileSync(sessionFile, rotatedLine);
    const rotatedObs = observer.poll();
    expect(rotatedObs.truncated).toBe(true);
    expect(rotatedObs.observedModel).toBe("anthropic/claude-opus-5-5");
    expect(rotatedObs.nextOffset).toBe(Buffer.byteLength(rotatedLine, "utf8"));
  });
});

describe("backwards-compatible session helpers", () => {
  test("readLastSessionModel, readLastSessionThinking, readSessionContextStats, readSessionFastTier", () => {
    const dir = makeTempDir("compat-");
    const file = join(dir, "s.jsonl");
    writeFileSync(
      file,
      [
        JSON.stringify({ configured: "auto", thinkingLevel: "low", type: "thinking_level_change" }),
        JSON.stringify({ type: "service_tier_change", serviceTier: { anthropic: "priority" } }),
        JSON.stringify({ type: "model_change", model: "anthropic/claude-opus-5-5" }),
        JSON.stringify({
          type: "message",
          timestamp: "2026-11-23T14:00:00Z",
          message: {
            role: "assistant",
            provider: "antigravity-cli",
            model: "gemini-4-neon",
            stopReason: "stop",
            usage: { input: 5000, output: 1200, cacheRead: 25000, cacheWrite: 1000 },
          },
        }),
        JSON.stringify({
          type: "message",
          message: {
            role: "assistant",
            provider: "venice",
            model: "deepseek-v4-1-flash-1017",
            stopReason: "error",
          },
        }),
        JSON.stringify({ configured: "auto", type: "thinking_level_change", thinkingLevel: "high" }),
        "{broken-trailing",
      ].join("\n") + "\n",
    );

    // Prefers newest non-error assistant over trailing error assistant
    expect(readLastSessionModel(file)).toBe("antigravity-cli/gemini-4-neon");
    expect(readLastSessionThinking(file)).toBe("high (auto)");
    expect(readSessionContextStats(file)).toEqual({
      used: 31000,
      input: 5000,
      output: 1200,
      cacheRead: 25000,
      cacheWrite: 1000,
      model: "antigravity-cli/gemini-4-neon",
      provider: "antigravity-cli",
      timestamp: Date.parse("2026-11-23T14:00:00Z"),
    });
    expect(readSessionFastTier(file, "anthropic/claude-opus-5-5")).toBe(true);
    expect(readSessionFastTier(file, "antigravity-cli/gemini-4-neon")).toBe(false);

    // Missing file handling
    expect(readLastSessionModel(undefined)).toBeUndefined();
    expect(readLastSessionModel(join(dir, "missing.jsonl"))).toBeUndefined();
    expect(readLastSessionThinking(join(dir, "missing.jsonl"))).toBeUndefined();
    expect(readSessionContextStats(join(dir, "missing.jsonl"))).toBeUndefined();
    expect(readSessionFastTier(join(dir, "missing.jsonl"), "anthropic/claude-opus-5-5")).toBe(false);
  });

  test("readLastSessionThinking still finds initial session thinking level at head of large files", () => {
    const dir = makeTempDir("large-think-");
    const file = join(dir, "large.jsonl");
    const headLine = JSON.stringify({ configured: "auto", thinkingLevel: "xhigh", type: "thinking_level_change" }) + "\n";
    const filler = JSON.stringify({ type: "message", message: { role: "user", content: "x".repeat(4000) } }) + "\n";
    writeFileSync(file, headLine + filler.repeat(40));

    // Use a small maxBytes window smaller than total file size to force head+tail read
    expect(readLastSessionThinking(file, 32 * 1024)).toBe("xhigh (auto)");
  });

  test("readSessionContextStats prefers finite positive contextTokens and rejects non-finite values", () => {
    const dir = makeTempDir("ctx-tokens-");
    const file = join(dir, "gemini.jsonl");
    writeFileSync(
      file,
      [
        JSON.stringify({
          type: "message",
          message: {
            role: "assistant",
            provider: "antigravity-cli",
            model: "gemini-4-neon",
            stopReason: "stop",
            usage: { input: 153996, output: 37524, cacheRead: 3083501, cacheWrite: 0, contextTokens: 119295 },
          },
        }),
      ].join("\n") + "\n",
    );
    const stats = readSessionContextStats(file);
    expect(stats?.used).toBe(119295);
    expect(stats?.cacheRead).toBe(3083501);
    expect(stats?.input).toBe(153996);

    // Omitted contextTokens (Claude), zero, negative, null, and non-numeric values fall back to input + cacheRead + cacheWrite
    for (const [name, extra] of [
      ["omitted.jsonl", {}],
      ["zero.jsonl", { contextTokens: 0 }],
      ["negative.jsonl", { contextTokens: -100 }],
      ["null.jsonl", { contextTokens: null }],
      ["infinity-str.jsonl", { contextTokens: "Infinity" }],
    ] as const) {
      const f = join(dir, name);
      writeFileSync(
        f,
        JSON.stringify({
          type: "message",
          message: {
            role: "assistant",
            provider: "anthropic",
            model: "claude-opus-5-5",
            stopReason: "stop",
            usage: { input: 100, output: 50, cacheRead: 40000, cacheWrite: 5000, ...extra },
          },
        }) + "\n",
      );
      expect(readSessionContextStats(f)?.used).toBe(45100);
    }
  });
});
