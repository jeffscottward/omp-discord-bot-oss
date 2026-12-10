// Headless dark-mode E2E check (card fm-card-append-answers):
// 1. Structured answers[] (including multiple appended answers) render prominently at the top of the card with clickable links + artifact chips.
// 2. Existing done cards with Evidence: URLs in `n` (e.g. gr-blueprint-cancellation-vs-barbera) render their report link + PDF chip prominently without needing manual backfill.
const lib = require("./lib.cjs");
const puppeteer = lib.puppeteer();
const M = n => "https://discord.com/channels/1/2/" + n;

const items = {
  updated: "2026-12-01 21:00 EST",
  items: [
    {
      id: "multi-ans",
      t: "Multi-answer deliverable card",
      s: "done",
      cts: Date.now(),
      area: "firstmate",
      src: M(101),
      n: "🧾 Receipt done (12-01 20:55): Added addendum. Evidence: https://omarchy-rig.example-tailnet.ts.net/reports/demo/addendum.html. Verified: live.",
      answers: [
        {
          ts: "2026-12-01T20:10:00-0500",
          tsMs: 1796173800000,
          summary: "Initial audit finished: 12 checks green",
          links: ["https://omarchy-rig.example-tailnet.ts.net/reports/demo/"],
          artifacts: ["/home/owner/Documents/reports/demo/audit.pdf"],
          verified: "tests",
        },
        {
          ts: "2026-12-01T20:55:00-0500",
          tsMs: 1796176500000,
          summary: "Added addendum with live verification",
          links: ["javascript:alert(1)", "https://github.com/example/repo/pull/42"],
          verified: "live",
        },
      ],
    },
    {
      id: "gr-blueprint-cancellation-vs-barbera",
      t: "Blueprint cancellation agreement vs double-close questions + Barbera fit at 20% cap (report)",
      s: "done",
      cts: Date.now(),
      area: "example-org",
      src: M(102),
      n: "🧾 Receipt done (11-25 19:13, pane wB:p2YK): 10 questions: 3 answered, 3 partly, 4 not covered; thin deals fit. Evidence: https://omarchy-rig.example-tailnet.ts.net/reports/example-org-blueprint-double-close/; /home/owner/Documents/reports/example-org/blueprint-double-close/blueprint-double-close-report.pdf. Verified: tests. 🧹 tab closed (Blueprint vs Barbera report, 19:25)",
    },
  ],
};

let fails = 0;
const ok = (name, cond, info) => {
  console.log((cond ? "ok   " : "FAIL ") + name + (cond ? "" : "  " + JSON.stringify(info)));
  if (!cond) fails++;
};

(async () => {
  const tg = await lib.serveFixture({ "items.json": items });
  const b = await puppeteer.launch({
    executablePath: lib.chrome(),
    headless: "new",
    userDataDir: lib.runTmp("fm-card-ans-"),
    args: ["--no-first-run"],
  });
  try {
    const p = await b.newPage();
    await p.setViewport({ width: 1280, height: 900 });
    await p.emulateMediaFeatures([{ name: "prefers-color-scheme", value: "dark" }]);
    const errs = [];
    p.on("pageerror", e => errs.push(String(e)));

    await p.goto(tg.base + "?tab=all", { waitUntil: "networkidle0" });
    await new Promise(r => setTimeout(r, 700));
    await p.evaluate(() => {
      document.querySelectorAll("#l details.fold:not([open]) > summary").forEach(s => s.click());
    });
    await new Promise(r => setTimeout(r, 300));

    const res = await p.evaluate(() => {
      const inspect = id => {
        const c = document.getElementById("card-" + id);
        if (!c) return null;
        const blk = c.querySelector(".ansblk");
        const head = blk ? blk.querySelector(".anshead")?.textContent : null;
        const items = blk ? [...blk.querySelectorAll(".anstxt")].map(x => x.textContent) : [];
        const links = blk ? [...blk.querySelectorAll(".ansbtn")].map(x => ({
          tag: x.tagName,
          text: x.textContent,
          href: x.getAttribute("href") || x.dataset.view || "",
          stop: x.dataset.stop || "",
        })) : [];
        const paths = blk ? [...blk.querySelectorAll(".anspath")].map(x => ({ text: x.textContent, title: x.title })) : [];
        const children = [...c.children].map(x => x.className || x.tagName);
        return { head, items, links, paths, ansIndex: blk ? [...c.children].indexOf(blk) : -1, children };
      };
      return {
        multi: inspect("multi-ans"),
        legacy: inspect("gr-blueprint-cancellation-vs-barbera"),
      };
    });

    ok("no page errors", errs.length === 0, errs);
    ok("multi-ans renders prominent .ansblk near top (index 2)", res.multi && res.multi.ansIndex === 2, res.multi);
    ok("multi-ans header shows count (2)", res.multi && /ANSWERS & DELIVERABLES \(2\)/.test(res.multi.head || ""), res.multi);
    ok("multi-ans renders both appended answers in order", res.multi && res.multi.items.length === 2 && res.multi.items[0].includes("1. Initial audit") && res.multi.items[1].includes("2. Added addendum"), res.multi);
    ok("multi-ans renders clickable report + PR links", res.multi && res.multi.links.length === 2 && res.multi.links[0].href.includes("/reports/demo/") && res.multi.links[1].href.includes("/pull/42"), res.multi);
    ok("multi-ans renders artifact chip", res.multi && res.multi.paths.length === 1 && res.multi.paths[0].text.includes("audit.pdf"), res.multi);

    ok("legacy done card renders prominent .ansblk near top (index 2)", res.legacy && res.legacy.ansIndex === 2, res.legacy);
    ok("legacy done card extracts summary from receipt note", res.legacy && res.legacy.items.length === 1 && res.legacy.items[0].includes("10 questions: 3 answered"), res.legacy);
    ok("legacy done card renders clickable report link", res.legacy && res.legacy.links.length === 1 && res.legacy.links[0].href.includes("example-org-blueprint-double-close"), res.legacy);
    ok("legacy done card renders PDF artifact chip", res.legacy && res.legacy.paths.length === 1 && res.legacy.paths[0].text.includes("blueprint-double-close-report.pdf"), res.legacy);
  } finally {
    await b.close();
    tg.stop();
  }
  if (fails) {
    console.error("FAIL: " + fails + " check(s) failed");
    process.exit(1);
  }
  console.log("PASS: card-answers e2e tests, 0 failed");
})();
