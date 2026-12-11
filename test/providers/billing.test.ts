import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  type BillingAccount,
  type BillingConfig,
  checkDueBillingReminders,
  daysBetweenYmd,
  formatBillingBadge,
  loadBillingConfig,
  markBillingRemindersSent,
  matchBillingAccount,
  resolveNextRenewalDate,
} from "../../src/providers/billing.ts";
import { formatUsage, formatUsageMessage, type UsageJson } from "../../src/providers/usage.ts";

const tmpDirs: string[] = [];
function makeTmpDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "billing-test-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length) {
    const d = tmpDirs.pop();
    if (d) rmSync(d, { recursive: true, force: true });
  }
});

describe("resolveNextRenewalDate", () => {
  test("monthly rollover within same month, next month, and year boundary", () => {
    const acct: BillingAccount = {
      id: "ag-1",
      provider: "antigravity-cli",
      match: ["js*7@*"],
      cycle: "monthly",
      renewalDay: 20,
      nextRenewalDate: "2026-12-20",
      verified: true,
    };
    expect(resolveNextRenewalDate(acct, "2026-12-11")).toEqual({ date: "2026-12-20", daysUntil: 9 });
    expect(resolveNextRenewalDate(acct, "2026-12-20")).toEqual({ date: "2026-12-20", daysUntil: 0 });
    expect(resolveNextRenewalDate(acct, "2026-12-21")).toEqual({ date: "2027-01-20", daysUntil: 30 });
  });

  test("clamps renewalDay 31 for Feb 28 (non-leap), Feb 29 (leap), and 30-day months", () => {
    const acct: BillingAccount = {
      id: "m-31",
      provider: "anthropic",
      match: ["a@*"],
      cycle: "monthly",
      renewalDay: 31,
      verified: true,
    };
    expect(resolveNextRenewalDate(acct, "2026-02-01")).toEqual({ date: "2026-02-28", daysUntil: 27 });
    expect(resolveNextRenewalDate(acct, "2028-02-01")).toEqual({ date: "2028-02-29", daysUntil: 28 });
    expect(resolveNextRenewalDate(acct, "2026-04-01")).toEqual({ date: "2026-04-30", daysUntil: 29 });
  });

  test("annual rollover and leap-day clamping", () => {
    const acct: BillingAccount = {
      id: "ann-1",
      provider: "anthropic",
      match: ["a@*"],
      cycle: "annual",
      nextRenewalDate: "2028-02-29",
      renewalDay: 29,
      verified: true,
    };
    expect(resolveNextRenewalDate(acct, "2028-02-20")).toEqual({ date: "2028-02-29", daysUntil: 9 });
    expect(resolveNextRenewalDate(acct, "2028-03-01")).toEqual({ date: "2029-02-28", daysUntil: 364 });
  });

  test("canceled subscription does not roll over past expiration date", () => {
    const acct: BillingAccount = {
      id: "anth-cancel",
      provider: "anthropic",
      match: ["js*7@*"],
      cycle: "monthly",
      renewalDay: 28,
      nextRenewalDate: "2026-12-28",
      status: "canceled",
      verified: true,
    };
    expect(resolveNextRenewalDate(acct, "2026-12-11")).toEqual({ date: "2026-12-28", daysUntil: 17 });
    expect(resolveNextRenewalDate(acct, "2026-12-29")).toBeNull();
  });

  test("canceled subscription without nextRenewalDate returns null instead of rolling forever", () => {
    const acct: BillingAccount = {
      id: "anth-cancel-no-date",
      provider: "anthropic",
      match: ["je*"],
      cycle: "monthly",
      renewalDay: 28,
      status: "canceled",
      verified: true,
    };
    expect(resolveNextRenewalDate(acct, "2026-12-11")).toBeNull();
  });

  test("unverified account returns null", () => {
    const acct: BillingAccount = {
      id: "unv",
      provider: "anthropic",
      match: ["je*"],
      cycle: "monthly",
      verified: false,
    };
    expect(resolveNextRenewalDate(acct, "2026-12-11")).toBeNull();
  });

  test("daysBetweenYmd is timezone/DST-safe across spring and fall transitions", () => {
    expect(daysBetweenYmd("2026-03-07", "2026-03-09")).toBe(2);
    expect(daysBetweenYmd("2026-10-31", "2026-11-02")).toBe(2);
  });
});

describe("loadBillingConfig & matching", () => {
  test("returns null when file is missing or invalid JSON", () => {
    const dir = makeTmpDir();
    expect(loadBillingConfig(path.join(dir, "missing.json"))).toBeNull();
    const bad = path.join(dir, "bad.json");
    writeFileSync(bad, "{not-json");
    expect(loadBillingConfig(bad)).toBeNull();
  });

  test("matches antigravity-cli and google-antigravity interchangeably", () => {
    const cfg: BillingConfig = {
      accounts: [{ id: "ag", provider: "antigravity-cli", match: ["js*7@*"], verified: true }],
    };
    expect(matchBillingAccount(cfg, "google-antigravity", ["js*7@*"])?.id).toBe("ag");
    expect(matchBillingAccount(cfg, "antigravity-cli", ["JS*7@*"])?.id).toBe("ag");
  });
});

describe("usageReportMessage billing badge rendering", () => {
  const sampleUsage: UsageJson = {
    generatedAt: new Date(2026, 11, 11, 14, 0, 0).getTime(),
    reports: [
      {
        provider: "anthropic",
        metadata: { email: "js*7@*", orgName: "Je*" },
        limits: [{ label: "Claude 7 Day", amount: { usedFraction: 0.1 } }],
      },
      {
        provider: "anthropic",
        metadata: { email: "je*", orgName: "je*'*" },
        limits: [{ label: "Claude 7 Day", amount: { usedFraction: 0.02 } }],
      },
    ],
    antigravityAccounts: [
      {
        label: "js*7@*",
        groups: [{ name: "Gemini Models", buckets: [{ name: "weekly", window: "weekly", remaining_fraction: 0.9 }] }],
      },
    ],
  };

  const billing: BillingConfig = {
    defaultRemindDaysBefore: [3, 1],
    accounts: [
      {
        id: "anthropic-jsward",
        provider: "anthropic",
        match: ["js*7@*"],
        plan: "Claude Ultra",
        cycle: "monthly",
        renewalDay: 28,
        nextRenewalDate: "2026-12-28",
        status: "canceled",
        verified: true,
      },
      {
        id: "anthropic-exampleorg",
        provider: "anthropic",
        match: ["je*"],
        plan: "Claude Max 20x",
        cycle: "monthly",
        verified: false,
      },
      {
        id: "antigravity-jsward",
        provider: "antigravity-cli",
        match: ["js*7@*"],
        plan: "Google AI Ultra",
        cycle: "monthly",
        renewalDay: 20,
        nextRenewalDate: "2026-12-20",
        status: "active",
        verified: true,
      },
    ],
  };

  test("renders verified renewal, canceled expiration, and unverified badges inline", () => {
    const now = new Date(2026, 11, 11, 14, 0, 0).getTime();
    const msg = formatUsageMessage(sampleUsage, now, billing);
    const anthEmbed = msg.embeds.find((e) => e.title?.includes("Claude"));
    const agEmbed = msg.embeds.find((e) => e.title?.includes("Antigravity"));
    expect(anthEmbed?.description).toContain("⏳ Expires Dec 28 (17d)");
    expect(anthEmbed?.description).toContain("🗓️ billing date unknown");
    expect(agEmbed?.description).toContain("🗓️ Renews Dec 20 (9d)");

    const plain = formatUsage(sampleUsage, now, billing);
    expect(plain).toContain("🗓️ Renews Dec 20 (9d)");
  });

  test("highlights with ⏰ when within advance-reminder window (<= 3d)", () => {
    const now3d = new Date(2026, 11, 17, 12, 0, 0).getTime();
    const badge = formatBillingBadge(billing.accounts[2]!, now3d, [3, 1]);
    expect(badge).toBe("⏰ Renews Dec 20 (3d)");
  });

  test("gracefully omits billing badges when config is absent", () => {
    const now = new Date(2026, 11, 11, 14, 0, 0).getTime();
    const msg = formatUsageMessage(sampleUsage, now, null);
    const allDesc = msg.embeds.map((e) => e.description ?? "").join("\n");
    expect(allDesc).not.toContain("Renews");
    expect(allDesc).not.toContain("billing date unknown");
  });
});

describe("advance renewal reminders and deduplication", () => {
  const cfg: BillingConfig = {
    defaultRemindDaysBefore: [3, 1],
    accounts: [
      {
        id: "ag-jsward",
        provider: "antigravity-cli",
        match: ["js*7@*"],
        label: "js*7@*",
        plan: "Google AI Ultra",
        cycle: "monthly",
        renewalDay: 20,
        nextRenewalDate: "2026-12-20",
        status: "active",
        verified: true,
      },
      {
        id: "anth-unverified",
        provider: "anthropic",
        match: ["je*"],
        label: "je*",
        plan: "Claude Max 20x",
        cycle: "monthly",
        verified: false,
      },
    ],
  };

  test("triggers at 3d and 1d, dedupes across ticks, and resets next month", () => {
    const dir = makeTmpDir();
    const stateFile = path.join(dir, "billing-reminders-sent.json");

    // 4 days before (Dec 16): no reminder
    expect(checkDueBillingReminders(cfg, stateFile, new Date(2026, 11, 16, 10, 0, 0).getTime())).toHaveLength(0);

    // 3 days before (Dec 17): fires once
    const hits3d = checkDueBillingReminders(cfg, stateFile, new Date(2026, 11, 17, 10, 0, 0).getTime());
    expect(hits3d).toHaveLength(1);
    expect(hits3d[0]?.key).toBe("ag-jsward:2026-12-20:3");
    expect(hits3d[0]?.message).toContain("Google AI Ultra");
    expect(hits3d[0]?.message).toContain("Dec 20");
    expect(hits3d[0]?.message).toContain("in 3 days");
    expect(hits3d[0]?.message).toContain("(js\\*7@\\*)");

    // Mark sent -> repeated tick on same day produces 0 hits
    markBillingRemindersSent(stateFile, hits3d.map((h) => h.key), new Date(2026, 11, 17, 10, 1, 0).getTime());
    expect(checkDueBillingReminders(cfg, stateFile, new Date(2026, 11, 17, 15, 0, 0).getTime())).toHaveLength(0);

    // 1 day before (Dec 19): fires once for the 1d window
    const hits1d = checkDueBillingReminders(cfg, stateFile, new Date(2026, 11, 19, 10, 0, 0).getTime());
    expect(hits1d).toHaveLength(1);
    expect(hits1d[0]?.key).toBe("ag-jsward:2026-12-20:1");
    expect(hits1d[0]?.message).toContain("in 1 day");
    markBillingRemindersSent(stateFile, hits1d.map((h) => h.key));
    expect(checkDueBillingReminders(cfg, stateFile, new Date(2026, 11, 19, 12, 0, 0).getTime())).toHaveLength(0);

    // Next month's cycle (3 days before Jan 20, 2027 = Jan 17, 2027): fires again with new key
    const hitsNextMonth = checkDueBillingReminders(cfg, stateFile, new Date(2027, 0, 17, 10, 0, 0).getTime());
    expect(hitsNextMonth).toHaveLength(1);
    expect(hitsNextMonth[0]?.key).toBe("ag-jsward:2027-01-20:3");
  });
});
