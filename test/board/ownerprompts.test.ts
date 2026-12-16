import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CONTROL_COMMAND_RE,
  formatLastPromptsLine,
  isControlCommand,
  MAX_TEXT_CHARS,
  OwnerPromptsStore,
  promptJumpUrl,
  promptRowEmoji,
  promptRowLabel,
  promptsPageUrl,
  sanitizePromptContent,
  shouldRecordOwnerPrompt,
  type OwnerPromptEntry,
  type OwnerPromptsExport,
} from "../../src/board/ownerprompts.ts";
import { ageless, MasterQueueBoard } from "../../src/board/masterqueue.ts";
import type { BoardChannel } from "../../src/board/needsyou.ts";
import { LAST_ROUTED_PREFIX, ROUTED_ROW_PREFIX, type Entry as FmEntry } from "../../src/channels/fmclean.ts";
import { seedSecretValuesForTests } from "../../src/security/secrets.ts";

seedSecretValuesForTests(["TEST_SUPER_SECRET_VALUE_999999"]);

// Built at runtime so the public-mirror secret scan (scripts/oss_scrub.py
// broker-account-id / anthropic-key) does not flag these redaction fixtures.
const FAKE_BROKER_ACCT = "U" + "12345678";
const FAKE_ANTHROPIC_KEY = "sk-ant" + "-api03-abcdefghijklmnopqrstuvwxyz123456";

const OWNER = "owner-1";
const DASH = "https://omarchy-rig.example-tailnet.ts.net/reports/firstmate/";
const BASE_AT = Date.parse("2026-12-15T22:00:00Z"); // 17:00 America/New_York

function mkTmpDir(): string {
  return mkdtempSync(join(tmpdir(), "ownerprompts-test-"));
}

describe("shouldRecordOwnerPrompt & isControlCommand", () => {
  test("accepts genuine owner prompts across text, attachments, and verified relays", () => {
    expect(shouldRecordOwnerPrompt({ authorId: OWNER, ownerId: OWNER, text: "fix the dashboard" })).toBe(true);
    expect(shouldRecordOwnerPrompt({ authorId: OWNER, ownerId: OWNER, text: "", attachmentCount: 1 })).toBe(true);
    expect(shouldRecordOwnerPrompt({ authorId: OWNER, ownerId: OWNER, isBot: true, relayedOwner: true, text: "from master queue" })).toBe(true);
    expect(shouldRecordOwnerPrompt({ authorId: OWNER, ownerId: OWNER, restored: true, live: true, text: "live routed copy" })).toBe(true);
  });

  test("rejects bots, webhooks, system messages, non-owners, auto-decider, shadow nudges, restores, menus, and control commands", () => {
    expect(shouldRecordOwnerPrompt({ authorId: "other-user", ownerId: OWNER, text: "hello" })).toBe(false);
    expect(shouldRecordOwnerPrompt({ authorId: OWNER, ownerId: OWNER, isBot: true, text: "bot reply" })).toBe(false);
    expect(shouldRecordOwnerPrompt({ authorId: OWNER, ownerId: OWNER, isWebhook: true, text: "webhook" })).toBe(false);
    expect(shouldRecordOwnerPrompt({ authorId: OWNER, ownerId: OWNER, isSystem: true, text: "pinned" })).toBe(false);
    expect(shouldRecordOwnerPrompt({ authorId: OWNER, ownerId: OWNER, auto: true, text: "auto-decided answer" })).toBe(false);
    expect(shouldRecordOwnerPrompt({ authorId: OWNER, ownerId: OWNER, shadowNudge: true, text: "shadow nudge" })).toBe(false);
    expect(shouldRecordOwnerPrompt({ authorId: OWNER, ownerId: OWNER, advisorReask: true, text: "advisor reask" })).toBe(false);
    expect(shouldRecordOwnerPrompt({ authorId: OWNER, ownerId: OWNER, restored: true, live: false, text: "restored after restart" })).toBe(false);
    expect(shouldRecordOwnerPrompt({ authorId: OWNER, ownerId: OWNER, menuIds: ["m1"], text: "menu answer" })).toBe(false);
    expect(shouldRecordOwnerPrompt({ authorId: OWNER, ownerId: OWNER, closedMenuPick: true, text: "1" })).toBe(false);
    expect(shouldRecordOwnerPrompt({ authorId: OWNER, ownerId: OWNER, text: "   ", attachmentCount: 0 })).toBe(false);

    for (const cmd of ["!queue", "/queue", "!stacks", "!status", "!new", "!deny abcd2345", "  !STATUS  "]) {
      expect(isControlCommand(cmd)).toBe(true);
      expect(shouldRecordOwnerPrompt({ authorId: OWNER, ownerId: OWNER, text: cmd })).toBe(false);
    }
    expect(CONTROL_COMMAND_RE.test("!new feature please")).toBe(false);
    expect(shouldRecordOwnerPrompt({ authorId: OWNER, ownerId: OWNER, text: "!new feature please" })).toBe(true);
  });
});

describe("sanitizePromptContent (privacy & redaction)", () => {
  test("forces private on auth-drops, trading stack, financial text, and secret hits (evaluated before redaction)", () => {
    const auth = sanitizePromptContent("my login code is 123456 for jsward", ["screenshot.png"], {
      origin: "auth-drops",
      at: BASE_AT,
    });
    expect(auth.private).toBe(true);
    expect(auth.title).toBe("Auth drops · 17:00");
    expect(auth.text).toBe("(redacted: auth-drops)");
    expect(auth.attachments).toEqual([]);
    expect(auth.attachmentCount).toBe(1);
    expect(auth.needsSummary).toBe(false);

    // IBKR account ID must trigger privateText BEFORE redact replaces it.
    const ibkr = sanitizePromptContent(`Check balance on ${FAKE_BROKER_ACCT} right now`, [], {
      origin: "firstmate",
      at: BASE_AT,
    });
    expect(ibkr.private).toBe(true);
    expect(ibkr.text).not.toContain(FAKE_BROKER_ACCT);
    expect(ibkr.needsSummary).toBe(false);

    // API secret token & known secret value force private.
    const secret = sanitizePromptContent(`use key ${FAKE_ANTHROPIC_KEY}`, [], {
      origin: "firstmate",
      at: BASE_AT,
    });
    expect(secret.private).toBe(true);
    expect(secret.text).not.toContain("sk-ant-");
    expect(secret.needsSummary).toBe(false);

    const knownSec = sanitizePromptContent("paste TEST_SUPER_SECRET_VALUE_999999 here", [], {
      origin: "firstmate",
      at: BASE_AT,
    });
    expect(knownSec.private).toBe(true);
    expect(knownSec.text).not.toContain("TEST_SUPER_SECRET_VALUE_999999");

    // noSummarize skips Haiku even for long non-private prompts.
    const localOnly = sanitizePromptContent("summarize this long local-only prompt without calling Claude Haiku", [], {
      origin: "channel",
      noSummarize: true,
      at: BASE_AT,
    });
    expect(localOnly.private).toBe(false);
    expect(localOnly.needsSummary).toBe(false);

    // Trading stack forces private even without explicit dollar figures.
    const trading = sanitizePromptContent("close it now", [], {
      origin: "stack",
      stack: "trading",
      at: BASE_AT,
    });
    expect(trading.private).toBe(true);
    expect(trading.title).toBe("Trading · 17:00");
    expect(trading.needsSummary).toBe(false);

    // Sensitive filename triggers privateText.
    const privFile = sanitizePromptContent("look at this", [`IBKR_${FAKE_BROKER_ACCT}_$50000.pdf`], {
      origin: "firstmate",
      at: BASE_AT,
    });
    expect(privFile.private).toBe(true);
    expect(privFile.attachments).toEqual([]);
    expect(privFile.attachmentCount).toBe(1);
  });

  test("handles attachment-only prompts, caps long text, and skips Haiku for compact prompts", () => {
    const single = sanitizePromptContent("", ["board-shot.png"], { origin: "firstmate", at: BASE_AT });
    expect(single.private).toBe(false);
    expect(single.title).toBe("Attachment: board-shot.png");
    expect(single.text).toBe("(attachment: board-shot.png)");
    expect(single.needsSummary).toBe(false);

    const multi = sanitizePromptContent("", ["a.png", "b.png"], { origin: "firstmate", at: BASE_AT });
    expect(multi.title).toBe("2 attachments");
    expect(multi.needsSummary).toBe(false);

    const compact = sanitizePromptContent("fix the dashboard", [], { origin: "firstmate", at: BASE_AT });
    expect(compact.needsSummary).toBe(false);

    const longText = "x".repeat(MAX_TEXT_CHARS + 500);
    const capped = sanitizePromptContent(longText, [], { origin: "firstmate", at: BASE_AT });
    expect(capped.text.length).toBeLessThanOrEqual(MAX_TEXT_CHARS);
    expect(capped.text.endsWith("… [truncated]")).toBe(true);
    expect(capped.needsSummary).toBe(true);
  });
});

describe("OwnerPromptsStore deduplication, destinations, and rendering", () => {
  test("records prompts from FIRSTMATE, forwarded, stack, job, voice, and shortcut without duplicates", () => {
    const store = new OwnerPromptsStore({ exportDebounceMs: 0 });

    // 1. Forwarded from 📋-master-queue -> FIRSTMATE -> routed to meta-dev stack -> matched to job -> rerouted
    const fwd = store.record({
      id: "mq-msg-1",
      aliases: ["mq-msg-1", "fm-moved-1"],
      at: BASE_AT + 1000,
      origin: "forwarded",
      sourceChannelId: "ch-mq",
      sourceChannelName: "#📋-master-queue",
      sourceUrl: "https://discord.com/channels/1/fm/fm-moved-1",
      sourceDeleted: true,
      movedMessageId: "fm-moved-1",
      movedUrl: "https://discord.com/channels/1/fm/fm-moved-1",
      text: "Always record every owner prompt in Master Queue last-5 list",
      destChannelId: "ch-fm",
      destChannelName: "#👷-firstmate",
      destUrl: "https://discord.com/channels/1/fm/fm-moved-1",
    });
    expect(fwd.created).toBe(true);
    expect(fwd.needsSummary).toBe(true);
    expect(store.size).toBe(1);

    // Re-recording via moved FIRSTMATE ID must deduplicate (0 extra rows).
    const dup = store.record({
      id: "fm-moved-1",
      at: BASE_AT + 1200,
      origin: "firstmate",
      sourceChannelId: "ch-fm",
      sourceUrl: "https://discord.com/channels/1/fm/fm-moved-1",
      text: "Always record every owner prompt in Master Queue last-5 list",
    });
    expect(dup.created).toBe(false);
    expect(store.size).toBe(1);
    expect(dup.entry.id).toBe("mq-msg-1");
    expect(dup.entry.origin).toBe("forwarded");

    // Enrich destination when routed to stack -> matched job -> rerouted to another stack.
    expect(
      store.updateDestination("fm-moved-1", {
        aliases: ["stack-copy-1"],
        stack: "meta-dev",
        stackEmoji: "🛠️",
        destChannelId: "th-meta",
        destChannelName: "#meta-dev stack",
        destUrl: "https://discord.com/channels/1/th-meta/stack-copy-1",
        cardId: "mq-all-owner-prompts-log",
      }),
    ).toBe(true);
    expect(store.get("stack-copy-1")?.cardId).toBe("mq-all-owner-prompts-log");

    // Reroute clears stale cardId when cardId: null is passed.
    expect(
      store.updateDestination("mq-msg-1", {
        aliases: ["stack-copy-2"],
        stack: "ops",
        stackEmoji: "🧰",
        destChannelId: "th-ops",
        destChannelName: "#ops stack",
        destUrl: "https://discord.com/channels/1/th-ops/stack-copy-2",
        cardId: null,
      }),
    ).toBe(true);
    const updated = store.get("stack-copy-2")!;
    expect(updated.stack).toBe("ops");
    expect(updated.cardId).toBeUndefined();
    expect(promptJumpUrl(updated)).toBe("https://discord.com/channels/1/th-ops/stack-copy-2");

    // 2. Direct stack thread prompt
    store.record({
      id: "st-msg-2",
      at: BASE_AT + 2000,
      origin: "stack",
      sourceChannelId: "th-meta",
      sourceChannelName: "#meta-dev",
      sourceUrl: "https://discord.com/channels/1/th-meta/st-msg-2",
      text: "Add unit tests for prompt dedup",
      stack: "meta-dev",
      stackEmoji: "🛠️",
      destChannelId: "th-meta",
      destUrl: "https://discord.com/channels/1/th-meta/st-msg-2",
    });

    // 3. Direct job channel prompt
    store.record({
      id: "job-msg-3",
      at: BASE_AT + 3000,
      origin: "job",
      sourceChannelId: "ch-job-3",
      sourceChannelName: "#⚙️-job-3",
      sourceUrl: "https://discord.com/channels/1/ch-job-3/job-msg-3",
      text: "Check mobile width",
      destChannelId: "ch-job-3",
      destUrl: "https://discord.com/channels/1/ch-job-3/job-msg-3",
      cardId: "dash-v2-p4-linear-extras",
    });

    // 4. Voice call prompt
    store.record({
      id: "vc-msg-4",
      at: BASE_AT + 4000,
      origin: "voice-call",
      sourceChannelId: "ch-fm",
      sourceUrl: "https://discord.com/channels/1/ch-fm/vc-msg-4",
      text: "Deploy after CI turns green",
      voice: true,
    });

    // 5. Shortcut prompt
    store.record({
      id: "sc-msg-5",
      at: BASE_AT + 5000,
      origin: "shortcut",
      sourceChannelId: "ch-fm",
      sourceUrl: "https://discord.com/channels/1/ch-fm/sc-msg-5",
      text: "Check rig disk usage",
    });

    // 6. Newer FIRSTMATE prompt pushes #1 out of last-5 (still kept in full log!)
    store.record({
      id: "fm-msg-6",
      at: BASE_AT + 6000,
      origin: "firstmate",
      sourceChannelId: "ch-fm",
      sourceUrl: "https://discord.com/channels/1/ch-fm/fm-msg-6",
      text: "Run full verify suite",
    });

    expect(store.size).toBe(6);

    const rendered = store.lastPromptsLine(DASH);
    const lines = rendered.split("\n");
    expect(lines[0]).toBe(`${LAST_ROUTED_PREFIX} → [all prompts ↗](<${DASH}prompts.html>)`);
    expect(lines.length).toBe(6); // header + 5 most recent
    expect(lines[1]).toBe(`${ROUTED_ROW_PREFIX}📋 [Run full verify suite](<https://discord.com/channels/1/ch-fm/fm-msg-6>)`);
    expect(lines[2]).toBe(`${ROUTED_ROW_PREFIX}📱 [Check rig disk usage](<https://discord.com/channels/1/ch-fm/sc-msg-5>)`);
    expect(lines[3]).toBe(`${ROUTED_ROW_PREFIX}🎙️ [Deploy after CI turns green](<https://discord.com/channels/1/ch-fm/vc-msg-4>)`);
    expect(lines[4]).toBe(`${ROUTED_ROW_PREFIX}🧵 [Check mobile width](<https://discord.com/channels/1/ch-job-3/job-msg-3>)`);
    expect(lines[5]).toContain("🛠️");
    expect(lines[5]).toContain("st-msg-2");
    expect(rendered).not.toContain("stack-copy-2"); // 6th oldest stays in full log, not top 5
  });

  test("retroactively neutralizes a FIRSTMATE prompt routed to trading and ignores late setSummary", () => {
    const store = new OwnerPromptsStore();
    store.record({
      id: "m-trade",
      at: BASE_AT,
      origin: "firstmate",
      sourceChannelId: "ch-fm",
      sourceUrl: "https://discord.com/channels/1/ch-fm/m-trade",
      text: "check the afternoon setup",
    });
    expect(store.get("m-trade")?.private).toBeUndefined();

    store.updateDestination("m-trade", {
      stack: "trading",
      stackEmoji: "📈",
      destChannelId: "th-trade",
      destUrl: "https://discord.com/channels/1/th-trade/copy-t",
    });
    const entry = store.get("m-trade")!;
    expect(entry.private).toBe(true);
    expect(entry.title).toBe("Trading · 17:00");
    expect(entry.text).toBe("(redacted: private trading or account content)");
    expect(entry.summary).toBeUndefined();

    // Late Haiku summary must be ignored on private entries.
    expect(store.setSummary("m-trade", "Check afternoon setup")).toBe(false);
    expect(store.get("m-trade")?.summary).toBeUndefined();
    expect(promptRowLabel(entry)).toBe("Trading · 17:00");

    // forcePrivate on DestinationPatch neutralizes even under a non-trading stack (e.g. job.trading = true).
    store.record({
      id: "m-job-trade",
      at: BASE_AT,
      origin: "firstmate",
      sourceChannelId: "ch-fm",
      sourceUrl: "https://discord.com/channels/1/ch-fm/m-job-trade",
      text: "check that job before 4pm",
    });
    store.updateDestination("m-job-trade", {
      stack: "ops",
      destChannelId: "ch-job",
      destUrl: "https://discord.com/channels/1/ch-job/copy-1",
      cardId: "trading-card-1",
      forcePrivate: true,
    });
    const jobTrade = store.get("m-job-trade")!;
    expect(jobTrade.private).toBe(true);
    expect(jobTrade.text).toBe("(redacted: private trading or account content)");
    expect(store.setSummary("m-job-trade", "Check job")).toBe(false);
  });

  test("mergeJoined preserves aliases/privacy/voice, clears stale summary, and rejects tombstoned-child or stale-text setSummary", () => {
    const store = new OwnerPromptsStore();
    store.record({
      id: "p1",
      at: BASE_AT,
      origin: "firstmate",
      sourceChannelId: "ch-fm",
      sourceUrl: "https://discord.com/channels/1/ch-fm/p1",
      text: "First part of a long multi-message prompt",
    });
    expect(store.setSummary("p1", "First part summary", "First part of a long multi-message prompt")).toBe(true);

    store.record({
      id: "p2",
      aliases: ["p2", "p2-orig"],
      at: BASE_AT + 1000,
      origin: "firstmate",
      sourceChannelId: "ch-fm",
      sourceUrl: "https://discord.com/channels/1/ch-fm/p2",
      text: "Second part of a long multi-message prompt",
      voice: true,
    });
    expect(store.size).toBe(2);

    const res = store.mergeJoined("p1", ["p2"], "First part of a long multi-message prompt\nSecond part of a long multi-message prompt");
    expect(res).toEqual({
      merged: true,
      id: "p1",
      needsSummary: true,
      text: "First part of a long multi-message prompt\nSecond part of a long multi-message prompt",
    });
    expect(store.size).toBe(1);
    expect(store.get("p2")?.id).toBe("p1");
    expect(store.get("p2-orig")?.id).toBe("p1");
    expect(store.get("p1")?.voice).toBe(true);
    expect(store.get("p1")?.summary).toBeUndefined(); // stale summary cleared on merge

    // Late Haiku summary for tombstoned child p2 MUST NOT clobber merged parent p1.
    expect(store.setSummary("p2", "Partial child summary")).toBe(false);
    // Late Haiku summary for pre-merge p1 text MUST NOT overwrite merged p1.
    expect(store.setSummary("p1", "Old half summary", "First part of a long multi-message prompt")).toBe(false);
    // Matching primary ID + merged text succeeds.
    expect(store.setSummary("p1", "Full merged summary", "First part of a long multi-message prompt\nSecond part of a long multi-message prompt")).toBe(true);
    expect(store.get("p1")?.summary).toBe("Full merged summary");

    // Merging a private child makes the merged entry private.
    store.record({
      id: "p3-priv",
      at: BASE_AT + 2000,
      origin: "firstmate",
      sourceChannelId: "ch-fm",
      sourceUrl: "https://discord.com/channels/1/ch-fm/p3",
      text: "close it",
      forcePrivate: true,
    });
    const privRes = store.mergeJoined("p1", ["p3-priv"], "First part\nclose it");
    expect(privRes.merged && privRes.needsSummary).toBe(false);
    expect(store.get("p1")?.private).toBe(true);
    expect(store.get("p1")?.summary).toBeUndefined();
  });

  test("noSummarize entries never accept setSummary", () => {
    const store = new OwnerPromptsStore();
    const rec = store.record({
      id: "loc-1",
      at: BASE_AT,
      origin: "channel",
      sourceChannelId: "ch-local",
      sourceUrl: "https://discord.com/channels/1/ch-local/loc-1",
      text: "Run a long local-only analysis that must never reach Claude Haiku",
      noSummarize: true,
    });
    expect(rec.needsSummary).toBe(false);
    expect(store.setSummary("loc-1", "Should be rejected")).toBe(false);
    expect(store.get("loc-1")?.summary).toBeUndefined();
  });

  test("normalizes promptsPageUrl, validates promptJumpUrl strictly, and formats origin emojis cleanly", () => {
    expect(promptsPageUrl("https://host/reports/firstmate/")).toBe("https://host/reports/firstmate/prompts.html");
    expect(promptsPageUrl("https://host/reports/firstmate")).toBe("https://host/reports/firstmate/prompts.html");
    expect(promptsPageUrl("")).toBe("");
    expect(formatLastPromptsLine([], { dash: DASH })).toBe("");
    expect(promptRowEmoji({ origin: "auth-drops" })).toBe("🔐");
    expect(promptRowEmoji({ origin: "dm" })).toBe("✉️");
    expect(promptRowEmoji({ origin: "firstmate", stack: "meta-dev" }, () => "🛠️")).toBe("🛠️");

    // Invalid destUrl falls back to valid movedUrl; all-invalid returns "".
    expect(
      promptJumpUrl({
        destUrl: "javascript:alert(1)",
        movedUrl: "https://discord.com/channels/1/2/3",
        sourceUrl: "https://evil.example/x",
      }),
    ).toBe("https://discord.com/channels/1/2/3");
    expect(
      promptJumpUrl({
        destUrl: "javascript:alert(1)",
        movedUrl: "data:text/html,hi",
        sourceUrl: "http://not-discord.example/1",
      }),
    ).toBe("");
  });
});

describe("OwnerPromptsStore persistence, torn-line replay, compaction, and seeding", () => {
  test("persists JSONL (0600) + atomic prompts.json (0644), skips torn lines, and compacts", () => {
    const dir = mkTmpDir();
    try {
      const ledgerFile = join(dir, "owner-prompts.jsonl");
      const exportFile = join(dir, "prompts.json");

      const store1 = new OwnerPromptsStore({
        ledgerFile,
        exportFile,
        maxEntries: 15,
        compactThreshold: 115,
        exportDebounceMs: 0,
      });

      for (let i = 1; i <= 5; i++) {
        store1.record({
          id: `msg-${i}`,
          at: BASE_AT + i * 1000,
          origin: "firstmate",
          sourceChannelId: "ch-fm",
          sourceUrl: `https://discord.com/channels/1/ch-fm/msg-${i}`,
          text: `Prompt number ${i} with enough words to summarize`,
        });
        store1.setSummary(`msg-${i}`, `Summary ${i}`);
      }
      store1.flush();

      expect(existsSync(ledgerFile)).toBe(true);
      expect(existsSync(exportFile)).toBe(true);
      expect(statSync(ledgerFile).mode & 0o777).toBe(0o600);
      expect(statSync(exportFile).mode & 0o777).toBe(0o644);

      const exported = JSON.parse(readFileSync(exportFile, "utf8")) as OwnerPromptsExport;
      expect(exported.v).toBe(1);
      expect(exported.total).toBe(5);
      expect(exported.prompts[0]?.id).toBe("msg-5");
      expect(exported.prompts[0]?.summary).toBe("Summary 5");

      // Simulate a torn line at EOF in the JSONL ledger.
      writeFileSync(ledgerFile, `${readFileSync(ledgerFile, "utf8")}{"v":1,"id":"broken`, { mode: 0o600 });

      const store2 = new OwnerPromptsStore({ ledgerFile, exportFile, exportDebounceMs: 0 });
      expect(store2.size).toBe(5);
      expect(store2.get("msg-5")?.summary).toBe("Summary 5");

      // Test fallback load from prompts.json when ledger is absent.
      const store3 = new OwnerPromptsStore({ exportFile, exportDebounceMs: 0 });
      expect(store3.size).toBe(5);
      expect(store3.recent(1)[0]?.id).toBe("msg-5");

      // Test compaction when JSONL exceeds compactThreshold.
      const bloated = Array.from({ length: 130 }, (_, idx) =>
        JSON.stringify({
          v: 1,
          id: `c-${idx % 12}`,
          aliases: [`c-${idx % 12}`],
          at: BASE_AT + idx * 100,
          origin: "firstmate",
          sourceChannelId: "ch-fm",
          sourceUrl: `https://discord.com/channels/1/ch-fm/c-${idx % 12}`,
          text: `update ${idx}`,
          title: `update ${idx}`,
        } satisfies OwnerPromptEntry),
      ).join("\n");
      const ledger2 = join(dir, "compact.jsonl");
      writeFileSync(ledger2, `${bloated}\n`, { mode: 0o600 });
      chmodSync(ledger2, 0o600);
      const store4 = new OwnerPromptsStore({ ledgerFile: ledger2, maxEntries: 10, compactThreshold: 110 });
      expect(store4.size).toBe(10);
      const compactedLines = readFileSync(ledger2, "utf8").trim().split("\n");
      expect(compactedLines.length).toBe(10);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("seedFromFmCleaner imports deleted historical rows through privacy/redaction and is no-op when non-empty", () => {
    const store = new OwnerPromptsStore();
    const fmEntries: FmEntry[] = [
      {
        v: 1,
        id: "old-1",
        kind: "owner-routed",
        state: "deleted",
        channelId: "ch-fm",
        at: BASE_AT - 5000,
        stack: "meta-dev",
        title: "Fix master queue rows",
        summary: "Fix master queue rows",
        copyId: "copy-old-1",
        copyUrl: "https://discord.com/channels/1/th-meta/copy-old-1",
      },
      {
        v: 1,
        id: "old-priv",
        kind: "owner-routed",
        state: "deleted",
        channelId: "ch-fm",
        at: BASE_AT - 4000,
        stack: "trading",
        title: `buy $50000 calls on ${FAKE_BROKER_ACCT}`,
        copyId: "copy-priv",
        copyUrl: "https://discord.com/channels/1/th-trade/copy-priv",
      },
      {
        v: 1,
        id: "old-priv-sum",
        kind: "owner-local",
        state: "deleted",
        channelId: "ch-fm",
        at: BASE_AT - 3500,
        title: "check status",
        summary: `${FAKE_BROKER_ACCT} balance check`,
      },
      {
        v: 1,
        id: "sys-1",
        kind: "system-note",
        state: "deleted",
        channelId: "ch-fm",
        at: BASE_AT - 3000,
        title: "should be ignored",
      },
    ];
    const seeded = store.seedFromFmCleaner(fmEntries, (ch, id) => `https://discord.com/channels/1/${ch}/${id}`);
    expect(seeded).toBe(3);
    expect(store.get("copy-old-1")?.id).toBe("old-1");
    expect(store.get("old-priv")?.private).toBe(true);
    expect(store.get("old-priv")?.text).not.toContain(FAKE_BROKER_ACCT);
    expect(store.get("old-priv-sum")?.private).toBe(true);
    expect(store.get("old-priv-sum")?.summary).toBeUndefined();
    expect(store.get("sys-1")).toBeUndefined();

    // Second call is a no-op because store is non-empty.
    expect(store.seedFromFmCleaner(fmEntries, (ch, id) => `https://discord.com/channels/1/${ch}/${id}`)).toBe(0);
  });
});

describe("MasterQueueBoard refreshes immediately when owner prompts change", () => {
  test("editing-in-place triggers when a new owner prompt arrives without unrelated job changes", async () => {
    const dir = mkTmpDir();
    try {
      const itemsFile = join(dir, "items.json");
      writeFileSync(itemsFile, JSON.stringify({ items: [{ id: "c1", t: "Active task", s: "running", job: "tab-1" }] }));
      const prompts = new OwnerPromptsStore();
      prompts.record({
        id: "m1",
        at: BASE_AT,
        origin: "firstmate",
        sourceChannelId: "ch-fm",
        sourceUrl: "https://discord.com/channels/1/ch-fm/m1",
        text: "First prompt",
      });

      const edits: string[] = [];
      const posted: { id: string; content: string; author: { id: string }; delete: () => Promise<void>; edit: (p: { content: string }) => Promise<unknown> }[] = [];
      let nextId = 100;
      const ch: BoardChannel = {
        send: async (p) => {
          const msg = {
            id: String(++nextId),
            content: p.content,
            author: { id: "bot-1" },
            delete: async () => {},
            edit: async (ep: { content: string }) => {
              msg.content = ep.content;
              edits.push(ep.content);
              return msg;
            },
          };
          posted.push(msg);
          return msg;
        },
        messages: {
          fetch: async () => new Map(posted.slice().reverse().map((m) => [m.id, m])),
        },
      };

      const board = new MasterQueueBoard({
        getChannel: async () => ch,
        botId: () => "bot-1",
        jobs: () => [],
        mayBeBelow: () => false,
        summary: () => prompts.lastPromptsLine(DASH),
        itemsFile,
        receiptsDir: join(dir, "receipts"),
        stateFile: join(dir, "mq.json"),
        dash: DASH,
        log: () => {},
        now: () => BASE_AT + 10_000,
      });

      await board.refresh(false);
      expect(posted.length).toBeGreaterThan(0);
      expect(posted.map((m) => m.content).join("\n")).toContain("First prompt");
      expect(posted.map((m) => m.content).join("\n")).toContain("all prompts ↗");
      const editsBefore = edits.length;

      // New prompt arrives — refresh(false) must edit the board immediately!
      prompts.record({
        id: "m2",
        at: BASE_AT + 5_000,
        origin: "forwarded",
        sourceChannelId: "ch-mq",
        sourceUrl: "https://discord.com/channels/1/ch-fm/m2",
        text: "Second prompt from master queue",
      });
      await board.refresh(false);
      expect(edits.length).toBeGreaterThan(editsBefore);
      expect(posted.map((m) => m.content).join("\n")).toContain("Second prompt");

      // ageless() must not mask prompt rows that happen to contain " · 5m".
      const b1 = `━━\n📋 **Master queue**\n${LAST_ROUTED_PREFIX}\n${ROUTED_ROW_PREFIX}📋 [fix · 5m](<https://discord.com/channels/1/2/3>)`;
      const b2 = `━━\n📋 **Master queue**\n${LAST_ROUTED_PREFIX}\n${ROUTED_ROW_PREFIX}📋 [fix · 6m](<https://discord.com/channels/1/2/3>)`;
      expect(ageless(b1)).not.toBe(ageless(b2));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
