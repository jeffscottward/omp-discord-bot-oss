// Card autogrind-dup-of-bot-run: queue.json says which tracker cards a bot run works on, and kit/bin/mc_botruns.py reads
// it, so mc-spawn, mc-autogrind, mc-autoclear and mc-stallheal count the run as the live job of its cards.
import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PaneJobQueue, type QueuedItem } from "../../src/jobs/jobqueue.ts";
import { inputCards } from "../../src/main/turn-meta.ts";
import { loadQueueState, queueFile, saveQueueState, SavedQueue, takeMovedRun, TurnCards, type SavedJob } from "../../src/board/queuestate.ts";

const KIT = join(import.meta.dir, "..", "..", "kit", "bin");
const rec = (id: number, over: Partial<SavedJob> = {}): SavedJob => ({
  id, channelId: "100", messageId: `20${id}`, authorId: "1", text: "answer", enqueuedAt: 1_000, runId: `aaaaaaaaaaa${id}`, cards: [`card-${id}`], pane: `wC:p${id}`, ...over,
});

/** The active runs as the Python trackers read them. */
function activeRuns(dir: string, now: number): { id: string; channel: string; pane: string; started: number; since: number; cards: string[] }[] {
  const code = "import json,sys; sys.path.insert(0, sys.argv[1]); import mc_botruns; print(json.dumps([{**{k: v for k, v in r.items() if k != 'ids'}, 'cards': sorted(r['cards'])} for r in mc_botruns.active(int(sys.argv[3]), sys.argv[2])]))";
  const p = Bun.spawnSync(["python3", "-c", code, KIT, queueFile(dir), String(now)]);
  expect(p.stderr.toString()).toBe("");
  return JSON.parse(p.stdout.toString());
}

/** The run that holds the card, as mc-spawn asks it (null: none). */
function runOf(dir: string, now: number, card: string, spawned: object[]): string | null {
  const code = "import json,sys; sys.path.insert(0, sys.argv[1]); import mc_botruns as m; r = m.run_of(sys.argv[4], {'s': 'running'}, m.active(int(sys.argv[3]), sys.argv[2]), json.loads(sys.argv[5])); print(json.dumps(r and r['id']))";
  const p = Bun.spawnSync(["python3", "-c", code, KIT, queueFile(dir), String(now), card, JSON.stringify(spawned)]);
  expect(p.stderr.toString()).toBe("");
  return JSON.parse(p.stdout.toString());
}

test("the trackers see a running job with its cards, pane and start time, and no waiting or finished job", () => {
  const dir = mkdtempSync(join(tmpdir(), "bot-run-cards-"));
  const saved = new SavedQueue([]);
  saved.add(rec(1));
  saved.add(rec(2));
  saveQueueState(dir, saved.state(3, [{ id: 1, state: "running" }, { id: 2, state: "queued" }], 5_000));
  // A later save keeps the first start time.
  saveQueueState(dir, saved.state(3, [{ id: 1, state: "running" }, { id: 2, state: "queued" }], 9_000));
  expect(activeRuns(dir, 10_000)).toEqual([{ id: "aaaaaaaaaaa1", channel: "100", pane: "wC:p1", started: 5_000, since: 5_000, cards: ["card-1"] }]);
  saved.settle(1);
  saveQueueState(dir, saved.state(3, [{ id: 2, state: "queued" }], 9_500));
  expect(activeRuns(dir, 10_000)).toEqual([]);
});

test("a job that a bot restart cut off keeps its cards, also while it waits to run again", () => {
  const dir = mkdtempSync(join(tmpdir(), "bot-run-cards-"));
  const before = new SavedQueue([]);
  before.add(rec(1, { since: 4_000 }));
  saveQueueState(dir, before.state(2, [{ id: 1, state: "running" }], 5_000));
  const old = loadQueueState(dir).jobs[0]!;
  expect(old).toMatchObject({ cards: ["card-1"], running: true });
  const after = new SavedQueue([old]);
  after.restored(old);
  after.add(rec(2, { ...new TurnCards().begin("201", { turn: old, sameTurn: true }), restarts: 1, enqueuedAt: 6_000 }));
  saveQueueState(dir, after.state(3, [{ id: 2, state: "queued" }], 6_000));
  expect(activeRuns(dir, 7_000)).toMatchObject([{ id: "aaaaaaaaaaa2", started: 6_000, since: 4_000, cards: ["card-1"] }]);
});

test("a failed run keeps its cards until its automatic retry starts; a restart does not restore it", () => {
  const dir = mkdtempSync(join(tmpdir(), "bot-run-cards-"));
  const saved = new SavedQueue([]);
  const save = (live: { id: number; state: "running" | "queued" }[], now: number) => saveQueueState(dir, saved.state(9, live, now));
  saved.add(rec(1));
  save([{ id: 1, state: "running" }], 5_000);
  expect(saved.retryAt(1, 60_000)).toBe(true);
  expect(saved.settle(1)).toBe(false); // onDone's last step finds nothing to forget
  save([], 6_000);
  expect(activeRuns(dir, 50_000).map((r) => r.cards)).toEqual([["card-1"]]);
  expect(loadQueueState(dir).jobs).toEqual([]);
  expect(activeRuns(dir, 60_000 + 6 * 60_000)).toEqual([]); // the retry did not come
  saved.add(rec(2, { messageId: "201", cards: ["card-1"], enqueuedAt: 60_500 }), 1); // the retry runs the same message
  saved.add(rec(3, { enqueuedAt: 60_600 })); // another message
  save([{ id: 2, state: "queued" }, { id: 3, state: "queued" }], 60_500); // it waits behind another job
  expect(activeRuns(dir, 60_600).map((r) => r.id)).toEqual(["aaaaaaaaaaa2"]);
  expect(loadQueueState(dir).jobs[0]).toMatchObject({ messageId: "201", retry: true }); // also across a restart
  save([{ id: 2, state: "running" }], 61_000);
  expect(activeRuns(dir, 62_000).map((r) => r.id)).toEqual(["aaaaaaaaaaa2"]);
  expect(saved.retryAt(99, 1)).toBe(false);
  expect(saved.retryAt(2, 70_000)).toBe(true);
  expect(saved.state(9, [], 70_000 + 6 * 60_000)).toEqual({ nextId: 9, jobs: [] });
});

test("TurnCards: a run that goes on with a turn keeps its cards and time; old messages drop out", () => {
  const t = new TurnCards(2);
  expect(t.add("m1", { cards: ["a", undefined, "", "a"], runIds: ["r1"] }, 100)).toEqual({ cards: ["a"], since: 100, runIds: ["r1"] });
  expect(t.begin("m1", { sameTurn: true, cards: ["b"] }, 200)).toEqual({ cards: ["a", "b"], since: 100, runIds: ["r1"] });
  expect(t.latest("m1")).toEqual({ cards: ["a", "b"], since: 100, runIds: ["r1"] });
  expect(t.begin("m1", {}, 300)).toEqual({ cards: ["a", "b"], since: 300, runIds: [] }); // a new turn, e.g. ↩️ Reverse: a start that the first turn asked for must wait for this run
  expect(t.begin("m0", {}, 300)).toEqual({ cards: [], since: 300, runIds: [] }); // an unknown message
  t.add("m2", { cards: ["c"] }, 400);
  t.add("m3", { cards: ["d"] }, 500);
  expect(t.latest("m1")).toBeUndefined();
  expect(t.begin("m1", { sameTurn: true }, 600)).toEqual({ cards: [], since: 600, runIds: [] });
});

test("▶️ Resume goes on with the stopped turn: a job that its first run started stays the card's job", () => {
  const dir = mkdtempSync(join(tmpdir(), "bot-run-cards-"));
  const t = new TurnCards();
  const first = t.extend("201", t.begin("201", { cards: ["card-1"] }, 1_000), { runIds: ["r1"] }, 1_000);
  const spawned = [{ card: "card-1", pane: "wC:p9", tsMs: 2_000 }]; // the first run's mc-spawn, then ❌ Stop
  const run = (turn: { cards: string[]; since: number; runIds: string[] }) => {
    const saved = new SavedQueue([]);
    saved.add(rec(2, { messageId: "201", runId: "r2", pane: undefined, enqueuedAt: 5_000, ...turn }));
    saveQueueState(dir, saved.state(3, [{ id: 2, state: "running" }], 5_000));
    return runOf(dir, 6_000, "card-1", spawned);
  };
  expect(run(t.begin("201", { turn: first }, 5_000))).toBeNull();
  expect(run(t.begin("201", {}, 5_000))).toBe("r2"); // 🔙 Undo or ↩️ Reverse on the same message is a new turn
});

test("↩️ Reverse in a retry cool-down leaves the retry record; the retry then goes on with its own turn", () => {
  const dir = mkdtempSync(join(tmpdir(), "bot-run-cards-"));
  const t = new TurnCards();
  const saved = new SavedQueue([]);
  const save = (live: { id: number; state: "running" | "queued" }[], now: number) => saveQueueState(dir, saved.state(9, live, now));
  const first = t.begin("201", { cards: ["card-1"] }, 1_000);
  saved.add(rec(1, { ...first }));
  save([{ id: 1, state: "running" }], 1_000);
  saved.retryAt(1, 60_000);
  saved.add(rec(2, { messageId: "201", enqueuedAt: 10_000, ...t.begin("201", { cards: ["card-1"] }, 10_000) })); // Reverse
  expect(saved.get(2)!.retry).toBeUndefined(); // it is no retry
  save([{ id: 2, state: "running" }], 10_000);
  expect(activeRuns(dir, 11_000).map((r) => [r.id, r.since])).toEqual([["aaaaaaaaaaa2", 10_000], ["aaaaaaaaaaa1", 1_000]]);
  saved.retryAt(2, 90_000); // Reverse fails too: both retries still come
  save([], 12_000);
  expect(activeRuns(dir, 13_000).map((r) => r.id)).toEqual(["aaaaaaaaaaa1", "aaaaaaaaaaa2"]);
  saved.add(rec(3, { messageId: "201", enqueuedAt: 60_000, ...t.begin("201", { turn: first, sameTurn: true }, 60_000) }), 1);
  save([{ id: 3, state: "queued" }], 60_000);
  expect(activeRuns(dir, 61_000).map((r) => [r.id, r.since])).toEqual([["aaaaaaaaaaa3", 1_000], ["aaaaaaaaaaa2", 10_000]]);
});

test("a restart keeps two turns on one message apart", () => {
  const dir = mkdtempSync(join(tmpdir(), "bot-run-cards-"));
  const before = new SavedQueue([]);
  before.add(rec(1, { messageId: "201", cards: ["card-1"], since: 1_000, runIds: ["r1"] }));
  before.add(rec(2, { messageId: "201", cards: ["card-1", "card-2"], since: 3_000, runIds: ["r2"] }));
  saveQueueState(dir, before.state(3, [{ id: 1, state: "running" }, { id: 2, state: "queued" }], 4_000));
  const t = new TurnCards();
  expect(loadQueueState(dir).jobs.map((j) => t.begin("201", { turn: j, sameTurn: true }, 9_000))).toEqual([
    { cards: ["card-1"], since: 1_000, runIds: ["r1"] },
    { cards: ["card-1", "card-2"], since: 3_000, runIds: ["r2"] },
  ]);
});

test("a message that waits for a busy job pane keeps its turn across a bot restart, until it runs normally", async () => {
  const file = join(mkdtempSync(join(tmpdir(), "bot-run-cards-")), "job-queue.json");
  const runs: QueuedItem[] = [];
  const paneQueue = () => new PaneJobQueue({
    file,
    herdr: async () => ({ code: 1, out: "", err: "agent_not_found" }),
    readTail: () => null,
    fileSize: () => 0,
    jobLive: async () => false,
    editNote: async () => {},
    latestAfter: async () => null,
    runNormally: async (it) => void runs.push(it),
  });
  const turn = new TurnCards().begin("201", { cards: ["card-1"] }, 1_000);
  paneQueue().add("wC:p1", { messageId: "201", channelId: "100", noteId: null, url: "https://d/201", text: "answer", turn, retryOf: 1 });
  await paneQueue().tick(); // the job ended
  expect(runs.map((r) => r.turn)).toEqual([{ cards: ["card-1"], since: 1_000, runIds: [] }]);
  // When it was a retry, its run ends the record of the failed job: no stale record holds the card after it.
  const saved = new SavedQueue([]);
  saved.add(rec(1));
  saved.retryAt(1, 60_000);
  saved.add(rec(2, { messageId: "201", ...runs[0]!.turn }), runs[0]!.retryOf);
  expect(saved.state(3, [{ id: 2, state: "running" }], 50_000)).toMatchObject({ jobs: [{ id: 2, retry: true, cards: ["card-1"] }] });
  saved.settle(2);
  expect(saved.state(3, [], 51_000)).toEqual({ nextId: 3, jobs: [] });
});

test("↩️ Wrong stack takes the turn along, and the job cannot start again in the old stack", () => {
  const turn = { cards: ["card-1"], since: 1_000, runIds: ["r1"] };
  const saved = new SavedQueue([]);
  const maps = () => ({ stopped: new Map([["1", { turn }]]), retries: new Map([["2", { turn, retryOf: 2 }]]), saved });
  let d = maps();
  expect(takeMovedRun(1, d).run).toEqual({ turn }); // ❌ Stop, then the move
  expect(d.stopped.size).toBe(0);
  d = maps();
  expect(takeMovedRun(2, d)).toEqual({ run: { turn, retryOf: 2 }, failed: { turn, retryOf: 2 } }); // in the retry cool-down: the timer finds nothing to run
  expect([d.stopped.size, d.retries.size]).toEqual([1, 0]);
  saved.add(rec(3, { ...turn, retry: true, restarts: 1 })); // it still waits
  expect(takeMovedRun(3, d).run).toMatchObject({ turn, retry: true, restarts: 1 });
  expect(takeMovedRun(4, d).run).toEqual({}); // finished: a new turn
  expect(takeMovedRun(undefined, d).run).toEqual({}); // a follow-up to an existing job
  // The moved run ends the retry record of the failed job.
  saved.add(rec(5));
  saved.retryAt(5, 60_000);
  saved.add(rec(6, { messageId: "301" }), 5);
  expect(saved.state(7, [{ id: 6, state: "running" }], 50_000).retries).toBeUndefined();
});

test("a run that fails while the bot stops does not change the state saved at the stop", () => {
  const saved = new SavedQueue([]);
  saved.add(rec(1));
  saved.retryAt(1, 60_000);
  saved.add(rec(2));
  const now = Date.now();
  saved.add(rec(3));
  saved.retryAt(3, now + 60_000);
  const frozen = saved.freeze(9, [{ id: 2, state: "running" }]);
  saved.retryAt(2, now + 90_000);
  expect(frozen.retries!.map((r) => r.id)).toEqual([3]);
  expect(frozen.jobs.map((j) => j.id)).toEqual([2]);
});

test("inputCards: all cards that the input of a turn names", () => {
  expect(inputCards({ cards: ["a"], askCardId: "b", askCardIds: ["b", "c"] })).toEqual(["a", "b", "b", "c"]);
  expect(new TurnCards().begin("m", { cards: inputCards(undefined) }, 1).cards).toEqual([]);
});

test("main.ts saves the run's id, cards and pane, and every path to a second message or run hands the turn on", async () => {
  const src = await Bun.file(join(import.meta.dir, "..", "..", "src", "main.ts")).text();
  const count = (s: string) => src.split(s).length - 1;
  expect(count("runId: mcRun, ...turn, pane: jobPane, retry: asOwner?.replaces?.retry ?? asOwner?.retry }, asOwner?.retryOf)")).toBe(1); // savedJobs.add
  expect(count("turnCards.begin(msg.id, { turn: asOwner?.turn ?? asOwner?.replaces, sameTurn: asOwner?.restored, cards: inputCards(asOwner) })")).toBe(1);
  expect(count("cards: setCards(")).toBe(3); // answer turn, auto-decided turn, late taps
  expect(count("cards: card ? [card] : []")).toBe(1); // ↩️ Reverse
  expect(count("cards: [...setCards(c), ...cancelCardIds], noMarkQueued: true")).toBe(1); // 🚫 Cancel note
  expect(count("text: d.text, turn: d.job.turn")).toBe(1); // ▶️ Resume
  expect(count("...(waiting ? { turn: waiting, retryOf: asOwner?.retryOf } : {})")).toBe(1); // waits for a busy job pane
  expect(count("live: true, turn: it.turn, retryOf: it.retryOf")).toBe(1); // that pane ended
  expect(count("restored: true, turn: job.turn, retryOf: job.retryOf")).toBe(2); // automatic retry, 🔁 Force retry
  expect(count("restored: true, turn, retryOf: id")).toBe(1); // time-limit continue
  expect(count("turnCards.add(copy.id, { cards: await markQueued(")).toBe(1); // copy to a stack
  expect(count("turnCards.add(copy.id, { cards: [...answered, job.id] })")).toBe(1); // copy to a job
  expect(count("turnCards.add(canonical.copy.id, { cards: [...answered, ...inputCards(asOwner)] })")).toBe(1); // its copy in the stack thread
  expect(count("live: true, ...moved.run, cards: turnCards.latest(oldCopyId)?.cards")).toBe(1); // moved to another stack
  expect(src.indexOf("const moved = takeMovedRun(jobId, ")).toBeLessThan(src.indexOf("!cancelQueued(jobId) && ")); // read before it is forgotten
  expect(count("if (savedJobs.retryAt(id, ")).toBe(2); // automatic retry, time-limit continue
});
