/**
 * Canonical host/machine emoji registry and working-status machine line formatter.
 * Zero-cycle leaf module shared by masterqueue, runningcollapse, heartbeat, mirror, localomp, and main.
 */
import { redactString } from "../security/redact.ts";

/** Card mq-running-where (owner 2026-11-22): canonical known execution hosts and their emojis. */
export type JobHost = "rig" | "boat" | "mac" | "vps";

export const HOST_EMOJI: Record<JobHost, string> = {
  rig: "🖥️",
  boat: "⛵",
  mac: "💻",
  vps: "☁️",
};

export type MachineKind = JobHost | "custom" | "unknown";

export interface MachineDisplay {
  kind: MachineKind;
  emoji: string;
  name: string;
}

const UNKNOWN_MACHINE: MachineDisplay = { kind: "unknown", emoji: "❓", name: "unknown" };
const MAX_CUSTOM_LEN = 40;
const CONTROL_AND_BIDI_RE = /[\x00-\x1f\x7f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g;
const MARKDOWN_AND_MENTION_RE = /[`*~|<>@[\]()]/g;
const ONLY_REDACTED_RE = /^(?:\[REDACTED(?:-[A-Z0-9]+)*\]\s*)+$/;
const ONLY_REDACTED_POST_RE = /^REDACTED(?:-[A-Z0-9]+)*(?:\s+REDACTED(?:-[A-Z0-9]+)*)*$/;

/**
 * Normalize a host/machine label into a canonical kind, emoji, and safe display name.
 * Evaluates Boat before Mac so labels such as `boat-mac` resolve to Boat (`⛵ boat`).
 */
export function resolveMachine(raw?: string): MachineDisplay {
  if (raw === undefined) return UNKNOWN_MACHINE;
  const redacted = redactString(raw).replace(CONTROL_AND_BIDI_RE, " ").trim();
  if (!redacted || ONLY_REDACTED_RE.test(redacted)) return UNKNOWN_MACHINE;

  const stripped = redacted
    .replace(/_/g, " ")
    .replace(MARKDOWN_AND_MENTION_RE, "");
  // Second redaction pass catches secrets that were split by stripped markdown characters.
  const cleaned = redactString(stripped)
    .replace(MARKDOWN_AND_MENTION_RE, "")
    .replace(/\s+/g, " ")
    .trim();

  if (!cleaned || cleaned.toLowerCase() === "unknown" || ONLY_REDACTED_POST_RE.test(cleaned)) return UNKNOWN_MACHINE;
  if (/^(?:(?:fm|mc)-)?boat(?:[-_.:/\s]|$)/i.test(cleaned)) {
    return { kind: "boat", emoji: HOST_EMOJI.boat, name: "boat" };
  }
  if (/^(?:omarchy-)?rig(?:[-_.:/\s]|$)/i.test(cleaned)) {
    return { kind: "rig", emoji: HOST_EMOJI.rig, name: "rig" };
  }
  if (/^(?:omarchy-)?mac(?:[-_.:/\s]|$)|^macbook(?:[-_.:/\s]|$)/i.test(cleaned)) {
    return { kind: "mac", emoji: HOST_EMOJI.mac, name: "Mac" };
  }
  if (/^(?:remote-?vps|vps)(?:[-_.:/\s]|$)/i.test(cleaned)) {
    return { kind: "vps", emoji: HOST_EMOJI.vps, name: "RemoteVPS" };
  }

  const custom = cleaned.slice(0, MAX_CUSTOM_LEN).trim();
  if (!custom || custom.toLowerCase() === "unknown") return UNKNOWN_MACHINE;
  return { kind: "custom", emoji: "🖥️", name: custom };
}

/** Format the dedicated working-status machine line (e.g. `🖥️ Machine: rig`). */
export function formatMachineLine(raw?: string): string {
  const m = resolveMachine(raw);
  return `${m.emoji} Machine: ${m.name}`;
}
