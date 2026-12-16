// Headless dark Chrome E2E test for kit/dashboard/web/prompts.html (card mq-all-owner-prompts-log).
// Verifies desktop (1440x900) and mobile (375x812) dark mode, zero horizontal overflow,
// search & origin/stack chip filtering, expand/collapse long prompt, XSS & URL scheme blocking,
// poll state preservation, and HTTP 404 empty-state fallback.
const assert = require("assert");
const lib = require("./lib.cjs");

async function main() {
  const srv = await lib.serveFixture();
  let browser;
  try {
    const puppeteer = lib.puppeteer();
    browser = await puppeteer.launch({
      executablePath: lib.chrome(),
      headless: true,
      args: ["--no-sandbox", "--disable-setuid-sandbox", "--disable-dev-shm-usage"],
    });

    const page = await browser.newPage();
    await page.emulateMediaFeatures([{ name: "prefers-color-scheme", value: "dark" }]);
    const pageErrors = [];
    const consoleErrors = [];
    page.on("pageerror", (e) => pageErrors.push(e.message));
    page.on("console", (m) => {
      if (m.type() === "error") consoleErrors.push(m.text());
    });

    // 1. Desktop 1440x900 with fixture prompts.json
    await page.setViewport({ width: 1440, height: 900 });
    const resp = await page.goto(srv.base + "prompts.html", { waitUntil: "networkidle0" });
    assert.strictEqual(resp.status(), 200, "prompts.html HTTP 200");
    await page.waitForSelector("#list .card");

    const desktopState = await page.evaluate(() => ({
      bg: getComputedStyle(document.body).backgroundColor,
      count: document.getElementById("count")?.textContent,
      cards: document.querySelectorAll("#list .card").length,
      overflow: document.documentElement.scrollWidth > window.innerWidth,
      hasBack: Boolean(document.querySelector('a.back[href="./"]')),
      firstDiscordLink: document.querySelector("#list .card a.jlink")?.getAttribute("href") || "",
      cardLink: document.querySelector("#list .card a.card-link")?.getAttribute("href") || "",
      hasPrivatePill: Boolean(document.querySelector(".pill.priv")),
    }));
    assert.strictEqual(desktopState.bg, "rgb(13, 17, 23)", "dark canvas background");
    assert.strictEqual(desktopState.count, "5", "shows 5 fixture prompts");
    assert.strictEqual(desktopState.cards, 5, "renders 5 cards");
    assert.strictEqual(desktopState.overflow, false, "no horizontal overflow at 1440px");
    assert.strictEqual(desktopState.hasBack, true, "has back-to-dashboard link");
    assert.ok(desktopState.firstDiscordLink.startsWith("https://discord.com/channels/"), "has valid Discord jump link");
    assert.strictEqual(desktopState.cardLink, "./?item=mq-all-owner-prompts-log", "has encoded card link");
    assert.strictEqual(desktopState.hasPrivatePill, true, "renders redacted private badge");

    // Expand long prompt
    const moreBtn = await page.$("#list .card .more-btn");
    assert.ok(moreBtn, "long prompt has Show full prompt toggle");
    await moreBtn.click();
    const expandedText = await page.$eval("#list .card .more-btn", (el) => el.textContent);
    assert.strictEqual(expandedText, "Show less", "toggles to Show less");

    // Filter by origin chip ("forwarded")
    await page.click('#origin-chips button[data-origin="forwarded"]');
    assert.strictEqual(await page.$$eval("#list .card", (els) => els.length), 1, "forwarded filter shows 1 card");
    await page.click('#origin-chips button[data-origin="all"]');
    assert.strictEqual(await page.$$eval("#list .card", (els) => els.length), 5, "all filter restores 5 cards");

    // Filter by stack chip ("meta-dev")
    await page.click('#stack-chips button[data-stack="meta-dev"]');
    assert.strictEqual(await page.$$eval("#list .card", (els) => els.length), 2, "meta-dev stack filter shows 2 cards");
    await page.click('#stack-chips button[data-stack=""]');

    // Search filter + refresh preserves search input & expanded card state
    await page.type("#q", "record every owner prompt");
    assert.strictEqual(await page.$$eval("#list .card", (els) => els.length), 1, "search matches 1 prompt");
    await page.click("#refresh");
    await new Promise((r) => setTimeout(r, 250));
    const afterRefresh = await page.evaluate(() => ({
      q: document.getElementById("q")?.value,
      cards: document.querySelectorAll("#list .card").length,
      moreText: document.querySelector("#list .card .more-btn")?.textContent,
    }));
    assert.strictEqual(afterRefresh.q, "record every owner prompt", "refresh preserves search query");
    assert.strictEqual(afterRefresh.cards, 1, "refresh preserves filtered count");
    assert.strictEqual(afterRefresh.moreText, "Show less", "refresh preserves expanded prompt state");
    await page.click("#clear-q");
    assert.strictEqual(await page.$$eval("#list .card", (els) => els.length), 5, "clear search restores 5 cards");

    // 2. Mobile 375x812 dark check — zero horizontal overflow
    await page.setViewport({ width: 375, height: 812 });
    const mobileOverflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
    assert.strictEqual(mobileOverflow, false, "no horizontal overflow at 375px");

    // 3. XSS & URL scheme blocking check
    const xssSrv = await lib.serveFixture({
      "prompts.json": {
        v: 1,
        updatedAt: 1765836999000,
        total: 1,
        prompts: [
          {
            v: 1,
            id: "xss-1",
            aliases: ["xss-1"],
            at: 1765836999000,
            origin: "firstmate",
            sourceChannelId: "1",
            sourceChannelName: "<script>window.__xss=1</script>",
            sourceUrl: "javascript:alert(1)",
            destUrl: "data:text/html,<script>window.__xss=2</script>",
            text: '<img src=x onerror="window.__xss=3"> safe text',
            title: "<b>bold</b>",
            cardId: "../../etc/passwd",
          },
        ],
      },
    });
    try {
      await page.goto(xssSrv.base + "prompts.html", { waitUntil: "networkidle0" });
      await page.waitForSelector("#list .card");
      const xssCheck = await page.evaluate(() => ({
        xss: window.__xss || null,
        links: document.querySelectorAll("#list .card a.jlink").length,
        bodyText: document.querySelector("#list .card .body")?.textContent || "",
      }));
      assert.strictEqual(xssCheck.xss, null, "XSS payload did not execute");
      assert.strictEqual(xssCheck.links, 0, "unsafe URLs and invalid cardId blocked");
      assert.ok(xssCheck.bodyText.includes("<img src=x"), "HTML rendered literally as textContent");
    } finally {
      xssSrv.stop();
    }

    // 4. Missing prompts.json (HTTP 404) renders clean empty state without error banner
    const emptyPage = await browser.newPage();
    await emptyPage.setRequestInterception(true);
    emptyPage.on("request", (req) => {
      if (req.url().includes("prompts.json")) {
        req.respond({ status: 404, contentType: "text/plain", body: "not found" });
      } else {
        req.continue();
      }
    });
    await emptyPage.goto(srv.base + "prompts.html", { waitUntil: "networkidle0" });
    const emptyCheck = await emptyPage.evaluate(() => ({
      emptyHidden: document.getElementById("empty")?.hidden,
      bannerShown: document.getElementById("banner")?.classList.contains("show"),
      emptyTitle: document.getElementById("empty-title")?.textContent,
    }));
    assert.strictEqual(emptyCheck.emptyHidden, false, "404 shows empty state");
    assert.strictEqual(emptyCheck.bannerShown, false, "404 does not show error banner");
    assert.strictEqual(emptyCheck.emptyTitle, "No prompts recorded yet", "clean empty message");
    await emptyPage.close();

    assert.deepStrictEqual(pageErrors, [], "no pageerror");
    assert.deepStrictEqual(consoleErrors, [], "no console.error");
    console.log("ok prompts-page-e2e");
  } finally {
    if (browser) await browser.close();
    srv.stop();
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
