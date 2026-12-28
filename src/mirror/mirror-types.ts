/**
 * Leaf type definitions for Herdr ↔ Discord mirroring and stall detection.
 *
 * Extracted from `src/mirror.ts` and `src/stall.ts` so neither imports the other (0 cycles).
 */
import type { TurboLogHub } from "../core/turbo-log.ts";
import type { AskInfo, PaneWait } from "../jobs/quickreply.ts";

export type WatchState = {
  /** Tool calls with no result yet, by call id. */
  open: Record<string, { tool: string; intent: string; ts: number }>;
  /** Last time the session file grew, and its size then. */
  lastGrowth: number;
  size?: number;
  /** The stall line was posted for this call; `growth` = lastGrowth then, `since` = the call's start. */
  stall?: { callId: string; growth: number; since: number };
  /** The last turn stopped on a transient error and nothing happened since. `until` (card autocontinue-fable-429):
   * a rate limit; continue at that time, without using a continue attempt. Saved, so a bot restart keeps it. */
  error?: { message: string; ts: number; done?: boolean; until?: number };
  /** Times of automatic continues (kept for CONTINUE_WINDOW_MS). */
  continues?: number[];
};

export type WatchAction =
  | { kind: "stall"; tool: string; intent: string; since: number }
  | { kind: "resumed"; since: number }
  | { kind: "continue"; message: string; attempt: number }
  | { kind: "limit"; message: string };


export interface PaneQueueChannelSync {
  setChannelId(paneId: string, newChannelId: string): boolean;
}

export interface MirrorOptions {
  jobQueue?: PaneQueueChannelSync;
  onPromote?: (paneId: string, oldChannelId: string, newChannelId: string) => void;
  hub?: TurboLogHub;
}

/** Internal machine keys: "rig" is always this machine; "mac" is the optional peer from config.mirror.peers[0]. */
export type Machine = "rig" | "mac";

export type ServerSweepResult = { ids: string[]; names: string[] };

export type WatchHandler = (e: MirrorEntry, a: WatchAction) => Promise<void>;
/** Orca #2: post a wait card (returns its message id) or close one with a note. */
export type WaitHandler = (e: MirrorEntry, w: PaneWait, action: { open: true } | { close: string }) => Promise<string | undefined>;

export type MirrorEntry = {
  machine: Machine;
  paneId: string;
  tabId?: string;
  workspace: string;
  tab: string;
  name: string;
  channelId: string;
  archived: boolean;
  cwd?: string;
  sessionFile?: string | null;
  /** Byte offset already mirrored in sessionFile. */
  offset?: number;
  /** Live progress of the pane's current turn (owner 2026-10-15). */
  progress?: Progress;
  /** Last thinking level seen in this session (kept while no turn is open, so the next status shows it). */
  thinking?: string;
  /** Plan P5: open tool calls, stall line and automatic-continue state (src/stall.ts). */
  watch?: WatchState;
  /** Orca #2 (owner 2026-10-19): the pane waits for the owner; its card has quick-reply buttons. */
  wait?: PaneWait;
  /** Owner 2026-10-30: the entry maps a public thread in the 🧵 jobs channel (channel creates were blocked). */
  threadOnly?: boolean;
  /** Card desktop-medic: the thread is the pane's permanent place (config mirror.tabThreads); it never moves to a channel. */
  tabThread?: boolean;
  /** Card boat-auto-readiness: true while this pane wraps a live mc-boat-worker sandbox. */
  boat?: boolean;
  /** Card boat-auto-readiness: `--model` passed to mc-boat-worker (for channel maker mark). */
  boatModel?: string;
  /** Card job-channel-live-status-and-stack-subqueue: live Boat sandbox id from /hook telemetry. */
  sandboxId?: string;
  /** Card dead-channel-e2big-error-guard: dedup key of the last posted turn-crash error notice (persisted across restarts). */
  lastErrorKey?: string;
};

/** One tool step of a running turn, for the live status message. */
export type ProgressStep = { ts: number; label: string };
/**
 * Owner decision 2026-10-15: each mirrored channel gets ONE silent status message per pane turn,
 * edited in place with the latest steps (tool name + the agent's short intent). Read-only.
 */
export type Progress = {
  msgId?: string;
  startTs: number;
  lastTs: number;
  count: number;
  steps: ProgressStep[];
  /** Owner 2026-10-15: what the turn was asked to do, so the channel reads like a conversation. */
  task?: string;
  state: "working" | "done" | "stopped";
  reason?: string;
  /** Owner 2026-10-15: commits, pushes and opened PRs of this turn; kept after the turn ends. */
  git?: ProgressStep[];
  /** Owner 2026-10-19: "provider/model" of the pane's session (same lines as the bridge's Working message). */
  model?: string;
  /** Owner 2026-10-31 (card reply-thinking-level): effective thinking level, "low (auto)" for a router pick. */
  thinking?: string;
  /** Owner 2026-10-19: latest tool call, shown as the last line; `done` once its result arrived. */
  lastTool?: { ts: number; tool: string; intent: string; callId?: string; done: boolean };
  /** Owner 2026-10-31 (card job-subagents-line): subagents the pane's session started this turn. */
  subagents?: ProgressSub[];
  /** Persisted flag: true once a working card was rendered on Discord (survives restart/move for 0-tool replies). */
  workingShown?: boolean;
};
export type ProgressSub = { name: string; model?: string; done: boolean; lastTool?: string; running?: boolean; calls: number; lastWrite: number };
/** At most this many subagent lines (running ones first), as in the bridge's Working message. */

export type SessionEvent =
  | { kind: "turn"; ts: number; text?: string }
  | { kind: "note"; ts: number; text: string }
  /** `ask`/`entryId` (Orca #2): the parsed ask question and the session entry id, OMP's record of the wait. */
  | { kind: "step"; ts: number; label: string; callId?: string; tool?: string; intent?: string; ask?: AskInfo; entryId?: string }
  /** A tool result (plan P5: closes the open call `callId`). */
  | { kind: "result"; ts: number; callId: string }
  | { kind: "reply"; ts: number; text: string; entryId?: string }
  /** `error`: the provider's error message when reason is "error" (plan P5 auto-continue); `entryId` dedups crash posts. */
  | { kind: "stopped"; ts: number; reason: string; error?: string; entryId?: string }
  | { kind: "git"; ts: number; label: string }
  /** Owner 2026-10-19: the model the session uses (model_change entry or an assistant message). */
  | { kind: "model"; ts: number; model: string }
  /** Owner 2026-10-31: the thinking level from the last thinking_level_change entry. */
  | { kind: "thinking"; ts: number; level: string };

/** What Herdr and `ps` said about the rig at time `at` (JobPlaces parses it). */
export type RigHerdr = { at: number; panes: string; tabs: string; ps: string };
export type LivePane = { machine: Machine; paneId: string; tabId: string; workspace: string; tab: string; name: string; short?: string; cwd: string; sessionFile: string | null; boat?: boolean; boatModel?: string };


export type StatusPoster = (channelId: string, text: string, msgId?: string) => Promise<string | undefined>;


export type Decision =
  | { mode: "pane"; entry: MirrorEntry; sessionFile: string; cwd: string; key: string }
  | { mode: "side"; entry: MirrorEntry; key: string; cwd: string; reason: string; context: string }
  | { mode: "busy"; entry: MirrorEntry; cwd: string; reason: string };

/**
 * Card discord-side-run-duplicates-job-pane (2026-11-01): a live omp in the job pane already works in its repo
 * folder. A second `omp -p` there (side session or thread) writes the same files. Busy = rig pane, live omp,
 * cwd is a project folder (not the ~/Github root), and the channel is not Chief (its side session is by design).
 */
