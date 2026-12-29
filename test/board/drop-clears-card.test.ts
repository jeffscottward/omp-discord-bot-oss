// Owner 2026-11-01 (card drop-clears-card): a received or expired secret drop clears the cards that wait on it.
import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DROP_CLOSED_NOTE, DROP_EXPIRED_NOTE, DROP_RECEIVED_NOTE, dropCardCommands } from "../../src/board/dropcards.ts";
import { type Drop, SecretDrops } from "../../src/security/secretdrop.ts";

const url = (m: string) => `https://discord.com/channels/1/2/${m}`;
const cards = [
  { id: "vertex", s: "waiting", q: url("1450000000377487360") },
  { id: "busy", s: "running", q: url("1450000000377487360") },
  { id: "other", s: "waiting", q: url("1450000000381681664") },
  { id: "noq", s: "open" },
];

describe("drop outcome clears cards", () => {
  test("received: owner-state card → partial, q and action removed; running card keeps state", () => {
    expect(dropCardCommands(cards, "1450000000377487360", "received")).toEqual([
      ["set", "vertex", "partial", DROP_RECEIVED_NOTE],
      ["q", "vertex", "-"],
      ["action", "vertex", "-"],
      ["q", "busy", "-"],
      ["action", "busy", "-"],
    ]);
  });
  test("expired note; unrelated message clears nothing", () => {
    expect(dropCardCommands(cards, "1450000000381681664", "expired")[0]).toEqual(["set", "other", "partial", DROP_EXPIRED_NOTE]);
    expect(dropCardCommands(cards, "1450000000381681664", "closed")[0]).toEqual(["set", "other", "partial", DROP_CLOSED_NOTE]);
    expect(dropCardCommands(cards, "1450000000385875968", "received")).toEqual([]);
  });
});

describe("fake drop lifecycle", () => {
  const home = mkdtempSync(join(tmpdir(), "drop-"));
  test("a poster that asks again by itself is marked, so the bot posts no expired-form menu", () => {
    const s = new SecretDrops(home);
    const dest = join(home, ".config", "x", "own");
    expect((s.create({ name: "own", dest, ownRetry: true }) as Drop).ownRetry).toBe(true);
    expect((s.create({ name: "plain", dest }) as Drop).ownRetry).toBeUndefined();
  });
  test("receive records the message id; expiry fires onExpired once", () => {
    const s = new SecretDrops(home);
    const expired: Drop[] = [];
    s.onExpired = (d) => expired.push(d);
    const t = 1_000_000;
    const a = s.create({ name: "key", dest: join(home, ".config", "x", "a") }, t) as Drop;
    const b = s.create({ name: "key2", dest: join(home, ".config", "x", "b") }, t) as Drop;
    s.setMessage(a.id, "1450000000377487360");
    s.setMessage(b.id, "1450000000381681664");
    const r = s.receive(a.id, "secret", t + 1);
    expect("drop" in r && r.drop.messageId).toBe("1450000000377487360");
    expect(s.sweep(t + 16 * 60_000)).toEqual([]);
    expect(s.sweep(t + 61 * 60_000).map((d) => d.messageId)).toEqual(["1450000000381681664"]);
    s.sweep(t + 62 * 60_000);
    expect(expired.map((d) => d.messageId)).toEqual(["1450000000381681664"]);
  });
});
