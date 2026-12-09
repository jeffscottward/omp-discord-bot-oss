// Auto file-area claims (card agenttrail-file-claims): every path a worker writes (PostToolUse files_written on /hook)
// is pinned to its card in <FM_DIR>/filewrites.json, cumulative per card. runfeed.json keeps only the last 8 paths for
// display; this store keeps all of them. fm_coord.py reads it as auto claims: `fm board` / `fm claims` show them, and
// fm-coord warns (stack thread, both job panes, card coord field) when two running cards wrote the same repo path.
// A path is keyed by repo + repo-relative path, so two worktrees of one repo map to the same key.
import { existsSync, readFileSync, renameSync, type Stats, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { cardForPane, type FeedEntry, type HookEvent, recordHook } from "../jobs/runfeed.ts";

export interface Write { path: string; first: number; ts: number; n: number }
export interface CardWrites { pane: string; ts: number; files: Record<string, Write> }
export interface Writes { updated: number; cards: Record<string, CardWrites> }

export const MAX_PATHS = 300;
export const MAX_CARDS = 200;
export const MAX_AGE_MS = 14 * 24 * 3600_000;

// Positive results only, for 10 min: a folder git-inited or cloned later, or a reused worktree path, is seen again.
const gitCache = new Map<string, { at: number; out: { root: string; repo: string } }>();
const GIT_CACHE_MS = 10 * 60_000;

/** The git checkout that holds `dir` and its repo name; a worktree gets its main checkout's name. Null outside git. */
export function gitRepoOf(dir: string, now = Date.now()): { root: string; repo: string } | null {
  const hit = gitCache.get(dir);
  if (hit && now - hit.at < GIT_CACHE_MS) return hit.out;
  let out: { root: string; repo: string } | null = null;
  const dotgit = join(dir, ".git");
  let st: Stats | undefined;
  try { st = statSync(dotgit); } catch {}
  if (st?.isDirectory()) out = { root: dir, repo: basename(dir) };
  else if (st?.isFile()) {
    // worktree: "gitdir: <main>/.git/worktrees/<name>" (bare repo: <repo>.git/worktrees/<name>); a submodule's
    // gitdir (.git/modules/...) keeps its own folder name
    let main = dir;
    try {
      const m = /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(dotgit, "utf8"));
      const wt = m && /^(.*?)(?:[\\/]\.git|\.git)?[\\/]worktrees[\\/][^\\/]+[\\/]?$/.exec(resolve(dir, m[1]!));
      if (wt) main = wt[1]!;
    } catch {}
    out = { root: dir, repo: basename(main) };
  } else {
    const up = dirname(dir);
    out = up === dir ? null : gitRepoOf(up, now);
  }
  if (gitCache.size > 5000) gitCache.clear();
  if (out) gitCache.set(dir, { at: now, out });
  else gitCache.delete(dir);
  return out;
}

/** Absolute path of one files_written entry, or null when it is not a real rig file (scratch, internal URL). */
export function absPath(p: string, cwd?: string, home = homedir()): string | null {
  const t = p.trim();
  if (!t || t.includes("://") || t.includes("\0")) return null;
  const x = t === "~" ? home : t.startsWith("~/") ? join(home, t.slice(2)) : t;
  if (!isAbsolute(x) && !cwd) return null; // a relative path from an old extension without cwd: unknown base
  const a = resolve(cwd ?? "/", x);
  const tmp = resolve(tmpdir());
  if (a === "/tmp" || a.startsWith("/tmp/") || a === tmp || a.startsWith(tmp + sep)) return null;
  return a;
}

/** fm_coord resource for an absolute path: file:<repo>:<repo path>; outside git file:home:<path under ~> or file:root:<path>. */
export function resourceFor(abs: string, home = homedir(), repoOf = gitRepoOf): string {
  const g = repoOf(dirname(abs));
  if (g) return `file:${g.repo.toLowerCase()}:${relative(g.root, abs)}`;
  // Boat VMs check out repos under /home/user/work/<repo>/<rel> (Finding #9): map directly so fm-coord detects collisions with rig checkouts.
  const boatWork = abs.match(/^\/home\/user\/work\/([^/]+)\/(.+)$/);
  if (boatWork) return `file:${boatWork[1]!.toLowerCase()}:${boatWork[2]!}`;
  const h = relative(home, abs);
  if (h && !h.startsWith("..") && !isAbsolute(h)) return `file:home:${h}`;
  return `file:root:${abs.replace(/^\/+/, "")}`;
}

/** Pure: the store after one card wrote `paths` (absolute). Keeps the newest MAX_PATHS per card and MAX_CARDS cards. */
export function applyWrites(w: Writes, card: string, pane: string | undefined, paths: string[], now = Date.now(), toRes = resourceFor): Writes {
  const prev = Object.hasOwn(w.cards, card) ? w.cards[card]! : { pane: "", ts: 0, files: {} };
  const files = { ...prev.files };
  for (const p of paths) {
    const r = toRes(p);
    const o = Object.hasOwn(files, r) ? files[r]! : undefined;
    files[r] = { path: p, first: o?.first ?? now, ts: now, n: (o?.n ?? 0) + 1 };
  }
  const keys = Object.keys(files);
  if (keys.length > MAX_PATHS) keys.sort((a, b) => files[a]!.ts - files[b]!.ts).slice(0, keys.length - MAX_PATHS).forEach(k => delete files[k]);
  const cards: Record<string, CardWrites> = { ...w.cards, [card]: { pane: pane || prev.pane, ts: now, files } };
  for (const k of Object.keys(cards)) if (now - cards[k]!.ts > MAX_AGE_MS) delete cards[k];
  const ids = Object.keys(cards);
  if (ids.length > MAX_CARDS) ids.sort((a, b) => cards[a]!.ts - cards[b]!.ts).slice(0, ids.length - MAX_CARDS).forEach(k => delete cards[k]);
  return { updated: now, cards };
}

export function loadWrites(file: string): Writes {
  try {
    if (existsSync(file)) {
      const f = JSON.parse(readFileSync(file, "utf8"));
      if (f && f.cards && typeof f.cards === "object") {
        const cards: Record<string, CardWrites> = {};
        for (const [k, v] of Object.entries(f.cards as Record<string, CardWrites>))
          if (v && v.files && typeof v.files === "object" && typeof v.ts === "number") cards[k] = { pane: String(v.pane ?? ""), ts: v.ts, files: v.files };
        return { updated: Number(f.updated) || 0, cards };
      }
    }
  } catch {}
  return { updated: 0, cards: {} };
}

/** Store the written files of one PostToolUse. Returns the card's resources written now (empty: nothing to store). */
export function recordWrites(file: string, card: string, e: { pane?: string; cwd?: string; files_written?: string[] }, now = Date.now()): string[] {
  const paths = [...new Set((e.files_written ?? []).map(p => absPath(p, e.cwd)).filter((p): p is string => !!p))];
  if (!paths.length) return [];
  const w = applyWrites(loadWrites(file), card, e.pane, paths, now);
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(w));
  renameSync(tmp, file);
  return paths.map(p => resourceFor(p));
}

/** POST /hook: the run feed entry (<fmDir>/runfeed.json) plus, on PostToolUse, the card's written paths in
 * filewrites.json next to the items file (where fm_coord.writes_path reads it). Null = no open card for the pane. */
export function onHook(fmDir: string, itemsFile: string, e: HookEvent, now = Date.now()): FeedEntry | null {
  const card = e.card ?? (e.pane ? cardForPane(itemsFile, e.pane) : null);
  if (!card) return null;
  const entry = recordHook(join(fmDir, "runfeed.json"), itemsFile, { ...e, card }, now);
  if (e.event === "PostToolUse" && e.files_written?.length) recordWrites(join(dirname(itemsFile), "filewrites.json"), card, e, now);
  return entry;
}
