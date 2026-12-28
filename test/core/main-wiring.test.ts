import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TurboLogHub } from "../../src/core/turbo-log.ts";
import { JobQueue } from "../../src/jobs/queue.ts";
import { isTradingChannel } from "../../src/format/replytail.ts";
import { createBotMachinesRuntime } from "../../src/runtime/bot-machines.ts";
import { selectYieldableJobs } from "../../src/runtime/pause-yield.ts";

describe("main.ts XState + Effect + Turbo wiring contracts", () => {
  test("a stack dropdown pick bumps the menu ids and goes through the ordered board refresh", () => {
    const src = readFileSync(join(import.meta.dir, "../../src/main.ts"), "utf8");
    expect(src).toContain("onMenuPicked: redrawStackMenus,");
    expect(src).toContain("menuGen: stackMenuGen.get(stackName),");
    const redraw = src.slice(src.indexOf("function redrawStackMenus("));
    expect(redraw.slice(0, redraw.indexOf("\n}\n"))).toMatch(/stackMenuGen\.bump\(stackName\);\s+refreshStackSubQueueInPlace\(stackName, channelId\);/);
  });

  test("TurboLogHub.configure updates diskPath (0600) and suppressConsole avoids double stdout", () => {
    const dir = mkdtempSync(join(tmpdir(), "turbo-cfg-"));
    try {
      const diskPath = join(dir, "bot-turbo.ndjson");
      const hub = new TurboLogHub({ diskPath: null, console: true });
      hub.configure({ diskPath });

      const printed: string[] = [];
      const origLog = console.log;
      console.log = (...a: unknown[]) => printed.push(a.join(" "));
      try {
        hub.emit({
          file: "src/main.ts",
          fn: "log",
          level: "INFO",
          label: "bot-log",
          varName: "msg",
          value: "hello-suppressed",
          suppressConsole: true,
        });
      } finally {
        console.log = origLog;
      }

      expect(printed).toEqual([]);
      expect(hub.query({ limit: 10 }).some((e) => e.value === "hello-suppressed")).toBe(true);
      const raw = readFileSync(diskPath, "utf8").trim();
      expect(raw).toContain("hello-suppressed");
      expect(statSync(diskPath).mode & 0o777).toBe(0o600);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("JobQueue.cancel invokes onCancel so queued triage jobs never deadlock triage.active", async () => {
    const q = new JobQueue<string>(1);
    const gate = Promise.withResolvers<string>();
    const blockerDone = Promise.withResolvers<void>();
    const events: string[] = [];

    q.enqueue({
      key: "ch-1",
      label: "blocker",
      run: () => gate.promise,
      onDone: () => {
        events.push("blocker-done");
        blockerDone.resolve();
      },
    });

    let triageReleased = false;
    const { id: triageId, position } = q.enqueue({
      key: "triage-thread",
      label: "triage inc-1",
      onRegistered: (regId, pos) => {
        events.push(`registered:${regId}:${pos}`);
      },
      onCancel: () => {
        triageReleased = true;
        events.push("triage-cancelled");
      },
      run: async () => "never-runs",
      onDone: () => {
        events.push("triage-done");
      },
    });

    expect(position).toBe(1);
    expect(q.cancel(triageId)).toBe(true);
    expect(triageReleased).toBe(true);
    expect(events).toContain("triage-cancelled");
    expect(events).not.toContain("triage-done");

    gate.resolve("ok");
    await blockerDone.promise;
  });

  test("ibkrYield trading-job resolution skips trading threads/mirrors/stacks and yields non-trading jobs (BLOCKER #1)", () => {
    const hub = new TurboLogHub({ diskPath: null, console: false });
    const mcId = "100000000000000001";
    const jobKeys = new Map<number, string>([
      [1, mcId],
      [2, "200000000000000002"], // thread under trading parent
      [3, "300000000000000003"], // mirror with trading name
      [4, "400000000000000004"], // general non-trading channel
    ]);
    const parentNames: Record<string, string> = { "200000000000000002": "ibkr-trading-desk" };
    const mirrorNames: Record<string, string> = { "300000000000000003": "trading-macro-positions" };

    const sel = selectYieldableJobs(
      [
        { id: 1, key: `mirror-${mcId}`, label: "chief" },
        { id: 2, key: "200000000000000002", label: "thread work" },
        { id: 3, key: "mirror-300000000000000003", label: "pane work" },
        { id: 4, key: "400000000000000004", label: "docs cleanup" },
      ],
      {
        chiefChannelId: mcId,
        jobKeys,
        isTradingJob: (job, stopChId) =>
          isTradingChannel(stopChId, [
            parentNames[stopChId],
            mirrorNames[stopChId],
            job.label,
          ]),
        hub,
      },
    );

    expect(sel.yieldable.map((y) => y.jobId)).toEqual([4]);
    expect(sel.skipped.map((s) => `${s.jobId}:${s.reason}`).sort()).toEqual([
      "1:chief-protected",
      "2:trading-protected",
      "3:trading-protected",
    ]);
  });

  test("MirrorPane transitions idle->busy->queuedForPane, recreates channel, and evicts on idle/archive (MAJOR #2)", () => {
    const rt = createBotMachinesRuntime({ hub: new TurboLogHub({ diskPath: null, console: false }) });
    const actorId = "mirrorPane:pane-1";
    const actor = rt.spawnMirrorPane(actorId, { input: { paneId: "pane-1", promotedChannelId: "ch-1" } });
    actor.send({ type: "BIND_THREAD", paneId: "pane-1", threadId: "ch-1" });
    actor.send({ type: "PROMOTE", channelId: "ch-1" });

    // Queued from idle must enter busy first so QUEUE_PROMPT is accepted
    expect(actor.getSnapshot().matches({ active: { deliveryLifecycle: "idle" } })).toBe(true);
    actor.send({ type: "PANE_BUSY" });
    actor.send({ type: "QUEUE_PROMPT", promptId: "pane-1:1" });
    expect(actor.getSnapshot().matches({ active: { deliveryLifecycle: "queuedForPane" } })).toBe(true);

    // Different promoted channel ID uses RECREATE_CHANNEL
    actor.send({ type: "RECREATE_CHANNEL", channelId: "ch-2" });
    expect(actor.getSnapshot().context.promotedChannelId).toBe("ch-2");
    expect(actor.getSnapshot().context.queueChannelId).toBe("ch-2");
    expect(actor.getSnapshot().context.recreateCount).toBe(1);

    // Archiving reaches terminal archived state and evicts cleanly with zero leak
    actor.send({ type: "ARCHIVE" });
    expect(actor.getSnapshot().matches("archived")).toBe(true);
    rt.stopActor(actorId);
    expect(rt.activeActorCount()).toBe(0);
    expect(rt.getActor(actorId)).toBeUndefined();

    // Busy -> idle explicitly stops+evicts live actor via stopActor(actorId)
    const idleActorId = "mirrorPane:pane-2";
    const idleActor = rt.spawnMirrorPane(idleActorId, { input: { paneId: "pane-2", promotedChannelId: "ch-3" } });
    idleActor.send({ type: "BIND_THREAD", paneId: "pane-2", threadId: "ch-3" });
    idleActor.send({ type: "PROMOTE", channelId: "ch-3" });
    idleActor.send({ type: "PANE_BUSY" });
    expect(rt.activeActorCount()).toBe(1);
    idleActor.send({ type: "PANE_IDLE" });
    expect(idleActor.getSnapshot().matches({ active: { deliveryLifecycle: "idle" } })).toBe(true);
    expect(rt.stopActor(idleActorId)).toBe(true);
    expect(rt.activeActorCount()).toBe(0);
    expect(rt.getActor(idleActorId)).toBeUndefined();
  });

  test("CardLifecycle PLAN -> WAIT_ON_OWNER -> ANSWER_MENU / CANCEL_MENU transitions cleanly (MAJOR #3)", () => {
    const rt = createBotMachinesRuntime({ hub: new TurboLogHub({ diskPath: null, console: false }) });

    const ansActor = rt.spawnCardLifecycle("card:c-1", {
      input: { cardId: "c-1", hasOpenMenu: true, hasAction: false, jobPaneLive: false },
    });
    ansActor.send({ type: "PLAN" });
    expect(ansActor.getSnapshot().value).toBe("planned");
    ansActor.send({ type: "WAIT_ON_OWNER", hasOpenMenu: true, hasAction: false });
    expect(ansActor.getSnapshot().value).toBe("waiting");
    ansActor.send({ type: "ANSWER_MENU", jobPaneLive: false });
    expect(ansActor.getSnapshot().value).toBe("planned");
    expect(ansActor.getSnapshot().context.hasOpenMenu).toBe(false);
    expect(ansActor.getSnapshot().context.queuedBadge).toBe(true);
    ansActor.stop();

    const cancelActor = rt.spawnCardLifecycle("card:c-2", {
      input: { cardId: "c-2", hasOpenMenu: true, hasAction: false, jobPaneLive: false },
    });
    cancelActor.send({ type: "PLAN" });
    cancelActor.send({ type: "WAIT_ON_OWNER", hasOpenMenu: true, hasAction: false });
    expect(cancelActor.getSnapshot().value).toBe("waiting");
    cancelActor.send({ type: "CANCEL_MENU" });
    expect(cancelActor.getSnapshot().value).toBe("planned");
    expect(cancelActor.getSnapshot().context.hasOpenMenu).toBe(false);
    expect(cancelActor.getSnapshot().context.queuedBadge).toBe(false);
    cancelActor.stop();
    expect(rt.activeActorCount()).toBe(0);
  });

  test("AskApproval autoRepeatCount=1 routes AUTO_DECIDE_COMPLETE -> repeatWarned -> WARNED_ACCEPT_AUTO -> autoAnswered (MAJOR #5)", () => {
    const rt = createBotMachinesRuntime({ hub: new TurboLogHub({ diskPath: null, console: false }) });
    const askActor = rt.spawnAskApproval("ask:auto:repeat-1", {
      input: { setId: "ask:auto:repeat-1", channelId: "ch-1", isHardGate: false, autoRepeatCount: 1, mcGuardProtected: false },
    });
    try {
      askActor.send({
        type: "OPEN",
        setId: "ask:auto:repeat-1",
        channelId: "ch-1",
        isHardGate: false,
        autoRepeatCount: 1,
        mcGuardProtected: false,
      });
      askActor.send({ type: "ROUTE_AUTO_DECIDE" });
      expect(askActor.getSnapshot().value).toBe("autoDeciding");
      askActor.send({ type: "AUTO_DECIDE_COMPLETE", choice: "Proceed" });
      expect(askActor.getSnapshot().value).toBe("repeatWarned");
      askActor.send({ type: "WARNED_ACCEPT_AUTO", choice: "Proceed" });
      expect(askActor.getSnapshot().value).toBe("finalizingChrome");
      askActor.send({ type: "CHROME_FINALIZED" });
      expect(askActor.getSnapshot().value).toBe("autoAnswered");
    } finally {
      askActor.stop();
    }
    expect(rt.activeActorCount()).toBe(0);
  });

  test("RunTurn branches DELIVERED (completed) vs DELIVERY_FAILED (failed) on res.ok (MAJOR #6)", () => {
    const rt = createBotMachinesRuntime({ hub: new TurboLogHub({ diskPath: null, console: false }) });

    const driveToDelivering = (id: string, exitCode: number) => {
      const a = rt.spawnRunTurn(id, { input: { runId: id, channelId: "ch-1", sessionKey: "k-1" } });
      a.send({ type: "START_TURN", runId: id, channelId: "ch-1", sessionKey: "k-1" });
      a.send({ type: "MODEL_RESOLVED", requestedModel: "m1", requestedThinking: null, modelSource: "default" });
      a.send({ type: "LOCK_ACQUIRED", sessionFile: null, startOffset: 0 });
      a.send({ type: "SPAWNED", sessionFile: null, startOffset: 0 });
      a.send({ type: "PROCESS_EXIT", exitCode, observedModel: null, observedThinking: null });
      a.send({ type: "FINAL_OBSERVED", observedModel: null, observedThinking: null });
      return a;
    };

    const okActor = driveToDelivering("run:ok", 0);
    okActor.send({ type: "DELIVERED" });
    expect(okActor.getSnapshot().value).toBe("completed");
    okActor.stop();

    const failActor = driveToDelivering("run:fail", 1);
    failActor.send({ type: "DELIVERY_FAILED", error: "exit 1" });
    expect(failActor.getSnapshot().value).toBe("failed");
    expect(failActor.getSnapshot().context.error).toBe("exit 1");
    failActor.stop();
    expect(rt.activeActorCount()).toBe(0);
  });

  test("Router falls through failed open-job dispatch to stack dispatch with single DISPATCH_OK/ERROR (MINOR #7)", () => {
    const rt = createBotMachinesRuntime({ hub: new TurboLogHub({ diskPath: null, console: false }) });
    const r = rt.spawnRouter("router:fallback-1", {
      input: { messageId: "m1", channelId: "mc", text: "test", isOwner: true, isMirrorChannel: true },
    });
    try {
      r.send({ type: "MESSAGE_RECEIVED", messageId: "m1", channelId: "mc", text: "test", isOwner: true, isMirrorChannel: true });
      r.send({ type: "PROCEED_TO_OPEN_ANSWER" });
      r.send({ type: "CONTINUE_FAST_CHECK" });
      r.send({ type: "FAST_SKIPPED", reason: "chief-stack-router" });
      r.send({ type: "RULE_NO_MATCH" });
      r.send({ type: "FINANCIAL_PASS" });
      r.send({ type: "OPEN_JOB_MATCHED", jobChannelId: "job-ch", stack: "trading" });
      // Do NOT send DISPATCH_ERROR when forwardToJob returns false; fallback forwardToStack resolves once:
      expect(r.getSnapshot().matches({ dispatching: "forwardedToJob" })).toBe(true);
      r.send({ type: "DISPATCH_OK" });
      expect(r.getSnapshot().value).toBe("dispatched");
    } finally {
      r.stop();
    }
    expect(rt.activeActorCount()).toBe(0);
  });

  test("src/main.ts wires all 7 live XState actors, observability HTTP, runtime controllers, and review fixes", () => {
    const src = readFileSync(new URL("../../src/main.ts", import.meta.url), "utf8");

    // 1. Turbo logger & core secret redactor + isTestRuntime disk guard (MINOR #10)
    expect(src).toContain('import { isTestRuntime, turboHub, turboLog, turboState, turboWarn, type TurboLogLevel } from "./core/turbo-log.ts";');
    expect(src).toContain('process.env.OMP_BOT_LOG_DISK !== "0" && !isTestRuntime()');
    expect(src).toContain('join(STATE_DIR, "bot-turbo.ndjson")');
    expect(src).toContain("refreshCoreSecrets(");
    expect(src).toContain("suppressConsole: true");

    // 2. Observability HTTP endpoints
    expect(src).toContain("observability: { hub: turboHub, registry: getBotRegistry() }");

    // 3. Live XState v5 actors wired via botMachines (synthetic runTurn/cardLifecycle replays replaced by direct turboState, P1-1)
    expect(src).toContain("botMachines.ensureQueueOrchestrator(");
    expect(src).toContain("chiefChannelId: CHIEF_CHANNEL_ID");
    expect(src).toContain("botMachines.spawnRouter(");
    expect(src).not.toContain("botMachines.spawnRunTurn(");
    expect(src).toContain("botMachines.spawnOutboundDelivery(");
    expect(src).toContain("botMachines.spawnAskApproval(");
    expect(src).not.toContain("botMachines.spawnCardLifecycle(");
    expect(src).toContain("botMachines.spawnMirrorPane(");
    expect(src).toContain("botMachines.stopAll()");

    // 4. Singleton queueOrchestratorActor strictly manages global serviceMode (MAJOR #4)
    expect(src).not.toMatch(/queueOrchestratorActor\.send\(\s*\{\s*type:\s*"(ENQUEUE|START_NEXT|JOB_RUN_FINISHED|ON_DONE_COMPLETE|JOB_CANCELLED)"/);
    expect(src).toContain('type: "PAUSE_ON"');
    expect(src).toContain('type: "PAUSE_OFF"');
    expect(src).toContain('type: "HARD_PAUSE"');
    expect(src).toContain('type: "DRAIN_START"');
    expect(src).toContain('type: "DRAIN_CLEAR"');
    expect(src).toContain('type: "IBKR_YIELD_START"');
    expect(src).toContain('type: "IBKR_YIELD_END"');

    // 5. BLOCKER #1: ibkrYield resolves channel/parent/stack/mirror/label names
    expect(src).toContain("const stackName = jobStacks.get(job.id) ?? jobStacksFallback.get(job.id);");
    expect(src).toContain("const mirrorName = mirror.byChannel(stopChId)?.name;");
    expect(src).toContain("(parentId ? isTradingChannel(parentId, []) : false)");

    // 6. MAJOR #2: trackMirrorPane stops actors on idle/archive, transitions idle->busy->queued, uses RECREATE_CHANNEL
    expect(src).toContain("botMachines.stopActor(actorId)");
    expect(src).toContain('actor.send({ type: "RECREATE_CHANNEL", channelId })');
    expect(src).toContain('actor.send({ type: "ARCHIVE" })');

    // 7. P1-1: trackCardLifecycle emits direct turboState events without synthetic actor replay
    expect(src).toContain('machineId: "cardLifecycle"');
    expect(src).toContain('action === "answer" ? "ANSWER_MENU" : "CANCEL_MENU"');

    // 8. MAJOR #5 & NIT #12: autoDecide computes repeatChecks before spawnAskApproval and passes autoRepeatCount
    const repeatChecksIdx = src.indexOf("const repeatChecks = v.owner");
    const spawnAskIdx = src.indexOf("botMachines.spawnAskApproval(askActorId");
    expect(repeatChecksIdx).toBeGreaterThan(-1);
    expect(spawnAskIdx).toBeGreaterThan(repeatChecksIdx);
    expect(src).toContain("allDecisions.find((e) => e === counts.latestMatch)");
    const sendTextBody = src.slice(src.indexOf("async function sendText("), src.indexOf("const asks = new AskStore("));
    expect(sendTextBody).not.toContain("let first: Message | undefined;");
    expect(src).not.toContain("void first;");

    // 9. P1-1: runOmpTracked emits direct turboState DELIVERED vs DELIVERY_FAILED on res.ok
    expect(src).toContain('machineId: "runTurn"');
    expect(src).toContain('"DELIVERY_FAILED"');

    // 10. MINOR #7: routerActor only sends DISPATCH_OK inside if (ok) on forwardToJob/askJobRoute
    expect(src).not.toContain('forwardToJob returned false');
    expect(src).not.toContain('askJobRoute returned false');

    // 11. MINOR #8: /models __default__ lingering-override warning clamped to 2000 chars (extracted to src/main/menus.ts)
    const menusSrc = readFileSync(new URL("../../src/main/menus.ts", import.meta.url), "utf8");
    expect(menusSrc).toContain("models-default-lingering-thread-overrides");
    expect(menusSrc).toContain('.slice(0, 2000);');

    // 12. MINOR #11: finishedJobs stores ChromeOutcome in a Map
    expect(src).toContain("const finishedJobs = new Map<number, ChromeOutcome>();");
    expect(src).toContain("finishedJobs.set(id, chromeOutcome)");
    expect(src).toContain("outcome: lateOutcome,");

    // 13. RC-11 model/thinking, pause-yield, mc-guard, mirror, auto-decider, clearCancelledCards
    expect(src).toContain("harnessDeps(id, instanceFor(i).workDir, LOCAL_OMP_MODEL)");
    expect(src).toContain("`${VENICE_PROVIDER}/${VENICE_MODEL_ID}`");
    expect(src).toContain("`${UNCENSORED_PROVIDER}/${UNCENSORED_MODEL_ID}`");
    expect(src).toContain("selectHardPauseTargets(");
    expect(src).toContain("selectYieldableJobs(");
    expect(src).toContain("hasChiefActiveJobs(");
    expect(src).toContain("onRegistered: (regId");
    expect(src).toContain("triage.release(i.key)");
    expect(src).toContain("triage.closeOver(approvals, ITEMS_FILE, log); void approvals.tick()");
    expect(src).toContain("triage.ownerReplied(msg.channelId, asOwner)");
    expect(src).toContain("triage.ownerReplied(resolved.anchor.channelId);");
    expect(src).toContain("ownerQuestions.shownSteps(stepSources(), async (id) => { const ch = await client.channels.fetch(id)");
    expect(src).toContain("finalizeStatusChrome(");
    expect(src).toContain("finalizeStatusChromeBatch(");
    expect(src).toContain("mirror.attachJobQueue(jobQueue);");
    expect(src).toContain("paneHealth: (channelId) => mirror.paneHealth(channelId)");
    expect(src).toContain("countPriorAutoDecisions(");
    expect(src).toContain("evaluateAutoRepeat(");
    expect(src).toContain('kind: "repeat-warn"');
    expect(src).toContain("clearCancelledTrackerCards(menuIds, { log, keep, hub: turboHub })");
  });
});


describe("Phase A log-level and error-noise regression guards", () => {
  test("main.ts scrubs zero-count failed/error summaries, downgrades 429 warm-up to WARN, skips Chief voice delete, and tags auto-decided jobQueue items as bot: true", () => {
    const src = readFileSync(join(import.meta.dir, "..", "..", "src", "main.ts"), "utf8");
    expect(src).toContain("429|rate[_ -]?limit");
    expect(src).toContain("failed|errors?");
    expect(src).toContain("if (msg.channelId !== CHIEF_CHANNEL_ID)");
    expect(src).toContain("...(asOwner?.auto ? { bot: true } : {})");
  });

  test("each queue board that redraws in a loop waits for its own turn of the event loop before it reads or renders (card bot-board-redraw-minute-stall)", () => {
    const src = readFileSync(join(import.meta.dir, "..", "..", "src", "main.ts"), "utf8");
    for (const fn of ["function refreshStackSubQueueInPlace(", "function syncStackThreadBoard(", "async function editBoard(", "async function reprintBoard("]) {
      const body = src.slice(src.indexOf(fn));
      const turn = body.indexOf("await nextTurn();");
      expect(turn).toBeGreaterThan(0);
      expect(turn).toBeLessThan(body.indexOf("renderBoardWithComponents("));
    }
  });

  test("an answer is sent again only while it is not handed over, and a failed copy or typed answer is shown (card bot-board-redraw-minute-stall)", () => {
    const src = readFileSync(join(import.meta.dir, "..", "..", "src", "main.ts"), "utf8");
    const send = src.slice(src.indexOf("const sendAnswerTurn ="));
    expect(send.slice(0, send.indexOf("\n});"))).toMatch(/\.\.\.relayedTurnMeta\(resolved, set\.card\), dispatch \}\);\s+\} catch \(e\) \{\s+if \(dispatch\.outcome === "ignored"\) throw e;/);
    // Every answer path sends through it, and a router copy counts as handed over when its run starts.
    expect(src.match(/await sendAnswerTurn\(/g)).toHaveLength(5);
    // Card ask-fold-newer-answer-wins: menus that another menu completed send their own answers, from both callers.
    expect(src.match(/void sendOwnAnswers\(r\.unsent\);/g)).toHaveLength(2);
    // A half-open menu is not finished: its last response still closes the copies in other channels.
    expect(src).toContain("for (const id of ids) if (asks.setById(id)?.answered) answerLogged.add(id);");
    expect(src.slice(src.indexOf("function markHalfAnswered("), src.indexOf("function onOwnerStepChanged("))).toContain("sweepAsks();");
    const copy = src.slice(src.indexOf("function runCopy("));
    expect(copy.indexOf('asOwner.dispatch.outcome = "handed-over"')).toBeLessThan(copy.indexOf("void handle(copy, "));
    expect(copy).toMatch(/if \(dispatch\.outcome !== "ignored" \|\| asOwner\?\.auto\) return;[^\n]*\n\s+void copy\.reply\(/);
    expect(src.match(/^  runCopy\(msg, copy, /gm)).toHaveLength(2);
    expect(src).toContain('handleAskModal(i).catch((e) => void tapFailed(i, "ask-modal", e, log));');
  });
});
