// Headless dark-mode Chrome E2E test for FIRSTMATE dashboard interactive pinch-and-zoom vs plain report images:
//   1. Map dependency flowchart (?tab=map): two-finger pinch, pan, wheel, toolbar, double-click reset, card click preserved
//   2. XState Statecharts (?tab=machines&botApi=1): two-finger pinch, pan, wheel, toolbar, double-click reset, node click preserved
//   3. In-page viewer modal (#v/#vb):
//      - Plain responsive images (NO .fm-pz-* wrapper/toolbar): standalone PNG/SVG, tall vertical PNG scroll,
//        Markdown inline images (XSS-safe), HTML infographic report (1600x900 PNG + static SVG + class rule),
//        and legacy heuristic-matching HTML report
//      - Interactive charts STILL pinch-zoomable: self-bound chartrender.ts ([data-pz-bound="1"]) and Archify Code Map
// Tested at both 375x844 (mobile) and 1280x800 (desktop) with zero console.error, pageerror, or horizontal overflow.
const http = require("http");
const fs = require("fs");
const path = require("path");
const zlib = require("zlib");
const lib = require("./lib.cjs");
const puppeteer = lib.puppeteer();

const OUT = process.env.OUT || "/tmp/flowchart-pinch-zoom-e2e";
fs.mkdirSync(OUT, { recursive: true });

const results = [];
const ok = (name, cond, info) => results.push({ name, pass: !!cond, info });

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".css": "text/css; charset=utf-8",
};

// Minimal valid 8x8 dark PNG (for legacy Flow chart page fixture)
const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAYAAADED76LAAAAD0lEQVQoU2NkYGD4z4AEAAUIAQF/f6y6AAAAAElFTkSuQmCC",
  "base64"
);

// Build a valid solid-color PNG of arbitrary dimensions (e.g. 1600x900 wide chart, 1200x2600 tall infographic)
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c >>> 0;
  }
  return t;
})();
function makePng(w, h, rgb = [22, 27, 34]) {
  function crc32(buf) {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  }
  function chunk(type, data) {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0);
    const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body), 0);
    return Buffer.concat([len, body, crc]);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; ihdr[9] = 2; // 8-bit RGB
  const row = Buffer.alloc(w * 3 + 1);
  row[0] = 0;
  for (let x = 0; x < w; x++) {
    row[1 + x * 3] = rgb[0]; row[2 + x * 3] = rgb[1]; row[3 + x * 3] = rgb[2];
  }
  const raw = Buffer.concat(Array.from({ length: h }, () => row));
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", ihdr),
    chunk("IDAT", zlib.deflateSync(raw, { level: 1 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}
const WIDE_CHART_PNG = makePng(1600, 900, [30, 58, 95]);
const TALL_INFOGRAPHIC_PNG = makePng(1200, 3400, [29, 61, 42]);

const INFOGRAPHIC_REPORT_HTML = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>QuantPad Live vs QuantData IBKR</title>
<style>body{margin:0;padding:16px;background:#0d1117;color:#e6edf3;font-family:sans-serif}.hero-img{width:100%;height:120px;object-fit:cover;display:block;margin-bottom:12px}</style></head>
<body><h1>QuantPad Live vs QuantData IBKR</h1>
<img id="hero" class="hero-img" src="comparison-chart.png" alt="Hero banner">
<img id="comparison-chart" src="comparison-chart.png" width="1600" height="900" alt="Comparison chart">
<svg id="static-svg" width="1200" height="600" viewBox="0 0 1200 600"><rect width="1200" height="600" fill="#161b22"/><text x="600" y="300" fill="#fff" text-anchor="middle">Static Infographic SVG</text></svg>
</body></html>`;

const CHARTRENDER_SELF_BOUND_HTML = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Interactive Flowchart</title>
<style>body{background:#1e1f22;color:#dbdee1;margin:16px}.pz-canvas{position:relative;width:100%;height:320px;overflow:hidden;touch-action:none}.pz-stage{position:absolute;top:0;left:0;transform-origin:0 0}.pz-stage>img{display:block;max-width:none!important;height:auto}</style></head>
<body><h2>Interactive Flowchart</h2>
<div class="pz-canvas" id="pz-canvas" data-pz-bound="1"><div class="pz-stage" id="pz-stage"><img id="pz-img" src="chart.png" width="800" height="400" alt="Flow chart"></div><img id="pz-img-no-imp" src="chart.png" width="800" height="400" alt="Unforced bound"></div>
</body></html>`;

const SAMPLE_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="800" height="400" viewBox="0 0 800 400">
  <rect width="800" height="400" fill="#161b22"/>
  <rect x="40" y="150" width="180" height="80" rx="12" fill="#1f3a5f" stroke="#58a6ff" stroke-width="2"/>
  <text x="130" y="196" fill="#fff" text-anchor="middle" font-family="sans-serif" font-size="16">Start Flow</text>
  <rect x="310" y="150" width="180" height="80" rx="12" fill="#4a3b12" stroke="#f59e0b" stroke-width="2"/>
  <text x="400" y="196" fill="#fff" text-anchor="middle" font-family="sans-serif" font-size="16">Decision Gate</text>
  <rect x="580" y="150" width="180" height="80" rx="12" fill="#1d3d2a" stroke="#22c55e" stroke-width="2"/>
  <text x="670" y="196" fill="#fff" text-anchor="middle" font-family="sans-serif" font-size="16">Shipped</text>
  <path d="M220,190 L310,190 M490,190 L580,190" stroke="#8b949e" stroke-width="3"/>
</svg>`;

const LEGACY_FLOWCHART_HTML = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Flow chart</title>
<style>body{background:#1e1f22;color:#dbdee1;font-family:sans-serif;margin:16px}img{max-width:100%;border-radius:8px}</style></head>
<body><h2>Flow chart</h2><img src="chart.png" width="600" height="320" alt="Flow chart"><h3>Source (flow chart)</h3><pre>graph TD\nA-->B</pre></body></html>`;

const ARCHIFY_MOCK_HTML = `<!doctype html><html lang="en" data-theme="dark"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Mock Code Map</title>
<style>body{margin:0;background:#0d1117;color:#e6edf3;font-family:sans-serif}.diagram-container{position:relative;width:100%;height:420px;overflow:hidden}</style></head>
<body>
<div class="diagram-container" id="arch-box">
  <svg id="arch-svg" width="800" height="400" viewBox="0 0 800 400"><rect width="800" height="400" fill="#161b22"/><text x="400" y="200" fill="#fff" text-anchor="middle">Archify Map</text></svg>
</div>
<script>
window.Archify = {
  view: (function(){
    var s = { scale: 1, x: 0, y: 0, mode: "overview" };
    var svg = document.getElementById("arch-svg");
    function apply(){ svg.style.transform = "translate(" + s.x + "px," + s.y + "px) scale(" + s.scale + ")"; }
    return {
      zoomIn: function(){ s.scale = Math.min(3, Math.round((s.scale + 0.25) * 4) / 4); apply(); },
      zoomOut: function(){ s.scale = Math.max(0.25, Math.round((s.scale - 0.25) * 4) / 4); apply(); },
      reset: function(){ s.scale = 1; s.x = 0; s.y = 0; apply(); },
      state: function(){ return { scale: s.scale, x: s.x, y: s.y, mode: s.mode }; }
    };
  })()
};
</script></body></html>`;

const STATECHARTS_DATA = {
  machines: [
    {
      id: "router",
      title: "Router",
      initial: "idle",
      states: [
        { id: "router.idle", key: "idle", type: "atomic", path: ["idle"], parentId: null, isInitial: true, tags: [] },
        { id: "router.check", key: "check", type: "atomic", path: ["check"], parentId: null, isInitial: false, tags: [] },
        { id: "router.done", key: "done", type: "final", path: ["done"], parentId: null, isInitial: false, tags: ["success"] },
      ],
      transitions: [
        { id: "t1", source: "router.idle", target: "router.check", event: "MSG" },
        { id: "t2", source: "router.check", target: "router.done", event: "DISPATCHED" },
      ],
    },
  ],
  actors: [
    { id: "router#1", machineId: "router", state: "check", status: "active", startedAt: Date.now() - 5000, updatedAt: Date.now() - 1000, context: {} },
  ],
  recentTransitions: [],
};

function startStubServer() {
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, "http://127.0.0.1");
    const p = u.pathname;
    if (p === "/api/bot/statecharts" || p === "/reports/firstmate/api/bot/statecharts") {
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(STATECHARTS_DATA));
      return;
    }
    if (p === "/reports/firstmate/reports.json") {
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({
        reports: [
          { path: "firstmate/mock-flow.svg", title: "Mock SVG Flow", group: "firstmate", kind: "svg", mtime: new Date().toISOString() },
          { path: "tables/mock-flow/index.html", title: "Flow chart", group: "tables", kind: "html", mtime: new Date().toISOString() },
          { path: "code-maps/omp-discord-bot/overview.html", title: "Mock Code Map", group: "code-maps", kind: "html", mtime: new Date().toISOString() },
        ],
      }));
      return;
    }
    if (p === "/reports/firstmate/mock-doc.md") {
      res.writeHead(200, { "Content-Type": "text/markdown; charset=utf-8" });
      res.end([
        "# Flow Doc",
        "",
        "![Flow https://evil.test/onerror=alert(1);//](mock-flow.svg)",
        "",
        "[![Linked wide chart](comparison-chart.png)](https://example.com/details)",
        "",
        "![Chart `v2`](comparison-chart.png)",
        "",
        "https://evil.test/![img](xss-probe/autofocus/onfocus=window.__xss=1//)",
        "",
        "https://evil.test/[a](https://evil.test/autofocus/onfocus=window.__xss=1//)",
        "",
      ].join("\n"));
      return;
    }
    if (p.startsWith("/reports/firstmate/xss-probe/")) {
      res.writeHead(200, { "Content-Type": "image/png" });
      res.end(TINY_PNG);
      return;
    }
    if (p === "/reports/firstmate/mock-flow.svg") {
      res.writeHead(200, { "Content-Type": "image/svg+xml" });
      res.end(SAMPLE_SVG);
      return;
    }
    if (p === "/reports/tables/mock-flow/index.html") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(LEGACY_FLOWCHART_HTML);
      return;
    }
    if (p === "/reports/tables/mock-flow/chart.png") {
      res.writeHead(200, { "Content-Type": "image/png" });
      res.end(TINY_PNG);
      return;
    }
    if (p === "/reports/firstmate/comparison-chart.png" || p === "/reports/vertex-quantpad-live-vs-quantdata-ibkr/comparison-chart.png") {
      res.writeHead(200, { "Content-Type": "image/png" });
      res.end(WIDE_CHART_PNG);
      return;
    }
    if (p === "/reports/firstmate/tall-infographic.png") {
      res.writeHead(200, { "Content-Type": "image/png" });
      res.end(TALL_INFOGRAPHIC_PNG);
      return;
    }
    if (p === "/reports/vertex-quantpad-live-vs-quantdata-ibkr/index.html") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(INFOGRAPHIC_REPORT_HTML);
      return;
    }
    if (p === "/reports/tables/chartrender-flow/index.html") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(CHARTRENDER_SELF_BOUND_HTML);
      return;
    }
    if (p === "/reports/tables/chartrender-flow/chart.png") {
      res.writeHead(200, { "Content-Type": "image/png" });
      res.end(WIDE_CHART_PNG);
      return;
    }
    if (p === "/reports/code-maps/omp-discord-bot/overview.html") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(ARCHIFY_MOCK_HTML);
      return;
    }
    let rel = p.replace(/^\/reports\/firstmate\/?/, "").replace(/^\/firstmate\/?/, "").replace(/^\/+/, "");
    if (!rel) rel = "index.html";
    const webFile = path.join(lib.WEB, rel);
    const fixFile = path.join(lib.FIX, rel);
    const chosen = fs.existsSync(webFile) && fs.statSync(webFile).isFile() ? webFile
      : fs.existsSync(fixFile) && fs.statSync(fixFile).isFile() ? fixFile : null;
    if (!chosen) { res.writeHead(404); res.end("not found"); return; }
    const ext = path.extname(chosen).toLowerCase();
    res.writeHead(200, { "Content-Type": MIME[ext] || "application/octet-stream", "Cache-Control": "no-store" });
    fs.createReadStream(chosen).pipe(res);
  });
  return new Promise((resolve, reject) => {
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port;
      resolve({
        base: `http://127.0.0.1:${port}/reports/firstmate/`,
        stop: () => new Promise((r) => server.close(r)),
      });
    });
    server.on("error", reject);
  });
}

async function parseTransform(page, selector) {
  return page.evaluate((sel) => {
    const el = document.querySelector(sel);
    if (!el) return null;
    const raw = el.getAttribute("transform") || el.style.transform || "";
    const tm = raw.match(/translate\(([-\d.]+)(?:px)?,\s*([-\d.]+)(?:px)?\)/);
    const sm = raw.match(/scale\(([-\d.]+)\)/);
    return {
      raw,
      tx: tm ? parseFloat(tm[1]) : 0,
      ty: tm ? parseFloat(tm[2]) : 0,
      scale: sm ? parseFloat(sm[1]) : 1,
    };
  }, selector);
}

async function dispatchTwoFingerPinch(page, selector, factor) {
  return page.evaluate((sel, f) => {
    const el = document.querySelector(sel);
    if (!el) return false;
    const r = el.getBoundingClientRect();
    const cx = r.left + r.width / 2;
    const cy = r.top + r.height / 2;
    const half0 = 40;
    const half1 = half0 * f;
    const fire = (type, id, x, y) => {
      el.dispatchEvent(new PointerEvent(type, {
        bubbles: true, cancelable: true, pointerId: id, pointerType: "touch", clientX: x, clientY: y, button: 0, buttons: type === "pointerup" ? 0 : 1,
      }));
    };
    fire("pointerdown", 11, cx - half0, cy);
    fire("pointerdown", 12, cx + half0, cy);
    fire("pointermove", 11, cx - half1, cy);
    fire("pointermove", 12, cx + half1, cy);
    fire("pointerup", 12, cx + half1, cy);
    fire("pointerup", 11, cx - half1, cy);
    return true;
  }, selector, factor);
}

async function runViewport(browser, base, vp) {
  const tag = `${vp.width}x${vp.height}`;
  const page = await browser.newPage();
  await page.setViewport(vp);
  await page.emulateMediaFeatures([{ name: "prefers-color-scheme", value: "dark" }]);
  const errors = [];
  page.on("pageerror", (e) => errors.push("pageerror: " + e.message));
  page.on("console", (m) => { if (m.type() === "error") errors.push("console.error: " + m.text()); });

  // --- 1. Map tab (?tab=map) ---
  await page.goto(`${base}?tab=map&botApi=1`, { waitUntil: "networkidle0" });
  await page.waitForSelector("#map-canvas-wrap #map-viewport");

  const mapSetup = await page.evaluate(() => {
    const wrap = document.getElementById("map-canvas-wrap");
    return {
      touchAction: wrap ? getComputedStyle(wrap).touchAction : "",
      bound: wrap ? wrap.getAttribute("data-pz-bound") : null,
      overflow: document.documentElement.scrollWidth > window.innerWidth,
      hasBar: !!document.getElementById("map-zoom-bar"),
    };
  });
  ok(`[${tag}] map canvas has touch-action:none & bound & no overflow`, mapSetup.touchAction === "none" && mapSetup.bound === "1" && !mapSetup.overflow && mapSetup.hasBar, mapSetup);

  const mapBefore = await parseTransform(page, "#map-viewport");
  await dispatchTwoFingerPinch(page, "#map-canvas-wrap", 1.8);
  const mapAfterPinchIn = await parseTransform(page, "#map-viewport");
  ok(`[${tag}] map two-finger pinch-out zooms in`, mapAfterPinchIn && mapBefore && mapAfterPinchIn.scale > mapBefore.scale * 1.4, { before: mapBefore?.scale, after: mapAfterPinchIn?.scale });

  await dispatchTwoFingerPinch(page, "#map-canvas-wrap", 0.6);
  const mapAfterPinchOut = await parseTransform(page, "#map-viewport");
  ok(`[${tag}] map two-finger pinch-in zooms out`, mapAfterPinchOut && mapAfterPinchIn && mapAfterPinchOut.scale < mapAfterPinchIn.scale * 0.8, { before: mapAfterPinchIn?.scale, after: mapAfterPinchOut?.scale });

  // Single-pointer drag pan on map
  const mapBeforePan = await parseTransform(page, "#map-viewport");
  await page.evaluate(() => {
    const el = document.getElementById("map-canvas-wrap");
    const r = el.getBoundingClientRect();
    const x = r.left + r.width / 2, y = r.top + r.height / 2;
    el.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true, pointerId: 21, pointerType: "mouse", button: 0, buttons: 1, clientX: x, clientY: y }));
    el.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, cancelable: true, pointerId: 21, pointerType: "mouse", button: 0, buttons: 1, clientX: x + 45, clientY: y + 25 }));
    el.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, cancelable: true, pointerId: 21, pointerType: "mouse", button: 0, buttons: 0, clientX: x + 45, clientY: y + 25 }));
  });
  const mapAfterPan = await parseTransform(page, "#map-viewport");
  const mapStillPresent = await page.evaluate(() => !!document.getElementById("map-canvas-wrap"));
  ok(`[${tag}] map drag pans without leaving map tab`, mapAfterPan && Math.abs((mapAfterPan.tx - mapBeforePan.tx) - 45) < 2 && mapStillPresent, { dx: mapAfterPan.tx - mapBeforePan.tx, dy: mapAfterPan.ty - mapBeforePan.ty, mapStillPresent });

  // Wheel + toolbar + fit reset
  const mapBeforeWheel = await parseTransform(page, "#map-viewport");
  await page.evaluate(() => {
    const el = document.getElementById("map-canvas-wrap");
    const r = el.getBoundingClientRect();
    el.dispatchEvent(new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: -120, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 }));
  });
  const mapAfterWheel = await parseTransform(page, "#map-viewport");
  ok(`[${tag}] map wheel zooms in`, mapAfterWheel.scale > mapBeforeWheel.scale, { before: mapBeforeWheel.scale, after: mapAfterWheel.scale });

  await page.click("#map-zoom-100");
  const map100 = await parseTransform(page, "#map-viewport");
  ok(`[${tag}] map 1:1 button sets scale to 1`, Math.abs(map100.scale - 1) < 0.01, map100);

  await page.click("#map-zoom-fit");
  const mapFit = await parseTransform(page, "#map-viewport");
  ok(`[${tag}] map Fit button restores fit scale`, Math.abs(mapFit.scale - mapBefore.scale) < 0.02, { fit: mapFit.scale, initial: mapBefore.scale });

  await page.screenshot({ path: path.join(OUT, `map-${tag}.png`) });

  // Clean click on a map card opens the card
  const firstCardId = await page.evaluate(() => {
    const a = document.querySelector("#map-viewport a[data-map]");
    return a ? a.getAttribute("data-map") : null;
  });
  if (firstCardId) {
    // Wait briefly so any previous drag suppression window expires
    await new Promise((r) => setTimeout(r, 350));
    await page.evaluate((id) => {
      const a = document.querySelector(`#map-viewport a[data-map="${id}"]`);
      if (a) a.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
    }, firstCardId);
    const jumped = await page.evaluate(() => !document.getElementById("map-canvas-wrap"));
    ok(`[${tag}] map clean card tap still opens card`, jumped, { firstCardId });
  }

  // --- 2. Statecharts tab (?tab=machines&botApi=1) ---
  await page.goto(`${base}?tab=machines&botApi=1`, { waitUntil: "networkidle0" });
  await page.waitForSelector("#sc-canvas-wrap #sc-viewport");

  const scSetup = await page.evaluate(() => {
    const wrap = document.getElementById("sc-canvas-wrap");
    return {
      touchAction: wrap ? getComputedStyle(wrap).touchAction : "",
      bound: wrap ? wrap.getAttribute("data-pz-bound") : null,
      pct: document.getElementById("sc-zoom-pct")?.textContent || "",
      overflow: document.documentElement.scrollWidth > window.innerWidth,
    };
  });
  ok(`[${tag}] statecharts canvas has touch-action:none, bound, % badge & no overflow`, scSetup.touchAction === "none" && scSetup.bound === "1" && /\d+%/.test(scSetup.pct) && !scSetup.overflow, scSetup);

  const scBefore = await parseTransform(page, "#sc-viewport");
  await dispatchTwoFingerPinch(page, "#sc-canvas-wrap", 1.75);
  const scAfterPinch = await parseTransform(page, "#sc-viewport");
  ok(`[${tag}] statecharts two-finger pinch zooms in`, scAfterPinch.scale > scBefore.scale * 1.4, { before: scBefore.scale, after: scAfterPinch.scale });

  await page.screenshot({ path: path.join(OUT, `statecharts-${tag}.png`) });

  await page.click("#sc-zoom-fit");
  const scAfterFit = await parseTransform(page, "#sc-viewport");
  ok(`[${tag}] statecharts Fit restores initial scale`, Math.abs(scAfterFit.scale - scBefore.scale) < 0.02, { fit: scAfterFit.scale, initial: scBefore.scale });

  // Clean click on a state node still selects it in inspector
  await new Promise((r) => setTimeout(r, 350));
  await page.evaluate(() => {
    const node = document.querySelector('#sc-viewport [data-sc-node="router.check"]');
    if (node) node.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
  });
  const inspText = await page.evaluate(() => document.getElementById("sc-inspector")?.textContent || "");
  ok(`[${tag}] statecharts node tap still updates inspector`, inspText.includes("router.check") || inspText.includes("check"), { snippet: inspText.slice(0, 80) });

  // --- 3a. In-page viewer modal: direct wide PNG renders as plain responsive <img> (no pinch-zoom wrapper) ---
  await page.goto(`${base}?tab=reports&report=${encodeURIComponent("firstmate/comparison-chart.png")}`, { waitUntil: "networkidle0" });
  await page.waitForSelector("#v.on #vb .img-v img");
  await page.waitForFunction(() => {
    const img = document.querySelector("#v.on #vb .img-v img");
    return !!(img && img.complete && img.naturalWidth > 0);
  });
  const directPng = await page.evaluate(() => {
    const vb = document.getElementById("vb");
    const img = document.querySelector("#vb .img-v img");
    const r = img ? img.getBoundingClientRect() : null;
    return {
      hasImg: !!img,
      complete: img ? img.complete : false,
      natW: img ? img.naturalWidth : 0,
      natH: img ? img.naturalHeight : 0,
      pzCount: document.querySelectorAll("#vb .fm-pz-box, #vb .fm-pz-bar, #vb .fm-pz-canvas").length,
      touchAction: img ? getComputedStyle(img).touchAction : null,
      vbTouchAction: vb ? getComputedStyle(vb).touchAction : null,
      w: r ? r.width : 0,
      h: r ? r.height : 0,
      right: r ? r.right : 99999,
      vpW: window.innerWidth,
      vbScrollW: vb ? vb.scrollWidth : 0,
      vbClientW: vb ? vb.clientWidth : 0,
    };
  });
  const directPngRatioOk = directPng.h > 0 && Math.abs((directPng.w / directPng.h) - (1600 / 900)) < 0.05;
  ok(
    `[${tag}] viewer standalone 1600x900 PNG renders plain responsive image with zero clipping`,
    directPng.hasImg && directPng.complete && directPng.natW === 1600 && directPng.natH === 900 &&
      directPng.pzCount === 0 && directPng.touchAction !== "none" && directPng.vbTouchAction !== "none" &&
      directPng.w >= (vp.width >= 1000 ? 600 : 300) && directPngRatioOk &&
      directPng.right <= directPng.vpW + 0.5 && directPng.vbScrollW <= directPng.vbClientW + 1,
    directPng
  );

  // --- 3b. In-page viewer modal: tall standalone PNG scrolls vertically inside #vb without clipping ---
  await page.goto(`${base}?tab=reports&report=${encodeURIComponent("firstmate/tall-infographic.png")}`, { waitUntil: "networkidle0" });
  await page.waitForSelector("#v.on #vb .img-v img");
  await page.waitForFunction(() => {
    const img = document.querySelector("#v.on #vb .img-v img");
    return !!(img && img.complete && img.naturalWidth > 0);
  });
  const tallPng = await page.evaluate(() => {
    const vb = document.getElementById("vb");
    const img = document.querySelector("#vb .img-v img");
    const r = img ? img.getBoundingClientRect() : null;
    return {
      pzCount: document.querySelectorAll("#vb .fm-pz-box, #vb .fm-pz-bar, #vb .fm-pz-canvas").length,
      natW: img ? img.naturalWidth : 0,
      natH: img ? img.naturalHeight : 0,
      right: r ? r.right : 99999,
      vpW: window.innerWidth,
      scrollH: vb ? vb.scrollHeight : 0,
      clientH: vb ? vb.clientHeight : 0,
    };
  });
  ok(
    `[${tag}] viewer tall 1200x3400 PNG fits width and scrolls vertically`,
    tallPng.pzCount === 0 && tallPng.natW === 1200 && tallPng.natH === 3400 &&
      tallPng.right <= tallPng.vpW + 0.5 && tallPng.scrollH > tallPng.clientH,
    tallPng
  );

  // --- 3c. In-page viewer modal: direct SVG renders as plain responsive image (including cached reopen) ---
  await page.goto(`${base}?tab=reports&report=${encodeURIComponent("firstmate/mock-flow.svg")}`, { waitUntil: "networkidle0" });
  await page.waitForSelector("#v.on #vb .img-v img");
  await page.screenshot({ path: path.join(OUT, `viewer-svg-${tag}.png`) });
  await page.click("#vx");
  await page.evaluate(() => {
    const b = document.createElement("button");
    b.id = "tmp-reopen-svg";
    b.dataset.view = "firstmate/mock-flow.svg";
    b.dataset.title = "Cached SVG";
    document.body.append(b);
    b.click();
    b.remove();
  });
  await page.waitForFunction(() => {
    const img = document.querySelector("#v.on #vb .img-v img");
    return !!(img && img.complete && img.naturalWidth > 0);
  });
  const directSvg = await page.evaluate(() => {
    const img = document.querySelector("#vb .img-v img");
    const r = img ? img.getBoundingClientRect() : null;
    return {
      pzCount: document.querySelectorAll("#vb .fm-pz-box, #vb .fm-pz-bar, #vb .fm-pz-canvas").length,
      w: r ? r.width : 0,
      h: r ? r.height : 0,
      right: r ? r.right : 99999,
      vpW: window.innerWidth,
    };
  });
  ok(
    `[${tag}] viewer direct SVG (and cached reopen) renders plain responsive image`,
    directSvg.pzCount === 0 && directSvg.w >= 300 && directSvg.h > 100 && directSvg.right <= directSvg.vpW + 0.5,
    directSvg
  );

  // --- 3d. In-page viewer modal: Markdown inline & linked images are plain responsive + XSS-safe ---
  await page.goto(`${base}?tab=reports&report=${encodeURIComponent("firstmate/mock-doc.md")}`, { waitUntil: "networkidle0" });
  await page.waitForSelector("#v.on #vb .md img");
  await page.waitForFunction(() => {
    const imgs = Array.from(document.querySelectorAll("#v.on #vb .md img"));
    return imgs.length >= 4 && imgs.every((im) => im.complete && im.naturalWidth > 0);
  });
  const mdCheck = await page.evaluate(() => {
    const imgs = Array.from(document.querySelectorAll("#vb .md img"));
    const img = imgs[0];
    const r = img ? img.getBoundingClientRect() : null;
    const link = document.querySelector('#vb .md a[href="https://example.com/details"]');
    const linkImg = link ? link.querySelector("img") : null;
    const lr = linkImg ? linkImg.getBoundingClientRect() : null;
    const codeAltImg = imgs.find((im) => im.alt === "Chart v2");
    const badAttrs = document.querySelectorAll("#vb .md [onerror], #vb .md [onfocus], #vb .md [autofocus]").length;
    return {
      hasImg: !!img,
      badAttrs,
      xssRan: !!window.__xss,
      pzCount: document.querySelectorAll("#vb .fm-pz-box, #vb .fm-pz-bar, #vb .fm-pz-canvas").length,
      touchAction: img ? getComputedStyle(img).touchAction : null,
      w: r ? r.width : 0,
      right: r ? r.right : 99999,
      hasLinkedImg: !!linkImg,
      linkedNatW: linkImg ? linkImg.naturalWidth : 0,
      linkedRight: lr ? lr.right : 99999,
      codeAltPlain: !!codeAltImg && !imgs.some((im) => im.alt.includes("<code>")),
      vpW: window.innerWidth,
    };
  });
  ok(
    `[${tag}] markdown inline & linked images render plain responsive with zero XSS attribute breakout`,
    mdCheck.hasImg && mdCheck.badAttrs === 0 && !mdCheck.xssRan && mdCheck.pzCount === 0 && mdCheck.touchAction !== "none" &&
      mdCheck.w >= 300 && mdCheck.right <= mdCheck.vpW + 0.5 &&
      mdCheck.hasLinkedImg && mdCheck.linkedNatW === 1600 && mdCheck.linkedRight <= mdCheck.vpW + 0.5 &&
      mdCheck.codeAltPlain,
    mdCheck
  );

  // --- 4a. In-page viewer modal: HTML infographic report (1600x900 comparison-chart.png + static SVG) ---
  await page.goto(`${base}?tab=reports&report=${encodeURIComponent("vertex-quantpad-live-vs-quantdata-ibkr/index.html")}`, { waitUntil: "networkidle0" });
  await page.waitForSelector("#v.on #vb iframe");
  await new Promise((r) => setTimeout(r, 300));
  const reportRes = await page.evaluate(() => {
    const fr = document.querySelector("#vb iframe");
    const d = fr && fr.contentDocument;
    const w = fr && fr.contentWindow;
    if (!d || !w) return { ok: false };
    const img = d.querySelector("img#comparison-chart");
    const hero = d.querySelector("img#hero");
    const svg = d.querySelector("svg#static-svg");
    const ir = img ? img.getBoundingClientRect() : null;
    const hr = hero ? hero.getBoundingClientRect() : null;
    const sr = svg ? svg.getBoundingClientRect() : null;
    return {
      pzCount: d.querySelectorAll(".fm-pz-box, .fm-pz-bar, .fm-pz-canvas, [data-pz-bound]").length,
      imgComplete: img ? img.complete : false,
      natW: img ? img.naturalWidth : 0,
      natH: img ? img.naturalHeight : 0,
      imgW: ir ? ir.width : 0,
      imgH: ir ? ir.height : 0,
      imgRight: ir ? ir.right : 99999,
      imgTouch: img ? w.getComputedStyle(img).touchAction : null,
      heroH: hr ? Math.round(hr.height) : 0,
      svgW: sr ? sr.width : 0,
      svgRight: sr ? sr.right : 99999,
      clientW: d.documentElement.clientWidth,
      scrollW: d.documentElement.scrollWidth,
    };
  });
  const reportImgRatioOk = reportRes.imgH > 0 && Math.abs((reportRes.imgW / reportRes.imgH) - (1600 / 900)) < 0.05;
  ok(
    `[${tag}] HTML infographic report renders 1600x900 PNG & static SVG unwrapped with zero clipping`,
    reportRes.pzCount === 0 && reportRes.imgComplete && reportRes.natW === 1600 && reportRes.natH === 900 &&
      reportRes.imgW >= 300 && reportImgRatioOk && reportRes.imgRight <= reportRes.clientW + 0.5 &&
      reportRes.imgTouch !== "none" && reportRes.svgW >= 300 && reportRes.svgRight <= reportRes.clientW + 0.5 &&
      reportRes.scrollW <= reportRes.clientW + 1 && reportRes.heroH === 120,
    reportRes
  );
  await page.screenshot({ path: path.join(OUT, `viewer-infographic-${tag}.png`) });

  // --- 4b. In-page viewer modal: heuristic-matching HTML report ("Flow chart" + chart.png) stays unwrapped ---
  await page.goto(`${base}?tab=reports&report=${encodeURIComponent("tables/mock-flow/index.html")}`, { waitUntil: "networkidle0" });
  await page.waitForSelector("#v.on #vb iframe");
  await new Promise((r) => setTimeout(r, 300));
  const legacyRes = await page.evaluate(() => {
    const fr = document.querySelector("#vb iframe");
    const d = fr && fr.contentDocument;
    if (!d) return { ok: false };
    const img = d.querySelector("img");
    const r = img ? img.getBoundingClientRect() : null;
    return {
      pzCount: d.querySelectorAll(".fm-pz-box, .fm-pz-bar, .fm-pz-canvas").length,
      hasImg: !!img,
      imgRight: r ? r.right : 99999,
      clientW: d.documentElement.clientWidth,
      scrollW: d.documentElement.scrollWidth,
    };
  });
  ok(
    `[${tag}] viewer legacy Flow chart HTML iframe stays plain responsive (no heuristic wrap)`,
    legacyRes.hasImg && legacyRes.pzCount === 0 && legacyRes.imgRight <= legacyRes.clientW + 0.5 && legacyRes.scrollW <= legacyRes.clientW + 1,
    legacyRes
  );

  // --- 4c. In-page viewer modal: self-bound chartrender.ts ([data-pz-bound="1"]) preserves its own pinch-zoom ---
  await page.goto(`${base}?tab=reports&report=${encodeURIComponent("tables/chartrender-flow/index.html")}`, { waitUntil: "networkidle0" });
  await page.waitForSelector("#v.on #vb iframe");
  await new Promise((r) => setTimeout(r, 300));
  const crRes = await page.evaluate(() => {
    const fr = document.querySelector("#vb iframe");
    const d = fr && fr.contentDocument;
    const w = fr && fr.contentWindow;
    if (!d || !w) return { ok: false };
    const canvas = d.querySelector("#pz-canvas[data-pz-bound='1']");
    const img = d.querySelector("#pz-img");
    const imgNoImp = d.querySelector("#pz-img-no-imp");
    return {
      hasCanvas: !!canvas,
      fmPzCount: d.querySelectorAll(".fm-pz-box, .fm-pz-bar, .fm-pz-canvas").length,
      imgMaxWidth: img ? w.getComputedStyle(img).maxWidth : null,
      noImpMaxWidth: imgNoImp ? w.getComputedStyle(imgNoImp).maxWidth : null,
      touchAction: canvas ? w.getComputedStyle(canvas).touchAction : null,
    };
  });
  ok(
    `[${tag}] viewer self-bound chartrender.ts iframe keeps its own pinch-zoom intact`,
    crRes.hasCanvas && crRes.fmPzCount === 0 && crRes.imgMaxWidth === "none" && crRes.noImpMaxWidth === "none" && crRes.touchAction === "none",
    crRes
  );

  // --- 5. In-page viewer modal: Archify Code Map iframe ---
  await page.goto(`${base}?tab=reports&report=${encodeURIComponent("code-maps/omp-discord-bot/overview.html")}`, { waitUntil: "networkidle0" });
  await page.waitForSelector("#v.on #vb iframe");
  await new Promise((r) => setTimeout(r, 300));
  const archRes = await page.evaluate(() => {
    const fr = document.querySelector("#vb iframe");
    const d = fr && fr.contentDocument;
    const w = fr && fr.contentWindow;
    const box = d && d.querySelector(".diagram-container");
    if (!box || !w || !w.Archify || !w.Archify.view) return { ok: false };
    const before = w.Archify.view.state().scale;
    const r = box.getBoundingClientRect();
    const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
    const PE = w.PointerEvent;
    box.dispatchEvent(new PE("pointerdown", { bubbles: true, cancelable: true, pointerId: 1, pointerType: "touch", clientX: cx - 40, clientY: cy }));
    box.dispatchEvent(new PE("pointerdown", { bubbles: true, cancelable: true, pointerId: 2, pointerType: "touch", clientX: cx + 40, clientY: cy }));
    box.dispatchEvent(new PE("pointermove", { bubbles: true, cancelable: true, pointerId: 1, pointerType: "touch", clientX: cx - 80, clientY: cy }));
    box.dispatchEvent(new PE("pointermove", { bubbles: true, cancelable: true, pointerId: 2, pointerType: "touch", clientX: cx + 80, clientY: cy }));
    box.dispatchEvent(new PE("pointerup", { bubbles: true, cancelable: true, pointerId: 2, pointerType: "touch", clientX: cx + 80, clientY: cy }));
    box.dispatchEvent(new PE("pointerup", { bubbles: true, cancelable: true, pointerId: 1, pointerType: "touch", clientX: cx - 80, clientY: cy }));
    const after = w.Archify.view.state().scale;
    return { ok: after >= before + 0.75, before, after, bound: box.getAttribute("data-pz-archify") };
  });
  ok(`[${tag}] viewer Archify Code Map iframe pinch-zooms`, archRes.ok && archRes.bound === "1", archRes);

  ok(`[${tag}] zero console.error / pageerror`, errors.length === 0, errors);
  await page.close();
}

(async () => {
  const srv = await startStubServer();
  const profileDir = lib.runTmp("fm-pz-e2e-");
  const browser = await puppeteer.launch({
    executablePath: lib.chrome(),
    headless: "new",
    userDataDir: profileDir,
    args: ["--disable-gpu", "--no-first-run"],
  });
  try {
    await runViewport(browser, srv.base, { width: 375, height: 844, isMobile: true, hasTouch: true });
    await runViewport(browser, srv.base, { width: 1280, height: 800 });
  } finally {
    await browser.close();
    await srv.stop();
  }

  let fail = 0;
  for (const r of results) {
    if (!r.pass) { fail++; console.error("FAIL:", r.name, JSON.stringify(r.info)); }
    else console.log("PASS:", r.name);
  }
  console.log(`\n${results.length - fail}/${results.length} passed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
