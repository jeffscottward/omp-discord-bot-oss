import { describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  cleanReceiptSummary,
  extractDeliverableLinks,
  FINISHED_JOBS_CHANNEL_NAME,
  FinishedJobsChannelResolver,
  FinishedJobsReporter,
  formatFinishedJobReport,
  saveFinishedJobsChannelId,
  type FinishedJobCardLike,
} from "../../src/board/finishedjobs.ts";
import { CHANNEL_GUIDE_HEAD, renderChannelGuide } from "../../src/board/channelguide.ts";
import { RULE, SUB } from "../../src/board/masterqueue-render.ts";

describe("FinishedJobsChannelResolver & saveFinishedJobsChannelId", () => {
  test("returns existing channel id without creating", async () => {
    let created = 0;
    const resolver = new FinishedJobsChannelResolver({
      getChannelId: () => "FJ1",
      createChannel: async () => {
        created++;
        return "FJ2";
      },
      saveChannelId: () => {},
      log: () => {},
    });
    expect(await resolver.resolve()).toBe("FJ1");
    expect(created).toBe(0);
  });

  test("creates channel once under concurrent calls and persists id", async () => {
    let id = "";
    let created = 0;
    const logs: string[] = [];
    const resolver = new FinishedJobsChannelResolver({
      getChannelId: () => id,
      createChannel: async () => {
        created++;
        return "FJ9";
      },
      saveChannelId: (saved) => {
        id = saved;
      },
      log: (s) => logs.push(s),
    });
    const [a, b] = await Promise.all([resolver.resolve(), resolver.resolve()]);
    expect(a).toBe("FJ9");
    expect(b).toBe("FJ9");
    expect(created).toBe(1);
    expect(logs.some((l) => l.includes(FINISHED_JOBS_CHANNEL_NAME) && l.includes("FJ9"))).toBe(true);
  });

  test("never retries channel creation in a loop after failure", async () => {
    let created = 0;
    const resolver = new FinishedJobsChannelResolver({
      getChannelId: () => "",
      createChannel: async () => {
        created++;
        throw new Error("missing perms");
      },
      saveChannelId: () => {},
      log: () => {},
    });
    expect(await resolver.resolve()).toBe("");
    expect(await resolver.resolve()).toBe("");
    expect(created).toBe(1);
  });

  test("saveFinishedJobsChannelId backs up config, sets finishedJobsChannelId, and adds to keepChannelIds", () => {
    const dir = mkdtempSync(join(tmpdir(), "fj-cfg-"));
    const f = join(dir, "config.json");
    writeFileSync(f, JSON.stringify({ guildId: "g", keepChannelIds: ["EXISTING"] }) + "\n", { mode: 0o600 });
    saveFinishedJobsChannelId(f, "FJ9");
    const saved = JSON.parse(readFileSync(f, "utf8")) as Record<string, unknown>;
    expect(saved.finishedJobsChannelId).toBe("FJ9");
    expect(saved.keepChannelIds).toEqual(["EXISTING", "FJ9"]);
    expect(readdirSync(dir).some((n) => n.startsWith("config.json.before-finished-jobs-"))).toBe(true);
    // Idempotent keepChannelIds
    saveFinishedJobsChannelId(f, "FJ9");
    const saved2 = JSON.parse(readFileSync(f, "utf8")) as Record<string, unknown>;
    expect(saved2.keepChannelIds).toEqual(["EXISTING", "FJ9"]);
  });
});

describe("ChannelGuide 5 core channels", () => {
  test("renders all 5 core channels in exact order with blank-line spacing", () => {
    const out = renderChannelGuide(["mq-1", "fm-2", "fj-3", "usage-4", "auth-5"]);
    expect(out).toBe([
      RULE,
      CHANNEL_GUIDE_HEAD,
      SUB,
      "<#mq-1>",
      "",
      "<#fm-2>",
      "",
      "<#fj-3>",
      "",
      "<#usage-4>",
      "",
      "<#auth-5>",
      RULE,
    ].join("\n"));
  });
});

describe("cleanReceiptSummary & formatFinishedJobReport", () => {
  test("strips receipt prefix, pane IDs, Evidence/Verified tails, and tab-closed noise", () => {
    const raw =
      "🧾 Receipt done (12-09 09:01, pane wB:p41W): Published SPX box-spread report (pane wB:p41W). Evidence: https://example.com/r. Verified: live run. 🧹 tab closed (ibkr-box, 09:09)";
    expect(cleanReceiptSummary(raw)).toBe("Published SPX box-spread report .");
  });

  test("formats itemized report preferring answers summary and clickable non-backticked links", () => {
    const card: FinishedJobCardLike = {
      id: "demo-card",
      t: "Publish SPX box-spread report",
      s: "done",
      stack: "vertex",
      l: "/reports/box-spread/",
      n: "🧾 Receipt done (12-09 09:01, pane wB:p41W): raw fallback note",
      answers: [
        {
          summary: "Published SPX box-spread report with 3 dark infographics.",
          links: ["https://github.com/owner/repo/pull/42"],
        },
      ],
    };
    const msg = formatFinishedJobReport(card, {
      jobChannelId: "1450000001413480448",
      stackEmoji: "📊",
      stackName: "vertex",
      dashboardUrl: "https://omarchy-rig.example-tailnet.ts.net/reports/firstmate/",
    });
    expect(msg).toContain("✅ **Publish SPX box-spread report** · 📊 vertex");
    expect(msg).toContain("💬 Job channel: <#1450000001413480448>");
    expect(msg).toContain("Published SPX box-spread report with 3 dark infographics.");
    expect(msg).toContain("📄 Report: https://omarchy-rig.example-tailnet.ts.net/reports/box-spread/");
    expect(msg).toContain("🔀 PR: https://github.com/owner/repo/pull/42");
    expect(msg).not.toContain("`https://");
    expect(msg).not.toContain("wB:p41W");
  });

  test("extracts report & PR URLs from Evidence tails and answers[].summary when card.l and links are empty", () => {
    const card: FinishedJobCardLike = {
      id: "evidence-card",
      t: "Shipped PR and report in Evidence",
      s: "done",
      n: "🧾 Receipt done (12-10 05:00, pane wB:p42A): Fixed the bug. Evidence: https://github.com/owner/omp-discord-bot/pull/99, https://omarchy-rig.example-tailnet.ts.net/reports/audit/.",
      answers: [
        {
          summary: "Fixed the bug (see https://gitlab.com/org/repo/-/merge_requests/12).",
        },
      ],
    };
    const msg = formatFinishedJobReport(card, {
      dashboardUrl: "https://omarchy-rig.example-tailnet.ts.net/reports/firstmate/",
    });
    expect(msg).toContain("📄 Report: https://omarchy-rig.example-tailnet.ts.net/reports/audit/");
    expect(msg).toContain("🔀 PR: https://github.com/owner/omp-discord-bot/pull/99");
    expect(msg).toContain("🔀 PR: https://gitlab.com/org/repo/-/merge_requests/12");
    expect(msg).not.toContain("`https://");
  });

  test("converts local ~/Documents/reports/web/ and /home/.../Documents/reports/web/ paths to clickable tailnet URLs", () => {
    const card: FinishedJobCardLike = {
      id: "local-report-card",
      t: "Built local web report",
      s: "done",
      n: "🧾 Receipt done: Saved report at ~/Documents/reports/web/spx-leaps/ and /home/owner/Documents/reports/web/comedy/index.html.",
    };
    const msg = formatFinishedJobReport(card, {
      dashboardUrl: "https://omarchy-rig.example-tailnet.ts.net/reports/firstmate/",
    });
    expect(msg).toContain("📄 Report: https://omarchy-rig.example-tailnet.ts.net/reports/spx-leaps/");
    expect(msg).toContain("📄 Report: https://omarchy-rig.example-tailnet.ts.net/reports/comedy/index.html");
    expect(msg).not.toContain("`https://");
  });

  test("extracts <#CHANNEL_ID> mentions while excluding finished-jobs channel and jobChannelId duplicates", () => {
    const card: FinishedJobCardLike = {
      id: "channel-mention-card",
      t: "Created comedy channel",
      s: "done",
      n: "Created <#1450000001417674752> and updated <#1450000001434451968> from <#1450000001413480448>.",
    };
    const msg = formatFinishedJobReport(card, {
      jobChannelId: "1450000001413480448",
      excludeChannelId: "1450000001434451968",
    });
    expect(msg).toContain("💬 Job channel: <#1450000001413480448>");
    expect(msg).toContain("💬 <#1450000001417674752>");
    expect(msg).not.toContain("💬 <#1450000001434451968>");
  });

  test("falls back to card.src or dashboard card link when card has no report, PR, or job channel", () => {
    const withSrc: FinishedJobCardLike = {
      id: "src-only",
      t: "Quick config tweak",
      s: "done",
      n: "Updated setting.",
      src: "https://discord.com/channels/1450000000008388608/1450000000025165824/1450000001438646272",
    };
    const msgSrc = formatFinishedJobReport(withSrc);
    expect(msgSrc).toContain("📌 Source: https://discord.com/channels/1450000000008388608/1450000000025165824/1450000001438646272");
    expect(msgSrc).not.toContain("🗂️ Card:");

    const bare: FinishedJobCardLike = {
      id: "bare-card",
      t: "Silent maintenance",
      s: "done",
      n: "Cleaned cache.",
    };
    const msgBare = formatFinishedJobReport(bare, {
      dashboardUrl: "https://omarchy-rig.example-tailnet.ts.net/reports/firstmate/",
    });
    expect(msgBare).toContain("🗂️ Card: https://omarchy-rig.example-tailnet.ts.net/reports/firstmate/?item=bare-card");
    expect(msgBare).not.toContain("`https://");
  });

  test("enforces Discord 2000-char limit for very long summaries while preserving clickable link", () => {
    const card: FinishedJobCardLike = {
      id: "long-card",
      t: "Long summary test",
      s: "done",
      answers: [{ summary: "A".repeat(4000) }],
    };
    const msg = formatFinishedJobReport(card);
    expect(msg.length).toBeLessThanOrEqual(2000);
    expect(msg).toContain("…");
    expect(msg).toContain("🗂️ Card: https://omarchy-rig.example-tailnet.ts.net/reports/firstmate/?item=long-card");
  });
});

describe("FinishedJobsReporter", () => {
  test("seeds historical done cards on cold start without posting, then posts newly done cards once across restarts", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fj-rep-"));
    const stateFile = join(dir, "finished-jobs-reported.json");

    const sent: string[] = [];
    const onPostedCalls: string[] = [];
    const channel = {
      id: "FJ-CHAN",
      send: async (p: { content: string }) => {
        sent.push(p.content);
      },
    };

    const cards: FinishedJobCardLike[] = [
      { id: "old-1", t: "Old card 1", s: "done", n: "Historical done" },
      { id: "active-1", t: "Active card", s: "running", job: "wB:p1" },
    ];

    const reporter = new FinishedJobsReporter(stateFile);
    const seedRes = await reporter.sync({
      cards: () => cards,
      getChannel: async () => channel,
      byJob: () => "JOB-CH-1",
      onPosted: (id) => onPostedCalls.push(id),
    });
    expect(seedRes).toEqual({ posted: 0, seeded: 1 });
    expect(sent).toHaveLength(0);

    // Transition active-1 -> done
    cards[1] = {
      id: "active-1",
      t: "Active card",
      s: "done",
      stack: "discord",
      job: "wB:p1",
      answers: [{ summary: "Shipped the fix.", links: ["https://example.com/pr/1"] }],
    };

    const res1 = await reporter.sync({
      cards: () => cards,
      getChannel: async () => channel,
      byJob: (t) => (t === "wB:p1" ? "JOB-CH-1" : undefined),
      stackInfo: () => ({ name: "discord", emoji: "💬" }),
      onPosted: (id) => onPostedCalls.push(id),
    });
    expect(res1).toEqual({ posted: 1, seeded: 0 });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("✅ **Active card** · 💬 discord");
    expect(sent[0]).toContain("💬 Job channel: <#JOB-CH-1>");
    expect(sent[0]).toContain("Shipped the fix.");
    expect(sent[0]).toContain("🔀 PR: https://example.com/pr/1");
    expect(onPostedCalls).toEqual(["FJ-CHAN"]);

    // Subsequent poll does not double-post
    const res2 = await reporter.sync({
      cards: () => cards,
      getChannel: async () => channel,
      byJob: () => "JOB-CH-1",
    });
    expect(res2).toEqual({ posted: 0, seeded: 0 });
    expect(sent).toHaveLength(1);

    // Simulated bot restart with new FinishedJobsReporter loading persisted state
    const restarted = new FinishedJobsReporter(stateFile);
    expect(restarted.isSeeded()).toBe(true);
    expect(restarted.hasReported("old-1")).toBe(true);
    expect(restarted.hasReported("active-1")).toBe(true);
    const res3 = await restarted.sync({
      cards: () => cards,
      getChannel: async () => channel,
      byJob: () => "JOB-CH-1",
    });
    expect(res3).toEqual({ posted: 0, seeded: 0 });
    expect(sent).toHaveLength(1);
  });

  test("retries when channel is temporarily unavailable", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fj-retry-"));
    const stateFile = join(dir, "finished-jobs-reported.json");
    const reporter = new FinishedJobsReporter(stateFile);

    // Seed empty
    await reporter.sync({ cards: () => [], getChannel: async () => null, byJob: () => undefined });

    const cards: FinishedJobCardLike[] = [{ id: "c1", t: "Card 1", s: "done", n: "Done!" }];
    const r1 = await reporter.sync({ cards: () => cards, getChannel: async () => null, byJob: () => undefined });
    expect(r1).toEqual({ posted: 0, seeded: 0 });
    expect(reporter.hasReported("c1")).toBe(false);

    const sent: string[] = [];
    const r2 = await reporter.sync({
      cards: () => cards,
      getChannel: async () => ({ id: "FJ", send: async (p) => { sent.push(p.content); } }),
      byJob: () => undefined,
    });
    expect(r2).toEqual({ posted: 1, seeded: 0 });
    expect(sent).toHaveLength(1);
  });
});

describe("truncated URL prevention (card fix-finished-jobs-truncated-link)", () => {
  test("repro 1450000001455423488: omits truncated https://omarch fragment from card.n", () => {
    const fullUrl = "https://omarchy-rig.example-tailnet.ts.net:8446/owner/firstmate-dashboard/-/pipelines/2540";
    const card: FinishedJobCardLike = {
      id: "v4-isblockedpartial-parity",
      t: "Port isBlockedPartial parity",
      s: "done",
      l: fullUrl,
      n: "🧾 Receipt done (12-11 10:46, pane wB:p43H): Ported parity helpers. Evidence: 44061e81; https://omarch 🧹 tab closed (Port…, 10:54)",
      answers: [{ ts: "2026-12-11T10:46:02-0500", summary: "Ported parity helpers.", links: [fullUrl] }],
    };
    const links = extractDeliverableLinks(card);
    expect(links).toEqual([fullUrl]);
    const msg = formatFinishedJobReport(card);
    expect(msg).toContain(`🔗 ${fullUrl}`);
    expect(msg).not.toContain("https://omarch\n");
    expect(msg).not.toMatch(/🔗 https:\/\/omarch$/m);
  });

  test("repro 1450000001451229184: omits truncated mid-segment prefix URL from card.n", () => {
    const fullUrl = "https://omarchy-rig.example-tailnet.ts.net:8446/example-owner/omp-discord-bot/-/commit/9930609918490bf18759e43fcbbc705699a451f8";
    const card: FinishedJobCardLike = {
      id: "fix-masterqueue-dashboard-count-mismatch",
      t: "Align Master Queue and Dashboard counts",
      s: "done",
      l: fullUrl,
      n: "🧾 Receipt done (12-11 10:04, pane wB:p43D): Aligned counts. Evidence: live at 9930609; https://omarchy-rig.example-tailnet.ts.net:8446/example-owne 🧹 tab closed (counts, 10:13)",
      answers: [{ ts: "2026-12-11T10:04:01-0500", summary: "Aligned counts.", links: [fullUrl] }],
    };
    const links = extractDeliverableLinks(card);
    expect(links).toEqual([fullUrl]);
    const msg = formatFinishedJobReport(card);
    expect(msg).toContain(`🔗 ${fullUrl}`);
    expect(msg).not.toMatch(/example-owne$/m);
  });

  test("rejects trailing-dot truncated hosts while preserving localhost, IPv4, IPv6, and ports", () => {
    const card: FinishedJobCardLike = {
      id: "host-edge",
      t: "Host validation",
      s: "done",
      n: [
        "https://omarchy-rig.",
        "https://bad..host/path",
        "http://localhost:8787/health",
        "http://127.0.0.1:8080/a",
        "https://[::1]:8080/b",
      ].join(" "),
    };
    const links = extractDeliverableLinks(card);
    expect(links).toEqual([
      "http://localhost:8787/health",
      "http://127.0.0.1:8080/a",
      "https://[::1]:8080/b",
    ]);
  });

  test("preserves valid hierarchical and query-string URL pairs", () => {
    const card: FinishedJobCardLike = {
      id: "hier-urls",
      t: "Hierarchical URLs",
      s: "done",
      n: [
        "https://example.com/reports/",
        "https://example.com/reports/a",
        "https://example.com/reports/a/b",
        "https://example.com/p?x=1",
        "https://example.com/p?x=1&y=2",
      ].join(" "),
    };
    const links = extractDeliverableLinks(card);
    expect(links).toHaveLength(5);
    expect(links).toContain("https://example.com/reports/");
    expect(links).toContain("https://example.com/reports/a");
    expect(links).toContain("https://example.com/reports/a/b");
    expect(links).toContain("https://example.com/p?x=1");
    expect(links).toContain("https://example.com/p?x=1&y=2");
  });

  test("prefix dedup runs before MAX_LINKS cap so truncated fragments never evict valid URLs", () => {
    const valid = [1, 2, 3, 4, 5].map((n) => `https://example.com/item/${n}/full-slug-value`);
    const card: FinishedJobCardLike = {
      id: "max-links-evict",
      t: "Max links eviction",
      s: "done",
      n: `https://example.com/item/1/full-slu ${valid.join(" ")}`,
    };
    const links = extractDeliverableLinks(card);
    expect(links).toEqual(valid);
  });

  test("never slices URLs mid-string under 1950-char Discord limit with long notes and multiple long URLs", () => {
    const longUrls = [1, 2, 3, 4, 5].map(
      (n) => `https://omarchy-rig.example-tailnet.ts.net:8446/owner/very-long-repo-name-${n}/-/commit/${"a".repeat(380)}${n}`,
    );
    const card: FinishedJobCardLike = {
      id: "overflow-multi-url",
      t: "Very long card with five huge GitLab URLs",
      s: "done",
      n: `${"Summary word ".repeat(120)} https://example.com/inline-url-that-must-not-be-sliced`,
      answers: [{ ts: "2026-12-11T10:00:00-0500", summary: `${"Summary word ".repeat(120)} https://example.com/inline-url-that-must-not-be-sliced`, links: longUrls }],
    };
    const msg = formatFinishedJobReport(card);
    expect(msg.length).toBeLessThanOrEqual(1950);
    const emittedLinks = msg.split("\n").filter((l) => l.startsWith("🔗 "));
    expect(emittedLinks.length).toBeGreaterThanOrEqual(1);
    for (const line of emittedLinks) {
      const url = line.slice("🔗 ".length);
      expect(longUrls).toContain(url);
    }
  });

  test("handles single URL > 1950 chars and long header cleanly with intact bold markdown", () => {
    const giantUrl = `https://example.com/${"x".repeat(2000)}`;
    const card: FinishedJobCardLike = {
      id: "giant-single-url",
      t: "T".repeat(400),
      s: "done",
      l: giantUrl,
    };
    const msg = formatFinishedJobReport(card);
    expect(msg.length).toBeLessThanOrEqual(1950);
    expect(msg).toContain("🗂️ Card: https://omarchy-rig.example-tailnet.ts.net/reports/firstmate/?item=giant-single-url");
    expect(msg.split("\n")[0]).toMatch(/^✅ \*\*.+\*\*$/);
  });
});
