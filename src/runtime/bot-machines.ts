/**
 * Live XState v5 runtime facade for all 7 canonical OMP Discord bot machines.
 *
 * Bridges `MachineRegistry` (`src/machines/registry.ts`) and `TurboLogHub`
 * (`src/core/turbo-log.ts`) so every spawned actor automatically:
 *   - Appears in `/statecharts` (`getStatecharts()`) with live state & context summary
 *   - Broadcasts snapshot updates to SSE subscribers (`subscribeState()`)
 *   - Streams `@xstate.actor`, `@xstate.event`, and `@xstate.snapshot` transitions
 *     into `TurboLogHub` via `createTurboInspect(hub)` with automatic secret redaction
 *   - Evicts cleanly from active tracking on completion, error, or explicit `stop()`
 */
import type { Actor, AnyStateMachine } from "xstate";
import {
  createTurboInspect,
  turboHub,
  turboLog,
  type TurboLogHub,
} from "../core/turbo-log.ts";
import { askApprovalMachine, type AskApprovalInput } from "../machines/ask-approval.machine.ts";
import { cardLifecycleMachine, type CardLifecycleInput } from "../machines/card-lifecycle.machine.ts";
import { mirrorPaneMachine, type MirrorPaneInput } from "../machines/mirror-pane.machine.ts";
import {
  outboundDeliveryMachine,
  type OutboundDeliveryInput,
} from "../machines/outbound-delivery.machine.ts";
import {
  queueOrchestratorMachine,
  type QueueOrchestratorInput,
} from "../machines/queue-orchestrator.machine.ts";
import {
  createDefaultRegistry,
  type MachineRegistry,
  type MachineRegistryOptions,
  type StatechartsPayload,
  type TransitionLogRecord,
} from "../machines/registry.ts";
import { routerMachine, type RouterMachineInput } from "../machines/router.machine.ts";
import { runTurnMachine, type RunTurnMachineInput } from "../machines/run-turn.machine.ts";

const FILE = "src/runtime/bot-machines.ts";

export type BotMachineId =
  | "router"
  | "runTurn"
  | "queueOrchestrator"
  | "askApproval"
  | "cardLifecycle"
  | "mirrorPane"
  | "outboundDelivery";

export interface BotMachinesRuntimeOptions {
  hub?: TurboLogHub;
  maxCompleted?: number;
  maxTransitions?: number;
  maxTransitionsPerMachine?: number;
  summarizeContext?: MachineRegistryOptions["summarizeContext"];
}

export interface SpawnActorOptions<TInput> {
  input?: TInput;
  /** Starts the actor immediately after creation (defaults to `true`). */
  autoStart?: boolean;
}

interface TrackedActorHandle {
  machineId: BotMachineId;
  actor: Actor<AnyStateMachine>;
}

export interface BotMachinesRuntime {
  readonly hub: TurboLogHub;
  readonly registry: MachineRegistry;

  spawnRouter(
    actorId: string,
    opts?: SpawnActorOptions<RouterMachineInput>,
  ): Actor<typeof routerMachine>;
  spawnRunTurn(
    actorId: string,
    opts?: SpawnActorOptions<RunTurnMachineInput>,
  ): Actor<typeof runTurnMachine>;
  spawnQueueOrchestrator(
    actorId?: string,
    opts?: SpawnActorOptions<QueueOrchestratorInput>,
  ): Actor<typeof queueOrchestratorMachine>;
  spawnAskApproval(
    actorId: string,
    opts?: SpawnActorOptions<AskApprovalInput>,
  ): Actor<typeof askApprovalMachine>;
  spawnCardLifecycle(
    actorId: string,
    opts?: SpawnActorOptions<CardLifecycleInput>,
  ): Actor<typeof cardLifecycleMachine>;
  spawnMirrorPane(
    actorId: string,
    opts?: SpawnActorOptions<MirrorPaneInput>,
  ): Actor<typeof mirrorPaneMachine>;
  spawnOutboundDelivery(
    actorId: string,
    opts?: SpawnActorOptions<OutboundDeliveryInput>,
  ): Actor<typeof outboundDeliveryMachine>;

  /** Returns (or lazily starts) the singleton `"queue-orchestrator:main"` actor. */
  ensureQueueOrchestrator(
    input?: QueueOrchestratorInput,
  ): Actor<typeof queueOrchestratorMachine>;

  getActor(actorId: string): Actor<AnyStateMachine> | undefined;
  activeActorCount(): number;
  stopActor(actorId: string): boolean;
  stopAll(): number;

  getStatecharts(): StatechartsPayload;
  subscribeState(listener: (payload: StatechartsPayload) => void): () => void;
  onTransition(listener: (ev: TransitionLogRecord) => void): () => void;
}

export function createBotMachinesRuntime(
  options: BotMachinesRuntimeOptions = {},
): BotMachinesRuntime {
  const hub = options.hub ?? turboHub;
  const transitionListeners = new Set<(ev: TransitionLogRecord) => void>();
  const liveActors = new Map<string, TrackedActorHandle>();
  let mainOrchestrator: Actor<typeof queueOrchestratorMachine> | null = null;

  const registry = createDefaultRegistry({
    maxCompleted: options.maxCompleted,
    maxTransitions: options.maxTransitions,
    maxTransitionsPerMachine: options.maxTransitionsPerMachine,
    summarizeContext: options.summarizeContext,
    inspect: createTurboInspect(hub),
    onTransition: (ev) => {
      if (ev.status !== "active") {
        liveActors.delete(ev.actorId);
        if (ev.actorId === "queue-orchestrator:main") {
          mainOrchestrator = null;
        }
      }
      for (const listener of transitionListeners) {
        try {
          listener(ev);
        } catch {
          // Never allow a single observer error to break machine execution.
        }
      }
    },
  });

  function spawnManaged<TMachine extends AnyStateMachine, TInput>(
    machineId: BotMachineId,
    actorId: string,
    machine: TMachine,
    opts?: SpawnActorOptions<TInput>,
  ): Actor<TMachine> {
    // Replace any stale actor with the same id cleanly before spawning.
    const previous = liveActors.get(actorId);
    if (previous) {
      liveActors.delete(actorId);
      previous.actor.stop();
    }

    const actor = registry.spawnTracked(
      machineId,
      actorId,
      machine,
      opts?.input !== undefined ? ({ input: opts.input } as never) : undefined,
    );

    const handle: TrackedActorHandle = {
      machineId,
      actor: actor as unknown as Actor<AnyStateMachine>,
    };
    liveActors.set(actorId, handle);

    const origStop = actor.stop.bind(actor);
    actor.stop = () => {
      if (liveActors.get(actorId) === handle) {
        liveActors.delete(actorId);
      }
      if (mainOrchestrator === (actor as unknown)) {
        mainOrchestrator = null;
      }
      return origStop();
    };

    if (opts?.autoStart !== false) {
      actor.start();
    }

    return actor;
  }

  function ensureQueueOrchestrator(
    input?: QueueOrchestratorInput,
  ): Actor<typeof queueOrchestratorMachine> {
    if (mainOrchestrator && liveActors.has("queue-orchestrator:main")) {
      return mainOrchestrator;
    }
    mainOrchestrator = spawnManaged(
      "queueOrchestrator",
      "queue-orchestrator:main",
      queueOrchestratorMachine,
      { input, autoStart: true },
    );
    return mainOrchestrator;
  }

  function stopActor(actorId: string): boolean {
    const existing = liveActors.get(actorId);
    if (!existing) return false;
    existing.actor.stop();
    return true;
  }

  function stopAll(): number {
    const handles = Array.from(liveActors.values());
    for (const h of handles) {
      h.actor.stop();
    }
    liveActors.clear();
    mainOrchestrator = null;
    if (handles.length > 0) {
      turboLog(
        { file: FILE, fn: "stopAll", label: "bot-machines:stopped-all" },
        "stoppedCount",
        handles.length,
        "bot-machines:stopped-all",
        hub,
      );
    }
    return handles.length;
  }

  return {
    hub,
    registry,
    spawnRouter: (actorId, opts) => spawnManaged("router", actorId, routerMachine, opts),
    spawnRunTurn: (actorId, opts) => spawnManaged("runTurn", actorId, runTurnMachine, opts),
    spawnQueueOrchestrator: (actorId = "queue-orchestrator:main", opts) => {
      const actor = spawnManaged("queueOrchestrator", actorId, queueOrchestratorMachine, opts);
      if (actorId === "queue-orchestrator:main") {
        mainOrchestrator = actor;
      }
      return actor;
    },
    spawnAskApproval: (actorId, opts) =>
      spawnManaged("askApproval", actorId, askApprovalMachine, opts),
    spawnCardLifecycle: (actorId, opts) =>
      spawnManaged("cardLifecycle", actorId, cardLifecycleMachine, opts),
    spawnMirrorPane: (actorId, opts) =>
      spawnManaged("mirrorPane", actorId, mirrorPaneMachine, opts),
    spawnOutboundDelivery: (actorId, opts) =>
      spawnManaged("outboundDelivery", actorId, outboundDeliveryMachine, opts),
    ensureQueueOrchestrator,
    getActor: (actorId) => liveActors.get(actorId)?.actor,
    activeActorCount: () => liveActors.size,
    stopActor,
    stopAll,
    getStatecharts: () => registry.snapshot(),
    subscribeState: (listener) => registry.onSnapshotChange(listener),
    onTransition: (listener) => {
      transitionListeners.add(listener);
      return () => {
        transitionListeners.delete(listener);
      };
    },
  };
}

/** Default shared bot machines runtime singleton wired to `turboHub`. */
export const botMachines: BotMachinesRuntime = createBotMachinesRuntime();
/** Returns the shared bot `MachineRegistry` (exposes `snapshot()` + `onSnapshotChange()`). */
export function getBotRegistry(): MachineRegistry {
  return botMachines.registry;
}

export function getBotStatecharts(): StatechartsPayload {
  return botMachines.getStatecharts();
}

export function subscribeBotState(
  listener: (payload: StatechartsPayload) => void,
): () => void {
  return botMachines.subscribeState(listener);
}
