import { expect, test } from "bun:test";
import { type DashProvider, dashboardProviders, type UsageJson } from "../../src/providers/usage.ts";

const lim = (label: string, used: number, status = "ok", resetsAt = 1000) => ({ label, status, window: { resetsAt }, amount: { usedFraction: used } });

test("dashboardProviders: one entry per provider, redacted accounts, worst %, state", () => {
  const u: UsageJson = {
    generatedAt: 5,
    reports: [
      { provider: "openai-codex", metadata: { email: "someone@example.com" }, limits: [lim("30 days", 1, "warning", 9000)] },
      { provider: "anthropic", metadata: { email: "abcd@x.io" }, limits: [lim("Claude 7 Day", 1, "exhausted", 3000)] },
      { provider: "anthropic", metadata: { email: "efgh@x.io" }, limits: [lim("Claude 7 Day", 0.36, "ok", 2000)] },
    ],
    capacity: { anthropic: [{ window: "7d", accounts: 2, remainingAccounts: 0.64 }] },
    antigravityAccounts: [{ label: "js*7@*", groups: [{ name: "Gemini Models", buckets: [{ window: "5h", remaining_fraction: 0.25, reset_time: "1970-01-01T00:00:04Z" }, { window: "weekly", disabled: true }] }] }],
    signedIn: [{ provider: "anthropic" }, { provider: "antigravity-cli" }, { provider: "venice" }],
  };
  const d = dashboardProviders(u, { all: true });
  expect(d.generatedAt).toBe(5);
  expect(d.providers.map((p) => p.id)).toEqual(["anthropic", "openai-codex", "antigravity-cli", "venice"]);
  const [claude, codex, ag, venice] = d.providers as [DashProvider, DashProvider, DashProvider, DashProvider];
  expect(claude.accounts).toBe(2);
  expect(claude.rows.map((r) => r.account)).toEqual(["ab*d@*", "ef*h@*"]);
  expect(claude.worstPct).toBe(100);
  expect(claude.state).toBe("warn"); // one account still free
  expect(claude.nextReset).toBe(3000); // reset of the used-up window
  expect(claude.note).toContain("0.64 of 2");
  expect(codex.state).toBe("full");
  expect(JSON.stringify(d)).not.toContain("example.com");
  expect(ag.rows).toEqual([{ account: "js*7@*", name: "Gemini Models · ⏸ lane paused", window: "5 hours", pct: 75, status: "ok", resetsAt: 4000 }]);
  expect(venice).toMatchObject({ state: "unknown", worstPct: null, rows: [], note: "quota not reported by OMP" });
});

test("dashboardProviders: suppresses duplicate OMP google-antigravity when agy CLI data exists, and deduplicates shared fallback limits", () => {
  const ompAg = {
    provider: "google-antigravity",
    metadata: { email: "rocker@example.com" },
    limits: [
      { label: "Claude & GPT (shared)", status: "exhausted", scope: { shared: true, sharedGroup: "3p-weekly:weekly" }, window: { label: "Weekly", resetsAt: 5000 }, amount: { usedFraction: 1 } },
      { label: "Claude & GPT (shared)", status: "exhausted", scope: { shared: true, sharedGroup: "3p-weekly:weekly" }, window: { label: "Weekly", resetsAt: 5000 }, amount: { usedFraction: 1 } },
    ],
  };
  const agAccounts = [
    {
      label: "ro*r@*",
      groups: [
        { name: "Gemini Models", buckets: [{ window: "weekly", remaining_fraction: 0.8551, reset_time: "1970-01-01T00:00:08Z" }] },
        { name: "Claude and GPT models", buckets: [{ window: "weekly", remaining_fraction: 0, reset_time: "1970-01-01T00:00:05Z" }] },
      ],
    },
  ];
  // Both present: single Google Antigravity entry from agy CLI (state "warn", not duplicate "full" + "warn")
  const unified = dashboardProviders({
    generatedAt: 10,
    reports: [ompAg],
    antigravityAccounts: agAccounts,
    signedIn: [{ provider: "google-antigravity" }, { provider: "antigravity-cli" }],
  });
  expect(unified.providers.map((p) => p.id)).toEqual(["antigravity-cli"]);
  expect(unified.providers[0]!.state).toBe("warn");
  expect(unified.providers[0]!.rows.map((r) => [r.name, r.pct])).toEqual([
    ["Gemini Models", 14],
    ["Claude and GPT models", 100],
  ]);

  // Empty antigravityAccounts falls through to single-account `antigravity` and still suppresses ompAg
  const singleAg = dashboardProviders({
    generatedAt: 10,
    reports: [ompAg],
    antigravityAccounts: [{ label: "ro*r@*", groups: [{ name: "Gemini Models", buckets: [] }] }],
    antigravity: agAccounts[0]!.groups,
  });
  expect(singleAg.providers.map((p) => p.id)).toEqual(["antigravity-cli"]);

  // agy CLI absent/unrenderable: falls back to OMP google-antigravity with provenance note, deduplicated sharedGroup, window.label, and NO duplicate quiet antigravity-cli
  const fallback = dashboardProviders({
    generatedAt: 10,
    reports: [ompAg],
    antigravityAccounts: [{ label: "ro*r@*", groups: [{ name: "Gemini Models", buckets: [{ window: "weekly" }] }] }],
    signedIn: [{ provider: "google-antigravity" }, { provider: "antigravity-cli" }],
  });
  expect(fallback.providers.map((p) => p.id)).toEqual(["google-antigravity"]);
  expect(fallback.providers[0]!.note).toBe("from OMP (agy CLI unavailable)");
  expect(fallback.providers[0]!.rows).toEqual([
    { account: "ro*r@*", name: "Claude & GPT (shared)", window: "Weekly", pct: 100, status: "exhausted", resetsAt: 5000 },
  ]);

  // Disabled-only agy buckets keep a single antigravity-cli entry with an explicit note (no silent unknown)
  const disabledOnly = dashboardProviders({
    generatedAt: 10,
    reports: [ompAg],
    antigravityAccounts: [{ label: "ro*r@*", groups: [{ name: "Gemini Models", buckets: [{ window: "5h", disabled: true }] }] }],
  });
  expect(disabledOnly.providers.map((p) => p.id)).toEqual(["antigravity-cli"]);
  expect(disabledOnly.providers[0]!.note).toBe("all reported limits disabled");
  expect(disabledOnly.providers[0]!.rows).toEqual([]);

  // Non-finite remaining_fraction (NaN/Infinity) is treated as unrenderable and never yields NaN pct/worstPct
  const nonFinite = dashboardProviders({
    generatedAt: 10,
    reports: [ompAg],
    antigravityAccounts: [{ label: "ro*r@*", groups: [{ name: "Gemini Models", buckets: [{ window: "weekly", remaining_fraction: Number.NaN }, { window: "5h", remaining_fraction: Number.POSITIVE_INFINITY }] }] }],
  });
  expect(nonFinite.providers.map((p) => p.id)).toEqual(["google-antigravity"]);
  expect(Number.isFinite(nonFinite.providers[0]!.worstPct)).toBe(true);

  // Neither agy CLI nor OMP report: signedIn collapses google-antigravity + antigravity-cli into one quiet entry
  const quietOnly = dashboardProviders({
    generatedAt: 10,
    reports: [],
    signedIn: [{ provider: "google-antigravity" }, { provider: "antigravity-cli" }],
  });
  expect(quietOnly.providers.map((p) => [p.id, p.accounts])).toEqual([["antigravity-cli", 2]]);
});

test("dashboardProviders: guards non-finite usedFraction without emitting NaN while preserving % used schema", () => {
  const d = dashboardProviders({
    generatedAt: 20,
    reports: [
      {
        provider: "anthropic",
        metadata: { email: "ab@x.io" },
        limits: [
          { label: "Claude 7 Day", status: "exhausted", amount: { usedFraction: Number.NaN } },
          { label: "Claude 5 Hour", status: "ok", amount: { usedFraction: Number.POSITIVE_INFINITY } },
          { label: "Claude Extra", status: "ok", amount: { usedFraction: Number.NaN } },
        ],
      },
    ],
  });
  const rows = d.providers[0]!.rows;
  expect(rows.map((r) => r.pct)).toEqual([100, 100, 0]);
  expect(Number.isFinite(d.providers[0]!.worstPct)).toBe(true);
});
