import { afterAll, afterEach, describe, expect, test } from "bun:test";
import type { Client, Message } from "discord.js";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildIdleArchiveAskBlock, classify, idleAskCandidates, keepOpenItem, type TrackerCard, type Verdict } from "../../src/channels/cleanup.ts";
import { channelIdsIn, checkOpenItems, HOLD_MARK, idleHold, isIdleArchiveText, linkedThreads, readTracker, withoutHeldOptions, type OpenItemDeps, type OpenItemState } from "../../src/channels/openitem.ts";
import { createTurnContext, type TurnContextDeps } from "../../src/main/turn-context.ts";
import { answersText, lateHeader, recoverLine } from "../../src/ask/ask.ts";
import { stripHoldNote, stripSyntheticAskHeader } from "../../src/router/router.ts";
import { formatAskQuestion } from "../../src/ask/askrows.ts";

// Card idle-ask-skip-open-items, owner 2026-12-26 (msg 1450000001652555776): "Never suggest destroying or archiving
// idle channels if there is a open item for it". Menu #ebc1a2 offered 3 channels with an open item, and a 4th for a
// running process: that reason comes before the open-item check, so it can hide an open item.

const H = 3_600_000;
const OPEN = "1450000001648361472", DONE = "1450000001644167168", NONE = "1450000001619001344", THREAD = "1450000001623195648";
const items: TrackerCard[] = [
  { id: "open-card", s: "partial", q: `https://discord.com/channels/1450000000016777216/${OPEN}/1` },
  { id: "done-card", s: "done", q: `https://discord.com/channels/1450000000016777216/${DONE}/1` },
  { id: "dropped-card", s: "dropped", n: "rig-github-dropped" },
];
const target = (channelId: string, slug = `rig-github-${channelId}`) => ({ slug, channelId });
const base = { name: "rig-github-x", idleMs: 60 * H, thresholdMs: 24 * H, lastFromOwner: false, lastText: "Done. Report posted.", agentStatus: "idle", busy: false, ended: true };

const dir = mkdtempSync(join(tmpdir(), "open-item-"));
const trackerFile = join(dir, "items.json");
writeFileSync(trackerFile, JSON.stringify({ items }));
const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("sweep: a channel with an open item is kept", () => {
  const unsure: [string, Partial<Parameters<typeof classify>[0]>][] = [
    ["a process still runs", { busy: true }],
    ["the owner spoke last", { lastFromOwner: true }],
    ["the last message asks a question", { lastText: "Should I push it?" }],
    ["the agent works", { agentStatus: "working" }],
    ["the open item is the reason", { openTrackerItem: true }],
    ["it looks finished", {}],
  ];
  test.each(unsure)("never a menu candidate when %s", (_why, over) => {
    const v = keepOpenItem(classify({ ...base, ...over }), items, target(OPEN));
    expect(v).toEqual({ kind: "kept", reason: "kept: open item `open-card` (partial)" });
    expect(idleAskCandidates([{ v, e: { channelId: OPEN } }], {}, 0)).toEqual([]);
  });

  test("done-only, dropped-only and unmatched channels keep their verdict and stay candidates", () => {
    const asks = classify({ ...base, lastText: "Should I push it?" });
    for (const t of [target(DONE), target(NONE), target(NONE, "rig-github-dropped")]) {
      expect(keepOpenItem(asks, items, t)).toBe(asks);
      expect(keepOpenItem(classify(base), items, t).kind).toBe("finished");
    }
    const row = { v: asks, e: { channelId: DONE } };
    expect(idleAskCandidates([row], {}, 0)).toEqual([row]);
    expect(idleAskCandidates([row], { [DONE]: 0 }, 6 * 24 * H)).toEqual([]); // at most once per week, as before
    const unreadable: Verdict = { kind: "unsure", reason: "channel messages unreadable" };
    expect(idleAskCandidates([{ v: unreadable, e: { channelId: DONE } }], {}, 0)).toEqual([]);
  });

  test("an unreadable tracker keeps every idle channel; active and protected verdicts do not change", () => {
    expect(keepOpenItem(classify(base), null, target(NONE)).kind).toBe("kept");
    const active = classify({ ...base, idleMs: H });
    expect(keepOpenItem(active, items, target(OPEN))).toBe(active);
    expect(() => readTracker(join(dir, "missing.json"))).toThrow("tracker unreadable");
  });

  test("a card that links only a thread keeps the thread's channel", () => {
    const t = [{ id: "thread-card", s: "waiting", src: `https://discord.com/channels/1/${THREAD}/5` }];
    expect(keepOpenItem(classify(base), t, target(NONE)).kind).toBe("finished");
    expect(keepOpenItem(classify(base), t, { ...target(NONE), threadIds: [THREAD] }).kind).toBe("kept");
  });
});

/** Fake Discord: channel name, messages; `fail` gives the HTTP status for a path. */
function fakeDiscord(texts: Record<string, string[]>, fail: (path: string) => number | undefined = () => undefined): void {
  globalThis.fetch = (async (url: string | URL | Request) => {
    const path = String(url).split("/api/v10")[1]!;
    const status = fail(path);
    if (status) return new Response("{}", { status });
    const id = path.split("/")[2]!.split("?")[0]!;
    if (id === THREAD) return Response.json({ parent_id: NONE });
    if (!path.includes("/messages")) return Response.json({ name: `rig-github-${id}` });
    if (path.includes("before=")) return Response.json([]);
    return Response.json((texts[id] ?? []).map((content, i) => ({ id: String(i + 1), author: { id: "1" }, timestamp: "2026-12-20T00:00:00Z", content })));
  }) as typeof fetch;
}
const deps = (over: Partial<OpenItemDeps> = {}): OpenItemDeps => ({
  token: "t", trackerFile, entries: [],
  channels: [OPEN, DONE, NONE].map((id) => ({ id, name: `rig-github-${id}` })), ...over,
});

describe("checkOpenItems", () => {
  test("open, clear, gone and unknown", async () => {
    fakeDiscord({}, (p) => (p === `/channels/${NONE}` ? 404 : p.startsWith(`/channels/${THREAD}`) ? 500 : undefined));
    const r = await checkOpenItems([OPEN, DONE, NONE, THREAD], deps());
    expect(r.get(OPEN)).toEqual({ state: "open", cards: "`open-card` (partial)" });
    expect(r.get(DONE)).toEqual({ state: "clear" });
    expect(r.get(NONE)).toEqual({ state: "gone" });
    expect(r.get(THREAD)?.state).toBe("unknown");
  });

  test("matches by a card id in the messages and by pane; an unreadable tracker is unknown", async () => {
    fakeDiscord({ [DONE]: ["Card: `open-card`"] });
    expect((await checkOpenItems([DONE], deps())).get(DONE)?.state).toBe("open");
    const f = join(dir, "pane.json");
    writeFileSync(f, JSON.stringify({ items: [{ id: "pane-card", s: "running", job: "wB:p9" }] }));
    const entries = [{ channelId: NONE, paneId: "wB:p1" }, { channelId: NONE, paneId: "wB:p9" }];
    expect((await checkOpenItems([NONE], deps({ trackerFile: f, entries }))).get(NONE)?.state).toBe("open");
    expect((await checkOpenItems([NONE], deps({ trackerFile: join(dir, "missing.json") }))).get(NONE)?.state).toBe("unknown");
  });

  test("linkedThreads: only open cards' unknown ids; 404 and 403 are skipped, other errors throw", async () => {
    fakeDiscord({});
    const t = [{ id: "a", s: "open", q: `https://discord.com/channels/1/${THREAD}/5` }, { id: "b", s: "done", q: "https://discord.com/channels/1/1450000001614807040/5" }];
    expect(await linkedThreads("t", t, new Set())).toEqual(new Map([[NONE, [THREAD]]]));
    fakeDiscord({}, () => 403);
    expect((await linkedThreads("t", t, new Set())).size).toBe(0);
    fakeDiscord({}, () => 500);
    expect(linkedThreads("t", t, new Set())).rejects.toThrow("500");
  });
});

describe("answers to an older idle-archive menu", () => {
  const q = buildIdleArchiveAskBlock([OPEN, DONE, NONE].map((channelId) => ({ channelId, name: `rig-github-${channelId}`, detail: "rig, 47h: a process still runs in the tab" })), Date.UTC(2026, 11, 26)).questions[0];
  const states = (over: Record<string, OpenItemState> = {}) => async (ids: string[]) =>
    new Map(ids.map((id) => [id, over[id] ?? (id === OPEN ? { state: "open" as const, cards: "`open-card` (partial)" } : { state: "clear" as const })]));
  const answer = (...picks: string[]) => answersText({ questions: [q], answers: { [q.id]: picks } });
  const menu = q.options.join("\n");

  test("a picked open-item channel stays; the note and the owner line name it, not the others", async () => {
    const text = answer(q.options[0]!, q.options[1]!);
    expect(isIdleArchiveText(text)).toBe(true);
    const r = await idleHold(`${text}\n${menu}`, deps(), states());
    expect(r.note).toContain(OPEN);
    expect(r.note).toContain("Do not archive or delete them and do not close their tabs");
    expect(r.note.split("Checked:")[0]).not.toContain(DONE);
    expect(r.notice).toContain(OPEN);
    expect(r.notice).toContain("`open-card` (partial)");
    expect(r.notice).not.toContain(DONE);
    expect(isIdleArchiveText(`${text}\n${r.note}`)).toBe(false); // a forwarded or restored turn is not checked again
  });

  test("a typed 'all of them' and a failed check also keep the channel", async () => {
    const r = await idleHold(`${answer("Other: all of them")}\n${menu}`, deps(), states({ [NONE]: { state: "unknown", why: "x" } }));
    expect(r.notice).toContain(OPEN);
    expect(r.notice).toContain(NONE);
    expect(r.notice).toContain("could not be checked");
  });

  test("a late tap on a lost menu is recognised, with and without a link in it", async () => {
    const content = formatAskQuestion({ ...q }, 0, 1, "");
    const late = `${lateHeader("lost")}\n${recoverLine(content, 0)}`;
    expect(isIdleArchiveText(late)).toBe(true);
    expect((await idleHold(late, deps(), states())).notice).toContain(OPEN);
    const blind = await idleHold(`${lateHeader("lost")}\n${recoverLine(content, null, "all")}`, deps(), states());
    expect(blind).toMatchObject({ notice: null });
    expect(blind.note).toStartWith(HOLD_MARK);
    expect(blind.note).toContain("none was checked");
  });

  test("nothing held: no owner line; a deleted channel is not held", async () => {
    const r = await idleHold(menu, deps(), states({ [OPEN]: { state: "gone" } }));
    expect(r.notice).toBeNull();
    expect(r.note).toContain("none of the checked channels has an open item now");
  });

  test("older and hand-written menus: plain channel names resolve, and other questions are left alone", () => {
    for (const x of ["Which of these idle channels may I archive (and close their Herdr tabs when idle)?", "Which of the 3 remaining unmerged/no-PR idle channels may I archive?", "Idle channels: which may be archived?"])
      expect(isIdleArchiveText(x)).toBe(true);
    for (const x of ["May I archive these idle channels?", "Can I delete these idle channels?", "Which idle Discord channels may I archive?", "Idle channels: OK with archiving them?"])
      expect(isIdleArchiveText(x)).toBe(true);
    expect(isIdleArchiveText("The channel is idle.\nShould I delete the branch?")).toBe(false);
    for (const x of ["The job is idle in channel A. Delete its git worktree?", "Which channel should get the idle-channel archive report?"])
      expect(isIdleArchiveText(x)).toBe(false); // unrelated menus keep their options
    expect(isIdleArchiveText("Which channel should get the report?")).toBe(false);
    expect(channelIdsIn("🤖-fom-setup-tools, None, keep all", [{ id: "1", name: "🤖-fom-setup-tools" }, { id: "2", name: "🤖-fom-setup" }, { id: "3", name: "all" }])).toEqual(["1"]);
  });

  test("withoutHeldOptions: held channels leave the menu, an empty menu is dropped, other questions pass", async () => {
    const other = { id: "o", question: "Which plan?", options: ["A", "B"], multi: false };
    const r = await withoutHeldOptions([{ ...q, recommended: 1, descriptions: ["a", "b", "c", "d"] }, other], deps(), states());
    expect(r.held).toEqual([OPEN]);
    expect(r.questions[0]).toMatchObject({ options: q.options.slice(1), descriptions: ["b", "c", "d"] });
    expect(r.questions[0]).not.toHaveProperty("recommended");
    expect(r.questions[1]).toBe(other);
    expect((await withoutHeldOptions([{ ...q, options: [q.options[0]!, "None, keep all"] }], deps(), states())).questions).toEqual([]);
    const both = { ...q, question: `Idle channels ${q.options[0]} and ${q.options[1]}: which may I archive?` };
    expect((await withoutHeldOptions([both], deps(), states())).questions[0]!.options).toEqual(q.options.slice(1)); // named in the question too: only options go
    expect((await withoutHeldOptions([q], deps(), states({ [OPEN]: { state: "clear" } }))).questions[0]).toBe(q);
  });
});

describe("bot wiring (src/main/turn-context.ts)", () => {
  const q = buildIdleArchiveAskBlock([OPEN, DONE].map((channelId) => ({ channelId, name: `rig-github-${channelId}` })), Date.UTC(2026, 11, 26)).questions[0];
  const menuText = formatAskQuestion({ ...q }, 0, 1, "");
  const calls: string[][] = [];
  const make = (known: boolean, cache: unknown[] = [], check?: TurnContextDeps["check"]) => {
    const sent: string[] = [];
    const fetched = { id: "9", channel: null as unknown, content: menuText, embeds: [], attachments: new Map(), author: { id: "BOT", bot: true, username: "omp" }, url: "u" };
    const channel = { isTextBased: () => true, isSendable: () => true, messages: { fetch: async () => fetched }, send: async (o: { content: string }) => void sent.push(o.content) };
    fetched.channel = channel;
    const ctx = createTurnContext({
      client: { user: { id: "BOT" }, guilds: { cache: new Map([["G", { channels: { cache: new Map(cache.map((c, i) => [i, c])) } }]]) }, channels: { fetch: async () => channel } } as unknown as Client,
      ownerId: "OWNER", guildId: "G", trackerFile, token: () => "t", isLight: () => false, entries: () => [], log: () => {},
      asks: { openSets: () => [], closedSets: () => (known ? [{ questions: [q] }] : []) } as unknown as TurnContextDeps["asks"],
      check: check ?? (async (ids) => { calls.push(ids); return new Map(ids.map((id) => [id, id === OPEN ? { state: "open", cards: "`open-card` (partial)" } : { state: "clear" }])); }),
    });
    return { ctx, sent, msg: { channel } as unknown as Message };
  };

  test.each([["known", true], ["lost", false]])("an answer to a %s menu gets the note once, and the owner one line", async (_n, known) => {
    const { ctx, sent, msg } = make(known);
    const text = answersText({ questions: [q], answers: { [q.id]: ["Other: all of them"] } });
    const out = await ctx.holdIdleAnswer(msg, { text, menuIds: ["9"] });
    expect(out!.text).toStartWith(text); // the owner's words stay
    expect(out!.text).toContain(`${HOLD_MARK} these channels stay`);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("`open-card` (partial)");
    expect(await ctx.holdIdleAnswer(msg, out)).toBe(out);
    // The note names the held card: stack and job routing must not see it (the answer would go to that card's job).
    expect(stripHoldNote(out!.text)).toBe(text);
    expect(stripSyntheticAskHeader(out!.text)).toBe(stripSyntheticAskHeader(text));
    expect(sent).toHaveLength(1);
  });

  test("other turns pass without a check; a quoted menu carries the note; posted menus lose held channels", async () => {
    const { ctx, msg, sent } = make(true);
    calls.length = 0;
    const plain = { text: "- Which plan? → A" };
    expect(await ctx.holdIdleAnswer(msg, plain)).toBe(plain);
    expect(await ctx.holdIdleAnswer(msg, undefined)).toBeUndefined();
    expect(calls).toEqual([]);
    expect((await ctx.fetchQuoted("1", "9"))!.content).toStartWith(`${HOLD_MARK} these channels stay`);
    await ctx.fetchQuoted("1", "9");
    expect(sent).toHaveLength(1); // the owner line once, although routing and run both read the quote
    expect(sent[0]).toContain("`open-card` (partial)");
    expect((await ctx.offerableIdle([q], msg.channel as never))![0]!.options).toEqual(q.options.slice(1));
    const free = [{ ...q, options: q.options.slice(1) }];
    expect(await ctx.offerableIdle(free, msg.channel as never)).toBe(free); // unchanged: the same array
    expect(await ctx.offerableIdle([{ ...q, options: [q.options[0]!, "None, keep all"] }], msg.channel as never)).toBeNull();
    expect(sent.at(-1)).toContain("menu not posted");
  });

  test("a pick typed under a closed menu (closedMenuContext form) gets the note", async () => {
    const { ctx, sent, msg } = make(true);
    const typed = `[Answers to your questions] The owner typed "1" as his pick for a menu that has no buttons any more:\n- "${q.question}" (https://discord.com/channels/1/2/3) -> ${q.options[0]} (menu expired)`;
    expect((await ctx.holdIdleAnswer(msg, { text: typed }))!.text).toContain(`${HOLD_MARK} these channels stay`);
    expect(sent).toHaveLength(1);
  });

  test("a cached thread is no known channel, so a card that links only the thread still counts", async () => {
    let known: string[] = [];
    const { ctx, msg } = make(true, [{ id: NONE, name: "a", isThread: () => false }, { id: THREAD, name: "t", isThread: () => true }], async (_ids, d) => { known = d.channels.map((c) => c.id); return new Map(); });
    await ctx.offerableIdle([q], msg.channel as never);
    expect(known).toEqual([NONE]);
  });

  test("main.ts uses them for every turn, menu and re-asked menu", () => {
    const main = readFileSync(join(import.meta.dir, "../../src/main.ts"), "utf8");
    expect(main).toContain("await handleTurn(msg, await holdIdleAnswer(msg, asOwner), gate);");
    expect(main).toContain("ask.questions = await offerableIdle(ask.questions, target)");
    expect(main).toContain("await offerableIdle(c.questions, i.channel)");
    expect(main).toContain("await holdIdleAnswer(msg, { text: ctx })");
    expect(main).toContain("stripSyntheticAskHeader(text) : stripHoldNote(text)");
    expect(main).toContain("[stripHoldNote(text), ...askRefs.questionTexts]");
  });
});

describe("purge-archive.py", () => {
  const py = (body: string, home = dir) => {
    const script = join(import.meta.dir, "../../scripts/purge-archive.py");
    const r = Bun.spawnSync(["python3", "-B", "-c", `
import importlib.util
spec = importlib.util.spec_from_file_location("pa", ${JSON.stringify(script)})
pa = importlib.util.module_from_spec(spec); spec.loader.exec_module(pa)
${body}
print("OK")`], { env: { ...process.env, HOME: home } });
    expect(r.stdout.toString()).toContain("OK");
    return r.stderr.toString();
  };

  test("open_items uses the sweep's match: id, message card id, thread; done-only and unmatched are released", () => {
    const err = py(`
pa.ITEMS = ${JSON.stringify(trackerFile)}
msg = lambda t, e="": {"content": t, **({"embedText": e} if e else {})}
copy = lambda ms, ts=(): {"messages": ms, "threads": list(ts)}
row = lambda i, c=None: pa.match_row({"id": i, "name": "rig-github-" + i}, None, c)
assert pa.open_items([row("${OPEN}"), row("${DONE}"), row("${NONE}")]) == {"${OPEN}": "kept: open item \`open-card\` (partial)", "${DONE}": None, "${NONE}": None}
for c in (copy([msg("Card: \`open-card\`")] + [msg("x")] * 300), copy([msg("", "Card: open-card")]), copy([], [{"id": "7", "messages": [msg("item:open-card")]}]), copy([], [{"id": "${OPEN}", "messages": []}])):
    assert pa.open_items([row("${NONE}", c)])["${NONE}"], c
assert pa.open_items([row("${NONE}", copy([msg("x")] * 20 + [msg("Card: \`open-card\`")] + [msg("x")] * 100))])["${NONE}"] is None  # same range as the sweep
`);
    expect(err).toBe("");
  });

  test("a failed match holds every channel", () => {
    const err = py(`
pa.ITEMS = "/nonexistent/items.json"
assert pa.open_items([{"id": "1", "name": "a"}]) == {"1": "kept: open items could not be checked"}
`);
    expect(err).toContain("open-item match failed");
  });
});
