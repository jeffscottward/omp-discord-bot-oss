import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ALERT_TTL_MS,
  formatResolvedAlert,
  isNeedsYouBoard,
  NeedsYouBoard,
  renderNeedsYou,
  resolvedAlerts,
  type BoardChannel,
  type BoardMsg,
  type FmItem,
} from "../../src/board/needsyou.ts";

test("needs-you board: master style bars, no empty header when no row fits", () => {
  const now = Date.now();
  const items = [{ id: "x", t: "A".repeat(300), s: "waiting", q: "https://discord.com/channels/1/2/3", cts: now }] as never;
  const t = renderNeedsYou(items, now, "", 120);
  expect(isNeedsYouBoard(t)).toBe(true);
  expect(t.startsWith("━")).toBe(true);
  expect(t.trimEnd().endsWith("━━━━━━━━━━━━━━━━━━━━")).toBe(true);
  expect(t).not.toContain("Waiting on you");
});

test("formatResolvedAlert: edits Needs you and New question alerts in place, removes 👉 lines, idempotent", () => {
  const needs = "🔔 Needs you: Vertex web: passkey sign-in · 0m\n👉 1. Answer the open question menu.\n🔗 [Open](<https://discord.com/channels/1/2/3>)";
  const resolved = formatResolvedAlert(needs, "resolved");
  expect(resolved).toBe("✅ Resolved: Vertex web: passkey sign-in · 0m\n🔗 [Open](<https://discord.com/channels/1/2/3>)");
  expect(formatResolvedAlert(resolved!, "answered")).toBe(resolved);

  const question = "🔔 New question: Approve PR #568 · 1m\n👉 1. Pick an option.\n🔗 [Open](<https://discord.com/channels/1/2/4>)";
  const answered = formatResolvedAlert(question);
  expect(answered).toBe("✅ Answered: Approve PR #568 · 1m\n🔗 [Open](<https://discord.com/channels/1/2/4>)");
  expect(formatResolvedAlert(answered!)).toBe(answered);

  expect(formatResolvedAlert("plain message")).toBeNull();
});

test("resolvedAlerts: ignores TTL and owner activity, only resolves when card leaves Needs-you", () => {
  const alerts = [
    { id: "m1", card: "c1", group: "waiting", at: 1000 },
    { id: "m2", card: "c2", group: "open", at: 1000 },
  ];
  const items: FmItem[] = [
    { id: "c1", t: "Still waiting", s: "waiting", q: "https://discord.com/channels/1/2/3", action: "Do X" },
    { id: "c2", t: "Now running", s: "running" },
  ];
  const res = resolvedAlerts(alerts, items);
  expect(res.map((a) => a.id)).toEqual(["m2"]);
});

test("NeedsYouBoard alertsOnly: stays 🔔 after >30m and owner activity, edits by ID when resolved, never deletes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "needsyou-test-"));
  try {
    const itemsFile = join(dir, "items.json");
    const stateFile = join(dir, "needs-you-state.json");
    const alertsFile = join(dir, "needs-you-alerts.json");
    let now = 1_700_000_000_000;
    let deleteCalls = 0;
    const msgs = new Map<string, BoardMsg>();
    const makeMsg = (id: string, content: string): BoardMsg => {
      const m: BoardMsg = {
        id,
        content,
        author: { id: "bot" },
        edit: async (o) => {
          m.content = o.content;
        },
        delete: async () => {
          deleteCalls++;
        },
      };
      msgs.set(id, m);
      return m;
    };

    const alertMsg = makeMsg(
      "alert-1",
      "🔔 Needs you: Passkey roadmap · 0m\n👉 1. Answer the open question menu.\n🔗 [Open](<https://discord.com/channels/1/2/3>)",
    );
    writeFileSync(alertsFile, JSON.stringify([{ id: "alert-1", card: "c1", group: "waiting", at: now }]));
    writeFileSync(itemsFile, JSON.stringify({ items: [{ id: "c1", t: "Passkey roadmap", s: "waiting", q: "https://discord.com/channels/1/2/3", action: "Answer the open question menu." }] }));
    const ch: BoardChannel = {
      send: async (o) => makeMsg(`sent-${msgs.size + 1}`, o.content),
      messages: {
        // Simulate alert-1 being >50 messages behind (not in recent list), only reachable by exact ID fetch.
        fetch: (async (arg: { limit: number } | string) => {
          if (typeof arg === "string") {
            const found = msgs.get(arg);
            if (!found) throw Object.assign(new Error("Unknown Message"), { code: 10008 });
            return found;
          }
          return new Map<string, BoardMsg>();
        }) as BoardChannel["messages"]["fetch"],
      },
    };

    const board = new NeedsYouBoard({
      getChannel: async () => ch,
      botId: () => "bot",
      itemsFile,
      stateFile,
      dash: "https://dash.test",
      log: () => {},
      now: () => now,
      ownerId: "owner",
      alertsOnly: true,
    });

    // Advance 2 hours (> ALERT_TTL_MS) and simulate owner reaction: alert MUST remain 🔔.
    now += 4 * ALERT_TTL_MS;
    board.onReaction("owner");
    await board.refresh(true);
    expect(alertMsg.content.startsWith("🔔 Needs you:")).toBe(true);
    expect(deleteCalls).toBe(0);

    // Card leaves Needs-you -> alert is fetched by exact ID and edited in place to ✅ Resolved.
    writeFileSync(itemsFile, JSON.stringify({ items: [{ id: "c1", t: "Passkey roadmap", s: "running" }] }));
    await board.refresh(true);
    expect(alertMsg.content).toBe("✅ Resolved: Passkey roadmap · 0m\n🔗 [Open](<https://discord.com/channels/1/2/3>)");
    expect(deleteCalls).toBe(0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("NeedsYouBoard.sweepResolvedAlerts: edits untracked resolved alerts in place, keeps active ones, never deletes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "needsyou-sweep-"));
  try {
    const itemsFile = join(dir, "items.json");
    const stateFile = join(dir, "needs-you-state.json");
    let deleteCalls = 0;
    const msgs = new Map<string, BoardMsg>();
    const makeMsg = (id: string, content: string): BoardMsg => {
      const m: BoardMsg = {
        id,
        content,
        author: { id: "bot" },
        edit: async (o) => {
          m.content = o.content;
        },
        delete: async () => {
          deleteCalls++;
        },
      };
      msgs.set(id, m);
      return m;
    };

    const activeMsg = makeMsg("m-active", "🔔 Needs you: Active card · 0m\n👉 1. Do X.\n🔗 [Open](<https://discord.com/channels/1/2/10>)");
    const doneMsg = makeMsg("m-done", "🔔 Needs you: Finished card · 0m\n👉 1. Do Y.\n🔗 [Open](<https://discord.com/channels/1/2/11>)");
    writeFileSync(itemsFile, JSON.stringify({
      items: [
        { id: "c-active", t: "Active card", s: "waiting", q: "https://discord.com/channels/1/2/10", action: "Do X." },
        { id: "c-done", t: "Finished card", s: "done", q: "https://discord.com/channels/1/2/11" },
      ],
    }));
    const ch: BoardChannel = {
      send: async (o) => makeMsg(`sent-${msgs.size + 1}`, o.content),
      messages: {
        fetch: (async (arg: { limit: number } | string) => {
          if (typeof arg === "string") {
            const found = msgs.get(arg);
            if (!found) throw Object.assign(new Error("Unknown Message"), { code: 10008 });
            return found;
          }
          return msgs;
        }) as BoardChannel["messages"]["fetch"],
      },
    };

    const board = new NeedsYouBoard({
      getChannel: async () => ch,
      botId: () => "bot",
      itemsFile,
      stateFile,
      dash: "https://dash.test",
      log: () => {},
      alertsOnly: true,
    });

    const res = await board.sweepResolvedAlerts(true, 50);
    expect(res.stale).toBe(1);
    expect(res.edited).toBe(1);
    expect(activeMsg.content.startsWith("🔔 Needs you:")).toBe(true);
    expect(doneMsg.content).toBe("✅ Resolved: Finished card · 0m\n🔗 [Open](<https://discord.com/channels/1/2/11>)");
    expect(deleteCalls).toBe(0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
