/**
 * Cached disk readers for FIRSTMATE items, receipts, and rig bot unit counts.
 *
 * Extracted from `src/masterqueue.ts`. Uses a Git-style racily-clean timestamp window so
 * same-tick, same-byte-length in-place overwrites on coarse-tick filesystems never serve stale data.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { num, type FmCard, type Receipt } from "./masterqueue-types.ts";

export function botCounts(file = join(process.env.HOME ?? "", "Documents/reports/web/bots/counts.json")): { running: number; scheduled: number; down: number } | null {
  try {
    const raw: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const d = raw as { running?: number; scheduled?: number; down?: number };
    return { running: d.running ?? 0, scheduled: d.scheduled ?? 0, down: d.down ?? 0 };
  } catch {
    return null;
  }
}
export type DownUnit = { card: string; state: "healing" | "needs you" | "blocked" | "check" };
/** Down units with their tracker cards, written by self-healing-harness unitheal every 2 min (card unit-down-triage).
 *  null when missing, older than 10 min (the harness is not running) or holding a row it cannot read: then the line
 *  falls back to the plain bots-page count, so a bad file never hides a down unit. */
export function downUnits(now: number, file = join(process.env.HOME ?? "", "Documents/reports/web/bots/down.json")): DownUnit[] | null {
  try {
    const d: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (!d || typeof d !== "object" || !("at" in d) || !("units" in d) || typeof d.at !== "string" || !Array.isArray(d.units)) return null;
    if (!(now - Date.parse(d.at) <= 10 * 60_000)) return null;
    const rows: DownUnit[] = [];
    for (const u of d.units as unknown[]) {
      if (!(u && typeof u === "object" && "card" in u && "state" in u && typeof u.card === "string")) return null;
      // "needs a check" (card needs-you-state-e2e): the harness found no live owner menu for the unit.
      if (u.state === "needs a check") {
        rows.push({ card: u.card, state: "check" });
        continue;
      }
      if (u.state !== "healing" && u.state !== "needs you" && u.state !== "blocked") return null;
      rows.push({ card: u.card, state: u.state });
    }
    return rows;
  } catch {
    return null;
  }
}
/** Owner 2026-11-07 (card unit-down-triage): "⚠️ N down" says what the down units' cards are doing (🩹 healing /
 *  ✍️ needs you / ⛔ blocked) and links those cards (dashboard tag unit-down). The unitheal list (2 min old at most)
 *  wins for the breakdown; the count is the larger of both, so a unit unitheal does not track (yet) still shows. */

const READ_CACHE_MAX = 16;

/** Coarse-tick safety window (Git racily-clean rule) so same-tick, same-byte-length overwrites never serve stale cache. */
const RACILY_CLEAN_NS = 25_000_000n;

function fileSig(path: string): { sig: string; racy: boolean } {
  const st = statSync(path, { bigint: true });
  const nowNs = BigInt(Date.now()) * 1_000_000n;
  const newestNs = st.mtimeNs > st.ctimeNs ? st.mtimeNs : st.ctimeNs;
  const racy = nowNs - newestNs < RACILY_CLEAN_NS;
  return { sig: `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`, racy };
}

function fifoSet<K, V>(map: Map<K, V>, key: K, val: V, max = READ_CACHE_MAX): void {
  if (!map.has(key) && map.size >= max) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, val);
}

type CardsCacheEntry = { sig: string; racy: boolean; cards: FmCard[] };
const cardsCache = new Map<string, CardsCacheEntry>();

export function readCards(file: string): FmCard[] | null {
  const key = resolve(file);
  try {
    // Stat before reading so a concurrent write can never be cached under a newer signature.
    const { sig, racy } = fileSig(key);
    const hit = cardsCache.get(key);
    if (hit && !racy && !hit.racy && hit.sig === sig) return hit.cards.slice();
    const d = JSON.parse(readFileSync(key, "utf8")) as { items?: unknown };
    if (!Array.isArray(d.items)) {
      cardsCache.delete(key);
      return null;
    }
    const cards = (d.items as FmCard[]).filter((x) => x && typeof x.id === "string");
    fifoSet(cardsCache, key, { sig, racy, cards });
    return cards.slice();
  } catch {
    cardsCache.delete(key);
    return null;
  }
}

type ReceiptFileEntry = { sig: string; racy: boolean; key: string; receipt: Receipt };
type ReceiptsDirCache = { files: Map<string, ReceiptFileEntry>; out: Map<string, Receipt> };
const receiptsCache = new Map<string, ReceiptsDirCache>();

/** Newest receipt per card (receipts/<card>.json). */
export function readReceipts(dir: string): Map<string, Receipt> {
  const dirKey = resolve(dir);
  let names: string[] = [];
  try {
    names = readdirSync(dirKey).filter((f) => f.endsWith(".json"));
  } catch {
    receiptsCache.delete(dirKey);
    return new Map<string, Receipt>();
  }
  const existing = receiptsCache.get(dirKey);
  const files = existing?.files ?? new Map<string, ReceiptFileEntry>();
  let dirty = !existing;
  const seen = new Set<string>();
  for (const f of names) {
    seen.add(f);
    const full = join(dirKey, f);
    try {
      // Stat before reading so a concurrent write can never be cached under a newer signature.
      const { sig, racy } = fileSig(full);
      const prev = files.get(f);
      if (prev && !racy && !prev.racy && prev.sig === sig) continue;
      const parsed: unknown = JSON.parse(readFileSync(full, "utf8"));
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        if (files.delete(f)) dirty = true;
        continue;
      }
      const r = parsed as Receipt;
      const key = typeof r.card === "string" && r.card.length > 0 ? r.card : f.slice(0, -5);
      files.set(f, { sig, racy, key, receipt: { ...r, file: f } }); // the why link opens this file
      dirty = true;
    } catch {
      // Evict stale receipt if a previously valid file became unreadable/corrupt; ignore persistent bad files.
      if (files.delete(f)) dirty = true;
    }
  }
  for (const f of files.keys()) {
    if (!seen.has(f)) {
      files.delete(f);
      dirty = true;
    }
  }
  if (!dirty && existing) return new Map(existing.out);
  const out = new Map<string, Receipt>();
  for (const f of names) {
    const fe = files.get(f);
    if (!fe) continue;
    // Two files can name one card: keep the newest (readdir order is arbitrary).
    const had = out.get(fe.key);
    if (!had || num(fe.receipt.tsMs) >= num(had.tsMs)) out.set(fe.key, fe.receipt);
  }
  fifoSet(receiptsCache, dirKey, { files, out });
  return new Map(out);
}

