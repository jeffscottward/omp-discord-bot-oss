/**
 * The main channel and stack are called "chief" (card chief-internal-rename, owner 2026-12-27). Until then the name was
 * "firstmate": old cards, messages, tabs and links still hold it, so each lookup by name accepts both.
 */

/** Display name in bot text, buttons and push titles. */
export const CHIEF = "Chief";

/** Exact label or slug: "Chief", "FIRSTMATE". Never part of a longer name ("chief-rename", "Chief risk officer"). */ // old-name-ok: old tabs
export function isChiefName(label: string | null | undefined): boolean {
  return ["firstmate", "chief"].includes((label ?? "").trim().toLowerCase());
}

/** A name of the main channel as a program or an agent types it: with "#", an emoji prefix or the old machine prefix. */
export function isMainChannelName(ref: string): boolean {
  return isChiefName(ref.trim().replace(/^[^\p{L}\p{N}]+/u, "").toLowerCase().replace(/^rig-github-/, ""));
}

/** Stack key of a stored or typed stack name; every other name stays. */
export function stackKey(name: string): string {
  return name === "firstmate" ? "chief" : name; // old-name-ok: stack key of cards from before the rename
}

/** Names a Discord category or thread of this stack can have. */
export function stackNames(name: string): string[] {
  return name === "chief" ? ["firstmate", "chief"] : [name];
}
