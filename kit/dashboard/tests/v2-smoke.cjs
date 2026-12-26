// Lightweight, read-only Dashboard v2 default-route smoke check (card firstmate-tests-v2-smoke).
// Verifies HTTP 200 load, v2 shell & live data readiness, 4 Home summary tiles, visible Back to v1 link,
// Cards screen rendering (expanding the first folded section on a quiet board), and 0 pageerror/console.error.
// Intentionally NOT named *-e2e.cjs so legacy v1 loops (firstmate-tests live/v4, kit/test.sh, v4-parity.mjs) skip it.
// Usage: node v2-smoke.cjs <http(s)://.../reports/firstmate/>   (or set BASE=...)
// Env overrides: FM_V2_WAIT_MS (default 30000), FM_V2_CARDS_MS (default 10000).
// Exit: 0 pass, 1 smoke assertion failed (JSON printed to stdout), 2 usage or browser/runtime error.
const lib = require("./lib.cjs");

function normalizeBase(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  let u;
  try {
    u = new URL(trimmed);
  } catch {
    return null;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return null;
  const basePath = u.pathname.replace(/\/+$/, "").replace(/\/index\.html$/, "").replace(/\/+$/, "");
  return `${u.origin}${basePath}/`;
}

function parseTimeoutMs(raw, fallback, name) {
  if (raw == null || raw === "") return fallback;
  const s = String(raw).trim();
  if (!/^[1-9]\d*$/.test(s)) throw new Error(`${name} must be a positive integer (ms), got: ${raw}`);
  return Number(s);
}

async function auditV2Page(
  page,
  { waitTimeoutMs = 30000, cardsTimeoutMs = 10000, pageErrors = [], consoleErrors = [], httpStatus = null } = {},
) {
  const httpOk = httpStatus == null || httpStatus === 200;
  let error = null;

  const initial = await page.evaluate(() => ({
    hasBackV1: Boolean(document.getElementById("back-v1")),
    title: document.title || "",
    status: (document.getElementById("u")?.textContent || "").trim(),
  }));

  if (!httpOk) {
    error = `unexpected HTTP status: ${httpStatus}`;
  } else if (!initial.hasBackV1) {
    error = "missing #back-v1 (page is not Dashboard v2)";
  }

  if (!error) {
    try {
      await page.waitForFunction(
        () => {
          const uText = (document.getElementById("u")?.textContent || "").trim();
          const liveOk = /Updated/.test(uText) && !/offline|loading older cards|Could not load/i.test(uText);
          return (
            /(?:FIRSTMATE|Chief) v2/.test(document.title) &&
            liveOk &&
            document.querySelectorAll("#l .v-tile").length === 4
          );
        },
        { timeout: waitTimeoutMs },
      );
    } catch (e) {
      error = `readiness wait failed: ${e && e.message ? e.message : String(e)}`;
    }
  }

  const homeState = await page.evaluate(() => {
    const title = document.title || "";
    const status = (document.getElementById("u")?.textContent || "").trim();
    const tiles = document.querySelectorAll("#l .v-tile").length;
    const a = document.getElementById("back-v1");
    const href = (a && a.getAttribute("href")) || null;
    const text = a ? (a.textContent || "").trim() : "";
    const rect = a ? a.getBoundingClientRect() : null;
    const visible = Boolean(
      a &&
        a.tagName === "A" &&
        typeof a.checkVisibility === "function" &&
        a.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) &&
        rect &&
        rect.width > 0 &&
        rect.height > 0,
    );
    const backV1 = {
      ok: visible && href === "/reports/firstmate/v1/" && /Back to v1/i.test(text),
      href,
      text,
      visible,
    };
    return {
      title,
      titleOk: /(?:FIRSTMATE|Chief) v2/.test(title),
      status,
      liveStatusOk: /Updated/.test(status) && !/offline|loading older cards|Could not load/i.test(status),
      tiles,
      backV1,
    };
  });

  let sections = 0;
  let cards = 0;
  let invalidRows = 0;

  if (!error) {
    const hasCardsBtn = await page.evaluate(() => Boolean(document.querySelector('#side [data-go="cards"]')));
    if (!hasCardsBtn) {
      error = 'missing #side [data-go="cards"] navigation button';
    } else {
      try {
        await page.click('#side [data-go="cards"]');
        await page.waitForFunction(
          () =>
            (document.getElementById("ttl")?.textContent || "").trim() === "Cards" &&
            document.querySelectorAll("#l .v-sec").length > 0,
          { timeout: cardsTimeoutMs },
        );
      } catch (e) {
        error = `cards screen wait failed: ${e && e.message ? e.message : String(e)}`;
      }
    }

    if (!error) {
      const initialRows = await page.evaluate(() => document.querySelectorAll("#l .v-row").length);
      if (initialRows === 0) {
        const clickedFold = await page.evaluate(() => {
          const btn = document.querySelector('#l .v-sec .v-sec-h[aria-expanded="false"]');
          if (!btn) return false;
          btn.click();
          return true;
        });
        if (clickedFold) {
          try {
            await page.waitForFunction(() => document.querySelectorAll("#l .v-row").length > 0, {
              timeout: cardsTimeoutMs,
            });
          } catch (e) {
            error = `cards expand wait failed: ${e && e.message ? e.message : String(e)}`;
          }
        }
      }

      const cardState = await page.evaluate(() => {
        const secs = document.querySelectorAll("#l .v-sec").length;
        const rows = [...document.querySelectorAll("#l .v-row")];
        let invalid = 0;
        for (const r of rows) {
          const id = (r.dataset && r.dataset.card ? r.dataset.card : "").trim();
          const label = (r.querySelector(".v-t")?.textContent || "").trim();
          if (!id || !label) invalid++;
        }
        return { sections: secs, cards: rows.length, invalidRows: invalid };
      });
      sections = cardState.sections;
      cards = cardState.cards;
      invalidRows = cardState.invalidRows;
    }
  }

  const pass =
    httpOk &&
    !error &&
    homeState.titleOk &&
    homeState.liveStatusOk &&
    homeState.tiles === 4 &&
    homeState.backV1.ok &&
    sections > 0 &&
    cards > 0 &&
    invalidRows === 0 &&
    pageErrors.length === 0 &&
    consoleErrors.length === 0;

  return {
    pass,
    httpStatus,
    title: homeState.title,
    status: homeState.status,
    tiles: homeState.tiles,
    sections,
    cards,
    invalidRows,
    backV1: homeState.backV1,
    pageErrors,
    consoleErrors,
    error,
  };
}

module.exports = { normalizeBase, parseTimeoutMs, auditV2Page };

if (require.main === module) {
  const url = normalizeBase(process.argv[2] || process.env.BASE || "");
  if (!url) {
    console.error("usage: node v2-smoke.cjs <http(s)://.../reports/firstmate/> (or set BASE)");
    process.exit(2);
  }
  let waitTimeoutMs, cardsTimeoutMs;
  try {
    waitTimeoutMs = parseTimeoutMs(process.env.FM_V2_WAIT_MS, 30000, "FM_V2_WAIT_MS");
    cardsTimeoutMs = parseTimeoutMs(process.env.FM_V2_CARDS_MS, 10000, "FM_V2_CARDS_MS");
  } catch (e) {
    console.error(`v2-smoke: ${e.message}`);
    process.exit(2);
  }

  const puppeteer = lib.puppeteer();
  const RUN = lib.runTmp("fm-v2-smoke-");
  (async () => {
    let b;
    try {
      b = await puppeteer.launch({
        executablePath: lib.chrome(),
        headless: true,
        env: { ...process.env, TMPDIR: RUN },
        args: ["--no-sandbox", `--user-data-dir=${RUN}/prof`],
      });
      const p = await b.newPage();
      const pageErrors = [];
      const consoleErrors = [];
      p.on("pageerror", (e) => pageErrors.push(String(e)));
      p.on("console", (m) => {
        if (m.type() === "error") {
          const loc = (m.location && m.location().url) || "";
          consoleErrors.push(loc ? `${m.text()} ${loc}` : m.text());
        }
      });
      await p.setViewport({ width: 1440, height: 900 });
      // FM_V2_WAIT_MS limits the readiness wait only: a short value must not fail a slow page load on a busy host.
      const resp = await p.goto(url, { waitUntil: "domcontentloaded", timeout: Math.max(waitTimeoutMs, 30000) });
      const res = await auditV2Page(p, {
        waitTimeoutMs,
        cardsTimeoutMs,
        pageErrors,
        consoleErrors,
        httpStatus: resp ? resp.status() : 0,
      });
      console.log(JSON.stringify(res, null, 1));
      process.exitCode = res.pass ? 0 : 1;
    } finally {
      if (b) await b.close();
    }
  })().catch((e) => {
    console.error(e);
    process.exit(2);
  });
}
