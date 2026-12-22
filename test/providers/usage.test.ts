import { describe, expect, test } from "bun:test";
import { formatUsage } from "../../src/providers/usage";

const now = 1_792_000_000_000;
const sample = {
  generatedAt: now,
  reports: [
    {
      provider: "anthropic",
      fetchedAt: now - 1000,
      metadata: { email: "js*7@*", orgName: "Je*" },
      limits: [
        { label: "Claude 5 Hour", status: "ok", window: { resetsAt: now + 3_600_000 }, amount: { usedFraction: 0.27 } },
        { label: "Claude 7 Day", status: "ok", window: { resetsAt: now + 7_200_000 }, amount: { usedFraction: 0.95 } },
      ],
    },
    { provider: "openai-codex", fetchedAt: now - 4 * 86_400_000, metadata: { email: "rc*", planType: "pro" }, resetCredits: { availableCount: 2 }, limits: [{ label: "7 days", status: "ok", amount: { usedFraction: 0 } }] },
    { provider: "openai-codex", fetchedAt: now, metadata: { email: "js*b*", planType: "pro" }, limits: [] },
  ],
  capacity: { "openai-codex": [{ window: "7d", meter: "chat", accounts: 2, remainingAccounts: 2 }], anthropic: [{ window: "5h", accounts: 1, remainingAccounts: 0.73 }] },
  accountsWithoutUsage: [],
  disabledCredentials: [{}],
};

describe("formatUsage", () => {
  const t = formatUsage(sample, now);
  test("groups accounts by provider with counts", () => {
    expect(t).toContain("### 🟠 Anthropic (Claude)\n-# 1 account");
    expect(t).toContain("### ⚪ OpenAI Codex\n-# 2 accounts");
  });
  test("bars, percent, colour dot and relative reset time", () => {
    expect(t).toContain(`🟢 `+"`▰▰▰▰▰▰▰▱▱▱`"+` **73% left** Claude\n\u2003↳ 5 Hour · resets <t:${(now + 3_600_000) / 1000}:R>`);
    expect(t).toContain(`🔴 `+"`▰▱▱▱▱▱▱▱▱▱`"+` **5% left** Claude\n\u2003↳ 7 Day · resets <t:${(now + 7_200_000) / 1000}:R>`);
    expect(t).toContain(`🟢 `+"`▰▰▰▰▰▰▰▰▰▰`"+` **100% left** Codex`);
  });
  test("plan, saved resets and stale data age", () => {
    expect(t).toContain("👤 rc\\* · plan pro · ✦ 2 saved resets · data 4d old");
  });
  test("capacity only for multi-account providers; disabled credentials warned", () => {
    expect(t).toContain("📦 7d (chat): 2.00 of 2 accounts left");
    expect(t).not.toContain("📦 5h");
    expect(t).toContain("⚠️ 1 credential(s) are disabled in OMP");
  });
  test("empty report", () => {
    expect(formatUsage({ reports: [] }, now)).toContain("No usage reports");
  });
  test("stays under Discord's 2000-character limit", () => {
    const many = { reports: Array.from({ length: 80 }, (_, k) => ({ provider: "anthropic", metadata: { email: `a${k}` }, limits: [{ label: "Claude 5 Hour", amount: { usedFraction: 0.5 } }] })) };
    expect(formatUsage(many, now).length).toBeLessThanOrEqual(2000);
  });
});

import { splitLabel } from "../../src/providers/usage.ts";
test("splitLabel: window-only label falls back to the provider name", () => {
  expect(splitLabel("30 days", "Codex")).toEqual({ name: "Codex", window: "30 days" });
  expect(splitLabel("Claude 7 Day (Fable)", "Claude")).toEqual({ name: "Claude (Fable)", window: "7 Day" });
});

describe("signed-in providers without usage data", () => {
  test("lists Antigravity once with its account count; providers with reports are not repeated", () => {
    const t = formatUsage({ ...sample, signedIn: [{ provider: "anthropic" }, { provider: "antigravity-cli" }, { provider: "openai-codex" }] }, now);
    expect(t).toContain("\n\n### Signed in, no usage data\n🔵 Google Antigravity · 1 account · quota not reported by OMP");
    expect(t.match(/Anthropic/g)?.length).toBe(1);
  });
  test("signed-in only: no 'No usage reports' line", () => {
    const t = formatUsage({ generatedAt: now, signedIn: [{ provider: "antigravity-cli" }, { provider: "antigravity-cli" }] }, now);
    expect(t).toContain("Google Antigravity · 2 accounts");
    expect(t).not.toContain("No usage reports");
  });
});

test("long report: shortened, but the signed-in section stays and total fits Discord", () => {
  const many = Array.from({ length: 40 }, () => sample.reports[0]!);
  const t = formatUsage({ ...sample, reports: many, signedIn: [{ provider: "antigravity-cli" }] }, now);
  expect(t).toContain("… (shortened)");
  expect(t.endsWith("🔵 Google Antigravity · 1 account · quota not reported by OMP")).toBe(true);
  expect(t.length).toBeLessThanOrEqual(1990);
});

/** Discord Markdown check per line: escapes removed, then backticks pair up and no lone `*`/`_`/`~`/`|` is left. */
function balancedLines(text: string): string[] {
  return text.split("\n").filter((line) => {
    const s = line.replace(/\\./g, "").replace(/`[^`]*`/g, "").replace(/\*\*[^*]+\*\*/g, "");
    return /[`*_~|]/.test(s);
  });
}

describe("Markdown stays intact (card usage-markdown-broken)", () => {
  // The live report of 2026-11-26: 3 Claude + 4 Codex accounts + 2 Antigravity accounts ran past 1990 chars,
  // the old cut landed inside a bar ("🔴 `") and the open ` swallowed the Antigravity section; the redacted
  // names "js*7@*" / "rc*'*" opened italics.
  const codex = (email: string) => ({ provider: "openai-codex", fetchedAt: now, metadata: { email, orgName: "pr*", planType: "free" }, limits: [{ label: "30 days", status: "ok", window: { resetsAt: now + 86_400_000 }, amount: { usedFraction: 1 } }] });
  const claude = (email: string, orgName: string) => ({
    provider: "anthropic",
    fetchedAt: now,
    metadata: { email, orgName },
    limits: [
      { label: "Claude 7 Day", status: "ok", window: { resetsAt: now + 3_600_000 }, amount: { usedFraction: 0.75 } },
      { label: "Claude 7 Day (Fable)", status: "ok", window: { resetsAt: now + 3_600_000 }, amount: { usedFraction: 1 } },
    ],
  });
  const bucket = (window: string, f: number) => ({ window, remaining_fraction: f, reset_time: new Date(now + 9_000_000).toISOString() });
  const groups = [
    { name: "Gemini Models", buckets: [bucket("weekly", 0.96), bucket("5h", 0.93)] },
    { name: "Claude and GPT Models", buckets: [bucket("weekly", 0), { window: "5h", disabled: true, description: "You have hit your weekly limit, the 5-hour limit does not currently apply. Your weekly limit will fully refresh in 5 days, 23 hours." }] },
  ];
  const live = {
    generatedAt: now,
    reports: [claude("js*7@*", "Je*"), claude("rc*", "rc*'*"), claude("je*", "je*'*"), codex("js*7@*"), codex("js*xa*"), codex("js*b*"), codex("js*c*"), codex("js*d*"), codex("js*e*")],
    capacity: { anthropic: [{ window: "7d", accounts: 3, remainingAccounts: 1.15 }, { window: "7d", meter: "fable", accounts: 3, remainingAccounts: 0.87 }] },
    antigravityAccounts: [{ label: "js*7@*", groups }, { label: "rc*r@*", groups }],
  };
  const t = formatUsage(live, now);

  test("the long live report is shortened at a line boundary and fits Discord", () => {
    expect(t.length).toBeLessThanOrEqual(2000);
    expect(t).toContain("\n… (shortened)\n");
    expect(t).not.toMatch(/`\n/);
    expect(t).toContain("**CLAUDE AND GPT MODELS**");
  });
  test("every line is balanced Markdown", () => {
    expect(balancedLines(t)).toEqual([]);
  });
  test("redacted names are escaped, not italics", () => {
    expect(t).toContain("👤 js\\*7@\\* · Je\\*");
    expect(t).toContain("👤 rc\\*r@\\*");
  });
  test("a shortened report never ends on an empty account or section header", () => {
    const before = t.split("\n… (shortened)")[0]!.split("\n").at(-1)!;
    expect(before).toMatch(/^(\u2003↳ |🟢|🟡|🔴|📦)/u);
  });
});

import { cutLines, md } from "../../src/providers/usage.ts";
test("cutLines keeps whole lines; md escapes Discord Markdown", () => {
  expect(cutLines("a\nbb\nccc", 100)).toBe("a\nbb\nccc");
  expect(cutLines("a\nbb\n🔴 `▰▰▰`", 8, "…")).toBe("a\nbb\n…");
  expect(md("a*b_c~d`e|f\\g")).toBe("a\\*b\\_c\\~d\\`e\\|f\\\\g");
  // Review of card usage-markdown-broken: data newlines never start a header/quote line; escaped group headers are dropped at a cut.
  expect(md("line one\n# Big header\n> quote")).toBe("line one # Big header > quote");
  expect(cutLines("x\n**A\\*B**\nyyyyyyyyyyyy", 12, "…")).toBe("x\n…");
  expect(cutLines("y".repeat(3000), 2000, "…")).toBe(`${"y".repeat(1998)}\n…`);
});

import { agGroups } from "../../src/providers/usage.ts";
describe("Antigravity quota groups from the antigravity CLI (card usage-antigravity-quota-groups)", () => {
  // 130 h 1 m 30 s ahead: the CLI shows "Refreshes in 130h 1m" (whole minutes, rounded down).
  const reset = new Date(now + (130 * 60 + 1) * 60_000 + 30_000).toISOString();
  // Shape of `agy -p /usage --output-format json` (CLI 1.5.14, 2026-11-22).
  const cli = {
    status: "SUCCESS",
    command: {
      name: "usage",
      data: {
        groups: [
          {
            name: "Gemini Models",
            buckets: [
              { id: "gemini-weekly", name: "Weekly Limit Remaining", window: "weekly", remaining_fraction: 0, reset_time: reset },
              {
                id: "gemini-5h",
                name: "Five Hour Limit Remaining",
                description: "You have hit your weekly limit, the 5-hour limit does not currently apply. Your weekly limit will fully refresh in 5 days.",
                window: "5h",
                disabled: true,
                remaining_fraction: 0.1265,
              },
            ],
          },
          {
            name: "Claude and GPT models",
            buckets: [
              { id: "3p-weekly", name: "Weekly Limit Remaining", window: "weekly", remaining_fraction: 0.98996, reset_time: reset },
              { id: "3p-5h", window: "5h", remaining_fraction: 0.9870261, reset_time: new Date(now + (4 * 60 + 39) * 60_000).toISOString() },
            ],
          },
        ],
      },
    },
  };
  const groups = agGroups(cli)!;
  test("agGroups reads command.data.groups; other shapes give undefined", () => {
    expect(groups.map((g) => g.name)).toEqual(["Gemini Models", "Claude and GPT models"]);
    expect(groups[0]!.buckets![1]).toMatchObject({ name: "Five Hour Limit Remaining", window: "5h", remaining_fraction: 0.1265, reset_time: undefined, disabled: true });
    expect(agGroups({ command: { data: { groups: [{ name: "X", buckets: [{ disabled: true }, { remaining_fraction: "?" }] }] } } })).toEqual([
      { name: "X", buckets: [{ name: undefined, description: undefined, window: undefined, remaining_fraction: undefined, reset_time: undefined, disabled: true }] },
    ]);
    expect(agGroups({ status: "SUCCESS", response: "text" })).toBeUndefined();
    expect(agGroups(null)).toBeUndefined();
  });
  const t = formatUsage({ ...sample, signedIn: [{ provider: "anthropic" }, { provider: "antigravity-cli" }], antigravity: groups }, now);
  const sec = (n: number) => Math.floor(n / 1000);
  test("same numbers as the CLI Models & Quota screen: remaining % left, two decimals, Refreshes in, Disabled reason", () => {
    expect(t).toContain("### 🔵 Google Antigravity\n-# Models & Quota from the antigravity CLI · each model group has its own quota\n**GEMINI MODELS**");
    expect(t).toContain(`🔴 \`▱▱▱▱▱▱▱▱▱▱\` **0.00% left** Weekly Limit\n\u2003↳ Refreshes in 130h 1m · <t:${sec(Date.parse(reset))}:f>`);
    expect(t).toContain("⏸️ Five Hour Limit\n\u2003↳ Disabled: You have hit your weekly limit, the 5-hour limit does not currently apply. Your weekly limit will fully refresh in 5 days.\n**CLAUDE AND GPT MODELS**");
    expect(t).toContain(`🟢 \`▰▰▰▰▰▰▰▰▰▰\` **99.00% left** Weekly Limit`);
    expect(t).toContain(`**98.70% left** Five Hour Limit\n\u2003↳ Refreshes in 4h 39m`);
  });
  test("a signed-in Antigravity account is not listed again as 'no usage data'", () => {
    expect(t).not.toContain("quota not reported by OMP");
    expect(t).not.toContain("Signed in, no usage data");
  });
  test("CLI failed: the old 'quota not reported' line stays", () => {
    const t2 = formatUsage({ ...sample, signedIn: [{ provider: "antigravity-cli" }] }, now);
    expect(t2).toContain("🔵 Google Antigravity · 1 account · quota not reported by OMP");
    expect(t2).not.toContain("each model group");
  });
  test("long report: the Antigravity section is kept and the total fits Discord", () => {
    const many = Array.from({ length: 40 }, () => sample.reports[0]!);
    const t3 = formatUsage({ ...sample, reports: many, antigravity: groups }, now);
    expect(t3).toContain("… (shortened)");
    expect(t3).toContain("**98.70% left** Five Hour Limit");
    expect(t3.length).toBeLessThanOrEqual(1990);
  });
  test("only Antigravity data: no 'No usage reports' line", () => {
    expect(formatUsage({ generatedAt: now, antigravity: groups }, now)).not.toContain("No usage reports");
  });
});
import { redactEmail } from "../../src/providers/usage.ts";
describe("multiple Antigravity accounts (card discord-usage-both-antigravity)", () => {
  const reset = new Date(now + (130 * 60 + 1) * 60_000).toISOString();
  const acct1 = {
    label: "js*7@*",
    groups: [
      {
        name: "Gemini Models",
        buckets: [
          { name: "Weekly Limit Remaining", window: "weekly", remaining_fraction: 0.8462, reset_time: reset },
          { name: "Five Hour Limit Remaining", window: "5h", remaining_fraction: 0.4051, reset_time: reset },
        ],
      },
    ],
  };
  const acct2 = {
    label: "rc*r@*",
    groups: [
      {
        name: "Gemini Models",
        buckets: [
          { name: "Weekly Limit Remaining", window: "weekly", remaining_fraction: 0.7488, reset_time: reset },
          { name: "Five Hour Limit Remaining", window: "5h", remaining_fraction: 0.6907, reset_time: reset },
        ],
      },
    ],
  };

  test("renders both Antigravity accounts with count, labels, and distinct quotas", () => {
    const t = formatUsage(
      {
        ...sample,
        signedIn: [{ provider: "anthropic" }, { provider: "antigravity-cli" }, { provider: "antigravity-cli" }],
        antigravityAccounts: [acct1, acct2],
      },
      now,
    );
    expect(t).toContain("### 🔵 Google Antigravity\n-# 2 accounts · Models & Quota from the antigravity CLI");
    expect(t).toContain("👤 js\\*7@\\*");
    expect(t).toContain("**84.62% left** Weekly Limit");
    expect(t).toContain("👤 rc\\*r@\\*");
    expect(t).toContain("**74.88% left** Weekly Limit");
    expect(t).not.toContain("quota not reported by OMP");
    expect(t.length).toBeLessThanOrEqual(1990);
  });

  test("redactEmail shortens emails without exposing full addresses", () => {
    expect(redactEmail("alice.smith@example.com")).toBe("al*h@*");
    expect(redactEmail("ab@example.com")).toBe("ab*@*");
    expect(redactEmail("no-at-sign")).toBe("no*");
  });
});

import { clipUsageMessage, formatUsageMessage, MAX_USAGE_EMBED_CHARS, providerColor } from "../../src/providers/usage.ts";

function embedTotalChars(embeds: { title?: string; description?: string }[]): number {
  return embeds.reduce((acc, e) => acc + (e.title?.length ?? 0) + (e.description?.length ?? 0), 0);
}

describe("formatUsageMessage per-provider embeds (card usage-report-shortened-codex)", () => {
  const claude = (email: string, orgName: string, f1: number, f2: number) => ({
    provider: "anthropic",
    fetchedAt: now,
    metadata: { email, orgName },
    limits: [
      { label: "Claude 7 Day", status: "ok", window: { resetsAt: now + 3_600_000 }, amount: { usedFraction: f1 } },
      { label: "Claude 7 Day (Fable)", status: "ok", window: { resetsAt: now + 3_600_000 }, amount: { usedFraction: f2 } },
    ],
  });
  const codex = (email: string) => ({
    provider: "openai-codex",
    fetchedAt: now,
    metadata: { email, orgName: "pr*", planType: "free" },
    limits: [{ label: "30 days", status: "ok", window: { resetsAt: now + 86_400_000 }, amount: { usedFraction: 1 } }],
  });
  const bucket = (window: string, f: number) => ({ window, remaining_fraction: f, reset_time: new Date(now + 9_000_000).toISOString() });
  const groups = [
    { name: "Gemini Models", buckets: [bucket("weekly", 0.96), bucket("5h", 0.93)] },
    { name: "Claude and GPT Models", buckets: [bucket("weekly", 0), { window: "5h", disabled: true, description: "You have hit your weekly limit, the 5-hour limit does not currently apply. Your weekly limit will fully refresh in 5 days, 23 hours." }] },
  ];
  const live4Codex = {
    generatedAt: now,
    reports: [
      claude("js*7@*", "Je*", 0.14, 0.18),
      claude("rc*", "rc*'*", 0.75, 1),
      claude("je*", "je*'*", 1, 1),
      codex("js*7@*"),
      codex("js*xa*"),
      codex("js*b*"),
      codex("rc*"),
    ],
    capacity: {
      anthropic: [
        { window: "7d", accounts: 3, remainingAccounts: 1.11 },
        { window: "7d", meter: "fable", accounts: 3, remainingAccounts: 0.82 },
      ],
      "openai-codex": [{ window: "30d", meter: "chat", accounts: 4, remainingAccounts: 0 }],
    },
    antigravityAccounts: [
      { label: "js*7@*", groups },
      { label: "rc*r@*", groups },
    ],
  };

  test("live shape (3 Claude + 4 Codex + 2 Antigravity) shows every account with zero shortening", () => {
    const msg = formatUsageMessage(live4Codex, now);
    expect(msg.content).toBe(`📊 **AI usage** · <t:${Math.floor(now / 1000)}:T>`);
    expect(msg.embeds.map((e) => e.title)).toEqual([
      "🟠 Anthropic (Claude)",
      "⚪ OpenAI Codex",
      "🔵 Google Antigravity",
    ]);
    expect(msg.embeds.map((e) => e.color)).toEqual([0xe67e22, 0x95a5a6, 0x3498db]);
    const codexDesc = msg.embeds[1]!.description!;
    expect(codexDesc).toContain("-# 4 accounts");
    expect(codexDesc).toContain("👤 js\\*7@\\* · pr\\* · plan free");
    expect(codexDesc).toContain("👤 js\\*xa\\* · pr\\* · plan free");
    expect(codexDesc).toContain("👤 js\\*b\\* · pr\\* · plan free");
    expect(codexDesc).toContain("👤 rc\\* · pr\\* · plan free");
    expect(codexDesc).toContain("📦 30d (chat): 0.00 of 4 accounts left");
    const agDesc = msg.embeds[2]!.description!;
    expect(agDesc).toContain("👤 js\\*7@\\*");
    expect(agDesc).toContain("👤 rc\\*r@\\*");
    expect(agDesc).toContain("**CLAUDE AND GPT MODELS**");
    const allText = [msg.content, ...msg.embeds.flatMap((e) => [e.title ?? "", e.description ?? ""])].join("\n");
    expect(allText).not.toContain("… (shortened)");
    expect(balancedLines(allText)).toEqual([]);
    expect(msg.content.length).toBeLessThanOrEqual(2000);
    expect(msg.embeds.length).toBeLessThanOrEqual(10);
    expect(embedTotalChars(msg.embeds)).toBeLessThanOrEqual(MAX_USAGE_EMBED_CHARS);
  });

  test("empty report and warning counts stay in message content", () => {
    const empty = formatUsageMessage({ generatedAt: now, reports: [] }, now);
    expect(empty.embeds).toEqual([]);
    expect(empty.content).toContain("No usage reports");

    const warned = formatUsageMessage({ ...sample, accountsWithoutUsage: [{}], disabledCredentials: [{}, {}] }, now);
    expect(warned.content).toContain("⚠️ 1 account(s) returned no usage data");
    expect(warned.content).toContain("⚠️ 2 credential(s) are disabled in OMP");

    const disabledOnly = formatUsageMessage({ ...sample, accountsWithoutUsage: [], disabledCredentials: [{}] }, now);
    expect(disabledOnly.content).toContain("\n\n⚠️ 1 credential(s) are disabled in OMP");
  });

  test("single-account Antigravity fallback and signed-in without usage data get their own embeds", () => {
    const msg = formatUsageMessage(
      {
        generatedAt: now,
        reports: [claude("js*7@*", "Je*", 0.2, 0.3)],
        antigravity: groups,
        signedIn: [{ provider: "anthropic" }, { provider: "antigravity-cli" }, { provider: "openrouter" }],
      },
      now,
    );
    expect(msg.embeds.map((e) => e.title)).toEqual([
      "🟠 Anthropic (Claude)",
      "🔵 Google Antigravity",
      "Signed in, no usage data",
    ]);
    expect(msg.embeds[2]!.description).toContain("🟣 OpenRouter · 1 account · quota not reported by OMP");
  });

  test("providerColor matches providerDot across known and fallback providers", () => {
    expect(providerColor("anthropic")).toBe(0xe67e22);
    expect(providerColor("openai-codex")).toBe(0x95a5a6);
    expect(providerColor("custom-codex")).toBe(0x95a5a6);
    expect(providerColor("google-gemini-cli")).toBe(0x3498db);
    expect(providerColor("gemini-other")).toBe(0x3498db);
    expect(providerColor("openrouter")).toBe(0x9b59b6);
    expect(providerColor("venice")).toBe(0xa0522d);
    expect(providerColor("unknown-provider")).toBe(0x2c2f33);
  });

  test("clipUsageMessage drops empty/whitespace embeds before folding >10 embeds into Other providers", () => {
    const embeds = [
      ...Array.from({ length: 12 }, (_, k) => ({ title: `Provider ${k}`, description: `line ${k}`, color: 0x3498db })),
      { title: "   ", description: "  " },
    ];
    const clipped = clipUsageMessage({ content: "📊 **AI usage**", embeds });
    expect(clipped.embeds.length).toBe(10);
    expect(clipped.embeds[9]!.title).toBe("Other providers");
    expect(clipped.embeds[9]!.description).toContain("**Provider 9**\nline 9");
    expect(clipped.embeds[9]!.description).toContain("**Provider 11**\nline 11");
    expect(balancedLines(clipped.embeds[9]!.description!)).toEqual([]);

    // 9 populated + 2 empty must not fold into "Other providers"
    const notFolded = clipUsageMessage({
      content: "ok",
      embeds: [...Array.from({ length: 9 }, (_, k) => ({ title: `P${k}`, description: "d" })), { title: "" }, { description: "   " }],
    });
    expect(notFolded.embeds.length).toBe(9);
    expect(notFolded.embeds.at(-1)!.title).toBe("P8");
  });

  test("clipUsageMessage enforces 4096 per-embed description cap and 5900 total water-filling without breaking Markdown", () => {
    const barLine = "🔴 `▱▱▱▱▱▱▱▱▱▱` **0% left** Codex";
    const huge = Array.from({ length: 200 }, () => barLine).join("\n");
    const clipped = clipUsageMessage({
      content: "📊 **AI usage**",
      embeds: [
        { title: "🟠 Anthropic", description: huge, color: 0xe67e22 },
        { title: "⚪ OpenAI Codex", description: huge, color: 0x95a5a6 },
        { title: "Signed in, no usage data", description: "🟣 OpenRouter · 1 account · quota not reported by OMP", color: 0x5865f2 },
      ],
    });
    expect(embedTotalChars(clipped.embeds)).toBeLessThanOrEqual(MAX_USAGE_EMBED_CHARS);
    for (const e of clipped.embeds) {
      expect((e.description ?? "").length).toBeLessThanOrEqual(4096);
      expect(balancedLines(e.title ?? "")).toEqual([]);
      expect(balancedLines(e.description ?? "")).toEqual([]);
    }
    // Water-filling keeps the short embed completely uncut.
    expect(clipped.embeds[2]!.description).toBe("🟣 OpenRouter · 1 account · quota not reported by OMP");
    expect(clipped.embeds[0]!.description).toContain("… (shortened)");
    expect(clipped.embeds[1]!.description).toContain("… (shortened)");
  });

  test("clipUsageMessage handles >256 escaped/surrogate titles and tight/extreme/NaN maxTotal safely", () => {
    // Odd backslash right at slice boundary (index 254) is stripped before "…"
    const oddSlash = "a".repeat(254) + "\\*x";
    const tOdd = clipUsageMessage({ content: "ok", embeds: [{ title: oddSlash, description: "ok" }] }).embeds[0]!.title!;
    expect(tOdd.length).toBe(255);
    expect(tOdd.endsWith("a…")).toBe(true);
    expect(tOdd.endsWith("\\…")).toBe(false);
    expect(balancedLines(tOdd)).toEqual([]);

    // Even backslash pair at indices 253..254 stays intact before "…"
    const evenSlash = "a".repeat(253) + "\\\\xx";
    const tEven = clipUsageMessage({ content: "ok", embeds: [{ title: evenSlash, description: "ok" }] }).embeds[0]!.title!;
    expect(tEven.length).toBe(256);
    expect(tEven.endsWith("\\\\…")).toBe(true);
    expect(balancedLines(tEven)).toEqual([]);

    // UTF-16 surrogate pair split at index 254 strips the dangling high surrogate
    const surrogateTitle = "a".repeat(254) + "🟠x";
    const tSurrogate = clipUsageMessage({ content: "ok", embeds: [{ title: surrogateTitle, description: "ok" }] }).embeds[0]!.title!;
    expect(tSurrogate.length).toBeLessThanOrEqual(256);
    expect(/[\uD800-\uDBFF]/.test(tSurrogate)).toBe(false);
    expect(tSurrogate.endsWith("a…")).toBe(true);

    // Tight maxTotal smaller than titleSum drops trailing embeds without breaking Markdown
    const tight = clipUsageMessage(
      {
        content: "ok",
        embeds: [
          { title: "Provider Alpha", description: "🔴 `▱▱▱▱▱▱▱▱▱▱` **0% left** Very Long First Line" },
          { title: "Provider Beta", description: "🔴 `▱▱▱▱▱▱▱▱▱▱` **0% left** Very Long First Line" },
        ],
      },
      20,
    );
    expect(embedTotalChars(tight.embeds)).toBeLessThanOrEqual(20);
    for (const e of tight.embeds) {
      expect(balancedLines(e.title ?? "")).toEqual([]);
      expect(balancedLines(e.description ?? "")).toEqual([]);
    }

    // Partial single-embed title trim (0 < cap < title.length)
    const partialSingle = clipUsageMessage({ content: "ok", embeds: [{ title: "Provider Alpha", description: "line" }] }, 8);
    expect(partialSingle.embeds.length).toBe(1);
    expect(partialSingle.embeds[0]!.title!.length).toBeLessThanOrEqual(8);
    expect(partialSingle.embeds[0]!.description).toBeUndefined();
    expect(embedTotalChars(partialSingle.embeds)).toBeLessThanOrEqual(8);

    // maxTotal > 6000 is clamped to Discord's 6000 hard cap; NaN falls back to MAX_USAGE_EMBED_CHARS; 0 yields empty embeds
    const barLine = "🔴 `▱▱▱▱▱▱▱▱▱▱` **0% left** Codex";
    const twoHuge = {
      content: "ok",
      embeds: [
        { title: "A", description: Array.from({ length: 130 }, () => barLine).join("\n") },
        { title: "B", description: Array.from({ length: 130 }, () => barLine).join("\n") },
      ],
    };
    expect(embedTotalChars(clipUsageMessage(twoHuge, 99999).embeds)).toBeLessThanOrEqual(6000);
    expect(embedTotalChars(clipUsageMessage(twoHuge, Number.NaN).embeds)).toBeLessThanOrEqual(MAX_USAGE_EMBED_CHARS);
    expect(clipUsageMessage({ content: "ok", embeds: [{ title: "A", description: "B" }] }, 0).embeds).toEqual([]);
  });
});

describe("Antigravity deduplication & fallback (card usage-antigravity-discrepancy)", () => {
  const resetIso = new Date(now + 12 * 3_600_000).toISOString();
  // Exact shape of OMP's built-in `google-antigravity` report when retrieveUserQuotaSummary omits Gemini Models
  // and returns 3p-weekly exhausted (emitted twice with the same sharedGroup for anthropic + openai).
  const ompAgReport = {
    provider: "google-antigravity",
    fetchedAt: now,
    metadata: { email: "rc*r@*" },
    limits: [
      {
        label: "Claude & GPT (shared)",
        status: "exhausted",
        scope: { shared: true, sharedGroup: "3p-weekly:weekly" },
        window: { label: "Weekly", resetsAt: now + 12 * 3_600_000 },
        amount: { usedFraction: 1 },
      },
      {
        label: "Claude & GPT (shared)",
        status: "exhausted",
        scope: { shared: true, sharedGroup: "3p-weekly:weekly" },
        window: { label: "Weekly", resetsAt: now + 12 * 3_600_000 },
        amount: { usedFraction: 1 },
      },
    ],
  };
  const agAccounts = [
    {
      label: "rc*r@*",
      groups: [
        {
          name: "Gemini Models",
          buckets: [
            { name: "Weekly Limit Remaining", window: "weekly", remaining_fraction: 0.8551, reset_time: resetIso },
            { name: "Five Hour Limit Remaining", window: "5h", remaining_fraction: 0.9171, reset_time: resetIso },
          ],
        },
        {
          name: "Claude and GPT models",
          buckets: [
            { name: "Weekly Limit Remaining", window: "weekly", remaining_fraction: 0, reset_time: resetIso },
            { name: "Five Hour Limit Remaining", window: "5h", disabled: true, description: "You have hit your weekly limit." },
          ],
        },
      ],
    },
  ];

  test("suppresses OMP google-antigravity/antigravity-cli report when agy CLI data is present (no duplicate embed or 100% contradiction)", () => {
    const u = {
      ...sample,
      reports: [...sample.reports, ompAgReport, { ...ompAgReport, provider: "antigravity-cli" }],
      signedIn: [{ provider: "anthropic" }, { provider: "openai-codex" }, { provider: "google-antigravity" }, { provider: "antigravity-cli" }],
      antigravityAccounts: agAccounts,
    };
    const msg = formatUsageMessage(u, now);
    expect(msg.embeds.map((e) => e.title)).toEqual([
      "🟠 Anthropic (Claude)",
      "⚪ OpenAI Codex",
      "🔵 Google Antigravity",
    ]);
    const agEmbed = msg.embeds[2]!.description!;
    expect(agEmbed).toContain("Models & Quota from the antigravity CLI");
    expect(agEmbed).toContain("**85.51% left** Weekly Limit");
    expect(agEmbed).toContain("**91.71% left** Five Hour Limit");
    expect(agEmbed).toContain("**0.00% left** Weekly Limit");
    expect(agEmbed).not.toContain("Claude & GPT (shared)");

    // Plain-text formatUsage also emits exactly one Google Antigravity section
    const txt = formatUsage(u, now);
    expect(txt.match(/### 🔵 Google Antigravity/g)?.length).toBe(1);
    expect(txt).toContain("**85.51% left** Weekly Limit");
    expect(txt).not.toContain("Claude & GPT (shared)");
  });

  test("also suppresses OMP google-antigravity report when single-account agy fallback (`antigravity`) is present", () => {
    const msg = formatUsageMessage(
      { ...sample, reports: [...sample.reports, ompAgReport], antigravity: agAccounts[0]!.groups },
      now,
    );
    expect(msg.embeds.filter((e) => e.title === "🔵 Google Antigravity").length).toBe(1);
    expect(msg.embeds.at(-1)!.description).toContain("**85.51% left** Weekly Limit");
  });

  test("falls back to OMP google-antigravity when agy CLI is unavailable, empty, or unrenderable, without duplicating quiet antigravity-cli", () => {
    const msg = formatUsageMessage(
      {
        ...sample,
        reports: [...sample.reports, ompAgReport],
        signedIn: [{ provider: "anthropic" }, { provider: "openai-codex" }, { provider: "google-antigravity" }, { provider: "antigravity-cli" }],
        // Empty or unrenderable buckets (no remaining_fraction and not disabled) must not hide the OMP fallback report
        antigravityAccounts: [{ label: "rc*r@*", groups: [{ name: "Gemini Models", buckets: [{ window: "weekly" }] }] }],
      },
      now,
    );
    const agEmbeds = msg.embeds.filter((e) => e.title === "🔵 Google Antigravity");
    expect(agEmbeds.length).toBe(1);
    expect(msg.embeds.some((e) => e.title === "Signed in, no usage data")).toBe(false);
    const desc = agEmbeds[0]!.description!;
    expect(desc).toContain("from OMP (agy CLI unavailable)");
    expect(desc).not.toContain("% used");
    expect(desc).toContain("🔴 `▱▱▱▱▱▱▱▱▱▱` **0% left** Claude & GPT (shared)");
    // Duplicate sharedGroup (anthropic + openai) collapsed into one line
    expect(desc.match(/Claude & GPT \(shared\)/g)?.length).toBe(1);
    expect(desc).toContain("\u2003↳ Weekly · resets ");
    expect(balancedLines(desc)).toEqual([]);
  });

  test("dedupeLimits keeps distinct windows under the same sharedGroup and non-shared limits; limitWindow handles matching/markdown labels", () => {
    const msg = formatUsageMessage(
      {
        generatedAt: now,
        reports: [
          {
            provider: "google-antigravity",
            fetchedAt: now,
            metadata: { email: "rc*r@*" },
            limits: [
              { label: "Claude & GPT", status: "exhausted", scope: { shared: true, sharedGroup: "3p" }, window: { label: "Weekly", resetsAt: now + 7_200_000 }, amount: { usedFraction: 1 } },
              { label: "Claude & GPT", status: "exhausted", scope: { shared: true, sharedGroup: "3p" }, window: { label: "Weekly", resetsAt: now + 7_200_000 }, amount: { usedFraction: 1 } },
              { label: "Claude & GPT", status: "ok", scope: { shared: true, sharedGroup: "3p" }, window: { label: "5 Hour", resetsAt: now + 3_600_000 }, amount: { usedFraction: 0.2 } },
              { label: "Weekly ", status: "ok", scope: { shared: false, sharedGroup: "3p" }, window: { label: "Weekly" }, amount: { usedFraction: 0.1 } },
              { label: "Claude 7 Day", status: "ok", window: { label: "IgnoredFallback" }, amount: { usedFraction: 0.3 } },
              { label: "Special", status: "ok", window: { label: "Win*`_\nnext" }, amount: { usedFraction: 0.4 } },
            ],
          },
        ],
      },
      now,
    );
    const desc = msg.embeds[0]!.description!;
    // Two distinct windows ("Weekly" and "5 Hour") kept under sharedGroup "3p"; duplicate Weekly dropped
    expect(desc.match(/Claude & GPT/g)?.length).toBe(2);
    expect(desc).toContain("\u2003↳ Weekly · resets ");
    expect(desc).toContain("\u2003↳ 5 Hour · resets ");
    // label "Weekly " matching window.label "Weekly" does not emit redundant ↳ Weekly
    expect(desc).not.toContain("\u2003↳ Weekly\n");
    // parsedWindow from splitLabel ("7 Day") takes precedence over window.label
    expect(desc).toContain("\u2003↳ 7 Day");
    expect(desc).not.toContain("IgnoredFallback");
    // Markdown/newline in window.label is escaped and flattened
    expect(desc).toContain("\u2003↳ Win\\*\\`\\_ next");
    expect(balancedLines(desc)).toEqual([]);
  });

  test("treats non-finite remaining_fraction (NaN/Infinity) as unrenderable and falls back to OMP", () => {
    const msg = formatUsageMessage(
      {
        generatedAt: now,
        reports: [
          {
            provider: "google-antigravity",
            fetchedAt: now,
            metadata: { email: "rc*r@*" },
            limits: [{ label: "Claude & GPT", status: "ok", window: { label: "Weekly" }, amount: { usedFraction: 0.25 } }],
          },
        ],
        antigravityAccounts: [
          {
            label: "rc*r@*",
            groups: [
              {
                name: "Gemini Models",
                buckets: [
                  { window: "weekly", remaining_fraction: Number.NaN },
                  { window: "5h", remaining_fraction: Number.POSITIVE_INFINITY },
                ],
              },
            ],
          },
        ],
      },
      now,
    );
    expect(msg.embeds.length).toBe(1);
    expect(msg.embeds[0]!.description).toContain("from OMP (agy CLI unavailable)");
    expect(msg.embeds[0]!.description).toContain("🟢 `▰▰▰▰▰▰▰▰▱▱` **75% left** Claude & GPT");
    expect(msg.embeds[0]!.description).not.toContain("NaN");
  });

  test("when neither agy CLI nor OMP has Antigravity data, signedIn collapses google-antigravity + antigravity-cli into one quiet line", () => {
    const msg = formatUsageMessage(
      {
        generatedAt: now,
        reports: [],
        signedIn: [{ provider: "google-antigravity" }, { provider: "antigravity-cli" }],
      },
      now,
    );
    expect(msg.embeds.length).toBe(1);
    expect(msg.embeds[0]!.title).toBe("Signed in, no usage data");
    expect(msg.embeds[0]!.description).toBe("🔵 Google Antigravity · 2 accounts · quota not reported by OMP");
  });
});

describe("unified 100% -> 0% left scale across all providers (card bot-unify-usage-left-pct)", () => {
  test("mixed providers (Anthropic, Codex, Antigravity, Boat) all move in the same 100% -> 0% left direction", () => {
    const msg = formatUsageMessage(
      {
        generatedAt: now,
        reports: [
          {
            provider: "anthropic",
            fetchedAt: now,
            metadata: { email: "a*1@*" },
            limits: [
              { label: "Claude 7 Day", status: "ok", amount: { usedFraction: 0 } },
              { label: "Claude 7 Day (Fable)", status: "exhausted", amount: { usedFraction: 1 } },
            ],
          },
          {
            provider: "openai-codex",
            fetchedAt: now,
            metadata: { email: "c*1@*" },
            limits: [
              { label: "30 days", status: "ok", amount: { usedFraction: 0 } },
              { label: "7 days", status: "ok", amount: { usedFraction: 1 } },
            ],
          },
          {
            provider: "boat",
            fetchedAt: now,
            metadata: { email: "b*1@*" },
            limits: [{ label: "Daily", status: "ok", amount: { usedFraction: 0.4 } }],
          },
        ],
        antigravityAccounts: [
          {
            label: "ag*1@*",
            groups: [
              {
                name: "Gemini Models",
                buckets: [
                  { name: "Weekly Limit Remaining", window: "weekly", remaining_fraction: 1 },
                  { name: "Five Hour Limit Remaining", window: "5h", remaining_fraction: 0 },
                ],
              },
            ],
          },
        ],
      },
      now,
    );
    const byTitle = new Map(msg.embeds.map((e) => [e.title, e.description ?? ""]));
    // 0% used -> 100% left (full bar, green dot); 100% used -> 0% left (empty bar, red dot)
    expect(byTitle.get("🟠 Anthropic (Claude)")).toContain("🟢 `▰▰▰▰▰▰▰▰▰▰` **100% left** Claude");
    expect(byTitle.get("🟠 Anthropic (Claude)")).toContain("🔴 `▱▱▱▱▱▱▱▱▱▱` **0% left** Claude (Fable)");
    expect(byTitle.get("⚪ OpenAI Codex")).toContain("🟢 `▰▰▰▰▰▰▰▰▰▰` **100% left** Codex");
    expect(byTitle.get("⚪ OpenAI Codex")).toContain("🔴 `▱▱▱▱▱▱▱▱▱▱` **0% left** Codex");
    expect(byTitle.get("⚫ Boat")).toContain("🟢 `▰▰▰▰▰▰▱▱▱▱` **60% left** Daily");
    expect(byTitle.get("🔵 Google Antigravity")).toContain("🟢 `▰▰▰▰▰▰▰▰▰▰` **100.00% left** Weekly Limit");
    expect(byTitle.get("🔵 Google Antigravity")).toContain("🔴 `▱▱▱▱▱▱▱▱▱▱` **0.00% left** Five Hour Limit");
    const allText = [msg.content, ...msg.embeds.flatMap((e) => [e.title ?? "", e.description ?? ""])].join("\n");
    expect(allText).not.toContain("% used");
    expect(balancedLines(allText)).toEqual([]);
  });

  test("dot color, bar, and rounded percentage agree at exact 10% and 30% left boundaries", () => {
    const msg = formatUsageMessage(
      {
        generatedAt: now,
        reports: [
          {
            provider: "anthropic",
            fetchedAt: now,
            metadata: { email: "b*1@*" },
            limits: [
              // used=0.7 -> 1-0.7=0.30000000000000004 (IEEE-754 drift) -> 30% left -> yellow
              { label: "At 30", status: "ok", amount: { usedFraction: 0.7 } },
              // used=0.696 -> rounds to 30% left -> must still be yellow (dot agrees with displayed 30%)
              { label: "Round 30", status: "ok", amount: { usedFraction: 0.696 } },
              // used=0.69 -> 31% left -> green
              { label: "At 31", status: "ok", amount: { usedFraction: 0.69 } },
              // used=0.9 -> 10% left -> red
              { label: "At 10", status: "ok", amount: { usedFraction: 0.9 } },
              // used=0.896 -> rounds to 10% left -> must still be red (dot agrees with displayed 10%)
              { label: "Round 10", status: "ok", amount: { usedFraction: 0.896 } },
              // used=0.89 -> 11% left -> yellow
              { label: "At 11", status: "ok", amount: { usedFraction: 0.89 } },
            ],
          },
        ],
        antigravity: [
          {
            name: "Boundary",
            buckets: [
              { name: "Ag30", remaining_fraction: 0.3 },
              { name: "Ag30Round", remaining_fraction: 0.30004 },
              { name: "Ag3001", remaining_fraction: 0.3001 },
              { name: "Ag10", remaining_fraction: 0.1 },
              { name: "Ag10Round", remaining_fraction: 0.10004 },
              { name: "Ag1001", remaining_fraction: 0.1001 },
            ],
          },
        ],
      },
      now,
    );
    const ant = msg.embeds[0]!.description!;
    expect(ant).toContain("🟡 `▰▰▰▱▱▱▱▱▱▱` **30% left** At 30");
    expect(ant).toContain("🟡 `▰▰▰▱▱▱▱▱▱▱` **30% left** Round 30");
    expect(ant).toContain("🟢 `▰▰▰▱▱▱▱▱▱▱` **31% left** At 31");
    expect(ant).toContain("🔴 `▰▱▱▱▱▱▱▱▱▱` **10% left** At 10");
    expect(ant).toContain("🔴 `▰▱▱▱▱▱▱▱▱▱` **10% left** Round 10");
    expect(ant).toContain("🟡 `▰▱▱▱▱▱▱▱▱▱` **11% left** At 11");

    const ag = msg.embeds[1]!.description!;
    expect(ag).toContain("🟡 `▰▰▰▱▱▱▱▱▱▱` **30.00% left** Ag30");
    expect(ag).toContain("🟡 `▰▰▰▱▱▱▱▱▱▱` **30.00% left** Ag30Round");
    expect(ag).toContain("🟢 `▰▰▰▱▱▱▱▱▱▱` **30.01% left** Ag3001");
    expect(ag).toContain("🔴 `▰▱▱▱▱▱▱▱▱▱` **10.00% left** Ag10");
    expect(ag).toContain("🔴 `▰▱▱▱▱▱▱▱▱▱` **10.00% left** Ag10Round");
    expect(ag).toContain("🟡 `▰▱▱▱▱▱▱▱▱▱` **10.01% left** Ag1001");
  });

  test("handles non-finite and out-of-range usedFraction safely without fail-open on exhausted rows", () => {
    const msg = formatUsageMessage(
      {
        generatedAt: now,
        reports: [
          {
            provider: "anthropic",
            fetchedAt: now,
            metadata: { email: "e*1@*" },
            limits: [
              { label: "PosInf", status: "ok", amount: { usedFraction: Number.POSITIVE_INFINITY } },
              { label: "NegInf", status: "ok", amount: { usedFraction: Number.NEGATIVE_INFINITY } },
              { label: "Over", status: "ok", amount: { usedFraction: 1.5 } },
              { label: "Under", status: "ok", amount: { usedFraction: -0.5 } },
              { label: "NanExhausted", status: "exhausted", amount: { usedFraction: Number.NaN } },
              { label: "MissingExhausted", status: "exhausted" },
              { label: "NanOk", status: "ok", amount: { usedFraction: Number.NaN } },
            ],
          },
        ],
      },
      now,
    );
    const desc = msg.embeds[0]!.description!;
    expect(desc).not.toContain("NaN");
    expect(desc).toContain("🔴 `▱▱▱▱▱▱▱▱▱▱` **0% left** PosInf");
    expect(desc).toContain("🟢 `▰▰▰▰▰▰▰▰▰▰` **100% left** NegInf");
    expect(desc).toContain("🔴 `▱▱▱▱▱▱▱▱▱▱` **0% left** Over");
    expect(desc).toContain("🟢 `▰▰▰▰▰▰▰▰▰▰` **100% left** Under");
    expect(desc).toContain("🔴 `▱▱▱▱▱▱▱▱▱▱` **0% left** NanExhausted");
    expect(desc).toContain("🔴 `▱▱▱▱▱▱▱▱▱▱` **0% left** MissingExhausted");
    expect(desc).toContain("🟢 `▰▰▰▰▰▰▰▰▰▰` **100% left** NanOk");
  });

  test("normalizes Antigravity bucket labels before Markdown escaping (including bare Remaining and disabled rows)", () => {
    const msg = formatUsageMessage(
      {
        generatedAt: now,
        antigravity: [
          {
            name: "Models",
            buckets: [
              { name: "Remaining", remaining_fraction: 0.5 },
              { name: "  Weekly_Quota Remaining  ", remaining_fraction: 0.8 },
              { name: "Five Hour Limit Remaining", disabled: true, description: "Weekly hit" },
            ],
          },
        ],
      },
      now,
    );
    const desc = msg.embeds[0]!.description!;
    expect(desc).toContain("🟢 `▰▰▰▰▰▱▱▱▱▱` **50.00% left** Limit");
    expect(desc).toContain("🟢 `▰▰▰▰▰▰▰▰▱▱` **80.00% left** Weekly\\_Quota");
    expect(desc).toContain("⏸️ Five Hour Limit\n\u2003↳ Disabled: Weekly hit");
    expect(balancedLines(desc)).toEqual([]);
  });
});
