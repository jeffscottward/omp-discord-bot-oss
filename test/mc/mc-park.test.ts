import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openRefs, parkedRefs, isGate, type BItem } from "../../src/board/blockers.ts";
import { cardRows } from "../../src/board/masterqueue.ts";

// Card mainblocker-backlog (owner 2026-11-05): `mc set <id> backlog` parks the card, so mc removes it from every other
// card's blockedBy and notes that in the parent. A gate card (title "Gate: …" or field gate) keeps its links.
const MC = join(import.meta.dir, "..", "..", "kit", "bin", "mc");
// Card autogrind-never-park (owner 2026-12-26): a park needs the link of the owner's message.
const OWNER = ["--owner-answer", "https://discord.com/channels/1450000000033554432/1450000000054525952/1450000001711276032"];
let dir = "";
let env: Record<string, string> = {};

function items(list: object[]) {
  writeFileSync(join(dir, "items.json"), JSON.stringify({ updated: "", items: list }));
}
function card(id: string) {
  return JSON.parse(readFileSync(join(dir, "items.json"), "utf8")).items.find((i: { id: string }) => i.id === id);
}
function mc(...args: string[]) {
  const r = Bun.spawnSync(["python3", "-B", MC, ...args], { env });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "mc-park-"));
  mkdirSync(join(dir, "home"));
  env = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: join(dir, "home"),
    OMP_KIT_ENV: "/nonexistent",
    MC_DIR: dir,
    REPORTS_WEB_DIR: dir,
    MC_ITEMS: join(dir, "items.json"),
    MC_SPAWN_STATE: join(dir, "spawn"),
    MC_SPAWN_PATH: "/nonexistent",
    OMP_BOT_ENV: join(dir, "no-bot.env"),
  };
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

test("mc set <id> backlog removes the id (or its title) from other cards' blockedBy and notes it there", () => {
  items([
    { id: "kid", t: "Mac part", s: "partial", area: "security", stack: "infra" },
    { id: "par", t: "Parent", s: "partial", area: "security", stack: "security", n: "waits", blockedBy: ["kid", "other"] },
    { id: "par2", t: "Parent 2", s: "planned", area: "security", stack: "security", blockedBy: "Mac part" },
    { id: "other", t: "Other", s: "running", area: "security", stack: "security", job: "x.timer" },
    { id: "old", t: "Old", s: "done", area: "security", stack: "security", blockedBy: ["kid"] },
  ]);
  const r = mc("set", "kid", "backlog", "macOS manual job", ...OWNER);
  expect(r.code).toBe(0);
  expect(r.out).toContain("kid: parked; blocker link removed on par, par2");
  expect(card("kid")).toMatchObject({ s: "backlog", n: "macOS manual job" });
  expect(card("par").blockedBy).toEqual(["other"]);
  expect(card("par").n).toBe("waits [parked blocker removed: kid]");
  expect(card("par2").blockedBy).toBeUndefined();
  expect(card("par2").n).toBe("[parked blocker removed: kid]");
  expect(card("old").blockedBy).toEqual(["kid"]); // done cards are history: not changed
  // Idempotent: a second set changes no parent again.
  expect(mc("set", "kid", "backlog").out).not.toContain("blocker link removed");
  // mc why names the parked card, never as a blocker.
  items([
    { id: "kid", t: "Mac part", s: "backlog", area: "security", stack: "infra" },
    { id: "par", t: "Parent", s: "partial", area: "security", stack: "security", blockedBy: ["kid"] },
  ]);
  const why = mc("why", "par");
  expect(why.out).toContain("parked: kid (backlog; no blocker)");
  expect(why.out).toContain("par: no open blockers");
});

test("only the owner parks a card: mc refuses a park without his word (card autogrind-never-park)", () => {
  const base = { t: "Work", area: "x", stack: "chief" };
  items([
    { ...base, id: "a", s: "planned" },
    { ...base, id: "auto", s: "partial" },
    { ...base, id: "ans", s: "partial", n: "📨 answered 10:11: Park it", autostart: "1", tags: ["autostart", "x"] },
    { ...base, id: "money", s: "planned", risk: "paid-cost" },
    { ...base, id: "errand", s: "planned", tags: ["owner-manual"] },
    { ...base, id: "old", s: "done" },
    { ...base, id: "bl", s: "partial", blockedBy: ["a"] },
  ]);
  const no = mc("set", "a", "backlog", "parked: retry cap");
  expect(no.code).not.toBe(0);
  expect(no.err).toContain("only the owner parks a card");
  expect(no.err).toContain("mc set a planned");
  expect(card("a").s).toBe("planned");
  expect(card("bl").blockedBy).toEqual(["a"]);
  const was = env;
  env = { ...env, MC_AUTO: "R99 test" };
  expect(mc("set", "auto", "backlog").code).not.toBe(0);
  env = was;
  // The bot's own auto-decision is no owner message.
  mkdirSync(join(dir, "bot"));
  writeFileSync(join(dir, "bot", "decisions.jsonl"), JSON.stringify({ id: "x", question: "q", kind: "pick", messageId: "1450000001711276032" }) + "\n");
  env = { ...env, OMP_BOT_STATE_DIR: join(dir, "bot"), MC_BOT_STATE_DIR: join(dir, "bot") };
  expect(mc("set", "a", "backlog", ...OWNER).err).toContain("auto-decision");
  env = was;
  // His message, his answer on the card, his gates and errands, and a card that is not live work.
  expect(mc("set", "a", "backlog", "he said park it", ...OWNER).code).toBe(0);
  expect(card("a")).toMatchObject({ s: "backlog", parkedBy: OWNER[1], n: "he said park it" });
  for (const id of ["ans", "money", "errand", "old"]) expect(mc("set", id, "backlog").code).toBe(0);
  // His answer stays on the card after the note changes, and ends an older release.
  expect(card("ans").parkedBy).toContain("the owner's answer");
  expect(card("ans").autostart).toBeUndefined();
  expect(card("ans").tags).toEqual(["x"]);
  expect(card("money").parkedBy).toBeUndefined();
  expect(mc("set", "a", "planned").code).toBe(0);
  expect(card("a").parkedBy).toBeUndefined();
  env = { ...env, MC_PARK_GUARD: "0" };
  expect(mc("set", "a", "backlog").code).toBe(0);
});

test("--owner-answer takes only the link of a message: '-' parks nothing", () => {
  items([{ id: "kid", t: "Kid", s: "planned", area: "x", stack: "infra" }]);
  for (const link of ["-", "", "https://example.com/1"]) {
    expect(mc("set", "kid", "backlog", "--owner-answer", link).code).not.toBe(0);
    expect(card("kid").s).toBe("planned");
  }
});

test("refs resolve like blockers.ts edges(): an exact id wins over a title; the parked card's own blocks go too", () => {
  items([
    { id: "deploy", t: "Other card", s: "partial", area: "x", stack: "chief" },
    { id: "b", t: "Deploy", s: "partial", area: "x", stack: "chief", blocks: ["w2", "fin"] },
    { id: "w1", t: "W1", s: "partial", area: "x", stack: "chief", blockedBy: "deploy" }, // means card `deploy`, not b
    { id: "w2", t: "W2", s: "partial", area: "x", stack: "chief" },
    { id: "fin", t: "Fin", s: "done", area: "x", stack: "chief" },
  ]);
  const r = mc("set", "b", "backlog", ...OWNER);
  expect(r.out).toContain("blocker link removed on w2");
  expect(card("w1").blockedBy).toBe("deploy");
  expect(card("w1").n).toBeUndefined();
  expect(card("b").blocks).toEqual(["fin"]); // done cards stay; open ones go
  expect(card("w2").n).toBe("[parked blocker removed: b]");
});

test("the R11 marker '[blocked by …]' loses the parked id (and goes when empty)", () => {
  items([
    { id: "kid", t: "Kid", s: "partial", area: "x", stack: "chief" },
    { id: "o", t: "O", s: "running", area: "x", stack: "chief", job: "x.timer" },
    { id: "p1", t: "P1", s: "partial", area: "x", stack: "chief", n: "🧾 Receipt blocked: waits. [blocked by kid]", blockedBy: ["kid"] },
    { id: "p2", t: "P2", s: "partial", area: "x", stack: "chief", n: "w [blocked by kid, o]", blockedBy: ["kid", "o"] },
  ]);
  expect(mc("set", "kid", "backlog", ...OWNER).code).toBe(0);
  expect(card("p1").n).toBe("🧾 Receipt blocked: waits. [parked blocker removed: kid]");
  expect(card("p2").n).toBe("w [blocked by o] [parked blocker removed: kid]");
});

test("after a real `mc set <id> backlog`, the master queue row of the parent still says 🗃️ parked", () => {
  items([
    { id: "kid", t: "Mac part", s: "partial", area: "x", stack: "chief" },
    { id: "par", t: "Parent", s: "partial", area: "x", stack: "chief", n: "🧾 Receipt blocked: waits for kid", blockedBy: ["kid"] },
  ]);
  expect(mc("set", "kid", "backlog", ...OWNER).code).toBe(0);
  const cards = JSON.parse(readFileSync(join(dir, "items.json"), "utf8")).items;
  const now = Date.now();
  const rows = cardRows(cards, new Map([["par", { card: "par", result: "blocked", tsMs: now - 60_000, summary: "waits for kid" }]]), now, "https://d/");
  expect(rows.find((x) => x.key === "card:par")?.where).toBe("🗃️ parked: kid");
  // Taken out of backlog: the mark no longer counts (the link is gone; the receipt reason shows again).
  const back = cards.map((c: { id: string }) => (c.id === "kid" ? { ...c, s: "partial" } : c));
  expect(cardRows(back, new Map([["par", { card: "par", result: "blocked", tsMs: now - 60_000, summary: "waits for kid" }]]), now, "https://d/").find((x) => x.key === "card:par")?.where).toBe("⛔ waits for kid");
});

test("a gate card in backlog keeps its links (title Gate:, field gate)", () => {
  items([
    { id: "vertex-ui-pause", t: "Gate: Vertex UI work paused", s: "partial", area: "vertex-ui", stack: "vertex-ui" },
    { id: "g2", t: "Plain", s: "partial", area: "x", stack: "chief" },
    { id: "ui1", t: "UI 1", s: "partial", area: "vertex-ui", stack: "vertex-ui", blockedBy: ["vertex-ui-pause", "g2"] },
  ]);
  expect(mc("set", "vertex-ui-pause", "backlog").out).not.toContain("removed");
  expect(mc("field", "g2", "gate", "1").code).toBe(0);
  expect(card("g2").gate).toBe(true);
  expect(mc("set", "g2", "backlog").out).not.toContain("removed");
  expect(card("ui1").blockedBy).toEqual(["vertex-ui-pause", "g2"]);
  expect(mc("why", "ui1").out).not.toContain("parked:");
});

test("blockers.ts: parked cards are no open refs; gates stay open (same rule as mc)", () => {
  const list: BItem[] = [
    { id: "p", s: "partial", blockedBy: ["k", "g", "gate-x", "f", "f1", "r"] },
    { id: "k", t: "Kid", s: "backlog" },
    { id: "g", t: "Gate: pause", s: "backlog" },
    { id: "gate-x", t: "Fix gate- prefix bug", s: "backlog" },
    { id: "f", t: "Flag", s: "backlog", gate: "yes" },
    { id: "f1", t: "Flag num", s: "backlog", gate: 1 },
    { id: "r", s: "running" },
  ];
  const by = new Map(list.map((i) => [i.id, i]));
  expect(openRefs(list[0]!, by)).toEqual(["g", "f", "f1", "r"]);
  expect(parkedRefs(list[0]!, by)).toEqual(["k", "gate-x"]);
  expect(isGate({ t: "JEV gate on re-entry" })).toBe(false);
  expect(isGate({ t: "Redesign FP fix" })).toBe(false);
  expect(isGate({ gate: false })).toBe(false);
});
