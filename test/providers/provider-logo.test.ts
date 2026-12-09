import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sessionThinking, boardMark, fastFromText, lastModel, makerOf, thinkLabel, thinkMark } from "../../src/providers/provider.ts";
import { rowLine, type Row } from "../../src/board/masterqueue.ts";
import { renameDue, RENAME_GAP_MS, RENAME_SETTLE_MS } from "../../src/mirror/mirror.ts";

describe("provider -> maker (card provider-logo-emoji)", () => {
  test.each([
    ["anthropic/claude-opus-5-5", "anthropic"],
    ["antigravity-cli/claude-sonnet-4-6", "anthropic"],
    ["antigravity-cli/gemini-4-neon", "google"],
    ["antigravity-cli/gpt-oss-120b", "openai"],
    ["openai-codex/gpt-5.5", "openai"],
    ["openrouter/openai/gpt-5", "openai"],
    ["openrouter/anthropic/claude-x", "anthropic"],
    ["openrouter/some-lab/model-x", undefined],
    ["nous/qwen/qwen4-max:free", undefined],
    ["nous/hermes-4-405b", "nous"],
    ["venice/venice-uncensored", "venice"],
    ["local/qwen3-coder", "local"],
  ])("%s -> %s", (m, want) => expect(makerOf(m)).toBe(want as never));
  test("unknown or missing -> undefined, 🤖 mark", () => {
    expect(makerOf("mystery/foo")).toBeUndefined();
    expect(makerOf(undefined)).toBeUndefined();
    expect(boardMark("mystery/foo", {})).toBe("🤖");
  });
  test("board uses the app emoji when present, else the Unicode stand-in", () => {
    expect(boardMark("anthropic/claude-opus-5-5", { anthropic: "<:prov_anthropic:9>" })).toBe("<:prov_anthropic:9>");
    expect(boardMark("antigravity-cli/gemini-4-neon", {})).toBe("♊");
  });
  test("lastModel: newest assistant message wins over an older model_change", () => {
    const t = [
      JSON.stringify({ type: "model_change", model: "anthropic/claude-opus-5-5" }),
      JSON.stringify({ type: "message", message: { role: "assistant", provider: "antigravity-cli", model: "gemini-4-neon" } }),
      "{broken",
    ].join("\n");
    expect(lastModel(t)).toBe("antigravity-cli/gemini-4-neon");
    expect(lastModel("")).toBeUndefined();
  });
});

describe("thinking marks (owner 2026-11-22)", () => {
  test.each([["max", "🔥"], ["xhigh", "🛰️"], ["high", "🚀"], ["medium", "🔆"], ["low", "🔅"], ["minimal", "▫️"], ["high (auto)", "🚀"], ["auto", ""], ["off", ""], [undefined, ""], ["", ""], ["weird", ""]])("%s -> %s", (l, w) => expect(thinkMark(l as string | undefined)).toBe(w));
});

describe("reply tail label + fast mode (owner 2026-11-22)", () => {
  test("labels", () => {
    expect(thinkLabel("low (auto)")).toBe("🔅 low");
    expect(thinkLabel("high")).toBe("🚀 high");
    expect(thinkLabel("off")).toBe("off");
  });
  test("fast: newest tier entry for the transport provider", () => {
    const t = (tier: object) => JSON.stringify({ type: "service_tier_change", serviceTier: tier });
    expect(fastFromText(t({ openai: "priority" }), "openai-codex/gpt-5.5")).toBe(true);
    expect(fastFromText(t({ openai: "priority" }), "anthropic/claude-opus-5-5")).toBe(false);
    expect(fastFromText(`${t({ anthropic: "priority" })}\n${t({})}`, "anthropic/claude-opus-5-5")).toBe(false);
    expect(fastFromText("", "anthropic/x")).toBeUndefined();
  });
});

describe("row render", () => {
  const base: Row = { key: "card:Job", title: "Job", where: "<#1>", state: "running", at: 0 };
  test("gear + provider logo + host", () => {
    expect(rowLine({ ...base, mark: "<:prov_anthropic:9>", host: "rig" }, 60_000, undefined, "<a:spin_gear:1>").startsWith("<a:spin_gear:1>🖥️<:prov_anthropic:9> ")).toBe(true);
  });
  test("live subagents -> one 🐝 with the count (none for 1)", () => {
    expect(rowLine({ ...base, mark: "M", bees: 3, host: "rig" }, 60_000).startsWith("⚙️🖥️M🐝3 ")).toBe(true);
    expect(rowLine({ ...base, mark: "M", bees: 0 }, 60_000)).not.toContain("🐝");
    expect(rowLine({ ...base, mark: "M", bees: 1 }, 60_000).startsWith("⚙️M🐝 ")).toBe(true);
  });
  test("thinking mark sits right after the logo", () => {
    expect(rowLine({ ...base, mark: "M", think: "🚀", bees: 2 }, 60_000).startsWith("⚙️M🚀🐝2 ")).toBe(true);
  });
  test("fast mode ⚡ after the thinking mark", () => {
    expect(rowLine({ ...base, mark: "M", think: "🚀", fast: true }, 60_000).startsWith("⚙️M🚀⚡ ")).toBe(true);
  });
  test("unknown model -> 🤖 after the gear", () => {
    expect(rowLine(base, 60_000).startsWith("⚙️🤖 ")).toBe(true);
  });
  test("non-running rows carry no provider mark", () => {
    expect(rowLine({ ...base, state: "queued", mark: "X" }, 60_000)).not.toContain("X");
  });
});

describe("channel rename debounce", () => {
  test("waits for the settle time, then spaces renames by the gap", () => {
    const m = new Map();
    expect(renameDue(m, "c", "a", 0)).toBe(false);
    expect(renameDue(m, "c", "a", RENAME_SETTLE_MS)).toBe(true);
    expect(renameDue(m, "c", "b", RENAME_SETTLE_MS + 1)).toBe(false);
    expect(renameDue(m, "c", "b", RENAME_SETTLE_MS * 2 + 1)).toBe(false); // gap not yet over
    expect(renameDue(m, "c", "b", RENAME_SETTLE_MS + RENAME_GAP_MS)).toBe(true);
  });
  test("a short flip back resets the settle clock", () => {
    const m = new Map();
    renameDue(m, "c", "a", 0);
    renameDue(m, "c", "b", 30_000);
    expect(renameDue(m, "c", "b", RENAME_SETTLE_MS)).toBe(false);
  });
});

test("sessionThinking reads the newest level from the session file (mirror entry has none)", () => {
  const f = join(mkdtempSync(join(tmpdir(), "think-")), "s.jsonl");
  writeFileSync(f, [JSON.stringify({ type: "thinking_level_change", thinkingLevel: "high" }), JSON.stringify({ type: "thinking_level_change", thinkingLevel: "low", configured: "auto" })].join("\n"));
  expect(sessionThinking(f)).toBe("low (auto)");
  expect(sessionThinking(undefined)).toBeUndefined();
});
