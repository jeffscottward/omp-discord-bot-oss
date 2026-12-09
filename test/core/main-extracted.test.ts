import { describe, expect, test } from "bun:test";
import type { ButtonInteraction } from "discord.js";
import { buildStackLiveMap, buildSubQueueRows, toActionRows } from "../../src/main/board-helpers.ts";
import {
  CARD_DESTROY_NO_PREFIX,
  CARD_DESTROY_OK_PREFIX,
  CARD_DESTROY_PREFIX,
  cardDestroyRow,
  handleCardDestroyButton,
  handleRetryButton,
  handleStopButton,
  replaceDestroyRow,
  runFmDestroy,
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
  };
  const i = {
    user: { id: "owner-1" },
    channelId: "ch-1",
    customId: "test:1",
    message: { author: { id: "bot-1" }, content: "Original", components: [] as unknown[] },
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
      fmDir: "/tmp/nonexistent-fm",
      boatBin: "boat",
      readBoatLedgerText: () => "",
      loadFeedFn: () => ({ cards: {} }),
      psOutput: () => " 4321 python3 scripts/fm-boat-worker --card card-a --pane w1:p1\n",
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
      fmDir: "/tmp/none",
      itemsFile: "/tmp/none/items.json",
      noPings: { allowedMentions: { parse: [] } },
      quickReplyAllowed: () => true,
      herdrOn: async () => ({ code: 0, out: "hello\n".repeat(450) }),
      boatStopper: createBoatStopper({
        mirror,
        fmDir: "/tmp/none",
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
      fmDir: "/tmp/none",
      itemsFile: "/tmp/none/items.json",
      noPings: { allowedMentions: { parse: [] } },
      quickReplyAllowed: () => true,
      herdrOn: async () => ({ code: 0, out: "last pane line" }),
      boatStopper: createBoatStopper({
        mirror,
        fmDir: "/tmp/none",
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
      fmDir: "/tmp/none",
      itemsFile: "/tmp/none/items.json",
      noPings: { allowedMentions: { parse: [] } },
      quickReplyAllowed: () => true,
      herdrOn: async () => ({ code: 0, out: "" }),
      boatStopper: createBoatStopper({
        mirror,
        fmDir: "/tmp/none",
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
});

describe("src/main/card-actions.ts", () => {
  test("runFmDestroy validates card id, handles success JSON, error JSON, and malformed output", async () => {
    expect((await runFmDestroy("../bad", "x")).ok).toBe(false);

    let scheduled = 0;
    const ok = await runFmDestroy("demo-card", "cleanup", {
      onDestroyed: () => scheduled++,
      spawnCmd: async () => ({ exitCode: 0, out: '{"ok":true,"card":"demo-card","title":"Demo"}\n', err: "" }),
    });
    expect(ok.ok).toBe(true);
    expect(ok.message).toBe("Destroyed demo-card: Demo");
    expect(scheduled).toBe(1);

    const errJson = await runFmDestroy("demo-card", "cleanup", {
      spawnCmd: async () => ({ exitCode: 1, out: '{"ok":false,"error":"locked"}\n', err: "" }),
    });
    expect(errJson).toEqual({ ok: false, card: "demo-card", message: "locked" });

    const badJson = await runFmDestroy("demo-card", "cleanup", {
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
      retryJobs,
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
    expect(retryJobs.size).toBe(0);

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

  test("toActionRows, buildStackLiveMap, and buildSubQueueRows cover empty, buttons, and select modes", () => {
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
        fmDir: "/tmp/none",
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
    const btnRows = buildSubQueueRows({
      mode: "buttons",
      rows: [
        { cardId: "c1", inspectCustomId: "ji:card:c1", inspectLabel: "Inspect c1", stopCustomId: "ps:rig:w1:p2", stopLabel: "Stop c1" },
      ],
    });
    expect(btnRows).toHaveLength(1);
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
});
