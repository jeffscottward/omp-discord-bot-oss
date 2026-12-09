// Unit tests for lib.serveFixture() (card unit-firstmate-tests-fix, 2026-12-01).
// Browser-free, runs in <2 s: verifies OS-allocated ephemeral port binding, concurrent isolation,
// independence from occupied 18790..19289 ports, static MIME/index/400/403/404 handling,
// FM_WEB_DIR asset isolation and fail-fast checks, extra-key escape rejection, and idempotent teardown.
const assert = require("assert");
const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");
const lib = require("./lib.cjs");

function rawGet(port, rawPath) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path: rawPath, method: "GET" }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", reject);
    req.end();
  });
}

async function bindDummyInLegacyRange() {
  for (let p = 18790; p < 19290; p++) {
    const srv = http.createServer((_req, res) => { res.writeHead(404); res.end("occupied"); });
    try {
      await new Promise((resolve, reject) => {
        srv.once("error", reject);
        srv.listen(p, "127.0.0.1", () => { srv.off("error", reject); resolve(); });
      });
      return { srv, port: p };
    } catch (e) {
      if (e && e.code === "EADDRINUSE") continue;
      throw e;
    }
  }
  throw new Error("no free port in 18790..19289 for dummy occupant test");
}

function listFmTempDirs() {
  return new Set(fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith("fm-e2e-")));
}

async function testStaticAndErrors() {
  const tg = await lib.serveFixture({
    "items.json": { updated: "t", items: [] },
    "receipts/r1.json": { ok: true },
  });
  try {
    assert.strictEqual(tg.live, false);
    assert.match(tg.base, /^http:\/\/127\.0\.0\.1:\d+\/firstmate\/$/);
    const port = Number(new URL(tg.base).port);
    assert(port > 0, "ephemeral port must be > 0");
    assert(fs.existsSync(path.join(tg.dir, "items.json")), "tg.dir must exist on disk");

    const rIndex = await fetch(tg.base);
    assert.strictEqual(rIndex.status, 200);
    assert.strictEqual(rIndex.headers.get("content-type"), "text/html; charset=utf-8");
    assert.strictEqual(rIndex.headers.get("cache-control"), "no-cache");
    assert((await rIndex.text()).includes("app.js"), "index.html must reference app.js");

    const rQuery = await fetch(tg.base + "?tab=all");
    assert.strictEqual(rQuery.status, 200);

    const rApp = await fetch(tg.base + "app.js");
    assert.strictEqual(rApp.status, 200);
    assert.strictEqual(rApp.headers.get("content-type"), "application/javascript; charset=utf-8");

    const rItems = await fetch(tg.base + "items.json");
    assert.strictEqual(rItems.status, 200);
    assert.strictEqual(rItems.headers.get("content-type"), "application/json; charset=utf-8");
    assert.deepStrictEqual(await rItems.json(), { updated: "t", items: [] });

    const rNested = await fetch(tg.base + "receipts/r1.json");
    assert.strictEqual(rNested.status, 200);
    assert.deepStrictEqual(await rNested.json(), { ok: true });

    const rDoc = await fetch(tg.base + "deeplink-contract.md");
    assert.strictEqual(rDoc.status, 200);
    assert.strictEqual(rDoc.headers.get("content-type"), "text/markdown; charset=utf-8");

    const rMissing = await fetch(tg.base + "api/bot/logs");
    assert.strictEqual(rMissing.status, 404);

    // Encoded slashes bypass WHATWG URL normalization and exercise the path-escape guard directly.
    const rEscape = await rawGet(port, "/firstmate/%2e%2e%2f%2e%2e%2fetc/hosts");
    assert.strictEqual(rEscape.status, 403);

    const rBadPct = await rawGet(port, "/firstmate/%E0%A4%A");
    assert.strictEqual(rBadPct.status, 400);

    const rNul = await rawGet(port, "/firstmate/%00index.html");
    assert.strictEqual(rNul.status, 400);
  } finally {
    tg.stop();
  }
  console.log("ok   static MIME, index, nested extra, 400/403/404");
}

async function testConcurrencyAndOccupiedLegacyPort() {
  const dummy = await bindDummyInLegacyRange();
  const servers = [];
  try {
    const created = await Promise.all(
      Array.from({ length: 10 }, (_, k) => lib.serveFixture({ "items.json": { id: k } }))
    );
    servers.push(...created);
    const ports = new Set(created.map((s) => Number(new URL(s.base).port)));
    assert.strictEqual(ports.size, 10, "10 concurrent servers must get 10 distinct ports");
    assert(!ports.has(dummy.port), "must never collide with occupied legacy-range port");
    await Promise.all(created.map(async (s, k) => {
      const r = await fetch(s.base + "items.json");
      assert.strictEqual(r.status, 200);
      assert.deepStrictEqual(await r.json(), { id: k });
    }));
  } finally {
    for (const s of servers) s.stop();
    dummy.srv.close();
  }
  console.log("ok   10 concurrent servers + independence from occupied 18790..19289 port");
}

async function testWebDirIsolationAndFailFast() {
  const prevWeb = process.env.FM_WEB_DIR;
  const tmpWeb = fs.mkdtempSync(path.join(os.tmpdir(), "fm-web-iso-"));
  const emptyWeb = fs.mkdtempSync(path.join(os.tmpdir(), "fm-web-empty-"));
  try {
    fs.writeFileSync(path.join(tmpWeb, "index.html"), "<!doctype html><title>MARKER-HTML</title><script src='app.js'></script>");
    fs.writeFileSync(path.join(tmpWeb, "app.js"), "// MARKER-JS\n");
    fs.writeFileSync(path.join(tmpWeb, "prguard.json"), '{"live":true}');
    fs.writeFileSync(path.join(tmpWeb, "shot.png"), "not-a-kit-asset");

    process.env.FM_WEB_DIR = tmpWeb;
    const tg = await lib.serveFixture();
    try {
      const rHtml = await fetch(tg.base);
      assert.strictEqual(rHtml.status, 200);
      assert((await rHtml.text()).includes("MARKER-HTML"), "must serve index.html from FM_WEB_DIR");

      const rJs = await fetch(tg.base + "app.js");
      assert.strictEqual(rJs.status, 200);
      assert((await rJs.text()).includes("MARKER-JS"), "must serve app.js from FM_WEB_DIR");

      const rOpt = await fetch(tg.base + "manifest.json");
      assert.strictEqual(rOpt.status, 200, "optional asset absent from FM_WEB_DIR falls back to KIT_WEB");

      assert.strictEqual((await fetch(tg.base + "prguard.json")).status, 404, "unrelated live JSON must not be copied");
      assert.strictEqual((await fetch(tg.base + "shot.png")).status, 404, "unrelated live PNG must not be copied");
    } finally {
      tg.stop();
    }

    const beforeEmpty = listFmTempDirs();
    process.env.FM_WEB_DIR = emptyWeb;
    await assert.rejects(() => lib.serveFixture(), /missing required web file/);
    const afterEmpty = listFmTempDirs();
    for (const d of afterEmpty) assert(beforeEmpty.has(d), `temp dir leaked on missing required web file: ${d}`);
  } finally {
    if (prevWeb === undefined) delete process.env.FM_WEB_DIR; else process.env.FM_WEB_DIR = prevWeb;
    fs.rmSync(tmpWeb, { recursive: true, force: true });
    fs.rmSync(emptyWeb, { recursive: true, force: true });
  }
  console.log("ok   FM_WEB_DIR isolation, optional fallback, and fail-fast without temp leak");
}

async function testExtraEscapeRejection() {
  const before = listFmTempDirs();
  await assert.rejects(() => lib.serveFixture({ "../escape.json": "x" }), /escapes fixture dir/);
  await assert.rejects(() => lib.serveFixture({ ".": "x" }), /escapes fixture dir/);
  await assert.rejects(() => lib.serveFixture({ "/tmp/escape.json": "x" }), /escapes fixture dir/);
  const after = listFmTempDirs();
  for (const d of after) assert(before.has(d), `temp dir leaked on extra escape: ${d}`);
  console.log("ok   extra key escape rejection + temp cleanup");
}

async function testIdempotentTeardownAndExitListeners() {
  const baseCount = process.listenerCount("exit");
  let lastBase = null, lastParent = null;
  for (let i = 0; i < 15; i++) {
    const tg = await lib.serveFixture({ "items.json": { i } });
    assert.strictEqual(process.listenerCount("exit"), baseCount + 1);
    lastBase = tg.base;
    lastParent = path.dirname(tg.dir);
    tg.stop();
    tg.stop(); // idempotent second call must not throw
    assert.strictEqual(process.listenerCount("exit"), baseCount);
    assert(!fs.existsSync(lastParent), "temp parent dir must be removed on stop()");
  }
  await assert.rejects(() => fetch(lastBase + "items.json"));
  console.log("ok   idempotent stop(), temp removal, closed port, 0 exit-listener leaks across 15 runs");
}

(async () => {
  const t0 = Date.now();
  await testStaticAndErrors();
  await testConcurrencyAndOccupiedLegacyPort();
  await testWebDirIsolationAndFailFast();
  await testExtraEscapeRejection();
  await testIdempotentTeardownAndExitListeners();
  console.log(`PASS: lib-serve-fixture-test (${Date.now() - t0} ms)`);
})().catch((e) => { console.error(e); process.exit(1); });
