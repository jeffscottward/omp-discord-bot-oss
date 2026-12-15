// Headless check of the Needs-you admission gate (owner 2026-10-25, card needs-you-action-gate).
// A card is listed under ✍️ Needs you / ⚠️ Open ONLY with a non-empty `action`, no `queued` (📨 answered) and an open menu.
// Card unit-firstmate-tests-fix (2026-12-15): moved here from the rig-only copy in FM_DIR (that copy ran only against the
// live page and served a stale menu list; the v4 front has no older-rule fallback since firstmate-dashboard 2a10d76, so it
// showed "?" counts). The page now gets a FRESH menu list (needsteps.json) with the two open menus (act-w, act-o).
// Serves a temp copy of the dashboard with a fixture items.json (live tracker untouched); BASE=<url> tests another app
// (live page or v4 front) through request interception. Dark theme (default). Usage: node action-gate-e2e.cjs [--shot out.png]
const lib = require("./lib.cjs");
const puppeteer = lib.puppeteer();
const path = require("path");
const RUN = lib.runTmp("fm-actgate-run-"); // Chrome profile + Chrome temp files; removed at exit (card test-tmp-leak)
const results = [];
const ok = (name, cond, info) => results.push({ name, pass: !!cond, info });
const L = (m) => `https://discord.com/channels/1/2/${m}`;
const now = Date.now();
const fixture = { updated: "fixture", items: [
  { id: "act-w", t: "Approve the deploy", area: "Tools", s: "waiting", n: "", q: L("1450000000146800640"), action: "Tap Approve on the menu; Type the 2FA code in the auth pane", cts: now - 6e5 },
  { id: "act-o", t: "Which model?", area: "Tools", s: "open", n: "", q: L("1450000000150994944"), action: "Pick a model in the menu", cts: now - 6e5 },
  { id: "noact-w", t: "FYI waiting without action", area: "Tools", s: "waiting", n: "", q: L("1450000000155189248"), cts: now },
  { id: "bug-q", t: "Owner bug report fuel tank bleed", area: "Tools", s: "partial", n: "📨 answered", src: L("1450000000159383552"), queued: String(now), queuedFrom: "open" },
  { id: "q-open", t: "Queued but still open", area: "Tools", s: "open", n: "", q: L("1450000000163577856"), action: "Pick", queued: String(now) },
] };
// Open menus: act-w and act-o. noact-w has no action and q-open is answered (queued), so their menus do not count.
const needSteps = () => ({ at: Date.now(), ids: ["1450000000146800640", "1450000000150994944"] });

(async () => {
  const shot = process.argv.includes("--shot") ? process.argv[process.argv.indexOf("--shot") + 1] : "";
  let base = process.env.BASE || "", srv = null;
  if (!base) { srv = await lib.serveFixture({ "items.json": fixture, "needsteps.json": needSteps() }); base = srv.base; }
  const b = await puppeteer.launch({ executablePath: lib.chrome(), headless: "new", userDataDir: path.join(RUN, "prof"), env: { ...process.env, TMPDIR: RUN }, args: ["--no-first-run", "--no-default-browser-check"] });
  try {
    const p = await b.newPage(); await p.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true });
    if (process.env.BASE) {
      await p.setRequestInterception(true);
      p.on("request", (r) => /needsteps\.json/.test(r.url()) ? r.respond({ status: 200, contentType: "application/json", body: JSON.stringify(needSteps()) })
        : /\/items\.json(\?|$)/.test(r.url()) ? r.respond({ status: 200, contentType: "application/json", body: JSON.stringify(fixture) }) : r.continue());
    }
    const errs = []; p.on("pageerror", (e) => errs.push(String(e)));
    const go = async (qs) => { await p.goto(base + qs, { waitUntil: "networkidle0" }); await new Promise((r) => setTimeout(r, 700)); };
    const st = () => p.evaluate(() => ({
      cards: [...document.querySelectorAll("#l .c[data-item]")].filter((c) => !c.closest("details:not([open])")).map((c) => ({ id: c.dataset.item, blk: (c.querySelector(".actblk") || {}).innerText || "" })),
      stats: [...document.querySelectorAll(".st")].map((x) => x.textContent), need: document.getElementById("need").textContent,
      strips: [...document.querySelectorAll(".strip")].map((x) => x.textContent),
      bg: getComputedStyle(document.body).backgroundColor,
    }));
    await go("?tab=needs"); let s = await st();
    ok("Needs you lists only the waiting card with an action", JSON.stringify(s.cards.map((c) => c.id)) === '["act-w"]', s.cards.map((c) => c.id));
    const blk = (s.cards[0] || {}).blk || "";
    ok("card renders the action block: dividers, YOUR ACTION, numbered 👉 steps", /━━━━/.test(blk) && /✍️ YOUR ACTION/.test(blk) && /👉 1\. Tap Approve on the menu/.test(blk) && /👉 2\. Type the 2FA code/.test(blk), blk);
    ok("no '+N 📨' on the Needs you / Open buttons", !s.stats.some((x) => /^(✍️|⚠️).*📨/.test(x)), s.stats);
    // The v4 front (window.fmGet) counts waiting + open + blocked cards in the header (firstmate-dashboard
    // docs/plans/ux-v2/phase1-plan.md, needsYou); the legacy app counts waiting + blocked.
    const v4 = await p.evaluate(() => typeof window.fmGet === "function");
    ok("Needs you count is 1 (no-action and queued cards excluded; the v4 header also counts the open card)", s.stats.some((x) => /Needs you 1$/.test(x)) && s.need === "✍️ " + (v4 ? 2 : 1) + " need you", { stats: s.stats, need: s.need, v4 });
    await go("?tab=open"); s = await st();
    ok("Open lists only the unanswered open card with an action (queued one excluded)", JSON.stringify(s.cards.map((c) => c.id)) === '["act-o"]', s.cards.map((c) => c.id));
    ok("hoisted Needs-you strip names only the admitted card", s.strips.some((x) => x.includes("Approve the deploy")) && !s.strips.some((x) => /FYI waiting|bug report|Queued but/.test(x)), s.strips);
    ok("dark theme by default", (() => { const m = s.bg.match(/\d+/g) || []; return m.length >= 3 && +m[0] < 80 && +m[1] < 80 && +m[2] < 80; })(), s.bg);
    if (shot) { await go("?tab=needs"); await p.screenshot({ path: shot }); }
    ok("no JS errors", !errs.length, errs);
  } finally { await b.close(); if (srv) srv.stop(); }
  for (const r of results) console.log((r.pass ? "PASS " : "FAIL ") + r.name + (r.pass ? "" : " :: " + JSON.stringify(r.info).slice(0, 400)));
  const bad = results.filter((r) => !r.pass).length; console.log(`${results.length - bad}/${results.length} passed`); process.exit(bad ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(2); });
