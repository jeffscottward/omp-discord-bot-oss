import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NeedsYouBoard, type BoardChannel, type BoardMsg } from "../../src/board/needsyou.ts";
import { ageless, botRows, botsLine, BULK_MAX_AGE_MS, downUnits, cardRows, cutWords, dropMessages, whyLink, firstSentence, herdrPlace, jobPlace, needsRows, parseHerdrPanes, parseHerdrTabs, isMasterBoard, renderMasterPages, KEEP_FINISHED_MS, MasterQueueBoard, renderMaster, receiptBlockers, rowLine, GEAR_TOKEN, type FmCard, type LiveJob, type Receipt } from "../../src/board/masterqueue.ts";
import { ROW_WIDTH, visWidth } from "../../src/board/mqrow.ts";
import { JobQueue } from "../../src/jobs/queue.ts";

const DASH = "https://dash.example/reports/firstmate/";
const NOW = 1_800_000_000_000;
const MSG = "https://discord.com/channels/1/2/3";

describe("rows", () => {
  test("cards with a job: running, queued, finished in 24 h, failed receipt; trading titles hidden", () => {
    const cards: FmCard[] = [
      { id: "r1", t: "Build the board", s: "running", job: "wB:p1", src: MSG, cts: String(NOW - 600_000) },
      { id: "q1", t: "Queued work", s: "partial", job: "wB:p2", cts: NOW - 60_000 },
      { id: "d1", t: "Finished work", s: "done", job: "wB:p3", cts: NOW - 3600_000 },
      { id: "old", t: "Old work", s: "done", job: "wB:p4", cts: NOW - KEEP_FINISHED_MS - 1 },
      { id: "f1", t: "Failed work", s: "partial", job: "wB:p5", cts: NOW - 7200_000 },
      { id: "nojob", t: "No job field", s: "running" },
      { id: "tr", t: "Sell 100 XYZ acct 1234", area: "trading", s: "running", job: "wB:p6" },
    ];
    const receipts = new Map<string, Receipt>([["f1", { card: "f1", result: "failed", tsMs: NOW - 1800_000 }]]);
    const rows = cardRows(cards, receipts, NOW, DASH);
    const by = Object.fromEntries(rows.map((r) => [r.key, r]));
    expect(by["card:r1"]).toMatchObject({ state: "running", link: MSG, where: "terminal tab (Herdr not reachable)", at: NOW - 600_000 });
    expect(by["card:q1"]?.state).toBe("queued");
    expect(by["card:q1"]?.link).toBeUndefined(); // card mq-unified-rows: no source message -> plain name
    expect(by["card:d1"]?.state).toBe("done");
    expect(by["card:old"]).toBeUndefined();
    expect(by["card:f1"]).toMatchObject({ state: "failed", at: NOW - 1800_000 });
    expect(by["card:nojob"]).toBeUndefined();
    expect(by["card:tr"]?.title).toBe("tr");
  });

  test("blocked receipt (card fm-job-cap-ci-wait): the card keeps a ⛔ row with the worker's reason after the job is unlinked", () => {
    const why = "waiting on CI: PR #212, run https://github.com/o/r/actions/runs/1, 40 jobs queued ahead since 14:05Z";
    const cards: FmCard[] = [
      { id: "b1", t: "Vertex fix", s: "partial", cts: NOW - 60_000 },
      { id: "b2", t: "Old block", s: "partial", cts: NOW - 60_000 },
      { id: "tr", t: "Sell 100 XYZ", area: "trading", s: "partial" },
      { id: "p1", t: "Plain partial", s: "partial" },
      { id: "tc", t: "Vertex CI", area: "trading", s: "partial" },
      { id: "pl", t: "Re-queued by fm-spawn", s: "planned", job: "wB:p9" },
    ];
    const receipts = new Map<string, Receipt>([
      ["b1", { card: "b1", result: "blocked", tsMs: NOW - 600_000, summary: why }],
      ["b2", { card: "b2", result: "blocked", tsMs: NOW - KEEP_FINISHED_MS - 1, summary: why }],
      ["tr", { card: "tr", result: "blocked", tsMs: NOW - 600_000, summary: "sell 100 at $5" }],
      ["tc", { card: "tc", result: "blocked", tsMs: NOW - 600_000, summary: "waiting on CI: PR #7" }],
      ["pl", { card: "pl", result: "blocked", tsMs: NOW - 600_000, summary: why }],
    ]);
    const by = Object.fromEntries(cardRows(cards, receipts, NOW, DASH).map((r) => [r.key, r]));
    expect(by["card:b1"]).toMatchObject({ state: "blocked", where: "⛔ waiting on CI: PR #212, run 🔗, 40 jobs queued ahead since 14:05Z", at: NOW - 600_000 });
    // Active blocked cards never expire after KEEP_FINISHED_MS (12 h is strictly for finished done/failed rows).
    expect(by["card:b2"]).toMatchObject({ state: "blocked", where: "⛔ waiting on CI: PR #212, run 🔗, 40 jobs queued ahead since 14:05Z", at: NOW - KEEP_FINISHED_MS - 1 });
    expect(by["card:tr"]?.where).toBe("⛔ blocked");
    expect(by["card:p1"]).toBeUndefined();
    expect(by["card:tc"]?.where).toBe("⛔ waiting on CI: PR #7");
    expect(by["card:pl"]?.state).toBe("queued");
    const line = rowLine(by["card:b1"]!, NOW);
    expect(line).toContain("\u2003\u2003↳ 🧭 meta-dev stack\n\u2003\u2003↳ ⏳ [CI](<http");
  });

  test("a blocked card whose only blocker is parked (backlog) says 🗃️ parked, never 'blocker done' (card mainblocker-backlog)", () => {
    const cards: FmCard[] = [
      { id: "par", t: "Parent", s: "partial", blockedBy: ["kid"] },
      { id: "kid", t: "Mac part", s: "backlog" },
      { id: "par2", t: "Parent 2", s: "partial", blockedBy: ["kid", "run"] },
      { id: "run", t: "Running part", s: "running", job: "wB:p1" },
    ];
    const receipts = new Map<string, Receipt>([
      ["par", { card: "par", result: "blocked", tsMs: NOW - 600_000, summary: "waits for kid" }],
      ["par2", { card: "par2", result: "blocked", tsMs: NOW - 600_000, summary: "waits" }],
    ]);
    const by = Object.fromEntries(cardRows(cards, receipts, NOW, DASH).map((r) => [r.key, r]));
    expect(by["card:par"]?.where).toBe("🗃️ parked: kid");
    expect(by["card:par2"]?.where).toBe(`⛔ ${GEAR_TOKEN} [Running part](<${DASH}?item=run>)`);
  });

  test("blocked rows get their own section with the reason line; they are not counted as finished (card fm-job-cap-ci-wait)", () => {
    const pages = renderMasterPages([
      { key: "card:b1", title: "Vertex fix", where: "⛔ waiting on CI: PR #212, run 🔗, 40 jobs queued ahead since 14:05Z", state: "blocked", at: NOW - 600_000 },
      { key: "card:d1", title: "Done work", where: "💻", state: "done", at: NOW - 60_000 },
    ], NOW, DASH, 1900, "⚙️", "", [], "", "", { blockedExpanded: true });
    const text = pages.join("\n");
    expect(text).toContain("⛔ **Blocked** (1)");
    expect(text).toContain("⛔ waiting on CI: PR #212, run 🔗, 40 jobs queued ahead since 14:05Z");
    expect(text).toContain("🏁 **Finished, last 12 h:** 1 →");
  });

  test("blocked reason (card mq-blocked-reason-full): first sentence, ≤ 100 chars cut at a word, plus a why link to the receipt in the dashboard", () => {
    const long = "Local fix ready in worktree vertex-research-wt-dep63 (vinext 1.3 drops next/router from optimizer include; doctor pins synced and the lockfile matches). Commit is blocked because biome fails.";
    const cards: FmCard[] = [
      { id: "s1", t: "Short reason", s: "partial" },
      { id: "l1", t: "Long reason", s: "partial" },
    ];
    const receipts = new Map<string, Receipt>([
      ["s1", { card: "s1", result: "blocked", tsMs: NOW - 600_000, summary: "Fix pushed (ca2e1f41). CI run 4153 still waits on queued shards." }],
      ["l1", { card: "l1", result: "blocked", tsMs: NOW - 600_000, summary: long }],
    ]);
    const by = Object.fromEntries(cardRows(cards, receipts, NOW, DASH).map((r) => [r.key, r]));
    expect(by["card:s1"]).toMatchObject({ state: "blocked", where: "⛔ Fix pushed (ca2e1f41)", why: `${DASH}?item=s1&why=1&receipt=s1.json` });
    const line = rowLine(by["card:l1"]!, NOW);
    const detail = line.split("\n").at(-1)!;
    // The reason is cut at a word (no half word before "…") and the full text is one tap away.
    expect(detail.trim()).toBe(`↳ ⛔ [blocked](<${DASH}?item=l1&why=1&receipt=l1.json>)`); // the chip opens the full reason (link audit 2026-11-15)
    expect(line.split("\n")[0]).not.toContain("🗃️");
    // Uniform link rule (owner 2026-12-09): title links the card page; no Discord src -> no · [Chat], no duplicate · [Card].
    const firstLine = line.split("\n")[0]!;
    expect(firstLine).toContain(`](<${DASH}?item=l1>) · 10m`);
    expect(firstLine).not.toContain("[Card]");
    expect(detail).not.toContain("Commit is blocked");
    // No dashboard URL: no why link, the row still renders.
    expect(cardRows(cards, receipts, NOW, "").find((r) => r.key === "card:s1")?.why).toBeUndefined();
    // The why link opens the file the reason came from (its name may differ from the card id).
    const odd = cardRows([{ id: "a b", t: "x", s: "partial" }], new Map([["a b", { card: "a b", result: "blocked", tsMs: NOW - 1, summary: "y", file: "old name.json" }]]), NOW, DASH)[0];
    expect(odd?.why).toBe(`${DASH}?item=a%20b&why=1&receipt=old%20name.json`);
    expect(firstSentence("vinext 1.3 drops next/router. Then more.")).toBe("vinext 1.3 drops next/router");
    expect(cutWords("aaa bbb ccc", 8)).toBe("aaa bbb…");
    expect(cutWords("short", 100)).toBe("short");
  });

  test("blockedBy (card mq-blocked-reason-full): 'waits for <blocker title> (<state>)' instead of the receipt text", () => {
    const cards: FmCard[] = [
      { id: "dep", t: "Stock page quant data", s: "partial", blockedBy: ["ci-prio"] },
      { id: "dep2", t: "Two blockers", s: "partial", blockedBy: ["ci-prio", "gone-card", "Finished blocker"] },
      // A reverse `blocks` edge counts too (same resolver as the dashboard and fm-audit).
      { id: "dep3", t: "Blocked via blocks", s: "partial" },
      { id: "rev", t: "Reverse blocker", s: "running", blocks: "dep3" },
      { id: "ci-prio", t: "Vertex CI: deploys/live line first; cap Dependabot", s: "running" },
      { id: "done-card", t: "Finished blocker", s: "done" },
    ];
    const receipts = new Map<string, Receipt>([
      ["dep", { card: "dep", result: "blocked", tsMs: NOW - 600_000, summary: "waiting on CI: PR #158, run https://x/1, 1 run ahead." }],
      ["dep2", { card: "dep2", result: "blocked", tsMs: NOW - 600_000, summary: "blocked." }],
      ["dep3", { card: "dep3", result: "blocked", tsMs: NOW - 600_000, summary: "blocked." }],
    ]);
    const by = Object.fromEntries(cardRows(cards, receipts, NOW, DASH).map((r) => [r.key, r]));
    expect(by["card:dep"]).toMatchObject({ state: "blocked", where: `⛔ ${GEAR_TOKEN} [Vertex CI: deploys/live line first…](<${DASH}?item=ci-prio>)`, why: `${DASH}?item=dep&why=1&receipt=dep.json` });
    // Only open blockers are named (a title ref to a done card is cleared); a name that is not a card is never done.
    expect(by["card:dep2"]?.where).toBe(`⛔ ${GEAR_TOKEN} [Vertex CI: deploys/live line first…](<${DASH}?item=ci-prio>), ❔ gone-card`);
    expect(by["card:dep3"]?.where).toBe(`⛔ ${GEAR_TOKEN} [Reverse blocker](<${DASH}?item=rev>)`);
    // A blocker title cannot break the why link or ping anyone.
    const md = cardRows([{ id: "d3", t: "x", s: "partial", blockedBy: "mdb" }, { id: "mdb", t: "Fix [link](x) for <@123>", s: "running" }], new Map([["d3", { card: "d3", result: "blocked", tsMs: NOW - 1, summary: "b" }]]), NOW, DASH)[0]!.where;
    expect(md).not.toContain("<@");
    expect(md.match(/\[/g)?.length).toBe(1); // only the link itself, no brackets from the title
  });

  test("blocker done (card mq-blocked-reason-full): a dependent whose blockers are all done is 🔧 'blocker done; needs a check'", () => {
    const cards: FmCard[] = [
      { id: "dep", t: "Overseer section live", s: "partial", blockedBy: ["perf", "perf2"] },
      { id: "perf", t: "Dashboard perf", s: "done" },
      { id: "perf2", t: "Dashboard perf 2", s: "done" },
    ];
    const receipts = new Map<string, Receipt>([["dep", { card: "dep", result: "blocked", tsMs: NOW - 600_000, summary: "Section only in commit 19d9c33." }]]);
    const rows = cardRows(cards, receipts, NOW, DASH);
    expect(rows).toEqual([expect.objectContaining({ key: "card:dep", state: "check", where: "▶️ Restarting: blockers done", why: `${DASH}?item=dep&why=1&receipt=dep.json` })]);
    // A blocked receipt without blockers keeps its ⛔ reason (no blockers is not "blocker done").
    const plain = cardRows([{ id: "p", t: "p", s: "partial" }], new Map([["p", { card: "p", result: "blocked", tsMs: NOW - 1, summary: "waiting on CI." }]]), NOW, DASH)[0];
    expect(plain).toMatchObject({ state: "blocked", where: "⛔ waiting on CI" });
    const text = renderMasterPages(rows, NOW, DASH, 1900, "⚙️", "", [], "", "", { checkExpanded: true }).join("\n");
    expect(text).toContain("✅ 🔧 🔍 **Needs Check**\n");
    expect(text).not.toContain("Needs Check** (");
    expect(text).not.toContain("⛔ **Blocked**");
    // Owner 2026-11-13 (card mq-check-row-text): the ↳ line shows the check text, not the stack.
    // Uniform link rule (owner 2026-12-09): title links the card page; no Discord src -> no · [Chat].
    expect(text).toMatch(/✅ [^\n]*\]\(<https:\/\/dash\.example\/reports\/firstmate\/\?item=dep>\) · \d+[hm]\n\u2003\u2003↳ ▶️ Restarting: blockers done\n/);
    expect(text).not.toContain("🧭 firstmate stack");
    // Not counted as finished.
    expect(text).toContain("🏁 **Finished, last 12 h:** 0");
  });

  test("unblocked (card sweep-cap-handoff): a blocked receipt whose blocker edges were cleared leaves ⛔ Blocked", () => {
    // vertex-status-remove-unknown-enums (2026-11-15): receipt blocked by b1, the sweep cleared blockedBy at 20:02,
    // the board kept it under Blocked for 2 h. fm writes the receipt's blockedBy as a Python list text.
    const cards: FmCard[] = [
      { id: "enums", t: "Remove unknown enums", s: "partial" },
      { id: "b1", t: "B1 writers", s: "done" },
      { id: "still", t: "Still blocked", s: "partial", blockedBy: "b2" },
      { id: "b2", t: "B2", s: "running", job: "wB:p9" },
      { id: "ci", t: "CI wait", s: "partial" },
      { id: "ghost", t: "Unknown blocker id", s: "partial" },
    ];
    const receipts = new Map<string, Receipt>([
      ["enums", { card: "enums", result: "blocked", tsMs: NOW - 600_000, summary: "Not started: precondition unmet.", blockedBy: "['b1']" }],
      ["still", { card: "still", result: "blocked", tsMs: NOW - 600_000, summary: "waits.", blockedBy: ["b2"] }],
      ["ci", { card: "ci", result: "blocked", tsMs: NOW - 600_000, summary: "waiting on CI." }],
      ["ghost", { card: "ghost", result: "blocked", tsMs: NOW - 600_000, summary: "waits on gone.", blockedBy: "gone-card" }],
    ]);
    const by = Object.fromEntries(cardRows(cards, receipts, NOW, DASH).map((r) => [r.key, r]));
    expect(by["card:enums"]).toBeUndefined(); // no job, no edge: not Blocked (the queue starts it)
    expect(by["card:still"]).toMatchObject({ state: "blocked" }); // open edge: still Blocked
    expect(by["card:ci"]).toMatchObject({ state: "blocked", where: "⛔ waiting on CI" }); // named no card: reason row
    expect(by["card:ghost"]).toMatchObject({ state: "blocked" }); // named only a non-card: reason row as before
    const text = renderMasterPages(Object.values(by), NOW, DASH).join("\n");
    expect(text).not.toContain("Remove unknown enums");
    // Same card with a live job is a Running row, never Blocked.
    const run = cardRows([{ ...cards[0]!, s: "running", job: "wB:p1" }, cards[1]!], receipts, NOW, DASH);
    expect(run).toEqual([expect.objectContaining({ key: "card:enums", state: "running" })]);
    expect(receiptBlockers({ blockedBy: "['a', 'b'] " })).toEqual(["a", "b"]);
    expect(receiptBlockers({ blockedBy: "a,b" })).toEqual(["a", "b"]);
    expect(receiptBlockers({})).toEqual([]);
    expect(receiptBlockers({ blockedBy: "B1 writers, b2" })).toEqual(["B1 writers", "b2"]);
    // A receipt that names its blocker by title counts as cleared too (refs resolve like edges()).
    const byTitle = cardRows([cards[0]!, cards[1]!], new Map([["enums", { card: "enums", result: "blocked", tsMs: NOW - 600_000, summary: "x.", blockedBy: ["b1 WRITERS"] }]]), NOW, DASH);
    expect(byTitle).toEqual([]);
    // A blocker fm-autoclear dropped (cycle) never became an edge: the card keeps its ⛔ reason row.
    const dropped = cardRows([{ ...cards[0]!, n: "🧾 Receipt blocked: x. [dropped receipt blockedBy: b1 (closes a cycle: enums -> b1 (-> = blockedBy)), gone-z (not a card)]" }, cards[1]!], new Map([["enums", { card: "enums", result: "blocked", tsMs: NOW - 600_000, summary: "x.", blockedBy: ["b1"] }]]), NOW, DASH);
    expect(dropped).toEqual([expect.objectContaining({ key: "card:enums", state: "blocked" })]);
    // the mark cut at 300 chars (no closing bracket) still counts
    const cut = cardRows([{ ...cards[0]!, n: "🧾 Receipt blocked: x. [dropped receipt blockedBy: b1 (closes a cycle: enums -> b1 (-> = bl" }, cards[1]!], new Map([["enums", { card: "enums", result: "blocked", tsMs: NOW - 600_000, summary: "x.", blockedBy: ["b1"] }]]), NOW, DASH);
    expect(cut).toEqual([expect.objectContaining({ key: "card:enums", state: "blocked" })]);
  });

  test("bot jobs: live first, finished kept 24 h, a live id wins over its saved finish", () => {
    const live: LiveJob[] = [{ id: 7, title: "fix the bot", channelId: "c1", link: MSG, state: "running", since: NOW - 120_000 }];
    const rows = botRows(live, [
      { id: 5, title: "done job", channelId: "c2", state: "done", at: NOW - 3600_000 },
      { id: 6, title: "expired", channelId: "c2", state: "failed", at: NOW - KEEP_FINISHED_MS },
      { id: 7, title: "stale", channelId: "c1", state: "done", at: NOW - 10 },
    ], NOW);
    expect(rows.map((r) => [r.key, r.state])).toEqual([["job:7", "running"], ["job:5", "done"]]);
    expect(rows[0]!.where).toBe("<#c1>");
  });

  test("render: sections, finish time, stack tag, overflow count, empty state", () => {
    const sampleRows = [
      { key: "a", title: "Running one", link: MSG, where: "<#c1>", state: "running" as const, at: NOW - 300_000, stack: "trading" },
      { key: "b", title: "Waiting one", where: "<#c2>", state: "queued" as const, at: NOW - 60_000 },
      { key: "c", title: "Done one", where: "terminal tab “Build”", state: "done" as const, at: NOW - 3600_000 },
      { key: "d", title: "Broke", where: "<#c3>", state: "failed" as const, at: NOW - 60_000 },
    ];
    const text = renderMaster(sampleRows, NOW, DASH);
    expect(isMasterBoard(text)).toBe(true);
    expect(text).toContain("⚙️ **Running** (1)");
    expect(text).toContain(`trading 1 → [list](<${DASH}?tab=running>)`);
    expect(text).not.toContain("Running one");
    const expanded = renderMasterPages(sampleRows, NOW, DASH, 1900, "⚙️", "", [], "", "", { runningExpanded: true, queuedExpanded: true }).join("\n");
    expect(expanded).toContain(`⚙️🤖 Running one · 5m · [Chat](<${MSG}>)\n\u2003\u2003↳ 🧭 trading stack\n\u2003\u2003↳ 💬 <#c1>`);
    expect(text).toContain("⏳ **Queued** (1)");
    expect(text).toContain(`other 1 → [list](<${DASH}?tab=running>)`);
    expect(text).not.toContain("Waiting one");
    expect(expanded).toContain("1. ⏳ Waiting one · ⏳ 1m\n\u2003\u2003↳ 💬 <#c2>");
    expect(text).toContain("🏁 **Finished, last 12 h:** 2 (⚠️ 1 failed or stopped)");
    expect(text).not.toContain("Done one");
    // Multi-page overflow with expanded queued rows (both Running and Queued fold to 1 line by default, card master-queue-show-hide-all).
    const many = Array.from({ length: 80 }, (_, i) => ({ key: `k${i}`, title: `Job number ${i} with a fairly long title`, where: "<#c>", state: "queued" as const, at: NOW - i }));
    // Owner 2026-10-24: every row shown when expanded, no "+N more"; long boards continue in more messages.
    const pages = renderMasterPages(many, NOW, DASH, 1900, "⚙️", "", [], "", "", { queuedExpanded: true });
    expect(pages.length).toBeGreaterThan(1);
    for (const p of pages) { expect(p.length).toBeLessThanOrEqual(1900); expect(isMasterBoard(p)).toBe(true); }
    const all = pages.join("\n");
    for (let i = 0; i < 80; i++) expect(all).toContain(`Job number ${i} with`);
    expect(all).not.toContain("more on the dashboard");
    expect(all).not.toContain("(continued)"); // owner 2026-11-03
    // Owner 2026-11-03: no blank gap where a page starts (mark inside the first line, no spacer line first),
    // except a page that opens with 📊 Stats: it keeps one blank line above (owner 2026-11-14, msg 1450000000796917760).
    for (const p of pages.slice(1)) {
      const [first, second] = p.split("\n");
      if (first!.replace(/[\u200b\u2063\s]/g, "") === "") expect(second).toContain("📊 **Stats**");
    }
    const statsPage = pages.find((p) => p.includes("📊 **Stats**") && !p.startsWith("━"));
    if (statsPage && statsPage.split("\n")[1]?.includes("📊 **Stats**")) expect(statsPage.split("\n")[0]).toBe("\u2063\u200b");
    expect(renderMaster([], NOW, DASH)).toContain("No jobs queued, running or finished");
  });
});

/** Discord snowflake id created at `ms` (sequence `n`), as bulk delete needs. */
const snowflake = (ms: number, n: number) => String((BigInt(ms - 1_420_070_400_000) << 22n) + BigInt(n));

/** Fake channel: list is newest-first, like Discord. `snowAt`: ids are snowflakes created at that time. */
function fakeChannel(botId: string, snowAt?: number) {
  const list: BoardMsg[] = [];
  let n = 0;
  const mk = (content: string, author = botId): BoardMsg => {
    const m: BoardMsg = {
      id: snowAt === undefined ? String(++n) : snowflake(snowAt, ++n),
      content,
      author: { id: author },
      edit: async (o) => void (m.content = o.content),
      delete: async () => void (list.includes(m) && list.splice(list.indexOf(m), 1)),
    };
    return m;
  };
  const sends: { flags?: number }[] = [];
  const ch: BoardChannel = {
    send: async (o) => {
      sends.push({ flags: o.flags });
      const m = mk(o.content);
      list.unshift(m);
      return m;
    },
    messages: { fetch: async () => new Map(list.map((m) => [m.id, m])) },
  };
  const post = (content: string, author: string) => list.unshift(mk(content, author));
  return { ch, list, post, sends };
}

describe("MasterQueueBoard", () => {
  test("keeps one board at the bottom (the ⏳ Queue box may sit below), edits changed pages in place, moves below new messages, keeps finished jobs across a restart", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mq-"));
    const items = join(dir, "items.json");
    mkdirSync(join(dir, "receipts"));
    writeFileSync(items, JSON.stringify({ items: [{ id: "side", t: "Side session job", s: "running", job: "wB:p9", cts: NOW - 60_000 }] }));
    const f = fakeChannel("bot");
    f.post("📋 **Master queue** old", "bot");
    let live: LiveJob[] = [{ id: 1, title: "owner task", channelId: "c1", link: MSG, state: "running", since: NOW - 60_000 }];
    const opts = {
      getChannel: async () => f.ch,
      botId: () => "bot",
      jobs: () => live,
      mayBeBelow: (m: { content: string }) => m.content.startsWith("⏳ **Queue"),
      itemsFile: items,
      receiptsDir: join(dir, "receipts"),
      stateFile: join(dir, "mq.json"),
      dash: DASH,
      log: () => {},
      now: () => NOW,
    };
    const b = new MasterQueueBoard(opts);
    b.onQueueChange();
    await b.refresh();
    expect(f.list.filter((m) => isMasterBoard(m.content)).length).toBe(2);
    // Collapsed by default (card discord-queue-collapse): summary line with counts instead of individual running rows.
    expect(f.list[1]!.content).toContain("⚙️ **Running** (2)");
    expect(f.list[1]!.content).toContain(`meta-dev 1 · other 1 · 🖥️ 1 rig → [list](<${DASH}?tab=running>)`);
    expect(f.list[1]!.content).not.toContain("owner task");
    // Rows change while the board is at the bottom (the ⏳ Queue box may sit below): the changed page is edited in
    // place; nothing is posted or deleted (owner 2026-11-18, card master-queue-rate-limit-fix).
    let edits = 0;
    for (const m of f.list) { const e = m.edit; m.edit = async (o) => (edits++, e(o)); }
    f.post("⏳ **Queue**", "bot");
    const boardIds = f.list.filter((m) => isMasterBoard(m.content)).map((m) => m.id);
    const sent = f.sends.length;
    live = [];
    b.finished(1, "done", { title: "owner task", channelId: "c1", link: MSG });
    await b.refresh();
    expect(edits).toBeGreaterThan(0);
    expect(f.sends.length).toBe(sent);
    expect(f.list.filter((m) => isMasterBoard(m.content)).map((m) => m.id)).toEqual(boardIds);
    expect(f.list[0]!.content).toBe("⏳ **Queue**");
    expect(f.list.some((m) => m.content.includes("🏁 **Finished, last 12 h:** 1"))).toBe(true);

    // Owner writes: the board moves back to the bottom as fresh silent posts; the old pages are gone.
    f.post("hi", "owner");
    await b.refresh(true);
    expect(isMasterBoard(f.list[0]!.content)).toBe(true);
    expect(f.list.filter((m) => isMasterBoard(m.content)).length).toBe(2);
    expect(f.list.some((m) => boardIds.includes(m.id))).toBe(false);
    expect(f.sends.at(-1)!.flags! & 4096).toBe(4096);

    // Restart: the finished job is still listed (state file).
    const b2 = new MasterQueueBoard(opts);
    expect(b2.rows().some((r) => r.key === "job:1" && r.state === "done")).toBe(true);
  });

  test("same rows: nothing written for stamp or elapsed-time changes within 10 min; after 10 min an in-place edit", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mq-"));
    mkdirSync(join(dir, "receipts"));
    const items = join(dir, "items.json");
    writeFileSync(items, JSON.stringify({ items: [] }));
    const f = fakeChannel("bot");
    let now = NOW;
    const b = new MasterQueueBoard({
      getChannel: async () => f.ch,
      botId: () => "bot",
      jobs: () => [{ id: 1, title: "owner task", channelId: "c1", link: MSG, state: "queued", since: NOW - 60_000 }],
      mayBeBelow: () => false,
      itemsFile: items,
      receiptsDir: join(dir, "receipts"),
      stateFile: join(dir, "mq.json"),
      dash: DASH,
      log: () => {},
      now: () => now,
    });
    await b.refresh();
    await b.toggleSection("queued", "show");
    const ids = f.list.map((m) => m.id);
    let edits = 0;
    for (const m of f.list) { const e = m.edit; m.edit = async (o) => (edits++, e(o)); }
    const sent = f.sends.length;
    now += 2_000;
    await b.refresh();
    expect(edits).toBe(0);
    now += 300_001;
    await b.refresh();
    expect(edits).toBe(0); // only "1m" -> "6m" changed: nothing written yet
    now += 300_000;
    await b.refresh();
    expect(edits).toBeGreaterThan(0); // after 10 min the elapsed time is refreshed by an edit in place
    expect(f.sends.length).toBe(sent);
    expect(f.list.map((m) => m.id)).toEqual(ids);
    // The head (first page) and foot (last page) `updated` stamps are rewritten together and show the new time.
    const stamps = f.list.flatMap((m) => [...m.content.matchAll(/ · updated <t:(\d+):t>/g)].map((x) => Number(x[1])));
    expect(stamps.length).toBe(2);
    expect(new Set(stamps)).toEqual(new Set([Math.floor(now / 1000)]));
  });

  test("forced refresh with the board at the bottom and nothing changed writes nothing (card master-queue-rate-limit-fix)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mq-"));
    mkdirSync(join(dir, "receipts"));
    const items = join(dir, "items.json");
    writeFileSync(items, JSON.stringify({ items: [] }));
    const f = fakeChannel("bot");
    let now = NOW;
    const b = new MasterQueueBoard({
      getChannel: async () => f.ch, botId: () => "bot", mayBeBelow: () => false, log: () => {}, now: () => now,
      jobs: () => [{ id: 1, title: "owner task", channelId: "c1", link: MSG, state: "running", since: NOW - 60_000 }],
      itemsFile: items, receiptsDir: join(dir, "receipts"), stateFile: join(dir, "mq.json"), dash: DASH,
    });
    await b.refresh();
    const ids = f.list.map((m) => m.id);
    let edits = 0, deletes = 0;
    for (const m of f.list) { const e = m.edit, d = m.delete; m.edit = async (o) => (edits++, e(o)); m.delete = async () => (deletes++, d()); }
    const sent = f.sends.length;
    // e.g. fm-clean already removed the message that asked for the move: the board is still at the bottom. Only the
    // `updated` time differs (5 s later); that alone writes nothing.
    now += 5_000;
    await b.refresh(true);
    expect([edits, deletes, f.sends.length - sent]).toEqual([0, 0, 0]);
    expect(f.list.map((m) => m.id)).toEqual(ids);
    rmSync(dir, { recursive: true, force: true });
  });

  test("a change on a middle page edits that page and the two pages with the updated time, nothing else", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mq-"));
    mkdirSync(join(dir, "receipts"));
    const items = join(dir, "items.json");
    writeFileSync(items, JSON.stringify({ items: [] }));
    const f = fakeChannel("bot");
    let live: LiveJob[] = Array.from({ length: 60 }, (_, i) => ({ id: i + 1, title: `task ${String(i).padStart(2, "0")} aaaa`, channelId: "c1", link: MSG, state: "queued" as const, since: NOW - 60_000 }));
    const b = new MasterQueueBoard({
      getChannel: async () => f.ch, botId: () => "bot", jobs: () => live, mayBeBelow: () => false, log: () => {}, now: () => NOW,
      itemsFile: items, receiptsDir: join(dir, "receipts"), stateFile: join(dir, "mq.json"), dash: DASH,
    });
    await b.refresh();
    await b.toggleSection("queued", "show");
    const pages = f.list.filter((m) => isMasterBoard(m.content)).reverse(); // page order
    expect(pages.length).toBeGreaterThanOrEqual(4);
    const mid = pages.findIndex((m, i) => i > 0 && i < pages.length - 1 && !m.content.includes(" · updated <t:"));
    const target = live.find((j) => pages[mid]!.content.includes(j.title))!;
    const edited: number[] = [];
    pages.forEach((m, i) => { const e = m.edit; m.edit = async (o) => (edited.push(i), e(o)); });
    const sent = f.sends.length;
    // Same length: no row moves to another page.
    live = live.map((j) => (j.id === target.id ? { ...j, title: j.title.replace("aaaa", "bbbb") } : j));
    await b.refresh();
    expect(edited.sort((x, y) => x - y)).toEqual([0, mid, pages.length - 1]);
    expect(f.sends.length).toBe(sent);
    expect(pages[mid]!.content).toContain(target.title.replace("aaaa", "bbbb"));
    rmSync(dir, { recursive: true, force: true });
  });

  test("a failed edit or a page deleted by hand reposts the whole board", async () => {
    for (const how of ["edit fails", "page gone"] as const) {
      const dir = mkdtempSync(join(tmpdir(), "mq-"));
      mkdirSync(join(dir, "receipts"));
      const items = join(dir, "items.json");
      writeFileSync(items, JSON.stringify({ items: [] }));
      const f = fakeChannel("bot");
      let live: LiveJob[] = [{ id: 1, title: "owner task", channelId: "c1", link: MSG, state: "queued", since: NOW - 60_000 }];
      const b = new MasterQueueBoard({
        getChannel: async () => f.ch, botId: () => "bot", jobs: () => live, mayBeBelow: () => false, log: () => {}, now: () => NOW,
        itemsFile: items, receiptsDir: join(dir, "receipts"), stateFile: join(dir, "mq.json"), dash: DASH,
      });
      await b.refresh();
      await b.toggleSection("queued", "show");
      const old = f.list.filter((m) => isMasterBoard(m.content));
      expect(old.length).toBe(2);
      if (how === "edit fails") for (const m of old) m.edit = async () => { throw new Error("Unknown Message"); };
      else f.list.splice(f.list.indexOf(old[0]!), 1); // the last page (newest) was deleted by hand; nothing else changed
      if (how === "edit fails") live = [{ ...live[0]!, title: "renamed task" }];
      await b.refresh();
      const fresh = f.list.filter((m) => isMasterBoard(m.content));
      expect(fresh.length).toBe(2);
      expect(fresh.some((m) => old.includes(m))).toBe(false);
      expect(f.list[0]!).toBe(fresh[0]!);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a move removes the old pages with one bulkDelete call; a failed bulk call falls back to one delete per page", async () => {
    for (const bulkFails of [false, true]) {
      const dir = mkdtempSync(join(tmpdir(), "mq-"));
      mkdirSync(join(dir, "receipts"));
      const items = join(dir, "items.json");
      writeFileSync(items, JSON.stringify({ items: [] }));
      const f = fakeChannel("bot", NOW);
      const bulk: string[][] = [];
      f.ch.bulkDelete = async (ids) => {
        bulk.push([...ids].sort());
        if (bulkFails) throw new Error("Missing Permissions");
        for (const id of ids) if (f.list.some((m) => m.id === id)) f.list.splice(f.list.findIndex((m) => m.id === id), 1);
      };
      const b = new MasterQueueBoard({
        getChannel: async () => f.ch, botId: () => "bot", mayBeBelow: () => false, log: () => {}, now: () => NOW,
        jobs: () => [{ id: 1, title: "owner task", channelId: "c1", link: MSG, state: "running", since: NOW - 60_000 }],
        itemsFile: items, receiptsDir: join(dir, "receipts"), stateFile: join(dir, "mq.json"), dash: DASH,
      });
      await b.refresh();
      const old = f.list.filter((m) => isMasterBoard(m.content));
      expect(old.length).toBe(2);
      let deletes = 0;
      for (const m of old) { const d = m.delete; m.delete = async () => (deletes++, d()); }
      f.post("hi", "owner");
      await b.refresh(true);
      expect(bulk).toEqual([old.map((m) => m.id).sort()]);
      expect(deletes).toBe(bulkFails ? 2 : 0);
      expect(isMasterBoard(f.list[0]!.content)).toBe(true);
      expect(f.list.filter((m) => isMasterBoard(m.content)).length).toBe(2);
      expect(f.list.some((m) => old.includes(m))).toBe(false);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("dropMessages: one bulk call only for 2 or more snowflake ids younger than 13 days; single, old or plain ids get delete()", async () => {
    const run = async (ids: string[]) => {
      const del: string[] = [];
      const bulk: string[][] = [];
      const ch: BoardChannel = { send: async () => { throw new Error("unused"); }, messages: { fetch: async () => new Map() }, bulkDelete: async (x) => void bulk.push(x) };
      await dropMessages(ch, ids.map((id) => ({ id, content: "", author: { id: "bot" }, edit: async () => {}, delete: async () => void del.push(id) })), NOW);
      return { del, bulk };
    };
    const a = snowflake(NOW - 60_000, 1), b = snowflake(NOW - 60_000, 2), old = snowflake(NOW - BULK_MAX_AGE_MS - 1, 3);
    expect(await run([a, b])).toEqual({ del: [], bulk: [[a, b]] });
    expect(await run([a])).toEqual({ del: [a], bulk: [] });
    expect(await run([a, b, old])).toEqual({ del: [old], bulk: [[a, b]] });
    expect(await run(["1", "2"])).toEqual({ del: ["1", "2"], bulk: [] });
    // >100 young IDs: chunks in 100s; 1-item tail falls back to delete(); duplicates removed before bulkDelete.
    const ids101 = Array.from({ length: 101 }, (_, i) => snowflake(NOW - 60_000, i + 10));
    const res101 = await run([...ids101, ids101[0]!]);
    expect(res101.bulk.map((g) => g.length)).toEqual([100]);
    expect(res101.del).toEqual([ids101[100]!]);
    // Partial bulkDelete failure: only failed slice falls back to individual delete(), not already-deleted slice 1.
    const ids105 = Array.from({ length: 105 }, (_, i) => snowflake(NOW - 60_000, i + 200));
    const delPartial: string[] = [];
    let call = 0;
    const chPartial: BoardChannel = {
      send: async () => { throw new Error("unused"); },
      messages: { fetch: async () => new Map() },
      bulkDelete: async () => { if (++call === 2) throw new Error("transient"); },
    };
    await dropMessages(chPartial, ids105.map((id) => ({ id, content: "", author: { id: "bot" }, edit: async () => {}, delete: async () => void delPartial.push(id) })), NOW);
    expect(delPartial).toEqual(ids105.slice(100));
  });
});

describe("card board-minute-repost: ageless", () => {
  test("ages after ⏳, ⏱️ and 'on' are ignored like plain ages; real changes are not", () => {
    const head = "rule\nhead\n";
    const a = `${head}1. ⏳ [job](<x>) · ⏳ 3m\n🚧 **1.** x · planned · ⛔ 2 jobs · ⏱️ 4h 58m → [Card](<y>)\n🤖 bot · on 3h\n⚙ run · 6m`;
    const b = `${head}1. ⏳ [job](<x>) · ⏳ 4m\n🚧 **1.** x · planned · ⛔ 2 jobs · ⏱️ 4h 59m → [Card](<y>)\n🤖 bot · on 4h\n⚙ run · 7m`;
    expect(ageless(a)).toBe(ageless(b));
    expect(ageless(a)).not.toBe(ageless(b.replace("⛔ 2 jobs", "⛔ 3 jobs")));
  });
  test("a queued row's minute tick does not repost the board", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mq-"));
    mkdirSync(join(dir, "receipts"));
    const items = join(dir, "items.json");
    writeFileSync(items, JSON.stringify({ items: [] }));
    const f = fakeChannel("bot");
    let now = NOW;
    const b = new MasterQueueBoard({
      getChannel: async () => f.ch,
      botId: () => "bot",
      jobs: () => [{ id: 1, title: "owner task", channelId: "c1", link: MSG, state: "queued", since: NOW - 60_000 }],
      mayBeBelow: () => false,
      itemsFile: items,
      receiptsDir: join(dir, "receipts"),
      stateFile: join(dir, "mq.json"),
      dash: DASH,
      log: () => {},
      now: () => now,
    });
    await b.refresh();
    await b.toggleSection("queued", "show");
    const board = f.list[1]!;
    expect(board.content).toContain("⏳ 1m");
    now += 120_000;
    await b.refresh();
    expect(f.list[1]!.id).toBe(board.id); // "⏳ 1m" -> "⏳ 3m" only: no repost
  });
});

test("JobQueue onSettled reports each started job once with its result, before onDone", async () => {
  const q = new JobQueue<{ ok: boolean }>(2);
  const seen: string[] = [];
  q.onSettled = (j, r, e) => seen.push(`${j.id}:${e ? "err" : r?.ok}`);
  const done = Promise.withResolvers<void>();
  let left = 2;
  const onDone = () => {
    seen.push("onDone");
    if (--left === 0) done.resolve();
  };
  q.enqueue({ key: "a", label: "a", run: async () => ({ ok: true }), onDone });
  q.enqueue({ key: "b", label: "b", run: async () => { throw new Error("x"); }, onDone });
  await done.promise;
  expect(seen.filter((s) => s !== "onDone").sort()).toEqual(["1:true", "2:err"]);
  expect(seen.indexOf("1:true")).toBeLessThan(seen.lastIndexOf("onDone"));
});

describe("plain-English job place (owner 2026-10-23)", () => {
  test("no raw Herdr ids; channel link, stack channel, indented second line", async () => {
    const { jobPlace, rowLine } = await import("../../src/board/masterqueue.ts");
    expect(jobPlace("wB:pMC", { job: () => ({ gone: true }) })).toBe("closed tab");
    // No Herdr answer: never claim the tab is closed (owner 2026-10-24, live pane wB:pPV showed "closed tab").
    expect(jobPlace("wB:pMC")).toBe("terminal tab (Herdr not reachable)");
    expect(jobPlace("wB:pMC", { job: () => ({ channelId: "42", tab: "X" }) })).toBe("<#42>");
    expect(jobPlace("wB:pMC", { job: () => ({ tab: "Build" }) })).toBe("Build");
    expect(jobPlace(["kb-ig-daily-retry.timer", "wB:p1"])).toBe("background service kb-ig-daily-retry");
    expect(jobPlace([])).toBe("no job recorded");
    expect(jobPlace("kb-ig-daily-retry.timer")).toBe("background service kb-ig-daily-retry");
    const rows = cardRows([{ id: "c1", t: "Fix", job: "wB:pMC", s: "running", stack: "infra" }], new Map(), NOW, DASH, { job: () => ({ channelId: "7" }), stackChannel: () => "9" });
    const line = rowLine(rows[0]!, NOW);
    expect(line).not.toContain("wB:pMC");
    expect(line).toContain("\n\u2003\u2003↳ 🧭 <#9>\n\u2003\u2003↳ 💬 <#7>");
  });
  test("a card without `stack` gets its area's stack, else meta-dev (owner 2026-10-24 addendum; card firstmate-stack-no-jobs)", () => {
    const threads: Record<string, string> = { infra: "9", "meta-dev": "5" };
    const res = { job: () => ({ channelId: "7" }), stackChannel: (s: string) => threads[s], areaStack: (a: string) => (a.toLowerCase() === "discord" ? "infra" : undefined) };
    const rows = cardRows([
      { id: "a", t: "A", job: "wB:p1", s: "running", area: "Discord" },
      { id: "b", t: "B", job: "wB:p2", s: "running", area: "Something" },
      { id: "c", t: "C", job: "wB:p3", s: "running", area: "Discord", stack: "kb" },
    ], new Map(), NOW, DASH, res);
    expect(rows.map((r) => r.stack)).toEqual(["infra", "meta-dev", "kb"]);
    expect(rowLine(rows[0]!, NOW)).toContain("🧭 <#9>\n\u2003\u2003↳ 💬 <#7>");
    expect(rowLine(rows[1]!, NOW)).toContain("🧭 <#5>\n\u2003\u2003↳ 💬 <#7>");
  });
  test("live Herdr pane without a mirror entry names its tab; closed only when Herdr lacks the id (mq-live-tab)", () => {
    const panes = parseHerdrPanes(JSON.stringify({ result: { panes: [{ pane_id: "wB:pPV", tab_id: "wB:tBP", label: "OMP" }, { pane_id: "wB:pX1", tab_id: "wB:tT2" }, { pane_id: "wB:pX2", tab_id: "wB:tT2" }, { bogus: 1 }] } }))!;
    const tabs = parseHerdrTabs(JSON.stringify({ result: { tabs: [{ tab_id: "wB:tBP", label: "📈 vertex-phases" }, { tab_id: "wB:tT2", label: "Split" }] } }))!;
    expect(panes).toHaveLength(3);
    expect(parseHerdrPanes("not json")).toBeNull();
    expect(parseHerdrTabs(JSON.stringify({ result: {} }))).toBeNull();
    expect(herdrPlace("wB:pPV", panes, tabs)).toEqual({ tab: "📈 vertex-phases", session: "wB:pPV" });
    expect(herdrPlace("wB:tBP", panes, tabs)).toEqual({ tab: "📈 vertex-phases", session: "wB:pPV" }); // one-pane tab = that pane
    expect(herdrPlace("📈 vertex-phases", panes, tabs)).toEqual({ tab: "📈 vertex-phases", session: "wB:pPV" });
    expect(herdrPlace("wB:tT2", panes, tabs)).toEqual({ tab: "Split", session: "wB:tT2" });
    expect(herdrPlace("wB:pGONE", panes, tabs)).toEqual({ gone: true });
    expect(herdrPlace("free text", panes, tabs)).toBeUndefined();
    const res = { job: (j: string) => herdrPlace(j, panes, tabs) };
    expect(jobPlace("wB:pPV", res)).toBe("📈 vertex-phases");
    expect(jobPlace("wB:pGONE", res)).toBe("closed tab");
  });
  test("cards on one live pane: every row shows the first row's channel link (owner 2026-11-02)", () => {
    const panes = [{ pane_id: "wB:pPV", tab_id: "wB:tBP" }];
    const tabs = [{ tab_id: "wB:tBP", label: "📈 vertex-phases" }];
    const res = { job: (j: string) => herdrPlace(j, panes, tabs) };
    const rows = cardRows([
      { id: "vertex-phases", t: "Vertex phases", job: "wB:pPV", s: "running" },
      { id: "master-rules-vertex", t: "Master rules in Vertex", job: "📈 vertex-phases", s: "running" },
      { id: "third", t: "Third on same pane", job: "wB:pPV", s: "running" },
      { id: "other", t: "Other", job: "wB:pGONE", s: "running" },
      { id: "other2", t: "Other 2", job: "wB:pGONE", s: "running" },
    ], new Map(), NOW, DASH, res);
    expect(rows.map((r) => r.where)).toEqual(["📈 vertex-phases", "📈 vertex-phases", "📈 vertex-phases", "closed tab", "closed tab"]);
    // A blocked card listed first must not own the session (review finding), while still appearing as a blocked row.
    const rows2 = cardRows([
      { id: "b", t: "Blocked first", job: "wB:pPV", s: "blocked", action: "Do the step" },
      { id: "r", t: "Running", job: "wB:pPV", s: "running" },
    ], new Map(), NOW, DASH, res);
    expect(rows2.filter((r) => r.state === "running").map((r) => r.where)).toEqual(["📈 vertex-phases"]);
    expect(rows2.find((r) => r.key === "card:b")).toMatchObject({ state: "blocked", where: "⛔ blocked" });
    expect(jobPlace("wB:pX", { job: () => ({ session: "wB:pX" }) })).toBe("terminal tab");
    expect(rows.map((r) => rowLine(r, NOW)).join("\n")).not.toContain("same session as");
  });
});

describe("bots section (owner 2026-10-24)", () => {
  test("service/timer/remotevps cards leave Running and list under 🤖 Bots", async () => {
    const { renderMaster } = await import("../../src/board/masterqueue.ts");
    const rows = cardRows([
      { id: "b1", t: "Discord bot", job: "omp-discord-bot.service", s: "running" },
      { id: "b2", t: "Copier", job: ["remotevps:copytrade-copier.timer"], s: "running" },
      { id: "j1", t: "Real job", job: "wB:p1", s: "running" },
    ], new Map(), NOW, DASH);
    expect(rows.filter((r) => r.state === "bot").map((r) => r.key)).toEqual(["card:b1", "card:b2"]);
    const t = renderMaster(rows, NOW, DASH);
    expect(t).toContain("**Running** (1)");
    expect(t).toContain("🤖 **Bots:**");
    expect(t).not.toContain("Discord bot ·");
  });
});

test("owner 2026-10-24: finished jobs older than 12 h are not listed", () => {
  const now = Date.UTC(2026, 9, 24, 12);
  expect(KEEP_FINISHED_MS).toBe(12 * 3_600_000);
  const done = [
    { id: 1, title: "recent", channelId: "c", state: "done" as const, at: now - 11 * 3_600_000 },
    { id: 2, title: "old", channelId: "c", state: "done" as const, at: now - 13 * 3_600_000 },
  ];
  expect(botRows([], done, now).map((r) => r.title)).toEqual(["recent"]);
  const cards: FmCard[] = [
    { id: "a", t: "card recent", s: "done", job: "wB:p1", cts: now - 11 * 3_600_000 },
    { id: "b", t: "card old", s: "done", job: "wB:p2", cts: now - 13 * 3_600_000 },
  ] as FmCard[];
  expect(cardRows(cards, new Map(), now, "").map((r) => r.title)).toEqual(["card recent"]);
});

test("job in its own stack thread: thread shown once (owner 2026-10-24)", async () => {
  const { rowLine } = await import("../../src/board/masterqueue.ts");
  const l = rowLine({ key: "j", title: "T", where: "<#9>", state: "running", at: NOW, stack: "infra", stackChannel: "9" }, NOW);
  expect(l.match(/<#9>/g)?.length).toBe(1);
  expect(l).not.toContain("stack:");
});

test("needs-you cards at the bottom of the master queue (owner 2026-11-03, card mq-needs-bottom)", async () => {
  const { needsRows, renderMaster } = await import("../../src/board/masterqueue.ts");
  const rows = needsRows([{ id: "w1", t: "Approve deploy", s: "waiting", action: "Do the step", q: "https://discord.com/channels/1/2/3" }, { id: "o1", t: "Pick layout", s: "open", action: "Do the step", q: "https://discord.com/channels/1/2/4" }, { id: "x", t: "Other", s: "running" }], NOW, DASH);
  expect(rows.map((r) => r.key)).toEqual(["need:w1", "need:o1"]);
  const t = renderMaster(rows, NOW, DASH);
  expect(t).toContain("✍️ **Needs you** (2)");
  expect(t).toContain(`✍️ [Approve deploy](<${DASH}?item=w1>) · 0m · [Chat](<https://discord.com/channels/1/2/3>)\n\u2003\u2003↳ 👉 1. Do the step`);
  expect(t.indexOf("Needs you")).toBeGreaterThan(t.indexOf("Finished"));
  expect(t.indexOf("Needs you")).toBeGreaterThan(t.indexOf("**Bots:**"));
  expect(t.indexOf("Needs you")).toBeLessThan(t.lastIndexOf("🗂️ [Dashboard]"));
});

describe("master queue ✍️ Needs you = 🔔 Needs-you board (owner 2026-10-24, card mq-needs-menus)", () => {
  const MENU = "https://discord.com/channels/9/101/555";
  const set = { setId: "s1", channelId: "101", questions: [{ id: "q1", question: "What should the Pilotwings session do next?" }], createdAt: NOW - 3_600_000, messageIds: { "0": "555" } };
  const chans = async () => ({ name: "🔧-pilotwings", archived: false, trading: false });
  function fixture(items: unknown[]) {
    const dir = mkdtempSync(join(tmpdir(), "mqm-"));
    mkdirSync(join(dir, "receipts"));
    writeFileSync(join(dir, "items.json"), JSON.stringify({ items }));
    writeFileSync(join(dir, "asks.json"), JSON.stringify({ sets: [set] }));
    return dir;
  }
  async function boards(items: unknown[]) {
    const dir = fixture(items);
    const src = { asksFile: join(dir, "asks.json"), chanInfo: chans, guildId: "9" };
    const fm = fakeChannel("bot");
    const ny = fakeChannel("bot");
    const base = { botId: () => "bot", itemsFile: join(dir, "items.json"), dash: DASH, log: () => {}, now: () => NOW };
    const mq = new MasterQueueBoard({ ...base, getChannel: async () => fm.ch, jobs: () => [], mayBeBelow: () => false, receiptsDir: join(dir, "receipts"), stateFile: join(dir, "mq.json"), menus: src });
    const nb = new NeedsYouBoard({ ...base, getChannel: async () => ny.ch, stateFile: join(dir, "ny.json"), alerts: false, ...src });
    await mq.refresh();
    await nb.refresh();
    return { master: fm.list.map((m) => m.content).join("\n"), needs: ny.list.map((m) => m.content).join("\n") };
  }
  const links = (t: string) => [...t.matchAll(/\]\(<(https:[^>]+)>\)/g)].map((m) => m[1]!).filter((u) => !u.startsWith(DASH)).sort();

  test("an open menu in a live job channel shows on the master board, with its link and age", async () => {
    const { master, needs } = await boards([{ id: "pilotwings", s: "partial", t: "Pilotwings" }]);
    expect(master).toContain("✍️ **Needs you** (1)");
    expect(master).toContain(` · 1h 0m · [Chat](<${MENU}>)`);
    expect(links(master)).toEqual(links(needs));
  });

  test("a card whose q is that menu shows once; both boards list the same items", async () => {
    const { master, needs } = await boards([
      { id: "pw", t: "Pilotwings next step", s: "open", action: "Do the step", q: MENU, cts: NOW - 600_000 },
      { id: "w1", t: "Approve deploy", s: "waiting", action: "Do the step", q: "https://discord.com/channels/9/102/777", cts: NOW - 60_000 },
      { id: "b1", t: "Login needed", s: "blocked", action: "Do the step", q: "https://discord.com/channels/9/103/888", cts: NOW - 60_000 },
      { id: "r1", t: "Running job", s: "running" },
    ]);
    expect(master).toContain("✍️ **Needs you** (3)");
    expect(master.split(MENU).length - 1).toBe(1);
    expect(master).toContain("Pilotwings next step");
    expect(master).not.toContain("What should the Pilotwings");
    expect(links(master)).toEqual(links(needs));
  });

  test("no menu source: cards only (old behaviour)", () => {
    const rows = needsRows([{ id: "o1", t: "Pick layout", s: "open", action: "Do the step", q: "https://discord.com/channels/9/102/778" }], NOW, DASH);
    expect(rows.map((r) => r.key)).toEqual(["need:o1"]);
  });
});

import { rowLine as _rowLine, TITLE_MAX as _TM } from "../../src/board/masterqueue.ts";
test("title line fits one phone line (owner 2026-10-24)", () => {
  const line = _rowLine({ key: "k", title: "A very long job title that would wrap on a phone screen", link: "https://x/y", where: "<#1>", state: "queued", at: 0 } as any, 60_000);
  expect(require("../../src/board/mqrow.ts").visWidth(line.split("\n")[0] ?? "")).toBeLessThanOrEqual(require("../../src/board/mqrow.ts").ROW_WIDTH);
  expect(line).toContain("…"); // a non-Discord link moves to ↗️ Open
});

test("terminal job: just 💻 · stack link (owner 2026-10-24)", async () => {
  const { rowLine } = await import("../../src/board/masterqueue.ts");
  const l = rowLine({ key: "j", title: "T", where: "💻", state: "running", at: NOW, stack: "infra", stackChannel: "9" }, NOW);
  expect(l).toContain("\u2003\u2003↳ 🧭 <#9>\n\u2003\u2003↳ 💻");
  expect(l).not.toContain("stack:");
});

import { readReceipts } from "../../src/board/masterqueue.ts";
test("readReceipts: two files for one card keep the newest receipt", () => {
  const dir = mkdtempSync(join(tmpdir(), "rc-"));
  writeFileSync(join(dir, "a.json"), JSON.stringify({ card: "c1", result: "done", tsMs: 2000 }));
  writeFileSync(join(dir, "z.json"), JSON.stringify({ card: "c1", result: "failed", tsMs: 1000 }));
  writeFileSync(join(dir, "b.json"), JSON.stringify({ card: "c3", result: "failed", tsMs: 1000 }));
  writeFileSync(join(dir, "y.json"), JSON.stringify({ card: "c3", result: "done", tsMs: 2000 }));
  writeFileSync(join(dir, "c2.json"), JSON.stringify({ result: "done", tsMs: "5" }));
  const r = readReceipts(dir);
  expect(r.get("c1")!.result).toBe("done");
  expect(r.get("c3")!.result).toBe("done");
  expect(r.get("c2")!.result).toBe("done");
  // The kept file name is recorded for the board's why link.
  expect([r.get("c1")!.file, r.get("c3")!.file, r.get("c2")!.file]).toEqual(["a.json", "y.json", "c2.json"]);
});

test("master queue needs rows are action blocks with the unblock count (owner 2026-10-25)", async () => {
  const { rowLine } = await import("../../src/board/masterqueue.ts");
  const l = rowLine({ key: "need:r", title: "Pick a host", where: "x", steps: ["Pick A"], unblocks: 2, link: "https://discord.com/channels/1/2/3", card: `${DASH}?item=r`, state: "needs", at: NOW }, NOW);
  expect(l).toContain(`✍️ [Pick a host](<${DASH}?item=r>) · 0m · [Chat](<https://discord.com/channels/1/2/3>)`);
  expect(l).toContain("👉 1. Pick A");
  expect(l).toContain("🔓 unblocks 2 cards");
});

test("needs-you alerts-only mode: no board in FIRSTMATE, one ping per new card (owner 2026-10-27)", async () => {
  const { NeedsYouBoard } = await import("../../src/board/needsyou.ts");
  const dir = mkdtempSync(join(tmpdir(), "nyao-"));
  const items = join(dir, "items.json");
  writeFileSync(items, JSON.stringify({ items: [] }));
  const fm = fakeChannel("bot");
  const nb = new NeedsYouBoard({ getChannel: async () => fm.ch, botId: () => "bot", itemsFile: items, stateFile: join(dir, "s.json"), dash: DASH, log: () => {}, now: () => NOW, alertsOnly: true });
  await nb.refresh();
  expect(fm.list.length).toBe(0);
  writeFileSync(items, JSON.stringify({ items: [{ id: "w1", t: "Do it", s: "waiting", q: "https://discord.com/channels/1/2/3", action: "Tap it", cts: NOW }] }));
  await nb.refresh();
  expect(fm.list.length).toBe(1);
  expect(fm.list[0]!.content.startsWith("🔔")).toBe(true);
});


test("mq-top-link: dashboard link near the top and at the bottom, no context line", () => {
  const now = Date.now();
  const rows = [{ key: "a", title: "job", where: "x", state: "running" as const, at: now - 60_000 }];
  for (const text of [renderMaster(rows, now, "https://d"), renderMaster([], now, "https://d")]) {
    const ls = text.split("\n");
    expect(ls.slice(0, 4).some((l) => l.includes("🗂️ [Dashboard](<https://d>)"))).toBe(true);
    expect(ls.slice(-3).some((l) => l.includes("🗂️ [Dashboard](<https://d>)"))).toBe(true);
    expect(text).not.toContain("context:");
  }
});

test("multi-page board: ✍️ Needs you ends up on the last page (card mq-needs-bottom)", async () => {
  const { needsRows, renderMasterPages } = await import("../../src/board/masterqueue.ts");
  const need = needsRows([{ id: "w1", t: "Approve deploy", s: "waiting", action: "Do the step", q: "https://discord.com/channels/1/2/3" }], NOW, DASH);
  const running = Array.from({ length: 40 }, (_, i) => ({ key: `job:${i}`, title: `Running job number ${i} with a long title to fill the page`, where: "💬 x", state: "running", at: NOW - i * 1000 }));
  const pages = renderMasterPages([...running, ...need] as never, NOW, DASH, 1900);
  expect(pages.length).toBeGreaterThan(1);
  expect(pages.at(-1)).toContain("✍️ **Needs you** (1)");
  for (const p of pages.slice(0, -1)) expect(p).not.toContain("Needs you");
});

test("why link (card why-link-dashboard): opens the dashboard 🧾 Why panel, never the raw receipt JSON", () => {
  const dash = "https://omarchy-rig.tail000000.ts.net/reports/firstmate/";
  const u = new URL(whyLink(dash, "a&b c", "old name.json"));
  // Same dashboard page as the card links, with the deep-link params the dashboard reads (deeplink-contract.md C13).
  expect(u.origin + u.pathname).toBe(dash);
  expect(u.searchParams.get("item")).toBe("a&b c");
  expect(u.searchParams.get("why")).toBe("1");
  // The receipt file name is kept (it may differ from the card id).
  expect(u.searchParams.get("receipt")).toBe("old name.json");
  expect(u.pathname).not.toContain("receipts/");
  // Safe inside Discord's [why](<url>) markdown: no space or angle bracket.
  expect(whyLink(dash, "x>y", "x y.json")).not.toMatch(/[\s<>]/);
});

describe("stack-coverage: every row shows its stack", () => {
  test("a stack without a live thread shows its name; a linked stack shows the link", () => {
    const base = { key: "card:x", title: "Gamma Forge", where: "<#99>", state: "running" as const, at: NOW };
    expect(rowLine({ ...base, stack: "vertex" }, NOW)).toContain("\u2003\u2003↳ 🧭 vertex stack\n\u2003\u2003↳ 💬 <#99>");
    expect(rowLine({ ...base, stack: "vertex" }, NOW)).toContain("💬 <#99>");
    expect(rowLine({ ...base, stack: "vertex", stackChannel: "77" }, NOW)).toContain("🧭 <#77>\n");
    expect(rowLine({ ...base, stack: "vertex", stackChannel: "99" }, NOW)).not.toContain("🧭");
  });
});

import { moveDelay, MOVE_QUIET_MS, MOVE_MAX_WAIT_MS } from "../../src/board/masterqueue.ts";
import { test as t5, expect as e5 } from "bun:test";
t5("board move waits for a quiet channel, capped during a long stream (owner 2026-11-04)", () => {
  e5(moveDelay(1000, 1000)).toBe(MOVE_QUIET_MS); // first message: wait for quiet
  e5(moveDelay(1000, 1000 + 20_000)).toBe(MOVE_QUIET_MS); // still inside the cap: each message resets the quiet wait
  e5(moveDelay(1000, 1000 + MOVE_MAX_WAIT_MS - 3_000)).toBe(3_000); // near the cap: only the time left
  e5(moveDelay(1000, 1000 + MOVE_MAX_WAIT_MS + 5_000)).toBe(0); // past the cap: move now
});

import { cardRows as cr6, renderMasterPages as rmp6 } from "../../src/board/masterqueue.ts";
import { test as t6, expect as e6 } from "bun:test";
t6("a card blocked on an owner question links the question in its row (owner 2026-11-05)", () => {
  const Q = "https://discord.com/channels/1/2/3";
  const now = Date.now();
  const rc = new Map([["c1", { result: "blocked", summary: "Waits on owner pick.", tsMs: now }], ["c2", { result: "blocked", summary: "Waits on CI.", tsMs: now }]]) as Map<string, Receipt>;
  const rows = cr6([{ id: "c1", t: "Needs owner pick", s: "partial", q: Q }], rc, now, "https://dash.example");
  const r = rows.find((x) => x.key === "card:c1");
  e6(r?.question).toBe(Q);
  const text = rmp6(rows, Date.now(), "https://dash.example", 1900, "⚙️", "", [], "", "", { blockedExpanded: true }).join("\n");
  e6(text).toContain(`🙋 [you](<${Q}>)`);
  const plain = cr6([{ id: "c2", t: "No question", s: "partial" }], rc, now, "https://dash.example").find((x) => x.key === "card:c2");
  e6(plain?.question).toBeUndefined();
});

import { answeredMenuIds as _answeredMenuIds } from "../../src/board/needsyou.ts";
describe("answered owner question leaves ⛔ Blocked (card answered-menu-clears-block)", () => {
  const T = Date.UTC(2026, 10, 5, 12);
  const Q = (m: string) => `https://discord.com/channels/1/2/${m}`;
  const cards: FmCard[] = [
    { id: "open", t: "Open q", s: "partial", q: Q("111") },
    { id: "ans", t: "Answered q", s: "partial", q: Q("222") },
    { id: "late", t: "Answered after receipt", s: "partial", queued: T - 60_000 },
  ];
  const receipts = new Map<string, Receipt>(cards.map((c) => [c.id, { card: c.id, result: "blocked", tsMs: T - 600_000, summary: "needs owner pick" }]));
  test("open menu keeps the ❓ link; answered menu or a later answer shows ▶️ Restarting with your answer without a link", () => {
    const by = Object.fromEntries(cardRows(cards, receipts, T, "", undefined, new Map([["222", "4 Hold"]])).map((r) => [r.key, r]));
    expect(by["card:open"]).toMatchObject({ state: "blocked", question: Q("111") });
    expect(by["card:ans"]).toMatchObject({ state: "check", where: "▶️ Restarting with your answer" });
    expect(by["card:ans"]?.question).toBeUndefined();
    expect(by["card:late"]).toMatchObject({ state: "check", where: "▶️ Restarting with your answer" });
    expect(rowLine(by["card:open"]!, T)).toContain(`🙋 [you](<${Q("111")}>)`);
    expect(rowLine(by["card:ans"]!, T)).not.toContain("❓");
  });
  test("an answered card that still waits for an open blocker keeps its ⛔ row (fm-autogrind does not restart it)", () => {
    const both: FmCard[] = [
      { id: "dep", t: "Open blocker", s: "running", job: "w9:p9" },
      { id: "wait", t: "Answered but blocked", s: "partial", queued: T - 60_000, blockedBy: "dep" },
    ];
    const rec = new Map<string, Receipt>([["wait", { card: "wait", result: "blocked", tsMs: T - 600_000, summary: "needs owner pick" }]]);
    const row = cardRows(both, rec, T, "").find((r) => r.key === "card:wait");
    expect(row).toMatchObject({ state: "blocked" });
    expect(row?.where).not.toContain("Restarting");
  });
  test("a pickup-cleared card held by an until time gate names the restart time; a non-pickup card with done blockedBy and future until stays blocked", () => {
    const until = new Date(T + 3600_000).toISOString();
    const both: FmCard[] = [
      { id: "dep", t: "Done blocker", s: "done" },
      { id: "held", t: "Held by run cap", s: "partial", blockedBy: "dep", until },
      { id: "ans-held", t: "Answered but held by run cap", s: "partial", queued: T - 60_000, blockedBy: "dep", until },
    ];
    const rec = new Map<string, Receipt>([
      ["held", { card: "held", result: "blocked", tsMs: T - 600_000, summary: "x", blockedBy: ["dep"] } as Receipt],
      ["ans-held", { card: "ans-held", result: "blocked", tsMs: T - 600_000, summary: "x", blockedBy: ["dep"] } as Receipt],
    ]);
    const rows = cardRows(both, rec, T, "");
    const held = rows.find((r) => r.key === "card:held");
    expect(held).toMatchObject({ state: "blocked", timeGate: true });
    const ansHeld = rows.find((r) => r.key === "card:ans-held");
    expect(ansHeld).toMatchObject({ state: "check", timeGate: true, where: `▶️ Restarting with your answer after <t:${Math.floor((T + 3600_000) / 1000)}:f>` });
  });
  test("answeredMenuIds reads open and closed sets; cancelled sets do not count", () => {
    const dir = mkdtempSync(join(tmpdir(), "amids-"));
    const f = join(dir, "asks.json");
    writeFileSync(f, JSON.stringify({
      sets: [
        { setId: "a", channelId: "2", questions: [{ id: "q1", question: "?" }, { id: "q2", question: "?" }], answers: { q1: ["4 Hold"] }, messageIds: { "0": "10", "1": "11" }, createdAt: 1 },
        { setId: "r", channelId: "2", questions: [{ id: "q1", question: "?" }], answers: {}, responded: { "0": { at: 1, via: "text" } }, messageIds: { "0": "12" }, createdAt: 1 },
      ],
      closed: [
        { setId: "c", channelId: "2", questions: [{ id: "q1", question: "?" }], answered: true, answers: { q1: ["Yes"] }, messageIds: { "0": "20" }, createdAt: 1 },
        { setId: "k", channelId: "2", questions: [{ id: "q1", question: "?" }], answered: true, clarify: { q1: "which one?" }, messageIds: { "0": "40" }, createdAt: 1 },
        { setId: "x", channelId: "2", questions: [{ id: "q1", question: "?" }], cancelled: true, answered: false, messageIds: { "0": "30" }, createdAt: 1 },
      ],
    }));
    const m = _answeredMenuIds(f);
    expect([...m.entries()].sort()).toEqual([["10", "4 Hold"], ["12", ""], ["20", "Yes"]]);
  });
});

test("Blocked row: blocker title links like its Running row, gear for running, 🗃️ Card link (owner 2026-11-07)", () => {
  const cards: FmCard[] = [{ id: "a", t: "A", s: "partial", blockedBy: ["b"] }, { id: "b", t: "Builder", s: "running", job: "wB:p9" }];
  const rows = cardRows(cards, new Map<string, Receipt>([["a", { card: "a", result: "blocked", tsMs: NOW - 1, summary: "x" }]]), NOW, DASH);
  const text = renderMasterPages(rows, NOW, DASH, 1900, "<a:spin_gear:1>", "", [], "", "", { blockedExpanded: true }).join("\n");
  expect(text).toMatch(/⛔ .*\]\(<[^>]*\?item=a>\) · \d+[hm]*\n/); // uniform link rule (owner 2026-12-09): title -> card, no duplicate · [Card]
  expect(text).not.toContain("🗃️");
  const chip = text.split("\n").find((l) => l.trim().startsWith("↳ ⏳ [b]"))!;
  expect(chip.trim()).toBe(`↳ ⏳ [b](<${DASH}?item=b>)`); // line 3: one chip, one link
  expect(text).not.toContain("waits for");
  expect(text).not.toContain("(running)");
  expect(text).not.toContain(GEAR_TOKEN);
});

describe("bots line: down units with their cards (card unit-down-triage)", () => {
  const c = { running: 27, scheduled: 38, down: 2 };
  test("the unitheal list names what each down unit's card is doing and links the cards", () => {
    const t = botsLine(c, [{ card: "unit-a", state: "healing" }, { card: "unit-b", state: "needs you" }, { card: "unit-c", state: "healing" }], "https://d.example/fm", 0);
    expect(t).toBe("27 running · 38 scheduled · ⚠️ 3 down ([🩹 2 healing · ✍️ 1 needs you](<https://d.example/fm?tag=unit-down>))");
  });
  test("needs you only when the card is in the board's Needs you list (owner 2026-11-08, card needs-you-state-e2e)", () => {
    const down = [{ card: "unit-a", state: "needs you" as const }, { card: "unit-b", state: "needs you" as const }];
    // unit-a has a live menu (in ✍️ Needs you); unit-b's menu was answered / never posted: ours to check, not the owner's
    expect(botsLine({ ...c, down: 2 }, down, "", 0, new Set(["unit-a"]))).toBe("27 running · 38 scheduled · ⚠️ 2 down (✍️ 1 needs you · 🔧 1 needs a check)");
    expect(botsLine({ ...c, down: 2 }, down, "", 0, new Set())).toBe("27 running · 38 scheduled · ⚠️ 2 down (🔧 2 needs a check)");
  });
  test("no unitheal list: the plain bots-page count; nothing down: no warning", () => {
    expect(botsLine(c, null, "https://d.example/fm", 0)).toBe("27 running · 38 scheduled · ⚠️ 2 down");
    expect(botsLine({ ...c, down: 0 }, [], "https://d.example/fm", 0)).toBe("27 running · 38 scheduled");
    // the bots page counts more than unitheal tracks: the count stays, the gap is named
    expect(botsLine(c, [{ card: "unit-a", state: "healing" }], "", 0)).toBe("27 running · 38 scheduled · ⚠️ 2 down (🩹 1 healing · 1 without a card)");
    expect(botsLine(null, null, "", 4)).toBe("4 linked to cards");
    expect(botsLine(null, [{ card: "unit-a", state: "blocked" }], "", 4)).toBe("4 linked to cards · ⚠️ 1 down (⛔ 1 blocked)");
  });
  test("downUnits reads a fresh down.json only", () => {
    const dir = mkdtempSync(join(tmpdir(), "down-"));
    const f = join(dir, "down.json");
    const now = Date.parse("2026-11-07T18:00:00Z");
    writeFileSync(f, JSON.stringify({ at: "2026-11-07T17:58:00Z", units: [{ card: "unit-a", state: "blocked", host: "rig" }] }));
    expect(downUnits(now, f)).toEqual([{ card: "unit-a", state: "blocked" }]);
    // a row it cannot read: no list at all, so the plain count (never 0 by mistake) is shown
    writeFileSync(join(dir, "bad.json"), JSON.stringify({ at: "2026-11-07T17:58:00Z", units: [{ card: "unit-a", state: "later-state" }] }));
    expect(downUnits(now, join(dir, "bad.json"))).toBeNull();
    expect(downUnits(now + 11 * 60_000, f)).toBeNull();
    expect(downUnits(now, join(dir, "missing.json"))).toBeNull();
  });
  test("needs-you-state-e2e: a harness row 'needs a check' reads as 🔧 needs a check, never as needs you", () => {
    const dir = mkdtempSync(join(tmpdir(), "down-"));
    const f = join(dir, "down.json");
    const now = Date.parse("2026-11-07T18:00:00Z");
    writeFileSync(f, JSON.stringify({ at: "2026-11-07T17:58:00Z", units: [{ card: "unit-a", state: "needs a check" }] }));
    const d = downUnits(now, f);
    expect(d).toEqual([{ card: "unit-a", state: "check" }]);
    expect(botsLine(null, d, "", 1, new Set())).toBe("1 linked to cards · ⚠️ 1 down (🔧 1 needs a check)");
  });
});

import { reasonChip as _chip, prUrl as _prUrl } from "../../src/board/masterqueue.ts";
test("Blocked why line is one emoji + ≤4-word chip that fits a phone line (card mq-blocked-compact)", () => {
  const vis = (s: string) => s.replace(/\[([^\]]*)\]\(<[^>]*>\)/g, "$1");
  const long = "Private #258 closed by vertex-private-pr-migration (link posted), but the public /plays work is still open and waits on review";
  const chips = [
    _chip({ open: ["vertex-private-pr-migration"], byId: new Map(), dash: "", parked: false, qUrl: "", reason: long }),
    _chip({ open: [], byId: new Map(), dash: "", parked: false, qUrl: "", reason: "waiting on CI pipeline" }),
    _chip({ open: [], byId: new Map(), dash: "", parked: false, qUrl: "", reason: "needs an API key" }),
    _chip({ open: [], byId: new Map(), dash: "", parked: false, qUrl: "", reason: long }),
  ];
  expect(chips[1]).toBe("⏳ CI");
  expect(_chip({ open: [], byId: new Map(), dash: "", parked: false, qUrl: "", texts: ["https://ci/run/1"], prUrl: "https://github.com/a/b/pull/258", reason: "waits on PR review" })).toBe("🔀 [PR](<https://github.com/a/b/pull/258>)");
  expect(_chip({ open: [], byId: new Map(), dash: "", parked: false, qUrl: "", texts: ["https://ci/run/1"], reason: "waits on PR review" })).toBe("🔀 PR");
  expect(_chip({ open: ["x", "y"], byId: new Map(), dash: "", parked: false, qUrl: "", reason: "" })).toBe("⏳ x +1");
  expect(_prUrl("see https://gl.example/a/b/-/merge_requests/65 and https://github.com/a/b/pull/3")).toBe("https://gl.example/a/b/-/merge_requests/65");
  expect(_prUrl("run https://ci/run/1")).toBeUndefined();
  expect(chips[2]).toBe("⛔ blocked"); // ux-owner-row-action: no owner chip without an open menu
  for (const c of chips) {
    expect(vis(c).split(" ").length).toBeLessThanOrEqual(5);
    expect(`↳ ${vis(c)} · 🗃️ Card`.length).toBeLessThanOrEqual(45);
  }
});

test("Blocked and check rows show how long they wait, like Running (owner 2026-11-07)", () => {
  const b = rowLine({ key: "card:x", title: "X", where: "⛔ y", state: "blocked", at: NOW - 3 * 3600_000 }, NOW);
  expect(b.split("\n")[0]).toContain(" · 3h");
  expect(b).not.toContain("<t:");
  const c = rowLine({ key: "card:z", title: "Z", where: "w", state: "check", at: NOW - 5 * 60_000 }, NOW);
  expect(c.split("\n")[0]).toContain(" · 5m");
});

describe("mq-links-uniform: every row with a card links its title uniformly to `<…?item=…>`, no 🗃️, no duplicate [Card] (owner 2026-12-09)", () => {
  const ends = (line: string, id: string) => {
    const first = line.split("\n")[0]!;
    const cardUrl = `${DASH}?item=${id}`;
    expect(first).toContain(`](<${cardUrl}>)`);
    expect(first).not.toContain("[Card]");
    expect(line).not.toContain("🗃️");
  };
  const res = { job: (j: string) => (j === "wB:p1" ? { channelId: "77" } : undefined) };
  test("Running (card)", () => ends(rowLine(cardRows([{ id: "r1", t: "Run", s: "running", job: "wB:p1" }], new Map(), NOW, DASH)[0]!, NOW), "r1"));
  test("Running (bot job in a card's pane channel)", () => {
    const live: LiveJob[] = [{ id: 1, title: "Bot work", channelId: "77", state: "running", since: NOW - 60_000 }];
    ends(rowLine(botRows(live, [], NOW, res, [{ id: "c9", t: "C", s: "running", job: "wB:p1" }], DASH)[0]!, NOW), "c9");
  });
  test("Finished bot job whose card just went done", () => {
    ends(rowLine(botRows([], [{ id: 3, title: "Done work", channelId: "77", state: "done", at: NOW - 60_000 }], NOW, res, [{ id: "d9", t: "D", s: "done", job: "wB:p1" }], DASH)[0]!, NOW), "d9");
  });
  test("bot job without a card has no Card link", () => {
    const live: LiveJob[] = [{ id: 2, title: "Plain", channelId: "88", state: "running", since: NOW }];
    expect(rowLine(botRows(live, [], NOW, res, [], DASH)[0]!, NOW)).not.toContain("[Card]");
  });
  test("Queued", () => ends(rowLine(cardRows([{ id: "q1", t: "Q", s: "planned", job: "wB:p2" }], new Map(), NOW, DASH)[0]!, NOW), "q1"));
  test("Blocked (no Discord src or live job)", () => {
    const rows = cardRows([{ id: "b1", t: "B", s: "partial" }], new Map<string, Receipt>([["b1", { card: "b1", result: "blocked", tsMs: NOW - 1, summary: "needs owner approval" }]]), NOW, DASH);
    ends(rowLine(rows.find((r) => r.state === "blocked")!, NOW), "b1");
  });
  test("Blocked (expanded renderMasterPages with omitted r.card falls back via dash)", () => {
    const text = renderMasterPages(
      [{ key: "card:b2", title: "Orphan blocked row", where: "⛔ waiting on CI", state: "blocked", at: NOW - 60_000 }],
      NOW,
      DASH,
      1900,
      "⚙️",
      "",
      [],
      "",
      "",
      { blockedExpanded: true },
    ).join("\n");
    const blockedLine = text.split("\n").find((l) => l.startsWith("⛔ ["));
    expect(blockedLine).toBeDefined();
    ends(blockedLine!, "b2");
  });
  test("Blocker done / check", () => {
    const rows = cardRows([{ id: "a", t: "A", s: "partial", blockedBy: ["d"] }, { id: "d", t: "D", s: "done" }], new Map<string, Receipt>([["a", { card: "a", result: "blocked", tsMs: NOW - 1, summary: "x" }]]), NOW, DASH);
    ends(rowLine(rows.find((r) => r.state === "check")!, NOW), "a");
  });
  test("Needs you", () => ends(rowLine(needsRows([{ id: "n1", t: "Approve", s: "waiting", action: "Do it", q: "https://discord.com/channels/1/2/3" }], NOW, DASH)[0]!, NOW), "n1"));
  test("Needs you (card-linked menu via MenuRow.card or q, guarded against empty link)", () => {
    const msgUrl = "https://discord.com/channels/1/2/333";
    const cards: FmCard[] = [
      { id: "m1", t: "Menu card by id", s: "running" },
      { id: "m2", t: "Menu card by q", s: "partial", q: msgUrl },
      { id: "emptyq", t: "Empty q card", s: "partial", q: "" },
    ];
    const rows = needsRows(cards, NOW, DASH, [
      { key: "set-1/q1", label: "Pick option", link: "https://discord.com/channels/1/2/111", createdAt: NOW - 60_000, card: "m1" },
      { key: "set-2/q1", label: "Confirm deploy", link: msgUrl, createdAt: NOW - 60_000 },
      { key: "set-3/q1", label: "Unlinked empty", link: "", createdAt: NOW - 60_000 },
    ]);
    const by = Object.fromEntries(rows.map((r) => [r.key, r]));
    ends(rowLine(by["menu:set-1/q1"]!, NOW), "m1");
    ends(rowLine(by["menu:set-2/q1"]!, NOW), "m2");
    expect(rowLine(by["menu:set-3/q1"]!, NOW)).not.toContain("[Card]");
  });
});
// Card job-title-follows-answer (owner 2026-10-29): a running job shows its current scope after an owner answer.
describe("running row: now line and pane state", () => {
  const panes = parseHerdrPanes(JSON.stringify({ result: { panes: [
    { pane_id: "wB:p1", tab_id: "wB:t1", agent_status: "working" },
    { pane_id: "wB:p2", tab_id: "wB:t2", agent_status: "idle" },
  ] } }))!;
  const tabs = parseHerdrTabs(JSON.stringify({ result: { tabs: [{ tab_id: "wB:t1", label: "🤖 a" }, { tab_id: "wB:t2", label: "🤖 b" }] } }))!;
  const res = { job: (j: string) => herdrPlace(j, panes, tabs) };
  test("herdrPlace reports the pane's agent state", () => {
    expect(herdrPlace("wB:p1", panes, tabs)?.agent).toBe("working");
    expect(herdrPlace("🤖 b", panes, tabs)?.agent).toBe("idle");
  });
  test("an owner answer newer than the last status is the now line; a newer status replaces it", () => {
    const cards: FmCard[] = [
      { id: "a", t: "LEAPS paper-only (disarmed)", s: "running", job: "wB:p1", beat: NOW - 600_000, beatNote: "arming live", queued: NOW - 60_000, n: "📨 answered 10:00: keep it disarmed ⏪ before: long card description" },
      { id: "b", t: "Other", s: "running", job: "wB:p2", beat: NOW - 10_000, beatNote: "now: paper test run", queued: NOW - 60_000, n: "📨 answered 10:00: yes" },
    ];
    const by = Object.fromEntries(cardRows(cards, new Map(), NOW, DASH, res).map((r) => [r.key, r]));
    expect(by["card:a"]).toMatchObject({ now: "📨 answered 10:00: keep it disarmed", agent: "working", title: "LEAPS paper-only (disarmed)" });
    expect(by["card:b"]).toMatchObject({ now: "paper test run", agent: "idle" });
    const a = rowLine(by["card:a"]!, NOW);
    expect(a.startsWith("⚙️🤖 ")).toBe(true);
    expect(a).not.toContain("now:"); // owner 2026-11-08: no job context line on the board
    expect(a).not.toContain("waiting on owner");
  });
  test("idle pane while working stays a gear; title line carries no state text", () => {
    const [row] = cardRows([{ id: "b", t: "Other", s: "running", job: "wB:p2", beatNote: "tests" }], new Map(), NOW, DASH, res);
    const line = rowLine(row!, NOW);
    expect(line.startsWith("⚙️🤖 ")).toBe(true);
    expect(line).not.toContain("waiting on owner");
    expect(line.split("\n")[0]).not.toContain("now:");
  });
  test("running rows: gear only, no waiting-on-owner or finished callout (owner 2026-11-08)", () => {
    const q = "https://discord.com/channels/1/2/999";
    const line = rowLine(cardRows([{ id: "w", t: "Asks", s: "running", job: "wB:p1", q }], new Map(), NOW, DASH, res)[0]!, NOW);
    expect(line.startsWith("⚙️🤖 ")).toBe(true);
    expect(line).not.toContain("waiting on owner");
    expect(line).not.toContain("💬");
    const donePanes = parseHerdrPanes(JSON.stringify({ result: { panes: [{ pane_id: "wB:p3", tab_id: "wB:t3", agent_status: "done" }] } }))!;
    const t3 = parseHerdrTabs(JSON.stringify({ result: { tabs: [{ tab_id: "wB:t3", label: "🤖 c" }] } }))!;
    const [row] = cardRows([{ id: "c", t: "C", s: "running", job: "wB:p3" }], new Map(), NOW, DASH, { job: (j: string) => herdrPlace(j, donePanes, t3) });
    const fin = rowLine(row!, NOW);
    expect(fin.startsWith("⚙️🤖 ")).toBe(true);
    expect(fin).not.toContain("job finished");
  });
  test("trading cards show no now line", () => {
    const rows = cardRows([{ id: "t", t: "x", area: "trading", s: "running", job: "wB:p1", beatNote: "buy 100" }], new Map(), NOW, DASH, res);
    expect(rows[0]?.now).toBeUndefined();
  });
});

describe("card pause-resume-emergency: ⏸️ Paused section", () => {
  test("Pause all cards (partial + '⏹️ Paused:' note, no job) get their own section; backlog and plain partial cards do not", () => {
    const cards: FmCard[] = [
      { id: "p1", t: "Paused work", s: "partial", n: "⏹️ Paused: paused from Discord by owner", cts: NOW - 120_000 },
      { id: "st", t: "Stopped work", s: "partial", n: "⏹️ Stopped: by owner", cts: NOW - 120_000 },
      { id: "bk", t: "Parked for Monday", s: "backlog", n: "owner test trade Monday", cts: NOW - 120_000 },
      { id: "r1", t: "Still running", s: "running", job: "wB:p1", cts: NOW - 60_000 },
    ];
    // p2/p3: paused after an earlier blocked / failed receipt; the pause note wins (review finding).
    cards.push({ id: "p2", t: "Paused after block", s: "partial", n: "⏹️ Paused: x", cts: NOW - 60_000 }, { id: "p3", t: "Paused after fail", s: "partial", n: "⏹️ Paused: x", cts: NOW - 60_000 });
    const receipts = new Map<string, Receipt>([["p2", { card: "p2", result: "blocked", tsMs: NOW - 600_000 }], ["p3", { card: "p3", result: "failed", tsMs: NOW - 600_000 }]]);
    const rows = cardRows(cards, receipts, NOW, DASH);
    const by = Object.fromEntries(rows.map((r) => [r.key, r]));
    expect(by["card:p2"]?.state).toBe("paused");
    expect(by["card:p3"]?.state).toBe("paused");
    expect(by["card:p1"]?.state).toBe("paused");
    expect(by["card:p1"]?.where).toContain("Resume all");
    expect(by["card:st"]).toBeUndefined();
    expect(by["card:bk"]).toBeUndefined();
    const page = renderMasterPages(rows, NOW, DASH, 1900, "⚙️", "", [], "", "", { pausedExpanded: true }).join("\n");
    expect(page).toContain("⏸️ **Paused** (3)");
    expect(page).toContain("Paused work");
    // Read from the bottom: Running sits below Paused.
    expect(page.indexOf("⏸️ **Paused**")).toBeLessThan(page.indexOf("**Running**"));
  });
});

import { ciChipUrl, firstSentence as fs7, receiptReason } from "../../src/board/masterqueue.ts";
describe("CI chip link punctuation (cards mq-render-small-bugs, mq-ci-chip-link)", () => {
  const ci = (s: string) => ciChipUrl({ texts: [s] });
  test("a sentence's final punctuation is not part of the chip link", () => {
    expect(ci("Waiting on CI: https://gitlab.example/p/-/pipelines/10.")).toBe("https://gitlab.example/p/-/pipelines/10");
    expect(ci("Waiting on CI: https://github.com/o/r/actions/runs/12345!, then")).toBe("https://github.com/o/r/actions/runs/12345");
    expect(ci("no link")).toBeUndefined();
  });
  test("markdown around a link is not part of it", () => {
    expect(ci("CI: `https://g/p/-/pipelines/10`.")).toBe("https://g/p/-/pipelines/10");
    expect(ci("see **https://g/p/-/pipelines/10**.")).toBe("https://g/p/-/pipelines/10");
    expect(ci("[https://g/p/-/pipelines/10]")).toBe("https://g/p/-/pipelines/10");
    expect(ci("run <https://github.com/o/r/actions/runs/9/job/3>")).toBe("https://github.com/o/r/actions/runs/9");
  });
  test("the reason keeps a sentence's final dot after a link, so the first sentence ends there", () => {
    const r = receiptReason("Waiting on https://g/o/r/pull/7. Then the CI pipeline reruns.");
    expect(r).toBe("Waiting on 🔗. Then the CI pipeline reruns.");
    expect(fs7(r)).toBe("Waiting on 🔗");
    expect(receiptReason("Waiting on <https://g/o/r/pull/7>, then CI")).toBe("Waiting on 🔗, then CI");
  });
});

test("Planned and Backlog lines (owner 2026-11-13; split 2026-11-14); shown under Finished", () => {
  const { leftLine: ll, renderMasterPages: rp } = require("../../src/board/masterqueue.ts");
  const cards: FmCard[] = [{ id: "a", s: "planned" }, { id: "b", s: "planned" }, { id: "c", s: "backlog" }, { id: "d", s: "done" }];
  const line = ll(cards, DASH);
  expect(line).toBe(`📋 **Planned:** 2 → [list](<${DASH}?tab=planned>)\n🗃️ **Backlog:** 1 → [list](<${DASH}?tab=backlog>)`);
  const text = rp([], NOW, DASH, 1900, "⚙️", "", [], "", line).join("\n");
  expect(text.indexOf("Finished")).toBeLessThan(text.indexOf("**Planned:**"));
  expect(text).not.toMatch(/\*\*Planned:\*\*[^\n]*\n\u200b/); // Backlog follows directly, no blank line
});

test("summary lines: Bots and Scheduled jobs apart, no blank lines between summary lines (owner 2026-11-14)", () => {
  const rows = [{ key: "job:1", title: "x", where: "w", state: "done" as const, at: NOW - 1 }];
  const t = renderMasterPages(rows, NOW, DASH, 100_000, "⚙️", "", [], "🤖 **Autogrind:** started 1 today", "📋 **Left:** 1 planned · 2 backlog").join("\n");
  const lines = t.split("\n");
  const i = lines.findIndex((l) => l.startsWith("🤖 **Bots:**"));
  expect(i).toBeGreaterThan(0);
  // Card mq-stats-reorder: the group sits under a 📊 Stats title and rule.
  expect(lines[i - 2]).toBe("📊 **Stats**");
  expect(lines[i - 3]).toBe("\u200b");
  // The ⏰ Scheduled jobs line shows only when the bots-page counts file exists (it does on the rig, not in CI).
  const group = lines.slice(i, i + 5).filter((l) => !l.startsWith("⏰ **Scheduled jobs:**")).slice(0, 4).map((l) => l.slice(0, 8));
  expect(group).toEqual(["🤖 **Bot", "🏁 **Fin", "📋 **Lef", "🤖 **Aut"]);
  expect(t).not.toContain("Bots and scheduled jobs");
});

// Card mq-header-deeplinks (owner 2026-11-14): every header link opens its own filtered dashboard view.
import { leftLine as _leftLine } from "../../src/board/masterqueue.ts";
import { autogrindLine as _agLine } from "../../src/board/autogrind.ts";
test("header links deep-link to filtered dashboard views", () => {
  const D = "https://dash.example/firstmate/";
  const left = _leftLine([{ id: "a", s: "planned" }, { id: "b", s: "backlog" }] as FmCard[], D);
  expect(left).toBe(`📋 **Planned:** 1 → [list](<${D}?tab=planned>)\n🗃️ **Backlog:** 1 → [list](<${D}?tab=backlog>)`);
  // Bots / Scheduled jobs / Finished links: pinned in the golden board (test/golden/master-queue.txt).
  const g = require("node:fs").readFileSync(join(import.meta.dir, "..", "golden/master-queue.txt"), "utf8") as string;
  expect(g).toMatch(/🤖 \*\*Bots:\*\*.*\?tab=services&kind=bot>\)/);
  expect(g).toMatch(/⏰ \*\*Scheduled jobs:\*\*.*\?tab=services&kind=timer>\)/);
  expect(g).toMatch(/🏁 \*\*Finished, last 12 h:\*\*.*\?tab=done>\)/);
  expect(_agLine({ on: true, started: 38, cards: [], staleAsked: 0 }, D)).toBe(`🤖 **Autogrind:** 38 today → [list](<${D}?tab=all&by=autogrind>)`);
});

test("board bookends: a ━ rule under the title + dashboard link and above the closing link (card mq-bookends)", async () => {
  const { renderMasterPages, RULE } = await import("../../src/board/masterqueue.ts");
  const rows = [{ key: "job:1", title: "A job", where: "💬 x", state: "running", at: NOW - 1000 }];
  const pages = renderMasterPages(rows as never, NOW, DASH);
  const all = pages.join("\n").split("\n");
  const dashLines = all.map((l, i) => [l, i] as const).filter(([l]) => l.includes("[Dashboard]")).map(([, i]) => i);
  expect(dashLines).toHaveLength(2);
  expect(all[dashLines[0]! + 1]).toBe(RULE); // top bookend: title, link, rule
  expect(all[dashLines[1]! - 2]?.replace(/^\u2063/, "")).toBe(RULE); // bottom bookend: rule, updated line (card mq-stats-reorder), link, rule
  expect(all[dashLines[1]! - 1]).toStartWith("📋 **Master queue** · updated");
  expect(all[dashLines[1]! + 1]).toBe(RULE);
});

describe("buttons under Running (card mq-buttons-below-running)", () => {
  test("page ends after Running, next page opens with the rule, buttons go there", async () => {
    const { buttonsPage, MASTER_CONT, RULE } = await import("../../src/board/masterqueue.ts");
    const rows = cardRows([{ id: "c1", t: "Fix", job: "wB:pMC", s: "running" }, { id: "w1", t: "Pick", s: "waiting", action: "Do", q: MSG }], new Map(), NOW, DASH);
    const pages = renderMasterPages([...rows, ...needsRows([{ id: "w1", t: "Pick", s: "waiting", action: "Do", q: MSG }], NOW, DASH)], NOW, DASH);
    const at = buttonsPage(pages);
    expect(pages[at]).toContain("**Running** (1)");
    expect(pages[at]!.trimEnd().endsWith(RULE)).toBe(false);
    expect(pages[at + 1]!.startsWith(`${MASTER_CONT}${RULE}`)).toBe(true);
    expect(pages[at + 1]).toContain("✍️ **Needs you**");
    expect(pages[at + 1]).not.toContain("📊 **Stats**");
  });
  test("no Running rows: controlsPage falls back to the last page (with Needs you)", async () => {
    const { renderMasterView } = await import("../../src/board/masterqueue.ts");
    const view = renderMasterView(needsRows([{ id: "w1", t: "Pick", s: "waiting", action: "Do", q: MSG }], NOW, DASH), NOW, DASH);
    expect(view.controlsPage).toBe(view.pages.length - 1);
    expect(view.pageSections[view.controlsPage]).toBe("needs");
  });
  test("Running > 0 and Needs you === 0: closing bookend has a single top rule and buttonsPage matches controlsPage", async () => {
    const { renderMasterView, buttonsPage, MASTER_CONT, RULE } = await import("../../src/board/masterqueue.ts");
    const rows = cardRows([{ id: "c1", t: "Fix", job: "wB:pMC", s: "running" }], new Map(), NOW, DASH);
    const view = renderMasterView(rows, NOW, DASH);
    expect(buttonsPage(view.pages)).toBe(view.controlsPage);
    const last = view.pages.at(-1)!;
    expect(last.startsWith(`${MASTER_CONT}${RULE}\n📋`)).toBe(true);
    expect(last.split("\n").filter((l) => l.replace(MASTER_CONT, "") === RULE).length).toBe(2);
  });
  test("Running === 0, Blocked > 0, Needs you === 0: buttonsPage matches controlsPage (last page)", async () => {
    const { renderMasterView, buttonsPage } = await import("../../src/board/masterqueue.ts");
    const rows = cardRows([{ id: "b1", t: "Stuck", s: "blocked" }], new Map(), NOW, DASH);
    const view = renderMasterView(rows, NOW, DASH);
    expect(view.controlsPage).toBe(view.pages.length - 1);
    expect(buttonsPage(view.pages)).toBe(view.controlsPage);
  });
  test("Stats block moves whole to a new page when it does not fit in the space left", async () => {
    const { renderMasterView } = await import("../../src/board/masterqueue.ts");
    const rows = cardRows([{ id: "c1", t: "Fix", job: "wB:pMC", s: "running" }], new Map(), NOW, DASH);
    const longNotice = "⚠️ " + "x".repeat(320);
    const view = renderMasterView(rows, NOW, DASH, 600, "⚙️", longNotice);
    const statsPage = view.pages.find((p) => p.includes("📊 **Stats**"))!;
    expect(statsPage).toBeDefined();
    expect(statsPage).toContain("🤖 **Bots:**");
    expect(statsPage).toContain("🏁 **Finished, last 12 h:**");
  });
});

describe("pause/resume round trip on the Running page (card mq-buttons-below-running)", () => {
  test("toggling Pause all and autogrind writes the toggled labels to the page that ends Running, never the closing page", async () => {
    const { readMaintPause } = await import("../../src/ops/maintpause.ts");
    const { readAutogrind, setAutogrind } = await import("../../src/board/autogrind.ts");
    const dir = mkdtempSync(join(tmpdir(), "mqbtn-"));
    const items = join(dir, "items.json");
    mkdirSync(join(dir, "receipts"));
    writeFileSync(items, JSON.stringify({ items: [] }));
    const maint = join(dir, "maint.json");
    const off = join(dir, "autogrind.off");
    const status = join(dir, "autogrind.json");
    // Everything written to Discord: new posts and in-place edits (owner 2026-11-18: the board edits its own pages).
    const sent: { content: string; components?: { components: { custom_id: string; label: string }[] }[] }[] = [];
    const list: BoardMsg[] = [];
    let n = 0;
    const ch: BoardChannel = {
      send: async (o: any) => {
        sent.push({ content: o.content, components: o.components });
        const m: BoardMsg = { id: String(++n), content: o.content, author: { id: "bot" }, edit: async (e) => void (sent.push({ content: e.content, components: e.components as (typeof sent)[number]["components"] }), (m.content = e.content)), delete: async () => void (list.includes(m) && list.splice(list.indexOf(m), 1)) };
        list.unshift(m);
        return m;
      },
      messages: { fetch: async () => new Map(list.map((m) => [m.id, m])) },
    };
    const { masterButtons } = await import("../../src/board/masterqueue.ts");
    const { ActionRowBuilder, ButtonBuilder, ButtonStyle } = await import("discord.js");
    // Same build as main.ts components(): masterButtons() -> discord.js ButtonBuilder rows.
    const comps = () => {
      const row = new ActionRowBuilder<InstanceType<typeof ButtonBuilder>>();
      for (const b of masterButtons(readMaintPause(maint) !== null, true, readAutogrind(NOW, status, off).on))
        row.addComponents(new ButtonBuilder().setCustomId(b.customId).setLabel(b.label).setEmoji(b.emoji).setStyle(ButtonStyle.Secondary));
      return [row.toJSON()];
    };
    const b = new MasterQueueBoard({
      getChannel: async () => ch, botId: () => "bot",
      jobs: () => [{ id: 1, title: "owner task", channelId: "c1", link: MSG, state: "running", since: NOW - 60_000 }],
      mayBeBelow: () => false, itemsFile: items, receiptsDir: join(dir, "receipts"), stateFile: join(dir, "mq.json"),
      dash: DASH, log: () => {}, now: () => NOW, components: comps,
    } as any);
    const check = (pause: string, grind: string) => {
      const withBtn = sent.filter((s) => s.components?.length);
      expect(withBtn.length).toBe(1);
      const pg = withBtn[0]!;
      expect(pg.content).toContain("**Running** (1)");
      expect(pg.components![0]!.components.map((c) => c.label)).toEqual([pause, grind]);
      const closing = sent.find((s) => s !== pg);
      expect(closing?.components ?? []).toEqual([]);
      sent.length = 0;
    };
    b.onQueueChange();
    await b.refresh(true);
    check("Pause all", "Pause autogrind");
    // The toggles below edit the board in place: no new post, same messages (owner 2026-11-18).
    const ids = list.map((m) => m.id);
    const posted = n;
    // Pause: the maint state file appears, autogrind kill switch set (as the button handlers do).
    writeFileSync(maint, JSON.stringify({ since: new Date(NOW).toISOString(), reason: "test" }));
    expect(setAutogrind(false, "test", off)).toBe(false);
    await b.refresh();
    check("Resume all", "Start autogrind");
    // Resume: both back.
    rmSync(maint);
    expect(setAutogrind(true, "test", off)).toBe(true);
    await b.refresh();
    check("Pause all", "Pause autogrind");
    expect(n).toBe(posted);
    expect(list.map((m) => m.id)).toEqual(ids);
    rmSync(dir, { recursive: true, force: true });
  });
  test("masterButtons: Pause all hides when idle and not paused; autogrind always shown", async () => {
    const { masterButtons } = await import("../../src/board/masterqueue.ts");
    expect(masterButtons(false, false, true).map((b) => b.label)).toEqual(["Pause autogrind"]);
    expect(masterButtons(true, false, false).map((b) => b.label)).toEqual(["Resume all", "Start autogrind"]);
    expect(masterButtons(false, true, true).map((b) => b.label)).toEqual(["Pause all", "Pause autogrind"]);
  });
});

test("reason chips open what they say (link audit 2026-11-15, owner msg 1450000000813694976)", () => {
  const { reasonChip, cardItemUrl } = require("../../src/board/masterqueue.ts");
  const D = "https://dash.example/";
  const base = { open: [] as string[], byId: new Map(), dash: D, parked: false, qUrl: "", why: `${D}?item=x&why=1` };
  // "CI" never opens a Discord message that happens to be the receipt's first URL (card mq-ci-chip-link: the why page).
  expect(reasonChip({ ...base, reason: "waiting on CI", texts: ["https://discord.com/channels/1/2/3"] })).toBe(`⏳ [CI](<${D}?item=x&why=1>)`);
  expect(reasonChip({ ...base, reason: "waiting on CI", texts: ["https://github.com/o/r/actions/runs/9"] })).toBe("⏳ [CI](<https://github.com/o/r/actions/runs/9>)");
  expect(reasonChip({ ...base, reason: "deploy pending", texts: ["https://discord.com/channels/1/2/3"] })).toBe(`🚀 [deploy](<${D}?item=x&why=1>)`);
  // A blocker-card chip opens that card's page, not its source message or ask menu.
  const b = { id: "root", t: "Root", s: "running", src: "https://discord.com/channels/1/2/3", q: "https://discord.com/channels/1/2/4" };
  expect(reasonChip({ ...base, reason: "x", open: ["root"], byId: new Map([["root", b]]) })).toBe(`⏳ [root](<${cardItemUrl("root", D)}>)`);
});

describe("⏳ CI chip always links to CI (card mq-ci-chip-link, owner msg 1450000001061158912)", () => {
  const { reasonChip, cardRows } = require("../../src/board/masterqueue.ts");
  const D = "https://dash.example/";
  const WHY = `${D}?item=x&why=1`;
  const chip = (texts: unknown[], prUrl?: string, why: string | undefined = WHY) =>
    reasonChip({ open: [], byId: new Map(), dash: D, parked: false, qUrl: "", reason: "waiting on CI", texts, ...(prUrl ? { prUrl } : {}), ...(why ? { why } : {}) });
  test("GitHub run and GitLab pipeline URLs, anywhere in the summary, else in the card link", () => {
    expect(chip(["PR https://github.com/o/r/pull/5, run https://github.com/o/r/actions/runs/77 queued"], "https://github.com/o/r/pull/5")).toBe("⏳ [CI](<https://github.com/o/r/actions/runs/77>)");
    expect(chip(["MR https://gl.example/g/p/-/merge_requests/3 pipeline https://gl.example/g/p/-/pipelines/41."])).toBe("⏳ [CI](<https://gl.example/g/p/-/pipelines/41>)");
    expect(chip(["waiting on CI", "https://gl.example/g/p/-/pipelines/42"])).toBe("⏳ [CI](<https://gl.example/g/p/-/pipelines/42>)");
    // the summary (newer) wins over the card link; in one text the earlier URL wins
    expect(chip(["https://gl.example/g/p/-/pipelines/1 then https://github.com/o/r/actions/runs/2", "https://github.com/o/r/actions/runs/3"])).toBe("⏳ [CI](<https://gl.example/g/p/-/pipelines/1>)");
  });
  test("adjacent links never join into one link (no '>', ')' or ',' inside the CI link)", () => {
    const pipe = "⏳ [CI](<https://gl.example/g/p/-/pipelines/4>)";
    expect(chip(["<https://gl.example/g/p/-/merge_requests/3>,<https://gl.example/g/p/-/pipelines/4>"])).toBe(pipe);
    expect(chip(["[MR](https://gl.example/g/p/-/merge_requests/3)/[pipe](https://gl.example/g/p/-/pipelines/4)"])).toBe(pipe);
    expect(chip(["https://gl.example/g/p/-/merge_requests/3,https://gl.example/g/p/-/pipelines/4"])).toBe(pipe);
    expect(chip(["[x](https://github.com/o/r/pull/1)(https://github.com/o/r/actions/runs/5)"])).toBe("⏳ [CI](<https://github.com/o/r/actions/runs/5>)");
    expect(chip(["CI: https://gl.example/a/b/c/d/-/pipelines/55)."])).toBe("⏳ [CI](<https://gl.example/a/b/c/d/-/pipelines/55>)");
  });
  test("a bare run id in text is never joined to the PR's repo (the run may be upstream: a 404 page)", () => {
    const pr = "https://github.com/o/r/pull/410";
    expect(chip(["all 25 CI checks green (run 45311877741, ci-gate passed)", pr], pr)).toBe(`⏳ [CI](<${pr}/checks>)`);
    expect(chip(["upstream CI run 45724204834 is red", pr], pr)).toBe(`⏳ [CI](<${pr}/checks>)`);
    // no PR, MR or commit: the why page
    expect(chip(["CI run 45724204834 is red"])).toBe(`⏳ [CI](<${WHY}>)`);
  });
  test("PR only -> its checks page; MR only -> its pipelines page", () => {
    expect(chip(["waiting on CI"], "https://github.com/o/r/pull/5")).toBe("⏳ [CI](<https://github.com/o/r/pull/5/checks>)");
    expect(chip(["waiting on CI"], "https://gl.example/g/p/-/merge_requests/9")).toBe("⏳ [CI](<https://gl.example/g/p/-/merge_requests/9/pipelines>)");
  });
  test("commit only -> the commit's checks (GitHub) or pipelines (GitLab) page", () => {
    expect(chip(["CI pending on https://github.com/o/r/commit/abc1234def."])).toBe("⏳ [CI](<https://github.com/o/r/commit/abc1234def/checks>)");
    expect(chip(["CI pending on https://gl.example/g/p/-/commit/0123abcd"])).toBe("⏳ [CI](<https://gl.example/g/p/-/commit/0123abcd/pipelines>)");
    expect(chip(["run 45311877741 on https://github.com/o/r/commit/abc1234def"])).toBe("⏳ [CI](<https://github.com/o/r/commit/abc1234def/checks>)");
  });
  test("nothing known -> the card's why page; no dashboard -> plain text", () => {
    expect(chip(["Waiting on CI checks."])).toBe(`⏳ [CI](<${WHY}>)`);
    expect(chip(["Waiting on CI checks."], undefined, "")).toBe("⏳ CI");
  });
  test("cardRows passes the receipt summary and the card link to the chip", () => {
    const NOW2 = Date.parse("2026-11-25T12:00:00Z");
    const cards = [{ id: "c1", s: "partial", l: "https://github.com/o/r/pull/7" }, { id: "c2", s: "partial" }];
    const receipts = new Map([
      ["c1", { card: "c1", result: "blocked", tsMs: NOW2 - 60_000, summary: "Waiting on CI for the PR." }],
      ["c2", { card: "c2", result: "blocked", tsMs: NOW2 - 60_000, summary: "Waiting on CI: run https://github.com/o/r/actions/runs/88." }],
    ]);
    const rows = cardRows(cards, receipts, NOW2, D) as { key: string; chip?: string }[];
    expect(rows.find((r) => r.key === "card:c1")?.chip).toBe("⏳ [CI](<https://github.com/o/r/pull/7/checks>)");
    expect(rows.find((r) => r.key === "card:c2")?.chip).toBe("⏳ [CI](<https://github.com/o/r/actions/runs/88>)");
  });
});

import { cardRows as crNJ, rowLine as rlNJ } from "../../src/board/masterqueue.ts";
import { DEFAULT_ROUTER as DR_NJ, routerConfig as rcNJ, ruleRoute as rrNJ, GENERAL as G_NJ, JOB_STACK as JS_NJ } from "../../src/router/router.ts";
describe("card firstmate-stack-no-jobs (owner 2026-11-26)", () => {
  const T = 1_700_000_000_000;
  const threads: Record<string, string> = { discord: "1450000000243269632", "meta-dev": "1450000000255852544" };
  const res = { stackChannel: (s: string) => threads[s], stackUrl: (s: string) => (threads[s] ? `https://discord.com/channels/1/${threads[s]}` : undefined) };
  test("every queued row links its stack, also when the thread is archived (no <#id> resolve)", () => {
    const cards: FmCard[] = [
      { id: "q1", job: "wB:p91", t: "Fix board", s: "planned", stack: "discord", cts: String(T - 60_000) } as FmCard,
      { id: "q2", job: "wB:p92", t: "Old firstmate job", s: "planned", stack: "firstmate", cts: String(T - 60_000) } as FmCard,
      { id: "q3", job: "wB:p93", t: "No stack", s: "planned", cts: String(T - 60_000) } as FmCard,
    ];
    const rows = crNJ(cards, new Map(), T, "", res);
    for (const r of rows) {
      expect(r.stack).not.toBe(G_NJ);
      const line = rlNJ(r, T);
      expect(line).toMatch(/<#\d+>|\]\(<https:\/\/discord\.com\/channels\//);
      expect(line).not.toContain("firstmate stack");
    }
    expect(rows.find((r) => r.key === "card:q2")!.stack).toBe(JS_NJ);
  });
  test("orchestrator / master-queue / bot requests never route to firstmate", () => {
    const cfg = rcNJ({});
    for (const t of [
      "the master queue Queued section shows plain stack names",
      "autogrind keeps starting the same card",
      "orchestrator should hand jobs to stacks",
      "fix the fm receipt flow for blocked jobs",
      "restart the discord bot service on the rig",
    ]) {
      const d = rrNJ(t, {}, cfg).decision;
      expect(d?.stack).toBeDefined();
      expect(d!.stack).not.toBe(G_NJ);
    }
    expect(DR_NJ.stacks.some((s) => s.name === JS_NJ)).toBe(true);
  });
});

describe("card master-queue-calendar-emoji: 📅 on Blocked, Needs Check, Paused, and Queued rows", () => {
  const BASE = Date.parse("2026-12-02T15:00:00Z"); // 2026-12-02 10:00 ET

  test("Blocked row with future until or [waits until ...] shows ⛔📅 and 📅 until chip (outranking PR links)", () => {
    const cards: FmCard[] = [
      {
        id: "flow-study",
        t: "Flow control: agreement study re-run after 20 sessions",
        s: "partial",
        stack: "vertex",
        l: "https://github.com/owner/vertex-research-public/pull/473",
        n: "🧾 Receipt blocked: Time-gated for Task 2 [waits until 2026-12-22T16:15:00-05:00]",
      },
      {
        id: "same-day",
        t: "Market close check",
        s: "partial",
        stack: "vertex",
        until: "2026-12-02T16:00:00-05:00",
      },
      {
        id: "elapsed",
        t: "Elapsed harvest wait",
        s: "partial",
        stack: "kb",
        until: "2026-12-02T05:00:00Z",
      },
    ];
    const receipts = new Map<string, Receipt>([
      ["flow-study", { card: "flow-study", result: "blocked", tsMs: BASE - 3600_000, summary: "PR #473 exited 3 at 5/20; waiting for 15 more sessions." }],
      ["same-day", { card: "same-day", result: "blocked", tsMs: BASE - 1800_000, summary: "Waiting for 16:00 ET close." }],
      ["elapsed", { card: "elapsed", result: "blocked", tsMs: BASE - 3600_000, summary: "Harvest running in tmux." }],
    ]);
    const rows = cardRows(cards, receipts, BASE, DASH);
    const flowLine = rowLine(rows.find((r) => r.key === "card:flow-study")!, BASE);
    const sameDayLine = rowLine(rows.find((r) => r.key === "card:same-day")!, BASE);
    const elapsedLine = rowLine(rows.find((r) => r.key === "card:elapsed")!, BASE);

    expect(flowLine.startsWith("⛔📅 ")).toBe(true);
    expect(flowLine).toContain(`↳ 📅 [until Dec 22](<${DASH}?item=flow-study&why=1&receipt=flow-study.json>)`);
    expect(flowLine).not.toContain("🔀 [PR]");
    expect(visWidth(flowLine.split("\n")[0]!)).toBeLessThanOrEqual(ROW_WIDTH);

    expect(sameDayLine.startsWith("⛔📅 ")).toBe(true);
    expect(sameDayLine).toContain(`↳ 📅 [until 16:00 ET](<${DASH}?item=same-day&why=1&receipt=same-day.json>)`);
    expect(visWidth(sameDayLine.split("\n")[0]!)).toBeLessThanOrEqual(ROW_WIDTH);

    expect(elapsedLine.startsWith("⛔ ")).toBe(true);
    expect(elapsedLine.startsWith("⛔📅")).toBe(false);
  });

  test("Blocked row with both open blockedBy and future until keeps blocker chip and shows ⛔📅 on top line", () => {
    const cards: FmCard[] = [
      { id: "runner-bump", t: "Runner bump", s: "running", job: "wB:p1" },
      {
        id: "etf-review",
        t: "Leveraged ETF 10-session rule review",
        s: "partial",
        stack: "vertex",
        blockedBy: "runner-bump",
        until: "2026-12-09T16:00:00-05:00",
      },
    ];
    const receipts = new Map<string, Receipt>([
      ["etf-review", { card: "etf-review", result: "blocked", tsMs: BASE - 3600_000, summary: "Waiting on runner bump and 6 sessions.", blockedBy: ["runner-bump"] }],
    ]);
    const row = cardRows(cards, receipts, BASE, DASH).find((r) => r.key === "card:etf-review")!;
    const line = rowLine(row, BASE);
    expect(line.startsWith("⛔📅 ")).toBe(true);
    expect(line).toContain(`↳ ⏳ [runner-bump](<${DASH}?item=runner-bump>)`);
    expect(visWidth(line.split("\n")[0]!)).toBeLessThanOrEqual(ROW_WIDTH);
  });

  test("Cleared Needs Check card (owner pickup) and Paused card with future time gate append 📅; non-pickup done-blocker card with future gate stays ⛔📅", () => {
    const cards: FmCard[] = [
      { id: "dep", t: "Done blocker", s: "done" },
      { id: "check-cal", t: "Answered but time-gated", s: "partial", queued: BASE - 60_000, blockedBy: "dep", n: "Note [waits until 2026-12-09T16:00:00-05:00]" },
      { id: "still-gated", t: "Blocker done but still time-gated", s: "partial", blockedBy: "dep", n: "Note [waits until 2026-12-09T16:00:00-05:00]" },
      { id: "paused-cal", t: "Paused with future gate", s: "partial", n: "⏹️ Paused: maintenance", until: "2027-05-19" },
    ];
    const receipts = new Map<string, Receipt>([
      ["check-cal", { card: "check-cal", result: "blocked", tsMs: BASE - 1200_000, summary: "waits on dep", blockedBy: ["dep"] }],
      ["still-gated", { card: "still-gated", result: "blocked", tsMs: BASE - 1200_000, summary: "waits on dep", blockedBy: ["dep"] }],
    ]);
    const rows = cardRows(cards, receipts, BASE, DASH);
    const checkLine = rowLine(rows.find((r) => r.key === "card:check-cal")!, BASE);
    const gatedLine = rowLine(rows.find((r) => r.key === "card:still-gated")!, BASE);
    const pausedLine = rowLine(rows.find((r) => r.key === "card:paused-cal")!, BASE);

    expect(checkLine.startsWith("✅📅 ")).toBe(true);
    expect(checkLine).toContain("▶️ Restarting with your answer after <t:");
    expect(gatedLine.startsWith("⛔📅 ")).toBe(true);
    expect(pausedLine.startsWith("⏸️📅 ")).toBe(true);
  });

  test("Queued rows with future-date holds show 📅 with plain regular numbers", () => {
    const cards: FmCard[] = [
      { id: "q-ordinary", t: "Ordinary queued card", s: "planned", job: "wB:p1", cts: BASE - 120_000 },
      { id: "q-future", t: "Long-horizon study after 2027-02-22", s: "planned", job: "wB:p2", cts: BASE - 60_000, n: "Time gate: not before 2027-02-22" },
    ];
    const rows = cardRows(cards, new Map(), BASE, DASH);
    const line1 = rowLine(rows[0]!, BASE, 1);
    const line2 = rowLine(rows[1]!, BASE, 10);
    expect(line1.startsWith("1. ⏳ ")).toBe(true);
    expect(line2.startsWith("10. 📅 ")).toBe(true);
    expect(line2).toContain("↳ 📅 Feb 22, 2027");
    expect(line2).not.toContain("· ⏳ ");
    expect(visWidth(line2.split("\n")[0]!)).toBeLessThanOrEqual(ROW_WIDTH);
  });

  test("Blocked row falls back to receipt.until and receipt.summary future-date prose when card.until is unset", () => {
    const cards: FmCard[] = [
      { id: "rec-until", t: "Receipt until only", s: "partial", stack: "vertex" },
      { id: "rec-prose", t: "Receipt prose only", s: "partial", stack: "vertex" },
    ];
    const receipts = new Map<string, Receipt>([
      ["rec-until", { card: "rec-until", result: "blocked", tsMs: BASE - 1200_000, summary: "Waiting on sessions.", until: "2026-12-18T16:00:00-05:00" }],
      ["rec-prose", { card: "rec-prose", result: "blocked", tsMs: BASE - 1200_000, summary: "Not before 2026-12-19 16:00 ET." }],
    ]);
    const rows = cardRows(cards, receipts, BASE, DASH);
    const untilLine = rowLine(rows.find((r) => r.key === "card:rec-until")!, BASE);
    const proseLine = rowLine(rows.find((r) => r.key === "card:rec-prose")!, BASE);
    expect(untilLine.startsWith("⛔📅 ")).toBe(true);
    expect(untilLine).toContain(`↳ 📅 [until Dec 18](<${DASH}?item=rec-until&why=1&receipt=rec-until.json>)`);
    expect(proseLine.startsWith("⛔📅 ")).toBe(true);
    expect(proseLine).toContain(`↳ 📅 [until Dec 19](<${DASH}?item=rec-prose&why=1&receipt=rec-prose.json>)`);
  });

  test("Card fix-queued-already-running-limbo: live working planned/partial cards render in Running; stale/gone/done/blocked never render as already running in Queued", () => {
    const cards: FmCard[] = [
      { id: "pl-live", t: "Planned with live working pane", s: "planned", job: "wB:pLIVE", cts: BASE - 60_000, n: "now running" },
      { id: "part-live", t: "Partial with live working pane", s: "partial", job: "wB:pLIVE2", cts: BASE - 60_000 },
      { id: "pl-stopped", t: "Stopped card with working agent", s: "planned", job: "wB:pSTOP", cts: BASE - 60_000, n: "⏹️ Stopped: owner" },
      { id: "pl-rec-done", t: "Planned card whose receipt ended after cts", s: "planned", job: "wB:pREC", cts: BASE - 120_000 },
      { id: "part-r11-slack", t: "Partial card whose R11 cts landed 3s after rAt", s: "partial", job: "wB:pREC", cts: BASE - 27_000, n: "🧾 Receipt failed (10:00): boom" },
      { id: "pl-blk", t: "Planned with stale blocked pane", s: "planned", job: "wB:p46J", cts: BASE - 600_000, n: "overseer blocked [reconcile: resume -> planned]" },
      { id: "pl-done", t: "Planned with done pane", s: "planned", job: "wB:p454", cts: BASE - 600_000 },
      { id: "pl-gone", t: "Planned with closed pane", s: "planned", job: "wB:pGONE", cts: BASE - 600_000 },
      { id: "pl-idle", t: "Planned with idle OMP pane", s: "planned", job: "wB:pIDLE", cts: BASE - 60_000 },
      { id: "pl-mixed", t: "Planned with dead pane and timer", s: "planned", job: ["wB:pGONE", "watch.timer"], cts: BASE - 600_000 },
      { id: "pl-csv-live", t: "Planned with CSV live pane and timer", s: "planned", job: "wB:pLIVE,watch.timer", cts: BASE - 60_000 },
      { id: "pl-multi-pane", t: "Planned with dead pane plus live pane", s: "planned", job: ["wB:pGONE", "wB:pLIVE"], cts: BASE - 60_000 },
    ];
    const receipts = new Map<string, Receipt>([
      ["pl-rec-done", { card: "pl-rec-done", result: "failed", tsMs: BASE - 30_000, summary: "failed earlier" }],
      ["part-r11-slack", { card: "part-r11-slack", result: "failed", tsMs: BASE - 30_000, summary: "boom" }],
    ]);
    const skipped = new Map<string, string>([
      ["pl-live", "already has a job (wB:pLIVE)"],
      ["pl-blk", "already has a job (wB:p46J)"],
      ["pl-done", "already has a job (wB:p454)"],
      ["pl-gone", "already has a job (wB:pGONE)"],
      ["pl-idle", "already has a job (wB:pIDLE)"],
    ]);
    const places: Record<string, { tab?: string; session?: string; agent?: string; gone?: boolean; host?: "rig" }> = {
      "wB:pLIVE": { tab: "live-tab", session: "wB:pLIVE", agent: "working", host: "rig" },
      "wB:pLIVE2": { tab: "live-tab-2", session: "wB:pLIVE2", agent: "working", host: "rig" },
      "wB:pSTOP": { tab: "stop-tab", session: "wB:pSTOP", agent: "working", host: "rig" },
      "wB:pREC": { tab: "rec-tab", session: "wB:pREC", agent: "working", host: "rig" },
      "wB:p46J": { tab: "flextiger", session: "wB:p46J", agent: "blocked", host: "rig" },
      "wB:p454": { tab: "charm", session: "wB:p454", agent: "done", host: "rig" },
      "wB:pGONE": { gone: true },
      "wB:pIDLE": { tab: "idle-tab", session: "wB:pIDLE", agent: "idle", host: "rig" },
    };
    const rows = cardRows(cards, receipts, BASE, DASH, { job: (j) => places[j] }, new Map(), skipped);
    const byKey = new Map(rows.map((r) => [r.key, r]));

    // Live working planned/partial cards appear in Running, NEVER Queued
    expect(byKey.get("card:pl-live")?.state).toBe("running");
    expect(byKey.get("card:part-live")?.state).toBe("running");
    // Stopped and receipt-ended cards (including R11 cts 3s after rAt) are NOT falsely promoted to Running
    expect(byKey.get("card:pl-stopped")?.state).toBe("queued");
    expect(byKey.get("card:pl-rec-done")?.state).toBe("failed");
    expect(byKey.get("card:part-r11-slack")?.state).toBe("failed");
    // Comma-separated mixed string and multi-pane array with a live second pane both resolve to Running
    expect(byKey.get("card:pl-csv-live")?.state).toBe("running");
    expect(byKey.get("card:pl-multi-pane")?.state).toBe("running");
    // Stale blocked / done / gone panes never say "already running" or "closed tab"
    for (const id of ["pl-blk", "pl-done", "pl-gone"]) {
      const r = byKey.get(`card:${id}`)!;
      expect(r.state).toBe("queued");
      expect(r.where).toBe("⏳ queued");
      expect(r.where).not.toContain("already running");
    }
    // Idle OMP pane is NOT treated as stale; shows transient reconciling label (never "already running")
    expect(byKey.get("card:pl-idle")?.state).toBe("queued");
    expect(byKey.get("card:pl-idle")?.where).toBe("🔄 reconciling job");
    // Mixed [dead pane, timer] routes to Bots section with the timer name
    expect(byKey.get("card:pl-mixed")?.state).toBe("bot");
    expect(byKey.get("card:pl-mixed")?.title).toBe("watch");
    // Global invariant: zero queued rows contain "already running"
    for (const r of rows.filter((x) => x.state === "queued")) {
      expect(r.where.toLowerCase()).not.toContain("already running");
    }
  });
});
