import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import vm from "node:vm";
import { cardRows, leftLine, needsRows, renderMasterView, type FmCard, type Receipt } from "../../src/board/masterqueue.ts";
import { setOwnerStepSource } from "../../src/board/needsyou.ts";

const DASH = "https://dash.example/reports/firstmate/";
const NOW = Date.parse("2026-12-11T14:00:00Z");
const HOUR = 3_600_000;

/**
 * Load the pure classification/filter helpers from kit/dashboard/web/app.js inside a minimal vm context so parity
 * tests verify the real dashboard code rather than a duplicated copy.
 */
function loadDashboardModel(items: Record<string, unknown>[], liveStepIds: string[] | null, nowMs: number) {
  const src = readFileSync(join(import.meta.dir, "../../kit/dashboard/web/app.js"), "utf8");
  const modelEnd = src.indexOf("// ---------- items view ----------");
  if (modelEnd < 0) throw new Error("Could not locate model boundary in kit/dashboard/web/app.js");
  // Stub minimal browser globals and Date.now() for deterministic evaluation of app.js model + filter helpers.
  const stub = `
    const window = { localStorage: null, matchMedia: () => ({ matches: false }), fetch: () => Promise.reject(new Error("no fetch")) };
    const document = { getElementById: () => null, documentElement: { classList: { add() {}, remove() {} } } };
    const location = { pathname: "/reports/firstmate/", origin: "https://dash.example", search: "", hash: "", href: "https://dash.example/reports/firstmate/" };
    const jobsFor = () => [];
    const unitsFor = () => [];
    const sched = () => false;
    const changedMs = i => Number(i.cts || 0);
  `;
  class FakeDate extends Date {
    constructor(...args: unknown[]) {
      if (args.length === 0) super(nowMs);
      else super(...(args as [number]));
    }
    static override now() {
      return nowMs;
    }
  }
  const ctx = vm.createContext({
    Date: FakeDate,
    URL,
    console,
    Math,
    JSON,
    Intl,
    Object,
    Array,
    Set,
    Map,
    WeakMap,
    RegExp,
    String,
    Number,
    Boolean,
    Error,
    Promise,
    encodeURIComponent,
  });
  interface DashboardModelApi {
    setData: (d: { items: Record<string, unknown>[] }, ns: string[] | null) => void;
    getItems: () => Record<string, unknown>[];
    inFilter: (i: Record<string, unknown>, k: string) => boolean;
    inFilterAll: (i: Record<string, unknown>, k: string, sch?: boolean) => boolean;
    effState: (i: Record<string, unknown>, sch?: boolean) => string;
    isBlockedPartial: (i: Record<string, unknown>, sch?: boolean) => boolean;
    isScheduled: (i: Record<string, unknown>) => boolean;
    needsOwner: (i: Record<string, unknown>) => boolean;
    staleDone: (i: Record<string, unknown>) => boolean;
  }
  const code = `${stub}\n${src.slice(0, modelEnd)}\n({ setData(d, ns) { D = d; NS = ns ? new Set(ns) : null; index(); }, getItems() { return D.items; }, inFilter, inFilterAll, effState, isBlockedPartial, isScheduled, needsOwner, staleDone });`;
  // vm.runInContext returns `any`; assign the exported sandbox object to its typed interface.
  const api: DashboardModelApi = vm.runInContext(code, ctx);
  api.setData({ items: structuredClone(items) }, liveStepIds);
  const live = api.getItems().filter((i) => !api.staleDone(i));
  const count = (k: string) => live.filter((i) => api.inFilterAll(i, k, api.isScheduled(i))).length;
  const ids = (k: string) => live.filter((i) => api.inFilterAll(i, k, api.isScheduled(i))).map((i) => String(i.id));
  return { api, live, count, ids };
}

afterEach(() => {
  setOwnerStepSource(null);
});

describe("Master Queue & Dashboard count parity (card fix-masterqueue-dashboard-count-mismatch)", () => {
  test("exact 9-card live scenario (+ 1 running): Master Queue and Dashboard pill counts match 1:1", () => {
    // Live owner-step IDs do NOT contain plain job-channel src messages.
    setOwnerStepSource(() => new Set(["9999999999999999999"]));
    const cards: FmCard[] = [
      { id: "fix-mq", t: "Align Master Queue and Dashboard counts", s: "running", job: "wB:p43D", stack: "meta-dev", cts: NOW - 60_000 },
      {
        id: "job-start-channel-link-done-emoji",
        t: "Discord UX: link job channel in start messages",
        s: "blocked",
        stack: "meta-dev",
        src: "https://discord.com/channels/1450000000008388608/1450000000293601280/1450000001396703232",
        n: "🧾 Receipt blocked (12-07 21:24, pane wB:p307): MR !275 merged to main",
        cts: NOW - 84 * HOUR,
      },
      {
        id: "example-org-cold-call-ai-playbook",
        t: "Example Org OS: wire Playbook into AI",
        s: "blocked",
        stack: "example-org",
        src: "https://discord.com/channels/1450000000008388608/1450000000025165824/1450000001363148800",
        n: "🧾 Receipt blocked (12-06 10:26, pane wB:p3V0): Source playbook files exist only locally",
        cts: NOW - 119 * HOUR,
      },
      { id: "vertex-leveraged-etf-spreads-env-fix", t: "Env fix", s: "done", cts: NOW - 30 * HOUR },
      {
        id: "vertex-leveraged-etf-gate-v2-session-review",
        t: "Vertex: leveraged ETF option gate v2 10-session rule review",
        s: "partial",
        stack: "vertex",
        blockedBy: "vertex-leveraged-etf-spreads-env-fix",
        until: "2026-12-17T16:00:00-05:00",
        n: "🧾 Receipt blocked (12-09 16:08, pane wB:p425): Blocked on host env override + 6 missing NYSE sessions",
        cts: NOW - 41 * HOUR,
      },
      {
        id: "vertex-leveraged-etf-gate-v2-stage3",
        t: "Vertex: leveraged ETF option gate version 2, stage 3",
        s: "blocked",
        stack: "vertex",
        blockedBy: "vertex-leveraged-etf-gate-v2-session-review",
        src: "https://discord.com/channels/1450000000008388608/1450000000767557632/1450000000952107008",
        n: "🧾 Receipt blocked (12-01 12:07, pane wB:p3G7): Blocked on stage 3 entry criteria",
        cts: NOW - 237 * HOUR,
      },
      {
        id: "vertex-flow-agreement-study-rerun",
        t: "Flow control: state-stability count after 5 streamed sessions",
        s: "partial",
        stack: "vertex",
        until: "2026-12-22T16:15:00-05:00",
        n: "🧾 Receipt blocked (12-01 18:58, pane wK:p1J): Task 1 done; waits for 15 more sessions",
        cts: NOW - 230 * HOUR,
      },
      {
        id: "example-org-os-gle-43-blueprint-title-api",
        t: "Example Org OS: GLE-43 Blueprint Title API adapter",
        s: "blocked",
        stack: "example-org",
        n: "⛔ External: Part A merged+deployed. Part B waits on Blueprint sending API access.",
        cts: NOW - 529 * HOUR,
      },
      { id: "gr-double-close-blueprint-cap-check", t: "Double-close cap check", s: "backlog", action: "Sign Blueprint agreements", cts: NOW - 400 * HOUR },
      { id: "example-org-investorlift-api-access", t: "InvestorLift API access", s: "backlog", action: "Claim InvestorLift API key", cts: NOW - 400 * HOUR },
      { id: "dna-analysis-ancestry-download", t: "DNA analysis", s: "backlog", action: "Download raw DNA file", cts: NOW - 400 * HOUR },
    ];
    const receipts = new Map<string, Receipt>([
      ["job-start-channel-link-done-emoji", { card: "job-start-channel-link-done-emoji", result: "blocked", tsMs: NOW - 84 * HOUR, summary: "MR !275 merged to main" }],
      ["example-org-cold-call-ai-playbook", { card: "example-org-cold-call-ai-playbook", result: "blocked", tsMs: NOW - 119 * HOUR, summary: "Source playbook files exist only locally" }],
      ["vertex-leveraged-etf-gate-v2-session-review", { card: "vertex-leveraged-etf-gate-v2-session-review", result: "blocked", tsMs: NOW - 41 * HOUR, blockedBy: ["vertex-leveraged-etf-spreads-env-fix"], until: "2026-12-17T16:00:00-05:00", summary: "Blocked on host env override + 6 missing NYSE sessions" }],
      ["vertex-leveraged-etf-gate-v2-stage3", { card: "vertex-leveraged-etf-gate-v2-stage3", result: "blocked", tsMs: NOW - 237 * HOUR, blockedBy: ["vertex-leveraged-etf-gate-v2-session-review"], summary: "Blocked on stage 3 entry criteria" }],
      ["vertex-flow-agreement-study-rerun", { card: "vertex-flow-agreement-study-rerun", result: "blocked", tsMs: NOW - 230 * HOUR, until: "2026-12-22T16:15:00-05:00", summary: "Task 1 done; waits for 15 more sessions" }],
      // Intentionally omit receipt for example-org-os-gle-43-blueprint-title-api to test note/cts fallback without a receipt file.
    ]);

    const mqRows = [...cardRows(cards, receipts, NOW, DASH), ...needsRows(cards, NOW, DASH)];
    const { meta } = renderMasterView(mqRows, NOW, DASH, 1900, "⚙️", "", [], "", leftLine(cards, DASH));
    const dash = loadDashboardModel(cards as unknown as Record<string, unknown>[], ["9999999999999999999"], NOW);

    // Master Queue counts
    expect(meta.runningCount).toBe(1);
    expect(meta.blockedCount).toBe(6);
    expect(meta.checkCount).toBe(0);
    expect(meta.needsCount).toBe(0);

    // Dashboard pill counts match Master Queue 1:1
    expect(dash.count("running")).toBe(meta.runningCount);
    expect(dash.count("blocked")).toBe(meta.blockedCount);
    expect(dash.count("waiting")).toBe(meta.needsCount);
    expect(dash.count("partial")).toBe(0); // Neither blocked/time-gated partial card is mislabeled In progress
    expect(dash.count("planned")).toBe(0);
    expect(dash.count("backlog")).toBe(3);

    // Exact same 6 blocked card IDs on both surfaces
    const mqBlockedIds = mqRows.filter((r) => r.state === "blocked").map((r) => r.key.replace(/^card:/, "")).sort();
    expect(dash.ids("blocked").sort()).toEqual(mqBlockedIds);

    // External s: "blocked" card without a receipt falls back cleanly to note + cts and omits broken why link
    const extRow = mqRows.find((r) => r.key === "card:example-org-os-gle-43-blueprint-title-api")!;
    expect(extRow.where).toBe("⛔ External: Part A merged+deployed");
    expect(extRow.at).toBe(NOW - 529 * HOUR);
    expect(extRow.why).toBeUndefined();
  });

  test("owner-blocked card with live ask menu appears ONLY in Needs you on both Master Queue and Dashboard (no double-counting)", () => {
    const LIVE_MENU_ID = "1450000001417674752";
    setOwnerStepSource(() => new Set([LIVE_MENU_ID]));
    const cards: FmCard[] = [
      {
        id: "owner-blk",
        t: "Approve API spend",
        s: "blocked",
        q: `https://discord.com/channels/1/2/${LIVE_MENU_ID}`,
        action: "Pick budget tier in the menu",
        cts: NOW - 48 * HOUR,
      },
      {
        id: "bot-blk",
        t: "Waits on external vendor",
        s: "blocked",
        n: "⛔ External: vendor onboarding",
        cts: NOW - 72 * HOUR,
      },
      {
        id: "menu-linked-blk",
        t: "Menu linked by card id only",
        s: "blocked",
        n: "Waiting for owner pick",
        cts: NOW - 24 * HOUR,
      },
    ];
    const nRows = needsRows(cards, NOW, DASH, [{ key: "s1/q1", label: "Pick option", link: `https://discord.com/channels/1/2/${LIVE_MENU_ID}`, createdAt: NOW - HOUR, card: "menu-linked-blk" }]);
    const needsCardIds = new Set(["owner-blk", "menu-linked-blk"]);
    const cRows = cardRows(cards, new Map(), NOW, DASH, undefined, new Map(), undefined, needsCardIds);

    expect(nRows.map((r) => r.key)).toContain("need:owner-blk");
    expect(cRows.map((r) => r.key)).toEqual(["card:bot-blk"]);

    // Dashboard: owner-blk is in Needs you (waiting), NOT in Blocked; bot-blk is in Blocked, NOT in Needs you.
    const dash = loadDashboardModel(cards.slice(0, 2) as unknown as Record<string, unknown>[], [LIVE_MENU_ID], NOW);
    expect(dash.ids("waiting")).toEqual(["owner-blk"]);
    expect(dash.ids("blocked")).toEqual(["bot-blk"]);
  });

  test("partial cards without receipts: open blocker or future time gate -> Blocked; plain/queued/paused partial -> In progress", () => {
    const cards: FmCard[] = [
      { id: "dep-open", t: "Open blocker", s: "running", job: "wB:p1", cts: NOW - HOUR },
      { id: "partial-open-dep", t: "Partial with open blocker", s: "partial", blockedBy: "dep-open", cts: NOW - 24 * HOUR },
      { id: "partial-future-until", t: "Partial with future until", s: "partial", until: "2026-12-20", cts: NOW - 24 * HOUR },
      { id: "partial-bracket-until", t: "Partial with bracket wait", s: "partial", n: "Waiting [waits until 2026-12-21T16:00:00-05:00]", cts: NOW - 24 * HOUR },
      { id: "partial-plain", t: "Plain in progress", s: "partial", n: "Working on follow-up", cts: NOW - HOUR },
      { id: "partial-queued", t: "Answered by owner", s: "partial", queued: NOW - 60_000, n: "📨 answered", cts: NOW - HOUR },
      { id: "partial-paused", t: "Paused by maintenance", s: "partial", n: "⏹️ Paused: maintenance", cts: NOW - HOUR },
    ];
    const mqRows = cardRows(cards, new Map(), NOW, DASH);
    const mqBlocked = mqRows.filter((r) => r.state === "blocked").map((r) => r.key.replace(/^card:/, "")).sort();
    expect(mqBlocked).toEqual(["partial-bracket-until", "partial-future-until", "partial-open-dep"]);
    expect(mqRows.find((r) => r.key === "card:partial-paused")?.state).toBe("paused");
    expect(mqRows.find((r) => r.key === "card:partial-plain")).toBeUndefined();
    expect(mqRows.find((r) => r.key === "card:partial-queued")).toBeUndefined();

    const dash = loadDashboardModel(cards as unknown as Record<string, unknown>[], [], NOW);
    expect(dash.ids("blocked").sort()).toEqual(["partial-bracket-until", "partial-future-until", "partial-open-dep"]);
    expect(dash.ids("partial").sort()).toEqual(["partial-paused", "partial-plain", "partial-queued"]);
  });

  test("partial card whose blockers all finished (no future gate) is NOT blocked on Dashboard and is Needs Check on Master Queue", () => {
    const cards: FmCard[] = [
      { id: "dep-done", t: "Done dep", s: "done", cts: NOW - 2 * HOUR },
      { id: "unblocked", t: "Unblocked card", s: "partial", blockedBy: "dep-done", n: "🧾 Receipt blocked (12-10): waiting on dep-done", cts: NOW - 20 * HOUR },
    ];
    const receipts = new Map<string, Receipt>([
      ["unblocked", { card: "unblocked", result: "blocked", tsMs: NOW - 20 * HOUR, blockedBy: ["dep-done"], summary: "waiting on dep-done" }],
    ]);
    const mqRows = cardRows(cards, receipts, NOW, DASH);
    expect(mqRows.find((r) => r.key === "card:unblocked")).toMatchObject({ state: "check", where: "▶️ Restarting: blockers done" });

    const dash = loadDashboardModel(cards as unknown as Record<string, unknown>[], [], NOW);
    expect(dash.ids("blocked")).toEqual([]);
    expect(dash.ids("partial")).toEqual(["unblocked"]);
  });

  test("review parity cases: queued partial with open blocker, partial with job + stale receipt, prose date, and ET timezone until", () => {
    const cards: FmCard[] = [
      { id: "dep-open", t: "Open dep", s: "running", job: "wB:p1", cts: NOW - HOUR },
      { id: "queued-open-dep", t: "Answered but still blocked", s: "partial", queued: NOW - 60_000, blockedBy: "dep-open", cts: NOW - 2 * HOUR },
      { id: "restarted-job", t: "Partial with live job + old blocked receipt", s: "partial", job: "wB:p2", n: "🧾 Receipt blocked (old)", cts: NOW - HOUR },
      { id: "prose-only", t: "Prose date mention after 2026-12-20", s: "partial", n: "Notes mention after 2026-12-20", cts: NOW - HOUR },
      { id: "et-until", t: "ET timezone until", s: "partial", until: "2026-12-20 16:00 ET", cts: NOW - HOUR },
      { id: "est-bracket", t: "EST bracket wait", s: "partial", n: "Waiting [waits until 2026-12-20 16:00 EST]", cts: NOW - HOUR },
      { id: "bad-cal", t: "Invalid calendar date", s: "partial", until: "2026-02-30", cts: NOW - HOUR },
      { id: "bad-hour", t: "Out-of-range hour", s: "partial", until: "2026-12-12T25:00Z", cts: NOW - HOUR },
      { id: "bad-offset", t: "Out-of-range offset", s: "partial", until: "2026-12-12T10:00+99:99", cts: NOW - HOUR },
      { id: "non-iso", t: "Non-ISO date string", s: "partial", until: "Dec 20, 2026", cts: NOW - HOUR },
    ];
    const receipts = new Map<string, Receipt>([
      ["restarted-job", { card: "restarted-job", result: "blocked", tsMs: NOW - 48 * HOUR, summary: "Old block before restart" }],
    ]);
    const mqRows = cardRows(cards, receipts, NOW, DASH);
    const mqBlocked = mqRows.filter((r) => r.state === "blocked").map((r) => r.key.replace(/^card:/, "")).sort();
    expect(mqBlocked).toEqual(["est-bracket", "et-until", "queued-open-dep"]);
    expect(mqRows.find((r) => r.key === "card:restarted-job")?.state).toBe("queued");
    expect(mqRows.find((r) => r.key === "card:prose-only")).toBeUndefined();

    const dash = loadDashboardModel(cards as unknown as Record<string, unknown>[], [], NOW);
    expect(dash.ids("blocked").sort()).toEqual(mqBlocked);
    expect(dash.ids("partial").sort()).toEqual(["bad-cal", "bad-hour", "bad-offset", "non-iso", "prose-only", "restarted-job"]);
  });
});
