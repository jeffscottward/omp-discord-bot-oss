import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import path from "node:path";

const REPO_ROOT = path.resolve(import.meta.dir, "..", "..");

function at<T>(arr: readonly T[], idx: number): T {
  const v = arr[idx];
  if (v === undefined) throw new Error(`Missing item at index ${idx}`);
  return v;
}

type RenderMode = "empty" | "ready-only" | "mixed" | "force-only";

function renderStartHtml(mode: RenderMode): string {
  const py = `
import importlib.machinery, importlib.util, pathlib, sys
p = pathlib.Path(${JSON.stringify(path.join(REPO_ROOT, "scripts/fm-unblock"))})
loader = importlib.machinery.SourceFileLoader("fm_unblock_test_mod", str(p))
spec = importlib.util.spec_from_loader("fm_unblock_test_mod", loader)
mod = importlib.util.module_from_spec(spec)
loader.exec_module(mod)
ready_base = {"title": "Ready card", "s": "partial", "stack": "discord", "verdict": "owner",
              "gates": [], "waitsFor": [], "blocks": [], "chain": [], "pri": "p1"}
force_cal = {"id": "f-cal", "title": "Dec 9 calendar card", "s": "partial", "stack": "vertex", "verdict": "owner",
             "gates": [{"kind": "date", "rule": "until", "reason": "waits until 2026-12-09T16:00:00-05:00", "clears": "auto"}],
             "waitsFor": [], "blocks": [], "chain": [], "pri": "p2", "prio": 2, "created": 1}
force_dep = {"id": "f-dep", "title": "Blocked Vertex card", "s": "blocked", "stack": "vertex", "verdict": "owner",
             "gates": [{"kind": "card", "rule": "blocked-by", "reason": "blocked by f-cal", "clears": "auto"}],
             "waitsFor": ["f-cal"], "blocks": [], "chain": [], "pri": "p2", "prio": 2, "created": 2}
ready_map = {
    "a": {**ready_base, "id": "a", "prio": 2, "created": 1},
    "b": {**ready_base, "id": "b", "prio": 1, "created": 9},
    "c": {**ready_base, "id": "c", "prio": 2, "created": 0},
}
force_map = {"f-cal": force_cal, "f-dep": force_dep}
mode = ${JSON.stringify(mode)}
if mode == "empty":
    traces = {}
elif mode == "ready-only":
    traces = ready_map
elif mode == "mixed":
    traces = {**ready_map, **force_map}
elif mode == "force-only":
    traces = force_map
else:
    raise ValueError(mode)
sys.stdout.write(mod.render_start(traces, "https://dash.example/firstmate/"))
`;
  const res = spawnSync("python3", ["-c", py], { encoding: "utf8" });
  if (res.status !== 0) {
    throw new Error(`render_start failed (${res.status}): ${res.stderr}`);
  }
  return res.stdout;
}

class MiniNode {
  tag: string;
  id = "";
  href = "";
  disabled = false;
  dataset: Record<string, string> = {};
  children: (MiniNode | string)[] = [];
  private _classes = new Set<string>();
  classList = {
    add: (...cs: string[]) => cs.forEach((c) => this._classes.add(c)),
    remove: (...cs: string[]) => cs.forEach((c) => this._classes.delete(c)),
    contains: (c: string) => this._classes.has(c),
  };

  constructor(tag: string) {
    this.tag = tag;
  }

  get textContent(): string {
    return this.children.map((c) => (typeof c === "string" ? c : c.textContent)).join("");
  }

  set textContent(v: string) {
    this.children = v === "" ? [] : [String(v)];
  }

  append(...items: (MiniNode | string)[]) {
    this.children.push(...items);
  }
}

interface FakeClock {
  now: number;
  schedule: (fn: () => void, ms: number) => number;
  cancel: (id: number) => void;
  advance: (ms: number) => void;
}

function createFakeClock(): FakeClock {
  let nextId = 1;
  const tasks = new Map<number, { due: number; fn: () => void }>();
  const clock: FakeClock = {
    now: 0,
    schedule(fn, ms) {
      const id = nextId++;
      tasks.set(id, { due: clock.now + ms, fn });
      return id;
    },
    cancel(id) {
      tasks.delete(id);
    },
    advance(ms) {
      clock.now += ms;
      while (true) {
        let readyId: number | null = null;
        let readyDue = Infinity;
        for (const [id, t] of tasks) {
          if (t.due <= clock.now && t.due < readyDue) {
            readyId = id;
            readyDue = t.due;
          }
        }
        if (readyId === null) break;
        const entry = tasks.get(readyId);
        tasks.delete(readyId);
        entry?.fn();
      }
    },
  };
  return clock;
}

interface MockFetchInit {
  method?: string;
  credentials?: string;
  headers?: Record<string, string>;
  body?: string;
}

interface Harness {
  startAllBtn: MiniNode;
  statusEl: MiniNode;
  rowBtns: MiniNode[];
  forceBtns: MiniNode[];
  resEls: MiniNode[];
  forceResEls: MiniNode[];
  clock: FakeClock;
  startAll: (b: MiniNode) => Promise<void>;
  startCard: (b: MiniNode) => Promise<boolean>;
  confirmCalls: () => number;
}

function buildHarness(
  html: string,
  fetchImpl: (url: string, init?: MockFetchInit) => Promise<{ status: number; json: () => Promise<unknown> }>,
): Harness {
  const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
  const scriptBody = scriptMatch?.[1];
  if (!scriptBody) throw new Error("No <script> block found in rendered start.html");

  const readySection = html.split("<table id=ready-start-table>")[1]?.split("</table>")[0] ?? "";
  const forceSection = html.split("<table id=force-start-table>")[1]?.split("</table>")[0] ?? "";

  const btnRegex = /<button[^>]* data-card="([^"]+)" data-bucket="(ready|force)" data-res="((?:f)?res\d+)" onclick="startCard\(this\)">/g;
  const rowBtns: MiniNode[] = [];
  const forceBtns: MiniNode[] = [];
  const resEls: MiniNode[] = [];
  const forceResEls: MiniNode[] = [];
  const byId = new Map<string, MiniNode>();

  for (const m of readySection.matchAll(btnRegex)) {
    const cardId = m[1];
    const bucket = m[2];
    const resId = m[3];
    if (!cardId || !bucket || !resId) throw new Error("Malformed ready row button markup");

    const btn = new MiniNode("button");
    btn.dataset.card = cardId;
    btn.dataset.bucket = bucket;
    btn.dataset.res = resId;
    btn.textContent = "▶️ Start it";
    rowBtns.push(btn);

    const resEl = new MiniNode("div");
    resEl.id = resId;
    resEls.push(resEl);
    byId.set(resId, resEl);
  }

  for (const m of forceSection.matchAll(btnRegex)) {
    const cardId = m[1];
    const bucket = m[2];
    const resId = m[3];
    if (!cardId || !bucket || !resId) throw new Error("Malformed force row button markup");

    const btn = new MiniNode("button");
    btn.dataset.card = cardId;
    btn.dataset.bucket = bucket;
    btn.dataset.res = resId;
    btn.textContent = "⚠️ Force start";
    forceBtns.push(btn);

    const resEl = new MiniNode("div");
    resEl.id = resId;
    forceResEls.push(resEl);
    byId.set(resId, resEl);
  }

  const startAllBtn = new MiniNode("button");
  startAllBtn.id = "start-all";
  startAllBtn.textContent = `▶️ START ALL (${rowBtns.length})`;
  byId.set("start-all", startAllBtn);

  const statusEl = new MiniNode("span");
  statusEl.id = "start-all-status";
  byId.set("start-all-status", statusEl);

  const document = {
    getElementById: (id: string) => byId.get(id) ?? null,
    querySelectorAll: (sel: string) => {
      if (sel === '#ready-start-table td.go button[data-card][data-bucket="ready"]') return rowBtns;
      if (sel === "td.go button[data-card]") return [...rowBtns, ...forceBtns];
      return [];
    },
    createElement: (tag: string) => new MiniNode(tag),
    createTextNode: (text: string) => String(text),
  };

  let confirms = 0;
  const confirmFn = () => {
    confirms++;
    return true;
  };

  const clock = createFakeClock();
  const factory = new Function(
    "document",
    "fetch",
    "confirm",
    "setTimeout",
    "clearTimeout",
    `${scriptBody}\nreturn { startAll, startCard };`,
  );
  const exportsObj = factory(document, fetchImpl, confirmFn, clock.schedule, clock.cancel) as {
    startAll: (b: MiniNode) => Promise<void>;
    startCard: (b: MiniNode) => Promise<boolean>;
  };

  return {
    startAllBtn,
    statusEl,
    rowBtns,
    forceBtns,
    resEls,
    forceResEls,
    clock,
    startAll: exportsObj.startAll,
    startCard: exportsObj.startCard,
    confirmCalls: () => confirms,
  };
}

describe("start-queue START ALL button and Ready vs Force split", () => {
  test("empty state omits START ALL button and renders both empty tables", () => {
    const html = renderStartHtml("empty");
    expect(html).not.toContain("id=start-all");
    expect(html).not.toContain("class=start-all-bar");
    expect(html).toContain("No ungated cards are waiting to start.");
    expect(html).toContain("No gated cards available to force start.");
  });

  test("force-only page omits START ALL button while rendering gated cards in Force start table", () => {
    const html = renderStartHtml("force-only");
    expect(html).not.toContain("id=start-all");
    expect(html).not.toContain("class=start-all-bar");
    expect(html).toContain("<h1>▶️ Ready to start (0)</h1>");
    expect(html).toContain("<h2 id=force-start>⚠️ Force start (2)</h2>");
    expect(html).toContain("waits until 2026-12-09T16:00:00-05:00");
    expect(html).toContain("blocked by f-cal");
  });

  test("first tap arms inline confirmation without firing POST or window.confirm, then auto-disarms after 5s", async () => {
    const html = renderStartHtml("mixed");
    let posts = 0;
    const h = buildHarness(html, async () => {
      posts++;
      return { status: 200, json: async () => ({ result: "started", why: "ok" }) };
    });

    expect(h.rowBtns.length).toBe(3);
    expect(h.forceBtns.length).toBe(2);

    await h.startAll(h.startAllBtn);

    expect(posts).toBe(0);
    expect(h.confirmCalls()).toBe(0);
    expect(h.startAllBtn.dataset.armed).toBe("1");
    expect(h.startAllBtn.classList.contains("armed")).toBe(true);
    expect(h.startAllBtn.textContent).toBe("⚠️ Tap again to start all 3");
    expect(h.statusEl.textContent).toBe("Tap again within 5s to confirm");
    expect(h.startAllBtn.disabled).toBe(false);

    // Still armed just before 5000ms
    h.clock.advance(4999);
    expect(h.startAllBtn.dataset.armed).toBe("1");

    // Auto-disarms at 5000ms
    h.clock.advance(1);
    expect(h.startAllBtn.dataset.armed).toBeUndefined();
    expect(h.startAllBtn.classList.contains("armed")).toBe(false);
    expect(h.startAllBtn.textContent).toBe("▶️ START ALL (3)");
    expect(h.statusEl.textContent).toBe("");
    expect(posts).toBe(0);
  });

  test("second tap posts ONLY Ready-to-start cards sequentially and NEVER starts Force-start cards", async () => {
    const html = renderStartHtml("mixed");
    let inFlight = 0;
    let maxConcurrency = 0;
    const postedCards: string[] = [];
    const seenProgress: string[] = [];
    const gates = {
      b: Promise.withResolvers<void>(),
      c: Promise.withResolvers<void>(),
      a: Promise.withResolvers<void>(),
    };
    const startedGates = {
      b: Promise.withResolvers<void>(),
      c: Promise.withResolvers<void>(),
      a: Promise.withResolvers<void>(),
    };

    let h!: Harness;
    h = buildHarness(html, async (url, init) => {
      expect(url).toBe("/firstmate/card-start");
      expect(init?.method).toBe("POST");
      expect(init?.headers?.["X-FM-Action"]).toBe("card-start");
      const body = JSON.parse(String(init?.body)) as { card: "b" | "c" | "a" };
      expect(["b", "c", "a"]).toContain(body.card);

      inFlight++;
      if (inFlight > maxConcurrency) maxConcurrency = inFlight;
      postedCards.push(body.card);
      seenProgress.push(h.statusEl.textContent);
      expect(h.startAllBtn.disabled).toBe(true);
      startedGates[body.card].resolve();

      await gates[body.card].promise;
      inFlight--;

      if (body.card === "c") {
        return {
          status: 200,
          json: async () => ({ result: "queued", why: "queued in stack" }),
        };
      }
      return {
        status: 200,
        json: async () => ({
          result: "started",
          why: `started ${body.card}`,
          job: `tab:${body.card}`,
          channel: "https://discord.com/channels/1/2",
        }),
      };
    });

    // First tap arms
    await h.startAll(h.startAllBtn);
    expect(postedCards).toEqual([]);

    // Second tap runs sequentially: card "c" must NOT start until "b" resolves
    const runPromise = h.startAll(h.startAllBtn);
    await startedGates.b.promise;
    expect(postedCards).toEqual(["b"]);
    expect(h.statusEl.textContent).toBe("Starting 1/3…");

    gates.b.resolve();
    await startedGates.c.promise;
    expect(postedCards).toEqual(["b", "c"]);
    expect(h.statusEl.textContent).toBe("Starting 2/3…");

    gates.c.resolve();
    await startedGates.a.promise;
    expect(postedCards).toEqual(["b", "c", "a"]);
    expect(h.statusEl.textContent).toBe("Starting 3/3…");

    gates.a.resolve();
    await runPromise;

    expect(maxConcurrency).toBe(1);
    expect(seenProgress).toEqual(["Starting 1/3…", "Starting 2/3…", "Starting 3/3…"]);
    expect(h.confirmCalls()).toBe(0);

    // Individual ready row result boxes updated
    expect(at(h.resEls, 0).textContent).toContain("✅ Started: started b");
    expect(at(h.resEls, 0).textContent).toContain("Job pane: tab:b");
    expect(at(h.resEls, 0).textContent).toContain("💬 Job channel");
    expect(at(h.resEls, 1).textContent).toContain("⏳ Queued: queued in stack");
    expect(at(h.resEls, 2).textContent).toContain("✅ Started: started a");

    // Force-start buttons remain untouched and enabled
    expect(h.forceBtns.every((b) => !b.disabled && b.dataset.started !== "1")).toBe(true);
    expect(h.forceResEls.every((el) => el.textContent === "")).toBe(true);

    // All ready rows stay disabled; START ALL finishes disabled at (0) with final summary
    expect(h.rowBtns.every((b) => b.disabled)).toBe(true);
    expect(h.statusEl.textContent).toBe("✅ Started 3");
    expect(h.startAllBtn.disabled).toBe(true);
    expect(h.startAllBtn.textContent).toBe("▶️ START ALL (0)");
  });

  test("clicking an individual Force start button updates its own fres cell without altering START ALL", async () => {
    const html = renderStartHtml("mixed");
    const postedCards: string[] = [];

    const h = buildHarness(html, async (_url, init) => {
      const { card } = JSON.parse(String(init?.body)) as { card: string };
      postedCards.push(card);
      return { status: 200, json: async () => ({ result: "started", why: `forced ${card}` }) };
    });

    const ok = await h.startCard(at(h.forceBtns, 0));
    expect(ok).toBe(true);
    expect(postedCards).toEqual(["f-cal"]);
    expect(at(h.forceBtns, 0).disabled).toBe(true);
    expect(at(h.forceResEls, 0).textContent).toContain("✅ Started: forced f-cal");
    // Ready START ALL count stays intact at 3
    expect(h.startAllBtn.textContent).toBe("▶️ START ALL (3)");
    expect(h.startAllBtn.disabled).toBe(false);
  });

  test("skips already-started rows, reports mixed started/failed counts, and re-enables for remaining cards", async () => {
    const html = renderStartHtml("mixed");
    const postedCards: string[] = [];

    const h = buildHarness(html, async (_url, init) => {
      const { card } = JSON.parse(String(init?.body)) as { card: string };
      postedCards.push(card);
      if (card === "b") {
        return { status: 200, json: async () => ({ result: "started", why: "manual start" }) };
      }
      if (card === "c") {
        return { status: 200, json: async () => ({ result: "started", why: "batch start" }) };
      }
      return { status: 429, json: async () => ({ ok: false, message: "Too many presses; wait a minute." }) };
    });

    // Start row 0 ("b") manually first
    const singleOk = await h.startCard(at(h.rowBtns, 0));
    expect(singleOk).toBe(true);
    expect(at(h.rowBtns, 0).disabled).toBe(true);
    expect(h.startAllBtn.textContent).toBe("▶️ START ALL (2)");

    // Tap START ALL twice: should only post "c" and "a", skipping "b" and all Force-start cards
    await h.startAll(h.startAllBtn);
    expect(h.startAllBtn.textContent).toBe("⚠️ Tap again to start all 2");
    await h.startAll(h.startAllBtn);

    expect(postedCards).toEqual(["b", "c", "a"]);
    expect(at(h.resEls, 1).textContent).toContain("✅ Started: batch start");
    expect(at(h.resEls, 2).textContent).toContain("HTTP 429: Too many presses; wait a minute.");

    // Row 2 failed so its button is re-enabled and START ALL re-enables with remaining count (1)
    expect(at(h.rowBtns, 0).disabled).toBe(true);
    expect(at(h.rowBtns, 1).disabled).toBe(true);
    expect(at(h.rowBtns, 2).disabled).toBe(false);
    expect(h.statusEl.textContent).toBe("✅ Started 1, ⚠️ 1 skipped/failed");
    expect(h.startAllBtn.disabled).toBe(false);
    expect(h.startAllBtn.textContent).toBe("▶️ START ALL (1)");
  });

  test("handles network error in startCard and guards against re-entrant startAll calls", async () => {
    const html = renderStartHtml("ready-only");
    const postedCards: string[] = [];
    const firstGate = Promise.withResolvers<void>();
    const firstStarted = Promise.withResolvers<void>();

    const h = buildHarness(html, async (_url, init) => {
      const { card } = JSON.parse(String(init?.body)) as { card: string };
      postedCards.push(card);
      if (card === "b") {
        firstStarted.resolve();
        await firstGate.promise;
        throw new Error("socket closed");
      }
      return { status: 200, json: async () => ({ result: "refused", why: "paused" }) };
    });

    await h.startAll(h.startAllBtn); // arm
    const runPromise = h.startAll(h.startAllBtn); // start run
    await firstStarted.promise;
    // Re-entrant tap while running must be ignored
    await h.startAll(h.startAllBtn);
    firstGate.resolve();
    await runPromise;

    expect(postedCards).toEqual(["b", "c", "a"]);
    expect(at(h.resEls, 0).textContent).toContain("❌ No answer from the bot:");
    expect(at(h.resEls, 1).textContent).toContain("⛔ Not started: paused");
    expect(h.statusEl.textContent).toBe("✅ Started 0, ⚠️ 3 skipped/failed");
    expect(h.startAllBtn.disabled).toBe(false);
    expect(h.startAllBtn.textContent).toBe("▶️ START ALL (3)");
  });
});
