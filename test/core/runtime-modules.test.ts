import { describe, expect, it } from "bun:test";
import { TurboLogHub } from "../../src/core/turbo-log.ts";
import {
  DEFAULT_AUTO_BURST_LIMIT,
  countPriorAutoDecisions,
  evaluateAutoRepeat,
  type AutoDecisionRecordLike,
} from "../../src/runtime/auto-decider-runtime.ts";
import {
  botMachines,
  createBotMachinesRuntime,
  getBotRegistry,
  getBotStatecharts,
  subscribeBotState,
} from "../../src/runtime/bot-machines.ts";
import {
  hasFirstmateActiveJobs,
  isFirstmateJobKey,
  resolveStopChannelId,
  selectHardPauseTargets,
  selectYieldableJobs,
  type PauseJobLike,
} from "../../src/runtime/pause-yield.ts";
import {
  finalizeStatusChrome,
  finalizeStatusChromeBatch,
  formatTerminalChromeLine,
  type ChromeKind,
  type ChromeOutcome,
  type StatusChromeMessage,
} from "../../src/runtime/working-chrome.ts";

function createTestHub(): TurboLogHub {
  return new TurboLogHub({ console: false, diskPath: null, maxEntries: 500 });
}

interface MockChromeMsg extends StatusChromeMessage {
  editCalls: Array<{ content?: string; components: [] }>;
  deleteCalls: number;
}

function makeMockMsg(opts: {
  id?: string;
  channelId?: string;
  content?: string;
  failEdit?: Error;
  failDelete?: Error;
} = {}): MockChromeMsg {
  const editCalls: Array<{ content?: string; components: [] }> = [];
  const msg: MockChromeMsg = {
    id: opts.id ?? "msg-100",
    channelId: opts.channelId ?? "ch-general",
    content: opts.content ?? "⚙️ Working…",
    editCalls,
    deleteCalls: 0,
    async edit(p) {
      editCalls.push(p);
      if (opts.failEdit) throw opts.failEdit;
      return msg;
    },
    async delete() {
      msg.deleteCalls++;
      if (opts.failDelete) throw opts.failDelete;
      return msg;
    },
  };
  return msg;
}

describe("src/runtime/pause-yield.ts", () => {
  const FM = "1450000000025165824";

  it("isFirstmateJobKey matches bare, mirror-, voice-, and scoped keys while rejecting collisions", () => {
    expect(isFirstmateJobKey(FM, FM)).toBe(true);
    expect(isFirstmateJobKey(`mirror-${FM}`, FM)).toBe(true);
    expect(isFirstmateJobKey(`voice-${FM}`, FM)).toBe(true);
    expect(isFirstmateJobKey(`${FM}:stack`, FM)).toBe(true);
    expect(isFirstmateJobKey(`mirror-${FM}:stack`, FM)).toBe(true);
    expect(isFirstmateJobKey(`voice-${FM}:call`, FM)).toBe(true);

    // Must never false-match longer snowflakes sharing a prefix or other channels
    expect(isFirstmateJobKey(`${FM}9`, FM)).toBe(false);
    expect(isFirstmateJobKey(`mirror-${FM}9`, FM)).toBe(false);
    expect(isFirstmateJobKey("mirror-100000000000000014", FM)).toBe(false);
    expect(isFirstmateJobKey("dm-999999999", FM)).toBe(false);
    expect(isFirstmateJobKey(`dm-${FM}`, FM)).toBe(false);
    expect(isFirstmateJobKey("", FM)).toBe(false);
    expect(isFirstmateJobKey(`mirror-${FM}`, "")).toBe(false);
    expect(isFirstmateJobKey(`mirror-${FM}`, "   ")).toBe(false);
  });

  it("resolveStopChannelId prefers jobKeys map and falls back to stripping mirror-/voice-/dm-", () => {
    const jobKeys = new Map<number, string>([
      [1, "100000000000000014"],
      [2, ""],
    ]);

    expect(resolveStopChannelId(1, "mirror-999999999999999999", jobKeys)).toBe(
      "100000000000000014",
    );
    // Empty mapped string falls back safely to stripped queueKey
    expect(resolveStopChannelId(2, "mirror-100000000000000013", jobKeys)).toBe(
      "100000000000000013",
    );
    expect(resolveStopChannelId(3, "voice-100000000000000012", jobKeys)).toBe(
      "100000000000000012",
    );
    expect(resolveStopChannelId(4, "dm-100000000000000011", jobKeys)).toBe(
      "100000000000000011",
    );
    expect(resolveStopChannelId(5, "100000000000000015", jobKeys)).toBe(
      "100000000000000015",
    );
  });

  it("hasFirstmateActiveJobs detects active FIRSTMATE jobs across mirror/voice/bare keys", () => {
    const hub = createTestHub();
    const otherJobs: PauseJobLike[] = [
      { id: 10, key: "mirror-100000000000000014", label: "#dev" },
      { id: 11, key: "dm-55555555", label: "DM" },
    ];
    expect(hasFirstmateActiveJobs(otherJobs, FM, new Map(), hub)).toBe(false);

    const fmMirror: PauseJobLike[] = [
      ...otherJobs,
      { id: 12, key: `mirror-${FM}`, label: "#firstmate" },
    ];
    expect(hasFirstmateActiveJobs(fmMirror, FM, new Map(), hub)).toBe(true);

    const fmVoice: PauseJobLike[] = [{ id: 13, key: `voice-${FM}`, label: "voice" }];
    expect(hasFirstmateActiveJobs(fmVoice, FM, new Map(), hub)).toBe(true);

    // Empty firstmateChannelId warns and returns false
    expect(hasFirstmateActiveJobs(fmMirror, "", new Map(), hub)).toBe(false);
    expect(hub.query({ level: "WARN", q: "no-firstmate-id" }).length).toBe(1);
    expect(hub.query({ level: "INFO", q: "firstmate-busy" }).length).toBe(2);
  });

  it("selectHardPauseTargets protects all FIRSTMATE jobs and resolves true stopChannelId", () => {
    const hub = createTestHub();
    const running: PauseJobLike[] = [
      { id: 1, key: `mirror-${FM}`, label: "FIRSTMATE mirror" },
      { id: 2, key: `voice-${FM}`, label: "FIRSTMATE voice" },
      { id: 3, key: FM, label: "FIRSTMATE bare" },
      { id: 4, key: "mirror-200000000000000001", label: "worker-a" },
      { id: 5, key: "mirror-200000000000000002", label: "worker-b (no jobKeys entry)" },
      { id: 6, key: "thread-300000000000000003", label: "thread-c" },
    ];
    const jobKeys = new Map<number, string>([
      [1, FM],
      [4, "200000000000000001"],
      [6, "thread-300000000000000003"],
    ]);

    const res = selectHardPauseTargets(running, {
      firstmateChannelId: FM,
      jobKeys,
      reason: "owner pause sk-ant-secretvalue1234567890",
      hub,
    });

    expect(res.skipped.map((s) => s.jobId)).toEqual([1, 2, 3]);
    expect(res.skipped.every((s) => s.reason === "firstmate-protected")).toBe(true);

    expect(res.targets).toEqual([
      {
        jobId: 4,
        queueKey: "mirror-200000000000000001",
        stopChannelId: "200000000000000001",
        label: "worker-a",
      },
      {
        jobId: 5,
        queueKey: "mirror-200000000000000002",
        stopChannelId: "200000000000000002",
        label: "worker-b (no jobKeys entry)",
      },
      {
        jobId: 6,
        queueKey: "thread-300000000000000003",
        stopChannelId: "thread-300000000000000003",
        label: "thread-c",
      },
    ]);

    // Turbo logs recorded for every decision + fallback strip warning + secret redacted
    const logs = hub.query({ limit: 50 });
    expect(logs.some((e) => e.label === "hard-pause:skip-firstmate")).toBe(true);
    expect(logs.some((e) => e.label === "hard-pause:select-target")).toBe(true);
    expect(logs.some((e) => e.label === "hard-pause:select-fallback-strip" && e.level === "WARN")).toBe(true);
    expect(logs.some((e) => e.label === "hard-pause:summary")).toBe(true);
    const serialized = JSON.stringify(logs);
    expect(serialized).not.toContain("sk-ant-secretvalue1234567890");
    expect(serialized).toContain("mirror-200000000000000001");
  });

  it("selectYieldableJobs protects FIRSTMATE and trading jobs while selecting non-trading jobs", () => {
    const hub = createTestHub();
    const jobs: PauseJobLike[] = [
      { id: 10, key: `mirror-${FM}`, label: "firstmate" },
      { id: 11, key: "mirror-trading-ch", label: "ibkr-positions", isTrading: true },
      { id: 12, key: "mirror-copytrade-ch", label: "copytrade-desk" },
      { id: 13, key: "mirror-dev-ch", label: "refactor-task" },
    ];
    const jobKeys = new Map<number, string>([
      [10, FM],
      [11, "trading-ch"],
      [12, "copytrade-ch"],
      [13, "dev-ch"],
    ]);

    const res = selectYieldableJobs(jobs, {
      firstmateChannelId: FM,
      jobKeys,
      isTradingJob: (_job, ch) => ch === "copytrade-ch",
      dryRun: true,
      hub,
    });

    expect(res.firstmateActive).toBe(true);
    expect(res.yieldable).toEqual([
      {
        jobId: 13,
        queueKey: "mirror-dev-ch",
        stopChannelId: "dev-ch",
        label: "refactor-task",
      },
    ]);
    expect(res.skipped).toEqual([
      {
        jobId: 10,
        queueKey: `mirror-${FM}`,
        stopChannelId: FM,
        reason: "firstmate-protected",
      },
      {
        jobId: 11,
        queueKey: "mirror-trading-ch",
        stopChannelId: "trading-ch",
        reason: "trading-protected",
      },
      {
        jobId: 12,
        queueKey: "mirror-copytrade-ch",
        stopChannelId: "copytrade-ch",
        reason: "trading-protected",
      },
    ]);

    const logs = hub.query({ limit: 50 });
    expect(logs.some((e) => e.label === "ibkr-yield:skip-firstmate")).toBe(true);
    expect(logs.some((e) => e.label === "ibkr-yield:skip-trading")).toBe(true);
    expect(logs.some((e) => e.label === "ibkr-yield:select-yieldable")).toBe(true);
    expect(logs.some((e) => e.label === "ibkr-yield:summary")).toBe(true);
  });
});

describe("src/runtime/working-chrome.ts", () => {
  const FM = "1450000000025165824";
  const OTHER = "100000000000000014";

  it("NEVER calls .delete() in FIRSTMATE across all 4 cleanup kinds and all 7 outcomes", async () => {
    const hub = createTestHub();
    const kinds: ChromeKind[] = ["working", "queued", "check"];
    const outcomes: ChromeOutcome[] = [
      "done",
      "stopped",
      "failed",
      "timed_out",
      "idle_timed_out",
      "cancelled",
      "replaced",
    ];

    for (const kind of kinds) {
      for (const outcome of outcomes) {
        const msg = makeMockMsg({ id: `${kind}-${outcome}`, channelId: FM });
        const result = await finalizeStatusChrome(msg, {
          channelId: FM,
          firstmateChannelId: FM,
          outcome,
          kind,
          hub,
        });
        expect(result).toBe("edited");
        expect(msg.deleteCalls).toBe(0);
        expect(msg.editCalls.length).toBe(1);
        expect(msg.editCalls[0]!.components).toEqual([]);
        expect(msg.editCalls[0]!.content).toBe(formatTerminalChromeLine({ kind, outcome }));
      }
    }
  });

  it("protects FIRSTMATE even if opts.channelId differs while msg.channelId matches FIRSTMATE", async () => {
    const hub = createTestHub();
    const msg = makeMockMsg({ id: "fm-late", channelId: FM });

    const result = await finalizeStatusChrome(msg, {
      channelId: OTHER,
      firstmateChannelId: FM,
      outcome: "done",
      kind: "working",
      summary: "late-landing finishedJobs",
      hub,
    });

    expect(result).toBe("edited");
    expect(msg.deleteCalls).toBe(0);
    expect(msg.editCalls.length).toBe(1);
    expect(msg.editCalls[0]!.components).toEqual([]);
    expect(msg.editCalls[0]!.content).toContain("late-landing finishedJobs");
  });

  it("logs error via safeStepEffect and returns 'failed' when FIRSTMATE edit fails (never deletes)", async () => {
    const hub = createTestHub();
    const msg = makeMockMsg({
      id: "fm-err",
      channelId: FM,
      failEdit: new Error("Discord 50001 Missing Access sk-ant-secretvalue1234567890"),
    });

    const result = await finalizeStatusChrome(msg, {
      channelId: FM,
      firstmateChannelId: FM,
      outcome: "failed",
      kind: "working",
      jobId: 42,
      hub,
    });

    expect(result).toBe("failed");
    expect(msg.deleteCalls).toBe(0);
    expect(msg.editCalls.length).toBe(1);

    const errLogs = hub.query({ level: "ERROR", jobId: "42" });
    expect(errLogs.length).toBeGreaterThanOrEqual(1);
    expect(JSON.stringify(errLogs)).not.toContain("sk-ant-secretvalue1234567890");
    expect(hub.query({ level: "WARN", q: "failed-firstmate" }).length).toBe(1);
  });

  it("deletes status chrome outside FIRSTMATE and falls back to in-place edit if delete fails", async () => {
    const hub = createTestHub();

    // Happy path: delete succeeds
    const okMsg = makeMockMsg({ id: "dev-1", channelId: OTHER });
    expect(
      await finalizeStatusChrome(okMsg, {
        channelId: OTHER,
        firstmateChannelId: FM,
        outcome: "done",
        kind: "working",
        hub,
      }),
    ).toBe("deleted");
    expect(okMsg.deleteCalls).toBe(1);
    expect(okMsg.editCalls.length).toBe(0);

    // Fallback path: delete throws -> edit strips buttons
    const fallbackMsg = makeMockMsg({
      id: "dev-2",
      channelId: OTHER,
      failDelete: new Error("Unknown Message 10008"),
    });
    expect(
      await finalizeStatusChrome(fallbackMsg, {
        channelId: OTHER,
        firstmateChannelId: FM,
        outcome: "cancelled",
        kind: "queued",
        summary: "User tapped Cancel",
        hub,
      }),
    ).toBe("edited");
    expect(fallbackMsg.deleteCalls).toBe(1);
    expect(fallbackMsg.editCalls.length).toBe(1);
    expect(fallbackMsg.editCalls[0]!.components).toEqual([]);
    expect(fallbackMsg.editCalls[0]!.content).toContain("User tapped Cancel");
    expect(hub.query({ level: "WARN", q: "working-chrome:delete:queued" }).length).toBe(1);

    // Double failure: both delete and edit fail -> returns "failed", both logged
    const doubleFailMsg = makeMockMsg({
      id: "dev-3",
      channelId: OTHER,
      failDelete: new Error("delete denied"),
      failEdit: new Error("edit denied"),
    });
    expect(
      await finalizeStatusChrome(doubleFailMsg, {
        channelId: OTHER,
        firstmateChannelId: FM,
        outcome: "timed_out",
        kind: "check",
        hub,
      }),
    ).toBe("failed");
    expect(doubleFailMsg.deleteCalls).toBe(1);
    expect(doubleFailMsg.editCalls.length).toBe(1);
    expect(hub.query({ level: "ERROR", q: "delete-fallback-edit" }).length).toBe(1);
  });

  it("returns 'noop' for null/undefined messages, redacts summaries, and handles batches", async () => {
    const hub = createTestHub();
    expect(
      await finalizeStatusChrome(null, {
        channelId: FM,
        firstmateChannelId: FM,
        outcome: "done",
        kind: "working",
        hub,
      }),
    ).toBe("noop");
    expect(
      await finalizeStatusChrome(undefined, {
        channelId: OTHER,
        firstmateChannelId: FM,
        outcome: "done",
        kind: "queued",
        hub,
      }),
    ).toBe("noop");

    const line = formatTerminalChromeLine({
      kind: "working",
      outcome: "done",
      summary: "acct U1234567 token sk-ant-secretvalue1234567890 " + "x".repeat(2500),
    });
    expect(line).not.toContain("U1234567");
    expect(line).not.toContain("sk-ant-secretvalue1234567890");
    expect(line).toContain("[REDACTED-ACCOUNT]");
    expect(line).toContain("[REDACTED-SECRET]");
    expect(line.length).toBeLessThanOrEqual(1950);

    const fmChecks = [makeMockMsg({ channelId: FM }), null, makeMockMsg({ channelId: FM })];
    const batchResults = await finalizeStatusChromeBatch(fmChecks, {
      channelId: FM,
      firstmateChannelId: FM,
      outcome: "done",
      kind: "check",
      hub,
    });
    expect(batchResults).toEqual(["edited", "noop", "edited"]);
    expect(fmChecks[0]!.deleteCalls).toBe(0);
    expect(fmChecks[2]!.deleteCalls).toBe(0);
  });
});

describe("src/runtime/auto-decider-runtime.ts", () => {
  it("evaluates burst limit, first occurrence, single repeat warn-and-record, and loop-breaking escalation", () => {
    const hub = createTestHub();

    // Burst limit reached (>= 12 by default) always escalates
    const burstHit = evaluateAutoRepeat({
      priorAutoCount: 0,
      sameChoiceWithin24h: false,
      burstCount: DEFAULT_AUTO_BURST_LIMIT,
      channelId: "ch-1",
      cardId: "unit-firstmate-index-path",
      hub,
    });
    expect(burstHit).toEqual({
      action: "escalate_owner",
      reason: "auto-decide burst limit reached",
    });

    // Custom burstLimit respected
    expect(
      evaluateAutoRepeat({
        priorAutoCount: 0,
        sameChoiceWithin24h: false,
        burstCount: 3,
        burstLimit: 3,
        hub,
      }).action,
    ).toBe("escalate_owner");
    expect(
      evaluateAutoRepeat({
        priorAutoCount: 0,
        sameChoiceWithin24h: false,
        burstCount: 2,
        burstLimit: 3,
        hub,
      }).action,
    ).toBe("proceed");

    // No identical choice within 24h -> proceed
    expect(
      evaluateAutoRepeat({
        priorAutoCount: 0,
        sameChoiceWithin24h: false,
        burstCount: 1,
        hub,
      }).action,
    ).toBe("proceed");

    // First repeat within 24h -> warn_once_and_record
    expect(
      evaluateAutoRepeat({
        priorAutoCount: 1,
        sameChoiceWithin24h: true,
        burstCount: 1,
        choice: "Done, try again",
        hub,
      }).action,
    ).toBe("warn_once_and_record");

    // Second+ repeat within 24h -> escalate_owner (breaks 24h spin loop!)
    const escalated = evaluateAutoRepeat({
      priorAutoCount: 2,
      sameChoiceWithin24h: true,
      burstCount: 2,
      choice: "Done, try again",
      hub,
    });
    expect(escalated.action).toBe("escalate_owner");
    expect(escalated.reason).toContain("priorAutoCount=2");

    // Every evaluation emitted structured Turbo logs
    const logs = hub.query({ limit: 50 });
    expect(logs.length).toBe(6);
    expect(logs.some((e) => e.label === "auto-decide:escalate-burst" && e.level === "WARN")).toBe(true);
    expect(logs.some((e) => e.label === "auto-decide:proceed" && e.level === "INFO")).toBe(true);
    expect(logs.some((e) => e.label === "auto-decide:warn-once-and-record" && e.level === "WARN")).toBe(true);
    expect(logs.some((e) => e.label === "auto-decide:escalate-repeat-loop" && e.level === "WARN")).toBe(true);
  });

  it("breaks the live unit-firstmate-index-path 'Done, try again' 24h loop end-to-end", () => {
    const hub = createTestHub();
    const baseNow = 1_763_900_000_000;
    const channelId = "1450000000025165824";
    const cardId = "unit-firstmate-index-path";
    const questionKey = "index path failed retry?";
    const choice = "Done, try again";

    const log: AutoDecisionRecordLike[] = [
      // Stale entry (>24h ago) and reversed entry must NOT count
      {
        at: baseNow - 25 * 3600_000,
        kind: "pick",
        channelId,
        card: cardId,
        key: questionKey,
        choice,
      },
      {
        at: baseNow - 10 * 60_000,
        kind: "pick",
        channelId,
        card: cardId,
        key: questionKey,
        choice,
        reversedAt: baseNow - 5 * 60_000,
      },
      {
        at: baseNow - 10 * 60_000,
        kind: "owner",
        channelId,
        card: cardId,
        key: questionKey,
        choice,
      },
    ];

    // Occurrence 1: proceed, caller records `pick`
    const c1 = countPriorAutoDecisions(log, { now: baseNow, channelId, cardId, questionKey, choice });
    expect(c1.priorAutoCount).toBe(0);
    expect(c1.sameChoiceWithin24h).toBe(false);
    expect(evaluateAutoRepeat({ ...c1, channelId, cardId, questionKey, choice, hub }).action).toBe(
      "proceed",
    );
    log.push({ at: baseNow, kind: "pick", channelId, card: cardId, key: questionKey, choice });

    // Occurrence 2 (5 min later): warn_once_and_record, caller MUST record `repeat-warn`
    const t2 = baseNow + 5 * 60_000;
    const c2 = countPriorAutoDecisions(log, { now: t2, channelId, cardId, questionKey, choice });
    expect(c2.priorAutoCount).toBe(1);
    expect(c2.sameChoiceWithin24h).toBe(true);
    expect(c2.burstCount).toBe(1);
    expect(evaluateAutoRepeat({ ...c2, channelId, cardId, questionKey, choice, hub }).action).toBe(
      "warn_once_and_record",
    );
    log.push({ at: t2, kind: "repeat-warn", channelId, card: cardId, key: questionKey, choice });

    // Occurrence 3 (10 min later): escalate_owner — loop broken cleanly!
    const t3 = baseNow + 10 * 60_000;
    const c3 = countPriorAutoDecisions(log, { now: t3, channelId, cardId, questionKey, choice });
    expect(c3.priorAutoCount).toBe(2);
    expect(c3.sameChoiceWithin24h).toBe(true);
    expect(c3.burstCount).toBe(2);
    expect(evaluateAutoRepeat({ ...c3, channelId, cardId, questionKey, choice, hub }).action).toBe(
      "escalate_owner",
    );
  });
});

describe("src/runtime/bot-machines.ts", () => {
  it("registers all 8 machines, streams STATE logs + snapshots, and evicts completed/stopped actors", () => {
    const hub = createTestHub();
    const runtime = createBotMachinesRuntime({ hub });

    const initial = runtime.getStatecharts();
    expect(initial.machines.map((m) => m.id).sort()).toEqual([
      "askApproval",
      "cardLifecycle",
      "cardStart",
      "mirrorPane",
      "outboundDelivery",
      "queueOrchestrator",
      "router",
      "runTurn",
    ]);
    expect(initial.totals.machines).toBe(8);
    expect(initial.totals.activeActors).toBe(0);

    const snapshotUpdates: number[] = [];
    const transitions: string[] = [];
    const unsubState = runtime.subscribeState((snap) => {
      snapshotUpdates.push(snap.totals.totalTransitions);
    });
    const unsubTx = runtime.onTransition((ev) => {
      transitions.push(`${ev.machineId}:${ev.event}`);
    });

    // Spawn & reuse singleton queueOrchestrator
    const q1 = runtime.ensureQueueOrchestrator();
    const q2 = runtime.ensureQueueOrchestrator();
    expect(q1).toBe(q2);
    expect(runtime.activeActorCount()).toBe(1);
    q1.send({ type: "PAUSE_ON", reason: "maintenance" });
    q1.send({ type: "PAUSE_OFF" });

    // Spawn router & drive a real transition
    const router = runtime.spawnRouter("router-msg-1", {
      input: {
        messageId: "m-1",
        channelId: "ch-fm",
        text: "hello sk-ant-secretvalue1234567890",
        isOwner: true,
        isBot: false,
      },
    });
    expect(runtime.activeActorCount()).toBe(2);
    router.send({
      type: "MESSAGE_RECEIVED",
      messageId: "m-1",
      channelId: "ch-fm",
      text: "hello sk-ant-secretvalue1234567890",
      isOwner: true,
      isBot: false,
    });

    // Spawn cardLifecycle and move it through a real transition
    const card = runtime.spawnCardLifecycle("card-demo", {
      input: { cardId: "demo-card", rev: 1 },
    });
    card.send({ type: "PLAN" });
    expect(runtime.activeActorCount()).toBe(3);

    // Verify snapshot shows live actors and transitions
    const mid = runtime.getStatecharts();
    expect(mid.totals.activeActors).toBe(3);
    expect(mid.totals.totalTransitions).toBeGreaterThanOrEqual(3);
    expect(snapshotUpdates.length).toBeGreaterThanOrEqual(3);
    expect(transitions.some((t) => t.startsWith("router:"))).toBe(true);
    expect(transitions.some((t) => t.startsWith("cardLifecycle:"))).toBe(true);
    expect(transitions.some((t) => t.startsWith("queueOrchestrator:"))).toBe(true);
    // Verify TurboLogHub captured redacted XState STATE telemetry
    const stateLogs = hub.query({ level: "STATE", limit: 100 });
    expect(stateLogs.length).toBeGreaterThanOrEqual(3);
    expect(JSON.stringify(stateLogs)).not.toContain("sk-ant-secretvalue1234567890");

    // Replacing same actorId cleanly stops the prior actor
    const cardReplacement = runtime.spawnCardLifecycle("card-demo", {
      input: { cardId: "demo-card", rev: 2 },
    });
    expect(cardReplacement).not.toBe(card);
    expect(runtime.activeActorCount()).toBe(3);

    // stopActor evicts one actor; stopAll clears all remaining actors cleanly
    expect(runtime.stopActor("router-msg-1")).toBe(true);
    expect(runtime.stopActor("does-not-exist")).toBe(false);
    expect(runtime.activeActorCount()).toBe(2);

    const stoppedCount = runtime.stopAll();
    expect(stoppedCount).toBe(2);
    expect(runtime.activeActorCount()).toBe(0);

    const afterStop = runtime.getStatecharts();
    expect(afterStop.totals.activeActors).toBe(0);
    expect(afterStop.recentCompleted.length).toBeGreaterThanOrEqual(3);

    // ensureQueueOrchestrator recreates cleanly after stopAll()
    const q3 = runtime.ensureQueueOrchestrator();
    expect(q3).not.toBe(q1);
    expect(runtime.stopAll()).toBe(1);

    unsubState();
    unsubTx();
  });

  it("exposes singleton getBotRegistry, getBotStatecharts, and subscribeBotState helpers", () => {
    const reg = getBotRegistry();
    expect(reg).toBe(botMachines.registry);
    const snap = getBotStatecharts();
    expect(snap.totals.machines).toBe(8);
    const unsub = subscribeBotState(() => {});
    expect(typeof unsub).toBe("function");
    unsub();
  });
});
