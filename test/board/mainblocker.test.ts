import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { blockerHead, DrainCheck, parseDrainDry, RunStatus, blockerLines, findBlockers, mainBlockers, readCaps, readCiWaits, readSpawnQueue, receiptCi, receiptRuns, writeBlockersFile, type Blocker, type CiWait } from "../../src/board/mainblocker.ts";
import { renderMasterPages, type McCard, type Receipt, type Row } from "../../src/board/masterqueue.ts";

const DASH = "https://dash.example/reports/chief/";
const NOW = 1_800_000_000_000;
const MIN = 60_000;
const RUN = "https://github.com/o/vertex-research/actions/runs/41900402833";

describe("main blocker", () => {
  test("one CI run blocking 5 cards renders the 🚧 line with count, oldest wait and run link", () => {
    const cards: McCard[] = [
      { id: "a", t: "Job A", s: "running", job: "wB:p1", cts: NOW - 30 * MIN },
      { id: "b", t: "Job B", s: "partial", cts: NOW - 5 * MIN },
      { id: "c", t: "Job C", s: "partial", blockedBy: "a", cts: NOW - 10 * MIN },
      { id: "d", t: "Job D", s: "planned", blockedBy: ["c"], cts: NOW - 10 * MIN },
      { id: "e", t: "Job E", s: "partial", blockedBy: "Job B", cts: NOW - 10 * MIN }, // by title
      { id: "x", t: "Done", s: "done", blockedBy: "a" }, // finished cards are not held up
      { id: "y", t: "Backlog", s: "backlog", blockedBy: "a" },
    ];
    const receipts = new Map<string, Receipt>([["b", { card: "b", result: "blocked", tsMs: NOW - 40 * MIN, summary: `waiting on CI: PR #12, run ${RUN}, 4 jobs queued ahead since 01:00Z` }]]);
    const ci: CiWait[] = [{ card: "a", repo: "o/vertex-research", ref: "41900402833", status: "queued", created: NOW - (6 * 60 + 12) * MIN, url: RUN }];
    const all = findBlockers({ cards, receipts, now: NOW, dash: DASH, ci, runInfo: (k) => (k === "gh:o/vertex-research:41900402833" ? { status: "queued" } : undefined) });
    // The same receipt with a finished (or not yet checked) run is no CI wait: b leaves the CI blocker.
    for (const info of [{ status: "completed" }, undefined]) {
      const again = findBlockers({ cards, receipts, now: NOW, dash: DASH, ci, runInfo: () => info });
      expect(again.find((b) => b.kind === "ci")?.heldIds).not.toContain("b");
    }
    const shown = mainBlockers(all, NOW);
    expect(shown[0]).toMatchObject({ kind: "ci", held: 5, link: RUN, since: NOW - (6 * 60 + 12) * MIN });
    expect(new Set(shown[0]!.heldIds)).toEqual(new Set(["a", "b", "c", "d", "e"]));
    // a and b are CI waiters: no separate card blocker for them.
    expect(all.some((b) => b.key === "card:a" || b.key === "card:b")).toBe(false);
    expect(blockerHead(1)).toBe("🚧 **Blockers** (1)");
    expect(blockerLines(shown, NOW, { cards: [], dash: DASH })[0]).toStartWith(`${require("../../src/board/masterqueue.ts").GEAR_TOKEN} CI run vertex-research #4… · 6h 12m\n\u2003\u2003↳ ⛓️ [Blocks 5](<`);
  });

  test("stack queue and card roots; up to 2 more as small lines; the slot holders on CI are named", () => {
    const cards: McCard[] = [
      { id: "s1", t: "Slot 1", s: "running", stack: "vertex", job: "wB:p1" },
      { id: "s2", t: "Slot 2, receipt waits on CI", s: "partial", stack: "vertex" },
      { id: "q1", t: "Queued 1", s: "planned", stack: "vertex", cts: NOW },
      { id: "q2", t: "Queued 2", s: "planned", stack: "vertex", cts: NOW },
      { id: "q3", t: "Queued 3", s: "planned", stack: "vertex", cts: NOW },
      { id: "q4", t: "Queued 4", s: "done", stack: "vertex" }, // left the queue: ignored
      { id: "root", t: "Shell [x](y) @everyone", s: "running", job: "wB:p9", src: "https://discord.com/channels/1/2/3" },
      { id: "w1", t: "W1", s: "partial", blockedBy: "root", cts: NOW - 90 * MIN },
      { id: "solo", t: "Solo", s: "partial", blockedBy: "root2", cts: NOW - 5 * MIN },
      { id: "root2", t: "Root 2", s: "partial", cts: NOW },
    ];
    const spawnQueue = [
      { id: "e1", card: "q1", stack: "vertex", tsMs: NOW - 7 * 60 * MIN },
      { id: "e2", card: "q2", stack: "vertex", tsMs: NOW - 60 * MIN },
      { id: "e3", card: "q3", stack: "vertex", tsMs: NOW - 2 * MIN },
      { id: "e4", card: "q4", stack: "vertex", tsMs: NOW - 9 * 60 * MIN },
    ];
    const ci: CiWait[] = [{ card: "s1", repo: "o/r", ref: "1", status: "in_progress", created: NOW - 10 * MIN }, { card: "s2", repo: "o/r", ref: "1", status: "in_progress", created: NOW - 10 * MIN }];
    const drain = { paused: false, tabCapped: [], maxTabs: 30, willStart: [], claimWait: [] };
    const all = findBlockers({ cards, receipts: new Map(), now: NOW, dash: DASH, ci, spawnQueue, caps: { vertex: 3 }, drain });
    const shown = mainBlockers(all, NOW);
    expect(shown.map((b) => b.key)).toEqual(["cap:vertex", "card:root"]);
    // Without mc-spawn's verdict the line claims no reason.
    expect(findBlockers({ cards, receipts: new Map(), now: NOW, dash: DASH, ci, spawnQueue, caps: { vertex: 3 } })[0]!.name).toBe("vertex spawn queue"); // ci:o/r (2 jobs, 10 min) and card:root2 (5 min) do not qualify
    const [main, also] = blockerLines(shown, NOW, { cards, dash: DASH });
    expect(main).toStartWith(`⏳ vertex stack full, max 3 j… · 7h 0m\n\u2003\u2003↳ ⛓️ [Blocks 3](<`);
    // Titles lose markdown (same title cleaning as board rows; the board posts with mentions disabled); small subtext line.
    expect(also).toStartWith(`${require("../../src/board/masterqueue.ts").GEAR_TOKEN} [Shell`);
    expect(also).not.toContain("-#");
    expect(also).not.toContain("](y)");
    expect(also).toContain(`](<${DASH}?item=root>) · 1h 30m`); // title always opens the card page
  });

  test("nothing qualifies: no line; the board top stays as before", () => {
    const cards: McCard[] = [{ id: "r", t: "R", s: "running", job: "wB:p1" }, { id: "w", t: "W", s: "partial", blockedBy: "r", cts: NOW - 5 * MIN }];
    const shown = mainBlockers(findBlockers({ cards, receipts: new Map(), now: NOW, dash: DASH }), NOW);
    expect(shown).toEqual([]);
    expect(blockerLines(shown, NOW, { cards: [], dash: DASH })).toEqual([]);
  });

  test("bot job queue counts queued owner jobs", () => {
    const jobs = [1, 2, 3].map((id) => ({ id, title: `j${id}`, channelId: "c", state: "queued" as const, since: NOW - id * MIN }));
    const all = findBlockers({ cards: [], receipts: new Map(), now: NOW, dash: DASH, jobs: [...jobs, { id: 9, title: "r", channelId: "c", state: "running", since: NOW }] });
    expect(mainBlockers(all, NOW)[0]).toMatchObject({ key: "bot:queue", name: "Bot job queue (1 running)", held: 3 });
  });

  test("Master queue omits the retired 🚧 Blockers section even when top lines are passed (card remove-main-blocker-sort-by-blocked-count)", () => {
    const rows: Row[] = [
      { key: "job:1", title: "t", where: "w", state: "running", at: NOW },
      { key: "needs:x", title: "Answer me", where: "", state: "needs", at: NOW, steps: ["do it"], link: "https://discord.com/channels/1/2/3" },
    ];
    const top = ["🚧 **1.** X · ⛔ 3 jobs · ⏱️ 1h 0m", "🚧 **2.** Y · ⛔ 1 job · ⏱️ 2h 0m"];
    const page = renderMasterPages(rows, NOW, DASH, 1900, "⚙️", "⏸️ notice", top).join("\n");
    const ls = page.split("\n");
    const at = (p: string) => ls.findIndex((l) => l.startsWith(p));
    expect(at("⏸️ notice")).toBe(4);
    expect(page).not.toContain("🚧 **Blockers**");
    expect(page).not.toContain("🚧 **1.** X");
    expect(at("✍️ **Needs you** (1)")).toBeGreaterThan(ls.findIndex((l) => l.includes("⚙️ **Running**")));
  });

  test("an empty board omits the retired 🚧 Blockers section even when top lines are passed", () => {
    const top = ["🚧 **1.** X · ⛔ 3 jobs · ⏱️ 1h 0m", "🚧 **2.** Y · ⛔ 1 job · ⏱️ 2h 0m"];
    const page = renderMasterPages([], NOW, DASH, 1900, "⚙️", "⏸️ notice", top).join("\n");
    expect(page).not.toContain("**Blockers**");
    expect(page).toContain("⏸️ notice");
    expect(page).toContain("✅ No jobs queued");
  });

  test("receiptCi parses run, PR or nothing", () => {
    expect(receiptCi("c", `waiting on CI: run ${RUN}`, 5)).toMatchObject({ repo: "o/vertex-research", ref: "41900402833", url: RUN });
    expect(receiptCi("c", "CI queued: https://github.com/o/r/pull/7", 5)).toBeNull(); // a PR alone: no run to check
    expect(receiptCi("c", "waiting on pipeline https://gitlab.rig/me/bot/-/pipelines/203", 5)).toMatchObject({ repo: "me/bot", ref: "203" });
    expect(receiptCi("c", "blocked on the owner", 5)).toBeNull();
    expect(receiptCi("c", "specific circumstances", 5)).toBeNull();
    // A passing mention is no wait; a wait without a run/PR URL gives no CI blocker (nothing to name or link).
    expect(receiptCi("c", "JEV judge live (7ff7868, CI 500 green). Apply waits for 24 h dry run: https://github.com/o/r/pull/3", 5)).toBeNull();
    expect(receiptCi("c", "Waits for PR #212 in the vertex CI train (runner queue).", 5)).toBeNull();
  });

  test("each held card counts for one blocker only: CI first, then the stack queue", () => {
    const cards: McCard[] = [
      { id: "ci1", t: "On CI", s: "partial", cts: NOW },
      { id: "q1", t: "Queued, waits for ci1", s: "planned", blockedBy: "ci1", cts: NOW },
      { id: "q2", t: "Queued", s: "planned", cts: NOW },
    ];
    const ci: CiWait[] = [{ card: "ci1", repo: "o/r", ref: "9", status: "queued", created: NOW - 2 * MIN, url: "u" }];
    const spawnQueue = [{ card: "q1", stack: "vertex", tsMs: NOW - 3 * MIN }, { card: "q2", stack: "vertex", tsMs: NOW - MIN }];
    const all = findBlockers({ cards, receipts: new Map(), now: NOW, dash: DASH, ci, spawnQueue, caps: { vertex: 3 }, drain: { paused: false, tabCapped: [], maxTabs: 30, willStart: [], claimWait: [] } });
    const by = Object.fromEntries(all.map((b) => [b.key, b]));
    expect(by["ci:o/r"]).toMatchObject({ held: 2 });
    expect(by["cap:vertex"]).toMatchObject({ held: 1, heldIds: ["q2"] });
    expect(all.reduce((n, b) => n + b.held, 0)).toBe(3);
  });

  test("file readers: overseer (fresh only) + ci cache, spawn queue, caps; dashboard file", () => {
    const dir = mkdtempSync(join(tmpdir(), "mb-"));
    const ov = join(dir, "overseer.json");
    const cache = join(dir, "ci-cache.json");
    writeFileSync(ov, JSON.stringify({ generated: NOW - MIN, cards: [{ card: "a", ci: { "o/r:55": "queued" } }, { card: "b", ci: {} }] }));
    writeFileSync(cache, JSON.stringify({ "gh:o/r:55": { status: "queued", created: NOW - 9 * MIN, url: "u" } }));
    expect(readCiWaits(ov, cache, NOW)).toEqual([{ card: "a", repo: "o/r", ref: "55", status: "queued", created: NOW - 9 * MIN, url: "u" }]);
    expect(readCiWaits(ov, cache, NOW + 60 * MIN)).toEqual([]); // stale overseer
    expect(readCiWaits(join(dir, "none"), cache, NOW)).toEqual([]);
    const q = join(dir, "queued.jsonl");
    writeFileSync(q, `${JSON.stringify({ id: "1", card: "a", stack: "vertex", tsMs: 1 })}\nnot json\n\n`);
    expect(readSpawnQueue(q)).toEqual([{ id: "1", card: "a", stack: "vertex", tsMs: 1 }]);
    expect(readSpawnQueue(join(dir, "none"))).toEqual([]);
    const caps = join(dir, "caps.json");
    writeFileSync(caps, JSON.stringify({ kb: 2, vertex: null }));
    expect(readCaps(caps)).toEqual({ kb: 2 });
    expect(readCaps(join(dir, "none"))).toEqual({ vertex: 3 });
    const out = join(dir, "mainblocker.json");
    writeBlockersFile(out, [{ key: "ci:o/r", kind: "ci", name: "CI run r #55 (queued)", link: "u", held: 3, heldIds: ["a"], since: NOW - MIN }], NOW);
    const d = JSON.parse(readFileSync(out, "utf8"));
    expect(d).toMatchObject({ generated: NOW, blockers: [{ name: "CI run r #55 (queued)", held: 3, since: NOW - MIN, link: "u", linkLabel: "CI run" }] });
    expect(d.blockers[0].heldIds).toBeUndefined();
  });

  test("RunStatus: looks up once, finished runs are final, active runs recheck after 3 min, failures back off", async () => {
    let t = NOW;
    const calls: string[] = [];
    const answers: Record<string, string | null> = { "1": "queued", "2": "completed", "3": null };
    const rs = new RunStatus(async (_k, _r, id) => (calls.push(id), answers[id] ? { status: answers[id]! } : null), () => t);
    const w = (ref: string): CiWait => ({ card: ref, kind: "gh", repo: "o/r", ref, status: "unknown" });
    expect(await rs.update([w("1"), w("2"), w("3"), w("1")])).toBe(2); // 3 failed: no status change
    expect(calls).toEqual(["1", "2", "3"]);
    expect(rs.get("gh:o/r:1")?.status).toBe("queued");
    expect(await rs.update([w("1"), w("2"), w("3")])).toBe(0);
    expect(calls.length).toBe(3); // nothing stale yet
    t += 3 * MIN;
    answers["1"] = "completed";
    expect(await rs.update([w("1"), w("2"), w("3")])).toBe(1);
    expect(calls.slice(3)).toEqual(["1", "3"]); // 2 is final
    // Lookups now fail: the last "queued" is not refreshed; after RUN_STALE_MS it counts as unknown.
    const fail = new RunStatus(async () => null, () => t);
    const ok = new RunStatus(async () => ({ status: "queued" }), () => t);
    await ok.update([w("7")]);
    expect(ok.get("gh:o/r:7")?.status).toBe("queued");
    let failing = false;
    const flaky = new RunStatus(async () => (failing ? null : { status: "queued" }), () => t);
    await flaky.update([w("8")]);
    failing = true;
    t += 3 * MIN;
    await flaky.update([w("8")]);
    expect(flaky.get("gh:o/r:8")?.status).toBe("queued"); // 3 min old: still trusted
    t += 8 * MIN;
    await flaky.update([w("8")]);
    expect(flaky.get("gh:o/r:8")).toBeUndefined(); // 11 min without a successful check
    expect(await fail.update([w("9")])).toBe(0);
    expect(fail.get("gh:o/r:9")).toBeUndefined();
  });

  test("mc-spawn verdict: an entry that waits for a Discord bot run names that run, not a claim (card autogrind-dup-of-bot-run)", () => {
    const src = readFileSync(join(import.meta.dir, "../../scripts/mc_spawn_queue.py"), "utf8");
    const printed = /print\(f"(mc-spawn --drain-queue: \{r\.get\('label'\)\} waits: Discord bot run [^"]+)"\)/.exec(src)?.[1];
    expect(printed).toBeDefined();
    const drain = parseDrainDry(printed!.replace("{r.get('label')}", "🧪 job").replace("{run['id'] or '?'}", "abc123def456"));
    expect(drain).toEqual({ paused: false, tabCapped: [], maxTabs: 30, willStart: [], claimWait: [], runWait: ["🧪 job"] });
  });

  test("mc-spawn verdict: an entry whose own mc-spawn still sets the card is no 'stack full' blocker (card orphan-pr-omp-discord-bot-366)", () => {
    // The line is the one drain_queue prints: a changed text there must fail here, not show a false reason on the board.
    const src = readFileSync(join(import.meta.dir, "../../scripts/mc_spawn_queue.py"), "utf8");
    const printed = /print\(f"(mc-spawn --drain-queue: \{r\.get\('label'\)\} stays queued: [^"]+)"\)/.exec(src)?.[1];
    expect(printed).toBeDefined();
    const drain = parseDrainDry(printed!.replace("{r.get('label')}", "🧪 job waits: (x)"));
    expect(drain).toEqual({ paused: false, tabCapped: [], maxTabs: 30, willStart: ["🧪 job waits: (x)"], claimWait: [] });
    const cards: McCard[] = [{ id: "h", t: "Held", s: "planned", stack: "kb" }];
    const q = (label: string) => [{ id: "r1", card: "h", stack: "kb", label, tsMs: NOW - 2 * 60 * MIN }];
    const find = (label: string) => findBlockers({ cards, receipts: new Map(), now: NOW, dash: "", spawnQueue: q(label), caps: { kb: 2 }, drain });
    expect(find("🧪 job waits: (x)")).toEqual([]);
    expect(find("other job").map((b) => b.name)).toEqual(["kb stack full, max 2 jobs"]); // control: a real full stack still shows
  });

  test("mc-spawn verdict: tab cap names the blocker and absorbs the mc-tabcap-<ws> card; jobs it would start wait for nothing", () => {
    const out = [
      "DRY CI wait vertex-agent-viewer: PR #222 pending (13 of 16 checks not finished)",
      "mc-spawn --drain-queue: workspace wB is over 30 tabs; its queued jobs wait",
      "mc-spawn --drain-queue: 🔒 claimed job waits: branch:r:x held by card y",
      "DRY would start queued 🧪 go now (x) (stack kb, card go)",
    ].join("\n");
    const v = parseDrainDry(out);
    expect(v).toEqual({ paused: false, tabCapped: ["wB"], maxTabs: 30, willStart: ["🧪 go now (x)"], claimWait: ["🔒 claimed job"] });
    expect(parseDrainDry("mc-spawn --drain-queue: agent work is paused (x); queue kept").paused).toBe(true);
    const cards: McCard[] = [
      { id: "q1", t: "Q1", s: "planned", stack: "vertex" },
      { id: "q2", t: "Q2", s: "planned", stack: "vertex" },
      { id: "go", t: "Go", s: "planned", stack: "kb" },
      { id: "cl", t: "Claimed", s: "planned", stack: "kb" },
      { id: "mc-tabcap-wB", t: "wB Herdr tab cap", s: "partial", src: "https://discord.com/channels/1/2/9" },
      { id: "dep", t: "Dep", s: "partial", blockedBy: "mc-tabcap-wB", cts: NOW - 30 * MIN },
    ];
    const spawnQueue = [
      { card: "q1", stack: "vertex", label: "Q1", workspace: "wB", tsMs: NOW - 4 * 60 * MIN },
      { card: "q2", stack: "vertex", label: "Q2", tsMs: NOW - 60 * MIN }, // no workspace: the one capped workspace
      { card: "go", stack: "kb", label: "🧪 go now (x)", workspace: "wB", tsMs: NOW - 9 * 60 * MIN },
      { card: "cl", stack: "kb", label: "🔒 claimed job", workspace: "wB", tsMs: NOW - 2 * MIN },
    ];
    const all = findBlockers({ cards, receipts: new Map(), now: NOW, dash: DASH, spawnQueue, caps: { vertex: 3 }, drain: v });
    expect(all[0]).toMatchObject({ key: "cap:tabs:wB", name: "Herdr workspace wB over 30 tabs (mc-spawn starts no queued job)", held: 3, link: `${DASH}?item=mc-tabcap-wB`, linkLabel: "Card", since: NOW - 4 * 60 * MIN });
    expect(new Set(all[0]!.heldIds)).toEqual(new Set(["q1", "q2", "dep"]));
    expect(all.some((b) => b.key === "card:mc-tabcap-wB" || b.heldIds.includes("go"))).toBe(false);
    expect(all.find((b) => b.key === "cap:claims")?.heldIds).toEqual(["cl"]);
  });

  test("DrainCheck: runs at most every 5 min, keeps the last verdict on failure, drops it after 15 min", async () => {
    let t = NOW;
    let calls = 0;
    let out: string | null = "mc-spawn --drain-queue: workspace wB is over 30 tabs; its queued jobs wait";
    const dc = new DrainCheck(async () => (calls++, out), () => t);
    expect(await dc.update()).toBe(true);
    expect(dc.get()?.tabCapped).toEqual(["wB"]);
    expect(await dc.update()).toBe(false);
    expect(calls).toBe(1);
    t += 5 * MIN;
    out = null;
    expect(await dc.update()).toBe(false);
    expect(dc.get()?.tabCapped).toEqual(["wB"]);
    t += 11 * MIN;
    expect(dc.get()).toBeUndefined();
  });

  // Card mainblocker-backlog (owner 2026-11-05): sec-pw-macdev was parked in backlog, yet the parent's blockedBy kept it
  // as "card:sec-pw-macdev (backlog)" in mainblocker.json. A backlog card that is not a gate holds nothing.
  test("a parked backlog card is never a Main blocker; a backlog gate card still is", () => {
    const cards: McCard[] = [
      { id: "sec-pw-macdev", t: "Check mac-dev (macOS) for Playwright Chromium", s: "backlog", job: "macdev-reach-watch.timer" },
      { id: "sec-playwright-chromium", t: "SECURITY: Playwright", s: "partial", blockedBy: ["sec-pw-macdev"], cts: NOW - 5 * 60 * MIN },
      { id: "w2", t: "W2", s: "planned", blockedBy: "Check mac-dev (macOS) for Playwright Chromium", cts: NOW - 5 * 60 * MIN }, // by title
      { id: "w3", t: "W3", s: "partial", blockedBy: "w2", cts: NOW - 5 * 60 * MIN },
      { id: "vertex-ui-pause", t: "Gate: Vertex UI work paused by owner", s: "backlog", src: "https://discord.com/channels/1/2/3" },
      { id: "ui1", t: "UI 1", s: "partial", blockedBy: "vertex-ui-pause", cts: NOW - 5 * 60 * MIN },
      { id: "ui2", t: "UI 2", s: "partial", blockedBy: "vertex-ui-pause", cts: NOW - 5 * 60 * MIN },
      { id: "ui3", t: "UI 3", s: "partial", blockedBy: "vertex-ui-pause", cts: NOW - 5 * 60 * MIN },
      { id: "flagged", t: "Field gate", s: "backlog", gate: true } as McCard,
      { id: "fw", t: "FW", s: "partial", blockedBy: "flagged", cts: NOW - 5 * 60 * MIN },
    ];
    const all = findBlockers({ cards, receipts: new Map(), now: NOW, dash: DASH });
    expect(all.some((b) => b.key === "card:sec-pw-macdev")).toBe(false);
    // Nothing holds the parent or w2 any more (w2 itself may still hold w3: it is an open planned card).
    expect(all.some((b) => b.heldIds.some((x) => ["sec-playwright-chromium", "w2"].includes(x)))).toBe(false);
    expect(all.find((b) => b.key === "card:vertex-ui-pause")).toMatchObject({ held: 3 });
    expect(all.find((b) => b.key === "card:flagged")).toMatchObject({ held: 1 });
    const dir = mkdtempSync(join(tmpdir(), "mb-park-"));
    const file = join(dir, "mainblocker.json");
    writeBlockersFile(file, mainBlockers(all, NOW), NOW);
    const keys = (JSON.parse(readFileSync(file, "utf8")).blockers as { key: string }[]).map((b) => b.key);
    expect(keys).toContain("card:vertex-ui-pause");
    expect(keys).not.toContain("card:sec-pw-macdev");
  });
});

describe("Running-style blocker rows (card mq-blockers-rows)", () => {
  const { blockerRow } = require("../../src/board/mainblocker.ts");
  const { rowLine, GEAR_TOKEN } = require("../../src/board/masterqueue.ts");
  const SRC = "https://discord.com/channels/1/2/3";
  const cards: McCard[] = [
    { id: "root", t: "A very long blocking job title that is cut", s: "running", src: SRC },
    { id: "w1", t: "Waiter one", s: "blocked", src: "https://discord.com/channels/1/4/5" },
    { id: "w2", t: "Waiter two", s: "blocked" },
    { id: "w3", t: "Waiter three", s: "blocked" },
    { id: "w4", t: "Waiter four", s: "blocked" },
  ];
  const b = (held: string[], extra: object = {}) => ({ key: "card:root", kind: "card", name: "x (running)", link: SRC, held: held.length, heldIds: held, since: NOW - 3 * 60 * MIN, ...extra });
  const LIST = (ids: string) => `${DASH}blocks.html?ids=${ids}&by=${encodeURIComponent(cards[0]!.t!)}`;
  test("one blocked card, live blocker: gear, job link, no word running, title cut to fit the phone line", () => {
    const out = blockerRow(b(["w1"]), NOW, { cards, dash: DASH });
    expect(out).toBe(`${GEAR_TOKEN} [A very long blockin…](<${DASH}?item=root>) · 3h 0m · [Chat](<${SRC}>)\n\u2003\u2003↳ ⛓️ [Blocks 1](<${LIST("w1")}>)`);
    expect(out).not.toMatch(/running/i);
  });
  test("several blocked cards: no comma list, one blocks-N link to the full list (card mq-blockers-compact)", () => {
    const out = blockerRow(b(["w1", "w2", "w3", "w4"]), NOW, { cards, dash: DASH });
    expect(out).toContain(`⛓️ [Blocks 4](<${LIST("w1,w2,w3,w4")}>)`);
    expect(out).not.toContain("Waiter");
    expect(out).not.toContain(", ");
  });
  test("not-live blocker uses its state emoji", () => {
    const c2 = cards.map((c) => (c.id === "root" ? { ...c, s: "waiting", action: "Approve", q: "https://discord.com/channels/1/2/3" } : c));
    expect(blockerRow(b(["w1"]), NOW, { cards: c2, dash: DASH }).startsWith("✍️ ")).toBe(true);
    // Card needsyou-catch-all-questions: an owner step without a button is on the owner too.
    const c2b = cards.map((c) => (c.id === "root" ? { ...c, s: "waiting", action: "Approve later" } : c));
    const later = blockerRow(b(["w1"]), NOW, { cards: c2b, dash: DASH });
    expect(later.startsWith("✍️ ")).toBe(true);
    const c3 = cards.map((c) => (c.id === "root" ? { ...c, s: "blocked" } : c));
    expect(blockerRow(b(["w1"]), NOW, { cards: c3, dash: DASH }).startsWith("⛔ ")).toBe(true);
    const c4 = cards.map((c) => (c.id === "root" ? { ...c, s: "partial" } : c));
    expect(blockerRow(b(["w1"]), NOW, { cards: c4, dash: DASH }).startsWith("💤 ")).toBe(true);
  });
});

test("blocker row links the blocking job's channel when it has one; board swaps the gear (card mq-blockers-rows)", () => {
  const { blockerRow } = require("../../src/board/mainblocker.ts");
  const { GEAR_TOKEN } = require("../../src/board/masterqueue.ts");
  const cards: McCard[] = [{ id: "root", t: "Root job", s: "running", job: "wB:p1", src: "https://discord.com/channels/1/2/3" }, { id: "w1", t: "W1", s: "blocked" }];
  const b = { key: "card:root", kind: "card", name: "Root job (running)", link: "https://discord.com/channels/1/2/3", held: 1, heldIds: ["w1"], since: NOW - 5 * MIN };
  const jobUrl = (c: McCard) => (c.job === "wB:p1" ? "https://discord.com/channels/9/77" : undefined);
  const line = blockerRow(b, NOW, { cards, dash: DASH, jobUrl });
  expect(line.startsWith(`${GEAR_TOKEN} [Root job](<${DASH}?item=root>) · 5m · [Chat](<https://discord.com/channels/9/77>)`)).toBe(true);
  expect(blockerRow(b, NOW, { cards, dash: DASH }).includes(" · [Chat](<https://discord.com/channels/1/2/3>)")).toBe(true);
});

describe("time-gated blocker icons and next trigger text (card mq-time-gated-blocker-icon)", () => {
  const { blockerRow } = require("../../src/board/mainblocker.ts");
  const MKT_NOW = Date.parse("2026-11-25T10:00:00-05:00"); // Wed 10:00 ET (market hours)
  const OFF_NOW = Date.parse("2026-11-25T17:00:00-05:00"); // Wed 17:00 ET (off-hours)
  const SAT_NOW = Date.parse("2026-11-28T11:00:00-05:00"); // Sat 11:00 ET (weekend)
  const mkBlocker = (now: number) => ({
    key: "card:root",
    kind: "card" as const,
    name: "Deploy vertex web",
    held: 1,
    heldIds: ["w1"],
    since: now - 2 * 60 * MIN,
  });

  test("risk: service-deploy during market hours renders ⏰ and next 16:00 ET", () => {
    const cards: McCard[] = [
      { id: "root", t: "Deploy vertex web", s: "planned", risk: "service-deploy" },
      { id: "w1", t: "Waiter one", s: "blocked" },
    ];
    const out = blockerRow(mkBlocker(MKT_NOW), MKT_NOW, { cards, dash: DASH });
    expect(out.startsWith("⏰ ")).toBe(true);
    expect(out).toContain(`](<${DASH}?item=root>) · 2h 0m · next 16:00 ET`);
  });

  test("risk: service-deploy during off-hours or weekend falls back to 💤", () => {
    const cards: McCard[] = [
      { id: "root", t: "Deploy vertex web", s: "planned", risk: "service-deploy" },
      { id: "w1", t: "Waiter one", s: "blocked" },
    ];
    const offOut = blockerRow(mkBlocker(OFF_NOW), OFF_NOW, { cards, dash: DASH });
    expect(offOut.startsWith("💤 ")).toBe(true);
    expect(offOut).not.toContain("next 16:00 ET");

    const satOut = blockerRow(mkBlocker(SAT_NOW), SAT_NOW, { cards, dash: DASH });
    expect(satOut.startsWith("💤 ")).toBe(true);
    expect(satOut).not.toContain("next 16:00 ET");
  });

  test("until future time today renders ⏰ and next HH:MM ET", () => {
    const cards: McCard[] = [
      { id: "root", t: "Run nightly check", s: "planned", until: "2026-11-25T18:30:00-05:00" },
      { id: "w1", t: "Waiter one", s: "blocked" },
    ];
    const out = blockerRow(mkBlocker(MKT_NOW), MKT_NOW, { cards, dash: DASH });
    expect(out.startsWith("⏰ ")).toBe(true);
    expect(out).toContain(`](<${DASH}?item=root>) · 2h 0m · next 18:30 ET`);
  });

  test("until future date renders 📅 and until MMM D", () => {
    const cards: McCard[] = [
      { id: "root", t: "Wait for release", s: "planned", until: "2026-11-28" },
      { id: "w1", t: "Waiter one", s: "blocked" },
    ];
    const out = blockerRow(mkBlocker(MKT_NOW), MKT_NOW, { cards, dash: DASH });
    expect(out.startsWith("📅 ")).toBe(true);
    expect(out).toContain(`](<${DASH}?item=root>) · 2h 0m · until Nov 28`);

    const cardsTs: McCard[] = [
      { id: "root", t: "Wait for release", s: "planned", until: "2026-11-28T14:00:00-05:00" },
      { id: "w1", t: "Waiter one", s: "blocked" },
    ];
    const outTs = blockerRow(mkBlocker(MKT_NOW), MKT_NOW, { cards: cardsTs, dash: DASH });
    expect(outTs.startsWith("📅 ")).toBe(true);
    expect(outTs).toContain(`](<${DASH}?item=root>) · 2h 0m · until Nov 28`);
  });

  test("normal idle blocker without time gate or with past until still renders 💤", () => {
    const cards: McCard[] = [
      { id: "root", t: "Normal idle card", s: "partial" },
      { id: "w1", t: "Waiter one", s: "blocked" },
    ];
    const out = blockerRow(mkBlocker(MKT_NOW), MKT_NOW, { cards, dash: DASH });
    expect(out.startsWith("💤 ")).toBe(true);
    expect(out).not.toContain("next ");
    expect(out).not.toContain("until ");

    const pastCards: McCard[] = [
      { id: "root", t: "Past until card", s: "planned", until: "2026-11-20" },
      { id: "w1", t: "Waiter one", s: "blocked" },
    ];
    const pastOut = blockerRow(mkBlocker(MKT_NOW), MKT_NOW, { cards: pastCards, dash: DASH });
    expect(pastOut.startsWith("💤 ")).toBe(true);
  });

  test("invalid until strings fall back to 💤 without malformed labels", () => {
    for (const bad of ["2026-13-45", "2026-02-30", "2026-12-00", "not-a-date"]) {
      const cards: McCard[] = [
        { id: "root", t: "Bad until card", s: "planned", until: bad },
        { id: "w1", t: "Waiter one", s: "blocked" },
      ];
      const out = blockerRow(mkBlocker(MKT_NOW), MKT_NOW, { cards, dash: DASH });
      expect(out.startsWith("💤 ")).toBe(true);
      expect(out).not.toContain(" · until ");
      expect(out).not.toContain(" · next ");
    }
  });

  test("non-idle states keep active icon and omit time-gate helper text", () => {
    const { GEAR_TOKEN } = require("../../src/board/masterqueue.ts");
    const cases: [string, string][] = [
      ["running", GEAR_TOKEN],
      ["waiting", "✍️"],
      ["blocked", "⛔"],
    ];
    for (const [state, icon] of cases) {
      const cards: McCard[] = [
        { id: "root", t: "Active card", s: state, risk: "service-deploy", until: "2026-11-28", ...(state === "waiting" ? { action: "Approve", q: "https://discord.com/channels/1/2/3" } : {}) },
        { id: "w1", t: "Waiter one", s: "blocked" },
      ];
      const out = blockerRow(mkBlocker(MKT_NOW), MKT_NOW, { cards, dash: DASH });
      expect(out.startsWith(`${icon} `)).toBe(true);
      expect(out).not.toContain("next 16:00 ET");
      expect(out).not.toContain("until Nov 28");
    }
  });

  test("service-deploy boundary minutes and summer EDT", () => {
    const cards: McCard[] = [
      { id: "root", t: "Deploy vertex web", s: "planned", risk: "service-deploy" },
      { id: "w1", t: "Waiter one", s: "blocked" },
    ];
    const at0359 = Date.parse("2026-11-25T03:59:00-05:00");
    const at0400 = Date.parse("2026-11-25T04:00:00-05:00");
    const at1559 = Date.parse("2026-11-25T15:59:00-05:00");
    const at1600 = Date.parse("2026-11-25T16:00:00-05:00");
    const edtNoon = Date.parse("2026-07-15T12:00:00-04:00");
    expect(blockerRow(mkBlocker(at0359), at0359, { cards, dash: DASH }).startsWith("💤 ")).toBe(true);
    expect(blockerRow(mkBlocker(at0400), at0400, { cards, dash: DASH }).startsWith("⏰ ")).toBe(true);
    expect(blockerRow(mkBlocker(at1559), at1559, { cards, dash: DASH }).startsWith("⏰ ")).toBe(true);
    expect(blockerRow(mkBlocker(at1600), at1600, { cards, dash: DASH }).startsWith("💤 ")).toBe(true);
    expect(blockerRow(mkBlocker(edtNoon), edtNoon, { cards, dash: DASH })).toContain(`](<${DASH}?item=root>) · 2h 0m · next 16:00 ET`);
  });

  test("aligns with mc_gates.py: Mon 02:00 ET closed, window: remotevps-deploy, and date-only until midnight UTC", () => {
    const mon0200 = Date.parse("2026-11-23T02:00:00-05:00"); // Mon 02:00 ET (closed in mc_gates.service_start_ok)
    const monCards: McCard[] = [
      { id: "root", t: "Deploy vertex web", s: "planned", risk: "service-deploy" },
      { id: "w1", t: "Waiter one", s: "blocked" },
    ];
    const monOut = blockerRow(mkBlocker(mon0200), mon0200, { cards: monCards, dash: DASH });
    expect(monOut.startsWith("⏰ ")).toBe(true);
    expect(monOut).toContain(`](<${DASH}?item=root>) · 2h 0m · next 16:00 ET`);

    const winCards: McCard[] = [
      { id: "root", t: "Windowed deploy", s: "planned", window: "remotevps-deploy" },
      { id: "w1", t: "Waiter one", s: "blocked" },
    ];
    const winOut = blockerRow(mkBlocker(MKT_NOW), MKT_NOW, { cards: winCards, dash: DASH });
    expect(winOut.startsWith("⏰ ")).toBe(true);
    expect(winOut).toContain(`](<${DASH}?item=root>) · 2h 0m · next 16:00 ET`);
    // 2026-11-25T20:00:00-05:00 is 2026-11-26T01:00:00Z (past midnight UTC of 2026-11-26)
    const evePastUtcMidnight = Date.parse("2026-11-25T20:00:00-05:00");
    const utcCards: McCard[] = [
      { id: "root", t: "UTC date gate", s: "planned", until: "2026-11-26" },
      { id: "w1", t: "Waiter one", s: "blocked" },
    ];
    expect(blockerRow(mkBlocker(evePastUtcMidnight), evePastUtcMidnight, { cards: utcCards, dash: DASH }).startsWith("💤 ")).toBe(true);
  });

  test("cap:tabs blockers resolve mc-tabcap-<ws> Card link without leaking queueLink or misclassifying CI ?item= URLs (card mq-blocked-missing-card-links)", () => {
    const tabCard: McCard = { id: "mc-tabcap-wB", t: "Close old wB tabs", s: "partial" };
    const tabBlocker: Blocker = {
      key: "cap:tabs:wB",
      kind: "cap",
      name: "Herdr workspace wB over 20 tabs (mc-spawn starts no queued job)",
      link: `${DASH}?tab=running`,
      held: 2,
      heldIds: ["a", "b"],
      since: MKT_NOW - 600_000,
    };
    const out = blockerRow(tabBlocker, MKT_NOW, { cards: [tabCard], dash: DASH });
    expect(out.startsWith("⏳ ")).toBe(true);
    expect(out.split("\n")[0]).toContain(`](<${DASH}?item=mc-tabcap-wB>)`);
    expect(out).not.toContain("↗️ [Open]");

    const msgUrl = "https://discord.com/channels/1/2/3";
    const withSrc = blockerRow(tabBlocker, MKT_NOW, { cards: [{ ...tabCard, src: msgUrl }], dash: DASH });
    expect(withSrc.split("\n")[0]).toContain(`](<${DASH}?item=mc-tabcap-wB>)`);
    expect(withSrc.split("\n")[0]).toEndWith(` · [Chat](<${msgUrl}>)`);

    // Without card in ctx.cards, a dashboard ?item= link on cap:tabs:<ws> still links the title to the card page.
    const fromLink = blockerRow({ ...tabBlocker, link: `${DASH}?item=mc-tabcap-wB` }, MKT_NOW, { cards: [], dash: DASH });
    expect(fromLink.split("\n")[0]).toContain(`](<${DASH}?item=mc-tabcap-wB>)`);
    // A non-dashboard CI URL that happens to contain ?item= must NOT be treated as a Card link.
    const ciWithItem: Blocker = {
      key: "ci:repo",
      kind: "ci",
      name: "CI run repo #9 (running)",
      link: "https://ci.example/runs?item=9",
      held: 1,
      heldIds: ["a"],
      since: MKT_NOW - 600_000,
    };
    const ciOut = blockerRow(ciWithItem, MKT_NOW, { cards: [], dash: DASH });
    expect(ciOut).not.toContain("[Card]");
    expect(ciOut).toContain("↗️ [Open](<https://ci.example/runs?item=9>)");
  });
  test("note [waits until ...] and prose future-date holds render 📅 in Blockers view (card master-queue-calendar-emoji)", () => {
    const bracketCards: McCard[] = [
      { id: "root", t: "Flow agreement study", s: "partial", n: "Time-gated [waits until 2026-12-22T16:15:00-05:00]" },
      { id: "w1", t: "Waiter one", s: "blocked" },
    ];
    const bracketOut = blockerRow(mkBlocker(MKT_NOW), MKT_NOW, { cards: bracketCards, dash: DASH });
    expect(bracketOut.startsWith("📅 ")).toBe(true);
    expect(bracketOut).toContain(`](<${DASH}?item=root>) · 2h 0m · until Dec 22`);

    const longHorizonCards: McCard[] = [
      { id: "root", t: "Order-flow filter after 2027-02-22", s: "backlog", n: "Waits until >=60 sessions after 2027-02-22" },
      { id: "w1", t: "Waiter one", s: "blocked" },
    ];
    const longOut = blockerRow(mkBlocker(MKT_NOW), MKT_NOW, { cards: longHorizonCards, dash: DASH });
    expect(longOut.startsWith("📅 ")).toBe(true);
    expect(longOut).toContain(`](<${DASH}?item=root>) · 2h 0m · until Feb 22 '27`);
    expect(longOut.split("\n")[0]!.length).toBeGreaterThan(0);
    const sameDayBracket: McCard[] = [
      { id: "root", t: "Close check", s: "partial", n: "Receipt [waits until 2026-11-25T16:00:00-05:00]" },
      { id: "w1", t: "Waiter one", s: "blocked" },
    ];
    const sameDayOut = blockerRow(mkBlocker(MKT_NOW), MKT_NOW, { cards: sameDayBracket, dash: DASH });
    expect(sameDayOut.startsWith("⏰ ")).toBe(true);
    expect(sameDayOut).toContain(`](<${DASH}?item=root>) · 2h 0m · next 16:00 ET`);

    const pastProseCards: McCard[] = [
      { id: "root", t: "Historical note", s: "partial", n: "Done after 2026-11-20; from Jan 5 to Nov 20" },
      { id: "w1", t: "Waiter one", s: "blocked" },
    ];
    expect(blockerRow(mkBlocker(MKT_NOW), MKT_NOW, { cards: pastProseCards, dash: DASH }).startsWith("💤 ")).toBe(true);
  });

  test("receiptRuns keeps active blocked receipts older than 12 h (no KEEP_FINISHED_MS expiry)", () => {
    const OLD = NOW - 48 * 3_600_000;
    const cards: McCard[] = [
      { id: "old-blocked", t: "Old blocked", s: "blocked", cts: OLD },
      { id: "old-partial", t: "Old partial", s: "partial", cts: OLD },
      { id: "done-card", t: "Done card", s: "done", cts: OLD },
    ];
    const receipts = new Map<string, Receipt>([
      ["old-blocked", { card: "old-blocked", result: "blocked", tsMs: OLD, summary: `waiting on CI: run ${RUN}` }],
      ["old-partial", { card: "old-partial", result: "blocked", tsMs: OLD, summary: `waiting on CI: run ${RUN}` }],
      ["done-card", { card: "done-card", result: "blocked", tsMs: OLD, summary: `waiting on CI: run ${RUN}` }],
    ]);
    const waits = receiptRuns(cards, receipts, NOW);
    expect(waits.map((w) => w.card).sort()).toEqual(["old-blocked", "old-partial"]);
  });
});
