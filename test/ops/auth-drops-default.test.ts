import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { CONFIG, DEFAULT_AUTH_DROPS_CHANNEL_ID, resolveAuthDropsChannelId } from "../../src/config.ts";
import { buildPrompt } from "../../src/providers/preamble.ts";
import { buildSecretDropBody } from "../../scripts/secret-drop.ts";

describe("auth-drops default channel (standing rule 2026-11-24)", () => {
  test("DEFAULT_AUTH_DROPS_CHANNEL_ID is 🔐-auth-drops (1450000001023410176)", () => {
    expect(DEFAULT_AUTH_DROPS_CHANNEL_ID).toBe("1450000001023410176");
  });

  test("resolveAuthDropsChannelId falls back to default and honors config/env overrides", () => {
    expect(resolveAuthDropsChannelId({}, { authDropsChannelId: "" })).toBe("1450000001023410176");
    expect(resolveAuthDropsChannelId({}, { authDropsChannelId: "999999999999999999" })).toBe("999999999999999999");
    expect(
      resolveAuthDropsChannelId({ OMP_AUTH_DROPS_CHANNEL_ID: "888888888888888888" }, { authDropsChannelId: "999999999999999999" }),
    ).toBe("888888888888888888");
  });

  test("CONFIG.keepChannelIds always protects 🔐-auth-drops from channel-cleanup", () => {
    expect(CONFIG.keepChannelIds).toContain("1450000001023410176");
  });

  test("scripts/secret-drop.ts defaults channel to 1450000001023410176 and allows overrides", () => {
    const def = buildSecretDropBody(["--name", "API key", "--dest", "~/.config/app/key"], {}, "/home/u");
    expect(def).toEqual({
      name: "API key",
      dest: "/home/u/.config/app/key",
      overwrite: false,
      channel: "1450000001023410176",
    });

    const envOverride = buildSecretDropBody(
      ["--name", "API key", "--dest", "~/.config/app/key"],
      { OMP_AUTH_DROPS_CHANNEL_ID: "123456789012345678" },
      "/home/u",
    );
    expect(envOverride?.channel).toBe("123456789012345678");

    const cliOverride = buildSecretDropBody(
      ["--name", "API key", "--dest", "~/.config/app/key", "--channel", "custom-ch", "--overwrite", "--ttl-min", "20"],
      {},
      "/home/u",
    );
    expect(cliOverride).toEqual({
      name: "API key",
      dest: "/home/u/.config/app/key",
      overwrite: true,
      channel: "custom-ch",
      ttlMin: 20,
    });
  });

  test("bridge prompt instructs agents to post secret-drop forms and auth prompts in 🔐-auth-drops in both trusted and untrusted modes", () => {
    const input = {
      content: "hello",
      source: { kind: "owner" as const, authorId: "123" },
      followUp: false,
      threadUrl: "https://discord.com/channels/1/2/3",
      where: "#test",
    };
    for (const trustedMode of [true, false]) {
      const prompt = buildPrompt(input, trustedMode);
      expect(prompt).toContain("<#1450000001023410176>");
      expect(prompt).toContain("🔐-auth-drops");
    }
  });

  test("scripts/purge-archive.py protects 1450000001023410176 in its keep set", () => {
    const src = readFileSync(join(import.meta.dir, "..", "..", "scripts", "purge-archive.py"), "utf8");
    expect(src).toContain('DEFAULT_AUTH_DROPS_CHANNEL_ID = "1450000001023410176"');
    expect(src).toContain('keep = set(cfg.get("keepChannelIds", [])) | {DEFAULT_AUTH_DROPS_CHANNEL_ID}');
  });
});
