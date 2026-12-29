// Card gate-note-changed-after-menu (2026-12-27): the owner's answer on an owner-gate menu counts only for the note that the
// menu showed. The comparison itself is in scripts/mc_gates.py (tests: scripts/test_mc_errand_gate.py); here the bot runs the real mc.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CARD_GATE_QUESTION } from "../../src/ask/card-gate.ts";
import { answeredMenuIds } from "../../src/board/needsyou.ts";
import { gateMenus, markQueued, noFolds, parseCards, repairRefs, responseRefs, setAnswerSource, setFoldSource, setGateMenuSource, staleAnswerNotice, type Card } from "../../src/board/queued.ts";

const MC = join(import.meta.dir, "..", "..", "kit", "bin", "mc");
const OLD = "Needs owner approval. Next step: drop the table leads.";
const NEW = "Needs owner approval. Next step: drop the table customers.";
const APPROVE = "Approve: go ahead (owner gate: deleting data or repos)";
const link = (m: string) => `https://discord.com/channels/100000000000000002/100000000000000031/${m}`;
let dir = "", items = "", asks = "", n = 0;
const saved = { ...process.env };

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "gate-note-"));
  items = join(dir, "items.json");
  asks = join(dir, "asks.json");
  Object.assign(process.env, { MC_ITEMS: items, MC_DIR: dir, OMP_BOT_STATE_DIR: dir, MC_BOT_STATE_DIR: dir, MC_NO_HERDR: "1" });
  setAnswerSource(() => answeredMenuIds(asks));
  setGateMenuSource(() => gateMenus(asks));
});
afterEach(() => {
  for (const k of ["MC_ITEMS", "MC_DIR", "OMP_BOT_STATE_DIR", "MC_BOT_STATE_DIR", "MC_NO_HERDR"]) if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
  setAnswerSource(() => new Map());
  setGateMenuSource(() => new Map());
  rmSync(dir, { recursive: true, force: true });
});

/** The owner answers the menu of card "c" (posted for OLD) while the card has `note`. */
async function tap(note: string, answer: string, o: { question?: string; reversed?: true; card?: Partial<Card>; askedBack?: boolean; mc?: string } = {}) {
  const menu = `15860000000000000${10 + n++}`;
  writeFileSync(items, JSON.stringify({ items: [{ id: "c", t: "T", area: "infra", stack: "infra", s: "waiting", q: link(menu), action: "Answer the decision menu in Chief", n: note, ...o.card }] }));
  writeFileSync(asks, JSON.stringify({ sets: [], closed: [{ setId: "s", channelId: "1", createdAt: 1, answered: true, answeredAt: 2, messageIds: { 0: menu }, answers: { d1: [answer] }, questions: [{ id: "d1", question: o.question ?? `[c] ${OLD} → ${CARD_GATE_QUESTION}`, options: [], ...(o.reversed ? { reversed: true } : {}) }] }] }));
  const logs: string[] = [];
  const moved = await markQueued(responseRefs([menu], []), { file: items, mc: o.mc ?? MC, receipts: dir, log: (s) => logs.push(s), askedBack: o.askedBack });
  return { moved, logs, notice: staleAnswerNotice([menu]), card: JSON.parse(readFileSync(items, "utf8")).items[0] as Card };
}

test("an approval on a changed note is not written; the card keeps its new note and is asked again", async () => {
  const r = await tap(NEW, APPROVE, { card: { queued: 5 } });
  expect(r.moved).toEqual([]);
  expect(r.card).toMatchObject({ s: "partial", n: NEW });
  for (const k of ["q", "action", "queued"] as const) expect(r.card[k]).toBeUndefined();
  expect(r.notice).toContain("The note of card c changed after this menu was posted");
  expect(r.logs.join("\n")).toContain("does not count");
}, 20_000);

test("the same note, or only tool text added: the answer counts", async () => {
  for (const note of [OLD, `${OLD} [unblocked: a done]`]) {
    const r = await tap(note, APPROVE);
    expect(r.moved).toEqual(["c"]);
    expect(r.card.n).toContain(`: ${APPROVE}`);
    expect(r.card.q).toBeUndefined();
    expect(r.notice).toBe("");
  }
}, 20_000);

test("Keep it parked counts for every note", async () => {
  const r = await tap(NEW, "Keep it parked");
  expect(r.moved).toEqual(["c"]);
  expect(r.card.n).toMatch(/^📨 answered \d\d:\d\d: Keep it parked ⏪ before: /);
  expect(r.notice).toBe("");
}, 20_000);

test("a job's own question is not compared", async () => {
  expect((await tap(NEW, "Plan A", { question: "[c] Which plan?" })).moved).toEqual(["c"]);
}, 20_000);

test("a job that also changed the state: the agent still hears that the answer does not count", async () => {
  for (const card of [{ s: "partial" }, { s: "planned" }, { s: "backlog" }, { until: "2099-01-01T00:00:00Z" }]) {
    const r = await tap(NEW, APPROVE, { card: { ...card, action: undefined } });
    expect(r.moved).toEqual([]);
    expect(r.notice).toContain("card c changed");
    expect(r.card).toMatchObject({ s: card.s ?? "partial", n: NEW });
    expect(r.card.q).toBeUndefined();
  }
}, 20_000);

test("a running job's own notes, and a card that went on after its answer, are left alone", async () => {
  for (const card of [{ s: "running" }, { s: "partial", q: undefined, queued: 5 }]) {
    const r = await tap(NEW, APPROVE, { card: { ...card, action: undefined } });
    expect(r.notice).toBe("");
    expect(r.card).toMatchObject({ s: card.s, n: NEW });
    expect(r.card.queued).toBe(card.queued);
  }
}, 20_000);

test("a menu that Reverse posted counts: its card had another note before", async () => {
  const r = await tap("↩️ owner reversed the auto-decision. Before: mc-spawn: tab c (w1:p1) in /x", APPROVE, { reversed: true });
  expect(r.moved).toEqual(["c"]);
  expect(r.notice).toBe("");
}, 20_000);

test("a question back is no answer: nothing is compared", async () => {
  const back = await tap(NEW, APPROVE, { askedBack: true });
  expect(back.moved).toEqual(["c"]);
  expect(back.notice).toBe("");
}, 20_000);

test("a reply that is no answer leaves the open menu alone, as handleTurn calls it", async () => {
  const menu = "1450000000020971520";
  const card = { id: "c", t: "T", area: "infra", stack: "infra", s: "partial", q: link(menu), n: NEW };
  writeFileSync(items, JSON.stringify({ items: [card] }));
  writeFileSync(asks, JSON.stringify({ sets: [{ setId: "s", channelId: "1", createdAt: 1, messageIds: { 0: menu }, answers: {}, questions: [{ id: "d1", question: `[c] ${OLD} → ${CARD_GATE_QUESTION}`, options: [] }] }], closed: [] }));
  const reply = (noAnswer: boolean) => markQueued(responseRefs(["1450000000025165824", menu], []), { file: items, mc: MC, receipts: dir, expand: true, noAnswer });
  await reply(true); // "Not now"
  expect(JSON.parse(readFileSync(items, "utf8")).items[0]).toEqual(card);
  expect(staleAnswerNotice([menu])).toBe("");
  // A spoken "Go ahead" on a menu that keeps no answer (closed): refused, and the agent hears it.
  expect(await reply(false)).toEqual([]);
  expect(JSON.parse(readFileSync(items, "utf8")).items[0]).toMatchObject({ s: "partial", n: NEW, gateAgain: true });
  expect(staleAnswerNotice([menu])).toContain("card c changed");
});

test("when mc cannot compare, the answer is used as before and the reason is logged", async () => {
  const mc = join(dir, "mc");
  writeFileSync(mc, `#!/bin/sh\n[ "$1" = gate-answer ] && { echo broken >&2; exit 1; }\nexec ${MC} "$@"\n`);
  chmodSync(mc, 0o755);
  const r = await tap(NEW, APPROVE, { mc });
  expect(r.moved).toEqual(["c"]);
  expect(r.logs.join("\n")).toContain("not compared with its menu, the answer is used: broken");
}, 20_000);

test("gateMenus: open and closed owner-gate menus, with their message parts and card", () => {
  const q = (question: string) => [{ id: "d1", question, options: [] }];
  writeFileSync(asks, JSON.stringify({
    sets: [{ setId: "a", channelId: "1", messageIds: { 0: "11" }, partIds: ["10"], questions: q(`[c] x → ${CARD_GATE_QUESTION}`) }],
    closed: [{ setId: "b", channelId: "1", messageIds: { 0: "12" }, questions: q(`[d] y → ${CARD_GATE_QUESTION}`) }, { setId: "e", channelId: "1", messageIds: { 0: "13" }, questions: q("[d] Which plan?") }],
  }));
  expect([...gateMenus(asks)].sort()).toEqual([["10", "c"], ["11", "c"], ["12", "d"]]);
  expect(gateMenus(join(dir, "none.json")).size).toBe(0);
});

/** Menu `kept` (question for `shown`) took over the duplicate `dup` (question for `dupShown`) that card "c" links; the owner answered `kept`. */
async function tapKept(note: string, shown: string, dupShown: string) {
  const [kept, dup] = ["1450000000012582912", "1450000000016777216"];
  const set = (setId: string, mid: string, text: string, more: object) => ({ setId, channelId: "1", createdAt: 1, messageIds: { 0: mid }, questions: [{ id: "d1", question: `[c] ${text} → ${CARD_GATE_QUESTION}`, options: [] }], ...more });
  writeFileSync(items, JSON.stringify({ items: [{ id: "c", t: "T", area: "infra", stack: "infra", s: "waiting", q: link(dup), action: "Answer the decision menu in Chief", n: note }] }));
  writeFileSync(asks, JSON.stringify({ sets: [], closed: [set("k", kept, shown, { answered: true, answeredAt: 2, answers: { d1: [APPROVE] }, folded: [dup] }), set("d", dup, dupShown, {})] }));
  const relinks: string[] = [];
  setFoldSource(() => ({ ...noFolds(), answers: new Map([[dup, { setId: "k", at: 2, applied: {} }]]), dead: new Set([dup]), moved: (id) => relinks.push(id) }));
  try {
    const moved = await markQueued({ ...responseRefs([dup, kept], []), folded: [dup] }, { file: items, mc: MC, receipts: dir, answers: new Map([[kept, APPROVE], [dup, APPROVE]]) });
    return { moved, relinks, card: JSON.parse(readFileSync(items, "utf8")).items[0] as Card & { by?: string } };
  } finally {
    setFoldSource(noFolds);
  }
}

test("a duplicate that was closed in favor of the answered menu: the answered menu decides", async () => {
  const r = await tapKept(NEW, NEW, OLD);
  expect(r.moved).toEqual(["c"]);
  expect(r.card.n).toContain(`: ${APPROVE}`);
});

test("a refused answer also takes the link to the closed duplicate off, and the repair does not use that answer later", async () => {
  const r = await tapKept(NEW, OLD, OLD);
  expect(r.moved).toEqual([]);
  expect(r.card).toMatchObject({ s: "partial", n: NEW, gateAgain: true, gateRefused: 1 });
  expect(r.card.q).toBeUndefined();
  expect(r.relinks).toEqual(["c"]);
  const [card] = parseCards(readFileSync(items, "utf8"));
  const blockedAt = new Map([["c", 1]]);
  const answeredAt = Date.now() - 60_000;
  expect(repairRefs([card!], { sets: [{ setId: "k", card: "c", at: answeredAt, menuIds: ["1450000000012582912"] }], fold: noFolds(), openMenus: new Set() }, blockedAt).cards).toEqual([]);
});
