/**
 * Card ux-button-janitor (owner 2026-11-12, Discord UX audit group F): at startup and every hour the bot removes the
 * buttons that can no longer do anything:
 * - question menus of closed sets (asks.json `closed`: their `messageIds` and `partIds`),
 * - "Approval needed" messages whose approval is no longer pending (approvals/posted/<id>.json `url`),
 * - secret-form messages listed in secret-forms.json whose form is no longer open.
 *
 * Every message id comes from the bot's own records, never from a text search. Buttons that stay on a closed message
 * on purpose are kept: 🗑️ Delete message (cancelled menu) and 🔁 Ask again (expired menu). A disabled button (denied
 * menu) is not live and stays too. An expired menu whose own "Ask again" edit failed gets that row now instead of a
 * bare strip. A set closed in the last JANITOR_GRACE_MS is left to the flow that closed it (cancel, copy close, late
 * tap still editing).
 *
 * No Discord client and no global state here: records, "fetch one message" and "edit one message" are passed in, so
 * test/buttonjanitor.test.ts covers the sweep without Discord. A message once found clean, stripped or deleted is
 * listed in a small state file and not fetched again; one that keeps failing is given up after JANITOR_MAX_TRIES passes.
 */
import { chmodSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { ASK_AGAIN_PREFIX, ASK_DELETE_PREFIX, AUTODEC_PREFIX } from "./askrows.ts";
import { withoutWaitLine, type StackJobRecord } from "../mirror/stackjobs.ts";

export type JanitorKind = "ask" | "approval" | "secret-form" | "stack-job";

export interface JanitorTarget {
  kind: JanitorKind;
  channelId: string;
  messageId: string;
  /** Ask set id, approval id or secret-form message id (for the log and the 🔁 Ask again button). */
  ref: string;
  /** Ask menu of an expired set: it gets the 🔁 Ask again row instead of a bare strip. */
  expired?: boolean;
  /** Line to add instead of JANITOR_LINES (a withdrawn approval names its reason). */
  line?: string;
  /** Mention of the channel a stack-job pane got after its notice: the notice says so instead of "Ended". */
  nowChannel?: string;
}

/** Custom-id prefixes of buttons a closed message keeps on purpose. */
// Card decided-line-reverse-button (owner 2026-11-25): an auto-decided set is closed at once, but its 🤖 line keeps ↩️ Reverse.
export const KEEP_PREFIXES = [ASK_DELETE_PREFIX, ASK_AGAIN_PREFIX, AUTODEC_PREFIX] as const;

/** The line added to a message whose buttons were removed. */
export const JANITOR_LINES: Record<JanitorKind, string> = {
  ask: "-# ⌛ Closed: this question is no longer open.",
  approval: "-# ⌛ Closed: this approval is no longer pending.",
  // Neutral on purpose: the form may have expired or its secret may have been saved (and the receipt edit failed).
  "secret-form": "-# ⌛ This form link no longer works.",
  "stack-job": "-# ✅ Ended: this job is no longer running.",
};
/** Same wording as editExpiredMenus in main.ts, without the age (the janitor does not know when the owner saw it). */
export const EXPIRED_LINE = "⌛ Expired (not answered) · tap 🔁 Ask again for a fresh menu.";
/** Card discord-closed-menu-reply: a close-by-request reason naming a test; such a never-answered menu is deleted, not stripped. */
export const TEST_CLOSE_REASON = /\b(e2e|tests?|testing|drills?)\b.*\bmenus?\b|^\s*(e2e|test|drill)\b/i;

/** A set closed this recently is left alone: the flow that closed it may still be editing its menus. */
export const JANITOR_GRACE_MS = 10 * 60_000;
/** Passes (one an hour) a message may fail before the janitor stops trying it. */
export const JANITOR_MAX_TRIES = 6;
/** Discord error codes that mean the message is gone for good: unknown channel, unknown message. */
export const GONE_CODES = new Set([10003, 10008]);
/** Discord error code for an edit in an archived thread. */
export const THREAD_ARCHIVED = 50083;

/** API-JSON form of a message component (discord.js components are turned into it with `toJSON()`). */
export type Comp = { type?: number; style?: number; custom_id?: string; label?: string; emoji?: { name?: string }; disabled?: boolean | null; components?: Comp[] };

function toApi(c: unknown): Comp {
  const json = c && typeof c === "object" && "toJSON" in c && typeof c.toJSON === "function" ? c.toJSON() : c;
  // Discord's own component JSON (from the API or from discord.js toJSON): read only the fields above, all optional.
  const comp: Comp = json && typeof json === "object" ? json : {};
  return comp;
}

const isKeep = (c: Comp): boolean => !!c.custom_id && KEEP_PREFIXES.some((p) => c.custom_id!.startsWith(p));

/**
 * The rows of a message after the sweep, or null when nothing is stale (no enabled button except the kept ones).
 * The kept rows hold only the kept buttons; rows left empty are dropped.
 */
export function strippedRows(rows: readonly unknown[]): Comp[] | null {
  const api = rows.map(toApi);
  const stale = api.some((r) => (r.components ?? [r]).some((c) => !c.disabled && !isKeep(c)));
  if (!stale) return null;
  return api
    .map((r) => (r.components ? { ...r, components: r.components.filter(isKeep) } : isKeep(r) ? r : null))
    .filter((r): r is Comp => !!r && (!r.components || r.components.length > 0));
}

/**
 * Remove only the component matching `customId` from `rows` (keeping sibling buttons such as Scrollback/Inspect
 * intact), dropping rows left empty. Returns null when `customId` is not present.
 */
export function stripButtonById(rows: readonly unknown[], customId: string): Comp[] | null {
  if (!customId) return null;
  const api = rows.map(toApi);
  let removed = false;
  const keep = (c: Comp): boolean => {
    if (c.custom_id === customId) {
      removed = true;
      return false;
    }
    return true;
  };
  const next = api
    .map((r) => (r.components ? { ...r, components: r.components.filter(keep) } : keep(r) ? r : null))
    .filter((r): r is Comp => !!r && (!r.components || r.components.length > 0));
  return removed ? next : null;
}

/** `content` with `line` added on its own line (once), shortened so the whole stays within 2000 characters. */
export function withLine(content: string, line: string): string {
  if (content.includes(line)) return content;
  // Array.from counts code points, so the cut never splits an emoji's surrogate pair.
  const room = 2000 - line.length - 1;
  const head = content.length > room ? Array.from(content.slice(0, room)).slice(0, -1).join("") : content;
  return `${head}\n${line}`;
}

export interface JanitorRecords {
  /** Closed ask sets (asks.json `closed`). */
  closedSets: { setId: string; channelId: string; reason: string; closedAt: number; edited?: boolean; messageIds?: Record<string, string>; partIds?: string[] }[];
  /** Messages of open sets: never touched (a message id shared with an open set stays live). */
  openMessageIds: Set<string>;
  /** Approval records (approvals/posted/*.json). */
  posted: { id: string; url?: string; line?: string }[];
  isPending: (id: string) => boolean;
  /** secret-forms.json. */
  secretForms: { channelId: string; messageId: string }[];
  /** Message ids of forms still open (waiting drops). */
  liveForms: Set<string>;
  /** Fallback `/stack-job` messages carrying a `❌ Stop` button (stack-jobs.json). */
  stackJobs?: readonly StackJobRecord[];
  /** Return true while the tracked `/stack-job` pane is still running (or inside its startup grace window). */
  isStackJobLive?: (job: StackJobRecord) => boolean;
  /** Mention of the job's own channel, or null while it has none (a thread does not count). */
  stackJobChannel?: (job: StackJobRecord) => string | null;
  /** Message ids already handled by an earlier sweep. */
  done: Set<string>;
  now?: number;
}

/** Channel and message id of a Discord message URL (guild or DM). */
export function messageRef(url: string | undefined): { channelId: string; messageId: string } | null {
  const m = url?.match(/discord\.com\/channels\/(?:\d+|@me)\/(\d+)\/(\d+)/);
  return m ? { channelId: m[1]!, messageId: m[2]! } : null;
}

/** The messages the sweep should look at, deduplicated by message id. */
export function janitorTargets(r: JanitorRecords): JanitorTarget[] {
  const now = r.now ?? Date.now();
  const out = new Map<string, JanitorTarget>();
  const add = (t: JanitorTarget) => {
    if (!t.messageId || r.done.has(t.messageId) || r.openMessageIds.has(t.messageId) || out.has(t.messageId)) return;
    out.set(t.messageId, t);
  };
  for (const c of r.closedSets) {
    // An expired set not yet edited still gets its 🔁 Ask again button from editExpiredMenus: leave it to that pass.
    if (c.reason === "expired" && !c.edited) continue;
    if (now - c.closedAt < JANITOR_GRACE_MS) continue;
    const expired = c.reason === "expired";
    for (const id of [...Object.values(c.messageIds ?? {}), ...(c.partIds ?? [])])
      add({ kind: "ask", channelId: c.channelId, messageId: id, ref: c.setId, ...(expired ? { expired } : {}) });
  }
  for (const p of r.posted) {
    const m = messageRef(p.url);
    if (!m || r.isPending(p.id)) continue;
    add({ kind: "approval", ...m, ref: p.id, ...(p.line ? { line: p.line } : {}) });
  }
  for (const f of r.secretForms) {
    if (r.liveForms.has(f.messageId)) continue;
    add({ kind: "secret-form", channelId: f.channelId, messageId: f.messageId, ref: f.messageId });
  }
  for (const sj of r.stackJobs ?? []) {
    const nowChannel = r.stackJobChannel?.(sj);
    if (!nowChannel && (!r.isStackJobLive || r.isStackJobLive(sj))) continue;
    add({ kind: "stack-job", channelId: sj.channelId, messageId: sj.messageId, ref: `${sj.machine}:${sj.paneId}`, ...(nowChannel ? { nowChannel } : {}) });
  }
  return [...out.values()];
}

/** The numeric Discord error code of a thrown error, or 0. */
export function errorCode(e: unknown): number {
  const code = e && typeof e === "object" && "code" in e ? e.code : 0;
  return typeof code === "number" ? code : 0;
}

/** For a fetch `.catch`: "gone" when the channel or message no longer exists, null (retry later) for anything else. */
export const goneOrRetry = (e: unknown): "gone" | null => (GONE_CODES.has(errorCode(e)) ? "gone" : null);

/** A thread channel as far as the edit needs it (discord.js ThreadChannel fits). */
export interface Reopenable {
  setArchived?: (archived: boolean, reason?: string) => Promise<unknown>;
}

/**
 * Run `edit`; when Discord refuses it because the thread is archived, open the thread, edit, and archive it again.
 * The thread is archived again only when this call opened it. Returns true when the edit went through.
 */
export async function editReopening(ch: Reopenable, edit: () => Promise<unknown>, log: (msg: string) => void = () => {}): Promise<boolean> {
  try {
    await edit();
    return true;
  } catch (e) {
    if (errorCode(e) !== THREAD_ARCHIVED || !ch.setArchived) {
      log(`edit failed: ${(e as Error)?.message ?? e}`);
      return false;
    }
  }
  const opened = await ch.setArchived(false, "button janitor").then(() => true, (e: Error) => (log(`unarchive failed: ${e?.message ?? e}`), false));
  if (!opened) return false;
  try {
    await edit();
    return true;
  } catch (e) {
    log(`edit failed: ${(e as Error)?.message ?? e}`);
    return false;
  } finally {
    await ch.setArchived(true, "button janitor").catch(() => {});
  }
}

export interface JanitorIo {
  /** The message, "gone" when it no longer exists (or its channel is gone), null on any other failure (retried later). */
  fetch: (t: JanitorTarget) => Promise<{ content: string; components: readonly unknown[] } | "gone" | null>;
  /** Edit the message; true on success. */
  edit: (t: JanitorTarget, content: string, components: Comp[]) => Promise<boolean>;
  /** Re-check just before the edit (a set re-opened, an approval re-posted): false skips this message for now. */
  stillStale?: (t: JanitorTarget) => boolean;
}

export interface JanitorResult {
  checked: number;
  stripped: JanitorTarget[];
  gone: number;
  /** Skipped by the last-moment `stillStale` check (tried again next pass). */
  skipped: number;
  failed: number;
  /** Message ids to remember as done (clean, stripped or gone). */
  done: string[];
  /** Message ids whose fetch or edit failed this pass. */
  failedIds: string[];
}

/** 🔁 Ask again row for an expired set's menu (same button as main.ts editExpiredMenus). */
const askAgainRow = (setId: string): Comp => ({ type: 1, components: [{ type: 2, style: 2, custom_id: `${ASK_AGAIN_PREFIX}${setId}`, label: "Ask again", emoji: { name: "🔁" } }] });

/** Fetch each target; strip the stale buttons and add the closing line. One failure never stops the run. */
export async function sweepButtons(targets: JanitorTarget[], io: JanitorIo): Promise<JanitorResult> {
  const res: JanitorResult = { checked: 0, stripped: [], gone: 0, skipped: 0, failed: 0, done: [], failedIds: [] };
  const fail = (t: JanitorTarget) => {
    res.failed++;
    res.failedIds.push(t.messageId);
  };
  for (const t of targets) {
    res.checked++;
    try {
      const m = await io.fetch(t);
      if (m === "gone") {
        res.gone++;
        res.done.push(t.messageId);
        continue;
      }
      if (!m) {
        fail(t);
        continue;
      }
      // A notice whose Stop was tapped has no button left, but still gets the link to its channel.
      const rowsOf = (c: readonly unknown[]) => strippedRows(c) ?? (t.nowChannel && !m.content.includes(`✅ Now has its channel: ${t.nowChannel}`) ? [] : null);
      let rows = rowsOf(m.components);
      if (!rows) {
        res.done.push(t.messageId);
        continue;
      }
      if (io.stillStale && !io.stillStale(t)) {
        res.skipped++;
        continue;
      }
      // Read it again right before the edit: a receipt, Approve/Deny outcome or late tap that landed since the first
      // read must not be overwritten with the old text. Anything changed: leave it for the next pass. The first read
      // is copied first (a client cache may patch the same object in place). Discord has no conditional edit, so a
      // change within the one round trip between this read and the edit can still be lost.
      const content = m.content;
      const rowsJson = JSON.stringify(rows);
      const again = await io.fetch(t);
      if (!again || again === "gone" || again.content !== content || JSON.stringify(rowsOf(again.components)) !== rowsJson) {
        res.skipped++;
        continue;
      }
      let line = t.line ?? JANITOR_LINES[t.kind];
      if (t.expired) {
        line = EXPIRED_LINE;
        if (!rows.some((r) => (r.components ?? [r]).some((c) => c.custom_id?.startsWith(ASK_AGAIN_PREFIX)))) rows = [...rows, askAgainRow(t.ref)];
      }
      let text = content;
      if (t.kind === "stack-job") {
        text = withoutWaitLine(text);
        if (t.nowChannel) {
          text = text.replace(/^\u26a0\ufe0f?/u, "✅");
          line = `✅ Now has its channel: ${t.nowChannel}`;
        }
      }
      if (await io.edit(t, withLine(text, line), rows)) {
        res.stripped.push(t);
        res.done.push(t.messageId);
      } else fail(t);
    } catch {
      fail(t);
    }
  }
  return res;
}

/** The state file keeps only the newest ids. */
export const JANITOR_DONE_CAP = 20_000;

export interface JanitorState {
  done: Set<string>;
  /** Failed passes per message id (dropped once the message is done or given up). */
  tries: Record<string, number>;
}

export function readJanitorState(file: string): JanitorState {
  try {
    const v: unknown = JSON.parse(readFileSync(file, "utf8"));
    const ids = v && typeof v === "object" && "done" in v ? v.done : null;
    const t = v && typeof v === "object" && "tries" in v ? v.tries : null;
    const tries: Record<string, number> = {};
    if (t && typeof t === "object") for (const [k, n] of Object.entries(t)) if (typeof n === "number") tries[k] = n;
    return { done: new Set(Array.isArray(ids) ? ids.filter((x): x is string => typeof x === "string") : []), tries };
  } catch {
    return { done: new Set(), tries: {} };
  }
}

/** Atomic write (tmp + rename), mode 0600 like the other state files. A failure is logged, never thrown. */
export function saveJanitorState(file: string, s: JanitorState, log: (msg: string) => void = () => {}): void {
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify({ done: [...s.done].slice(-JANITOR_DONE_CAP), tries: s.tries }), { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, file);
  } catch (e) {
    log(`button janitor state: ${(e as Error).message}`);
  }
}

/**
 * One full pass: targets from the records, sweep, remember the handled ids. `records` gets the done set read from
 * `file`. A message that failed JANITOR_MAX_TRIES passes is counted as done (given up, logged once). Returns the sweep
 * result (null when there was nothing to check).
 */
export async function runButtonJanitor(
  file: string,
  records: (done: Set<string>) => JanitorRecords,
  io: JanitorIo,
  log: (msg: string) => void = () => {},
): Promise<JanitorResult | null> {
  const state = readJanitorState(file);
  const targets = janitorTargets(records(state.done));
  // A message that is no target now (record pruned, or live again for a while) needs no try count.
  const current = new Set(targets.map((t) => t.messageId));
  const stale = Object.keys(state.tries).filter((id) => !current.has(id));
  for (const id of stale) delete state.tries[id];
  if (!targets.length) {
    if (stale.length) saveJanitorState(file, state, log);
    return null;
  }
  const res = await sweepButtons(targets, io);
  const done = new Set(state.done);
  for (const id of res.done) {
    done.add(id);
    delete state.tries[id];
  }
  const givenUp: string[] = [];
  for (const id of res.failedIds) {
    const n = (state.tries[id] ?? 0) + 1;
    if (n < JANITOR_MAX_TRIES) state.tries[id] = n;
    else {
      delete state.tries[id];
      done.add(id);
      givenUp.push(id);
    }
  }
  if (res.done.length || res.failedIds.length || stale.length) saveJanitorState(file, { done, tries: state.tries }, log);
  const by = (k: JanitorKind) => res.stripped.filter((t) => t.kind === k).length;
  log(`button janitor: checked ${res.checked}, stripped ${res.stripped.length} (ask ${by("ask")}, approval ${by("approval")}, secret-form ${by("secret-form")}, stack-job ${by("stack-job")}), gone ${res.gone}, skipped ${res.skipped}, failed ${res.failed}${givenUp.length ? `, given up after ${JANITOR_MAX_TRIES} passes: ${givenUp.join(", ")}` : ""}`);
  return res;
}
