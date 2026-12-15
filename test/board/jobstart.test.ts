import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  cardJobTokens,
  discordErrorCode,
  DONE_EMOJI,
  JobStartTracker,
  resolveCardJobChannel,
  shouldTrackStartMessage,
  type JobStartMessageLike,
} from "../../src/board/jobstart.ts";
import { setMentionCheck } from "../../src/format/mention.ts";

function makeDir(): string {
  return mkdtempSync(join(tmpdir(), "jobstart-test-"));
}

function fakeMsg(channelId: string, id: string, initialContent: string) {
  const edits: string[] = [];
  const reacts: string[] = [];
  const msg: JobStartMessageLike = {
    id,
    channelId,
    content: initialContent,
    edit: async (next: string) => {
      edits.push(next);
      msg.content = next;
    },
    react: async (emoji: string) => {
      reacts.push(emoji);
    },
  };
  return { msg, edits, reacts };
}

describe("cardJobTokens and resolveCardJobChannel", () => {
  test("normalizes single string, comma list, array, and empty values", () => {
    expect(cardJobTokens("wB:p1")).toEqual(["wB:p1"]);
    expect(cardJobTokens("wB:p1, wB:p2 , ")).toEqual(["wB:p1", "wB:p2"]);
    expect(cardJobTokens([" wB:p3 ", 42, "", "tab-a"])).toEqual(["wB:p3", "tab-a"]);
    expect(cardJobTokens(undefined)).toEqual([]);
    expect(cardJobTokens(null)).toEqual([]);
  });

  test("resolves first live job channel and excludes self-channel", () => {
    const cards = [
      { id: "c1", s: "running", job: "wB:p1,wB:p2" },
      { id: "c2", s: "running", job: ["wB:p3"] },
    ];
    const map: Record<string, string> = { "wB:p1": "111", "wB:p2": "222", "wB:p3": "333" };
    expect(resolveCardJobChannel("c1", cards, (t) => map[t])).toBe("111");
    expect(resolveCardJobChannel("c1", cards, (t) => map[t], "111")).toBe("222");
    expect(resolveCardJobChannel("c2", cards, (t) => map[t], "333")).toBeUndefined();
    expect(resolveCardJobChannel("missing", cards, (t) => map[t])).toBeUndefined();
  });
});

describe("shouldTrackStartMessage", () => {
  test("tracks active card start messages in FIRSTMATE and stack threads, skips done and job channels", () => {
    expect(
      shouldTrackStartMessage({
        cardId: "c1",
        cardStatus: "running",
        cardHasJob: true,
        explicitRef: true,
        targetChannelId: "stack-thread",
        jobChannelId: "job-ch",
        isMirroredJobChannel: false,
        isFirstmateOrStack: true,
      }),
    ).toBe(true);

    // Queued/planned card explicitly tagged in FIRSTMATE/stack is tracked.
    expect(
      shouldTrackStartMessage({
        cardId: "c2",
        cardStatus: "planned",
        cardHasJob: false,
        explicitRef: true,
        targetChannelId: "firstmate",
        isMirroredJobChannel: false,
        isFirstmateOrStack: true,
      }),
    ).toBe(true);

    // Already done card is never tracked.
    expect(
      shouldTrackStartMessage({
        cardId: "c3",
        cardStatus: "done",
        cardHasJob: true,
        explicitRef: true,
        targetChannelId: "firstmate",
        isMirroredJobChannel: false,
        isFirstmateOrStack: true,
      }),
    ).toBe(false);

    // Message inside a mirrored job channel or the job's own channel is never tracked.
    expect(
      shouldTrackStartMessage({
        cardId: "c1",
        cardStatus: "running",
        cardHasJob: true,
        explicitRef: true,
        targetChannelId: "job-ch",
        jobChannelId: "job-ch",
        isMirroredJobChannel: false,
        isFirstmateOrStack: false,
      }),
    ).toBe(false);

    expect(
      shouldTrackStartMessage({
        cardId: "c1",
        cardStatus: "running",
        cardHasJob: true,
        explicitRef: true,
        targetChannelId: "other-job-ch",
        jobChannelId: "job-ch",
        isMirroredJobChannel: true,
        isFirstmateOrStack: false,
      }),
    ).toBe(false);

    // Non-stack channel requires explicit ref + running/job.
    expect(
      shouldTrackStartMessage({
        cardId: "c1",
        cardStatus: "running",
        cardHasJob: true,
        explicitRef: true,
        targetChannelId: "general",
        jobChannelId: "job-ch",
        isMirroredJobChannel: false,
        isFirstmateOrStack: false,
      }),
    ).toBe(true);
    expect(
      shouldTrackStartMessage({
        cardId: "c1",
        cardStatus: "backlog",
        cardHasJob: false,
        explicitRef: true,
        targetChannelId: "general",
        isMirroredJobChannel: false,
        isFirstmateOrStack: false,
      }),
    ).toBe(false);
  });
});

describe("discordErrorCode", () => {
  test("extracts numeric Discord codes safely", () => {
    expect(discordErrorCode({ code: 10008 })).toBe(10008);
    expect(discordErrorCode({ code: "10008" })).toBeUndefined();
    expect(discordErrorCode(new Error("boom"))).toBeUndefined();
    expect(discordErrorCode(null)).toBeUndefined();
  });
});

describe("JobStartTracker", () => {
  test("backfills job channel link once channel appears, then adds 💯 when card transitions to done", async () => {
    const dir = makeDir();
    setMentionCheck(null);
    try {
      const file = join(dir, "job-starts.json");
      const tracker = new JobStartTracker(file);
      expect(tracker.hasPending()).toBe(false);

      const ok = tracker.record({
        cardId: "ux-1",
        channelId: "1450000000268435456",
        messageId: "1450000001392508928",
        channelLinked: false,
        now: 1_000,
      });
      expect(ok).toBe(true);
      // Duplicate record is ignored; empty ids rejected.
      expect(
        tracker.record({
          cardId: "ux-1",
          channelId: "1450000000268435456",
          messageId: "1450000001392508928",
          channelLinked: false,
        }),
      ).toBe(false);
      expect(tracker.record({ cardId: "", channelId: "c", messageId: "m", channelLinked: false })).toBe(false);

      const { msg, edits, reacts } = fakeMsg(
        "1450000000268435456",
        "1450000001392508928",
        "Started **Discord UX** (`ux-1`).\n\n- 🧠 claude-opus-5-5\n- ⚓ [Card ↗](<https://dash.test/reports/firstmate/?item=ux-1>)",
      );

      let cardState = "running";
      let jobChannel: string | undefined;

      // Pass 1: channel not yet mirrored, card still running -> no edits, no reacts.
      const r1 = await tracker.sync({
        cards: () => [{ id: "ux-1", s: cardState, job: "wB:p42" }],
        byJob: (t) => (t === "wB:p42" ? jobChannel : undefined),
        guildId: "1450000000008388608",
        fetchMessage: async () => msg,
        now: () => 2_000,
      });
      expect(r1).toEqual({ linked: 0, reacted: 0, gone: 0, pruned: 0 });
      expect(edits).toEqual([]);
      expect(reacts).toEqual([]);

      // Pass 2: mirror.sync created the job channel -> backfills clickable link.
      jobChannel = "1450000001409286144";
      const r2 = await tracker.sync({
        cards: () => [{ id: "ux-1", s: cardState, job: "wB:p42" }],
        byJob: (t) => (t === "wB:p42" ? jobChannel : undefined),
        guildId: "1450000000008388608",
        fetchMessage: async () => msg,
        now: () => 3_000,
      });
      expect(r2).toEqual({ linked: 1, reacted: 0, gone: 0, pruned: 0 });
      expect(edits.length).toBe(1);
      expect(msg.content).toContain("· 💬 <#1450000001409286144>");
      expect(reacts).toEqual([]);

      // Persistence check: reload tracker from disk and complete the card.
      const reloaded = new JobStartTracker(file);
      expect(reloaded.hasPending()).toBe(true);
      cardState = "done";
      const r3 = await reloaded.sync({
        cards: () => [{ id: "ux-1", s: cardState, job: "wB:p42" }],
        byJob: (t) => (t === "wB:p42" ? jobChannel : undefined),
        guildId: "1450000000008388608",
        fetchMessage: async () => msg,
        now: () => 4_000,
      });
      expect(r3).toEqual({ linked: 0, reacted: 1, gone: 0, pruned: 0 });
      expect(reacts).toEqual([DONE_EMOJI]);
      expect(reloaded.hasPending()).toBe(false);

      // Pass 4: completely idle no-op (never fetches or double-reacts).
      let fetched = 0;
      const r4 = await reloaded.sync({
        cards: () => [{ id: "ux-1", s: "done", job: "wB:p42" }],
        byJob: () => jobChannel,
        fetchMessage: async () => {
          fetched++;
          return msg;
        },
        now: () => 5_000,
      });
      expect(r4).toEqual({ linked: 0, reacted: 0, gone: 0, pruned: 0 });
      expect(fetched).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("handles separate tailMessageId for link backfill while reacting 💯 on main start message", async () => {
    const dir = makeDir();
    setMentionCheck(null);
    try {
      const tracker = new JobStartTracker(join(dir, "job-starts.json"));
      tracker.record({
        cardId: "c-split",
        channelId: "100",
        messageId: "m-main",
        tailMessageId: "m-tail",
        channelLinked: false,
        now: 1_000,
      });
      const main = fakeMsg("100", "m-main", "Started big job...");
      const tail = fakeMsg("100", "m-tail", "- 🧠 claude-opus-5-5\n- ⚓ [Card ↗](<https://dash.test/reports/firstmate/?item=c-split>)");

      const res = await tracker.sync({
        cards: () => [{ id: "c-split", s: "done", job: "wB:p7" }],
        byJob: (t) => (t === "wB:p7" ? "1450000001354760192" : undefined),
        fetchMessage: async (_ch, mid) => (mid === "m-tail" ? tail.msg : main.msg),
        now: () => 2_000,
      });
      expect(res).toEqual({ linked: 1, reacted: 1, gone: 0, pruned: 0 });
      expect(tail.msg.content).toContain("<#1450000001354760192>");
      expect(main.reacts).toEqual([DONE_EMOJI]);
      expect(tail.reacts).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("marks message already linked when content already contains the channel mention", async () => {
    const dir = makeDir();
    try {
      const tracker = new JobStartTracker(join(dir, "job-starts.json"));
      tracker.record({ cardId: "c-has", channelId: "100", messageId: "m1", channelLinked: false, now: 1_000 });
      const { msg, edits } = fakeMsg("100", "m1", "Started in <#1450000001371537408>");
      const res = await tracker.sync({
        cards: () => [{ id: "c-has", s: "running", job: "wB:p8" }],
        byJob: () => "1450000001371537408",
        fetchMessage: async () => msg,
        now: () => 2_000,
      });
      expect(res).toEqual({ linked: 0, reacted: 0, gone: 0, pruned: 0 });
      expect(edits).toEqual([]);
      expect(tracker.records()[0]?.channelLinked).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("handles deleted messages, permanent Discord errors, transient retries, unreadable items, and corrupt state file", async () => {
    const dir = makeDir();
    try {
      const file = join(dir, "job-starts.json");
      writeFileSync(file, "{not valid json");
      const corrupt = new JobStartTracker(file);
      expect(corrupt.records()).toEqual([]);

      // Non-array JSON & malformed rows ignored safely.
      writeFileSync(file, JSON.stringify([{ bad: true }, { cardId: "ok-1", channelId: "c1", messageId: "m1", createdAt: 100, channelLinked: true, doneReacted: false }]));
      const loaded = new JobStartTracker(file);
      expect(loaded.records().length).toBe(1);

      // Unreadable items.json -> fail safe, no mutation.
      const rNull = await loaded.sync({
        cards: () => null,
        byJob: () => undefined,
        fetchMessage: async () => null,
      });
      expect(rNull).toEqual({ linked: 0, reacted: 0, gone: 0, pruned: 0 });
      expect(loaded.hasPending()).toBe(true);

      // Deleted message (fetch returns null) -> marked gone without error.
      const rGone = await loaded.sync({
        cards: () => [{ id: "ok-1", s: "done" }],
        byJob: () => undefined,
        fetchMessage: async () => null,
        now: () => 200,
      });
      expect(rGone.gone).toBe(1);
      expect(loaded.hasPending()).toBe(false);

      // Permanent Discord error (10008 Unknown Message) on react -> marked gone immediately.
      const logs: string[] = [];
      loaded.record({ cardId: "c-perm", channelId: "c1", messageId: "m-perm", channelLinked: true, now: 300 });
      const err10008 = Object.assign(new Error("Unknown Message"), { code: 10008 });
      const rPerm = await loaded.sync({
        cards: () => [{ id: "c-perm", s: "done" }],
        byJob: () => undefined,
        fetchMessage: async () => ({
          id: "m-perm",
          channelId: "c1",
          content: "x",
          edit: async () => {},
          react: async () => {
            throw err10008;
          },
        }),
        now: () => 400,
        log: (m) => logs.push(m),
      });
      expect(rPerm.gone).toBe(1);
      expect(logs.some((l) => l.includes("react failed"))).toBe(true);

      // Transient error retries and eventually succeeds.
      loaded.record({ cardId: "c-retry", channelId: "c1", messageId: "m-retry", channelLinked: true, now: 500 });
      let failOnce = true;
      const reacted: string[] = [];
      const rTransient = await loaded.sync({
        cards: () => [{ id: "c-retry", s: "done" }],
        byJob: () => undefined,
        fetchMessage: async () => {
          if (failOnce) {
            failOnce = false;
            throw new Error("ETIMEDOUT");
          }
          return {
            id: "m-retry",
            channelId: "c1",
            content: "x",
            edit: async () => {},
            react: async (e) => {
              reacted.push(e);
            },
          };
        },
        now: () => 600,
        log: (m) => logs.push(m),
      });
      expect(rTransient.reacted).toBe(0);
      expect(loaded.hasPending()).toBe(true);

      const rRecovered = await loaded.sync({
        cards: () => [{ id: "c-retry", s: "done" }],
        byJob: () => undefined,
        fetchMessage: async () => ({
          id: "m-retry",
          channelId: "c1",
          content: "x",
          edit: async () => {},
          react: async (e) => {
            reacted.push(e);
          },
        }),
        now: () => 700,
      });
      expect(rRecovered.reacted).toBe(1);
      expect(reacted).toEqual([DONE_EMOJI]);

      // Repeated transient errors cap at MAX_FAILS and mark gone.
      loaded.record({ cardId: "c-cap", channelId: "c1", messageId: "m-cap", channelLinked: false, now: 800 });
      let goneCount = 0;
      for (let i = 0; i < 10; i++) {
        const res = await loaded.sync({
          cards: () => [{ id: "c-cap", s: "running", job: "wB:p99" }],
          byJob: () => "1450000001384120320",
          fetchMessage: async () => ({
            id: "m-cap",
            channelId: "c1",
            content: "Started",
            edit: async () => {
              throw new Error("502 Bad Gateway");
            },
            react: async () => {},
          }),
          now: () => 900 + i,
          log: () => {},
        });
        goneCount += res.gone;
      }
      expect(goneCount).toBe(1);
      expect(loaded.hasPending()).toBe(false);

      // Verify state file on disk is valid JSON.
      const disk = JSON.parse(readFileSync(file, "utf8"));
      expect(Array.isArray(disk)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("prunes expired completed/gone records and ignores overlapping sync calls", async () => {
    const dir = makeDir();
    try {
      const tracker = new JobStartTracker(join(dir, "job-starts.json"));
      tracker.record({ cardId: "c-overlap", channelId: "c1", messageId: "m1", channelLinked: true, now: 1_000 });

      const gate = Promise.withResolvers<void>();
      let reactCalls = 0;
      const p1 = tracker.sync({
        cards: () => [{ id: "c-overlap", s: "done" }],
        byJob: () => undefined,
        fetchMessage: async () => ({
          id: "m1",
          channelId: "c1",
          content: "Started",
          edit: async () => {},
          react: async () => {
            reactCalls++;
            await gate.promise;
          },
        }),
        now: () => 2_000,
      });
      // Second overlapping sync immediately returns no-op.
      const p2 = await tracker.sync({
        cards: () => [{ id: "c-overlap", s: "done" }],
        byJob: () => undefined,
        fetchMessage: async () => {
          throw new Error("should not run while syncing");
        },
        now: () => 2_001,
      });
      expect(p2).toEqual({ linked: 0, reacted: 0, gone: 0, pruned: 0 });
      gate.resolve();
      const r1 = await p1;
      expect(r1.reacted).toBe(1);
      expect(reactCalls).toBe(1);

      // Add a new record 20 days later: old done record is pruned automatically.
      const twentyDaysLater = 2_000 + 20 * 24 * 3600_000;
      tracker.record({ cardId: "c-new", channelId: "c1", messageId: "m2", channelLinked: true, now: twentyDaysLater });
      expect(tracker.records().map((r) => r.cardId)).toEqual(["c-new"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("does not refetch endlessly when start message is near 2000-char cap, and still reacts 💯 on done", async () => {
    const dir = makeDir();
    setMentionCheck(null);
    try {
      const tracker = new JobStartTracker(join(dir, "job-starts.json"));
      tracker.record({ cardId: "c-full", channelId: "c1", messageId: "m-full", channelLinked: false, now: 1_000 });
      const full = fakeMsg("c1", "m-full", "a".repeat(1996));
      let fetches = 0;
      const logs: string[] = [];

      // First pass: message too long to append link -> marks channelLinked=true once, no edit.
      const r1 = await tracker.sync({
        cards: () => [{ id: "c-full", s: "running", job: "wB:p55" }],
        byJob: () => "1450000001388314624",
        fetchMessage: async () => {
          fetches++;
          return full.msg;
        },
        now: () => 2_000,
        log: (m) => logs.push(m),
      });
      expect(r1).toEqual({ linked: 0, reacted: 0, gone: 0, pruned: 0 });
      expect(fetches).toBe(1);
      expect(full.edits).toEqual([]);
      expect(logs.some((l) => l.includes("length cap"))).toBe(true);

      // Second pass while still running: zero fetches (no infinite polling loop).
      await tracker.sync({
        cards: () => [{ id: "c-full", s: "running", job: "wB:p55" }],
        byJob: () => "1450000001388314624",
        fetchMessage: async () => {
          fetches++;
          return full.msg;
        },
        now: () => 3_000,
      });
      expect(fetches).toBe(1);

      // Card finishes -> 💯 reaction still fires!
      const r3 = await tracker.sync({
        cards: () => [{ id: "c-full", s: "done", job: "wB:p55" }],
        byJob: () => "1450000001388314624",
        fetchMessage: async () => {
          fetches++;
          return full.msg;
        },
        now: () => 4_000,
      });
      expect(r3.reacted).toBe(1);
      expect(full.reacts).toEqual([DONE_EMOJI]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("deleted split tailMessageId still allows 💯 reaction on intact main messageId", async () => {
    const dir = makeDir();
    setMentionCheck(null);
    try {
      const tracker = new JobStartTracker(join(dir, "job-starts.json"));
      tracker.record({
        cardId: "c-tail-gone",
        channelId: "100",
        messageId: "m-main",
        tailMessageId: "m-tail-deleted",
        channelLinked: false,
        now: 1_000,
      });
      const main = fakeMsg("100", "m-main", "Started big job");
      const res = await tracker.sync({
        cards: () => [{ id: "c-tail-gone", s: "done", job: "wB:p66" }],
        byJob: () => "1450000001396703232",
        fetchMessage: async (_ch, mid) => (mid === "m-tail-deleted" ? null : main.msg),
        now: () => 2_000,
      });
      expect(res).toEqual({ linked: 0, reacted: 1, gone: 0, pruned: 0 });
      expect(main.reacts).toEqual([DONE_EMOJI]);
      expect(tracker.hasPending()).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("fm-spawn ensure_job_channel integration", () => {
  test("fetches channelId from /mirror/ensure, returns null when FM_SPAWN_NO_WAITER=1, and handles unreachable bot", async () => {
    const dir = makeDir();
    const server = Bun.serve({
      port: 0,
      fetch: async (req) => {
        const url = new URL(req.url);
        if (req.method === "POST" && url.pathname === "/mirror/ensure") {
          const body: unknown = await req.json();
          const pane = body && typeof body === "object" && "pane" in body && typeof body.pane === "string" ? body.pane : "";
          if (pane === "wB:p77") {
            return Response.json({ ok: true, channelId: "1450000001405091840" });
          }
          return Response.json({ ok: false, channelId: null });
        }
        return new Response("not found", { status: 404 });
      },
    });
    try {
      const script = join(import.meta.dir, "../../scripts/fm-spawn");
      const py = [
        "import importlib.machinery, importlib.util, json",
        `loader = importlib.machinery.SourceFileLoader("fm_spawn_mod", ${JSON.stringify(script)})`,
        'spec = importlib.util.spec_from_loader("fm_spawn_mod", loader)',
        "mod = importlib.util.module_from_spec(spec)",
        "loader.exec_module(mod)",
        'print(json.dumps({"hit": mod.ensure_job_channel("wB:p77", timeout=2), "miss": mod.ensure_job_channel("wB:p99", timeout=2)}))',
      ].join("\n");

      const envBase: Record<string, string | undefined> = {
        ...process.env,
        FM_SPAWN_AGENTS: join(dir, "agents.json"),
        FM_SPAWN_MIRROR_ENSURE_URL: `http://127.0.0.1:${server.port}/mirror/ensure`,
        FM_SPAWN_CHANNEL_WAIT_S: "10",
      };
      delete envBase.FM_SPAWN_NO_WAITER;

      const p1 = Bun.spawn(["python3", "-c", py], { env: envBase, stdout: "pipe", stderr: "pipe" });
      const [code1, out1] = await Promise.all([p1.exited, new Response(p1.stdout).text()]);
      expect(code1).toBe(0);
      expect(JSON.parse(out1.trim())).toEqual({ hit: "1450000001405091840", miss: null });

      // When FM_SPAWN_NO_WAITER=1, skip HTTP call and return None.
      const p2 = Bun.spawn(["python3", "-c", py], {
        env: { ...envBase, FM_SPAWN_NO_WAITER: "1" },
        stdout: "pipe",
        stderr: "pipe",
      });
      const [code2, out2] = await Promise.all([p2.exited, new Response(p2.stdout).text()]);
      expect(code2).toBe(0);
      expect(JSON.parse(out2.trim())).toEqual({ hit: null, miss: null });

      // Stop server so the port is closed -> unreachable bot returns None cleanly (exit 0).
      server.stop(true);
      const p3 = Bun.spawn(["python3", "-c", py], { env: envBase, stdout: "pipe", stderr: "pipe" });
      const [code3, out3] = await Promise.all([p3.exited, new Response(p3.stdout).text()]);
      expect(code3).toBe(0);
      expect(JSON.parse(out3.trim())).toEqual({ hit: null, miss: null });
    } finally {
      server.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
