// Shared helper for the FIRSTMATE dashboard browser tests (kit/dashboard/tests/*-e2e.cjs).
// Settings come from the environment (firstmate-tests reads ~/.config/omp-discord/kit.env and exports them):
//   PUPPETEER_CORE  require() path of puppeteer-core (default "puppeteer-core"; install: npm i -g puppeteer-core,
//                   or set an absolute path to an existing node_modules/puppeteer-core)
//   CHROME_BIN      Chrome/Chromium binary (default: the first that exists of the usual Linux/macOS paths)
//   BASE            live dashboard URL (…/firstmate/). Not set: serve a temp copy of the app with the fixtures.
//   FM_WEB_DIR      app files for the temp copy (default: kit/dashboard/web)
//   FM_FIXTURES     fixture data for the temp copy (default: kit/dashboard/fixtures)
const fs = require("fs"), path = require("path"), os = require("os"), http = require("http");
// A signal ends Node without "exit" handlers: SIGTERM (kit/test.sh `timeout 240`) at any time, and SIGINT (Ctrl-C)
// before puppeteer.launch() adds its own SIGINT exit. Exit instead, so the cleanup in serveFixture() and runTmp() runs,
// and Puppeteer's own exit handler kills Chrome (card firstmate-tests-recorders-to-lib).
process.once("SIGTERM", () => process.exit(143));
process.once("SIGINT", () => process.exit(130));

function puppeteer() {
  const want = process.env.PUPPETEER_CORE || "puppeteer-core";
  try {
    return require(want);
  } catch (e) {
    console.error(`cannot load puppeteer-core (${want}): set PUPPETEER_CORE in kit.env or run npm i -g puppeteer-core`);
    process.exit(3);
  }
}

function chrome() {
  const list = [process.env.CHROME_BIN, "/usr/bin/chromium", "/usr/bin/google-chrome-stable", "/usr/bin/chromium-browser",
    "/usr/bin/google-chrome", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"].filter(Boolean);
  const exe = list.find((p) => fs.existsSync(p));
  if (!exe) { console.error("no Chrome/Chromium found: set CHROME_BIN in kit.env"); process.exit(3); }
  return exe;
}

const KIT_WEB = path.join(__dirname, "..", "web");
const WEB = process.env.FM_WEB_DIR || KIT_WEB;
const FIX = process.env.FM_FIXTURES || path.join(__dirname, "..", "fixtures");
const DOCS = path.join(__dirname, "..", "docs");
const REQUIRED_WEB = new Set(["index.html", "app.js"]);
const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".md": "text/markdown; charset=utf-8",
  ".css": "text/css; charset=utf-8",
};

function isRegularFile(p) {
  try { return fs.statSync(p).isFile(); } catch (e) { return false; }
}

// Serve <tmp>/firstmate/ = app files + fixture data (+ docs) on an OS-allocated loopback port (in-process HTTP/1.1).
// Card unit-firstmate-tests-fix (2026-12-01): avoids random-port collisions, silent readiness polling, subprocess spawn
// stalls, and copying unrelated live JSON/PNG files from FM_WEB_DIR. Live files are never changed.
async function serveFixture(extra) {
  const webDir = process.env.FM_WEB_DIR || KIT_WEB;
  const fixDir = process.env.FM_FIXTURES || FIX;
  let dir, server;
  try {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "fm-e2e-"));
    const d = path.join(dir, "firstmate");
    fs.mkdirSync(d);
    const kitWebFiles = fs.readdirSync(KIT_WEB, { withFileTypes: true }).filter((e) => e.isFile()).map((e) => e.name);
    for (const f of kitWebFiles) {
      const fromWeb = path.join(webDir, f);
      if (isRegularFile(fromWeb)) fs.copyFileSync(fromWeb, path.join(d, f));
      else if (REQUIRED_WEB.has(f) && path.resolve(webDir) !== path.resolve(KIT_WEB)) {
        throw new Error(`serveFixture: missing required web file ${f} in FM_WEB_DIR (${webDir})`);
      } else {
        fs.copyFileSync(path.join(KIT_WEB, f), path.join(d, f));
      }
    }
    if (fs.existsSync(DOCS)) {
      for (const e of fs.readdirSync(DOCS, { withFileTypes: true })) {
        if (e.isFile()) fs.copyFileSync(path.join(DOCS, e.name), path.join(d, e.name));
      }
    }
    for (const f of fs.readdirSync(fixDir)) fs.cpSync(path.join(fixDir, f), path.join(d, f), { recursive: true }); // subfolders too (unblock/index.json, card start-queue-page)
    for (const [name, data] of Object.entries(extra || {})) {
      const dst = path.resolve(d, name);
      if (!dst.startsWith(d + path.sep)) throw new Error(`serveFixture: extra key escapes fixture dir: ${name}`);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.writeFileSync(dst, typeof data === "string" ? data : JSON.stringify(data));
    }
    server = http.createServer((req, res) => {
      try {
        const u = new URL(req.url || "/", "http://127.0.0.1");
        let decoded;
        try { decoded = decodeURIComponent(u.pathname); } catch (e) {
          res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-cache" });
          res.end("Bad Request");
          return;
        }
        if (decoded.includes("\0")) {
          res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-cache" });
          res.end("Bad Request");
          return;
        }
        let fp = path.resolve(dir, "." + decoded);
        if (fp !== dir && !fp.startsWith(dir + path.sep)) {
          res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-cache" });
          res.end("Forbidden");
          return;
        }
        let st;
        try {
          st = fs.statSync(fp);
          if (st.isDirectory()) {
            fp = path.join(fp, "index.html");
            st = fs.statSync(fp);
          }
        } catch (e) {
          st = null;
        }
        if (!st || !st.isFile()) {
          res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-cache" });
          res.end("Not Found");
          return;
        }
        const body = fs.readFileSync(fp);
        const ct = MIME[path.extname(fp).toLowerCase()] || "application/octet-stream";
        res.writeHead(200, { "Content-Type": ct, "Content-Length": body.length, "Cache-Control": "no-cache" });
        res.end(body);
      } catch (e) {
        if (!res.headersSent) {
          res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-cache" });
          res.end("Internal Server Error");
        } else {
          try { res.destroy(); } catch (_) { /* best effort */ }
        }
      }
    });
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.off("error", reject);
        resolve();
      });
    });
    server.unref();
    const { port } = server.address();
    // A test that crashes or gets a signal (process.exit before its own stop()) must not leave the temp copy behind
    // (card firstmate-tests-recorders-to-lib). Synchronous, idempotent, non-throwing; removes its exit listener on stop().
    let stopped = false;
    const stop = () => {
      if (stopped) return;
      stopped = true;
      process.off("exit", stop);
      try { server.closeAllConnections?.(); } catch (e) { /* best effort */ }
      try { server.close(); } catch (e) { /* best effort */ }
      try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); } catch (e) { /* best effort */ }
    };
    process.on("exit", stop);
    return { base: `http://127.0.0.1:${port}/firstmate/`, dir: d, live: false, stop };
  } catch (e) {
    if (server) {
      try { server.closeAllConnections?.(); } catch (_) { /* best effort */ }
      try { server.close(); } catch (_) { /* best effort */ }
    }
    if (dir) {
      try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); } catch (_) { /* best effort */ }
    }
    throw e;
  }
}

// A temp folder for one test process (Chrome profile, Chrome TMPDIR), removed when the process exits.
// Card test-tmp-leak (2026-11-01): before, every run left its Chrome profile in /tmp (tmpfs inodes).
// Chrome puts its lock socket at $TMPDIR/org.chromium.Chromium.XXXXXX/SingletonSocket (some builds: a dot first) and
// aborts, with a core dump and a desktop crash alert, when that path is over the Unix limit. Nested runs (bun test >
// firstmate-tests > this) exceeded it. So: the wanted name if it fits, else a short name in the same TMPDIR (the run's
// own cleanup still covers it), else /tmp (card rig-desktop-neon-cleanup, docs/chrome-socket-path/plan.md).
const CHROME_SOCKET = "/.org.chromium.Chromium.XXXXXX/SingletonSocket", SOCKET_PATH_MAX = process.platform === "linux" ? 107 : 103;
function runTmp(prefix) {
  const base = os.tmpdir();
  const starts = [path.join(base, prefix), path.join(base, "r-"), path.join("/tmp", prefix)];
  const fits = start => Buffer.byteLength(start + "XXXXXX" + CHROME_SOCKET) <= SOCKET_PATH_MAX;
  const dir = fs.mkdtempSync(starts.find(fits) || starts[2]);
  // Never throws: a throwing "exit" handler skips the later ones, such as Puppeteer's Chrome kill.
  process.on("exit", () => { try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); } catch (e) { /* best effort */ } });
  return dir;
}

// BASE set: the live dashboard (read-only). Else: the fixture copy.
async function target(extra) {
  if (process.env.BASE) return { base: process.env.BASE.replace(/\/?$/, "/"), live: true, stop: () => {} };
  return serveFixture(extra);
}

// Unslop audit (card unslop-fix-firstmate-dashboard, 2026-11-16): ?tab=all starts with only the Running and needs-you
// groups open. A test that checks cards in other groups presses "⊞ Expand all" first (saved like a tap, so it holds for
// later page loads of the same browser profile).
async function expandAll(p) {
  await p.evaluate(() => { const b = document.querySelector('#l [data-fbar="expand"]'); if (b) b.click(); });
  await new Promise((r) => setTimeout(r, 300));
}

// Recorders for the short-lived dashboard marks (cards unit-firstmate-tests-fix, firstmate-tests-toast-race,
// firstmate-tests-why-link-toast-race; moved here by card firstmate-tests-recorders-to-lib). The page removes .hl 2.6 s
// after a jump (app.js hlOn) and hides #toast 3.5 s after it shows it (app.js toast()). Under load a test can read
// after that (reproduced with a 3 s wait, rig 2026-11-15). recordMarks(page) installs, before the page scripts run on
// each new document, one MutationObserver for each mark: it records the id of each element that gets class "hl", and
// the text #toast shows each time it gets class "on". In page.evaluate():
//   window.__fmMarks.hl()     ids that have .hl now plus the recorded ids, without duplicates (array)
//   window.__fmMarks.toast()  the text #toast shows now (class "on") plus the recorded texts, without duplicates, joined by " | "
// Each call clears its records. Limit: the text is read when the callback runs, so of two toasts in one script task
// only the last is kept.
async function recordMarks(page) {
  await page.evaluateOnNewDocument(() => {
    window.__hlSeen = new Set(); new MutationObserver(ms => ms.forEach(m => { if (m.target.id && m.target.classList.contains("hl")) window.__hlSeen.add(m.target.id); })).observe(document, {attributes: true, attributeFilter: ["class"], subtree: true});
    window.__toastSeen = []; new MutationObserver(ms => ms.forEach(m => { const t = m.target; if (t.id === "toast" && t.classList.contains("on")) window.__toastSeen.push(t.textContent); })).observe(document, {attributes: true, attributeFilter: ["class"], subtree: true});
    window.__fmMarks = {
      hl: () => { const h = [...document.querySelectorAll(".hl")].map(c => c.id), seen = [...window.__hlSeen]; window.__hlSeen.clear(); return [...new Set([...h, ...seen])]; },
      toast: () => { const t = document.getElementById("toast"), now = t.classList.contains("on") ? [t.textContent] : [], seen = window.__toastSeen.splice(0); return [...new Set([...now, ...seen])].join(" | "); },
    };
  });
}

module.exports = { puppeteer, chrome, serveFixture, target, runTmp, expandAll, recordMarks, WEB, FIX };
