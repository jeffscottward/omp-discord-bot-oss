// Plan P1: restart without starvation. Queue drain, saved queue, POST /drain and the restart waiter script.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { startHttp } from "../../src/http.ts";
import { pendingLine } from "../../src/jobs/pending.ts";
import { JobQueue } from "../../src/jobs/queue.ts";
import { loadQueueState, queueFile, saveQueueState, type SavedJob } from "../../src/board/queuestate.ts";

// Time budget for this file only (card bot-gate-flake, 2026-11-03): the restart-when-idle.sh tests run the real
// waiter for up to ~30 polls (curl and jq each). Alone the slowest takes about 0.6 s; in full-suite runs at host load
// 60-100 the give-up tests passed bun's 5 s default and failed. A hung waiter still fails at 20 s.
setDefaultTimeout(20_000);

const tick = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

describe("JobQueue drain", () => {
  test("no new job starts while draining; running jobs finish; kick resumes after the drain ends", async () => {
    let now = 1_000;
    const q = new JobQueue<number>(2, { now: () => now });
    const order: string[] = [];
    const gates: Record<string, () => void> = {};
    const mk = (name: string, key: string) => {
      const { promise, resolve } = Promise.withResolvers<number>();
      gates[name] = () => resolve(1);
      return { key, label: name, run: () => (order.push(name), promise), onDone: () => {} };
    };
    q.enqueue(mk("a", "k1"));
    await tick();
    expect(q.drain(60_000)).toEqual({ draining: true, since: 1_000, until: 61_000 });
    q.enqueue(mk("b", "k2"));
    await tick();
    expect(order).toEqual(["a"]);
    gates.a!();
    await tick();
    expect(q.status().running).toEqual([]);
    expect(q.status().queued.map((j) => j.label)).toEqual(["b"]);
    // Renewing keeps the first start time.
    now = 30_000;
    expect(q.drain(60_000).since).toBe(1_000);
    now = 90_001;
    expect(q.draining()).toBe(false);
    expect(q.drainInfo()).toEqual({ draining: false, since: 0, until: 0 });
    q.kick();
    await tick();
    expect(order).toEqual(["a", "b"]);
  });

  test("drain(0) ends the drain and starts waiting jobs at once", async () => {
    const q = new JobQueue<number>(1, { now: () => 5 });
    const order: string[] = [];
    q.drain(1_000);
    q.enqueue({ key: "k", label: "x", run: async () => (order.push("x"), 1), onDone: () => {} });
    await tick();
    expect(order).toEqual([]);
    q.drain(0);
    await tick();
    expect(order).toEqual(["x"]);
  });

  test("startId and onChange (enqueue, start, cancel)", () => {
    const q = new JobQueue<number>(1, { startId: 41 });
    let changes = 0;
    q.onChange = () => changes++;
    const never = () => new Promise<number>(() => {});
    const a = q.enqueue({ key: "a", label: "a", run: never, onDone: () => {} });
    const b = q.enqueue({ key: "b", label: "b", run: never, onDone: () => {} });
    expect([a.id, b.id]).toEqual([41, 42]);
    expect(q.peekNextId()).toBe(43);
    expect(q.cancel(b.id)).toBe(true);
    // a: start + enqueue; b: enqueue; cancel.
    expect(changes).toBe(4);
  });
});

describe("saved queue (queue.json)", () => {
  const job = (id: number, at: number): SavedJob => ({ id, channelId: "123", messageId: String(900 + id), authorId: "7", text: `job ${id}`, enqueuedAt: at });
  test("round trip, sorted by time, mode 0600", () => {
    const dir = mkdtempSync(join(tmpdir(), "queuestate-"));
    expect(saveQueueState(dir, { nextId: 9, jobs: [job(2, 20), job(1, 10)] })).toBe(true);
    expect(statSync(queueFile(dir)).mode & 0o777).toBe(0o600);
    const s = loadQueueState(dir);
    expect(s.nextId).toBe(9);
    expect(s.jobs.map((j) => j.id)).toEqual([1, 2]);
  });
  test("missing or bad file: empty queue; bad records dropped", () => {
    const dir = mkdtempSync(join(tmpdir(), "queuestate-"));
    expect(loadQueueState(dir)).toEqual({ nextId: 1, jobs: [] });
    writeFileSync(queueFile(dir), "{not json");
    expect(loadQueueState(dir)).toEqual({ nextId: 1, jobs: [] });
    writeFileSync(queueFile(dir), JSON.stringify({ nextId: 3, jobs: [job(1, 1), { id: 2, channelId: "../x", messageId: "1", authorId: "7", text: "t", enqueuedAt: 2 }, null] }));
    expect(loadQueueState(dir).jobs.map((j) => j.id)).toEqual([1]);
  });
});

describe("board line while draining", () => {
  test("says new jobs wait and run after the restart", () => {
    const l = pendingLine({ updates: 2 }, ["#dev"], true)!;
    expect(l).toContain("Restart pending");
    expect(l).toContain("New jobs wait");
    expect(l).not.toContain("Still busy");
    expect(pendingLine(null, [], true)).toContain("no new code");
  });
});

describe("POST /drain", () => {
  const calls: [boolean, number | undefined][] = [];
  const srv = startHttp(
    { post: async () => {}, health: () => ({}), drain: (on, ttl) => (calls.push([on, ttl]), { draining: on, since: 1, until: on ? 2 : 0 }) },
    0, // OS-assigned (port clash 2026-10-23)
  );
  const post = (body: unknown, type = "application/json") =>
    globalThis.fetch(`http://127.0.0.1:${srv.port}/drain`, { method: "POST", headers: { "content-type": type }, body: JSON.stringify(body) });
  test("on/off with a capped ttl; bad bodies rejected", async () => {
    expect(await (await post({ on: true, ttlSec: 120 })).json()).toEqual({ ok: true, draining: true, since: 1, until: 2 });
    await post({ on: true, ttlSec: 99_999 });
    await post({ on: false });
    expect(calls).toEqual([[true, 120_000], [true, 1_800_000], [false, undefined]]);
    expect((await post({ on: "yes" })).status).toBe(400);
    expect((await post({ on: true, ttlSec: -1 })).status).toBe(400);
    expect((await post({ on: true }, "text/plain")).status).toBe(415);
    expect(calls.length).toBe(3);
    srv.stop(true);
  });
});

/**
 * The waiter script against a fake bot API. Sleeps are a no-op (OMP_RESTART_SLEEP=true), so the
 * script's own counter is the clock: each poll adds 10 s.
 */
describe("restart-when-idle.sh", () => {
  const SCRIPT = resolve(import.meta.dir, "../../scripts/restart-when-idle.sh");
  // paused: the maintenance pause flag file exists (card restart-waiter-paused-deadlock); resumeAtPoll: ▶️ Resume
  // removes it right before that /health poll; resumeInSafe: the fake safe-restart removes it. drainFails(call): the
  // fake POST /drain answers HTTP 500 to that call (0-based); a refused call does not change `drained` and is not
  // recorded in `drains`. env: extra variables for the waiter (they win over the defaults).
  async function run(opts: { mcRefuses?: boolean; defaultDrain?: boolean; safeDirtyOnce?: boolean; ciFails?: boolean; gateFails?: boolean; gateFailsOnce?: boolean; giveUpAfter?: number; headMoves?: boolean; shas?: [string, string]; paused?: boolean; resumeAtPoll?: number; resumeInSafe?: boolean; drainFails?: (call: number) => boolean; env?: Record<string, string>; health: (n: number, drained: boolean) => object }) {
    const dir = mkdtempSync(join(tmpdir(), "rwi-"));
    // Always a temp path: a real pause on the rig must never change a test.
    const pauseFile = join(dir, "paused.json");
    if (opts.paused) writeFileSync(pauseFile, JSON.stringify({ since: "2026-11-16T00:00:00Z", reason: "test" }));
    const notes = join(dir, "notes");
    const safeLog = join(dir, "safe.log");
    // The fake notify logs the channel and args and answers like notify-owner.ts ("posted <id>").
    writeFileSync(join(dir, "notify"), `#!/bin/sh\nn=$(( $(cat ${dir}/cnt 2>/dev/null || echo 0) + 1 )); echo $n > ${dir}/cnt\nprintf 'ch=%s %s\\n---\\n' "\${OMP_NOTIFY_CHANNEL:-default}" "$*" >> ${notes}\necho "posted 90$n"\n`, { mode: 0o755 });
    writeFileSync(join(dir, "safe"), `#!/bin/sh\necho called >> ${safeLog}\ncp ${dir}/state.json ${dir}/state.atsafe 2>/dev/null\n${opts.resumeInSafe ? `rm -f ${pauseFile}\n` : ""}${opts.safeDirtyOnce ? `if [ ! -e ${dir}/dirty ]; then touch ${dir}/dirty; echo "NOT RESTARTED: the checkout has uncommitted changes"; exit 3; fi\n` : ""}echo "OK: healthy at abc"\n`, { mode: 0o755 });
    // Fake mc (card restart-flow-queue-line): logs each call. Like the real one, "add" refuses a job pane, and "get"
    // prints null with exit 0 for a card that does not exist.
    writeFileSync(join(dir, "mc"), `#!/bin/sh
echo "$*" >> ${dir}/mc.log
case "$1" in
  add) [ -z "$HERDR_PANE_ID" ] && [ ! -e ${dir}/mc.refuse ] || exit 2; echo "$2" > ${dir}/mc.card; echo "created $2" >> ${dir}/mc.log ;;
  get) if [ "$(cat ${dir}/mc.card 2>/dev/null)" = "$2" ]; then echo "{\\"id\\": \\"$2\\"}"; else echo null; fi ;;
esac
`, { mode: 0o755 });
    if (opts.mcRefuses) writeFileSync(join(dir, "mc.refuse"), "");
    // gateFailsOnce: the first gate run fails (a merge landed during it), later runs pass.
    const gateFail = "echo 'GATE FAIL at abc: tests (bun test)'; exit 1";
    writeFileSync(join(dir, "gate"), opts.gateFails ? `#!/bin/sh\n${gateFail}\n` : opts.gateFailsOnce
      ? `#!/bin/sh\nif [ ! -e ${dir}/gated ]; then touch ${dir}/gated; ${gateFail}; fi\necho 'GATE OK at abc'\n`
      : "#!/bin/sh\necho 'GATE OK at abc'\n", { mode: 0o755 });
    writeFileSync(join(dir, "ci"), opts.ciFails ? `#!/bin/sh\necho "$1 $2" >> ${dir}/ci.log\necho 'CI NOT GREEN at aaaaaaa: pipeline none'\nexit 2\n` : `#!/bin/sh\necho "$1 $2" >> ${dir}/ci.log\necho 'CI GREEN at aaaaaaa'\n`, { mode: 0o755 });
    // Fake HEAD: the first call (before the gate) prints sha A; later calls print B when headMoves.
    // shas: real commits on origin/main (first call, later calls), so the "newer pushed commit" re-check applies.
    const [a, b] = opts.shas ?? ["aaaaaaaaaa", "bbbbbbbbbb"];
    writeFileSync(join(dir, "head"), `#!/bin/sh\nn=$(( $(cat ${dir}/hcnt 2>/dev/null || echo 0) + 1 )); echo $n > ${dir}/hcnt\nif [ $n -gt 1 ] && [ "${opts.headMoves ? 1 : 0}" = 1 ]; then echo ${b}; else echo ${a}; fi\n`, { mode: 0o755 });
    let polls = 0;
    let drained = false;
    const drains: { on: boolean; ttlSec: number }[] = [];
    let drainCalls = 0;
    const posts: { channel: string; text: string }[] = [];
    const srv = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/health") {
          if (polls === opts.resumeAtPoll) rmSync(pauseFile, { force: true });
          return Response.json(opts.health(polls++, drained));
        }
        if (url.pathname === "/drain") {
          const b = (await req.json()) as { on: boolean; ttlSec: number };
          if (opts.drainFails?.(drainCalls++)) return Response.json({ error: "test: drain refused" }, { status: 500 });
          drains.push(b);
          drained = b.on;
          return Response.json({ ok: true, draining: b.on });
        }
        if (url.pathname === "/post") {
          posts.push((await req.json()) as { channel: string; text: string });
          return Response.json({ ok: true, channel: "omp-alerts" });
        }
        return new Response("no", { status: 404 });
      },
    });
    const p = Bun.spawn(["bash", SCRIPT], {
      env: {
        ...process.env,
        OMP_BOT_HTTP_PORT: String(srv.port),
        OMP_RESTART_SLEEP: "true",
        OMP_RESTART_SAFE: join(dir, "safe"),
        OMP_RESTART_GATE: join(dir, "gate"),
        OMP_RESTART_NOTIFY: join(dir, "notify"),
        OMP_RESTART_LOCK: join(dir, "lock"),
        OMP_RESTART_HEAD: join(dir, "head"),
        OMP_RESTART_CI: join(dir, "ci"),
        OMP_MAINT_PAUSED: pauseFile,
        ...(opts.defaultDrain ? {} : { OMP_RESTART_DRAIN_AFTER: "30" }),
        OMP_RESTART_REGATE: "0", // a live waiter's round must not leak into these runs
        OMP_RESTART_STATE: join(dir, "state.json"),
        OMP_RESTART_FIXCARD: join(dir, "mc"),
        ...(opts.giveUpAfter ? { OMP_RESTART_GIVE_UP_AFTER: String(opts.giveUpAfter) } : {}),
        // CI clones have no origin/main ref: the re-check follows HEAD there (shas are HEAD~1 and HEAD).
        ...(opts.shas ? { OMP_RESTART_MAIN_REF: "HEAD" } : {}),
        OMP_RESTART_TAILSCALE: "",
        ...opts.env,
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    const out = new Response(p.stdout).text();
    const code = await p.exited;
    srv.stop(true);
    const read = (f: string) => {
      try {
        return readFileSync(f, "utf8");
      } catch {
        return "";
      }
    };
    return { code, drains, drainCalls, out: await out, posts, polls, notes: read(notes), safeCalls: read(safeLog).split("\n").filter(Boolean).length, ciLog: read(join(dir, "ci.log")), mcLog: read(join(dir, "mc.log")), stateAtSafe: read(join(dir, "state.atsafe")), stateAfter: read(join(dir, "state.json")) };
  }
  const busy = { ready: true, voice: false, running: [{ id: 1 }], queued: [{ id: 2, key: "mirror-123" }], finishing: 0, boards: 0, approvals: 0 };
  const sha = (rev: string) => Bun.spawnSync(["git", "rev-parse", rev], { cwd: resolve(import.meta.dir, "..", "..") }).stdout.toString().trim();

  test("restart goes first (card restart-priority-yield): default drains right after gate + CI, before any poll", async () => {
    const seen: boolean[] = [];
    const r = await run({ defaultDrain: true, health: (n, drained) => { if (n > 0) seen.push(drained); return drained ? { ...busy, running: [], drain: { draining: true } } : busy; } });
    expect(r.code).toBe(0);
    expect(r.drains[0]).toEqual({ on: true, ttlSec: 120 });
    expect(seen[0]).toBe(true); // drain was on at the first wait poll: no new job could start
    expect(r.safeCalls).toBe(1);
  });

  test("restart goes first: no early drain while the owner is in the voice call", async () => {
    const r = await run({ defaultDrain: true, health: (n) => (n < 3 ? { ...busy, running: [], queued: [], voice: true } : { ...busy, running: [], queued: [] }) });
    expect(r.code).toBe(0);
    expect(r.drains.filter((d) => d.on).length).toBe(0);
  });

  test("starved queue: drains after the limit, restarts with jobs still queued", async () => {
    // Without a drain the channel never becomes idle; with it, the running job ends.
    const r = await run({ health: (_n, drained) => (drained ? { ...busy, running: [], drain: { draining: true } } : busy) });
    expect(r.code).toBe(0);
    expect(r.safeCalls).toBe(1);
    expect(r.drains[0]).toEqual({ on: true, ttlSec: 120 });
    // Held for the restart checks; not turned off after a good restart (the bot restarted).
    expect(r.drains.at(-1)).toEqual({ on: true, ttlSec: 1800 });
    // UX item 6: no drain notice in the owner channel; Restarting + Done only where the job waited (channel 123),
    // and the Restarting post is deleted when Restart done is posted.
    expect(r.notes).not.toContain("ch=default");
    expect(r.notes).not.toContain("New jobs now wait");
    const notes = r.notes.split("\n---\n").filter(Boolean);
    expect(notes.length).toBe(3);
    expect(notes[0]).toContain("ch=123");
    expect(notes[0]).toContain("Restarting the bot now");
    expect(notes[1]).toBe("ch=123 --delete 901");
    expect(notes[2]).toContain("ch=123");
    expect(notes[2]).toContain("Restart done");
  });

  test("quiet restart (nothing waits): no notice at all", async () => {
    const r = await run({ health: () => ({ ...busy, running: [], queued: [] }) });
    expect(r.code).toBe(0);
    expect(r.safeCalls).toBe(1);
    expect(r.notes).toBe("");
  });

  test("gate failure: no wait, no restart, the reason is posted", async () => {
    const r = await run({ gateFails: true, health: () => busy });
    expect(r.code).toBe(3);
    expect(r.safeCalls).toBe(0);
    expect(r.drains).toEqual([]);
    expect(r.notes).toContain("Restart skipped");
    expect(r.notes).toContain("tests (bun test)");
  });

  // Card restart-flow-queue-line (owner 2026-11-14): notices state the action; a failed check opens a fix card.
  test("gate failure: opens a fix card, keeps the queue line on it, and asks nothing", async () => {
    const r = await run({ gateFails: true, health: () => busy });
    expect(r.mcLog).toContain("add restart-fix-aaaaaaa planned discord");
    expect(r.notes).toContain("Fixing it: fix card `restart-fix-aaaaaaa` opened");
    expect(r.notes).not.toMatch(/queue the restart again|Push it|needs a manual fix/i);
    const s = JSON.parse(r.stateAfter);
    expect(s).toMatchObject({ phase: "fix", fix: "restart-fix-aaaaaaa", sha: "aaaaaaaaaa" });
  });

  // Card orphan-pr-omp-discord-bot-419: the waiter inherits the pane of the job that queued it, and mc refuses such an add.
  test("gate failure: the fix card is opened also when a job pane queued the restart", async () => {
    const r = await run({ gateFails: true, env: { HERDR_PANE_ID: "wB:p1" }, health: () => busy });
    expect(r.mcLog).toContain("created restart-fix-aaaaaaa");
    expect(r.notes).toContain("Fixing it: fix card `restart-fix-aaaaaaa` opened");
    expect(JSON.parse(r.stateAfter)).toMatchObject({ phase: "fix", fix: "restart-fix-aaaaaaa" });
  });

  test("gate failure: a fix card that mc did not create is never named", async () => {
    const r = await run({ gateFails: true, mcRefuses: true, health: () => busy });
    expect(r.mcLog).toContain("get restart-fix-aaaaaaa");
    expect(r.notes).toContain("Fixing it: the job that queued this restart fixes it");
    expect(r.notes).not.toContain("fix card");
    expect(r.stateAfter).not.toContain("restart-fix-aaaaaaa");
  });

  test("queue line state: restarting during the restart, removed after it", async () => {
    const r = await run({ health: () => ({ ...busy, running: [], queued: [] }) });
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stateAtSafe)).toMatchObject({ phase: "restarting", sha: "aaaaaaaaaa" });
    expect(r.stateAfter).toBe("");
    expect(r.mcLog).toBe("");
  });

  test("another job's uncommitted edit: waits and re-checks, no fix card", async () => {
    const r = await run({ safeDirtyOnce: true, health: () => ({ ...busy, running: [], queued: [] }) });
    expect(r.code).toBe(0);
    expect(r.safeCalls).toBe(2);
    expect(r.mcLog).toBe("");
    expect(r.stateAfter).toBe("");
  });

  test("give-up: the queue line is removed and the alert asks nothing", async () => {
    const r = await run({ giveUpAfter: 30, health: () => busy });
    expect(r.code).toBe(4);
    expect(r.stateAfter).toBe("");
    expect(JSON.stringify(r.posts)).not.toMatch(/Queue the restart again/);
  });

  test("voice call: never drains; the drain is turned off when the owner joins", async () => {
    // Polls 0-5 busy without voice (drain starts at 30 s), 6-8 voice (drain must end), then idle.
    const r = await run({
      health: (n) => (n < 6 ? busy : n < 9 ? { ...busy, voice: true } : { ...busy, running: [], queued: [] }),
    });
    expect(r.code).toBe(0);
    const firstOff = r.drains.findIndex((d) => !d.on);
    expect(r.drains[0]!.on).toBe(true);
    expect(firstOff).toBeGreaterThan(0);
  });

  test("give-up: after the limit busy, the restart is dropped with ONE #omp-alerts notice", async () => {
    const stuck = { ...busy, running: [{ id: 1, label: "#dev long build" }], approvals: 1 };
    const r = await run({ giveUpAfter: 120, health: () => stuck });
    expect(r.code).toBe(4);
    expect(r.safeCalls).toBe(0);
    // The drain was on (after 30 s) and is turned off again, so queued jobs run.
    expect(r.drains[0]).toEqual({ on: true, ttlSec: 120 });
    expect(r.drains.at(-1)!.on).toBe(false);
    expect(r.posts.length).toBe(1);
    expect(r.posts[0]!.channel).toBe("omp-alerts");
    expect(r.posts[0]!.text).toContain("Bot restart abandoned");
    expect(r.posts[0]!.text).toContain("2 min");
    expect(r.posts[0]!.text).toContain("1 running job(s), 1 queued job(s), 1 approved command(s)");
    expect(r.posts[0]!.text).toContain("#dev long build");
    expect(r.notes).not.toContain("Restarting the bot now");
    // 12 busy polls of 10 s reach 120 s.
    expect(r.polls).toBe(12);
  });

  test("give-up: time in the voice call does not count", async () => {
    // 6 busy polls, 20 voice polls (200 s > limit), then 3 busy, then idle: no give-up.
    const r = await run({
      giveUpAfter: 100,
      health: (n) => (n < 6 || (n >= 26 && n < 29) ? busy : n < 26 ? { ...busy, voice: true } : { ...busy, running: [], queued: [] }),
    });
    expect(r.code).toBe(0);
    expect(r.posts).toEqual([]);
    expect(r.safeCalls).toBe(1);
  });

  test("quiet router stacks in /health do not make a busy bot look idle", async () => {
    // /health carries stacks[] with their own empty running/queued lists; only the top-level lists count.
    const quietStacks = { stacks: [{ stack: "infra", running: [], queued: [], done: 0, failed: 0 }] };
    const r = await run({ giveUpAfter: 60, health: () => ({ ...busy, ...quietStacks, queued: [] }) });
    expect(r.code).toBe(4);
    expect(r.safeCalls).toBe(0);
  });

  test("give-up limit is 2 h by default", () => {
    expect(readFileSync(SCRIPT, "utf8")).toMatch(/^GIVE_UP_AFTER_DEFAULT=7200\b/m);
  });

  // Card restart-waiter-paused-deadlock: while the maintenance pause is on, only bypassPause jobs can start; held
  // jobs wait for ▶️ Resume and must not keep the restart waiting (it hung on them when POST /drain failed).
  const held = { id: 2, key: "mirror-123" };
  const owner = { id: 3, key: "mirror-456", bypassPause: true };
  const failLines = (out: string) => out.split("\n").filter((l) => l.startsWith("drain on failed: POST /drain (curl exit 22)"));

  test("paused: jobs held by the pause do not block the restart, even when POST /drain fails", async () => {
    const r = await run({ defaultDrain: true, paused: true, drainFails: () => true, health: () => ({ ...busy, running: [], queued: [held] }) });
    expect(r.code).toBe(0);
    expect(r.safeCalls).toBe(1);
    // Before the loop, and once more when the bot looks idle with held jobs (to hold the restart window); both refused.
    expect(r.drainCalls).toBe(2);
    expect(r.drains).toEqual([]);
    // A held job does not run after the restart: no "runs after the restart" notice in its channel.
    expect(r.notes).not.toContain("ch=123");
    expect(failLines(r.out).length).toBe(1);
  });

  test("paused: held jobs only: the waiter turns the drain on and confirms it in the next snapshot before the restart", async () => {
    // The early drain call fails; at the first idle poll the waiter calls the drain again (works) and polls once more.
    const r = await run({ defaultDrain: true, paused: true, drainFails: (n) => n === 0, health: () => ({ ...busy, running: [], queued: [held] }) });
    expect(r.code).toBe(0);
    expect(r.safeCalls).toBe(1);
    expect(r.drains).toEqual([{ on: true, ttlSec: 120 }, { on: true, ttlSec: 1800 }]);
    expect(r.polls).toBe(3); // before the loop, the idle poll, the confirming poll
    expect(r.out).toContain("POST /drain works again after 1 failed call(s)");
  });

  test("paused, empty queue, no drain yet: a new owner message that starts before the drain holds keeps the bot busy", async () => {
    // Poll 1 is idle; the drain call works; the confirming poll 2 shows the owner message running; poll 3 is idle.
    const r = await run({ defaultDrain: true, paused: true, drainFails: (n) => n === 0, health: (n) => ({ ...busy, running: n === 2 ? [{ id: 4 }] : [], queued: [] }) });
    expect(r.code).toBe(0);
    expect(r.polls).toBe(4);
    expect(r.drains[0]).toEqual({ on: true, ttlSec: 120 });
    expect(r.drains.at(-1)).toEqual({ on: true, ttlSec: 1800 });
  });

  test("paused: a Resume right after the drain is confirmed: the drain holds the job, and its channel is told it runs after the restart", async () => {
    // Poll 2 is the confirming poll: Resume removed the flag, so the held job can start, but the drain is on.
    const r = await run({ defaultDrain: true, paused: true, resumeAtPoll: 2, drainFails: (n) => n === 0, health: (_n, drained) => ({ ...busy, running: [], queued: [held], ...(drained ? { drain: { draining: true } } : {}) }) });
    expect(r.code).toBe(0);
    expect(r.safeCalls).toBe(1);
    expect(r.drains).toEqual([{ on: true, ttlSec: 120 }, { on: true, ttlSec: 1800 }]);
    expect(r.notes).toContain("ch=123");
    expect(r.notes).toContain("Your waiting message runs after the restart");
    expect(r.notes).not.toContain("▶️ Resume");
  });

  test("paused: an owner message held by the drain is told it runs after Resume, not after the restart", async () => {
    // Drain on: the loop ends with the owner message still queued; restored after the restart, it waits for Resume.
    const r = await run({ defaultDrain: true, paused: true, health: (_n, drained) => ({ ...busy, running: [], queued: [held, owner], ...(drained ? { drain: { draining: true } } : {}) }) });
    expect(r.code).toBe(0);
    expect(r.safeCalls).toBe(1);
    const notes = r.notes.split("\n---\n").filter(Boolean);
    expect(notes.every((n) => n.startsWith("ch=456"))).toBe(true); // never the held job's channel 123
    expect(notes[0]).toContain("Restarting the bot now");
    expect(notes[0]).toContain("your waiting message runs after ▶️ Resume");
    expect(notes.at(-1)).toContain("Restart done");
    expect(notes.at(-1)).toContain("your waiting message runs after ▶️ Resume.");
    expect(r.notes).not.toContain("runs now");
  });

  test("paused: the busy text leaves out held jobs", async () => {
    const r = await run({ defaultDrain: true, paused: true, giveUpAfter: 30, health: () => ({ ...busy, running: [{ id: 1 }], queued: [held] }) });
    expect(r.code).toBe(4);
    expect(r.posts[0]!.text).toContain("Still busy: 1 running job(s).");
    expect(r.posts[0]!.text).not.toContain("queued job(s)");
  });

  test("paused: after ▶️ Resume during the wait, the formerly held job counts again", async () => {
    // Polls 0-1: a job runs (busy). Poll 2: Resume, the job ended; the queued job can start now, so not idle.
    const r = await run({ defaultDrain: true, paused: true, resumeAtPoll: 2, giveUpAfter: 60, drainFails: () => true, health: (n) => ({ ...busy, running: n < 2 ? [{ id: 1 }] : [], queued: [held] }) });
    expect(r.code).toBe(4);
    expect(r.safeCalls).toBe(0);
    expect(r.posts[0]!.text).toContain("Still busy: 1 queued job(s).");
  });

  test("paused: an owner message queued with bypassPause still keeps the bot busy", async () => {
    const r = await run({ defaultDrain: true, paused: true, giveUpAfter: 30, drainFails: () => true, health: () => ({ ...busy, running: [], queued: [held, owner] }) });
    expect(r.code).toBe(4);
    expect(r.safeCalls).toBe(0);
    // Only the owner message counts as queued work; the held job is not "busy".
    expect(r.posts[0]!.text).toContain("Still busy: 1 queued job(s).");
    // Every poll renewed the drain and failed, but only the first failure of the streak is logged.
    expect(r.drainCalls).toBeGreaterThan(2);
    expect(failLines(r.out).length).toBe(1);
  });

  test("not paused: the same queued job blocks as before when POST /drain fails", async () => {
    const r = await run({ defaultDrain: true, giveUpAfter: 30, drainFails: () => true, health: () => ({ ...busy, running: [], queued: [held] }) });
    expect(r.code).toBe(4);
    expect(r.safeCalls).toBe(0);
    expect(r.posts[0]!.text).toContain("Still busy: 1 queued job(s).");
  });

  test("an empty OMP_MAINT_PAUSED means no pause file, as with the bot's `??` (the XDG default is not used)", async () => {
    // A pause flag exists at the XDG default path; the empty variable must not fall back to it.
    const xdg = mkdtempSync(join(tmpdir(), "rwi-xdg-"));
    mkdirSync(join(xdg, "omp-maintenance"));
    writeFileSync(join(xdg, "omp-maintenance", "paused.json"), "{}");
    const r = await run({ defaultDrain: true, giveUpAfter: 30, drainFails: () => true, env: { OMP_MAINT_PAUSED: "", XDG_STATE_HOME: xdg }, health: () => ({ ...busy, running: [], queued: [held] }) });
    expect(r.code).toBe(4); // not paused: the queued job counts
    expect(r.safeCalls).toBe(0);
  });

  test("paused at the start of the restart, resumed during it: the done notice says the message runs now", async () => {
    const r = await run({ defaultDrain: true, paused: true, resumeInSafe: true, health: (_n, drained) => ({ ...busy, running: [], queued: [owner], ...(drained ? { drain: { draining: true } } : {}) }) });
    expect(r.code).toBe(0);
    const notes = r.notes.split("\n---\n").filter(Boolean);
    expect(notes[0]).toContain("your waiting message runs after ▶️ Resume");
    expect(notes.at(-1)).toContain("Restart done");
    expect(notes.at(-1)).toContain("Your waiting message runs now.");
  });

  test("POST /drain failures: one line when the streak starts, one when the drain works again", async () => {
    // Calls 0 and 1 fail (HTTP 500), call 2 works; the running job ends once the drain is on.
    const r = await run({ defaultDrain: true, drainFails: (n) => n < 2, health: (_n, drained) => (drained ? { ...busy, running: [], drain: { draining: true } } : busy) });
    expect(r.code).toBe(0);
    expect(r.safeCalls).toBe(1);
    expect(failLines(r.out).length).toBe(1);
    expect(r.out).toContain("POST /drain works again after 2 failed call(s)");
    expect(r.drains[0]).toEqual({ on: true, ttlSec: 120 });
  });

  test("HEAD moves during the gate/wait: no restart at the unchecked commit, ONE #omp-alerts notice", async () => {
    const r = await run({ headMoves: true, health: () => ({ ...busy, running: [], queued: [] }) });
    expect(r.code).toBe(5);
    expect(r.safeCalls).toBe(0);
    expect(r.posts.length).toBe(1);
    expect(r.posts[0]!.channel).toBe("omp-alerts");
    expect(r.posts[0]!.text).toContain("aaaaaaa");
    expect(r.posts[0]!.text).toContain("bbbbbbb");
    expect(r.notes).not.toContain("Restarting the bot now");
  });

  test("card pause-resume-emergency: the checks fail while a merge lands: the newer pushed HEAD is checked and restarted", async () => {
    const r = await run({ gateFailsOnce: true, headMoves: true, shas: [sha("HEAD~1"), sha("HEAD")], health: () => ({ ...busy, running: [], queued: [] }) });
    expect(r.code).toBe(0);
    expect(r.safeCalls).toBe(1);
    expect(r.notes).not.toContain("Restart skipped");
    expect(r.posts).toEqual([]);
  });

  test("CI not green for the gated SHA: no drain, no restart, the reason is posted", async () => {
    const r = await run({ ciFails: true, health: () => ({ ...busy, running: [], queued: [] }) });
    expect(r.code).toBe(6);
    expect(r.safeCalls).toBe(0);
    expect(r.drains).toEqual([]);
    expect(r.ciLog).toBe("aaaaaaaaaa 7200\n");
    expect(r.notes).toContain("no green GitLab pipeline");
    expect(r.notes).toContain("aaaaaaa");
  });

  test("card restart-fix-8081e5b: CI has no pipeline because the commit was never pushed: the notice and fix card say so", async () => {
    // HEAD is a real commit that is not an ancestor of the main ref HEAD~1, like a local-only merge.
    const head = sha("HEAD");
    const r = await run({ ciFails: true, shas: [head, head], env: { OMP_RESTART_MAIN_REF: "HEAD~1" }, health: () => ({ ...busy, running: [], queued: [] }) });
    expect(r.code).toBe(6);
    expect(r.safeCalls).toBe(0);
    expect(r.ciLog).toBe(`${head} 0\n`);
    expect(r.notes).toContain(`\`${head.slice(0, 7)}\` is not on origin/main (never pushed to GitLab, so no pipeline ran): push main`);
    expect(r.mcLog).toContain("is not on origin/main");
  });

  test("CI not green for a pushed commit: no unpushed hint", async () => {
    const r = await run({ ciFails: true, shas: [sha("HEAD~1"), sha("HEAD~1")], health: () => ({ ...busy, running: [], queued: [] }) });
    expect(r.code).toBe(6);
    expect(r.notes).toContain("no green GitLab pipeline");
    expect(r.notes).not.toContain("is not on origin/main");
  });

  // Pipeline 4082 (2026-12-31) waited 29 min for a runner and ran 48 min.
  test("the CI wait covers the runner queue and a slow pipeline (77 min)", async () => {
    const r = await run({ env: { OMP_RESTART_CI_WAIT: "" }, health: () => ({ ...busy, running: [], queued: [] }) });
    expect(Number(r.ciLog.trim().split(" ")[1])).toBeGreaterThan(77 * 60);
  });

  test("green CI: the CI check runs on the gated SHA before the restart", async () => {
    const r = await run({ health: () => ({ ...busy, running: [], queued: [] }) });
    expect(r.code).toBe(0);
    expect(r.ciLog).toBe("aaaaaaaaaa 7200\n");
    expect(r.safeCalls).toBe(1);
  });

  test("card host-code-ci-gate: CI runs BEFORE any optional gate hook (red CI never runs gate)", async () => {
    const r = await run({ ciFails: true, gateFails: true, health: () => ({ ...busy, running: [], queued: [] }) });
    expect(r.code).toBe(6); // CI refused first, never reached gate (exit 3)
    expect(r.safeCalls).toBe(0);
    expect(r.notes).toContain("no green GitLab pipeline");
  });

  test("card host-code-ci-gate: safe-restart.sh installs exact CI-green SHA via bot-install and never runs checkout restart-gate.sh", () => {
    const src = readFileSync(resolve(import.meta.dir, "../../scripts/safe-restart.sh"), "utf8");
    expect(src).not.toContain("restart-gate.sh");
    expect(src).not.toContain("git revert");
    const inst = src.indexOf('"$INSTALL" --ref "$TARGET_SHA" --ci-wait 0');
    expect(inst).toBeGreaterThan(src.indexOf("TARGET_SHA="));
    expect(inst).toBeLessThan(src.indexOf('$SYSTEMCTL --user restart "$UNIT"'));
    expect(src).toContain('"$INSTALL" --rollback');
  });

  test("card host-code-ci-gate: restart-when-idle.sh checks CI before optional gate and does not default to checkout restart-gate.sh", () => {
    const src = readFileSync(resolve(import.meta.dir, "../../scripts/restart-when-idle.sh"), "utf8");
    expect(src).toContain('GATE="${OMP_RESTART_GATE:-}"');
    expect(src).not.toContain("scripts/restart-gate.sh");
    expect(src.indexOf('ci="$(ci_cmd "$GATED" "$CI_WAIT" 2>&1)"')).toBeLessThan(src.indexOf('gate="$($GATE 2>&1)"'));
  });

  test("card host-code-ci-gate: restart-when-idle.sh runs from a .git-less archived release using INSTALLED_REPO", async () => {
    const arch = mkdtempSync(join(tmpdir(), "rwi-arch-"));
    mkdirSync(join(arch, "scripts"), { recursive: true });
    writeFileSync(join(arch, "scripts/restart-when-idle.sh"), readFileSync(SCRIPT), { mode: 0o755 });
    writeFileSync(join(arch, "INSTALLED_REPO"), `${resolve(import.meta.dir, "..", "..")}\n`);
    writeFileSync(join(arch, "scripts/ci-green.sh"), "#!/bin/sh\necho 'CI GREEN'\nexit 0\n", { mode: 0o755 });
    const safeSeen = join(arch, "safe.seen");
    writeFileSync(join(arch, "scripts/safe-restart.sh"), `#!/bin/sh\necho "$1 $OMP_RESTART_REPO" > "${safeSeen}"\nexit 0\n`, { mode: 0o755 });
    writeFileSync(join(arch, "notify"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const srv = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json({ ready: true, voice: false, running: [], queued: [], finishing: 0, boards: 0, approvals: 0 }) });
    const p = Bun.spawn(["bash", join(arch, "scripts/restart-when-idle.sh")], {
      cwd: arch,
      env: {
        ...process.env,
        OMP_BOT_HTTP_PORT: String(srv.port),
        OMP_RESTART_SLEEP: "true",
        OMP_RESTART_NOTIFY: join(arch, "notify"),
        OMP_RESTART_LOCK: join(arch, "lock"),
        OMP_MAINT_PAUSED: join(arch, "nope"),
        OMP_RESTART_REGATE: "0",
        OMP_RESTART_MAIN_REF: "HEAD",
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    const code = await p.exited;
    srv.stop(true);
    expect(code).toBe(0);
    expect(readFileSync(safeSeen, "utf8").trim()).toBe(`${sha("HEAD")} ${resolve(import.meta.dir, "..", "..")}`);
    rmSync(arch, { recursive: true, force: true });
  });
  test("card card-start-loopback-header-forge: syncs /chief and /secret-drop to Unix sockets after restart when still on TCP", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rwi-ts-sync-"));
    const sudoLog = join(dir, "sudo.log");
    const sockDir = "/run/user/1000/omp-discord-bot";
    const statusJson = JSON.stringify({
      Web: {
        "rig.ts.net:443": {
          Handlers: {
            "/chief": { Proxy: "http://127.0.0.1:47823/chief" },
            "/secret-drop": { Proxy: "http://127.0.0.1:47824/secret-drop" },
          },
        },
      },
    });
    const tsBin = join(dir, "tailscale");
    const sudoBin = join(dir, "sudo");
    writeFileSync(tsBin, `#!/bin/sh\nif [ "$1" = "serve" ] && [ "$2" = "status" ]; then printf '%s\\n' '${statusJson}'; exit 0; fi\nexit 0\n`, { mode: 0o755 });
    writeFileSync(sudoBin, `#!/bin/sh\necho "$*" >> "${sudoLog}"\nexit 0\n`, { mode: 0o755 });
    const r = await run({
      env: { OMP_RESTART_TAILSCALE: tsBin, OMP_RESTART_SUDO: sudoBin, OMP_RESTART_SOCKET_DIR: sockDir },
      health: () => ({ ready: true, voice: false, running: [], queued: [], finishing: 0, boards: 0, approvals: 0, tailscaleServers: { shortcut: true, secretDrop: true } }),
    });
    expect(r.code).toBe(0);
    const calls = readFileSync(sudoLog, "utf8").trim().split("\n");
    expect(calls).toEqual([
      `-n ${tsBin} serve --bg --set-path /firstmate unix:${sockDir}/shortcut.sock`, // old-name-ok: old mount
      `-n ${tsBin} serve --bg --set-path /chief unix:${sockDir}/shortcut.sock`,
      `-n ${tsBin} serve --bg --set-path /secret-drop unix:${sockDir}/secret-drop.sock`,
    ]);
    expect(r.out).toContain(`tailscale serve synced: /chief -> unix:${sockDir}/shortcut.sock`);
    expect(r.out).toContain(`tailscale serve synced: /secret-drop -> unix:${sockDir}/secret-drop.sock`);
    rmSync(dir, { recursive: true, force: true });
  });

  test("card card-start-loopback-header-forge: idempotent no-op when tailscale serve already points at Unix sockets", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rwi-ts-noop-"));
    const sudoLog = join(dir, "sudo.log");
    const sockDir = "/run/user/1000/omp-discord-bot";
    const statusJson = JSON.stringify({
      Web: {
        "rig.ts.net:443": {
          Handlers: {
            "/firstmate": { Proxy: `unix:${sockDir}/shortcut.sock` }, // old-name-ok: old mount
            "/chief": { Proxy: `unix:${sockDir}/shortcut.sock` },
            "/secret-drop": { Proxy: `http+unix://${sockDir}/secret-drop.sock` },
          },
        },
      },
    });
    const tsBin = join(dir, "tailscale");
    const sudoBin = join(dir, "sudo");
    writeFileSync(tsBin, `#!/bin/sh\nif [ "$1" = "serve" ] && [ "$2" = "status" ]; then printf '%s\\n' '${statusJson}'; exit 0; fi\nexit 0\n`, { mode: 0o755 });
    writeFileSync(sudoBin, `#!/bin/sh\necho "$*" >> "${sudoLog}"\nexit 0\n`, { mode: 0o755 });
    const r = await run({
      env: { OMP_RESTART_TAILSCALE: tsBin, OMP_RESTART_SUDO: sudoBin, OMP_RESTART_SOCKET_DIR: sockDir },
      health: () => ({ ready: true, voice: false, running: [], queued: [], finishing: 0, boards: 0, approvals: 0, tailscaleServers: { shortcut: true, secretDrop: true } }),
    });
    expect(r.code).toBe(0);
    expect(() => readFileSync(sudoLog, "utf8")).toThrow();
    expect(r.out).toContain(`tailscale serve already synced: /chief -> unix:${sockDir}/shortcut.sock`);
    expect(r.out).toContain(`tailscale serve already synced: /secret-drop -> unix:${sockDir}/secret-drop.sock`);
    rmSync(dir, { recursive: true, force: true });
  });

  test("card card-start-loopback-header-forge: notifies warning if sudo tailscale serve fails without aborting healthy restart", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rwi-ts-fail-"));
    const sockDir = "/run/user/1000/omp-discord-bot";
    const tsBin = join(dir, "tailscale");
    const sudoBin = join(dir, "sudo");
    writeFileSync(tsBin, "#!/bin/sh\nprintf '{}\\n'\nexit 0\n", { mode: 0o755 });
    writeFileSync(sudoBin, "#!/bin/sh\necho 'sudo: password required' >&2\nexit 1\n", { mode: 0o755 });
    const r = await run({
      env: { OMP_RESTART_TAILSCALE: tsBin, OMP_RESTART_SUDO: sudoBin, OMP_RESTART_SOCKET_DIR: sockDir },
      health: () => ({ ready: true, voice: false, running: [], queued: [], finishing: 0, boards: 0, approvals: 0, tailscaleServers: { shortcut: true, secretDrop: false } }),
    });
    expect(r.code).toBe(0);
    expect(r.notes).toContain("Tailscale serve sync failed after restart");
    expect(r.notes).toContain("/chief");
    rmSync(dir, { recursive: true, force: true });
  });

  test("card card-start-loopback-header-forge: checks :443 specifically across multiple Web entries and falls back to sudo for status", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rwi-ts-multi-"));
    const sudoLog = join(dir, "sudo.log");
    const sockDir = "/run/user/1000/omp-discord-bot";
    const statusJson = JSON.stringify({
      Web: {
        "rig.ts.net:8443": {
          Handlers: {
            "/chief": { Proxy: `unix:${sockDir}/shortcut.sock` },
          },
        },
        "rig.ts.net:443": {
          Handlers: {
            "/chief": { Proxy: "http://127.0.0.1:47823/chief" },
          },
        },
      },
    });
    const tsBin = join(dir, "tailscale");
    const sudoBin = join(dir, "sudo");
    writeFileSync(tsBin, "#!/bin/sh\necho 'permission denied' >&2\nexit 1\n", { mode: 0o755 });
    writeFileSync(
      sudoBin,
      `#!/bin/sh\nif [ "$1" = "-n" ] && [ "$3" = "serve" ] && [ "$4" = "status" ]; then printf '%s\\n' '${statusJson}'; exit 0; fi\necho "$*" >> "${sudoLog}"\nexit 0\n`,
      { mode: 0o755 },
    );
    const r = await run({
      env: { OMP_RESTART_TAILSCALE: tsBin, OMP_RESTART_SUDO: sudoBin, OMP_RESTART_SOCKET_DIR: `${sockDir}/` },
      health: () => ({ ready: true, voice: false, running: [], queued: [], finishing: 0, boards: 0, approvals: 0, tailscaleServers: { shortcut: true, secretDrop: false } }),
    });
    expect(r.code).toBe(0);
    const calls = readFileSync(sudoLog, "utf8").trim().split("\n");
    expect(calls).toEqual(["/firstmate", "/chief"].map((m) => `-n ${tsBin} serve --bg --set-path ${m} unix:${sockDir}/shortcut.sock`));
    rmSync(dir, { recursive: true, force: true });
  });

  test("card autogrind-claude-lane-still-routes-omp-public-1128: alerts when harness-tick bot bundle drifts from omp-discord-bot-live after restart, silent when synced", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rwi-tick-drift-"));
    const botDir = join(dir, "bot-live");
    const tickDir = join(dir, "harness-tick");
    mkdirSync(join(botDir, "current"), { recursive: true });
    mkdirSync(join(tickDir, "current/harness"), { recursive: true });
    mkdirSync(join(tickDir, "current/bot"), { recursive: true });
    writeFileSync(join(botDir, "current/INSTALLED_FROM"), "9afb3d9631ea6b65950dad0191c7970c59c5c1f2\n");
    writeFileSync(join(tickDir, "current/harness/INSTALLED_FROM"), "f39219b68f6d3dcf28b87ef971f2acecf9070216\n");
    writeFileSync(join(tickDir, "current/bot/INSTALLED_FROM"), "4a30273d4f37d02941e3dee14543c03bff0ec5da\n");

    const rDrift = await run({
      env: { BOT_INSTALL_DIR: botDir, OMP_RESTART_TICK_DIR: tickDir },
      health: () => ({ ready: true, voice: false, running: [], queued: [], finishing: 0, boards: 0, approvals: 0 }),
    });
    expect(rDrift.code).toBe(0);
    expect(rDrift.notes).toContain("harness-tick bundle drift after restart");
    expect(rDrift.notes).toContain("`9afb3d9631ea`");
    expect(rDrift.notes).toContain("`4a30273d4f37`");
    expect(rDrift.notes).not.toContain("4a30273d4f374a30273d");

    rmSync(join(tickDir, "current/bot/INSTALLED_FROM"));
    const rMissing = await run({
      env: { BOT_INSTALL_DIR: botDir, OMP_RESTART_TICK_DIR: tickDir },
      health: () => ({ ready: true, voice: false, running: [], queued: [], finishing: 0, boards: 0, approvals: 0 }),
    });
    expect(rMissing.code).toBe(0);
    expect(rMissing.notes).toContain("harness-tick bundle drift after restart");
    expect(rMissing.notes).toContain("`missing`");

    writeFileSync(join(tickDir, "current/bot/INSTALLED_FROM"), "9afb3d9631ea6b65950dad0191c7970c59c5c1f2\n");
    const rSynced = await run({
      env: { BOT_INSTALL_DIR: botDir, OMP_RESTART_TICK_DIR: tickDir },
      health: () => ({ ready: true, voice: false, running: [], queued: [], finishing: 0, boards: 0, approvals: 0 }),
    });
    expect(rSynced.code).toBe(0);
    expect(rSynced.notes).not.toContain("harness-tick bundle drift");
    expect(rSynced.out).toContain("harness-tick synced:");
    rmSync(dir, { recursive: true, force: true });
  });

  // Real git repo helper for testing default-rev resolution (main vs non-main HEAD) and fail-fast unpushed probing.
  async function runRealRepo(opts: {
    setup: (repo: string, git: (...args: string[]) => string) => void;
    args?: string[] | (() => string[]);
    ciScript?: (dir: string, repo: string) => string;
    env?: Record<string, string>;
  }) {
    const dir = mkdtempSync(join(tmpdir(), "rwi-git-"));
    let srv: { stop(closeActiveConnections?: boolean): void; port?: number } | undefined;
    try {
      const repo = join(dir, "repo");
      mkdirSync(repo, { recursive: true });
      const git = (...args: string[]) => {
        const res = Bun.spawnSync(["git", "-C", repo, ...args], {
          env: {
            ...process.env,
            GIT_AUTHOR_NAME: "Test",
            GIT_AUTHOR_EMAIL: "test@example.com",
            GIT_COMMITTER_NAME: "Test",
            GIT_COMMITTER_EMAIL: "test@example.com",
          },
        });
        if (res.exitCode !== 0) {
          throw new Error(`git ${args.join(" ")} failed (${res.exitCode}): ${res.stderr.toString()}`);
        }
        return res.stdout.toString().trim();
      };
      git("init", "-q", "-b", "main");
      opts.setup(repo, git);

      const notes = join(dir, "notes");
      const safeSeen = join(dir, "safe.seen");
      const ciLog = join(dir, "ci.log");
      const mcLog = join(dir, "mc.log");
      writeFileSync(join(dir, "notify"), `#!/bin/sh\nprintf '%s\\n---\\n' "$*" >> "${notes}"\necho "posted 1"\n`, { mode: 0o755 });
      writeFileSync(join(dir, "safe"), `#!/bin/sh\necho "$1" >> "${safeSeen}"\necho "OK: healthy at $1"\n`, { mode: 0o755 });
      writeFileSync(join(dir, "mc"), `#!/bin/sh\necho "$*" >> "${mcLog}"\n`, { mode: 0o755 });
      writeFileSync(
        join(dir, "ci"),
        opts.ciScript ? opts.ciScript(dir, repo) : `#!/bin/sh\necho "$1 $2" >> "${ciLog}"\necho "CI GREEN at $(printf '%.7s' "$1")"\n`,
        { mode: 0o755 },
      );

      srv = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch: () => Response.json({ ready: true, voice: false, running: [], queued: [], finishing: 0, boards: 0, approvals: 0 }),
      });
      const cliArgs = typeof opts.args === "function" ? opts.args() : (opts.args ?? []);
      const p = Bun.spawn(["bash", SCRIPT, ...cliArgs], {
        env: {
          ...process.env,
          OMP_BOT_HTTP_PORT: String(srv.port),
          OMP_RESTART_REPO: repo,
          OMP_RESTART_SLEEP: "true",
          OMP_RESTART_SAFE: join(dir, "safe"),
          OMP_RESTART_NOTIFY: join(dir, "notify"),
          OMP_RESTART_LOCK: join(dir, "lock"),
          OMP_RESTART_CI: join(dir, "ci"),
          OMP_RESTART_STATE: join(dir, "state.json"),
          OMP_RESTART_FIXCARD: join(dir, "mc"),
          OMP_MAINT_PAUSED: join(dir, "nope"),
          OMP_RESTART_REGATE: "0",
          OMP_RESTART_TAILSCALE: "",
          ...opts.env,
        },
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stdout, stderr, code] = await Promise.all([
        new Response(p.stdout).text(),
        new Response(p.stderr).text(),
        p.exited,
      ]);
      const read = (f: string) => {
        try { return readFileSync(f, "utf8"); } catch { return ""; }
      };
      return {
        code,
        stdout,
        stderr,
        ciLog: read(ciLog),
        safeSeen: read(safeSeen).trim(),
        notes: read(notes),
        mcLog: read(mcLog),
      };
    } finally {
      srv?.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  }

  test("card restart-when-idle-default-main: omitted rev on unpushed non-main branch resolves pushed main instead of HEAD", async () => {
    let mainSha = "";
    let featSha = "";
    const r = await runRealRepo({
      setup: (repo, git) => {
        writeFileSync(join(repo, "a.txt"), "base\n");
        git("add", "a.txt");
        git("commit", "-q", "-m", "base");
        mainSha = git("rev-parse", "HEAD");
        git("update-ref", "refs/remotes/origin/main", mainSha);
        git("checkout", "-q", "-b", "ws/mq-title-card-link");
        writeFileSync(join(repo, "a.txt"), "unpushed\n");
        git("commit", "-q", "-am", "unpushed");
        featSha = git("rev-parse", "HEAD");
      },
    });
    expect(r.code).toBe(0);
    expect(r.ciLog).toBe(`${mainSha} 7200\n`);
    expect(r.safeSeen).toBe(mainSha);
    expect(r.stderr).toContain(`checkout is on non-main branch 'ws/mq-title-card-link'; resolving 'main' (${mainSha.slice(0, 7)}) instead of HEAD (${featSha.slice(0, 7)})`);
  });

  test("card restart-when-idle-default-main: omitted rev on stale merged non-main branch behind main resolves pushed main", async () => {
    let mainSha = "";
    const r = await runRealRepo({
      setup: (repo, git) => {
        writeFileSync(join(repo, "a.txt"), "v1\n");
        git("add", "a.txt");
        git("commit", "-q", "-m", "v1");
        git("branch", "ws/stale-merged");
        writeFileSync(join(repo, "a.txt"), "v2\n");
        git("commit", "-q", "-am", "v2");
        mainSha = git("rev-parse", "HEAD");
        git("update-ref", "refs/remotes/origin/main", mainSha);
        git("checkout", "-q", "ws/stale-merged");
      },
    });
    expect(r.code).toBe(0);
    expect(r.ciLog).toBe(`${mainSha} 7200\n`);
    expect(r.safeSeen).toBe(mainSha);
    expect(r.stderr).toContain("checkout is on non-main branch 'ws/stale-merged'; resolving 'main'");
  });

  test("card restart-when-idle-default-main: explicit pushed SHA arg works even when checkout is on unpushed non-main branch", async () => {
    let mainSha = "";
    const r = await runRealRepo({
      setup: (repo, git) => {
        writeFileSync(join(repo, "a.txt"), "base\n");
        git("add", "a.txt");
        git("commit", "-q", "-m", "base");
        mainSha = git("rev-parse", "HEAD");
        git("update-ref", "refs/remotes/origin/main", mainSha);
        git("checkout", "-q", "-b", "ws/unpushed");
        writeFileSync(join(repo, "a.txt"), "wip\n");
        git("commit", "-q", "-am", "wip");
      },
      args: () => [mainSha],
    });
    expect(r.code).toBe(0);
    expect(r.ciLog).toBe(`${mainSha} 7200\n`);
    expect(r.safeSeen).toBe(mainSha);
    expect(r.stderr).not.toContain("checkout is on non-main branch");
  });

  test("card restart-when-idle-default-main: explicit unpushed SHA arg fails fast with wait=0 probe (not the full CI wait)", async () => {
    let featSha = "";
    const r = await runRealRepo({
      setup: (repo, git) => {
        writeFileSync(join(repo, "a.txt"), "base\n");
        git("add", "a.txt");
        git("commit", "-q", "-m", "base");
        git("update-ref", "refs/remotes/origin/main", git("rev-parse", "HEAD"));
        git("checkout", "-q", "-b", "ws/unpushed");
        writeFileSync(join(repo, "a.txt"), "wip\n");
        git("commit", "-q", "-am", "wip");
        featSha = git("rev-parse", "HEAD");
      },
      args: () => [featSha],
      ciScript: (dir) => `#!/bin/sh\necho "$1 $2" >> "${join(dir, "ci.log")}"\necho "CI NOT GREEN at $(printf '%.7s' "$1"): pipeline none"\nexit 2\n`,
    });
    expect(r.code).toBe(6);
    expect(r.ciLog).toBe(`${featSha} 0\n`);
    expect(r.safeSeen).toBe("");
    expect(r.stderr).not.toContain("resolving 'main'");
    expect(r.notes).toContain(`\`${featSha.slice(0, 7)}\` is not on origin/main`);
  });

  test("card restart-when-idle-default-main: unpushed commit on main fails fast with wait=0 probe (not the full CI wait)", async () => {
    let unpushedSha = "";
    const r = await runRealRepo({
      setup: (repo, git) => {
        writeFileSync(join(repo, "a.txt"), "base\n");
        git("add", "a.txt");
        git("commit", "-q", "-m", "base");
        git("update-ref", "refs/remotes/origin/main", git("rev-parse", "HEAD"));
        writeFileSync(join(repo, "a.txt"), "local-only\n");
        git("commit", "-q", "-am", "local-only");
        unpushedSha = git("rev-parse", "HEAD");
      },
      ciScript: (dir) => `#!/bin/sh\necho "$1 $2" >> "${join(dir, "ci.log")}"\necho "CI NOT GREEN at $(printf '%.7s' "$1"): pipeline none"\nexit 2\n`,
    });
    expect(r.code).toBe(6);
    expect(r.ciLog).toBe(`${unpushedSha} 0\n`);
    expect(r.safeSeen).toBe("");
    expect(r.notes).toContain(`\`${unpushedSha.slice(0, 7)}\` is not on origin/main (never pushed to GitLab, so no pipeline ran): push main`);
  });

  test("card restart-when-idle-default-main: unpushed non-main HEAD when main is also unpushed fails fast on HEAD without waiting", async () => {
    let featSha = "";
    const r = await runRealRepo({
      setup: (repo, git) => {
        writeFileSync(join(repo, "a.txt"), "base\n");
        git("add", "a.txt");
        git("commit", "-q", "-m", "base");
        git("update-ref", "refs/remotes/origin/main", git("rev-parse", "HEAD"));
        writeFileSync(join(repo, "a.txt"), "unpushed-main\n");
        git("commit", "-q", "-am", "unpushed-main");
        git("checkout", "-q", "-b", "ws/both-unpushed");
        writeFileSync(join(repo, "a.txt"), "unpushed-feat\n");
        git("commit", "-q", "-am", "unpushed-feat");
        featSha = git("rev-parse", "HEAD");
      },
      ciScript: (dir) => `#!/bin/sh\necho "$1 $2" >> "${join(dir, "ci.log")}"\necho "CI NOT GREEN at $(printf '%.7s' "$1"): pipeline none"\nexit 2\n`,
    });
    expect(r.code).toBe(6);
    expect(r.ciLog).toBe(`${featSha} 0\n`);
    expect(r.safeSeen).toBe("");
    expect(r.stderr).not.toContain("resolving 'main'");
  });

  test("card restart-when-idle-default-main: stale local origin/main with active GitLab pipeline falls through from wait=0 probe to full CI_WAIT", async () => {
    let pushedElsewhereSha = "";
    const r = await runRealRepo({
      setup: (repo, git) => {
        writeFileSync(join(repo, "a.txt"), "base\n");
        git("add", "a.txt");
        git("commit", "-q", "-m", "base");
        git("update-ref", "refs/remotes/origin/main", git("rev-parse", "HEAD"));
        writeFileSync(join(repo, "a.txt"), "pushed-elsewhere\n");
        git("commit", "-q", "-am", "pushed-elsewhere");
        pushedElsewhereSha = git("rev-parse", "HEAD");
      },
      ciScript: (dir) => `#!/bin/sh
echo "$1 $2" >> "${join(dir, "ci.log")}"
if [ "$2" = "0" ]; then
  echo "CI NOT GREEN at $(printf '%.7s' "$1"): pipeline running"
  exit 2
fi
echo "CI GREEN at $(printf '%.7s' "$1")"
exit 0
`,
    });
    expect(r.code).toBe(0);
    expect(r.ciLog).toBe(`${pushedElsewhereSha} 0\n${pushedElsewhereSha} 7200\n`);
    expect(r.safeSeen).toBe(pushedElsewhereSha);
  });

  test("card restart-when-idle-default-main: non-main checkout re-gates when pushed main advances during CI failure", async () => {
    let mainV1 = "";
    let mainV2 = "";
    const r = await runRealRepo({
      setup: (repo, git) => {
        writeFileSync(join(repo, "a.txt"), "v1\n");
        git("add", "a.txt");
        git("commit", "-q", "-m", "v1");
        mainV1 = git("rev-parse", "HEAD");
        writeFileSync(join(repo, "a.txt"), "v2\n");
        git("commit", "-q", "-am", "v2");
        mainV2 = git("rev-parse", "HEAD");
        git("update-ref", "refs/heads/main", mainV1);
        git("update-ref", "refs/remotes/origin/main", mainV2);
        git("checkout", "-q", "-b", "ws/unpushed", mainV1);
        writeFileSync(join(repo, "a.txt"), "wip\n");
        git("commit", "-q", "-am", "wip");
      },
      ciScript: (dir, repo) => `#!/bin/sh
echo "$1 $2" >> "${join(dir, "ci.log")}"
if [ ! -e "${join(dir, "moved")}" ]; then
  touch "${join(dir, "moved")}"
  git -C "${repo}" update-ref refs/heads/main refs/remotes/origin/main
  echo "CI FAILED at $(printf '%.7s' "$1"): pipeline failed"
  exit 1
fi
echo "CI GREEN at $(printf '%.7s' "$1")"
exit 0
`,
    });
    expect(r.code).toBe(0);
    expect(r.ciLog).toBe(`${mainV1} 7200\n${mainV2} 7200\n`);
    expect(r.safeSeen).toBe(mainV2);
  });

  test("card restart-when-idle-default-main: detached HEAD with no origin/main resolves HEAD and waits full CI_WAIT", async () => {
    let detachedSha = "";
    const r = await runRealRepo({
      setup: (repo, git) => {
        writeFileSync(join(repo, "a.txt"), "ci\n");
        git("add", "a.txt");
        git("commit", "-q", "-m", "ci");
        detachedSha = git("rev-parse", "HEAD");
        git("checkout", "-q", "--detach", detachedSha);
      },
    });
    expect(r.code).toBe(0);
    expect(r.ciLog).toBe(`${detachedSha} 7200\n`);
    expect(r.safeSeen).toBe(detachedSha);
    expect(r.stderr).toBe("");
  });
});

/** scripts/ci-green.sh against a fake GitLab pipelines API. */
describe("ci-green.sh", () => {
  const SCRIPT = resolve(import.meta.dir, "../../scripts/ci-green.sh");
  async function ci(statuses: string[][], wait = 0) {
    const dir = mkdtempSync(join(tmpdir(), "cig-"));
    writeFileSync(join(dir, "tok"), "t0k\n");
    let n = 0;
    const seen: string[] = [];
    const srv = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        const u = new URL(req.url);
        seen.push(`${u.searchParams.get("sha")} ${req.headers.get("private-token")}`);
        const list = statuses[Math.min(n++, statuses.length - 1)]!;
        // "status" or "status@source" (default source push), newest first.
        return Response.json(list.map((s, i) => {
          const [status, source = "push"] = s.split("@");
          return source ? { id: 100 - i, status, source } : { id: 100 - i, status }; // "status@" = no source field
        }));
      },
    });
    const p = Bun.spawn(["bash", SCRIPT, "abcdef1234", String(wait)], {
      env: { ...process.env, OMP_GITLAB_API: `http://127.0.0.1:${srv.port}`, OMP_GITLAB_TOKEN_FILE: join(dir, "tok"), OMP_CI_SLEEP: "true", OMP_CI_POLL: "10" },
      stdout: "pipe",
    });
    const code = await p.exited;
    const out = await new Response(p.stdout).text();
    srv.stop(true);
    return { code, out, seen };
  }
  test("success for the exact SHA = 0; token sent as header, never printed", async () => {
    const r = await ci([["success"]]);
    expect(r.code).toBe(0);
    expect(r.seen[0]).toBe("abcdef1234 t0k");
    expect(r.out).not.toContain("t0k");
  });
  test("no pipeline = 2; failed = 1; a retried success after a failure = 0", async () => {
    expect((await ci([[]])).code).toBe(2);
    expect((await ci([["failed"]])).code).toBe(1);
    expect((await ci([["failed", "success"]])).code).toBe(0);
  });
  test("pending is awaited up to the limit", async () => {
    expect((await ci([["running"], ["running"], ["success"]], 60)).code).toBe(0);
    const r = await ci([["pending"]], 30);
    expect(r.code).toBe(2);
    expect(r.seen.length).toBe(4);
  });
  test("card ci-one-test-run-per-mr: only an MR pipeline ends the wait after 5 min; a branch pipeline that comes later counts", async () => {
    const mr = ["success@merge_request_event"];
    const only = await ci([mr], 3600);
    expect(only.code).toBe(2);
    expect(only.seen.length).toBe(31); // 300 s / 10 s, plus the first read
    expect((await ci([mr, mr, ["pending", ...mr], ["success", ...mr]], 3600)).code).toBe(0);
    // One read without an answer starts the 5 min again: 2 reads, 1 bad read, 31 reads.
    expect((await ci([mr, mr, ["success@merge_request_event", "none"], mr], 3600)).seen.length).toBe(34);
    // No pipeline at all: the full wait, as before. 600 s is past the 5 min above; each read starts a few processes,
    // so 3600 s (361 reads) took over 20 s on a busy rig and failed pipelines 3804 and 3807.
    expect((await ci([[]], 600)).seen.length).toBe(61);
  });
  test("card safo-review-sha-ci-mr: MR-only pipelines (review line check) never decide the SHA", async () => {
    // The tests failed; a newer MR pipeline passed: still failed (no false green for the restart gate).
    expect((await ci([["success@merge_request_event", "failed"]])).code).toBe(1);
    // The MR pipeline failed (no review line yet) while the tests still run: wait, not failed.
    const running = await ci([["failed@merge_request_event", "running"]]);
    expect(running.code).toBe(2);
    expect(running.out).toContain("pipeline running");
    // Only an MR pipeline exists: none.
    expect((await ci([["success@merge_request_event"]])).out).toContain("pipeline none (only an MR pipeline)");
    // A branch success next to a failed MR pipeline: green, as before.
    expect((await ci([["failed@merge_request_event", "success"]])).code).toBe(0);
    // Other sources (web, api, schedule) still count.
    expect((await ci([["success@web"]])).code).toBe(0);
    // An API answer without a source field counts, as before.
    expect((await ci([["failed@merge_request_event", "success@"]])).code).toBe(0);
    // 25 newer MR pipelines do not push the branch success out of the page (per_page=100).
    const many = [...Array(25).fill("failed@merge_request_event"), "success"];
    const r = await ci([many]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("CI GREEN");
  });
});
