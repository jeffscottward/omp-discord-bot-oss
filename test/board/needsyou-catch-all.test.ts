// Card needsyou-catch-all-questions (owner 2026-12-23): "Nothing should ever be missing from needs you ... any question
// from anywhere in any channel in any stack". One test per source: one Needs-you row and one Master queue row until answered.
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { type AskQuestion, AskStore, dropRepeatedQuestions, MAX_REPOSTS } from "../../src/ask/ask.ts";
import { gateOwnerQuestion, withOwnerMenu } from "../../src/ask/askgate.ts";
import { extractAsk } from "../../src/ask/ask.ts";
import { closeRefusal } from "../../src/ask/closeguard.ts";
import { ASK_AGAIN, expiredQuestion, PostLimiter, stepQuestion } from "../../src/ask/stepmenu.ts";
import { cardRows, needsRows } from "../../src/board/masterqueue-render.ts";
import { answeredAtByMenu, type ChanInfo, finishedSteps, type McItem, loadOpenMenus, NeedsYouBoard, needsYouEntries, openCardStep, openMenuMsgIds, type OwnerStep, publishedRows, setOwnerStepSource } from "../../src/board/needsyou.ts";
import { LOCKS_CMD, ownerStepRows, parseLocks, type SignInLock, SignInWatch } from "../../src/board/ownersteps.ts";
import { foldTargets } from "../../src/board/foldrelink.ts";
import { OwnerQuestions, type OwnerQuestionDeps } from "../../src/main/owner-questions.ts";

const G = "9", MC = "100", JOB = "200", DASH = "https://dash/";
const MIN = 60_000, DAY = 24 * 3600_000;
const url = (ch: string, id: string) => `https://discord.com/channels/${G}/${ch}/${id}`;
const Q = (id: string, question: string, options = ["Yes", "No"]): AskQuestion => ({ id, question, options, multi: false });
const live: ChanInfo = { name: "job", archived: false, trading: false };

function world(o: { chans?: Record<string, ChanInfo>; items?: McItem[]; steps?: () => OwnerStep[]; t0?: number } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "ny-all-"));
  const w = {
    dir, now: o.t0 ?? 1_000 * DAY, items: o.items ?? [], sent: [] as { ch: string; q: string }[], links: [] as [string, string][], stripped: [] as string[], fail: 0, n: 1000,
    asks: new AskStore(dir, o.t0 ?? 1_000 * DAY),
    chans: { [MC]: live, [JOB]: live, ...o.chans } as Record<string, ChanInfo>,
    steps: o.steps ?? (() => []),
    resolved: (): Record<string, number> => ({}),
    async rows() {
      setOwnerStepSource(() => new Set([...openMenuMsgIds(join(dir, "asks.json")), ...w.steps().map((s) => s.id)]), () => new Map([...answeredAtByMenu(join(dir, "asks.json")), ...Object.entries(w.resolved())]));
      const menus = await loadOpenMenus({ asksFile: join(dir, "asks.json"), guildId: G, chanInfo: async (id) => w.chans[id] ?? null, steps: w.steps }, w.items, undefined, w.now);
      const entries = needsYouEntries(w.items, menus);
      const mq = needsRows(w.items as never, w.now, DASH, menus);
      expect(mq.length).toBe(entries.length); // the two boards never differ
      return publishedRows(w.items, menus, DASH);
    },
    async unreachable() {
      const found = { answered: new Set<string>(), unreachable: new Set<string>() };
      await loadOpenMenus({ asksFile: join(dir, "asks.json"), guildId: G, chanInfo: async (id) => w.chans[id] ?? null }, w.items, found, w.now);
      return [...found.unreachable];
    },
    menu(ch: string, q: AskQuestion, card?: string) {
      const s = w.asks.create(ch, [q], w.now);
      if (card) w.asks.setCard(s.setId, card);
      const id = String(w.n++);
      w.asks.recordMessage(s.setId, 0, id);
      return { setId: s.setId, id };
    },
  };
  const deps: OwnerQuestionDeps = {
    asks: w.asks, guildId: G, chiefId: MC, authDropsId: "300", tradingId: "500", mcDir: dir, stateDir: dir,
    items: () => w.items,
    chanInfo: async (id) => w.chans[id] ?? null,
    cardChannel: (c) => (c === "nochan" ? null : JOB),
    ask: async (ch, q, card) => { if (w.fail-- > 0) throw new Error("discord down"); w.fail = 0; w.sent.push({ ch, q: q.question }); return w.menu(ch, q, card).id; },
    resend: async (ch, set, qi) => { if (set.questions[qi]!.question.startsWith("unsendable") || w.fail-- > 0) throw new Error("discord down"); w.fail = 0; w.sent.push({ ch, q: set.questions[qi]!.question }); return String(w.n++); },
    strip: async (ids) => { w.stripped.push(...ids); },
    link: async (card, u) => { w.links.push([card, u]); const it = w.items.find((x) => x.id === card); if (it) it.q = u; },
    relinkFolded: async () => {
      const to = foldTargets(w.asks, G), hit = w.items.filter((it) => ["waiting", "open", "blocked"].includes(it.s ?? "") && to.has(it.q?.split("/").pop() ?? ""));
      for (const it of hit) w.links.push([it.id, it.q = to.get(it.q!.split("/").pop()!)!.url]);
      return hit.map((it) => it.id);
    },
    ownerMessage: async (u) => (u.endsWith("/owner") ? { text: "yes", at: w.now } : null),
    answers: async (text) => text === "yes",
    voiceSet: () => undefined,
    hosts: [], say: async () => null, edit: async () => {}, changed: () => {}, closed: () => {}, messageGone: async (_ch, id) => id === "gone",
    jobChannel: (id) => id === MC || id === JOB, chatOnly: (id) => id === "local", log: () => {}, now: () => w.now,
  };
  const oq = new OwnerQuestions(deps);
  w.resolved = () => oq.resolved();
  return { ...w, w, oq };
}
afterEach(() => setOwnerStepSource(null));

describe("one row per source until it is answered", () => {
  test("card step without a menu: a row at once, then the bot's menu, then nothing", async () => {
    const { w, oq } = world({ items: [{ id: "dom", t: "Renew the domain", s: "waiting", action: "Pay the invoice", cts: 1 }] });
    expect(await w.rows()).toMatchObject([{ key: "card:dom", link: `${DASH}?item=dom` }]);
    await oq.postSteps(w.items); // first sight: 90 s grace for the worker's own menu
    expect(w.sent).toEqual([]);
    w.now += 91_000;
    await oq.postSteps(w.items);
    expect(w.sent).toEqual([{ ch: JOB, q: "Renew the domain\n👉 Pay the invoice" }]);
    expect(await w.rows()).toMatchObject([{ key: "card:dom", link: w.links[0]![1] }]); // the card row opens the menu; no second row
    w.asks.markAnswered([w.links[0]![1].split("/").at(-1)!], "pick", w.now + 1, "✅ Done");
    expect(await w.rows()).toEqual([]);
    // A step written after that answer is a new step.
    w.items[0] = { ...w.items[0]!, action: "Send the receipt", cts: w.now + 5_000 };
    expect(await w.rows()).toMatchObject([{ key: "card:dom" }]);
  });
  test("a blocked card with a step and no blocker shows; waiting on the outside, queued, an agent step or a future until it does not", () => {
    const c = (o: Partial<McItem>): McItem => ({ id: "x", s: "blocked", action: "Log in", ...o });
    expect(openCardStep(c({}))).toBe(true);
    expect([{ blockedBy: "ext:gitlab" }, { ext: "gitlab" }, { queued: 1 }, { n: "🧾 Receipt blocked (x): Needs Chief: start it" }, { s: "partial" }, { action: "Answer the open question menu (link)" }].map((o) => openCardStep(c(o)))).toEqual([false, false, false, false, false, false]);
    expect(needsYouEntries([{ id: "u", s: "waiting", action: "Log in", until: "2999-01-01T00:00:00Z" }], [])).toEqual([]);
  });
  test("old menu without a card: still a row after 30 days and a restart", async () => {
    const { w } = world();
    const m = w.menu(JOB, Q("a", "Which plan?"));
    w.now += 30 * DAY;
    const again = new AskStore(w.dir, w.now);
    again.openSets(undefined, w.now);
    expect(await w.rows()).toMatchObject([{ kind: "menu", label: "Which plan?", link: url(JOB, m.id) }]);
    again.markAnswered([m.id], "pick", w.now, "Yes");
    expect(await w.rows()).toEqual([]);
  });
  test("menu of a done card", async () => {
    const { w } = world({ items: [{ id: "old", t: "Old", s: "done", doneAt: 1, cts: 1 }] });
    const m = w.menu(JOB, Q("a", "Keep the export?"), "old");
    w.now += 2 * DAY;
    expect((await w.rows()).map((r) => r.label)).toEqual(["Keep the export?"]);
    w.asks.markAnswered([m.id], "pick", w.now, "Yes");
    expect(await w.rows()).toEqual([]);
  });
  test("plain-text question in an answer", async () => {
    const { w, oq } = world();
    const { questions } = extractAsk(oq.runAnswer([MC, null], "The build is ready.\n\nWhat should the new channel be called?"));
    expect(questions).toHaveLength(1);
    const m = w.menu(MC, questions![0]!);
    expect((await w.rows()).map((r) => r.kind)).toEqual(["menu"]);
    w.asks.markAnswered([m.id], "reply", w.now, "ops");
    expect(await w.rows()).toEqual([]);
  });
  test("Approve button, secret form, copy page, pane question and sign-in without a card", async () => {
    let on = true;
    const all = ownerStepRows({
      guildId: G, hidden: (ch) => ch === "trade",
      approvals: [{ id: "ab12cd34", channelId: JOB, messageId: "1", reason: "restart the bot", createdAt: 1 }, { id: "ef56ab78", channelId: "trade", messageId: "2", reason: "sell 5 XYZ", createdAt: 1 }],
      secrets: [{ name: "GitHub key", channelId: "300", messageId: "3", createdAt: 1 }, { name: "not posted yet", createdAt: 1 }],
      pickups: [{ name: "Wifi", channelId: "300", messageId: "4", createdAt: 1 }],
      panes: [{ tab: "fix-x", channelId: JOB, wait: { msgId: "5", ts: 1, ask: { question: "Merge now?" } } }, { tab: "gone", channelId: JOB, archived: true, wait: { msgId: "6", ts: 1 } }],
      signins: [{ id: "7", kind: "signin", label: "Sign in: gh on rig", link: url("300", "7"), createdAt: 1 }],
    });
    const { w } = world({ steps: () => (on ? all : []) });
    const rows = await w.rows();
    expect(rows.map((r) => [r.kind, r.link.split("/").at(-1)])).toEqual([["approve", "1"], ["approve", "2"], ["secret", "3"], ["copy", "4"], ["pane", "5"], ["signin", "7"]]);
    expect(JSON.stringify(rows)).not.toContain("XYZ");
    // A card that links the Approve message shows once, as the card.
    w.items = [{ id: "c", t: "Restart", s: "waiting", action: "Approve the restart", q: url(JOB, "1") }];
    expect((await w.rows()).map((r) => r.key)).toEqual(["approve:2", "secret:3", "copy:4", "pane:5", "signin:7", "card:c"]);
    on = false;
    w.items = [];
    expect(await w.rows()).toEqual([]);
  });
});

test("an Approve row in an archived thread names what it does; trading and unreadable channels stay hidden", async () => {
  const approve = (id: string, channelId: string) => ({ id, channelId, messageId: id, reason: `reason of ${id}`, createdAt: 1 });
  const src = {
    approvals: [approve("a", "archived"), approve("b", "archived"), approve("c", "trade"), approve("d", "gone")],
    panes: [{ tab: "p", channelId: "pane", wait: { msgId: "5", ts: 1, question: "Merge now?" } }, { tab: "idle", channelId: "idle" }],
  };
  const asked: string[] = [];
  const steps = () => world().oq.shownSteps({ ...src, secrets: [], pickups: [] }, async (id) => { asked.push(id); return id === "archived" || id === "pane"; });
  const menus = await loadOpenMenus({ asksFile: "/nonexistent/asks.json", guildId: G, chanInfo: async () => null, steps }, []);
  expect(menus.map((m) => m.label)).toEqual(["Approve a: reason of a", "Approve b: reason of b", "Approve c", "Approve d", "Terminal question in p: Merge now?"]);
  expect(asked).toEqual(["archived", "trade", "gone", "pane"]); // once per channel; panes without a question are not asked
});

describe("unreachable menus are posted again as the same set", () => {
  test("deleted channel: the row stays, the menu moves to the card's channel, the card link follows", async () => {
    const { w, oq } = world({ chans: { "400": { name: "", archived: false, trading: false, gone: true } }, items: [{ id: "c", t: "C", s: "waiting", action: "Pick a plan" }] });
    const m = w.menu("400", Q("a", "Which plan?"), "c");
    w.asks.setTrading(m.setId, false);
    w.items[0]!.q = url("400", m.id);
    w.asks.create(JOB, [Q("z", "Unposted")], w.now); // being sent: not unreachable yet
    expect(await w.unreachable()).toEqual([m.setId]);
    await oq.repost(await w.unreachable());
    expect(w.sent).toEqual([{ ch: JOB, q: "Which plan?" }]);
    expect(w.asks.openSets().map((s) => s.setId)).toContain(m.setId);
    expect(w.asks.sweepRepeats(w.now).duplicates).toEqual([]);
    expect(w.items[0]!.q).toBe(w.links[0]![1]);
    expect(await w.unreachable()).toEqual([]);
  });
  test("a partial card follows its menu to the new channel too, to its own question", async () => {
    const { w, oq } = world({ chans: { "400": { name: "", archived: false, trading: false, gone: true } }, items: [{ id: "c", t: "C", s: "partial" }, { id: "other", t: "O", s: "partial", q: url("400", "77") }] });
    const m = w.menu("400", Q("a", "Which plan?"), "c");
    w.asks.setTrading(m.setId, false);
    w.items[0]!.q = url("400", m.id);
    await oq.repost(await w.unreachable());
    expect(w.items[0]!.q).toBe(url(JOB, w.asks.openSets()[0]!.messageIds!["0"]!));
    expect(w.items[1]!.q).toBe(url("400", "77"));
  });
  test("a failed lookup keeps the row and posts nothing", async () => {
    const { w } = world({ chans: { flaky: null } });
    w.menu("flaky", Q("a", "Secret trading text?"));
    expect((await w.rows()).map((r) => r.label)).toEqual(["Question from another channel"]);
    expect(await w.unreachable()).toEqual([]);
  });
  test("a deleted message or a failed send is posted again, at most MAX_REPOSTS times; the row stays", async () => {
    const { w, oq } = world();
    const m = w.menu(JOB, Q("a", "Which plan?"));
    for (let i = 0; i < MAX_REPOSTS + 2; i++) {
      oq.menuDeleted(Object.values(w.asks.openSets()[0]!.messageIds ?? {})[0] ?? m.id);
      w.now += 2 * 3600_000;
      expect(await w.rows()).toHaveLength(1);
      await oq.repost(await w.unreachable());
    }
    expect(w.sent).toHaveLength(MAX_REPOSTS);
    expect(await w.rows()).toHaveLength(1);
  });
  test("a Discord outage never uses up the reposts", async () => {
    const { w, oq } = world();
    w.asks.create(JOB, [Q("a", "Which plan?")], w.now);
    for (let i = 0; i < 6; i++) {
      w.now += 2 * 3600_000;
      w.fail = 1;
      await oq.repost(await w.unreachable()).catch(() => {});
      w.fail = 0;
    }
    w.now += 2 * 3600_000;
    await oq.repost(await w.unreachable());
    expect(w.sent).toHaveLength(1);
    expect((await w.rows())[0]!.link).toContain(`/${JOB}/`);
  });
  test("the repeat sweep never keeps a set without a menu over the posted one", () => {
    const { w } = world();
    w.asks.create(JOB, [Q("a", "Same question here?")], w.now); // failed send
    w.now += 1;
    const posted = w.menu(JOB, Q("a", "Same question here?"));
    w.asks.sweepRepeats(w.now);
    expect(w.asks.openSets().map((s) => s.setId)).toEqual([posted.setId]);
  });
});

describe("limits", () => {
  test("3 posts in 10 min; a failed try waits 1 min, then 10 min", async () => {
    const l = new PostLimiter(0);
    expect(["a", "b", "c", "d"].map((k) => l.take(k, 0))).toEqual([true, true, true, false]);
    expect(l.take("d", 10 * MIN)).toBe(true);
    const one = new PostLimiter(0);
    expect([0, 30_000, 60_000, 5 * MIN, 12 * MIN].map((t) => one.take("k", t))).toEqual([true, false, true, false, true]);
  });
  test("a trading step menu names only the card", () => {
    const q = stepQuestion({ id: "tr-1", t: "Sell 100 XYZ", area: "trading", s: "waiting", action: "Sell 100 XYZ now" });
    expect(q.question).toContain("tr-1");
    expect(JSON.stringify(q)).not.toContain("XYZ");
  });
});

describe("close guard (POST /asks/close)", () => {
  const facts = { now: 0, cardDestroyed: (id: string) => id === "gone-card", linkedBy: () => [], ownerAnswered: () => false };
  const mk = (question: string, o = {}) => ({ setId: "s", channelId: JOB, questions: [Q("a", question)], answers: {}, createdAt: 0, messageIds: { "0": "1" }, ...o }) as never;
  test("any reason text without evidence is refused", () => {
    for (const reason of ["closed", "asked-again", "replaced: one login is enough", "plan bought", "test menu", "card other destroyed"])
      expect(closeRefusal(mk("Which Cloudflare steps are done?"), reason, [], facts)).toContain("still unanswered");
  });
  test("evidence closes: destroyed card, own young test menu, a newer menu with the same question", () => {
    expect(closeRefusal(mk("Which plan?"), "card gone-card destroyed", [], facts)).toBeNull();
    expect(closeRefusal(mk("e2e test: which plan?"), "test menu", [], facts)).toBeNull();
    expect(closeRefusal(mk("e2e test: which plan?"), "test menu", [], { ...facts, now: 31 * MIN })).not.toBeNull();
    const login = "Sign in to Claude for Boat?";
    expect(closeRefusal(mk(login, { questions: [Q("claude-login-boat", login)] }), "Claude sign-in done", [], facts)).toBeNull();
    expect(closeRefusal(mk(login), "Claude sign-in done", [], facts)).not.toBeNull();
    const newer = mk("Which plan?", { setId: "n", createdAt: 5 });
    expect(closeRefusal(mk("Which plan?"), "asked-again", [newer], facts)).toBeNull();
    expect(closeRefusal(mk("Which plan?"), "asked-again", [mk("Which plan?", { setId: "n", createdAt: 5, channelId: "else" })], facts)).not.toBeNull();
    expect(closeRefusal(mk("Which plan?"), "asked-again", [mk("Which plan?", { setId: "n", createdAt: 5, messageIds: {} })], facts)).not.toBeNull();
  });
  test("card ask-menu-stands-for-cards: a replaced menu hands its cards to a menu without a card", async () => {
    const { w, oq } = world();
    const q = Q("a", "Should I merge the branch now?");
    const b = w.menu(JOB, q, "card-b");
    w.now += 1000;
    const x = w.menu(JOB, q);
    w.now += 1000;
    const a = w.menu(JOB, q, "card-a");
    // In one call: card-b goes to x, so x no longer closes in favor of card-a's menu.
    const r = await oq.closable([x.setId, b.setId], "asked-again");
    expect([r.close, r.refused.map((y) => y.setId)]).toEqual([[b.setId], [x.setId]]);
    w.asks.close(r.close);
    w.asks.answer(AskStore.customId(a.setId, 0), ["0"], w.now);
    expect(w.asks.answerRepeats(a.setId, w.now).closed).toEqual([]);
    expect(w.asks.openSets().map((s) => [s.setId, s.standsFor])).toEqual([[x.setId, { a: ["card-b"] }]]);
  });
  test("card ask-menu-stands-for-cards: a destroyed card closes a menu only when no live card waits on it", async () => {
    const { w, oq } = world();
    const x = w.menu(JOB, Q("a", "Should I merge the branch now?"));
    w.asks.standFor(x.setId, "a", ["card-a", "card-b"]);
    writeFileSync(join(w.dir, "destroyed.jsonl"), `${JSON.stringify({ id: "card-a" })}\n`);
    expect((await oq.closable([x.setId], "card card-a destroyed")).close).toEqual([]);
    writeFileSync(join(w.dir, "destroyed.jsonl"), `${JSON.stringify({ id: "card-a" })}\n${JSON.stringify({ id: "card-b" })}\n`);
    expect((await oq.closable([x.setId], "card card-a destroyed")).close).toEqual([x.setId]);
  });
  test("answeredBy: only an owner message that answers the question; the answer is recorded", async () => {
    const { w, oq } = world();
    const m = w.menu(JOB, Q("a", "Deploy?"));
    w.now += 1000;
    expect((await oq.closable([m.setId], "answered", url(JOB, "agent"))).refused).toHaveLength(1);
    expect((await oq.closable([m.setId], "answered", url(JOB, "owner"))).close).toEqual([m.setId]);
  });
});

describe("plain-text questions", () => {
  test("wordings the gate missed (review 2026-12-23)", () => {
    for (const t of ["What should the new channel be called?", "I need your API key to continue.", "Waiting for your decision on the schema."])
      expect(gateOwnerQuestion(t).kind).toBe("bounce");
    expect(gateOwnerQuestion(`Waiting for your decision: ${url(JOB, "1")}`).kind).toBe("none");
  });
  test("a safety statement makes no menu and no Needs-you row; a pending request makes one", async () => {
    const { w, oq } = world();
    const send = (t: string) => { for (const q of extractAsk(oq.runAnswer([JOB, null], t)).questions ?? []) w.menu(JOB, q); };
    send("Safety: it tests with fake people only. Erasing a real person needs your approval.");
    expect(w.asks.openSets()).toHaveLength(0);
    expect(await w.rows()).toHaveLength(0);
    send("Deleting the old table needs your approval before I continue");
    expect(await w.rows()).toHaveLength(1);
  });
  test("two plain questions of one card have their own ids: one answer never closes the other", () => {
    const { w } = world();
    const ask = (t: string) => extractAsk(withOwnerMenu(t).text).questions![0]!;
    const a = w.menu(JOB, ask("Should I restart the service?"), "c"), b = w.menu(JOB, ask("Should I delete the old database?"), "c");
    w.asks.markAnswered([a.id], "pick", w.now, "✅ Yes");
    w.asks.sweepRepeats(w.now);
    expect(w.asks.openSets().filter((s) => !s.answered).map((s) => s.setId)).toEqual([b.setId]);
  });
  test("a chat channel marks the question as an owner fact; a local model chat gets no menu", () => {
    const { w, oq } = world();
    const text = "Do you have a fever?";
    expect(oq.runAnswer(["medical", null], text)).toContain('"gate":"owner-fact"');
    expect(extractAsk(oq.runAnswer(["medical", null], text)).questions).toHaveLength(1);
    expect(oq.runAnswer([JOB, null], text)).not.toContain("owner-fact");
    expect(oq.runAnswer(["local", null], text)).toBe(text);
    writeFileSync(join(w.dir, "plain-questions.off"), "");
    expect(oq.runAnswer([JOB, null], text)).toBe(text);
    expect(oq.isJobTalk(JOB)).toBe(false);
  });
  test("the job's better menu replaces the basic one; an unrelated menu does not", () => {
    const { w, oq } = world();
    const basic = w.menu(JOB, extractAsk(withOwnerMenu("What should the new channel be called?").text).questions![0]!);
    expect(oq.basicMenusReplaced(JOB, [Q("name", "What should the new channel be called?", ["ops", "alerts"])])).toEqual([basic.setId]);
    expect(oq.basicMenusReplaced(JOB, [Q("db", "Delete the old database?")])).toEqual([]);
  });
  test("a basic menu that also waits for another card is not replaced (card ask-menu-stands-for-cards)", () => {
    const { w, oq } = world();
    const basic = w.menu(JOB, extractAsk(withOwnerMenu("What should the new channel be called?").text).questions![0]!);
    const better = [Q("name", "What should the new channel be called?", ["ops", "alerts"])];
    w.asks.standFor(basic.setId, w.asks.openSets(JOB)[0]!.questions[0]!.id, ["card-b"]);
    expect(oq.basicMenusReplaced(JOB, better, "card-a")).toEqual([]);
    expect(oq.basicMenusReplaced(JOB, better)).toEqual([]);
    expect(oq.basicMenusReplaced(JOB, better, "card-b")).toEqual([basic.setId]);
  });
  test("a basic menu of another card is not replaced; the same or an unknown card still replaces it", () => {
    const { w, oq } = world();
    const basic = w.menu(JOB, extractAsk(withOwnerMenu("What should the new channel be called?").text).questions![0]!, "card-b");
    const better = [Q("name", "What should the new channel be called?", ["ops", "alerts"])];
    expect(oq.basicMenusReplaced(JOB, better, "card-a")).toEqual([]);
    expect(oq.basicMenusReplaced(JOB, better, "card-b")).toEqual([basic.setId]);
    expect(oq.basicMenusReplaced(JOB, better)).toEqual([basic.setId]);
  });
  test("/asks/close: two menus of the same millisecond do not close each other", async () => {
    const { w, oq } = world();
    const a = w.menu(JOB, Q("a", "Ship the new build?")), b = w.menu(JOB, Q("b", "Ship the new build?"));
    const r = await oq.closable([a.setId, b.setId], "asked-again");
    expect(r.close).toHaveLength(1);
    expect(r.refused).toHaveLength(1);
  });
  test("a card folded into a menu during the channel lookups keeps the menu open", async () => {
    const { w } = world();
    const items: McItem[] = [{ id: "card-a", s: "partial" }];
    const q = (id: string) => Q(id, "Should I merge the release branch now?", ["Merge the release branch", "Wait for the next build"]);
    const x = w.menu(JOB, q("x"));
    w.now += MIN;
    const a = w.menu(JOB, q("a"), "card-a");
    w.now += MIN;
    w.asks.answer(AskStore.customId(a.setId, 0), ["0"], w.now);
    const load = async (chanInfo: () => Promise<ChanInfo>) => {
      const found = { answered: new Set<string>(), unreachable: new Set<string>() };
      await loadOpenMenus({ asksFile: join(w.dir, "asks.json"), guildId: G, chanInfo }, items, found, w.now);
      return [...found.answered];
    };
    expect(await load(async () => live)).toEqual([x.setId]);
    expect(await load(async () => { w.asks.standFor(x.setId, "x", ["card-b"]); return live; })).toEqual([]);
  });
});

test("an expired secret form gets one menu; a new form for the same secret closes it", async () => {
  const { w, oq } = world();
  await oq.formExpired("GitHub key", "300", "nochan");
  await oq.formExpired("GitHub key", "300", "nochan");
  expect(w.sent).toHaveLength(1);
  expect(expiredQuestion("GitHub key").options[0]).toBe(ASK_AGAIN);
  expect(await w.rows()).toHaveLength(1);
  await oq.formPosted("GitHub key");
  expect(await w.rows()).toEqual([]);
});

test("a sign-in that finished without the expired form closes its question and names the closed menu", async () => {
  const { w, oq } = world();
  await oq.formExpired("GitHub key", "300", "card-a");
  await oq.formExpired("Other key", "300", "nochan");
  const menu = w.links[0]![1].split("/").at(-1)!;
  expect(await oq.formDone("GitHub key")).toEqual([menu]);
  expect(w.stripped).toHaveLength(1);
  expect((await w.rows()).map((r) => r.label).join()).toContain("Other key");
  expect(await w.rows()).toHaveLength(1);
  expect(await oq.formDone("GitHub key")).toEqual([]);
});

test("sign-ins: one line per attempt, survives a restart, ends with the lock; an unreadable host keeps its row", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ny-sign-"));
  let now = 1_000, locks: Map<string, SignInLock[]>;
  const lines: string[] = [], edits: string[] = [];
  const text = '{\n "op": "gh",\n "attempt": "a1",\n "pane": "wB:p1",\n "tsMs": 1000,\n "expiresMs": 90000\n}{"op":"x"}';
  const mk = () => new SignInWatch({ file: join(dir, "s.json"), read: async () => locks, send: async (t) => (lines.push(t), { channelId: "300", messageId: "7", link: url("300", "7") }), edit: async (_r, t) => { edits.push(t); }, log: () => {}, now: () => now });
  locks = new Map([["rig", parseLocks("rig", text)]]);
  expect(await mk().sync()).toBe(true);
  const w = mk();
  expect(await w.sync()).toBe(false);
  expect(lines).toHaveLength(1);
  expect(w.steps()).toMatchObject([{ id: "7", kind: "signin", label: "Sign in: gh on rig" }]);
  locks = new Map(); // host did not answer
  await w.sync();
  expect(w.steps()).toHaveLength(1);
  locks = new Map([["rig", []]]);
  expect(await w.sync()).toBe(true);
  expect(w.steps()).toEqual([]);
  expect(edits).toHaveLength(1);
  expect(JSON.parse(readFileSync(join(dir, "s.json"), "utf8"))).toEqual([]);
  // A killed auth-pane leaves its lock: the row ends when the lock expires.
  now = 95_000;
  locks = new Map([["rig", parseLocks("rig", text)]]);
  expect(await w.sync()).toBe(false);
  writeFileSync(join(dir, "s.json"), "broken");
  expect(mk().steps()).toEqual([]);
});

describe("the sign-in notice names what the owner sees in Heeler (card signin-notice-tab-name)", () => {
  const lock = JSON.stringify({ op: "gh", attempt: "a1", pane: "w1:p2", tsMs: 1000, expiresMs: 90_000 });
  const snap = (tab: string) => JSON.stringify({ result: { snapshot: {
    panes: [{ pane_id: "w1:p1", tab_id: "w1:t1", workspace_id: "w1", label: "OMP" }, { pane_id: "w1:p2", tab_id: "w1:t3", workspace_id: "w1", label: "🔐 GitHub login" }],
    tabs: [{ tab_id: "w1:t1", workspace_id: "w1", label: "CHIEF" }, { tab_id: "w1:t3", workspace_id: "w1", label: tab }],
    workspaces: [{ workspace_id: "w1", label: "Github" }],
  } } });
  /** Runs the real shell command with a home folder that holds one lock and a `herdr` that prints `herdrOut`. */
  const notice = async (herdrOut: string) => {
    const home = mkdtempSync(join(tmpdir(), "ny-home-"));
    mkdirSync(join(home, ".local/state/auth-pane"), { recursive: true });
    mkdirSync(join(home, ".local/bin"), { recursive: true });
    writeFileSync(join(home, ".local/state/auth-pane/gh.lock"), lock);
    writeFileSync(join(home, "out"), herdrOut);
    writeFileSync(join(home, ".local/bin/herdr"), '#!/bin/sh\n[ "$1 $2" = "api snapshot" ] && cat "$HOME/out"\n', { mode: 0o755 });
    const out = Bun.spawnSync(["bash", "-c", LOCKS_CMD], { env: { ...process.env, HOME: home } }).stdout.toString();
    const lines: string[] = [];
    const w = new SignInWatch({ file: join(home, "s.json"), read: async () => new Map([["rig", parseLocks("rig", out)]]), send: async (t) => (lines.push(t), { channelId: "300", messageId: "7", link: url("300", "7") }), edit: async () => {}, log: () => {}, now: () => 2_000 });
    await w.sync();
    expect(lines).toHaveLength(1);
    return `${lines[0]}\n${w.steps()[0]!.label}`;
  };
  const HOST = hostname();
  const ID = /\bw\w+:[pt]\w+/;

  test("machine, workspace, tab and pane label; no Herdr id", async () => {
    const t = await notice(snap("🤖 Finish PR #686"));
    expect(t).toContain(`machine \`${HOST}\` → workspace \`Github\` → tab \`🤖 Finish PR #686\` → pane \`🔐 GitHub login\``);
    expect(t).not.toMatch(ID);
  });
  test("a name that holds an id or a backtick is cleaned", async () => {
    const t = await notice(snap("fix `w1:p2` login"));
    expect(t).toContain("tab `fix login`");
    expect(t).not.toMatch(ID);
  });
  test("Herdr does not answer: the notice still goes out, without an id", async () => {
    const t = await notice("");
    expect(t).toContain("the tab name could not be read");
    expect(t).not.toMatch(ID);
  });
  test("names that come later are added to the posted line once", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ny-late-"));
    let out = lock;
    const lines: string[] = [], edits: string[] = [];
    const w = new SignInWatch({ file: join(dir, "s.json"), read: async () => new Map([["rig", parseLocks("rig", out)]]), send: async (t) => (lines.push(t), { channelId: "300", messageId: "7", link: url("300", "7") }), edit: async (_r, t) => { edits.push(t); }, log: () => {}, now: () => 2_000 });
    await w.sync();
    out = `${lock}\n@@herdr-snapshot@@omarchy-rig\n${snap("CHIEF 2")}`;
    await w.sync();
    await w.sync();
    out = lock; // Herdr is silent again: the names stay
    await w.sync();
    expect(lines).toHaveLength(1);
    expect(edits).toHaveLength(1);
    expect(edits[0]).toContain("machine `omarchy-rig` → workspace `Github` → tab `CHIEF 2`");
  });
  test("one unreadable lock file does not hide the names of the others", () => {
    const home = mkdtempSync(join(tmpdir(), "ny-home-"));
    mkdirSync(join(home, ".local/state/auth-pane"), { recursive: true });
    writeFileSync(join(home, ".local/state/auth-pane/gh.lock"), lock);
    symlinkSync("/nonexistent", join(home, ".local/state/auth-pane/gone.lock"));
    const out = Bun.spawnSync(["bash", "-c", LOCKS_CMD], { env: { ...process.env, HOME: home } }).stdout.toString();
    expect(parseLocks("rig", out)[0]!.where!.machine).toBe(HOST);
  });
  test("no open sign-in: Herdr is not asked", () => {
    const home = mkdtempSync(join(tmpdir(), "ny-home-"));
    const r = Bun.spawnSync(["bash", "-c", LOCKS_CMD], { env: { ...process.env, HOME: home } });
    expect([r.exitCode, r.stdout.toString()]).toEqual([0, ""]);
  });
});

describe("fresh-context review, round 1", () => {
  test("a tapped Approve ends the card's step; a step written later is new", async () => {
    let on = true;
    const step: OwnerStep = { id: "77", kind: "approve", label: "Approve ab12cd34", link: url(JOB, "77"), createdAt: 1 };
    const { w, oq } = world({ steps: () => (on ? [step] : []), items: [{ id: "c", t: "Restart", s: "waiting", action: "Tap Approve for the restart", q: url(JOB, "77"), cts: 5 }] });
    expect(await w.rows()).toHaveLength(1);
    on = false;
    oq.stepDone("77");
    expect(await w.rows()).toEqual([]);
    oq.remember(finishedSteps(w.items)); // what the audit does
    w.items[0]!.cts = w.now + 1; // mc-autoclear R7 adds a note
    expect(await w.rows()).toEqual([]);
    w.items[0]!.action = "Tap Approve for the second restart";
    expect(await w.rows()).toHaveLength(1);
  });
  test("an answered bot step stays answered when the tracker writes the card again (gate cards are never queued)", async () => {
    const { w, oq } = world({ items: [{ id: "g", t: "Gate: arm", s: "waiting", action: "Check the numbers", cts: 1 }] });
    await oq.postSteps(w.items);
    w.now += 91_000;
    await oq.postSteps(w.items);
    w.asks.markAnswered([w.links[0]![1].split("/").at(-1)!], "pick", w.now, "✅ Done");
    w.items[0] = { ...w.items[0]!, cts: w.now + 9e6 };
    expect(await w.rows()).toEqual([]);
  });
  test("trading text never leaves trading channels", async () => {
    const gone = { name: "", archived: false, trading: false, gone: true };
    const { w, oq } = world({ chans: { "401": gone, "402": gone } });
    const a = w.menu("401", Q("a", "Sell 500 NVDA at 182.50?")), b = w.menu("402", Q("b", "Of unknown origin?"));
    w.asks.setTrading(a.setId, true);
    await oq.repost(await w.unreachable());
    expect(w.sent).toEqual([]);
    expect(JSON.stringify(await w.rows())).not.toContain("NVDA");
    w.chans["500"] = { name: "trading", archived: false, trading: true };
    w.now += 11 * MIN;
    await oq.repost(await w.unreachable());
    expect(w.sent.map((x) => x.ch)).toEqual(["500", "500"]);
    expect(JSON.stringify(await w.rows())).not.toContain("NVDA");
    expect(b.setId).toBeTruthy();
  });
  test("only the missing question of a set is posted again, and a failing one never repeats the others", async () => {
    const { w, oq } = world();
    const s = w.asks.create(JOB, [Q("a", "First?"), Q("b", "unsendable second?")], w.now);
    for (let i = 0; i < 10; i++) { w.now += 2 * 3600_000; await oq.repost(await w.unreachable()); }
    expect(w.sent.map((x) => x.q)).toEqual(["First?"]);
    w.asks.recordMessage(s.setId, 1, "9001");
    oq.menuDeleted("9001");
    expect(Object.keys(w.asks.openSets()[0]!.messageIds ?? {})).toEqual(["0"]);
  });
  test("labels in the published list carry no secret", async () => {
    const { w } = world();
    w.menu(JOB, Q("a", `Use ghp_${"a1B2".repeat(9)} for the deploy?`));
    expect(JSON.stringify(await w.rows())).not.toContain("a1B2a1B2");
  });
  test("the same plain question of another job keeps its own menu", () => {
    const { w } = world();
    const q = () => extractAsk(withOwnerMenu("Should I go ahead?").text).questions![0]!;
    const a = w.menu(JOB, q());
    w.now += 1;
    const b = w.menu(MC, q());
    w.asks.sweepRepeats(w.now);
    w.asks.markAnswered([a.id], "pick", w.now, "✅ Yes");
    w.asks.closeCopies(a.setId, w.now);
    w.asks.answerRepeats(a.setId, w.now);
    w.asks.sweepRepeats(w.now);
    expect(w.asks.openSets().filter((s) => !s.answered).map((s) => s.setId)).toEqual([b.setId]);
    expect(dropRepeatedQuestions([q()], [], w.asks.answeredSets(), undefined, "elsewhere").keep).toHaveLength(1);
  });
  test("real steps that mention a message or a menu are steps", () => {
    for (const action of ["Read the error message and decide whether to roll back", "Answer the supplier's message about the invoice", "Answer the PR #12 question: merge, close or keep open"])
      expect(openCardStep({ id: "x", s: "waiting", action })).toBe(true);
    for (const action of ["Answer the open question menu (link)", "Read the linked message and reply in Discord", "Answer the decision menu in Chief", "Answer the Discord owner-gate menu for risk-settings"])
      expect(openCardStep({ id: "x", s: "waiting", action })).toBe(false);
  });
  test("an old menu answered today stays answered for 7 days, not expired", () => {
    const { w } = world();
    const m = w.menu(JOB, Q("a", "Which plan?"));
    w.now += 10 * DAY;
    w.asks.markAnswered([m.id], "reaction", w.now, "yes");
    w.asks.openSets(undefined, w.now + DAY);
    expect(w.asks.unedited(w.now + DAY)).toEqual([]);
  });
  test("a plain question is asked again after an auto-decision, not after the owner's answer or while it is open", () => {
    const { w, oq } = world();
    const m = w.menu(JOB, extractAsk(withOwnerMenu("What should the new channel be called?").text).questions![0]!);
    expect(oq.alreadyAsked(JOB, "What should the new channel be called?")).toBe(true);
    expect(oq.alreadyAsked(MC, "What should the new channel be called?")).toBe(false);
    w.asks.markAnswered([m.id], "reply", w.now, "ops");
    expect(oq.alreadyAsked(JOB, "What should the new channel be called?")).toBe(true);
    const { w: w2, oq: oq2 } = world();
    const s = w2.asks.create(JOB, [extractAsk(withOwnerMenu("What should the new channel be called?").text).questions![0]!], w2.now);
    w2.asks.answerAuto(s.setId, { [s.questions[0]!.id]: ["Other: you decide"] }, w2.now);
    expect(oq2.alreadyAsked(JOB, "What should the new channel be called?")).toBe(false);
  });
  test("TypeScript and Python apply the same card rule (Python reads the finished steps the bot publishes)", async () => {
    const { w, oq } = world();
    const m = w.menu(JOB, Q("a", "Which plan?")), back = w.menu(JOB, Q("b", "Which name?"));
    w.asks.markAnswered([m.id], "pick", w.now, "Yes");
    oq.stepDone("8002");
    const step = w.menu(JOB, stepQuestion({ id: "c13", action: "Send it" }));
    w.asks.markAnswered([step.id], "pick", w.now, "Done");
    const base = [{}, { q: url(JOB, m.id) }, { q: url(JOB, m.id), cts: w.now + 5 }, { q: url(JOB, back.id) }, { q: url(JOB, "8002") }, { s: "blocked", blockedBy: "y" }, { s: "blocked", blockedBy: ["ext:gitlab"] }, { s: "blocked", ext: "x" }, { s: "partial" }, { queued: 1 }, { action: "Answer the open question menu (link)" }, { action: "Read the error message and decide" }, { n: "🧾 Receipt blocked (x): Needs Chief: go" }, { action: "Send it", cts: 9 }];
    const cards = base.map((o, i): McItem => ({ id: `c${i}`, s: "waiting", action: "Pay the invoice", cts: 1, ...o }));
    w.items = cards;
    await w.rows();
    writeFileSync(join(w.dir, "items.json"), JSON.stringify({ items: cards }));
    const ch = { send: async () => ({}), messages: { fetch: async () => new Map() } };
    await new NeedsYouBoard({ getChannel: async () => ch as never, botId: () => "bot", itemsFile: join(w.dir, "items.json"), stateFile: join(w.dir, "s.json"), dash: DASH, log: () => {}, now: () => w.now + 10, alerts: false, alertsOnly: true, asksFile: join(w.dir, "asks.json"), chanInfo: async () => live, guildId: G }).refresh();
    const r = Bun.spawnSync(["python3", "-B", "-c", `import json,sys; sys.path.insert(0, ${JSON.stringify(join(import.meta.dir, "../../kit/bin"))}); import mc_steps; print(json.dumps([mc_steps.open_card_step(c) for c in json.load(open(${JSON.stringify(join(w.dir, "items.json"))}))["items"]]))`], { env: { ...process.env, MC_BOT_STATE_DIR: w.dir } });
    const want = [true, false, true, true, false, true, false, false, false, false, false, true, false, false];
    expect(cards.map((x) => openCardStep(x))).toEqual(want);
    expect(JSON.parse(r.stdout.toString())).toEqual(want);
  });
});

describe("fresh-context review, round 2", () => {
  test("Cancel on a step menu does not post it again before the card moves", async () => {
    const { w, oq } = world({ items: [{ id: "c", t: "C", s: "waiting", action: "Pay", cts: 1 }] });
    await oq.postSteps(w.items);
    w.now += 91_000;
    await oq.postSteps(w.items);
    expect(w.sent).toHaveLength(1);
    await oq.postSteps([]); // audits while the menu is live
    w.now += 3600_000;
    w.asks.cancel(w.asks.openSets()[0]!.setId);
    await oq.postSteps(w.items);
    expect(w.sent).toHaveLength(1);
  });
  test("'Remind me tomorrow' ends the step for a day only", async () => {
    const { w } = world({ items: [{ id: "c", t: "C", s: "waiting", action: "Pay", cts: 1 }] });
    const m = w.menu(JOB, stepQuestion(w.items[0]!), "c");
    w.asks.answer(AskStore.customId(m.setId, 0), ["other"], w.now, "Remind me tomorrow");
    const file = join(w.dir, "asks.json");
    expect([...answeredAtByMenu(file, w.now + 3600_000).keys()]).toContain(m.id);
    expect([...answeredAtByMenu(file, w.now + 25 * 3600_000).keys()]).not.toContain(m.id);
  });
  test("a plain question the owner only asked back about is asked again; an answer counts for a day", () => {
    const { w, oq } = world();
    const text = "What should the new channel be called?";
    const m = w.menu(JOB, extractAsk(withOwnerMenu(text).text).questions![0]!);
    w.asks.answer(AskStore.customId(m.setId, 0), ["other"], w.now, "what do you mean?");
    expect(oq.alreadyAsked(JOB, text)).toBe(false);
    const n = w.menu(MC, extractAsk(withOwnerMenu(text).text).questions![0]!);
    w.asks.markAnswered([n.id], "reply", w.now, "ops");
    expect(oq.alreadyAsked(MC, text)).toBe(true);
    w.now += 3 * DAY;
    expect(oq.alreadyAsked(MC, text)).toBe(false);
  });
  test("an old Yes never answers the same plain question days later", () => {
    const { w } = world();
    const q = () => extractAsk(withOwnerMenu("Want me to go ahead?").text).questions![0]!;
    const a = w.menu(JOB, q());
    w.asks.answer(AskStore.customId(a.setId, 0), ["0"], w.now);
    const drop = (now: number) => dropRepeatedQuestions([q()], w.asks.openSets(undefined, now), w.asks.answeredSets(), undefined, JOB, now).repeated.length;
    expect(drop(w.now + MIN)).toBe(1);
    w.now += 5 * DAY;
    expect(drop(w.now)).toBe(0);
    const b = w.menu(JOB, q());
    w.asks.sweepRepeats(w.now);
    expect(w.asks.openSets().filter((s) => !s.answered).map((s) => s.setId)).toEqual([b.setId]);
  });
  test("a chained blocked card with its own step stays in the Blocked section of the Master queue", async () => {
    const items = [{ id: "dep", t: "Dep", s: "running", job: "wB:p1", cts: 1 }, { id: "x", t: "X", s: "blocked", blockedBy: ["dep"], action: "Pay the invoice", cts: 1 }] as McItem[];
    const needs = new Set(needsRows(items as never, 10, DASH, []).map((r) => r.key.slice(5)));
    expect(needs.has("x")).toBe(false);
    expect(cardRows(items as never, new Map(), 10, DASH, undefined, new Map(), undefined, needs).find((r) => r.key === "card:x")?.state).toBe("blocked");
  });
  test("another card's menu with the same words is no replacement", () => {
    const mk = (setId: string, card: string, createdAt: number) => ({ setId, card, channelId: MC, questions: [Q("a", "Should I go ahead?")], answers: {}, createdAt, messageIds: { "0": "1" } }) as never;
    expect(closeRefusal(mk("a", "A", 0), "asked-again", [mk("b", "B", 1)], { now: 0, cardDestroyed: () => false, linkedBy: () => [], ownerAnswered: () => false })).not.toBeNull();
  });
  test("a trading card's menu in a neutral channel never moves to Chief; a failed lookup moves nothing", async () => {
    const { w, oq } = world({ chans: { "401": { name: "", archived: false, trading: false, gone: true }, "402": null }, items: [{ id: "nochan", t: "T", area: "trading", s: "running" }] });
    const a = w.menu("401", Q("a", "Sell 500 NVDA at 182.50?"), "nochan");
    w.asks.setTrading(a.setId, false);
    const b = w.menu("402", Q("b", "Fine channel?"));
    w.asks.setTrading(b.setId, false);
    await oq.repost([a.setId, b.setId]);
    expect(w.sent).toEqual([]);
    expect(JSON.stringify(await w.rows())).not.toContain("NVDA");
  });
  test("the bot's old step menus close when the card's step changes or the card is done", async () => {
    const { w, oq } = world({ items: [{ id: "c", t: "C", s: "waiting", action: "Pay", cts: 1 }] });
    const first = w.menu(JOB, stepQuestion(w.items[0]!), "c"), own = w.menu(JOB, Q("plan", "Which plan?"), "c");
    await oq.postSteps([]);
    expect(w.stripped).toEqual([]);
    w.items[0]!.action = "Pay by card";
    await oq.postSteps([]);
    expect(w.stripped).toEqual([first.setId]);
    w.items[0]!.s = "done";
    await oq.postSteps([]);
    expect(w.asks.openSets().map((s) => s.setId)).toEqual([own.setId]); // a job's own question stays
  });
  test("a plain question answered by a reaction is asked again days later and keeps its new menu", () => {
    const { w } = world();
    const q = () => extractAsk(withOwnerMenu("Want me to go ahead?").text).questions![0]!;
    const a = w.menu(JOB, q());
    w.asks.markAnswered([a.id], "reaction", w.now);
    w.now += 3 * DAY;
    expect(dropRepeatedQuestions([q()], w.asks.openSets(undefined, w.now), w.asks.answeredSets(), undefined, JOB, w.now).keep).toHaveLength(1);
    const b = w.menu(JOB, q());
    w.asks.sweepRepeats(w.now);
    expect(w.asks.openSets(undefined, w.now).filter((s) => !s.answered).map((s) => s.setId)).toEqual([b.setId]);
  });
  test("a put-off step is not remembered as finished", () => {
    const { w } = world({ items: [{ id: "c", t: "C", s: "waiting", action: "Pay", cts: 1 }] });
    const m = w.menu(JOB, Q("a", "Pay now?"), "c");
    w.items[0]!.q = url(JOB, m.id);
    w.asks.answer(AskStore.customId(m.setId, 0), ["other"], w.now, "Remind me tomorrow");
    setOwnerStepSource(() => new Set(), () => answeredAtByMenu(join(w.dir, "asks.json"), w.now));
    expect(openCardStep(w.items[0]!)).toBe(false);
    expect(finishedSteps(w.items)).toEqual([]);
  });
  test("a job that asks for the same step again gets a new row; an automatic note does not", async () => {
    const { w, oq } = world({ items: [{ id: "c", t: "C", s: "waiting", action: "Unlock the phone", cts: 1, actionAt: 1, q: url(JOB, "8800") }] });
    const audit = async () => { const n = (await w.rows()).length; oq.remember(finishedSteps(w.items)); return n; };
    oq.stepDone("8800");
    expect(await audit()).toBe(0);
    w.now += MIN;
    Object.assign(w.items[0]!, { cts: w.now, q: "" });
    expect(await audit()).toBe(0);
    Object.assign(w.items[0]!, { cts: w.now, actionAt: w.now }); // mc set c waiting --action "Unlock the phone"
    expect(await audit()).toBe(1);
    w.now += MIN;
    w.items[0]!.q = url(JOB, "8801"); // the second request, done too
    oq.stepDone("8801");
    expect(await audit()).toBe(0);
    w.now += MIN;
    Object.assign(w.items[0]!, { cts: w.now, q: "" });
    expect(await audit()).toBe(0);
  });
});
