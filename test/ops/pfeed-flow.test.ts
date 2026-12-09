// Personal feed flows (card personal-email-feed): store, mail and calendar steps, bot loop, HTTP, guard.
// Fixtures are made up; no real mail, no network, no Discord.
import { afterAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startHttp } from "../../src/http.ts";
import { setMentionCheck } from "../../src/format/mention.ts";
import { feedFetchGone, PersonalFeed, type FeedChannel } from "../../src/ops/personalfeed.ts";
import { runCal, type CalEvent } from "../../src/pfeed/caljob.ts";
import type { ClassResult } from "../../src/pfeed/classify.ts";
import { FeedError } from "../../src/pfeed/gwsread.ts";
import { runMail } from "../../src/pfeed/mailjob.ts";
import { FeedStore } from "../../src/pfeed/store.ts";

const dir = mkdtempSync(join(tmpdir(), "pfeed-flow-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
let n = 0;
const newStore = () => new FeedStore(join(dir, `s${n++}.sqlite`));
const b64 = (s: string) => Buffer.from(s).toString("base64url");

function mail(id: string, thread: string, o: { subject?: string; body?: string; from?: string; unsub?: boolean } = {}) {
  const headers = [
    { name: "From", value: o.from ?? "Jane Lee <jane@law.example>" },
    { name: "Subject", value: o.subject ?? "Please sign the draft" },
    { name: "Message-ID", value: `<${id}@law.example>` },
  ];
  if (o.unsub) headers.push({ name: "List-Unsubscribe", value: "<mailto:u@x>" });
  return { id, threadId: thread, labelIds: ["INBOX"], snippet: o.body ?? "", payload: { mimeType: "text/plain", headers, body: { data: b64(o.body ?? "SECRET-BODY-FIXTURE sign page 4") } } };
}

function fakeGws(msgs: ReturnType<typeof mail>[]) {
  return async (call: string, params: Record<string, unknown>) => {
    if (call === "messages.list") return { messages: msgs.map((m) => ({ id: m.id })) };
    if (call === "messages.get") return msgs.find((m) => m.id === params.id);
    throw new Error("unexpected");
  };
}

const legal: ClassResult = { bucket: "legal", action: true, summary: "Lawyer needs your signature", merchant: null, amount: null, date: null, model: "anthropic/claude-haiku-4-5" };

function mailDeps(store: FeedStore, msgs: ReturnType<typeof mail>[], classify: (e: string) => Promise<ClassResult>, logs: string[] = []) {
  let flushes = 0;
  return {
    deps: { store, gws: fakeGws(msgs), classify, flush: async () => void flushes++, log: (l: string) => void logs.push(l), cfg: { noiseSenders: ["listings.example"], secretSenders: [] } },
    flushes: () => flushes,
  };
}

describe("store", () => {
  test("file mode 0600 and single-use claims", () => {
    const s = newStore();
    expect(statSync(join(dir, `s${n - 1}.sqlite`)).mode & 0o777).toBe(0o600);
    s.upsert({ key: "m:a", kind: "mail", state: "ready", action: 1 });
    expect(s.claimReady(10).map((r) => r.key)).toEqual(["m:a"]);
    expect(s.claimReady(10)).toEqual([]);
    s.markPosted("m:a", "111", "2026-11-14");
    expect(s.get("m:a")!.state).toBe("posted");
    expect(s.upsert({ key: "m:a", kind: "mail", state: "ready" })).toBe(false);
    s.createDraft({ id: "d1", item_key: "m:a", to_addr: "a@b.com", subject: "Re: s", in_reply_to: null, body: "x", expires_at: Date.now() + 60_000, gmail_id: null });
    expect(s.claimDraft("d1")).not.toBeNull();
    expect(s.claimDraft("d1")).toBeNull();
    s.createDraft({ id: "d2", item_key: "m:a", to_addr: "a@b.com", subject: "s", in_reply_to: null, body: "x", expires_at: Date.now() - 1, gmail_id: null });
    expect(s.claimDraft("d2")).toBeNull();
  });
  test("claimReady can limit the claim to some kinds", () => {
    const s = newStore();
    s.upsert({ key: "m:1", kind: "mail", state: "ready" }, 1);
    s.upsert({ key: "r:1", kind: "reminder", state: "ready" }, 2);
    s.upsert({ key: "m:2", kind: "mail", state: "ready" }, 3);
    expect(s.claimReady(1, 10, ["mail"]).map((r) => r.key)).toEqual(["m:1"]);
    expect(s.claimReady(10, 10, ["mail"]).map((r) => r.key)).toEqual(["m:2"]);
    expect(s.claimReady(10, 10, []).map((r) => r.key)).toEqual(["r:1"]);
    expect(s.claimReady(10, 10)).toEqual([]);
  });
  test("prune removes old rows and finished drafts", () => {
    const s = newStore();
    s.upsert({ key: "m:old", kind: "mail", state: "done" }, Date.now() - 91 * 86_400_000);
    s.createDraft({ id: "d", item_key: "m:old", to_addr: "a@b.com", subject: "s", in_reply_to: null, body: "x", expires_at: Date.now() + 1000, gmail_id: null });
    s.claimDraft("d");
    s.finishDraft("d", true);
    s.prune();
    expect(s.get("m:old")).toBeNull();
    expect(s.draft("d")).toBeNull();
  });
  test("postFailed counts only a posting row (card personal-feed-postfail-subject-gaps)", () => {
    const s = newStore();
    s.upsert({ key: "m:p", kind: "mail", state: "ready", thread_id: "p", action: 1, summary: "p" });
    s.claimReady(1);
    expect(s.postFailed("m:p", 3)).toEqual({ dropped: false, kept: null });
    expect(s.get("m:p")!.state).toBe("ready");
    expect(s.meta("postfail:m:p")).toBe("1");
    s.claimReady(1);
    s.markDone("m:p");
    // max 1 drops a row that is still posting; a done row keeps its state and loses its counter.
    expect(s.postFailed("m:p", 1)).toEqual({ dropped: false, kept: "done" });
    expect(s.get("m:p")).toMatchObject({ state: "done", reason: null });
    expect(s.meta("postfail:m:p")).toBeNull();
    expect(s.postFailed("m:none", 1)).toEqual({ dropped: false, kept: null });
    expect(s.meta("postfail:m:none")).toBeNull();
    s.upsert({ key: "m:q", kind: "mail", state: "ready", thread_id: "q", action: 0, summary: "q" });
    s.claimReady(1);
    expect(s.postFailed("m:q", 1)).toEqual({ dropped: true, kept: null });
    expect(s.get("m:q")).toMatchObject({ state: "dropped", reason: "post-failed" });
  });
  test("a file made before drafts.gmail_id gets the column and keeps its drafts (card personal-feed-postfail-subject-gaps)", () => {
    const p = join(dir, "old-drafts.sqlite");
    const old = new Database(p);
    old.exec("CREATE TABLE drafts (id TEXT PRIMARY KEY, item_key TEXT NOT NULL, to_addr TEXT NOT NULL, subject TEXT NOT NULL, in_reply_to TEXT, body TEXT NOT NULL, state TEXT NOT NULL, expires_at INTEGER NOT NULL, msg_id TEXT)");
    old.query("INSERT INTO drafts VALUES ('d0', 'm:a', 'a@b.com', 'Re: s', NULL, 'x', 'draft', ?, NULL)").run(Date.now() + 60_000);
    old.close();
    const s = new FeedStore(p);
    expect(s.draft("d0")).toMatchObject({ subject: "Re: s", state: "draft", gmail_id: null });
    s.createDraft({ id: "d1", item_key: "m:a", to_addr: "a@b.com", subject: "Re: s", in_reply_to: null, body: "x", expires_at: Date.now() + 60_000, gmail_id: "g1" });
    const again = new FeedStore(p);
    expect(again.draft("d1")!.gmail_id).toBe("g1");
    again.close();
    s.close();
    // The error text a second process gets when the other one added the column first (ignored by the store).
    const raw = new Database(p);
    expect(() => raw.exec("ALTER TABLE drafts ADD COLUMN gmail_id TEXT")).toThrow(/duplicate column name/i);
    raw.close();
  });
  test("markPosted keeps a state that changed during the send (card personal-feed-realert-race-doc)", () => {
    const s = newStore();
    s.upsert({ key: "m:s", kind: "mail", state: "ready", thread_id: "s", bucket: "legal", action: 1, summary: "s" });
    s.claimReady(1);
    expect(s.markPosted("m:s", "old-s", "2026-11-13", 1_000)).toBeNull();
    expect(s.get("m:s")!.state).toBe("posted");
    expect(s.reopenThread("m:s", { summary: "new" }, 2_000)).toBe(true);
    s.setMeta("postfail:m:s", "1");
    expect(s.markPosted("m:s", "n1", "2026-11-14", 3_000, "posted")).toBe("ready");
    const row = s.get("m:s")!;
    expect(row.state).toBe("ready");
    expect(JSON.parse(row.msg_ids)).toEqual(["old-s", "n1"]);
    expect(row.updated_at).toBe(2_000);
    expect(row.last_alert_day).toBe("2026-11-13");
    expect(s.meta("postfail:m:s")).toBeNull();
  });
});

describe("mail step", () => {
  test("first run is a baseline: nothing posted", async () => {
    const s = newStore();
    const { deps } = mailDeps(s, [mail("g1", "t1")], async () => legal);
    const r = await runMail(deps);
    expect(r).toMatchObject({ baseline: 1, ready: 0 });
    expect(s.claimReady(10)).toEqual([]);
  });
  test("new mail → one ready row; re-run posts nothing new; logs carry no mail text", async () => {
    const s = newStore();
    s.setMeta("first_run_done", "1");
    const logs: string[] = [];
    const msgs = [mail("g1", "t1")];
    const { deps, flushes } = mailDeps(s, msgs, async () => legal, logs);
    expect((await runMail(deps)).ready).toBe(1);
    expect(flushes()).toBe(1);
    expect((await runMail(deps)).ready).toBe(0);
    expect(s.get("m:t1")).toMatchObject({ bucket: "legal", action: 1, reply_to: "jane@law.example", message_id: "<g1@law.example>" });
    expect(logs.join("\n")).not.toMatch(/SECRET-BODY-FIXTURE|Please sign|jane@law/);
  });
  test("secret and noise mail never reach the model", async () => {
    const s = newStore();
    s.setMeta("first_run_done", "1");
    const seen: string[] = [];
    const msgs = [mail("g1", "t1", { subject: "Your code is 482913" }), mail("g2", "t2", { from: "Homes <ads@listings.example>", unsub: true })];
    const { deps } = mailDeps(s, msgs, async (e) => (seen.push(e), legal));
    const r = await runMail(deps);
    expect(r).toMatchObject({ dropped: 2, ready: 0 });
    expect(seen).toEqual([]);
    expect(s.dropCounts(0)).toEqual({ noise: 1, secret: 1 });
  });
  test("model noise drops only with List-Unsubscribe; otherwise posted as other", async () => {
    const s = newStore();
    s.setMeta("first_run_done", "1");
    const noise = { ...legal, bucket: "noise", action: false };
    const { deps } = mailDeps(s, [mail("g1", "t1", { unsub: true, from: "x@shop.example" }), mail("g2", "t2", { from: "y@friend.example" })], async () => noise);
    const r = await runMail(deps);
    expect(r).toMatchObject({ dropped: 1, ready: 1 });
    expect(s.get("m:t2")!.bucket).toBe("other");
  });
  test("the model input is redacted", async () => {
    const s = newStore();
    s.setMeta("first_run_done", "1");
    let env = "";
    const { deps } = mailDeps(s, [mail("g1", "t1", { body: "Pay at https://pay.example/x card 4111 1111 1111 1111 total $142.18" })], async (e) => ((env = e), legal));
    await runMail(deps);
    expect(env).not.toMatch(/https:|4111/);
    expect(env).toContain("$142.18");
  });
  test("usage limit keeps mail pending without a try and stops; content failures become Unsorted after 3", async () => {
    const s = newStore();
    s.setMeta("first_run_done", "1");
    const { deps } = mailDeps(s, [mail("g1", "t1"), mail("g2", "t2")], async () => {
      throw new FeedError("limit", "x");
    });
    const r = await runMail(deps);
    expect(r).toMatchObject({ pending: 1, failKind: "limit" });
    expect(s.get("m:t1")).toMatchObject({ state: "pending", tries: 0 });
    const s2 = newStore();
    s2.setMeta("first_run_done", "1");
    const bad = mailDeps(s2, [mail("g1", "t1")], async () => {
      throw new FeedError("classify", "bad");
    }).deps;
    await runMail(bad);
    await runMail(bad);
    expect(s2.get("m:t1")).toMatchObject({ state: "pending", tries: 2 });
    await runMail(bad);
    expect(s2.get("m:t1")).toMatchObject({ state: "ready", bucket: "unsorted" });
  });
  test("a follow-up the model keeps rejecting stops after 3 tries", async () => {
    const s = newStore();
    s.setMeta("first_run_done", "1");
    s.upsert({ key: "m:t1", kind: "mail", state: "posted", thread_id: "t1", action: 1 });
    let calls = 0;
    const { deps } = mailDeps(s, [mail("g9", "t1")], async () => {
      calls++;
      throw new FeedError("classify", "bad");
    });
    for (let i = 0; i < 5; i++) await runMail(deps);
    expect(calls).toBe(3);
  });
  test("a new message in a posted thread re-opens the item", async () => {
    const s = newStore();
    s.setMeta("first_run_done", "1");
    const msgs = [mail("g1", "t1")];
    const { deps } = mailDeps(s, msgs, async () => legal);
    await runMail(deps);
    s.claimReady(10);
    s.markPosted("m:t1", "m1", "2026-11-13");
    msgs.push(mail("g2", "t1", { subject: "Re: Please sign" }));
    await runMail(deps);
    expect(s.get("m:t1")).toMatchObject({ state: "ready", msg_ids: '["m1"]' });
  });
  // Card personal-feed-code-gaps (G3): a follow-up for a thread the bot is posting stays unread and shows next run.
  test("a follow-up for a thread in posting is not lost", async () => {
    const s = newStore();
    s.setMeta("first_run_done", "1");
    const msgs = [mail("g1", "t1")];
    const logs: string[] = [];
    const { deps } = mailDeps(s, msgs, async () => legal, logs);
    await runMail(deps);
    s.claimReady(10);
    msgs.push(mail("g2", "t1", { subject: "Re: Please sign" }));
    const r = await runMail(deps);
    expect(r.deferred).toBe(1);
    expect(s.hasGmail("g2")).toBe(false);
    expect(logs.some((l) => l.endsWith("deferred=posting"))).toBe(true);
    s.markPosted("m:t1", "m1", "2026-11-13");
    await runMail(deps);
    expect(s.hasGmail("g2")).toBe(true);
    expect(s.get("m:t1")).toMatchObject({ state: "ready", msg_ids: '["m1"]' });
  });
  test("a follow-up whose thread is claimed during the model call stays unread", async () => {
    const s = newStore();
    s.setMeta("first_run_done", "1");
    const msgs = [mail("g1", "t1")];
    const { deps } = mailDeps(s, msgs, async () => legal);
    await runMail(deps);
    msgs.push(mail("g2", "t1", { subject: "Re: Please sign" }));
    deps.classify = async () => (s.claimReady(10), legal);
    const r = await runMail(deps);
    expect(r).toMatchObject({ ready: 0, deferred: 1 });
    expect(s.hasGmail("g2")).toBe(false);
  });
  test("a third rejected follow-up never re-opens a thread the bot is posting", async () => {
    const s = newStore();
    s.setMeta("first_run_done", "1");
    const msgs = [mail("g1", "t1")];
    const { deps } = mailDeps(s, msgs, async () => legal);
    await runMail(deps);
    msgs.push(mail("g2", "t1", { subject: "Re: Please sign" }));
    s.setMeta("tries:g2", "2");
    deps.classify = async () => {
      s.claimReady(10);
      throw new FeedError("classify", "bad JSON", true);
    };
    expect((await runMail(deps)).deferred).toBe(1);
    expect(s.get("m:t1")!.state).toBe("posting");
    expect(s.hasGmail("g2")).toBe(false);
    expect(s.reopenThread("m:t1", { bucket: "unsorted" })).toBe(false);
  });
  // G6: a new mail starts only while its gws call (60 s) plus 30 s of model time fit before the deadline; the model call
  // gets the time left.
  test("the mail run stops before its deadline; the rest stay unread", async () => {
    const s = newStore();
    s.setMeta("first_run_done", "1");
    let t = 0;
    const timeouts: number[] = [];
    const msgs = [mail("g1", "t1"), mail("g2", "t2"), mail("g3", "t3")];
    const logs: string[] = [];
    const { deps } = mailDeps(s, msgs, async () => legal, logs);
    const slow = async (_e: string, timeoutMs: number) => (timeouts.push(timeoutMs), (t += 100_000), legal);
    const r = await runMail({ ...deps, classify: slow, now: () => t, deadline: 270_000 });
    expect(r).toMatchObject({ ready: 2, deferred: 1, failKind: null });
    expect(timeouts).toEqual([120_000, 120_000]);
    expect([s.hasGmail("g1"), s.hasGmail("g2"), s.hasGmail("g3")]).toEqual([true, true, false]);
    expect(logs).toContain("budget: 1 mails left for the next run");
    const r2 = await runMail({ ...deps, classify: slow, now: () => t, deadline: t + 400_000 });
    expect(r2).toMatchObject({ ready: 1, deferred: 0 });
  });
  test("a model call the deadline cut short is a budget stop, not a failed run", async () => {
    const s = newStore();
    s.setMeta("first_run_done", "1");
    let t = 0;
    const logs: string[] = [];
    const { deps } = mailDeps(s, [mail("g1", "t1"), mail("g2", "t2")], async () => legal, logs);
    const cut = async (_e: string, timeoutMs: number): Promise<ClassResult> => {
      t += timeoutMs;
      throw new FeedError("timeout", "classifier timed out");
    };
    const r = await runMail({ ...deps, classify: cut, now: () => t, deadline: 100_000 });
    expect(r).toMatchObject({ ready: 0, pending: 1, deferred: 1, failKind: null });
    expect(s.get("m:t1")!.state).toBe("pending");
    expect(s.hasGmail("g1")).toBe(false);
    expect(logs.some((l) => l.endsWith("pending kind=budget"))).toBe(true);
  });
  test("listing stops paging when the deadline is near", async () => {
    const s = newStore();
    s.setMeta("first_run_done", "1");
    let t = 0;
    let lists = 0;
    const gws = async (call: string) => {
      if (call !== "messages.list") throw new Error("no mail expected");
      lists++;
      t += 60_000;
      return { messages: [], nextPageToken: "more" };
    };
    const { deps } = mailDeps(s, [], async () => legal);
    await runMail({ ...deps, gws, now: () => t, deadline: 270_000 });
    expect(lists).toBe(3); // pages start at 0, 60 and 120 s; at 180 s a 4th page plus one mail (150 s) no longer fit
  });
  test("the first-run baseline lists every page, even near the deadline", async () => {
    const s = newStore();
    let t = 0;
    let page = 0;
    const gws = async () => {
      t += 60_000;
      page++;
      return { messages: [{ id: `b${page}` }], ...(page < 5 ? { nextPageToken: `p${page}` } : {}) };
    };
    const { deps } = mailDeps(s, [], async () => legal);
    const r = await runMail({ ...deps, gws, now: () => t, deadline: 270_000 });
    expect(r.baseline).toBe(5);
    expect(s.hasGmail("b5")).toBe(true);
  });
});

describe("calendar step", () => {
  const NOW = Date.parse("2026-11-14T13:00:00Z"); // 08:00 New York
  const ev = (id: string, startIso: string, o: Partial<CalEvent> = {}): CalEvent => ({ id, summary: `Event ${id}`, updated: "u1", htmlLink: `https://www.google.com/calendar/event?eid=${id}`, start: { dateTime: startIso }, ...o });
  const run = (s: FeedStore, items: CalEvent[], classify: () => Promise<ClassResult>, now = NOW) =>
    runCal({ store: s, gws: async () => ({ items }), classify, flush: async () => {}, log: () => {}, cfg: { timeZone: "America/New_York", planHour: 7 }, now: () => now });
  const sched: ClassResult = { ...legal, bucket: "health", action: false };
  test("reminder only 35–45 min ahead, once; plan once per day; invite once; declined and all-day skipped", async () => {
    const s = newStore();
    const items = [
      ev("a", "2026-11-14T13:40:00Z"),
      ev("b", "2026-11-14T15:00:00Z"),
      ev("c", "2026-11-14T13:40:00Z", { attendees: [{ self: true, responseStatus: "declined" }] }),
      { id: "d", summary: "All day", start: { date: "2026-11-14" } },
      ev("e", "2026-11-20T15:00:00Z", { attendees: [{ self: true, responseStatus: "needsAction" }] }),
    ];
    const r1 = await run(s, items, async () => sched);
    expect(s.get("r:a:2026-11-14T13:40:00Z")).toMatchObject({ kind: "reminder", bucket: "health" });
    expect(s.get("r:b:2026-11-14T15:00:00Z")).toBeNull();
    expect(s.get("r:c:2026-11-14T13:40:00Z")).toBeNull();
    expect(s.get("i:e")).toMatchObject({ kind: "invite" });
    expect(s.get("p:2026-11-14")!.summary).toContain("Event a");
    expect(r1.ready).toBe(3);
    const r2 = await run(s, items, async () => sched);
    expect(r2.ready).toBe(0);
  });
  test("a recurring invite posts one card per series", async () => {
    const s = newStore();
    const inv = (id: string, d: string) => ev(id, d, { recurringEventId: "series1", attendees: [{ self: true, responseStatus: "needsAction" }] });
    const r = await run(s, [inv("s1_1", "2026-11-16T15:00:00Z"), inv("s1_2", "2026-11-17T15:00:00Z"), inv("s1_3", "2026-11-18T15:00:00Z")], async () => sched);
    expect(s.get("i:series1")).not.toBeNull();
    expect(r.ready).toBe(2); // one invite + the day plan
  });
  test("model failure never delays a row (falls back to scheduling)", async () => {
    const s = newStore();
    await run(s, [ev("a", "2026-11-14T13:40:00Z")], async () => {
      throw new FeedError("limit", "x");
    });
    expect(s.get("r:a:2026-11-14T13:40:00Z")!.bucket).toBe("scheduling");
  });
  test("no plan before planHour", async () => {
    const s = newStore();
    await run(s, [], async () => sched, Date.parse("2026-11-14T10:00:00Z")); // 05:00 New York
    expect(s.get("p:2026-11-14")).toBeNull();
  });
  // Card personal-feed-code-gaps (G1): due rows never wait for the model; model calls stay inside the run budget.
  const calDeps = (s: FeedStore, items: CalEvent[], classify: (env: string, timeoutMs: number) => Promise<ClassResult>, o: { clock?: () => number; logs?: string[]; flush?: () => Promise<void> } = {}) => ({
    store: s,
    gws: async () => ({ items }),
    classify,
    flush: o.flush ?? (async () => {}),
    log: (l: string) => void o.logs?.push(l),
    cfg: { timeZone: "America/New_York", planHour: 7 },
    now: o.clock ?? (() => NOW),
  });
  test("a reminder is written before any model call; a model that never answers stops at the budget", async () => {
    const s = newStore();
    let t = NOW;
    const timeouts: number[] = [];
    const logs: string[] = [];
    let atFirstFlush: unknown = null;
    const items = [ev("a", "2026-11-14T13:40:00Z"), ...["b", "c", "d", "e"].map((id) => ev(id, "2026-11-15T15:00:00Z"))];
    const slow = async (_env: string, timeoutMs: number): Promise<ClassResult> => {
      timeouts.push(timeoutMs);
      t += timeoutMs;
      throw new FeedError("timeout", "x");
    };
    const r = await runCal(calDeps(s, items, slow, { clock: () => t, logs, flush: async () => void (atFirstFlush ??= s.get("r:a:2026-11-14T13:40:00Z")) }));
    expect(atFirstFlush).toMatchObject({ state: "ready", bucket: "scheduling" });
    expect(r.ready).toBe(2); // reminder + plan
    expect(timeouts).toEqual([30_000, 30_000, 30_000]);
    expect(t - NOW).toBeLessThanOrEqual(90_000);
    expect(s.meta("evb:a")).toBeNull(); // a timeout is not cached
    expect(logs.at(-1)).toContain("model stopped (budget), 5 unclassified");
  });
  test("the model bucket relabels a row that is still ready, never a row being posted", async () => {
    const s = newStore();
    await runCal(calDeps(s, [ev("a", "2026-11-14T13:40:00Z")], async () => sched));
    expect(s.get("r:a:2026-11-14T13:40:00Z")!.bucket).toBe("health");
    expect(s.get("p:2026-11-14")!.summary).toContain("Health");
    const s2 = newStore();
    await runCal(calDeps(s2, [ev("a", "2026-11-14T13:40:00Z")], async () => (s2.claimReady(10), sched)));
    expect(s2.get("r:a:2026-11-14T13:40:00Z")).toMatchObject({ state: "posting", bucket: "scheduling" });
  });
  test("a rejected answer is cached as scheduling; a cached bucket needs no model call", async () => {
    const s = newStore();
    let calls = 0;
    const reject = async (): Promise<ClassResult> => {
      calls++;
      throw new FeedError("classify", "x", true);
    };
    await runCal(calDeps(s, [ev("a", "2026-11-14T18:00:00Z")], reject));
    expect(s.meta("evb:a")).toBe("u1|scheduling");
    await runCal(calDeps(s, [ev("a", "2026-11-14T13:40:00Z")], reject));
    expect(calls).toBe(1);
    s.setMeta("evb:b", "u1|health");
    await runCal(calDeps(s, [ev("b", "2026-11-14T13:40:00Z")], reject));
    expect(s.get("r:b:2026-11-14T13:40:00Z")!.bucket).toBe("health");
    expect(calls).toBe(1);
  });
  test("a classifier process failure is not cached; a later run asks again", async () => {
    const s = newStore();
    let calls = 0;
    const down = async (): Promise<ClassResult> => {
      calls++;
      throw new FeedError("classify", "classifier failed (provider)");
    };
    await runCal(calDeps(s, [ev("a", "2026-11-14T18:00:00Z")], down));
    expect(s.meta("evb:a")).toBeNull();
    await runCal(calDeps(s, [ev("a", "2026-11-14T18:00:00Z")], async () => sched));
    expect(calls).toBe(1);
    expect(s.meta("evb:a")).toBe("u1|health");
  });
  test("a bot that claims rows as soon as it is woken still posts the model bucket", async () => {
    const s = newStore();
    await runCal(calDeps(s, [ev("a", "2026-11-14T13:40:00Z", { attendees: [{ self: true, responseStatus: "needsAction" }] })], async () => sched, { flush: async () => void s.claimReady(10) }));
    expect(s.get("r:a:2026-11-14T13:40:00Z")).toMatchObject({ state: "posting", bucket: "health" });
    expect(s.get("i:a")).toMatchObject({ state: "posting", bucket: "health" });
    expect(s.get("p:2026-11-14")!.summary).toContain("Health");
  });
  test("a usage limit stops all model calls of the run", async () => {
    const s = newStore();
    let calls = 0;
    const logs: string[] = [];
    const limit = async (): Promise<ClassResult> => {
      calls++;
      throw new FeedError("limit", "x");
    };
    await runCal(calDeps(s, [ev("a", "2026-11-14T13:40:00Z"), ev("b", "2026-11-16T15:00:00Z")], limit, { logs }));
    expect(calls).toBe(1);
    expect(logs.at(-1)).toContain("model stopped (limit), 2 unclassified");
    expect(s.get("r:a:2026-11-14T13:40:00Z")!.bucket).toBe("scheduling");
  });
});

describe("bot loop and buttons", () => {
  const cfg = { account: "me@gmail.com", emailChannelId: "111111111111111111", calendarChannelId: "222222222222222222", timeZone: "America/New_York", noiseSenders: [], secretSenders: [], realertHour: 9, planHour: 7, realertCap: 2 };
  function fakeChannel() {
    const sent: unknown[] = [];
    const edits: [string, unknown][] = [];
    const ch: FeedChannel = {
      send: async (p) => (sent.push(p), { id: `msg${sent.length}`, url: `https://discord.com/channels/g/c/msg${sent.length}` }),
      edit: async (id, p) => void edits.push([id, p]),
    };
    return { ch, sent, edits };
  }
  const NOW = Date.parse("2026-11-14T13:00:00Z"); // 08:00 NY, before re-alert
  test("flush posts ready rows once (single flight) and marks them", async () => {
    const s = newStore();
    s.upsert({ key: "m:t1", kind: "mail", state: "ready", thread_id: "t1", bucket: "legal", action: 1, summary: "Sign", reply_to: "a@b.com" });
    s.upsert({ key: "r:x", kind: "reminder", state: "ready", summary: "Dentist", starts_at: NOW + 40 * 60_000 });
    const { ch, sent } = fakeChannel();
    const f = new PersonalFeed({ store: s, cfg, channel: async () => ch, isOwner: () => true, guildId: "999", log: () => {}, now: () => NOW });
    await Promise.all([f.wake(), f.wake(), f.wake()]);
    expect(sent).toHaveLength(2);
    expect(s.get("m:t1")!.state).toBe("posted");
    expect(s.get("r:x")!.state).toBe("done");
  });
  test("a failed post does not strand the rest of the batch; a row failing 3 times is dropped", async () => {
    const s = newStore();
    for (const k of ["a", "b", "c"]) s.upsert({ key: `m:${k}`, kind: "mail", state: "ready", thread_id: k, bucket: "other", action: 0, summary: k }, NOW + k.charCodeAt(0));
    const sent: string[] = [];
    let outage = false;
    const ch: FeedChannel = {
      send: async (p) => {
        const s1 = JSON.stringify(p);
        if (s1.includes('"description":"a"')) throw Object.assign(new Error("Invalid Form Body"), { status: 400 });
        if (outage) throw Object.assign(new Error("reset"), { status: 503 });
        sent.push(s1);
        return { id: `x${sent.length}`, url: "u" };
      },
      edit: async () => {},
    };
    const f = new PersonalFeed({ store: s, cfg, channel: async () => ch, isOwner: () => true, guildId: "999", log: () => {}, now: () => NOW });
    await f.wake();
    expect(sent).toHaveLength(2);
    expect(s.get("m:a")!.state).toBe("ready");
    await f.wake();
    await f.wake();
    expect(s.get("m:a")).toMatchObject({ state: "dropped", reason: "post-failed" });
    s.upsert({ key: "m:d", kind: "mail", state: "ready", thread_id: "d", bucket: "other", action: 0, summary: "d" });
    outage = true;
    for (let i = 0; i < 5; i++) await f.wake();
    expect(s.get("m:d")!.state).toBe("ready"); // transient errors never drop
  });
  test("a drop alerts #omp-alerts once per incident (also after a restart), then once on recovery", async () => {
    const s = newStore();
    let denied = true;
    const ch: FeedChannel = {
      send: async () => {
        if (denied) throw Object.assign(new Error("Missing\nAccess"), { status: 403 });
        return { id: "ok", url: "u" };
      },
      edit: async () => {},
    };
    const alerts: string[] = [];
    const feed = (alert: (t: string) => void) => new PersonalFeed({ store: s, cfg, channel: async () => ch, isOwner: () => true, guildId: "999", log: () => {}, alert, now: () => NOW });
    const row = (k: string) => s.upsert({ key: `m:${k}`, kind: "mail", state: "ready", thread_id: k, bucket: "other", action: 0, summary: `secret-${k}` });
    row("a");
    row("b");
    const f1 = feed((t) => alerts.push(t));
    for (let i = 0; i < 3; i++) await f1.wake();
    expect(s.get("m:a")!.state).toBe("dropped");
    expect(s.get("m:b")!.state).toBe("dropped");
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toContain(`<#${cfg.emailChannelId}>`);
    expect(alerts[0]).toContain("HTTP 403: Missing Access");
    expect(alerts[0]).not.toContain("secret-");
    // A restart keeps the incident: a third drop does not alert again.
    row("c");
    const f2 = feed((t) => alerts.push(t));
    for (let i = 0; i < 3; i++) await f2.wake();
    expect(s.get("m:c")!.state).toBe("dropped");
    expect(alerts).toHaveLength(1);
    const f3 = feed((t) => alerts.push(t));
    denied = false;
    row("d");
    await f3.wake();
    expect(s.get("m:d")!.state).toBe("done");
    expect(alerts).toHaveLength(2);
    expect(alerts[1]).toContain(`posting to <#${cfg.emailChannelId}> works again. 3 cards were dropped for lost access since <t:`);
    row("e");
    await f3.wake();
    expect(alerts).toHaveLength(2);
    // An alert that throws never stops the loop: the next drop still opens a new incident and later rows post.
    denied = true;
    row("f");
    const logs: string[] = [];
    const f4 = new PersonalFeed({ store: s, cfg, channel: async () => ch, isOwner: () => true, guildId: "999", log: (m) => logs.push(m), alert: () => { throw new Error("alerts down"); }, now: () => NOW });
    for (let i = 0; i < 3; i++) await f4.wake();
    expect(s.get("m:f")!.state).toBe("dropped");
    expect(logs.some((m) => m.includes("alert failed: alerts down"))).toBe(true);
    denied = false;
    row("g");
    await f4.wake();
    expect(s.get("m:g")!.state).toBe("done");
  });
  test("a 400 drop alerts once per card and opens no incident; the recovery line is quiet", async () => {
    const s = newStore();
    let mode: 400 | 404 | 0 = 400;
    const ch: FeedChannel = {
      send: async () => {
        if (mode) throw Object.assign(new Error("Invalid Form Body"), { status: mode });
        return { id: "ok", url: "u" };
      },
      edit: async () => {},
    };
    const alerts: [string, boolean | undefined][] = [];
    const f = new PersonalFeed({ store: s, cfg, channel: async () => ch, isOwner: () => true, guildId: "999", log: () => {}, alert: (t, q) => alerts.push([t, q]), now: () => NOW });
    const row = (k: string) => s.upsert({ key: `m:${k}`, kind: "mail", state: "ready", thread_id: k, bucket: "other", action: 0, summary: k });
    row("a");
    row("b");
    for (let i = 0; i < 3; i++) await f.wake();
    expect(alerts.map(([t]) => t.includes("refused the card content"))).toEqual([true, true]);
    mode = 404; // a 400 before must not hide a later loss of access (404 counts like 403)
    row("c");
    for (let i = 0; i < 3; i++) await f.wake();
    expect(alerts).toHaveLength(3);
    expect(alerts[2]![0]).toContain("may have lost access");
    expect(alerts[2]![1]).toBeFalsy(); // the opening line notifies
    mode = 0;
    row("d");
    await f.wake();
    expect(alerts).toHaveLength(4);
    expect(alerts[3]).toEqual([expect.stringContaining("works again. 1 card was dropped for lost access"), true]);
    expect(s.meta("postfail_incident:emailChannelId")).toBeNull();
  });
  test("the drop alert names the feed channel when the bot can no longer see it", async () => {
    const s = newStore();
    s.upsert({ key: "r:x", kind: "reminder", state: "ready", summary: "Dentist", starts_at: NOW + 40 * 60_000 });
    const ch: FeedChannel = { send: async () => { throw Object.assign(new Error("Missing Access"), { status: 403 }); }, edit: async () => {} };
    const alerts: string[] = [];
    s.setMeta("postfail_incident:calendarChannelId", "{bad json"); // a broken value counts as no incident
    setMentionCheck(() => false);
    try {
      const f = new PersonalFeed({ store: s, cfg, channel: async () => ch, isOwner: () => true, guildId: "999", log: () => {}, alert: (t) => alerts.push(t), now: () => NOW });
      for (let i = 0; i < 3; i++) await f.wake();
    } finally {
      setMentionCheck(null);
    }
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toContain("for #📅-personal-calendar 3 times");
    expect(alerts[0]).not.toContain("<#");
  });
  test("a feed channel the bot cannot open alerts once (also after a restart); the other channel still posts; one quiet line after the next post", async () => {
    const s = newStore();
    let gone = true;
    const { ch, sent } = fakeChannel();
    const alerts: [string, boolean | undefined][] = [];
    const logs: string[] = [];
    const feed = () =>
      new PersonalFeed({ store: s, cfg, channel: async (id) => (gone && id === cfg.emailChannelId ? null : ch), isOwner: () => true, guildId: "999", log: (m) => logs.push(m), alert: (x, q) => alerts.push([x, q]), now: () => NOW });
    s.upsert({ key: "m:a", kind: "mail", state: "ready", thread_id: "a", bucket: "other", action: 0, summary: "secret-a" });
    s.upsert({ key: "r:x", kind: "reminder", state: "ready", summary: "secret-dentist", starts_at: NOW + 40 * 60_000 });
    const f1 = feed();
    await f1.wake();
    expect(alerts).toHaveLength(1);
    const [text, quiet] = alerts[0]!;
    expect(quiet).toBeFalsy();
    expect(text).toContain(`the bot cannot open <#${cfg.emailChannelId}> (id \`${cfg.emailChannelId}\`, config.personalFeed.emailChannelId)`);
    expect(text).not.toContain("secret-");
    expect(s.get("m:a")!.state).toBe("ready");
    expect(s.get("r:x")!.state).toBe("done"); // the calendar channel is not held
    expect(logs).toContain(`personal-feed: channel ${cfg.emailChannelId} not reachable (emailChannelId)`);
    // More checks and a restart on the same store send nothing more; they only count.
    await f1.wake();
    await feed().wake();
    expect(alerts).toHaveLength(1);
    expect(JSON.parse(s.meta("unreachable_incident:emailChannelId")!)).toEqual({ since: NOW, checks: 3, channelId: cfg.emailChannelId });
    // The channel opens again: the row posts and one quiet recovery line follows; a later post sends nothing.
    gone = false;
    await f1.wake();
    expect(s.get("m:a")!.state).toBe("done");
    expect(alerts).toHaveLength(2);
    expect(alerts[1]).toEqual([`✅ Personal feed: posting to <#${cfg.emailChannelId}> works again (the bot could not open it since <t:${Math.floor(NOW / 1000)}:f>, 3 failed checks).`, true]);
    s.upsert({ key: "m:b", kind: "mail", state: "ready", thread_id: "b", bucket: "other", action: 0, summary: "b" });
    await f1.wake();
    expect(sent).toHaveLength(3);
    expect(alerts).toHaveLength(2);
    expect(s.meta("unreachable_incident:emailChannelId")).toBeNull();
  });
  test("a corrected config id (a new channel) closes the incident with one quiet line", async () => {
    const s = newStore();
    const { ch } = fakeChannel();
    const alerts: [string, boolean | undefined][] = [];
    const deps = { store: s, isOwner: () => true, guildId: "999", log: () => {}, alert: (x: string, q?: boolean) => void alerts.push([x, q]), now: () => NOW };
    s.upsert({ key: "m:a", kind: "mail", state: "ready", thread_id: "a", bucket: "other", action: 0, summary: "a" });
    await new PersonalFeed({ ...deps, cfg, channel: async (id) => (id === cfg.emailChannelId ? null : ch) }).wake();
    expect(alerts).toHaveLength(1);
    const fixed = { ...cfg, emailChannelId: "333333333333333333" };
    await new PersonalFeed({ ...deps, cfg: fixed, channel: async () => ch }).wake();
    expect(s.get("m:a")!.state).toBe("done");
    expect(alerts).toHaveLength(2);
    expect(alerts[1]![0]).toContain(`posting to <#${fixed.emailChannelId}> works again`);
    expect(alerts[1]![0]).toContain(`The channel id changed from \`${cfg.emailChannelId}\`.`);
    expect(alerts[1]![1]).toBe(true);
  });
  test("the first cycle opens both channels even with no rows; later empty cycles open none", async () => {
    const s = newStore();
    const opened: string[] = [];
    const alerts: string[] = [];
    const f = new PersonalFeed({ store: s, cfg, channel: async (id) => (opened.push(id), id === cfg.calendarChannelId ? null : fakeChannel().ch), isOwner: () => true, guildId: "999", log: () => {}, alert: (x) => alerts.push(x), now: () => NOW });
    await f.wake();
    expect(opened).toEqual([cfg.emailChannelId, cfg.calendarChannelId]);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toContain("config.personalFeed.calendarChannelId");
    await f.wake();
    expect(opened).toHaveLength(2);
  });
  test("a passing fetch failure defers the rows and opens no incident", async () => {
    const s = newStore();
    const alerts: string[] = [];
    const logs: string[] = [];
    const f = new PersonalFeed({ store: s, cfg, channel: async () => { throw new Error("503 Service Unavailable"); }, isOwner: () => true, guildId: "999", log: (m) => logs.push(m), alert: (x) => alerts.push(x), now: () => NOW });
    s.upsert({ key: "m:a", kind: "mail", state: "ready", thread_id: "a", bucket: "other", action: 0, summary: "a" });
    await f.wake();
    expect(s.get("m:a")!.state).toBe("ready");
    expect(alerts).toHaveLength(0);
    expect(s.meta("unreachable_incident:emailChannelId")).toBeNull();
    expect(logs).toContain(`personal-feed: channel ${cfg.emailChannelId} fetch deferred: 503 Service Unavailable`);
  });
  test("a passing failure on the first cycle keeps the startup probe for that channel", async () => {
    const s = newStore();
    let fail = true;
    const alerts: string[] = [];
    const f = new PersonalFeed({ store: s, cfg, channel: async (id) => { if (id !== cfg.calendarChannelId) return fakeChannel().ch; if (fail) throw new Error("socket hang up"); return null; }, isOwner: () => true, guildId: "999", log: () => {}, alert: (x) => alerts.push(x), now: () => NOW });
    await f.wake();
    expect(alerts).toHaveLength(0);
    fail = false;
    await f.wake(); // no rows, but the calendar channel was never opened yet
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toContain("config.personalFeed.calendarChannelId");
  });
  test("feedFetchGone: only Discord unknown-channel, missing-access and invalid-id codes", () => {
    expect([10003, 50001, 50035].map((code) => feedFetchGone(Object.assign(new Error("x"), { code, status: 404 })))).toEqual([true, true, true]);
    expect(feedFetchGone({ code: 50013 })).toBe(false);
    expect(feedFetchGone({ status: 503 })).toBe(false);
    expect(feedFetchGone(new Error("socket hang up"))).toBe(false);
    expect(feedFetchGone(null)).toBe(false);
    expect(feedFetchGone({ code: "10003" })).toBe(false);
  });
  test("an unreachable alert that throws never stops the loop; a broken stored value counts as no incident", async () => {
    const s = newStore();
    const logs: string[] = [];
    s.setMeta("unreachable_incident:emailChannelId", "{bad json");
    const f = new PersonalFeed({ store: s, cfg, channel: async (id) => (id === cfg.emailChannelId ? null : fakeChannel().ch), isOwner: () => true, guildId: "999", log: (m) => logs.push(m), alert: () => { throw new Error("alerts down"); }, now: () => NOW });
    s.upsert({ key: "m:a", kind: "mail", state: "ready", thread_id: "a", bucket: "other", action: 0, summary: "a" });
    for (let i = 0; i < 3; i++) await f.wake();
    expect(logs.filter((m) => m.includes("alert failed: alerts down"))).toHaveLength(1);
    expect(logs.some((m) => m.includes("cycle error"))).toBe(false);
    expect(JSON.parse(s.meta("unreachable_incident:emailChannelId")!)).toMatchObject({ checks: 3 });
  });
  test("a plan longer than an embed allows is cut to 4,000 characters", async () => {
    const { renderPlan } = await import("../../src/pfeed/render.ts");
    const p = renderPlan("Today", Array.from({ length: 30 }, (_, i) => `${i} ${"x".repeat(220)}`));
    expect(String(p.embeds[0]!.description).length).toBeLessThanOrEqual(4000);
  });
  // Card personal-feed-unreachable-hold: daily steps keep their day open while the email channel is unreachable.
  const at9 = Date.parse("2026-11-14T14:05:00Z"); // 09:05 New York
  const openItem = (s: FeedStore, k = "a") => {
    s.upsert({ key: `m:${k}`, kind: "mail", state: "ready", thread_id: k, bucket: "legal", action: 1, summary: k });
    s.claimReady(1);
    s.markPosted(`m:${k}`, `old-${k}`, "2026-11-13");
  };
  test("an unreachable email channel at 09:05 keeps the re-alert and drop-line days open, alerts once, and both post when it is back", async () => {
    const s = newStore();
    openItem(s);
    s.markSeen("g1", null, "noise", at9 - 60_000);
    const { ch, sent } = fakeChannel();
    let up = false;
    const logs: string[] = [];
    const alerts: [string, boolean | undefined][] = [];
    const f = new PersonalFeed({ store: s, cfg, channel: async (id) => (id === cfg.emailChannelId && !up ? null : ch), isOwner: () => true, guildId: "999", log: (m) => logs.push(m), alert: (t, q) => alerts.push([t, q]), now: () => at9 });
    await f.wake();
    await f.wake();
    expect(sent).toHaveLength(0);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]![0]).toContain("cannot open");
    expect(s.meta("realert_day")).toBeNull();
    expect(s.meta("dropline_day")).toBeNull();
    expect(s.meta("prune_day")).toBe("2026-11-14");
    expect(logs).toContain(`personal-feed: realert failed email channel not reachable ${cfg.emailChannelId}`);
    expect(logs).toContain(`personal-feed: drop line failed email channel not reachable ${cfg.emailChannelId}`);
    up = true;
    await f.wake();
    expect(sent).toHaveLength(2); // drop line + re-alert card
    expect(JSON.stringify(sent[0])).toContain("1 noise");
    expect(s.meta("realert_day")).toBe("2026-11-14");
    expect(s.meta("dropline_day")).toBe("2026-11-14");
    expect(alerts).toHaveLength(2);
    expect(alerts[1]).toEqual([expect.stringContaining("works again"), true]);
    expect(s.meta("unreachable_incident:emailChannelId")).toBeNull();
  });
  test("with no open item, a failed drop line is still retried (the re-alert day does not close the daily block)", async () => {
    const s = newStore();
    s.markSeen("g1", null, "noise", at9 - 60_000);
    const { ch, sent } = fakeChannel();
    let up = false;
    const f = new PersonalFeed({ store: s, cfg, channel: async (id) => (id === cfg.emailChannelId && !up ? null : ch), isOwner: () => true, guildId: "999", log: () => {}, now: () => at9 });
    await f.wake();
    expect(s.meta("realert_day")).toBe("2026-11-14");
    expect(s.meta("dropline_day")).toBeNull();
    up = true;
    await f.wake();
    expect(sent).toHaveLength(1);
    expect(JSON.stringify(sent[0])).toContain("Dropped since");
    expect(s.meta("dropline_day")).toBe("2026-11-14");
  });
  test("the drop line counts every noise drop once: a held line starts at the last line, the next one at the held send", async () => {
    const s = newStore();
    s.markSeen("g1", null, "noise", at9 - 65 * 60_000); // 08:00
    const { ch, sent } = fakeChannel();
    let up = false;
    let t = at9;
    const f = new PersonalFeed({ store: s, cfg, channel: async (id) => (id === cfg.emailChannelId && !up ? null : ch), isOwner: () => true, guildId: "999", log: () => {}, now: () => t });
    await f.wake();
    expect(s.meta("dropline_since")).toBeNull();
    up = true;
    t = at9 + 6 * 3_600_000 - 5 * 60_000; // 15:00
    await f.wake();
    expect(sent).toHaveLength(1);
    // No line was ever sent, so the first line starts 24 h before its send (15:00 the day before); 08:00 is inside.
    expect(JSON.stringify(sent[0])).toContain(`Dropped since <t:${Math.floor((t - 86_400_000) / 1000)}:f>: 1 noise`);
    expect(s.meta("dropline_since")).toBe(String(t));
    const held = t;
    s.markSeen("g2", null, "noise", held + 3_600_000); // 16:00, after the held line
    // 12:00 was inside the held line; a rolling 24 h window at 09:05 next day would count it a second time.
    s.markSeen("g3", null, "noise", held - 3 * 3_600_000);
    t = at9 + 86_400_000; // next day 09:05
    await f.wake();
    const line = JSON.stringify(sent.at(-1));
    expect(line).toContain(`Dropped since <t:${Math.floor(held / 1000)}:f>: 1 noise`);
  });
  test("a drop-line start time that does not parse, is not above 0 or lies in the future falls back to the last 24 h", async () => {
    for (const bad of ["garbage", "0", String(at9 + 3_600_000)]) {
      const s = newStore();
      s.setMeta("dropline_since", bad);
      s.markSeen("g1", null, "noise", at9 - 60_000);
      const { ch, sent } = fakeChannel();
      await new PersonalFeed({ store: s, cfg, channel: async () => ch, isOwner: () => true, guildId: "999", log: () => {}, now: () => at9 }).wake();
      expect(JSON.stringify(sent[0])).toContain(`Dropped since <t:${Math.floor((at9 - 86_400_000) / 1000)}:f>: 1 noise`);
      expect(s.meta("dropline_since")).toBe(String(at9));
    }
  });
  test("a rejected-post incident is keyed by config slot: a new channel id closes it, and the line names the old id", async () => {
    const s = newStore();
    let deny = true;
    const ch: FeedChannel = {
      send: async () => {
        if (deny) throw Object.assign(new Error("Missing Access"), { status: 403 });
        return { id: "ok", url: "u" };
      },
      edit: async () => {},
    };
    const alerts: [string, boolean | undefined][] = [];
    const deps = { store: s, isOwner: () => true, guildId: "999", log: () => {}, alert: (x: string, q?: boolean) => void alerts.push([x, q]), now: () => NOW, channel: async () => ch };
    s.upsert({ key: "m:a", kind: "mail", state: "ready", thread_id: "a", bucket: "other", action: 0, summary: "a" });
    const old = new PersonalFeed({ ...deps, cfg });
    for (let i = 0; i < 3; i++) await old.wake();
    expect(alerts).toHaveLength(1);
    expect(JSON.parse(s.meta("postfail_incident:emailChannelId")!)).toEqual({ since: NOW, drops: 1, channelId: cfg.emailChannelId });
    // A second refusing id in the same slot only counts: first id and start time stay, no second alert.
    const second = { ...cfg, emailChannelId: "333333333333333333" };
    s.upsert({ key: "m:b", kind: "mail", state: "ready", thread_id: "b", bucket: "other", action: 0, summary: "b" });
    const f2 = new PersonalFeed({ ...deps, cfg: second });
    for (let i = 0; i < 3; i++) await f2.wake();
    expect(alerts).toHaveLength(1);
    expect(JSON.parse(s.meta("postfail_incident:emailChannelId")!)).toEqual({ since: NOW, drops: 2, channelId: cfg.emailChannelId });
    deny = false;
    s.upsert({ key: "m:c", kind: "mail", state: "ready", thread_id: "c", bucket: "other", action: 0, summary: "c" });
    await f2.wake();
    expect(s.get("m:c")!.state).toBe("done");
    expect(alerts).toHaveLength(2);
    expect(alerts[1]![0]).toContain(`posting to <#${second.emailChannelId}> works again. 2 cards were dropped for lost access since <t:`);
    expect(alerts[1]![0]).toContain(`The channel id changed from \`${cfg.emailChannelId}\`.`);
    expect(alerts[1]![1]).toBe(true);
    expect(s.meta("postfail_incident:emailChannelId")).toBeNull();
  });
  test("a throwing re-alert does not mark the day; the next cycle retries", async () => {
    const s = newStore();
    s.upsert({ key: "m:a", kind: "mail", state: "ready", thread_id: "a", bucket: "legal", action: 1, summary: "a" });
    s.claimReady(1);
    s.markPosted("m:a", "old-a", "2026-11-13");
    let fail = true;
    const sent: unknown[] = [];
    const ch: FeedChannel = { send: async (p) => { if (fail) throw new Error("down"); sent.push(p); return { id: "n", url: "u" }; }, edit: async () => {} };
    const at9 = Date.parse("2026-11-14T14:05:00Z");
    const f = new PersonalFeed({ store: s, cfg, channel: async () => ch, isOwner: () => true, guildId: "999", log: () => {}, now: () => at9 });
    await f.wake();
    expect(s.meta("realert_day")).toBeNull();
    fail = false;
    await f.wake();
    expect(sent).toHaveLength(1);
    expect(s.meta("realert_day")).toBe("2026-11-14");
  });
  test("09:00 re-alert: cap, old copies lose buttons, +K more line, once per day", async () => {
    const s = newStore();
    for (const k of ["a", "b", "c"]) {
      s.upsert({ key: `m:${k}`, kind: "mail", state: "ready", thread_id: k, bucket: "legal", action: 1, summary: k });
      s.claimReady(1);
      s.markPosted(`m:${k}`, `old-${k}`, "2026-11-13");
    }
    const { ch, sent, edits } = fakeChannel();
    const at9 = Date.parse("2026-11-14T14:05:00Z");
    const f = new PersonalFeed({ store: s, cfg, channel: async () => ch, isOwner: () => true, guildId: "999", log: () => {}, now: () => at9 });
    await f.wake();
    expect(sent).toHaveLength(3); // 2 cards + "+1 more open"
    expect(JSON.stringify(sent[2])).toContain("+1 more open");
    expect(JSON.stringify(sent[2])).toContain("https://discord.com/channels/999/111111111111111111/old-c");
    expect(edits.map((e) => e[0]).sort()).toEqual(["old-a", "old-b"]);
    await f.wake();
    expect(sent).toHaveLength(3);
  });
  // Card personal-feed-realert-race-doc: a post keeps a row state that changed during the send.
  test("a follow-up re-opened during the 09:00 re-alert send is posted at the next run", async () => {
    const s = newStore();
    openItem(s);
    const { ch, sent, edits } = fakeChannel();
    const racy: FeedChannel = {
      send: async (p) => {
        const m = await ch.send(p);
        // The mail step re-opens the thread while the re-alert send is in flight.
        if (sent.length === 1) expect(s.reopenThread("m:a", { summary: "FOLLOW-UP" })).toBe(true);
        return m;
      },
      edit: ch.edit,
    };
    const logs: string[] = [];
    const f = new PersonalFeed({ store: s, cfg, channel: async () => racy, isOwner: () => true, guildId: "999", log: (l) => void logs.push(l), now: () => at9 });
    await f.wake();
    expect(sent).toHaveLength(1);
    expect(s.get("m:a")!.state).toBe("ready");
    expect(JSON.parse(s.get("m:a")!.msg_ids)).toEqual(["old-a", "msg1"]);
    expect(s.get("m:a")!.last_alert_day).toBe("2026-11-13");
    expect(logs.some((l) => l.startsWith("personal-feed: kept ready m:a"))).toBe(true);
    await f.wake();
    expect(sent).toHaveLength(2);
    // A re-opened row renders as "🔁 Still open" with the new summary.
    expect(JSON.stringify(sent[1])).toContain("FOLLOW-UP");
    expect(edits.map((e) => e[0])).toContain("msg1");
    expect(s.get("m:a")!.state).toBe("posted");
  });
  test("Done tapped while a card posts keeps the row done", async () => {
    const s = newStore();
    s.upsert({ key: "m:d", kind: "mail", state: "ready", thread_id: "d", bucket: "legal", action: 1, summary: "d" });
    const { ch, sent } = fakeChannel();
    const racy: FeedChannel = { send: async (p) => { const m = await ch.send(p); s.markDone("m:d"); return m; }, edit: ch.edit };
    const f = new PersonalFeed({ store: s, cfg, channel: async () => racy, isOwner: () => true, guildId: "999", log: () => {}, now: () => NOW });
    await f.wake();
    expect(sent).toHaveLength(1);
    expect(s.get("m:d")!.state).toBe("done");
    expect(JSON.parse(s.get("m:d")!.msg_ids)).toEqual(["msg1"]);
  });
  test("Done tapped during the re-alert send keeps the row done", async () => {
    const s = newStore();
    openItem(s, "b");
    const { ch, sent } = fakeChannel();
    const racy: FeedChannel = { send: async (p) => { const m = await ch.send(p); s.markDone("m:b"); return m; }, edit: ch.edit };
    const f = new PersonalFeed({ store: s, cfg, channel: async () => racy, isOwner: () => true, guildId: "999", log: () => {}, now: () => at9 });
    await f.wake();
    expect(sent).toHaveLength(1);
    expect(s.get("m:b")!.state).toBe("done");
    expect(JSON.parse(s.get("m:b")!.msg_ids)).toEqual(["old-b", "msg1"]);
  });
  test("Done tapped during the third rejected post keeps the row done and sends no drop alert (card personal-feed-postfail-subject-gaps)", async () => {
    const s = newStore();
    s.upsert({ key: "m:r", kind: "mail", state: "ready", thread_id: "r", bucket: "legal", action: 1, summary: "ROW-R" });
    let tries = 0;
    const ch: FeedChannel = {
      send: async (p) => {
        if (!JSON.stringify(p).includes("ROW-R")) return { id: "other", url: "u" };
        if (++tries === 3) s.markDone("m:r");
        throw Object.assign(new Error("Invalid Form Body"), { status: 400 });
      },
      edit: async () => {},
    };
    const alerts: string[] = [];
    const logs: string[] = [];
    const f = new PersonalFeed({ store: s, cfg, channel: async () => ch, isOwner: () => true, guildId: "999", log: (m) => void logs.push(m), alert: (t) => void alerts.push(t), now: () => NOW });
    for (let i = 0; i < 4; i++) await f.wake();
    expect(tries).toBe(3);
    expect(s.get("m:r")).toMatchObject({ state: "done", reason: null });
    expect(alerts).toEqual([]);
    expect(logs.filter((l) => l.includes("kept done m:r"))).toHaveLength(1);
    expect(logs.some((l) => l.includes("dropped after"))).toBe(false);
  });
  type Reply = { content?: string };
  function fakeButton(customId: string, user = "owner") {
    const calls: { kind: string; arg: unknown }[] = [];
    const i = {
      customId,
      user: { id: user },
      reply: async (a: unknown) => void calls.push({ kind: "reply", arg: a }),
      update: async (a: unknown) => void calls.push({ kind: "update", arg: a }),
      editReply: async (a: unknown) => void calls.push({ kind: "editReply", arg: a }),
      showModal: async (a: unknown) => void calls.push({ kind: "modal", arg: a }),
    };
    return { i: i as never, calls };
  }
  test("Send needs the owner, a fresh draft, and works once", async () => {
    const s = newStore();
    s.upsert({ key: "m:t1", kind: "mail", state: "posted", thread_id: "t1", bucket: "legal", action: 1, reply_to: "jane@law.example", subject: "Sign", message_id: "<a@b>" });
    s.createDraft({ id: "d1", item_key: "m:t1", to_addr: "jane@law.example", subject: "Re: Sign", in_reply_to: "<a@b>", body: "Will do", expires_at: NOW + 60_000, gmail_id: null });
    let sends = 0;
    const f = new PersonalFeed({ store: s, cfg, channel: async () => null, isOwner: (u) => u === "owner", guildId: "999", log: () => {}, now: () => NOW, send: async () => (sends++, { ok: true, code: 0 }) });
    const stranger = fakeButton("pf1:send:d1", "someone");
    await f.onButton(stranger.i);
    expect(sends).toBe(0);
    expect((stranger.calls[0]!.arg as Reply).content).toContain("Only the owner");
    const b1 = fakeButton("pf1:send:d1");
    await f.onButton(b1.i);
    const b2 = fakeButton("pf1:send:d1");
    await f.onButton(b2.i);
    expect(sends).toBe(1);
    expect((b1.calls.at(-1)!.arg as Reply).content).toBe("✅ Sent");
    expect((b2.calls[0]!.arg as Reply).content).toContain("already sent");
  });
  test("Send uses the raw Gmail subject, not the redacted stored one (card personal-feed-reply-subject)", async () => {
    const s = newStore();
    s.upsert({ key: "m:t2", kind: "mail", state: "posted", gmail_id: "g2", thread_id: "t2", bucket: "legal", action: 1, reply_to: "a@b.example", subject: "Invoice ‹NUM›", message_id: "<x@y>" });
    s.createDraft({ id: "d2", item_key: "m:t2", to_addr: "a@b.example", subject: "Re: Invoice ‹NUM›", in_reply_to: "<x@y>", body: "ok", expires_at: NOW + 60_000, gmail_id: "g2" });
    s.createDraft({ id: "d3", item_key: "m:t2", to_addr: "a@b.example", subject: "Re: Invoice ‹NUM›", in_reply_to: "<x@y>", body: "ok", expires_at: NOW + 60_000, gmail_id: "g2" });
    const subjects: string[] = [];
    const logs: string[] = [];
    let fail = false;
    const f = new PersonalFeed({ store: s, cfg, channel: async () => null, isOwner: () => true, guildId: "999", log: (m) => void logs.push(m), now: () => NOW,
      rawSubject: async (id) => { if (fail) throw new Error("gws down"); expect(id).toBe("g2"); return "Invoice 4417"; },
      send: async (m) => (subjects.push(m.subject), { ok: true, code: 0 }) });
    const b = fakeButton("pf1:send:d2");
    await f.onButton(b.i);
    expect(subjects).toEqual(["Re: Invoice 4417"]);
    fail = true;
    const c = fakeButton("pf1:send:d3");
    await f.onButton(c.i);
    expect(subjects).toHaveLength(1);
    expect((c.calls.at(-1)!.arg as Reply).content).toContain("nothing sent");
    expect(JSON.stringify([logs, b.calls, c.calls])).not.toContain("4417");
  });
  test("Send reads the subject of the previewed mail after a follow-up (card personal-feed-postfail-subject-gaps)", async () => {
    const s = newStore();
    s.upsert({ key: "m:t5", kind: "mail", state: "posted", gmail_id: "g1", thread_id: "t5", bucket: "legal", action: 1, reply_to: "a@b.example", subject: "Lease ‹NUM›", message_id: "<g1@x>" });
    const reads: string[] = [];
    const sent: { subject: string; inReplyTo: string | null }[] = [];
    const f = new PersonalFeed({ store: s, cfg, channel: async () => null, isOwner: () => true, guildId: "999", log: () => {}, now: () => NOW,
      rawSubject: async (id) => (reads.push(id), id === "g1" ? "Lease 12" : "Other topic"),
      send: async (m) => (sent.push({ subject: m.subject, inReplyTo: m.inReplyTo }), { ok: true, code: 0 }) });
    const replies: unknown[] = [];
    const modal = { customId: "pf1m:m:t5", user: { id: "owner" }, fields: { getTextInputValue: () => "Signed, thanks" }, reply: async (a: unknown) => void replies.push(a) };
    await f.onModal(modal as never);
    expect(replies).toHaveLength(1);
    const draft = s.db.query<{ id: string; gmail_id: string; in_reply_to: string }, []>("SELECT id, gmail_id, in_reply_to FROM drafts").get()!;
    expect(draft).toMatchObject({ gmail_id: "g1", in_reply_to: "<g1@x>" });
    // A follow-up arrives within the 15-minute draft time.
    expect(s.reopenThread("m:t5", { gmail_id: "g2", message_id: "<g2@x>", subject: "Other ‹NUM›" })).toBe(true);
    const b = fakeButton(`pf1:send:${draft.id}`);
    await f.onButton(b.i);
    expect(reads).toEqual(["g1"]);
    expect(sent).toEqual([{ subject: "Re: Lease 12", inReplyTo: "<g1@x>" }]);
    expect((b.calls.at(-1)!.arg as Reply).content).toBe("✅ Sent");
  });
  test("a draft made before drafts.gmail_id uses the row's mail only while the row still holds it (card personal-feed-postfail-subject-gaps)", async () => {
    const s = newStore();
    s.upsert({ key: "m:t6", kind: "mail", state: "posted", gmail_id: "g6", thread_id: "t6", bucket: "legal", action: 1, reply_to: "a@b.example", subject: "Invoice ‹NUM›", message_id: "<g6@x>" });
    s.createDraft({ id: "d6", item_key: "m:t6", to_addr: "a@b.example", subject: "Re: Invoice ‹NUM›", in_reply_to: "<g6@x>", body: "ok", expires_at: NOW + 60_000, gmail_id: null });
    s.createDraft({ id: "d7", item_key: "m:t6", to_addr: "a@b.example", subject: "Re: Invoice ‹NUM›", in_reply_to: "<g6@x>", body: "ok", expires_at: NOW + 60_000, gmail_id: null });
    const reads: string[] = [];
    const subjects: string[] = [];
    const f = new PersonalFeed({ store: s, cfg, channel: async () => null, isOwner: () => true, guildId: "999", log: () => {}, now: () => NOW,
      rawSubject: async (id) => (reads.push(id), "Invoice 4417"),
      send: async (m) => (subjects.push(m.subject), { ok: true, code: 0 }) });
    await f.onButton(fakeButton("pf1:send:d6").i);
    expect(reads).toEqual(["g6"]);
    expect(subjects).toEqual(["Re: Invoice 4417"]);
    // After a follow-up the row holds another mail: the draft's own subject is sent, with no Gmail read.
    expect(s.reopenThread("m:t6", { gmail_id: "g7", message_id: "<g7@x>" })).toBe(true);
    await f.onButton(fakeButton("pf1:send:d7").i);
    expect(reads).toEqual(["g6"]);
    expect(subjects).toEqual(["Re: Invoice 4417", "Re: Invoice ‹NUM›"]);
  });
  test("Reply opens a modal; Done closes the item", async () => {
    const s = newStore();
    s.upsert({ key: "m:t1", kind: "mail", state: "posted", thread_id: "t1", bucket: "legal", action: 1, reply_to: "jane@law.example", subject: "Sign" });
    const f = new PersonalFeed({ store: s, cfg, channel: async () => null, isOwner: () => true, guildId: "999", log: () => {}, now: () => NOW });
    const r = fakeButton("pf1:reply:m:t1");
    await f.onButton(r.i);
    expect(r.calls[0]!.kind).toBe("modal");
    const d = fakeButton("pf1:done:m:t1");
    await f.onButton(d.i);
    expect(s.get("m:t1")!.state).toBe("done");
  });
});

describe("HTTP", () => {
  let wakes = 0;
  const srv = startHttp(
    {
      post: async () => {},
      health: () => ({}),
      feedFlush: () => void wakes++,
      isPrivateChannel: (id: string) => id === "333333333333333333",
      messages: async () => [],
    } as never,
    0,
  );
  afterAll(() => srv.stop(true));
  test("POST /feed/flush wakes the loop", async () => {
    const r = await fetch(`http://127.0.0.1:${srv.port}/feed/flush`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    expect(r.status).toBe(200);
    expect(wakes).toBe(1);
  });
  test("GET /messages refuses the private feed channels", async () => {
    const r = await fetch(`http://127.0.0.1:${srv.port}/messages?channel=333333333333333333`);
    expect(r.status).toBe(403);
    const ok = await fetch(`http://127.0.0.1:${srv.port}/messages?channel=444444444444444444`);
    expect(ok.status).toBe(200);
  });
});

describe("guard", () => {
  const files = [
    ...readdirSync(join(import.meta.dir, "../../src/pfeed")).map((f) => join(import.meta.dir, "../../src/pfeed", f)),
    join(import.meta.dir, "../../src/ops/personalfeed.ts"),
    join(import.meta.dir, "../../scripts/personal-feed.ts"),
  ];
  test("no OpenRouter / JEV / claudejudge / router in feed sources", () => {
    for (const f of files) {
      // Code only: comments may explain why these routes are banned.
      const t = readFileSync(f, "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
      expect(t).not.toMatch(/from ["'][^"']*claudejudge|decideRoute|routerBody|decisionsFetch|openrouter|typesafe/i);
    }
  });
  test("gwsread holds no write verb", () => {
    const t = readFileSync(join(import.meta.dir, "../../src/pfeed/gwsread.ts"), "utf8").replace(/\/\*\*[\s\S]*?\*\//g, "");
    expect(t).not.toMatch(/["'](modify|trash|delete|send|insert|batchModify|batchDelete|import|update|patch|watch)["']/);
  });
  test("only gwsread.ts calls the gws binary", () => {
    for (const f of files) if (!f.endsWith("gwsread.ts")) expect(readFileSync(f, "utf8")).not.toMatch(/GWS_BIN|["']gws["']/);
  });
});
