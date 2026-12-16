import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  channelRunOverrides,
  DEFAULT_TRADING_ALERTS_CHANNEL_ID,
  loadConfig,
  normalizeThinkingLevel,
  reloadChannels,
  type BotConfig,
} from "../../src/config.ts";
import {
  extractThinkingFlag,
  fastSettingsFrom,
  isLightMessageText,
  LIGHT_CHAT_TAG,
  lightFinal,
  LightLog,
  lightModelLabel,
  resolveEffortArgs,
  routerSkipReason,
  withoutThinking,
} from "../../src/router/fastroute.ts";
import { ompArgs } from "../../src/jobs/omp.ts";
import { buildTail } from "../../src/format/replytail.ts";

const emptyCfg = (): Pick<BotConfig, "channels" | "alertChannels" | "fastRouter"> => ({
  channels: {},
  alertChannels: {},
  fastRouter: undefined,
});

describe("card trading-alerts-high-thinking: channel policy", () => {
  test("#trading-alerts defaults to thinking=high and fastChatDisabled=true even without explicit config keys", () => {
    const cfg = emptyCfg();
    cfg.alertChannels[DEFAULT_TRADING_ALERTS_CHANNEL_ID] = { name: "trading-alerts", listen: "trading" };
    expect(channelRunOverrides(DEFAULT_TRADING_ALERTS_CHANNEL_ID, null, cfg)).toEqual({
      thinking: "high",
      fastChatDisabled: true,
    });
  });

  test("threads under #trading-alerts inherit thinking=high and fastChatDisabled=true", () => {
    const cfg = emptyCfg();
    expect(channelRunOverrides("999999999999999999", DEFAULT_TRADING_ALERTS_CHANNEL_ID, cfg)).toEqual({
      thinking: "high",
      fastChatDisabled: true,
    });
  });

  test("explicit channel config overrides built-in defaults and supports any channel", () => {
    const cfg = emptyCfg();
    cfg.alertChannels[DEFAULT_TRADING_ALERTS_CHANNEL_ID] = {
      name: "trading-alerts",
      listen: "trading",
      thinking: "xhigh",
      fastChat: true,
    };
    cfg.channels["123"] = { name: "deep-work", cwd: "/tmp", thinking: "high", fastChat: false };
    expect(channelRunOverrides(DEFAULT_TRADING_ALERTS_CHANNEL_ID, null, cfg)).toEqual({
      thinking: "xhigh",
      fastChatDisabled: false,
    });
    expect(channelRunOverrides("123", null, cfg)).toEqual({
      thinking: "high",
      fastChatDisabled: true,
    });
    expect(channelRunOverrides("other", null, cfg)).toEqual({
      fastChatDisabled: false,
    });
  });

  test("precedence: explicit parentId fastChat wins over fastRouter.disabledChannelIds; IDs and thinking case are normalized", () => {
    const cfg = emptyCfg();
    cfg.channels["555"] = { name: "parent", cwd: "/tmp", fastChat: true, thinking: " HIGH " as never };
    cfg.fastRouter = { disabledChannelIds: [" 777 ", " 888 "] };

    // Explicit parentId fastChat: true wins over child in disabledChannelIds
    expect(channelRunOverrides("777", "555", cfg)).toEqual({
      thinking: "high",
      fastChatDisabled: false,
    });
    // Without explicit channel/parent fastChat, trimmed disabledChannelIds applies
    expect(channelRunOverrides("888", null, cfg)).toEqual({ fastChatDisabled: true });
    expect(channelRunOverrides("999", "888", cfg)).toEqual({ fastChatDisabled: true });
    expect(normalizeThinkingLevel(" XHIGH ")).toBe("xhigh");
    expect(normalizeThinkingLevel("invalid")).toBeUndefined();
    expect(fastSettingsFrom({ disabledChannelIds: [" 1450000000083886080 ", "  "] }).disabledChannelIds).toEqual([
      "1450000000083886080",
    ]);
  });

  test("invalid thinking levels in config are ignored and fall back cleanly", () => {
    const cfg = emptyCfg();
    cfg.alertChannels[DEFAULT_TRADING_ALERTS_CHANNEL_ID] = {
      name: "trading-alerts",
      listen: "trading",
      thinking: "galaxy-brain" as never,
    };
    expect(channelRunOverrides(DEFAULT_TRADING_ALERTS_CHANNEL_ID, null, cfg)).toEqual({
      thinking: "high",
      fastChatDisabled: true,
    });
  });

  test("loadConfig and reloadChannels preserve and normalize per-channel thinking and fastChat fields", () => {
    const dir = mkdtempSync(join(tmpdir(), "omp-ch-policy-"));
    const file = join(dir, "config.json");
    try {
      writeFileSync(
        file,
        JSON.stringify({
          channels: {
            "100": { name: "deep", cwd: "~/Github", thinking: "HIGH", fastChat: false },
          },
          alertChannels: {
            [DEFAULT_TRADING_ALERTS_CHANNEL_ID]: {
              name: "trading-alerts",
              listen: "trading",
              thinking: "high",
              fastChat: false,
            },
          },
        }),
      );
      const loaded = loadConfig(file);
      expect(loaded.channels["100"]?.thinking).toBe("high");
      expect(loaded.channels["100"]?.fastChat).toBe(false);
      expect(loaded.alertChannels[DEFAULT_TRADING_ALERTS_CHANNEL_ID]?.thinking).toBe("high");
      expect(loaded.alertChannels[DEFAULT_TRADING_ALERTS_CHANNEL_ID]?.fastChat).toBe(false);

      const target = { ...loaded.channels };
      writeFileSync(
        file,
        JSON.stringify({
          channels: {
            "100": { name: "deep", cwd: "~/Github", thinking: "xhigh", fastChat: true },
          },
        }),
      );
      const res = reloadChannels(file, target);
      expect(res).toEqual({ ok: true, added: [], removed: [], changed: ["100"] });
      expect(target["100"]?.thinking).toBe("xhigh");
      expect(target["100"]?.fastChat).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("card trading-alerts-high-thinking: resolveEffortArgs, ompArgs & routerSkipReason", () => {
  test("pins --thinking high when channel sets pinned=high (disabling auto)", () => {
    const r = resolveEffortArgs({ base: [], asked: null, pinned: "high", isolated: false, hadTurnOverride: false });
    expect(r.args).toEqual(["--thinking", "high"]);
    expect(r.nextTurnOverride).toBe(true);
  });

  test("strictly overrides shared-session /mode effort (auto or low) when channel pins thinking=high", () => {
    const autoMode = resolveEffortArgs({ base: ["--thinking", "auto", "--advisor"], asked: null, pinned: "high", isolated: false, hadTurnOverride: false });
    expect(autoMode.args).toEqual(["--advisor", "--thinking", "high"]);
    expect(autoMode.nextTurnOverride).toBe(true);

    const lowMode = resolveEffortArgs({ base: ["--thinking", "low", "--advisor"], asked: null, pinned: "high", isolated: false, hadTurnOverride: false });
    expect(lowMode.args).toEqual(["--advisor", "--thinking", "high"]);
    expect(lowMode.nextTurnOverride).toBe(true);
  });

  test("explicit pinned='auto' opts out of built-in pinning and lets /mode or auto apply", () => {
    const withMode = resolveEffortArgs({ base: ["--thinking", "xhigh"], asked: null, pinned: "auto", isolated: false, hadTurnOverride: false });
    expect(withMode.args).toEqual(["--thinking", "xhigh"]);
    expect(withMode.nextTurnOverride).toBe(false);

    const noMode = resolveEffortArgs({ base: [], asked: null, pinned: "auto", isolated: false, hadTurnOverride: false });
    expect(noMode.args).toEqual(["--thinking", "auto"]);
    expect(noMode.nextTurnOverride).toBe(false);
  });

  test("prompt-asked effort wins for one turn, then next turn in #trading-alerts returns to high", () => {
    const t1 = resolveEffortArgs({ base: [], asked: "max", pinned: "high", isolated: false, hadTurnOverride: true });
    expect(t1.args).toEqual(["--thinking", "max"]);
    expect(t1.nextTurnOverride).toBe(true);

    const t2 = resolveEffortArgs({ base: [], asked: null, pinned: "high", isolated: false, hadTurnOverride: t1.nextTurnOverride });
    expect(t2.args).toEqual(["--thinking", "high"]);
    expect(t2.nextTurnOverride).toBe(true);
  });

  test("shared session (e.g. stack-trading) resets to --thinking auto when next turn runs in a non-pinned channel", () => {
    const t1 = resolveEffortArgs({ base: [], asked: null, pinned: "high", isolated: false, hadTurnOverride: false });
    expect(t1.args).toEqual(["--thinking", "high"]);
    expect(t1.nextTurnOverride).toBe(true);

    const t2 = resolveEffortArgs({ base: [], asked: null, pinned: null, isolated: false, hadTurnOverride: t1.nextTurnOverride });
    expect(t2.args).toEqual(["--thinking", "auto"]);
    expect(t2.nextTurnOverride).toBe(false);
  });

  test("integrates with ompArgs without duplicating --thinking even when default model carries a :xhigh suffix", () => {
    const effort = resolveEffortArgs({ base: [], asked: null, pinned: "high", isolated: false, hadTurnOverride: false });
    const args = ompArgs("stack-trading", "check stops", true, undefined, "antigravity-cli/gemini-4-neon:xhigh", effort.args);
    const thinkingFlags = args.filter((a) => a === "--thinking" || a.startsWith("--thinking="));
    expect(thinkingFlags).toHaveLength(1);
    expect(args[args.indexOf("--thinking") + 1]).toBe("high");
  });

  test("isolated models (Venice/Qwen) keep base args untouched", () => {
    const r = resolveEffortArgs({ base: ["--advisor"], asked: "max", pinned: "high", isolated: true, hadTurnOverride: false });
    expect(r.args).toEqual(["--advisor"]);
  });

  test("withoutThinking and extractThinkingFlag handle both --thinking <lvl> and --thinking=<lvl>", () => {
    expect(extractThinkingFlag(["--thinking=low", "--advisor"])).toBe("low");
    expect(extractThinkingFlag(["--thinking", "high"])).toBe("high");
    expect(withoutThinking(["--thinking=low", "--advisor", "--thinking", "high"])).toEqual(["--advisor"]);
  });

  test("routerSkipReason skips immediately when fastChatDisabled is true", () => {
    expect(
      routerSkipReason({
        text: "hi there",
        attachments: 0,
        chosenModel: false,
        pinned: false,
        refs: false,
        automatic: false,
        fastChatDisabled: true,
      }),
    ).toBe("fast-chat disabled for channel");
  });
});

describe("card trading-alerts-high-thinking: quick-chat attribution UX", () => {
  test("streamed and fallback fast-chat tails clearly identify quick-chat (no tools; separate from main session)", () => {
    const streamed = lightFinal("Quick answer", "anthropic/claude-haiku-4-5")!;
    expect(streamed).toContain("- 🧠 anthropic/claude-haiku-4-5");
    expect(streamed).toContain(`- ${LIGHT_CHAT_TAG}`);
    expect(isLightMessageText(streamed)).toBe(true);

    const fallbackTail = buildTail(lightModelLabel("anthropic/claude-haiku-4-5"), "⚓ [FIRSTMATE dashboard ↗](<https://x/>)");
    expect(fallbackTail).toBe(
      `- 🧠 anthropic/claude-haiku-4-5\n- ${LIGHT_CHAT_TAG}\n- ⚓ [FIRSTMATE dashboard ↗](<https://x/>)`,
    );
    expect(isLightMessageText(`Long answer\n\n${fallbackTail}`)).toBe(true);
  });

  test("isLightMessageText does not misclassify main-session replies that discuss the quick-chat tag in prose", () => {
    const mainSessionReply = [
      "I updated the fast-chat footer to show:",
      `- ${LIGHT_CHAT_TAG}`,
      "",
      "- 🧠 antigravity-cli/gemini-4-neon",
      "- 🧩 thinking 🚀 high",
    ].join("\n");
    expect(isLightMessageText(mainSessionReply)).toBe(false);
    expect(isLightMessageText("Main answer\n\n- 🧠 antigravity-cli/gemini-4-neon\n- 🧩 thinking 🚀 high")).toBe(false);
  });

  test("LightLog attributes quick-chat replies both with and without an explicit model name", () => {
    const log = new LightLog();
    log.add("k", "hey", "hi!");
    const withoutModel = log.take("k");
    expect(withoutModel).toContain("separate fast-chat model without tools, NOT by this session");
    expect(withoutModel).toContain("Quick-chat reply (light model, no tools): hi!");

    log.add("k", "hey", "hi!", "anthropic/claude-haiku-4-5");
    const withModel = log.take("k");
    expect(withModel).toContain("Quick-chat reply (anthropic/claude-haiku-4-5, no tools): hi!");
  });
});
