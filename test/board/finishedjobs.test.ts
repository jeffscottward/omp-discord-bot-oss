import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  cleanReceiptSummary,
  extractDeliverableLinks,
  FINISHED_JOBS_CHANNEL_NAME,
  FinishedJobsChannelResolver,
  FinishedJobsReporter,
  formatFinishedJobNtfy,
  formatFinishedJobReport,
  saveFinishedJobsChannelId,
  sendFinishedJobNtfy,
  type FinishedJobCardLike,
  type FinishedJobNtfyPayload,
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
      jobChannelId: "1450000001426063360",
      stackEmoji: "📊",
      stackName: "vertex",
      dashboardUrl: "https://omarchy-rig.example-tailnet.ts.net/reports/firstmate/",
    });
    expect(msg).toContain("✅ **Publish SPX box-spread report** · 📊 vertex");
    expect(msg).toContain("💬 Job channel: <#1450000001426063360>");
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
      n: "Created <#1450000001430257664> and updated <#1450000001447034880> from <#1450000001426063360>.",
    };
    const msg = formatFinishedJobReport(card, {
      jobChannelId: "1450000001426063360",
      excludeChannelId: "1450000001447034880",
    });
    expect(msg).toContain("💬 Job channel: <#1450000001426063360>");
    expect(msg).toContain("💬 <#1450000001430257664>");
    expect(msg).not.toContain("💬 <#1450000001447034880>");
  });

  test("falls back to card.src or dashboard card link when card has no report, PR, or job channel", () => {
    const withSrc: FinishedJobCardLike = {
      id: "src-only",
      t: "Quick config tweak",
      s: "done",
      n: "Updated setting.",
      src: "https://discord.com/channels/1450000000012582912/1450000000029360128/1450000001451229184",
    };
    const msgSrc = formatFinishedJobReport(withSrc);
    expect(msgSrc).toContain("📌 Source: https://discord.com/channels/1450000000012582912/1450000000029360128/1450000001451229184");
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
  test("repro 1450000001468006400: omits truncated https://omarch fragment from card.n", () => {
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

  test("repro 1450000001463812096: omits truncated mid-segment prefix URL from card.n", () => {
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

describe("finished-job ntfy notifications (card ntfy-on-job-finish)", () => {
  test("formatFinishedJobNtfy formats title, stack, sanitized preview, and clickable Discord post link", () => {
    const card: FinishedJobCardLike = {
      id: "ntfy-on-job-finish",
      t: "Send **ntfy** push on job finish",
      s: "done",
      stack: "discord",
      answers: [
        {
          summary:
            "Dispatched `completion` push from <#1450000000608174080> with https://discord.com/channels/1450000000012582912/1450000000608174080/1450000001593835520 and token=superSecret123 sk-\u200bBoundarySecret9876543210.",
        },
      ],
    };
    const postUrl = "https://discord.com/channels/1450000000012582912/1450000001623195648/1450000001627389952";
    const payload = formatFinishedJobNtfy(card, {
      postUrl,
      guildId: "1450000000012582912",
      finishedJobsChannelId: "1450000001623195648",
      jobChannelId: "1450000000608174080",
      stackEmoji: "💬",
      stackName: "discord",
    });

    expect(payload.workspace).toBe("FIRSTMATE");
    expect(payload.tab).toBe("discord");
    expect(payload.action).toBe(postUrl);
    expect(payload.summary).toContain("Send ntfy push on job finish");
    expect(payload.summary).toContain("- Stack: 💬 discord");
    expect(payload.summary).toContain("- Result: Dispatched completion push from Discord channel");
    expect(payload.summary).not.toContain("**");
    expect(payload.summary).not.toContain("superSecret");
    expect(payload.summary).not.toContain("BoundarySecret");
    expect(payload.summary).not.toContain("<#");
    expect(payload.summary).not.toContain("https://discord.com/channels/");
  });

  test("formatFinishedJobNtfy clickable link fallback order: postUrl > jobChannel > finishedJobsChannel > src > deliverable > dashboard", () => {
    const base: FinishedJobCardLike = {
      id: "link-order",
      t: "Link order check",
      s: "done",
      l: "https://example.com/pr/42",
      src: "https://discord.com/channels/111111111111111111/222222222222222222/333333333333333333",
    };
    expect(
      formatFinishedJobNtfy(base, {
        postUrl: "https://discord.com/channels/111111111111111111/999999999999999999/888888888888888888",
        guildId: "111111111111111111",
        jobChannelId: "444444444444444444",
        finishedJobsChannelId: "999999999999999999",
      }).action,
    ).toBe("https://discord.com/channels/111111111111111111/999999999999999999/888888888888888888");

    expect(
      formatFinishedJobNtfy(base, {
        guildId: "111111111111111111",
        jobChannelId: "444444444444444444",
        finishedJobsChannelId: "999999999999999999",
      }).action,
    ).toBe("https://discord.com/channels/111111111111111111/444444444444444444");

    expect(
      formatFinishedJobNtfy(base, {
        guildId: "111111111111111111",
        finishedJobsChannelId: "999999999999999999",
      }).action,
    ).toBe("https://discord.com/channels/111111111111111111/999999999999999999");

    expect(formatFinishedJobNtfy(base).action).toBe(
      "https://discord.com/channels/111111111111111111/222222222222222222/333333333333333333",
    );
    expect(formatFinishedJobNtfy({ ...base, src: undefined }).action).toBe("https://example.com/pr/42");
    expect(formatFinishedJobNtfy({ id: "bare-card", t: "Bare", s: "done" }).action).toBe(
      "https://omarchy-rig.example-tailnet.ts.net/reports/firstmate/?item=bare-card",
    );
  });

  test("formatFinishedJobNtfy handles missing stack, empty prose with deliverable, and long title without dropping result", () => {
    const prOnly = formatFinishedJobNtfy({
      id: "pr-only",
      t: "PR only card",
      s: "done",
      l: "https://example.com/org/repo/pull/7",
    });
    expect(prOnly.tab).toBe("Finished jobs");
    expect(prOnly.summary).not.toContain("- Stack:");
    expect(prOnly.summary).toContain("- Result: PR linked in Discord");

    const verboseTitle = formatFinishedJobNtfy({
      id: "long-title",
      t: "Word ".repeat(80),
      s: "done",
      stack: "vertex",
      n: "Deployed verified build cleanly.",
    });
    expect(verboseTitle.summary.length).toBeLessThanOrEqual(600);
    expect(verboseTitle.summary).toContain("- Stack: vertex");
    expect(verboseTitle.summary).toContain("- Result: Deployed verified build cleanly.");
  });

  test("sendFinishedJobNtfy enforces NODE_ENV=test guard and passes exact omp-notify completion flags & transport", () => {
    const payload: FinishedJobNtfyPayload = {
      cardId: "c1",
      workspace: "FIRSTMATE",
      tab: "discord",
      summary: "Card title\n\n- Stack: discord\n- Result: Verified live.",
      action: "https://discord.com/channels/111111111111111111/222222222222222222/333333333333333333",
    };

    // Under bun test, no push without injected runner or explicit bin
    expect(process.env.NODE_ENV).toBe("test");
    expect(sendFinishedJobNtfy(payload)).toBe(false);

    const calls: Array<{ bin: string; args: string[]; transport: string | undefined; timeoutMs: number }> = [];
    const ok = sendFinishedJobNtfy(payload, {
      timeoutMs: 8_000,
      run: (bin, args, env, timeoutMs) => {
        calls.push({ bin, args, transport: env.OMP_NOTIFY_TRANSPORT, timeoutMs });
      },
    });
    expect(ok).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.transport).toBe("ntfy");
    expect(calls[0]!.timeoutMs).toBe(8_000);
    expect(calls[0]!.args).toEqual([
      "--kind",
      "completion",
      "--workspace",
      "FIRSTMATE",
      "--tab",
      "discord",
      "--summary",
      payload.summary,
      "--action",
      payload.action,
    ]);
  });
  test("formatFinishedJobNtfy & sendFinishedJobNtfy neutralize flags, placeholders, Dual-Clean Markdown clutter, and unsafe/overlong URLs", () => {
    const hostile = formatFinishedJobNtfy(
      {
        id: "hostile-1",
        t: "--help ## Deploy\u202e Title",
        s: "done",
        stack: "No tab",
        l: "https://example.com/cb?token=topsecret999",
        answers: [
          {
            summary:
              "Reviewed [PR #12](https://example.com/pr/12) (see https://discord.com/channels/111111111111111111/222222222222222222/333333333333333333).\n## Details\n---\nPassed cleanly.",
          },
        ],
      },
      { dashboardUrl: "https://omarchy-rig.example-tailnet.ts.net/reports/firstmate/" },
    );
    expect(hostile.tab).toBe("Finished jobs");
    expect(hostile.summary).not.toMatch(/^--/);
    expect(hostile.summary).not.toContain("##");
    expect(hostile.summary).not.toContain("[PR #12](");
    expect(hostile.summary).not.toContain("\u202e");
    expect(hostile.summary).not.toContain("---");
    expect(hostile.summary).toContain("Reviewed PR #12 (see ). Details Passed cleanly.");
    // Credential URL in card.l is skipped in favor of safe deliverable URL from answers
    expect(hostile.action).toBe("https://example.com/pr/12");

    // When the ONLY deliverable URL is a credential URL, skip it and fall back to dashboard URL
    const credOnly = formatFinishedJobNtfy({
      id: "cred-only",
      t: "Cred URL card",
      s: "done",
      l: "https://example.com/cb?token=topsecret999",
    });
    expect(credOnly.action).toBe("https://omarchy-rig.example-tailnet.ts.net/reports/firstmate/?item=cred-only");
    const overlong = formatFinishedJobNtfy({
      id: "overlong-url",
      t: "Long URL card",
      s: "done",
      l: `https://example.com/${"a".repeat(450)}`,
    });
    expect(overlong.action).toBe("https://omarchy-rig.example-tailnet.ts.net/reports/firstmate/?item=overlong-url");

    // Direct sendFinishedJobNtfy caller enforces CLI safety, placeholders, and FIELD_LIMITS
    const captured: string[][] = [];
    sendFinishedJobNtfy(
      {
        cardId: "direct-1",
        workspace: "No workspace",
        tab: "-- --dry-run",
        summary: "-- --kind error\n\n[Link](https://example.com) ## Heading\nSecret sk-directCallerSecret1234567890",
        action: "https://example.com/cb?token=secret123",
      },
      {
        timeoutMs: Number.NaN,
        run: (_b, args) => {
          captured.push(args);
        },
      },
    );
    sendFinishedJobNtfy(
      {
        cardId: "direct-2",
        workspace: "FIRSTMATE",
        tab: "discord",
        summary: "Overlong URL test",
        action: `https://example.com/${"x".repeat(450)}`,
      },
      {
        run: (_b, args) => {
          captured.push(args);
        },
      },
    );
    expect(captured).toHaveLength(2);
    const args = captured[0]!;
    expect(args[args.indexOf("--workspace") + 1]).toBe("FIRSTMATE");
    expect(args[args.indexOf("--tab") + 1]).toBe("dry-run");
    expect(args[args.indexOf("--summary") + 1]).not.toMatch(/^--/);
    expect(args[args.indexOf("--summary") + 1]).not.toContain("directCallerSecret");
    expect(args[args.indexOf("--summary") + 1]).not.toContain("[Link](");
    expect(args[args.indexOf("--summary") + 1]).not.toContain("##");
    expect(args[args.indexOf("--action") + 1]).toBe("Open ✅-finished-jobs in Discord");
    expect(captured[1]![captured[1]!.indexOf("--action") + 1]).toBe("Open ✅-finished-jobs in Discord");
  });

  test("redacts truncated PEM tails before collapsing newlines, preserves following non-secret lines, and guards default-ignorable-only fields", () => {
    const pemBody = "MIIEpAIBAAKCAQEA7V5k9wExampleBase64PayloadLineOne";
    const pemTail = `${pemBody}\n-----END RSA PRIVATE KEY-----`;

    // 1. Truncated PEM tail in card.n must be redacted (never leak base64 payload)
    const fromNote = formatFinishedJobNtfy({
      id: "pem-note",
      t: "PEM note card",
      s: "done",
      n: `🧾 Receipt done (12-22 00:50, pane wB:p4JP): rotated key\n${pemTail}\nVerified: tests`,
    });
    expect(fromNote.summary).not.toContain(pemBody);
    expect(fromNote.summary).not.toContain("END RSA PRIVATE KEY");
    expect(fromNote.summary).toContain("[REDACTED-PRIVATE-KEY]");

    // 2. Truncated PEM tail in card.answers[].summary must also be redacted
    const fromAnswer = formatFinishedJobNtfy({
      id: "pem-answer",
      t: "PEM answer card",
      s: "done",
      answers: [{ summary: `Dump:\n${pemTail}` }],
    });
    expect(fromAnswer.summary).not.toContain(pemBody);
    expect(fromAnswer.summary).not.toContain("END RSA PRIVATE KEY");
    expect(fromAnswer.summary).toContain("[REDACTED-PRIVATE-KEY]");

    // 3. Multi-line card.n with a secret line followed by a normal result line redacts only the secret line
    const multiLine = formatFinishedJobNtfy({
      id: "multiline-secret",
      t: "Multi-line secret card",
      s: "done",
      n: "API_KEY=supersecretvalue999\nAll 42 unit tests passed.",
    });
    expect(multiLine.summary).not.toContain("supersecretvalue");
    expect(multiLine.summary).toContain("[redacted credential]");
    expect(multiLine.summary).toContain("All 42 unit tests passed.");

    // 4. Direct sendFinishedJobNtfy redacts multi-line PEM tails in both summary and action
    const captured: string[][] = [];
    const run = (_b: string, args: string[]) => {
      captured.push(args);
    };
    sendFinishedJobNtfy(
      {
        cardId: "direct-pem",
        workspace: "FIRSTMATE",
        tab: "discord",
        summary: `Rotated:\n${pemTail}`,
        action: `Check:\n${pemTail}`,
      },
      { run },
    );
    expect(captured).toHaveLength(1);
    const pemArgs = captured[0]!;
    expect(pemArgs[pemArgs.indexOf("--summary") + 1]).not.toContain(pemBody);
    expect(pemArgs[pemArgs.indexOf("--summary") + 1]).not.toContain("END RSA PRIVATE KEY");
    expect(pemArgs[pemArgs.indexOf("--action") + 1]).toBe("Open ✅-finished-jobs in Discord");

    // 5. Default-ignorable-only fields (Hangul Filler + Variation Selector) fall back to visible strings
    const ignorable = "\u3164\uFE0F";
    const ignorablePayload = formatFinishedJobNtfy({
      id: ignorable,
      t: ignorable,
      s: "done",
      stack: ignorable,
      n: ignorable,
    });
    expect(ignorablePayload.tab).toBe("Finished jobs");
    expect(ignorablePayload.summary).toContain("Job finished");
    expect(ignorablePayload.summary).toContain("- Card: done");

    sendFinishedJobNtfy(
      {
        cardId: "ignorable-direct",
        workspace: ignorable,
        tab: ignorable,
        summary: ignorable,
        action: ignorable,
      },
      { run },
    );
    expect(captured).toHaveLength(2);
    const ignArgs = captured[1]!;
    expect(ignArgs[ignArgs.indexOf("--workspace") + 1]).toBe("FIRSTMATE");
    expect(ignArgs[ignArgs.indexOf("--tab") + 1]).toBe("Finished jobs");
    expect(ignArgs[ignArgs.indexOf("--summary") + 1]).toBe("Job finished");
    expect(ignArgs[ignArgs.indexOf("--action") + 1]).toBe("Open ✅-finished-jobs in Discord");
  });

  test("hardens against ZWSP action URL bypasses, single-dash flags, secret URLs, malformed snowflakes, and ReDoS", () => {
    // 1. Secret URLs in card.l (webhooks, secret-drop, setup, ?pass=) are skipped to dashboard fallback
    for (const secretUrl of [
      "https://discord.com/api/webhooks/123456789012345678/AbCdEfGhIjKlMnOpQrStUvWxYz0123456789",
      "https://omarchy-rig.ts.net/secret-drop/AbCdEf1234567890",
      "https://omarchy-rig.ts.net/firstmate/setup/AbCdEf1234567890",
      "https://example.com/cb?pass=MySuperSecret99",
    ]) {
      const p = formatFinishedJobNtfy({ id: "sec-url", t: "Secret URL", s: "done", l: secretUrl });
      expect(p.action).toBe("https://omarchy-rig.example-tailnet.ts.net/reports/firstmate/?item=sec-url");
    }

    // 2. Malformed non-snowflake guildId / channel IDs are rejected rather than creating broken Discord URLs
    const badSnowflake = formatFinishedJobNtfy(
      { id: "bad-sf", t: "Snowflake check", s: "done" },
      { guildId: "../evil", jobChannelId: "not-a-snowflake", finishedJobsChannelId: "bad/path" },
    );
    expect(badSnowflake.action).toBe("https://omarchy-rig.example-tailnet.ts.net/reports/firstmate/?item=bad-sf");

    // 3. Direct sendFinishedJobNtfy blocks ZWSP-prefixed credential/overlong URLs and single-dash CLI flags
    const captured: string[][] = [];
    const run = (_b: string, args: string[]) => {
      captured.push(args);
    };
    sendFinishedJobNtfy(
      { cardId: "zwsp-cred", workspace: "-w", tab: "-v", summary: "-h", action: "\u200bhttps://example.com/cb?token=secret123" },
      { run },
    );
    sendFinishedJobNtfy(
      { cardId: "zwsp-long", workspace: "FIRSTMATE", tab: "discord", summary: "-5% drawdown fix", action: `\u200bhttps://example.com/${"a".repeat(450)}` },
      { run },
    );
    sendFinishedJobNtfy(
      { cardId: "dash-action", workspace: "FIRSTMATE", tab: "discord", summary: "ok", action: "-a" },
      { run },
    );
    expect(captured).toHaveLength(3);
    const a0 = captured[0]!;
    expect(a0[a0.indexOf("--workspace") + 1]).toBe("w");
    expect(a0[a0.indexOf("--tab") + 1]).toBe("v");
    expect(a0[a0.indexOf("--summary") + 1]).toBe("h");
    expect(a0[a0.indexOf("--action") + 1]).toBe("Open ✅-finished-jobs in Discord");
    const a1 = captured[1]!;
    expect(a1[a1.indexOf("--summary") + 1]).toBe("−5% drawdown fix");
    expect(a1[a1.indexOf("--summary") + 1]!.startsWith("-")).toBe(false);
    expect(a1[a1.indexOf("--action") + 1]).toBe("Open ✅-finished-jobs in Discord");
    const a2 = captured[2]!;
    expect(a2[a2.indexOf("--action") + 1]).toBe("a");

    // 4. O(N) ReDoS regression guard on adversarial inputs (previously O(N^3) on 30k spaces)
    const t0 = performance.now();
    formatFinishedJobNtfy({ id: "redos-1", t: "-".repeat(20_000) + "x", s: "done", n: "a" + " ".repeat(30_000) + "b" });
    formatFinishedJobNtfy({ id: "redos-2", t: "t", s: "done", n: "[".repeat(20_000) + "](x" });
    formatFinishedJobNtfy({ id: "redos-3", t: "t", s: "done", n: "Verified: ".repeat(5_000) + "x.y" });
    expect(performance.now() - t0).toBeLessThan(1_000);
  });
  test("sendFinishedJobNtfy real subprocess enforces OMP_NOTIFY_TRANSPORT=ntfy, exact argv, non-zero exit, EACCES, SIGTERM & SIGKILL", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fj-ntfy-bin-"));
    try {
      const payload: FinishedJobNtfyPayload = {
        cardId: "subproc-1",
        workspace: "FIRSTMATE",
        tab: "discord",
        summary: "Subproc test\n\n- Result: All green.",
        action: "https://discord.com/channels/111111111111111111/222222222222222222/333333333333333333",
      };

      // 1. Missing binary returns false and logs cleanly
      const missingLogs: string[] = [];
      expect(sendFinishedJobNtfy(payload, { bin: join(dir, "nope"), log: (m) => missingLogs.push(m) })).toBe(false);
      expect(missingLogs.some((m) => m.includes("missing"))).toBe(true);

      // 2. Working fake omp-notify captures transport + exact per-element argv
      const outFile = join(dir, "captured.json");
      const okBin = join(dir, "omp-notify-ok");
      writeFileSync(
        okBin,
        `#!/usr/bin/env bash\n{\n  printf 'TRANSPORT=%s\\n' "$OMP_NOTIFY_TRANSPORT"\n  for arg in "$@"; do\n    printf 'ARG:%s\\n' "$arg"\n  done\n} > "${outFile}"\necho "ok"\n`,
      );
      chmodSync(okBin, 0o755);
      const okLogs: string[] = [];
      const { promise: okDone, resolve: resolveOk } = Promise.withResolvers<void>();
      expect(
        sendFinishedJobNtfy(payload, {
          bin: okBin,
          log: (m) => {
            okLogs.push(m);
            resolveOk();
          },
        }),
      ).toBe(true);
      await okDone;
      const captured = readFileSync(outFile, "utf8");
      expect(captured).toContain("TRANSPORT=ntfy\n");
      expect(captured).toContain("ARG:--kind\nARG:completion\n");
      expect(captured).toContain("ARG:--workspace\nARG:FIRSTMATE\n");
      expect(captured).toContain("ARG:--tab\nARG:discord\n");
      expect(captured).toContain("ARG:--action\nARG:https://discord.com/channels/111111111111111111/222222222222222222/333333333333333333\n");
      expect(okLogs.some((m) => m.includes("sent"))).toBe(true);

      // 3. Non-zero exit logs exit code + stderr without throwing
      const failBin = join(dir, "omp-notify-fail");
      writeFileSync(failBin, "#!/usr/bin/env bash\necho 'ntfy 502 bad gateway' >&2\nexit 2\n");
      chmodSync(failBin, 0o755);
      const failLogs: string[] = [];
      const { promise: failDone, resolve: resolveFail } = Promise.withResolvers<void>();
      expect(
        sendFinishedJobNtfy(payload, {
          bin: failBin,
          log: (m) => {
            failLogs.push(m);
            resolveFail();
          },
        }),
      ).toBe(true);
      await failDone;
      expect(failLogs).toHaveLength(1);
      expect(failLogs[0]).toContain("exit 2");
      expect(failLogs[0]).toContain("502 bad gateway");

      // 4. Non-executable file (EACCES) logs spawn error once (no double-log on error+close)
      const noExecBin = join(dir, "omp-notify-noexec");
      writeFileSync(noExecBin, "#!/usr/bin/env bash\necho nope\n");
      chmodSync(noExecBin, 0o644);
      const errLogs: string[] = [];
      const { promise: errDone, resolve: resolveErr } = Promise.withResolvers<void>();
      expect(
        sendFinishedJobNtfy(payload, {
          bin: noExecBin,
          log: (m) => {
            errLogs.push(m);
            resolveErr();
          },
        }),
      ).toBe(true);
      await errDone;
      expect(errLogs).toHaveLength(1);
      expect(errLogs[0]).toMatch(/EACCES|permission/i);

      // 5. Hanging subprocess (with grandchild) is killed at bounded timeout (SIGTERM)
      const hangBin = join(dir, "omp-notify-hang");
      writeFileSync(hangBin, "#!/usr/bin/env bash\nsleep 30 &\nwait\n");
      chmodSync(hangBin, 0o755);
      const hangLogs: string[] = [];
      const { promise: hangDone, resolve: resolveHang } = Promise.withResolvers<void>();
      const t0 = Date.now();
      expect(
        sendFinishedJobNtfy(payload, {
          bin: hangBin,
          timeoutMs: 150,
          log: (m) => {
            hangLogs.push(m);
            resolveHang();
          },
        }),
      ).toBe(true);
      await hangDone;
      expect(Date.now() - t0).toBeLessThan(3_000);
      expect(hangLogs).toHaveLength(1);
      expect(hangLogs[0]).toContain("timed out after 150ms");

      // 6. Subprocess ignoring SIGTERM is escalated to SIGKILL cleanly
      const trapBin = join(dir, "omp-notify-trap");
      writeFileSync(trapBin, "#!/usr/bin/env bash\ntrap '' TERM\nwhile true; do sleep 0.2; done\n");
      chmodSync(trapBin, 0o755);
      const trapLogs: string[] = [];
      const { promise: trapDone, resolve: resolveTrap } = Promise.withResolvers<void>();
      const t1 = Date.now();
      expect(
        sendFinishedJobNtfy(payload, {
          bin: trapBin,
          timeoutMs: 120,
          log: (m) => {
            trapLogs.push(m);
            resolveTrap();
          },
        }),
      ).toBe(true);
      await trapDone;
      expect(Date.now() - t1).toBeLessThan(3_000);
      expect(trapLogs).toHaveLength(1);
      expect(trapLogs[0]).toContain("timed out after 120ms");
      // Re-assert EACCES logged strictly once even after subsequent event-loop turns.
      expect(errLogs).toHaveLength(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  test("FinishedJobsReporter sends one ntfy per newly-done card, skips cold-start backfill and restarts", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fj-ntfy-rep-"));
    try {
    const stateFile = join(dir, "finished-jobs-reported.json");
    const ntfyCalls: FinishedJobNtfyPayload[] = [];
    const sent: string[] = [];
    const channel = {
      id: "1450000001623195648",
      send: async (p: { content: string }) => {
        sent.push(p.content);
        return {
          id: "1450000001631584256",
          url: "https://discord.com/channels/1450000000012582912/1450000001623195648/1450000001631584256",
        };
      },
    };

    const cards: FinishedJobCardLike[] = [
      { id: "hist-1", t: "Historical job", s: "done", stack: "discord", n: "Already finished before startup." },
      { id: "live-1", t: "Live job", s: "running", stack: "discord", job: "wB:p7" },
    ];

    const reporter = new FinishedJobsReporter(stateFile);
    // Cold-start backfill must NOT send Discord posts or ntfy pushes
    const seedRes = await reporter.sync({
      cards: () => cards,
      getChannel: async () => channel,
      byJob: () => "1450000000608174080",
      guildId: "1450000000012582912",
      notifyFinishedJob: (p) => {
        ntfyCalls.push(p);
      },
    });
    expect(seedRes).toEqual({ posted: 0, seeded: 1 });
    expect(sent).toHaveLength(0);
    expect(ntfyCalls).toHaveLength(0);

    // Transition live-1 -> done
    cards[1] = {
      id: "live-1",
      t: "Live job",
      s: "done",
      stack: "discord",
      job: "wB:p7",
      answers: [{ summary: "Shipped clean ntfy alerts for finished jobs." }],
    };

    const res1 = await reporter.sync({
      cards: () => cards,
      getChannel: async () => channel,
      byJob: (t) => (t === "wB:p7" ? "1450000000608174080" : undefined),
      stackInfo: () => ({ name: "discord", emoji: "💬" }),
      guildId: "1450000000012582912",
      notifyFinishedJob: (p) => {
        ntfyCalls.push(p);
      },
    });
    expect(res1).toEqual({ posted: 1, seeded: 0 });
    expect(sent).toHaveLength(1);
    expect(ntfyCalls).toHaveLength(1);
    expect(ntfyCalls[0]).toEqual({
      cardId: "live-1",
      workspace: "FIRSTMATE",
      tab: "discord",
      summary: "Live job\n\n- Stack: 💬 discord\n- Result: Shipped clean ntfy alerts for finished jobs.",
      action: "https://discord.com/channels/1450000000012582912/1450000001623195648/1450000001631584256",
    });

    // Repeated poll + simulated bot restart must NOT re-notify
    await reporter.sync({
      cards: () => cards,
      getChannel: async () => channel,
      byJob: () => "1450000000608174080",
      guildId: "1450000000012582912",
      notifyFinishedJob: (p) => {
        ntfyCalls.push(p);
      },
    });
    const restarted = new FinishedJobsReporter(stateFile);
    await restarted.sync({
      cards: () => cards,
      getChannel: async () => channel,
      byJob: () => "1450000000608174080",
      guildId: "1450000000012582912",
      notifyFinishedJob: (p) => {
        ntfyCalls.push(p);
      },
    });
    expect(ntfyCalls).toHaveLength(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("ntfy sync throw, async rejection, and timeout do NOT break ✅-finished-jobs posting, persistence, or next cards", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fj-ntfy-err-"));
    try {
    const stateFile = join(dir, "finished-jobs-reported.json");
    const reporter = new FinishedJobsReporter(stateFile);
    await reporter.sync({ cards: () => [], getChannel: async () => null, byJob: () => undefined });
    const sent: string[] = [];
    const onPosted: string[] = [];
    const logs: string[] = [];
    let callIdx = 0;
    const cards: FinishedJobCardLike[] = [
      { id: "c-sync-throw", t: "Sync throw card", s: "done", n: "Result A" },
      { id: "c-async-rej", t: "Async reject card", s: "done", n: "Result B" },
      { id: "c-hang", t: "Hang card", s: "done", n: "Result C" },
      { id: "c-ok", t: "Healthy card", s: "done", n: "Result D" },
    ];

    const notified: string[] = [];
    let rejectHang: ((err: Error) => void) | undefined;
    const { promise: lateLogDone, resolve: resolveLateLog } = Promise.withResolvers<void>();
    const res = await reporter.sync({
      cards: () => cards,
      getChannel: async () => ({
        id: "1450000001623195648",
        send: async (p) => {
          sent.push(p.content);
          return { id: `1450000000008388608${sent.length}` };
        },
      }),
      byJob: () => undefined,
      guildId: "1450000000012582912",
      ntfyTimeoutMs: 80,
      onPosted: (chId) => onPosted.push(chId),
      log: (m) => {
        logs.push(m);
        if (m.includes("late error after timeout")) resolveLateLog();
      },
      notifyFinishedJob: (p) => {
        callIdx++;
        if (callIdx === 1) throw new Error("sync ntfy boom");
        if (callIdx === 2) return Promise.reject(new Error("async ntfy outage"));
        if (callIdx === 3) {
          const { promise, reject } = Promise.withResolvers<void>();
          rejectHang = reject;
          return promise; // bounded by ntfyTimeoutMs; rejects late after timeout
        }
        notified.push(p.cardId);
      },
    });

    // Trigger a late rejection after dispatch already timed out: must be caught & logged, never unhandledRejection
    rejectHang?.(new Error("late socket reset"));
    await lateLogDone;

    expect(res).toEqual({ posted: 4, seeded: 0 });
    expect(sent).toHaveLength(4);
    expect(onPosted).toHaveLength(4);
    expect(notified).toEqual(["c-ok"]);
    for (const c of cards) {
      expect(reporter.hasReported(c.id)).toBe(true);
    }
    // Reload persisted file to prove persistence succeeded despite ntfy errors
    const reloaded = new FinishedJobsReporter(stateFile);
    for (const c of cards) {
      expect(reloaded.hasReported(c.id)).toBe(true);
    }
    expect(logs.some((m) => m.includes("sync ntfy boom"))).toBe(true);
    expect(logs.some((m) => m.includes("async ntfy outage"))).toBe(true);
    expect(logs.some((m) => m.includes("dispatch timed out"))).toBe(true);
    expect(logs.some((m) => m.includes("late error after timeout: late socket reset"))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("does not dispatch ntfy when Discord ✅-finished-jobs post fails, then notifies once when retry succeeds", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fj-ntfy-discord-fail-"));
    try {
    const stateFile = join(dir, "finished-jobs-reported.json");
    const reporter = new FinishedJobsReporter(stateFile);
    await reporter.sync({ cards: () => [], getChannel: async () => null, byJob: () => undefined });
    const cards: FinishedJobCardLike[] = [{ id: "retry-ntfy", t: "Retry test", s: "done", n: "Done after retry." }];
    const ntfyCalls: FinishedJobNtfyPayload[] = [];

    const r1 = await reporter.sync({
      cards: () => cards,
      getChannel: async () => ({
        id: "1450000001623195648",
        send: async () => {
          throw new Error("Discord 503");
        },
      }),
      byJob: () => undefined,
      guildId: "1450000000012582912",
      notifyFinishedJob: (p) => {
        ntfyCalls.push(p);
      },
    });
    expect(r1).toEqual({ posted: 0, seeded: 0 });
    expect(ntfyCalls).toHaveLength(0);
    expect(reporter.hasReported("retry-ntfy")).toBe(false);

    const r2 = await reporter.sync({
      cards: () => cards,
      getChannel: async () => ({
        id: "1450000001623195648",
        send: async () => ({ id: "1450000001635778560" }),
      }),
      byJob: () => undefined,
      guildId: "1450000000012582912",
      notifyFinishedJob: (p) => {
        ntfyCalls.push(p);
      },
    });
    expect(r2).toEqual({ posted: 1, seeded: 0 });
    expect(ntfyCalls).toHaveLength(1);
    expect(ntfyCalls[0]!.action).toBe("https://discord.com/channels/1450000000012582912/1450000001623195648/1450000001635778560");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("cleanReceiptSummary cuts everything from the metadata label to the end, whatever the lines below look like", () => {
    const cases: [string, string][] = [
      ["🧾 Receipt done (12-09 09:07, pane wB:p1): Fixed login. Evidence: ran bun test\n12 pass 0 fail. Verified: tests.", "Fixed login."],
      ["Fixed login.\nEvidence: /srv/x/run.log\nVerified: bun test ok.", "Fixed login."],
      ["Fixed login. Evidence: /srv/x/run.log\n\nVerified: bun 1.5.0 ok. All green.", "Fixed login."],
      ["Shipped the fix.\n\nEvidence: deploy value is zQ8vK3mPx7\n\nVerified: ok", "Shipped the fix."],
      ["Fixed login. Verified: bun test\n🧹 tab closed (12-09)", "Fixed login."],
      ["Fixed login. 🧹 tab closed (a, 10:22)\nzQ8vK3mPx7", "Fixed login."],
      ["Fixed login. ( 🧹 tab closed (a, 10:22)\nzQ8vK3mPx7", "Fixed login."],
      ["Evidence: high demand.\nShipped feature Y.\nVerified: ok", ""],
      ["Done.\n# Results\nAll ok", "Done. Results All ok"],
      ["Evidence: run.log\nVerified: ok", ""],
      ["Fixed login.\n- Evidence: value is zQ8vK3mPx7\n- Verified: bun test ok", "Fixed login."],
      ["Fixed login.\n**Evidence:** run.log\n**Verified:** ok", "Fixed login."],
      ["Fixed login.\n## Evidence: run.log\n## Verified: ok", "Fixed login."],
      ["Fixed login.\nEvidence: run.log\n---", "Fixed login."],
      ["Done 🧹 tab closed (x)\u2028y\nmore", "Done"],
      ["Moved the module to C++", "Moved the module to C++"],
      ["Set CORS origin to *", "Set CORS origin to *"],
      ["Done.\nCron is now 0 3 * * *\nVerified: ok", "Done. Cron is now 0 3 * * *"],
      ["Grade raised from B to B +", "Grade raised from B to B +"],
      ["Fixed login.\nEvidence:\n- deploy value zQ8vK3mPx7\n\n- run.log", "Fixed login."],
      ["Fixed login.\nVerified:\n• deploy value zQ8vK3mPx7", "Fixed login."],
      ["Fixed login. Evidence:\n1. deploy value zQ8vK3mPx7\n2. run.log", "Fixed login."],
      ["Fixed.\nEvidence: run.log\n  12 pass 0 fail", "Fixed."],
      ["Fixed login.\n1. Evidence: zQ8vK3mPx7\n2. Verified: ok", "Fixed login. 1."],
      ["Fixed login.\n• Evidence: zQ8vK3mPx7\n• Verified: ok", "Fixed login."],
      ["Done:\n- fixed login\n- fixed logout\nVerified: ok", "Done: - fixed login - fixed logout"],
      ["Done:\n1. fixed login\n2. fixed logout", "Done: 1. fixed login 2. fixed logout"],
      ["Fixed login.\nEvidence: zQ8vK3mPx7\nTests verified: ok", "Fixed login."],
      ["Fixed login.\n✅ Evidence: zQ8vK3mPx7\n✅ Verified: ok", "Fixed login. ✅"],
      ["Fixed login.\nEvidence:\n```\nzQ8vK3mPx7\n```", "Fixed login."],
      ["Fixed login.\nEvidence:\n| a | zQ8vK3mPx7 |", "Fixed login."],
      ["Fixed login.\nEvidence:\nzQ8vK3mPx7", "Fixed login."],
      ["Upgraded Bun to\n1.2. Evidence: run.log", "Upgraded Bun to 1.2."],
      ["🧾 Receipt done\n(12-09, pane wB:p1): Fixed.\nEvidence: zQ8vK3mPx7", "Fixed."],
    ];
    for (const [raw, want] of cases) expect(cleanReceiptSummary(raw)).toBe(want);
  });

  test("the push text hides what stands below a metadata label or after a mark (review 3 of ntfy-redaction-rig-merge)", () => {
    const v = "Zq7vWx9Kp2Lm4Rt8";
    const push = (n: string, t = "Card") => formatFinishedJobNtfy({ id: "r3", t, s: "done", n }).summary;
    for (const n of [
      `Turned on basic auth:\n- Evidence: run log\n- value ${v}`,
      `Login fixed. Verified: signed in with ${v}\nNew token: abc123. Verified: tests pass`,
      `Turned on basic auth: done. Verified: signed in at https://bot:x1@example.com\nadmin / ${v}`,
      `Bearer token: rotated. Verified: opened https://app.example.com/cb?token=abc123\nadmin / ${v}`,
      `Basic auth is on. Verified: login works\nPassword: Tr0ub4dor.3x\nOld one was ${v}`,
      `Basic auth is on, credentials:\n${v}`,
      `Bearer token: rotated. New credentials:\n${v}`,
      `Staging basic auth: new credentials:\n${v}\nTests pass.`,
      `Basic auth is on, use this token\n${v}`,
      `Created API token # ${v} for the bot`,
      `Set api_key # : ${v}`,
      `Sent Bearer # ${v}`,
      `See [password](https://x.io/a_(b): ${v}`,
    ]) {
      expect(push(n)).not.toContain(v);
      if (!/Evidence|Verified/.test(n)) expect(push("ok", n)).not.toContain(v);
    }
    // Only the last "Verified:" is metadata; an earlier one belongs to the result.
    expect(push("4 of 4 verified: main and staging pass. Verified: tests.")).toContain("4 of 4 verified: main and staging pass.");
    expect(push(`Fixed. Evi\u200bdence: ${v}`)).not.toContain(v);
    // The cut can take the closing quote that the quoted-value rule needs.
    expect(push('Reset done, credentials: "short7pw Verified: login works"')).not.toContain("short7pw");
    expect(push("The [report](https://x.io/files/a(1) is ready")).toContain("The report is ready");
  });

  test("a value below a credential label stays hidden after every auth sentence on the label's line", () => {
    const heads = ["See https://u:p@example.com/,Bearer ", "Basic auth is on, ", "Bearer token: rotated. ", "Staging basic auth: ", "Basic smoke test key: ok; ", "Sent Bearer abc. "];
    const labels = ["credentials", "new credentials", "credential", "auth", "TOKEN_VALUE", "cookie_header", "credentials_for_staging_environment"];
    const shown: string[] = [];
    for (const value of ["Tr0ub4dor.3x", "a8f3c91be07d4452"])
      for (const head of heads)
        for (const label of labels)
          for (const sep of [":\n", " :\n", "=\n", ":\n\n", ": ", " = "]) {
            const n = `${head}${label}${sep}${value}\nTests pass.`;
            if (formatFinishedJobNtfy({ id: "labels", t: "Card", s: "done", n }).summary.includes(value)) shown.push(n);
          }
    for (const head of heads)
      for (const open of ["**New credentials:**", "`credentials:`", "New [credentials](https://vault.example.com/x):", "credentials (pane wB:p41X):", "credentials: |"]) {
        const n = `${head}\n${open}\nTr0ub4dor.3x`.replace(/, \n|\. \n/, ". ");
        if (formatFinishedJobNtfy({ id: "labels", t: "Card", s: "done", n }).summary.includes("Tr0ub4dor.3x")) shown.push(n);
      }
    for (const n of [
      "Basic auth is on for staging. **DB_PASSWORD**:\n- Tr0ub4dor.3x",
      "Basic auth is on. **DB_PASSWORD**:\ncorrect horse Tr0ub4dor.3x staple",
      "Basic auth is on. New password (pane wB:p41X):\n- Tr0ub4dor.3x",
      "Basic auth is on. New [password](https://vault.example.com/x):\nadmin / Tr0ub4dor.3x",
      "Basic auth is on. Use this [token](https://vault.example.com/x)\nTr0ub4dor.3x",
      `Basic auth is on. New [credentials](https://vault.example.com/${"x".repeat(200)}):\nTr0ub4dor.3x`,
      "Basic auth: user:token\nTr0ub4dor.3x",
      "Basic auth: grant_type=token\nTr0ub4dor.3x",
      "Bearer auth: type=bearer\n# Tr0ub4dor.3x",
      ...['"', '" on the rig', '"). Tests pass.', '" (staging)', '"}'].flatMap((end) =>
        ["Basic auth: bot:hunterseven9", "Bearer token: hunterseven9", "Basic auth=`hunterseven9`"].map(
          (line) => `Staging credentials: "admin / Tr0ub4dor.3x\n${line}${end}`,
        ),
      ),
      "Basic auth is on. New credentials for staging:\n**DB_PASSWORD**: Tr0ub4dor.3x",
      "Basic auth is on with the new password.\n**AWS_CREDENTIALS**: Tr0ub4dor.3x",
      "Basic auth is on with the new password.\nstaging_credentials:\nTr0ub4dor.3x",
      "Basic auth is on. **DB_PASSWORD**: rotated. New value:\nTr0ub4dor.3x",
      "Basic auth is on. **DB_PASSWORD**: rotated.\nNew value: Tr0ub4dor.3x",
      "Login fixed, credentials: \"Tr0ub4dor.3x Verified: login works\"\nThe old account is removed.",
    ])
      if (formatFinishedJobNtfy({ id: "labels", t: "Card", s: "done", n }).summary.includes("Tr0ub4dor.3x")) shown.push(n);
    expect(shown).toEqual([]);
    // The word that stands in for the removed line is fixed: the end of the value does not come back.
    const { summary } = formatFinishedJobNtfy({ id: "labels", t: "Card", s: "done", n: "Basic auth password: zq7xcredential" });
    expect(summary).not.toMatch(/credential(?!\])/);
  });

  test("a redacted markdown link does not take the text after it", () => {
    const summary = (n: string) => formatFinishedJobNtfy({ id: "md-redacted", t: "Links", s: "done", n }).summary;
    expect(summary("See [doc](https://x.com/cb?token=abc) then: 1) fixed login 2) fixed logout")).toContain(
      "See doc then: 1) fixed login 2) fixed logout",
    );
    expect(summary("See [doc](https://x.com/cb?token=abc) and more")).toContain("See doc and more");
    expect(summary('See [doc](https://x.com/cb?token=abc "API docs") then')).toContain("See doc then");
    expect(summary("See [doc](https://x.com/a) then: 1) fixed login")).toContain("See doc then: 1) fixed login");
  });

  test("round-2 hardening: markdown-link paren secrets, multi-line/Unicode cleanReceiptSummary, URL/scheme bounds, redacted stderr, dedupe, and O(N) ReDoS", async () => {
    // 1. Markdown link with parentheses in URL before credential query param must never leak secret
    const mdPass = formatFinishedJobNtfy({
      id: "md-paren-1",
      t: "Fix # 1 issue",
      s: "done",
      n: "See [doc](https://example.com/foo(bar)?pass=SuperSecret99) and [sig](https://example.com/a(b)?sig=TopSecret88).",
    });
    expect(mdPass.summary).toContain("Fix 1 issue");
    expect(mdPass.summary).not.toContain("SuperSecret99");
    expect(mdPass.summary).not.toContain("TopSecret88");
    expect(mdPass.summary).not.toContain("?pass=");
    expect(mdPass.summary).not.toContain("?sig=");

    // 2. cleanReceiptSummary cuts from Evidence: to the end, handles Unicode İ before Verified:, and strips done(...)
    expect(cleanReceiptSummary("Fixed bug A.\nEvidence: see logs.\nFixed bug B.")).toBe("Fixed bug A.");
    expect(cleanReceiptSummary("Evidence: high demand.\nShipped feature Y.")).toBe("");
    expect(cleanReceiptSummary("İ done. Verified: ok")).toBe("İ done.");
    expect(cleanReceiptSummary("İ".repeat(9) + " done. Verified: ok")).toBe("İ".repeat(9) + " done.");
    expect(cleanReceiptSummary("🧾 Receipt done(12-09 09:07): shipped fix")).toBe("shipped fix");

    // 3. Credential-only card.l with empty prose does not claim "Deliverable linked in Discord"
    const credOnlyEmpty = formatFinishedJobNtfy({
      id: "cred-only-empty",
      t: "Cred only",
      s: "done",
      l: "https://example.com/cb?%74oken=SuperSecret99",
    });
    expect(credOnlyEmpty.action).toBe("https://omarchy-rig.example-tailnet.ts.net/reports/firstmate/?item=cred-only-empty");
    expect(credOnlyEmpty.summary).not.toContain("Deliverable linked in Discord");
    expect(credOnlyEmpty.summary).toContain("- Card: cred-only-empty");

    // 4. Truncated Discord URL in postUrl falls back to valid guildId/jobChannelId; non-HTTP(S) schemes rejected in sendFinishedJobNtfy
    const truncPost = formatFinishedJobNtfy(
      { id: "trunc-post", t: "Truncated postUrl", s: "done" },
      {
        postUrl: "https://discord.com/channels/111/222/333",
        guildId: "1450000000012582912",
        jobChannelId: "1450000000608174080",
      },
    );
    expect(truncPost.action).toBe("https://discord.com/channels/1450000000012582912/1450000000608174080");

    const schemeCaptured: string[] = [];
    for (const badAction of [
      "javascript:alert(1)",
      "javascript: alert(1)",
      "file:///etc/passwd",
      "data:text/html,<h1>x</h1>",
      "https://discord.com/channels/111/222/333",
    ]) {
      sendFinishedJobNtfy(
        { cardId: "scheme-check", workspace: "FIRSTMATE", tab: "discord", summary: "ok", action: badAction },
        {
          run: (_b, args) => {
            schemeCaptured.push(args[args.indexOf("--action") + 1]!);
          },
        },
      );
    }
    expect(schemeCaptured).toEqual([
      "Open ✅-finished-jobs in Discord",
      "Open ✅-finished-jobs in Discord",
      "Open ✅-finished-jobs in Discord",
      "Open ✅-finished-jobs in Discord",
      "Open ✅-finished-jobs in Discord",
    ]);
    // Legitimate prose with colon + space is still allowed as an action label
    const proseCaptured: string[] = [];
    sendFinishedJobNtfy(
      { cardId: "prose-colon", workspace: "FIRSTMATE", tab: "discord", summary: "ok", action: "Check: open Discord" },
      { run: (_b, args) => proseCaptured.push(args[args.indexOf("--action") + 1]!) },
    );
    expect(proseCaptured).toEqual(["Check: open Discord"]);

    // 5. Subprocess stderr containing credentials is redacted before hitting opts.log
    const dir = mkdtempSync(join(tmpdir(), "fj-ntfy-r2-"));
    try {
      const leakBin = join(dir, "omp-notify-leak");
      writeFileSync(
        leakBin,
        "#!/usr/bin/env bash\necho 'failed posting to https://ntfy.sh/topic?token=SubprocSecret999 bearer sk-LeakToken123456789012345' >&2\nexit 1\n",
      );
      chmodSync(leakBin, 0o755);
      const logs: string[] = [];
      const { promise: doneLog, resolve: resolveLog } = Promise.withResolvers<void>();
      sendFinishedJobNtfy(
        {
          cardId: "redact-stderr",
          workspace: "FIRSTMATE",
          tab: "discord",
          summary: "ok",
          action: "Open ✅-finished-jobs in Discord",
        },
        {
          bin: leakBin,
          log: (m) => {
            logs.push(m);
            resolveLog();
          },
        },
      );
      await doneLog;
      expect(logs.join("\n")).not.toContain("SubprocSecret999");
      expect(logs.join("\n")).not.toContain("sk-LeakToken");

      // 6. Concurrent sync(), duplicate card IDs in one snapshot, and throwing onPosted still send strictly 1 Discord post + 1 ntfy push
      const stateFile = join(dir, "finished-jobs-reported.json");
      const reporter = new FinishedJobsReporter(stateFile);
      await reporter.sync({ cards: () => [], getChannel: async () => null, byJob: () => undefined });
      let sends = 0;
      const ntfyCalls: FinishedJobNtfyPayload[] = [];
      const syncLogs: string[] = [];
      const dupCards: FinishedJobCardLike[] = [
        { id: "dup-1", t: "Dup card", s: "done", n: "Done once." },
        { id: "dup-1", t: "Dup card", s: "done", n: "Done once." },
      ];
      const sendEntered = Promise.withResolvers<void>();
      const releaseSend = Promise.withResolvers<void>();
      const syncOpts = {
        cards: () => dupCards,
        getChannel: async () => ({
          id: "1450000001623195648",
          send: async () => {
            sends++;
            sendEntered.resolve();
            await releaseSend.promise;
            return { url: "https://discord.com/channels/111/222/333", id: "1450000001639972864" };
          },
        }),
        byJob: () => undefined,
        guildId: "1450000000012582912",
        onPosted: () => {
          throw new Error("guide schedule boom");
        },
        notifyFinishedJob: (p: FinishedJobNtfyPayload) => {
          ntfyCalls.push(p);
        },
        log: (m: string) => syncLogs.push(m),
      };
      const syncA = reporter.sync(syncOpts);
      await sendEntered.promise;
      const resB = await reporter.sync(syncOpts);
      releaseSend.resolve();
      const resA = await syncA;
      expect(resA.posted + resB.posted).toBe(1);
      expect(sends).toBe(1);
      expect(ntfyCalls).toHaveLength(1);
      // Truncated sentMsg.url was rejected in favor of valid guildId + channelId + sentMsg.id
      expect(ntfyCalls[0]!.action).toBe("https://discord.com/channels/1450000000012582912/1450000001623195648/1450000001639972864");
      expect(syncLogs.some((m) => m.includes("onPosted failed"))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }

    // 7. Additional O(N) ReDoS bounds for stripDualCleanProse, stripMarkdownLinks, trimTrailingUrlPunct, redactString, and PEM rules
    const t0 = performance.now();
    formatFinishedJobNtfy({ id: "redos-r2-1", t: "t", s: "done", n: "--- ".repeat(10_000) + "." });
    formatFinishedJobNtfy({ id: "redos-r2-2", t: "t", s: "done", n: "[a](".repeat(20_000) });
    formatFinishedJobNtfy({ id: "redos-r2-3", t: "t", s: "done", n: "a".repeat(20_000) + "." + "b".repeat(20_000) });
    formatFinishedJobNtfy({ id: "redos-r2-4", t: "t", s: "done", n: "-----BEGIN ".repeat(4_000) + "PRIVATE KEY" });
    formatFinishedJobNtfy({
      id: "redos-r3-1",
      t: "t",
      s: "done",
      n: "https://discord.com/channels/123456789012345678/123456789012345678" + ")".repeat(20_000),
    });
    formatFinishedJobNtfy({ id: "redos-r3-2", t: "t", s: "done", n: "AAAAAAAAAAAAAAAA\n".repeat(4_000) });
    expect(performance.now() - t0).toBeLessThan(1_000);

    // 8. Surrogate pair straddling max URL length is rejected (never silently truncated), and 1-letter URI schemes are rejected
    const straddleUrl = `https://example.com/${"a".repeat(380)}😀/more/path`;
    expect(straddleUrl.length).toBeGreaterThan(400);
    const straddlePayload = formatFinishedJobNtfy({ id: "straddle-1", t: "Straddle", s: "done" }, { postUrl: straddleUrl });
    expect(straddlePayload.action).toBe("https://omarchy-rig.example-tailnet.ts.net/reports/firstmate/?item=straddle-1");
    const extraCaptured: string[] = [];
    for (const bad of [straddleUrl, "a://evil.com/x"]) {
      sendFinishedJobNtfy(
        { cardId: "edge-url", workspace: "FIRSTMATE", tab: "discord", summary: "ok", action: bad },
        { run: (_b, args) => extraCaptured.push(args[args.indexOf("--action") + 1]!) },
      );
    }
    expect(extraCaptured).toEqual(["Open ✅-finished-jobs in Discord", "Open ✅-finished-jobs in Discord"]);

    // 9. Custom reportsRoot is threaded into sendFinishedJobNtfy so valid local reports under a custom root are preserved
    const rootDir = mkdtempSync(join(tmpdir(), "fj-ntfy-reports-root-"));
    try {
      const reportDir = join(rootDir, "custom-report");
      mkdirSync(reportDir, { recursive: true });
      writeFileSync(join(reportDir, "index.html"), "<html>ok</html>");
      const reportUrl = "https://omarchy-rig.example-tailnet.ts.net/reports/custom-report/";
      const captured: string[] = [];
      sendFinishedJobNtfy(
        { cardId: "custom-root", workspace: "FIRSTMATE", tab: "discord", summary: "ok", action: reportUrl },
        { reportsRoot: rootDir, run: (_b, args) => captured.push(args[args.indexOf("--action") + 1]!) },
      );
      expect(captured).toEqual([reportUrl]);
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });
});

test("sendFinishedJobNtfy falls back when the action holds a credential behind a control char or an apostrophe", () => {
  const secret = ["zQ8vK3mPx7Lw", "2Nc9RtYb4HsD"].join("");
  for (const action of [
    `https://app.io/O'Brien/reset?code=${secret}`,
    `https://app.io/root\x00sk-ant-${secret}`,
    `open /root\x00sk-ant-${secret}`,
    `open sk-a\x00nt-${secret}`,
  ]) {
    let args: string[] = [];
    sendFinishedJobNtfy(
      { cardId: "c1", workspace: "FIRSTMATE", tab: "Discord", summary: `Done HOME=/root\x00sk-ant-${secret}`, action },
      { run: (_bin, a) => { args = a; } },
    );
    expect(args[args.indexOf("--action") + 1]).toBe("Open ✅-finished-jobs in Discord");
    expect(args.join(" ")).not.toContain(secret);
  }
});
