import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deletable, FmCleaner, Ledger, lastRoutedLine, linksMessage, LOCAL_ROW_EMOJI, localPromptTitle, routedFinished, routedNeedingTitle, routedRowShown, routedTitle, renderDeletedPage, type CardRef, type Entry, type World } from "../../src/channels/fmclean.ts";

const dir = () => mkdtempSync(join(tmpdir(), "fmclean-"));
const w = (p: Partial<World> = {}): World => ({ now: 1_000_000, voice: false, menuOpen: () => false, jobActive: () => false, ...p });
const routed = (p: Partial<Entry> = {}): Entry => ({ v: 1, id: "100", kind: "owner-routed", state: "tracked", channelId: "fm", at: 1, copyUrl: "https://discord.com/channels/g/t/900", copyId: "900", copyOk: true, jobId: 7, stack: "discord", ...p });

type Harness = { c: FmCleaner; ledger: Ledger; deleted: string[]; cards: Record<string, { src?: string; q?: string }>; alerts: string[]; world: Omit<World, "now">; archived: Entry[][] };
function harness(o: { enabled?: boolean; setCardFails?: boolean; deleteResult?: "ok" | "gone" | "error"; archiveFails?: boolean; ledgerFile?: string; cardsUnreadable?: boolean; onDelete?: () => void } = {}): Harness {
  const ledger = new Ledger(o.ledgerFile ?? join(dir(), "ledger.jsonl"));
  const deleted: string[] = [];
  const alerts: string[] = [];
  const archived: Entry[][] = [];
  const cards: Record<string, { src?: string; q?: string }> = {};
  const world: Omit<World, "now"> = { voice: false, menuOpen: () => false, jobActive: () => false };
  const c = new FmCleaner({
    ledger,
    enabled: () => o.enabled ?? true,
    now: () => 1_000_000,
    world: () => world,
    cardsLinking: (id) =>
      o.cardsUnreadable ? null : Object.entries(cards).flatMap(([cid, v]) => (["src", "q"] as const).filter((f) => linksMessage(v[f], id)).map((field): CardRef => ({ id: cid, field }))),
    setCard: async (card, url) => {
      if (o.setCardFails) return false;
      cards[card.id]![card.field] = url;
      return true;
    },
    deleteMessage: async (_ch, id) => {
      o.onDelete?.();
      const r = o.deleteResult ?? "ok";
      if (r !== "error") deleted.push(id);
      return r;
    },
    archive: async (g) => {
      if (o.archiveFails) return null;
      archived.push(g);
      return { copyUrl: "https://discord.com/channels/g/arch/555", copyId: "555" };
    },
    alert: (t) => alerts.push(t),
    log: () => {},
  });
  return { c, ledger, deleted, cards, alerts, world, archived };
}

describe("deletable (pure)", () => {
  test("routed with a verified copy and a job is deletable", () => {
    expect(deletable(routed(), w())).toEqual({ ok: true });
  });
  test("incomplete copy is held (never deleted)", () => {
    expect(deletable(routed({ copyOk: false }), w())).toEqual({ hold: "copy-incomplete" });
    expect(deletable(routed({ copyUrl: undefined }), w())).toEqual({ hold: "copy-incomplete" });
  });
  test("not received by the stack yet: held", () => {
    expect(deletable(routed({ jobId: undefined }), w())).toEqual({ hold: "not-received" });
  });
  test("voice call holds everything", () => {
    expect(deletable(routed(), w({ voice: true }))).toEqual({ hold: "voice" });
  });
  test("open menu holds; unknown menu state holds too", () => {
    expect(deletable(routed(), w({ menuOpen: () => true }))).toEqual({ hold: "menu-open" });
    expect(deletable(routed(), w({ menuOpen: () => undefined }))).toEqual({ hold: "menu-open" });
  });
  test("route note is due only when its job ended", () => {
    const note = routed({ kind: "route-note", jobState: "running" });
    expect(deletable(note, w())).toEqual({ hold: "not-due" });
    expect(deletable({ ...note, jobState: "done" }, w())).toEqual({ ok: true });
    expect(deletable({ ...note, jobState: "failed" }, w())).toEqual({ ok: true });
  });
  test("quick-answer pair: due time and active job hold the whole pair", () => {
    const owner: Entry = { v: 1, id: "1", kind: "owner-local", state: "tracked", channelId: "fm", at: 1, pairId: "1", dueAt: 999_000 };
    const ans: Entry = { v: 1, id: "2", kind: "quick-answer", state: "tracked", channelId: "fm", at: 2, pairId: "1", dueAt: 2_000_000 };
    expect(deletable(owner, w(), [owner, ans])).toEqual({ hold: "not-due" });
    const due = { ...ans, dueAt: 999_000 };
    expect(deletable(owner, w(), [owner, due])).toEqual({ ok: true });
    expect(deletable(owner, w({ jobActive: (e) => e.id === "1" }), [owner, due])).toEqual({ hold: "job-active" });
    expect(deletable({ ...owner, dueAt: undefined }, w(), [{ ...owner, dueAt: undefined }])).toEqual({ hold: "not-due" });
  });
  test("deleted / held entries are never deletable", () => {
    expect(deletable(routed({ state: "deleted" }), w())).toEqual({ hold: "not-due" });
    expect(deletable(routed({ state: "held" }), w())).toEqual({ hold: "not-due" });
  });
});

describe("allowlist: only tracked ids are ever deleted", () => {
  test("alerts, board, open menu, Approve button, secret form are never touched (not tracked)", async () => {
    const h = harness();
    h.c.track({ id: "100", kind: "owner-routed", channelId: "fm", copyUrl: "https://discord.com/channels/g/t/900", copyId: "900", copyOk: true, jobId: 1 });
    // The other messages (🔔 alert 201, board 202, ask menu 203, approve 204, 🔐 form 205) exist only in Discord.
    await h.c.sweep();
    expect(h.deleted).toEqual(["100"]);
    for (const id of ["201", "202", "203", "204", "205"]) expect(h.deleted).not.toContain(id);
  });
  test("disabled: nothing is deleted", async () => {
    const h = harness({ enabled: false });
    h.c.track({ id: "100", kind: "owner-routed", channelId: "fm", copyUrl: "https://x/900", copyOk: true, jobId: 1 });
    expect(await h.c.sweep()).toBe(0);
    expect(h.deleted).toEqual([]);
  });
});

describe("write-ahead order", () => {
  test("ledger has pending before the delete and deleted after", async () => {
    const h = harness();
    const file = h.ledger.file;
    h.c.track({ id: "100", kind: "owner-routed", channelId: "fm", copyUrl: "https://discord.com/channels/g/t/900", copyOk: true, jobId: 1 });
    await h.c.sweep();
    const states = readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l).state);
    expect(states).toEqual(["tracked", "pending", "deleted"]);
  });
  test("ledger write failure: no delete and one alert", async () => {
    const d = dir();
    const file = join(d, "ledger.jsonl");
    const h = harness({ ledgerFile: file });
    h.c.track({ id: "100", kind: "owner-routed", channelId: "fm", copyUrl: "https://x/900", copyOk: true, jobId: 1 });
    // The ledger path becomes a directory: appends fail for every user (CI runs as root, so chmod is not enough).
    rmSync(file);
    mkdirSync(file);
    await h.c.sweep();
    expect(h.deleted).toEqual([]);
    expect(h.alerts.length).toBe(1);
  });
  test("cards are re-pointed to the copy before the delete; a card that cannot be moved blocks it", async () => {
    const ok = harness();
    ok.cards.c1 = { src: "https://discord.com/channels/g/fm/100" };
    ok.cards.c2 = { q: "https://discord.com/channels/g/fm/100" };
    ok.c.track({ id: "100", kind: "owner-routed", channelId: "fm", copyUrl: "https://discord.com/channels/g/t/900", copyOk: true, jobId: 1 });
    await ok.c.sweep();
    expect(ok.cards.c1!.src).toBe("https://discord.com/channels/g/t/900");
    expect(ok.cards.c2!.q).toBe("https://discord.com/channels/g/t/900");
    expect(ok.deleted).toEqual(["100"]);

    const bad = harness({ setCardFails: true });
    bad.cards.c1 = { src: "https://discord.com/channels/g/fm/100" };
    bad.c.track({ id: "100", kind: "owner-routed", channelId: "fm", copyUrl: "https://x/900", copyOk: true, jobId: 1 });
    await bad.c.sweep();
    expect(bad.deleted).toEqual([]);
  });
  test("pending entries are finished after a restart; 404 counts as deleted", async () => {
    const file = join(dir(), "ledger.jsonl");
    writeFileSync(file, `${JSON.stringify(routed({ state: "pending" }))}\n`);
    const h = harness({ ledgerFile: file, deleteResult: "gone" });
    await h.c.sweep();
    expect(h.ledger.get("100")!.state).toBe("deleted");
    const again = new Ledger(file);
    expect(again.get("100")!.state).toBe("deleted");
  });
  test("a torn last ledger line is skipped", () => {
    const file = join(dir(), "ledger.jsonl");
    writeFileSync(file, `${JSON.stringify(routed())}\n{"v":1,"id":"1`);
    expect(new Ledger(file).get("100")?.kind).toBe("owner-routed");
  });
  test("delete error keeps the entry for the next sweep", async () => {
    const h = harness({ deleteResult: "error" });
    h.c.track({ id: "100", kind: "owner-routed", channelId: "fm", copyUrl: "https://x/900", copyOk: true, jobId: 1 });
    await h.c.sweep();
    expect(h.ledger.get("100")!.state).toBe("pending");
  });
});

describe("holds in the sweeper", () => {
  test("unreadable cards file: no delete (unknown = keep)", async () => {
    const h = harness({ cardsUnreadable: true });
    h.c.track({ id: "100", kind: "owner-routed", channelId: "fm", copyUrl: "https://x/900", copyOk: true, jobId: 1 });
    await h.c.sweep();
    expect(h.deleted).toEqual([]);
  });
  test("a call that starts mid-sweep stops the next delete", async () => {
    let world: Harness["world"] | undefined;
    const h = harness({ onDelete: () => void (world!.voice = true) });
    world = h.world;
    h.c.track({ id: "100", kind: "owner-routed", channelId: "fm", copyUrl: "https://x/900", copyOk: true, jobId: 1, at: 1 });
    h.c.track({ id: "101", kind: "owner-routed", channelId: "fm", copyUrl: "https://x/901", copyOk: true, jobId: 2, at: 2 });
    await h.c.sweep();
    expect(h.deleted).toEqual(["100"]);
  });
  test("a newer job id (restored after restart) replaces the old one", () => {
    const h = harness();
    h.c.track({ id: "1", kind: "owner-local", channelId: "fm", pairId: "1", jobId: 3 });
    h.c.setJob("1", 9);
    expect(h.ledger.get("1")!.jobId).toBe(9);
  });
  test("voice call: nothing goes; after the call it goes", async () => {
    const h = harness();
    h.c.track({ id: "100", kind: "owner-routed", channelId: "fm", copyUrl: "https://x/900", copyOk: true, jobId: 1 });
    h.world.voice = true;
    await h.c.sweep();
    expect(h.deleted).toEqual([]);
    h.world.voice = false;
    await h.c.sweep();
    expect(h.deleted).toEqual(["100"]);
  });
  test("route note goes after its job settles (state in the ledger survives a restart)", async () => {
    const h = harness();
    h.c.track({ id: "300", kind: "route-note", channelId: "fm", jobId: 9, jobState: "running" });
    await h.c.sweep();
    expect(h.deleted).toEqual([]);
    h.c.jobSettled(9, "done");
    const h2 = harness({ ledgerFile: h.ledger.file });
    await h2.c.sweep();
    expect(h2.deleted).toEqual(["300"]);
  });
  test("setJob marks a routed copy received", async () => {
    const h = harness();
    h.c.track({ id: "100", kind: "owner-routed", channelId: "fm", copyUrl: "https://x/900", copyId: "900", copyOk: true });
    await h.c.sweep();
    expect(h.deleted).toEqual([]);
    h.c.setJob("900", 4);
    await h.c.sweep();
    expect(h.deleted).toEqual(["100"]);
  });
});

describe("quick answers (owner-local pairs)", () => {
  test("30 min timer: pair archived once, then both deleted", async () => {
    const h = harness();
    h.c.track({ id: "1", kind: "owner-local", channelId: "fm", pairId: "1", dueAt: 900_000 });
    h.c.track({ id: "2", kind: "quick-answer", channelId: "fm", pairId: "1", dueAt: 900_000 });
    await h.c.sweep();
    expect(h.archived.length).toBe(1);
    expect(h.archived[0]!.map((e) => e.id)).toEqual(["1", "2"]);
    expect(h.deleted.sort()).toEqual(["1", "2"]);
    expect(h.ledger.get("1")!.copyUrl).toBe("https://discord.com/channels/g/arch/555");
  });
  test("✅ makes the pair due only through dueNow (the follow-up start)", async () => {
    const h = harness();
    h.c.track({ id: "1", kind: "owner-local", channelId: "fm", pairId: "1", dueAt: 5_000_000 });
    h.c.track({ id: "2", kind: "quick-answer", channelId: "fm", pairId: "1", dueAt: 5_000_000 });
    await h.c.sweep();
    expect(h.deleted).toEqual([]);
    h.c.dueNow("1");
    await h.c.sweep();
    expect(h.deleted.sort()).toEqual(["1", "2"]);
  });
  test("open menu in the answer holds the pair", async () => {
    const h = harness();
    h.c.track({ id: "1", kind: "owner-local", channelId: "fm", pairId: "1", dueAt: 1 });
    h.c.track({ id: "2", kind: "quick-answer", channelId: "fm", pairId: "1", dueAt: 1 });
    h.world.menuOpen = (ids) => ids.includes("2");
    await h.c.sweep();
    expect(h.deleted).toEqual([]);
  });
  test("archive failure retries 3 sweeps, then holds the pair for good and alerts once", async () => {
    const h = harness({ archiveFails: true });
    h.c.track({ id: "1", kind: "owner-local", channelId: "fm", pairId: "1", dueAt: 1 });
    for (let k = 0; k < 4; k++) await h.c.sweep();
    expect(h.deleted).toEqual([]);
    expect(h.ledger.get("1")!.state).toBe("held");
    expect(h.alerts.length).toBe(1);
  });
  test("an answer added after the pair was archived is archived too before its delete", async () => {
    const h = harness();
    h.c.track({ id: "1", kind: "owner-local", channelId: "fm", pairId: "1", dueAt: 1 });
    h.c.track({ id: "2", kind: "quick-answer", channelId: "fm", pairId: "1", dueAt: 1 });
    await h.c.archivePair("1");
    h.c.track({ id: "3", kind: "quick-answer", channelId: "fm", pairId: "1", dueAt: 1 });
    await h.c.sweep();
    expect(h.archived.map((g) => g.map((e) => e.id))).toEqual([["1", "2"], ["3"]]);
    expect(h.ledger.get("3")!.copyOk).toBe(true);
    expect(h.deleted.sort()).toEqual(["1", "2", "3"]);
  });
});

describe("lookups, board line, page", () => {
  test("resolve maps a deleted id to its copy, stack and reply target (also by part id)", async () => {
    const h = harness();
    h.c.track({ id: "100", kind: "owner-routed", channelId: "fm", copyUrl: "https://x/900", copyId: "900", copyOk: true, jobId: 1, stack: "discord", replyTo: "50", partIds: ["101"] });
    await h.c.sweep();
    expect(h.c.resolve("100")).toEqual({ copyUrl: "https://x/900", copyId: "900", stack: "discord", replyTo: "50", deleted: true });
    expect(h.c.resolve("101")?.stack).toBe("discord");
    expect(h.deleted).toEqual(["100", "101"]);
  });
  test("Routed block: header, then one ↳ row per routed message: emoji + owner text link, no stack word (owner 2026-11-14)", () => {
    const es = Array.from({ length: 7 }, (_, i) => routed({ id: String(i), at: i, stack: `s${i}`, copyUrl: `https://x/${i}`, title: `msg ${i}` }));
    const lines = lastRoutedLine(es, 5, (s) => (s === "s6" ? "💬" : undefined)).split("\n");
    expect(lines[0]).toBe("📨 **Routed:**");
    expect(lines[1]).toBe("\u2003↳ 💬 [msg 6](<https://x/6>)");
    expect(lines[2]).toBe("\u2003↳ [msg 5](<https://x/5>)");
    expect(lines).toHaveLength(6);
    expect(lines.join("\n")).not.toContain("s1");
    for (const l of lines.slice(1)) expect(l).not.toMatch(/\[\s*\p{Extended_Pictographic}/u);
    expect(lastRoutedLine([])).toBe("");
  });
  test("Routed: a finished row drops and the list refills to 5; an unknown mapping is kept (card routed-drop-finished)", () => {
    const es = Array.from({ length: 7 }, (_, i) => routed({ id: `o${i}`, at: i, stack: "s", copyId: `90${i}`, copyUrl: `https://discord.com/channels/1/${i === 5 ? 99 : i}/90${i}`, title: `msg ${i}` }));
    const cards = [
      { id: "a", s: "done", src: "https://discord.com/channels/1/6/906" },
      { id: "b", s: "running", q: "https://discord.com/channels/1/4/904" },
      { id: "c", s: "done", src: "https://discord.com/channels/1/4/904" },
    ];
    const gone = new Set(["99"]);
    expect(routedFinished(es[6]!, cards)).toBe(true);
    expect(routedFinished(es[4]!, cards)).toBe(false); // one linked card still open
    expect(routedFinished(es[3]!, cards)).toBe(false); // no linked card = keep
    expect(routedFinished(es[6]!, null)).toBe(false); // unreadable = keep
    expect(routedFinished(es[5]!, [], gone)).toBe(true); // job channel deleted
    const lines = lastRoutedLine(es, 5, undefined, (e) => routedFinished(e, cards, gone)).split("\n").slice(1);
    expect(lines.map((l) => /\[(msg \d)\]/.exec(l)?.[1])).toEqual(["msg 4", "msg 3", "msg 2", "msg 1", "msg 0"]);
  });
  test("Routed row without a title: '<stack> thread · HH:MM' (New York), never the word 'message'", () => {
    const at = Date.parse("2026-11-14T23:05:00Z"); // 18:05 in New York
    const line = lastRoutedLine([routed({ copyUrl: "https://x/1", stack: "discord", at })], 5, () => "💬");
    expect(line).toBe("📨 **Routed:**\n\u2003↳ 💬 [discord thread · 18:05](<https://x/1>)");
    expect(line).not.toContain("[message]");
    const midnight = lastRoutedLine([routed({ copyUrl: "https://x/2", stack: "d", at: Date.parse("2026-11-15T05:07:00Z") })]);
    expect(midnight).toContain("[d thread · 00:07]");
  });
  test("title backfill picks only board rows (with a stack), never history-sweep rows", () => {
    const es = [routed({ id: "a", at: 5 }), routed({ id: "sweep", at: 9, stack: undefined, held: "history-sweep" }), routed({ id: "t", at: 7, title: "x" })];
    expect(routedNeedingTitle(es).map((e) => e.id)).toEqual(["a"]);
  });
  test("routedTitle: first text line, link-breaking markdown removed, cut to 30", () => {
    expect(routedTitle("\n  **Fix** the [board](x) <now>\nsecond")).toBe("Fix the boardx now");
    expect(routedTitle("ends with \\\\")).toBe("ends with");
    expect(routedTitle("🧹 ⚠️ clean the channel")).toBe("clean the channel");
    const t = routedTitle("a".repeat(100));
    expect(t).toHaveLength(30);
    expect(t.endsWith("…")).toBe(true);
  });
  test("lastRoutedLine clamps already-saved longer summaries to 30 chars (card mq-routed-title-half)", () => {
    const longSummary = "This is a much longer saved summary that used to wrap on mobile";
    const line = lastRoutedLine([routed({ copyUrl: "https://x/1", stack: "discord", summary: longSummary })], 5, () => "💬");
    const m = /\[([^\]]+)\]\(<https:\/\/x\/1>\)/.exec(line);
    expect(m?.[1]).toHaveLength(30);
    expect(m?.[1]?.endsWith("…")).toBe(true);
  });
  test("deleted page leaves out history-sweep rows and links their own page", () => {
    const html = renderDeletedPage([routed({ id: "live", state: "deleted", deletedAt: 5 }), routed({ id: "old", state: "deleted", deletedAt: 6, held: "history-sweep" })]);
    expect(html).toContain("live");
    expect(html).not.toContain(">old<");
    expect(html).toContain('href="history-sweep.html"');
  });
  test("deleted page shows links only, never text", () => {
    const html = renderDeletedPage([routed({ state: "deleted", deletedAt: 5 }), routed({ id: "x", state: "tracked" })]);
    expect(html).toContain("https://discord.com/channels/g/t/900");
    expect(html).toContain("1 rows");
    expect(html).not.toContain("<script");
  });
  test("linksMessage does not match a longer id", () => {
    expect(linksMessage("https://discord.com/channels/1/2/100", "100")).toBe(true);
    expect(linksMessage("https://discord.com/channels/1/2/1000", "100")).toBe(false);
  });
});

describe("Routed rows for owner prompts kept in FIRSTMATE (card mq-routed-list-gaps)", () => {
  const local = (p: Partial<Entry> = {}): Entry => ({ v: 1, id: "200", kind: "owner-local", state: "tracked", channelId: "fm", pairId: "200", at: 1, jobId: 9, jobState: "queued", ...p });
  const fmLink = (e: Entry) => e.copyUrl ?? `https://discord.com/channels/g/${e.channelId}/${e.id}`;
  test("a FIRSTMATE-kept (router fallback) owner prompt is a 📋 row linked to the owner message, mixed by time", () => {
    const es = [
      routed({ id: "r1", at: 10, title: "routed one", copyUrl: "https://x/r1" }),
      local({ id: "l1", at: 20, title: "fix queue list" }),
      routed({ id: "r2", at: 30, title: "routed two", copyUrl: "https://x/r2" }),
    ];
    const lines = lastRoutedLine(es, 5, () => "💬", undefined, fmLink).split("\n");
    expect(lines).toEqual([
      "📨 **Routed:**",
      "\u2003↳ 💬 [routed two](<https://x/r2>)",
      `\u2003↳ ${LOCAL_ROW_EMOJI} [fix queue list](<https://discord.com/channels/g/fm/l1>)`,
      "\u2003↳ 💬 [routed one](<https://x/r1>)",
    ]);
  });
  test("the FmCleaner board line shows a tracked local prompt with a title; one without a title is not a row", () => {
    const h = harness({ enabled: false });
    h.c.track({ id: "a", kind: "owner-local", channelId: "fm", pairId: "a", at: 5, jobId: 1, title: "deploy dash fix" });
    h.c.track({ id: "b", kind: "owner-local", channelId: "fm", pairId: "b", at: 6, jobId: 2 }); // short reply / menu answer / bot turn
    h.c.track({ id: "c", kind: "quick-answer", channelId: "fm", pairId: "a", at: 7, title: "x" });
    const line = h.c.lastRoutedLine(undefined, undefined, fmLink);
    expect(line).toBe(`📨 **Routed:**\n\u2003↳ 📋 [deploy dash fix](<https://discord.com/channels/g/fm/a>)`);
    expect(h.c.lastRoutedLine()).toBe(""); // default link (copy only): no link, no row
  });
  test("routedRowShown: routed copies with a stack, local prompts with a title, nothing else", () => {
    expect(routedRowShown(routed())).toBe(true);
    expect(routedRowShown(routed({ stack: undefined }))).toBe(false);
    expect(routedRowShown(local({ title: "t" }))).toBe(true);
    expect(routedRowShown(local())).toBe(false);
    expect(routedRowShown({ ...local({ title: "t" }), kind: "quick-answer" })).toBe(false);
  });
  test("localPromptTitle: no row for menu answers, ≤3-word follow-ups, short replies, blank text; rows for new prompts", () => {
    const o = { reply: false, menu: false, at: Date.parse("2026-11-29T19:05:00Z") };
    expect(localPromptTitle("please fix the board", o)).toEqual({ title: "please fix the board", private: false });
    expect(localPromptTitle("please fix the board now", { ...o, menu: true }).title).toBe("");
    expect(localPromptTitle("yes do it", o).title).toBe(""); // root follow-up, like the router's "short follow-up"
    expect(localPromptTitle("   ", o).title).toBe("");
    const r59 = `${"word ".repeat(11)}abcd`.padEnd(59, "x");
    expect(r59).toHaveLength(59);
    expect(localPromptTitle(r59, { ...o, reply: true }).title).toBe("");
    expect(localPromptTitle(`${r59}y`, { ...o, reply: true }).title).toBe(routedTitle(`${r59}y`, 300));
  });
  test("localPromptTitle: financial, account or trading text gets a neutral title and private (no owner words, no summarizer)", () => {
    const at = Date.parse("2026-11-29T19:05:00Z"); // 14:05 in New York
    for (const t of ["sell 100 shares of AAPL tomorrow morning", "what is my IBKR account balance today", "move $5,000 to savings please"])
      expect(localPromptTitle(t, { reply: false, menu: false, at })).toEqual({ title: "FIRSTMATE · 14:05", private: true });
    // A trading keyword (found by the caller with the stack config) makes the row private too.
    expect(localPromptTitle("close my NVDA puts before earnings", { reply: false, menu: false, at, private: true })).toEqual({ title: "FIRSTMATE · 14:05", private: true });
    expect(localPromptTitle("close my NVDA puts before earnings", { reply: false, menu: false, at }).private).toBe(false);
  });
  test("links: a local row with an archive copy links the copy; linkOf undefined skips the row; no-text fallback names FIRSTMATE", () => {
    const at = Date.parse("2026-11-29T19:05:00Z");
    expect(lastRoutedLine([local({ title: "fix it now please", copyUrl: "https://x/arch" })], 5, undefined, undefined, fmLink)).toContain("(<https://x/arch>)");
    expect(lastRoutedLine([local({ title: "fix it now please" })], 5, undefined, undefined, () => undefined)).toBe("");
    // A title with no usable words (routedFallbackTitle → "") falls back to the time, never "undefined thread".
    const line = lastRoutedLine([local({ title: "from bob:", at })], 5, undefined, undefined, fmLink);
    expect(line).not.toContain("undefined");
  });
  test("a judge-failed (held) entry that gets a title stays held and is a row", () => {
    const h = harness({ enabled: false });
    h.c.track({ id: "j", kind: "owner-local", state: "held", held: "judge-failed", channelId: "fm", pairId: "j", at: 5 });
    expect(h.c.lastRoutedLine(undefined, undefined, fmLink)).toBe("");
    h.c.update("j", { title: "check the router judge now" });
    expect(h.ledger.get("j")).toMatchObject({ state: "held", held: "judge-failed" });
    expect(h.c.lastRoutedLine(undefined, undefined, fmLink)).toContain("📋 [");
  });
  test("a finished local row drops (every linking card done); no linking card keeps it (same rule as routed rows)", () => {
    const es = [local({ id: "1450000001199570944", at: 2, title: "done work" }), local({ id: "1450000001203765248", at: 1, title: "open work" })];
    const cards = [{ id: "k", s: "done", src: "https://discord.com/channels/g/fm/1450000001199570944" }];
    const line = lastRoutedLine(es, 5, undefined, (e) => routedFinished(e, cards), fmLink);
    expect(line).not.toContain("done work");
    expect(line).toContain("open work");
  });
  test("at most 5 rows, routed and local together, newest first", () => {
    const es = Array.from({ length: 8 }, (_, i) => (i % 2 ? routed({ id: `r${i}`, at: i, title: `r ${i}`, copyUrl: `https://x/${i}` }) : local({ id: `l${i}`, at: i, title: `l ${i}` })));
    const labels = lastRoutedLine(es, 5, undefined, undefined, fmLink).split("\n").slice(1).map((l) => /\[([^\]]+)\]/.exec(l)?.[1]);
    expect(labels).toEqual(["r 7", "l 6", "r 5", "l 4", "r 3"]);
  });
});

describe("system notes (card fm-history-sweep-2)", () => {
  test("a due note is archived alone, then deleted; a note not yet due stays", async () => {
    const h = harness();
    h.c.track({ id: "7", kind: "system-note", channelId: "fm", pairId: "7", dueAt: 900_000 });
    h.c.track({ id: "8", kind: "system-note", channelId: "fm", pairId: "8", dueAt: 5_000_000 });
    await h.c.sweep();
    expect(h.archived.map((g) => g.map((e) => e.id))).toEqual([["7"]]);
    expect(h.deleted).toEqual(["7"]);
    expect(h.ledger.get("7")!.copyUrl).toBe("https://discord.com/channels/g/arch/555");
  });
  test("a later route-note track of the same id keeps the job rule", () => {
    const h = harness();
    h.c.track({ id: "9", kind: "system-note", channelId: "fm", pairId: "9", dueAt: 1 });
    h.c.track({ id: "9", kind: "route-note", channelId: "fm", copyId: "c" });
    expect(h.ledger.get("9")!.kind).toBe("route-note");
  });
});
