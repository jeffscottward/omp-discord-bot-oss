import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readAutogrindSkipped } from "../../src/board/autogrind.ts";
import { blockerIcon, type Blocker } from "../../src/board/mainblocker.ts";
import { cardRows, needsRows, rowLine, type FmCard } from "../../src/board/masterqueue.ts";
import { cardFutureDateGate, hasExplicitFutureUntil, isArmingCard, queueStatus } from "../../src/board/queuestatus.ts";

const NOW = Date.parse("2026-12-01T18:00:00Z");

describe("queueStatus legend", () => {
  test("maps every queued status to its exact emoji and short reason", () => {
    expect(queueStatus({ id: "a", until: "2026-12-06T20:00:00-05:00" }, undefined, NOW)).toEqual({
      icon: "📅",
      label: "Dec 6",
    });
    expect(queueStatus({ id: "a2" }, "waits until 2027-05-19", NOW)).toEqual({
      icon: "📅",
      label: "May 19, 2027",
    });
    expect(queueStatus({ id: "b", until: "2026-12-01T12:00:00Z" }, undefined, NOW)).toEqual({
      icon: "✅📅",
      label: "elapsed time gate (ready)",
    });
    expect(queueStatus({ id: "b2" }, "time gate in the card (waits for elapsed time)", NOW)).toEqual({
      icon: "📅",
      label: "time gate",
    });
    expect(queueStatus({ id: "b3" }, "time gate passed", NOW)).toEqual({
      icon: "✅📅",
      label: "elapsed time gate (ready)",
    });
    expect(queueStatus({ id: "c" }, "15m post-receipt cooldown", NOW)).toEqual({
      icon: "🧊",
      label: "cooldown",
    });
    expect(queueStatus({ id: "d" }, "waiting on a free slot (stack at capacity)", NOW)).toEqual({
      icon: "🛣️",
      label: "waiting on free slot",
    });
    for (const reason of ["edits a read-only host path in the job sandbox (~/.omp/agent/lessons; FIRSTMATE starts it)", "edits ~/.bashrc, which the job sandbox cannot write (FIRSTMATE starts it)", "edits ~/.bashrc, which the job sandbox cannot write (Chief starts it)"])
      expect([reason, queueStatus({ id: "e" }, reason, NOW)]).toEqual([reason, { icon: "🙏👷‍♂️", label: "needs Chief (read-only path)" }]);
    expect(queueStatus({ id: "f" }, "owner's own errand (personal stack)", NOW)).toEqual({
      icon: "🙏👑",
      label: "owner / manual errand",
    });
    expect(queueStatus({ id: "g" }, "needs secrets/sign-in not on the rig", NOW)).toEqual({
      icon: "🙏🔐",
      label: "needs secrets or sign-in",
    });
    expect(queueStatus({ id: "h" }, "service deploy waits for the owner's release (autostart)", NOW)).toEqual({
      icon: "🙏🚀",
      label: "needs deploy release",
    });
    expect(queueStatus({ id: "h2" }, "needs host run: service deploy (vertex-web)", NOW)).toEqual({
      icon: "🙏🚀",
      label: "needs deploy release",
    });
    expect(queueStatus({ id: "h3" }, "trading engine deploy", NOW)).toEqual({
      icon: "🙏🚀",
      label: "needs deploy release",
    });
    expect(queueStatus({ id: "i", stack: "trading" }, "trading orders/arming", NOW)).toEqual({
      icon: "🙏🛡️",
      label: "needs arming",
      arming: true,
    });
    expect(queueStatus({ id: "j" }, "KB builds (parked)", NOW)).toEqual({
      icon: "🅿️",
      label: "parked (KB build)",
    });
    expect(queueStatus({ id: "k" }, "blocked by fm-isolate-pnpm-verify-deps", NOW)).toEqual({
      icon: "⛔",
      label: "blocked by fm-isolate-pnpm-verify-deps",
    });
    expect(queueStatus({ id: "l", job: "wK:p16" }, "already has a job (wK:p16)", NOW)).toEqual({
      icon: "🔄",
      label: "reconciling job",
    });
    expect(queueStatus({ id: "l2", job: "wK:p16" }, "already running", NOW)).toEqual({
      icon: "🔄",
      label: "reconciling job",
    });
    // Card fix-queued-already-running-limbo: stale pane or cleared/absent job key falls through instead of showing running
    expect(queueStatus({ id: "l3", job: "wB:p46J" }, "already has a job (wB:p46J)", NOW, { jobStale: true })).toEqual({
      icon: "⏳",
      label: "queued",
    });
    expect(
      queueStatus(
        { id: "l4", job: "wB:p454", until: "2026-12-06T20:00:00-05:00" },
        "already has a job (wB:p454)",
        NOW,
        { jobStale: true },
      ),
    ).toEqual({
      icon: "📅",
      label: "Dec 6",
    });
    expect(queueStatus({ id: "l5", job: "" }, "already has a job (wB:p454)", NOW)).toEqual({
      icon: "⏳",
      label: "queued",
    });
    expect(queueStatus({ id: "l6" }, "already has a job (wB:p454)", NOW)).toEqual({
      icon: "⏳",
      label: "queued",
    });
  });

  test("cardRows and rowLine render queued status emoji and short reason without duplicate hourglass", () => {
    const cards: FmCard[] = [
      { id: "c-slot", t: "Slot wait", s: "planned", job: "wB:p1", cts: NOW - 60_000 },
      { id: "c-arm", t: "Vertex arm", s: "planned", stack: "trading", job: "wB:p2", cts: NOW - 60_000 },
    ];
    const skipped = new Map<string, string>([
      ["c-slot", "waiting on a free slot"],
      ["c-arm", "trading orders/arming"],
    ]);
    const rows = cardRows(cards, new Map(), NOW, "https://dash.example/", undefined, new Map(), skipped);
    const slotLine = rowLine(rows[0]!, NOW);
    const armLine = rowLine(rows[1]!, NOW);
    expect(slotLine.startsWith("🛣️ ")).toBe(true);
    expect(slotLine).toContain("🛣️ waiting on free slot");
    expect(slotLine).not.toContain("· ⏳ ");
    expect(armLine.startsWith("🙏🛡️ ")).toBe(true);
    expect(armLine).toContain("🙏🛡️ needs arming");
  });

  test("arming shield appears on Needs-you rows, open menus, and Blockers view without false-positiving on non-trading cards", () => {
    const armCard: FmCard = {
      id: "vertex-arm-now",
      t: "Arm Vertex live trading",
      s: "waiting",
      stack: "trading",
      risk: "arming",
      q: "https://discord.com/channels/1/2/3",
      action: "Tap Arm to enable live orders",
      cts: NOW - 60_000,
    };
    const normalCard: FmCard = {
      id: "normal-wait",
      t: "Pick color",
      s: "waiting",
      q: "https://discord.com/channels/1/2/4",
      action: "Choose theme",
      cts: NOW - 60_000,
    };
    const nonTradingArm: FmCard = {
      id: "master-queue-status-emojis",
      t: "Show status emojis including arming shield",
      s: "waiting",
      stack: "meta-dev",
      q: "https://discord.com/channels/1/2/5",
      action: "Review legend",
      cts: NOW - 60_000,
    };
    expect(isArmingCard(armCard)).toBe(true);
    expect(isArmingCard(normalCard)).toBe(false);
    expect(isArmingCard(nonTradingArm)).toBe(false);

    const nRows = needsRows([armCard, normalCard, nonTradingArm], NOW, "https://dash.example/");
    const armNeeds = rowLine(nRows.find((r) => r.key === "need:vertex-arm-now")!, NOW);
    const normNeeds = rowLine(nRows.find((r) => r.key === "need:normal-wait")!, NOW);
    const nonTradeNeeds = rowLine(nRows.find((r) => r.key === "need:master-queue-status-emojis")!, NOW);
    expect(armNeeds.startsWith("✍️🛡️ ")).toBe(true);
    expect(normNeeds.startsWith("✍️ ")).toBe(true);
    expect(normNeeds.startsWith("✍️🛡️")).toBe(false);
    expect(nonTradeNeeds.startsWith("✍️🛡️")).toBe(false);

    const blk: Blocker = { key: "card:vertex-arm-now", kind: "card", name: "Arm Vertex", held: 3, heldIds: ["a", "b", "c"], since: NOW - 60_000 };
    expect(blockerIcon(blk, armCard, NOW)).toBe("✍️🛡️");
    const plannedArm: FmCard = { id: "vertex-arm-record-signing", t: "Vertex arm record signing", s: "planned", stack: "trading" };
    expect(blockerIcon(blk, plannedArm, NOW)).toBe("🙏🛡️");
  });

  test("readAutogrindSkipped reads card -> reason map", () => {
    const dir = mkdtempSync(join(tmpdir(), "ag-skip-"));
    try {
      const f = join(dir, "autogrind.json");
      writeFileSync(f, JSON.stringify({ skipped: [{ card: "a", reason: "trading orders/arming" }, { card: "b", reason: "KB builds (parked)" }] }));
      const m = readAutogrindSkipped(f);
      expect(m.get("a")).toBe("trading orders/arming");
      expect(m.get("b")).toBe("KB builds (parked)");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("card master-queue-calendar-emoji: future-date / time-gate detection", () => {
  test("detects [waits until ...] tags, prose future-date holds, receipt.until, and ET skip reasons", () => {
    expect(
      queueStatus({ id: "flow", s: "partial", n: "Task 2 time-gated [waits until 2026-12-22T16:15:00-05:00]" }, undefined, NOW),
    ).toEqual({ icon: "📅", label: "Dec 22" });

    expect(
      queueStatus(
        { id: "win", s: "partial", n: "Deploy held [waits until 2026-12-09T16:00:00-05:00 (remotevps-deploy window)]" },
        undefined,
        NOW,
      ),
    ).toEqual({ icon: "📅", label: "Dec 9" });

    expect(
      queueStatus(
        {
          id: "orderflow",
          s: "backlog",
          t: "Run pre-registered filter after 2027-02-22 (>=60 streamed ES/NQ sessions)",
          n: "Time-gated empirical run waits until >=60 sessions exist after 2027-02-22",
        },
        undefined,
        NOW,
      ),
    ).toEqual({ icon: "📅", label: "Feb 22, 2027" });

    expect(
      queueStatus({ id: "odte", s: "backlog", until: "2027-05-19", n: "Time gate: not before 2027-05-19" }, "parked", NOW),
    ).toEqual({ icon: "📅", label: "May 19, 2027" });

    expect(
      queueStatus({ id: "et-reason", s: "planned" }, "waits until 2026-12-09 16:00 ET (date in card)", NOW),
    ).toEqual({ icon: "📅", label: "Dec 9" });

    expect(
      queueStatus({ id: "jan-roll", s: "planned", n: "Re-evaluate after Jan 5" }, undefined, NOW),
    ).toEqual({ icon: "📅", label: "Jan 5, 2027" });

    expect(
      queueStatus({ id: "both", s: "partial", until: "2026-12-09T16:00:00-05:00" }, "blocked by runner-bump", NOW),
    ).toEqual({ icon: "⛔📅", label: "blocked by runner-bump" });

    const fromRec = cardFutureDateGate({ id: "rec-only", s: "partial" }, NOW, {
      receiptUntil: "2026-12-15T16:00:00-05:00",
    });
    expect(fromRec?.shortDate).toBe("Dec 15");
    expect(fromRec?.chipLabel).toBe("Dec 15");
  });

  test("does not false-positive on past dates, historical ranges, option expiry, URLs, invalid dates, or meta wording", () => {
    expect(
      cardFutureDateGate({ id: "past", n: "Note 2026-11-28: completed after 2026-11-20; [waits until 2026-11-30]" }, NOW),
    ).toBeUndefined();
    expect(
      cardFutureDateGate({ id: "hist", n: "Analyzed quotes from Jan 5 to Nov 30 and fixed on Feb 10" }, NOW),
    ).toBeUndefined();
    expect(
      cardFutureDateGate({ id: "opt", n: "SPY LEAPS call expiring on 2027-01-15" }, NOW),
    ).toBeUndefined();
    expect(
      cardFutureDateGate({ id: "url", n: "See https://example.com/after/2027-05-19 for details" }, NOW),
    ).toBeUndefined();
    expect(
      cardFutureDateGate({ id: "bad", until: "2026-02-30", n: "after 2027-05-19" }, NOW),
    ).toBeUndefined();
    expect(
      cardFutureDateGate({ id: "meta", t: "Show calendar emoji on time-gated cards", n: "Add 📅 for [waits until ...] holds" }, NOW),
    ).toBeUndefined();
    expect(
      cardFutureDateGate({ id: "elapsed", until: "2026-12-01T12:00:00Z", n: "after 2027-05-19" }, NOW),
    ).toBeUndefined();
    expect(
      queueStatus({ id: "hist", s: "planned", n: "Backtest from Jan 5 to Nov 30" }, undefined, NOW),
    ).toEqual({ icon: "⏳", label: "queued" });
  });

  test("handles review edge cases: month-prefix false positives, evening ET/UTC crossover, fractional Z & p.m., newline isolation, precedence, fail-closed waits-until, same-day ET, and spring-forward DST", () => {
    // P1 #1: English words sharing month 3-letter prefixes must never match as months.
    for (const text of [
      "Rebalance after margin 5% check",
      "Hold until market 10 min warm-up",
      "Resume after marker 12 passes",
      "Proceed after decision 5 is logged",
      "Convert from decimal 10 to hex",
      "Wait until decline 15 bps",
      "SPY call expiry on 2027-01-15",
      "TLS cert valid until 2027-06-01",
      "Bot should post Dec 25 holiday greeting",
    ]) {
      expect(cardFutureDateGate({ id: "fp", n: text }, NOW)).toBeUndefined();
    }
    // "after maybe 15 sessions" in January must NOT match May 15.
    const JAN = Date.parse("2026-01-15T15:00:00Z");
    expect(cardFutureDateGate({ id: "maybe", n: "Re-run after maybe 15 sessions" }, JAN)).toBeUndefined();

    // P1 #2: Evening ET (20:00 EST on Dec 2 = 01:00 UTC on Dec 3): prose date-only & "(date in the card)" stay future until ET midnight.
    const EVENING_ET = Date.parse("2026-12-03T01:00:00Z"); // 2026-12-02 20:00 EST
    expect(cardFutureDateGate({ id: "eve-prose", n: "Time gate: not before 2026-12-03" }, EVENING_ET)?.shortDate).toBe("Dec 3");
    expect(
      queueStatus({ id: "eve-skip", s: "planned" }, "waits until 2026-12-03 (date in the card)", EVENING_ET),
    ).toEqual({ icon: "📅", label: "Dec 3" });
    // Structured card.until date-only still uses midnight UTC (matching fm_gates.py & blockers.ts).
    expect(cardFutureDateGate({ id: "eve-until", until: "2026-12-03" }, EVENING_ET)).toBeUndefined();

    // P1 #3: Fractional seconds + Z, dotted p.m., and trailing suffixes.
    const DEC2_10ET = Date.parse("2026-12-02T15:00:00Z"); // 10:00 ET
    const fracZ = cardFutureDateGate({ id: "fz", n: "waits until 2026-12-02T16:00:00.000Z" }, DEC2_10ET);
    expect(fracZ?.ms).toBe(Date.parse("2026-12-02T16:00:00Z"));
    expect(fracZ?.chipLabel).toBe("11:00 ET");

    const dottedPm = cardFutureDateGate({ id: "pm", n: "not before 2026-12-02 4:00 p.m. ET" }, DEC2_10ET);
    expect(dottedPm?.ms).toBe(Date.parse("2026-12-02T21:00:00Z"));
    expect(dottedPm?.chipLabel).toBe("16:00 ET");

    expect(cardFutureDateGate({ id: "suf1", n: "after 2026-12-10T16:00:00Zfoo" }, DEC2_10ET)).toBeUndefined();
    expect(cardFutureDateGate({ id: "suf2", n: "after 2026-12-10 16:00 ET-only" }, DEC2_10ET)).toBeUndefined();
    // Ordinary words starting with TZ prefixes (ETF, estimated, zero-drift) after a space must NOT be dropped.
    expect(cardFutureDateGate({ id: "etf", n: "not before 2026-12-10 16:00 ETF close" }, DEC2_10ET)?.shortDate).toBe("Dec 10");
    expect(cardFutureDateGate({ id: "est", n: "after 2026-12-10 16:00 estimated" }, DEC2_10ET)?.shortDate).toBe("Dec 10");
    expect(cardFutureDateGate({ id: "zero", n: "after 2026-12-10 16:00 zero-drift" }, DEC2_10ET)?.shortDate).toBe("Dec 10");
    // Sentence-ending period and prose colons still parse cleanly (including explicit UTC before colon).
    expect(cardFutureDateGate({ id: "dot", n: "Wait until 2026-12-10." }, DEC2_10ET)?.shortDate).toBe("Dec 10");
    expect(cardFutureDateGate({ id: "col1", n: "Wait until 2026-12-10: run study" }, DEC2_10ET)?.shortDate).toBe("Dec 10");
    const utcColon = cardFutureDateGate({ id: "col2", n: "not before 2026-12-02 16:00 UTC: run" }, DEC2_10ET);
    expect(utcColon?.ms).toBe(Date.parse("2026-12-02T16:00:00Z"));
    expect(utcColon?.chipLabel).toBe("11:00 ET");
    expect(queueStatus({ id: "col3", s: "planned" }, "waits until 2026-12-10: review", DEC2_10ET)).toEqual({
      icon: "📅",
      label: "Dec 10",
    });

    // P2 #4: Cross-field isolation and out-of-range time fallback to date-only.
    expect(cardFutureDateGate({ id: "cross", n: "Check status after", t: "2027-01-15 audit" }, DEC2_10ET)).toBeUndefined();
    const badTime = cardFutureDateGate({ id: "badt", n: "Hold after 2026-12-10\n25:00 elapsed" }, DEC2_10ET);
    expect(badTime?.dateOnly).toBe(true);
    expect(badTime?.shortDate).toBe("Dec 10");
    const inlineBadTime = cardFutureDateGate({ id: "badt2", n: "Hold after 2026-12-10 25:00" }, DEC2_10ET);
    expect(inlineBadTime?.dateOnly).toBe(true);
    expect(inlineBadTime?.shortDate).toBe("Dec 10");

    // P2 #6: Explicit card.until beats stale receiptUntil; unreadable waits-until skipReason shows 📅 time gate.
    expect(
      cardFutureDateGate({ id: "override", until: "2026-12-01T12:00:00Z" }, DEC2_10ET, {
        receiptUntil: "2027-01-01T00:00:00Z",
      }),
    ).toBeUndefined();
    expect(
      cardFutureDateGate({ id: "bad-override", until: "not-a-date" }, DEC2_10ET, {
        receiptUntil: "2027-01-01T00:00:00Z",
      }),
    ).toBeUndefined();
    expect(queueStatus({ id: "unreadable", s: "planned", until: "next-week" }, "waits until next week", DEC2_10ET)).toEqual({
      icon: "📅",
      label: "time gate",
    });

    // P2 #8: Same-day queued timestamp shows ET time.
    expect(queueStatus({ id: "same-day-q", s: "planned", until: "2026-12-02T16:00:00-05:00" }, undefined, DEC2_10ET)).toEqual({
      icon: "📅",
      label: "16:00 ET",
    });

    // P3 #10: Spring-forward nonexistent DST wall time (2026-03-08 02:30 ET) clamps forward, not backward.
    const PRE_DST = Date.parse("2026-03-08T06:00:00Z"); // 01:00 EST
    const dstGate = cardFutureDateGate({ id: "dst", n: "not before 2026-03-08 02:30 ET" }, PRE_DST);
    expect(dstGate?.ms).toBe(Date.parse("2026-03-08T07:30:00Z")); // 03:30 EDT, not 01:30 EST
  });

  test("hasExplicitFutureUntil matches card.until and [waits until ...] tags only; elapsed skipReason shows ✅📅", () => {
    const DEC2_10ET = Date.parse("2026-12-02T15:00:00Z");
    expect(hasExplicitFutureUntil({ until: "2026-12-10" }, DEC2_10ET)).toBe(true);
    expect(hasExplicitFutureUntil({ until: "2026-12-01" }, DEC2_10ET)).toBe(false);
    expect(hasExplicitFutureUntil({ n: "Hold [waits until 2026-12-10T16:00:00-05:00 (market-closed window)]" }, DEC2_10ET)).toBe(true);
    expect(hasExplicitFutureUntil({ n: "Notes say after 2026-12-20 without structured tag" }, DEC2_10ET)).toBe(false);
    expect(queueStatus({ id: "past-skip", s: "planned" }, "waits until 2026-12-01 (date in card)", DEC2_10ET)).toEqual({
      icon: "✅📅",
      label: "elapsed time gate (ready)",
    });
  });
});
