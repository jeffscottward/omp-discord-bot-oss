/**
 * Card chief-rename-phases-1-2 (owner 2026-12-26): FIRSTMATE is called "Chief" where the owner sees it. Internal names
 * (stack key, folders, units, env names, the fm command) stay "firstmate", so each lookup by name accepts both.
 */

/** Display name in bot text, buttons and push titles. */
export const CHIEF = "Chief";

/** Exact label or slug: "Chief", "FIRSTMATE". Never part of a longer name ("chief-rename", "Chief risk officer"). */
export function isChiefName(label: string | null | undefined): boolean {
  const s = (label ?? "").trim().toLowerCase();
  return s === "firstmate" || s === "chief";
}

/** A name of the main channel as a program or an agent types it: with "#", an emoji prefix or the old machine prefix. */
export function isMainChannelName(ref: string): boolean {
  return isChiefName(ref.trim().replace(/^[^\p{L}\p{N}]+/u, "").toLowerCase().replace(/^rig-github-/, ""));
}

/** Stack key for a stack name an agent types: "chief" is the key "firstmate"; every other name stays. */
export function stackKey(name: string): string {
  return name === "chief" ? "firstmate" : name;
}

/** Shown name of a stack key. */
export function stackLabel(name: string): string {
  return name === "firstmate" ? "chief" : name;
}
