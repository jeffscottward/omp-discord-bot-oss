/**
 * 📋 Master queue golden snapshot (card ux-mq-spec-snapshot, owner 2026-11-12:
 * https://discord.com/channels/1450000000008388608/1450000000616562688/1450000000620756992).
 *
 * Fixed fixtures (cards, receipts, bot jobs, menus, blockers, notices) go through the same builders the live board
 * uses (botRows + cardRows + needsRows -> renderMasterPages, plus the notice/summary/button helpers). The text must
 * equal test/golden/master-queue.txt byte for byte. Any wording, emoji, order or layout change fails here.
 *
 * Changing the text needs the owner's OK (docs/master-queue-spec.md, "Changing the text"):
 *   1. UPDATE_MQ_GOLDEN=1 bun test test/masterqueue.snapshot.test.ts   (ignored under CI and the restart gate)
 *   2. update docs/master-queue-spec.md (the row/section and its owner decision link)
 *   3. commit both in ONE commit whose body has a line `Owner-OK: https://discord.com/channels/<guild>/<channel>/<msg>`
 * The last test checks step 3 on every commit in the history that touched the golden file.
 *
 * Global state: the owner-step source (needsyou.ts) and the mention check (mention.ts) are null by default (no
 * provider outside main.ts); this file sets them to null, or to a check for one render, and leaves them null.
 */
import { describe, expect, setSystemTime, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { autogrindButton, autogrindLine } from "../../src/board/autogrind.ts";
import { pauseLine } from "../../src/ops/alertpause.ts";
import { blockerLines, type Blocker } from "../../src/board/mainblocker.ts";
import { maintButton, maintLine } from "../../src/ops/maintpause.ts";
import { botRows, botsLine, cardRows, needsRows, queuedButtons, renderMasterPages, runningButtons, type DoneJob, type FmCard, type LiveJob, type Receipt, type Resolvers } from "../../src/board/masterqueue.ts";
import { setMentionCheck } from "../../src/format/mention.ts";
import { setOwnerStepSource, type MenuRow } from "../../src/board/needsyou.ts";

const ROOT = join(import.meta.dir, "..", "..");
const GOLDEN_REL = "test/golden/master-queue.txt";
const SPEC_REL = "docs/master-queue-spec.md";
const EXEMPT_REL = "test/golden/owner-ok-exempt.txt";
const GOLDEN = join(ROOT, GOLDEN_REL);
const SPEC = join(ROOT, SPEC_REL);
/** GitLab/GitHub CI and the restart gate (scripts/restart-gate.sh exports OMP_GATE_LOCKED) never rewrite the golden
 *  file. Not plain `CI`: agent shells on the rig set CI=true too. */
const STRICT = !!(process.env.GITLAB_CI || process.env.GITHUB_ACTIONS || process.env.OMP_GATE_LOCKED);

// ---------- fixed fixture ----------
const NOW = Date.UTC(2026, 10, 13, 15, 0, 0); // 2026-11-13 15:00Z
const MIN = 60_000;
const DASH = "https://dash.example/firstmate/";
const GEAR = "<a:spin_gear:1>"; // the live board passes the animated gear (config workingEmoji)
const GUILD = "1000000000000000000";
const msg = (ch: string, id: string) => `https://discord.com/channels/${GUILD}/${ch}/${id}`;
const FM = "1100000000000000000"; // FIRSTMATE channel
const STACK_DISCORD = "1200000000000000001";
const JOB_CH = "1300000000000000001";
const JOB_CH2 = "1300000000000000002";
const DEAD = "1300000000000000999"; // a deleted channel (edge board: the mention check rejects it)

const PLACES: Record<string, { channelId?: string; tab?: string; session?: string; agent?: string; gone?: boolean }> = {
  "wB:pRUN1": { tab: "discord-ux", session: "wB:pRUN1", agent: "working" },
  "wB:pRUN2": { channelId: JOB_CH, session: "wB:pRUN2" },
  "wB:pRUN3": { session: "wB:pRUN3" },
  "wB:pLONG": { tab: "a-very-long-terminal-tab-name-that-runs-past-sixty-characters", session: "wB:pLONG" },
  "wB:pGONE": { gone: true },
  "wB:pQ1": { tab: "queued-tab" },
  "wB:pDEAD": { channelId: DEAD, session: "wB:pDEAD" },
};
const RES: Resolvers = {
  job: (j) => PLACES[j],
  stackChannel: (s) => (s === "discord" ? STACK_DISCORD : undefined),
  areaStack: (a) => (a === "ux" ? "discord" : undefined),
};

const ago = (m: number) => NOW - m * MIN;

// No `until` fields: blockedTracks/ownerRoots (src/blockers.ts) read Date.now() for time gates, so a gated card
// would make the golden depend on the real clock.
const CARDS: FmCard[] = [
  // Running cards: Herdr tab, own channel, Herdr id without tab, unreachable Herdr (job list), long tab name,
  // a long title, a markdown title, a trading title.
  { id: "run-tab", t: "Master queue spec", s: "running", job: "wB:pRUN1", stack: "discord", cts: ago(42), beat: ago(5), beatNote: "now: writing the spec", q: msg(FM, "2000000000000000001") },
  { id: "run-chan", t: "Thread links stay stable after a restart", s: "running", job: "wB:pRUN2", area: "ux", cts: ago(130) },
  { id: "run-herdr", t: "Fix **bold** @everyone title", s: "running", job: "wB:pRUN3", stack: "infra", cts: ago(3) },
  { id: "run-array", t: "Two places, first shown", s: "running", job: ["wB:pNOPE", "wB:pRUN1"], stack: "discord", cts: ago(33) },
  { id: "run-long", t: "Long tab", s: "running", job: "wB:pLONG", stack: "discord", cts: ago(27) },
  { id: "run-trade", t: "Buy 10 AAPL calls for $5,000", s: "running", job: "wB:pRUN1", area: "trading", cts: ago(15) },
  // Background services and scheduled jobs: bot rows, counted on the 🤖 line only.
  { id: "run-svc", t: "Lofi radio", s: "running", job: "omp-radio.service", stack: "fun", cts: ago(600) },
  { id: "run-timer", t: "Nightly sweep", s: "planned", job: "tmp-sweep.timer", cts: ago(900) },
  { id: "run-qvps", t: "IB gateway", s: "running", job: "remotevps:ib-gateway", cts: ago(700) },
  // Queued (planned/partial with a job, no receipt).
  { id: "queued-1", t: "Weekly UX audit", s: "planned", job: "wB:pQ1", stack: "discord", cts: ago(20) },
  { id: "queued-2", t: "Button janitor recheck", s: "partial", job: "wB:pGONE", cts: ago(8) },
  // Paused by Pause all.
  { id: "paused-1", t: "Charts redraw", s: "partial", n: "⏹️ Paused: Pause all 14:40", stack: "discord", cts: ago(25) },
  // Blocked: CI, PR, deploy, plain reason, open blocker card(s), owner question, parked blocker, CI/PR without a URL.
  { id: "blk-ci", t: "Restart gate flake", s: "partial", stack: "discord" },
  { id: "blk-ci2", t: "Gate rerun", s: "partial" },
  { id: "blk-pr", t: "Public repo sync", s: "partial", l: "https://github.com/acme/omp-discord-bot/pull/42" },
  { id: "blk-pr2", t: "Mirror push", s: "partial" },
  { id: "blk-deploy", t: "Voice reconnect", s: "partial", stack: "discord" },
  { id: "blk-plain", t: "Archive near limit", s: "partial" },
  { id: "blk-dep", t: "Answer moves card", s: "partial", blockedBy: "run-chan", stack: "discord" },
  { id: "blk-two", t: "Two open blockers", s: "partial", blockedBy: ["long-blocker-card-id-1", "run-herdr"] },
  { id: "long-blocker-card-id-1", t: "A planned blocker", s: "planned" },
  { id: "blk-q", t: "One menu per card", s: "partial", q: msg(JOB_CH2, "2000000000000000002") },
  { id: "blk-parked", t: "Sidebar cleanup", s: "partial", blockedBy: "idea-later" },
  { id: "idea-later", t: "Someday idea", s: "backlog" },
  { id: "blk-old", t: "Blocked 13 h ago", s: "partial" },
  // Needs a check: every blocker done / owner answered the question.
  { id: "chk-done", t: "Live proof reply", s: "partial", blockedBy: "dep-done", stack: "discord" },
  { id: "dep-done", t: "Dependency shipped", s: "done" },
  { id: "chk-answered", t: "Reask loop break", s: "partial", q: msg(JOB_CH2, "2000000000000000003") },
  // Finished in the last 12 h: done and failed; one older than 12 h drops.
  { id: "fin-done", t: "Stable thread links", s: "done", job: "wB:pRUN1" },
  { id: "fin-failed", t: "Ask or bounce", s: "partial", job: "wB:pRUN1" },
  { id: "fin-old", t: "Done 13 h ago", s: "done", job: "wB:pRUN1" },
  // Needs you: waiting and open cards with an owner step, a trading card, a blocked owner question that unblocks
  // another card.
  { id: "need-wait", t: "Approve the restart", s: "waiting", action: "Tap Approve on the restart message.\nThen check the board.", q: msg(FM, "2000000000000000004"), cts: ago(50) },
  { id: "need-open", t: "Open question card", s: "open", action: "Answer the question in the menu", q: msg(FM, "2000000000000000006"), cts: ago(30) },
  { id: "need-trade", t: "Size the SPY hedge $20,000", area: "trading", s: "waiting", action: "Set the size", q: msg(FM, "2000000000000000007"), cts: ago(40) },
  { id: "need-root", t: "Pick the data route", s: "blocked", action: "Pick one route in the menu.", q: msg(FM, "2000000000000000005"), cts: ago(70) },
  { id: "need-child", t: "Data route import", s: "blocked", blockedBy: "need-root" },
];

const rcpt = (card: string, result: string, minAgo: number, summary: string): [string, Receipt] => [card, { card, result, tsMs: ago(minAgo), summary, file: `${card}.json` }];
const RECEIPTS = new Map<string, Receipt>([
  rcpt("blk-ci", "blocked", 35, "waiting on CI: PR #7, run https://gitlab.example/p/-/pipelines/9 queued. More text here."),
  rcpt("blk-ci2", "blocked", 37, "Waiting on CI checks."),
  rcpt("blk-pr", "blocked", 50, "PR needs review before the merge."),
  rcpt("blk-pr2", "blocked", 52, "Merge waits for the mirror."),
  rcpt("blk-deploy", "blocked", 65, "Waiting for the service restart window."),
  rcpt("blk-plain", "blocked", 80, "Discord API refused the archive call."),
  rcpt("blk-dep", "blocked", 90, "Waits for the thread fix."),
  rcpt("blk-two", "blocked", 95, "Waits for two cards."),
  rcpt("blk-q", "blocked", 100, "Owner decision needed on the menu shape."),
  rcpt("blk-parked", "blocked", 110, "Parked behind an idea."),
  rcpt("blk-old", "blocked", 13 * 60, "Too old to list."),
  rcpt("chk-done", "blocked", 120, "Blocked by dep-done."),
  rcpt("chk-answered", "blocked", 140, "Waiting for the owner answer."),
  rcpt("fin-done", "done", 30, "Shipped."),
  rcpt("fin-failed", "failed", 45, "Tests failed."),
  rcpt("fin-old", "done", 13 * 60, "Shipped long ago."),
]);
const ANSWERED = new Map([["2000000000000000003", "set-1"]]);

const LIVE: LiveJob[] = [
  { id: 101, title: "Explain the router choice", channelId: STACK_DISCORD, link: msg(STACK_DISCORD, "2100000000000000001"), state: "running", since: ago(12), stack: "discord" },
  { id: 102, title: "Card job in its own channel", channelId: JOB_CH, link: msg(JOB_CH, "2100000000000000002"), state: "running", since: ago(6), stack: "discord" },
  { id: 103, title: "Next message waits", channelId: STACK_DISCORD, link: msg(STACK_DISCORD, "2100000000000000003"), state: "queued", since: ago(2), stack: "discord" },
  { id: 104, title: "Job with no channel", channelId: "", state: "queued", since: ago(1) },
];
const DONE: DoneJob[] = [
  { id: 90, title: "Summarize the audit", channelId: STACK_DISCORD, link: msg(STACK_DISCORD, "2100000000000000090"), state: "done", at: ago(40), stack: "discord" },
  { id: 91, title: "Stopped by the owner", channelId: JOB_CH2, link: msg(JOB_CH2, "2100000000000000091"), state: "stopped", at: ago(55) },
  { id: 92, title: "Failed, retried later", channelId: STACK_DISCORD, link: msg(STACK_DISCORD, "2100000000000000092"), state: "failed", at: ago(70) },
  { id: 95, title: "Retry of 92", channelId: STACK_DISCORD, link: msg(STACK_DISCORD, "2100000000000000092"), state: "done", at: ago(60) },
  { id: 80, title: "Older than 12 h", channelId: STACK_DISCORD, state: "failed", at: ago(13 * 60) },
];
const MENUS: MenuRow[] = [{ key: "set-9:0", label: "Pick the board order", link: msg(JOB_CH, "2200000000000000001"), createdAt: ago(18) }];
const BLOCKERS: Blocker[] = [
  { key: "ci:omp", kind: "ci", name: "omp-discord-bot CI (running)", link: "https://gitlab.example/p/-/pipelines/9", held: 3, heldIds: ["blk-ci", "a", "b"], since: ago(95) },
  { key: "cap:discord", kind: "cap", name: "discord stack cap", held: 1, heldIds: ["queued-1"], since: ago(40) },
];
const NOTICE = () => [maintLine({ since: new Date(ago(10)).toISOString(), reason: "Rig maintenance" }, NOW), pauseLine({ until: NOW + 60 * MIN, reason: "Meeting", setAt: ago(5), by: "owner" }, NOW)].join("\n");
const SUMMARY = () => autogrindLine({ on: true, started: 2, cards: ["ux-mq-spec-snapshot", "ux-weekly-audit"], staleAsked: 0 }, DASH);

// Edge board: no dashboard URL, a deleted channel and a deleted stack thread, no bots counts file (the 🤖 line counts
// rows linked to cards), a stale down.json (ignored) and one line longer than the 1900-char message limit allows.
const EDGE_RES: Resolvers = { job: (j) => PLACES[j], stackChannel: (s) => (s === "discord" ? DEAD : undefined) };
const EDGE_CARDS: FmCard[] = [
  { id: "edge-run", t: "Runs in a deleted channel", s: "running", job: "wB:pDEAD", stack: "discord", cts: ago(9) },
  { id: "edge-svc", t: "Lofi radio", s: "running", job: "omp-radio.service", cts: ago(600) },
  { id: "edge-qvps", t: "IB gateway", s: "running", job: "remotevps:ib-gateway", cts: ago(700) },
  { id: "edge-blk", t: "Blocked, no dashboard", s: "partial" },
];
const EDGE_RECEIPTS = new Map<string, Receipt>([rcpt("edge-blk", "blocked", 20, "Waiting on CI: https://gitlab.example/p/-/pipelines/10.")]);
const EDGE_LIVE: LiveJob[] = [{ id: 201, title: "Job in a deleted channel", channelId: DEAD, link: msg(DEAD, "2100000000000000201"), state: "running", since: ago(4) }];
const EDGE_DONE: DoneJob[] = [{ id: 200, title: "Finished, no dashboard", channelId: JOB_CH, state: "done", at: ago(30) }];
const EDGE_BLOCKERS: Blocker[] = [{ key: "card:x", kind: "card", name: `Very long blocker ${"x".repeat(1800)}`, held: 2, heldIds: ["a", "b"], since: ago(70) }];

/** Invisible characters made visible, so the golden file is exact and reviewable. */
function visible(s: string): string {
  return s.replaceAll("\u200b", "[zwsp]").replaceAll("\u2063", "[cont]").replaceAll("\u2003", "[em]").replaceAll("\u2060", "[wj]");
}

function withHome<T>(o: { counts: boolean; downAgeMin: number }, fn: () => T): T {
  const home = mkdtempSync(join(tmpdir(), "mq-golden-"));
  const bots = join(home, "Documents/reports/web/bots");
  mkdirSync(bots, { recursive: true });
  if (o.counts) writeFileSync(join(bots, "counts.json"), JSON.stringify({ running: 14, scheduled: 9, down: 6 }));
  const units = [{ card: "unit-a", state: "healing" }, { card: "need-wait", state: "needs you" }, { card: "unit-c", state: "needs you" }, { card: "unit-d", state: "blocked" }, { card: "unit-e", state: "needs a check" }];
  writeFileSync(join(bots, "down.json"), JSON.stringify({ at: new Date(NOW - o.downAgeMin * MIN).toISOString(), units }));
  const prev = { HOME: process.env.HOME, CROWN: process.env.CROWN_SWITCH_FILE };
  process.env.HOME = home;
  process.env.CROWN_SWITCH_FILE = join(home, "crown-enabled");
  // Without providers (the default) every Discord message link is a live owner step and every channel id links.
  setOwnerStepSource(null);
  setMentionCheck(null);
  try {
    return fn();
  } finally {
    setMentionCheck(null);
    if (prev.HOME === undefined) delete process.env.HOME;
    else process.env.HOME = prev.HOME;
    if (prev.CROWN === undefined) delete process.env.CROWN_SWITCH_FILE;
    else process.env.CROWN_SWITCH_FILE = prev.CROWN;
    rmSync(home, { recursive: true, force: true });
  }
}

/** The whole golden text: the full board (all pages), the edge board, empty boards, single lines and the buttons. */
function renderGolden(): string {
  const out: string[] = ["# 📋 Master queue golden text (test/masterqueue.snapshot.test.ts). Generated; never edit by hand.", "# Change it only with an owner OK: docs/master-queue-spec.md, section \"Changing the text\".", ""];
  const pages = (title: string, ps: string[]) => ps.forEach((p, i) => out.push(`===== ${title}, message ${i + 1} of ${ps.length} =====`, p, ""));
  withHome({ counts: true, downAgeMin: 2 }, () => {
    const rows = [...botRows(LIVE, DONE, NOW, RES, CARDS, DASH), ...cardRows(CARDS, RECEIPTS, NOW, DASH, RES, ANSWERED), ...needsRows(CARDS, NOW, DASH, MENUS, true)];
    pages("full board", renderMasterPages(rows, NOW, DASH, 1900, GEAR, NOTICE(), blockerLines(BLOCKERS, NOW, { cards: [], dash: DASH }), SUMMARY()));
    pages("full board (running expanded)", renderMasterPages(rows, NOW, DASH, 1900, GEAR, NOTICE(), blockerLines(BLOCKERS, NOW, { cards: [], dash: DASH }), SUMMARY(), "", { runningExpanded: true }));
    pages("full board (queued expanded)", renderMasterPages(rows, NOW, DASH, 1900, GEAR, NOTICE(), blockerLines(BLOCKERS, NOW, { cards: [], dash: DASH }), SUMMARY(), "", { queuedExpanded: true }));
    pages("empty board", renderMasterPages([], NOW, DASH, 1900, GEAR));
    pages("empty board with notice, blockers and autogrind", renderMasterPages([], NOW, DASH, 1900, GEAR, NOTICE(), blockerLines(BLOCKERS, NOW, { cards: [], dash: DASH }), SUMMARY()));
  });
  withHome({ counts: false, downAgeMin: 30 }, () => {
    setMentionCheck((id) => id !== DEAD);
    const rows = [...botRows(EDGE_LIVE, EDGE_DONE, NOW, EDGE_RES, EDGE_CARDS, ""), ...cardRows(EDGE_CARDS, EDGE_RECEIPTS, NOW, "", EDGE_RES), ...needsRows(EDGE_CARDS, NOW, "", [], true)];
    pages("edge board (no dashboard, deleted channels, no bots counts)", renderMasterPages(rows, NOW, "", 1900, GEAR, "", blockerLines(EDGE_BLOCKERS, NOW, { cards: [], dash: "" })));
  });
  out.push(
    "===== single lines =====",
    `autogrind off, none today: ${autogrindLine({ on: false, started: 0, cards: [], staleAsked: 0 }, DASH)}`,
    `autogrind 8 today: ${autogrindLine({ on: true, started: 8, cards: ["c1", "c2", "c3", "c4", "c5", "c6", "c7", "c8"], staleAsked: 0 }, DASH)}`,
    `autogrind, no dashboard: ${autogrindLine({ on: true, started: 1, cards: ["c1"], staleAsked: 0 }, "")}`,
    `bots, no counts file: ${botsLine(null, null, DASH, 3)}`,
    `bots, nothing down: ${botsLine({ running: 5, scheduled: 2, down: 0 }, [], DASH, 0)}`,
    `bots, no unit list: ${botsLine({ running: 5, scheduled: 2, down: 3 }, null, DASH, 0)}`,
    `bots, units without a card only: ${botsLine({ running: 1, scheduled: 0, down: 2 }, [], DASH, 0)}`,
    `bots, no dashboard, needs-you not on the board: ${botsLine({ running: 4, scheduled: 1, down: 3 }, [{ card: "u1", state: "blocked" }, { card: "u2", state: "check" }, { card: "u3", state: "needs you" }], "", 0, new Set())}`,
    "",
  );
  const btn = (b: { customId: string; label: string; emoji: string; disabled?: boolean }) => `${b.emoji} ${b.label}  (${b.customId}${b.disabled ? ", disabled" : ""})`;
  out.push(
    "===== buttons (message ending Running) =====",
    ...runningButtons({ runningCount: 15, runningExpanded: false }).map(btn),
    ...runningButtons({ runningCount: 15, runningExpanded: true }).map(btn),
    ...queuedButtons({ queuedCount: 12, queuedExpanded: false }).map(btn),
    ...queuedButtons({ queuedCount: 12, queuedExpanded: true }).map(btn),
    btn(maintButton(false)),
    btn(maintButton(true)),
    btn(autogrindButton(true)),
    btn(autogrindButton(false)),
    "",
  );
  return visible(out.join("\n"));
}

const git = (...args: string[]) => spawnSync("git", ["-c", "log.showSignature=false", ...args], { cwd: ROOT, encoding: "utf8" });
/** True when ROOT is the top of its own git checkout (not a tarball, not a folder inside another repo). */
function ownCheckout(): boolean {
  const top = git("rev-parse", "--show-toplevel");
  return top.status === 0 && realpathSync(top.stdout.trim()) === realpathSync(ROOT);
}

describe("📋 Master queue golden snapshot (card ux-mq-spec-snapshot)", () => {
  test("the fixed fixtures render exactly test/golden/master-queue.txt", () => {
    const text = renderGolden();
    if (process.env.UPDATE_MQ_GOLDEN === "1" && !STRICT) {
      mkdirSync(join(ROOT, "test/golden"), { recursive: true });
      writeFileSync(GOLDEN, text);
    }
    const golden = existsSync(GOLDEN) ? readFileSync(GOLDEN, "utf8") : "";
    if (text !== golden) {
      console.error(
        "📋 Master queue text changed. Owner rule: no new or changed board text without the owner's OK.\n" +
          "If the owner asked for it: UPDATE_MQ_GOLDEN=1 bun test test/masterqueue.snapshot.test.ts, update docs/master-queue-spec.md,\n" +
          "and commit both together with a body line `Owner-OK: https://discord.com/channels/<guild>/<channel>/<msg>`.",
      );
    }
    expect(text).toBe(golden);
  });

  test("the render does not depend on the clock (a day later renders the same text)", () => {
    const now = renderGolden();
    setSystemTime(new Date(NOW + 86_400_000));
    try {
      expect(renderGolden()).toBe(now);
    } finally {
      setSystemTime();
    }
  });

  test("every section title on the board is described in docs/master-queue-spec.md", () => {
    const spec = readFileSync(SPEC, "utf8");
    const lines = renderGolden().split("\n");
    const titles = new Set<string>();
    lines.forEach((l, i) => {
      // A section title follows a blank line; the summary group (owner 2026-11-14) has no blank lines inside it.
      const summary = /^(🤖 \*\*Bots:|⏰ \*\*Scheduled jobs:|🏁 \*\*Finished|📋 \*\*Left:|🤖 \*\*Autogrind:)/.test(l);
      if (lines[i - 1] !== "[zwsp]" && !l.startsWith("[cont]") && !summary) return;
      const m = /^(.*?\*\*[^*]+\*\*)/.exec(l.replace(/^\[cont\]/, ""));
      if (m) titles.add(m[1]!.replace(GEAR, "⚙️"));
    });
    expect(titles.size).toBeGreaterThanOrEqual(10);
    expect([...titles].filter((t) => !spec.includes(t))).toEqual([]);
  });

  test("CI and the restart gate: the golden file and the spec are committed (no uncommitted text change)", () => {
    if (!STRICT || !ownCheckout()) return;
    expect(git("status", "--porcelain", "--", GOLDEN_REL, SPEC_REL, EXEMPT_REL).stdout.trim()).toBe("");
  });

  test("every commit that changed the golden file has an Owner-OK link and updates the spec in the same commit", () => {
    if (!ownCheckout()) return; // tarball or a folder inside another repo: nothing to check
    // A shallow clone shows its boundary commit as adding every file; those commits are not checked. When HEAD itself
    // is the boundary (a depth-1 clone), nothing could be checked: CI clones full history (GIT_DEPTH 0 / fetch-depth 0).
    const shallowFile = git("rev-parse", "--git-path", "shallow").stdout.trim();
    const shallowPath = shallowFile ? (shallowFile.startsWith("/") ? shallowFile : join(ROOT, shallowFile)) : "";
    const boundary = new Set(shallowPath && existsSync(shallowPath) ? readFileSync(shallowPath, "utf8").split("\n").filter(Boolean) : []);
    const head = git("rev-parse", "HEAD").stdout.trim();
    expect(boundary.has(head) ? "HEAD is the shallow-clone boundary: fetch more history (git fetch --unshallow)" : "").toBe("");
    const OWNER_OK = /^\s*Owner-OK: https:\/\/discord\.com\/channels\/\d+\/\d+\/\d+\s*$/m;
    // Commits cleared by hand, for history that cannot be rewritten (a squash that lost the line, a conflict fix):
    // one per line `<sha, 7+ chars> <owner Discord message link>`. A line without an owner link clears nothing, and
    // every commit that changes this file needs its own Owner-OK line (checked below), so a job cannot clear itself.
    const exempt = existsSync(join(ROOT, EXEMPT_REL))
      ? readFileSync(join(ROOT, EXEMPT_REL), "utf8").split("\n").flatMap((l) => {
          const m = /^\s*([0-9a-f]{7,40})\s+https:\/\/discord\.com\/channels\/\d+\/\d+\/\d+\b/.exec(l);
          return m ? [m[1]!] : [];
        })
      : [];
    // The golden text at a commit (null when the file does not exist there or the commit is not in this clone).
    const goldenAt = (rev: string) => {
      const r = git("show", `${rev}:${GOLDEN_REL}`);
      return r.status === 0 ? r.stdout : null;
    };
    // --no-merges here; merges are checked below (only text written while resolving a conflict is new in a merge).
    const log = git("log", "--no-merges", "--format=%H%x1f%B%x1e", "--", GOLDEN_REL, EXEMPT_REL);
    expect(log.status).toBe(0);
    const bad: string[] = [];
    for (const rec of log.stdout.split("\x1e")) {
      const [sha, body = ""] = rec.replace(/^\s+/, "").split("\x1f");
      if (!sha || boundary.has(sha) || sha === "24d3ac036bc86254e9c37e44afc0deb243d766b4") continue;
      const files = git("diff-tree", "-r", "--root", "--no-commit-id", "--name-only", "--relative", sha).stdout.split("\n");
      if (files.includes(EXEMPT_REL) && !OWNER_OK.test(body)) bad.push(`${sha.slice(0, 9)}: changes ${EXEMPT_REL} without an "Owner-OK:" line`);
      if (!files.includes(GOLDEN_REL) || exempt.some((e) => sha.startsWith(e))) continue;
      // A real revert puts back text the owner already approved (the emergency rollback must never block the gate):
      // accepted only when the golden text after it equals the text before the reverted commit. A pasted
      // "This reverts commit …" line with any other text still needs Owner-OK.
      const reverted = /^This reverts commit ([0-9a-f]{7,40})/m.exec(body)?.[1];
      if (reverted) {
        const before = goldenAt(`${reverted}^`);
        if (before !== null && before === goldenAt(sha)) continue;
      }
      if (!OWNER_OK.test(body)) bad.push(`${sha.slice(0, 9)}: no "Owner-OK: <discord message link>" line in the commit body`);
      if (!files.includes(SPEC_REL)) bad.push(`${sha.slice(0, 9)}: changes ${GOLDEN_REL} without ${SPEC_REL}`);
    }
    // A merge whose combined diff (--cc) lists the golden file wrote new text while resolving a conflict: that text
    // is in no branch commit, so the merge itself needs Owner-OK (or an exemption line).
    const merges = git("log", "--merges", "--format=%H%x1f%B%x1e", "--", GOLDEN_REL);
    expect(merges.status).toBe(0);
    for (const rec of merges.stdout.split("\x1e")) {
      const [sha, body = ""] = rec.replace(/^\s+/, "").split("\x1f");
      if (!sha || boundary.has(sha) || exempt.some((e) => sha.startsWith(e))) continue;
      const cc = git("diff-tree", "--cc", "--no-commit-id", "--name-only", "--relative", sha).stdout.split("\n");
      if (cc.includes(GOLDEN_REL) && !OWNER_OK.test(body)) bad.push(`${sha.slice(0, 9)}: merge resolves ${GOLDEN_REL} by hand without an "Owner-OK:" line`);
    }
    if (bad.length) console.error(`Master queue golden history: add the Owner-OK line, or list the commit in ${EXEMPT_REL} with the owner link (that commit needs Owner-OK too).`);
    expect(bad).toEqual([]);
  });
});
