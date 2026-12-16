import { describe, expect, test } from "bun:test";
import {
  formatMovedMessageParts,
  forwardMasterQueueMessage,
  resolveForwardSourceChannelIds,
  shouldForwardMasterQueueMessage,
  type ForwardAttachment,
  type ForwardSourceMessage,
  type ForwardTargetMessage,
  type MasterQueueForwardConfig,
  type MasterQueueForwardDeps,
} from "../../src/board/master-queue-forward.ts";
import { canRouteFirstmateMessage } from "../../src/router/router.ts";

const CFG = {
  masterQueueChannelId: "mq-chan-1",
  firstmateChannelId: "fm-chan-1",
  ownerId: "owner-1",
} satisfies MasterQueueForwardConfig;

function makeSource(overrides: Partial<ForwardSourceMessage> = {}): {
  msg: ForwardSourceMessage;
  calls: { deleted: number; replies: string[]; order: string[] };
} {
  const calls = { deleted: 0, replies: [] as string[], order: [] as string[] };
  const msg: ForwardSourceMessage = {
    id: "src-msg-1",
    channelId: CFG.masterQueueChannelId,
    content: "check the build status",
    author: { id: CFG.ownerId, bot: false },
    webhookId: null,
    attachments: [],
    delete: async () => {
      calls.deleted++;
      calls.order.push("delete");
    },
    reply: async (p) => {
      calls.replies.push(p.content);
      calls.order.push("src-reply");
    },
    ...overrides,
  };
  return { msg, calls };
}

function makeDeps(
  order: string[],
  overrides: Partial<MasterQueueForwardDeps> = {},
): {
  deps: MasterQueueForwardDeps;
  sent: Array<{ content: string; files?: { attachment: string; name: string }[] }>;
  movedReplies: string[];
  routed: Array<{ movedMsg: ForwardTargetMessage; input: Parameters<MasterQueueForwardDeps["routeToFirstmate"]>[1] }>;
  ibkrCalls: string[];
  logs: string[];
} {
  const sent: Array<{ content: string; files?: { attachment: string; name: string }[] }> = [];
  const movedReplies: string[] = [];
  const routed: Array<{ movedMsg: ForwardTargetMessage; input: Parameters<MasterQueueForwardDeps["routeToFirstmate"]>[1] }> = [];
  const ibkrCalls: string[] = [];
  const logs: string[] = [];

  const deps: MasterQueueForwardDeps = {
    getFirstmateChannel: async () => ({
      send: async (payload) => {
        order.push("fm-send");
        sent.push(payload);
        const repostedAttachments: ForwardAttachment[] = (payload.files ?? []).map((f, idx) => ({
          name: f.name,
          url: `https://cdn.discord.test/reposted-${idx}/${f.name}`,
          contentType: f.name.endsWith(".ogg") ? "audio/ogg" : "image/png",
        }));
        return {
          id: `fm-msg-${sent.length}`,
          channelId: CFG.firstmateChannelId,
          url: `https://discord.com/channels/g/${CFG.firstmateChannelId}/fm-msg-${sent.length}`,
          attachments: repostedAttachments,
          reply: async (p) => {
            movedReplies.push(p.content);
            order.push("fm-reply");
          },
        };
      },
    }),
    isVoice: (a) => Boolean(a.contentType?.startsWith("audio/") || a.name.endsWith(".ogg")),
    transcribe: async () => "transcribed voice note",
    isIbkrInstruction: (t) => t.toLowerCase().includes("ibkr"),
    onIbkrYield: (t) => {
      ibkrCalls.push(t);
      order.push("ibkr-yield");
    },
    resolveTagReply: () => undefined,
    routeToFirstmate: async (movedMsg, input) => {
      order.push("route");
      routed.push({ movedMsg, input });
    },
    log: (m) => logs.push(m),
    ...overrides,
  };

  return { deps, sent, movedReplies, routed, ibkrCalls, logs };
}

describe("shouldForwardMasterQueueMessage", () => {
  test("matches genuine owner message in dedicated masterQueueChannelId", () => {
    expect(
      shouldForwardMasterQueueMessage(
        { channelId: CFG.masterQueueChannelId, author: { id: CFG.ownerId, bot: false }, webhookId: null },
        CFG,
      ),
    ).toBe(true);
  });

  test("ignores bot messages, non-owner messages, webhooks, and other channels", () => {
    expect(
      shouldForwardMasterQueueMessage(
        { channelId: CFG.masterQueueChannelId, author: { id: CFG.ownerId, bot: true }, webhookId: null },
        CFG,
      ),
    ).toBe(false);
    expect(
      shouldForwardMasterQueueMessage(
        { channelId: CFG.masterQueueChannelId, author: { id: "other-user", bot: false }, webhookId: null },
        CFG,
      ),
    ).toBe(false);
    expect(
      shouldForwardMasterQueueMessage(
        { channelId: CFG.masterQueueChannelId, author: { id: CFG.ownerId, bot: false }, webhookId: "wh-1" },
        CFG,
      ),
    ).toBe(false);
    expect(
      shouldForwardMasterQueueMessage(
        { channelId: CFG.firstmateChannelId, author: { id: CFG.ownerId, bot: false }, webhookId: null },
        CFG,
      ),
    ).toBe(false);
  });

  test("guards against same-channel loop or empty channel ids", () => {
    expect(
      shouldForwardMasterQueueMessage(
        { channelId: "fm-chan-1", author: { id: CFG.ownerId, bot: false }, webhookId: null },
        { masterQueueChannelId: "fm-chan-1", firstmateChannelId: "fm-chan-1", ownerId: CFG.ownerId },
      ),
    ).toBe(false);
    expect(
      shouldForwardMasterQueueMessage(
        { channelId: "", author: { id: CFG.ownerId, bot: false }, webhookId: null },
        { masterQueueChannelId: "", firstmateChannelId: "fm-chan-1", ownerId: CFG.ownerId },
      ),
    ).toBe(false);
  });
});

describe("forwardMasterQueueMessage", () => {
  test("moves owner text message to FIRSTMATE, deletes original after repost, and routes normally", async () => {
    const { msg, calls } = makeSource({ content: "deploy the dashboard fix" });
    const { deps, sent, routed } = makeDeps(calls.order);

    const res = await forwardMasterQueueMessage(msg, CFG, deps);

    expect(res).toEqual({
      handled: true,
      movedMessageId: "fm-msg-1",
      deletedOriginal: true,
      routed: "firstmate",
    });
    expect(sent).toHaveLength(1);
    expect(sent[0]!.content).toBe(`↪️ Moved from <#${CFG.masterQueueChannelId}>:\ndeploy the dashboard fix`);
    expect(calls.deleted).toBe(1);
    expect(calls.order).toEqual(["fm-send", "delete", "route"]);
    expect(routed).toHaveLength(1);
    expect(routed[0]!.movedMsg.channelId).toBe(CFG.firstmateChannelId);
    expect(routed[0]!.input).toEqual({
      authorId: CFG.ownerId,
      text: "deploy the dashboard fix",
      attachments: [],
      fromMasterQueue: true,
      live: true,
    });
  });

  test("preserves non-voice attachments and passes reposted URLs to FIRSTMATE router", async () => {
    const { msg, calls } = makeSource({
      content: "look at this screenshot",
      attachments: [{ name: "shot.png", url: "https://cdn.discord.test/orig/shot.png", contentType: "image/png" }],
    });
    const { deps, sent, routed } = makeDeps(calls.order);

    const res = await forwardMasterQueueMessage(msg, CFG, deps);

    expect(res.handled).toBe(true);
    expect(res.deletedOriginal).toBe(true);
    expect(sent[0]!.files).toEqual([{ attachment: "https://cdn.discord.test/orig/shot.png", name: "shot.png" }]);
    expect(routed[0]!.input.attachments).toEqual([
      { name: "shot.png", url: "https://cdn.discord.test/reposted-0/shot.png" },
    ]);
  });

  test("transcribes voice note attachment, reposts to FIRSTMATE, and routes transcript", async () => {
    const { msg, calls } = makeSource({
      content: "",
      attachments: [{ name: "voice-message.ogg", url: "https://cdn.discord.test/orig/voice-message.ogg", contentType: "audio/ogg" }],
    });
    const { deps, sent, routed } = makeDeps(calls.order, {
      transcribe: async () => "please check the nightly build",
    });

    const res = await forwardMasterQueueMessage(msg, CFG, deps);

    expect(res.routed).toBe("firstmate");
    expect(sent[0]!.content).toContain("🎙️ please check the nightly build");
    expect(sent[0]!.files).toEqual([
      { attachment: "https://cdn.discord.test/orig/voice-message.ogg", name: "voice-message.ogg" },
    ]);
    expect(routed[0]!.input.text).toBe("please check the nightly build");
    expect(routed[0]!.input.attachments).toEqual([]);
  });

  test("handles voice transcription failure without losing the attachment", async () => {
    const { msg, calls } = makeSource({
      content: "",
      attachments: [{ name: "voice-message.ogg", url: "https://cdn.discord.test/orig/voice-message.ogg", contentType: "audio/ogg" }],
    });
    const { deps, movedReplies, routed } = makeDeps(calls.order, {
      transcribe: async () => {
        throw new Error("whisper down");
      },
    });

    const res = await forwardMasterQueueMessage(msg, CFG, deps);

    expect(res.deletedOriginal).toBe(true);
    expect(res.routed).toBe("none");
    expect(routed).toHaveLength(0);
    expect(movedReplies[0]).toContain("couldn't transcribe");
  });

  test("does NOT delete original message when repost fails and surfaces error", async () => {
    const { msg, calls } = makeSource({ content: "important note" });
    const { deps, routed } = makeDeps(calls.order, {
      getFirstmateChannel: async () => ({
        send: async () => {
          throw new Error("Missing Permissions");
        },
      }),
    });

    const res = await forwardMasterQueueMessage(msg, CFG, deps);

    expect(res.handled).toBe(true);
    expect(res.deletedOriginal).toBe(false);
    expect(res.routed).toBe("none");
    expect(res.error).toBe("Missing Permissions");
    expect(calls.deleted).toBe(0);
    expect(calls.replies[0]).toContain("Could not move your message to FIRSTMATE");
    expect(routed).toHaveLength(0);
  });

  test("triggers ibkrYield and handles tagAsk replies in FIRSTMATE", async () => {
    const { msg, calls } = makeSource({ content: "show tag ibkr" });
    const { deps, ibkrCalls, movedReplies, routed } = makeDeps(calls.order, {
      resolveTagReply: () => "🏷️ 2 cards tagged ibkr",
    });

    const res = await forwardMasterQueueMessage(msg, CFG, deps);

    expect(res.routed).toBe("tag");
    expect(ibkrCalls).toEqual(["show tag ibkr"]);
    expect(movedReplies).toEqual(["🏷️ 2 cards tagged ibkr"]);
    expect(routed).toHaveLength(0);
  });

  test("splits long text cleanly while passing full text to router", async () => {
    const longText = "a".repeat(2500);
    const parts = formatMovedMessageParts(CFG.masterQueueChannelId, longText, false);
    expect(parts.length).toBe(2);
    expect(parts[0]!.length).toBeLessThanOrEqual(1990);

    const { msg, calls } = makeSource({ content: longText });
    const { deps, sent, routed } = makeDeps(calls.order);
    await forwardMasterQueueMessage(msg, CFG, deps);

    expect(sent).toHaveLength(2);
    expect(routed[0]!.input.text).toBe(longText);
  });

  test("surfaces error on moved FIRSTMATE message when routeToFirstmate throws", async () => {
    const { msg, calls } = makeSource({ content: "run the deploy" });
    const { deps, movedReplies } = makeDeps(calls.order, {
      routeToFirstmate: async () => {
        throw new Error("router boom");
      },
    });

    const res = await forwardMasterQueueMessage(msg, CFG, deps);

    expect(res).toEqual({
      handled: true,
      movedMessageId: "fm-msg-1",
      deletedOriginal: true,
      routed: "none",
      error: "router boom",
    });
    expect(movedReplies[0]).toContain("hit an error handling it: router boom");
  });

  test("canRouteFirstmateMessage allows fromMasterQueue turns into stack router", () => {
    expect(
      canRouteFirstmateMessage({
        enabled: true,
        isGuildText: true,
        asOwner: { fromMasterQueue: true },
        text: "fix the trading dashboard",
      }),
    ).toBe(true);
    expect(
      canRouteFirstmateMessage({
        enabled: true,
        isGuildText: true,
        asOwner: { fromMasterQueue: true, restored: true },
        text: "restored turn",
      }),
    ).toBe(false);
  });

  test("resolveForwardSourceChannelIds deduplicates, skips empty strings, and excludes FIRSTMATE", () => {
    expect(
      resolveForwardSourceChannelIds({
        masterQueueChannelId: "mq-chan-1",
        sourceChannelIds: ["mq-chan-1", "fj-chan-1", "usage-chan-1", "", "fm-chan-1"],
        firstmateChannelId: "fm-chan-1",
        ownerId: "owner-1",
      }),
    ).toEqual(["mq-chan-1", "fj-chan-1", "usage-chan-1"]);
    expect(
      resolveForwardSourceChannelIds({
        sourceChannelIds: ["fj-chan-1", "usage-chan-1"],
        firstmateChannelId: "",
        ownerId: "owner-1",
      }),
    ).toEqual([]);
  });

  test("forwards owner messages from finished-jobs and usage channels with accurate source mentions", async () => {
    const multiCfg: MasterQueueForwardConfig = {
      sourceChannelIds: ["mq-chan-1", "fj-chan-1", "usage-chan-1"],
      firstmateChannelId: CFG.firstmateChannelId,
      ownerId: CFG.ownerId,
    };

    for (const [channelId, text] of [
      ["mq-chan-1", "check master queue"],
      ["fj-chan-1", "reopen the finished card"],
      ["usage-chan-1", "check claude quota"],
    ] as const) {
      const { msg, calls } = makeSource({ channelId, content: text });
      const { deps, sent, routed } = makeDeps(calls.order);

      expect(shouldForwardMasterQueueMessage(msg, multiCfg)).toBe(true);
      const res = await forwardMasterQueueMessage(msg, multiCfg, deps);

      expect(res).toEqual({
        handled: true,
        movedMessageId: "fm-msg-1",
        deletedOriginal: true,
        routed: "firstmate",
      });
      expect(sent[0]!.content).toBe(`↪️ Moved from <#${channelId}>:\n${text}`);
      expect(calls.deleted).toBe(1);
      expect(calls.order).toEqual(["fm-send", "delete", "route"]);
      expect(routed[0]!.input).toMatchObject({
        authorId: CFG.ownerId,
        text,
        fromMasterQueue: true,
        live: true,
      });
    }
  });

  test("rejects bot, webhook, non-owner, and FIRSTMATE messages when using sourceChannelIds", () => {
    const multiCfg: MasterQueueForwardConfig = {
      sourceChannelIds: ["mq-chan-1", "fj-chan-1", "usage-chan-1", "fm-chan-1", ""],
      firstmateChannelId: "fm-chan-1",
      ownerId: "owner-1",
    };
    for (const channelId of ["fj-chan-1", "usage-chan-1"]) {
      expect(
        shouldForwardMasterQueueMessage({ channelId, author: { id: "owner-1", bot: true }, webhookId: null }, multiCfg),
      ).toBe(false);
      expect(
        shouldForwardMasterQueueMessage({ channelId, author: { id: "owner-1", bot: false }, webhookId: "wh-1" }, multiCfg),
      ).toBe(false);
      expect(
        shouldForwardMasterQueueMessage({ channelId, author: { id: "other-user", bot: false }, webhookId: null }, multiCfg),
      ).toBe(false);
    }
    expect(
      shouldForwardMasterQueueMessage({ channelId: "fm-chan-1", author: { id: "owner-1", bot: false }, webhookId: null }, multiCfg),
    ).toBe(false);
    expect(
      shouldForwardMasterQueueMessage({ channelId: "other-chan", author: { id: "owner-1", bot: false }, webhookId: null }, multiCfg),
    ).toBe(false);
  });

  test("invokes onForwarded with original source metadata before tag-reply or FIRSTMATE routing and isolates errors", async () => {
    const { msg, calls } = makeSource({ channelId: "mq-chan-1", content: "show tag trading" });
    const { deps } = makeDeps(calls.order);
    const events: unknown[] = [];
    deps.onForwarded = (ev) => {
      events.push(ev);
    };
    deps.resolveTagReply = () => "3 trading cards";

    const res = await forwardMasterQueueMessage(msg, CFG, deps);
    expect(res).toEqual({
      handled: true,
      movedMessageId: "fm-msg-1",
      deletedOriginal: true,
      routed: "tag",
    });
    expect(events.length).toBe(1);
    expect(events[0]).toMatchObject({
      sourceMessageId: "src-msg-1",
      sourceChannelId: "mq-chan-1",
      authorId: CFG.ownerId,
      text: "show tag trading",
      voice: false,
      deletedOriginal: true,
    });

    // Throwing onForwarded must not abort forwarding or routing.
    const { msg: msg2, calls: calls2 } = makeSource({ channelId: "mq-chan-1", content: "keep routing please" });
    const { deps: deps2, routed: routed2, logs: logs2 } = makeDeps(calls2.order);
    deps2.onForwarded = () => {
      throw new Error("disk full");
    };
    const res2 = await forwardMasterQueueMessage(msg2, CFG, deps2);
    expect(res2.routed).toBe("firstmate");
    expect(routed2.length).toBe(1);
    expect(logs2.some((l) => l.includes("onForwarded") && l.includes("disk full"))).toBe(true);
  });
});
