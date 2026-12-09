/** Mail step of the personal feed (card personal-email-feed, design v2). Deps injected for tests. */
import type { ClassResult } from "./classify";
import { parseMessage, type GmailMessage, type ParsedMail } from "./gmailparse";
import { FeedError, type FeedFailKind, type GwsCall } from "./gwsread";
import { buildEnvelope, redactMail } from "./mailredact";
import { modelNoiseDrops, ruleFor } from "./rules";
import type { FeedStore, Item } from "./store";

export const MAIL_QUERY = "in:inbox newer_than:7d -category:promotions -category:social -in:chats";
export const MAX_PAGES = 5;
export const MAX_TRIES = 3;
/** `gws` messages.get timeout (gwsRead default) and the classifier timeout (classifyOne default). */
export const GWS_CALL_MS = 60_000;
export const CLASSIFY_MAX_MS = 120_000;
/** A new mail starts only while the `gws` call plus this much model time fit before the deadline. */
export const CLASSIFY_MIN_MS = 30_000;

export interface MailDeps {
  store: FeedStore;
  gws: (call: GwsCall, params: Record<string, unknown>) => Promise<unknown>;
  /** `timeoutMs`: the most time this call may take (the run deadline can shorten it). */
  classify: (envelope: string, timeoutMs: number) => Promise<ClassResult>;
  flush: () => Promise<void>;
  log: (line: string) => void;
  cfg: { noiseSenders: string[]; secretSenders: string[] };
  now?: () => number;
  /**
   * Card personal-feed-code-gaps (G6): absolute time (ms) the run must end by. A new mail starts only while its `gws`
   * call plus CLASSIFY_MIN_MS fit; the model call gets the time left (at most CLASSIFY_MAX_MS). Mails not reached stay
   * out of `seen` for the next run.
   */
  deadline?: number;
}

export interface MailRun {
  listed: number;
  baseline: number;
  ready: number;
  dropped: number;
  pending: number;
  /** Mails left unread for the next run: run budget spent, or their thread is being posted (G3). */
  deferred: number;
  failKind: FeedFailKind | null;
}

async function listIds(deps: MailDeps): Promise<string[]> {
  const ids: string[] = [];
  let pageToken: string | undefined;
  const now = deps.now ?? Date.now;
  for (let i = 0; i < MAX_PAGES; i++) {
    // G6: a later page is read only while it and one mail (gws call + minimum model time) still fit. The first run lists
    // every page: it marks all listed mail as seen without a model call, and an unlisted page would post as new later.
    if (i > 0 && deps.deadline !== undefined && deps.store.meta("first_run_done") && deps.deadline - now() < 2 * GWS_CALL_MS + CLASSIFY_MIN_MS) break;
    const r = (await deps.gws("messages.list", { userId: "me", q: MAIL_QUERY, maxResults: 100, ...(pageToken ? { pageToken } : {}) })) as {
      messages?: { id: string }[];
      nextPageToken?: string;
    };
    for (const m of r.messages ?? []) ids.push(m.id);
    if (!r.nextPageToken) break;
    pageToken = r.nextPageToken;
  }
  return ids;
}

function hits(h: Record<string, number>): string {
  return Object.entries(h)
    .map(([k, v]) => `${k}=${v}`)
    .join(",");
}

function baseFields(p: ParsedMail): Partial<Item> {
  return {
    gmail_id: p.id,
    thread_id: p.threadId,
    sender: p.fromName || p.fromDomain,
    sender_domain: p.fromDomain,
    reply_to: p.replyTo,
    subject: redactMail(p.subject).text.slice(0, 200),
    message_id: p.messageId,
  };
}

export async function runMail(deps: MailDeps): Promise<MailRun> {
  const now = deps.now ?? Date.now;
  const { store, log } = deps;
  const run: MailRun = { listed: 0, baseline: 0, ready: 0, dropped: 0, pending: 0, deferred: 0, failKind: null };
  const ids = await listIds(deps);
  run.listed = ids.length;
  if (!store.meta("first_run_done")) {
    for (const id of ids) store.markSeen(id, null, "baseline", now());
    store.setMeta("first_run_done", String(now()));
    run.baseline = ids.length;
    log(`baseline: ${ids.length} existing mails marked seen, nothing posted`);
    return run;
  }
  const fresh = ids.filter((id) => !store.hasGmail(id));
  for (const [i, id] of fresh.entries()) {
    if (deps.deadline !== undefined && deps.deadline - now() < GWS_CALL_MS + CLASSIFY_MIN_MS) {
      run.deferred += fresh.length - i;
      log(`budget: ${fresh.length - i} mails left for the next run`);
      break;
    }
    const msg = parseMessage((await deps.gws("messages.get", { userId: "me", id, format: "full" })) as GmailMessage);
    const key = `m:${msg.threadId}`;
    const rule = ruleFor(
      { subject: msg.subject, snippet: msg.snippet, fromAddr: msg.fromAddr, fromDomain: msg.fromDomain, hasUnsubscribe: msg.hasUnsubscribe, hasCalendarPart: msg.hasCalendarPart },
      deps.cfg,
    );
    if (rule && "drop" in rule) {
      store.markSeen(id, null, rule.drop, now());
      run.dropped++;
      log(`item ${id.slice(-6)} dropped reason=${rule.drop}`);
      continue;
    }
    const env = buildEnvelope({ fromName: msg.fromName, fromDomain: msg.fromDomain, labels: msg.labels, subject: msg.subject, body: msg.body });
    const envHits = redactMail(`${msg.subject}\n${msg.body.slice(0, 1500)}`).hits;
    const prior = store.get(key);
    if (prior?.state === "posting") {
      // Card personal-feed-code-gaps (G3): the bot is posting this thread now and `upsert` would refuse the row. Leave the
      // mail out of `seen`; the next run reads it again and re-opens the posted thread.
      run.deferred++;
      log(`item ${id.slice(-6)} deferred=posting`);
      continue;
    }
    const t0 = now();
    let res: ClassResult;
    const callMs = deps.deadline === undefined ? CLASSIFY_MAX_MS : Math.min(CLASSIFY_MAX_MS, deps.deadline - now());
    try {
      res = await deps.classify(env, callMs);
    } catch (e) {
      const kind: FeedFailKind = e instanceof FeedError ? e.kind : "classify";
      if (kind === "limit" || kind === "timeout") {
        // Not the mail's fault: keep it for the next run without counting a try, and stop calling the model now.
        if (!prior || prior.state === "pending") store.upsert({ key, kind: "mail", state: "pending", ...baseFields(msg), tries: prior?.tries ?? 0 }, now());
        run.pending++;
        // A timeout of a call the run deadline shortened is the run budget, not a failed run (G6).
        const budget = kind === "timeout" && callMs < CLASSIFY_MAX_MS;
        if (budget) run.deferred += fresh.length - i - 1;
        else run.failKind = kind;
        log(`item ${id.slice(-6)} pending kind=${budget ? "budget" : kind}`);
        break;
      }
      if (prior && prior.state !== "pending") {
        // Follow-up in a posted thread: count tries per message so a mail the model keeps rejecting stops costing calls.
        const tk = `tries:${id}`;
        const n = Number(store.meta(tk) ?? 0) + 1;
        store.setMeta(tk, String(n));
        if (n >= MAX_TRIES) {
          if (store.reopenThread(key, { ...baseFields(msg), bucket: "unsorted", summary: null }, now())) store.markSeen(id, key, "unsorted", now());
          else {
            // G3: the bot is posting the thread; leave the mail out of `seen`, the next run re-opens it.
            run.deferred++;
            log(`item ${id.slice(-6)} deferred=posting`);
          }
        }
        run.failKind = "classify";
        log(`item ${id.slice(-6)} follow-up kind=classify tries=${n}`);
        continue;
      }
      const tries = (prior?.state === "pending" ? prior.tries : 0) + 1;
      if (tries >= MAX_TRIES) {
        store.upsert({ key, kind: "mail", state: "ready", ...baseFields(msg), bucket: "unsorted", action: 0, summary: null, tries }, now());
        store.markSeen(id, key, "unsorted", now());
        run.ready++;
        log(`item ${id.slice(-6)} unsorted after ${tries} tries`);
      } else {
        store.upsert({ key, kind: "mail", state: "pending", ...baseFields(msg), tries }, now());
        run.pending++;
        run.failKind = "classify";
        log(`item ${id.slice(-6)} pending kind=classify tries=${tries}`);
      }
      continue;
    }
    if (res.bucket === "noise" && modelNoiseDrops(msg.hasUnsubscribe)) {
      store.markSeen(id, null, "noise", now());
      run.dropped++;
      log(`item ${id.slice(-6)} dropped reason=noise(model) ms=${now() - t0}`);
      continue;
    }
    const bucketId = rule && "bucket" in rule ? rule.bucket : res.bucket === "noise" ? "other" : res.bucket;
    const fields: Partial<Item> = {
      ...baseFields(msg),
      bucket: bucketId,
      action: res.action ? 1 : 0,
      summary: res.summary,
      merchant: res.merchant,
      amount: res.amount,
      date: res.date,
      tries: 0,
    };
    const wrote = prior && (prior.state === "posted" || prior.state === "done") ? store.reopenThread(key, fields, now()) : store.upsert({ key, kind: "mail", state: "ready", ...fields }, now());
    if (!wrote) {
      // G3: the bot claimed the thread's row for posting during the model call; read the mail again next run.
      run.deferred++;
      log(`item ${id.slice(-6)} deferred=posting`);
      continue;
    }
    store.markSeen(id, key, "posted", now());
    run.ready++;
    log(`item ${id.slice(-6)} bucket=${bucketId} action=${res.action ? 1 : 0} redact=${hits(envHits)} model=${res.model} ms=${now() - t0} outcome=${prior ? "followup" : "ready"}`);
  }
  if (run.ready) await deps.flush();
  return run;
}
