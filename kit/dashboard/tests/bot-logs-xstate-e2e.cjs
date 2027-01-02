// Headless browser E2E test for Chief Live Bot Logs (#t-logs) & Interactive XState Statecharts (#t-machines).
// Tests 1280x800 desktop, 1440x900 desktop, and 375x844 phone viewports in dark mode:
//   1. Live mode (?botApi=1): initial logs + live SSE entry + level/search filters + expand raw JSON + Pause/Resume,
//      interactive SVG statecharts + live active node highlight + node click inspector + machine switching + Bot Code Map link.
//   2. Offline / fixture mode (no ?botApi=1, no /api/bot/* endpoints): clicking #t-logs and #t-machines renders clean
//      offline banners with ZERO console.error, ZERO pageerror, and ZERO horizontal overflow.
//   3. Reconciled CODE_MAPS card button for discord/chief/dashboard/infra stacks.
const http = require("http");
const fs = require("fs");
const path = require("path");
const lib = require("./lib.cjs");
const puppeteer = lib.puppeteer();

const OUT = process.env.OUT || require("node:path").join(require("node:os").tmpdir(), "bot-logs-xstate-e2e");
fs.mkdirSync(OUT, { recursive: true });

const results = [];
const ok = (name, cond, info) => results.push({ name, pass: !!cond, info });
const printResults = () => {
  for (const r of results) console.log((r.pass ? "PASS " : "FAIL ") + r.name + (r.pass ? "" : " " + JSON.stringify(r.info)));
};
// Wait until the page shows a state (a fixed sleep is too short on a busy CI host). A timeout does not throw:
// the ok() after it then fails and reports what the page really showed.
const until = (p, fn, ...args) => p.waitForFunction(fn, { timeout: 15000 }, ...args).catch(e => {
  if (e.name !== "TimeoutError") throw e;
});

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".css": "text/css; charset=utf-8",
};

const now = Date.now();
const INITIAL_LOGS = [
  {
    seq: 1,
    ts: new Date(now - 5000).toISOString(),
    epochMs: now - 5000,
    level: "STATE",
    file: "src/machines/router.machine.ts",
    line: 84,
    fn: "routeMessage",
    varName: "transition",
    label: "Router transitioned to ruleEval",
    value: { route: "stack-discord", model: "antigravity-cli/gemini-4-neon" },
    formatted: "🚀 [STATE] [src/machines/router.machine.ts:84] [routeMessage] (Router transitioned) ➜ transition",
    privacy: "standard",
    machineId: "router",
    actorId: "router#1",
    prevState: "idle",
    nextState: "routing.ruleEval",
    eventType: "MESSAGE_RECEIVED",
    stateContext: { channelId: "1491001", matchedRule: "stack-discord" },
    jobId: "42",
    channelId: "1491001",
    runId: "run-abc",
    cardId: "xstate-overhaul",
  },
  {
    seq: 2,
    ts: new Date(now - 3000).toISOString(),
    epochMs: now - 3000,
    level: "ERROR",
    file: "src/core/effect-runtime.ts",
    line: 142,
    fn: "runEffectWithRetry",
    varName: "deliveryError",
    label: "Transient Discord 503 retry scheduled",
    value: { status: 503, attempt: 1, retryMs: 1200 },
    formatted: "🚀 [ERROR] [src/core/effect-runtime.ts:142] [runEffectWithRetry] (Transient 503) ➜ deliveryError",
    privacy: "standard",
    machineId: "outboundDelivery",
    actorId: "out#7",
    jobId: "42",
    channelId: "1491001",
  },
  {
    seq: 3,
    ts: new Date(now - 1000).toISOString(),
    epochMs: now - 1000,
    level: "INFO",
    file: "src/core/model-resolver.ts",
    line: 61,
    fn: "resolveTurnModel",
    varName: "resolved",
    label: "Resolved default model with xhigh thinking",
    value: { model: "antigravity-cli/gemini-4-neon", thinking: "xhigh", isolated: false },
    formatted: "🚀 [INFO] [src/core/model-resolver.ts:61] [resolveTurnModel] (Resolved default) ➜ resolved",
    privacy: "standard",
    machineId: "runTurn",
    actorId: "turn#9",
    runId: "run-abc",
  },
];

const LIVE_SSE_ENTRY = {
  seq: 4,
  ts: new Date(now).toISOString(),
  epochMs: now,
  level: "STATE",
  file: "src/machines/run-turn.machine.ts",
  line: 119,
  fn: "onAssistantObserved",
  varName: "observedModel",
  label: "Observed live SSE turn completion",
  value: { observedModel: "antigravity-cli/gemini-4-neon", thinking: "xhigh", sseMarker: "LIVE_SSE_OK" },
  formatted: "🚀 [STATE] [src/machines/run-turn.machine.ts:119] [onAssistantObserved] (Live SSE) ➜ observedModel",
  privacy: "standard",
  machineId: "runTurn",
  actorId: "turn#9",
  prevState: "streaming",
  nextState: "completed",
  eventType: "TURN_DONE",
  stateContext: { observedModel: "antigravity-cli/gemini-4-neon", exitCode: 0 },
  jobId: "42",
  runId: "run-abc",
};

const STATECHARTS_PAYLOAD = {
  generatedAt: new Date(now).toISOString(),
  machines: [
    {
      id: "router",
      title: "Router",
      description: "Live Discord message intake and deterministic routing statechart",
      category: "routing",
      type: "compound",
      initial: "idle",
      parallel: false,
      meta: null,
      states: [
        { id: "router.idle", key: "idle", path: ["idle"], parentId: null, type: "atomic", description: "Waiting for message", tags: ["ready"], isInitial: true, isFinal: false },
        { id: "router.validating", key: "validating", path: ["validating"], parentId: null, type: "atomic", description: "Checking bot/auth guards", tags: [], isInitial: false, isFinal: false },
        { id: "router.routing", key: "routing", path: ["routing"], parentId: null, type: "compound", initial: "ruleEval", description: "Rule & judge routing group", tags: [], isInitial: false, isFinal: false },
        { id: "router.routing.ruleEval", key: "ruleEval", path: ["routing", "ruleEval"], parentId: "router.routing", type: "atomic", description: "Evaluating deterministic channel rules", tags: ["active-hot"], isInitial: true, isFinal: false },
        { id: "router.routing.judge", key: "judge", path: ["routing", "judge"], parentId: "router.routing", type: "atomic", description: "Running model judge", tags: [], isInitial: false, isFinal: false },
        { id: "router.dispatched", key: "dispatched", path: ["dispatched"], parentId: null, type: "final", description: "Handed off to queueOrchestrator", tags: ["success"], isInitial: false, isFinal: true },
        { id: "router.dropped", key: "dropped", path: ["dropped"], parentId: null, type: "final", description: "Dropped by guard", tags: ["drop"], isInitial: false, isFinal: true },
      ],
      transitions: [
        { id: "t1", source: "router.idle", target: "router.validating", event: "MESSAGE_RECEIVED", actions: ["recordInbound"] },
        { id: "t2", source: "router.validating", target: "router.routing.ruleEval", event: "VALID", guard: "isAuthorizedUser", actions: ["attachCorrIds"] },
        { id: "t3", source: "router.validating", target: "router.dropped", event: "INVALID", guard: "isIgnoredBot", actions: ["logDrop"] },
        { id: "t4", source: "router.routing.ruleEval", target: "router.dispatched", event: "RULE_MATCHED", guard: "hasStackRule", actions: ["enqueueJob"] },
        { id: "t5", source: "router.routing.ruleEval", target: "router.routing.judge", event: "NEED_JUDGE", actions: ["spawnJudge"] },
        { id: "t6", source: "router.routing.judge", target: "router.dispatched", event: "JUDGED", actions: ["enqueueJob"] },
      ],
      stateCount: 7,
      edgeCount: 6,
    },
    {
      id: "queueOrchestrator",
      title: "Queue Orchestrator",
      description: "Parallel serviceMode and scheduler orchestration statechart",
      category: "orchestration",
      type: "parallel",
      initial: null,
      parallel: true,
      meta: null,
      states: [
        { id: "queueOrchestrator.serviceMode", key: "serviceMode", path: ["serviceMode"], parentId: null, type: "compound", initial: "active", tags: [], isInitial: false, isFinal: false },
        { id: "queueOrchestrator.serviceMode.active", key: "active", path: ["serviceMode", "active"], parentId: "queueOrchestrator.serviceMode", type: "atomic", description: "Normal job dispatch", tags: [], isInitial: true, isFinal: false },
        { id: "queueOrchestrator.serviceMode.paused", key: "paused", path: ["serviceMode", "paused"], parentId: "queueOrchestrator.serviceMode", type: "atomic", description: "Hard-paused or IBKR yield", tags: [], isInitial: false, isFinal: false },
        { id: "queueOrchestrator.scheduler", key: "scheduler", path: ["scheduler"], parentId: null, type: "compound", initial: "idle", tags: [], isInitial: false, isFinal: false },
        { id: "queueOrchestrator.scheduler.idle", key: "idle", path: ["scheduler", "idle"], parentId: "queueOrchestrator.scheduler", type: "atomic", description: "No pending queue items", tags: [], isInitial: true, isFinal: false },
        { id: "queueOrchestrator.scheduler.running", key: "running", path: ["scheduler", "running"], parentId: "queueOrchestrator.scheduler", type: "atomic", description: "Running active slots", tags: [], isInitial: false, isFinal: false },
      ],
      transitions: [
        { id: "q1", source: "queueOrchestrator.serviceMode.active", target: "queueOrchestrator.serviceMode.paused", event: "HARD_PAUSE", guard: "isOwnerOrIbkr", actions: ["setPauseReason"] },
        { id: "q2", source: "queueOrchestrator.serviceMode.paused", target: "queueOrchestrator.serviceMode.active", event: "RESUME", actions: ["pumpQueue"] },
        { id: "q3", source: "queueOrchestrator.scheduler.idle", target: "queueOrchestrator.scheduler.running", event: "ENQUEUE", actions: ["startSlot"] },
        { id: "q4", source: "queueOrchestrator.scheduler.running", target: "queueOrchestrator.scheduler.idle", event: "ALL_DONE", guard: "queueEmpty", actions: ["clearDrainTimer"] },
      ],
      stateCount: 6,
      edgeCount: 4,
    },
  ],
  activeActors: [
    {
      actorId: "router#1",
      machineId: "router",
      status: "active",
      currentStateValue: { routing: "ruleEval" },
      activeStateIds: ["router.routing", "router.routing.ruleEval"],
      startedAt: now - 12000,
      updatedAt: now - 1000,
      lastEvent: "VALID",
      contextSummary: { channelId: "1491001", stack: "discord", model: "antigravity-cli/gemini-4-neon" },
      transitionCount: 2,
    },
    {
      actorId: "queue#main",
      machineId: "queueOrchestrator",
      status: "active",
      currentStateValue: { serviceMode: "active", scheduler: "running" },
      activeStateIds: ["queueOrchestrator.serviceMode.active", "queueOrchestrator.scheduler.running"],
      startedAt: now - 60000,
      updatedAt: now - 500,
      lastEvent: "ENQUEUE",
      contextSummary: { activeSlots: 2, queued: 1, paused: false },
      transitionCount: 14,
    },
  ],
  recentCompleted: [
    {
      actorId: "router#0",
      machineId: "router",
      status: "done",
      currentStateValue: "dispatched",
      activeStateIds: ["router.dispatched"],
      startedAt: now - 40000,
      updatedAt: now - 38000,
      completedAt: now - 38000,
      lastEvent: "RULE_MATCHED",
      contextSummary: { stack: "chief" },
      transitionCount: 3,
    },
  ],
  recentTransitions: [
    {
      seq: 101,
      ts: now - 4000,
      machineId: "router",
      actorId: "router#1",
      event: "VALID",
      fromState: "validating",
      toState: { routing: "ruleEval" },
      toStateIds: ["router.routing.ruleEval"],
      status: "active",
    },
    {
      seq: 102,
      ts: now - 1500,
      machineId: "queueOrchestrator",
      actorId: "queue#main",
      event: "ENQUEUE",
      fromState: { serviceMode: "active", scheduler: "idle" },
      toState: { serviceMode: "active", scheduler: "running" },
      toStateIds: ["queueOrchestrator.serviceMode.active", "queueOrchestrator.scheduler.running"],
      status: "active",
    },
  ],
  totals: { machines: 2, activeActors: 2, recentCompleted: 1, totalTransitions: 19 },
};

function startStubServer() {
  const sseClients = new Set();
  let sseConnections = 0;
  let sseCloses = 0;
  const fixtureItems = JSON.parse(fs.readFileSync(path.join(lib.FIX, "items.json"), "utf8"));
  for (const stack of ["discord", "chief", "dashboard", "infra"]) {
    fixtureItems.items.unshift({
      id: `test-codemap-${stack}`,
      t: `${stack} code map smoke card`,
      area: "Tools",
      stack,
      s: "partial",
      n: "Verifies CODE_MAPS button reconciliation",
      src: "https://discord.com/channels/1/2/999",
    });
  }

  let botStartedAt = new Date(now - 60000).toISOString();
  let restarted = false;
  let emitRebootEntry = true;
  let restartCount = 0;
  const streamAfterSeqs = [];
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, "http://127.0.0.1");
    const p = u.pathname;
    if (p === "/chief/api/bot/logs" || p === "/reports/chief/api/bot/logs") {
      res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      res.end(JSON.stringify({
        ok: true,
        stats: { totalEmitted: restarted ? 1 : 4, buffered: restarted ? 1 : 3, dropped: 0, subscribers: sseClients.size, levelCounts: { TRACE: 0, DEBUG: 0, INFO: 1, WARN: 0, ERROR: 1, STATE: 1 }, startedAt: botStartedAt },
        entries: restarted ? [] : INITIAL_LOGS,
      }));
      return;
    }
    if (p === "/chief/api/bot/logs/stream" || p === "/reports/chief/api/bot/logs/stream") {
      sseConnections++;
      const afterSeq = Number(u.searchParams.get("afterSeq") || "0");
      streamAfterSeqs.push(afterSeq);
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      });
      res.write(": connected\n\n");
      sseClients.add(res);
      const timer = setTimeout(() => {
        if (!res.writableEnded) {
          if (restarted && afterSeq === 0) {
            if (!emitRebootEntry) return;
            const rebootEntry = { seq: 1, ts: new Date().toISOString(), epochMs: Date.now(), level: "INFO", file: "src/main.ts", line: 1, fn: "boot", label: "Bot restarted cleanly — seq 1", formatted: "Bot restarted cleanly — seq 1" };
            res.write(`event: log\ndata: ${JSON.stringify(rebootEntry)}\n\n`);
          } else if (!restarted) {
            res.write(`event: log\ndata: ${JSON.stringify(LIVE_SSE_ENTRY)}\n\n`);
          }
        }
      }, 150);
      req.on("close", () => {
        clearTimeout(timer);
        sseClients.delete(res);
        sseCloses++;
      });
      return;
    }
    if (p === "/chief/api/bot/statecharts" || p === "/reports/chief/api/bot/statecharts") {
      res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      res.end(JSON.stringify(STATECHARTS_PAYLOAD));
      return;
    }

    // Serve static web + fixtures under /chief/ and /reports/chief/
    let rel = p.replace(/^\/(?:reports\/)?chief\/?/, "");
    if (!rel) rel = "index.html";
    if (rel === "items.json") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(fixtureItems));
      return;
    }
    const webFile = path.join(lib.WEB, rel);
    const fixFile = path.join(lib.FIX, rel);
    const chosen = fs.existsSync(webFile) && fs.statSync(webFile).isFile() ? webFile
      : fs.existsSync(fixFile) && fs.statSync(fixFile).isFile() ? fixFile : null;
    if (!chosen) {
      res.writeHead(404, { "Content-Type": "text/plain" });
      res.end("Not found");
      return;
    }
    const ext = path.extname(chosen);
    res.writeHead(200, { "Content-Type": MIME[ext] || "application/octet-stream" });
    fs.createReadStream(chosen).pipe(res);
  });

  return new Promise((resolve, reject) => {
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port;
      resolve({
        base: `http://127.0.0.1:${port}/chief/`,
        reportsBase: `http://127.0.0.1:${port}/reports/chief/`,
        stats: () => ({ sseConnections, sseCloses, openClients: sseClients.size, streamAfterSeqs: [...streamAfterSeqs] }),
        simulateRestart: (opts = {}) => {
          restarted = true;
          emitRebootEntry = opts.emitRebootEntry !== false;
          restartCount++;
          botStartedAt = new Date(Date.now() + restartCount * 5000).toISOString();
          const hello = JSON.stringify({ type: "hello", stats: { startedAt: botStartedAt, totalEmitted: emitRebootEntry ? 1 : 0 } });
          for (const c of sseClients) {
            if (!c.writableEnded) c.write(`data: ${hello}\n\n`);
          }
        },
        stop: () => {
          for (const c of sseClients) { try { c.end(); } catch {} }
          server.close();
        },
      });
    });
    server.on("error", reject);
  });
}

(async () => {
  const liveSrv = await startStubServer();
  const offlineSrv = await lib.serveFixture();
  const browser = await puppeteer.launch({
    executablePath: lib.chrome(),
    headless: "new",
    userDataDir: lib.runTmp("mc-blx-") + "/prof",
    args: ["--no-first-run", "--no-default-browser-check"],
  });

  try {
    // 1. Live mode tests at 1280x800 desktop, 1440x900 desktop, AND 375x844 phone (dark mode)
    for (const [w, h, mob] of [[1280, 800, false], [1440, 900, false], [375, 844, true]]) {
      const tag = `${w}x${h}`;
      const p = await browser.newPage();
      await p.setViewport({ width: w, height: h, isMobile: mob, hasTouch: mob });
      await p.emulateMediaFeatures([{ name: "prefers-color-scheme", value: "dark" }]);
      const pageErrs = [], consoleErrs = [];
      p.on("pageerror", e => pageErrs.push(String(e)));
      p.on("console", m => { if (m.type() === "error") consoleErrs.push(m.text()); });

      // 1a. Bot Logs tab (?tab=logs&botApi=1)
      await p.goto(liveSrv.base + "?tab=logs&botApi=1", { waitUntil: "domcontentloaded" });
      await p.waitForSelector("#p-logs .log-row", { timeout: 8000 });
      // Wait for live SSE entry (seq 4) to arrive
      await p.waitForSelector('#p-logs .log-row[data-seq="4"]', { timeout: 6000 });
      const logsInit = await p.evaluate(() => ({
        tabOn: document.getElementById("t-logs").classList.contains("on"),
        status: document.getElementById("log-status").textContent,
        rowCount: document.querySelectorAll("#p-logs .log-row").length,
        hasLiveSse: document.body.textContent.includes("LIVE_SSE_OK"),
        sw: document.documentElement.scrollWidth,
        vw: innerWidth,
      }));
      ok(`${tag} logs: tab active + initial + live SSE loaded`, logsInit.tabOn && logsInit.rowCount === 4 && logsInit.hasLiveSse && /Live/.test(logsInit.status), logsInit);
      ok(`${tag} logs: zero horizontal overflow`, logsInit.sw <= logsInit.vw, { sw: logsInit.sw, vw: logsInit.vw });
      await p.screenshot({ path: path.join(OUT, `logs-${w}.png`) });

      // Level filter: STATE (should match seq 1 and seq 4)
      await p.click('#p-logs .log-lvl[data-level="STATE"]');
      const stateRows = await p.$$eval("#p-logs .log-row", rows => rows.map(r => r.dataset.seq));
      ok(`${tag} logs: filter STATE shows 2 rows`, stateRows.length === 2 && stateRows.includes("1") && stateRows.includes("4"), stateRows);

      // Level filter: ERROR (should match seq 2)
      await p.click('#p-logs .log-lvl[data-level="ERROR"]');
      const errRows = await p.$$eval("#p-logs .log-row", rows => rows.map(r => r.dataset.seq));
      ok(`${tag} logs: filter ERROR shows 1 row`, errRows.length === 1 && errRows[0] === "2", errRows);

      // Back to ALL + search query
      await p.click('#p-logs .log-lvl[data-level="ALL"]');
      await p.type("#log-search", "resolveTurnModel");
      const searchRows = await p.$$eval("#p-logs .log-row", rows => rows.map(r => r.dataset.seq));
      ok(`${tag} logs: search filter matches seq 3`, searchRows.length === 1 && searchRows[0] === "3", searchRows);
      await p.$eval("#log-search", el => { el.value = ""; el.dispatchEvent(new Event("input")); });

      // Expand raw JSON details on seq 4
      await p.click('#p-logs .log-row[data-seq="4"] .log-head');
      const detailText = await p.$eval('#p-logs .log-row[data-seq="4"] .log-detail', el => el.textContent);
      ok(`${tag} logs: expand row shows formatted + JSON value + stateContext`,
        detailText.includes("LIVE_SSE_OK") && detailText.includes("stateContext") && detailText.includes("exitCode"),
        detailText.slice(0, 140));
      const ovAfterExpand = await p.evaluate(() => ({ sw: document.documentElement.scrollWidth, vw: innerWidth }));
      ok(`${tag} logs: zero horizontal overflow after expand`, ovAfterExpand.sw <= ovAfterExpand.vw, ovAfterExpand);

      // Pause / Resume toggle
      await p.click("#log-pause");
      const pausedSt = await p.$eval("#log-status", el => el.textContent);
      ok(`${tag} logs: pause switches status to Paused`, /Paused/.test(pausedSt), pausedSt);
      await p.click("#log-pause");
      await until(p, () => /Live/.test(document.getElementById("log-status").textContent));
      const resumedSt = await p.$eval("#log-status", el => el.textContent);
      ok(`${tag} logs: resume reconnects to Live`, /Live/.test(resumedSt), resumedSt);

      // 1b. Switch to Statecharts tab (#t-machines)
      await p.click("#t-machines");
      await p.waitForSelector("#p-machines #sc-svg .sc-node", { timeout: 8000 });
      await until(p, () => document.querySelector('#sc-svg .sc-node[data-sc-node="router.routing.ruleEval"][data-active="1"]'));
      const scInit = await p.evaluate(() => ({
        tabOn: document.getElementById("t-machines").classList.contains("on"),
        tabLabel: document.getElementById("t-machines").textContent,
        nodes: document.querySelectorAll("#sc-svg .sc-node").length,
        edges: document.querySelectorAll("#sc-svg .sc-edge").length,
        activeNodes: [...document.querySelectorAll('#sc-svg .sc-node[data-active="1"]')].map(n => n.getAttribute("data-sc-node")),
        codeMapHref: document.getElementById("sc-bot-codemap")?.getAttribute("href"),
        sw: document.documentElement.scrollWidth,
        vw: innerWidth,
      }));
      ok(`${tag} machines: SVG renders states & edges + active highlight`,
        scInit.tabOn && scInit.tabLabel.includes("🔀") && scInit.nodes >= 6 && scInit.edges >= 5 && scInit.activeNodes.includes("router.routing.ruleEval"),
        scInit);
      ok(`${tag} machines: Bot Code Map link targets /reports/code-maps/omp-discord-bot/`,
        scInit.codeMapHref === "/reports/code-maps/omp-discord-bot/", scInit.codeMapHref);
      ok(`${tag} machines: zero horizontal overflow`, scInit.sw <= scInit.vw, { sw: scInit.sw, vw: scInit.vw });

      // Click active state node and verify Inspector updates with guards & live actor
      await p.evaluate(() => {
        const node = document.querySelector('#sc-svg .sc-node[data-sc-node="router.routing.ruleEval"]');
        node.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      });
      // No wait: a click redraws at once. A wait would hide a dead click behind the 4 s statecharts poll.
      const inspText = await p.$eval("#sc-inspector", el => el.textContent);
      ok(`${tag} machines: clicking state node updates inspector with guard + live actor`,
        inspText.includes("ruleEval") && inspText.includes("router#1") && inspText.includes("hasStackRule"),
        inspText.slice(0, 200));
      await p.screenshot({ path: path.join(OUT, `machines-router-${w}.png`) });

      // Switch to parallel machine (queueOrchestrator)
      await p.click('#sc-machines .sc-mpill[data-machine="queueOrchestrator"]');
      const qState = await p.evaluate(() => ({
        containers: document.querySelectorAll("#sc-svg .sc-container").length,
        activeNodes: [...document.querySelectorAll('#sc-svg .sc-node[data-active="1"]')].map(n => n.getAttribute("data-sc-node")),
        sw: document.documentElement.scrollWidth,
        vw: innerWidth,
      }));
      ok(`${tag} machines: switching to queueOrchestrator renders parallel containers + 2 active states`,
        qState.containers >= 2 && qState.activeNodes.includes("queueOrchestrator.serviceMode.active") && qState.activeNodes.includes("queueOrchestrator.scheduler.running"),
        qState);
      ok(`${tag} machines: zero horizontal overflow after switch`, qState.sw <= qState.vw, { sw: qState.sw, vw: qState.vw });
      await p.screenshot({ path: path.join(OUT, `machines-queue-${w}.png`) });

      // Zoom controls smoke check
      await p.click("#sc-zoom-in");
      await p.click("#sc-zoom-out");
      await p.click("#sc-zoom-fit");

      ok(`${tag} live: zero pageerror`, pageErrs.length === 0, pageErrs);
      ok(`${tag} live: zero console.error`, consoleErrs.length === 0, consoleErrs);
      await p.close();
    }

    // 2. Offline / fixture mode (no ?botApi=1, static fixture server without /api/bot/*)
    for (const [w, h, mob] of [[1280, 800, false], [1440, 900, false], [375, 844, true]]) {
      const tag = `offline-${w}x${h}`;
      const p = await browser.newPage();
      await p.setViewport({ width: w, height: h, isMobile: mob, hasTouch: mob });
      await p.emulateMediaFeatures([{ name: "prefers-color-scheme", value: "dark" }]);
      const pageErrs = [], consoleErrs = [], botReqs = [];
      p.on("pageerror", e => pageErrs.push(String(e)));
      p.on("console", m => { if (m.type() === "error") consoleErrs.push(m.text()); });
      p.on("request", r => { if (r.url().includes("api/bot/")) botReqs.push(r.url()); });

      await p.goto(offlineSrv.base, { waitUntil: "networkidle0" });
      await new Promise(r => setTimeout(r, 300));
      await p.click("#t-logs");
      await p.waitForSelector("#p-logs #log-banner:not([hidden])", { timeout: 5000 });
      const offLogs = await p.evaluate(() => ({
        banner: document.getElementById("log-banner").textContent,
        sw: document.documentElement.scrollWidth,
        vw: innerWidth,
      }));
      ok(`${tag}: #t-logs renders offline banner cleanly`, /offline|fixture/i.test(offLogs.banner) && offLogs.sw <= offLogs.vw, offLogs);

      await p.click("#t-machines");
      await p.waitForSelector("#p-machines #sc-banner:not([hidden])", { timeout: 5000 });
      const offSc = await p.evaluate(() => ({
        banner: document.getElementById("sc-banner").textContent,
        codeMapHref: document.getElementById("sc-bot-codemap")?.getAttribute("href"),
        sw: document.documentElement.scrollWidth,
        vw: innerWidth,
      }));
      ok(`${tag}: #t-machines renders offline banner cleanly`, /offline|fixture/i.test(offSc.banner) && offSc.sw <= offSc.vw && offSc.codeMapHref === "/reports/code-maps/omp-discord-bot/", offSc);
      ok(`${tag}: zero /api/bot/* fetches in fixture mode`, botReqs.length === 0, botReqs);
      ok(`${tag}: zero console.error and zero pageerror`, consoleErrs.length === 0 && pageErrs.length === 0, { consoleErrs, pageErrs });
      await p.close();
    }

    // 3. Reconciled CODE_MAPS card button on /reports/chief/
    {
      const p = await browser.newPage();
      await p.setViewport({ width: 1280, height: 800 });
      await p.emulateMediaFeatures([{ name: "prefers-color-scheme", value: "dark" }]);
      await p.goto(liveSrv.reportsBase + "?tab=progress", { waitUntil: "networkidle0" });
      await new Promise(r => setTimeout(r, 500));
      await lib.expandAll(p);
      await until(p, () => ["discord", "chief", "dashboard", "infra"].every(st =>
        document.querySelector(`#card-test-codemap-${st} button.rep[data-view="/reports/code-maps/omp-discord-bot/index.html"]`)));
      for (const stack of ["discord", "chief", "dashboard", "infra"]) {
        const cmBtn = await p.evaluate((st) => {
          const card = document.getElementById(`card-test-codemap-${st}`);
          const btn = card && card.querySelector('button.rep[data-view="/reports/code-maps/omp-discord-bot/index.html"]');
          return { stack: st, hasCard: !!card, btnText: btn && btn.textContent, view: btn && btn.dataset.view };
        }, stack);
        ok(`CODE_MAPS: ${stack} card renders 🗺️ Code map button for omp-discord-bot`,
          cmBtn.hasCard && cmBtn.btnText === "🗺️ Code map" && cmBtn.view === "/reports/code-maps/omp-discord-bot/index.html",
          cmBtn);
      }
      await p.close();
    }

    // 4. Regression checks: saveSnap excludes logs/machines, and bot restart recovers SSE from afterSeq=0
    {
      const p = await browser.newPage();
      await p.setViewport({ width: 1280, height: 800 });
      await p.goto(liveSrv.reportsBase, { waitUntil: "domcontentloaded" });
      await p.waitForSelector("#t-items", { timeout: 5000 });
      await new Promise(r => setTimeout(r, 300));
      const snapOnItems = await p.evaluate(() => {
        localStorage.removeItem("mc.snap1");
        window.dispatchEvent(new Event("pagehide"));
        return localStorage.getItem("mc.snap1");
      });
      ok("saveSnap: persists mc.snap1 on #t-items (positive control)", snapOnItems !== null && snapOnItems.length > 0, { snapLen: snapOnItems ? snapOnItems.length : 0 });

      await p.click("#t-logs");
      await p.waitForSelector("#p-logs .log-row", { timeout: 5000 });
      await new Promise(r => setTimeout(r, 300));
      const snapOnLogs = await p.evaluate(() => {
        localStorage.removeItem("mc.snap1");
        window.dispatchEvent(new Event("pagehide"));
        return localStorage.getItem("mc.snap1");
      });
      ok("saveSnap: does NOT persist mc.snap1 on #t-logs", snapOnLogs === null, { snapOnLogs });

      await p.click("#t-machines");
      await p.waitForSelector("#p-machines #sc-svg", { timeout: 5000 });
      const snapOnMachines = await p.evaluate(() => {
        localStorage.removeItem("mc.snap1");
        window.dispatchEvent(new Event("pagehide"));
        return localStorage.getItem("mc.snap1");
      });
      ok("saveSnap: does NOT persist mc.snap1 on #t-machines", snapOnMachines === null, { snapOnMachines });

      await p.click("#t-logs");
      await p.waitForSelector("#p-logs .log-row", { timeout: 5000 });
      // The restart notice reaches the page only on an open stream.
      await until(p, () => /Live/.test(document.getElementById("log-status").textContent));
      liveSrv.simulateRestart({ emitRebootEntry: false });
      await until(p, () => document.querySelectorAll("#p-logs .log-row").length === 0);
      const clearedRows = await p.evaluate(() => document.querySelectorAll("#p-logs .log-row").length);
      ok("bot restart (0 new entries): stale pre-restart log rows clear immediately", clearedRows === 0, { clearedRows });

      liveSrv.simulateRestart({ emitRebootEntry: true });
      await until(p, () => Array.from(document.querySelectorAll("#p-logs .log-row")).some(el => /Bot restarted cleanly — seq 1/.test(el.textContent || "")));
      const rebootRow = await p.evaluate(() => Array.from(document.querySelectorAll("#p-logs .log-row")).some(el => /Bot restarted cleanly — seq 1/.test(el.textContent || "")));
      ok("bot restart: the first entry after the restart is shown", rebootRow);
      const afterSeqs = liveSrv.stats().streamAfterSeqs;
      ok("bot restart: startedAt change resets lastSeq and reconnects SSE from afterSeq=0",
        afterSeqs.includes(0) && afterSeqs[afterSeqs.length - 1] === 0,
        { afterSeqs });
      await p.close();
    }
  } finally {
    await browser.close();
    liveSrv.stop();
    offlineSrv.stop();
  }

  printResults();
  const fail = results.filter(r => !r.pass).length;
  console.log(`${results.length - fail}/${results.length} passed; screenshots in ${OUT}`);
  process.exit(fail ? 1 : 0);
})().catch(e => { printResults(); console.error(e); process.exit(2); });
