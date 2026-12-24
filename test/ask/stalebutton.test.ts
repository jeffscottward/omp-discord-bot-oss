import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ActionRowBuilder, ButtonBuilder, type ButtonInteraction, ButtonStyle, MessageFlags } from "discord.js";
import { AskStore } from "../../src/ask/ask.ts";
import { Approvals, closedLine } from "../../src/ask/approvals.ts";
import { ASK_AGAIN_PREFIX, ASK_CANCEL_PREFIX, pickedUpdate } from "../../src/ask/askrows.ts";
import { JANITOR_LINES, janitorTargets, THREAD_ARCHIVED } from "../../src/ask/buttonjanitor.ts";
import { clearStaleButtonTap, clearStaleModalTap, filledRepeatMessageIds } from "../../src/ask/stalebutton.ts";
import { CARD_DESTROY_OK_PREFIX, cardDestroyRow, handleCardDestroyButton } from "../../src/main/card-actions.ts";
import { finishDropMessage, finishPickupMessage, updatePickupCopiedMessage, type PickupChannelLike, type PickupMessageDeps } from "../../src/main/pickup-messages.ts";
import { SecretPickups } from "../../src/security/secretdrop.ts";
import { createEntry, movePending, readReceipt, writePosted } from "../../gate/queue.ts";

const makeRow = (buttons: { id: string; disabled?: boolean }[]) => ({
  type: 1,
  components: buttons.map((b) => ({ type: 2, style: 2, custom_id: b.id, label: b.id, ...(b.disabled ? { disabled: true } : {}) })),
});

describe("ux-audit-f: stale forms & buttons fixes", () => {
  test("SecretPickups.waitingMessageIds protects live pickups from buttonJanitor", () => {
    const pickups = new SecretPickups();
    const now = 1_000_000;
    const live = pickups.create({ name: "LIVE_KEY", value: "secret-1", ttlMs: 10 * 60_000, channelId: "ch1" }, now);
    const expired = pickups.create({ name: "EXP_KEY", value: "secret-2", ttlMs: 60_000, channelId: "ch1" }, now);
    const cleared = pickups.create({ name: "CLR_KEY", value: "secret-3", ttlMs: 10 * 60_000, channelId: "ch1" }, now);
    const unposted = pickups.create({ name: "UNP_KEY", value: "secret-4", ttlMs: 10 * 60_000, channelId: "ch1" }, now);
    if ("error" in live || "error" in expired || "error" in cleared || "error" in unposted) throw new Error("unexpected create error");

    pickups.setMessage(live.id, "msg-live");
    pickups.setMessage(expired.id, "msg-expired");
    pickups.setMessage(cleared.id, "msg-cleared");
    pickups.clear(cleared.id, now + 1000);

    const at = now + 2 * 60_000;
    const waiting = pickups.waitingMessageIds(at);
    expect(waiting).toEqual(["msg-live"]);

    const targets = janitorTargets({
      closedSets: [],
      openMessageIds: new Set(),
      posted: [],
      isPending: () => false,
      secretForms: [
        { channelId: "ch1", messageId: "msg-live" },
        { channelId: "ch1", messageId: "msg-expired" },
        { channelId: "ch1", messageId: "msg-cleared" },
      ],
      liveForms: new Set(waiting),
      done: new Set(),
      now: at,
    });
    expect(targets.map((t) => t.messageId)).toEqual(["msg-expired", "msg-cleared"]);
  });

  test("finishPickupMessage retains secret-forms entry on transient failure, drops on success/gone, and reopens archived threads", async () => {
    const removed: string[] = [];
    const logs: string[] = [];
    const baseDeps = (ch: PickupChannelLike | null): PickupMessageDeps => ({
      secretFormsFile: "/tmp/unused.json",
      secretDropOrigin: "https://rig.ts.net",
      privateChannel: async () => ch,
      log: (m) => logs.push(m),
      removeSecretFormFn: (_f, id) => removed.push(id),
    });

    // 1. Null channel (transient / not ready): must NOT remove from secret-forms.json
    await finishPickupMessage({ id: "p1", name: "K", chars: 8, channelId: "ch1", messageId: "m-null-ch" }, "expired", baseDeps(null));
    expect(removed).toEqual([]);

    // 2. Transient edit error (HTTP 500): must NOT remove from secret-forms.json
    const transientCh: PickupChannelLike = {
      messages: {
        edit: async () => {},
        delete: async () => {},
        fetch: async () => ({
          edit: async () => {
            throw new Error("500 Internal Server Error");
          },
        }),
      },
    };
    await finishPickupMessage({ id: "p2", name: "K", chars: 8, channelId: "ch1", messageId: "m-500" }, "cleared", baseDeps(transientCh));
    expect(removed).toEqual([]);

    // 3. Message already gone (Discord 10008): MUST remove from secret-forms.json
    const goneCh: PickupChannelLike = {
      messages: {
        edit: async () => {},
        delete: async () => {},
        fetch: async () => {
          throw Object.assign(new Error("Unknown Message"), { code: 10008 });
        },
      },
    };
    await finishPickupMessage({ id: "p3", name: "K", chars: 8, channelId: "ch1", messageId: "m-gone" }, "expired", baseDeps(goneCh));
    expect(removed).toEqual(["m-gone"]);

    // 4. Archived thread (Discord 50083): unarchives, edits, re-archives, and removes from secret-forms.json
    const archivedOps: string[] = [];
    let archived = true;
    const archivedCh: PickupChannelLike = {
      setArchived: async (v) => {
        archived = v;
        archivedOps.push(v ? "archive" : "unarchive");
      },
      messages: {
        edit: async () => {
          if (archived) throw Object.assign(new Error("Thread archived"), { code: THREAD_ARCHIVED });
          archivedOps.push("drop-edit");
        },
        delete: async () => {
          if (archived) throw Object.assign(new Error("Thread archived"), { code: THREAD_ARCHIVED });
          archivedOps.push("drop-delete");
        },
        fetch: async () => ({
          edit: async () => {
            if (archived) throw Object.assign(new Error("Thread archived"), { code: THREAD_ARCHIVED });
            archivedOps.push("pickup-edit");
          },
        }),
      },
    };
    await finishPickupMessage({ id: "p4", name: "K", chars: 8, channelId: "ch1", messageId: "m-arch" }, "cleared", baseDeps(archivedCh));
    expect(archivedOps).toEqual(["unarchive", "pickup-edit", "archive"]);
    expect(archived).toBe(true);
    expect(removed).toEqual(["m-gone", "m-arch"]);

    // 5. finishDropMessage also reopens archived threads on both received (edit) and expired (delete)
    archivedOps.length = 0;
    const okRecv = await finishDropMessage({ id: "d1", name: "K", chars: 8, channelId: "ch1", messageId: "m-d1" } as never, "received", baseDeps(archivedCh));
    const okExp = await finishDropMessage({ id: "d2", name: "K", chars: 8, channelId: "ch1", messageId: "m-d2" } as never, "expired", baseDeps(archivedCh));
    expect(okRecv).toBe(true);
    expect(okExp).toBe(true);
    expect(archivedOps).toEqual(["unarchive", "drop-edit", "archive", "unarchive", "drop-delete", "archive"]);
    expect(removed).toEqual(["m-gone", "m-arch", "m-d1", "m-d2"]);
  });

  test("handleCardDestroyButton does not resurrect closed ask-menu rows when destroy succeeds", async () => {
    const askRow = new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder().setCustomId("ask:s1:0:0").setLabel("1").setStyle(ButtonStyle.Primary),
      new ButtonBuilder().setCustomId("ask:s1:0:1").setLabel("2").setStyle(ButtonStyle.Secondary),
    );
    const cancelRow = new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder().setCustomId(`${ASK_CANCEL_PREFIX}s1`).setLabel("Cancel question").setStyle(ButtonStyle.Danger),
    );
    const edited: { components: ActionRowBuilder<ButtonBuilder>[] }[] = [];
    const followed: unknown[] = [];
    const interaction = {
      user: { id: "owner-1" },
      customId: `${CARD_DESTROY_OK_PREFIX}card-1`,
      message: {
        author: { id: "bot-1" },
        content: "Question?",
        components: [askRow, cancelRow, cardDestroyRow("card-1")],
      },
      deferUpdate: async () => {},
      editReply: async (b: { components: ActionRowBuilder<ButtonBuilder>[] }) => {
        edited.push(b);
      },
      followUp: async (b: unknown) => {
        followed.push(b);
      },
      reply: async () => {},
      update: async () => {},
    } as unknown as ButtonInteraction;

    await handleCardDestroyButton(interaction, {
      ownerId: "owner-1",
      botUserId: "bot-1",
      destroyCard: async (card) => ({ ok: true, card, message: `Destroyed ${card}` }),
    });

    expect(edited).toHaveLength(1);
    const rows = edited[0]!.components;
    expect(rows).toHaveLength(1);
    const btn = rows[0]!.toJSON().components[0];
    if (!btn || !("custom_id" in btn) || !("label" in btn)) throw new Error("expected button component");
    expect(btn.custom_id).toBe("carddestroy:card-1");
    expect(btn.disabled).toBe(true);
    expect(btn.label).toBe("Destroyed");
    expect(followed).toHaveLength(1);
  });

  test("clearStaleButtonTap strips dead buttons, respects keepKept, and falls back to reply on error", async () => {
    // 1. Plain strip with closing line
    const calls1: { op: string; arg: unknown }[] = [];
    const ok1 = await clearStaleButtonTap(
      {
        message: { content: "Route to stack?", components: [makeRow([{ id: "jobroute:1:job" }])] },
        update: async (arg) => void calls1.push({ op: "update", arg }),
        reply: async (arg) => void calls1.push({ op: "reply", arg }),
        followUp: async (arg) => void calls1.push({ op: "followUp", arg }),
      },
      { notice: "Expired.", line: "-# ⌛ Expired (bot restart)." },
    );
    expect(ok1).toBe(true);
    expect(calls1).toEqual([
      { op: "update", arg: { content: "Route to stack?\n-# ⌛ Expired (bot restart).", components: [] } },
      { op: "followUp", arg: { content: "Expired.", flags: MessageFlags.Ephemeral } },
    ]);

    // 2. keepKept preserves 🔁 Ask again while stripping stale ask buttons
    const calls2: { op: string; arg: { content?: string; components?: unknown[] } }[] = [];
    const ok2 = await clearStaleButtonTap(
      {
        message: {
          content: "Old menu",
          components: [makeRow([{ id: "ask:s1:0:0" }, { id: `${ASK_AGAIN_PREFIX}s1` }])],
        },
        update: async (arg) => void calls2.push({ op: "update", arg }),
        reply: async (arg) => void calls2.push({ op: "reply", arg }),
        followUp: async (arg) => void calls2.push({ op: "followUp", arg }),
      },
      { notice: "No longer open.", line: JANITOR_LINES.ask, keepKept: true },
    );
    expect(ok2).toBe(true);
    expect(calls2[0]!.arg.components).toEqual([
      makeRow([{ id: `${ASK_AGAIN_PREFIX}s1` }]),
    ]);

    // 3. keepKept when nothing is stale (already disabled) -> reply only, no update
    const calls3: { op: string; arg: unknown }[] = [];
    const ok3 = await clearStaleButtonTap(
      {
        message: { content: "Denied menu", components: [makeRow([{ id: "ask:s1:0:0", disabled: true }])] },
        update: async (arg) => void calls3.push({ op: "update", arg }),
        reply: async (arg) => void calls3.push({ op: "reply", arg }),
        followUp: async (arg) => void calls3.push({ op: "followUp", arg }),
      },
      { notice: "Already closed.", keepKept: true },
    );
    expect(ok3).toBe(false);
    expect(calls3).toEqual([{ op: "reply", arg: { content: "Already closed.", flags: MessageFlags.Ephemeral } }]);

    // 4. Failed update falls back cleanly to ephemeral reply
    const calls4: { op: string; arg: unknown }[] = [];
    const ok4 = await clearStaleButtonTap(
      {
        message: { content: "Deleted", components: [makeRow([{ id: "qr:n:a" }])] },
        update: async () => {
          throw new Error("Unknown Message");
        },
        reply: async (arg) => void calls4.push({ op: "reply", arg }),
        followUp: async (arg) => void calls4.push({ op: "followUp", arg }),
      },
      { notice: "Gone." },
    );
    expect(ok4).toBe(false);
    expect(calls4).toEqual([{ op: "reply", arg: { content: "Gone.", flags: MessageFlags.Ephemeral } }]);
  });

  test("clearStaleModalTap defers, edits message to clear buttons, and sends ephemeral followUp", async () => {
    const calls: { op: string; arg?: unknown }[] = [];
    const ok = await clearStaleModalTap(
      {
        message: {
          content: "Pane waiting",
          components: [makeRow([{ id: "qr:n:r" }])],
          edit: async (arg) => void calls.push({ op: "edit", arg }),
        },
        deferUpdate: async () => void calls.push({ op: "deferUpdate" }),
        reply: async (arg) => void calls.push({ op: "reply", arg }),
        followUp: async (arg) => void calls.push({ op: "followUp", arg }),
      },
      { notice: "Not open.", content: (c) => `${c}\n⌛ Closed.` },
    );
    expect(ok).toBe(true);
    expect(calls).toEqual([
      { op: "deferUpdate" },
      { op: "edit", arg: { content: "Pane waiting\n⌛ Closed.", components: [] } },
      { op: "followUp", arg: { content: "Not open.", flags: MessageFlags.Ephemeral } },
    ]);

    // Missing message falls back to ephemeral reply
    const callsNoMsg: { op: string; arg?: unknown }[] = [];
    const okNoMsg = await clearStaleModalTap(
      {
        message: null,
        deferUpdate: async () => void callsNoMsg.push({ op: "deferUpdate" }),
        reply: async (arg) => void callsNoMsg.push({ op: "reply", arg }),
        followUp: async (arg) => void callsNoMsg.push({ op: "followUp", arg }),
      },
      { notice: "Not open." },
    );
    expect(okNoMsg).toBe(false);
    expect(callsNoMsg).toEqual([{ op: "reply", arg: { content: "Not open.", flags: MessageFlags.Ephemeral } }]);
  });

  test("filledRepeatMessageIds identifies answered questions inside r.filled multi-question sets", () => {
    const dir = mkdtempSync(join(tmpdir(), "filled-repeat-"));
    try {
      const store = new AskStore(dir, 1000);
      const q1 = { id: "q1", question: "Ship to prod now?", options: ["Yes", "No"], multi: false };
      const q2 = { id: "q2", question: "Keep old backups?", options: ["Keep", "Drop"], multi: false };
      const sA = store.create("ch1", [q1], 1000);
      store.recordMessage(sA.setId, 0, "mA0");
      const sB = store.create("ch2", [q1, q2], 1001);
      store.recordMessage(sB.setId, 0, "mB0");
      store.recordMessage(sB.setId, 1, "mB1");

      const ans = store.answer(AskStore.customId(sA.setId, 0), ["0"], 1002);
      expect(typeof ans).toBe("object");
      const rep = store.answerRepeats(sA.setId, 1003);
      expect(rep.closed).toHaveLength(0);
      expect(rep.filled).toHaveLength(1);
      // Only Q1's message should be stripped; Q2 is still open!
      expect(filledRepeatMessageIds(rep.filled[0]!)).toEqual(["mB0"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Approvals.tick calls onClosed immediately when a receipt lands (e.g. !deny or expiry)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "approval-onclosed-"));
    try {
      const e = createEntry(dir, { command: "echo hi", cwd: "/tmp", reason: "test", channelId: "ch1", sessionKey: "s1", runId: "r1" });
      writePosted(dir, { id: e.id, hash: "h1", url: "https://discord.com/channels/1/ch1/999" });

      const closedEvents: { id: string; url?: string; status: string }[] = [];
      const sent: string[] = [];
      const mgr = new Approvals({
        queueDir: dir,
        log: () => {},
        privateChannel: async () => ({} as never),
        send: async (_ch, text) => {
          sent.push(text);
        },
        onClosed: async (p, r) => {
          closedEvents.push({ id: p.id, url: p.url, status: r.status });
        },
        herdr: () => ({ code: 0, out: "" }),
      });

      expect(mgr.deny(e.id, "owner (!deny)")).toBe("cancelled");
      await mgr.tick();

      expect(sent).toHaveLength(1);
      expect(closedEvents).toEqual([{ id: e.id, url: "https://discord.com/channels/1/ch1/999", status: "cancelled" }]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a withdrawn request never runs; its reason shows once (card triage-approvals-close-when-over)", async () => {
    for (const shown of [true, false]) {
      const dir = mkdtempSync(join(tmpdir(), "approval-withdraw-"));
      try {
        const e = createEntry(dir, { command: "echo hi", cwd: "/tmp", reason: "test", channelId: "ch1", sessionKey: "s1", runId: "r1" });
        writePosted(dir, { id: e.id, hash: "h1", url: "https://discord.com/channels/1/2/999" });
        const sent: string[] = [];
        const closed: unknown[] = [];
        const mgr = new Approvals({
          queueDir: dir,
          log: () => {},
          privateChannel: async () => ({}) as never,
          send: async (_ch, text) => void sent.push(text),
          onClosed: (_p, r) => (closed.push([r.status, r.detail, r.withdrawn]), shown),
          herdr: () => ({ code: 0, out: "" }),
        });
        expect(mgr.withdraw(e.id, "card `unit-x` is done")).toBe(true);
        expect([mgr.isPending(e.id), mgr.pendingSteps()]).toEqual([false, []]);
        expect(mgr.withdraw(e.id, "again")).toBe(false);
        await mgr.tick();
        await mgr.tick();
        expect(closed).toEqual([["cancelled", "card `unit-x` is done", true]]);
        expect(closedLine(readReceipt(dir, e.id))).toBe("-# ⌛ Closed by the bot: card `unit-x` is done. Nothing ran.");
        expect(closedLine(null)).toBe(JANITOR_LINES.approval);
        // The request message could not be edited: the thread gets the reason instead.
        expect(sent).toEqual(shown ? [] : [`🚫 Approval \`${e.id}\` cancelled: card \`unit-x\` is done. Nothing ran.`]);
        expect(mgr.takeResults("s1").join()).toContain("cancelled (card `unit-x` is done)");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  test("a request the owner approved first is not withdrawn", () => {
    const dir = mkdtempSync(join(tmpdir(), "approval-withdraw-late-"));
    try {
      const e = createEntry(dir, { command: "echo hi", cwd: "/tmp", reason: "test", channelId: "ch1", sessionKey: "s1", runId: "r1" });
      movePending(dir, e.id, "claimed");
      const mgr = new Approvals({ queueDir: dir, log: () => {}, privateChannel: async () => null, send: async () => {}, herdr: () => ({ code: 0, out: "" }) });
      expect(mgr.withdraw(e.id, "over")).toBe(false);
      expect(readReceipt(dir, e.id)).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("pickedUpdate keeps long modal answers within Discord 2000-char limit", () => {
    const longMenu = "❓ " + "x".repeat(1985);
    const upd = pickedUpdate(longMenu, "✅ ✏️ *My detailed custom answer*");
    expect(upd.content.length).toBeLessThanOrEqual(2000);
    expect(upd.content).toBe(longMenu);
    expect(upd.extra).toBe("✅ ✏️ *My detailed custom answer*");
  });

  test("clearStaleButtonTap and clearStaleModalTap skip editing already-stripped or all-disabled messages", async () => {
    for (const keepKept of [false, true]) {
      for (const comps of [[], [makeRow([{ id: "ask:s1:0:0", disabled: true }])]]) {
        const bCalls: string[] = [];
        const bOk = await clearStaleButtonTap(
          {
            message: { content: "Already answered", components: comps },
            update: async () => void bCalls.push("update"),
            reply: async () => void bCalls.push("reply"),
            followUp: async () => void bCalls.push("followUp"),
          },
          { notice: "Already closed.", line: JANITOR_LINES.ask, keepKept },
        );
        expect(bOk).toBe(false);
        expect(bCalls).toEqual(["reply"]);

        const mCalls: string[] = [];
        const mOk = await clearStaleModalTap(
          {
            message: {
              content: "Already answered",
              components: comps,
              edit: async () => void mCalls.push("edit"),
            },
            deferUpdate: async () => void mCalls.push("deferUpdate"),
            reply: async () => void mCalls.push("reply"),
            followUp: async () => void mCalls.push("followUp"),
          },
          { notice: "Already closed.", line: JANITOR_LINES.ask, keepKept },
        );
        expect(mOk).toBe(false);
        expect(mCalls).toEqual(["reply"]);
      }
    }
  });

  test("clearStaleModalTap handles deferUpdate rejection and msg.edit rejection cleanly", async () => {
    const deferFailCalls: string[] = [];
    const ok1 = await clearStaleModalTap(
      {
        message: {
          content: "Open",
          components: [makeRow([{ id: "qr:n:r" }])],
          edit: async () => void deferFailCalls.push("edit"),
        },
        deferUpdate: async () => {
          deferFailCalls.push("deferUpdate");
          throw new Error("Unknown interaction");
        },
        reply: async () => void deferFailCalls.push("reply"),
        followUp: async () => void deferFailCalls.push("followUp"),
      },
      { notice: "Expired." },
    );
    expect(ok1).toBe(false);
    expect(deferFailCalls).toEqual(["deferUpdate", "reply"]);

    const editFailCalls: string[] = [];
    const ok2 = await clearStaleModalTap(
      {
        message: {
          content: "Open",
          components: [makeRow([{ id: "qr:n:r" }])],
          edit: async () => {
            editFailCalls.push("edit");
            throw new Error("500");
          },
        },
        deferUpdate: async () => void editFailCalls.push("deferUpdate"),
        reply: async () => void editFailCalls.push("reply"),
        followUp: async () => void editFailCalls.push("followUp"),
      },
      { notice: "Expired." },
    );
    expect(ok2).toBe(false);
    expect(editFailCalls).toEqual(["deferUpdate", "edit", "followUp"]);
  });

  test("filledRepeatMessageIds skips open/clarify answers and AskStore.sweepRepeats returns filled sets", () => {
    expect(
      filledRepeatMessageIds({
        questions: [
          { id: "q1", question: "A?", options: ["1", "2"], multi: false },
          { id: "q2", question: "B?", options: ["1", "2"], multi: false },
          { id: "q3", question: "C?", options: ["1", "2"], multi: false },
        ],
        answers: {
          q1: ["Other: what do you mean?"], // open clarify answer -> must NOT strip
          q2: ["1"], // concrete answer -> strip
        },
        messageIds: { "0": "m0", "1": "m1", "2": "m2" },
      }),
    ).toEqual(["m1"]);

    const dir = mkdtempSync(join(tmpdir(), "sweep-repeats-filled-"));
    try {
      const store = new AskStore(dir, 1000);
      const q1 = { id: "q1", question: "Deploy now?", options: ["Yes", "No"], multi: false };
      const q2 = { id: "q2", question: "Purge cache?", options: ["Yes", "No"], multi: false };
      const sA = store.create("ch1", [q1], 1000);
      store.recordMessage(sA.setId, 0, "mA0");
      store.answer(AskStore.customId(sA.setId, 0), ["0"], 1001);
      // sB created after sA was answered (simulating startup / periodic sweep)
      const sB = store.create("ch2", [q1, q2], 1002);
      store.recordMessage(sB.setId, 0, "mB0");
      store.recordMessage(sB.setId, 1, "mB1");

      const swept = store.sweepRepeats(1003);
      expect(swept.closed).toHaveLength(0);
      expect(swept.filled).toHaveLength(1);
      expect(filledRepeatMessageIds(swept.filled[0]!)).toEqual(["mB0"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("finishPickupMessage re-archives thread even when retry fails, and updatePickupCopiedMessage skips expired pickups", async () => {
    const removed: string[] = [];
    const ops: string[] = [];
    let archived = true;
    const makeArchivedCh = (retryErr: Error): PickupChannelLike => ({
      setArchived: async (v) => {
        archived = v;
        ops.push(v ? "archive" : "unarchive");
      },
      messages: {
        edit: async () => {},
        delete: async () => {},
        fetch: async () => ({
          edit: async () => {
            if (archived) throw Object.assign(new Error("Archived"), { code: THREAD_ARCHIVED });
            throw retryErr;
          },
        }),
      },
    });
    const makeDeps = (ch: PickupChannelLike, nowMs = 1_000_000): PickupMessageDeps => ({
      secretFormsFile: "/tmp/unused.json",
      secretDropOrigin: "https://rig.ts.net",
      privateChannel: async () => ch,
      log: () => {},
      now: () => nowMs,
      removeSecretFormFn: (_f, id) => removed.push(id),
    });

    // Transient retry failure -> thread re-archived, form retained for janitor
    await finishPickupMessage({ id: "p1", name: "K", chars: 8, channelId: "ch1", messageId: "m-trans" }, "expired", makeDeps(makeArchivedCh(new Error("500"))));
    expect(ops).toEqual(["unarchive", "archive"]);
    expect(archived).toBe(true);
    expect(removed).toEqual([]);

    // 10008 retry failure -> thread re-archived, form removed
    ops.length = 0;
    await finishPickupMessage(
      { id: "p2", name: "K", chars: 8, channelId: "ch1", messageId: "m-gone" },
      "expired",
      makeDeps(makeArchivedCh(Object.assign(new Error("Unknown Message"), { code: 10008 }))),
    );
    expect(ops).toEqual(["unarchive", "archive"]);
    expect(archived).toBe(true);
    expect(removed).toEqual(["m-gone"]);

    // updatePickupCopiedMessage must bail when now >= expiresAt so it never re-attaches a dead button
    let copiedEdited = false;
    const copyCh: PickupChannelLike = {
      messages: {
        edit: async () => {},
        delete: async () => {},
        fetch: async () => ({
          edit: async () => {
            copiedEdited = true;
          },
        }),
      },
    };
    await updatePickupCopiedMessage(
      { id: "p3", name: "K", expiresAt: 1_000_000, copies: 1, state: "waiting", channelId: "ch1", messageId: "m-exp" },
      makeDeps(copyCh, 1_000_000),
    );
    expect(copiedEdited).toBe(false);
  });

  test("Approvals.tick prevents re-entrancy when onClosed is slow", async () => {
    const dir = mkdtempSync(join(tmpdir(), "approval-reentrant-"));
    try {
      const e = createEntry(dir, { command: "echo hi", cwd: "/tmp", reason: "test", channelId: "ch1", sessionKey: "s1", runId: "r1" });
      writePosted(dir, { id: e.id, hash: "h1", url: "https://discord.com/channels/1/ch1/999" });

      const gate = Promise.withResolvers<void>();
      let sends = 0;
      let closes = 0;
      const mgr = new Approvals({
        queueDir: dir,
        log: () => {},
        privateChannel: async () => ({} as never),
        send: async () => {
          sends++;
        },
        onClosed: async () => {
          closes++;
          await gate.promise;
        },
        herdr: () => ({ code: 0, out: "" }),
      });

      expect(mgr.deny(e.id, "owner (!deny)")).toBe("cancelled");
      const first = mgr.tick();
      const second = mgr.tick(); // concurrent 2s poll while onClosed is still pending
      await second;
      gate.resolve();
      await first;

      expect(sends).toBe(1);
      expect(closes).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  test("finishPickupMessage removes form when fetch returns null, and finishDropMessage handles expired/50083/transient/gone", async () => {
    const removed: string[] = [];
    const logs: string[] = [];
    const makeDeps = (ch: PickupChannelLike | null): PickupMessageDeps => ({
      secretFormsFile: "/tmp/unused.json",
      secretDropOrigin: "https://rig.ts.net",
      privateChannel: async () => ch,
      log: (m) => logs.push(m),
      now: () => 1_000_000,
      removeSecretFormFn: (_f, id) => removed.push(id),
    });

    // 1. finishPickupMessage when fetch returns null -> form dropped
    const nullFetchCh: PickupChannelLike = {
      messages: { edit: async () => {}, delete: async () => {}, fetch: async () => null },
    };
    await finishPickupMessage({ id: "p-null", name: "K", chars: 8, channelId: "ch1", messageId: "m-null" }, "cleared", makeDeps(nullFetchCh));
    expect(removed).toEqual(["m-null"]);

    // 2. finishDropMessage expired on archived thread (50083) -> unarchives, deletes, re-archives, drops form
    removed.length = 0;
    let archived = true;
    let deletedId = "";
    const dropArchivedCh: PickupChannelLike = {
      setArchived: async (v) => {
        archived = v;
      },
      messages: {
        edit: async () => {},
        delete: async (id) => {
          if (archived) throw Object.assign(new Error("Thread archived"), { code: THREAD_ARCHIVED });
          deletedId = id;
        },
        fetch: async () => null,
      },
    };
    const ok = await finishDropMessage(
      { id: "d1", name: "API_KEY", chars: 12, channelId: "ch1", messageId: "m-drop-exp" } as never,
      "expired",
      makeDeps(dropArchivedCh),
    );
    expect(ok).toBe(true);
    expect(deletedId).toBe("m-drop-exp");
    expect(archived).toBe(true);
    expect(removed).toEqual(["m-drop-exp"]);

    // 3. finishDropMessage transient error -> retains form and returns false
    removed.length = 0;
    const transientDropCh: PickupChannelLike = {
      messages: {
        edit: async () => {
          throw new Error("503 Unavailable");
        },
        delete: async () => {},
        fetch: async () => null,
      },
    };
    const okTransient = await finishDropMessage(
      { id: "d2", name: "API_KEY", chars: 12, channelId: "ch1", messageId: "m-drop-trans" } as never,
      "received",
      makeDeps(transientDropCh),
    );
    expect(okTransient).toBe(false);
    expect(removed).toEqual([]);

    // 4. finishDropMessage gone (10008) -> drops form and returns false
    const goneDropCh: PickupChannelLike = {
      messages: {
        edit: async () => {},
        delete: async () => {
          throw Object.assign(new Error("Unknown Message"), { code: 10008 });
        },
        fetch: async () => null,
      },
    };
    const okGone = await finishDropMessage(
      { id: "d3", name: "API_KEY", chars: 12, channelId: "ch1", messageId: "m-drop-gone" } as never,
      "expired",
      makeDeps(goneDropCh),
    );
    expect(okGone).toBe(false);
    expect(removed).toEqual(["m-drop-gone"]);
    expect(logs.some((l) => l.includes("secret-drop message"))).toBe(true);
  });
});
