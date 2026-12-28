import { describe, expect, test } from "bun:test";
import { pickDeletions, routeChief, sideChannelFor, sweepKind, type SweepMsg } from "../../src/channels/declutter.ts";

const cfg = { remindersChannelId: "R", rateLimitsChannelId: "L" };
const msg = (content: string, o: Partial<SweepMsg> = {}): SweepMsg => ({ id: "1", authorId: "bot", content, createdMs: 0, components: 0, interaction: null, ...o });

describe("declutter routing", () => {
  test("reminder and rate-limit texts leave Chief", () => {
    expect(sideChannelFor("⏰ Reminder: check df")).toBe("reminders");
    expect(sideChannelFor("⏳ Discord rate limit: channel creates limited")).toBe("rateLimits");
    expect(sideChannelFor("✅ Discord rate limit over: no line")).toBe("rateLimits");
    expect(sideChannelFor("❌ **Run failed.** 🚦 **The model provider rate-limited the run.**")).toBe("rateLimits");
    expect(sideChannelFor("❌ **Run failed.** 🌐 **temporary**")).toBeNull();
    expect(routeChief("MC", "⏰ Reminder: x", cfg, "MC")).toBe("R");
    expect(routeChief("MC", "⏳ Discord rate limit: x", cfg, "MC")).toBe("L");
    expect(routeChief("OTHER", "⏰ Reminder: x", cfg, "MC")).toBe("OTHER");
    expect(routeChief("MC", "hello", cfg, "MC")).toBe("MC");
    expect(routeChief("MC", "⏰ Reminder: x", { remindersChannelId: "", rateLimitsChannelId: "" }, "MC")).toBe("MC");
  });
});

describe("declutter sweep", () => {
  test("kinds", () => {
    expect(sweepKind(msg("📊 **AI usage** · now"))).toBe("usage");
    expect(sweepKind(msg("\u2063🖥️ **Chief** · terminal reply\nlong text"))).toBe("terminal-reply");
    expect(sweepKind(msg("✅ **Restart done** in 12s."))).toBe("restart-notice");
    expect(sweepKind(msg("⚠️ Chief restart did not finish: x"))).toBe("restart-notice");
    expect(sweepKind(msg("🔐 Received **Key** (20 characters)."))).toBe("secret-receipt");
    expect(sweepKind(msg("⚠️ ALL Claude accounts exhausted: using promo model"))).toBe("account-limit");
    expect(sweepKind(msg("🔐 Secret drop: paste the key", { components: 1 }))).toBeNull();
    expect(sweepKind(msg("✅ Restart done", { components: 1 }))).toBeNull();
    expect(sweepKind(msg("I checked this. Restarting those 4 cards is safe."))).toBeNull();
    expect(sweepKind(msg("📋 **Daily to-do check**"))).toBeNull();
    expect(sweepKind(msg("✅ Restarted omp-discord-bot; the fix is live"))).toBeNull();
    expect(sweepKind(msg("⚠️ Gemini quota is low, so I switched models"))).toBeNull();
  });
  test("TTL and authors", () => {
    const day = 24 * 3600_000, now = 10 * day;
    const ms = [
      msg("✅ Restart done", { id: "old", createdMs: now - day - 1 }),
      msg("✅ Restart done", { id: "new", createdMs: now - 1000 }),
      msg("📊 **AI usage**", { id: "usage", createdMs: now }),
      msg("📊 **AI usage**", { id: "owner", authorId: "owner", createdMs: 0 }),
    ];
    expect(pickDeletions(ms, "bot", now).map((d) => d.id)).toEqual(["old", "usage"]);
    expect(pickDeletions(ms, "", now)).toEqual([]);
    const rem = [msg("⏰ Reminder: x", { id: "r", createdMs: now })];
    expect(pickDeletions(rem, "bot", now, undefined, cfg).length).toBe(1);
    expect(pickDeletions(rem, "bot", now, undefined, { remindersChannelId: "", rateLimitsChannelId: "" }).length).toBe(0);
  });
});
