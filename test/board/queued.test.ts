import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { answeredBlockedRefs, answeredNote, BEFORE_SEP, hhmm, keepNote, markQueued, matchCards, messageIdOf, parseCards, queuedNote, responseRefs, type Card } from "../../src/board/queued.ts";

const G = "100000000000000002";
const CH = "100000000000000031";
const link = (m: string) => `https://discord.com/channels/${G}/${CH}/${m}`;

const cards: Card[] = [
  { id: "ask-card", s: "open", q: link("100000000000000101") },
  { id: "src-card", s: "waiting", src: link("100000000000000102") },
  { id: "chan-only", s: "waiting", src: `https://discord.com/channels/${G}/100000000000000103` },
  { id: "blocked-card", s: "blocked", src: link("1450000000100663296") },
  { id: "busy", s: "running", q: link("100000000000000104") },
  { id: "gate-leaps", s: "waiting", t: "Normal gate- prefix card", src: link("1450000000104857600") },
  { id: "explicit-gate", s: "waiting", gate: true, src: link("1450000000113246208") },
  { id: "title-gate", s: "waiting", t: "Gate: pause", src: link("1450000000117440512") },
  { id: "timed", s: "waiting", until: "2099-10-20T09:30:00-04:00", src: link("1450000000109051904") },
];

describe("queued: references", () => {
  test("messageIdOf reads only message links", () => {
    expect(messageIdOf(link("100000000000000101"))).toBe("100000000000000101");
    expect(messageIdOf(`https://discord.com/channels/${G}/100000000000000103`)).toBeUndefined();
    expect(messageIdOf(`https://discord.com/channels/@me/123456/7890123`)).toBe("7890123");
    expect(messageIdOf(undefined)).toBeUndefined();
  });

  test("responseRefs collects ids, message links, item tokens and dashboard item links", () => {
    const r = responseRefs(["100000000000000101", undefined, null, "not-an-id"], [
      `see ${link("100000000000000102")} and ⚓ item:blocked-card.`,
      "⚓ [FIRSTMATE dashboard](<https://dashboard.example.ts.net/reports/firstmate/?item=src-card#src-card>)",
    ]);
    expect(r.messageIds.sort()).toEqual(["100000000000000101", "100000000000000102"]);
    expect(r.itemIds.sort()).toEqual(["blocked-card", "src-card"]);
  });
});

describe("queued: matching", () => {
  test("menu message id matches q; replied-to id matches src", () => {
    expect(matchCards(cards, responseRefs(["100000000000000101"], []))).toEqual(["ask-card"]);
    expect(matchCards(cards, responseRefs(["100000000000000102"], []))).toEqual(["src-card"]);
    expect(matchCards(cards, responseRefs(["1450000000100663296"], []))).toEqual(["blocked-card"]);
  });

  test("reply to a bot message with 'Still waiting' links marks only the replied-to card", () => {
    // main.ts passes the replied-to id + the owner's own text; the bot reply's links are not scanned.
    const botReply = { id: "1450000000121634816" };
    const items: Card[] = [...cards, { id: "reply-card", s: "open", q: link(botReply.id) }];
    expect(matchCards(items, responseRefs(["100000000000000199", botReply.id], ["ok"]))).toEqual(["reply-card"]);
  });

  test("item token matches by id", () => {
    expect(matchCards(cards, responseRefs([], ["ok ⚓ item:src-card"]))).toEqual(["src-card"]);
  });

  test("never matches other states, time gates, channel-only links or no refs", () => {
    expect(matchCards(cards, responseRefs(["100000000000000104"], []))).toEqual([]);
    expect(matchCards(cards, responseRefs(["1450000000104857600"], []))).toEqual(["gate-leaps"]);
    expect(matchCards(cards, responseRefs(["1450000000109051904", "1450000000113246208", "1450000000117440512"], ["⚓ item:explicit-gate ⚓ item:title-gate ⚓ item:timed ⚓ item:busy"]))).toEqual([]);
    expect(matchCards(cards, responseRefs(["100000000000000103"], []))).toEqual([]);
    expect(matchCards(cards, responseRefs([], []))).toEqual([]);
  });

  test("parseCards keeps string fields (plus queued/cts numbers and the note) and skips junk", () => {
    const c = parseCards(JSON.stringify({ items: [{ id: "a", s: "open", q: 5, n: "x", cts: "1794281229517" }, "junk", null] }));
    expect(c).toEqual([{ id: "a", s: "open", q: undefined, src: undefined, until: undefined, cts: 1794281229517, n: "x" }]);
    expect(parseCards("{}")).toEqual([]);
  });

  test("note uses HH:MM", () => {
    const ms = new Date(2026, 9, 18, 7, 5).getTime();
    expect(hhmm(ms)).toBe("07:05");
    expect(queuedNote(ms)).toBe("📨 answered 07:05; working");
  });
});

describe("queued: fm writes", () => {
  test("fake fm: field queued first, then set partial, as owner:discord:answer without FM_AUTO", async () => {
    const dir = mkdtempSync(join(tmpdir(), "queued-"));
    try {
      const items = join(dir, "items.json");
      writeFileSync(items, JSON.stringify({ items: cards }));
      const fm = join(dir, "fm");
      const calls = join(dir, "calls");
      writeFileSync(fm, `#!/bin/sh\necho "$FM_BY|\${FM_AUTO:-none}|$*" >> ${calls}\n`);
      chmodSync(fm, 0o755);
      process.env.FM_AUTO = "leak";
      const logs: string[] = [];
      const now = new Date(2026, 9, 18, 20, 5).getTime();
      const got = await markQueued(responseRefs(["100000000000000101"], ["⚓ item:src-card"]), { file: items, fm, now, log: (s) => logs.push(s) });
      delete process.env.FM_AUTO;
      expect(got.sort()).toEqual(["ask-card", "src-card"]);
      const lines = readFileSync(calls, "utf8").trim().split("\n");
      expect(lines).toEqual([
        `owner:discord:answer|none|field ask-card queued ${now}`,
        "owner:discord:answer|none|set ask-card partial 📨 answered 20:05; working --from blocked,waiting,open,partial",
        `owner:discord:answer|none|field src-card queued ${now}`,
        "owner:discord:answer|none|set src-card partial 📨 answered 20:05; working --from blocked,waiting,open,partial",
      ]);
      expect(logs.at(-1)).toContain("marked ask-card, src-card");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("missing tracker or failing fm never throws", async () => {
    const dir = mkdtempSync(join(tmpdir(), "queued-"));
    try {
      expect(await markQueued(responseRefs(["100000000000000101"], []), { file: join(dir, "none.json") })).toEqual([]);
      const items = join(dir, "items.json");
      writeFileSync(items, JSON.stringify({ items: cards }));
      const fm = join(dir, "fm");
      writeFileSync(fm, "#!/bin/sh\necho refused >&2\nexit 1\n");
      chmodSync(fm, 0o755);
      const logs: string[] = [];
      expect(await markQueued(responseRefs(["100000000000000101"], []), { file: items, fm, log: (s) => logs.push(s) })).toEqual([]);
      expect(logs[0]).toContain("refused");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // Integration with the real tracker CLI, pointed at a temp copy of items.json.
  const realFm = join(import.meta.dir, "..", "..", "kit", "bin", "fm");
  test.skipIf(!existsSync(realFm))("real fm: card becomes partial + queued + queuedFrom; fm-autoclear may not move it back", async () => {
    const dir = mkdtempSync(join(tmpdir(), "queued-"));
    const prevItems = process.env.FM_ITEMS;
    try {
      const items = join(dir, "items.json");
      writeFileSync(items, JSON.stringify({ items: cards.map((c) => ({ ...c, t: c.id, area: "Tools", n: "old" })) }));
      // The tracker CLI reads FM_ITEMS before kit.env, so the test never touches a real tracker.
      process.env.FM_ITEMS = items;
      const fm = realFm;
      const now = Date.now();
      expect(await markQueued(responseRefs(["100000000000000102"], []), { file: items, fm, now })).toEqual(["src-card"]);
      const after = JSON.parse(readFileSync(items, "utf8")).items.find((c: Card) => c.id === "src-card");
      expect(after).toMatchObject({ s: "partial", queued: String(now), queuedFrom: "waiting", by: "owner:discord:answer" });
      expect(after.n).toStartWith("📨 answered ");
      const r = Bun.spawnSync([fm, "set", "src-card", "waiting", "stale"], { env: { ...process.env, FM_AUTO: "R7 test" } });
      expect(r.exitCode).not.toBe(0);
      expect(JSON.parse(readFileSync(items, "utf8")).items.find((c: Card) => c.id === "src-card").s).toBe("partial");
      // post-review M2 (card fm-stuck-states-post-review): back to planned ("Try once more") keeps the answer time as
      // triesFrom, so fm-autogrind's retry count restarts there; the queued badge ends
      expect(Bun.spawnSync([fm, "set", "src-card", "planned", "try once more"], { env: { ...process.env } }).exitCode).toBe(0);
      const planned = JSON.parse(readFileSync(items, "utf8")).items.find((c: Card) => c.id === "src-card");
      expect(planned).toMatchObject({ s: "planned", triesFrom: now });
      expect(planned.queued).toBeUndefined();
      // a later set (no queued badge any more) keeps it
      expect(Bun.spawnSync([fm, "set", "src-card", "backlog", "parked"], { env: { ...process.env } }).exitCode).toBe(0);
      expect((JSON.parse(readFileSync(items, "utf8")).items.find((c: Card) => c.id === "src-card"))).toMatchObject({ triesFrom: now });
    } finally {
      if (prevItems === undefined) delete process.env.FM_ITEMS;
      else process.env.FM_ITEMS = prevItems;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("queued: answered menu clears a blocked card (card answered-menu-clears-block)", () => {
  const blocked: Card[] = [
    { id: "blk", s: "partial", q: link("1450000000381681664"), src: link("1450000000390070272") },
    { id: "other", s: "partial", src: link("1450000000385875968") },
  ];
  const B = new Map([["blk", 1000], ["other", 1000]]);
  test("a partial card matches only by its q menu, only while blocked and not yet answered", () => {
    expect(matchCards(blocked, responseRefs(["1450000000381681664"], []), B)).toEqual(["blk"]);
    expect(matchCards(blocked, responseRefs(["1450000000385875968", "1450000000390070272"], ["⚓ item:other"]), B)).toEqual([]);
    expect(matchCards(blocked, responseRefs(["1450000000381681664"], []))).toEqual([]); // no blocked receipt: in progress
    expect(matchCards([{ ...blocked[0]!, queued: 2000 }], responseRefs(["1450000000381681664"], []), B)).toEqual([]); // answered already
  });
  test("answeredBlockedRefs lists q ids of partial cards whose menu is answered", () => {
    const answers = new Map([["1450000000381681664", "4 Hold"]]);
    expect(answeredBlockedRefs([...blocked, { id: "w", s: "waiting", q: link("1450000000381681664") }], answers, B)).toEqual(["1450000000381681664"]);
    expect(answeredBlockedRefs(blocked, answers, new Map())).toEqual([]);
  });
  test("answeredNote cuts long answers", () => {
    const now = new Date(2026, 10, 5, 9, 7).getTime();
    expect(answeredNote(now, " 4  Hold ")).toBe("📨 answered 09:07: 4 Hold");
    expect(answeredNote(now, "")).toBe(queuedNote(now));
    expect(answeredNote(now, "x".repeat(200)).length).toBeLessThan(150);
  });
  test("keepNote keeps the card description after the answer line (no stacking)", () => {
    const a = "📨 answered 18:02: 1) Push broker";
    expect(keepNote(a, "bwrap push gate fails")).toBe(a + BEFORE_SEP + "bwrap push gate fails");
    expect(keepNote(a, undefined)).toBe(a);
    expect(keepNote(a, "📨 answered 17:00: old" + BEFORE_SEP + "desc")).toBe(a + BEFORE_SEP + "desc");
    expect(keepNote(a, "📨 answered 17:00: old")).toBe(a);
    expect(keepNote(a, "🧾 Receipt blocked (11-10 02:00): needs the owner's pick")).toBe(a);
    expect(keepNote(a, "desc [🚧 main blocker: no live job; needs check] more")).toBe(a + BEFORE_SEP + "desc more");
  });
  test("fake fm: answer note, then q removed", async () => {
    const dir = mkdtempSync(join(tmpdir(), "queued-"));
    try {
      const items = join(dir, "items.json");
      writeFileSync(items, JSON.stringify({ items: blocked }));
      const fm = join(dir, "fm");
      const calls = join(dir, "calls");
      writeFileSync(fm, `#!/bin/sh\necho "$*" >> ${calls}\n`);
      chmodSync(fm, 0o755);
      const receipts = join(dir, "receipts");
      mkdirSync(receipts);
      writeFileSync(join(receipts, "blk.json"), JSON.stringify({ card: "blk", result: "blocked", tsMs: 1000 }));
      const now = new Date(2026, 10, 5, 9, 7).getTime();
      const got = await markQueued({ messageIds: ["1450000000381681664"], itemIds: [] }, { file: items, fm, now, receipts, answers: new Map([["1450000000381681664", "4 Hold"]]) });
      expect(got).toEqual(["blk"]);
      expect(readFileSync(calls, "utf8").trim().split("\n")).toEqual([`field blk queued ${now}`, "set blk partial 📨 answered 09:07: 4 Hold --from blocked,waiting,open,partial", "q blk -"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

test("asked back: a blocked card on the menu is not matched (card answered-menu-clears-block)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "queued-"));
  try {
    const items = join(dir, "items.json");
    writeFileSync(items, JSON.stringify({ items: [{ id: "blk", s: "partial", q: link("1450000000381681664") }] }));
    const receipts = join(dir, "receipts");
    mkdirSync(receipts);
    writeFileSync(join(receipts, "blk.json"), JSON.stringify({ card: "blk", result: "blocked", tsMs: 1000 }));
    const fm = join(dir, "fm");
    writeFileSync(fm, "#!/bin/sh\nexit 0\n");
    chmodSync(fm, 0o755);
    expect(await markQueued({ messageIds: ["1450000000381681664"], itemIds: [] }, { file: items, fm, receipts, askedBack: true })).toEqual([]);
    expect(await markQueued({ messageIds: ["1450000000381681664"], itemIds: [] }, { file: items, fm, receipts })).toEqual(["blk"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
