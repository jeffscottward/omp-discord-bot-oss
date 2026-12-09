import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Mirror, PROGRESS_EDIT_MS, renderProgress, type MirrorEntry } from "../../src/mirror/mirror.ts";
import { resourceFor } from "../../src/board/fileclaims.ts";
import { applyHook, parseHookEvent, type Feed } from "../../src/jobs/runfeed.ts";
import { isStatusCard, isWorkingCard, moveCard, StatusKeeper, type CardMsg } from "../../src/mirror/statuskeeper.ts";

const T0 = Date.parse("2026-12-03T20:00:00Z");

afterEach(() => setSystemTime());

describe("Boat telemetry -> runfeed + mirror live status card", () => {
  test("parseHookEvent accepts enriched Boat telemetry events and rejects malformed payloads", () => {
    const start = parseHookEvent({
      event: "SessionStart",
      card: "job-1",
      pane: "wB:p3QH",
      host: "boat",
      sandbox: "bx_abc123",
      model: "antigravity-cli/gemini-4-neon",
      thinking: "high",
      task: "Implement live status card",
    });
    expect(start).toMatchObject({
      event: "SessionStart",
      card: "job-1",
      pane: "wB:p3QH",
      host: "boat",
      sandbox: "bx_abc123",
      model: "antigravity-cli/gemini-4-neon",
      thinking: "high",
      task: "Implement live status card",
    });

    const pre = parseHookEvent({
      event: "PreToolUse",
      card: "job-1",
      pane: "wB:p3QH",
      tool: "bash",
      intent: "Run unit tests",
      call_id: "call_1",
    });
    expect(pre).toMatchObject({
      event: "PreToolUse",
      tool: "bash",
      intent: "Run unit tests",
      call_id: "call_1",
    });

    expect(parseHookEvent({ event: "ModelChange", card: "job-1", model: "anthropic/claude-opus-5-5" })).toMatchObject({
      event: "ModelChange",
      model: "anthropic/claude-opus-5-5",
    });
    expect(parseHookEvent({ event: "ThinkingChange", card: "job-1", thinking: "low (auto)" })).toMatchObject({
      event: "ThinkingChange",
      thinking: "low (auto)",
    });
    expect(
      parseHookEvent({
        event: "SubagentUpdate",
        card: "job-1",
        subagents: [{ name: "reviewer", model: "anthropic/claude-opus-5-5", done: false, lastTool: "read", running: true, calls: 3, lastWrite: T0 }],
      }),
    ).toMatchObject({ event: "SubagentUpdate" });
    expect(parseHookEvent({ event: "Note", card: "job-1", text: "Checking mirror loop" })).toMatchObject({
      event: "Note",
      text: "Checking mirror loop",
    });
    expect(parseHookEvent({ event: "Git", card: "job-1", label: "📝 Committed abc1234" })).toMatchObject({
      event: "Git",
      label: "📝 Committed abc1234",
    });
    expect(parseHookEvent({ event: "SubagentUpdate", card: "job-1", subagents: "bad" })).toHaveProperty("error");
    // B1: reject flag-like or traversal sandbox ids before they can reach BOAT_BIN
    expect(parseHookEvent({ event: "SessionStart", card: "job-1", sandbox: "--all" })).toHaveProperty("error");
    expect(parseHookEvent({ event: "SessionStart", card: "job-1", sandbox: "../bx_1" })).toHaveProperty("error");
  });

  test("applyHook tracks model, thinking, host, sandbox, lastTool, intent, and recent steps in runfeed", () => {
    let feed: Feed = { updated: 0, cards: {} };
    feed = applyHook(
      feed,
      {
        event: "SessionStart",
        card: "job-1",
        pane: "wB:p3QH",
        host: "boat",
        sandbox: "bx_abc123",
        model: "antigravity-cli/gemini-4-neon",
        thinking: "high",
      },
      T0,
    );
    expect(feed.cards["job-1"]).toMatchObject({
      host: "boat",
      sandbox: "bx_abc123",
      pane: "wB:p3QH",
      model: "antigravity-cli/gemini-4-neon",
      thinking: "high",
      tools: 0,
    });

    feed = applyHook(feed, { event: "PreToolUse", card: "job-1", tool: "edit", intent: "Update mirror.ts", call_id: "c1" }, T0 + 2_000);
    expect(feed.cards["job-1"]).toMatchObject({
      tool: "edit",
      lastTool: "edit",
      intent: "Update mirror.ts",
      lastToolDone: false,
      tools: 1,
    });
    expect(feed.cards["job-1"]!.recentSteps?.length).toBe(1);

    feed = applyHook(feed, { event: "PostToolUse", card: "job-1", call_id: "c1", files_written: ["src/mirror.ts"] }, T0 + 3_000);
    expect(feed.cards["job-1"]).toMatchObject({
      tool: null,
      lastTool: "edit",
      lastToolDone: true,
      files: ["src/mirror.ts"],
    });
  });

  test("Mirror.ingestHook renders Boat pinned status card with 6-10s throttle, dedup, subagents, and StatusKeeper bottom pin", async () => {
    expect(PROGRESS_EDIT_MS).toBeGreaterThanOrEqual(6_000);
    expect(PROGRESS_EDIT_MS).toBeLessThanOrEqual(10_000);

    const dir = mkdtempSync(join(tmpdir(), "boat-live-"));
    const m = new Mirror(null, join(dir, "agents.json"));
    const e: MirrorEntry = {
      machine: "rig",
      paneId: "wB:p3QH",
      tabId: "wB:t99",
      workspace: "wB",
      tab: "job-live-status",
      name: "rig-job-live-status",
      channelId: "C_BOAT",
      archived: false,
      sessionFile: null,
      boat: true,
      boatModel: "antigravity-cli/gemini-4-neon",
    };
    m.entries = [e];

    const calls: { kind: "send" | "edit"; text: string; msgId?: string }[] = [];
    const post = async () => {};
    const status = async (_c: string, text: string, msgId?: string) => {
      calls.push({ kind: msgId ? "edit" : "send", text, msgId });
      return msgId ?? "M_BOAT_1";
    };

    setSystemTime(new Date(T0));
    expect(
      m.ingestHook(
        {
          event: "SessionStart",
          card: "job-live-status",
          pane: "wB:p3QH",
          host: "boat",
          sandbox: "bx_abc123",
          model: "antigravity-cli/gemini-4-neon",
          thinking: "high",
          task: "Add Boat live status card",
        },
        T0,
      ),
    ).toBe(true);
    expect(e.sandboxId).toBe("bx_abc123");

    await m.tail(post, status);
    expect(calls.length).toBe(1);
    expect(calls[0]!.kind).toBe("send");
    expect(isStatusCard(calls[0]!.text)).toBe(true);
    expect(isWorkingCard(calls[0]!.text)).toBe(true);
    expect(calls[0]!.text).toContain("⛵ Machine: boat");
    expect(calls[0]!.text).toContain("🤖 Model: `antigravity-cli/gemini-4-neon`");
    expect(calls[0]!.text).toContain("🧠 Reasoning: high");
    expect(calls[0]!.text).toContain("📝 **Task:** Add Boat live status card");

    // PreToolUse within throttle window does NOT immediately edit
    setSystemTime(new Date(T0 + 2_000));
    m.ingestHook({ event: "PreToolUse", pane: "wB:p3QH", tool: "bash", intent: "Run tests", call_id: "c1" }, T0 + 2_000);
    await m.tail(post, status);
    expect(calls.length).toBe(1);

    // SubagentUpdate + PostToolUse still inside throttle window
    setSystemTime(new Date(T0 + 4_000));
    m.ingestHook(
      {
        event: "SubagentUpdate",
        pane: "wB:p3QH",
        subagents: [{ name: "goldfish", model: "anthropic/claude-opus-5-5", done: false, lastTool: "read", running: true, calls: 2, lastWrite: T0 + 4_000 }],
      },
      T0 + 4_000,
    );
    m.ingestHook({ event: "PostToolUse", pane: "wB:p3QH", call_id: "c1", files_written: ["src/mirror.ts"] }, T0 + 4_000);
    await m.tail(post, status);
    expect(calls.length).toBe(1);

    // Once throttle window passes, ONE coalesced edit goes out with latest tool + subagents
    setSystemTime(new Date(T0 + PROGRESS_EDIT_MS + 500));
    await m.tail(post, status);
    expect(calls.length).toBe(2);
    expect(calls[1]!.kind).toBe("edit");
    expect(calls[1]!.text).toContain("🛠️ **Last tool:** `bash`: Run tests · done");
    expect(calls[1]!.text).toContain("🤝 **Subagents:** 1 running · 0 finished");
    expect(calls[1]!.text).toContain("goldfish");

    // Unchanged payload skips edit even after another throttle window
    setSystemTime(new Date(T0 + PROGRESS_EDIT_MS * 3));
    await m.tail(post, status);
    expect(calls.length).toBe(2);

    // Stop event flushes urgently and removes working state
    setSystemTime(new Date(T0 + PROGRESS_EDIT_MS * 3 + 1_000));
    m.ingestHook({ event: "Stop", pane: "wB:p3QH", reason: "done" }, T0 + PROGRESS_EDIT_MS * 3 + 1_000);
    await m.tail(post, status);
    expect(calls.length).toBe(3);
    expect(isWorkingCard(calls[2]!.text)).toBe(false);
    expect(calls[2]!.text).toContain("✅ **job-live-status** · turn finished");

    // StatusKeeper moveCard keeps the Boat status card pinned at the bottom after another message lands
    const deleted: string[] = [];
    const sent: object[] = [];
    const makeMsg = (id: string, content: string, author = "bot"): CardMsg => ({
      id,
      content,
      author: { id: author },
      components: [],
      delete: async () => void deleted.push(id),
    });
    const cardText = renderProgress("job-live-status", { startTs: T0, lastTs: T0 + 1000, count: 1, steps: [], state: "working" }, "boat");
    const msgs = new Map<string, CardMsg>([
      ["202", makeMsg("202", "⛵ **Boat worker update**", "bot")],
      ["201", makeMsg("201", cardText, "bot")],
    ]);
    const ch = { messages: { fetch: async () => msgs }, send: async (o: object) => (sent.push(o), { id: "203" }) } as never;
    const movedId = await moveCard(ch, "bot", "201", (x) => x as CardMsg, { flags: 4096 });
    expect(movedId).toBe("203");
    expect(deleted).toEqual(["201"]);
    expect(sent.length).toBe(1);
    const keeper = new StatusKeeper({ move: async () => {}, log: () => {} });
    keeper.stop();
  });

  test("Mirror buffers early Boat hooks that arrive before mirror.sync discovers the pane", async () => {
    const dir = mkdtempSync(join(tmpdir(), "boat-buf-"));
    const m = new Mirror(null, join(dir, "agents.json"));
    setSystemTime(new Date(T0));
    // Hook arrives before entry exists
    expect(
      m.ingestHook(
        {
          event: "SessionStart",
          card: "early-card",
          pane: "wB:pEARLY",
          host: "boat",
          sandbox: "bx_early",
          model: "antigravity-cli/gemini-4-neon",
          task: "Early start",
        },
        T0,
      ),
    ).toBe(true);
    expect(m.ingestHook({ event: "PreToolUse", pane: "wB:pEARLY", tool: "read", intent: "Inspect repo", call_id: "c1" }, T0 + 1000)).toBe(true);

    // Now the pane entry is registered and buffered hooks replay onto it
    const e: MirrorEntry = {
      machine: "rig",
      paneId: "wB:pEARLY",
      tabId: "wB:tE",
      workspace: "wB",
      tab: "early-card",
      name: "rig-early-card",
      channelId: "C_EARLY",
      archived: false,
      sessionFile: null,
      boat: true,
    };
    m.entries = [e];
    m.replayBufferedHooks(e);

    const sent: string[] = [];
    await m.tail(
      async () => {},
      async (_c, text, id) => {
        sent.push(text);
        return id ?? "M_E1";
      },
    );
    expect(sent.length).toBe(1);
    expect(sent[0]).toContain("⛵ Machine: boat");
    expect(sent[0]).toContain("🛠️ **Last tool:** `read`: Inspect repo · running");
    expect(e.sandboxId).toBe("bx_early");
  });
  test("ignores late out-of-order telemetry after Stop for the same sandbox and maps Boat VM paths in fileclaims", () => {
    let feed: Feed = { updated: 0, cards: {} };
    feed = applyHook(feed, { event: "SessionStart", card: "c-boat", host: "boat", sandbox: "bx_1" }, T0);
    feed = applyHook(feed, { event: "Stop", card: "c-boat", host: "boat", sandbox: "bx_1", reason: "stopped" }, T0 + 1000);
    const afterLate = applyHook(feed, { event: "PreToolUse", card: "c-boat", host: "boat", sandbox: "bx_1", tool: "bash" }, T0 + 1500);
    expect(afterLate.cards["c-boat"]!.event).toBe("Stop");
    expect(afterLate.cards["c-boat"]!.tool).toBeNull();

    expect(resourceFor("/home/user/work/omp-discord-bot/src/mirror.ts", "/home/riguser", () => null)).toBe(
      "file:omp-discord-bot:src/mirror.ts",
    );
  });

  test("B4 & NB4: failed status edit retries on next tick without poisoning dedup cache, and suffix-matched buffered hooks replay", async () => {
    const dir = mkdtempSync(join(tmpdir(), "boat-retry-"));
    const m = new Mirror(null, join(dir, "agents.json"));
    setSystemTime(new Date(T0));
    // NB4: card-only early hook buffered before entry exists, then replayed onto <stack>-<card> name
    m.ingestHook({ event: "SessionStart", card: "My-Card", host: "boat", sandbox: "bx_r1", model: "antigravity-cli/gemini-4-neon", task: "Retry test" }, T0);
    const e: MirrorEntry = {
      machine: "rig",
      paneId: "wB:pR1",
      tabId: "wB:tR1",
      workspace: "wB",
      tab: "other-tab",
      name: "rig-meta-my-card",
      channelId: "C_R1",
      archived: false,
      sessionFile: null,
      boat: true,
    };
    m.entries = [e];
    m.replayBufferedHooks(e);
    expect(e.sandboxId).toBe("bx_r1");

    // B4: initial send succeeds, urgent Stop edit fails once with 500, backs off by PROGRESS_EDIT_MS, then retries and succeeds
    let attempts = 0;
    const sent: string[] = [];
    const status = async (_c: string, text: string, id?: string) => {
      attempts++;
      if (attempts === 2) throw new Error("Discord 500 transient");
      sent.push(text);
      return id ?? "M_R1";
    };
    await m.tail(async () => {}, status);
    expect(sent.length).toBe(1);

    setSystemTime(new Date(T0 + 2_000));
    m.ingestHook({ event: "Stop", pane: "wB:pR1", sandbox: "bx_r1", reason: "done" }, T0 + 2_000);
    await m.tail(async () => {}, status); // attempt 2 fails
    expect(sent.length).toBe(1);
    expect(attempts).toBe(2);

    // 1 second later: must NOT hammer Discord immediately (backed off by PROGRESS_EDIT_MS)
    setSystemTime(new Date(T0 + 3_000));
    await m.tail(async () => {}, status);
    expect(attempts).toBe(2);
    expect(sent.length).toBe(1);

    // Once backoff elapses, attempt 3 retries and succeeds without poisoning dedup cache
    setSystemTime(new Date(T0 + 2_000 + PROGRESS_EDIT_MS));
    await m.tail(async () => {}, status);
    expect(attempts).toBe(3);
    expect(sent.length).toBe(2);
    expect(sent[1]).toContain("✅ **other-tab** · turn finished");
  });

  test("P1 review guard: Mirror.ingestHook ignores rig entries with local sessionFile and spoofed host:boat hooks", () => {
    const dir = mkdtempSync(join(tmpdir(), "rig-guard-"));
    const m = new Mirror(null, join(dir, "agents.json"));
    const rigEntry: MirrorEntry = {
      machine: "rig",
      paneId: "wB:pRIG1",
      tabId: "wB:tRIG1",
      workspace: "wB",
      tab: "rig-card",
      name: "rig-rig-card",
      channelId: "C_RIG1",
      archived: false,
      sessionFile: "/tmp/rig-session.jsonl",
    };
    m.entries = [rigEntry];

    // Normal rig fm-runfeed.ts hooks must never touch rigEntry progress or double-count steps
    expect(m.ingestHook({ event: "SessionStart", card: "rig-card", pane: "wB:pRIG1" }, T0)).toBe(false);
    expect(m.ingestHook({ event: "PreToolUse", card: "rig-card", pane: "wB:pRIG1", tool: "bash" }, T0 + 1000)).toBe(false);
    expect(m.ingestHook({ event: "Stop", card: "rig-card", pane: "wB:pRIG1" }, T0 + 2000)).toBe(false);

    // Spoofed host:boat hook from a bwrap rig sandbox must never flip rigEntry.boat or set sandboxId
    expect(m.ingestHook({ event: "SessionStart", card: "rig-card", pane: "wB:pRIG1", host: "boat", sandbox: "bx_spoof" }, T0 + 3000)).toBe(false);
    expect(rigEntry.boat).toBeUndefined();
    expect(rigEntry.sandboxId).toBeUndefined();
    expect(rigEntry.progress).toBeUndefined();

    // Unmirrored regular rig hook (no host:boat, no sandbox) must not be buffered
    expect(m.ingestHook({ event: "PreToolUse", card: "other-rig", pane: "wB:pRIG2", tool: "read" }, T0 + 4000)).toBe(false);
  });

  test("P2 review guard: persistently failing initial status write backs off and stops retrying archived entries", async () => {
    const dir = mkdtempSync(join(tmpdir(), "flush-backoff-"));
    const m = new Mirror(null, join(dir, "agents.json"));
    const e: MirrorEntry = {
      machine: "rig",
      paneId: "wB:pDEL",
      tabId: "wB:tDEL",
      workspace: "wB",
      tab: "deleted-ch",
      name: "rig-deleted-ch",
      channelId: "C_DELETED",
      archived: true,
      sessionFile: null,
      boat: true,
      progress: { startTs: T0, lastTs: T0, count: 1, steps: [], state: "stopped", reason: "done" },
    };
    m.entries = [e];
    // Queue a failed initial send (status returns undefined for a deleted channel)
    m.markStopped("C_DELETED", "done", T0);
    // Force pending via direct hook on unarchived then archive
    e.archived = false;
    m.ingestHook({ event: "SessionStart", pane: "wB:pDEL", host: "boat", sandbox: "bx_del", task: "Deleted channel" }, T0);
    e.archived = true;

    let calls = 0;
    const alwaysUndefined = async () => {
      calls++;
      return undefined;
    };

    // Attempt 1 (initial urgent send) fails
    setSystemTime(new Date(T0));
    await m.tail(async () => {}, alwaysUndefined);
    expect(calls).toBe(1);

    // 1s later: backed off (must not spam every 1s)
    setSystemTime(new Date(T0 + 1_000));
    await m.tail(async () => {}, alwaysUndefined);
    expect(calls).toBe(1);

    // After PROGRESS_EDIT_MS: attempt 2 fails
    setSystemTime(new Date(T0 + PROGRESS_EDIT_MS));
    await m.tail(async () => {}, alwaysUndefined);
    expect(calls).toBe(2);

    // Backoff doubled (2 * PROGRESS_EDIT_MS): 1 * PROGRESS_EDIT_MS is too soon
    setSystemTime(new Date(T0 + PROGRESS_EDIT_MS * 2));
    await m.tail(async () => {}, alwaysUndefined);
    expect(calls).toBe(2);

    // After 2 * PROGRESS_EDIT_MS: attempt 3 fails and drops retries because entry is archived
    setSystemTime(new Date(T0 + PROGRESS_EDIT_MS * 3));
    await m.tail(async () => {}, alwaysUndefined);
    expect(calls).toBe(3);

    // Even much later, no more retries for archived broken channel
    setSystemTime(new Date(T0 + PROGRESS_EDIT_MS * 50));
    await m.tail(async () => {}, alwaysUndefined);
    expect(calls).toBe(3);
  });
});
