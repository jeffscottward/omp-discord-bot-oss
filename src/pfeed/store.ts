/**
 * Personal feed store (card personal-email-feed). The hand-off between the job steps and the bot (owner choice
 * 2026-11-14: SQLite store + empty /feed/flush). Jobs write pending | ready | dropped; the bot writes
 * posting | posted | done and the drafts table. WAL + busy timeout handle the two writers.
 */
import { Database } from "bun:sqlite";
import { chmodSync, closeSync, existsSync, mkdirSync, openSync } from "node:fs";
import { dirname } from "node:path";

export type ItemKind = "mail" | "reminder" | "invite" | "plan";
export type ItemState = "pending" | "ready" | "posting" | "posted" | "done" | "dropped";

export interface Item {
  key: string;
  kind: ItemKind;
  gmail_id: string | null;
  thread_id: string | null;
  event_id: string | null;
  state: ItemState;
  reason: string | null;
  bucket: string | null;
  action: number;
  summary: string | null;
  sender: string | null;
  sender_domain: string | null;
  reply_to: string | null;
  subject: string | null;
  message_id: string | null;
  merchant: string | null;
  amount: string | null;
  date: string | null;
  link: string | null;
  starts_at: number | null;
  tries: number;
  msg_ids: string;
  last_alert_day: string | null;
  created_at: number;
  updated_at: number;
}

export interface Draft {
  id: string;
  item_key: string;
  to_addr: string;
  subject: string;
  in_reply_to: string | null;
  body: string;
  state: "draft" | "sending" | "sent" | "failed";
  expires_at: number;
  msg_id: string | null;
  /** Gmail id of the mail the owner answered (the row's `gmail_id` when Reply was sent); null for older drafts. */
  gmail_id: string | null;
}

export const SCHEMA_VERSION = 1;
export const RETENTION_MS = 90 * 24 * 3600_000;
export const DRAFT_TTL_MS = 15 * 60_000;

const DDL = `
CREATE TABLE IF NOT EXISTS items (
  key TEXT PRIMARY KEY, kind TEXT NOT NULL, gmail_id TEXT, thread_id TEXT, event_id TEXT,
  state TEXT NOT NULL, reason TEXT, bucket TEXT, action INTEGER NOT NULL DEFAULT 0, summary TEXT,
  sender TEXT, sender_domain TEXT, reply_to TEXT, subject TEXT, message_id TEXT,
  merchant TEXT, amount TEXT, date TEXT, link TEXT, starts_at INTEGER,
  tries INTEGER NOT NULL DEFAULT 0, msg_ids TEXT NOT NULL DEFAULT '[]', last_alert_day TEXT,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS items_state ON items(state);
CREATE INDEX IF NOT EXISTS items_thread ON items(thread_id);
CREATE TABLE IF NOT EXISTS seen (gmail_id TEXT PRIMARY KEY, item_key TEXT, reason TEXT, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS drafts (
  id TEXT PRIMARY KEY, item_key TEXT NOT NULL, to_addr TEXT NOT NULL, subject TEXT NOT NULL, in_reply_to TEXT,
  body TEXT NOT NULL, state TEXT NOT NULL, expires_at INTEGER NOT NULL, msg_id TEXT, gmail_id TEXT
);
CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT);
`;

export class FeedStore {
  readonly db: Database;
  constructor(path: string, opts: { readonly?: boolean } = {}) {
    if (opts.readonly) {
      this.db = new Database(path, { readonly: true });
      return;
    }
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    if (!existsSync(path)) closeSync(openSync(path, "a", 0o600));
    chmodSync(path, 0o600);
    const old = process.umask(0o077);
    try {
      this.db = new Database(path);
      this.db.exec("PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL;");
      this.db.exec(DDL);
      this.migrate();
    } finally {
      process.umask(old);
    }
    if (!this.meta("schema_version")) this.setMeta("schema_version", String(SCHEMA_VERSION));
  }

  /**
   * Card personal-feed-postfail-subject-gaps: files made before `drafts.gmail_id` get the column. The bot and the mail
   * step both open the file; when the other process added the column first, SQLite reports a duplicate column.
   */
  private migrate(): void {
    const cols = this.db.query<{ name: string }, []>("PRAGMA table_info(drafts)").all();
    if (cols.some((c) => c.name === "gmail_id")) return;
    try {
      this.db.exec("ALTER TABLE drafts ADD COLUMN gmail_id TEXT");
    } catch (e) {
      if (!/duplicate column name/i.test((e as Error).message)) throw e;
    }
  }

  close(): void {
    this.db.close();
  }

  meta(k: string): string | null {
    const r = this.db.query<{ v: string }, [string]>("SELECT v FROM meta WHERE k = ?").get(k);
    return r?.v ?? null;
  }

  delMeta(k: string): void {
    this.db.query("DELETE FROM meta WHERE k = ?").run(k);
  }

  setMeta(k: string, v: string): void {
    this.db.query("INSERT INTO meta(k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v").run(k, v);
  }

  /** A Gmail message id already handled (posted, dropped, baseline, or part of a thread). */
  hasGmail(id: string): boolean {
    return !!this.db.query("SELECT 1 FROM seen WHERE gmail_id = ?").get(id);
  }

  markSeen(id: string, itemKey: string | null, reason: string, now = Date.now()): void {
    this.db.query("INSERT OR IGNORE INTO seen(gmail_id, item_key, reason, created_at) VALUES (?, ?, ?, ?)").run(id, itemKey, reason, now);
  }

  get(key: string): Item | null {
    return this.db.query<Item, [string]>("SELECT * FROM items WHERE key = ?").get(key);
  }

  /**
   * Insert or replace a row the jobs own. Never overwrites a posting | posted | done row. Card personal-feed-code-gaps
   * (G3): read, check and write are one IMMEDIATE transaction, so the bot (another process) cannot claim the row
   * between the check and the write.
   */
  upsert(item: Partial<Item> & Pick<Item, "key" | "kind" | "state">, now = Date.now()): boolean {
    return this.db.transaction(() => {
      const cur = this.get(item.key);
      if (cur && (cur.state === "posting" || cur.state === "posted" || cur.state === "done")) return false;
      const row: Item = {
        gmail_id: null, thread_id: null, event_id: null, reason: null, bucket: null, action: 0, summary: null,
        sender: null, sender_domain: null, reply_to: null, subject: null, message_id: null, merchant: null,
        amount: null, date: null, link: null, starts_at: null, tries: 0, msg_ids: "[]", last_alert_day: null,
        created_at: cur?.created_at ?? now, updated_at: now,
        ...(cur ?? {}),
        ...item,
      } as Item;
      const cols = Object.keys(row) as (keyof Item)[];
      this.db
        .query(`INSERT OR REPLACE INTO items(${cols.join(",")}) VALUES (${cols.map(() => "?").join(",")})`)
        .run(...cols.map((c) => row[c] as string | number | null));
      if (row.state === "ready") this.db.query("DELETE FROM meta WHERE k = ?").run(`postfail:${item.key}`);
      return true;
    }).immediate();
  }

  pending(kind: ItemKind): Item[] {
    return this.db.query<Item, [string]>("SELECT * FROM items WHERE state = 'pending' AND kind = ? ORDER BY created_at").all(kind);
  }

  /**
   * Atomically move up to `limit` ready rows to posting (single claim; a crashed claim stays posting). `kinds` limits
   * the claim to those kinds, so each feed channel gets its own batch (card personal-feed-unreachable-alert).
   */
  claimReady(limit: number, now = Date.now(), kinds?: readonly ItemKind[]): Item[] {
    return this.db.transaction(() => {
      const only = kinds?.length ? ` AND kind IN (${kinds.map(() => "?").join(",")})` : "";
      const rows = this.db.query<Item, (string | number)[]>(`SELECT * FROM items WHERE state = 'ready'${only} ORDER BY created_at LIMIT ?`).all(...(kinds ?? []), limit);
      const up = this.db.query("UPDATE items SET state = 'posting', updated_at = ? WHERE key = ? AND state = 'ready'");
      for (const r of rows) up.run(now, r.key);
      return rows;
    })();
  }

  /**
   * After a successful Discord post: append the card id and clear `postfail:<key>`. A row whose state is still `from`
   * (`posting` for a claimed row, `posted` for the daily re-alert) gets the post result: `posted` for mail with an open
   * action, else `done`; returns null. A row that another writer changed during the send (the mail step re-opened it:
   * `ready`; the owner tapped Done: `done`) keeps that state, and the call returns it. Invariant: only the bot loop
   * writes `posting`/`posted`, one loop at a time. One IMMEDIATE transaction (card personal-feed-realert-race-doc).
   */
  markPosted(key: string, msgId: string, day: string, now = Date.now(), from: "posting" | "posted" = "posting"): ItemState | null {
    return this.db.transaction((): ItemState | null => {
      const cur = this.get(key);
      if (!cur) return null;
      const ids = JSON.stringify([...(JSON.parse(cur.msg_ids) as string[]), msgId]);
      this.db.query("DELETE FROM meta WHERE k = ?").run(`postfail:${key}`);
      if (cur.state !== from) {
        this.db.query("UPDATE items SET msg_ids = ? WHERE key = ?").run(ids, key);
        return cur.state;
      }
      const state: ItemState = cur.kind === "mail" && cur.action ? "posted" : "done";
      this.db.query("UPDATE items SET state = ?, msg_ids = ?, last_alert_day = ?, updated_at = ? WHERE key = ?").run(state, ids, day, now, key);
      return null;
    }).immediate();
  }

  /**
   * Card personal-feed-code-gaps (G1): set the bucket and/or summary of a row that is still `ready`, in one statement,
   * so a row the bot claims at the same time is never put back to `ready`. False when the row is not `ready`.
   */
  relabel(key: string, fields: { bucket?: string; summary?: string }, now = Date.now()): boolean {
    return (
      this.db
        .query("UPDATE items SET bucket = COALESCE(?, bucket), summary = COALESCE(?, summary), updated_at = ? WHERE key = ? AND state = 'ready'")
        .run(fields.bucket ?? null, fields.summary ?? null, now, key).changes > 0
    );
  }

  /** A posting row that failed to post goes back to ready. */
  unclaim(key: string, now = Date.now()): void {
    this.db.query("UPDATE items SET state = 'ready', updated_at = ? WHERE key = ? AND state = 'posting'").run(now, key);
  }

  /** Rows left in posting by a crash or a failed batch go back to ready (bot start, every cycle). */
  unclaimStale(olderThanMs: number, now = Date.now()): number {
    return this.db.query("UPDATE items SET state = 'ready', updated_at = ? WHERE state = 'posting' AND updated_at < ?").run(now, now - olderThanMs).changes;
  }

  /**
   * Count a failed Discord post; after `max` failures the row is dropped so it cannot block the queue. Card
   * personal-feed-postfail-subject-gaps: only a row still in `posting` is counted, unclaimed or dropped. A row that
   * another writer changed during the send (Done: `done`; a follow-up: `ready`) keeps that state, its counter is
   * deleted, and `kept` holds the state (null for a missing row). One IMMEDIATE transaction, as `markPosted`.
   */
  postFailed(key: string, max: number, now = Date.now()): { dropped: boolean; kept: ItemState | null } {
    return this.db.transaction((): { dropped: boolean; kept: ItemState | null } => {
      const k = `postfail:${key}`;
      const cur = this.get(key);
      if (!cur || cur.state !== "posting") {
        this.delMeta(k);
        return { dropped: false, kept: cur?.state ?? null };
      }
      const n = Number(this.meta(k) ?? 0) + 1;
      this.setMeta(k, String(n));
      if (n < max) {
        this.unclaim(key, now);
        return { dropped: false, kept: null };
      }
      this.db.query("UPDATE items SET state = 'dropped', reason = 'post-failed', updated_at = ? WHERE key = ? AND state = 'posting'").run(now, key);
      return { dropped: true, kept: null };
    }).immediate();
  }

  markDone(key: string, now = Date.now()): Item | null {
    this.db.query("UPDATE items SET state = 'done', updated_at = ? WHERE key = ? AND state IN ('posted','ready','posting')").run(now, key);
    return this.get(key);
  }

  /** Open mail items not alerted today, oldest first, legal and bills before the rest. */
  openForRealert(day: string): Item[] {
    return this.db
      .query<Item, [string]>(
        "SELECT * FROM items WHERE state = 'posted' AND kind = 'mail' AND action = 1 AND (last_alert_day IS NULL OR last_alert_day < ?) ORDER BY CASE bucket WHEN 'legal' THEN 0 WHEN 'bill_due' THEN 1 ELSE 2 END, created_at",
      )
      .all(day);
  }

  /** Mail item of a thread (any state), for follow-up messages. */
  byThread(threadId: string): Item | null {
    return this.db.query<Item, [string]>("SELECT * FROM items WHERE kind = 'mail' AND thread_id = ? ORDER BY created_at DESC LIMIT 1").get(threadId);
  }

  /**
   * Re-open a thread's item with a new summary (state `ready`); the bot's next post run re-posts it as "🔁 Still open". Card
   * personal-feed-code-gaps (G3): refuses (false) a row the bot is posting; read, check and write are one IMMEDIATE transaction.
   */
  reopenThread(key: string, fields: Partial<Item>, now = Date.now()): boolean {
    return this.db.transaction(() => {
      const cur = this.get(key);
      if (!cur || cur.state === "posting") return false;
      this.db.query("DELETE FROM meta WHERE k = ?").run(`postfail:${key}`);
      const row = { ...cur, ...fields, state: "ready" as ItemState, updated_at: now };
      const cols = Object.keys(row) as (keyof Item)[];
      this.db
        .query(`INSERT OR REPLACE INTO items(${cols.join(",")}) VALUES (${cols.map(() => "?").join(",")})`)
        .run(...cols.map((c) => row[c] as string | number | null));
      return true;
    }).immediate();
  }

  /** Noise and secret drops with `sinceMs <= created_at < untilMs` (no upper bound when omitted). */
  dropCounts(sinceMs: number, untilMs = Number.MAX_SAFE_INTEGER): Record<string, number> {
    const rows = this.db
      .query<{ reason: string; n: number }, [number, number]>(
        "SELECT reason, COUNT(*) AS n FROM seen WHERE created_at >= ? AND created_at < ? AND reason IN ('noise','secret') GROUP BY reason",
      )
      .all(sinceMs, untilMs);
    return Object.fromEntries(rows.map((r) => [r.reason, r.n]));
  }

  createDraft(d: Omit<Draft, "state" | "msg_id">): void {
    this.db
      .query("INSERT INTO drafts(id, item_key, to_addr, subject, in_reply_to, body, state, expires_at, gmail_id) VALUES (?, ?, ?, ?, ?, ?, 'draft', ?, ?)")
      .run(d.id, d.item_key, d.to_addr, d.subject, d.in_reply_to, d.body, d.expires_at, d.gmail_id);
  }

  draft(id: string): Draft | null {
    return this.db.query<Draft, [string]>("SELECT * FROM drafts WHERE id = ?").get(id);
  }

  /** draft → sending, once, and only before expiry. Returns the draft when this caller won the claim. */
  claimDraft(id: string, now = Date.now()): Draft | null {
    const r = this.db.query("UPDATE drafts SET state = 'sending' WHERE id = ? AND state = 'draft' AND expires_at > ?").run(id, now);
    return r.changes === 1 ? this.draft(id) : null;
  }

  finishDraft(id: string, ok: boolean): void {
    this.db.query("UPDATE drafts SET state = ? WHERE id = ?").run(ok ? "sent" : "failed", id);
  }

  deleteDraft(id: string): void {
    this.db.query("DELETE FROM drafts WHERE id = ? AND state = 'draft'").run(id);
  }

  /** Retention: items and seen ids after 90 days; drafts once finished or expired (a row left in sending is kept). */
  prune(now = Date.now()): void {
    const cut = now - RETENTION_MS;
    this.db.query("DELETE FROM items WHERE created_at < ?").run(cut);
    this.db.query("DELETE FROM seen WHERE created_at < ?").run(cut);
    this.db.query("DELETE FROM drafts WHERE state IN ('sent','failed') OR (state = 'draft' AND expires_at < ?)").run(now);
  }

  /** Posted message ids of all rows (for strip-buttons on rollback). */
  allMessageIds(): { key: string; kind: ItemKind; ids: string[] }[] {
    return this.db
      .query<{ key: string; kind: ItemKind; msg_ids: string }, []>("SELECT key, kind, msg_ids FROM items WHERE msg_ids != '[]'")
      .all()
      .map((r) => ({ key: r.key, kind: r.kind, ids: JSON.parse(r.msg_ids) as string[] }));
  }
}
