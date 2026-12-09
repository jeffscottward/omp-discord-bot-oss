/**
 * Machine/Actor Registry & Graph Serializer for all canonical FIRSTMATE XState v5 statecharts.
 * - Projects `toDirectedGraph(machine)` + recursive `machine.config` traversal into a strict
 *   plain JSON-safe `SerializedMachineGraph` DTO (never retains or returns raw XState objects).
 * - Tracks live spawned actors with bounded O(1) memory: evicts completed/stopped/errored actors
 *   into a fixed-size summary ring buffer (default max 100) and bounds recent transitions
 *   (default max 200 globally + max 30 per machine).
 * - Accepts optional `onTransition` and XState `inspect` hooks so `src/core/turbo-log.ts` can be
 *   wired at integration time with zero circular dependencies.
 */
import { toDirectedGraph, type DirectedGraphNode } from "@xstate/graph";
import {
  createActor,
  type Actor,
  type ActorOptions,
  type AnyStateMachine,
  type InspectionEvent,
  type StateValue,
} from "xstate";
import { redactString, redactValue } from "../core/redact.ts";
import { askApprovalMachine } from "./ask-approval.machine.ts";
import { cardLifecycleMachine } from "./card-lifecycle.machine.ts";
import { cardStartMachine } from "./card-start.machine.ts";
import { mirrorPaneMachine } from "./mirror-pane.machine.ts";
import { outboundDeliveryMachine } from "./outbound-delivery.machine.ts";
import { queueOrchestratorMachine } from "./queue-orchestrator.machine.ts";
import { routerMachine } from "./router.machine.ts";
import { runTurnMachine } from "./run-turn.machine.ts";

export type MachineCategory =
  | "routing"
  | "execution"
  | "orchestration"
  | "interaction"
  | "delivery"
  | "sync";

export interface MachineMeta {
  id: string;
  title: string;
  description: string;
  category: MachineCategory;
}

export type SerializedStateNodeType = "atomic" | "compound" | "parallel" | "final";

export interface SerializedStateNode {
  id: string;
  key: string;
  path: string[];
  parentId: string | null;
  type: SerializedStateNodeType;
  initial?: string;
  description?: string;
  meta?: Record<string, unknown>;
  tags: string[];
  isInitial: boolean;
  isFinal: boolean;
}

export interface SerializedEdge {
  id: string;
  source: string;
  target: string;
  event: string;
  guard?: string;
  actions: string[];
  description?: string;
  isInternal?: boolean;
}

export interface SerializedMachineGraph {
  id: string;
  title: string;
  description: string;
  category: MachineCategory;
  type: "compound" | "parallel" | "atomic";
  initial: string | null;
  parallel: boolean;
  meta: Record<string, unknown> | null;
  states: SerializedStateNode[];
  transitions: SerializedEdge[];
  stateCount: number;
  edgeCount: number;
}

export type ActorStatus = "active" | "done" | "stopped" | "error";

export interface LiveActorView {
  actorId: string;
  machineId: string;
  status: ActorStatus;
  currentStateValue: StateValue;
  activeStateIds: string[];
  startedAt: number;
  updatedAt: number;
  completedAt?: number;
  lastEvent: string | null;
  contextSummary: Record<string, unknown>;
  transitionCount: number;
}

export interface TransitionRecord {
  seq: number;
  ts: number;
  machineId: string;
  actorId: string;
  event: string;
  fromState: StateValue | null;
  toState: StateValue;
  toStateIds: string[];
  status: ActorStatus;
}

export interface TransitionLogRecord extends TransitionRecord {
  contextSummary: Record<string, unknown>;
}

export interface StatechartsPayload {
  generatedAt: string;
  machines: SerializedMachineGraph[];
  activeActors: LiveActorView[];
  recentCompleted: LiveActorView[];
  recentTransitions: TransitionRecord[];
  totals: {
    machines: number;
    activeActors: number;
    recentCompleted: number;
    totalTransitions: number;
  };
}

export interface MachineRegistryOptions {
  onTransition?: (ev: TransitionLogRecord) => void;
  inspect?: (ev: InspectionEvent) => void;
  maxActiveActors?: number;
  maxCompleted?: number;
  maxTransitions?: number;
  maxTransitionsPerMachine?: number;
  summarizeContext?: (machineId: string, context: unknown) => Record<string, unknown>;
}

const DEFAULT_MAX_ACTIVE_ACTORS = 500;
const DEFAULT_MAX_COMPLETED = 100;
const DEFAULT_MAX_TRANSITIONS = 200;
const DEFAULT_MAX_TRANSITIONS_PER_MACHINE = 30;
const MAX_STRING_LEN = 160;
const MAX_SUMMARY_KEYS = 24;
/**
 * Safely projects arbitrary values into plain JSON-serializable primitives/objects
 * without circular references, functions, or unbounded strings.
 */
function toJsonSafe(value: unknown, depth = 0, seen = new WeakSet<object>()): unknown {
  if (value === null || value === undefined) return null;
  if (typeof value === "boolean" || typeof value === "number") {
    return Number.isFinite(value as number) || typeof value === "boolean" ? value : null;
  }
  if (typeof value === "string") {
    const safe = redactString(value);
    return safe.length > MAX_STRING_LEN ? `${safe.slice(0, MAX_STRING_LEN - 1)}…` : safe;
  }
  if (typeof value === "bigint") return value.toString();
  if (typeof value !== "object") return undefined;
  if (depth >= 3) return "[truncated]";
  if (seen.has(value)) return "[circular]";
  seen.add(value);

  if (Array.isArray(value)) {
    return value.slice(0, 12).map((item) => toJsonSafe(item, depth + 1, seen));
  }

  const out: Record<string, unknown> = {};
  const entries = Object.entries(value as Record<string, unknown>).slice(0, MAX_SUMMARY_KEYS);
  for (const [k, v] of entries) {
    if (typeof v === "function" || typeof v === "symbol") continue;
    const safeKey = redactString(k);
    const projected = toJsonSafe(v, depth + 1, seen);
    if (projected !== undefined) out[safeKey] = projected;
  }
  return out;
}

export function defaultSummarizeContext(context: unknown): Record<string, unknown> {
  if (!context || typeof context !== "object" || Array.isArray(context)) return {};
  const redacted = redactValue(context, 4);
  const projected = toJsonSafe(redacted, 0);
  return projected && typeof projected === "object" && !Array.isArray(projected)
    ? (projected as Record<string, unknown>)
    : {};
}

function cloneStateValue(value: StateValue): StateValue {
  if (typeof value === "string") return value;
  const projected = toJsonSafe(value, 0);
  if (projected && typeof projected === "object" && !Array.isArray(projected)) {
    return projected as StateValue;
  }
  return String(value);
}

/**
 * Expands an XState v5 StateValue into full dot-delimited state node IDs prefixed by machineId.
 */
export function resolveActiveStateIds(machineId: string, value: StateValue): string[] {
  const out: string[] = [];
  const walk = (prefix: string, v: unknown): void => {
    if (typeof v === "string") {
      out.push(`${prefix}.${v}`);
      return;
    }
    if (v && typeof v === "object" && !Array.isArray(v)) {
      for (const [k, child] of Object.entries(v as Record<string, unknown>)) {
        walk(`${prefix}.${k}`, child);
      }
    }
  };
  walk(machineId, value);
  return out;
}

function extractGuardName(guard: unknown): string | undefined {
  if (!guard) return undefined;
  if (typeof guard === "string") return guard;
  if (typeof guard === "function") return guard.name || "inlineGuard";
  if (typeof guard === "object") {
    const rec = guard as { type?: unknown; name?: unknown };
    if (typeof rec.type === "string" && rec.type.length > 0) return rec.type;
    if (typeof rec.name === "string" && rec.name.length > 0) return rec.name;
  }
  return undefined;
}

function extractActionNames(actions: unknown): string[] {
  if (!Array.isArray(actions)) return [];
  const names: string[] = [];
  for (const act of actions) {
    if (typeof act === "string" && act.length > 0) {
      names.push(act);
    } else if (typeof act === "function") {
      names.push(act.name || "inlineAction");
    } else if (act && typeof act === "object") {
      const rec = act as { type?: unknown };
      if (typeof rec.type === "string" && rec.type.length > 0) {
        names.push(rec.type);
      }
    }
  }
  return names;
}

function normalizeNodeType(raw: unknown): SerializedStateNodeType {
  if (raw === "compound" || raw === "parallel" || raw === "final") return raw;
  return "atomic";
}

function getConfigMetaDescription(
  configNode: Record<string, unknown> | undefined,
  stateNodeMeta: unknown,
): { description?: string; meta?: Record<string, unknown> } {
  const rawMeta =
    stateNodeMeta && typeof stateNodeMeta === "object" && !Array.isArray(stateNodeMeta)
      ? stateNodeMeta
      : configNode?.meta && typeof configNode.meta === "object" && !Array.isArray(configNode.meta)
        ? configNode.meta
        : undefined;

  const meta = rawMeta ? (toJsonSafe(rawMeta, 0) as Record<string, unknown>) : undefined;
  const description =
    typeof meta?.description === "string"
      ? meta.description
      : typeof configNode?.description === "string"
        ? configNode.description
        : undefined;

  return {
    ...(description ? { description } : {}),
    ...(meta && Object.keys(meta).length > 0 ? { meta } : {}),
  };
}

function lookupConfigNode(
  rootConfig: Record<string, unknown>,
  path: string[],
): Record<string, unknown> | undefined {
  let cursor: Record<string, unknown> | undefined = rootConfig;
  for (const seg of path) {
    const statesMap = cursor?.states;
    if (!statesMap || typeof statesMap !== "object") return undefined;
    const next = (statesMap as Record<string, unknown>)[seg];
    if (!next || typeof next !== "object") return undefined;
    cursor = next as Record<string, unknown>;
  }
  return cursor;
}

/**
 * Projects an XState v5 machine into a strict plain JSON-safe `SerializedMachineGraph` DTO
 * using `@xstate/graph`'s `toDirectedGraph(machine)` + recursive `machine.config` lookup.
 * Retains zero raw XState `StateNode` or `TransitionDefinition` references.
 */
export function serializeMachineGraph(
  meta: MachineMeta,
  machine: AnyStateMachine,
): SerializedMachineGraph {
  const rootGraph: DirectedGraphNode = toDirectedGraph(machine);
  const rootConfig = (machine.config ?? {}) as Record<string, unknown>;
  const rootStateNode = rootGraph.stateNode;
  const rootType: "compound" | "parallel" | "atomic" =
    rootStateNode.type === "parallel"
      ? "parallel"
      : rootStateNode.type === "compound"
        ? "compound"
        : "atomic";
  const rootInitial =
    typeof rootConfig.initial === "string" ? rootConfig.initial : null;

  const states: SerializedStateNode[] = [];
  const transitions: SerializedEdge[] = [];
  const edgeIdsSeen = new Set<string>();

  const collectNode = (
    graphNode: DirectedGraphNode,
    parentInitialKey: string | null,
    parentIsParallel: boolean,
  ): void => {
    const sn = graphNode.stateNode;
    const isRoot = sn.path.length === 0;
    const configNode = lookupConfigNode(rootConfig, sn.path);

    if (!isRoot) {
      const nodeType = normalizeNodeType(sn.type);
      const initial = typeof configNode?.initial === "string" ? configNode.initial : undefined;
      const { description, meta: nodeMeta } = getConfigMetaDescription(configNode, sn.meta);
      const rawTags: unknown = sn.tags;
      const tags = Array.isArray(rawTags)
        ? rawTags.map(String)
        : rawTags instanceof Set
          ? Array.from(rawTags, String)
          : [];
      const parentId =
        sn.parent && sn.parent.path.length > 0 ? String(sn.parent.id) : null;

      states.push({
        id: String(sn.id),
        key: String(sn.key),
        path: sn.path.map(String),
        parentId,
        type: nodeType,
        ...(initial !== undefined ? { initial } : {}),
        ...(description !== undefined ? { description } : {}),
        ...(nodeMeta !== undefined ? { meta: nodeMeta } : {}),
        tags,
        isInitial: parentIsParallel || (parentInitialKey !== null && sn.key === parentInitialKey),
        isFinal: nodeType === "final",
      });
    }

    for (const edge of graphNode.edges) {
      const edgeId = String(edge.id);
      if (edgeIdsSeen.has(edgeId)) continue;
      edgeIdsSeen.add(edgeId);

      const t = edge.transition as unknown as {
        eventType?: unknown;
        guard?: unknown;
        actions?: unknown;
        description?: unknown;
        reenter?: unknown;
        target?: unknown;
      };
      const sourceId = String(edge.source.id);
      const targetId = edge.target ? String(edge.target.id) : sourceId;
      const guard = extractGuardName(t.guard);
      const actions = extractActionNames(t.actions);
      const description =
        typeof t.description === "string" && t.description.length > 0
          ? t.description
          : undefined;
      const event =
        typeof t.eventType === "string"
          ? t.eventType
          : edge.label?.text
            ? String(edge.label.text)
            : "";

      transitions.push({
        id: edgeId,
        source: sourceId,
        target: targetId,
        event,
        ...(guard !== undefined ? { guard } : {}),
        actions,
        ...(description !== undefined ? { description } : {}),
        ...(sourceId === targetId && !t.reenter ? { isInternal: true } : {}),
      });
    }

    // Also include targetless internal transitions from machine.config if toDirectedGraph omitted them.
    if (!isRoot && configNode && configNode.on && typeof configNode.on === "object") {
      const onMap = configNode.on as Record<string, unknown>;
      for (const [eventName, rawDefs] of Object.entries(onMap)) {
        const defs = Array.isArray(rawDefs) ? rawDefs : [rawDefs];
        defs.forEach((rawDef, idx) => {
          if (!rawDef || typeof rawDef !== "object") return;
          const def = rawDef as Record<string, unknown>;
          if (def.target !== undefined) return; // targeted transitions already emitted by toDirectedGraph
          const syntheticId = `${sn.id}:internal:${eventName}:${idx}`;
          const alreadyExists = transitions.some(
            (e) => e.source === String(sn.id) && e.target === String(sn.id) && e.event === eventName,
          );
          if (alreadyExists || edgeIdsSeen.has(syntheticId)) return;
          edgeIdsSeen.add(syntheticId);

          const guard = extractGuardName(def.guard);
          const actions = extractActionNames(
            Array.isArray(def.actions) ? def.actions : def.actions ? [def.actions] : [],
          );
          const description =
            typeof def.description === "string" && def.description.length > 0
              ? def.description
              : undefined;
          transitions.push({
            id: syntheticId,
            source: String(sn.id),
            target: String(sn.id),
            event: eventName,
            ...(guard !== undefined ? { guard } : {}),
            actions,
            ...(description !== undefined ? { description } : {}),
            isInternal: true,
          });
        });
      }
    }

    const isParallelNode = sn.type === "parallel";
    const childInitialKey = typeof configNode?.initial === "string" ? configNode.initial : null;
    for (const child of graphNode.children) {
      collectNode(child, childInitialKey, isParallelNode);
    }
  };

  collectNode(rootGraph, rootInitial, rootType === "parallel");

  const rootMetaRaw = getConfigMetaDescription(rootConfig, rootStateNode.meta).meta ?? null;

  return {
    id: meta.id,
    title: meta.title,
    description: meta.description,
    category: meta.category,
    type: rootType,
    initial: rootInitial,
    parallel: rootType === "parallel",
    meta: rootMetaRaw,
    states,
    transitions,
    stateCount: states.length,
    edgeCount: transitions.length,
  };
}

function statesEqual(a: StateValue | null, b: StateValue): boolean {
  if (a === b) return true;
  if (a === null) return false;
  if (typeof a === "string" && typeof b === "string") return a === b;
  return JSON.stringify(a) === JSON.stringify(b);
}

function normalizeStatus(raw: unknown): ActorStatus {
  if (raw === "done" || raw === "stopped" || raw === "error") return raw;
  return "active";
}

function pushBounded<T>(arr: T[], item: T, max: number): void {
  arr.push(item);
  if (arr.length > max) {
    arr.splice(0, arr.length - max);
  }
}

export class MachineRegistry {
  private readonly graphs = new Map<string, SerializedMachineGraph>();
  private readonly activeActors = new Map<string, LiveActorView>();
  private readonly lastSnapshotByActor = new Map<string, unknown>();
  private readonly recentCompleted: LiveActorView[] = [];
  private readonly recentTransitions: TransitionRecord[] = [];
  private readonly transitionsByMachine = new Map<string, TransitionRecord[]>();
  private readonly listeners = new Set<(payload: StatechartsPayload) => void>();

  private readonly maxActiveActors: number;
  private readonly maxCompleted: number;
  private readonly maxTransitions: number;
  private readonly maxTransitionsPerMachine: number;
  private readonly onTransition?: (ev: TransitionLogRecord) => void;
  private readonly externalInspect?: (ev: InspectionEvent) => void;
  private readonly summarizeContext: (machineId: string, context: unknown) => Record<string, unknown>;

  private seq = 0;
  private totalTransitions = 0;

  constructor(options: MachineRegistryOptions = {}) {
    this.maxActiveActors = Math.max(1, options.maxActiveActors ?? DEFAULT_MAX_ACTIVE_ACTORS);
    this.maxCompleted = Math.max(1, options.maxCompleted ?? DEFAULT_MAX_COMPLETED);
    this.maxTransitions = Math.max(1, options.maxTransitions ?? DEFAULT_MAX_TRANSITIONS);
    this.maxTransitionsPerMachine = Math.max(
      1,
      options.maxTransitionsPerMachine ?? DEFAULT_MAX_TRANSITIONS_PER_MACHINE,
    );
    this.onTransition = options.onTransition;
    this.externalInspect = options.inspect;
    const customSummarize = options.summarizeContext;
    this.summarizeContext = customSummarize
      ? (machineId, ctx) => defaultSummarizeContext(customSummarize(machineId, ctx))
      : (_machineId, ctx) => defaultSummarizeContext(ctx);
  }
  register(meta: MachineMeta, machine: AnyStateMachine): SerializedMachineGraph {
    const graph = serializeMachineGraph(meta, machine);
    this.graphs.set(meta.id, graph);
    if (!this.transitionsByMachine.has(meta.id)) {
      this.transitionsByMachine.set(meta.id, []);
    }
    this.notify();
    return graph;
  }

  getGraph(machineId: string): SerializedMachineGraph | undefined {
    return this.graphs.get(machineId);
  }

  listGraphs(): SerializedMachineGraph[] {
    return Array.from(this.graphs.values());
  }

  getMachineTransitions(machineId: string): TransitionRecord[] {
    return [...(this.transitionsByMachine.get(machineId) ?? [])];
  }

  onSnapshotChange(listener: (payload: StatechartsPayload) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /**
   * Spawns a tracked XState v5 actor with inspection + lifecycle eviction.
   * Completed/stopped/errored actors are evicted from `activeActors` into `recentCompleted`
   * (bounded ring buffer) so memory stays O(1) over long-running bot uptime.
   */
  spawnTracked<TMachine extends AnyStateMachine>(
    machineId: string,
    actorId: string,
    machine: TMachine,
    options?: ActorOptions<TMachine>,
  ): Actor<TMachine> {
    const startedAt = Date.now();
    const userInspect = options?.inspect;
    const resolvedGraphId = this.graphs.get(machineId)?.id ?? String(machine.id ?? machineId);

    const recordSnapshotUpdate = (
      snap: unknown,
      eventType: string | null,
      forceRecordTransition: boolean,
    ): void => {
      if (!snap || typeof snap !== "object") return;
      const prevSnap = this.lastSnapshotByActor.get(actorId);
      if (prevSnap !== undefined && snap === prevSnap) return;
      const s = snap as {
        value?: StateValue;
        context?: unknown;
        status?: unknown;
      };
      if (s.value === undefined) return;

      const now = Date.now();
      const nextValue = cloneStateValue(s.value);
      const nextStateIds = resolveActiveStateIds(resolvedGraphId, nextValue);
      const status = normalizeStatus(s.status);
      const contextSummary = this.summarizeContext(machineId, s.context);

      const existing = this.activeActors.get(actorId);
      const prevValue = existing ? existing.currentStateValue : null;
      const isInitialEvent = eventType === null || eventType === "xstate.init";
      const changed = !statesEqual(prevValue, nextValue);

      const transitionCount =
        existing === undefined
          ? 0
          : !isInitialEvent && (changed || forceRecordTransition)
            ? existing.transitionCount + 1
            : existing.transitionCount;

      const updated: LiveActorView = {
        actorId,
        machineId,
        status,
        currentStateValue: nextValue,
        activeStateIds: nextStateIds,
        startedAt: existing?.startedAt ?? startedAt,
        updatedAt: now,
        ...(status !== "active" ? { completedAt: now } : {}),
        lastEvent: isInitialEvent ? (existing?.lastEvent ?? null) : eventType,
        contextSummary,
        transitionCount,
      };

      if (!isInitialEvent && (changed || forceRecordTransition)) {
        this.seq += 1;
        this.totalTransitions += 1;
        const rec: TransitionRecord = {
          seq: this.seq,
          ts: now,
          machineId,
          actorId,
          event: eventType ?? "",
          fromState: prevValue,
          toState: nextValue,
          toStateIds: nextStateIds,
          status,
        };
        pushBounded(this.recentTransitions, rec, this.maxTransitions);
        let perMachine = this.transitionsByMachine.get(machineId);
        if (!perMachine) {
          perMachine = [];
          this.transitionsByMachine.set(machineId, perMachine);
        }
        pushBounded(perMachine, rec, this.maxTransitionsPerMachine);

        if (this.onTransition) {
          this.onTransition({
            ...rec,
            contextSummary,
          });
        }
      }

      if (status === "active") {
        this.activeActors.delete(actorId);
        this.activeActors.set(actorId, updated);
        this.lastSnapshotByActor.set(actorId, snap);
        this.enforceActiveActorBound(actorId);
      } else {
        this.evictToCompleted(actorId, updated);
      }

      this.notify();
    };
    const combinedInspect = (inspectionEvent: InspectionEvent): void => {
      if (this.externalInspect) this.externalInspect(inspectionEvent);
      if (typeof userInspect === "function") {
        userInspect(inspectionEvent);
      } else if (userInspect && typeof userInspect === "object" && typeof userInspect.next === "function") {
        userInspect.next(inspectionEvent);
      }

      // Track only the root actor spawned here (ignore child actor snapshots if any).
      const refId =
        inspectionEvent.actorRef &&
        typeof inspectionEvent.actorRef === "object" &&
        "id" in inspectionEvent.actorRef &&
        typeof (inspectionEvent.actorRef as { id?: unknown }).id === "string"
          ? (inspectionEvent.actorRef as { id: string }).id
          : undefined;
      if (refId !== undefined && refId !== actorId) {
        return;
      }
      if (inspectionEvent.type === "@xstate.snapshot") {
        const evType =
          inspectionEvent.event && typeof inspectionEvent.event.type === "string"
            ? inspectionEvent.event.type
            : null;
        recordSnapshotUpdate(
          inspectionEvent.snapshot,
          evType,
          evType !== null && evType !== "xstate.init",
        );
      }
    };

    const actor = createActor(machine, {
      ...options,
      id: actorId,
      inspect: combinedInspect,
    } as ActorOptions<TMachine>);

    // Seed initial snapshot so activeActors reflects the actor even before start() or first event.
    recordSnapshotUpdate(actor.getSnapshot(), null, false);

    // Ensure explicit stop() / error also evicts from activeActors into recentCompleted.
    const originalStop = actor.stop.bind(actor);
    actor.stop = () => {
      const res = originalStop();
      const current = this.activeActors.get(actorId);
      if (current) {
        const snap = actor.getSnapshot() as { value?: StateValue; context?: unknown; status?: unknown };
        const now = Date.now();
        const finalValue = snap?.value !== undefined ? cloneStateValue(snap.value) : current.currentStateValue;
        const finalStatus: ActorStatus =
          snap?.status === "done" || snap?.status === "error" ? snap.status : "stopped";
        this.evictToCompleted(actorId, {
          ...current,
          status: finalStatus,
          currentStateValue: finalValue,
          activeStateIds: resolveActiveStateIds(resolvedGraphId, finalValue),
          updatedAt: now,
          completedAt: now,
          contextSummary:
            snap?.context !== undefined
              ? this.summarizeContext(machineId, snap.context)
              : current.contextSummary,
        });
        this.notify();
      }
      return res;
    };

    return actor;
  }

  private enforceActiveActorBound(keepActorId: string): void {
    while (this.activeActors.size > this.maxActiveActors) {
      let evicted = false;
      for (const [id, view] of this.activeActors) {
        if (id === keepActorId) continue;
        const now = Date.now();
        this.evictToCompleted(id, {
          ...view,
          status: "stopped",
          updatedAt: now,
          completedAt: now,
        });
        evicted = true;
        break;
      }
      if (!evicted) break;
    }
  }

  private evictToCompleted(actorId: string, finalView: LiveActorView): void {
    this.activeActors.delete(actorId);
    this.lastSnapshotByActor.delete(actorId);
    // Avoid duplicating the same actorId if both snapshot(done) and stop() fire.
    const existingIdx = this.recentCompleted.findIndex((a) => a.actorId === actorId);
    if (existingIdx !== -1) {
      this.recentCompleted.splice(existingIdx, 1);
    }
    pushBounded(this.recentCompleted, finalView, this.maxCompleted);
  }

  private notify(): void {
    if (this.listeners.size === 0) return;
    const snap = this.snapshot();
    for (const listener of this.listeners) {
      try {
        listener(snap);
      } catch {
        // Never allow a single failing observer to break other listeners.
      }
    }
  }
  snapshot(): StatechartsPayload {
    return {
      generatedAt: new Date().toISOString(),
      machines: Array.from(this.graphs.values()),
      activeActors: Array.from(this.activeActors.values()),
      recentCompleted: [...this.recentCompleted],
      recentTransitions: [...this.recentTransitions],
      totals: {
        machines: this.graphs.size,
        activeActors: this.activeActors.size,
        recentCompleted: this.recentCompleted.length,
        totalTransitions: this.totalTransitions,
      },
    };
  }
}

export const DEFAULT_MACHINE_SPECS: ReadonlyArray<{
  meta: MachineMeta;
  machine: AnyStateMachine;
}> = [
  {
    meta: {
      id: "router",
      title: "FIRSTMATE Message Router",
      description:
        "Ingress validation, fast-light gate, deterministic rule evaluation, financial guard, open-job matching, Claude + JEV backup judge chain, and target lane dispatch.",
      category: "routing",
    },
    machine: routerMachine,
  },
  {
    meta: {
      id: "runTurn",
      title: "OMP Turn Execution",
      description:
        "Model resolution, cancellable session lock wait, process spawn, live telemetry streaming (observed-over-requested display invariant), final observation, and delivery.",
      category: "execution",
    },
    machine: runTurnMachine,
  },
  {
    meta: {
      id: "queueOrchestrator",
      title: "Queue & Service-Mode Orchestrator",
      description:
        "Parallel serviceMode (active, maintenancePaused with bypassPause, bounded draining, IBKR mirror yield) and serial-per-key scheduler with onDone barrier and triage cleanup.",
      category: "orchestration",
    },
    machine: queueOrchestratorMachine,
  },
  {
    meta: {
      id: "askApproval",
      title: "Ask & Approval Lifecycle",
      description:
        "Unified open/closed ask, approval, and secret-drop lifecycle with bounded auto-decide repeat escalation and FIRSTMATE edit-in-place chrome guard.",
      category: "interaction",
    },
    machine: askApprovalMachine,
  },
  {
    meta: {
      id: "cardLifecycle",
      title: "Tracker Card Lifecycle",
      description:
        "All 8 FIRSTMATE tracker card states with monotonic CAS rev, canonical Needs-You group derivation, and atomic menu answer/cancel resolution.",
      category: "sync",
    },
    machine: cardLifecycleMachine,
  },
  {
    meta: {
      id: "cardStart",
      title: "Card Start Gates",
      description:
        "When fm-autogrind may start a card: holds are gate kinds from config/gate-kinds.json, each cleared only by its actor class (clock, data, CI, card, slot, owner, agent, heal); no start while a hold remains (card flow-unblock-engine).",
      category: "orchestration",
    },
    machine: cardStartMachine,
  },
  {
    meta: {
      id: "mirrorPane",
      title: "Mirror Pane Lifecycle",
      description:
        "Herdr pane discovery, atomic thread/channel promotion & recreation, 90s delivery verification fallback recovery, and transient health retry hysteresis.",
      category: "sync",
    },
    machine: mirrorPaneMachine,
  },
  {
    meta: {
      id: "outboundDelivery",
      title: "Outbound Discord Delivery",
      description:
        "Mandatory secret redaction, chart/table media rendering, markdown chunking, rate-limit backoff retries, FIRSTMATE chrome policy, and guaranteed temp-file cleanup.",
      category: "delivery",
    },
    machine: outboundDeliveryMachine,
  },
];

export function createDefaultRegistry(options?: MachineRegistryOptions): MachineRegistry {
  const registry = new MachineRegistry(options);
  for (const spec of DEFAULT_MACHINE_SPECS) {
    registry.register(spec.meta, spec.machine);
  }
  return registry;
}
