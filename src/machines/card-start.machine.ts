/**
 * Card-start model (card flow-unblock-engine, owner 2026-11-26): when may fm-autogrind start a card?
 *
 * The holds of a card are gate kinds from config/gate-kinds.json, the same table that scripts/fm-autogrind (rule id ->
 * kind at each skip_reason return site) and scripts/fm-unblock (trace verdicts) read. Each kind names the one actor
 * class that clears it (`by`): clock, data, ci, card, slot (auto), owner, agent or heal. An unknown kind clears only by
 * a heal job (fail closed). The machine starts a card only when no hold is left. test/mbt/card-start.mbt.test.ts
 * enumerates every set of holds and checks: no start while an owner hold remains (safety); from every set of auto
 * holds a start is reachable without the owner (liveness); a stuck hold is cleared only by a heal job.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { assign, setup } from "xstate";

export type ClearActor = "clock" | "data" | "ci" | "card" | "slot" | "owner" | "agent" | "heal";
export type GateKindSpec = { clears: "auto" | "owner" | "agent" | "heal"; by: ClearActor; label: string };
export type GateKindTable = { kinds: Record<string, GateKindSpec>; rules: Record<string, string> };

export const GATE_KINDS_FILE = process.env.FM_GATE_KINDS || join(import.meta.dir, "..", "..", "config", "gate-kinds.json");

/** The kind table; empty when unreadable (every hold then clears only by heal). */
export function readGateKinds(file = GATE_KINDS_FILE): GateKindTable {
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as GateKindTable;
    if (!raw.kinds || !raw.rules || Object.values(raw.rules).some((k) => !raw.kinds[k])) throw new Error("bad table");
    return raw;
  } catch {
    return { kinds: {}, rules: {} };
  }
}

/** The actor class that clears kind `k` ("heal" for an unknown kind). */
export function clearedBy(table: GateKindTable, k: string): ClearActor {
  return table.kinds[k]?.by ?? "heal";
}

export type CardStartContext = { gates: string[]; ownerCleared: string[]; table: GateKindTable };
export type CardStartInput = { gates?: string[]; table?: GateKindTable };
export type CardStartEvent =
  | { type: "CLEAR"; kind: string; by: ClearActor }
  | { type: "TRY_START" };

export const cardStartMachine = setup({
  types: { context: {} as CardStartContext, events: {} as CardStartEvent, input: {} as CardStartInput | undefined },
  guards: {
    noHolds: ({ context }) => context.gates.length === 0,
    canClear: ({ context, event }) =>
      event.type === "CLEAR" && context.gates.includes(event.kind) && clearedBy(context.table, event.kind) === event.by,
  },
  actions: {
    clear: assign(({ context, event }) =>
      event.type !== "CLEAR"
        ? {}
        : {
            gates: context.gates.filter((k) => k !== event.kind),
            ownerCleared: event.by === "owner" ? [...context.ownerCleared, event.kind] : context.ownerCleared,
          },
    ),
  },
}).createMachine({
  id: "cardStart",
  context: ({ input }) => ({ gates: [...new Set(input?.gates ?? [])].sort(), ownerCleared: [], table: input?.table ?? readGateKinds() }),
  initial: "held",
  states: {
    held: { always: { guard: "noHolds", target: "ready" }, on: { CLEAR: { guard: "canClear", actions: "clear" } } },
    ready: { on: { TRY_START: "started" } },
    started: { type: "final" },
  },
});
