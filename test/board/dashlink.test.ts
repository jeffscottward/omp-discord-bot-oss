// Owner 2026-10-18: the dashboard link under each reply opens the named card, else the cards changed in the run.
import { describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  allItemIds,
  appendJobChannelLinkToContent,
  DASHBOARD_URL,
  dashboardLine,
  dashboardUrl,
  firstItemId,
  formatJobChannelLink,
  hasChannelLink,
  hasMarkdownItemLink,
  hasMarkdownReportLink,
  resolvedCardId,
  stripTokens,
} from "../../src/board/dashlink.ts";
import { setMentionCheck } from "../../src/format/mention.ts";

const START = 1792369000123;

describe("reply dashboard deep link", () => {
  test("a ⚓ item:<id> token links to that card", () => {
    expect(dashboardUrl("Done. ⚓ item:reply-dashboard-link", START)).toBe(`${DASHBOARD_URL}?item=reply-dashboard-link`);
    expect(dashboardUrl("Updated (⚓ item: `tracker-auto-clear`).", START)).toBe(`${DASHBOARD_URL}?item=tracker-auto-clear`);
  });

  test("a dashboard item link in the reply links to that card", () => {
    expect(dashboardUrl(`See <${DASHBOARD_URL}?item=voice-mode-question-style> for details.`, START)).toBe(`${DASHBOARD_URL}?item=voice-mode-question-style`);
    expect(dashboardUrl(`[card](${DASHBOARD_URL}?tab=all&item=file-2023-2025-tax-returns)`, START)).toBe(`${DASHBOARD_URL}?item=file-2023-2025-tax-returns`);
  });

  test("several cards: the first one in the text wins", () => {
    const text = `First ⚓ item:alpha-1, then ${DASHBOARD_URL}?item=beta-2 and ⚓ item:gamma-3.`;
    expect(firstItemId(text)).toBe("alpha-1");
    expect(firstItemId(`Link ${DASHBOARD_URL}?item=beta-2 before ⚓ item:alpha-1`)).toBe("beta-2");
  });

  test("no card named and no tracker changes: the plain dashboard link (?since= is ignored by the page)", () => {
    expect(dashboardUrl("All done, nothing else to report.", START, undefined, "/nonexistent.json")).toBe(DASHBOARD_URL);
    // Other report links are not card links.
    expect(dashboardUrl("Report: https://dashboard.example.ts.net/reports/leaps/?item=x", START, undefined, "/nonexistent.json")).toBe(DASHBOARD_URL);
  });

  test("no card and no run start: the plain dashboard link", () => {
    expect(dashboardUrl("notice", undefined)).toBe(DASHBOARD_URL);
  });

  test("the line keeps Discord's no-embed link form with concise Card label", () => {
    expect(dashboardLine("⚓ item:abc", START, undefined, "/nonexistent.json")).toBe(`⚓ [Card ↗](<${DASHBOARD_URL}?item=abc>)`);
    expect(dashboardLine("ok", START, undefined, "/nonexistent.json")).toBe(`⚓ [FIRSTMATE dashboard ↗](<${DASHBOARD_URL}>)`);
  });

  test("run replies pass the run start into sendText (normal, late-audio, timeout, auto-continue, cyber reset, failure)", () => {
    const src = readFileSync(new URL("../../src/main.ts", import.meta.url), "utf8");
    const onDoneIdx = src.indexOf("onDone: async (res, err, state)");
    const done = src.slice(onDoneIdx, src.indexOf("fastGate?.release();", onDoneIdx));
    // The success path has one sendText call; with late audio it gets audio=undefined and the link ends the text.
    expect(done).toContain('typeof ready === "string" && ready !== "late" ? ready : undefined, audioName(text), [], startedAt, fmRun, undefined, modelWithThinking(withCtx(res.model ?? models.defaultModel(), res.sessionFile), turnThinking), false, shadowSink);');
    expect(done).toContain("const turnThinking = askedEffort ? (useAdvisorTurn ? `${askedEffort} (advisor re-ask)` : `${askedEffort} (asked in prompt)`) : (res.thinking ?? lastThinking(res.sessionFile));");
    expect(done.match(/sendText\(/g)?.length).toBe(5);
    expect(done.match(/\[\], startedAt, fmRun/g)?.length).toBe(5);
    expect(src).toContain("dashboardLine(rawText, runStartMs, runId, ITEMS_FILE,");
    expect(src).toContain("jobStarts.record(");
    expect(src).toContain("if (!noDash && startMsg && trackedCardIds.length)");
  });
});

test("no card named: the link opens the newest card this run changed with a concise label", () => {
  const f = join(tmpdir(), `dashlink-changed-${process.pid}.json`);
  const run = "a1b2c3d4e5f6";
  writeFileSync(f, JSON.stringify({ items: [
    { id: "old", t: "Old", hist: [{ by: `run:${run}`, cts: START - 5 }] },
    { id: "first", t: "First card", hist: [{ by: `run:${run}`, cts: START + 10 }] },
    { id: "newest", t: "Newest card", hist: [{ by: `run:${run}`, cts: START + 20 }, { by: "autoclear", cts: START + 99 }] },
    { id: "other-run", t: "Other", hist: [{ by: "run:ffffff", cts: START + 50 }] },
    { id: "auto", t: "Auto", hist: [{ by: "autoclear", cts: START + 60 }] },
  ] }));
  expect(dashboardUrl("plain reply", START, run, f)).toBe(`${DASHBOARD_URL}?item=newest`);
  expect(dashboardLine("plain reply", START, run, f)).toBe(`⚓ [Card changed (1 of 2) ↗](<${DASHBOARD_URL}?item=newest>)`);
  // No valid run id: any non-autoclear write after the run start counts.
  expect(dashboardUrl("plain reply", START, "../evil", f)).toBe(`${DASHBOARD_URL}?item=other-run`);
  // One changed card: no count.
  expect(dashboardLine("plain reply", START + 15, run, f)).toBe(`⚓ [Card changed ↗](<${DASHBOARD_URL}?item=newest>)`);
  // A named card still wins.
  expect(dashboardUrl("⚓ item:abc", START, run, f)).toBe(`${DASHBOARD_URL}?item=abc`);
});

test("card deep link uses concise Card label without truncated title dump", () => {
  const f = join(tmpdir(), "dashlink-items-test.json");
  writeFileSync(f, JSON.stringify({ items: [{ id: "abc", t: "File 2023 [and] 2025 returns" }] }));
  expect(dashboardLine("⚓ item:abc", 1, undefined, f)).toBe(`⚓ [Card ↗](<${DASHBOARD_URL}?item=abc>)`);
});

test("duplicate footer is suppressed when body already contains a clickable Markdown link to the card or report", () => {
  const cardMsg = `🔁 **Auto-resumed stalled job**\n- **Card:** ⚓ [Card ↗](<${DASHBOARD_URL}?item=abc>)`;
  expect(hasMarkdownItemLink(cardMsg, "abc")).toBe(true);
  expect(dashboardLine(cardMsg, START, undefined, "/nonexistent.json")).toBe("");
  // Extra query params and bare-paren links also suppress the duplicate footer.
  const altLink = `See [Item ↗](${DASHBOARD_URL}?tab=all&item=abc)`;
  expect(hasMarkdownItemLink(altLink, "abc")).toBe(true);
  expect(dashboardLine(altLink, START, undefined, "/nonexistent.json")).toBe("");
  // Bare URL without Markdown link label still gets the clean footer.
  const bare = `See <${DASHBOARD_URL}?item=abc>`;
  expect(hasMarkdownItemLink(bare, "abc")).toBe(false);
  expect(dashboardLine(bare, START, undefined, "/nonexistent.json")).toBe(`⚓ [Card ↗](<${DASHBOARD_URL}?item=abc>)`);
  // Report link suppression.
  const repMsg = `See [Report ↗](<${DASHBOARD_URL}?tab=reports&report=gs-neocloud-2026-10%2F>) ⚓ report:gs-neocloud-2026-10/`;
  expect(hasMarkdownReportLink(repMsg, "gs-neocloud-2026-10/")).toBe(true);
  expect(dashboardLine(repMsg, START, undefined, "/nonexistent.json")).toBe("");
});
test("hint tokens are removed from visible text (whole-line and inline, preserving code)", () => {
  expect(stripTokens("Done.\n\n⚓ item:abc\n\nMore")).toBe("Done.\n\nMore");
  expect(stripTokens("x\n⚓ report:gs-neocloud-2026-10/")).toBe("x");
  expect(stripTokens("🔁 Auto-resumed stalled job: card abc (no PR). ⚓ item:abc")).toBe("🔁 Auto-resumed stalled job: card abc (no PR).");
  expect(stripTokens("Updated ⚓ item: `tracker-auto-clear`.")).toBe("Updated.");
  expect(stripTokens("🤝 Coordinator · meta-dev: overlap ⚓ item:a,b")).toBe("🤝 Coordinator · meta-dev: overlap");
  expect(stripTokens("See ⚓ item:foo. Next.")).toBe("See. Next.");
  expect(stripTokens("See ⚓ report:/reports/foo/")).toBe("See");
  expect(stripTokens("Line 1\n⚓ item:abc more")).toBe("Line 1\nmore");
  expect(stripTokens("Use `⚓ item:abc` to tag a card.")).toBe("Use `⚓ item:abc` to tag a card.");
  expect(stripTokens("Example:\n```\n⚓ item:abc\n```")).toBe("Example:\n```\n⚓ item:abc\n```");
});

test("report token deep-links into the Reports tab", () => {
  expect(dashboardLine("⚓ report:gs-neocloud-2026-10/", 1)).toContain("?tab=reports&report=gs-neocloud-2026-10%2F");
});

describe("job channel link enrichment on start messages (card job-start-channel-link-done-emoji)", () => {
  test("allItemIds returns unique ids in appearance order and resolvedCardId falls back to changedCards", () => {
    expect(allItemIds("⚓ item:first and ⚓ item:second and ⚓ item:first")).toEqual(["first", "second"]);
    expect(allItemIds(`See ${DASHBOARD_URL}?item=web-1 and ⚓ item:tok-2`)).toEqual(["web-1", "tok-2"]);
    expect(resolvedCardId("⚓ report:foo/bar", START, undefined, "/nonexistent.json")).toBeUndefined();
    expect(resolvedCardId("⚓ item:abc", START, undefined, "/nonexistent.json")).toBe("abc");
  });

  test("hasChannelLink detects channel mentions and channel URLs but ignores message links", () => {
    expect(hasChannelLink("See <#1450000001346371584>", "1450000001346371584")).toBe(true);
    expect(hasChannelLink("See https://discord.com/channels/1511/1450000001346371584", "1450000001346371584")).toBe(true);
    expect(hasChannelLink("See https://discord.com/channels/1511/1450000001346371584/999999999", "1450000001346371584")).toBe(false);
    expect(hasChannelLink("plain text", "1450000001346371584")).toBe(false);
    expect(hasChannelLink("plain text", "")).toBe(false);
  });

  test("formatJobChannelLink uses channelMention when confirmed and falls back to Discord URL when unconfirmed", () => {
    setMentionCheck((id) => id === "1450000001346371584");
    try {
      expect(formatJobChannelLink("1450000001346371584", "1450000000008388608")).toBe("💬 <#1450000001346371584>");
      expect(formatJobChannelLink("1450000001350565888", "1450000000008388608")).toBe(
        "💬 [Job channel ↗](<https://discord.com/channels/1450000000008388608/1450000001350565888>)",
      );
      expect(formatJobChannelLink("1450000001350565888")).toBe("");
      expect(formatJobChannelLink("")).toBe("");
    } finally {
      setMentionCheck(null);
    }
  });

  test("dashboardLine appends clickable job channel link next to Card link and avoids duplicates", () => {
    setMentionCheck(null);
    expect(
      dashboardLine("Started job ⚓ item:abc", START, undefined, "/nonexistent.json", {
        jobChannelId: "1450000001346371584",
        guildId: "1450000000008388608",
      }),
    ).toBe(`⚓ [Card ↗](<${DASHBOARD_URL}?item=abc>) · 💬 <#1450000001346371584>`);
    // Already has channel mention in body -> do not duplicate.
    expect(
      dashboardLine("Started job in <#1450000001346371584> ⚓ item:abc", START, undefined, "/nonexistent.json", {
        jobChannelId: "1450000001346371584",
        guildId: "1450000000008388608",
      }),
    ).toBe(`⚓ [Card ↗](<${DASHBOARD_URL}?item=abc>)`);
    // Body already has Markdown card link -> still emit standalone job channel link.
    expect(
      dashboardLine(`Started [Card ↗](<${DASHBOARD_URL}?item=abc>)`, START, undefined, "/nonexistent.json", {
        jobChannelId: "1450000001346371584",
        guildId: "1450000000008388608",
      }),
    ).toBe("⚓ 💬 <#1450000001346371584>");
  });

  test("appendJobChannelLinkToContent enriches existing tail idempotently and respects spacers and limits", () => {
    setMentionCheck(null);
    const withAnchor = "Started **UX fix** (`ux-1`).\n\n- 🧠 claude-opus-5-5\n- ⚓ [Card ↗](<https://x/reports/firstmate/?item=ux-1>)";
    const enriched = appendJobChannelLinkToContent(withAnchor, "1450000001346371584", "1450000000008388608");
    expect(enriched).toBe(
      "Started **UX fix** (`ux-1`).\n\n- 🧠 claude-opus-5-5\n- ⚓ [Card ↗](<https://x/reports/firstmate/?item=ux-1>) · 💬 <#1450000001346371584>",
    );
    // Idempotent second call returns null.
    expect(appendJobChannelLinkToContent(enriched!, "1450000001346371584", "1450000000008388608")).toBeNull();
    // Tail without anchor line (e.g. model-only) appends a new anchor bullet.
    const modelOnly = "Started [Card ↗](<https://x/?item=ux-1>)\n\n- 🧠 claude-opus-5-5\n\u200b";
    expect(appendJobChannelLinkToContent(modelOnly, "1450000001346371584", "1450000000008388608")).toBe(
      "Started [Card ↗](<https://x/?item=ux-1>)\n\n- 🧠 claude-opus-5-5\n- ⚓ 💬 <#1450000001346371584>\n\u200b",
    );
    // Plain message without tail appends a blank line + anchor bullet.
    expect(appendJobChannelLinkToContent("Started job", "1450000001346371584")).toBe("Started job\n\n- ⚓ 💬 <#1450000001346371584>");
    // Empty body produces standalone bullet; over-limit returns null.
    expect(appendJobChannelLinkToContent("", "1450000001346371584")).toBe("- ⚓ 💬 <#1450000001346371584>");
    expect(appendJobChannelLinkToContent("a".repeat(1995), "1450000001346371584", undefined, 2000)).toBeNull();
  });
});
