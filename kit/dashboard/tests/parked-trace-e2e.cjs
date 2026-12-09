// Headless check (card parked-card-trace-autostart, owner 2026-11-26): every parked (backlog), blocked or planned
// card shows a trace box: why it is parked, what starts it, where it runs, and a real button for an owner gate.
// Fixture copy only (items.json + running.json autogrind.gates).
const lib = require("./lib.cjs");
const puppeteer = lib.puppeteer();
const M = n => "https://discord.com/channels/1/2/" + n;
const items = {updated: "2026-11-26 12:00", items: [
  {id: "or", t: "Other repo follow-up", s: "backlog", area: "x", foundBy: "src-card", repo: "/home/u/Github/trading/vr", host: "rig",
   n: "Not fixed on the spot (other-repo): lives in the vr repo. Run this card on the rig"},
  {id: "og", t: "Owner gated card", s: "planned", area: "x", q: M(9)},
  {id: "bl", t: "Blocked card", s: "blocked", area: "x", blockedBy: "or", src: M(4)},
  {id: "src-card", t: "Source card", s: "partial", area: "x"},
  {id: "idle", t: "Stopped job card", s: "partial", area: "x", n: "fm-spawn: tab t1 [job stopped; no receipt; needs check]"},
  {id: "live", t: "Live job card", s: "partial", area: "x", n: "fm-spawn: tab t2 [job stopped; no receipt; needs check]"},
  {id: "er", t: "Owner errand card", s: "backlog", area: "x", owner: true, action: "Download the DNA file"},
  {id: "nm", t: "Owner gate without menu", s: "backlog", area: "x"},
  {id: "iso", t: "Host run card", s: "partial", area: "x", n: "🧾 Receipt blocked (11-27 12:30): Needs host run [waits for host run outside sandbox]"},
  {id: "isob", t: "Blocked isolate card", s: "blocked", area: "x", n: "🧾 Receipt blocked (11-27 12:30): Needs fm-spawn --isolate off"},
  {id: "tg", t: "Time-gated partial card", s: "partial", area: "x", until: "2026-11-28T06:30:00-05:00", n: "fm-spawn: tab t3 in worktree /tmp/wt"},
  {id: "tgw", t: "Slot-waiting partial card", s: "partial", area: "x", n: "fm-spawn: tab t4 in worktree /tmp/wt"},
  {id: "tgs", t: "Ready-to-start partial card", s: "partial", area: "x", n: "fm-spawn: tab t5 in worktree /tmp/wt"}]};
const running = {generated: "2026-11-26T12:00:00Z", jobs: [], jobsOk: true, itemJobs: {live: [{tab: "t2"}]}, services: [], autogrind: {date: "2026-11-26", cards: [], gates: {
  or: {start: false, gates: [], wait: "no free job slot in the vertex stack"},
  og: {start: false, gates: [["owner task (owner field)", "owner"]], wait: null},
  er: {start: false, gates: [["owner task (owner field)", "owner"]], wait: null},
  nm: {start: false, gates: [["owner-manual", "owner"]], wait: null},
  tg: {start: false, gates: [["waits until 2026-11-28T06:30:00-05:00", "auto"]], wait: null},
  tgw: {start: false, gates: [], wait: "no free job slot in the vertex stack"},
  tgs: {start: true, gates: [], wait: null},
  live: {start: false, gates: [["waits until 2026-11-28T06:30:00-05:00", "auto"]], wait: null}}}};
let fails = 0; const ok = (n, c, i) => { console.log((c ? "ok   " : "FAIL ") + n + (c ? "" : "  " + JSON.stringify(i))); if (!c) fails++; };
(async () => {
  const tg = await lib.serveFixture({"items.json": items, "running.json": running});
  const b = await puppeteer.launch({executablePath: lib.chrome(), headless: "new", args: ["--no-first-run"]});
  try {
    const p = await b.newPage(); const errs = []; p.on("pageerror", e => errs.push(String(e)));
    await p.goto(tg.base + "?tab=all", {waitUntil: "networkidle0"}); await new Promise(r => setTimeout(r, 800)); await lib.expandAll(p);
    const tr = id => p.$eval("#card-" + id + " .trace", e => e.textContent).catch(() => "");
    const t1 = await tr("or");
    ok("backlog card: why parked from the note", t1.includes("🧭 Parked: other-repo: lives in the vr repo"), t1);
    ok("backlog card: autogrind start + wait", t1.includes("▶️ Starts: 🤖 autogrind, waiting: no free job slot"), t1);
    ok("backlog card: repo + host", t1.includes("📁 ~/Github/trading/vr") && t1.includes("🖥️ rig"), t1);
    ok("backlog card: found-by link", t1.includes("🔗 Found by src-card"), t1);
    const t2 = await tr("og");
    ok("owner gate: reason + real button", t2.includes("✍️ owner gate: owner task") &&
      await p.$eval("#card-og .trace button[data-open]", e => e.dataset.open).catch(() => "") === M(9), t2);
    const t3 = await tr("bl");
    ok("blocked card: starts when blocker is done", t3.includes("blocked by or") && t3.includes("starts when or is done"), t3);
    ok("partial card in work: no trace", !(await tr("src-card")));
    const t4 = await tr("idle");
    ok("partial card with no live job (needs check): trace", t4.includes("needs check") && t4.includes("fm set idle planned"), t4);
    ok("partial card with a live job: no trace", !(await tr("live")));
    const t5 = await tr("er");  // card owner-gate-false-positives-1127
    ok("owner errand: shows its action, no 'no menu' warning", t5.includes("👤 your errand: Download the DNA file") && !t5.includes("no menu yet"), t5);
    const t6 = await tr("nm");
    ok("owner gate with no menu and no action: warning stays", t6.includes("⚠️ owner step has no menu yet"), t6);
    const tIso = await tr("iso");
    ok("isolate-off partial card: clear FIRSTMATE host-start trace (never not-a-candidate)",
      tIso.includes("waits for host run outside sandbox") && tIso.includes("FIRSTMATE starts it outside the sandbox: fm-spawn --isolate service-deploy|off") && !tIso.includes("not an autogrind candidate"), tIso);
    const tIsoB = await tr("isob");
    ok("isolate-off blocked card: clear FIRSTMATE host-start trace",
      tIsoB.includes("FIRSTMATE starts it outside the sandbox: fm-spawn --isolate service-deploy|off") && !tIsoB.includes("not an autogrind candidate"), tIsoB);
    const tTg = await tr("tg");
    ok("time-gated partial card: shows until gate + autogrind auto-resume",
      tTg.includes("waits until 2026-11-28T06:30:00-05:00") && tTg.includes("🤖 autogrind starts it when this clears") && !tTg.includes("not an autogrind candidate"), tTg);
    const tTgw = await tr("tgw");
    ok("wait-only partial card: shows wait reason (never 'job ended')",
      tTgw.includes("🧭 Parked: no free job slot in the vertex stack") && tTgw.includes("🤖 autogrind, waiting: no free job slot") && !tTgw.includes("job ended"), tTgw);
    const tTgs = await tr("tgs");
    ok("start-ready partial card: shows dash why + starts on next run (never 'job ended')",
      tTgs.includes("🧭 Parked: —") && tTgs.includes("🤖 autogrind starts it on its next run") && !tTgs.includes("job ended"), tTgs);
    ok("no page errors", !errs.length, errs);
  } finally { await b.close(); tg.stop(); }
  console.log(fails ? `FAIL: ${fails}` : "PASS: parked-trace e2e"); process.exit(fails ? 1 : 0);
})();
