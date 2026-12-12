// Headless browser test: running card heartbeat liveness & false "No live job found right now" warning
// (card fix-dashboard-false-no-live-job-warning).
const lib = require("./lib.cjs");
const puppeteer = lib.puppeteer();
const results = [];
const ok = (name, cond, info) => { results.push({name, pass: !!cond, info}); };

(async () => {
  const tg = await lib.serveFixture();
  const BASE = tg.base;
  const b = await puppeteer.launch({
    executablePath: lib.chrome(),
    headless: "new",
    userDataDir: lib.runTmp("fm-hb-") + "/prof",
    args: ["--no-first-run", "--no-default-browser-check"],
  });
  try {
    const p = await b.newPage();
    await p.setViewport({width: 390, height: 844, isMobile: true, hasTouch: true});
    const errs = [];
    p.on("pageerror", e => errs.push(String(e)));
    p.on("console", m => { if (m.type() === "error") errs.push(m.text()); });

    const now = Date.now();
    const min = m => m * 60e3;

    const itemsPayload = {
      updated: new Date(now).toISOString(),
      items: [
        // 1. Done pane + recent fm beat (5m ago) -> calm active chip, NO warning
        {
          id: "hb-recent-beat",
          t: "Whisper ASR background job",
          area: "KB",
          s: "running",
          job: "wB:t3R9",
          n: "Running Whisper ASR",
          cts: now - min(90),
          beat: now - min(5),
          beatNote: "Whisper ASR 70/194 done",
          by: "run:1",
          src: "https://discord.com/channels/1/2/101",
        },
        // 2. Done pane + recent coord.json status only (4m ago, no beat, old cts) -> calm active chip, NO warning
        {
          id: "hb-recent-coord",
          t: "Coord status only background job",
          area: "KB",
          s: "running",
          job: "wB:p2",
          n: "Status via coord.json",
          cts: now - min(80),
          by: "run:2",
          src: "https://discord.com/channels/1/2/102",
        },
        // 3. Done pane + running.json itemHeartbeats only (6m ago, no beat, no coord) -> calm active chip on first paint
        {
          id: "hb-running-snapshot",
          t: "Snapshot heartbeat job",
          area: "KB",
          s: "running",
          job: "wB:p3",
          n: "Heartbeat in running.json",
          cts: now - min(80),
          by: "run:3",
          src: "https://discord.com/channels/1/2/103",
        },
        // 4. Done pane + stale heartbeat (37m ago, like gr-os-calling-gap-and-gain-pdf) -> MUST show warning
        {
          id: "hb-stale-37m",
          t: "Stale done pane 37m",
          area: "Ops",
          s: "running",
          job: "wB:p4",
          n: "No recent beat",
          cts: now - min(37),
          beat: now - min(37),
          by: "manual",
          src: "https://discord.com/channels/1/2/104",
        },
        // 5. Done pane + exact 30m boundary -> MUST show warning (< 30m required)
        {
          id: "hb-boundary-30m",
          t: "Boundary 30m stale job",
          area: "Ops",
          s: "running",
          job: "wB:p5",
          n: "Exactly 30m old",
          cts: now - min(60),
          beat: now - min(30) - 1000,
          by: "manual",
          src: "https://discord.com/channels/1/2/105",
        },
        // 6. Done pane + recent write ONLY by autoclear -> MUST show warning
        {
          id: "hb-autoclear-only",
          t: "Autoclear touched stale job",
          area: "Ops",
          s: "running",
          job: "wB:p6",
          n: "[silent 30 min; no receipt; needs check]",
          cts: now - min(2),
          by: "autoclear",
          hist: [
            {by: "manual", cts: now - min(60)},
            {by: "autoclear", cts: now - min(2)},
          ],
          src: "https://discord.com/channels/1/2/106",
        },
        // 7. Cleanly exited pane (turn: "exited") + recent cts (no beat/status) -> MUST show warning
        {
          id: "hb-exited-pane",
          t: "Cleanly exited pane job",
          area: "Ops",
          s: "running",
          job: "wB:p7",
          n: "Exited without receipt",
          cts: now - min(5),
          by: "manual",
          src: "https://discord.com/channels/1/2/107",
        },
        // 8. Working pane linked via itemJobs -> shows Working chip, NO warning, NO redundant heartbeat chip
        {
          id: "hb-working-pane",
          t: "Actively working pane job",
          area: "Tools",
          s: "running",
          job: "wB:t3RD",
          n: "Active OMP turn",
          cts: now - min(5),
          beat: now - min(1),
          by: "run:8",
          src: "https://discord.com/channels/1/2/108",
        },
        // 9. Corrupt far-future beat timestamp (> 5 min skew) on stale card -> MUST show warning
        {
          id: "hb-future-bogus",
          t: "Corrupt future beat job",
          area: "Ops",
          s: "running",
          job: "wB:p9",
          n: "Bogus future beat",
          cts: now - min(60),
          beat: now + min(60),
          by: "manual",
          src: "https://discord.com/channels/1/2/109",
        },
      ],
    };

    const runningPayload = {
      generated: new Date(now).toISOString(),
      host: "test-rig",
      hostLabel: "rig",
      jobsOk: true,
      jobs: [
        {id: "wB:p1", tab: "wB:t3R9", tabLabel: "pryme", title: "PRYME", status: "done", turn: "ended", active: new Date(now - min(50)).toISOString(), tasks: [], items: ["hb-recent-beat"]},
        {id: "wB:p2", tab: "wB:t2", tabLabel: "coord", title: "COORD", status: "done", turn: "ended", active: new Date(now - min(50)).toISOString(), tasks: [], items: ["hb-recent-coord"]},
        {id: "wB:p3", tab: "wB:t3", tabLabel: "snap", title: "SNAP", status: "done", turn: "ended", active: new Date(now - min(50)).toISOString(), tasks: [], items: ["hb-running-snapshot"]},
        {id: "wB:p4", tab: "wB:t4", tabLabel: "stale", title: "STALE", status: "done", turn: "ended", active: new Date(now - min(37)).toISOString(), tasks: [], items: ["hb-stale-37m"]},
        {id: "wB:p5", tab: "wB:t5", tabLabel: "edge", title: "EDGE", status: "done", turn: "ended", active: new Date(now - min(45)).toISOString(), tasks: [], items: ["hb-boundary-30m"]},
        {id: "wB:p6", tab: "wB:t6", tabLabel: "auto", title: "AUTO", status: "done", turn: "ended", active: new Date(now - min(45)).toISOString(), tasks: [], items: ["hb-autoclear-only"]},
        {id: "wB:p7", tab: "wB:t7", tabLabel: "exit", title: "EXIT", status: "done", turn: "exited", active: new Date(now - min(3)).toISOString(), tasks: [], items: ["hb-exited-pane"]},
        {id: "wB:p8", tab: "wB:t3RD", tabLabel: "colab", title: "COLAB", status: "working", turn: "tool", active: new Date(now - min(1)).toISOString(), tasks: [], items: ["hb-working-pane"]},
        {id: "wB:p9", tab: "wB:t9", tabLabel: "future", title: "FUTURE", status: "done", turn: "ended", active: new Date(now - min(60)).toISOString(), tasks: [], items: ["hb-future-bogus"]},
      ],
      itemJobs: {
        "hb-recent-beat": ["wB:p1"],
        "hb-recent-coord": ["wB:p2"],
        "hb-running-snapshot": ["wB:p3"],
        "hb-stale-37m": ["wB:p4"],
        "hb-boundary-30m": ["wB:p5"],
        "hb-autoclear-only": ["wB:p6"],
        "hb-exited-pane": ["wB:p7"],
        "hb-working-pane": ["wB:p8"],
        "hb-future-bogus": ["wB:p9"],
      },
      itemHeartbeats: {
        "hb-running-snapshot": {ts: now - min(6), note: "Snapshot beat note"},
      },
      itemUnits: {},
      services: [],
    };

    const coordPayload = {
      updated: now,
      claims: [],
      status: {
        "hb-recent-coord": {line: "Coord worker step 4", ts: now - min(4), pane: "wB:p2"},
      },
    };

    let failCoord = false;
    await p.setRequestInterception(true);
    p.on("request", r => {
      const u = r.url();
      if (/\/items\.json(\?|$)/.test(u)) r.respond({status: 200, contentType: "application/json", body: JSON.stringify(itemsPayload)});
      else if (/\/running\.json(\?|$)/.test(u)) r.respond({status: 200, contentType: "application/json", body: JSON.stringify(runningPayload)});
      else if (/\/coord\.json(\?|$)/.test(u)) {
        if (failCoord) r.respond({status: 503, contentType: "text/plain", body: "unavailable"});
        else r.respond({status: 200, contentType: "application/json", body: JSON.stringify(coordPayload)});
      }
      else if (/\/changes\.json(\?|$)/.test(u)) r.respond({status: 200, contentType: "application/json", body: JSON.stringify({items: {}})});
      else if (/\/needsteps\.json(\?|$)/.test(u)) r.respond({status: 200, contentType: "application/json", body: '{"at":0,"ids":[]}'});
      else if (/\/mainblocker\.json(\?|$)/.test(u)) r.respond({status: 200, contentType: "application/json", body: '{"generated":0,"blockers":[]}'});
      else if (/\/unblock\/index\.json(\?|$)/.test(u)) r.respond({status: 200, contentType: "application/json", body: '{"v":1,"updatedMs":0,"cards":{},"startable":[]}'});
      else r.continue();
    });

    await p.goto(BASE, {waitUntil: "networkidle0"});
    await new Promise(r => setTimeout(r, 700));

    // Open all folds so every card is rendered in DOM
    await p.evaluate(() => { document.querySelectorAll("details.fold").forEach(d => { d.open = true; }); });
    await new Promise(r => setTimeout(r, 300));

    const chipsByCard = await p.evaluate(() => {
      const out = {};
      document.querySelectorAll("#l .c[data-item]").forEach(c => {
        out[c.dataset.item] = [...c.querySelectorAll(".chips .chip")].map(el => ({
          text: el.textContent,
          cls: el.className,
          title: el.title || "",
          ago: el.dataset.ago || "",
        }));
      });
      return out;
    });

    const hasWarn = id => (chipsByCard[id] || []).some(c => c.text.includes("No live job found right now"));
    const hbChip = id => (chipsByCard[id] || []).find(c => c.text.includes("Background active"));

    ok("no JS page/console errors", errs.length === 0, errs);

    // 1. Recent fm beat
    const c1 = hbChip("hb-recent-beat");
    ok("recent fm beat (<30m): no false warning", !hasWarn("hb-recent-beat"), chipsByCard["hb-recent-beat"]);
    ok("recent fm beat (<30m): calm active chip with ISO data-ago and age text", !!c1 && /\d+m|now/.test(c1.text) && /^\d{4}-\d{2}-\d{2}T/.test(c1.ago) && c1.title.includes("Whisper ASR 70/194 done"), c1);

    // 2. Recent coord.json status only
    const c2 = hbChip("hb-recent-coord");
    ok("recent coord.json status (<30m, no beat): no false warning", !hasWarn("hb-recent-coord"), chipsByCard["hb-recent-coord"]);
    ok("recent coord.json status (<30m): calm active chip with status line tooltip", !!c2 && /\d+m|now/.test(c2.text) && c2.title.includes("Coord worker step 4"), c2);

    // 3. running.json itemHeartbeats snapshot
    const c3 = hbChip("hb-running-snapshot");
    ok("running.json itemHeartbeats (<30m): no false warning", !hasWarn("hb-running-snapshot"), chipsByCard["hb-running-snapshot"]);
    ok("running.json itemHeartbeats (<30m): calm active chip with note", !!c3 && c3.title.includes("Snapshot beat note"), c3);

    // 4. Stale 37m
    ok("stale 37m (>=30m): DOES show No live job found warning", hasWarn("hb-stale-37m") && !hbChip("hb-stale-37m"), chipsByCard["hb-stale-37m"]);

    // 5. Exact 30m boundary
    ok("30m boundary (>=30m): DOES show No live job found warning", hasWarn("hb-boundary-30m") && !hbChip("hb-boundary-30m"), chipsByCard["hb-boundary-30m"]);

    // 6. Autoclear-only recent write
    ok("autoclear-only recent write: DOES show No live job found warning", hasWarn("hb-autoclear-only") && !hbChip("hb-autoclear-only"), chipsByCard["hb-autoclear-only"]);

    // 7. Cleanly exited pane + recent cts
    ok("exited pane + recent cts (no beat): DOES show No live job found warning", hasWarn("hb-exited-pane") && !hbChip("hb-exited-pane"), chipsByCard["hb-exited-pane"]);

    // 8. Actively working pane
    ok("working pane: shows Working chip, no warning, no redundant heartbeat chip",
      !hasWarn("hb-working-pane") && !hbChip("hb-working-pane") && (chipsByCard["hb-working-pane"] || []).some(c => c.text.includes("Working:")),
      chipsByCard["hb-working-pane"]);

    // 9. Corrupt far-future beat timestamp
    ok("far-future bogus beat (>5m skew): DOES show No live job found warning", hasWarn("hb-future-bogus") && !hbChip("hb-future-bogus"), chipsByCard["hb-future-bogus"]);

    // 10. Transient coord.json error preserves last-good CO state
    failCoord = true;
    await p.evaluate(async () => { await loadCoord(); draw(); });
    const afterErr = await p.evaluate(() => {
      const c = document.querySelector('#l .c[data-item="hb-recent-coord"]');
      return c ? [...c.querySelectorAll(".chips .chip")].map(el => el.textContent) : [];
    });
    ok("transient coord.json 503 keeps last-good heartbeat chip (no flash to warning)",
      afterErr.some(t => t.includes("Background active")) && !afterErr.some(t => t.includes("No live job found right now")),
      afterErr);

    const failed = results.filter(r => !r.pass);
    results.forEach(r => console.log((r.pass ? "PASS" : "FAIL") + ": " + r.name + (r.pass ? "" : " :: " + JSON.stringify(r.info))));
    if (failed.length) process.exit(1);
  } finally {
    await b.close();
    tg.stop();
  }
})().catch(e => { console.error(e); process.exit(2); });
