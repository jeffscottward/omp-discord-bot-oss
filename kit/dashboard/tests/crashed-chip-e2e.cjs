// Headless dark Chrome E2E test: crashed pane chips, Running tab crashed jobCard, and zero contradictory
// "✅ Finished" + "⚠️ No live job found right now" chips (card dead-channel-e2big-error-guard).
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
    userDataDir: lib.runTmp("fm-crash-e2e-") + "/prof",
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
        // 1. Turn-1 E2BIG crashed pane on running card (even with recent beat/cts) -> red ❌ Crashed chip only
        {
          id: "e2big-crashed",
          t: "gr-retell-business-profile-address",
          area: "Example Org",
          s: "running",
          job: "wB:p472",
          n: "Spawned on antigravity-cli/gemini-4-neon",
          cts: now - min(1),
          beat: now - min(1),
          by: "run:1",
          src: "https://discord.com/channels/1/2/201",
        },
        // 2. crashedToShell pane (status: "idle", turn: "crashed") -> red ❌ Crashed chip, never ✅ Finished
        {
          id: "shell-crashed",
          t: "SIGBUS shell crash card",
          area: "Tools",
          s: "running",
          job: "wB:pSIG",
          n: "Crashed to bare shell",
          cts: now - min(3),
          by: "run:2",
          src: "https://discord.com/channels/1/2/202",
        },
        // 3. Running card whose pane ended cleanly without heartbeat -> amber ⏹️ Ended (never green ✅ Finished) + No live job
        {
          id: "ended-no-hb",
          t: "Stale ended pane without receipt",
          area: "Ops",
          s: "running",
          job: "wB:pEND",
          n: "Turn ended 40m ago",
          cts: now - min(40),
          by: "manual",
          src: "https://discord.com/channels/1/2/203",
        },
      ],
    };

    const runningPayload = {
      generated: new Date(now).toISOString(),
      host: "test-rig",
      hostLabel: "rig",
      jobsOk: true,
      jobs: [
        {
          id: "wB:p472",
          tab: "wB:t472",
          tabLabel: "os",
          title: "os",
          status: "crashed",
          turn: "crashed",
          error: "E2BIG: argument list too long, posix_spawn '~/.omp/antigravity-cli/bin/1.5.30/agy'",
          active: new Date(now - min(1)).toISOString(),
          started: new Date(now - min(1)).toISOString(),
          cwd: "~/Github/example-org/os",
          tasks: [],
          items: ["e2big-crashed"],
        },
        {
          id: "wB:pSIG",
          tab: "wB:tSIG",
          tabLabel: "sigbus",
          title: "sigbus",
          status: "idle",
          turn: "crashed",
          crashedToShell: true,
          active: new Date(now - min(3)).toISOString(),
          cwd: "~/Github/tools/omp-discord-bot",
          tasks: [],
          items: ["shell-crashed"],
        },
        {
          id: "wB:pEND",
          tab: "wB:tEND",
          tabLabel: "ended",
          title: "ended",
          status: "done",
          turn: "ended",
          active: new Date(now - min(40)).toISOString(),
          cwd: "~/Github/tools/omp-discord-bot",
          tasks: [],
          items: ["ended-no-hb"],
        },
      ],
      itemJobs: {
        "e2big-crashed": ["wB:p472"],
        "shell-crashed": ["wB:pSIG"],
        "ended-no-hb": ["wB:pEND"],
      },
      itemHeartbeats: {},
      itemUnits: {},
      services: [],
    };

    await p.setRequestInterception(true);
    p.on("request", r => {
      const u = r.url();
      if (/\/items\.json(\?|$)/.test(u)) r.respond({status: 200, contentType: "application/json", body: JSON.stringify(itemsPayload)});
      else if (/\/running\.json(\?|$)/.test(u)) r.respond({status: 200, contentType: "application/json", body: JSON.stringify(runningPayload)});
      else if (/\/coord\.json(\?|$)/.test(u)) r.respond({status: 200, contentType: "application/json", body: JSON.stringify({updated: now, claims: [], status: {}})});
      else if (/\/changes\.json(\?|$)/.test(u)) r.respond({status: 200, contentType: "application/json", body: JSON.stringify({items: {}})});
      else if (/\/needsteps\.json(\?|$)/.test(u)) r.respond({status: 200, contentType: "application/json", body: '{"at":0,"ids":[]}'});
      else if (/\/mainblocker\.json(\?|$)/.test(u)) r.respond({status: 200, contentType: "application/json", body: '{"generated":0,"blockers":[]}'});
      else if (/\/unblock\/index\.json(\?|$)/.test(u)) r.respond({status: 200, contentType: "application/json", body: '{"v":1,"updatedMs":0,"cards":{},"startable":[]}'});
      else r.continue();
    });

    await p.goto(BASE, {waitUntil: "networkidle0"});
    await new Promise(r => setTimeout(r, 600));
    await p.evaluate(() => { document.querySelectorAll("details.fold").forEach(d => { d.open = true; }); });
    await new Promise(r => setTimeout(r, 250));

    const chipsByCard = await p.evaluate(() => {
      const out = {};
      document.querySelectorAll("#l .c[data-item]").forEach(c => {
        out[c.dataset.item] = [...c.querySelectorAll(".chips .chip")].map(el => ({
          text: el.textContent,
          cls: el.className,
          title: el.title || "",
        }));
      });
      return out;
    });

    ok("no JS page/console errors", errs.length === 0, errs);

    // 1. E2BIG crashed card
    const c1 = chipsByCard["e2big-crashed"] || [];
    ok("e2big-crashed renders red ❌ Crashed chip with error snippet",
      c1.some(x => x.cls.includes("err") && x.text.includes("❌ Crashed: os — E2BIG:")), c1);
    ok("e2big-crashed NEVER renders ✅ Finished",
      !c1.some(x => x.text.includes("Finished")), c1);
    ok("e2big-crashed NEVER renders contradictory No live job found or Background active",
      !c1.some(x => x.text.includes("No live job found") || x.text.includes("Background active")), c1);

    // 2. crashedToShell card
    const c2 = chipsByCard["shell-crashed"] || [];
    ok("shell-crashed renders red ❌ Crashed chip and NEVER ✅ Finished",
      c2.some(x => x.cls.includes("err") && x.text.includes("❌ Crashed: sigbus")) && !c2.some(x => x.text.includes("Finished")), c2);

    // 3. Stale ended card without heartbeat -> amber ⏹️ Ended (not green ✅ Finished) + No live job warning
    const c3 = chipsByCard["ended-no-hb"] || [];
    ok("ended-no-hb renders amber ⏹️ Ended (not green ✅ Finished) alongside No live job warning",
      c3.some(x => x.cls.includes("warn") && x.text.includes("⏹️ Ended: ended"))
      && !c3.some(x => x.text.includes("Finished"))
      && c3.some(x => x.text.includes("No live job found right now")), c3);

    // 4. Switch to ⚙️ Running tab and verify crashed jobCard rendering
    await p.click("#t-running");
    await new Promise(r => setTimeout(r, 350));
    await p.evaluate(() => { document.querySelectorAll("details.fold").forEach(d => { d.open = true; }); });
    await new Promise(r => setTimeout(r, 200));

    const jobCardInfo = await p.evaluate(() => {
      const el = document.querySelector("#job-wB_p472");
      return el ? { cls: el.className, text: el.textContent } : null;
    });
    ok("Running tab jobCard renders .jerr border and ❌ Crashed with error text",
      !!jobCardInfo && jobCardInfo.cls.includes("jerr") && jobCardInfo.text.includes("❌ Crashed — E2BIG:") && !jobCardInfo.text.includes("Do not interrupt"),
      jobCardInfo);

    if (process.env.SAVE_SCREENSHOT) {
      await p.evaluate(() => window.scrollTo(0, 0));
      await p.screenshot({path: process.env.SAVE_SCREENSHOT, fullPage: true});
    }

    const failed = results.filter(r => !r.pass);
    results.forEach(r => console.log((r.pass ? "PASS" : "FAIL") + ": " + r.name + (r.pass ? "" : " :: " + JSON.stringify(r.info))));
    if (failed.length) process.exit(1);
  } finally {
    await b.close();
    tg.stop();
  }
})().catch(e => { console.error(e); process.exit(2); });
