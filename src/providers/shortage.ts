/**
 * Owner 2026-11-14 (msg 1450000000683671552): a "time since" is one number and one letter: "1s", "45s", "5m", "3h",
 * "7d", never "7 days ago" or "5 min ago" (saves tokens and screen space). Rounded down, like Discord's own stamps.
 * Callers drop the word "ago" where the text already says the time is past ("log 5m", "asked 3h").
 */
export function shortAge(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86_400) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86_400)}d`;
}
