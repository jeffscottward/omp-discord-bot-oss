// Regression tests for link-contract-e2e.cjs (card unit-firstmate-tests-fix, 2026-11-21 & 2026-11-27):
// 1. Retry resilience: survives a failed FIRST items.json fetch held past the old 10 s budget (12 s hold).
// 2. Quiet board: all state groups start folded (0 waiting/open/running/needsOwner -> 0 initial .c nodes);
//    auditPage() expands all folds and audits every card across all 4 folded groups.
// 3. Mixed board: 1 open running card + 1 folded planned card with GitHub link; auditPage() still expands the
//    folded group and audits both cards (closedGroups === 0).
// Always uses its own fixture copies over one Chromium browser (isolated browser contexts); BASE and argv are ignored.
const fs = require("fs");
const path = require("path");
const lib = require("./lib.cjs");
const { auditPage } = require("./link-contract-e2e.cjs");
const puppeteer = lib.puppeteer();
const RUN = lib.runTmp("fm-contract-retry-");

async function withContext(b, fn) {
  const ctx = await b.createBrowserContext();
  try {
    const p = await ctx.newPage(); const errs = [];
    p.on("pageerror", e => errs.push(String(e)));
    await p.setViewport({ width: 390, height: 844 });
    return await fn(p, errs);
  } finally {
    await ctx.close();
  }
}

async function runRetryScenario(b) {
  const tg = await lib.serveFixture();
  try {
    const expectedCards = JSON.parse(fs.readFileSync(path.join(tg.dir, "items.json"), "utf8")).items.filter(i => i.s !== "done").length;
    return await withContext(b, async (p, errs) => {
      // Fail exactly the first items.json request (boot fetch), then hold every later items.json poll until 12 s
      // after start so recovery provably outlasts the old 10 s budget.
      let firstItems = true, failed = 0, heldUntil = 0;
      await p.setRequestInterception(true);
      p.on("request", async r => {
        if (/\/items\.json(\?|$)/.test(r.url())) {
          if (firstItems) { firstItems = false; failed++; r.abort("failed").catch(() => {}); return; }
          const ms = heldUntil - Date.now(); if (ms > 0) await new Promise(res => setTimeout(res, ms).unref());
        }
        r.continue().catch(() => {}); // the page can close mid-hold; a gone request is fine
      });
      const t0 = Date.now();
      heldUntil = t0 + 12000;
      await p.goto(tg.base + "?tab=all", { waitUntil: "networkidle0" });
      const res = await auditPage(p, tg.base, { errs });
      const tookMs = res.readyAt - t0;
      const pass = failed === 1 && tookMs > 10000 && res.pass && res.cards === expectedCards && res.closedGroups === 0 && res.bad.length === 0 && errs.length === 0 && /live ✓/.test(res.status);
      return { pass, failedFirstFetch: failed, recoveredAfterMs: tookMs, expectedCards, cards: res.cards, closedGroups: res.closedGroups, bad: res.bad, status: res.status, jsErrors: errs };
    });
  } finally { tg.stop(); }
}

async function runQuietBoardScenario(b) {
  // 4 cards across 4 default-folded state groups (IDs distinct from fixtures/running.json; q-blocked omits action so needsOwner stays false).
  const quietItems = {
    updated: "2026-11-27 15:38 UTC",
    items: [
      { id: "q-partial", t: "Partial card", s: "partial", area: "Infra", src: "https://discord.com/channels/1/2/201" },
      { id: "q-blocked", t: "Blocked card", s: "blocked", area: "Infra", src: "https://discord.com/channels/1/2/202" },
      { id: "q-planned", t: "Planned card", s: "planned", area: "Infra", src: "https://discord.com/channels/1/2/203", l: "https://github.com/o/r/pull/1" },
      { id: "q-backlog", t: "Backlog card", s: "backlog", area: "Infra", src: "https://discord.com/channels/1/2/204" },
    ],
  };
  const tg = await lib.serveFixture({ "items.json": quietItems });
  try {
    const pre = await withContext(b, async (p, errs) => {
      const nav = await p.goto(tg.base + "?tab=all", { waitUntil: "networkidle0" });
      const httpStatus = nav ? nav.status() : null;
      if (httpStatus !== 200) {
        console.error("quiet pre goto failed:", JSON.stringify({ url: p.url(), httpStatus, errs }));
        throw new Error(`quiet board HTTP ${httpStatus} (${p.url()})`);
      }
      try {
        await p.waitForSelector("#l details.fold", { timeout: 30000 });
      } catch (e) {
        const why = await p.evaluate(() => ({
          status: document.getElementById("u")?.textContent || "",
          cards: document.querySelectorAll(".c").length,
          groups: document.querySelectorAll("#l details.fold").length,
          openGroups: document.querySelectorAll("#l details.fold[open]").length,
          listText: document.getElementById("l")?.textContent?.slice(0, 200) || "",
        })).catch(err => ({ evalError: String(err) }));
        console.error("quiet pre wait failed:", JSON.stringify({ url: p.url(), httpStatus, ...why, errs }));
        throw e;
      }
      const dom = await p.evaluate(() => ({
        preCards: document.querySelectorAll(".c").length,
        preGroups: document.querySelectorAll("#l details.fold").length,
        preOpen: document.querySelectorAll("#l details.fold[open]").length,
      }));
      return { ...dom, errs };
    });
    const res = await withContext(b, async (p, errs) => {
      await p.goto(tg.base + "?tab=all", { waitUntil: "networkidle0" });
      return await auditPage(p, tg.base, { errs });
    });
    const pass = pre.errs.length === 0 && pre.preCards === 0 && pre.preGroups === 4 && pre.preOpen === 0 &&
      res.pass && res.cards === 4 && res.links === 4 && res.ghBtn === 1 && res.closedGroups === 0 && res.bad.length === 0 && res.jsErrors.length === 0;
    return { pass, preCards: pre.preCards, preGroups: pre.preGroups, preOpen: pre.preOpen, cards: res.cards, links: res.links, ghBtn: res.ghBtn, closedGroups: res.closedGroups, bad: res.bad, jsErrors: [...pre.errs, ...res.jsErrors] };
  } finally { tg.stop(); }
}

async function runMixedBoardScenario(b) {
  const mixedItems = {
    updated: "2026-11-27 15:38 UTC",
    items: [
      { id: "m-running", t: "Running card", s: "running", area: "Infra", src: "https://discord.com/channels/1/2/301" },
      { id: "m-planned", t: "Planned card", s: "planned", area: "Infra", src: "https://discord.com/channels/1/2/302", l: "https://github.com/o/r/pull/2" },
    ],
  };
  const tg = await lib.serveFixture({ "items.json": mixedItems });
  try {
    const res = await withContext(b, async (p, errs) => {
      await p.goto(tg.base + "?tab=all", { waitUntil: "networkidle0" });
      return await auditPage(p, tg.base, { errs });
    });
    const pass = res.pass && res.cards === 2 && res.links === 2 && res.ghBtn === 1 && res.closedGroups === 0 && res.bad.length === 0 && res.jsErrors.length === 0;
    return { pass, cards: res.cards, links: res.links, ghBtn: res.ghBtn, closedGroups: res.closedGroups, bad: res.bad, jsErrors: res.jsErrors };
  } finally { tg.stop(); }
}

(async () => {
  let b;
  try {
    b = await puppeteer.launch({ executablePath: lib.chrome(), headless: true, env: { ...process.env, TMPDIR: RUN }, args: ["--no-sandbox", `--user-data-dir=${RUN}/prof`] });
    const retry = await runRetryScenario(b);
    const quiet = await runQuietBoardScenario(b);
    const mixed = await runMixedBoardScenario(b);
    const pass = retry.pass && quiet.pass && mixed.pass;
    console.log(JSON.stringify({ pass, retry, quiet, mixed }, null, 1));
    process.exitCode = pass ? 0 : 1; // no process.exit here: finally must close Chrome
  } finally {
    if (b) await b.close();
  }
})().catch(e => { console.error(e); process.exit(2); });
