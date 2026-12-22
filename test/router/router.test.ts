import { describe, expect, jest, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JobQueue } from "../../src/jobs/queue.ts";
import { canRouteFirstmateMessage, cardIdsMentionedInText, cardRoutesFor, collectAskRouteRefs, DEFAULT_ROUTER, firstmateNoWorkPreamble, forcedStack, GENERAL, isMasterQueueText, jevJudge, JOB_STACK, masterQueueStack, privateText, routeMessage, routerConfig, ruleRoute, shouldKeepReplyInFirstmate, StackTracker, stripSyntheticAskHeader, type Judge } from "../../src/router/router.ts";
import { messageLink, StackRouter } from "../../src/router/stackroute.ts";

const cfg = routerConfig({ stacks: [{ name: "trading", channelIds: ["T1"] }] });
const judgeSays = (stack: string, confidence: number): Judge & { calls: string[] } => {
  const calls: string[] = [];
  const judge: Judge = async (text) => {
    calls.push(text);
    return { stack, confidence };
  };
  return Object.assign(judge, { calls });
};

describe("route filter rules", () => {
  test("keywords pick the domain stack", () => {
    expect(ruleRoute("check the copy trading book positions", {}, cfg).decision).toMatchObject({ stack: "trading", by: "keyword" });
    expect(ruleRoute("the vertex charts page shows no candles", {}, cfg).decision).toMatchObject({ stack: "vertex", by: "keyword" });
    expect(ruleRoute("transcribe the new youtube videos into the kb", {}, cfg).decision).toMatchObject({ stack: "kb", by: "keyword" });
    expect(ruleRoute("Example Org email footer needs the postal address", {}, cfg).decision).toMatchObject({ stack: "example-org" });
    expect(ruleRoute("restart the discord bot service on the rig", {}, cfg).decision).toMatchObject({ stack: "infra" });
    expect(ruleRoute("remind me to call the dentist", {}, cfg).decision).toMatchObject({ stack: "personal" });
  });
  test("whole words only: 'kb' inside a word and 'tv' inside 'tvl' do not match", () => {
    expect(ruleRoute("kbd layout and tvl numbers", {}, cfg).decision).toBeNull();
  });
  test("forced prefix, inherited stack, channel and card area come before keywords", () => {
    expect(forcedStack("stack:kb copytrade notes", cfg.stacks)).toEqual({ stack: "kb", rest: "copytrade notes" });
    expect(forcedStack("@general what is running", cfg.stacks)?.stack).toBe(GENERAL);
    expect(forcedStack("@someone hi", cfg.stacks)).toBeNull();
    expect(ruleRoute("stack:kb copytrade notes", {}, cfg).decision).toMatchObject({ stack: "kb", by: "forced" });
    expect(ruleRoute("ok do it", { inherited: "vertex" }, cfg).decision).toMatchObject({ stack: "vertex", by: "inherit" });
    expect(ruleRoute("youtube", { channelId: "T1" }, cfg).decision).toMatchObject({ stack: "trading", by: "channel" });
    expect(ruleRoute("what about this one", { cardAreas: ["Example Org"] }, cfg).decision).toMatchObject({ stack: "example-org", by: "card" });
  });
  test("the word vertex wins over a tie with another stack (owner rule 2026-10-24)", () => {
    const r = ruleRoute("vertex trading", {}, cfg);
    expect(r.decision?.stack).toBe("vertex");
  });
  test("a format word alone ('chart') never picks a stack (card router-planned-backlog-misroute)", () => {
    // Voice msg 1450000000633339904 (2026-11-11) went to vertex on the lone keyword "chart".
    const owner = "Can I get a chart printout of how many planned items and backlog items that are left still?";
    expect(ruleRoute(owner, {}, cfg)).toEqual({ decision: null, candidates: [] });
    expect(ruleRoute("graph of the open cards", {}, cfg)).toEqual({ decision: null, candidates: [] });
    // Next to a real keyword the format word still counts, and the vertex word still wins.
    expect(ruleRoute("the charts page chart shows no candles", {}, cfg).decision).toMatchObject({ stack: "vertex", by: "keyword" });
    expect(ruleRoute("chart of the vertex backlog", {}, cfg).decision?.stack).toBe("vertex");
    // A format-only stack is no competitor: "spy chart" is a trading keyword lead, not a trading/vertex tie.
    expect(ruleRoute("show the spy chart", {}, cfg).decision?.stack).toBe("trading");
  });
  test("the board question goes to the judge or the FIRSTMATE fallback, never to vertex by keyword", async () => {
    const owner = "Can I get a chart printout of how many planned items and backlog items that are left still?";
    // Copy of the ~/.config/omp-discord/stacks.json entries (2026-11-11) with board words as keywords (a fixture).
    const live = routerConfig(undefined, [
      { name: "discord", keywords: ["discord", "discord bot", "the bot", "queue message", "board", "boards", "menu", "menus", "button", "buttons", "channel", "channels", "thread", "threads", "master queue", "silent", "ping", "pings", "ask block", "stop button", "bots"] },
      { name: "dashboard", keywords: ["dashboard", "card", "cards", "needs you", "needs-you", "tracker", "fm-autoclear", "sweep", "report page", "reports page", "deep link", "share link"] },
    ]);
    for (const c of [cfg, live]) {
      const general = judgeSays(GENERAL, 0.9);
      expect(await routeMessage(owner, {}, c, general)).toMatchObject({ stack: GENERAL, by: "judge" });
      expect(general.calls).toEqual([owner]);
      // A judge below judgeMinConfidence falls back to FIRSTMATE.
      expect(await routeMessage(owner, {}, c, judgeSays("vertex", 0.4))).toMatchObject({ stack: GENERAL, by: "fallback" });
      // A weak vote for another stack is no reason to take vertex: "chart" is no keyword lead.
      expect(await routeMessage(owner, {}, c, judgeSays("kb", 0.7))).toMatchObject({ stack: "kb", by: "judge" });
      expect(await routeMessage(owner, {}, c)).toMatchObject({ stack: GENERAL, by: "fallback" });
    }
  });
});

describe("judge fallback", () => {
  test("ambiguous message: judge answer above the threshold wins", async () => {
    const j = judgeSays("vertex", 0.92);
    expect(await routeMessage("why does that page stay empty now", {}, cfg, j)).toMatchObject({ stack: "vertex", by: "judge" });
    expect(j.calls).toEqual(["why does that page stay empty now"]);
  });
  test("rule match never calls the judge", async () => {
    const j = judgeSays("kb", 1);
    expect((await routeMessage("copytrade options", {}, cfg, j)).stack).toBe("trading");
    expect(j.calls.length).toBe(0);
  });
  test("low confidence, unknown stack, error, timeout and no judge all fall back to FIRSTMATE", async () => {
    expect(await routeMessage("hmm what about that thing", {}, cfg, judgeSays("vertex", 0.4))).toMatchObject({ stack: GENERAL, by: "fallback" });
    expect((await routeMessage("hmm what about that thing", {}, cfg, judgeSays("nope", 0.99))).stack).toBe(GENERAL);
    expect(await routeMessage("hmm what about that thing", {}, cfg, async () => { throw new Error("boom"); })).toMatchObject({ stack: GENERAL, detail: expect.stringContaining("judge error") });
    const slow = routerConfig({ judgeTimeoutMs: 20 });
    expect(await routeMessage("hmm what about that thing", {}, slow, () => new Promise((r) => setTimeout(() => r({ stack: "kb", confidence: 1 }), 500)))).toMatchObject({ stack: GENERAL, detail: expect.stringContaining("timeout") });
    expect((await routeMessage("hmm what about that thing", {}, cfg)).stack).toBe(GENERAL);
  });
  test("short follow-ups stay with FIRSTMATE without the judge", async () => {
    const j = judgeSays("vertex", 1);
    for (const t of ["ok", "yes do it", "2", "continue"]) expect(await routeMessage(t, {}, cfg, j)).toMatchObject({ stack: GENERAL, by: "fallback" });
    expect(j.calls).toEqual([]);
  });
  test("financial details never reach the judge", async () => {
    const j = judgeSays("personal", 1);
    for (const t of ["move $5,000 to the other account", "sell 100 XYZ tomorrow", "account #123456 balance", "what's my 1Password password", "my checking balance is 52,300 after the wire", "net worth hit 1.2M", "Amex 4,812.33 due", "check the bot dashboard and my IBKR account U1234567", "check the bot dashboard, and how are my puts on nvda doing"])
      await routeMessage(t, {}, cfg, j);
    expect(j.calls).toEqual([]);
  });
  test("keyword tie with financial or trading words: no first-keyword win, fallback stays local (router-keyword-tie)", async () => {
    const j = judgeSays("trading", 1);
    // infra (dashboard) vs trading (puts) tie: neither tied stack wins.
    expect(await routeMessage("check the dashboard, how are my puts doing", {}, cfg, j)).toMatchObject({ stack: GENERAL, by: "fallback" });
    // financial text with a two-stack tie and no trading word: fallback, not the first candidate.
    expect(await routeMessage("youtube dashboard costs $40", {}, cfg, j)).toMatchObject({ stack: GENERAL, by: "fallback" });
    // a clear trading rule match still stays in trading.
    expect((await routeMessage("copy trading book positions, buy 10 shares", {}, cfg, j)).stack).toBe("trading");
    expect(j.calls).toEqual([]);
  });
  test("weak judge outside the keyword leaders does not overrule them (card router-misfile-unsure-match)", async () => {
    const c = routerConfig({
      stacks: [
        { name: "discord", keywords: ["discord", "discord bot", "the bot"] },
        { name: "infra", keywords: ["herdr", "restart", "dashboard"] },
        { name: "ai", keywords: ["omp"] },
      ],
    });
    // The owner message from 2026-11-07 21:40: discord 3, infra 2, ai 1; the judge said infra 0.62.
    const text = "Bot restart skipped: the checks failed, so the bot keeps its current code. Always fix it and restart again. Discord bot is a separate thing from the HERDR OMP sessions.";
    expect(await routeMessage(text, {}, c, judgeSays("infra", 0.62))).toEqual({
      stack: "discord",
      by: "keyword",
      confidence: 0.6,
      detail: "keywords lead discord over weak judge infra 0.62",
      alternatives: ["infra", "ai"],
    });
    // A confident judge still overrules the keyword lead.
    expect(await routeMessage(text, {}, c, judgeSays("infra", 0.9))).toEqual({ stack: "infra", by: "judge", confidence: 0.9, detail: "judge infra 0.90 (keyword lead: discord)" });
    // A weak judge that agrees with the lead wins, and names the other evidenced stacks.
    expect(await routeMessage(text, {}, c, judgeSays("discord", 0.65))).toMatchObject({ stack: "discord", by: "judge", alternatives: ["infra", "ai"] });
    // Tie (discord 1, infra 1) and a weak judge outside it: FIRSTMATE decides; inside it: judge wins with the other tied stack offered.
    const tied = "the bot dashboard looks odd today";
    expect(await routeMessage(tied, {}, c, judgeSays("ai", 0.7))).toMatchObject({ stack: GENERAL, by: "fallback", detail: "weak judge ai 0.70 outside (keyword tie: infra, discord)" });
    expect(await routeMessage(tied, {}, c, judgeSays("infra", 0.7))).toMatchObject({ stack: "infra", by: "judge", alternatives: ["discord"] });
    // A weak judge vote for FIRSTMATE (the fallback) keeps the message there, as before (review finding).
    expect(await routeMessage(text, {}, c, judgeSays(GENERAL, 0.65))).toMatchObject({ stack: GENERAL, by: "judge" });
    // No keyword evidence: the judge alone decides, no alternatives.
    expect(await routeMessage("why does that page stay empty now", {}, c, judgeSays("infra", 0.62))).toEqual({ stack: "infra", by: "judge", confidence: 0.62, detail: "judge infra 0.62" });
  });
  test("jevJudge: decisions API request (redacted text, stack criteria), parses choice and confidence, drops the key on 401", async () => {
    const bodies: unknown[] = [];
    let keyCalls = 0;
    let status = 200;
    const fetchFn = (async (_u: string, init: RequestInit) => {
      bodies.push(JSON.parse(String(init.body)));
      return new Response(JSON.stringify({ answers: { stack: { choice: "kb", confidence: 0.81, probabilities: { kb: 0.81 } } } }), { status });
    }) as unknown as typeof fetch;
    const j = jevJudge({ ompBin: "omp", fetchFn, keyFn: async () => (keyCalls++, "sk-test") });
    expect(await j("token sk-or-v1-0123456789abcdef0123456789abcdef summarize this", cfg.stacks)).toEqual({ stack: "kb", confidence: 0.81 });
    const b = bodies[0] as { model: string; state: { message: string }; questions: { stack: { criteria: Record<string, string> } } };
    expect(b.model).toBe("~typesafe/jev-latest");
    expect(b.state.message).not.toContain("0123456789abcdef0123456789abcdef");
    expect(Object.keys(b.questions.stack.criteria)).toContain(GENERAL);
    await j("again", cfg.stacks);
    expect(keyCalls).toBe(1); // cached
    status = 401;
    await expect(j("x", cfg.stacks)).rejects.toThrow("401");
    status = 200;
    await j("y", cfg.stacks);
    expect(keyCalls).toBe(2);
  });
});

test("routerConfig: defaults on, cap 4, stacks merge by name, cwd expands, bad fallback reset", () => {
  expect(DEFAULT_ROUTER.enabled).toBe(true);
  expect(DEFAULT_ROUTER.maxParallelStacks).toBe(4);
  const c = routerConfig({ fallback: "nope", maxParallelStacks: 0, stacks: [{ name: "trading", keywords: ["xyz"] }, { name: "music", keywords: ["song"] }] });
  expect(c.fallback).toBe(GENERAL);
  expect(c.maxParallelStacks).toBe(1);
  expect(c.stacks.find((s) => s.name === "trading")?.keywords).toEqual(["xyz"]);
  expect(c.stacks.find((s) => s.name === "music")?.cwd.startsWith("/")).toBe(true);
  expect(c.stacks.every((s) => !s.cwd.startsWith("~"))).toBe(true);
});

describe("stacks on the job queue", () => {
  const tick = () => new Promise((r) => setTimeout(r, 5));
  test("per-stack order: one job at a time per stack, FIFO", async () => {
    const q = new JobQueue<void>(4, { groupLimits: { stack: 4 } });
    const order: string[] = [];
    const gates: (() => void)[] = [];
    const job = (key: string, name: string) =>
      q.enqueue({ key, label: name, group: "stack", run: () => new Promise<void>((r) => { order.push(`start ${name}`); gates.push(() => { order.push(`end ${name}`); r(); }); }), onDone: () => {} });
    job("trading", "t1");
    job("trading", "t2");
    job("trading", "t3");
    await tick();
    expect(q.status().running.map((j) => j.label)).toEqual(["t1"]);
    gates.shift()!();
    await tick();
    gates.shift()!();
    await tick();
    gates.shift()!();
    await tick();
    expect(order).toEqual(["start t1", "end t1", "start t2", "end t2", "start t3", "end t3"]);
  });
  test("parallelism cap: at most maxParallelStacks stack jobs run; other jobs still run", async () => {
    const q = new JobQueue<void>(4, { groupLimits: { stack: 2 } });
    const release: (() => void)[] = [];
    const hold = () => new Promise<void>((r) => release.push(r));
    for (const k of ["trading", "vertex", "kb"]) q.enqueue({ key: k, label: k, group: "stack", run: hold, onDone: () => {} });
    q.enqueue({ key: "chan-1", label: "plain", run: hold, onDone: () => {} });
    await tick();
    expect(q.status().running.map((j) => j.label).sort()).toEqual(["plain", "trading", "vertex"]);
    release.shift()!(); // trading ends: kb starts
    await tick();
    expect(q.status().running.map((j) => j.label).sort()).toEqual(["kb", "plain", "vertex"]);
    while (release.length) release.shift()!();
  });
  test("failure isolation: a failing stack job does not block other stacks or the next job of its own stack", async () => {
    const q = new JobQueue<string>(4, { groupLimits: { stack: 4 } });
    const results: string[] = [];
    const onDone = (r: string | undefined, e?: unknown) => void results.push(e ? `err:${(e as Error).message}` : String(r));
    q.enqueue({ key: "trading", label: "a", group: "stack", run: async () => { throw new Error("trading broke"); }, onDone });
    q.enqueue({ key: "vertex", label: "b", group: "stack", run: async () => "vertex ok", onDone });
    q.enqueue({ key: "trading", label: "c", group: "stack", run: async () => "trading next ok", onDone });
    for (let i = 0; i < 5; i++) await tick();
    expect(results.sort()).toEqual(["err:trading broke", "trading next ok", "vertex ok"]);
  });
});

describe("status reporting", () => {
  test("StackTracker: queued → running → done/failed counts, cancel not counted, board lines, stacks.json", () => {
    const dir = mkdtempSync(join(tmpdir(), "st-"));
    const file = join(dir, "stacks.json");
    const t = new StackTracker(cfg, file, () => 1_000);
    t.add({ id: "1", stack: "trading", preview: "copytrade check", link: "https://discord.com/channels/1/2/3", by: "keyword", detail: "" });
    t.add({ id: "2", stack: "trading", preview: "second", by: "keyword", detail: "" });
    t.add({ id: "3", stack: "kb", preview: "transcribe", by: "judge", detail: "" });
    t.start("1");
    t.start("3");
    const lines = t.boardLines((j) => j.preview);
    expect(lines[0]).toBe("🧭 **Stacks**");
    expect(lines).toContain("💹 **trading**: ⚙️ copytrade check · 1. second");
    t.finish("1", "done");
    t.finish("3", "failed");
    t.finish("2", "stopped");
    const s = Object.fromEntries(t.status().map((x) => [x.stack, x]));
    expect(s.trading).toMatchObject({ done: 1, failed: 0, running: [], queued: [] });
    expect(s.kb).toMatchObject({ done: 0, failed: 1 });
    expect(s.kb?.last?.state).toBe("failed");
    const disk = JSON.parse(readFileSync(file, "utf8")) as { stacks: { stack: string; done: number }[] };
    expect(disk.stacks.find((x) => x.stack === "trading")?.done).toBe(1);
    expect(t.boardLines((j) => j.preview)).toEqual([]);
  });

  test("StackRouter: one thread per stack (reused), router note follows the job, cancel shows 🛑, replies inherit", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sr-"));
    writeFileSync(join(dir, "items.json"), JSON.stringify({ items: [{ id: "c1", area: "Vertex" }] }));
    const r = new StackRouter(cfg, { stateFile: join(dir, "state.json"), statusFile: join(dir, "stacks.json"), itemsFile: join(dir, "items.json"), guildId: "G", log: () => {} });
    let n = 0;
    const threads = new Map<string, { id: string; archived: boolean; sent: string[]; send: (o: { content: string }) => Promise<{ id: string; content: string }>; setArchived: (v: boolean) => Promise<void> }>();
    const created: string[] = [];
    const parent = {
      threads: {
        fetch: async (id: string) => threads.get(id) ?? null,
        create: async (o: { name: string }) => {
          const t = { id: `T${++n}`, archived: false, sent: [] as string[], send: async (m: { content: string }) => (t.sent.push(m.content), { id: `M${++n}`, content: m.content }), setArchived: async (v: boolean) => void (t.archived = v) };
          threads.set(t.id, t);
          created.push(o.name);
          return t;
        },
      },
    };
    r.archiveGraceMs = 5;
    const notes: string[] = [];
    const msg = (id: string) => ({ id, url: `https://discord.com/channels/G/F/${id}`, reply: async (o: { content: string }) => { const m = { id: `N${id}`, content: o.content, edit: async (e: { content: string }) => void notes.push(e.content) }; notes.push(o.content); return m; } });
    const d = { stack: "trading", by: "keyword" as const, confidence: 0.9, detail: "keywords copytrade" };
    const copy1 = await r.forward(msg("o1") as never, parent as never, r.stack("trading")!, d, "copytrade check");
    const copy2 = await r.forward(msg("o2") as never, parent as never, r.stack("trading")!, d, "second");
    expect(created).toEqual(["💹 trading stack"]);
    expect(r.stackByThread("T1")?.name).toBe("trading");
    expect(threads.get("T1")!.sent[0]).toContain("📨 **From FIRSTMATE**");
    expect(notes[0]).toContain("🧭 → stack: 💹 **trading** (keyword)\n⏳ queued");
    // Owner 2026-11-02: the note links the exact routed copy in the thread, not the thread top.
    expect(notes[0]).toContain(`https://discord.com/channels/G/T1/${copy1.id}`);
    expect(messageLink("G", "T1", "M2")).toBe("https://discord.com/channels/G/T1/M2");
    expect(messageLink("G", "T1")).toBe("https://discord.com/channels/G/T1");
    // Owner replies to the original or the router note: same stack.
    expect(r.inherited(["o1"])).toBe("trading");
    expect(r.inherited(["No1"])).toBe("trading");
    r.track(10, r.stack("trading")!, "copytrade check", "x", copy1.id, true);
    r.track(11, r.stack("trading")!, "second", "x", copy2.id, false);
    await Promise.resolve();
    expect(notes.some((t) => t.includes("⚙️ running"))).toBe(true);
    r.sync([10], []); // 11 left the queue without starting: stopped
    await Promise.resolve();
    expect(notes.some((t) => t.includes("🛑 stopped"))).toBe(true);
    r.ended(10, "done");
    await Promise.resolve();
    expect(notes.at(-1)).toContain("✅ done");
    expect(notes.at(-1)).toContain(`/T1/${copy1.id}`);
    expect(r.tracker.status().find((s) => s.stack === "trading")).toMatchObject({ done: 1, running: [], queued: [] });
    // Owner 2026-10-23: an empty stack's thread is archived after the grace time.
    expect(threads.get("T1")!.archived).toBe(false);
    await new Promise((res) => setTimeout(res, 30));
    expect(threads.get("T1")!.archived).toBe(true);
    expect(r.cardAreas(["c1"], [])).toEqual(["Vertex"]);
    // Restart: thread and routed ids are kept.
    const r2 = new StackRouter(cfg, { stateFile: join(dir, "state.json"), statusFile: join(dir, "stacks.json"), itemsFile: join(dir, "items.json"), guildId: "G", log: () => {} });
    expect(r2.stackByThread("T1")?.name).toBe("trading");
    expect(r2.inherited(["o2"])).toBe("trading");
  });
});

test("routerConfig: a null field in config keeps the default (no crash on areas: null)", () => {
  const c = routerConfig({ stacks: [{ name: "infra", areas: null, keywords: null } as never] });
  const infra = c.stacks.find((s) => s.name === "infra")!;
  expect(infra.areas.length).toBeGreaterThan(0);
  expect(ruleRoute("hello", { cardAreas: ["tools"] }, c).decision?.stack).toBe("infra");
});

test("StackRouter.thread: a transient lookup error keeps the saved thread; only a gone thread is replaced", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sr2-"));
  const state = join(dir, "state.json");
  writeFileSync(state, JSON.stringify({ threads: { trading: "T9" }, msgs: {} }));
  const r = new StackRouter(cfg, { stateFile: state, statusFile: join(dir, "stacks.json"), itemsFile: join(dir, "items.json"), guildId: "G", log: () => {} });
  let err: { code: number } = { code: 0 };
  let created = 0;
  const lookup = async () => {
    throw Object.assign(new Error("x"), err);
  };
  const parent = { threads: { fetch: lookup, create: async () => ({ id: `N${++created}` }) } };
  err = { code: 500 };
  await expect(r.thread(parent as never, r.stack("trading")!)).rejects.toThrow();
  expect(created).toBe(0);
  err = { code: 10003 };
  const t = await r.thread(parent as never, r.stack("trading")!);
  expect(t.id).toBe("N1");
});

// Card ux-stable-threads-links (owner 2026-11-12): the router archived a stack thread when its chat jobs ended while
// the board still showed a running or blocked card for the stack; the board reopened it ~25 s later (63 flips 11-07..11-13).
test("StackRouter: a stack with a running or blocked card job keeps its thread open (1-week auto-archive); idle, it is archived", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sr3-"));
  const state = join(dir, "state.json");
  writeFileSync(state, JSON.stringify({ threads: { trading: "T9" }, msgs: {} }));
  const busy = new Set(["trading"]);
  const r = new StackRouter(cfg, { stateFile: state, statusFile: join(dir, "stacks.json"), itemsFile: join(dir, "items.json"), guildId: "G", log: () => {}, busy: (s) => busy.has(s) });
  r.archiveGraceMs = 5;
  const changes: string[] = [];
  const t = {
    id: "T9",
    archived: true,
    autoArchiveDuration: 60,
    setArchived: async (v: boolean) => void (changes.push(v ? "archive" : "unarchive"), (t.archived = v)),
    // Like Discord: an archived thread refuses every edit except unarchiving it.
    setAutoArchiveDuration: async (m: number) => {
      if (t.archived) throw new Error("Thread is archived");
      changes.push(`auto ${m}`);
      t.autoArchiveDuration = m;
    },
  };
  const parent = { threads: { fetch: async () => t, create: async () => Promise.reject(new Error("no new thread")) } };
  await r.thread(parent as never, r.stack("trading")!);
  expect(t).toMatchObject({ archived: false, autoArchiveDuration: 10080 });
  jest.useFakeTimers();
  try {
    r.track(1, r.stack("trading")!, "copytrade check", "x", "M1", true);
    r.ended(1, "done");
    jest.advanceTimersByTime(r.archiveGraceMs + 1);
    expect(t.archived).toBe(false); // the stack's blocked/running card still holds the thread
    // The stack's last card job leaves the board: main.ts keepStackThreads calls closeIfEmpty; archived after the grace.
    busy.clear();
    r.closeIfEmpty("trading");
    jest.advanceTimersByTime(r.archiveGraceMs - 1);
    expect(t.archived).toBe(false);
    jest.advanceTimersByTime(2);
    expect(t.archived).toBe(true);
    // A card job that comes back within the grace keeps the thread (no archive/reopen flip).
    t.archived = false;
    r.closeIfEmpty("trading");
    busy.add("trading");
    jest.advanceTimersByTime(r.archiveGraceMs + 1);
    expect(t.archived).toBe(false);
    busy.clear();
    t.archived = true;
  } finally {
    jest.useRealTimers();
  }
  await r.thread(parent as never, r.stack("trading")!); // the next routed message reopens it with the 1-hour auto-archive
  expect(t).toMatchObject({ archived: false, autoArchiveDuration: 60 });
  expect(changes).toEqual(["unarchive", "auto 10080", "archive", "unarchive", "auto 60"]);
});

test("StackRouter.closeIfEmpty after a restart: the cached thread passed in is archived (this process never opened it)", () => {
  const dir = mkdtempSync(join(tmpdir(), "sr4-"));
  const r = new StackRouter(cfg, { stateFile: join(dir, "state.json"), statusFile: join(dir, "stacks.json"), itemsFile: join(dir, "items.json"), guildId: "G", log: () => {}, busy: () => false });
  r.archiveGraceMs = 5;
  const t = { id: "T7", archived: false, setArchived: async (v: boolean) => void (t.archived = v) };
  jest.useFakeTimers();
  try {
    r.closeIfEmpty("trading"); // nothing known: no thread to archive, no throw
    jest.advanceTimersByTime(r.archiveGraceMs + 1);
    r.closeIfEmpty("trading", t as never);
    jest.advanceTimersByTime(r.archiveGraceMs + 1);
    expect(t.archived).toBe(true);
  } finally {
    jest.useRealTimers();
  }
});

describe("stack-coverage: every direct-channel job gets a stack", () => {
  test("mapped channel, then channel name keywords, then message keywords, else firstmate", () => {
    const dir = mkdtempSync(join(tmpdir(), "sc-"));
    writeFileSync(join(dir, "items.json"), JSON.stringify({ items: [] }));
    const r = new StackRouter(cfg, { stateFile: join(dir, "state.json"), statusFile: join(dir, "stacks.json"), itemsFile: join(dir, "items.json"), guildId: "G", log: () => {} });
    expect(r.stackForJob("T1", null, "random", "hello")?.name).toBe("trading");
    expect(r.stackForJob("C9", null, "📈-rig-vertex-charts", "hello")?.name).toBe("vertex");
    expect(r.stackForJob("C9", null, "misc", "transcribe the youtube videos into the kb")?.name).toBe("kb");
    expect(r.stackForJob("C9", null, "misc", "hello there")?.name).toBe(GENERAL);
    // A tie between two stacks goes to the general stack.
    expect(r.stackForJob("C9", null, "misc", "the vertex trading page")?.name).toBe(GENERAL);
  });
});

describe("stack memory (owner 2026-11-04, card agent-coordination-protocol)", () => {
  test("the preamble names the memory file; ensureStackMemory seeds it once and never overwrites", async () => {
    const { ensureStackMemory, stackMemoryFile, stackPreamble } = await import("../../src/router/router.ts");
    const dir = mkdtempSync(join(tmpdir(), "stack-mem-"));
    const s = routerConfig({}).stacks.find((x) => x.name === "vertex")!;
    const file = stackMemoryFile("vertex", dir);
    expect(file).toBe(join(dir, "vertex.md"));
    const pre = stackPreamble(s, { stack: "vertex", by: "inherit", confidence: 1, detail: "x" }, "https://discord.com/channels/1/2/3", file);
    expect(pre).toContain(`Stack memory: read ${file} FIRST`);
    expect(pre).toContain("fm board --stack vertex");
    expect(pre).toContain('NEVER tell the owner to "watch the channel"');
    expect(pre).toContain("💯");
    ensureStackMemory(s, file);
    expect(readFileSync(file, "utf8")).toContain("## Last 10 owner requests");
    writeFileSync(file, "kept\n");
    ensureStackMemory(s, file);
    expect(readFileSync(file, "utf8")).toBe("kept\n");
  });
});

test("StackRouter.renameThreads: off names get the stack's emoji (archived ones too), right names stay (card heal-failed-finished)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sr3-"));
  const state = join(dir, "state.json");
  writeFileSync(state, JSON.stringify({ threads: { trading: "T9" }, msgs: {} }));
  const r = new StackRouter(cfg, { stateFile: state, statusFile: join(dir, "stacks.json"), itemsFile: join(dir, "items.json"), guildId: "G", log: () => {} });
  const emoji = r.stack("trading")!.emoji;
  const edits: unknown[] = [];
  let rearchived = 0;
  const t = { name: "🧪 trading stack", archived: true, edit: async (o: { name: string }) => { edits.push(o); t.name = o.name; }, setArchived: async () => { rearchived++; } };
  const parent = { threads: { fetch: async () => t } };
  expect(await r.renameThreads(parent as never)).toEqual([`🧪 trading stack -> ${emoji} trading stack`]);
  expect(edits).toEqual([{ name: `${emoji} trading stack`, archived: false, reason: "unique stack emoji" }]);
  expect(rearchived).toBe(1);
  expect(await r.renameThreads(parent as never)).toEqual([]);
});

test("StackRouter.renameThreads: a name Discord stored without U+FE0F is not renamed again", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sr4-"));
  const state = join(dir, "state.json");
  writeFileSync(state, JSON.stringify({ threads: { trading: "T9" }, msgs: {} }));
  const r = new StackRouter(cfg, { stateFile: state, statusFile: join(dir, "stacks.json"), itemsFile: join(dir, "items.json"), guildId: "G", log: () => {} });
  r.stack("trading")!.emoji = "🛠️";
  let edits = 0;
  const t = { name: "🛠 trading stack", archived: false, edit: async () => { edits++; }, setArchived: async () => {} };
  expect(await r.renameThreads({ threads: { fetch: async () => t } } as never)).toEqual([]);
  expect(edits).toBe(0);
});

describe("card firstmate-stack-no-jobs", () => {
  test("a status question stays with firstmate; an orchestrator job goes to meta-dev", () => {
    const c = routerConfig({});
    expect(ruleRoute("firstmate, what is running right now?", {}, c).decision?.stack ?? GENERAL).toBe(GENERAL);
    expect(ruleRoute("make autogrind skip held cards", {}, c).decision?.stack).toBe("meta-dev");
  });
});

test("privateText: money, sizes, account data; trading keywords only with the stack config (card mq-routed-list-gaps)", () => {
  const c = routerConfig({ stacks: [{ name: "trading", keywords: ["puts", "earnings"] }, { name: "music", keywords: ["song"] }] });
  expect(privateText("move $5,000 to savings")).toBe(true);
  expect(privateText("check my acct today")).toBe(true);
  expect(privateText("close my NVDA puts before earnings")).toBe(false);
  expect(privateText("close my NVDA puts before earnings", c.stacks)).toBe(true);
  expect(privateText("play the new song", c.stacks)).toBe(false);
});

describe("card router-never-run-mq-in-firstmate", () => {
  // Live-shaped catalog fixture (including legacy duplicate "master queue" on discord and "firstmate" area on firstmate).
  const liveCatalog = routerConfig(undefined, [
    { name: "firstmate", areas: ["questions", "firstmate"] },
    { name: "meta-dev", keywords: ["master queue", "master-queue", "masterqueue", "master queue board", "orchestrator", "orchestration", "autogrind", "fm-autogrind", "fm receipt", "stack router", "stack routing", "queued section", "job flow", "meta-dev"], areas: ["firstmate", "meta-dev", "orchestrator"] },
    { name: "discord", keywords: ["discord", "discord bot", "the bot", "queue message", "board", "boards", "menu", "menus", "button", "buttons", "channel", "channels", "thread", "threads", "master queue", "silent", "ping", "pings", "ask block", "stop button", "bots"], areas: ["discord", "discord bot", "omp-discord-bot"] },
    { name: "dashboard", keywords: ["dashboard", "card", "cards", "needs you", "needs-you", "tracker", "fm-autoclear", "sweep", "report page", "reports page", "deep link", "share link"], areas: ["dashboard"] },
  ]);

  test("canRouteFirstmateMessage routes live owner and voice turns, keeps bot/command turns", () => {
    expect(canRouteFirstmateMessage({ enabled: true, isGuildText: true, text: "Master queue: add toggles" })).toBe(true);
    expect(canRouteFirstmateMessage({ enabled: true, isGuildText: true, asOwner: { fromVoice: true }, text: "fix the master queue board" })).toBe(true);
    expect(canRouteFirstmateMessage({ enabled: false, isGuildText: true, text: "Master queue: add toggles" })).toBe(false);
    expect(canRouteFirstmateMessage({ enabled: true, isGuildText: false, text: "Master queue: add toggles" })).toBe(false);
    expect(canRouteFirstmateMessage({ enabled: true, isGuildText: true, asOwner: { restored: true }, text: "restored turn" })).toBe(false);
    expect(canRouteFirstmateMessage({ enabled: true, isGuildText: true, asOwner: { fromVoice: true, menuIds: ["m1"] }, text: "1" })).toBe(false);
    expect(canRouteFirstmateMessage({ enabled: true, isGuildText: true, text: "!stacks" })).toBe(false);
    expect(canRouteFirstmateMessage({ enabled: true, isGuildText: true, text: "/models" })).toBe(false);
    expect(canRouteFirstmateMessage({ enabled: true, isGuildText: true, text: "   " })).toBe(false);
  });

  test("shouldKeepReplyInFirstmate lets Master Queue board replies and MQ mentions route", () => {
    expect(shouldKeepReplyInFirstmate({ answering: true, replyToMasterBoard: true, forced: false, text: "add collapsible buttons under every section" })).toBe(false);
    expect(shouldKeepReplyInFirstmate({ answering: true, replyToMasterBoard: false, forced: false, text: "Master queue: fix blocked card links" })).toBe(false);
    expect(shouldKeepReplyInFirstmate({ answering: true, replyToMasterBoard: false, inherited: "discord", forced: false, text: "sounds good" })).toBe(false);
    expect(shouldKeepReplyInFirstmate({ answering: true, replyToMasterBoard: false, forced: true, text: "stack:meta-dev fix it" })).toBe(false);
    expect(shouldKeepReplyInFirstmate({ answering: true, replyToMasterBoard: false, forced: false, text: "which one is open?" })).toBe(true);
    expect(shouldKeepReplyInFirstmate({ answering: false, replyToMasterBoard: false, forced: false, text: "anything" })).toBe(false);
  });

  test("Master Queue prompts route deterministically to meta-dev even with discord/dashboard words", () => {
    const mqPrompts = [
      "Master queue: per-section collapsible Show/Hide buttons under every section (Running, Queued, Blocked, Blockers)",
      "Master queue: cache board snapshot & mtime-cache items/receipts for instant Show/Hide toggles",
      "Master queue: ensure every Blocked item always has a clickable Card link",
      "Replace Running & Queued pagination on the master queue with Show All / Hide toggles",
      "Align Master Queue emojis vertically and indent sub-items",
      "Fix the master queue board so blocked items have links",
      "Build a new button on the master queue",
      "Master Queue jobs are not being routed to their own channel; nothing should actually run within FIRSTMATE",
      "Add a pause button to the master queue board",
      "master-queue layout glitch",
      "masterqueue caching",
    ];
    for (const p of mqPrompts) {
      expect(isMasterQueueText(p)).toBe(true);
      expect(ruleRoute(p, {}, liveCatalog).decision).toMatchObject({ stack: JOB_STACK, by: "keyword" });
    }
    // Non-MQ discord board prompts still go to discord directly.
    expect(ruleRoute("Make the board show status emojis", {}, liveCatalog).decision).toMatchObject({ stack: "discord", by: "keyword" });
    expect(ruleRoute("Update the queue message layout", {}, liveCatalog).decision).toMatchObject({ stack: "discord", by: "keyword" });
    // Pure status questions stay unchanged.
    expect(ruleRoute("Can I get a chart printout of how many planned items and backlog items that are left still?", {}, liveCatalog)).toEqual({ decision: null, candidates: [] });
    expect(ruleRoute("firstmate, what is running right now?", {}, liveCatalog).decision?.stack ?? GENERAL).toBe(GENERAL);
  });

  test("Master Queue rule never hijacks financial/trading messages or vertex/forced overrides", async () => {
    const j = judgeSays("meta-dev", 0.99);
    // Cross-domain trading prompt mentioning master queue must stay local (financial guard), never call judge or hijack to meta-dev.
    const trading = await routeMessage("check my trading card on the master queue", {}, liveCatalog, j);
    expect(trading.stack).toBe(GENERAL);
    expect(trading.by).toBe("fallback");
    expect(j.calls).toEqual([]);
    // Dollar amount stays local too.
    const money = await routeMessage("master queue shows $500 alert", {}, liveCatalog, j);
    expect(money.stack).toBe(GENERAL);
    expect(j.calls).toEqual([]);
    // Vertex and forced stack prefix still win.
    expect(ruleRoute("vertex card on the master queue", {}, liveCatalog).decision?.stack).toBe("vertex");
    expect(ruleRoute("stack:discord master queue button colors", {}, liveCatalog).decision?.stack).toBe("discord");
  });

  test("replyToMasterBoard routes to meta-dev unless overridden by vertex, forcedStack, or non-board domain", () => {
    expect(ruleRoute("add collapsible toggles under every section", { replyToMasterBoard: true }, liveCatalog).decision).toMatchObject({
      stack: JOB_STACK,
      by: "inherit",
    });
    expect(ruleRoute("vertex charts are clipped", { replyToMasterBoard: true }, liveCatalog).decision?.stack).toBe("vertex");
    expect(ruleRoute("stack:discord fix button styling", { replyToMasterBoard: true }, liveCatalog).decision?.stack).toBe("discord");
    expect(ruleRoute("make the board show status emojis", { replyToMasterBoard: true }, liveCatalog).decision?.stack).toBe("discord");
  });

  test("inherited firstmate does not trap Master Queue or domain keyword work, but keeps plain follow-ups", async () => {
    expect(ruleRoute("Master queue: fix blocked links", { inherited: GENERAL }, liveCatalog).decision?.stack).toBe(JOB_STACK);
    expect(ruleRoute("make autogrind skip held items", { inherited: GENERAL }, liveCatalog).decision?.stack).toBe(JOB_STACK);
    expect((await routeMessage("make autogrind skip held cards", { inherited: GENERAL }, liveCatalog)).stack).toBe(JOB_STACK);
    expect(ruleRoute("ok", { inherited: GENERAL }, liveCatalog).decision).toMatchObject({ stack: GENERAL, by: "inherit" });
  });

  test("cardAreas ignores GENERAL when meta-dev also claims area firstmate", () => {
    expect(ruleRoute("check this card", { cardAreas: ["firstmate"] }, liveCatalog).decision).toMatchObject({ stack: JOB_STACK, by: "card" });
  });

  test("meta-dev keyword tie never falls back to firstmate on judge failure, timeout, low confidence, general vote, or no judge", async () => {
    const tieText = "Fix the board queued section"; // meta-dev (queued section) vs discord (board)
    expect(ruleRoute(tieText, {}, liveCatalog)).toEqual({ decision: null, candidates: expect.arrayContaining([JOB_STACK, "discord"]) });
    // Confident judge vote for discord is honored.
    expect((await routeMessage(tieText, {}, liveCatalog, judgeSays("discord", 0.85))).stack).toBe("discord");
    // Judge picking firstmate, low confidence, null, error, timeout, or no judge all resolve to meta-dev (never firstmate).
    expect((await routeMessage(tieText, {}, liveCatalog, judgeSays(GENERAL, 0.9))).stack).toBe(JOB_STACK);
    expect((await routeMessage(tieText, {}, liveCatalog, judgeSays("discord", 0.3))).stack).toBe(JOB_STACK);
    expect((await routeMessage(tieText, {}, liveCatalog, async () => null)).stack).toBe(JOB_STACK);
    const errRes = await routeMessage(tieText, {}, liveCatalog, async () => { throw new Error("HTTP 502"); });
    expect(errRes.stack).toBe(JOB_STACK);
    expect(errRes.judgeFailed).toBeUndefined();
    const slowCfg = routerConfig({ judgeTimeoutMs: 25 }, liveCatalog.stacks);
    const toRes = await routeMessage(tieText, {}, slowCfg, () => Promise.withResolvers<null>().promise);
    expect(toRes.stack).toBe(JOB_STACK);
    expect(toRes.judgeFailed).toBeUndefined();
    expect((await routeMessage(tieText, {}, liveCatalog)).stack).toBe(JOB_STACK);
  });

  test("masterQueueStack falls back to discord when meta-dev is absent, else null", () => {
    expect(masterQueueStack([{ name: "discord" } as never])).toBe("discord");
    expect(masterQueueStack([{ name: "firstmate" } as never])).toBeNull();
  });

  test("firstmateNoWorkPreamble forbids running work in FIRSTMATE and points to meta-dev / discord", () => {
    const p = firstmateNoWorkPreamble();
    expect(p).toContain("NEVER");
    expect(p).toContain("fm-spawn");
    expect(p).toContain(JOB_STACK);
    expect(p).toContain("discord");
    expect(p).toContain(`--stack ${GENERAL}`);
    expect(p).toContain('NEVER tell the owner to "watch the channel"');
    expect(p).toContain("💯");
  });
});

describe("card fm-route-ask-answers-to-stack", () => {
  const liveCatalog = routerConfig({}, [
    { name: "discord", keywords: ["discord", "discord bot", "the bot", "board", "channel", "channels", "menu", "menus", "ask", "asks"], areas: ["discord"] },
    { name: "infra", keywords: ["infra", "systemd", "tailscale", "rig", "herdr", "omp", "kernel"], areas: ["infra", "ops", "tools"] },
    { name: "dashboard", keywords: ["dashboard", "tracker", "needs you"], areas: ["dashboard"] },
  ]);

  test("canRouteFirstmateMessage admits relayed #firstmate-questions turns while blocking Undo, handoff, and restored turns", () => {
    // Relayed menu answers (button/modal/reply/match) and questionsChannelTurn forwards enter the stack router.
    expect(canRouteFirstmateMessage({ enabled: true, isGuildText: true, asOwner: { fromQuestions: true, menuIds: ["m1"] }, text: "[Answers to your questions, picked in Discord]\n- Reboot? → Yes" })).toBe(true);
    expect(canRouteFirstmateMessage({ enabled: true, isGuildText: true, asOwner: { fromQuestions: true }, text: "check remotevps kernel watch" })).toBe(true);
    expect(canRouteFirstmateMessage({ enabled: true, isGuildText: true, asOwner: { fromQuestions: true, menuIds: [] }, text: 'Re: "Reboot?"\nwait why?' })).toBe(true);
    // Restored turns stay blocked even with fromQuestions.
    expect(canRouteFirstmateMessage({ enabled: true, isGuildText: true, asOwner: { fromQuestions: true, restored: true, menuIds: ["m1"] }, text: "restored relayed answer" })).toBe(false);
    // Undo, handoff, auth-drop forwards, and non-relayed bot-written turns stay in FIRSTMATE.
    expect(canRouteFirstmateMessage({ enabled: true, isGuildText: true, asOwner: {}, text: "Undo: revert last edit" })).toBe(false);
    expect(canRouteFirstmateMessage({ enabled: true, isGuildText: true, asOwner: { menuIds: [] }, text: "Handoff summary" })).toBe(false);
    expect(canRouteFirstmateMessage({ enabled: true, isGuildText: true, asOwner: { menuIds: ["m1"] }, text: "non-relayed menu answer" })).toBe(false);
    // Commands and blank text stay blocked even with fromQuestions.
    expect(canRouteFirstmateMessage({ enabled: true, isGuildText: true, asOwner: { fromQuestions: true }, text: "!stacks" })).toBe(false);
    expect(canRouteFirstmateMessage({ enabled: true, isGuildText: true, asOwner: { fromQuestions: true }, text: "/models" })).toBe(false);
    expect(canRouteFirstmateMessage({ enabled: true, isGuildText: true, asOwner: { fromQuestions: true }, text: "   " })).toBe(false);
  });

  test("shouldKeepReplyInFirstmate lets relayed #firstmate-questions turns route while keeping genuine FIRSTMATE replies", () => {
    expect(shouldKeepReplyInFirstmate({ answering: true, replyToMasterBoard: false, forced: false, text: "- Reboot remotevps? → Yes", fromQuestions: true })).toBe(false);
    expect(shouldKeepReplyInFirstmate({ answering: true, replyToMasterBoard: false, forced: false, text: "which one is open?", fromQuestions: false })).toBe(true);
    expect(shouldKeepReplyInFirstmate({ answering: true, replyToMasterBoard: false, forced: false, text: "which one is open?" })).toBe(true);
  });

  test("stripSyntheticAskHeader strips Discord/bot boilerplate without losing real question or answer content", () => {
    expect(stripSyntheticAskHeader("[Answers to your questions, picked in Discord]\n- Which option? → Plan A")).toBe("- Which option? → Plan A");
    expect(
      stripSyntheticAskHeader(
        "[Auto-decided by the bot under the owner rule of 2026-11-19 (no hard gate). This is not an owner answer and never counts as owner approval. The owner can reverse it with ↩️ Reverse.]\n- Keep timer? → Yes\n(auto set mx8ajr2l1)",
      ),
    ).toBe("- Keep timer? → Yes");
    expect(
      stripSyntheticAskHeader(
        "[Answer to an earlier question, picked in Discord. Its menu was lost in a bot restart, so it arrives on its own.]\n- Proceed with Plan A? → Yes",
      ),
    ).toBe("- Proceed with Plan A? → Yes");
    expect(
      stripSyntheticAskHeader(
        "[The owner reversed the auto-decision below (↩️ Reverse). If you already acted on it, undo that where you can, then wait for the owner's pick in the new menu.]\n- Deploy now? → Yes",
      ),
    ).toBe("- Deploy now? → Yes");
    expect(
      stripSyntheticAskHeader('Re: "Should we proceed?" (https://discord.com/channels/1450000000012582912/1450000000851443712/1450000001342177280)\nwait why?'),
    ).toBe('Re: "Should we proceed?" \nwait why?');
    expect(
      stripSyntheticAskHeader('Re: "Rename "foo" to "bar"?" (https://discord.com/channels/1450000000012582912/1450000000851443712/1450000001342177280)\nwait why?'),
    ).toBe('Re: "Rename "foo" to "bar"?" \nwait why?');
    expect(
      stripSyntheticAskHeader('🚫 Owner cancelled question "Which tone should we use for the weekly brief?". It no longer applies. This is not an answer; do not ask it again unless it becomes relevant.'),
    ).toBe('"Which tone should we use for the weekly brief?"');
    expect(
      stripSyntheticAskHeader(
        '🚫 Owner cancelled question "Follow up?". It no longer applies. This is not an answer; do not ask it again unless it becomes relevant.\nAnswers already given in the same menu set:\n- Which tone? → Concise',
      ),
    ).toBe('"Follow up?"\n- Which tone? → Concise');
    expect(stripSyntheticAskHeader("Fix the discord bot")).toBe("Fix the discord bot");
  });

  test("relayed menu answer for domain card remotevps-kernel-watch routes to infra (beats remotevps trading keyword and stale inherited stack)", () => {
    const items = [
      { id: "remotevps-kernel-watch", stack: "infra", area: "ops", q: "https://discord.com/channels/1450000000012582912/1450000000851443712/999000111" },
      { id: "area-only-card", area: "ops", q: "https://discord.com/channels/1450000000012582912/1450000000851443712/999000222" },
    ];
    const answer = "[Answers to your questions, picked in Discord]\n- Should we schedule the remotevps kernel reboot tonight? → Yes, after market close";
    const routeText = stripSyntheticAskHeader(answer);

    // 1. Resolved via asks.json `card` field -> card.stack ("infra"), even when `inherited` was stale "discord" or "firstmate".
    const refsByCard = collectAskRouteRefs([{ card: "remotevps-kernel-watch", messageIds: { "0": "888" }, relay: { channelId: "fm", messageId: "m-old" } }]);
    const crByCard = cardRoutesFor(items, refsByCard.itemIds, refsByCard.messageIds);
    expect(crByCard).toEqual({ cardIds: ["remotevps-kernel-watch"], stacks: ["infra"], areas: ["ops"] });
    expect(
      ruleRoute(routeText, { cardStacks: crByCard.stacks, cardAreas: crByCard.areas, inherited: "discord", fromQuestions: true }, liveCatalog).decision,
    ).toMatchObject({ stack: "infra", by: "card" });
    expect(
      ruleRoute(routeText, { cardStacks: crByCard.stacks, cardAreas: crByCard.areas, inherited: GENERAL, fromQuestions: true }, liveCatalog).decision,
    ).toMatchObject({ stack: "infra", by: "card" });

    // 2. Resolved via asks.json `messageIds` matching card `q` URL when `card` is absent on the ask set.
    const refsByMenu = collectAskRouteRefs([{ messageIds: { "0": "999000111" } }]);
    const crByMenu = cardRoutesFor(items, refsByMenu.itemIds, refsByMenu.messageIds);
    expect(crByMenu.stacks).toEqual(["infra"]);
    expect(ruleRoute(routeText, { cardStacks: crByMenu.stacks, cardAreas: crByMenu.areas, fromQuestions: true }, liveCatalog).decision).toMatchObject({
      stack: "infra",
      by: "card",
    });

    // 3. Resolved via `question.id` matching card id (e.g. batched/stale-setup asks).
    const refsByQid = collectAskRouteRefs([{ questions: [{ id: "remotevps-kernel-watch", question: "Reboot tonight?" }] }]);
    const crByQid = cardRoutesFor(items, refsByQid.itemIds, refsByQid.messageIds);
    expect(crByQid.stacks).toEqual(["infra"]);

    // 4. Resolved via `card.area` when `card.stack` is absent.
    const crByArea = cardRoutesFor(items, [], ["999000222"]);
    expect(crByArea).toEqual({ cardIds: ["area-only-card"], stacks: [], areas: ["ops"] });
    expect(ruleRoute(routeText, { cardStacks: crByArea.stacks, cardAreas: crByArea.areas, fromQuestions: true }, liveCatalog).decision).toMatchObject({
      stack: "infra",
      by: "card",
    });
  });

  test("relayed menu answer with no card id routes when keywords or judge match, and stays in firstmate for genuine general questions", async () => {
    // Keyword match after stripping synthetic header:
    const mqAnswer = stripSyntheticAskHeader("[Answers to your questions, picked in Discord]\n- Should we update the Master Queue layout? → Yes");
    expect(ruleRoute(mqAnswer, { fromQuestions: true }, liveCatalog).decision).toMatchObject({ stack: JOB_STACK, by: "keyword" });

    const infraAnswer = stripSyntheticAskHeader("[Answers to your questions, picked in Discord]\n- Restart the tailscale service on the rig? → Yes");
    expect(ruleRoute(infraAnswer, { fromQuestions: true }, liveCatalog).decision).toMatchObject({ stack: "infra", by: "keyword" });

    // Ambiguous cardless question: synthetic "picked in Discord" MUST NOT hijack to discord/infra; judge decides
    // even when the relayed FIRSTMATE anchor was previously remembered as GENERAL (via: "relay").
    const neutralAnswer = stripSyntheticAskHeader("[Answers to your questions, picked in Discord]\n- Which tone should we use for the weekly brief? → Concise");
    expect(ruleRoute(neutralAnswer, { fromQuestions: true }, liveCatalog)).toEqual({ decision: null, candidates: [] });
    expect(ruleRoute(neutralAnswer, { fromQuestions: true, inherited: GENERAL }, liveCatalog)).toEqual({ decision: null, candidates: [] });
    const jKb = judgeSays("kb", 0.85);
    expect((await routeMessage(neutralAnswer, { fromQuestions: true, inherited: GENERAL }, liveCatalog, jKb)).stack).toBe("kb");
    expect(jKb.calls.length).toBe(1);

    // Genuine general FIRSTMATE menu answer stays in GENERAL when judge picks GENERAL or no judge is configured.
    const jFm = judgeSays(GENERAL, 0.9);
    expect((await routeMessage(neutralAnswer, { fromQuestions: true, inherited: GENERAL }, liveCatalog, jFm)).stack).toBe(GENERAL);
    expect((await routeMessage(neutralAnswer, { fromQuestions: true, inherited: GENERAL }, liveCatalog)).stack).toBe(GENERAL);
    // Clarifying reply forwarded by questionsChannelTurn: synthetic discord.com link MUST NOT hijack to discord.
    const clarify = stripSyntheticAskHeader('Re: "Which tone should we use?" (https://discord.com/channels/1450000000012582912/1450000000851443712/1450000001342177280)\nwait what are the choices?');
    expect(ruleRoute(clarify, { fromQuestions: true }, liveCatalog)).toEqual({ decision: null, candidates: [] });
    expect((await routeMessage(clarify, { fromQuestions: true }, liveCatalog)).stack).toBe(GENERAL);
    // Cancelled cardless ask: synthetic "do not ask it again" / "same menu set" MUST NOT hijack to discord.
    const cancelled = stripSyntheticAskHeader(
      '🚫 Owner cancelled question "Which tone should we use for the weekly brief?". It no longer applies. This is not an answer; do not ask it again unless it becomes relevant.\nAnswers already given in the same menu set:\n- Format? → Short',
    );
    expect(ruleRoute(cancelled, { fromQuestions: true }, liveCatalog)).toEqual({ decision: null, candidates: [] });
    expect((await routeMessage(cancelled, { fromQuestions: true }, liveCatalog)).stack).toBe(GENERAL);
  });

  test("multi-card batched ask spanning different stacks does not blindly pick one stack", () => {
    const items = [
      { id: "remotevps-kernel-watch", stack: "infra", area: "ops" },
      { id: "vertex-chart-fix", stack: "vertex", area: "vertex" },
      { id: "vertex-no-area", stack: "vertex" },
    ];
    const cr = cardRoutesFor(items, ["remotevps-kernel-watch", "vertex-chart-fix"], []);
    expect(cr.stacks.sort()).toEqual(["infra", "vertex"]);
    expect(ruleRoute("which should we keep?", { cardStacks: cr.stacks, cardAreas: cr.areas, fromQuestions: true }, liveCatalog).decision).toBeNull();
    // Even when one conflicting card lacks `area`, multi-stack conflict must NOT fall through to `cardAreas`.
    const crNoArea = cardRoutesFor(items, ["remotevps-kernel-watch", "vertex-no-area"], []);
    expect(crNoArea.stacks.sort()).toEqual(["infra", "vertex"]);
    expect(crNoArea.areas).toEqual(["ops"]);
    expect(ruleRoute("which should we keep?", { cardStacks: crNoArea.stacks, cardAreas: crNoArea.areas, fromQuestions: true }, liveCatalog).decision).toBeNull();
  });

  test("StackRouter.cardRoutes + decide + forward routes remotevps-kernel-watch relayed answer to infra thread with quiet FIRSTMATE pointer", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sr-ask-"));
    const itemsFile = join(dir, "items.json");
    writeFileSync(
      itemsFile,
      JSON.stringify({
        items: [
          { id: "remotevps-kernel-watch", stack: "infra", area: "ops", s: "waiting", q: "https://discord.com/channels/G/Q/555666777" },
          { id: "old-finished-slug", stack: "trading", area: "trading", s: "done" },
        ],
      }),
    );
    const sr = new StackRouter(liveCatalog, {
      stateFile: join(dir, "state.json"),
      statusFile: join(dir, "stacks.json"),
      itemsFile,
      guildId: "G",
      log: () => {},
    });
    // Direct match by menu message id -> infra.
    const crDirect = sr.cardRoutes([], ["555666777"]);
    expect(crDirect).toEqual({ cardIds: ["remotevps-kernel-watch"], stacks: ["infra"], areas: ["ops"] });
    // Fallback match by hyphenated card slug mentioned in text (prefers active over done).
    expect(cardIdsMentionedInText([{ id: "remotevps-kernel-watch" }, { id: "short" }], "Please update remotevps-kernel-watch now")).toEqual(["remotevps-kernel-watch"]);
    const crMention = sr.cardRoutes([], [], "Should we keep remotevps-kernel-watch and old-finished-slug?");
    expect(crMention.cardIds).toEqual(["remotevps-kernel-watch"]);
    expect(crMention.stacks).toEqual(["infra"]);

    const answerText = "[Answers to your questions, picked in Discord]\n- Reboot RemoteVPS after kernel update? → Yes";
    const d = await sr.decide(stripSyntheticAskHeader(answerText), {
      channelId: "FM",
      parentId: null,
      cardStacks: crDirect.stacks,
      cardAreas: crDirect.areas,
      fromQuestions: true,
    });
    expect(d).toMatchObject({ stack: "infra", by: "card" });

    // Forward posts copy into the infra stack thread and only a quiet routed note in FIRSTMATE.
    const threadPosts: string[] = [];
    const fmReplies: string[] = [];
    const fakeThread = {
      id: "T-infra",
      archived: false,
      send: async (o: { content: string }) => {
        threadPosts.push(o.content);
        return { id: "copy-1", channelId: "T-infra", url: "https://discord.com/channels/G/T-infra/copy-1" };
      },
    };
    const fakeParent = {
      threads: {
        fetch: async () => null,
        create: async () => fakeThread,
      },
    };
    const fakeAnchor = {
      id: "note-1",
      channelId: "FM",
      url: "https://discord.com/channels/G/FM/note-1",
      reply: async (o: { content: string }) => {
        fmReplies.push(o.content);
        return { id: "ptr-1", edit: async () => {} };
      },
    };
    const copy = await sr.forward(fakeAnchor as never, fakeParent as never, sr.stack("infra")!, d, answerText);
    expect(copy.id).toBe("copy-1");
    expect(threadPosts[0]).toContain("[Answers to your questions, picked in Discord]");
    expect(threadPosts[0]).toContain("Reboot RemoteVPS after kernel update?");
    expect(fmReplies.length).toBe(1);
    expect(fmReplies[0]).toContain("infra");
    expect(fmReplies[0]).toContain("/T-infra/copy-1");
  });
});
