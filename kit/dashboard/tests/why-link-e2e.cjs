// Headless check of the why panel (card why-link-dashboard, owner 2026-11-03; contract C13 in deeplink-contract.md):
// ?item=<id>&why=1[&receipt=<file>] opens the card with its latest receipt as a readable panel (no raw JSON shown).
// Live files are never changed: the fixture receipt is served to the page only. SHOT=<png> saves a 390 px screenshot.
// Moved from the rig host folder (FM_DIR) into the kit 2026-11-15 (card unit-firstmate-tests-fix): BASE set = live page, else the fixture copy.
const lib = require("./lib.cjs");
const puppeteer = lib.puppeteer();
const results = [];
const ok = (name, cond, info) => { results.push({name, pass: !!cond, info}); };
const sleep = ms => new Promise(r => setTimeout(r, ms));
(async () => {
  const tg = await lib.target(), BASE = tg.base, DATA = process.env.DATA || BASE;
  const b = await puppeteer.launch({executablePath: lib.chrome(), headless: "new", userDataDir: lib.runTmp("why-e2e-"), args: ["--no-first-run", "--no-default-browser-check"]});
  try {
    const p = await b.newPage(); await p.setViewport({width: 390, height: 844, isMobile: true, hasTouch: true});
    const errs = []; p.on("pageerror", e => errs.push(String(e))); p.on("console", m => { if (m.type() === "error" && !/404|Failed to load resource/.test(m.text())) errs.push(m.text()); });
    // Card firstmate-tests-recorders-to-lib: record the short-lived .hl and #toast marks (see lib.recordMarks).
    await lib.recordMarks(p);
    const itemsDoc = await (await fetch(DATA + "items.json", {cache: "no-store"})).json();
    const items = itemsDoc.items;
    const open = items.filter(i => i.id && i.s !== "done");
    const [card, blocker, deep] = open;
    // The second line names a report path: linkNode() (app.js) shows it as a viewer button labelled "📄 <path>" (card firstmate-tests-why-link-live-receipt-icon).
    const FILE = "e2e-why-fixture.json", RP = "~/Documents/reports/web/firstmate/flow.md", SUM = "Waiting on CI for the fixture.\nSecond line names https://github.com/o/r/pull/7 and " + RP + " and stays in full.";
    const norm = t => String(t).replace(/[\s;·|,]+/g, " ").trim(); // the live check compares with this (dash-structured-text splits at ; · | ,)
    const REC = {card: card.id, result: "blocked", summary: SUM, verified: "tests", ts: "2026-11-03T09:00:00-0500", tsMs: Date.parse("2026-11-03T14:00:00Z"),
      evidence: ["https://github.com/o/r/actions/runs/1", "/home/owner/Documents/reports/web/firstmate/flow.md", "commit abc1234 (CI)"],
      blockedBy: [blocker.id, "not-a-card-ref"], q: "https://discord.com/channels/1450000000008388608/1450000000025165824/1450000000419430400", pane: "wB:p0", by: "pane:wB:p0"};
    let advItems = null;
    await p.setRequestInterception(true);
    p.on("request", r => {
      if (advItems && /\/items\.json(\?|$)/.test(r.url())) r.respond({status: 200, contentType: "application/json", headers: {"cache-control": "no-store"}, body: advItems});
      else if (r.url().includes("/receipts/" + FILE)) r.respond({status: 200, contentType: "application/json", body: JSON.stringify(REC)});
      else if (r.url().includes("/receipts/e2e-why-badts.json")) r.respond({status: 200, contentType: "application/json", body: JSON.stringify({...REC, tsMs: 1e20, ts: "Infinity"})});
      else r.continue();
    });
    // Tap like a user: bring the control to the middle of the screen first. Puppeteer does not scroll an element that is
    // already inside the viewport, and the sticky header (about 180 px) covers the top rows: a tap there hit the header (rig 2026-11-15).
    const tap = async sel => { await p.$eval(sel, x => x.scrollIntoView({block: "center"})); await sleep(150); await p.click(sel); };
    const go = async qs => { await p.goto(BASE + qs, {waitUntil: "networkidle0"}); await sleep(1200); };
    const st = () => p.evaluate(() => {
      const w = document.getElementById("why"), vis = x => !!x && !x.closest("details:not([open]) > :not(summary)") && x.getClientRects().length > 0;
      // dash-structured-text: one .sl line per summary line. linkNode() adds "📄 " before a report path (viewer button);
      // read a copy without that label so the text equals the receipt summary. Any other change still shows.
      // "📄 ".length is 3 (surrogate pair + space).
      const plain = x => { const c = x.cloneNode(true); c.querySelectorAll("button.wlink[data-view]").forEach(b => { if (b.textContent.startsWith("📄 ")) b.textContent = b.textContent.slice(3); }); return c.textContent; };
      return {url: location.search, toast: window.__fmMarks.toast(),
        why: !!w, top: w ? Math.round(w.getBoundingClientRect().top) : null, prev: w && w.previousElementSibling ? w.previousElementSibling.id : null, text: w ? w.innerText : "",
        sum: w && w.querySelector(".wsum") ? [...w.querySelectorAll(".wsum .slt")].map(plain).join("\n") : "",
        sumViews: w ? [...w.querySelectorAll(".wsum button.wlink[data-view]")].map(x => ({view: x.dataset.view, text: x.textContent})) : [],
        evViews: w ? [...w.querySelectorAll(".wev [data-view]")].map(x => x.dataset.view) : [],
        rawOpen: w ? !!(w.querySelector('details[data-fold="why|raw"]') || {}).open : null,
        rawVisible: w ? [...w.querySelectorAll("pre")].some(vis) : null,
        links: w ? [...w.querySelectorAll("a")].map(a => ({href: a.href, target: a.target})) : [],
        jumps: w ? [...w.querySelectorAll("[data-jump]")].map(x => x.dataset.jump) : [],
        cardTitle: w && w.querySelector(":scope > .wcard") ? w.querySelector(":scope > .wcard").textContent : "",
        rows: w ? [...w.querySelectorAll(":scope > .wrow")].map(r => ({k: ((r.querySelector(".wk") || {}).textContent || "").trim(), v: ((r.querySelector(".wv") || {}).textContent || "").trim()})) : [],
        nonTitleText: w ? [...w.children].filter(c => !c.classList.contains("wcard") && c.dataset.fold !== "why|blocked").map(c => c.innerText).join("\n") : "",
        viewer: document.getElementById("v").classList.contains("on"), hl: window.__fmMarks.hl(),
        sw: document.documentElement.scrollWidth};
    });
    const rowVal = (x, key) => (x.rows.find(r => r.k === key) || {}).v || "";
    const hasBaseRows = x => rowVal(x, "Result") === "⛔ Blocked" && rowVal(x, "Verified") === "🧪 tests" && !!rowVal(x, "Card now");
    const hasValidRows = x => hasBaseRows(x) && /^🕒 /.test(rowVal(x, "Time")) && !/Invalid Date|NaN/.test(rowVal(x, "Time"));
    const noTimeRow = x => hasBaseRows(x) && !x.rows.some(r => r.k === "Time" || /🕒/.test(r.v));

    await go("?item=" + encodeURIComponent(card.id) + "&why=1&receipt=" + FILE);
    let s = await st();
    ok("why=1 + receipt: panel right under the card", s.why && s.prev === "card-" + card.id, {prev: s.prev});
    ok("panel is in view under the sticky header", s.top >= 120 && s.top <= 520, s.top);
    ok("panel shows result, verified, time and the full summary text", hasValidRows(s) && s.sum === SUM, {rows: s.rows, sum: s.sum});
    ok("summary report path is a viewer button labelled 📄 + path (the summary check above ignores only that label)", s.sumViews.some(v => v.view === "/reports/firstmate/flow.md" && v.text === "📄 " + RP), s.sumViews);
    ok("no raw JSON shown (raw fold closed)", s.why && s.rawOpen === false && !s.rawVisible && s.nonTitleText.includes("Result") && !/"card"\s*:/.test(s.nonTitleText), {why: s.why, rawOpen: s.rawOpen, rawVisible: s.rawVisible, hasResult: s.nonTitleText.includes("Result"), hasCardKey: /"card"\s*:/.test(s.nonTitleText)});
    ok("evidence and summary URLs are links in a new tab", ["https://github.com/o/r/actions/runs/1", "https://github.com/o/r/pull/7"].every(u => s.links.some(l => l.href === u && l.target === "_blank")), s.links);
    ok("q link opens the Discord message", s.links.some(l => l.href === REC.q), s.links);
    ok("report path opens in the dashboard viewer", s.evViews.includes("/reports/firstmate/flow.md"), s.evViews);
    ok("blocker chain links each card", s.jumps[0] === blocker.id && /❔ not-a-card-ref/.test(s.text), s.jumps);
    ok("address keeps item, why and receipt", new URLSearchParams(s.url).get("why") === "1" && new URLSearchParams(s.url).get("receipt") === FILE && new URLSearchParams(s.url).get("item") === card.id, s.url);
    ok("no JS errors, no sideways scroll at 390 px", !errs.length && s.sw <= 390, {errs, sw: s.sw});
    await p.evaluate(() => draw()); await sleep(300); s = await st(); // the 10 s poll rebuilds the list: the panel must come back
    ok("panel survives a list redraw (poll)", s.why && s.prev === "card-" + card.id && s.sum === SUM, {prev: s.prev});
    // The 📄 strip in st() must not hide lost text: remove the words after the summary report path, then shorten the
    // path text but keep its "📄 ". Each must fail the exact and the norm() compare; draw() rebuilds the panel after each.
    const lossy = async how => { const done = await p.evaluate(how => { const b = document.querySelector("#why .wsum button.wlink[data-view]"); if (!b || (how === "tail" && !b.nextSibling)) return false; if (how === "tail") b.nextSibling.remove(); else b.textContent = b.textContent.slice(0, -3); return true; }, how);
      const r = await st(); await p.evaluate(() => draw()); await sleep(300); return done ? r.sum : null; };
    const cutTail = await lossy("tail"), cutPath = await lossy("path"); s = await st();
    ok("summary check still fails when summary text is missing", [cutTail, cutPath].every(x => x !== null && x !== SUM && norm(x) !== norm(SUM)) && s.sum === SUM, {cutTail, cutPath, after: s.sum});
    if (process.env.SHOT) { await p.evaluate(() => document.getElementById("card-" + new URLSearchParams(location.search).get("item")).scrollIntoView({block: "start"})); await sleep(300); await p.screenshot({path: process.env.SHOT}); }

    await tap('#why .wev [data-view="/reports/firstmate/flow.md"]'); await sleep(700); s = await st();
    ok("tap on the report path opens the viewer", s.viewer, s.url);
    await p.click("#vx"); await sleep(400);
    await tap('#why [data-jump="' + blocker.id + '"]'); await sleep(1200); s = await st();
    ok("tap on a blocker chip jumps to that card; why panel stays under its own card", new URLSearchParams(s.url).get("item") === blocker.id && !new URLSearchParams(s.url).get("why") && s.prev === "card-" + card.id && s.hl.includes("card-" + blocker.id), s);
    await p.click("#back"); await sleep(1200); s = await st();
    ok("back returns to the card and its why link", new URLSearchParams(s.url).get("item") === card.id && new URLSearchParams(s.url).get("why") === "1", s.url);
    await tap("#why .wx"); await sleep(300); s = await st();
    ok("close removes the panel and why from the address", !s.why && !new URLSearchParams(s.url).get("why"), s.url);

    await go("?item=" + encodeURIComponent(card.id) + "&why=1&receipt=" + encodeURIComponent("../items.json")); s = await st();
    ok("receipt name with a folder is refused", /Receipt name refused/.test(s.toast), s.toast);
    await go("?item=" + encodeURIComponent(deep.id) + "&why=1&receipt=no-such-receipt-e2e.json"); s = await st();
    ok("missing receipt file: readable note, page works", s.why && /No receipt file no-such-receipt-e2e\.json/.test(s.text), s.text);

    await go("?item=" + encodeURIComponent(card.id) + "&why=1&receipt=e2e-why-badts.json"); s = await st();
    await p.evaluate(() => draw()); await sleep(300); const s2 = await st();
    ok("bad receipt time: panel still shows, draw() keeps working, no JS errors", s.why && s.sum === SUM && s2.why && s2.sum === SUM && noTimeRow(s) && noTimeRow(s2) && !errs.length, {errs, rows: s.rows, rows2: s2.rows, text: s.text.slice(0, 120)});
    await p.evaluate(() => document.querySelector("#s .st").click()); await sleep(500); s = await st();
    ok("leaving the card (filter tap) closes the panel; address has no why", !s.why && !new URLSearchParams(s.url).get("why"), s.url);
    await go("?item=" + encodeURIComponent(card.id) + "&why=0&receipt=" + FILE); s = await st();
    ok("why=0 does not open the panel", !s.why, s.url);

    // Regression (card unit-firstmate-tests-fix): adversarial live card and blocker titles containing "Time", "Card now", and '"card":'
    // must not spoof the bad-time or raw-JSON checks. Scoped /items.json interception works on fixtures, live v3, and live v4 (fmdata.js).
    const ADV_CARD = 'Download TimeSplitters Rewind v0.3 — Card now "card": test';
    const ADV_BLOCKER = 'Blocker with "card": and Time in title';
    try {
      advItems = JSON.stringify({...itemsDoc, items: items.map(i => i.id === card.id ? {...i, t: ADV_CARD} : i.id === blocker.id ? {...i, t: ADV_BLOCKER} : i)});
      await go("?item=" + encodeURIComponent(card.id) + "&why=1&receipt=e2e-why-badts.json");
      const s3 = await st();
      ok('bad receipt time + no raw JSON: adversarial card and blocker titles (Time / Card now / "card":) do not false-fail',
        s3.why && s3.cardTitle === "Card: " + ADV_CARD && s3.jumps[0] === blocker.id && s3.text.includes(ADV_BLOCKER) && s3.sum === SUM && noTimeRow(s3) && s3.rawOpen === false && !s3.rawVisible && s3.nonTitleText.includes("Result") && !/"card"\s*:/.test(s3.nonTitleText) && !errs.length,
        {errs, cardTitle: s3.cardTitle, rows: s3.rows, jumps: s3.jumps, hasBlocker: s3.text.includes(ADV_BLOCKER), sumOk: s3.sum === SUM, rawOpen: s3.rawOpen, rawVisible: s3.rawVisible, hasResult: s3.nonTitleText.includes("Result"), hasCardKey: /"card"\s*:/.test(s3.nonTitleText)});
    } finally { advItems = null; }

    // Real receipt from the live folder (when one exists for a listed card): the same file the bot links.
    const idx = new Set(items.map(i => i.id));
    let real = null;
    // WHY_RECEIPT_CARD=<id> picks that card's receipt (verification of a known summary shape) and fails when it has none;
    // default: the first open card with a receipt (skipped when there is none).
    const pick = process.env.WHY_RECEIPT_CARD;
    for (const i of pick ? items.filter(i => i.id === pick) : open) { const r = await fetch(DATA + "receipts/" + encodeURIComponent(i.id) + ".json", {cache: "no-store"}).catch(() => null); if (r && r.ok) { real = {id: i.id, r: await r.json()}; break; } }
    if (pick && !real) ok("live receipt " + pick + ": receipt found (WHY_RECEIPT_CARD)", false, {pick});
    if (real && idx.has(real.id)) {
      await go("?item=" + encodeURIComponent(real.id) + "&why=1"); s = await st();
      const want = norm(real.r.summary || "(no summary)"), got = norm(s.sum); let at = 0; while (at < want.length && want[at] === got[at]) at++;
      console.log("INFO live receipt " + real.id + ": " + s.sumViews.length + " report path button(s) in the summary");
      ok("live receipt " + real.id + ": summary shown in full", s.why && got === want /* dash-structured-text: summary is split into lines at ; · | , */, {at, want: want.slice(Math.max(0, at - 30), at + 50), got: got.slice(Math.max(0, at - 30), at + 50)});
    }
  } finally { await b.close(); tg.stop(); }
  const bad = results.filter(r => !r.pass);
  results.forEach(r => console.log((r.pass ? "PASS " : "FAIL ") + r.name + (r.pass ? "" : " " + JSON.stringify(r.info).slice(0, 400))));
  console.log(bad.length ? "FAIL " + bad.length + "/" + results.length : "PASS " + results.length + "/" + results.length);
  process.exit(bad.length ? 1 : 0);
})().catch(e => { console.error(e); process.exit(2); });
