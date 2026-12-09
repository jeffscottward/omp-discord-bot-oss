#!/usr/bin/env bun
/**
 * Card ux-one-menu-per-card live check: near-duplicate ask pairs in asks.json (the UX audit query: same question,
 * >= 0.7 similarity, asked within 24 h of each other). A pair whose older menu was moved (ClosedSet.moved: its message
 * became a link to a newer menu) is one menu, not two, and is listed apart.
 *
 *   bun scripts/ops/onemenu-audit.ts [--since <ISO time or ms>] [--file <asks.json>] [--json]
 *
 * Exit 1 when a cross-channel pair of the same card (the case this card fixes) is found since --since.
 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { AskSet, ClosedSet } from "../../src/ask/ask.ts";
import { ONE_MENU_MIN_SIMILARITY, ONE_MENU_WINDOW_MS, questionSimilarity } from "../../src/ask/onemenu.ts";

const arg = (name: string): string | undefined => {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : undefined;
};
const sinceRaw = arg("--since");
// Default: the last 48 h (the acceptance window); history before the fix would fail the check.
const since = sinceRaw ? (/^\d+$/.test(sinceRaw) ? Number(sinceRaw) : Date.parse(sinceRaw)) : Date.now() - 48 * 3_600_000;
if (Number.isNaN(since)) throw new Error(`bad --since ${sinceRaw}`);
const file = arg("--file") ?? join(homedir(), ".local/share/omp-discord-bot/asks.json");
const raw = JSON.parse(readFileSync(file, "utf8")) as { sets?: AskSet[]; closed?: ClosedSet[] };
type Stored = AskSet | ClosedSet;
const sets: Stored[] = [...(raw.sets ?? []), ...(raw.closed ?? [])];
const qs = sets
  .flatMap((s) => s.questions.map((q, qi) => ({ s, q: q.question, menu: s.messageIds?.[String(qi)] })))
  .filter((x) => x.s.createdAt >= since)
  .sort((a, b) => a.s.createdAt - b.s.createdAt);

const pairs: { score: number; crossChannel: boolean; sameCard: boolean; moved: boolean; a: string; b: string; at: [string, string]; channels: [string, string]; cards: [string?, string?] }[] = [];
for (let i = 0; i < qs.length; i++) {
  const a = qs[i]!;
  for (let j = i + 1; j < qs.length; j++) {
    const b = qs[j]!;
    if (b.s.createdAt - a.s.createdAt > ONE_MENU_WINDOW_MS) break;
    if (a.s.setId === b.s.setId) continue;
    // An older copy the owner answered or cancelled before the newer one was asked is a re-ask (the no-reask filter's
    // business), not two live menus.
    const o = a.s as ClosedSet;
    if ((o.answered && (o.answeredAt ?? 0) <= b.s.createdAt) || (o.cancelled && (o.cancelledAt ?? 0) <= b.s.createdAt)) continue;
    const score = questionSimilarity(a.q, b.q);
    if (score < ONE_MENU_MIN_SIMILARITY) continue;
    pairs.push({
      score: Math.round(score * 100) / 100,
      crossChannel: a.s.channelId !== b.s.channelId,
      sameCard: !!a.s.card && a.s.card === b.s.card,
      // The older menu became a link to a newer copy (ClosedSet.moved): one menu, not two.
      moved: !!(a.menu && (a.s as ClosedSet).moved?.[a.menu]),
      a: a.q.slice(0, 90),
      b: b.q.slice(0, 90),
      at: [new Date(a.s.createdAt).toISOString(), new Date(b.s.createdAt).toISOString()],
      channels: [a.s.channelId, b.s.channelId],
      cards: [a.s.card, b.s.card],
    });
  }
}
const live = pairs.filter((p) => !p.moved);
const target = live.filter((p) => p.crossChannel && p.sameCard);
if (process.argv.includes("--json")) console.log(JSON.stringify({ since: new Date(since).toISOString(), pairs }, null, 1));
else {
  console.log(`asks.json near-duplicate pairs since ${new Date(since).toISOString()}: ${pairs.length} (moved: ${pairs.length - live.length}; cross-channel same card, not moved: ${target.length})`);
  for (const p of pairs)
    console.log(`${p.score.toFixed(2)} ${p.crossChannel ? "X" : "="}${p.sameCard ? " same-card" : ""}${p.moved ? " moved" : ""} ${p.at[0]} -> ${p.at[1]} | ${p.a} | ${p.b}`);
}
process.exit(target.length ? 1 : 0);
