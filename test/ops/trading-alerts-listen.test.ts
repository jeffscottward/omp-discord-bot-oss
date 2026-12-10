import { describe, expect, test } from "bun:test";
import { GUILD_ID, OWNER_ID } from "../../src/config.ts";
import { alertListenRoute, alertReplyContext, route } from "../../src/security/policy.ts";

const ALERTS = { "1450000000071303168": { name: "trading-alerts", listen: "trading" }, "1450000000075497472": { name: "omp-alerts" } };
const msg = (o: Partial<Parameters<typeof route>[0]> = {}) => ({
  authorId: OWNER_ID,
  authorIsBot: false,
  guildId: GUILD_ID,
  channelId: "1450000000071303168",
  isDM: false,
  isThread: false,
  parentId: null,
  ...o,
});

describe("card trading-alerts-listen", () => {
  test("owner message in #trading-alerts routes to stack trading, answered in the channel", () => {
    const r = alertListenRoute(msg(), ALERTS);
    expect(r).toMatchObject({ kind: "thread", channelName: "trading-alerts", stack: "trading" });
  });
  test("bot/webhook posts (the alerts) are ignored: no loop", () => {
    expect(alertListenRoute(msg({ authorIsBot: true }), ALERTS)).toMatchObject({ kind: "ignore", reason: "bot" });
  });
  test("other users are ignored", () => {
    expect(alertListenRoute(msg({ authorId: "123" }), ALERTS)).toMatchObject({ kind: "ignore" });
  });
  test("non-listening alert channels and other channels fall through", () => {
    expect(alertListenRoute(msg({ channelId: "1450000000075497472" }), ALERTS)).toBeNull();
    expect(alertListenRoute(msg({ channelId: "1" }), ALERTS)).toBeNull();
    expect(alertListenRoute(msg({ isThread: true, parentId: "1450000000071303168", channelId: "9" }), ALERTS)).toBeNull();
  });
  test("a reply carries the alert text", () => {
    const t = alertReplyContext("Portfolio? Huh?", { content: "NVDA stop hit\nPortfolio -2%", isBot: true }, "trading-alerts");
    expect(t).toContain("> NVDA stop hit");
    expect(t).toContain("> Portfolio -2%");
    expect(t.endsWith("Portfolio? Huh?")).toBe(true);
  });
  test("a reply to a non-bot message adds nothing", () => {
    expect(alertReplyContext("hi", { content: "x", isBot: false }, "trading-alerts")).toBe("hi");
    expect(alertReplyContext("hi", null, "trading-alerts")).toBe("hi");
  });
});
