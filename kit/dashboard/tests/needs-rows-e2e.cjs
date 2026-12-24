// Card needsyou-catch-all-questions (owner 2026-12-23): the dashboard shows the bot's whole Needs-you list. Rows without a card
// (menus, Approve buttons, secret forms …) are links at the top and count in the badge; a listed card needs no live menu;
// an old list stays while the bot is down and says since when.
const { puppeteer, chrome, serveFixture } = require("./lib.cjs");
(async () => {
  const fails = [], ok = (c, m) => { console.log((c ? "ok   " : "FAIL ") + m); if (!c) fails.push(m); };
  const U = "https://discord.com/channels/1/2/";
  const now = Date.now();
  const items = { updated: "", items: [
    { id: "step-card", t: "Renew the domain", s: "waiting", action: "Pay the invoice", cts: now - 3600e3, stack: "ops" },
    { id: "other", t: "Running job", s: "running", cts: now, stack: "ops" }] };
  const rows = [
    { key: "a/x", kind: "menu", label: "Which plan?", link: U + "10", createdAt: now },
    { key: "approve:11", kind: "approve", label: "Approve ab12cd34", link: U + "11", createdAt: now },
    { key: "b/x", kind: "menu", label: "Question from another channel", link: "", createdAt: now },
    { key: "bad", kind: "menu", label: "bad link", link: "javascript:alert(1)", createdAt: now },
    { key: "card:step-card", kind: "card", label: "Renew the domain", link: "", createdAt: now, card: "step-card", group: "waiting" }];
  const b = await puppeteer().launch({ executablePath: chrome(), args: ["--no-sandbox"] });
  const run = async (at) => {
    const s = await serveFixture({ "items.json": items, "needsteps.json": { at, ids: ["10", "11"], rows } });
    const p = await b.newPage(); const errs = [];
    p.on("pageerror", (e) => errs.push(e.message));
    await p.setViewport({ width: 375, height: 800 });
    await p.emulateMediaFeatures([{ name: "prefers-color-scheme", value: "dark" }]);
    await p.goto(s.base, { waitUntil: "networkidle2" });
    await p.waitForSelector("#stepq", { timeout: 15000 }).catch(() => {});
    const got = await p.evaluate(() => ({ head: document.querySelector("#stepq b")?.textContent, links: [...document.querySelectorAll("#stepq .chip")].map((x) => [x.tagName, x.textContent, x.getAttribute("href")]), badge: document.getElementById("need")?.textContent, wide: document.documentElement.scrollWidth > innerWidth, body: document.getElementById("l").textContent }));
    if (process.env.SHOT) await p.screenshot({ path: process.env.SHOT });
    await p.close(); s.stop();
    return { ...got, errs };
  };
  const g = await run(now);
  ok(g.head === "❓ Open questions (3)", "header counts rows without a card: " + g.head);
  ok(JSON.stringify(g.links.map((x) => [x[0], x[2]])) === JSON.stringify([["A", U + "10"], ["A", U + "11"], ["SPAN", null]]), "each row opens its message: " + JSON.stringify(g.links));
  ok(/4 need you/.test(g.badge || ""), "badge counts the card and the rows: " + g.badge);
  ok(g.body.includes("Renew the domain"), "the card step without a menu is listed");
  ok(!g.wide, "no sideways scroll at 375 px");
  ok(!g.errs.length, "no page errors: " + g.errs.join("; "));
  const old = await run(now - 3600e3);
  ok(/the bot is down/.test(old.head || "") && old.links.length === 3, "an old list stays and says so: " + old.head);
  await b.close();
  console.log(fails.length ? fails.length + " failed" : "all passed");
  process.exit(fails.length ? 1 : 0);
})();
