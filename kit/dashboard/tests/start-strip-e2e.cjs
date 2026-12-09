// Headless check (card start-queue-page + fm-start-split-force-start):
// - "▶️ Ready for you to start (N)" shows on the default dashboard view when unblock/index.json lists startable cards.
// - "⚠️ Force start (M)" links to unblock/start.html#force-start when forceStartable is non-empty (using .strip.since when startable is empty).
// - Strip is absent when both startable and forceStartable are empty. Fixture copy only.
const lib = require("./lib.cjs");
const puppeteer = lib.puppeteer();
let fails = 0; const ok = (n, c, i) => { console.log((c ? "ok   " : "FAIL ") + n + (c ? "" : "  " + JSON.stringify(i))); if (!c) fails++; };
async function strip(list, forceList) {
  const idx = {v: 1, updatedMs: 0, cards: {}, startable: list};
  if (forceList !== undefined) idx.forceStartable = forceList;
  const tg = await lib.serveFixture({"unblock/index.json": idx});
  const b = await puppeteer.launch({executablePath: process.env.CHROME_BIN, args: ["--no-sandbox"], userDataDir: lib.runTmp("fm-start-strip-")});
  try {
    const p = await b.newPage(); const errs = [];
    p.on("pageerror", e => errs.push(String(e)));
    await p.setViewport({width: 375, height: 800});
    await p.goto(tg.base, {waitUntil: "networkidle0"});
    await new Promise(r => setTimeout(r, 1500));
    const links = await p.$$eval('a[href="unblock/start.html"]', a => a.map(x => x.textContent));
    const forceLinks = await p.$$eval('a[href="unblock/start.html#force-start"]', a => a.map(x => ({text: x.textContent, cls: x.closest(".strip")?.className || ""})));
    return {links, forceLinks, errs};
  } finally { await b.close(); tg.stop(); }
}
(async () => {
  const on = await strip(["a", "b", "c"]);
  ok("strip on the default view with the count", on.links.length === 1 && on.links[0] === "▶️ Ready for you to start (3)" && on.forceLinks.length === 0, on);
  ok("no page errors", on.errs.length === 0, on.errs);
  const off = await strip([], []);
  ok("no strip when both lists are empty", off.links.length === 0 && off.forceLinks.length === 0, off);
  const forceOnly = await strip([], ["x", "y"]);
  ok("force-only shows Force start (2) in .strip.since and no Ready link",
    forceOnly.links.length === 0 && forceOnly.forceLinks.length === 1
    && forceOnly.forceLinks[0].text === "⚠️ Force start (2)"
    && /\bsince\b/.test(forceOnly.forceLinks[0].cls) && !/\bneeds\b/.test(forceOnly.forceLinks[0].cls),
    forceOnly);
  const both = await strip(["a"], ["x", "y"]);
  ok("combined shows Ready (1) and Force start (2) in .strip.needs",
    both.links.length === 1 && both.links[0] === "▶️ Ready for you to start (1)"
    && both.forceLinks.length === 1 && both.forceLinks[0].text === "⚠️ Force start (2)"
    && /\bneeds\b/.test(both.forceLinks[0].cls),
    both);
  console.log(fails ? `FAIL: ${fails}` : "start-strip-e2e: all checks passed");
  process.exit(fails ? 1 : 0);
})().catch(e => { console.error(e); process.exit(2); });
