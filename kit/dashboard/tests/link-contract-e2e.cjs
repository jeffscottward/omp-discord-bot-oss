// UI/function contract check (owner 2026-10-19): clicking a card ALWAYS opens a Discord message.
// Non-Discord targets (GitHub PR, report, other links) must appear as separate buttons, never as the card's own link.
// Read-only. Usage: node link-contract-e2e.cjs [url]
// Target: [url], else BASE (live dashboard), else a temp copy of the app with kit/dashboard/fixtures.
const lib = require("./lib.cjs");
const DISCORD = /^https:\/\/discord\.com\/channels\//;
const baseFromArg = u => u.replace(/[?#].*$/, "").replace(/\/index\.html$/, "");

async function auditPage(p, base, { waitTimeoutMs = 30000, expandTimeoutMs = 10000, errs = [] } = {}) {
  // Card unit-firstmate-tests-fix (2026-11-21): the first items.json fetch can fail or run slow under load; app.js
  // then draws no card and retries every 10 s, so the old 10 s wait timed out on a page that recovers seconds later
  // (live runs failed at 02:04, 04:04, 05:34 while v4 passed). Wait past two retry cycles.
  // Card unit-firstmate-tests-fix (2026-11-27): unslop-fix-firstmate-dashboard folds every state group except
  // waiting/open/running/needsOwner on ?tab=all, and foldKeep only builds .c nodes when a fold opens. On a quiet
  // board with 0 urgent/running cards, #l renders closed details.fold groups and 0 .c cards until Expand all runs.
  // Also wait past v4's initial partial load ("loading older cards") before expanding, then require zero closed folds.
  let readyAt;
  try {
    await p.waitForFunction(
      () => !/loading older cards/.test(document.getElementById("u")?.textContent || "") && !!document.querySelector("#l details.fold, .c"),
      { timeout: waitTimeoutMs }
    );
    readyAt = Date.now();
    await lib.expandAll(p);
    await p.waitForFunction(
      () => document.querySelectorAll(".c").length > 0 && document.querySelectorAll("#l details.fold:not([open])").length === 0,
      { timeout: expandTimeoutMs }
    );
  } catch (e) {
    const why = await p.evaluate(() => ({
      status: document.getElementById("u")?.textContent || "",
      cards: document.querySelectorAll(".c").length,
      groups: document.querySelectorAll("#l details.fold").length,
      openGroups: document.querySelectorAll("#l details.fold[open]").length,
      closedGroups: document.querySelectorAll("#l details.fold:not([open])").length,
      hasExpand: Boolean(document.querySelector('#l [data-fbar="expand"]')),
      listText: document.getElementById("l")?.textContent?.slice(0, 200) || "",
    })).catch(err => ({ evalError: String(err) }));
    console.error("audit wait+expand failed:", JSON.stringify(why), "page errors:", errs);
    throw e;
  }
  const r = await p.evaluate(() => {
    const cards = [...document.querySelectorAll(".c")];
    const bad = cards
      .filter(c => c.tagName === "A" && !/^https:\/\/discord\.com\/channels\//.test(c.getAttribute("href") || ""))
      .map(c => c.dataset.item + " -> " + c.getAttribute("href"));
    const ghBtn = [...document.querySelectorAll(".c a.rep")].filter(a => /github\.com/.test(a.href)).length;
    const closedGroups = document.querySelectorAll("#l details.fold:not([open])").length;
    const status = document.getElementById("u")?.textContent || "";
    return { cards: cards.length, links: cards.filter(c => c.tagName === "A").length, closedGroups, bad, ghBtn, status };
  });
  // Data side: every q/src that is not a Discord link is a contract break in items.json too.
  const baseSlash = base.endsWith("/") ? base : base + "/";
  const resp = await fetch(baseSlash + "items.json", { cache: "no-store" });
  if (!resp.ok) throw new Error(`items.json HTTP ${resp.status} (${baseSlash}items.json)`);
  const items = (await resp.json()).items;
  const badData = items.filter(i => (i.q && !DISCORD.test(i.q)) || (i.src && !DISCORD.test(i.src))).map(i => i.id);
  const pass = r.cards > 0 && r.closedGroups === 0 && r.bad.length === 0 && errs.length === 0;
  return { pass, ...r, badData, readyAt, jsErrors: errs };
}

module.exports = { auditPage, DISCORD };

if (require.main === module) {
  const puppeteer = lib.puppeteer();
  const RUN = lib.runTmp("fm-contract-"); // Chrome profile + Chrome temp files; removed at exit (card test-tmp-leak)
  (async () => {
    const tg = process.argv[2] ? { base: baseFromArg(process.argv[2]), stop: () => {} } : await lib.target();
    const URL = process.argv[2] || tg.base + "?tab=all";
    let b;
    try {
      b = await puppeteer.launch({ executablePath: lib.chrome(), headless: true, env: { ...process.env, TMPDIR: RUN }, args: ["--no-sandbox", `--user-data-dir=${RUN}/prof`] });
      const p = await b.newPage(); const errs = [];
      p.on("pageerror", e => errs.push(String(e)));
      await p.setViewport({ width: 390, height: 844 });
      await p.goto(URL, { waitUntil: "networkidle0" });
      const res = await auditPage(p, tg.base, { errs });
      const { readyAt, status, ...out } = res;
      console.log(JSON.stringify(out, null, 1));
      process.exitCode = res.pass ? 0 : 1;
    } finally {
      try { if (b) await b.close(); } finally { tg.stop(); }
    }
  })().catch(e => { console.error(e); process.exit(2); });
}
