// Headless check (card unslop-fix-firstmate-dashboard, unslop audit 2026-11-16): cards show no Herdr pane IDs and no
// home folder paths (the full note stays behind "🔎 Details"); the fm-spawn line that repeats the title is hidden; job,
// blocker and tag links are plain text (no border, no fill, no spinner); cards have no border; in ?tab=all only the
// Running and needs-you groups start open, plus any group that holds a card that needs the owner; folds saved before this
// change (key "fm.folds") lose their Items-view entries once; a deep link opens its card's group; a tag filter opens every
// group. Fixture copy only.
const lib = require("./lib.cjs");
const puppeteer = lib.puppeteer();
const M = n => "https://discord.com/channels/1/2/" + n;
const items = {updated: "2026-11-16 12:00", items: [
  {id: "run1", t: "Running card", s: "running", area: "x", src: M(11), job: "wB:p2BY", tags: ["alpha", "beta"],
    n: "fm-spawn: tab 🤖 Running card… (wB:p2BY) in worktree /home/someone/Github/tools/repo-wt-running-card (ws/running-card)"},
  {id: "run2", t: "Receipt card", s: "running", area: "x", src: M(12),
    n: "🧾 Receipt blocked (11-16 01:24, pane wB:p2BC): Live finding (job wB:p23R, history 1.4.0) in /home/someone/Github/x/report.md"},
  {id: "run3", t: "Other formats card", s: "running", area: "x", src: M(17), n: "status ok (pane=wB:p2BY) tabs [wB:tCY/tDR] cwd:/home/someone/Github/x/y"},
  {id: "op1", t: "Open question card", s: "open", area: "x", q: M(16), action: "Answer it", n: "open note"},
  {id: "own1", t: "Owner step card", s: "blocked", area: "x", q: M(13), action: "Pick one option", n: "plain note"},
  {id: "blk1", t: "Blocked card", s: "blocked", area: "x", n: "waiting on external vendor"},
  {id: "pl1", t: "Planned card", s: "planned", area: "x", n: "note with no pane", tags: ["alpha"]},
  {id: "wt1", t: "Waiting card", s: "waiting", area: "x", q: M(14), action: "Approve it", n: "waiting note"},
  {id: "qu1", t: "Queued card", s: "partial", area: "x", q: M(15), queued: Date.now() - 6e4, n: "queued note"},
  {id: "ow1", t: "Owner step", s: "planned", owner: true, area: "x", n: "owner note"},
  {id: "pa1", t: "In progress card", s: "partial", area: "x", n: "partial note"},
  {id: "bk1", t: "Backlog card", s: "backlog", area: "x"},
]};
const running = {generated: new Date().toISOString(), host: "example-host", hostLabel: "local", jobsOk: true, services: [], itemUnits: {}, itemJobs: {run1: ["wB:p2BY"]},
  jobs: [{id: "wB:p2BY", tab: "wB:t2BY", title: "RUN: Running card job", status: "working", cwd: "~/Github", started: new Date().toISOString(), active: new Date().toISOString(), tasks: [], items: ["run1"]}]};
let fails = 0; const ok = (n, c, i) => { console.log((c ? "ok   " : "FAIL ") + n + (c ? "" : "  " + JSON.stringify(i))); if (!c) fails++; };
(async () => {
  const tg = await lib.serveFixture({"items.json": items, "running.json": running});
  const b = await puppeteer.launch({executablePath: lib.chrome(), headless: "new", userDataDir: lib.runTmp("fm-unslop-"), args: ["--no-first-run"]});
  try {
    for (const [w, h] of [[1440, 900], [375, 812]]) {
      const p = await b.newPage(); await p.setViewport({width: w, height: h}); const errs = []; p.on("pageerror", e => errs.push(String(e)));
      await p.goto(tg.base + "?tab=all", {waitUntil: "networkidle0"}); await new Promise(r => setTimeout(r, 700));
      const s = await p.evaluate(() => {
        const vis = e => !!(e.offsetWidth || e.offsetHeight), txt = id => { const c = document.getElementById("card-" + id); return c ? [...c.querySelectorAll(".m")].filter(vis).map(m => m.textContent).join(" | ") : null; };
        const box = e => { const s = getComputedStyle(e); return parseFloat(s.borderTopWidth) > 0 && parseFloat(s.borderBottomWidth) > 0 && parseFloat(s.borderLeftWidth) > 0 && parseFloat(s.borderRightWidth) > 0; };
        return {
          open: Object.fromEntries([...document.querySelectorAll("#l details.fold")].map(d => [d.dataset.fold.split("|").pop(), d.open])),
          run1: txt("run1"), run2: txt("run2"), run3: txt("run3"), own1: txt("own1"),
          more: [...document.querySelectorAll("#l [data-more]")].map(x => x.closest(".c").dataset.item),
          spin: document.querySelectorAll("#l .c .spin").length,
          chipBoxes: [...document.querySelectorAll("#l .c .chip")].filter(x => { const s = getComputedStyle(x); return parseFloat(s.borderTopWidth) > 0 || s.backgroundColor !== "rgba(0, 0, 0, 0)"; }).map(x => x.textContent),
          job: (document.querySelector("#card-run1 [data-job]") || {}).textContent || "",
          tags: [...document.querySelectorAll("#card-run1 .chip.tag")].map(x => x.textContent),
          plainBoxed: [...document.querySelectorAll("#l .c[data-item]")].filter(c => !c.classList.contains("need") && !c.classList.contains("queued") && box(c)).map(c => c.dataset.item),
          need: (c => c && box(c))(document.getElementById("card-wt1")),
          // Running view: a failed unit and a working job keep their highlight border (CSS check on detached-style nodes)
          runCss: ["c sv failed", "c jb jwk"].map(k => { const d = document.createElement("div"); d.className = k; document.body.append(d); const r = box(d); d.remove(); return r; }),
          overflow: document.documentElement.scrollWidth > innerWidth + 1,
        };
      });
      ok(w + ": Running, Waiting and Open groups open", s.open.running === true && s.open.waiting === true && s.open.open === true, s.open);
      ok(w + ": owner-blocked card hoisted into open waiting group; non-owner blocked group folded", s.open.waiting === true && s.open.blocked === false && s.own1 !== null, {open: s.open, own1: s.own1});
      ok(w + ": other groups folded", s.open.planned === false && s.open.partial === false && s.open.backlog === false, s.open);
      ok(w + ": fm-spawn note hidden (no title repeat, pane ID, path)", s.run1 !== null && !/fm-spawn|wB:p|\/home\/|Running card…/.test(s.run1), s.run1);
      ok(w + ": receipt note keeps text, drops pane IDs and folder path", /Receipt blocked \(11-16 01:24\): Live finding \(history 1\.4\.0\) in report\.md/.test(s.run2) && !/wB:p|\/home\//.test(s.run2), s.run2);
      ok(w + ": other ID and path forms are shortened too", /\| status ok tabs cwd:y$/.test(s.run3 || ""), s.run3);
      ok(w + ": plain note unchanged, no Details button", /plain note/.test(s.own1) && !s.more.includes("own1"), {own1: s.own1, more: s.more});
      ok(w + ": Details button on shortened notes", s.more.includes("run1") && s.more.includes("run2"), s.more);
      ok(w + ": job status is plain text without spinner", /🔄 Working: RUN: Running card job/.test(s.job) && s.spin === 0, {job: s.job, spin: s.spin});
      ok(w + ": tags show as plain text", s.tags.join() === "#alpha,#beta", s.tags);
      ok(w + ": no chip has a border or fill", !s.chipBoxes.length, s.chipBoxes);
      ok(w + ": cards have no border", !s.plainBoxed.length, s.plainBoxed);
      ok(w + ": needs-you card keeps its border", s.need === true, s.need);
      ok(w + ": failed unit and working job keep their border in Running", s.runCss.every(Boolean), s.runCss);
      ok(w + ": no horizontal overflow", !s.overflow, s);
      const url0 = p.url();
      const d1 = await p.evaluate(() => { const m = document.querySelector("#card-run2 [data-more]"); const notCancelled = m.dispatchEvent(new MouseEvent("click", {bubbles: true, cancelable: true})); const f = document.querySelector("#card-run2 .m.full"); return {notCancelled, shown: !!f.offsetHeight, text: f.textContent, label: m.textContent, exp: m.getAttribute("aria-expanded")}; });
      ok(w + ": Details opens the full note in place (click cancelled: the card link does not open)", !d1.notCancelled && d1.shown && /wB:p2BC/.test(d1.text) && /\/home\/someone\/Github\/x\/report\.md/.test(d1.text) && d1.label === "🔎 Less" && d1.exp === "true" && p.url() === url0, d1);
      await p.click("#t-running"); await new Promise(r => setTimeout(r, 300)); await p.click("#t-items"); await new Promise(r => setTimeout(r, 400));
      const d3 = await p.evaluate(() => { const c = document.getElementById("card-run2"), m = c && c.querySelector("[data-more]"); return {full: !!c && c.classList.contains("full"), exp: m && m.getAttribute("aria-expanded")}; });
      ok(w + ": open Details stays open after a redraw", d3.full && d3.exp === "true", d3);
      const d2 = await p.evaluate(() => { const m = document.querySelector("#card-run2 [data-more]"); m.click(); return {shown: !!document.querySelector("#card-run2 .m.full").offsetHeight, label: m.textContent}; });
      ok(w + ": Less closes it", !d2.shown && d2.label === "🔎 Details", d2);
      await p.goto(tg.base + "?tag=alpha", {waitUntil: "networkidle0"}); await new Promise(r => setTimeout(r, 500));
      const t1 = await p.evaluate(() => [...document.querySelectorAll("#l .c[data-item]")].filter(c => !c.closest("details:not([open])")).map(c => c.dataset.item).sort());
      ok(w + ": a tag filter shows its cards in every group (planned too)", t1.join() === "pl1,run1", t1);
      // ... also over saved folds, and a tap saves nothing; Collapse all / Expand all are hidden there.
      const seed = JSON.stringify({"items/all/state|planned": false, "items/all/state|running": false});
      await p.evaluate(v => localStorage.setItem("fm.folds2", v), seed);
      await p.goto(tg.base + "?tag=alpha", {waitUntil: "networkidle0"}); await new Promise(r => setTimeout(r, 500));
      const t2 = await p.evaluate(() => ({open: [...document.querySelectorAll("#l details.fold")].filter(d => /\|(planned|running)$/.test(d.dataset.fold)).map(d => d.open),
        bar: [...document.querySelectorAll('#l [data-fbar]')].map(b => b.hidden && !b.offsetWidth)}));
      await p.click('#l details.fold[data-fold="items/all/state|planned"] > summary'); await new Promise(r => setTimeout(r, 300));
      const t3 = await p.evaluate(() => localStorage.getItem("fm.folds2"));
      ok(w + ": tag filter opens groups over saved folds, saves nothing, hides Collapse/Expand all", t2.open.length === 2 && t2.open.every(Boolean) && t2.bar.length === 2 && t2.bar.every(Boolean) && t3 === seed, {t2, t3});
      await p.evaluate(() => localStorage.removeItem("fm.folds2"));
      // Last (Expand all is saved and would open the folds checked above): queued and owner cards keep their marks.
      await p.goto(tg.base + "?tab=all", {waitUntil: "networkidle0"}); await new Promise(r => setTimeout(r, 400)); await lib.expandAll(p);
      const bd = await p.evaluate(() => { const g = id => document.getElementById("card-" + id), cs = c => c ? getComputedStyle(c) : null;
        const q = cs(g("qu1")), o = cs(g("ow1")); return {queued: !!q && ["Top", "Right", "Bottom", "Left"].every(k => parseFloat(q["border" + k + "Width"]) > 0), ownerLeft: o ? parseFloat(o.borderLeftWidth) : 0}; });
      ok(w + ": queued card keeps its border, an owner step its left bar", bd.queued && bd.ownerLeft >= 4, bd);
      // A deep link opens the card's folded group (and saves it, as before: the why panel and Back rely on it).
      await p.evaluate(() => localStorage.removeItem("fm.folds2"));
      await p.goto(tg.base + "?item=pl1", {waitUntil: "networkidle0"}); await new Promise(r => setTimeout(r, 600));
      const dl1 = await p.evaluate(() => { const c = document.getElementById("card-pl1"); return !!c && !c.closest("details:not([open])"); });
      await p.goto(tg.base + "?tab=all", {waitUntil: "networkidle0"}); await new Promise(r => setTimeout(r, 400));
      const dl2 = await p.evaluate(() => (document.querySelector('#l details.fold[data-fold="items/all/state|planned"]') || {}).open);
      ok(w + ": ?item= shows its card in a folded group", dl1 && dl2 === true, {shown: dl1, plannedOpenAfter: dl2});
      // A fold the user opens stays open after a reload (saved under "fm.folds2").
      await p.evaluate(() => localStorage.removeItem("fm.folds2"));
      await p.goto(tg.base + "?tab=all", {waitUntil: "networkidle0"}); await new Promise(r => setTimeout(r, 400));
      await p.click('#l details.fold[data-fold="items/all/state|planned"] > summary'); await new Promise(r => setTimeout(r, 300));
      await p.reload({waitUntil: "networkidle0"}); await new Promise(r => setTimeout(r, 400));
      const kept = await p.evaluate(() => (document.querySelector('#l details.fold[data-fold="items/all/state|planned"]') || {}).open);
      ok(w + ": a group the user opened stays open after a reload", kept === true, kept);
      // A browser that saved folds before this change (old key "fm.folds") gets the new Items defaults once; other views keep theirs.
      await p.evaluate(() => { localStorage.removeItem("fm.folds2"); localStorage.setItem("fm.folds", JSON.stringify({"items/all/state|planned": true, "running/jobs|idle": true})); });
      await p.goto(tg.base + "?tab=all", {waitUntil: "networkidle0"}); await new Promise(r => setTimeout(r, 400));
      const mg = await p.evaluate(() => ({planned: (document.querySelector('#l details.fold[data-fold="items/all/state|planned"]') || {}).open, old: localStorage.getItem("fm.folds"), now: JSON.parse(localStorage.getItem("fm.folds2") || "null")}));
      ok(w + ": old saved folds do not keep Items groups open; other views keep theirs", mg.planned === false && mg.old === null && mg.now && mg.now["running/jobs|idle"] === true && !("items/all/state|planned" in mg.now), mg);
      ok(w + ": no page errors", !errs.length, errs);
      await p.evaluate(() => localStorage.removeItem("fm.folds2")); // the next width starts with the default folds
      await p.close();
    }
  } finally { await b.close(); tg.stop(); }
  console.log(fails ? `FAIL: ${fails}` : "PASS: unslop-cards e2e"); process.exit(fails ? 1 : 0);
})();
