import { describe, expect, test, vi } from "bun:test";
import {
  CHANNEL_GUIDE_HEAD,
  ChannelGuideBoard,
  isChannelGuide,
  renderChannelGuide,
  type ChannelGuideMessage,
  type ChannelGuideTarget,
} from "../../src/board/channelguide.ts";
import { RULE, SUB } from "../../src/board/masterqueue-render.ts";
import { fmDeleteBlocked } from "../../src/channels/fmguard.ts";

const CORE_IDS = ["1001", "1002", "1003", "1004"] as const;
const BOT_ID = "9999";
const USER_ID = "7777";

interface FakeChannelState {
  messages: ChannelGuideMessage[];
  deletedIds: string[];
  deleteBlockedDuringCall: boolean[];
  sendCount: number;
}

function makeFakeChannel(channelId: string, fmId = "1002"): { target: ChannelGuideTarget; state: FakeChannelState } {
  const state: FakeChannelState = {
    messages: [],
    deletedIds: [],
    deleteBlockedDuringCall: [],
    sendCount: 0,
  };
  let nextId = 1;

  const makeMsg = (id: string, authorId: string, content: string): ChannelGuideMessage => ({
    id,
    content,
    author: { id: authorId },
    delete: async () => {
      const blocked = fmDeleteBlocked("DELETE", `/channels/${channelId}/messages/${id}`, fmId);
      state.deleteBlockedDuringCall.push(blocked);
      if (blocked) throw new Error("fm-guard: FIRSTMATE delete blocked");
      state.deletedIds.push(id);
      state.messages = state.messages.filter((m) => m.id !== id);
    },
  });
  const target: ChannelGuideTarget = {
    id: channelId,
    send: async (payload) => {
      state.sendCount++;
      const msg = makeMsg(`${90100 + nextId++}`, BOT_ID, payload.content);
      // Discord fetch returns newest first
      state.messages.unshift(msg);
      return msg;
    },
    messages: {
      fetch: async ({ limit }) => state.messages.slice(0, limit),
    },
  };

  return { target, state };
}

function pushUserMsg(state: FakeChannelState, id: string, content: string, authorId = USER_ID): void {
  state.messages.unshift({
    id,
    content,
    author: { id: authorId },
    delete: async () => {
      state.deletedIds.push(id);
      state.messages = state.messages.filter((m) => m.id !== id);
    },
  });
}

describe("renderChannelGuide & isChannelGuide", () => {
  test("renders block with Master Queue bookends and blank-line spaced clickable links in exact order", () => {
    const out = renderChannelGuide(CORE_IDS);
    expect(out).toBe([
      RULE,
      CHANNEL_GUIDE_HEAD,
      SUB,
      "<#1001>",
      "",
      "<#1002>",
      "",
      "<#1003>",
      "",
      "<#1004>",
      RULE,
    ].join("\n"));
    expect(isChannelGuide(out)).toBe(true);
  });

  test("isChannelGuide matches both legacy tight and new blank-line spaced formats", () => {
    const legacy = [RULE, CHANNEL_GUIDE_HEAD, SUB, "<#1001>", "<#1002>", RULE].join("\n");
    const spaced = renderChannelGuide(["1001", "1002"]);
    expect(isChannelGuide(legacy)).toBe(true);
    expect(isChannelGuide(spaced)).toBe(true);
  });

  test("omits blank IDs and returns empty string when none resolved", () => {
    expect(renderChannelGuide(["", "  "])).toBe("");
    expect(renderChannelGuide(["1001", "", "1003"])).toBe([
      RULE,
      CHANNEL_GUIDE_HEAD,
      SUB,
      "<#1001>",
      "",
      "<#1003>",
      RULE,
    ].join("\n"));
  });

  test("isChannelGuide does not match ordinary messages", () => {
    expect(isChannelGuide("hello world")).toBe(false);
    expect(isChannelGuide("📋 **Master Queue**")).toBe(false);
    expect(isChannelGuide(`Updated the ${CHANNEL_GUIDE_HEAD} footer in all 4 channels.`)).toBe(false);
  });
});

describe("ChannelGuideBoard", () => {
  test("posts guide when missing, skips when already at bottom, and repositions when a new message arrives", async () => {
    const channels = new Map<string, ReturnType<typeof makeFakeChannel>>();
    for (const id of CORE_IDS) channels.set(id, makeFakeChannel(id));

    const board = new ChannelGuideBoard({
      getChannelIds: () => [...CORE_IDS],
      getChannel: async (id) => channels.get(id)?.target ?? null,
      botId: () => BOT_ID,
      debounceMs: 10,
      maxWaitMs: 30,
    });

    const fm = channels.get("1002")!;
    pushUserMsg(fm.state, "80001", "Owner message 1");

    // 1. Initial sync posts guide at bottom
    expect(await board.syncChannel("1002")).toBe("posted");
    expect(fm.state.sendCount).toBe(1);
    expect(fm.state.messages[0]!.content).toBe(renderChannelGuide(CORE_IDS));
    expect(fm.state.deletedIds).toEqual([]);

    // 2. Second sync is unchanged (no duplicate post)
    expect(await board.syncChannel("1002")).toBe("unchanged");
    expect(fm.state.sendCount).toBe(1);

    // 3. New user message arrives below guide -> reposition deletes ONLY old guide, never user message
    pushUserMsg(fm.state, "80002", "Owner message 2");
    expect(await board.syncChannel("1002")).toBe("posted");
    expect(fm.state.sendCount).toBe(2);
    expect(fm.state.messages[0]!.content).toBe(renderChannelGuide(CORE_IDS));
    expect(fm.state.deletedIds).toEqual(["90101"]);
    expect(fm.state.messages.some((m) => m.id === "80001")).toBe(true);
    expect(fm.state.messages.some((m) => m.id === "80002")).toBe(true);

    // 4. Verify fm-no-deletes-all guard exempted the guide replacement via boardDelete()
    expect(fm.state.deleteBlockedDuringCall).toEqual([false]);
    // Outside boardDelete(), deleting a FIRSTMATE message is still blocked
    expect(fmDeleteBlocked("DELETE", "/channels/1002/messages/80001", "1002")).toBe(true);

    // 5. A normal bot reply mentioning Channel Guide mid-body is never deleted
    pushUserMsg(fm.state, "80003", `Shipped ${CHANNEL_GUIDE_HEAD} to all channels.`, BOT_ID);
    expect(await board.syncChannel("1002")).toBe("posted");
    expect(fm.state.messages.some((m) => m.id === "80003")).toBe(true);
    expect(fm.state.deletedIds).not.toContain("80003");
    board.stop();
  });

  test("cleans older duplicate guides without reposting when newest is already current", async () => {
    const fm = makeFakeChannel("1002");
    const text = renderChannelGuide(CORE_IDS);
    pushUserMsg(fm.state, "old-guide", text, BOT_ID);
    pushUserMsg(fm.state, "u1", "hi", USER_ID);
    pushUserMsg(fm.state, "new-guide", text, BOT_ID);

    const board = new ChannelGuideBoard({
      getChannelIds: () => [...CORE_IDS],
      getChannel: async () => fm.target,
      botId: () => BOT_ID,
    });

    expect(await board.syncChannel("1002")).toBe("cleaned");
    expect(fm.state.sendCount).toBe(0);
    expect(fm.state.deletedIds).toEqual(["old-guide"]);
    expect(fm.state.messages.map((m) => m.id)).toEqual(["new-guide", "u1"]);
    board.stop();
  });

  test("onMessage ignores non-core channels and own Channel Guide posts, and debounces bursts", async () => {
    vi.useFakeTimers();
    try {
      const ch = makeFakeChannel("1001");
      const board = new ChannelGuideBoard({
        getChannelIds: () => [...CORE_IDS],
        getChannel: async (id) => (id === "1001" ? ch.target : null),
        botId: () => BOT_ID,
        debounceMs: 25,
        maxWaitMs: 80,
      });

      // Non-core channel ignored
      board.onMessage({ channelId: "9999", author: { id: USER_ID }, content: "hi" });
      // Own guide message ignored
      board.onMessage({ channelId: "1001", author: { id: BOT_ID }, content: renderChannelGuide(CORE_IDS) });
      vi.advanceTimersByTime(50);
      await Promise.resolve();
      expect(ch.state.sendCount).toBe(0);

      // Burst of 3 messages -> single debounced repost
      pushUserMsg(ch.state, "u1", "msg 1");
      board.onMessage({ channelId: "1001", author: { id: USER_ID }, content: "msg 1" });
      pushUserMsg(ch.state, "u2", "msg 2");
      board.onMessage({ channelId: "1001", author: { id: USER_ID }, content: "msg 2" });
      pushUserMsg(ch.state, "u3", "msg 3");
      board.onMessage({ channelId: "1001", author: { id: USER_ID }, content: "msg 3" });

      vi.advanceTimersByTime(30);
      // Flush the async chain
      for (let i = 0; i < 6; i++) await Promise.resolve();
      expect(ch.state.sendCount).toBe(1);
      expect(ch.state.messages[0]!.content).toBe(renderChannelGuide(CORE_IDS));
      board.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  test("syncAll posts the Channel Guide to all 5 core channels", async () => {
    const channels = new Map<string, ReturnType<typeof makeFakeChannel>>();
    for (const id of CORE_IDS) channels.set(id, makeFakeChannel(id));

    const board = new ChannelGuideBoard({
      getChannelIds: () => [...CORE_IDS],
      getChannel: async (id) => channels.get(id)?.target ?? null,
      botId: () => BOT_ID,
    });

    const results = await board.syncAll();
    for (const id of CORE_IDS) {
      expect(results[id]).toBe("posted");
      expect(channels.get(id)!.state.messages[0]!.content).toBe(renderChannelGuide(CORE_IDS));
    }
    board.stop();
  });
});
