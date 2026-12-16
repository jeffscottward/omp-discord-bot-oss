import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { isGate, isGateFlag, isGateTitle, isUndatedGate, openRefs, parked, parkedRefs, type BItem } from "../../src/board/blockers.ts";
import { staleCards, type Card as SweepCard } from "../../src/board/cardsweep.ts";
import { matchAnsweredSets, matchCards, parseCards, responseRefs } from "../../src/board/queued.ts";

const APP_JS = join(import.meta.dir, "..", "..", "kit", "dashboard", "web", "app.js");

function loadAppIsGate(): (i: Record<string, unknown>) => boolean {
  const src = readFileSync(APP_JS, "utf8");
  const m = src.match(/^const isGate = (.+);$/m);
  if (!m?.[1]) throw new Error("isGate declaration not found in kit/dashboard/web/app.js");
  return new Function(`return (${m[1]});`)() as (i: Record<string, unknown>) => boolean;
}

describe("card fm-gate-prefix-id-collision: canonical isGate / isUndatedGate parity", () => {
  const appIsGate = loadAppIsGate();

  test("isGateFlag / isGateTitle / isGate match kit/dashboard/web/app.js across all variants", () => {
    const cases: Array<{ item: Record<string, unknown>; expected: boolean }> = [
      { item: { id: "gate-fp-service-deploy-redesign", t: "Redesign autogrind FP fix" }, expected: false },
      { item: { id: "gate-fp-fresh-review", t: "Fresh review + merge" }, expected: false },
      { item: { id: "gate-fp-out-of-scope-service-deploy", t: "Out of scope FP" }, expected: false },
      { item: { id: "gate-x", gate: false }, expected: false },
      { item: { id: "gate-x", gate: 0 }, expected: false },
      { item: { id: "gate-x", gate: "0" }, expected: false },
      { item: { id: "gate-x", gate: "false" }, expected: false },
      { item: { id: "gate-x", gate: "no" }, expected: false },
      { item: { id: "normal", t: "JEV gate on re-entry" }, expected: false },
      { item: { id: "normal", gate: true }, expected: true },
      { item: { id: "normal", gate: 1 }, expected: true },
      { item: { id: "normal", gate: "1" }, expected: true },
      { item: { id: "normal", gate: "true" }, expected: true },
      { item: { id: "normal", gate: " YES " }, expected: true },
      { item: { id: "vertex-ui-pause", t: "Gate: Vertex UI work paused" }, expected: true },
      { item: { id: "x", t: "  gate : hold" }, expected: true },
    ];
    for (const { item, expected } of cases) {
      expect(isGate(item as BItem)).toBe(expected);
      expect(appIsGate(item)).toBe(expected);
    }
    expect(isGateFlag({ gate: 1 })).toBe(true);
    expect(isGateFlag({ gate: "no" })).toBe(false);
    expect(isGateTitle({ t: "Gate: hold" })).toBe(true);
    expect(isGateTitle({ t: "gate-fp fix" })).toBe(false);
  });

  test("isUndatedGate distinguishes permanent manual gates from dated time gates", () => {
    expect(isUndatedGate({ gate: true })).toBe(true);
    expect(isUndatedGate({ t: "Gate: pause" })).toBe(true);
    expect(isUndatedGate({ t: "Gate: Mon 10-19 10:00 ET", until: "2020-01-01T00:00:00Z" })).toBe(false);
    expect(isUndatedGate({ gate: true, window: "market-closed" })).toBe(false);
    expect(isUndatedGate({ t: "Normal work" })).toBe(false);
  });

  test("blockers.ts parks bare gate-* backlog cards while keeping explicit gates open", () => {
    const items: BItem[] = [
      { id: "parent", s: "partial", blockedBy: ["gate-fp-fix", "flag-gate", "title-gate"] },
      { id: "gate-fp-fix", t: "Redesign FP fix", s: "backlog" },
      { id: "flag-gate", t: "Owner gate", s: "backlog", gate: true },
      { id: "title-gate", t: "Gate: pause", s: "backlog" },
    ];
    const by = new Map(items.map((i) => [i.id, i]));
    expect(parked(items[1]!)).toBe(true);
    expect(parked(items[2]!)).toBe(false);
    expect(parked(items[3]!)).toBe(false);
    expect(openRefs(items[0]!, by)).toEqual(["flag-gate", "title-gate"]);
    expect(parkedRefs(items[0]!, by)).toEqual(["gate-fp-fix"]);
  });

  test("cardsweep.ts sweeps bare gate-* and expired dated Gate: cards, skips active until and undated gates", () => {
    const gone = () => "gone" as const;
    const url = "https://discord.com/channels/1/9/1";
    const cards: SweepCard[] = [
      { id: "gate-fp-fix", s: "waiting", t: "Normal fix", src: url },
      { id: "dated-expired-gate", s: "waiting", t: "Gate: Mon 10-19", until: "2020-01-01T00:00:00Z", src: url },
      { id: "dated-future-gate", s: "waiting", t: "Gate: Future", until: "2099-01-01T00:00:00Z", src: url },
      { id: "undated-flag-gate", s: "waiting", gate: true, src: url },
      { id: "undated-title-gate", s: "waiting", t: "Gate: pause", src: url },
    ];
    expect(staleCards(cards, gone, new Set()).map((x) => x.id)).toEqual(["gate-fp-fix", "dated-expired-gate"]);
  });

  test("queued.ts parseCards round-trip preserves gate/t/window so matchCards and matchAnsweredSets honor explicit gates without blocking bare gate-* IDs", () => {
    const link = (m: string) => `https://discord.com/channels/1/2/${m}`;
    const raw = JSON.stringify({
      items: [
        { id: "gate-fp-fix", s: "waiting", t: "Normal fix", src: link("1450000000125829120"), cts: 1_000 },
        { id: "explicit-flag", s: "waiting", t: "Hold", gate: true, src: link("1450000000130023424"), cts: 1_000 },
        { id: "explicit-title", s: "waiting", t: "Gate: pause", src: link("1450000000134217728"), cts: 1_000 },
        { id: "expired-dated", s: "waiting", t: "Gate: Mon", until: "2020-01-01T00:00:00Z", src: link("1450000000138412032"), cts: 1_000 },
        { id: "future-dated", s: "waiting", t: "Gate: Future", until: "2099-01-01T00:00:00Z", src: link("1450000000142606336"), cts: 1_000 },
      ],
    });
    const parsed = parseCards(raw);
    expect(matchCards(parsed, responseRefs(["1450000000125829120", "1450000000130023424", "1450000000134217728", "1450000000138412032", "1450000000142606336"], []))).toEqual(["gate-fp-fix", "expired-dated"]);

    const sets = ["gate-fp-fix", "explicit-flag", "explicit-title", "expired-dated", "future-dated"].map((card) => ({
      card,
      at: 5_000,
      menuIds: ["1450000000146800640"],
    }));
    expect([...matchAnsweredSets(parsed, sets).keys()]).toEqual(["gate-fp-fix", "expired-dated"]);
  });
});
