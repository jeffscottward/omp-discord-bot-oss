import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getShortestPaths } from "@xstate/graph";
import { createActor, type SnapshotFrom } from "xstate";
import { cardStartMachine, clearedBy, readGateKinds, type CardStartEvent, type ClearActor } from "../../src/machines/card-start.machine.ts";
import { runMbtSuite } from "./mbt-harness.ts";

// Card flow-unblock-engine (owner 2026-11-26): brute-force every set of holds a card can have and prove that cards move
// whenever it is safe and never when it is not. The kinds and who clears them come from config/gate-kinds.json, the
// table fm-autogrind and fm-unblock use (scripts/test_fm_gate_conformance.py checks the Python side of the same table).
const TABLE = readGateKinds();
const KINDS = Object.keys(TABLE.kinds).sort();
const ACTORS: ClearActor[] = ["clock", "data", "ci", "card", "slot", "owner", "agent", "heal"];
const AUTO = KINDS.filter((k) => TABLE.kinds[k]!.clears === "auto");
const OWNER = KINDS.filter((k) => TABLE.kinds[k]!.clears === "owner");
type Snap = SnapshotFrom<typeof cardStartMachine>;
const key = (s: Snap) => `${JSON.stringify(s.value)}|${s.context.gates.join(",")}`;
/** Every event a test may send: each held kind cleared by every actor class (right and wrong), and a start try. */
const allEvents = (s: Snap): CardStartEvent[] => [
  ...s.context.gates.flatMap((kind) => ACTORS.map((by) => ({ type: "CLEAR" as const, kind, by }))),
  { type: "TRY_START" },
];
const subsets = <T,>(xs: T[]): T[][] => xs.reduce<T[][]>((acc, x) => acc.concat(acc.map((s) => [...s, x])), [[]]);

describe("MBT: cardStartMachine (gate kinds from config/gate-kinds.json)", () => {
  test("the kind table is complete: 12 kinds, every rule maps to a kind, owner gates clear only by the owner", () => {
    expect(KINDS.length).toBe(12);
    expect(Object.values(TABLE.rules).every((k) => KINDS.includes(k))).toBe(true);
    for (const k of ["owner", "unsafe"]) expect(clearedBy(TABLE, k)).toBe("owner");
    expect(clearedBy(TABLE, "stuck")).toBe("heal");
    expect(clearedBy(TABLE, "no-such-kind")).toBe("heal"); // fail closed
  });

  test("brute force: every subset of the 12 kinds is reached; safety holds in each; every path to start has the owner's clears", () => {
    const t0 = performance.now();
    const paths = getShortestPaths(cardStartMachine, { input: { gates: KINDS }, events: allEvents, serializeState: (s) => key(s as Snap) });
    const states = new Map(paths.map((p) => [key(p.state as Snap), p]));
    const held = [...states.values()].filter((p) => (p.state as Snap).value === "held");
    expect(held.length).toBe(2 ** KINDS.length - 1); // every non-empty set of holds
    expect(states.has('"ready"|')).toBe(true);
    expect(states.has('"started"|')).toBe(true);
    let transitions = 0;
    for (const p of held) {
      const s = p.state as Snap;
      // Safety: a start try never starts a held card; a wrong actor never clears a hold.
      const a = createActor(cardStartMachine, { input: { gates: s.context.gates } }).start();
      a.send({ type: "TRY_START" });
      expect(a.getSnapshot().value).toBe("held");
      for (const kind of s.context.gates) for (const by of ACTORS) {
        transitions++;
        const b = createActor(cardStartMachine, { input: { gates: s.context.gates } }).start();
        b.send({ type: "CLEAR", kind, by });
        const cleared = !b.getSnapshot().context.gates.includes(kind);
        expect(cleared).toBe(by === clearedBy(TABLE, kind));
      }
    }
    // Every path from "all holds" to started clears each owner hold with the owner, each fix hold with an agent and
    // the stuck hold with a heal job.
    const started = states.get('"started"|')!;
    const clears = started.steps.map((st) => st.event).filter((e): e is Extract<CardStartEvent, { type: "CLEAR" }> => e.type === "CLEAR");
    for (const k of KINDS) expect(clears.find((e) => e.kind === k)?.by).toBe(clearedBy(TABLE, k));
    const report = { machine: "cardStart", kinds: KINDS.length, heldStates: held.length, totalStates: states.size,
      transitionsChecked: transitions, durationMs: Math.round(performance.now() - t0) };
    writeFileSync(join(tmpdir(), "card-start-mbt-coverage.json"), JSON.stringify(report, null, 1));
    console.log(`card-start MBT coverage: ${JSON.stringify(report)}`);
  }, 120_000);

  test("liveness: from every set of auto holds, a start is reachable with no owner, agent or heal step", () => {
    let n = 0;
    for (const set of subsets(AUTO)) {
      const autoEvents = (s: Snap): CardStartEvent[] => [
        ...s.context.gates.map((kind) => ({ type: "CLEAR" as const, kind, by: clearedBy(TABLE, kind) })),
        { type: "TRY_START" },
      ];
      const paths = getShortestPaths(cardStartMachine, { input: { gates: set }, events: autoEvents, serializeState: (s) => key(s as Snap) });
      expect(paths.some((p) => (p.state as Snap).value === "started")).toBe(true);
      n++;
    }
    expect(n).toBe(2 ** AUTO.length);
  });

  test("no liveness without the owner: any owner hold blocks every auto-only path", () => {
    for (const ok of OWNER) for (const set of subsets(AUTO)) {
      const autoOnly = (s: Snap): CardStartEvent[] => [
        ...s.context.gates.flatMap((kind) => (["clock", "data", "ci", "card", "slot", "agent", "heal"] as ClearActor[]).map((by) => ({ type: "CLEAR" as const, kind, by }))),
        { type: "TRY_START" },
      ];
      const paths = getShortestPaths(cardStartMachine, { input: { gates: [...set, ok] }, events: autoOnly, serializeState: (s) => key(s as Snap) });
      expect(paths.some((p) => (p.state as Snap).value === "started")).toBe(false);
    }
  });

  test("harness run: full state and edge coverage report (runMbtSuite)", () => {
    const report = runMbtSuite({
      name: "cardStart",
      machine: cardStartMachine,
      requireFullStateCoverage: true,
      minEdgeCoverage: 1,
      scenarios: [
        { name: "owner-and-auto", input: { gates: ["owner", "market-closed", "card"] }, events: allEvents, serializeState: (s) => key(s), limit: 2000 },
        { name: "no-holds", input: { gates: [] }, events: allEvents, serializeState: (s) => key(s), limit: 50 },
        { name: "stuck", input: { gates: ["stuck"] }, events: allEvents, serializeState: (s) => key(s), limit: 50 },
      ],
      assertInvariants: (s) => {
        if (s.value === "started") expect(s.context.gates).toEqual([]);
        if (s.context.gates.length) expect(s.value).toBe("held");
      },
    });
    console.log(`card-start harness coverage: states ${report.visitedAtomicStates.length}/${report.totalAtomicStates}, edges ${report.visitedEdges.length}/${report.totalStaticEdges}, paths ${report.totalPathsExecuted}`);
    expect(report.missingAtomicStates).toEqual([]);
  });
});
