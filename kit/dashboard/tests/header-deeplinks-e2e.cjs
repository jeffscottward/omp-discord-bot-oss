// Headless DOM check of the Master queue header deep links (card mq-header-deeplinks, owner 2026-11-14): every header
// line opens its own filtered view. ?tab=planned / ?tab=backlog list only those states; ?tab=services&kind=bot only
// units without a timer, &kind=timer only timer units; ?tab=done the finished cards; ?tab=all&by=autogrind only the
// cards in running.json autogrind.cards. 375 px and 1440 px, dark; one screenshot per link (SHOT_DIR).
// Usage: node header-deeplinks-e2e.cjs [--live]   (--live: BASE/FM_DASHBOARD_URL; checks the views load and filter)
const lib = require("./lib.cjs");
const puppeteer = lib.puppeteer();
const path = require("path"), os = require("os"), fs = require("fs");
const RUN = lib.runTmp("fm-hdl-run-");
const results = [];
const ok = (name, cond, info) => results.push({ name, pass: !!cond, info });
const L = (m) => `https://discord.com/channels/1/2/${m}`;
const now = new Date().toISOString();
const items = { updated: "fixture", items: [
  { id: "p1", t: "Planned one", area: "Tools", s: "planned", n: "", src: L("1") },
  { id: "b1", t: "Backlog one", area: "Tools", s: "backlog", n: "", src: L("2") },
  { id: "d1", t: "Done one", area: "Tools", s: "done", n: "", src: L("3"), changed: now },
  { id: "ag1", t: "Autogrind started", area: "Tools", s: "partial", n: "", src: L("4") },
  { t: "Autogrind slug only", area: "Tools", s: "done", n: "", src: L("6"), changed: new Date(Date.now() - 13 * 3600e3).toISOString() },
  { id: "x1", t: "Other card", area: "Tools", s: "partial", n: "", src: L("5") },
] };
const running = JSON.parse(fs.readFileSync(path.join(lib.FIX, "running.json"), "utf8"));
running.autogrind = { date: now.slice(0, 10), cards: ["ag1", "autogrind-slug-only"] };

(async () => {
  const live = process.argv.includes("--live");
  let srv = null, base;
  if (live) base = (process.env.BASE || process.env.FM_DASHBOARD_URL || "http://127.0.0.1:8790/firstmate/").replace(/\/?$/, "/");
  else { srv = await lib.serveFixture({ "items.json": items, "running.json": running }); base = srv.base; }
  const shotDir = process.env.SHOT_DIR || os.tmpdir();
  const b = await puppeteer.launch({ executablePath: lib.chrome(), headless: "new", userDataDir: path.join(RUN, "prof"), env: { ...process.env, TMPDIR: RUN }, args: ["--no-first-run", "--no-default-browser-check"] });
  try {
    for (const [w, h, mob] of [[375, 812, true], [1440, 900, false]]) {
      const p = await b.newPage(); await p.setViewport({ width: w, height: h, isMobile: mob, hasTouch: mob });
      await p.emulateMediaFeatures([{ name: "prefers-color-scheme", value: "dark" }]);
      const errs = []; p.on("pageerror", (e) => errs.push(String(e)));
      const st = () => p.evaluate(() => {
        return {
          cards: [...document.querySelectorAll("#l .c[data-item]")].filter((c) => !c.closest("details:not([open])")).map((c) => c.dataset.item),
          svcs: [...document.querySelectorAll("#l [id^='svc-']")].map((e) => e.id), url: location.search,
          running: document.getElementById("t-running")?.classList.contains("on"),
        };
      });
      const go = async (name, qs) => {
        await p.goto(base + qs, { waitUntil: "networkidle0" }); await new Promise((r) => setTimeout(r, 900));
        // open every fold and press every "Show N more" so the list is complete
        // (folds render on toggle and "Show more" redraws, so wait between rounds)
        for (let k = 0; k < 4; k++) {
          await p.evaluate(() => { document.querySelectorAll("#l details").forEach((d) => { d.open = true; }); const m = [...document.querySelectorAll("#l button")].find((x) => /Show \d+ more/.test(x.textContent)); if (m) m.click(); });
          await new Promise((r) => setTimeout(r, 500));
        }
        await p.screenshot({ path: path.join(shotDir, `hdl-${name}-${w}.png`) });
        return st();
      };
      const run = live ? null : running;
      const timers = run ? run.services.filter((s) => s.timer).length : 0, bots = run ? run.services.length - timers : 0;
      let s = await go("planned", "?tab=planned");
      ok(`${w} planned`, s.cards.length && (live || s.cards.every((c) => c === "p1")), s.cards.join(","));
      s = await go("backlog", "?tab=backlog");
      ok(`${w} backlog`, s.cards.length && (live || s.cards.every((c) => c === "b1")), s.cards.join(","));
      s = await go("done", "?tab=done");
      ok(`${w} finished`, live || (s.cards.length && s.cards.every((c) => c === "d1")), s.cards.join(","));
      const sb = await go("bots", "?tab=services&kind=bot"), stm = await go("timers", "?tab=services&kind=timer"), sa = await go("services", "?tab=services");
      ok(`${w} bots view`, sb.running && sb.svcs.length && (live ? sb.svcs.length < sa.svcs.length : sb.svcs.length === bots) && sb.url.includes("kind=bot"), `${sb.svcs.length}/${sa.svcs.length} ${sb.url}`);
      ok(`${w} timers view`, stm.running && stm.svcs.length && (live ? stm.svcs.length < sa.svcs.length : stm.svcs.length === timers) && sb.svcs.length + stm.svcs.length === sa.svcs.length, `${stm.svcs.length}/${sa.svcs.length}`);
      s = await go("autogrind", "?tab=all&by=autogrind");
      const strip = await p.evaluate(() => !!document.getElementById("ag-x"));
      await p.click("#ag-x"); await new Promise((r) => setTimeout(r, 400));
      const cleared = await st();
      ok(`${w} autogrind strip + clear`, strip && !cleared.url.includes("by=autogrind") && (live ? cleared.cards.length >= s.cards.length : cleared.cards.length > s.cards.length), `${cleared.cards.length} ${cleared.url}`);
      const all = await go("all", "?tab=all");
      const agIds = await p.evaluate(() => (RUN.autogrind && RUN.autogrind.cards) || []);
      ok(`${w} autogrind`, (live ? true : s.cards.length > 0) && [...new Set(s.cards)].sort().join() === [...agIds].sort().join() && s.url.includes("by=autogrind"), `${s.cards.length} shown / ${agIds.length} started`);
      ok(`${w} no page errors`, !errs.length, errs.join(" | "));
      await p.close();
    }
  } finally {
    await b.close(); if (srv) srv.stop();
  }
  for (const r of results) console.log(`${r.pass ? "PASS" : "FAIL"} ${r.name}${r.info ? ` (${r.info})` : ""}`);
  process.exit(results.every((r) => r.pass) ? 0 : 1);
})().catch((e) => { console.error(e); process.exit(2); });
