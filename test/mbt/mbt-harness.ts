/**
 * Deterministic XState v5 + @xstate/graph Model-Based Testing (MBT) harness.
 *
 * Follows the CSS-Tricks model-based testing methodology:
 * 1. Inspects the live statechart via `toDirectedGraph` to discover all atomic states and static edges.
 * 2. Generates exhaustive `getShortestPaths` and bounded `getSimplePaths` using explicit event cases
 *    covering every guard branch (true and false) and edge case.
 * 3. Executes every generated path step-by-step against a real XState v5 actor (`createActor`),
 *    verifying model-to-actor equivalence, per-state assertions (`assertState`), and global safety
 *    invariants (`assertInvariants`) after EVERY transition.
 * 4. Tracks state and `(source -> event -> target)` edge coverage and asserts 100% reachable state coverage.
 */
import { expect } from "bun:test";
import {
  getShortestPaths,
  getSimplePaths,
  toDirectedGraph,
  type DirectedGraphNode,
  type StatePath,
} from "@xstate/graph";
import {
  createActor,
  type AnyEventObject,
  type AnyStateMachine,
  type SnapshotFrom,
} from "xstate";

export interface MbtStepContext<TEvent extends AnyEventObject = AnyEventObject> {
  scenarioName: string;
  mode: "shortest" | "simple";
  pathIndex: number;
  stepIndex: number;
  event: TEvent | null;
}

export interface MbtScenario<
  TMachine extends AnyStateMachine,
  TEvent extends AnyEventObject = AnyEventObject,
> {
  name: string;
  input?: unknown;
  events:
    | readonly TEvent[]
    | ((state: SnapshotFrom<TMachine>) => readonly TEvent[]);
  serializeState?: (
    state: SnapshotFrom<TMachine>,
    event: TEvent | undefined,
  ) => string;
  limit?: number;
  includeSimplePaths?: boolean;
  /**
   * When true, `getSimplePaths` projects only `state.value` to prevent exponential
   * blowup on cyclic parallel statecharts while still covering all state-level simple paths.
   */
  useValueOnlyForSimplePaths?: boolean;
  maxSimplePaths?: number;
  stopWhen?: (state: SnapshotFrom<TMachine>) => boolean;
}

export interface MbtSuiteConfig<
  TMachine extends AnyStateMachine,
  TEvent extends AnyEventObject = AnyEventObject,
> {
  name: string;
  machine: TMachine;
  scenarios: readonly MbtScenario<TMachine, TEvent>[];
  assertState?: Record<
    string,
    (
      snapshot: SnapshotFrom<TMachine>,
      ctx: MbtStepContext<TEvent>,
    ) => void
  >;
  assertInvariants: (
    snapshot: SnapshotFrom<TMachine>,
    ctx: MbtStepContext<TEvent>,
  ) => void;
  requireFullStateCoverage?: boolean;
  minEdgeCoverage?: number;
}

export interface MbtCoverageReport {
  name: string;
  shortestPathsExecuted: number;
  simplePathsExecuted: number;
  totalPathsExecuted: number;
  totalStepsExecuted: number;
  totalAtomicStates: number;
  visitedAtomicStates: string[];
  missingAtomicStates: string[];
  totalStaticEdges: number;
  visitedEdges: string[];
  durationMs: number;
}

function getSnapshotValue(snapshot: unknown): unknown {
  if (snapshot && typeof snapshot === "object" && "value" in snapshot) {
    return snapshot.value;
  }
  return undefined;
}

export interface StaticEdgeDescriptor {
  key: string;
  source: string;
  event: string;
  target: string;
}

export function collectStaticGraphInfo(machine: AnyStateMachine): {
  atomicStateIds: Set<string>;
  staticEdges: Set<string>;
  edgeDescriptors: StaticEdgeDescriptor[];
} {
  const root = toDirectedGraph(machine);
  const atomicStateIds = new Set<string>();
  const staticEdges = new Set<string>();
  const edgeDescriptors: StaticEdgeDescriptor[] = [];

  function visit(node: DirectedGraphNode): void {
    const nodeType = node.stateNode.type;
    if (nodeType === "atomic" || nodeType === "final") {
      atomicStateIds.add(node.id);
    }
    for (const edge of node.edges ?? []) {
      const eventType = edge.transition?.eventType ?? edge.label?.text ?? "*";
      const targetId = edge.target?.id ?? node.id;
      const key = `${node.id} -> ${eventType} -> ${targetId}`;
      if (!staticEdges.has(key)) {
        staticEdges.add(key);
        edgeDescriptors.push({
          key,
          source: node.id,
          event: eventType,
          target: targetId,
        });
      }
    }
    for (const child of node.children ?? []) {
      visit(child);
    }
  }

  visit(root);
  return { atomicStateIds, staticEdges, edgeDescriptors };
}

function isStateActiveIn(stateId: string, activeAtomicIds: readonly string[]): boolean {
  for (const id of activeAtomicIds) {
    if (id === stateId || id.startsWith(`${stateId}.`)) return true;
  }
  return false;
}

function isStrictAncestor(ancestorId: string, descendantId: string): boolean {
  return descendantId.startsWith(`${ancestorId}.`);
}

export function getActiveAtomicStateIds(
  machineId: string,
  stateValue: unknown,
): string[] {
  const ids: string[] = [];

  function walk(prefix: string, val: unknown): void {
    if (typeof val === "string") {
      ids.push(`${prefix}.${val}`);
      return;
    }
    if (val && typeof val === "object") {
      for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
        walk(`${prefix}.${k}`, v);
      }
    }
  }

  walk(machineId, stateValue);
  return ids;
}

export function runMbtSuite<
  TMachine extends AnyStateMachine,
  TEvent extends AnyEventObject = AnyEventObject,
>(config: MbtSuiteConfig<TMachine, TEvent>): MbtCoverageReport {
  const startedAt = performance.now();
  const machineId = config.machine.id;
  const { atomicStateIds, staticEdges, edgeDescriptors } = collectStaticGraphInfo(config.machine);
  const edgesByEvent = new Map<string, StaticEdgeDescriptor[]>();
  for (const desc of edgeDescriptors) {
    let list = edgesByEvent.get(desc.event);
    if (!list) {
      list = [];
      edgesByEvent.set(desc.event, list);
    }
    list.push(desc);
  }

  const visitedAtomicStates = new Set<string>();
  const visitedEdges = new Set<string>();
  let shortestPathsExecuted = 0;
  let simplePathsExecuted = 0;
  let totalStepsExecuted = 0;
  function runStateAssertions(
    snapshot: SnapshotFrom<TMachine>,
    activeIds: string[],
    ctx: MbtStepContext<TEvent>,
  ): void {
    if (!config.assertState) return;
    for (const fullId of activeIds) {
      const exactFn = config.assertState[fullId];
      if (exactFn) {
        exactFn(snapshot, ctx);
      }
      const prefix = `${machineId}.`;
      if (fullId.startsWith(prefix)) {
        const relId = fullId.slice(prefix.length);
        const relFn = config.assertState[relId];
        if (relFn) {
          relFn(snapshot, ctx);
        }
      }
    }
  }

  function executePath(
    path: StatePath<SnapshotFrom<TMachine>, TEvent>,
    scenario: MbtScenario<TMachine, TEvent>,
    mode: "shortest" | "simple",
    pathIndex: number,
  ): void {
    const actor = createActor(
      config.machine as AnyStateMachine,
      scenario.input !== undefined ? { input: scenario.input } : undefined,
    );
    actor.start();

    try {
      let prevSnapshot = actor.getSnapshot() as SnapshotFrom<TMachine>;
      let prevIds = getActiveAtomicStateIds(
        machineId,
        getSnapshotValue(prevSnapshot),
      );
      for (const id of prevIds) {
        visitedAtomicStates.add(id);
      }

      const initCtx: MbtStepContext<TEvent> = {
        scenarioName: scenario.name,
        mode,
        pathIndex,
        stepIndex: -1,
        event: null,
      };
      config.assertInvariants(prevSnapshot, initCtx);
      runStateAssertions(prevSnapshot, prevIds, initCtx);

      for (let stepIndex = 0; stepIndex < path.steps.length; stepIndex++) {
        const step = path.steps[stepIndex]!;
        actor.send(step.event as never);
        totalStepsExecuted += 1;

        const nextSnapshot = actor.getSnapshot() as SnapshotFrom<TMachine>;
        const nextValue = getSnapshotValue(nextSnapshot);
        const stepValue = getSnapshotValue(step.state);
        expect(nextValue).toEqual(stepValue);

        const nextIds = getActiveAtomicStateIds(machineId, nextValue);
        for (const id of nextIds) {
          visitedAtomicStates.add(id);
        }

        const evType = String(step.event.type);
        if (nextSnapshot !== prevSnapshot) {
          const candidates = (edgesByEvent.get(evType) ?? []).filter((edge) => {
            if (!isStateActiveIn(edge.source, prevIds)) return false;
            if (!isStateActiveIn(edge.target, nextIds)) return false;
            if (edge.source === edge.target) return true;
            return !isStateActiveIn(edge.source, nextIds) || !isStateActiveIn(edge.target, prevIds);
          });
          // XState child-overrides-parent precedence: drop ancestor edges shadowed by a deeper matching source.
          const matched = candidates.filter(
            (edge) => !candidates.some((other) => isStrictAncestor(edge.source, other.source)),
          );
          for (const edge of matched) {
            visitedEdges.add(edge.key);
          }
        }

        const stepCtx: MbtStepContext<TEvent> = {
          scenarioName: scenario.name,
          mode,
          pathIndex,
          stepIndex,
          event: step.event,
        };
        config.assertInvariants(nextSnapshot, stepCtx);
        runStateAssertions(nextSnapshot, nextIds, stepCtx);

        prevSnapshot = nextSnapshot;
        prevIds = nextIds;
      }
    } finally {
      actor.stop();
    }
  }

  for (const scenario of config.scenarios) {
    let fromState: SnapshotFrom<TMachine> | undefined;
    if (scenario.input !== undefined) {
      const tmp = createActor(config.machine as AnyStateMachine, {
        input: scenario.input,
      });
      tmp.start();
      fromState = tmp.getSnapshot() as SnapshotFrom<TMachine>;
      tmp.stop();
    }

    const traversalOptions: Record<string, unknown> = {
      events: scenario.events,
      limit: scenario.limit ?? 2000,
      ...(fromState ? { fromState } : {}),
      ...(scenario.serializeState
        ? { serializeState: scenario.serializeState }
        : {}),
      ...(scenario.stopWhen ? { stopWhen: scenario.stopWhen } : {}),
    };

    const shortestPaths = getShortestPaths(
      config.machine,
      traversalOptions as never,
    ) as unknown as StatePath<SnapshotFrom<TMachine>, TEvent>[];

    for (let i = 0; i < shortestPaths.length; i++) {
      executePath(shortestPaths[i]!, scenario, "shortest", i);
      shortestPathsExecuted += 1;
    }

    if (scenario.includeSimplePaths !== false) {
      const simpleOpts: Record<string, unknown> = {
        ...traversalOptions,
        ...(scenario.useValueOnlyForSimplePaths
          ? {
              serializeState: (s: unknown) =>
                JSON.stringify(getSnapshotValue(s)),
            }
          : {}),
      };
      const simplePaths = getSimplePaths(
        config.machine,
        simpleOpts as never,
      ) as unknown as StatePath<SnapshotFrom<TMachine>, TEvent>[];

      const maxSimple = scenario.maxSimplePaths ?? 400;
      const limitCount = Math.min(simplePaths.length, maxSimple);
      for (let i = 0; i < limitCount; i++) {
        executePath(simplePaths[i]!, scenario, "simple", i);
        simplePathsExecuted += 1;
      }
    }
  }

  const missingAtomicStates = [...atomicStateIds].filter(
    (id) => !visitedAtomicStates.has(id),
  );
  const durationMs = Math.round(performance.now() - startedAt);
  const totalPathsExecuted = shortestPathsExecuted + simplePathsExecuted;

  const statePct =
    atomicStateIds.size === 0
      ? 100
      : ((visitedAtomicStates.size / atomicStateIds.size) * 100).toFixed(1);
  console.log(
    `[MBT:${config.name}] paths=${totalPathsExecuted} (shortest=${shortestPathsExecuted}, simple=${simplePathsExecuted}) | states=${visitedAtomicStates.size}/${atomicStateIds.size} (${statePct}%) | observedEdges=${visitedEdges.size} (static=${staticEdges.size}) | steps=${totalStepsExecuted} | ${durationMs}ms`,
  );

  if (config.requireFullStateCoverage !== false) {
    expect(missingAtomicStates).toEqual([]);
  }

  if (config.minEdgeCoverage && staticEdges.size > 0) {
    const ratio = visitedEdges.size / staticEdges.size;
    expect(ratio).toBeGreaterThanOrEqual(config.minEdgeCoverage);
  }

  return {
    name: config.name,
    shortestPathsExecuted,
    simplePathsExecuted,
    totalPathsExecuted,
    totalStepsExecuted,
    totalAtomicStates: atomicStateIds.size,
    visitedAtomicStates: [...visitedAtomicStates].sort(),
    missingAtomicStates: missingAtomicStates.sort(),
    totalStaticEdges: staticEdges.size,
    visitedEdges: [...visitedEdges].sort(),
    durationMs,
  };
}
