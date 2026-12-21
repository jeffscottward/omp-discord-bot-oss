import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Card agent-coordination-protocol (owner 2026-11-04): claims, the live board and the coordinator.
// fm runs against a scratch tracker; no Herdr on PATH, so pane liveness is not checked here.
const KIT = join(import.meta.dir, "..", "..", "kit", "bin");
const FM = join(KIT, "fm");
const COORD = join(KIT, "fm-coord");
let dir = "";
let env: Record<string, string> = {};

function items(list: object[]) {
  writeFileSync(join(dir, "items.json"), JSON.stringify({ updated: "", items: list }));
}
const coord = () => JSON.parse(readFileSync(join(dir, "coord.json"), "utf8"));
function fm(...args: string[]) {
  const r = Bun.spawnSync(["python3", "-B", FM, ...args], { env });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
}
function fmCoord(...args: string[]) {
  const r = Bun.spawnSync(["python3", "-B", COORD, ...args], { env });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
}
const MIN = 60_000;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "fm-coord-"));
  mkdirSync(join(dir, "home"));
  env = {
    PATH: "/usr/bin:/bin",
    HOME: join(dir, "home"),
    OMP_KIT_ENV: "/nonexistent",
    FM_DIR: dir,
    REPORTS_WEB_DIR: dir,
    FM_ITEMS: join(dir, "items.json"),
    FM_RUNNING: join(dir, "running.json"),
    FM_SPAWN_STATE: join(dir, "spawn"),
    FM_SPAWN_PATH: "/nonexistent",
    FM_COORD_AGENTS: join(dir, "agents.json"),
    FM_COORD_BOT_CONFIG: join(dir, "bot-config.json"),
    FM_COORD_STATE: join(dir, "coord-state"),
    FM_COORD_ROUTER: join(dir, "router.json"),
    FM_COORD_PAUSE: join(dir, "pause-all.json"),
    FM_COORD_MAINT: join(dir, "paused.json"),
    FM_COORD_POST_URL: "http://127.0.0.1:9/post",
    FM_COORD_HERDR: join(dir, "no-herdr"),
    HERDR_PANE_ID: "",
  };
  writeFileSync(join(dir, "agents.json"), JSON.stringify([{ paneId: "wT:p1", channelId: "1450000001224736768", machine: "rig" }]));
  writeFileSync(join(dir, "bot-config.json"), JSON.stringify({ guildId: "999", dashboardUrl: "https://dash.test/reports/firstmate/" }));
  items([
    { id: "a", t: "Job A", s: "running", job: "wT:p1", stack: "vertex" },
    { id: "b", t: "Job B", s: "running", job: "wT:p2", stack: "vertex" },
    { id: "c", t: "Other", s: "partial", stack: "firstmate" },
  ]);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

test("two jobs claim the same PR: the second is refused with the holder card, pane and channel", () => {
  expect(fm("claim", "a", "pr:vertex#12", "--pane", "wT:p1").code).toBe(0);
  const r = fm("claim", "b", "PR:Vertex#12", "--pane", "wT:p2");
  expect(r.code).toBe(4);
  expect(r.err).toContain("held by card a");
  expect(r.err).toContain("pane wT:p1");
  expect(r.err).toContain("https://discord.com/channels/999/1450000001224736768");
  expect(coord().claims.map((c: { card: string }) => c.card)).toEqual(["a"]);
  expect(coord().waits[0]).toMatchObject({ card: "b", resource: "pr:vertex#12", holder: "a" });
});

test("file globs: an overlap is refused, a disjoint area is granted; same card renews", () => {
  expect(fm("claim", "a", "file:vertex:src/api/**").code).toBe(0);
  expect(fm("claim", "b", "file:vertex:src/api/routes.ts").code).toBe(4);
  expect(fm("claim", "b", "file:vertex:src/web/*").code).toBe(0);
  expect(fm("claim", "b", "file:other:src/api/x.ts").code).toBe(0);
  expect(fm("claim", "a", "file:vertex:src/api/**").code).toBe(0);
  expect(coord().claims.filter((c: { card: string }) => c.card === "a").length).toBe(1);
});

test("a bad resource is refused before anything is written", () => {
  const r = fm("claim", "a", "repo-x");
  expect(r.code).not.toBe(0);
  expect(r.err).toContain("bad resource");
});

test("receipt and fm stop release the card's claims", () => {
  fm("claim", "a", "pr:vertex#12");
  fm("claim", "b", "branch:vertex:ws/b");
  expect(fm("receipt", "a", "failed", "test").out).toContain("1 claim(s) released");
  expect(fm("claim", "b", "pr:vertex#12").code).toBe(0);
  expect(fm("stop", "b", "test").out).toContain("2 claim(s) released");
  expect(coord().claims).toEqual([]);
});

test("a claim expires 30 min after the last beat; a beat or pane activity renews it", () => {
  fm("claim", "a", "deploy:vertex-prod");
  const d = coord();
  d.claims[0].ts = d.claims[0].renewed = Date.now() - 31 * MIN;
  writeFileSync(join(dir, "coord.json"), JSON.stringify(d));
  // pane activity in running.json (fresh, jobsOk) keeps it live
  writeFileSync(join(dir, "running.json"), JSON.stringify({ generated: new Date().toISOString(), jobsOk: true,
    jobs: [{ id: "wT:p1", items: ["a"], active: new Date(Date.now() - 2 * MIN).toISOString() }] }));
  expect(fm("claim", "b", "deploy:vertex-prod").code).toBe(4);
  writeFileSync(join(dir, "running.json"), "{}");
  const r = fm("claim", "b", "deploy:vertex-prod");
  expect(r.code).toBe(0);
  expect(r.err).toContain("expired claim dropped: deploy:vertex-prod of card a");
});

test("board shows every running job with stack, status line, status age and claim age", () => {
  fm("claim", "a", "pr:vertex#12");
  fm("status", "a", "reviewing PR 12");
  fm("beat", "b", "building the web part");
  const rows = JSON.parse(fm("board", "--json").out);
  expect(rows.map((r: { card: string }) => r.card)).toEqual(["a", "b"]);
  expect(rows[0]).toMatchObject({ stack: "vertex", status: "reviewing PR 12", statusAge: 0, claims: [{ resource: "pr:vertex#12", age: 0 }] });
  expect(rows[1]).toMatchObject({ status: "building the web part", claims: [] });
  expect(fm("board", "--stack", "firstmate", "--json").out.trim()).toBe("[]");
  expect(fm("board").out).toContain("vertex | a | 0m | reviewing PR 12 | pr:vertex#12 (0m)");
});

test("blockedBy sanity (card fm-blockedby-sanity): self and circular links are refused", () => {
  expect(fm("field", "a", "blockedBy", "a").code).toBe(2);
  expect(fm("field", "a", "blockedBy", "b").code).toBe(0);
  const r = fm("field", "b", "blockedBy", "a");
  expect(r.code).toBe(2);
  expect(r.err).toContain("cycle");
});

test("coordinator: a planted overlap gives ONE deduped line per incident and a split/merge proposal", () => {
  // two running jobs of the vertex stack in the same checkout (no worktree) + a wait on a held resource
  writeFileSync(join(dir, "running.json"), JSON.stringify({ generated: new Date().toISOString(), jobsOk: true, jobs: [
    { id: "wT:p1", status: "working", items: ["a"], cwd: "/srv/vertex", active: new Date().toISOString() },
    { id: "wT:p2", status: "working", items: ["b"], cwd: "/srv/vertex", active: new Date().toISOString() },
  ] }));
  writeFileSync(join(dir, "router.json"), JSON.stringify({ threads: { vertex: "777" } }));
  fm("claim", "a", "pr:vertex#12");
  fm("claim", "b", "pr:vertex#12");
  const first = fmCoord("--dry-run", "--json");
  expect(first.code).toBe(0);
  const out = JSON.parse(first.out);
  const v = out.stacks.vertex;
  expect(v.incidents.map((i: { kind: string }) => i.kind).sort()).toEqual(["overlap", "wait"]);
  expect(v.posts.length).toBe(1); // one line per stack per run, in the stack thread
  expect(v.posts[0].channel).toBe("777");
  expect(v.posts[0].text).toContain("a");
  expect(v.posts[0].text).toContain("🤝 **Coordinator · vertex**");
  expect(v.posts[0].text).toContain("- 💬 **Job:** <#1450000001224736768>");
  expect(v.posts[0].text).toContain("⚓ [a ↗](<https://dash.test/reports/firstmate/?item=a>)");
  expect(v.posts[0].text).not.toContain("⚓ item:");
  expect(v.proposals.a).toContain("same checkout");
  // a second run with the same incidents posts nothing new (ledger dedupe); dry-run does not save, so run for real
  // with a dead post URL: the post fails, so it is tried again next run (never lost)
  const real1 = JSON.parse(fmCoord("--json").out).stacks.vertex;
  expect(real1.posts.length).toBe(1);
  expect(real1.posted).toBe(false);
  const ledger = JSON.parse(readFileSync(join(dir, "coord-state", "ledger.json"), "utf8"));
  ledger.incidents = Object.fromEntries(Object.entries(ledger.incidents).map(([k, v]) => [k, { ...(v as object), posted: Date.now() }]));
  writeFileSync(join(dir, "coord-state", "ledger.json"), JSON.stringify(ledger));
  const real2 = JSON.parse(fmCoord("--json").out).stacks.vertex;
  expect(real2.posts.length).toBe(0);
  // the proposal is on the card
  const card = JSON.parse(readFileSync(join(dir, "items.json"), "utf8")).items.find((i: { id: string }) => i.id === "a");
  expect(card.coord).toContain("same checkout");
});

test("coordinator: pause-all stops every action; no stack thread means no post", () => {
  writeFileSync(join(dir, "running.json"), JSON.stringify({ generated: new Date().toISOString(), jobsOk: true, jobs: [
    { id: "wT:p1", status: "working", items: ["a"], cwd: "/srv/vertex" }, { id: "wT:p2", status: "working", items: ["b"], cwd: "/srv/vertex" }] }));
  writeFileSync(join(dir, "pause-all.json"), JSON.stringify({ kind: "all", reason: "owner" }));
  const r = JSON.parse(fmCoord("--dry-run", "--json").out);
  expect(r.skipped).toContain("paused");
  rmSync(join(dir, "pause-all.json"));
  const s = JSON.parse(fmCoord("--dry-run", "--json").out).stacks.vertex;
  expect(s.incidents.length).toBe(1);
  expect(s.posts[0].channel).toBe("");
});

test("coordinator: several cards on ONE pane, or an idle second pane, are no overlap", () => {
  writeFileSync(join(dir, "running.json"), JSON.stringify({ generated: new Date().toISOString(), jobsOk: true, jobs: [
    { id: "wT:p1", status: "working", items: ["a", "b"], cwd: "/srv/vertex" },
    { id: "wT:p3", status: "idle", items: ["b"], cwd: "/srv/vertex" }] }));
  const s = JSON.parse(fmCoord("--dry-run", "--json").out).stacks.vertex;
  expect(s.incidents).toEqual([]);
});

test("a pause keeps the card's claims for the resume; a claim made for a card binds to the card's job pane", () => {
  env.HERDR_PANE_ID = "wT:p9"; // FIRSTMATE's pane, not the job's
  fm("claim", "a", "pr:vertex#12");
  expect(coord().claims[0].pane).toBe("wT:p1");
  expect(fm("set", "a", "paused", "owner pause").out).not.toContain("released");
  expect(coord().claims.length).toBe(1);
  items([{ id: "m", t: "Multi", s: "running", job: "wT:p1,wT:p5", stack: "vertex" }, { id: "a", t: "Job A", s: "running", job: "wT:p1", stack: "vertex" }]);
  env.HERDR_PANE_ID = "wT:p5"; // the job runs in its second listed pane
  fm("claim", "m", "service:x.service");
  expect(coord().claims.find((c: { card: string }) => c.card === "m").pane).toBe("wT:p5");
});

test("coordinator --stack S leaves other stacks' incidents open in the ledger", () => {
  writeFileSync(join(dir, "running.json"), JSON.stringify({ generated: new Date().toISOString(), jobsOk: true, jobs: [] }));
  fm("claim", "a", "pr:vertex#12");
  fm("claim", "b", "pr:vertex#12"); // a vertex wait incident
  fmCoord("--json");
  fmCoord("--stack", "firstmate", "--json");
  const led = JSON.parse(readFileSync(join(dir, "coord-state", "ledger.json"), "utf8")).incidents;
  const k = Object.keys(led).find((x) => x.startsWith("wait:b:"))!;
  expect(led[k].resolved).toBeUndefined();
});

// Card agenttrail-file-claims: the bot's filewrites.json (files each job wrote) are auto claims.
function writes(cards: Record<string, Record<string, number>>, pane: Record<string, string> = {}) {
  const now = Date.now();
  writeFileSync(join(dir, "filewrites.json"), JSON.stringify({ updated: now, cards: Object.fromEntries(Object.entries(cards).map(([c, fs]) => [c, {
    pane: pane[c] ?? "", ts: now, files: Object.fromEntries(Object.entries(fs).map(([r, ago]) => [r, { path: "/x/" + r, first: now - ago, ts: now - ago, n: 2 }])),
  }])) }));
}
function workers() {
  // separate worktrees: no same-checkout overlap, only the file collision
  writeFileSync(join(dir, "running.json"), JSON.stringify({ generated: new Date().toISOString(), jobsOk: true, jobs: [
    { id: "wT:p1", status: "working", items: ["a"], cwd: "/srv/vertex-wt-a", active: new Date().toISOString() },
    { id: "wT:p2", status: "working", items: ["b"], cwd: "/srv/vertex-wt-b", active: new Date().toISOString() },
  ] }));
  writeFileSync(join(dir, "router.json"), JSON.stringify({ threads: { vertex: "777" } }));
}

test("auto claims: a path two running jobs wrote is on the board and gives ONE collision incident per card pair", () => {
  workers();
  writes({ a: { "file:vertex:src/x.py": 0, "file:vertex:src/y.py": MIN }, b: { "file:vertex:src/x.py": 2 * MIN, "file:vertex:docs/z.md": 0 },
    c: { "file:vertex:src/x.py": 40 * MIN } }); // c: no write, beat or pane activity for 30 min = expired, no collision
  const rows = JSON.parse(fm("board", "--json").out);
  const a = rows.find((r: { card: string }) => r.card === "a");
  expect(a.claims).toEqual([]);
  expect(a.wrote.map((w: { resource: string }) => w.resource)).toEqual(["file:vertex:src/x.py", "file:vertex:src/y.py"]);
  expect(a.collisions).toEqual([{ resource: "file:vertex:src/x.py", card: "b", auto: true }]);
  expect(fm("board").out).toContain("| wrote 2: vertex:src/x.py, vertex:src/y.py | ⚠️ file:vertex:src/x.py also written by b");
  expect(fm("claims", "file:vertex:src/*").out).toContain("file:vertex:src/y.py | a | pane - | 1m | auto: wrote 2x");
  const v = JSON.parse(fmCoord("--dry-run", "--json").out).stacks.vertex;
  const col = v.incidents.filter((i: { kind: string }) => i.kind === "collision");
  expect(col).toEqual([{ key: "collision:a,b", kind: "collision", cards: ["a", "b"], text: "`a` and `b` both edit vertex:src/x.py" }]);
  expect(v.proposals).toEqual({ a: "🤝 file collision with b: vertex:src/x.py", b: "🤝 file collision with a: vertex:src/x.py" });
  expect(v.posts[0].text).toContain("both edit vertex:src/x.py");
  fmCoord("--json"); // a real run (post fails on the dead URL) saves coord.json: auto claims never go in it
  expect(coord().claims).toEqual([]);
});

test("auto claims: two stacks' jobs editing one repo path collide, under one shared incident key", () => {
  workers();
  items([
    { id: "a", t: "Job A", s: "running", job: "wT:p1", stack: "vertex" },
    { id: "c", t: "Other", s: "running", job: "wT:p3", stack: "firstmate" },
  ]);
  writes({ a: { "file:bot:src/main.ts": 0 }, c: { "file:bot:src/main.ts": MIN } });
  const s = JSON.parse(fmCoord("--dry-run", "--json").out).stacks;
  for (const st of ["firstmate", "vertex"]) expect(s[st].incidents.map((i: { key: string }) => i.key)).toContain("collision:a,c");
  expect(s.firstmate.proposals).toEqual({ a: "🤝 file collision with c: bot:src/main.ts", c: "🤝 file collision with a: bot:src/main.ts" });
});

test("auto claims: a manual glob over another job's written file warns, never refuses; a receipt ends auto claims", () => {
  workers();
  writes({ a: { "file:vertex:src/x.py": 0 } });
  const r = fm("claim", "b", "file:vertex:src/**");
  expect(r.code).toBe(0);
  expect(r.err).toContain("warning: card a already wrote 1 file(s) here: vertex:src/x.py; agree who edits what");
  const v = JSON.parse(fmCoord("--dry-run", "--json").out).stacks.vertex;
  expect(v.incidents.find((i: { kind: string }) => i.kind === "collision").text).toBe("`a` and `b` both edit vertex:src/x.py");
  expect(JSON.parse(fm("board", "--json").out).find((x: { card: string }) => x.card === "b").collisions)
    .toEqual([{ resource: "file:vertex:src/x.py", card: "a", auto: true }]);
  fm("receipt", "a", "failed", "test");
  expect(JSON.parse(fm("board", "--json").out).find((x: { card: string }) => x.card === "b").collisions).toEqual([]);
  // written again after the receipt (the card was resumed): live again
  writes({ a: { "file:vertex:src/x.py": -1000 } });
  expect(fm("claims", "file:vertex:src/x.py").out).toContain("| a |");
});

test("auto claims: plain fm claims shows one line per card; one pane's cards never collide with each other", () => {
  workers();
  writes({ a: { "file:vertex:src/x.py": 0, "file:vertex:src/y.py": 0 }, b: { "file:vertex:src/x.py": 0 } }, { a: "wT:p1", b: "wT:p1" });
  fm("claim", "a", "pr:vertex#12");
  const out = fm("claims").out;
  expect(out).toContain("pr:vertex#12 | a |");
  expect(out).toContain("a: wrote 2 file(s) (auto claims; list them with fm claims --auto)");
  expect(out).not.toContain("file:vertex:src/y.py");
  expect(fm("claims", "--auto").out).toContain("file:vertex:src/y.py | a | pane wT:p1");
  // a and b wrote under one pane (one job): no collision on the board or in the coordinator
  expect(JSON.parse(fm("board", "--json").out).flatMap((x: { collisions: unknown[] }) => x.collisions)).toEqual([]);
  // ... and two cards on one running.json job are one job too, whatever pane the writes name
  writes({ a: { "file:vertex:src/x.py": 0 }, b: { "file:vertex:src/x.py": 0 } });
  writeFileSync(join(dir, "running.json"), JSON.stringify({ generated: new Date().toISOString(), jobsOk: true, jobs: [
    { id: "wT:p1", status: "working", items: ["a", "b"], cwd: "/srv/vertex-wt-a", active: new Date().toISOString() }] }));
  const v = JSON.parse(fmCoord("--dry-run", "--json").out).stacks.vertex;
  expect(v.incidents.filter((i: { kind: string }) => i.kind === "collision")).toEqual([]);
  expect(JSON.parse(fm("board", "--json").out).flatMap((x: { collisions: unknown[] }) => x.collisions)).toEqual([]);
  expect(fm("claim", "b", "file:vertex:src/**").err).not.toContain("already wrote"); // a sibling card of one job
  // --json lists auto claims too (marked "auto": true), with or without --auto
  expect(JSON.parse(fm("claims", "--json").out).filter((c: { auto?: boolean }) => c.auto).length).toBe(2);
});
