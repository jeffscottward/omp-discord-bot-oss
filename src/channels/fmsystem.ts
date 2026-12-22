/**
 * FIRSTMATE system notes (owner 2026-11-15, card fm-history-sweep-2): bot posts that only point elsewhere or report a
 * finished step. FIRSTMATE keeps only the Master queue, open menus and alerts, so these are copied to the 📁 archive
 * thread and then deleted: by the live cleaner (kind "system-note", due after fmClean.quickAnswerMs) and by the
 * one-time history sweep (archive mode), even when an earlier owner message stays.
 */
const NOTES: [name: string, re: RegExp][] = [
  ["route-note", /^🧭 → stack: /u],
  ["overseer", /^🧭 Overseer: /u],
  ["notice", /^🔁 Notice in /u],
  ["answer-note", /^📨 Answer from /u], // card fm-asks-never-in-firstmate: the line an answer turn from the questions channel runs on
  ["not-on-needs-you", /^🧹 (?:Not on|Missing from) Needs you: /u],
  ["idle-cleanup", /^🧹 Idle channel cleanup: /u],
  ["already-answered", /^↩️ Already answered: /u],
  ["job-pick", /^→ \S+ [\w.-]+ · existing job /u],
  ["job-menu", /^\S+ [\w.-]+(?: \(routed by [^\n]*\))?: is this a follow-up to /u],
  ["question-part", /^❓ \*\*Question \d+ of \d+\*\*/u],
  // Owner 2026-11-15 (msg 1450000000838860800): status posts do not stay in FIRSTMATE either.
  ["bot-restart", /^━+\n🤖 \*\*Bot restart\*\*/u],
  ["ai-usage", /^📊 \*\*AI usage\*\*/u],
  ["reminder-set", /^⏰ \*\*Reminder set\*\*(?![\s\S]*⚠️)/u], // a reminder warning stays
  ["check", /^🩺 \*\*Check\*\*/u],
];

/** Button custom_id prefixes that ask nothing (read aloud, links, log/check views, closed-menu helpers).
 *  A message whose buttons are all inert is not a menu. "ask" counts only when its set is closed (caller checks). */
const INERT = new Set(["speak", "sb", "diag", "askdel", "askagain"]);
export function inertButtons(customIds: (string | undefined)[], closedAsk = false, dead?: (customId: string) => boolean): boolean {
  return customIds.every((id) => {
    if (id === undefined) return true; // link button
    const k = id.split(":")[0]!;
    return INERT.has(k) || (closedAsk && k === "ask") || (dead?.(id) ?? false);
  });
}

/** Button custom_ids of raw API or discord.js component rows (undefined = link button, "?" = unknown). */
export function buttonIds(rows: unknown[] | undefined): (string | undefined)[] {
  const out: (string | undefined)[] = [];
  for (const r of rows ?? []) {
    const kids = r && typeof r === "object" && "components" in r && Array.isArray(r.components) ? r.components : [r];
    for (const b of kids) {
      if (!b || typeof b !== "object") continue;
      const id = "custom_id" in b ? b.custom_id : "customId" in b ? b.customId : undefined;
      // A link button has a url; anything else unknown counts as live ("?").
      out.push(typeof id === "string" ? id : "url" in b ? undefined : "?");
    }
  }
  return out;
}

/** The system-note kind of a bot post, or null (answers, boards, alerts, menus and owner words are never notes). */
export function systemNoteKind(text: string): string | null {
  const t = text.trimStart();
  for (const [name, re] of NOTES) if (re.test(t)) return name;
  return null;
}
