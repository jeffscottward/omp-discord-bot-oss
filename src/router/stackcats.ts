/**
 * Owner 2026-10-30 (card bot-upgrades-1030): the full 🖥️ Rig category is split by stack. Each rig pane channel
 * goes to the category of its stack ("💹 trading"), with overflow categories per stack ("💹 trading 2").
 * config.json `mirror.stackCategories` maps stack name -> [category id, overflow ids...]; src/mirror.ts creates
 * a missing category (one at a time, with backoff) and moves channels. This file holds the pure parts.
 */
import { homedir } from "node:os";
import { isChiefName, stackKey } from "../core/chief.ts";
import { keywordScores, type StackDef } from "./router.ts";
import { pickUniqueEmoji } from "./stackemoji.ts";

/** The Chief card fields this file reads (items.json). */
export type StackCard = { id?: string; s?: string; job?: unknown; stack?: unknown; cts?: unknown };
/** The pane fields this file reads (LivePane or MirrorEntry). */
export type StackPane = { paneId: string; tabId?: string; tab: string; short?: string; name: string; cwd?: string };

/** A card `job` value as lower-case tags: "wB:pXA", "a,b" or ["a", "b"]. */
function jobTags(job: unknown): string[] {
  const list = Array.isArray(job) ? job : typeof job === "string" ? job.split(",") : [];
  return list.filter((x): x is string => typeof x === "string").map((x) => x.trim().toLowerCase()).filter(Boolean);
}

/** True when `dir` is `base` or inside it; a worktree `<base>-wt-<slug>` counts as inside (mc-spawn worktrees). */
function under(dir: string, base: string): boolean {
  return dir === base || dir.startsWith(`${base}/`) || dir.startsWith(`${base}-wt-`);
}

/**
 * The stack of a rig pane, first rule wins:
 * 1. the word "vertex" in the tab (owner rule 2026-10-24: it beats every other rule); the Chief tab is the
 *    Chief general stack (many cards name Chief as their job);
 * 2. a Chief card whose `job` names the pane (Herdr pane id or tab label) and has a known `stack`
 *    (open cards before done cards, newest first);
 * 3. one clear keyword winner in the tab name;
 * 4. the deepest stack `cwd` that holds the pane's folder (stacks whose cwd is ~/Github or ~ are too broad);
 * 5. the fallback stack (Chief general).
 */
export function paneStack(p: StackPane, cards: StackCard[], stacks: StackDef[], fallback = "chief"): string {
  const sure = surePaneStack(p, cards, stacks, fallback);
  if (sure !== undefined) return sure;
  const text = paneText(p);
  const scores = keywordScores(text, stacks);
  if (scores[0] && scores[0].score > (scores[1]?.score ?? 0)) return scores[0].stack;
  const home = homedir();
  const broad = new Set([home, `${home}/Github`]);
  const cwd = (p.cwd ?? "").replace(/\/+$/, "");
  const byDir = stacks
    .map((s) => ({ name: s.name, dir: s.cwd.replace(/\/+$/, "") }))
    .filter((s) => s.dir && !broad.has(s.dir) && cwd && under(cwd, s.dir))
    .sort((a, b) => b.dir.length - a.dir.length)[0];
  if (byDir) return byDir.name;
  return stacks.some((s) => s.name === fallback) ? fallback : (stacks[0]?.name ?? fallback);
}

/** The tab words the stack rules read. */
const paneText = (p: StackPane): string => `${p.tab} ${p.short ?? ""}`.replace(/-/g, " ");

/**
 * Rules 1 and 2 of paneStack (the word "vertex", the Chief tab, a card that names the pane); undefined when only a
 * guess from the tab name or folder is left. A channel that already sits in a stack category moves only on these:
 * a card names its pane for part of the job only, so the guess moved channels back and forth between stacks and left
 * one-channel and empty categories behind (card discord-categories-merge-1230).
 */
export function surePaneStack(p: StackPane, cards: StackCard[], stacks: StackDef[], fallback = "chief"): string | undefined {
  const known = new Set(stacks.map((s) => s.name));
  if (/\bvertex\b/i.test(paneText(p)) && known.has("vertex")) return "vertex";
  if (isChiefName(p.tab) && known.has(fallback)) return fallback;
  // Card jobs name a Herdr pane id, tab id or tab label (mc-autoclear job_state matches the same set).
  const names = new Set([p.paneId, p.tabId ?? "", p.tab, p.short ?? ""].map((x) => x.trim().toLowerCase()).filter(Boolean));
  const mine = cards
    .filter((c) => typeof c.stack === "string" && known.has(c.stack) && jobTags(c.job).some((t) => names.has(t)))
    .sort((a, b) => Number(a.s === "done") - Number(b.s === "done") || Number(b.cts ?? 0) - Number(a.cts ?? 0));
  return mine[0]?.stack as string | undefined;
}

/** Category name for a stack: "💹 trading" for the first, "💹 trading 2" for the next overflow category. */
export function stackCategoryName(s: Pick<StackDef, "emoji" | "name">, existing: number): string {
  const base = `${s.emoji || pickUniqueEmoji({ name: s.name }, [])} ${s.name}`;
  return (existing > 0 ? `${base} ${existing + 1}` : base).slice(0, 100);
}

/** Parse config.json `mirror.stackCategories` (bad entries dropped): stack name -> category ids. */
export function parseStackCategories(raw: unknown): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const [k, v] of Object.entries(raw)) {
    if (!Array.isArray(v)) continue;
    const ids = v.filter((x): x is string => typeof x === "string" && /^\d+$/.test(x));
    if (ids.length) out[stackKey(k)] = [...new Set([...(out[stackKey(k)] ?? []), ...ids])];
  }
  return out;
}

/**
 * Category order for the server (owner 2026-10-30 review): the pane group (🖥️ Rig, then the stack categories in
 * `group` order) stays together at the place of its first member; every other category keeps its relative order.
 * `cats`: all categories with their current position. Returns category ids in the wanted order.
 */
export function categoryOrder(cats: { id: string; position: number }[], group: string[]): string[] {
  // Same position: older first (snowflake ids: shorter is older, then lexical).
  const now = [...cats].sort((a, b) => a.position - b.position || a.id.length - b.id.length || (a.id < b.id ? -1 : 1)).map((c) => c.id);
  const inGroup = new Set(group.filter((id) => now.includes(id)));
  const at = now.findIndex((id) => inGroup.has(id));
  if (at < 0) return now;
  const rest = now.filter((id) => !inGroup.has(id));
  return [...rest.slice(0, at), ...group.filter((id) => inGroup.has(id)), ...rest.slice(at)];
}
