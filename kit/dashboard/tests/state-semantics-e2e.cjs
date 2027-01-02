// Headless check of the Chief dashboard states + deep links (state-semantics task, 2026-10-18).
// Target: BASE (live dashboard, read-only), else a temp copy of the app with kit/dashboard/fixtures (lib.cjs).
const lib = require("./lib.cjs");
const puppeteer = lib.puppeteer();
const fs = require("fs");
const SHOTS = process.env.OUT || require("node:path").join(require("node:os").tmpdir(), "stsem");
const results = [];
const ok = (name, cond, info) => { results.push({name, pass: !!cond, info}); };
(async () => {
  const tg = await lib.target(); const BASE = tg.base; fs.mkdirSync(SHOTS, {recursive: true});
  // Own Chrome profile per run (card firstmate-tests-flaky-1114): the shared SHOTS/chrome-prof made a second run at the same
  // time (timer + manual run, or an orphan Chrome) crash with "The browser is already running".
  const b = await puppeteer.launch({executablePath: lib.chrome(), headless: "new", userDataDir: lib.runTmp("mc-ss-") + "/prof", args: ["--no-first-run", "--no-default-browser-check"]});
  const p = await b.newPage(); await p.setViewport({width: 390, height: 844, isMobile: true, hasTouch: true});
  const errs = []; p.on("pageerror", e => errs.push(String(e))); p.on("console", m => { if (m.type() === "error") errs.push(m.text()); });
  // Card firstmate-tests-recorders-to-lib: record the short-lived .hl and #toast marks (see lib.recordMarks).
  await lib.recordMarks(p);
  const go = async (qs) => { await p.goto(BASE + qs, {waitUntil: "networkidle0"}); await new Promise(r => setTimeout(r, 700)); };
  // An open fold shows ROWS_MAX (30) cards plus a "⬇️ Show N more" button (app.js fillFold). The tab checks below compare
  // whole card lists, so they press every such button first; live data had 42 done cards in 12 h (card firstmate-tests-flaky-1114).
  // Returns the number of clicks (at most 50); a button left after 50 clicks is reported as its own failed check.
  const showAll = async tab => {
    const n = await p.evaluate(() => { for (let n = 0; ; n++) { const m = document.querySelector("#l button.more"); if (!m) return n; if (n === 50) return -1; m.click(); } });
    if (n < 0) ok(tab + ": every '⬇️ Show N more' opened (50-click limit)", false, n);
    return n;
  };
  const st = () => p.evaluate(() => ({url: location.search + location.hash,
    toast: window.__mcMarks.toast(),
    tabOn: [...document.querySelectorAll(".tab.on")].map(x => x.id), stOn: [...document.querySelectorAll(".st.on")].map(x => x.textContent),
    cards: [...document.querySelectorAll("#l .c[data-item]")].filter(c => !c.closest("details:not([open])")).map(c => c.dataset.item),
    top: [...document.querySelectorAll("#l > *")].slice(0, 3).map(x => ({id: x.id, cls: x.className, text: (x.textContent || "").slice(0, 60), href: (x.querySelector("a") && x.querySelector("a").getAttribute("href")) || ""})),
    hl: window.__mcMarks.hl(), viewer: document.getElementById("v").classList.contains("on"), vt: document.getElementById("vt").textContent,
    q: document.getElementById("q").value, strips: [...document.querySelectorAll(".strip > b")].map(x => x.textContent),
    headerZ: getComputedStyle(document.querySelector("header")).zIndex, sw: document.documentElement.scrollWidth}));
  // Fixture (mc-tests, 2026-10-19): live items.json plus one card per owner state, served to the page only (live file untouched).
  const items = await (await fetch((process.env.DATA || BASE) + "items.json", {cache: "no-store"})).json();
  const L = m => "https://discord.com/channels/1/2/" + m, now = Date.now();
  // Card unit-firstmate-tests-fix (2026-12-15): the page gets a FRESH menu list (needsteps.json) that holds the message id
  // of every card's q link, so the legacy app and the v4 front both use the live-menu rule. The v4 front has no fallback
  // to the older rule (mc-dashboard 2a10d76): a stale list showed "?" counts and an empty Needs you / Open.
  // Same rule as app.js needsOwner / v4 filters.mjs needsOwner (needs-you-state-e2e, needsyou-stale-answered): keep in sync.
  const MSGQ = /^https:\/\/discord\.com\/channels\/\d+\/\d+\/(\d+)$/;
  const AGENT_STEP = /🧾 Receipt blocked(?: \([^)\n]*\))?:\s*(?:Needs|For) (?:FIRSTMATE\b|Chief(?=\s*(?:[:.,;(\[]|to\b|$)|[^\S\n]*\n|\s+[-–—]\s|\s+review\b))(?![\s\S]*🧾 Receipt blocked)/i;
  const msgId = u => { const m = MSGQ.exec(u || ""); return m ? m[1] : ""; };
  let NS = new Set();
  const hasAction = i => String(i.action || "").trim() !== "" && !(+i.queued > 0);
  // Every q id is in NS, so the page's 3-min "new menu" grace in liveQ never changes the result.
  const liveQ = i => NS.has(msgId(i.q));
  const receiptSrc = i => NS.has(msgId(i.src)) && String(i.n || "").includes("🧾 Receipt blocked") && !AGENT_STEP.test(String(i.n || "")) && !i.ext && ![].concat(i.blockedBy || []).some(x => /^(ext|time):/i.test(String(x)));
  const needsOwner = i => i.s === "blocked" ? !(+i.queued > 0) && (liveQ(i) || receiptSrc(i)) : (i.s === "waiting" || i.s === "open") && hasAction(i) && liveQ(i);
  // Guard (runs in every mode, before NS is built): when the data has no open, waiting or owner-blocked card that will
  // qualify (a Discord q link, plus an action for open/waiting, not queued), add one per state with its own q id.
  const QOFF = {waiting: 0, open: 1, blocked: 2};
  const willQualify = (i, s) => i.s === s && !!msgId(i.q) && (s === "blocked" ? !(+i.queued > 0) : hasAction(i));
  for (const s of ["open", "waiting", "blocked"]) if (!items.items.some(i => willQualify(i, s)))
    items.items.push({id: "e2e-fixture-" + s, t: "e2e fixture " + s, area: "test", s, n: "", q: L(String(9e5 + now % 1e5 + QOFF[s])), action: "e2e fixture step", changed: "2026-10-19 00:00", cts: now - 864e5, by: "manual"});
  NS = new Set(items.items.map(i => msgId(i.q)).filter(Boolean));
  const nsBody = () => JSON.stringify({at: Date.now(), ids: [...NS]});
  // Owner 2026-10-24: the Done list shows only cards finished in the last 12 h. The fixture cards are old, so in fixture
  // mode two of them get a recent write (the other two stay hidden from the list; ?item= still finds them).
  if (!tg.live) items.items.filter(i => i.s === "done").slice(0, 2).forEach((i, n) => { i.cts = now - (n + 1) * 3600e3; });
  // Card firstmate-tests-flaky-1114: 31 more recent done cards, so the fixture Done list (2 + 31 = 33) is longer than the
  // 30-row fold limit and the "⬇️ Show N more" path runs in CI too, not only when live data has more than 30.
  const FIX_DONE = 31;
  if (!tg.live) for (let n = 0; n < FIX_DONE; n++) items.items.push({id: "e2e-fixture-done-" + n, t: "e2e fixture done " + n, area: "test", s: "done", n: "", changed: "2026-10-19 00:00", cts: now - (n + 3) * 60e3, by: "manual"});
  // Card remove-main-blocker-sort-by-blocked-count: deterministic non-owner blocked chain (no q/src/action -> does not affect inF/effWaiting/partial/done).
  const BLK_FIX = [
    {id: "e2e-blk-leaf1", t: "e2e blocked leaf 1", area: "test", s: "blocked", blockedBy: ["e2e-blk-mid"], n: "leaf 1", changed: "2026-10-19 00:00", cts: now - 40e3, by: "manual"},
    {id: "e2e-blk-leaf2", t: "e2e blocked leaf 2", area: "test", s: "blocked", blockedBy: ["e2e-blk-root"], n: "leaf 2", changed: "2026-10-19 00:00", cts: now - 30e3, by: "manual"},
    {id: "e2e-blk-mid", t: "e2e blocked mid", area: "test", s: "blocked", blockedBy: ["e2e-blk-root"], n: "mid", changed: "2026-10-19 00:00", cts: now - 20e3, by: "manual"},
    {id: "e2e-blk-root", t: "e2e blocked root", area: "test", s: "blocked", n: "root", changed: "2026-10-19 00:00", cts: now - 10e3, by: "manual"},
  ];
  for (const c of BLK_FIX) if (!items.items.some(i => i.id === c.id)) items.items.push(c);
  const FIX = JSON.stringify(items);
  // changes.json (card firstmate-tests-flaky-1114): the page gets the same copy the test reads below, so the test and the
  // page judge card ages from one file (the page polls it every 10 s; build-index.py rewrites it). A failed read serves an
  // empty copy, so the page never falls back to the live file.
  const CHJ = (await fetch((process.env.DATA || BASE) + "changes.json", {cache: "no-store"}).then(r => r.ok ? r.json() : null).catch(() => null)) || {items: {}};
  await p.setRequestInterception(true);
  // 🚧 Main blocker (card firstmate-tests-flaky-1114): the bot rewrites mainblocker.json every 5 min and lists a blocker only
  // while one qualifies; the page draws the strip whenever the file lists one, so the live file made the order check pass or
  // fail by the hour. The test serves its own copy: one fresh blocker (MBF), or none when MBF is empty. `generated`/`since`
  // are set per request, so it never goes stale; MB_AGE > 0 makes `generated` that old (the page hides a file older than 15 min).
  const MB_ONE = [{name: "e2e fixture blocker", held: 3, ageMin: 90}];
  let MBF = MB_ONE, MB_AGE = 0;
  const mbBody = () => JSON.stringify({generated: Date.now() - MB_AGE, blockers: MBF.map(b => ({name: b.name, held: b.held, since: Date.now() - b.ageMin * 60e3}))});
  // ▶️ Ready for you to start (card unit-firstmate-tests-fix): serve a deterministic unblock/index.json so both STARTN > 0 and STARTN === 0 are verified in fixture CI and live runs.
  const START_TWO = ["e2e-start-1", "e2e-start-2"];
  let STARTABLE = START_TWO;
  const startBody = () => JSON.stringify({v: 1, updatedMs: 0, cards: {}, startable: STARTABLE});
  const isStartQ = x => !!x && /\bneeds\b/.test(x.cls) && /Ready for you to start \(2\)/.test(x.text) && x.href === "unblock/start.html";
  p.on("request", r => { if (/needsteps\.json/.test(r.url())) r.respond({status: 200, contentType: "application/json", body: nsBody()}); else if (/\/unblock\/index\.json(\?|$)/.test(r.url())) r.respond({status: 200, contentType: "application/json", body: startBody()}); else if (/\/mainblocker\.json(\?|$)/.test(r.url())) r.respond({status: 200, contentType: "application/json", body: mbBody()}); else if (/\/changes\.json(\?|$)/.test(r.url())) r.respond({status: 200, contentType: "application/json", body: JSON.stringify(CHJ)}); else if (/\/items\.json(\?|$)/.test(r.url())) r.respond({status: 200, contentType: "application/json", body: FIX}); else r.continue(); });
  const by = s => items.items.filter(i => i.s === s).map(i => i.id);
  // The All view groups by effective state: an owner-blocked card (needsOwner) sits in the ✍️ waiting group (app.js and
  // v4 filters.mjs effState).
  const effWaiting = () => items.items.filter(i => i.s === "waiting" || (i.s === "blocked" && needsOwner(i))).map(i => i.id);
  // Needs you lists waiting + owner-blocked cards, Open lists open cards; both only with needsOwner (an answered card is In progress only).
  const inF = k => items.items.filter(i => (i.s === k || (k === "waiting" && i.s === "blocked")) && needsOwner(i)).map(i => i.id);
  // Same lookup as app.js changedMs: cts, else a non-approximate changes.json entry, else the `changed` text.
  const CH = CHJ.items || {};
  const changedMs = i => { if (i.cts) return +i.cts; const c = CH[i.id]; if (c && c.at && !c.approx && Date.parse(c.at)) return Date.parse(c.at); return Date.parse(String(i.changed || "").replace(" ", "T")) || 0; };
  const doneWithin12h = t => items.items.filter(i => i.s === "done" && t - changedMs(i) <= 12 * 3600e3).map(i => i.id);

  await go("");
  let s = await st();
  ok("default: no JS errors, header z-index kept, no horizontal overflow", !errs.length && s.headerZ === "10" && s.sw <= 390, {errs, z: s.headerZ, sw: s.sw});
  // Owner 2026-12-16 (card remove-main-blocker-sort-by-blocked-count): 🚧 Main blocker banner is retired;
  // ✍️ Needs you is first and ▶️ Ready for you to start (N) sits directly below it even when mainblocker.json is fresh.
  ok("default: no 🚧 Main blocker strip, ✍️ Needs you group first, start-queue second (hoisted)", s.top.length >= 2 && s.top[0].id !== "mb" && !s.top.some(x => x.id === "mb" || /Main blocker/.test(x.text)) && /\bfold\b/.test(s.top[0].cls) && /Needs you/.test(s.top[0].text) && isStartQ(s.top[1]), s.top);
  ok("default: first cards are the waiting ones", JSON.stringify(s.cards.slice(0, effWaiting().length).sort()) === JSON.stringify(effWaiting().sort()), s.cards.slice(0, 4)); // All groups by state: ✍️ waiting first
  MBF = []; await go(""); s = await st();
  ok("default without a main blocker: Needs you section first, start-queue second (hoisted)", s.top.length >= 2 && s.top[0].id !== "mb" && /\bfold\b/.test(s.top[0].cls) && /Needs you/.test(s.top[0].text) && isStartQ(s.top[1]), s.top);
  MBF = MB_ONE; MB_AGE = 16 * 60e3; await go(""); s = await st();
  ok("default with a stale (16 min) mainblocker.json: no 🚧 strip, Needs you first, start-queue second", s.top.length >= 2 && s.top[0].id !== "mb" && /\bfold\b/.test(s.top[0].cls) && /Needs you/.test(s.top[0].text) && isStartQ(s.top[1]), s.top);
  MB_AGE = 0;
  STARTABLE = []; await go(""); s = await st();
  ok("default with empty startable list: no start-queue strip rendered", s.top.length >= 1 && s.top[0].id !== "mb" && /\bfold\b/.test(s.top[0].cls) && /Needs you/.test(s.top[0].text) && !s.top.some(x => /Ready for you to start/.test(x.text)), s.top);
  STARTABLE = START_TWO;

  await go("?tab=blocked"); await showAll("tab=blocked"); s = await st();
  const blkOrder = ["e2e-blk-root", "e2e-blk-mid", "e2e-blk-leaf1", "e2e-blk-leaf2"].map(id => s.cards.indexOf(id));
  const blkTags = await p.evaluate(() => ({
    root: document.querySelector('.c[data-item="e2e-blk-root"] .blocks-tag')?.textContent || "",
    mid: document.querySelector('.c[data-item="e2e-blk-mid"] .blocks-tag')?.textContent || "",
    leaf: document.querySelector('.c[data-item="e2e-blk-leaf1"] .blocks-tag')?.textContent || "",
  }));
  ok("tab=blocked sorts blockers by transitive blocked-card count descending and shows ⛓️ Blocks N", blkOrder.every(x => x >= 0) && blkOrder[0] < blkOrder[1] && blkOrder[1] < blkOrder[2] && blkOrder[2] < blkOrder[3] && blkTags.root === "⛓️ Blocks 3" && blkTags.mid === "⛓️ Blocks 1" && blkTags.leaf === "", {blkOrder, blkTags});

  await go("?tab=open"); await showAll("tab=open"); s = await st();
  ok("tab=open shows only open (unanswered) cards + needs strip on top", JSON.stringify(s.cards.sort()) === JSON.stringify(inF("open").sort()) && /Needs you/.test(s.strips[0] || "") && s.url === "?tab=open", s);
  ok("tab=open: no 🚧 Main blocker strip, ✍️ Needs you strip first, start-queue second", s.top.length >= 2 && s.top[0].id !== "mb" && /\bneeds\b/.test(s.top[0].cls) && /Needs you/.test(s.top[0].text) && isStartQ(s.top[1]), s.top);
  await go("?tab=needs"); await showAll("tab=needs"); s = await st();
  ok("tab=needs shows waiting cards", JSON.stringify(s.cards.sort()) === JSON.stringify(inF("waiting").sort()), s.cards);
  ok("tab=needs: no 🚧 Main blocker strip, ✍️ Needs you fold first, start-queue second", s.top.length >= 2 && s.top[0].id !== "mb" && /\bfold\b/.test(s.top[0].cls) && /Needs you/.test(s.top[0].text) && isStartQ(s.top[1]), s.top);
  await go("?tab=progress"); await showAll("tab=progress"); s = await st();
  // Card unit-firstmate-tests (2026-11-13) + fix-masterqueue-dashboard-count-mismatch: partial cards with a scheduled unit live in Scheduled, and blocked/time-gated partial cards live in Blocked, not In progress (guard typeof for v4 builds before isBlockedPartial is ported).
  const progWant = await p.evaluate(ids => ids.filter(id => { const i = D.items.find(x => x.id === id); return !(i && (isScheduled(i) || (typeof isBlockedPartial === "function" && isBlockedPartial(i, false)))); }), by("partial"));
  ok("tab=progress shows active partial cards only (scheduled and blocked excluded)", JSON.stringify(s.cards.sort()) === JSON.stringify(progWant.sort()), s.cards.length + " vs " + progWant.length);
  const tDone = Date.now(); await go("?tab=done"); const doneClicks = await showAll("tab=done"); s = await st();
  // The page judges the 12 h limit when it draws, the test at tDone (about 2 s earlier): a card within 2 min of 12 h is left
  // out of both lists.
  const recentDone = doneWithin12h(tDone);
  const edge = id => { const i = items.items.find(x => x.id === id); return !!i && Math.abs(Date.now() - changedMs(i) - 12 * 3600e3) < 120e3; };
  const doneGot = s.cards.filter(x => !edge(x)), doneWant = recentDone.filter(x => !edge(x));
  ok("tab=done shows the done cards of the last 12 h (owner 2026-10-24), past the 30-row fold limit", JSON.stringify(doneGot.sort()) === JSON.stringify(doneWant.sort()) && (tg.live || (recentDone.length === 2 + FIX_DONE && doneClicks >= 1)) && s.url === "?tab=done",
    {url: s.url, want: doneWant.length, got: doneGot.length, clicks: doneClicks, missing: doneWant.filter(x => !doneGot.includes(x)), extra: doneGot.filter(x => !doneWant.includes(x))});
  await go("?tab=running"); await showAll("tab=running"); s = await st();
  ok("tab=running opens Running tab with running cards first, needs strip on top", s.tabOn[0] === "t-running" && by("running").every(id => s.cards.includes(id)) && /Needs you/.test(s.strips[0] || ""), s);
  await go("?tab=reports"); s = await st();
  ok("tab=reports opens Reports with needs strip", s.tabOn[0] === "t-reports" && /Needs you/.test(s.strips[0] || ""), s.tabOn);
  ok("tab=reports: no 🚧 Main blocker strip, ✍️ Needs you strip first, start-queue second", s.top.length >= 2 && s.top[0].id !== "mb" && /\bneeds\b/.test(s.top[0].cls) && /Needs you/.test(s.top[0].text) && isStartQ(s.top[1]), s.top);
  await go("?tab=bogus"); s = await st();
  ok("tab=bogus falls back to All with a toast", /Unknown tab/.test(s.toast) && s.stOn[0].startsWith("All"), s);

  const doneId = by("done")[3], openId = by("open")[0];
  await go("?item=" + doneId); await new Promise(r => setTimeout(r, 900)); s = await st();
  ok("item=<done id> expands Done and highlights the card; URL keeps item", s.hl.includes("card-" + doneId) && s.url.includes("item=" + doneId), s);
  for (const bad of ["javascript:window.__pwned=1", "https://example.com/x.md", "//example.com/x.md"]) {
    await go("?report=" + encodeURIComponent(bad)); s = await st();
    const pw = await p.evaluate(() => window.__pwned === 1 || !!document.querySelector("#vb iframe"));
    ok("report=" + bad.slice(0, 22) + " is refused (no viewer, toast, param dropped)", !s.viewer && !pw && /Report not found/.test(s.toast) && !s.url.includes("report="), s);
  }
  await go("?item=no-such-card"); s = await st();
  ok("item=<unknown> toasts 'card not found' and shows All", /Card not found/.test(s.toast) && s.stOn[0].startsWith("All") && !s.url.includes("item="), s);
  await go("?tab=open&item=" + openId); await new Promise(r => setTimeout(r, 900)); s = await st();
  ok("tab=open&item=<open id> highlights within Open", s.hl.includes("card-" + openId) && s.url.includes("tab=open"), s);

  const cts = items.items.map(i => i.cts || 0).filter(Boolean).sort((a, b) => b - a);
  // Same rule as app.js isNew(): any of the card's last writes (hist) after the cut by someone other than mc-autoclear.
  const writesAfter = i => (Array.isArray(i.hist) && i.hist.length ? i.hist : [{by: i.by, cts: i.cts || 0}]).filter(w => w && +w.cts > cut && w.by !== "autoclear");
  const cut = cts[2] - 1, want = items.items.filter(i => writesAfter(i).length).length;
  await go("?since=" + cut); s = await st();
  const nNew = await p.$$eval("#l .c.new", x => x.length);
  ok("since=<ms> is ignored (owner 2026-10-19): no strip, no tags, param dropped", !s.strips.some(t => /Changed/.test(t)) && nNew === 0 && !s.url.includes("since="), {strips: s.strips, nNew, want});

  // Search word: the first word of 5+ letters in a card title that is not done (from the data, not hard-coded).
  const word = ((items.items.find(i => i.s !== "done" && /[a-z]{5,}/i.test(i.t || "")) || {t: "example"}).t.match(/[a-z]{5,}/i)[0]).toLowerCase();
  await go("?q=" + word); s = await st();
  ok("q=<word> prefills search and filters", s.q === word && s.cards.length > 0 && s.url.includes("q=" + word), {q: s.q, n: s.cards.length});

  // deeplink-contract.md is installed next to the app (kit/install.sh copies kit/dashboard/docs into MC_DIR).
  await go("?report=" + encodeURIComponent("/reports/chief/deeplink-contract.md")); await new Promise(r => setTimeout(r, 600)); s = await st();
  const mdText = await p.$eval("#vb", x => x.textContent.slice(0, 200));
  ok("report=<path> opens the viewer with the report", s.viewer && /contract/i.test(mdText) && s.url.includes("report="), {vt: s.vt, mdText});
  await p.click("#vx"); await new Promise(r => setTimeout(r, 300)); s = await st();
  ok("closing the viewer removes report from the URL", !s.viewer && !s.url.includes("report="), s.url);

  // URL sync on clicks
  await go(""); await p.evaluate(() => [...document.querySelectorAll(".st")].find(x => x.textContent.startsWith("⚠️ Open")).click()); s = await st();
  ok("clicking the Open filter syncs tab=open", s.url === "?tab=open", s.url);
  // Chip checks (card firstmate-tests-flaky-1114): in live data a running card may have no job (or its job ended), a unit
  // card's unit may be missing from running.json, and a blocked card's chip may point at an owner card that is not
  // waiting (the "⛔ Blocked by you" root chip). Each check uses the first candidate (at most 6 tried) with a matching
  // chip that `accept` takes. Live and v4 mode skip a check when no candidate has one; fixture mode requires it.
  const firstWith = async (ids, sel, accept = async () => true) => {
    for (const id of ids.slice(0, 6)) {
      await go("?item=" + id); await new Promise(r => setTimeout(r, 800));
      for (const el of await p.$$(sel(id))) if (await accept(el)) return {id, el};
    }
    return null;
  };
  // working chip -> Running entry -> back link to the card
  const run = await firstWith(by("running"), id => "#card-" + id + " [data-job], #card-" + id + " [data-svc]");
  if (run) {
    const runId = run.id;
    await run.el.click(); await new Promise(r => setTimeout(r, 500)); s = await st();
    const target = s.hl.find(x => /^(job|svc)-/.test(x));
    ok("working chip jumps to its ⚙️ Running entry", s.tabOn[0] === "t-running" && target && s.url.includes("tab=running"), s);
    const backChip = await p.$("#" + target + " [data-jump='" + runId + "']");
    ok("the Running entry links back to the card", !!backChip, target);
    if (backChip) { await backChip.click(); await new Promise(r => setTimeout(r, 900)); s = await st(); ok("back-link jumps to the card", s.hl.includes("card-" + runId) && s.url.includes("item=" + runId), s); }
  } else if (!tg.live) ok("running card has a job chip", false, by("running"));
  // unit chip (timer/service job)
  const unitIds = items.items.filter(i => i.s !== "done" && /\.(service|timer)$/.test(String(i.job || "")) && !/trading/i.test(i.area)).map(i => i.id);
  const unit = await firstWith(unitIds, id => "#card-" + id + " [data-svc]");
  if (unit) { await unit.el.click(); await new Promise(r => setTimeout(r, 500)); s = await st(); const t = s.hl.find(x => x.startsWith("svc-")); ok("unit chip jumps to the service row, which links back", !!t && !!(await p.$("#" + t + " [data-jump='" + unit.id + "']")), {t, card: unit.id}); }
  else if (unitIds.length && !tg.live) ok("unit card has a unit chip", false, unitIds);
  // blocked-by chip to an owner step
  const depIds = items.items.filter(i => i.s === "blocked" && i.blockedBy).map(i => i.id);
  const dep = await firstWith(depIds, id => "#card-" + id + " .chip.needc[data-jump]", async el => { const t = await el.evaluate(x => x.dataset.jump); return (items.items.find(i => i.id === t) || {}).s === "waiting"; });
  if (dep) { const tgt = await dep.el.evaluate(x => x.dataset.jump); await dep.el.click(); await new Promise(r => setTimeout(r, 900)); s = await st(); ok("'Blocked by your step' chip jumps to the owner card", s.hl.includes("card-" + tgt) && items.items.find(i => i.id === tgt).s === "waiting", {tgt}); }
  else if (depIds.length && !tg.live) ok("blocked card shows a 'Blocked by your step' chip", false, depIds);
  await p.screenshot({path: SHOTS + "/dash-default.png"});
  await go("?tab=running"); await p.screenshot({path: SHOTS + "/dash-running.png"});
  await b.close(); tg.stop();
  const fail = results.filter(r => !r.pass);
  results.forEach(r => console.log((r.pass ? "PASS " : "FAIL ") + r.name + (r.pass ? "" : "  " + JSON.stringify(r.info).slice(0, 400))));
  console.log(`${results.length - fail.length}/${results.length} passed; page errors: ${errs.length}`);
  process.exit(fail.length ? 1 : 0);
})().catch(e => { console.error(e); process.exit(2); });
