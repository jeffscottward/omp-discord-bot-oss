import { describe, expect, test } from "bun:test";
import type { ButtonInteraction } from "discord.js";
import {
  BOARD_RULE,
  BOARD_SUB,
  buildStackLiveMap,
  buildSubQueueRows,
  collectChannelGuideTargets,
  findNewestNonGuide,
  fitBoardSections,
  isQueueBoardText,
  isRunningBoardHeader,
  QUEUE_BOARD_HEADER,
  RUNNING_JOBS_BOARD_HEADER,
  runningBoardHeader,
  selectQueueBoardHeader,
  stripBoardAges,
  toActionRows,
} from "../../src/main/board-helpers.ts";
import { CHANNEL_GUIDE_HEAD, isChannelGuide, renderChannelGuide } from "../../src/board/channelguide.ts";
import { isStatusCard } from "../../src/mirror/statuskeeper.ts";
import {
  CARD_DESTROY_NO_PREFIX,
  CARD_DESTROY_OK_PREFIX,
  CARD_DESTROY_PREFIX,
  cardDestroyRow,
  handleCardDestroyButton,
  handleRetryButton,
  handleStopButton,
  replaceDestroyRow,
  runMcDestroy,
} from "../../src/main/card-actions.ts";
import {
  createBoatStopper,
  handleJobInspect,
  handlePaneStop,
  handleScrollback,
  readPaneLines,
  type MirrorLookup,
  type PaneInspectDeps,
} from "../../src/main/pane-inspect.ts";
import {
  createPickupEditQueue,
  finishDropMessage,
  finishPickupMessage,
  formatPostResult,
  updatePickupCopiedMessage,
  type PickupChannelLike,
  type PickupMessageDeps,
} from "../../src/main/pickup-messages.ts";
import type { MirrorEntry } from "../../src/mirror/mirror-types.ts";
import { SB_PREFIX } from "../../src/jobs/quickreply.ts";


function contentOf(v: unknown): string {
  if (typeof v === "string") return v;
  if (v && typeof v === "object" && "content" in v && typeof v.content === "string") return v.content;
  return "";
}

function fakeMirror(entries: MirrorEntry[] = []): MirrorLookup & { stopped: Array<{ id: string; reason: string }> } {
  const stopped: Array<{ id: string; reason: string }> = [];
  return {
    entries,
    stopped,
    byChannel: (id) => entries.find((e) => e.channelId === id),
    byJob: (job) => entries.find((e) => e.paneId === job || e.tabId === job || e.tab === job),
    markStopped: (id, reason) => stopped.push({ id, reason }),
  };
}

function fakeButtonInteraction(overrides: Record<string, unknown> = {}) {
  const calls = {
    reply: [] as unknown[],
    deferReply: [] as unknown[],
    editReply: [] as unknown[],
    followUp: [] as unknown[],
    update: [] as unknown[],
    deferUpdate: [] as unknown[],
    channelSend: [] as unknown[],
    messageEdit: [] as unknown[],
  };
  const i = {
    user: { id: "owner-1" },
    channelId: "ch-1",
    customId: "test:1",
    isButton: () => true,
    message: {
      author: { id: "bot-1" },
      content: "Original",
      components: [] as unknown[],
      edit: async (p: unknown) => {
        calls.messageEdit.push(p);
      },
    },
    channel: {
      send: async (p: unknown) => {
        calls.channelSend.push(p);
      },
    },
    reply: async (p: unknown) => {
      calls.reply.push(p);
    },
    deferReply: async (p: unknown) => {
      calls.deferReply.push(p);
    },
    editReply: async (p: unknown) => {
      calls.editReply.push(p);
    },
    followUp: async (p: unknown) => {
      calls.followUp.push(p);
    },
    update: async (p: unknown) => {
      calls.update.push(p);
    },
    deferUpdate: async () => {
      calls.deferUpdate.push(true);
    },
    ...overrides,
  };
  return { i: i as unknown as ButtonInteraction, calls };
}

function sampleEntry(overrides: Partial<MirrorEntry> = {}): MirrorEntry {
  return {
    machine: "rig",
    paneId: "w1:p2",
    tabId: "w1:t1",
    tab: "my-card",
    workspace: "Github",
    channelId: "ch-1",
    name: "rig-my-card",
    sessionFile: null,
    offset: 0,
    archived: false,
    ...overrides,
  };
}

describe("src/main/pane-inspect.ts", () => {
  test("readPaneLines uses pane read for Boat panes and falls back on agent read error", async () => {
    const calls: string[][] = [];
    const resBoat = await readPaneLines({ machine: "rig", paneId: "w1:p9", boat: true }, 20, async (_t, args) => {
      calls.push(args);
      return { code: 0, out: "boat output" };
    });
    expect(resBoat).toEqual({ code: 0, out: "boat output" });
    expect(calls[0]![0]).toBe("pane");

    calls.length = 0;
    const resRigOk = await readPaneLines({ machine: "rig", paneId: "w1:p2" }, 40, async (_t, args) => {
      calls.push(args);
      return { code: 0, out: "agent out" };
    });
    expect(resRigOk.out).toBe("agent out");
    expect(calls).toHaveLength(1);
    expect(calls[0]![0]).toBe("agent");

    calls.length = 0;
    const resRigFallback = await readPaneLines({ machine: "rig", paneId: "w1:p2" }, 15, async (_t, args) => {
      calls.push(args);
      return args[0] === "agent" ? { code: 1, out: "" } : { code: 0, out: "fallback pane out" };
    });
    expect(resRigFallback.out).toBe("fallback pane out");
    expect(calls).toHaveLength(2);
  });

  test("createBoatStopper resolves Boat jobs, rejects non-Boat rig panes, signals PID, and validates sandbox ids", async () => {
    const m = fakeMirror([
      sampleEntry({ paneId: "w1:p1", tab: "card-a", boat: true, sandboxId: "bx_abc123" }),
      sampleEntry({ paneId: "w1:p2", tab: "rig-card", boat: false }),
    ]);
    const killed: number[] = [];
    const stopped: string[] = [];
    const stopper = createBoatStopper({
      mirror: m,
      mcDir: "/tmp/nonexistent-mc",
      boatBin: "boat",
      readBoatLedgerText: () => "",
      loadFeedFn: () => ({ cards: {} }),
      psOutput: () => " 4321 python3 scripts/mc-boat-worker --card card-a --pane w1:p1\n",
      killPid: (pid) => {
        killed.push(pid);
        return true;
      },
      execFileAsync: async (_bin, args) => {
        if (args[1] === "bx_gone") {
          const err = new Error("sandbox not found") as Error & { stdout?: string; stderr?: string };
          err.stderr = "already stopped";
          throw err;
        }
        stopped.push(args[1]!);
        return { stdout: "stopped ok" };
      },
    });

    expect(stopper.resolve({ machine: "rig", paneId: "w1:p2" })).toBeNull();
    const boatRes = stopper.resolve({ machine: "rig", paneId: "w1:p1" });
    expect(boatRes).toEqual({ isBoat: true, sandboxId: "bx_abc123", workerPid: 4321, cardId: "card-a" });

    const directBoat = stopper.resolve({ machine: "boat", paneId: "bx_direct99" });
    expect(directBoat?.isBoat).toBe(true);
    expect(directBoat?.sandboxId).toBe("bx_direct99");

    expect(stopper.signalWorker(4321)).toBe(true);
    expect(killed).toEqual([4321]);

    expect(await stopper.stopSandbox("--evil")).toEqual({ ok: false, notFound: false, out: "invalid sandbox id" });
    expect(await stopper.stopSandbox("bx_abc123")).toEqual({ ok: true, out: "stopped ok" });
    expect(stopped).toEqual(["bx_abc123"]);
    const gone = await stopper.stopSandbox("bx_gone");
    expect(gone.ok).toBe(false);
    expect(gone.notFound).toBe(true);
  });

  test("handleScrollback enforces owner gate, channel/archive checks, error reply, and multi-chunk followUp", async () => {
    const entry = sampleEntry({ channelId: "ch-1" });
    const mirror = fakeMirror([entry]);
    const logs: string[] = [];
    const baseDeps: PaneInspectDeps = {
      mirror,
      mcDir: "/tmp/none",
      itemsFile: "/tmp/none/items.json",
      noPings: { allowedMentions: { parse: [] } },
      quickReplyAllowed: () => true,
      herdrOn: async () => ({ code: 0, out: "hello\n".repeat(450) }),
      boatStopper: createBoatStopper({
        mirror,
        mcDir: "/tmp/none",
        boatBin: "boat",
        readBoatLedgerText: () => "",
        execFileAsync: async () => ({ stdout: "" }),
      }),
      log: (s) => logs.push(s),
      readCards: () => [],
    };

    const nonOwner = fakeButtonInteraction({ customId: `${SB_PREFIX}ch-1` });
    await handleScrollback(nonOwner.i, { ...baseDeps, quickReplyAllowed: () => false });
    expect(nonOwner.calls.reply).toHaveLength(1);

    const wrongId = fakeButtonInteraction({ customId: `${SB_PREFIX}other` });
    await handleScrollback(wrongId.i, baseDeps);
    expect(contentOf(wrongId.calls.reply[0])).toContain("no longer mirrors");

    const archMirror = fakeMirror([sampleEntry({ channelId: "ch-1", archived: true })]);
    const arch = fakeButtonInteraction({ customId: `${SB_PREFIX}ch-1` });
    await handleScrollback(arch.i, { ...baseDeps, mirror: archMirror });
    expect(contentOf(arch.calls.reply[0])).toContain("is closed");

    const fail = fakeButtonInteraction({ customId: `${SB_PREFIX}ch-1` });
    await handleScrollback(fail.i, { ...baseDeps, herdrOn: async () => ({ code: 1, out: "" }) });
    expect(String(fail.calls.editReply[0])).toContain("Could not read");

    const ok = fakeButtonInteraction({ customId: `${SB_PREFIX}ch-1` });
    await handleScrollback(ok.i, baseDeps);
    expect(ok.calls.editReply).toHaveLength(1);
    expect(ok.calls.followUp.length).toBeGreaterThanOrEqual(1);
    expect(logs[0]).toContain("scrollback:");
  });

  test("handleJobInspect handles guards, unknown target, no data, and live card+mirror formatting", async () => {
    const entry = sampleEntry({
      channelId: "ch-1",
      paneId: "w1:p2",
      tab: "my-card",
      progress: {
        state: "working",
        startTs: Date.now() - 10_000,
        lastTs: Date.now(),
        count: 3,
        steps: [{ ts: Date.now(), label: "read" }],
        git: [],
        model: "claude-opus",
        lastTool: { tool: "bash", intent: "test", done: false, ts: Date.now() },
      },
    });
    const mirror = fakeMirror([entry]);
    const deps: PaneInspectDeps = {
      mirror,
      mcDir: "/tmp/none",
      itemsFile: "/tmp/none/items.json",
      noPings: { allowedMentions: { parse: [] } },
      quickReplyAllowed: () => true,
      herdrOn: async () => ({ code: 0, out: "last pane line" }),
      boatStopper: createBoatStopper({
        mirror,
        mcDir: "/tmp/none",
        boatBin: "boat",
        readBoatLedgerText: () => "",
        execFileAsync: async () => ({ stdout: "" }),
      }),
      log: () => {},
      readCards: () => [{ id: "my-card", t: "My Card", s: "running", job: "w1:p2" }],
      loadFeedFn: () => ({ cards: {} }),
    };

    const bad = fakeButtonInteraction();
    await handleJobInspect(bad.i, "nope", deps);
    expect(bad.calls.reply).toHaveLength(1);

    const missing = fakeButtonInteraction();
    await handleJobInspect(missing.i, "ji:card:ghost-card", deps);
    expect(missing.calls.editReply[0]).toBe("No live job data found for this target.");

    const ok = fakeButtonInteraction();
    await handleJobInspect(ok.i, "ji:card:my-card", deps);
    const out = contentOf(ok.calls.editReply[0]);
    expect(out).toContain("my-card");
    expect(out).toContain("last pane line");
  });

  test("handlePaneStop stops rig and Boat panes, syncs cards, marks mirror stopped, and notifies channel", async () => {
    const entry = sampleEntry({ channelId: "ch-1", paneId: "w1:p2", tab: "my-card" });
    const mirror = fakeMirror([entry]);
    const deps: PaneInspectDeps = {
      mirror,
      mcDir: "/tmp/none",
      itemsFile: "/tmp/none/items.json",
      noPings: { allowedMentions: { parse: [] } },
      quickReplyAllowed: () => true,
      herdrOn: async () => ({ code: 0, out: "" }),
      boatStopper: createBoatStopper({
        mirror,
        mcDir: "/tmp/none",
        boatBin: "boat",
        readBoatLedgerText: () => "",
        execFileAsync: async () => ({ stdout: "" }),
      }),
      log: () => {},
      readCards: () => [],
      stopPaneFn: async () => ({ ok: true, alreadyStopped: false, text: "Stopped w1:p2", cardId: "my-card" }),
      stopCardsForPaneFn: async () => ["my-card"],
      stopCardByIdFn: async () => ["boat-card"],
    };

    const rigStop = fakeButtonInteraction({ customId: "ps:rig:w1:p2" });
    await handlePaneStop(rigStop.i, deps);
    expect(mirror.stopped).toEqual([{ id: "ch-1", reason: "owner stopped" }]);
    expect(rigStop.calls.channelSend).toHaveLength(1);
    expect(String(rigStop.calls.editReply[0])).toContain("Cards stopped: my-card");

    const boatStop = fakeButtonInteraction({ customId: "ps:boat:bx_123:boat-card" });
    await handlePaneStop(boatStop.i, deps);
    expect(String(boatStop.calls.editReply[0])).toContain("Cards stopped: boat-card");

    const badRef = fakeButtonInteraction({ customId: "ps:bad" });
    await handlePaneStop(badRef.i, deps);
    expect(badRef.calls.reply).toHaveLength(1);
  });

  test("handlePaneStop strips clicked Stop button on non-board messages, keeps siblings, skips live Queue boards, and survives edit failure", async () => {
    const mirror = fakeMirror([]);
    const logs: string[] = [];
    const baseDeps = (text: string, ok: boolean): PaneInspectDeps => ({
      mirror,
      mcDir: "/tmp/none",
      itemsFile: "/tmp/none/items.json",
      noPings: { allowedMentions: { parse: [] } },
      quickReplyAllowed: () => true,
      herdrOn: async () => ({ code: 0, out: "" }),
      boatStopper: createBoatStopper({
        mirror,
        mcDir: "/tmp/none",
        boatBin: "boat",
        readBoatLedgerText: () => "",
        execFileAsync: async () => ({ stdout: "" }),
      }),
      log: (m) => logs.push(m),
      readCards: () => [],
      stopPaneFn: async () => ({ ok, alreadyStopped: false, text }),
      stopCardsForPaneFn: async () => [],
      stopCardByIdFn: async () => [],
    });

    // 1. Closed pane on fallback /stack-job message: strips Stop button & appends Ended line.
    const stackJobBtn = fakeButtonInteraction({
      customId: "ps:rig:wB:p47G",
      message: {
        author: { id: "bot-1" },
        content: "📝 **Terminal job** (mc-spawn): demo\nIt has no Discord channel yet. The bot keeps trying and updates this message. ❌ Stop sends Esc to its OMP turn.",
        components: [{ type: 1, components: [{ type: 2, custom_id: "ps:rig:wB:p47G", label: "Stop" }] }],
        edit: async (p: unknown) => {
          stackJobBtn.calls.messageEdit.push(p);
        },
      },
    });
    await handlePaneStop(stackJobBtn.i, baseDeps("Pane `wB:p47G` is closed. Nothing to stop.", false));
    expect(stackJobBtn.calls.messageEdit).toHaveLength(1);
    expect(stackJobBtn.calls.messageEdit[0]).toMatchObject({
      content: "📝 **Terminal job** (mc-spawn): demo\n-# ✅ Ended: this job is no longer running.",
      components: [],
    });

    // 2. Status message with sibling buttons: strips ONLY clicked Stop, keeps Scrollback & Inspect.
    const statusBtn = fakeButtonInteraction({
      customId: "ps:rig:wB:p10",
      message: {
        author: { id: "bot-1" },
        content: "⚙️ Working…",
        components: [
          {
            type: 1,
            components: [
              { type: 2, custom_id: "sb:ch-1", label: "Last 40 lines" },
              { type: 2, custom_id: "ji:c:ch-1", label: "Inspect" },
              { type: 2, custom_id: "ps:rig:wB:p10", label: "Stop" },
            ],
          },
        ],
        edit: async (p: unknown) => {
          statusBtn.calls.messageEdit.push(p);
        },
      },
    });
    await handlePaneStop(statusBtn.i, baseDeps("🛑 Stop sent", true));
    expect(statusBtn.calls.messageEdit).toHaveLength(1);
    expect(statusBtn.calls.messageEdit[0]).toMatchObject({
      content: "⚙️ Working…\n-# ⏹️ Stopped by owner.",
      components: [
        {
          type: 1,
          components: [
            { type: 2, custom_id: "sb:ch-1", label: "Last 40 lines" },
            { type: 2, custom_id: "ji:c:ch-1", label: "Inspect" },
          ],
        },
      ],
    });

    // 3. Live Stack Sub-Queue board: NEVER edited or stripped.
    const boardBtn = fakeButtonInteraction({
      customId: "ps:rig:wB:p10",
      message: {
        author: { id: "bot-1" },
        content: "━━━━━━━━━━━━━━━━━━━━\n⏳ **Queue**\n⚙️ job A\n⚙️ job B",
        components: [
          { type: 1, components: [{ type: 2, custom_id: "ps:rig:wB:p10", label: "Stop A" }] },
          { type: 1, components: [{ type: 2, custom_id: "ps:rig:wB:p11", label: "Stop B" }] },
        ],
        edit: async (p: unknown) => {
          boardBtn.calls.messageEdit.push(p);
        },
      },
    });
    await handlePaneStop(boardBtn.i, baseDeps("🛑 Stop sent", true));
    expect(boardBtn.calls.messageEdit).toHaveLength(0);

    const runningBoardBtn = fakeButtonInteraction({
      customId: "ps:rig:wB:p10",
      message: {
        author: { id: "bot-1" },
        content: "━━━━━━━━━━━━━━━━━━━━\n⚙️ **Running jobs**\n⚙️ job A\n⚙️ job B",
        components: [{ type: 1, components: [{ type: 2, custom_id: "ps:rig:wB:p10", label: "Stop A" }] }],
        edit: async (p: unknown) => {
          runningBoardBtn.calls.messageEdit.push(p);
        },
      },
    });
    await handlePaneStop(runningBoardBtn.i, baseDeps("🛑 Stop sent", true));
    expect(runningBoardBtn.calls.messageEdit).toHaveLength(0);

    // 4. Message edit rejection does not prevent ephemeral reply.
    const failEdit = fakeButtonInteraction({
      customId: "ps:rig:wB:p12",
      message: {
        author: { id: "bot-1" },
        content: "📝 **Terminal job** (mc-spawn): gone",
        components: [{ type: 1, components: [{ type: 2, custom_id: "ps:rig:wB:p12", label: "Stop" }] }],
        edit: async () => {
          throw new Error("Unknown Message");
        },
      },
    });
    await handlePaneStop(failEdit.i, baseDeps("Pane `wB:p12` is closed. Nothing to stop.", false));
    expect(failEdit.calls.editReply).toHaveLength(1);
    expect(logs.some((l) => l.includes("pane-stop button strip: Unknown Message"))).toBe(true);
  });

  test("a pick in a stack dropdown asks for a board redraw and never edits the board message itself; an old button does neither", async () => {
    const redraws: string[] = [];
    let edits = 0;
    const mirror = fakeMirror([]);
    const deps: PaneInspectDeps = {
      mirror,
      mcDir: "/tmp/none",
      itemsFile: "/tmp/none/items.json",
      noPings: { allowedMentions: { parse: [] } },
      quickReplyAllowed: () => true,
      herdrOn: async () => ({ code: 0, out: "" }),
      boatStopper: createBoatStopper({
        mirror,
        mcDir: "/tmp/none",
        boatBin: "boat",
        readBoatLedgerText: () => "",
        execFileAsync: async () => ({ stdout: "" }),
      }),
      log: () => {},
      readCards: () => [{ id: "c1", t: "C1", s: "running", job: "wB:p1" }],
      loadFeedFn: () => ({ cards: {} }),
      onMenuPicked: (ch) => void redraws.push(ch),
      stopPaneFn: async () => ({ ok: false, text: "ssh failed" }),
      stopCardsForPaneFn: async () => [],
    };
    const tap = (customId: string, button: boolean) =>
      fakeButtonInteraction({
        customId,
        channelId: "thread-1",
        isButton: () => button,
        isStringSelectMenu: () => !button,
        message: { author: { id: "bot-1" }, content: "board", components: [], edit: async () => void edits++ },
      });

    const inspect = tap("sqi:meta-dev~abc", false);
    await handleJobInspect(inspect.i, "ji:card:c1", deps);
    expect(redraws).toEqual(["thread-1"]);
    expect(inspect.calls.editReply).toHaveLength(1);
    // A failed Stop can be tried again: the redraw does not depend on the result.
    await handlePaneStop(tap("sqs:meta-dev~abc", false).i, deps, "ps:rig:wB:p1#c1");
    expect(redraws).toEqual(["thread-1", "thread-1"]);

    // Discord refused the acknowledgement: the menu is redrawn all the same, so the owner can retry.
    const refused = tap("sqi:meta-dev~abc", false);
    refused.i.deferReply = async () => {
      throw new Error("Unknown interaction");
    };
    await expect(handleJobInspect(refused.i, "ji:card:c1", deps)).rejects.toThrow("Unknown interaction");
    await expect(handlePaneStop(refused.i, deps, "ps:rig:wB:p1#c1")).rejects.toThrow("Unknown interaction");
    expect(redraws.splice(2)).toEqual(["thread-1", "thread-1"]);

    // Per-job buttons on boards posted before the dropdowns still answer, without a redraw.
    const oldInspect = tap("ji:card:c1", true);
    await handleJobInspect(oldInspect.i, "ji:card:c1", deps);
    expect(oldInspect.calls.editReply).toHaveLength(1);
    const oldStop = tap("ps:rig:wB:p1#c1", true);
    await handlePaneStop(oldStop.i, deps);
    expect(oldStop.calls.editReply).toHaveLength(1);
    expect(redraws).toHaveLength(2);
    expect(edits).toBe(0);
  });
});

describe("src/main/card-actions.ts", () => {
  test("runMcDestroy validates card id, handles success JSON, error JSON, and malformed output", async () => {
    expect((await runMcDestroy("../bad", "x")).ok).toBe(false);

    let scheduled = 0;
    const ok = await runMcDestroy("demo-card", "cleanup", {
      onDestroyed: () => scheduled++,
      spawnCmd: async () => ({ exitCode: 0, out: '{"ok":true,"card":"demo-card","title":"Demo"}\n', err: "" }),
    });
    expect(ok.ok).toBe(true);
    expect(ok.message).toBe("Destroyed demo-card: Demo");
    expect(scheduled).toBe(1);

    const errJson = await runMcDestroy("demo-card", "cleanup", {
      spawnCmd: async () => ({ exitCode: 1, out: '{"ok":false,"error":"locked"}\n', err: "" }),
    });
    expect(errJson).toEqual({ ok: false, card: "demo-card", message: "locked" });

    const badJson = await runMcDestroy("demo-card", "cleanup", {
      spawnCmd: async () => ({ exitCode: 2, out: "oops", err: "stderr fail" }),
    });
    expect(badJson).toEqual({ ok: false, card: "demo-card", message: "stderr fail" });
  });

  test("handleCardDestroyButton handles non-owner, bad id, confirm, cancel, ok destroy, and failed destroy", async () => {
    const deps = {
      ownerId: "owner-1",
      botUserId: "bot-1",
      destroyCard: async (card: string) =>
        card === "good-card"
          ? { ok: true, card, message: "Destroyed good-card" }
          : { ok: false, card, message: "boom" },
    };

    const nonOwner = fakeButtonInteraction({ user: { id: "stranger" }, customId: `${CARD_DESTROY_PREFIX}good-card` });
    await handleCardDestroyButton(nonOwner.i, deps);
    expect(nonOwner.calls.reply).toHaveLength(1);

    const badId = fakeButtonInteraction({ customId: `${CARD_DESTROY_PREFIX}../bad` });
    await handleCardDestroyButton(badId.i, deps);
    expect(badId.calls.reply).toHaveLength(1);

    const prompt = fakeButtonInteraction({
      customId: `${CARD_DESTROY_PREFIX}good-card`,
      message: { author: { id: "bot-1" }, content: "", components: [cardDestroyRow("good-card")] },
    });
    await handleCardDestroyButton(prompt.i, deps);
    expect(prompt.calls.update).toHaveLength(1);

    const cancel = fakeButtonInteraction({ customId: `${CARD_DESTROY_NO_PREFIX}good-card` });
    await handleCardDestroyButton(cancel.i, deps);
    expect(cancel.calls.update).toHaveLength(1);

    const confirmOk = fakeButtonInteraction({ customId: `${CARD_DESTROY_OK_PREFIX}good-card` });
    await handleCardDestroyButton(confirmOk.i, deps);
    expect(contentOf(confirmOk.calls.followUp[0])).toContain("Destroyed good-card");

    const confirmFail = fakeButtonInteraction({ customId: `${CARD_DESTROY_OK_PREFIX}bad-card` });
    await handleCardDestroyButton(confirmFail.i, deps);
    expect(contentOf(confirmFail.calls.followUp[0])).toContain("Destroy failed: boom");

    const replaced = replaceDestroyRow(
      { message: { components: [{ components: [{ customId: `${CARD_DESTROY_PREFIX}good-card` }] }] } as unknown as ButtonInteraction["message"] },
      cardDestroyRow("good-card", true),
    );
    expect(replaced).toHaveLength(1);
  });

  test("handleRetryButton and handleStopButton cover owner guards, missing jobs, queued cancel, and live stop", async () => {
    const retryJobs = new Map([["r1", { msg: "m1", text: "hi", attachments: [] }]]);
    const retried: string[] = [];
    const retryDeps = {
      ownerId: "owner-1",
      sessionPrefix: "oc:",
      takeJob: async (id: string, run: (j: { msg: string; text: string; attachments: never[] }) => Promise<void>) => {
        const job = retryJobs.get(id);
        if (!job) return "gone" as const;
        await run(job);
        retryJobs.delete(id);
        return "done" as const;
      },
      onRetry: async (j: { text: string }) => {
        retried.push(j.text);
      },
    };

    const rNo = fakeButtonInteraction({ user: { id: "other" }, customId: "oc:retry:r1" });
    await handleRetryButton(rNo.i, retryDeps);
    expect(rNo.calls.reply).toHaveLength(1);

    const rOk = fakeButtonInteraction({ customId: "oc:retry:r1" });
    await handleRetryButton(rOk.i, retryDeps);
    expect(retried).toEqual(["hi"]);
    expect(rOk.calls.update).toMatchObject([{ content: expect.stringContaining("⏳ Retrying…") }, { content: expect.stringContaining("🔁 Retrying…"), components: [] }]);
    expect(retryJobs.size).toBe(0);

    retryJobs.set("r1", { msg: "m1", text: "hi", attachments: [] });
    const rDown = fakeButtonInteraction({ customId: "oc:retry:r1", message: { content: "❌ Failed" } });
    await expect(handleRetryButton(rDown.i, { ...retryDeps, onRetry: () => Promise.reject(new Error("down")) })).rejects.toThrow("down");
    expect(rDown.calls.update.map(contentOf)).toEqual(["❌ Failed\n-# ⏳ Retrying…", "❌ Failed"]); // the button works again
    expect(retryJobs.size).toBe(1);
    const rEdit = fakeButtonInteraction({ customId: "oc:retry:r1", update: () => Promise.reject(new Error("503")) });
    await handleRetryButton(rEdit.i, retryDeps); // the run started: a failed edit is no failed retry
    expect(retried).toEqual(["hi", "hi"]);

    const rGone = fakeButtonInteraction({ customId: "oc:retry:r1" });
    await handleRetryButton(rGone.i, retryDeps);
    expect(rGone.calls.followUp).toHaveLength(1);

    const cancelled: number[] = [];
    const stopped: string[] = [];
    const stopDeps = {
      ownerId: "owner-1",
      botUserId: "bot-1",
      stopPrefix: "stop:",
      cancelQueued: (id: number) => {
        if (id === 1) {
          cancelled.push(id);
          return true;
        }
        return false;
      },
      jobKeys: new Map([[2, "ch-2"]]),
      stopRun: (key: string) => {
        stopped.push(key);
        return true;
      },
    };

    const s1 = fakeButtonInteraction({ customId: "stop:1" });
    await handleStopButton(s1.i, stopDeps);
    expect(cancelled).toEqual([1]);

    const s2 = fakeButtonInteraction({ customId: "stop:2" });
    await handleStopButton(s2.i, stopDeps);
    expect(stopped).toEqual(["ch-2"]);

    const s3 = fakeButtonInteraction({ customId: "stop:99" });
    await handleStopButton(s3.i, stopDeps);
    expect(s3.calls.followUp).toHaveLength(1);
  });
});

describe("src/main/pickup-messages.ts & src/main/board-helpers.ts", () => {
  test("finishDropMessage, updatePickupCopiedMessage, finishPickupMessage, and edit queue", async () => {
    const edited: unknown[] = [];
    const deleted: string[] = [];
    const removed: string[] = [];
    const ch: PickupChannelLike = {
      messages: {
        edit: async (id, body) => {
          edited.push({ id, ...body });
        },
        delete: async (id) => {
          deleted.push(id);
        },
        fetch: async () => ({
          edit: async (body) => {
            edited.push(body);
          },
        }),
      },
    };
    const deps: PickupMessageDeps = {
      secretFormsFile: "/tmp/none.json",
      secretDropOrigin: "https://rig.ts.net",
      privateChannel: async () => ch,
      log: () => {},
      now: () => 1_000_000,
      removeSecretFormFn: (_f, id) => {
        removed.push(id);
      },
    };

    expect(
      await finishDropMessage(
        { id: "d1", name: "API_KEY", chars: 42, channelId: "ch-1", messageId: "m1" } as never,
        "received",
        deps,
      ),
    ).toBe(true);
    expect(
      await finishDropMessage(
        { id: "d2", name: "API_KEY", chars: 42, channelId: "ch-1", messageId: "m2" } as never,
        "expired",
        deps,
      ),
    ).toBe(true);
    expect(deleted).toEqual(["m2"]);

    await updatePickupCopiedMessage(
      {
        id: "p1",
        name: "TOKEN",
        email: "a@b.com",
        note: "expires soon",
        expiresAt: 1_000_000 + 5 * 60_000,
        copies: 2,
        state: "waiting",
        channelId: "ch-1",
        messageId: "m3",
      },
      deps,
    );
    await finishPickupMessage({ id: "p1", name: "TOKEN", chars: 16, copies: 2, channelId: "ch-1", messageId: "m3" }, "cleared", deps);
    await finishPickupMessage({ id: "p2", name: "TOKEN", chars: 16, channelId: "ch-1", messageId: "m4" }, "expired", deps);
    expect(edited.length).toBe(4);
    expect(removed).toEqual(["m1", "m2", "m3", "m4"]);

    const q = createPickupEditQueue();
    const order: number[] = [];
    const gate = Promise.withResolvers<void>();
    const p1 = q.enqueue("k", async () => {
      await gate.promise;
      order.push(1);
    });
    const p2 = q.enqueue("k", async () => {
      order.push(2);
    });
    gate.resolve();
    await Promise.all([p1, p2]);
    expect(order).toEqual([1, 2]);
    expect(q.pendingCount()).toBe(0);
  });

  test("formatPostResult formats posted messages, attachments, asks, stillOpen fallback, and empty error", () => {
    expect(() => formatPostResult({ messages: [], asks: [] }, "hint")).toThrow("nothing was posted");
    const openOnly = formatPostResult(
      { messages: [], asks: [], stillOpen: [{ question: "Q?", url: "https://discord.com/1" }] },
      "hint-msg",
    );
    expect(openOnly.stillOpenHint).toBe("hint-msg");

    const full = formatPostResult(
      {
        messages: [
          {
            id: "m1",
            url: "https://discord.com/channels/1/2/m1",
            attachments: new Map([["a", { name: "chart.png", url: "https://cdn/chart.png" }]]),
          },
        ],
        asks: [
          {
            setId: "s1",
            questions: [{ id: "q1", question: "Go?", options: ["Yes", "No"], multi: false }],
            menus: [{ url: "https://discord.com/channels/1/2/m2" }],
          },
        ],
      },
      "hint",
    );
    expect(full.id).toBe("m1");
    expect(full.attachments).toEqual([{ name: "chart.png", url: "https://cdn/chart.png" }]);
    expect(full.asks?.[0]?.questions[0]?.url).toBe("https://discord.com/channels/1/2/m2");
  });

  test("toActionRows, buildStackLiveMap, and buildSubQueueRows cover empty and select modes", () => {
    const rows = toActionRows(
      Array.from({ length: 6 }, (_, i) => ({
        customId: `b:${i}`,
        label: `B${i}`,
        emoji: "⚙️",
        disabled: i === 5,
      })),
    );
    expect(rows).toHaveLength(2);
    expect(rows[0]!.components).toHaveLength(5);
    expect(rows[1]!.components).toHaveLength(1);

    const live = buildStackLiveMap(
      [
        { id: "c1", s: "running", job: "w1:p2", cts: 1000 },
        { id: "c2", s: "done", job: "w1:p3" },
        { id: "c3", s: "running", job: "bx_abc" },
      ],
      {
        mcDir: "/tmp/none",
        entries: [sampleEntry({ paneId: "w1:p2", tab: "c1", channelId: "ch-1", boat: false })],
        herdrSnapshot: () => ({ boat: new Set(["bx_abc"]), boatModels: new Map([["bx_abc", "gemini-4-neon"]]) }),
        loadFeedFn: () => ({ cards: {} }),
      },
    );
    expect(live.c1?.host).toBe("rig");
    expect(live.c2).toBeUndefined();
    expect(live.c3?.host).toBe("boat");
    expect(live.c3?.model).toBe("gemini-4-neon");

    expect(buildSubQueueRows({ mode: "none", rows: [] })).toEqual([]);
    const selRows = buildSubQueueRows({
      mode: "select",
      rows: [
        {
          kind: "inspect" as const,
          customId: "ji:select:meta",
          placeholder: "Inspect a job",
          options: [{ label: "c1", value: "ji:card:c1", description: "running" }],
        },
      ],
    });
    expect(selRows).toHaveLength(1);
  });

  test("ux-audit-d-20261214 & stack-board-mq-format: selectQueueBoardHeader, isQueueBoardText, animated spinning gear, and buildStackLiveMap activeSubagents", () => {
    const SPIN = "<a:spin_gear:1450000000125829120>";
    expect(selectQueueBoardHeader({ runningCount: 0, waitingCount: 0, stackRunningCount: 3 })).toBe("⚙️ **Running** (3)");
    expect(selectQueueBoardHeader({ runningCount: 0, waitingCount: 0, stackRunningCount: 3, gear: SPIN })).toBe(`${SPIN} **Running** (3)`);
    expect(selectQueueBoardHeader({ runningCount: 1, waitingCount: 0, stackRunningCount: 3, gear: SPIN })).toBe(QUEUE_BOARD_HEADER);
    expect(selectQueueBoardHeader({ runningCount: 0, waitingCount: 1, stackRunningCount: 3, gear: SPIN })).toBe(QUEUE_BOARD_HEADER);
    expect(selectQueueBoardHeader({ runningCount: 0, waitingCount: 0, stackRouterCount: 1, stackRunningCount: 3, gear: SPIN })).toBe(QUEUE_BOARD_HEADER);
    expect(selectQueueBoardHeader({ runningCount: 0, waitingCount: 0, stackRunningCount: 0, gear: SPIN })).toBe(QUEUE_BOARD_HEADER);

    const legacyStackBoard = `${BOARD_RULE}\n${RUNNING_JOBS_BOARD_HEADER}\n${BOARD_SUB}\n⚙️ 🖥️ Daily Sweep`;
    const animatedStackBoard = `${BOARD_RULE}\n${runningBoardHeader(3, SPIN)}\n${BOARD_SUB}\n${SPIN}🖥️ Daily Sweep`;
    expect(isQueueBoardText(legacyStackBoard)).toBe(true);
    expect(isQueueBoardText(animatedStackBoard)).toBe(true);
    expect(isQueueBoardText(`${SPIN} **Running** (1)`)).toBe(true);
    expect(isQueueBoardText("⚙ **Running** (2)")).toBe(true);
    expect(isQueueBoardText(RUNNING_JOBS_BOARD_HEADER)).toBe(true);
    expect(isQueueBoardText(`${BOARD_RULE}\n${QUEUE_BOARD_HEADER}\n${BOARD_SUB}`)).toBe(true);
    expect(isQueueBoardText("⏳ **Queue**")).toBe(true);
    expect(isRunningBoardHeader(`${SPIN} **Running** (3)`)).toBe(true);
    expect(isRunningBoardHeader(RUNNING_JOBS_BOARD_HEADER)).toBe(true);
    expect(isRunningBoardHeader(QUEUE_BOARD_HEADER)).toBe(false);
    // Must not false-positive on mirrored status cards, Channel Guide, or prose mentioning Running jobs
    expect(isQueueBoardText("⚙️ **Running jobs** · working · started <t:1:R>")).toBe(false);
    expect(isQueueBoardText("⚙️ **Running jobs** looks wrong")).toBe(false);
    expect(isQueueBoardText(`${SPIN} **Running** (3) looks wrong`)).toBe(false);
    expect(isQueueBoardText(renderChannelGuide(["1001", "1002"]))).toBe(false);
    expect(isStatusCard(legacyStackBoard)).toBe(false);
    expect(isStatusCard(animatedStackBoard)).toBe(false);
    expect(isStatusCard(RUNNING_JOBS_BOARD_HEADER)).toBe(false);

    const live = buildStackLiveMap(
      [
        { id: "c-mirror", s: "running", job: "w1:p2" },
        { id: "c-done-turn", s: "running", job: "w1:p3" },
        { id: "c-boat", s: "running", job: "bx_sub" },
      ],
      {
        mcDir: "/tmp/none",
        entries: [
          sampleEntry({
            paneId: "w1:p2",
            tab: "c-mirror",
            channelId: "ch-1",
            progress: {
              startTs: 1000,
              lastTs: 2000,
              count: 5,
              steps: [],
              state: "working",
              lastTool: { ts: 2000, tool: "wait", intent: "", done: false },
              subagents: [
                { name: "goldfish", done: false, calls: 2, lastWrite: 2000 },
                { name: "finished-sub", done: true, calls: 1, lastWrite: 1500 },
              ],
            },
          }),
          sampleEntry({
            paneId: "w1:p3",
            tab: "c-done-turn",
            channelId: "ch-2",
            progress: {
              startTs: 1000,
              lastTs: 2000,
              count: 5,
              steps: [],
              state: "done",
              subagents: [{ name: "stale-sub", done: false, calls: 1, lastWrite: 1500 }],
            },
          }),
        ],
        herdrSnapshot: () => ({ boat: new Set(["bx_sub"]), boatModels: new Map() }),
        loadFeedFn: () => ({
          cards: {
            "c-boat": {
              card: "c-boat",
              host: "boat",
              ts: 2000,
              started: 1000,
              session: "boat-sess",
              tools: 5,
              files: [],
              event: "PreToolUse",
              tool: "wait",
              subagents: [
                { name: "boat-reviewer", done: false, calls: 3, lastWrite: 2000 },
                { name: "boat-old", done: true, calls: 1, lastWrite: 1500 },
              ],
            },
          },
        }),
      },
    );
    expect(live["c-mirror"]?.activeSubagents).toEqual(["goldfish"]);
    expect(live["c-done-turn"]?.activeSubagents).toBeUndefined();
    expect(live["c-boat"]?.activeSubagents).toEqual(["boat-reviewer"]);

    // Step 6 review: fe.event === "Stop" never leaks stale subagents into either working-turn fallback or !p branch
    const stopLive = buildStackLiveMap(
      [
        { id: "c-work-stopfe", s: "running", job: "w1:p4" },
        { id: "c-boat-stopfe", s: "running", job: "bx_stop" },
      ],
      {
        mcDir: "/tmp/none",
        entries: [
          sampleEntry({
            paneId: "w1:p4",
            tab: "c-work-stopfe",
            channelId: "ch-4",
            progress: { startTs: 1000, lastTs: 2000, count: 1, steps: [], state: "working" },
          }),
        ],
        herdrSnapshot: () => ({ boat: new Set(["bx_stop"]), boatModels: new Map() }),
        loadFeedFn: () => ({
          cards: {
            "c-work-stopfe": {
              card: "c-work-stopfe",
              host: "rig",
              ts: 2000,
              started: 1000,
              session: "s-work",
              tools: 2,
              files: [],
              tool: null,
              event: "Stop",
              subagents: [{ name: "stale-working-sub", done: false, calls: 1, lastWrite: 1500 }],
            },
            "c-boat-stopfe": {
              card: "c-boat-stopfe",
              host: "boat",
              ts: 2000,
              started: 1000,
              session: "s-boat",
              tools: 2,
              files: [],
              tool: null,
              event: "Stop",
              subagents: [{ name: "stale-boat-sub", done: false, calls: 1, lastWrite: 1500 }],
            },
          },
        }),
      },
    );
    expect(stopLive["c-work-stopfe"]?.activeSubagents).toBeUndefined();
    expect(stopLive["c-boat-stopfe"]?.activeSubagents).toBeUndefined();
  });

  test("stack-board-mq-format: fitBoardSections reserves Stats, Needs you, notices, and Dashboard bookend under 1900 chars with no duplicate overflow", () => {
    const SPIN = "<a:spin_gear:1450000000125829120>";
    const stackRunning = Array.from({ length: 12 }, (_, i) =>
      `${SPIN}🖥️<:prov_google:1450000001056964608>🚀 [Long Running Job Title ${i + 1}](<https://dash.example/chief/?item=job-${i + 1}>) · ${i + 1}m · [Chat](<https://discord.com/channels/1450000000033554432/15824993105144750${i}>)\n\u2003\u2003↳ 🤖 \`gemini-4-neon\` · 🛠️ \`bash\` (running) · ${i * 10 + 5} steps`,
    );
    const out = fitBoardSections({
      head: [BOARD_RULE, runningBoardHeader(12, SPIN), BOARD_SUB],
      stackRunning,
      stackTotalJobs: 12,
      scopedStats: ["\u200b", "📊 **Stats**", BOARD_SUB, "📋 **Planned:** 4 · ⛔ **Blocked:** 2 · 🗃️ **Backlog:** 3"],
      scopedNeedsYou: [
        "\u200b",
        "✍️ **Needs you** (2)",
        BOARD_SUB,
        "✍️ [Approve config](<https://dash.example/chief/?item=n1>) · 10m\n\u2003\u2003↳ 👉 1. Tap approve",
        "✍️ [Confirm target](<https://dash.example/chief/?item=n2>) · 5m\n\u2003\u2003↳ 👉 1. Confirm repo",
      ],
      notices: ["\u200b", "🔄 **Restart pending:** 1 update queued."],
      footer: [BOARD_RULE, "🗂️ [Dashboard](<https://dash.example/chief/>)", BOARD_RULE],
    }, 1900);

    expect(out.length).toBeLessThanOrEqual(1900);
    expect(out).toContain(`${SPIN} **Running** (12)`);
    // Exactly one `… N more` overflow marker
    expect(out.match(/… \d+ more/g)?.length).toBe(1);
    expect(out).toContain("📊 **Stats**");
    expect(out).toContain("✍️ **Needs you** (2)");
    expect(out).toContain("Restart pending");
    expect(out).toContain("🗂️ [Dashboard](<https://dash.example/chief/>)");
    expect(out.endsWith(BOARD_RULE)).toBe(true);

    // Long chatLines must never evict Restart pending or closing footer, and tight space must not emit an orphan stackHeader
    const chatHeavy = fitBoardSections({
      head: [BOARD_RULE, QUEUE_BOARD_HEADER, BOARD_SUB],
      chatLines: Array.from({ length: 25 }, (_, i) => `${i + 1}. Queued message ${"x".repeat(75)}`),
      stackHeader: ["\u200b", runningBoardHeader(2, SPIN), BOARD_SUB],
      stackRunning: stackRunning.slice(0, 2),
      stackTotalJobs: 2,
      notices: ["\u200b", "🔄 **Restart pending:** waiting for empty queue."],
      footer: [BOARD_RULE, "🗂️ [Dashboard](<https://dash.example/chief/>)", BOARD_RULE],
    }, 1900);
    expect(chatHeavy.length).toBeLessThanOrEqual(1900);
    expect(chatHeavy).toContain("Restart pending");
    expect(chatHeavy).toContain("🗂️ [Dashboard](<https://dash.example/chief/>)");
    expect(chatHeavy.endsWith(BOARD_RULE)).toBe(true);

    // Tight max clamp never exceeds max and never emits an orphan stackHeader without rows or overflow marker
    const tight = fitBoardSections({
      head: [BOARD_RULE, QUEUE_BOARD_HEADER, BOARD_SUB],
      stackHeader: ["\u200b", runningBoardHeader(3, SPIN), BOARD_SUB],
      stackRunning: stackRunning.slice(0, 3),
      stackTotalJobs: 3,
      notices: ["\u200b", "🔄 **Restart pending:** soon."],
      footer: [BOARD_RULE, "🗂️ [Dashboard](<https://dash.example/chief/>)", BOARD_RULE],
    }, 180);
    expect(tight.length).toBeLessThanOrEqual(180);
    expect(tight).not.toContain(runningBoardHeader(3, SPIN));
  });

  test("stack-board-mq-format: stripBoardAges, collectChannelGuideTargets, and findNewestNonGuide", () => {
    expect(stripBoardAges("Job · 5m · [Chat](<u1>)\nRestart (since 12m) (2h left)")).toBe(
      stripBoardAges("Job · 6m · [Chat](<u1>)\nRestart (since 13m) (1h left)"),
    );

    const targets = collectChannelGuideTargets(
      ["1001", "1002", " "],
      { "meta-dev": "2001", vertex: "2002", dup: "1002" },
      [{ channelIds: ["3001", "2001"] }, { channelIds: ["3002"] }, {}],
    );
    expect(targets).toEqual(["1001", "1002", "2001", "2002", "3001", "3002"]);

    const guideMsg = { id: "g1", author: { id: "bot" }, content: `${BOARD_RULE}\n${CHANNEL_GUIDE_HEAD}\n${BOARD_SUB}\n<#1001>\n${BOARD_RULE}` };
    const boardMsg = { id: "b1", author: { id: "bot" }, content: `${BOARD_RULE}\n<a:spin_gear:1> **Running** (1)\n${BOARD_SUB}` };
    const userMsg = { id: "u1", author: { id: "owner" }, content: "hello" };
    expect(findNewestNonGuide([guideMsg, boardMsg, userMsg], "bot", isChannelGuide)?.id).toBe("b1");
    expect(findNewestNonGuide([guideMsg], "bot", isChannelGuide)).toBeUndefined();
  });
});
