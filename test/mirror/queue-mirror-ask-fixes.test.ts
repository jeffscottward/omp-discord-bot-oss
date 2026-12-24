import { describe, expect, spyOn, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { Guild } from "discord.js";
import { AskStore, ASK_TTL_MS, type AskQuestion } from "../../src/ask/ask.ts";
import { createActor } from "xstate";
import { TurboLogHub } from "../../src/core/turbo-log.ts";
import { outboundDeliveryMachine } from "../../src/machines/outbound-delivery.machine.ts";
import { AutoDecideRepeatTracker, classifySet, digestText, evaluateAutoPickRepeat } from "../../src/ask/decider.ts";
import { FirstmateDeleteBlocked } from "../../src/channels/fmguard.ts";
import {
  classifyHerdrHealth,
  DELIVERY_REQUEUED_NOTE,
  DELIVERY_TIMEOUT_NOTE,
  DELIVERY_VERIFY_MS,
  PaneJobQueue,
  type PaneHealthStatus,
  type QueuedItem,
} from "../../src/jobs/jobqueue.ts";
import { CATEGORY_IDS, HOSTS, Mirror, type LivePane, type MirrorEntry } from "../../src/mirror/mirror.ts";
import {
  deliverOutboundMessages,
  finalizeStatusMessage,
  prepareOutbound,
  stripMessageComponents,
  type FinalizableMessage,
} from "../../src/format/outbound.ts";
import { seedSecretValuesForTests } from "../../src/security/secrets.ts";
import { JobQueue } from "../../src/jobs/queue.ts";
import { clearCancelledCards, markQueued } from "../../src/board/queued.ts";

const mkTmp = (prefix: string) => mkdtempSync(join(tmpdir(), prefix));
const mkHub = () => new TurboLogHub({ maxEntries: 500, console: false });
const tick = async (n = 25) => {
  for (let i = 0; i < n; i++) await Promise.resolve();
};

describe("JobQueue (src/queue.ts): onDone slot barrier, onChange ordering, and turboLog", () => {
  test("awaits onDone BEFORE releasing slot and pumping the next same-key job", async () => {
    const hub = mkHub();
    const q = new JobQueue<string>(2, { hub });
    const events: string[] = [];
    const job1DoneGate = Promise.withResolvers<void>();
    const job2Finished = Promise.withResolvers<void>();

    q.enqueue({
      key: "chan-1",
      label: "job-1",
      run: async () => {
        events.push("job1:run");
        return "ok1";
      },
      onDone: async () => {
        events.push("job1:onDone:start");
        await job1DoneGate.promise;
        events.push("job1:onDone:end");
      },
    });

    q.enqueue({
      key: "chan-1",
      label: "job-2",
      run: async () => {
        events.push("job2:run");
        return "ok2";
      },
      onDone: () => {
        events.push("job2:onDone");
        job2Finished.resolve();
      },
    });

    await tick();
    // Job 1 finished run() and is awaiting onDone; job 2 (same key) MUST NOT have started yet!
    expect(events).toEqual(["job1:run", "job1:onDone:start"]);
    expect(q.status().finishing).toBe(1);
    expect(q.activeSlots()).toBe(1);
    expect(q.status().queued.map((j) => j.label)).toEqual(["job-2"]);

    // Release job 1's onDone -> job 2 starts immediately after job 1's onDone finishes.
    job1DoneGate.resolve();
    await job2Finished.promise;
    await tick();

    expect(events).toEqual(["job1:run", "job1:onDone:start", "job1:onDone:end", "job2:run", "job2:onDone"]);
    expect(q.activeSlots()).toBe(0);
    expect(q.status().finishing).toBe(0);

    const entries = hub.query({ limit: 200 });
    const vars = entries.map((e) => e.varName);
    expect(vars).toContain("enqueue");
    expect(vars).toContain("start");
    expect(vars).toContain("slotWait");
    expect(vars).toContain("done");
    expect(vars).toContain("pump");
    const startLog = entries.find((e) => e.varName === "start");
    expect(startLog?.file).toBe("src/queue.ts");
    expect(startLog?.fn).toBe("JobQueue.start");
    expect(startLog?.line).toBeGreaterThan(0);
    expect(startLog?.jobId).toBe("1");
  });

  test("holds max-concurrency slot across keys during onDone and NEVER leaks a slot if onDone throws", async () => {
    const hub = mkHub();
    const q = new JobQueue<string>(1, { hub });
    const events: string[] = [];
    const job1DoneGate = Promise.withResolvers<void>();
    const job2Done = Promise.withResolvers<void>();

    q.enqueue({
      key: "k1",
      label: "throwing-onDone",
      run: async () => {
        events.push("j1:run");
        return "ok";
      },
      onDone: async () => {
        events.push("j1:onDone:enter");
        await job1DoneGate.promise;
        throw new Error("discord edit exploded");
      },
    });

    q.enqueue({
      key: "k2",
      label: "follower-other-key",
      run: async () => {
        events.push("j2:run");
        return "ok2";
      },
      onDone: () => {
        events.push("j2:onDone");
        job2Done.resolve();
      },
    });

    await tick();
    // With max=1, even a different key waits until j1's onDone finishes.
    expect(events).toEqual(["j1:run", "j1:onDone:enter"]);
    expect(q.activeSlots()).toBe(1);

    // Reject j1's onDone: slot MUST be released in finally and j2 MUST run.
    job1DoneGate.resolve();
    await job2Done.promise;
    await tick();

    expect(events).toEqual(["j1:run", "j1:onDone:enter", "j2:run", "j2:onDone"]);
    expect(q.activeSlots()).toBe(0);
    expect(q.status().finishing).toBe(0);
    expect(hub.query({ level: "ERROR" }).some((e) => e.fn === "JobQueue.start" && e.label.includes("onDone failed"))).toBe(true);
  });

  test("onRegistered and deferOnChange guarantee jobKeys metadata exists before onChange reads it", async () => {
    const hub = mkHub();
    // Mode 1: synchronous onRegistered callback
    const q1 = new JobQueue<number>(1, { hub });
    const jobKeys1 = new Map<number, string>();
    const observed1: Array<{ id: number; key: string | undefined; builtInKey: string | undefined }> = [];
    q1.onChange = () => {
      for (const j of [...q1.status().running, ...q1.status().queued]) {
        observed1.push({ id: j.id, key: jobKeys1.get(j.id), builtInKey: q1.keyOf(j.id) });
      }
    };
    const never = () => new Promise<number>(() => {});
    const { id: id1 } = q1.enqueue({
      key: "thread-A",
      label: "a",
      onRegistered: (id) => {
        jobKeys1.set(id, "thread-A");
      },
      run: never,
      onDone: () => {},
    });
    expect(observed1).toEqual([{ id: id1, key: "thread-A", builtInKey: "thread-A" }]);

    // Mode 2: deferOnChange lets callers set jobKeys on the line after enqueue()
    const q2 = new JobQueue<number>(1, { deferOnChange: true, hub });
    const jobKeys2 = new Map<number, string>();
    const observed2: Array<{ id: number; key: string | undefined }> = [];
    q2.onChange = () => {
      for (const j of [...q2.status().running, ...q2.status().queued]) {
        observed2.push({ id: j.id, key: jobKeys2.get(j.id) });
      }
    };
    const { id: id2 } = q2.enqueue({ key: "thread-B", label: "b", run: never, onDone: () => {} });
    jobKeys2.set(id2, "thread-B");
    expect(observed2).toEqual([]); // deferred until microtask after metadata write
    await tick(3);
    expect(observed2).toEqual([{ id: id2, key: "thread-B" }]);
  });
});

describe("PaneJobQueue (src/jobqueue.ts): 90s verify timeout, transient herdr health, setChannelId", () => {
  const SESS = join(process.env.HOME ?? "/home/x", ".omp", "agent", "sessions", "t", "s.jsonl");
  const PANE = "w1:p9";
  const IDLE_TAIL = `${JSON.stringify({ type: "message", message: { role: "assistant", stopReason: "stop" } })}\n`;
  const SCREEN = "\ue0b6 ~/x \ue0b0\n╰─\n";

  function makeQueue(opts: {
    nowRef: { t: number };
    sizeRef: { bytes: number };
    healthFn?: (channelId: string, paneId: string) => Promise<PaneHealthStatus>;
    herdrFn?: (args: string[]) => Promise<{ code: number; out: string }>;
    deliveryVerifyMs?: number;
    maxDeliveryRetries?: number;
    maxHealthRetries?: number;
    hub?: TurboLogHub;
  }) {
    const dir = mkTmp("jq-fix-");
    const file = join(dir, "jobqueue.json");
    const prompts: string[] = [];
    const edits: string[] = [];
    const runs: QueuedItem[] = [];
    const logs: string[] = [];
    const defaultHerdr = async (a: string[]) => {
      if (a[0] === "agent" && a[1] === "get") {
        return {
          code: 0,
          out: JSON.stringify({
            result: { agent: { pane_id: PANE, agent: "omp", agent_status: "idle", agent_session: { kind: "path", value: SESS }, tab_id: "t9" } },
          }),
        };
      }
      if (a[0] === "pane" && a[1] === "list") {
        return {
          code: 0,
          out: JSON.stringify({ result: { panes: [{ pane_id: PANE, agent: "omp", agent_session: { kind: "path", value: SESS }, focused: false }] } }),
        };
      }
      if (a[0] === "agent" && a[1] === "read") return { code: 0, out: SCREEN };
      if (a[0] === "agent" && a[1] === "prompt") {
        prompts.push(a[3]!);
        return { code: 0, out: "" };
      }
      return { code: 1, out: "" };
    };
    const q = new PaneJobQueue({
      file,
      herdr: opts.herdrFn ?? defaultHerdr,
      readTail: () => IDLE_TAIL,
      fileSize: () => opts.sizeRef.bytes,
      jobLive: async () => true,
      paneHealth: opts.healthFn,
      editNote: async (ch, n, content) => void edits.push(`${ch}:${n}:${content}`),
      latestAfter: async () => "https://discord.com/channels/1/c/999",
      runNormally: async (it) => void runs.push(it),
      log: (...a) => void logs.push(a.map(String).join(" ")),
      now: () => opts.nowRef.t,
      deliveryVerifyMs: opts.deliveryVerifyMs ?? 50,
      maxDeliveryRetries: opts.maxDeliveryRetries ?? 0,
      maxHealthRetries: opts.maxHealthRetries ?? 2,
      healthRetryBaseDelayMs: 5,
      hub: opts.hub,
    });
    return { q, dir, file, prompts, edits, runs, logs };
  }

  test("default verification window is 90_000 ms and unconfirmed delivery unblocks subsequent jobs after verify window", async () => {
    expect(DELIVERY_VERIFY_MS).toBe(90_000);
    const hub = mkHub();
    const nowRef = { t: 1_000 };
    const sizeRef = { bytes: 100 }; // intentionally does NOT grow on first prompt
    const { q, dir, prompts, edits } = makeQueue({ nowRef, sizeRef, deliveryVerifyMs: 90_000, hub });
    try {
      q.add(PANE, { messageId: "m1", channelId: "c1", noteId: "n1", url: "https://d/m1", text: "first msg" });
      await q.tick();
      expect(prompts.length).toBe(1);
      expect(q.queues.get(PANE)?.delivered).toBeDefined();

      // Queue second message while first delivery is unconfirmed.
      q.add(PANE, { messageId: "m2", channelId: "c1", noteId: "n2", url: "https://d/m2", text: "second msg" });

      // At +30s (within 90s): still waiting for confirmation, second message stays queued.
      nowRef.t += 30_000;
      await q.tick();
      expect(prompts.length).toBe(1);

      // At +91s (past 90s, NOT 6 hours!): delivery timeout clears blocker and delivers second msg!
      nowRef.t += 61_000;
      await q.tick();
      expect(prompts.length).toBe(2);
      expect(prompts[1]).toContain("second msg");
      expect(edits.some((e) => e.includes(`n1:${DELIVERY_TIMEOUT_NOTE}`))).toBe(true);
      expect(hub.query({ level: "WARN" }).some((e) => e.varName === "deliveryTimeout")).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("verification timeout with maxDeliveryRetries=1 requeues once before marking failed", async () => {
    const nowRef = { t: 1_000 };
    const sizeRef = { bytes: 100 };
    const { q, dir, prompts, edits } = makeQueue({ nowRef, sizeRef, deliveryVerifyMs: 50, maxDeliveryRetries: 1 });
    try {
      q.add(PANE, { messageId: "m1", channelId: "c1", noteId: "n1", url: "https://d/m1", text: "retry me" });
      await q.tick();
      expect(prompts.length).toBe(1);

      // Timeout #1: requeues and retries delivery on the same tick.
      nowRef.t += 60;
      await q.tick();
      expect(prompts.length).toBe(2);
      expect(edits.some((e) => e.includes(DELIVERY_REQUEUED_NOTE))).toBe(true);

      // Timeout #2: retries exhausted -> marks failed and clears queue.
      nowRef.t += 60;
      await q.tick();
      expect(prompts.length).toBe(2);
      expect(edits.some((e) => e.includes(DELIVERY_TIMEOUT_NOTE))).toBe(true);
      expect(q.queues.size).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("transient herdr/health unknown error retries with backoff and NEVER drops queue as dead pane", async () => {
    const hub = mkHub();
    const nowRef = { t: 1_000 };
    const sizeRef = { bytes: 100 };
    expect(classifyHerdrHealth({ code: 124, out: "command timed out" })).toBe("unknown");
    expect(classifyHerdrHealth({ code: 255, out: "ssh: connect to host timed out" })).toBe("unknown");
    expect(classifyHerdrHealth({ code: 1, out: "pane not found: w1:p9" })).toBe("gone");

    let healthCalls = 0;
    const { q, dir, runs, prompts } = makeQueue({
      nowRef,
      sizeRef,
      maxHealthRetries: 2,
      hub,
      healthFn: async () => {
        healthCalls++;
        return "unknown"; // transient CLI/network outage
      },
    });
    try {
      q.add(PANE, { messageId: "m1", channelId: "c1", noteId: "n1", url: "https://d/m1", text: "keep me safe" });
      await q.tick();
      // 1 initial attempt + 2 retries = 3 probes
      expect(healthCalls).toBe(3);
      // Queue MUST stay intact; NEVER falsely dropped to runNormally!
      expect(runs).toEqual([]);
      expect(prompts).toEqual([]);
      expect(q.queues.get(PANE)?.items.length).toBe(1);
      expect(hub.query({ level: "WARN" }).some((e) => e.varName === "healthUnknown")).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("transient health error that recovers on retry delivers cleanly", async () => {
    const hub = mkHub();
    const nowRef = { t: 1_000 };
    const sizeRef = { bytes: 100 };
    let healthCalls = 0;
    const { q, dir, runs, prompts } = makeQueue({
      nowRef,
      sizeRef,
      maxHealthRetries: 2,
      hub,
      healthFn: async () => {
        healthCalls++;
        return healthCalls === 1 ? "unknown" : "live";
      },
    });
    try {
      q.add(PANE, { messageId: "m1", channelId: "c1", noteId: "n1", url: "https://d/m1", text: "deliver after hiccup" });
      await q.tick();
      expect(healthCalls).toBe(2);
      expect(runs).toEqual([]);
      expect(prompts.length).toBe(1);
      expect(hub.query({ limit: 200 }).some((e) => e.varName === "healthRecovered")).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("setChannelId updates channelId atomically and persists across restart", () => {
    const hub = mkHub();
    const nowRef = { t: 1_000 };
    const sizeRef = { bytes: 100 };
    const { q, dir, file } = makeQueue({ nowRef, sizeRef, hub });
    try {
      q.add(PANE, { messageId: "m1", channelId: "old-thread-1", noteId: "n1", url: "https://d/m1", text: "hello" });
      expect(q.queues.get(PANE)?.channelId).toBe("old-thread-1");
      expect(q.setChannelId(PANE, "new-channel-2")).toBe(true);
      expect(q.queues.get(PANE)?.channelId).toBe("new-channel-2");

      const persisted = JSON.parse(readFileSync(file, "utf8")) as Array<{ paneId: string; channelId: string }>;
      expect(persisted[0]?.channelId).toBe("new-channel-2");
      expect(hub.query({ limit: 200 }).some((e) => e.varName === "channelSync")).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("prompt failure backs off exponentially (30s) and deduplicates identical error logs", async () => {
    const nowRef = { t: 1_000_000 };
    const sizeRef = { bytes: 100 };
    let promptCalls = 0;
    const { q, dir, logs } = makeQueue({
      nowRef,
      sizeRef,
      herdrFn: async (a) => {
        if (a[0] === "agent" && a[1] === "get") {
          return { code: 0, out: JSON.stringify({ result: { agent: { pane_id: PANE, agent: "omp", agent_status: "idle", agent_session: { kind: "path", value: SESS }, tab_id: "t9" } } }) };
        }
        if (a[0] === "pane" && a[1] === "list") {
          return { code: 0, out: JSON.stringify({ result: { panes: [{ pane_id: PANE, agent: "omp", agent_session: { kind: "path", value: SESS }, focused: false }] } }) };
        }
        if (a[0] === "agent" && a[1] === "read") return { code: 0, out: SCREEN };
        if (a[0] === "agent" && a[1] === "prompt") {
          promptCalls += 1;
          return { code: 1, out: "" };
        }
        return { code: 1, out: "" };
      },
    });
    try {
      q.add(PANE, { messageId: "m-fail", channelId: "c1", noteId: null, url: "https://discord.com/channels/1/c1/m-fail", text: "hi" });
      await q.tick();
      expect(promptCalls).toBe(1);
      expect(logs.filter((l) => l.includes("herdr agent prompt")).length).toBe(1);

      nowRef.t += 15_000;
      await q.tick();
      expect(promptCalls).toBe(1);

      nowRef.t += 16_000;
      await q.tick();
      expect(promptCalls).toBe(2);
      expect(logs.filter((l) => l.includes("herdr agent prompt")).length).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Mirror (src/mirror.ts): #promote channelId sync and corrupt agents.json preservation", () => {
  test("corrupt agents.json is backed up and logged via turboError instead of silently wiped", () => {
    const dir = mkTmp("mirror-corrupt-");
    const hub = mkHub();
    try {
      const agentsFile = join(dir, "agents.json");
      const rawCorrupt = "{ definitely not valid json [";
      writeFileSync(agentsFile, rawCorrupt, "utf8");

      const m = new Mirror(null, agentsFile, new Set(), { hub });
      expect(m.entries).toEqual([]);
      expect(m.corruptBackupPath).toBeTruthy();
      expect(existsSync(m.corruptBackupPath!)).toBe(true);
      expect(readFileSync(m.corruptBackupPath!, "utf8")).toBe(rawCorrupt);

      const backupFiles = readdirSync(dir).filter((f) => f.startsWith("agents.json.corrupt-"));
      expect(backupFiles.length).toBe(1);
      expect(hub.query({ level: "ERROR" }).some((e) => e.varName === "corruptAgentsJson")).toBe(true);

      // Calling save() while empty must NOT overwrite the corrupt original file!
      m.save();
      expect(readFileSync(agentsFile, "utf8")).toBe(rawCorrupt);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Mirror.#promote() synchronizes attached PaneJobQueue.channelId and fires onPromote", async () => {
    const dir = mkTmp("mirror-promote-");
    const hub = mkHub();
    const origRig = CATEGORY_IDS.rig;
    try {
      const agentsFile = join(dir, "agents.json");
      const jqFile = join(dir, "jobqueue.json");
      const pane: LivePane = {
        machine: "rig",
        paneId: "w2:p7",
        tabId: "t7",
        workspace: "ws",
        tab: "job-promote",
        name: "job-promote",
        cwd: "/tmp",
        sessionFile: null,
      };
      const entry: MirrorEntry = { ...pane, channelId: "thread-old-777", archived: false, threadOnly: true };
      writeFileSync(agentsFile, JSON.stringify([entry]), "utf8");

      const jq = new PaneJobQueue({
        file: jqFile,
        herdr: async () => ({ code: 0, out: "" }),
        readTail: () => null,
        fileSize: () => 0,
        jobLive: async () => true,
        editNote: async () => {},
        latestAfter: async () => null,
        runNormally: async () => {},
        hub,
      });
      jq.add("w2:p7", { messageId: "m1", channelId: "thread-old-777", noteId: "n1", url: "https://d/m1", text: "queued before promote" });
      expect(jq.queues.get("w2:p7")?.channelId).toBe("thread-old-777");

      const promoteEvents: Array<{ paneId: string; oldId: string; newId: string }> = [];
      const m = new Mirror(null, agentsFile, new Set(), {
        jobQueue: jq,
        onPromote: (paneId, oldId, newId) => promoteEvents.push({ paneId, oldId, newId }),
        hub,
      });
      m.configFile = join(dir, "config.json");
      writeFileSync(m.configFile, JSON.stringify({ mirror: {} }));

      const oldThread = {
        id: "thread-old-777",
        isThread: () => true,
        send: async () => {},
        setArchived: async () => {},
      };
      const cache = new Map<string, unknown>([
        ["thread-old-777", oldThread],
        [origRig || "cat-rig", { id: origRig || "cat-rig", name: "Rig", type: 4, parentId: null }],
      ]);
      const fakeGuild = {
        channels: {
          cache,
          create: async () => ({ id: "chan-promoted-999", name: "job-promote", parentId: origRig || "cat-rig" }),
          setPositions: async () => {},
        },
      } as unknown as Guild;

      await m.apply(fakeGuild, "rig", [pane]);

      expect(m.entries[0]?.channelId).toBe("chan-promoted-999");
      expect(m.entries[0]?.threadOnly).toBeUndefined();
      // PaneJobQueue MUST be synchronized — never orphaned on thread-old-777!
      expect(jq.queues.get("w2:p7")?.channelId).toBe("chan-promoted-999");
      expect(promoteEvents).toEqual([{ paneId: "w2:p7", oldId: "thread-old-777", newId: "chan-promoted-999" }]);
      expect(hub.query({ limit: 200 }).some((e) => e.varName === "promote")).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("AskStore (src/ask.ts): unified markAnswered/answer state transition & atomic saves", () => {
  const q1: AskQuestion = { id: "q1", question: "Ship patch?", options: ["Yes", "No"], multi: false };

  test("markAnswered() and answer() produce consistent answered, answeredAt, answer, status, pointerStale, and atomic persistence", () => {
    const dir = mkTmp("ask-unify-");
    const hub = mkHub();
    try {
      const store = new AskStore(dir, 1_000, hub);

      // Path A: answered via button pick (answer())
      const sPick = store.create("ch-1", [q1], 1_000);
      store.recordMessage(sPick.setId, 0, "m-pick");
      store.recordPointer(sPick.setId, "fm", "ptr-pick");
      const resPick = store.answer(AskStore.customId(sPick.setId, 0), ["0"], 2_000);
      expect(resPick).not.toBe("partial");
      expect(resPick).not.toBe("unknown");
      const closedPick = store.closedSet(sPick.setId)!;
      expect(closedPick.answered).toBe(true);
      expect(closedPick.answeredAt).toBe(2_000);
      expect(closedPick.answer).toBe("Yes");
      expect(closedPick.status).toBe("answered");
      expect(store.pointerStale(sPick.setId)).toBe(true);

      // Path B: answered via Discord reply (markAnswered())
      const sReply = store.create("ch-1", [q1], 1_100);
      store.recordMessage(sReply.setId, 0, "m-reply");
      store.recordPointer(sReply.setId, "fm", "ptr-reply");
      store.setPicks(AskStore.customId(sReply.setId, 0), new Set([0]));
      store.setNote(AskStore.customId(sReply.setId, 0), "draft note");
      const marked = store.markAnswered(["m-reply"], "reply", 2_500, "Yes, ship it");
      expect(marked).toEqual([sReply.setId]);

      const openReply = store.openSets("ch-1", 2_500).find((x) => x.setId === sReply.setId)!;
      expect(openReply.answered).toBe(true);
      expect(openReply.answeredAt).toBe(2_500);
      expect(openReply.answer).toBe("Yes, ship it");
      expect(openReply.status).toBe("answered");
      expect(openReply.pending?.["0"]).toBeUndefined();
      expect(openReply.notes?.["0"]).toBeUndefined();
      expect(store.pointerStale(sReply.setId)).toBe(true);

      // Closing a markAnswered set preserves every unified field identically!
      store.close([sReply.setId], "closed", 2_600);
      const closedReply = store.closedSet(sReply.setId)!;
      expect(closedReply.answered).toBe(true);
      expect(closedReply.answeredAt).toBe(2_500);
      expect(closedReply.answer).toBe("Yes, ship it");
      expect(closedReply.status).toBe("answered");

      // Reload from atomic asks.json and verify no temp files remain.
      const files = readdirSync(dir);
      expect(files).toEqual(["asks.json"]);
      const reloaded = new AskStore(dir, 2_700, hub);
      expect(reloaded.closedSet(sPick.setId)?.status).toBe("answered");
      expect(reloaded.closedSet(sReply.setId)?.answer).toBe("Yes, ship it");

      // Expiry + pointer sweep emit turboLog entries.
      const sExp = reloaded.create("ch-1", [q1], 2_700);
      const sOld = reloaded.create("ch-1", [{ ...q1, id: "old", question: "An answered one?" }], 2_700);
      reloaded.setById(sOld.setId)!.answered = true;
      reloaded.openSets("ch-1", 2_700 + ASK_TTL_MS + 1000); // an answered set still leaves after 7 days
      reloaded.close([sExp.setId], "expired", 2_700 + ASK_TTL_MS + 1000);
      expect(reloaded.closedSet(sExp.setId)?.status).toBe("expired");
      reloaded.dropPointers(sPick.setId, ["ptr-pick"]);

      const vars = hub.query({ limit: 300 }).map((e) => e.varName);
      expect(vars).toContain("create");
      expect(vars).toContain("answer");
      expect(vars).toContain("markAnswered");
      expect(vars).toContain("close");
      expect(vars).toContain("expire");
      expect(vars).toContain("dropPointers");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Auto-decider (src/decider.ts): breaks 24h auto-decide repeat loop with explicit escalation", () => {
  const routineQ: AskQuestion = {
    id: "q1",
    question: "Re-sync the firstmate index path and try again?",
    options: ["Done, try again", "Skip"],
    recommended: 0,
    multi: false,
  };

  test("tracks repeats per (channelId, cardKey, question) and escalates at maxRepeats=2", () => {
    const dir = mkTmp("decider-repeat-");
    const hub = mkHub();
    try {
      const tracker = new AutoDecideRepeatTracker({
        file: join(dir, "repeats.json"),
        maxRepeats: 2,
        hub,
      });

      // 1st evaluation (first_seen): auto-pick proceeds.
      const v1 = classifySet([routineQ], {
        channelId: "ch-fm",
        cardId: "unit-firstmate-index-path",
        repeatTracker: tracker,
        now: 10_000,
        hub,
      });
      expect(v1.owner).toBe(false);

      // 2nd evaluation (repeat #1): warned once, not yet escalated when maxRepeats=2.
      const v2 = classifySet([routineQ], {
        channelId: "ch-fm",
        cardId: "unit-firstmate-index-path",
        repeatTracker: tracker,
        now: 20_000,
        hub,
      });
      expect(v2.owner).toBe(false);
      if (!v2.owner) {
        expect(v2.repeatCount).toBe(1);
        expect(v2.repeatWarned).toBe(true);
      }

      // 3rd evaluation (repeat #2 >= maxRepeats): MUST escalate to owner to break the 24h loop!
      const v3 = classifySet([routineQ], {
        channelId: "ch-fm",
        cardId: "unit-firstmate-index-path",
        repeatTracker: tracker,
        now: 30_000,
        hub,
      });
      expect(v3.owner).toBe(true);
      if (v3.owner) {
        expect(v3.escalate).toBe(true);
        expect(v3.reason).toBe("auto_decide_repeat_loop");
        expect(v3.repeatCount).toBe(2);
      }

      // Persisted tracker survives restart: v3 escalated without mutating count, and reloaded tracker still escalates.
      const reloaded = new AutoDecideRepeatTracker({ file: join(dir, "repeats.json"), maxRepeats: 2, hub });
      expect(reloaded.count("ch-fm", routineQ.question, "unit-firstmate-index-path", 31_000)).toBe(1);
      expect(reloaded.peek({ channelId: "ch-fm", question: routineQ.question, cardKey: "unit-firstmate-index-path", now: 31_000 }).escalate).toBe(true);
      const v4 = classifySet([routineQ], {
        channelId: "ch-fm",
        cardId: "unit-firstmate-index-path",
        repeatTracker: reloaded,
        now: 31_000,
        hub,
      });
      expect(v4.owner).toBe(true);
      if (v4.owner) expect(v4.repeatCount).toBe(2);
      const immediate = evaluateAutoPickRepeat({
        channelId: "ch-fm",
        cardKey: "unit-firstmate-dbsync-path",
        question: routineQ.question,
        priorCount: 1,
        maxRepeats: 1,
        hub,
      });
      expect(immediate.escalate).toBe(true);
      expect(immediate.reason).toBe("auto_decide_repeat_loop");
      expect(immediate.repeatCount).toBe(1);

      const warnVars = hub.query({ level: "WARN" }).map((e) => e.varName);
      expect(warnVars).toContain("repeatDetected");
      expect(warnVars).toContain("repeatEscalate");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Queued cards (src/queued.ts): complete cleanup of q/action/job on answer and cancel", () => {
  const link = (id: string) => `https://discord.com/channels/1/2/${id}`;

  test("clearCancelledCards clears waiting/open/blocked/partial cards' q, action, queued, and job, logging non-zero exits", async () => {
    const dir = mkTmp("queued-cancel-");
    const hub = mkHub();
    try {
      const itemsFile = join(dir, "items.json");
      writeFileSync(
        itemsFile,
        JSON.stringify({
          items: [
            { id: "c-wait", s: "waiting", q: link("10000000000000001"), action: "Tap Yes or No", job: "pane-old" },
            { id: "c-part", s: "partial", q: link("10000000000000002"), queued: 12345, action: "Old step" },
            { id: "c-fail", s: "open", q: link("10000000000000003"), action: "Will fail" },
            { id: "c-run", s: "running", q: link("10000000000000001") }, // running: untouched
          ],
        }),
      );
      const callsFile = join(dir, "calls");
      const fm = join(dir, "fm");
      writeFileSync(
        fm,
        `#!/bin/sh\necho "$*" >> ${callsFile}\nif [ "$2" = "c-fail" ]; then echo "boom" >&2; exit 1; fi\nexit 0\n`,
      );
      chmodSync(fm, 0o755);

      const cleared = await clearCancelledCards(
        ["10000000000000001", "10000000000000002", "10000000000000003"],
        { file: itemsFile, fm, hub },
      );

      expect(cleared).toEqual(["c-wait", "c-part"]);
      const calls = readFileSync(callsFile, "utf8").trim().split("\n");
      expect(calls).toEqual([
        "set c-wait partial 🚫 question cancelled by owner --from waiting,open,blocked,partial",
        "q c-wait -",
        "action c-wait - --from partial",
        "field c-wait job -",
        "set c-part partial 🚫 question cancelled by owner --from waiting,open,blocked,partial",
        "q c-part -",
        "action c-part - --from partial",
        "field c-part queued -",
        "set c-fail partial 🚫 question cancelled by owner --from waiting,open,blocked,partial",
      ]);

      // Non-zero fm exit MUST be logged loudly via turboError (never silent).
      expect(hub.query({ level: "ERROR" }).some((e) => e.label === "queued-cancel-fm-failed")).toBe(true);
      expect(hub.query({ level: "STATE" }).some((e) => e.machineId === "cardLifecycle" && e.eventType === "CANCEL_MENU")).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("markQueued clears stale q and action on answered waiting/open cards", async () => {
    const dir = mkTmp("queued-answer-");
    const hub = mkHub();
    try {
      const itemsFile = join(dir, "items.json");
      writeFileSync(
        itemsFile,
        JSON.stringify({
          items: [
            { id: "c-open", s: "open", q: link("20000000000000001"), action: "Pick one option", job: "old-job" },
          ],
        }),
      );
      const callsFile = join(dir, "calls");
      const fm = join(dir, "fm");
      writeFileSync(fm, `#!/bin/sh\necho "$*" >> ${callsFile}\nexit 0\n`);
      chmodSync(fm, 0o755);

      const now = new Date(2026, 10, 23, 14, 15).getTime();
      const got = await markQueued(
        { messageIds: ["20000000000000001"], itemIds: [] },
        {
          file: itemsFile,
          fm,
          now,
          receipts: join(dir, "none"),
          answers: new Map([["20000000000000001", "Proceed"]]),
          clearStaleJob: true,
          hub,
        },
      );
      expect(got).toEqual(["c-open"]);
      const calls = readFileSync(callsFile, "utf8").trim().split("\n");
      expect(calls).toEqual([
        `field c-open queued ${now}`,
        "set c-open partial 📨 answered 14:15: Proceed --from blocked,waiting,open,partial",
        "q c-open -",
        "action c-open - --from partial",
        "field c-open job -",
      ]);
      expect(hub.query({ level: "STATE" }).some((e) => e.machineId === "cardLifecycle" && e.eventType === "ANSWER_MENU")).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Outbound (src/outbound.ts): fm-guard edit-in-place finalizer & delivery pipeline", () => {
  test("FIRSTMATE status message NEVER calls DELETE; edits in place to strip Stop/Cancel buttons", async () => {
    const hub = mkHub();
    let deleteCalls = 0;
    const edits: Array<{ content?: string; components: unknown[] }> = [];
    const msg: FinalizableMessage = {
      id: "msg-fm-1",
      channelId: "fm-chan-123",
      content: "⚙️ Working…",
      edit: async (payload) => {
        edits.push({ content: payload.content, components: payload.components });
      },
      delete: async () => {
        deleteCalls++;
        throw new FirstmateDeleteBlocked("/channels/fm-chan-123/messages/msg-fm-1");
      },
    };

    const res = await finalizeStatusMessage(msg, {
      channelId: "fm-chan-123",
      firstmateChannelId: "fm-chan-123",
      finalText: "✅ Completed with token ghp_" + "a".repeat(36),
      hub,
    });

    expect(deleteCalls).toBe(0); // NEVER attempted DELETE on FIRSTMATE!
    expect(res.action).toBe("edited");
    expect(res.inFirstmate).toBe(true);
    expect(edits.length).toBe(1);
    expect(edits[0]?.components).toEqual([]);
    // Secrets in final status text are redacted too.
    expect(edits[0]?.content).not.toContain("a".repeat(36));
    expect(hub.query({ level: "STATE" }).some((e) => e.machineId === "outboundDelivery" && e.eventType === "APPLY_FIRSTMATE_CHROME")).toBe(true);
  });

  test("non-FIRSTMATE channel deletes working notice cleanly, and falls back to edit if fm-guard blocks delete", async () => {
    const hub = mkHub();
    let deleteCalls = 0;
    let editCalls = 0;
    const normalMsg: FinalizableMessage = {
      id: "msg-std-1",
      channelId: "dev-chan-456",
      content: "⚙️ Working…",
      edit: async () => {
        editCalls++;
      },
      delete: async () => {
        deleteCalls++;
      },
    };

    const r1 = await finalizeStatusMessage(normalMsg, {
      channelId: "dev-chan-456",
      firstmateChannelId: "fm-chan-123",
      hub,
    });
    expect(r1.action).toBe("deleted");
    expect(deleteCalls).toBe(1);
    expect(editCalls).toBe(0);

    // Safety net: even if inFirstmate was omitted, FirstmateDeleteBlocked triggers edit-in-place fallback!
    const guardedEdits: Array<unknown[]> = [];
    const guardedMsg: FinalizableMessage = {
      id: "msg-guarded-2",
      channelId: "unknown-ch",
      content: "⏳ Queued.",
      edit: async (p) => {
        guardedEdits.push(p.components);
      },
      delete: async () => {
        throw new FirstmateDeleteBlocked("/channels/unknown-ch/messages/msg-guarded-2");
      },
    };
    const r2 = await finalizeStatusMessage(guardedMsg, { firstmateChannelId: "different", hub });
    expect(r2.action).toBe("edited");
    expect(guardedEdits).toEqual([[]]);
    expect(hub.query({ level: "WARN" }).some((e) => e.varName === "fmGuardFallback")).toBe(true);
  });

  test("deliverOutboundMessages retries transient 429, finalizes FIRSTMATE chrome in-place, and always cleans up temp", async () => {
    const hub = mkHub();
    let sendAttempts = 0;
    let tempCleaned = false;
    let deleteCalls = 0;
    const edits: unknown[] = [];
    const workingMessage: FinalizableMessage = {
      id: "w-1",
      channelId: "fm-chan-123",
      content: "⚙️ Working…",
      edit: async (p) => void edits.push(p),
      delete: async () => {
        deleteCalls++;
      },
    };

    const res = await deliverOutboundMessages({
      deliveryId: "del-1",
      channelId: "fm-chan-123",
      firstmateChannelId: "fm-chan-123",
      text: "Hello with secret sk-ant-abcdefghijklmnop12345",
      send: async (chunk) => {
        sendAttempts++;
        if (sendAttempts === 1) {
          const err = new Error("429 Too Many Requests") as Error & { status?: number };
          err.status = 429;
          throw err;
        }
        return chunk.content;
      },
      workingMessage,
      finalStatusText: "✅ Delivered.",
      cleanupTemp: () => {
        tempCleaned = true;
      },
      maxRetries: 2,
      baseDelayMs: 5,
      hub,
    });

    expect(res.ok).toBe(true);
    expect(res.state).toBe("delivered");
    expect(sendAttempts).toBe(2);
    expect(res.sent[0]).not.toContain("abcdefghijklmnop12345");
    expect(deleteCalls).toBe(0);
    expect(edits.length).toBe(1);
    expect(res.chrome?.action).toBe("edited");
    expect(tempCleaned).toBe(true);
    expect(res.tempCleaned).toBe(true);

    const stripped = await stripMessageComponents(workingMessage, { content: "Done", hub });
    expect(stripped.ok).toBe(true);
  });

  test("MAJOR #4: finalizeStatusMessage uses zero transient XState actors and deliverOutboundMessages stops its XState actor in finally on uncaught throw", async () => {
    const actorProto = Object.getPrototypeOf(createActor(outboundDeliveryMachine, { input: { deliveryId: "proto", channelId: "c", inFirstmate: false } })) as { stop: () => unknown };
    const stopSpy = spyOn(actorProto, "stop");
    try {
      // 1. finalizeStatusMessage: direct turboState without transient actor spawn; propagates unexpected getter throw cleanly
      const throwingMsg: FinalizableMessage = {
        id: "throw-msg-1",
        channelId: "fm-chan-throw",
        get content(): string {
          throw new Error("unexpected-getter-boom");
        },
        edit: async () => {},
        delete: async () => {},
      };
      const beforeFinalize = stopSpy.mock.calls.length;
      await expect(
        finalizeStatusMessage(throwingMsg, {
          channelId: "fm-chan-throw",
          firstmateChannelId: "fm-chan-throw",
          inFirstmate: true,
          hub: mkHub(),
        }),
      ).rejects.toThrow("unexpected-getter-boom");
      expect(stopSpy.mock.calls.length).toBe(beforeFinalize);

      // 2. deliverOutboundMessages: force an unexpected throw inside transition/turboState (throwing hub.emit)
      const throwingHub = mkHub();
      throwingHub.emit = () => {
        throw new Error("hub-emit-boom");
      };
      const beforeDeliver = stopSpy.mock.calls.length;
      await expect(
        deliverOutboundMessages({
          channelId: "std-chan-throw",
          text: "hello",
          send: async () => "ok",
          hub: throwingHub,
        }),
      ).rejects.toThrow("hub-emit-boom");
      expect(stopSpy.mock.calls.length).toBeGreaterThan(beforeDeliver);
    } finally {
      stopSpy.mockRestore();
    }
  });
});

describe("Wired review regressions (Blocker #1, Major #5/#6/#7, Minor #9/#12, Nit #13/#15, M5)", () => {
  test("Blocker #1: Mirror.paneHealth() returns 'unknown' on transient herdr failure instead of 'gone'", async () => {
    const dir = mkTmp("mirror-panehealth-");
    const hub = mkHub();
    const rigHost = HOSTS.find((h) => h.machine === "rig")!;
    const origHerdr = rigHost.herdr;
    const githubRoot = join(homedir(), "Github");
    const createdGithubRoot = !existsSync(githubRoot);
    if (createdGithubRoot) mkdirSync(githubRoot, { recursive: true });
    try {
      const fakeHerdr = join(dir, "fake-herdr.sh");
      writeFileSync(
        fakeHerdr,
        "#!/usr/bin/env bash\necho 'error: dial unix /tmp/herdr.sock: connection refused' >&2\nexit 1\n",
        "utf8",
      );
      chmodSync(fakeHerdr, 0o755);
      rigHost.herdr = fakeHerdr;

      const agentsFile = join(dir, "agents.json");
      const entry: MirrorEntry = {
        machine: "rig",
        paneId: "w1:p99",
        tabId: "t99",
        workspace: "ws",
        tab: "job-health",
        name: "job-health",
        cwd: githubRoot,
        sessionFile: null,
        channelId: "ch-pane-health",
        archived: false,
      };
      writeFileSync(agentsFile, JSON.stringify([entry]), "utf8");

      const m = new Mirror(null, agentsFile, new Set(), { hub });
      const transientStatus = await m.paneHealth("ch-pane-health");
      expect(transientStatus).toBe("unknown");

      // Permanent "pane not found" still returns "gone".
      writeFileSync(fakeHerdr, "#!/usr/bin/env bash\necho 'pane not found' >&2\nexit 1\n", "utf8");
      const goneStatus = await m.paneHealth("ch-pane-health");
      expect(goneStatus).toBe("gone");
    } finally {
      rigHost.herdr = origHerdr;
      if (createdGithubRoot) rmSync(githubRoot, { recursive: true, force: true });
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Major #5: PaneJobQueue emits HEALTH_RECOVERED/PANE_RECOVERED on attempt===1 after prior transient error, and leaves verifyingDelivery on stale/gone", async () => {
    const dir = mkTmp("jq-health-recover-");
    const hub = mkHub();
    try {
      let healthMode: PaneHealthStatus = "live";
      let failHerdr = true;
      let now = 1_000_000;
      const jq = new PaneJobQueue({
        file: join(dir, "jq.json"),
        herdr: async (args) => {
          if (failHerdr) return { code: 1, out: "connection refused" };
          if (args[0] === "agent") return { code: 0, out: JSON.stringify({ result: { pane: { agent_status: "busy", focused: false } } }) };
          return { code: 0, out: "" };
        },
        readTail: () => null,
        fileSize: () => 0,
        jobLive: async () => healthMode === "live",
        paneHealth: async () => healthMode,
        editNote: async () => {},
        latestAfter: async () => null,
        runNormally: async () => {},
        now: () => now,
        maxHealthRetries: 0,
        healthRetryBaseDelayMs: 1,
        deliveryVerifyMs: 10 * 3600_000,
        hub,
      });

      jq.add("w1:p55", { messageId: "m1", channelId: "ch-55", noteId: "n1", url: "https://d/1", text: "hello" });
      // Tick 1: transient herdr error leaves actor in unknownHealth.
      await jq.tick();
      // Tick 2: herdr recovers on attempt === 1 -> MUST emit HEALTH_RECOVERED!
      failHerdr = false;
      await jq.tick();
      const states = hub.query({ level: "STATE" });
      expect(states.some((e) => e.eventType === "HEALTH_RECOVERED")).toBe(true);

      // Tick 3 -> 4: transient paneHealth exhaustion enters paneGone, then attempt === 1 live emits PANE_RECOVERED!
      healthMode = "unknown";
      await jq.tick();
      healthMode = "live";
      await jq.tick();
      expect(hub.query({ level: "STATE" }).some((e) => e.eventType === "PANE_RECOVERED")).toBe(true);

      // Verify stale delivery exit emits VERIFY_TIMEOUT_90S + FALLBACK_COMPLETE.
      const q = jq.queues.get("w1:p55")!;
      q.delivered = {
        at: now,
        verifiedAt: now,
        afterId: "m0",
        sessionFile: join(dir, "s.jsonl"),
        size: 0,
        noteIds: ["n1"],
        notes: { n1: "delivered" },
        items: [],
      };
      // Advance past DELIVERY_TURN_STALE_MS (6h) to hit stale branch.
      now += 7 * 3600_000;
      await jq.tick();
      const staleStates = hub.query({ level: "STATE" }).map((e) => e.eventType);
      expect(staleStates).toContain("VERIFY_TIMEOUT_90S");
      expect(staleStates).toContain("FALLBACK_COMPLETE");

      // Verify health === "gone" clearing q.delivered emits DELIVERY_VERIFIED.
      q.delivered = {
        at: now,
        afterId: "m0",
        sessionFile: join(dir, "s.jsonl"),
        size: 0,
        noteIds: ["n1"],
        notes: { n1: "delivered" },
        items: [],
      };
      healthMode = "gone";
      await jq.tick();
      expect(hub.query({ level: "STATE" }).map((e) => e.eventType)).toContain("DELIVERY_VERIFIED");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Major #6 + Minor #12: outbound unwraps Effect Exit causes (code 10008, FirstmateDeleteBlocked), uses APPLY_EDIT_IN_PLACE, and redacts once", async () => {
    const hub = mkHub();
    // 1. Numeric Discord code 10008 without "Unknown Message" text is detected through Effect Exit + Cause.squash.
    const unknownMsg: FinalizableMessage = {
      id: "m-10008",
      channelId: "ch-std",
      content: "Working…",
      edit: async () => {
        const err = Object.assign(new Error("opaque discord error"), { code: 10008 });
        throw err;
      },
      delete: async () => {
        const err = Object.assign(new Error("opaque discord error"), { code: 10008 });
        throw err;
      },
    };
    const stripRes = await stripMessageComponents(unknownMsg, { content: "Done", maxRetries: 0, hub });
    expect(stripRes.ok).toBe(true);
    const delUnknownRes = await finalizeStatusMessage(unknownMsg, { channelId: "ch-std", inFirstmate: false, maxRetries: 0, hub });
    expect(delUnknownRes.action).toBe("deleted");

    // 2. FirstmateDeleteBlocked with non-matching message text still triggers edit-in-place fallback.
    let fallbackEdited = false;
    const fmGuardMsg: FinalizableMessage = {
      id: "m-fm-guard",
      channelId: "ch-std",
      content: "Working…",
      edit: async () => {
        fallbackEdited = true;
      },
      delete: async () => {
        throw new FirstmateDeleteBlocked("blocked");
      },
    };
    const guardRes = await finalizeStatusMessage(fmGuardMsg, { channelId: "ch-std", inFirstmate: false, maxRetries: 0, hub });
    expect(guardRes.action).toBe("edited");
    expect(fallbackEdited).toBe(true);

    // 3. Non-FIRSTMATE keepContent edit-in-place emits APPLY_EDIT_IN_PLACE and reaches editingInPlace cleanly.
    const editHub = mkHub();
    const keepMsg: FinalizableMessage = {
      id: "m-keep",
      channelId: "ch-std",
      content: "Status",
      edit: async () => {},
      delete: async () => {
        throw new Error("should not delete");
      },
    };
    const keepRes = await finalizeStatusMessage(keepMsg, {
      channelId: "ch-std",
      inFirstmate: false,
      keepContent: true,
      maxRetries: 0,
      hub: editHub,
    });
    expect(keepRes.action).toBe("edited");
    const chromeStates = editHub.query({ level: "STATE" });
    expect(chromeStates.some((e) => e.eventType === "APPLY_EDIT_IN_PLACE" && e.nextState?.includes("editingInPlace"))).toBe(true);

    // 4. Minor #12: known secret redacted before pattern pass; pattern hits not double-counted.
    seedSecretValuesForTests(["SUPER_SECRET_VALUE_98765"]);
    try {
      const out = prepareOutbound("leak SUPER_SECRET_VALUE_98765 and token " + ["ghp", "123456789012345678901234567890123456"].join("_"));
      expect(out.messages[0]?.content).not.toContain("SUPER_SECRET_VALUE_98765");
      expect(out.hits["known-secret"]).toBe(1);
      expect(out.hits["github-token"]).toBe(1);
    } finally {
      seedSecretValuesForTests([]);
    }
  });

  test("Major #7: JobQueue notifies newly created actors of active drain and emits DRAIN_EXPIRED when drain TTL lapses", async () => {
    const hub = mkHub();
    let now = 10_000;
    const ran: string[] = [];
    const q = new JobQueue<void>(2, {
      now: () => now,
      hub,
    });
    q.drain(5_000);
    expect(q.draining()).toBe(true);

    q.enqueue({
      key: "ch-drain-new",
      label: "after-drain",
      preview: "test",
      run: async () => {
        ran.push("after-drain");
      },
      onDone: () => {},
    });
    await tick();
    expect(ran).toEqual([]);

    // Advance past drainUntil: kick() resets drainUntil/drainSince, emits DRAIN_EXPIRED, and runs the job.
    now = 16_000;
    q.kick();
    await tick();
    expect(q.draining()).toBe(false);
    expect(q.drainInfo()).toEqual({ draining: false, since: 0, until: 0 });
    expect(ran).toEqual(["after-drain"]);
    expect(hub.query({ level: "STATE" }).some((e) => e.eventType === "DRAIN_EXPIRED")).toBe(true);
  });

  test("Minor #9 + Nit #15: digestText includes repeat warnings line and multi-question escalation does not pollute sibling counts", () => {
    const dir = mkTmp("decider-nit15-");
    const hub = mkHub();
    try {
      const tracker = new AutoDecideRepeatTracker({ file: join(dir, "repeats.json"), maxRepeats: 2, hub });
      const qRepeat: AskQuestion = { id: "q-rep", question: "Retry index sync?", options: ["Yes", "No"], recommended: 0, multi: false };
      const qFresh: AskQuestion = { id: "q-fresh", question: "Enable verbose telemetry?", options: ["Yes", "No"], recommended: 0, multi: false };

      // Prime qRepeat with 2 auto-decisions (first_seen + repeat_warned).
      expect(classifySet([qRepeat], { channelId: "c1", cardId: "card-1", repeatTracker: tracker, now: 1_000, hub }).owner).toBe(false);
      expect(classifySet([qRepeat], { channelId: "c1", cardId: "card-1", repeatTracker: tracker, now: 2_000, hub }).owner).toBe(false);

      // Now ask [qFresh, qRepeat] together: whole set escalates because of qRepeat, MUST NOT pollute qFresh!
      const escalated = classifySet([qFresh, qRepeat], { channelId: "c1", cardId: "card-1", repeatTracker: tracker, now: 3_000, hub });
      expect(escalated.owner).toBe(true);

      // Asking qFresh alone afterward must be first_seen (NOT repeatWarned).
      const freshCheck = classifySet([qFresh], { channelId: "c1", cardId: "card-1", repeatTracker: tracker, now: 4_000, hub });
      expect(freshCheck.owner).toBe(false);
      if (!freshCheck.owner) {
        expect(freshCheck.repeatWarned).toBeUndefined();
      }

      // digestText includes repeat warnings breakdown when present and omits when 0.
      const withWarn = digestText(
        [
          { id: "1", at: 200, channelId: "c1", kind: "pick", question: "Q1?", choice: "A", why: "recommended" },
          { id: "2", at: 300, channelId: "c1", kind: "repeat-warn", question: "Q2?", choice: "B", why: "repeat" },
        ],
        100,
        "g1",
      );
      expect(withWarn).toContain("2 decisions");
      expect(withWarn).toContain("- 🔁 repeat warnings: 1\n");

      const withoutWarn = digestText(
        [{ id: "1", at: 200, channelId: "c1", kind: "pick", question: "Q1?", choice: "A", why: "recommended" }],
        100,
        "g1",
      );
      expect(withoutWarn).not.toContain("repeat warnings");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Nit #13: AskStore closeCopies() and answerRepeats() populate status: 'answered' and derived answer", () => {
    const dir = mkTmp("ask-copies-");
    try {
      const store = new AskStore(join(dir, "asks.json"));
      const q: AskQuestion = { id: "q1", question: "Use fast path?", options: ["Fast", "Safe"], multi: false };
      const s1 = store.create("ch-1", [q], 10_000);
      const s2 = store.create("ch-2", [q], 15_000);
      const s3 = store.create("ch-3", [q], 100_000);

      store.answer(AskStore.customId(s1.setId, 0), ["0"], 20_000);
      const copies = store.closeCopies(s1.setId, 20_000);
      expect(copies.length).toBe(1);
      expect(copies[0]!.setId).toBe(s2.setId);
      expect(copies[0]!.status).toBe("answered");
      expect(copies[0]!.answer).toBe("Fast");
      expect(copies[0]!.answerVia).toBe("copy");

      const repeats = store.answerRepeats(s1.setId, 110_000);
      expect(repeats.closed.length).toBe(1);
      expect(repeats.closed[0]!.setId).toBe(s3.setId);
      expect(repeats.closed[0]!.status).toBe("answered");
      expect(repeats.closed[0]!.answer).toBe("Fast");
      expect(repeats.closed[0]!.answerVia).toBe("copy");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("M5: stepCardLifecycle hydrates waiting/open cards via PLAN so CANCEL_MENU transitions to planned instead of backlog", async () => {
    const dir = mkTmp("queued-m5-");
    const hub = mkHub();
    try {
      const itemsFile = join(dir, "items.json");
      const fakeFm = join(dir, "fm");
      writeFileSync(fakeFm, "#!/usr/bin/env bash\nexit 0\n", "utf8");
      chmodSync(fakeFm, 0o755);
      writeFileSync(
        itemsFile,
        JSON.stringify({
          items: [
            { id: "c-wait", s: "waiting", q: "https://discord.com/channels/1/2/10000000000000901", action: "Review" },
            { id: "c-open", s: "open", q: "https://discord.com/channels/1/2/10000000000000902" },
          ],
        }),
      );
      await clearCancelledCards(["10000000000000901", "10000000000000902"], { file: itemsFile, fm: fakeFm, hub });
      const cardStates = hub.query({ level: "STATE" }).filter((e) => e.machineId === "cardLifecycle");
      expect(cardStates.length).toBe(2);
      for (const st of cardStates) {
        expect(st.nextState).toBe("planned");
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});


