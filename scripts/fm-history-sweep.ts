// One-time FIRSTMATE history sweep (owner 2026-11-14, card fm-clean-channel,
// https://discord.com/channels/1450000000008388608/1450000000025165824/1450000000729808896; mode chosen:
// "📦 Archive first, then delete", https://discord.com/channels/1450000000008388608/1450000000713031680/1450000000734003200).
// The live cleaner only handles messages posted after fm-clean/since.txt; this handles the OLD ones. Rules: src/fmhistory.ts
// (menus, alerts, boards, pins, card links and other authors always stay).
// --archive <channelId>: a message without a copy is first posted to that channel (silent, no pings, files re-uploaded),
// then deleted. Without it only messages that already have a copy go. Every delete is written to the fm-clean ledger
// (fsync, copy link) BEFORE the Discord delete. Dry run by default.
// Usage: bun scripts/fm-history-sweep.ts [--archive <channelId>] [--apply] [--limit N] [--out plan.json] [--rescan]
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FIRSTMATE_CHANNEL_ID, FM_DIR, GUILD_ID, OWNER_ID, STATE_DIR } from "../src/config.ts";
import { Ledger, writeDeletedPage, type Entry } from "../src/channels/fmclean.ts";
import { archiveParts, cardLinks, planSweep, type HMsg, type HRow } from "../src/channels/fmhistory.ts";
import { systemNoteKind } from "../src/channels/fmsystem.ts";
import { openMenuMsgIds } from "../src/board/needsyou.ts";
import { isMasterBoard } from "../src/board/masterqueue.ts";
import { loadQueueState } from "../src/board/queuestate.ts";

// Card fm-no-deletes-all (owner 2026-11-22): "No more deleting at FIRSTMATE." --apply deletes FIRSTMATE messages, so it refuses before any copy, relink or ledger write.
if (process.argv.includes("--apply")) { console.error("fm-history-sweep: --apply refused: FIRSTMATE keeps every message (card fm-no-deletes-all)"); process.exit(2); }
const env = readFileSync(`${process.env.HOME}/.config/omp-discord/bot.env`, "utf8");
const tok = env.match(/DISCORD_BOT_TOKEN=(.+)/)?.[1]?.trim().replace(/^["']|["']$/g, "");
const AUTH = `Bot ${tok}`;
const arg = (k: string) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : undefined; };
const apply = process.argv.includes("--apply");
const limit = Number(arg("--limit") ?? Infinity);
if (Number.isNaN(limit) || limit < 0) throw new Error("--limit needs a number >= 0");
const archiveCh = arg("--archive");
const out = arg("--out");
const FM = FIRSTMATE_CHANNEL_ID;
const CLEAN = join(STATE_DIR, "fm-clean");
const COPIES = join(CLEAN, "history-copies.json");
const since = Number(readFileSync(join(CLEAN, "since.txt"), "utf8").trim());
const SILENT = 4 | 4096; // SUPPRESS_EMBEDS | SUPPRESS_NOTIFICATIONS: the archive never pings or unfurls

type Ch = { id: string; type: number };

/** One Discord call; waits out 429s and empty rate-limit buckets (no fixed sleeps, no burst). */
async function api(path: string, init: RequestInit = {}): Promise<Response> {
  for (;;) {
    const r = await fetch(`https://discord.com/api/v10${path}`, { ...init, headers: { Authorization: AUTH, ...(init.headers ?? {}) } });
    if (r.status === 429) {
      const j = (await r.json().catch(() => ({}))) as { retry_after?: number };
      await Bun.sleep(Math.ceil((j.retry_after ?? 2) * 1000) + 250);
      continue;
    }
    if (r.headers.get("x-ratelimit-remaining") === "0") await Bun.sleep(Math.ceil(Number(r.headers.get("x-ratelimit-reset-after") ?? 1) * 1000) + 100);
    return r;
  }
}
const get = async <T>(p: string): Promise<T | null> => { const r = await api(p); return r.ok ? ((await r.json()) as T) : null; };
async function history(ch: string, stopAt = 0): Promise<HMsg[]> {
  const all: HMsg[] = [];
  for (let before = ""; ;) {
    const page = await get<HMsg[]>(`/channels/${ch}/messages?limit=100${before ? `&before=${before}` : ""}`);
    if (!page) throw new Error(`history ${ch}: a page failed to load`); // a gap would make present ids look deleted
    if (!page.length) break;
    all.push(...page);
    before = page[page.length - 1]!.id;
    if (Date.parse(page[page.length - 1]!.timestamp) < stopAt) break;
  }
  return all;
}

/** FIRSTMATE id -> copy link, from stack threads and job channels; cached (scan takes ~15 min). */
async function scanCopies(me: string, oldest: number): Promise<Map<string, string>> {
  if (existsSync(COPIES) && !process.argv.includes("--rescan")) return new Map(Object.entries(JSON.parse(readFileSync(COPIES, "utf8")) as Record<string, string>));
  const chans = ((await get<Ch[]>(`/guilds/${GUILD_ID}/channels`)) ?? []).filter((c) => c.type === 0 && c.id !== FM && c.id !== archiveCh);
  const threads = (await get<{ threads: Ch[] }>(`/guilds/${GUILD_ID}/threads/active`))?.threads ?? [];
  for (const c of chans) threads.push(...((await get<{ threads: Ch[] }>(`/channels/${c.id}/threads/archived/public?limit=100`))?.threads ?? []));
  const linkRe = new RegExp(`channels/${GUILD_ID}/${FM}/(\\d+)`, "g");
  const copyOf = new Map<string, string>();
  const all = [...chans, ...threads];
  console.error(JSON.stringify({ rescan: "start", channels: all.length }));
  for (const [i, c] of all.entries()) {
    if (i % 10 === 0) console.error(JSON.stringify({ rescan: i, of: all.length, copies: copyOf.size })); // progress: a full scan takes ~15 min
    for (const m of await history(c.id, oldest - 86_400_000)) {
      if (m.author?.id !== me) continue;
      for (const x of (m.content ?? "").matchAll(linkRe)) if (!copyOf.has(x[1]!)) copyOf.set(x[1]!, `https://discord.com/channels/${GUILD_ID}/${c.id}/${m.id}`);
    }
  }
  writeFileSync(COPIES, JSON.stringify(Object.fromEntries(copyOf)), { mode: 0o600 });
  return copyOf;
}

/** Post one archived message (text parts; files re-uploaded on the first part). Returns the first part's link. */
async function archiveOne(m: HMsg): Promise<string | null> {
  const parts = archiveParts(m, OWNER_ID);
  const files: { name: string; blob: Blob }[] = [];
  const skipped: string[] = [];
  for (const a of m.attachments ?? []) {
    const r = a.size <= 10 * 1048576 ? await fetch(a.url).catch(() => null) : null;
    if (r?.ok) files.push({ name: a.filename, blob: await r.blob() });
    else skipped.push(a.filename);
  }
  if (skipped.length) parts[parts.length - 1] += `\n(file not kept: ${skipped.join(", ")})`;
  let first: string | null = null;
  const posted: string[] = [];
  for (const [i, text] of parts.entries()) {
    const payload = { content: text, flags: SILENT, allowed_mentions: { parse: [] } };
    let init: RequestInit;
    if (i === 0 && files.length) {
      const fd = new FormData();
      fd.append("payload_json", JSON.stringify(payload));
      files.slice(0, 10).forEach((f, n) => fd.append(`files[${n}]`, f.blob, f.name));
      init = { method: "POST", body: fd };
    } else init = { method: "POST", body: JSON.stringify(payload), headers: { "Content-Type": "application/json" } };
    const r = await api(`/channels/${archiveCh}/messages`, init);
    if (!r.ok) {
      // A partial copy is removed again: the original stays, and the next run archives it whole (no duplicates).
      for (const id of posted) await api(`/channels/${archiveCh}/messages/${id}`, { method: "DELETE" });
      return null;
    }
    const j = (await r.json()) as { id: string };
    posted.push(j.id);
    first ??= `https://discord.com/channels/${GUILD_ID}/${archiveCh}/${j.id}`;
  }
  return first;
}

async function main() {
  const me = (await get<{ id: string }>("/users/@me"))!.id;
  const fm = await history(FM); // newest first
  const ledger0 = new Ledger(join(CLEAN, "ledger.jsonl"));
  // Old messages, plus system notes posted after since that the live cleaner never tracked (card fm-history-sweep-2).
  // --all (owner 2026-11-15, msg 1450000000805306368): every message is planned; only the live Master queue, open asks,
  // live controls, the archive thread starter and the last 30 min stay.
  const all = process.argv.includes("--all");
  if (all && !archiveCh) throw new Error("--all needs --archive");
  const old = fm.filter((m) => all || Date.parse(m.timestamp) < since || (systemNoteKind(m.content ?? "") && !ledger0.get(m.id))).reverse();
  if (!old.length) return console.log(JSON.stringify({ apply, old: 0 }));
  const ledger = ledger0;
  const copyOf = await scanCopies(me, Date.parse(old[0]!.timestamp));
  // Resume: a sweep entry that was archived but not deleted keeps its copy and is deleted now.
  const inLedger = new Set<string>();
  for (const e of ledger.all()) {
    if (e.held === "history-sweep" && e.state !== "deleted" && e.copyUrl) copyOf.set(e.id, e.copyUrl);
    else inLedger.add(e.id);
  }
  // --relink (card fm-history-sweep-2): a card src/q link moves to the archive copy before the delete, as the live
  // cleaner does. Links in other card fields and open menus always keep the message.
  const relink = process.argv.includes("--relink") || all;
  const itemsFile = join(FM_DIR, "items.json");
  const readItems = (): Record<string, unknown>[] | null => {
    try {
      const d: unknown = JSON.parse(readFileSync(itemsFile, "utf8"));
      return d && typeof d === "object" && "items" in d && Array.isArray(d.items) ? d.items.filter((x): x is Record<string, unknown> => !!x && typeof x === "object") : null;
    } catch { return null; }
  };
  const items = readItems();
  if (!items) throw new Error("items.json unreadable");
  const links = cardLinks(items, FM, all);
  // --all: card links do not keep a message (src/q move to the copy; other fields keep the old link, the 🗂️ deleted page
  // maps it to the copy).
  const linked = new Set<string>(all ? [] : links.hard);
  if (!relink && !all) for (const id of links.movable.keys()) linked.add(id);
  const asks = join(STATE_DIR, "asks.json");
  if (existsSync(asks)) {
    for (const id of openMenuMsgIds(asks)) linked.add(id);
    // Every message of a set that is not fully answered (question text parts, head, source) stays with its buttons.
    const raw: unknown = JSON.parse(readFileSync(asks, "utf8"));
    const sets = raw && typeof raw === "object" && "sets" in raw && Array.isArray(raw.sets) ? raw.sets : [];
    for (const st of sets) {
      if (!st || typeof st !== "object" || ("answered" in st && st.answered) || ("cancelled" in st && st.cancelled)) continue;
      for (const x of JSON.stringify(st).matchAll(/\b\d{17,20}\b/g)) linked.add(x[0]);
    }
  }

  // --dead-controls: Stop of a job not in the saved queue, ps of a pane herdr no longer lists, Crown login while Crown is OFF.
  let deadControl: ((id: string, at: number, text: string) => boolean) | undefined;
  if (process.argv.includes("--dead-controls")) {
    const live = new Set(loadQueueState(STATE_DIR).jobs.map((j) => String(j.id)));
    const panesOut = Bun.spawnSync(["herdr", "pane", "list"]);
    if (panesOut.exitCode !== 0) throw new Error("herdr pane list failed: no pane state, no dead controls");
    const panes = new Set([...panesOut.stdout.toString().matchAll(/"pane_id":"([^"]+)"/g)].map((x) => x[1]!));
    if (!panes.size) throw new Error("herdr listed no panes: dead-control check stopped (fail closed)");
    const crownOff = (() => { try { return readFileSync(join(process.env.HOME!, ".config", "crown", "enabled"), "utf8").trim() === "off"; } catch { return false; } })();
    // A job-route menu lives in bot memory only: one posted before the bot's last start is dead.
    const started = Date.parse(Bun.spawnSync(["systemctl", "--user", "show", "omp-discord-bot", "-p", "ActiveEnterTimestamp", "--value"]).stdout.toString().trim());
    deadControl = (id, at, text) => {
      if (id.startsWith("jobroute:")) return Number.isFinite(started) && at < started;
      const [k, a, b] = id.split(":");
      if (k === "stop") return !!a && /^\d+$/.test(a) && !live.has(a);
      if (k === "ps" && a === "rig" && !!b && !panes.has(id.slice("ps:rig:".length))) return true;
      if (k === "ps" && /^✅ \*\*[^*]+\*\* · turn finished/u.test(text)) return true; // a finished turn's row: the live turn has its own Stop
      if (k === "approve") {
        // Live only while its pending entry exists and has not expired.
        try {
          const e: unknown = JSON.parse(readFileSync(join(STATE_DIR, "approvals", "pending", `${a}.json`), "utf8"));
          return !(e && typeof e === "object" && "expiresAt" in e && typeof e.expiresAt === "number" && e.expiresAt >= Date.now());
        } catch { return true; }
      }
      if (k === "crownlogin") return crownOff;
      // Owner 2026-11-15: copy blocks and old blinds panels older than a day are dead copies (posted again when needed).
      // A pane Stop is never aged out: the pane may run a long job (checked above against herdr only).
      if (["fm-send", "blind"].includes(k!) && Date.now() - at > 86_400_000) return true;
      return false;
    };
  }
  // The live Master queue: its first page (the newest message that starts with the head) and every board page after it.
  const liveBoard = new Set<string>();
  const headAt = fm.findIndex((m) => m.author?.id === me && /^(?:━+\n)?📋 \*\*Master queue\*\*/u.test(m.content ?? "")); // the head page (pages after it only link back)
  if (headAt >= 0) for (const m of fm.slice(0, headAt + 1)) if (m.author?.id === me && isMasterBoard(m.content ?? "")) liveBoard.add(m.id);
  const allCtx = all ? { liveBoard, keepIds: new Set([archiveCh!]), keepAfter: Date.now() - 30 * 60_000 } : undefined;
  if (all && !liveBoard.size) throw new Error("--all: the live Master queue was not found; nothing is deleted");
  const rows = planSweep(old, { me, owner: OWNER_ID, copyOf, linked, inLedger, archive: !!archiveCh, present: new Set(fm.map((m) => m.id)), deadControl, all: allCtx });
  const counts: Record<string, number> = {};
  for (const r of rows) { const k = `${r.type}:${r.action}${r.archive ? "+archive" : ""}${r.reason ? `:${r.reason}` : ""}`; counts[k] = (counts[k] ?? 0) + 1; }
  if (out) writeFileSync(out, JSON.stringify({ since, old: old.length, copies: copyOf.size, counts, rows }, null, 1));
  console.log(JSON.stringify({ apply, archive: archiveCh ?? null, old: old.length, copiesFound: copyOf.size, counts }));
  if (!apply) return;

  const byId = new Map(old.map((m) => [m.id, m]));
  let done = 0, archived = 0, failed = 0;
  const kept = new Set<string>(); // owner messages that stayed (failure or --limit): their answers stay too
  for (const r of rows.filter((x): x is HRow => x.action === "delete")) {
    if (r.replyTo && kept.has(r.replyTo)) { kept.add(r.id); continue; }
    if (done >= limit) { kept.add(r.id); continue; }
    let copyUrl = r.copyUrl;
    if (r.archive) {
      copyUrl = (await archiveOne(byId.get(r.id)!)) ?? undefined;
      if (!copyUrl) { failed++; kept.add(r.id); console.error(`archive failed ${r.id}`); continue; }
      archived++;
    }
    const moves = relink ? links.movable.get(r.id) : undefined;
    if (moves && !copyUrl) { kept.add(r.id); continue; } // a card link moves only to a real copy
    if (moves && copyUrl) {
      for (const mv of moves) {
        const args = mv.field === "q" ? ["q", mv.card, copyUrl] : ["field", mv.card, "src", copyUrl];
        // FM_LINK_REPAIR (card sweep-card-audit-1115): a link move keeps cts/by, so old cards do not look new.
        try { Bun.spawnSync(["fm", ...args], { env: { ...process.env, FM_BY: "bot:fm-history-sweep", FM_LINK_REPAIR: "1" } }); } catch {} // read-back below decides
      }
      const after = readItems();
      if (!after || cardLinks(after, FM, all).movable.has(r.id) || (!all && cardLinks(after, FM).hard.has(r.id))) {
        // Record the copy so the next run reuses it (no duplicate archive post).
        ledger.put({ v: 1, id: r.id, kind: r.type === "owner" ? "owner-routed" : "quick-answer", state: "held", held: "history-sweep", channelId: FM, at: Date.now(), copyUrl, error: "relink" });
        failed++; kept.add(r.id); console.error(`relink failed ${r.id}`); continue;
      }
    }
    const e: Entry = { v: 1, id: r.id, kind: r.type === "owner" ? "owner-routed" : "quick-answer", state: "pending", channelId: FM, at: Date.now(),
      held: "history-sweep", pairId: r.replyTo ?? r.id, ...(copyUrl ? { copyUrl } : {}) };
    ledger.put(e); // write-ahead: a write error throws and stops before the delete
    const res = await api(`/channels/${FM}/messages/${r.id}`, { method: "DELETE" });
    if (res.ok || res.status === 404) { ledger.put({ ...e, state: "deleted", deletedAt: Date.now() }); done++; }
    else { ledger.put({ ...e, state: "held", error: `delete ${res.status}` }); failed++; kept.add(r.id); }
    if (done % 100 === 0 && done) console.log(JSON.stringify({ progress: done, archived, failed }));
  }
  writeDeletedPage(join(FM_DIR, "deleted", "index.html"), new Ledger(join(CLEAN, "ledger.jsonl")).all());
  console.log(JSON.stringify({ deleted: done, archived, failed }));
}
main();
