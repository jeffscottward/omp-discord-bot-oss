/**
 * Canonical status-message chrome finalizer for `Working…`, late-landing `Working…`,
 * `checkMsgs`, and `Queued ❌ Cancel` notices.
 *
 * Fixes `fm-guard` collateral damage across all 4 FIRSTMATE status-message cleanup
 * paths while strictly honoring the owner's 2026-11-22 FIRSTMATE no-delete rule:
 *   - In FIRSTMATE: ALWAYS edits in place with `components: []` (stripping live
 *     `❌ Stop` / `❌ Cancel` buttons without ever calling `.delete()`).
 *   - Outside FIRSTMATE: deletes cleanly, falling back to in-place edit (`components: []`)
 *     if `.delete()` fails.
 *   - All Discord mutations run through `safeStepEffect` + `turboLog`/`turboWarn` so
 *     failures are never silently swallowed.
 */
import { runBotEffect, safeStepEffect } from "../core/effect-runtime.ts";
import { redactString } from "../core/redact.ts";
import { turboHub, turboLog, turboWarn, type TurboLogHub } from "../core/turbo-log.ts";

const FILE = "src/runtime/working-chrome.ts";
const MAX_DISCORD_CONTENT_LEN = 1950;

export type ChromeOutcome =
  | "done"
  | "stopped"
  | "failed"
  | "timed_out"
  | "idle_timed_out"
  | "cancelled"
  | "replaced";

export type ChromeKind = "working" | "queued" | "check";

export type ChromeFinalizeResult = "edited" | "deleted" | "noop" | "failed";

export interface StatusChromeMessage {
  id?: string;
  channelId?: string;
  content?: string;
  edit(p: { content?: string; components: [] }): Promise<unknown>;
  delete(): Promise<unknown>;
}

export interface FinalizeStatusChromeOptions {
  channelId: string;
  firstmateChannelId: string;
  outcome: ChromeOutcome;
  summary?: string;
  kind: ChromeKind;
  jobId?: string | number;
  hub?: TurboLogHub;
}

const OUTCOME_LINE: Record<ChromeKind, Record<ChromeOutcome, string>> = {
  working: {
    done: "-# ✅ Finished",
    stopped: "-# 🛑 Stopped",
    failed: "-# ❌ Failed",
    timed_out: "-# ⏱️ Timed out",
    idle_timed_out: "-# 💤 Idle timed out",
    cancelled: "-# 🛑 Cancelled",
    replaced: "-# 🔁 Replaced by newer run",
  },
  queued: {
    done: "-# ✅ Queued job finished",
    stopped: "-# 🛑 Queued job stopped",
    failed: "-# ❌ Queued job failed",
    timed_out: "-# ⏱️ Queued job timed out",
    idle_timed_out: "-# 💤 Queued job idle timed out",
    cancelled: "-# 🛑 Cancelled before start",
    replaced: "-# 🔁 Superseded by newer status note",
  },
  check: {
    done: "-# 🩺 Check archived (job finished)",
    stopped: "-# 🩺 Check archived (job stopped)",
    failed: "-# 🩺 Check archived (job failed)",
    timed_out: "-# 🩺 Check archived (job timed out)",
    idle_timed_out: "-# 🩺 Check archived (job idle timed out)",
    cancelled: "-# 🩺 Check archived (job cancelled)",
    replaced: "-# 🩺 Check superseded",
  },
};

/**
 * Formats the terminal status line written when editing a status message in place
 * (in FIRSTMATE or on non-FIRSTMATE delete fallback). Applies secret/PII redaction
 * and enforces Discord's message length cap.
 */
export function formatTerminalChromeLine(opts: {
  kind: ChromeKind;
  outcome: ChromeOutcome;
  summary?: string;
}): string {
  const base = OUTCOME_LINE[opts.kind][opts.outcome];
  const rawSummary = opts.summary?.trim();
  if (!rawSummary) return base;
  const safeSummary = redactString(rawSummary).replace(/\s+/g, " ").trim();
  if (!safeSummary) return base;
  const combined = `${base} — ${safeSummary}`;
  return combined.length > MAX_DISCORD_CONTENT_LEN
    ? `${combined.slice(0, MAX_DISCORD_CONTENT_LEN - 1)}…`
    : combined;
}

/**
 * Finalizes a live status chrome message (`working`, `queued`, or `check`).
 *
 * - In FIRSTMATE (`channelId === firstmateChannelId` or `msg.channelId === firstmateChannelId`
 *   when `firstmateChannelId` is non-empty): edits in place with `{ content, components: [] }`
 *   and NEVER calls `msg.delete()`.
 * - Outside FIRSTMATE: calls `msg.delete()`, falling back to `msg.edit({ content, components: [] })`
 *   if deletion fails.
 */
export async function finalizeStatusChrome(
  msg: StatusChromeMessage | null | undefined,
  opts: FinalizeStatusChromeOptions,
): Promise<ChromeFinalizeResult> {
  const hub = opts.hub ?? turboHub;
  const fm = opts.firstmateChannelId.trim();
  const effectiveChannelId = opts.channelId || msg?.channelId || "";
  const jobId = opts.jobId !== undefined ? String(opts.jobId) : undefined;
  const baseMeta = {
    file: FILE,
    fn: "finalizeStatusChrome",
    channelId: effectiveChannelId || undefined,
    jobId,
  };

  if (!msg) {
    turboLog(
      { ...baseMeta, label: "working-chrome:noop" },
      "chromeResult",
      { action: "noop", kind: opts.kind, outcome: opts.outcome, reason: "no-message" },
      "working-chrome:noop",
      hub,
    );
    return "noop";
  }

  const isFirstmate =
    fm.length > 0 && (opts.channelId === fm || msg.channelId === fm);
  const terminalLine = formatTerminalChromeLine({
    kind: opts.kind,
    outcome: opts.outcome,
    summary: opts.summary,
  });

  if (isFirstmate) {
    const edited = await runBotEffect(
      safeStepEffect(
        { ...baseMeta, label: `working-chrome:firstmate-edit:${opts.kind}` },
        `working-chrome:firstmate-edit:${opts.kind}:${opts.outcome}`,
        async () => {
          await msg.edit({ content: terminalLine, components: [] });
          return true as const;
        },
        { hub, level: "ERROR" },
      ),
      hub,
    );

    if (edited === true) {
      turboLog(
        { ...baseMeta, label: "working-chrome:edited-firstmate" },
        "chromeResult",
        {
          action: "edited",
          firstmateProtected: true,
          kind: opts.kind,
          outcome: opts.outcome,
          messageId: msg.id,
        },
        "working-chrome:edited-firstmate",
        hub,
      );
      return "edited";
    }

    turboWarn(
      { ...baseMeta, label: "working-chrome:failed-firstmate" },
      "chromeResult",
      {
        action: "failed",
        firstmateProtected: true,
        kind: opts.kind,
        outcome: opts.outcome,
        messageId: msg.id,
      },
      "working-chrome:failed-firstmate",
      hub,
    );
    return "failed";
  }

  // Non-FIRSTMATE channel: delete first, fall back to in-place edit stripping buttons.
  const deleted = await runBotEffect(
    safeStepEffect(
      { ...baseMeta, label: `working-chrome:delete:${opts.kind}` },
      `working-chrome:delete:${opts.kind}:${opts.outcome}`,
      async () => {
        await msg.delete();
        return true as const;
      },
      { hub, level: "WARN" },
    ),
    hub,
  );

  if (deleted === true) {
    turboLog(
      { ...baseMeta, label: "working-chrome:deleted" },
      "chromeResult",
      {
        action: "deleted",
        firstmateProtected: false,
        kind: opts.kind,
        outcome: opts.outcome,
        messageId: msg.id,
      },
      "working-chrome:deleted",
      hub,
    );
    return "deleted";
  }

  const fallbackEdited = await runBotEffect(
    safeStepEffect(
      { ...baseMeta, label: `working-chrome:delete-fallback-edit:${opts.kind}` },
      `working-chrome:delete-fallback-edit:${opts.kind}:${opts.outcome}`,
      async () => {
        await msg.edit({ content: terminalLine, components: [] });
        return true as const;
      },
      { hub, level: "ERROR" },
    ),
    hub,
  );

  if (fallbackEdited === true) {
    turboLog(
      { ...baseMeta, label: "working-chrome:delete-fallback-edited" },
      "chromeResult",
      {
        action: "edited",
        fallbackFromDelete: true,
        firstmateProtected: false,
        kind: opts.kind,
        outcome: opts.outcome,
        messageId: msg.id,
      },
      "working-chrome:delete-fallback-edited",
      hub,
    );
    return "edited";
  }

  turboWarn(
    { ...baseMeta, label: "working-chrome:failed" },
    "chromeResult",
    {
      action: "failed",
      fallbackFromDelete: true,
      firstmateProtected: false,
      kind: opts.kind,
      outcome: opts.outcome,
      messageId: msg.id,
    },
    "working-chrome:failed",
    hub,
  );
  return "failed";
}

/**
 * Convenience helper to finalize a list of status messages (such as `checkMsgs` for a job).
 */
export async function finalizeStatusChromeBatch(
  msgs: readonly (StatusChromeMessage | null | undefined)[],
  opts: FinalizeStatusChromeOptions,
): Promise<ChromeFinalizeResult[]> {
  const results: ChromeFinalizeResult[] = [];
  for (const m of msgs) {
    results.push(await finalizeStatusChrome(m, opts));
  }
  return results;
}
