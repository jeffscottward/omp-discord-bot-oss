// Real-Chromium contract tests for kit/dashboard/tests/v2-smoke.cjs (card firstmate-tests-v2-smoke).
// Runs v2-smoke.cjs via `node` (never Bun's unsupported puppeteer fallback) against a fast local fixture server.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import http from "node:http";
import { join } from "node:path";

const REPO = join(import.meta.dir, "..", "..");
const SMOKE = join(REPO, "kit/dashboard/tests/v2-smoke.cjs");
const PUPPETEER_CORE = join(REPO, "node_modules/puppeteer-core");

function v2Html(opts: {
  title?: string;
  status?: string;
  backHref?: string;
  backHidden?: boolean;
  backMissing?: boolean;
  tiles?: number;
  cardsMode?: "open" | "folded" | "empty" | "invalid-row";
  pageError?: boolean;
  consoleError?: boolean;
} = {}): string {
  const {
    title = "FIRSTMATE v2",
    status = "Updated 2026-12-15 16:40 · live ✓",
    backHref = "/reports/firstmate/v1/",
    backHidden = false,
    backMissing = false,
    tiles = 4,
    cardsMode = "open",
    pageError = false,
    consoleError = false,
  } = opts;

  const backHtml = backMissing
    ? ""
    : `<a class="v-nav" id="back-v1" href="${backHref}"${backHidden ? ' style="display:none"' : ""}>Back to v1</a>`;

  return `<!doctype html>
<html>
<head><meta charset="utf-8"><title>${title}</title>
<style>
  #app { display: flex; }
  #side { width: 220px; }
  #back-v1 { display: inline-block; padding: 8px; }
  .v-tile { display: inline-block; width: 100px; height: 40px; }
  .v-row { display: block; padding: 6px; }
</style>
</head>
<body>
<div id="app">
  <nav id="side">
    <button type="button" data-go="home">Home</button>
    <button type="button" data-go="cards">Cards</button>
    ${backHtml}
  </nav>
  <div id="main">
    <header id="top"><h1 id="ttl">Home</h1></header>
    <main id="l"></main>
  </div>
</div>
<dialog id="info"><div id="u">Loading…</div></dialog>
<script>
  const MODE = ${JSON.stringify(cardsMode)};
  const TILES = ${JSON.stringify(tiles)};
  const STATUS = ${JSON.stringify(status)};

  function renderHome() {
    document.getElementById("ttl").textContent = "Home";
    const l = document.getElementById("l");
    l.innerHTML = "";
    const strip = document.createElement("div");
    strip.className = "v-tiles";
    const names = ["Needs you", "Running", "Stuck", "Ready"];
    for (let i = 0; i < TILES; i++) {
      const b = document.createElement("button");
      b.className = "v-tile";
      b.textContent = names[i] || ("Tile " + i);
      strip.appendChild(b);
    }
    l.appendChild(strip);
  }

  function renderCards() {
    document.getElementById("ttl").textContent = "Cards";
    const l = document.getElementById("l");
    l.innerHTML = "";
    if (MODE === "empty") {
      const e = document.createElement("div");
      e.className = "v-empty";
      e.textContent = "No cards here.";
      l.appendChild(e);
      return;
    }
    const sec = document.createElement("section");
    sec.className = "v-sec";
    const btn = document.createElement("button");
    btn.className = "v-sec-h";
    btn.type = "button";
    btn.textContent = MODE === "folded" ? "Done" : "Running";
    btn.setAttribute("aria-expanded", MODE === "folded" ? "false" : "true");
    sec.appendChild(btn);

    function appendRow() {
      const row = document.createElement("div");
      row.className = "v-row";
      if (MODE !== "invalid-row") row.dataset.card = "demo-card-1";
      const t = document.createElement("span");
      t.className = "v-t";
      t.textContent = MODE === "invalid-row" ? "" : "Demo smoke card";
      row.appendChild(t);
      sec.appendChild(row);
    }

    if (MODE !== "folded") appendRow();
    btn.addEventListener("click", () => {
      if (btn.getAttribute("aria-expanded") === "false") {
        btn.setAttribute("aria-expanded", "true");
        appendRow();
      }
    });
    l.appendChild(sec);
  }

  document.querySelector('#side [data-go="cards"]').addEventListener("click", renderCards);
  document.querySelector('#side [data-go="home"]').addEventListener("click", renderHome);

  queueMicrotask(() => {
    document.getElementById("u").textContent = STATUS;
    renderHome();
    ${consoleError ? 'console.error("synthetic v2 console error");' : ""}
    ${pageError ? 'queueMicrotask(() => { throw new Error("synthetic v2 pageerror"); });' : ""}
  });
</script>
</body>
</html>`;
}

const V1_REVERT_HTML = `<!doctype html>
<html><head><title>FIRSTMATE</title></head>
<body><header><a id="try-v2" href="/reports/firstmate/v2/">Try v2</a></header><main id="l"></main></body></html>`;

let server: http.Server;
let baseOrigin = "";

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const p = (req.url || "/").replace(/[?#].*$/, "");
    const send = (status: number, body: string) => {
      res.writeHead(status, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-cache" });
      res.end(body);
    };
    if (p === "/favicon.ico") {
      res.writeHead(204);
      res.end();
      return;
    }
    if (req.url === "/ok/") return send(200, v2Html());
    if (p === "/folded/") return send(200, v2Html({ cardsMode: "folded" }));
    if (p === "/v1-revert/") return send(200, V1_REVERT_HTML);
    if (p === "/pageerr/") return send(200, v2Html({ pageError: true }));
    if (p === "/consoleerr/") return send(200, v2Html({ consoleError: true }));
    if (p === "/bad-back-href/") return send(200, v2Html({ backHref: "/wrong/" }));
    if (p === "/bad-back-hidden/") return send(200, v2Html({ backHidden: true }));
    // A real delay: Chrome's navigation limit runs in another process, so fake timers do not reach it.
    if (p === "/slow/") return void setTimeout(() => send(200, v2Html()), 2000);
    if (p === "/offline/") return send(200, v2Html({ status: "Updated now · offline, retrying" }));
    if (p === "/empty/") return send(200, v2Html({ cardsMode: "empty" }));
    if (p === "/invalid-row/") return send(200, v2Html({ cardsMode: "invalid-row" }));
    if (p === "/bad-title/") return send(200, v2Html({ title: "Legacy Dashboard" }));
    if (p === "/http500/") return send(500, v2Html());
    return send(404, "not found");
  });
  const listenReady = Promise.withResolvers<void>();
  server.listen(0, "127.0.0.1", () => listenReady.resolve());
  await listenReady.promise;
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("failed to bind fixture server");
  baseOrigin = `http://127.0.0.1:${addr.port}`;
});

afterAll(async () => {
  if (server) {
    server.closeAllConnections?.();
    const closed = Promise.withResolvers<void>();
    server.close(() => closed.resolve());
    await closed.promise;
  }
});

async function runSmoke(args: string[], extraEnv: Record<string, string> = {}) {
  const e: Record<string, string> = {
    ...(process.env as Record<string, string>),
    PUPPETEER_CORE,
    // Long enough for a busy CI runner. A test whose page never gets ready passes a short wait itself.
    FM_V2_WAIT_MS: "15000",
    FM_V2_CARDS_MS: "10000",
    ...extraEnv,
  };
  if (!("BASE" in extraEnv)) delete e.BASE;
  const child = spawn("node", [SMOKE, ...args], { env: e, stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  let err = "";
  child.stdout.on("data", (d) => {
    out += String(d);
  });
  child.stderr.on("data", (d) => {
    err += String(d);
  });
  const done = Promise.withResolvers<number | null>();
  child.once("close", (code) => done.resolve(code));
  child.once("error", (ex) => {
    err += String(ex);
    done.resolve(2);
  });
  const code = await done.promise;
  let json: Record<string, any> | null = null;
  try {
    json = JSON.parse(out.trim());
  } catch {
    json = null;
  }
  return { code, out, err, json };
}

describe("kit/dashboard/tests/v2-smoke.cjs (card firstmate-tests-v2-smoke)", () => {
  test("missing target, disallowed scheme, or invalid timeout override exits 2 without launching Chrome", async () => {
    const r1 = await runSmoke([]);
    expect(r1.code).toBe(2);
    expect(r1.err).toContain("usage: node v2-smoke.cjs");

    const r2 = await runSmoke(["file:///etc/passwd"]);
    expect(r2.code).toBe(2);
    expect(r2.err).toContain("usage: node v2-smoke.cjs");

    const r3 = await runSmoke([`${baseOrigin}/ok/`], { FM_V2_WAIT_MS: "0" });
    expect(r3.code).toBe(2);
    expect(r3.err).toContain("FM_V2_WAIT_MS must be a positive integer");
  });

  test("happy path: default route v2 load, 4 tiles, open cards, visible Back to v1 link, 0 errors (and /index.html normalization)", async () => {
    const r = await runSmoke([`${baseOrigin}/ok/index.html?v=home#x`]);
    expect(r.code, r.out + r.err).toBe(0);
    expect(r.json).toMatchObject({
      pass: true,
      httpStatus: 200,
      title: "FIRSTMATE v2",
      tiles: 4,
      sections: 1,
      cards: 1,
      invalidRows: 0,
      backV1: { ok: true, href: "/reports/firstmate/v1/", text: "Back to v1", visible: true },
      pageErrors: [],
      consoleErrors: [],
      error: null,
    });
  });

  test("quiet board: expands first folded section on Cards screen and passes via BASE env", async () => {
    const r = await runSmoke([], { BASE: `${baseOrigin}/folded//` });
    expect(r.code, r.out + r.err).toBe(0);
    expect(r.json?.pass).toBe(true);
    expect(r.json?.cards).toBe(1);
    expect(r.json?.sections).toBe(1);
  });

  test("legacy v1 HTML revert fails fast with exit 1 and structured JSON (no 30s hang)", async () => {
    const t0 = Date.now();
    const r = await runSmoke([`${baseOrigin}/v1-revert/`], { FM_V2_WAIT_MS: "30000" });
    expect(r.code, r.out + r.err).toBe(1);
    expect(Date.now() - t0).toBeLessThan(15000);
    expect(r.json?.pass).toBe(false);
    expect(r.json?.error).toContain("missing #back-v1");
  });

  test("a page that loads slower than the readiness wait still passes", async () => {
    const r = await runSmoke([`${baseOrigin}/slow/`], { FM_V2_WAIT_MS: "1500" });
    expect(r.code, r.out + r.err).toBe(0);
    expect(r.json?.pass).toBe(true);
  });

  test("non-200 HTTP status fails fast with exit 1", async () => {
    const r = await runSmoke([`${baseOrigin}/http500/`]);
    expect(r.code, r.out + r.err).toBe(1);
    expect(r.json?.pass).toBe(false);
    expect(r.json?.httpStatus).toBe(500);
    expect(r.json?.error).toContain("unexpected HTTP status: 500");
  });

  test("pageerror and console.error fail with captured error details", async () => {
    const rPage = await runSmoke([`${baseOrigin}/pageerr/`]);
    expect(rPage.code, rPage.out + rPage.err).toBe(1);
    expect(rPage.json?.pass).toBe(false);
    expect(rPage.json?.pageErrors.length).toBeGreaterThan(0);

    const rCon = await runSmoke([`${baseOrigin}/consoleerr/`]);
    expect(rCon.code, rCon.out + rCon.err).toBe(1);
    expect(rCon.json?.pass).toBe(false);
    expect(
      rCon.json?.consoleErrors.some(
        (x: string) => x.includes("synthetic v2 console error") && x.includes(`${baseOrigin}/consoleerr/`),
      ),
    ).toBe(true);
  });

  test("broken Back to v1 link (wrong href or hidden) fails", async () => {
    const rHref = await runSmoke([`${baseOrigin}/bad-back-href/`]);
    expect(rHref.code, rHref.out + rHref.err).toBe(1);
    expect(rHref.json?.pass).toBe(false);
    expect(rHref.json?.backV1?.ok).toBe(false);
    expect(rHref.json?.backV1?.href).toBe("/wrong/");

    const rHid = await runSmoke([`${baseOrigin}/bad-back-hidden/`]);
    expect(rHid.code, rHid.out + rHid.err).toBe(1);
    expect(rHid.json?.pass).toBe(false);
    expect(rHid.json?.backV1?.ok).toBe(false);
    expect(rHid.json?.backV1?.visible).toBe(false);
  });

  test("offline status and non-v2 title fail", async () => {
    const rOff = await runSmoke([`${baseOrigin}/offline/`], { FM_V2_WAIT_MS: "1500" });
    expect(rOff.code, rOff.out + rOff.err).toBe(1);
    expect(rOff.json?.pass).toBe(false);

    const rTitle = await runSmoke([`${baseOrigin}/bad-title/`], { FM_V2_WAIT_MS: "1500" });
    expect(rTitle.code, rTitle.out + rTitle.err).toBe(1);
    expect(rTitle.json?.pass).toBe(false);
  });

  test("empty board (0 cards) and invalid card row fail", async () => {
    const rEmpty = await runSmoke([`${baseOrigin}/empty/`], { FM_V2_CARDS_MS: "1000" });
    expect(rEmpty.code, rEmpty.out + rEmpty.err).toBe(1);
    expect(rEmpty.json?.pass).toBe(false);
    expect(rEmpty.json?.sections).toBe(0);
    expect(rEmpty.json?.cards).toBe(0);

    const rInv = await runSmoke([`${baseOrigin}/invalid-row/`]);
    expect(rInv.code, rInv.out + rInv.err).toBe(1);
    expect(rInv.json?.pass).toBe(false);
    expect(rInv.json?.invalidRows).toBe(1);
  });
});
