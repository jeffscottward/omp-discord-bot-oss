import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { MAINT_PREFIX } from "../../src/ops/maintpause.ts";
import {
  RESUME_PREFIX,
  RESUME_TEXT,
  clearStoppedButtonsOnQuoteSteer,
  hasStoppedActionButtons,
  pauseNotice,
  resumeDecision,
  type EditableStoppedMessage,
} from "../../src/jobs/resumebtn.ts";

describe("▶️ Resume after Stop", () => {
  const jobs = new Map([["42", { msg: "m" }]]);
  test("owner tap on the bot message continues the same job with the continue text, not the original prompt", () => {
    const d = resumeDecision(jobs, `${RESUME_PREFIX}42`, "own", "own", true);
    expect(d).toEqual({ kind: "run", job: { msg: "m" }, text: RESUME_TEXT });
    expect(RESUME_TEXT).toBe("Continue where you stopped.");
  });
  test("non-owner or foreign message is denied", () => {
    expect(resumeDecision(jobs, `${RESUME_PREFIX}42`, "x", "own", true).kind).toBe("denied");
    expect(resumeDecision(jobs, `${RESUME_PREFIX}42`, "own", "own", false).kind).toBe("denied");
  });
  test("unknown job (bot restarted) is gone", () => {
    expect(resumeDecision(jobs, `${RESUME_PREFIX}7`, "own", "own", true).kind).toBe("gone");
  });
  test("Stopped row has Resume next to Undo, and the button is routed", () => {
    const src = readFileSync(new URL("../../src/main.ts", import.meta.url), "utf8");
    expect(src).toMatch(/setCustomId\(`\$\{RESUME_PREFIX\}\$\{id\}`\)[^\n]*Resume/);
    expect(src).toContain("setCustomId(`${UNDO_PREFIX}${id}`)");
    expect(src).toContain("i.customId.startsWith(RESUME_PREFIX)");
  });
});

describe("▶️ Resume on the pause notice", () => {
  test("button id is maint:resume, which the router sends to maintAction(i, \"resume\")", () => {
    const n = pauseNotice("upgrade");
    expect(n.button.customId).toBe(`${MAINT_PREFIX}resume`);
    expect(n.button.emoji).toBe("▶️");
    expect(n.content).toContain("⏸️ Paused: upgrade.");
    const src = readFileSync(new URL("../../src/main.ts", import.meta.url), "utf8");
    expect(src).toContain('maintAction(i, i.customId.slice(MAINT_PREFIX.length) === "resume" ? "resume" : "pause"');
    expect(src).toContain("pauseNotice(why)");
  });
});

describe("clearStoppedButtonsOnQuoteSteer", () => {
  const makeStopMsg = (id: string, channelId: string, customIds = ["resume:1", "undo:1", "dump:1"]) => {
    const edits: { components: [] }[] = [];
    const msg: EditableStoppedMessage = {
      id,
      channelId,
      components: [{ components: customIds.map((customId) => ({ customId })) }],
      edit: async (opts) => {
        edits.push(opts);
      },
    };
    return { msg, edits };
  };

  test("owner quote-reply in a channel with a post-Stop button message clears its components", async () => {
    const { msg: stopMsg, edits } = makeStopMsg("stop-1", "ch-1");
    const stoppedJobs = new Map([["1", { msg: { channelId: "ch-1" }, stopMsg }]]);
    const cleared = await clearStoppedButtonsOnQuoteSteer({
      msg: { author: { id: "own", bot: false }, channelId: "ch-1", reference: { messageId: "orig-1" } },
      ownerId: "own",
      stoppedJobs,
    });
    expect(cleared).toBe(1);
    expect(edits).toEqual([{ components: [] }]);
    expect(stoppedJobs.size).toBe(0);
  });

  test("owner quote-reply directly to a stopped message after restart clears via fetchMessage", async () => {
    const { msg: stopMsg, edits } = makeStopMsg("stop-2", "ch-1", ["dump:2"]);
    const stoppedJobs = new Map<string, { msg: { channelId: string }; stopMsg?: EditableStoppedMessage }>();
    const cleared = await clearStoppedButtonsOnQuoteSteer({
      msg: { author: { id: "own", bot: false }, channelId: "ch-1", reference: { messageId: "stop-2" } },
      ownerId: "own",
      stoppedJobs,
      fetchMessage: async (id) => (id === "stop-2" ? stopMsg : null),
    });
    expect(cleared).toBe(1);
    expect(edits).toEqual([{ components: [] }]);
  });

  test("unrelated ask/Approve button messages are untouched", async () => {
    const { msg: askMsg, edits: askEdits } = makeStopMsg("ask-1", "ch-1", ["ask:abc:0", "approve:xyz"]);
    expect(hasStoppedActionButtons(askMsg)).toBe(false);
    const stoppedJobs = new Map<string, { msg: { channelId: string }; stopMsg?: EditableStoppedMessage }>();
    const cleared = await clearStoppedButtonsOnQuoteSteer({
      msg: { author: { id: "own", bot: false }, channelId: "ch-1", reference: { messageId: "ask-1" } },
      ownerId: "own",
      stoppedJobs,
      fetchMessage: async () => askMsg,
    });
    expect(cleared).toBe(0);
    expect(askEdits).toEqual([]);
  });

  test("non-owner and bot quote-replies are ignored", async () => {
    const { msg: stopMsg, edits } = makeStopMsg("stop-3", "ch-1");
    const stoppedJobs = new Map([["3", { msg: { channelId: "ch-1" }, stopMsg }]]);
    const c1 = await clearStoppedButtonsOnQuoteSteer({
      msg: { author: { id: "other", bot: false }, channelId: "ch-1", reference: { messageId: "orig-3" } },
      ownerId: "own",
      stoppedJobs,
    });
    const c2 = await clearStoppedButtonsOnQuoteSteer({
      msg: { author: { id: "own", bot: true }, channelId: "ch-1", reference: { messageId: "orig-3" } },
      ownerId: "own",
      stoppedJobs,
    });
    expect(c1).toBe(0);
    expect(c2).toBe(0);
    expect(edits).toEqual([]);
    expect(stoppedJobs.size).toBe(1);
  });

  test("missing or already-deleted stopped message (10008) does not throw", async () => {
    const logs: string[] = [];
    const stopMsg: EditableStoppedMessage = {
      id: "stop-4",
      channelId: "ch-1",
      components: [{ components: [{ customId: "resume:4" }] }],
      edit: async () => {
        throw Object.assign(new Error("Unknown Message"), { code: 10008 });
      },
    };
    const stoppedJobs = new Map([["4", { msg: { channelId: "ch-1" }, stopMsg }]]);
    const cleared = await clearStoppedButtonsOnQuoteSteer({
      msg: { author: { id: "own", bot: false }, channelId: "ch-1", reference: { messageId: "orig-4" } },
      ownerId: "own",
      stoppedJobs,
      log: (line) => logs.push(line),
    });
    expect(cleared).toBe(0);
    expect(logs.length).toBe(1);
    expect(logs[0]).toContain("Unknown Message");
  });

  test("stopped message in another channel is untouched", async () => {
    const { msg: stopMsg, edits } = makeStopMsg("stop-5", "ch-other");
    const stoppedJobs = new Map([["5", { msg: { channelId: "ch-other" }, stopMsg }]]);
    const cleared = await clearStoppedButtonsOnQuoteSteer({
      msg: { author: { id: "own", bot: false }, channelId: "ch-1", reference: { messageId: "orig-5" } },
      ownerId: "own",
      stoppedJobs,
    });
    expect(cleared).toBe(0);
    expect(edits).toEqual([]);
    expect(stoppedJobs.size).toBe(1);
  });
});
