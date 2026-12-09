/**
 * Leaf type definitions for fast-routing configuration and route decisions.
 *
 * Extracted from `src/fastroute.ts` so `src/config.ts` can reference `FastRouterSettings`
 * without creating a circular dependency through `ask.ts` / `outbound.ts` / `core/turbo-log.ts`.
 */

export type Tier = "light" | "medium" | "heavy";

/** The owner's routing object (plan step 1) plus how it was made. */
export interface RouteDecision {
  tier: Tier;
  model: "haiku" | "sonnet" | "opus";
  reasoning: "none" | "low" | "high";
  tools: boolean;
  delivery: "stream" | "final_only";
  wait_for_complete_input: boolean;
  /** jev = router answer; rule = decided without the router; fallback = router failed, slow or unsure. */
  by: "jev" | "rule" | "fallback";
  confidence: number;
  ms: number;
  detail?: string;
}

export interface FastRouterSettings {
  /** Router deadline; slower = today's path (task rule: > 2 s). */
  timeoutMs: number;
  /** Lowest router confidence that may pick the light path. */
  minConfidence: number;
  /** Longer messages go to today's path without a router call. */
  maxChars: number;
  /** omp --model for light replies (cheapest Claude model on the subscription). */
  lightModel: string;
  /** Hard stop for one light run. */
  lightTimeoutMs: number;
  /** Discord edit throttle while streaming. */
  editEveryMs: number;
  /** Owner plan step 3 (wait_for_complete_input): hold a run the router reads as unfinished. */
  settle: boolean;
  /** wait_for_complete_input: start after this long without a new message from the owner in the same place ... */
  settleQuietMs: number;
  /** ... but never later than this after the first part. */
  settleMaxMs: number;
  /** The same quiet time for live voice-call turns (the call splits speech at ~1 s pauses; 15 s would be dead air). */
  settleCallQuietMs: number;
  /** Voice front: wait this long for its own acknowledgement before saying DEFAULT_ACK. */
  ackWaitMs: number;
  /** Card jev-voice-warm-front: light replies run in resident `omp --mode rpc` processes (src/warmlight.ts). */
  warm: boolean;
  /** Card jev-voice-warm-front: a call's voice front speaks its first sentence before the router answers (veto). */
  speakEarly: boolean;
  /** Card trading-alerts-high-thinking: channel IDs where fast-chat (Haiku) is disabled. */
  disabledChannelIds: string[];
}

export interface EligibilityInput {
  text: string;
  attachments: number;
  /** A channel /models pick, a pinned-model channel or a stack model: the owner chose that model; never replace it. */
  chosenModel: boolean;
  /** /mode settings (plan, effort, advisor ...) or a /resume pin on this session. */
  pinned: boolean;
  /** A reply to another message, a Discord message link or a `⚓ item:` token: it may answer a card or menu. */
  refs: boolean;
  /** Restored after a restart, auto-continue, menu answers: today's path. */
  automatic: boolean;
  /** Card trading-alerts-high-thinking: channel config disables fast-chat here. */
  fastChatDisabled?: boolean;
}

export type PromptEffort = "max" | "xhigh" | "high" | "low";

export interface ContextLine {
  who: string;
  text: string;
  /** A light reply (the fast path's own message). */
  light?: boolean;
}
