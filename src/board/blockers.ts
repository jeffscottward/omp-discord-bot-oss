/**
 * Dependency tracks for blocked cards (owner 2026-10-23, card blocker-tracks): follow each card's blockedBy chain
 * (cycle-safe) to its root leaves and classify each leaf:
 *   owner    = waiting/open, or blocked with an owner link (q/src), WITH a non-empty `action` and not queued (owner 2026-10-25)
 *   bot      = an answered (queued) owner card, running, or a card with a job, or a ref naming a unit/CI/agent (".timer", ".service", "ci:", "job:", "unit:")
 *   external = a ref "ext:<what>" / "time:<when>", or a card with area/field ext
 *   unknown  = a missing card or a leaf with no link and no job (flag it)
 * Same rules as `mc why` (kit/bin/mc) and the dashboard (app.js rootsOf).
 *
 * Parked cards (owner 2026-11-05, card mainblocker-backlog): a card in `backlog` is parked by an owner choice. It is
 * NOT an open blocker: it holds no parent, it is no root, and it never shows as a 🚧 Main blocker. A parent only
 * shows "🗃️ parked: <id>" for it (parkedRefs). `mc set <id> backlog` also removes the id from other cards' blockedBy.
 * Exception: a gate card stays an open blocker in backlog (the owner parks work behind it on purpose, e.g.
 * vertex-ui-pause). A gate card has the field `gate` (true/1/yes; `mc field <id> gate 1`) or a title that starts
 * with "Gate:" (card fm-gate-prefix-id-collision removed bare `gate-` id prefix). Same rule in kit/bin/mc,
 * kit/bin/mc-autoclear and the dashboard (app.js). scripts/mc-audit needs no gate rule: it never asks about a
 * backlog root (decided()) and never auto-starts a card whose blocker is not done.
 */
export type RootClass = "owner" | "bot" | "external" | "unknown";
export type BItem = { id: string; t?: string; s?: string; n?: string; q?: string; src?: string; job?: string; blockedBy?: string | string[]; blocks?: string | string[]; ext?: string; until?: string; action?: string; queued?: unknown; gate?: unknown };
export type Leaf = { cls: RootClass; id: string; item?: BItem; chain: string[] };


export function refClass(ref: string): RootClass | null {
  if (/^(ext|time):/i.test(ref)) return "external";
  if (/^(ci|job|unit|agent|pane):/i.test(ref) || /\.(timer|service)$/.test(ref)) return "bot";
  return null;
}

const list = (v?: string | string[]) => (Array.isArray(v) ? v : v ? [v] : []).map(String).filter(Boolean);
/** A time gate that still holds: until set and not yet passed (unreadable holds; card fm-until-gate-expiry). */
export const untilHolds = (until?: string | null, now = Date.now()) => !!until && !(Date.parse(until) <= now);
/** Done, or a passed time gate (`until`), as in the dashboard's cleared(). */
export const cleared = (it: BItem, now = Date.now()) => it.s === "done" || (!!it.until && Date.parse(it.until) <= now);
/** Explicit `gate` flag set (true, 1, or trimmed "1"/"true"/"yes"; matches scripts/mc_gates.py is_gate_flag). */
export const isGateFlag = (it: Pick<BItem, "gate">) =>
  it.gate === true || it.gate === 1 || (typeof it.gate === "string" && /^(1|true|yes)$/i.test(it.gate.trim()));
/** Title starts with "Gate:" (case-insensitive; matches scripts/mc_gates.py is_gate_title). */
export const isGateTitle = (it: Pick<BItem, "t">) => typeof it.t === "string" && /^\s*gate\s*:/i.test(it.t);
/** A gate card: explicit field `gate` set or a title "Gate: …" (card mainblocker-backlog, card fm-gate-prefix-id-collision). */
export const isGate = (it: Pick<BItem, "t" | "gate">) => isGateFlag(it) || isGateTitle(it);
/** Manual gate card without a time-gate (`until`/`window`) field (matches scripts/mc_gates.py is_undated_gate). */
export const isUndatedGate = (it: { t?: string; gate?: unknown; until?: string; window?: string }) =>
  isGate(it) && !String(it.until ?? "").trim() && !String(it.window ?? "").trim();
/** Parked by an owner choice: a backlog card that is not a gate. It is no open blocker (card mainblocker-backlog). */
export const parked = (it: BItem) => it.s === "backlog" && !isGate(it);

export function leafClass(it: BItem, now = Date.now()): RootClass {
  // Owner 2026-10-25 (needs-you-action-gate): "on the owner" only with a named owner action and not answered/queued.
  const act = typeof it.action === "string" && it.action.trim() !== "" && !it.queued;
  if (act && (it.s === "waiting" || it.s === "open")) return "owner";
  if (act && it.s === "blocked" && (it.q || it.src)) return "owner";
  // Answered (📨 queued) owner cards wait on the agent that took the answer, not on the owner.
  if (it.queued && it.s !== "done") return "bot";
  if (it.ext || untilHolds(it.until, now)) return "external";
  if (it.s === "running" || it.job) return "bot";
  return "unknown";
}

/** Blocker refs per card, resolved like the dashboard: id or card title (case-insensitive), plus reverse `blocks` edges. */
export function edges(items: BItem[]): Map<string, string[]> {
  const byTitle = new Map(items.filter((i) => i.t).map((i) => [i.t!.toLowerCase(), i.id]));
  const ids = new Set(items.map((i) => i.id));
  const resolve = (r: string) => (ids.has(r) ? r : byTitle.get(r.toLowerCase()) ?? r);
  const m = new Map<string, string[]>(items.map((i) => [i.id, list(i.blockedBy).map(resolve).filter((r) => r !== i.id)]));
  for (const i of items) for (const d of list(i.blocks).map(resolve)) if (d !== i.id && m.has(d) && !m.get(d)!.includes(i.id)) m.get(d)!.push(i.id);
  return m;
}

/** Open blockers of a card (refs to uncleared, unparked cards, or non-card refs). */
export function openRefs(it: BItem, byId: Map<string, BItem>, now = Date.now(), e = edges([...byId.values()])): string[] {
  return (e.get(it.id) ?? []).filter((r) => { const b = byId.get(r); return !b || (!cleared(b, now) && !parked(b)); });
}

/** `mc set <id> backlog` removes the link and writes this mark into the parent's note (kit/bin/mc drop_parked_links). */
const PARKED_MARK = /\[parked blocker removed: ([^\]\s]+)\]/g;
/**
 * Parked backlog cards a card names (shown as "🗃️ parked: <id>", never as a wait): its blocker refs, plus the ids in
 * mc's "[parked blocker removed: <id>]" note marks while that card is still parked.
 */
export function parkedRefs(it: BItem, byId: Map<string, BItem>, e = edges([...byId.values()])): string[] {
  const marked = [...String(it.n ?? "").matchAll(PARKED_MARK)].map((m) => m[1]!);
  return [...new Set([...(e.get(it.id) ?? []), ...marked])].filter((r) => { const b = byId.get(r); return !!b && b.s !== "done" && parked(b); });
}

/**
 * Every root leaf of `id`'s chain (deduplicated by leaf id). A card without open blockers is its own leaf.
 * A caller that loops over cards passes its own `e`: the default reads every card, so one build per card froze the bot
 * for seconds with 3,000 cards and Discord dropped the owner's taps (2026-12-27).
 */
export function roots(id: string, byId: Map<string, BItem>, now = Date.now(), e = edges([...byId.values()])): Leaf[] {
  const out = new Map<string, Leaf>();
  const walk = (cur: string, chain: string[], seen: Set<string>) => {
    const it = byId.get(cur);
    if (!it) {
      const c = refClass(cur) ?? "unknown";
      if (!out.has(cur)) out.set(cur, { cls: c, id: cur, chain });
      return;
    }
    const next = openRefs(it, byId, now, e);
    // A card with its own owner question (or time gate) is a leaf too, even when it also waits on other cards.
    const own = leafClass(it, now);
    if (!next.length || own === "owner" || own === "external") { if (!out.has(cur)) out.set(cur, { cls: own, id: cur, item: it, chain }); if (!next.length) return; }
    for (const r of next) {
      if (seen.has(r)) { if (!out.has(r)) out.set(r, { cls: "unknown", id: r, item: byId.get(r), chain: [...chain, r] }); continue; } // cycle
      walk(r, [...chain, r], new Set([...seen, r]));
    }
  };
  walk(id, [id], new Set([id]));
  return [...out.values()];
}

/** Cards blocked by another card or ref (open blockers), with their roots. */
export function blockedTracks(items: BItem[], now = Date.now()): { item: BItem; roots: Leaf[] }[] {
  const byId = new Map(items.map((i) => [i.id, i]));
  const e = edges(items);
  return items.filter((i) => i.s !== "done" && openRefs(i, byId, now, e).length).map((i) => ({ item: i, roots: roots(i.id, byId, now, e).filter((l) => l.chain.length > 1) }));
}

/** Owner root → cards it unblocks (directly or through a chain). A caller that has the tracks of `items` passes them: one search takes about 20 ms. */
export function ownerRoots(items: BItem[], tracks = blockedTracks(items)): { root: BItem; unblocks: BItem[] }[] {
  const m = new Map<string, { root: BItem; unblocks: BItem[] }>();
  for (const t of tracks) for (const l of t.roots) if (l.cls === "owner" && l.item) {
    const e = m.get(l.id) ?? { root: l.item, unblocks: [] };
    if (!e.unblocks.includes(t.item)) e.unblocks.push(t.item);
    m.set(l.id, e);
  }
  return [...m.values()];
}

/**
 * Transitive count of other unfinished, unparked cards blocked by each card over open (uncleared, unparked) edges.
 * A cleared or parked card reports 0; cycle-safe per-node BFS avoids double-counting diamonds or self.
 */
export function blocksCounts(items: BItem[], now = Date.now()): Map<string, number> {
  const byId = new Map(items.map((i) => [i.id, i]));
  const e = edges(items);
  const rev = new Map<string, Set<string>>();
  for (const i of items) {
    if (i.s === "done" || parked(i)) continue;
    for (const r of openRefs(i, byId, now, e)) {
      if (!byId.has(r)) continue;
      let s = rev.get(r);
      if (!s) { s = new Set<string>(); rev.set(r, s); }
      s.add(i.id);
    }
  }
  const counts = new Map<string, number>();
  for (const c of items) {
    if (cleared(c, now) || parked(c)) {
      counts.set(c.id, 0);
      continue;
    }
    const visited = new Set<string>();
    const queue = [c.id];
    while (queue.length) {
      const u = queue.shift()!;
      for (const d of rev.get(u) ?? []) {
        if (d !== c.id && !visited.has(d)) {
          visited.add(d);
          queue.push(d);
        }
      }
    }
    counts.set(c.id, visited.size);
  }
  return counts;
}
