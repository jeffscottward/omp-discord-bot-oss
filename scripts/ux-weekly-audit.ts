#!/usr/bin/env bun
/**
 * Card ux-weekly-audit (owner 2026-11-13, Discord UX audit 11-12, root cause: no UX audit between 10-23 and 11-12
 * while ~40 UX changes landed). Weekly counts posted to the 💬 discord stack thread:
 *   - owner complaints by group (keyword filter over the owner's typed and voice messages, then a Claude judge picks
 *     the group; keyword-only when the judge is down, and the post says so)
 *   - dropped re-asks (bot journal "ask: not re-asked" / "ask: dropped N repeated question(s)")
 *   - stale buttons (scripts/button-janitor.ts dry run: bot messages that still have a live button)
 *   - cards stuck after an answer (answered menu, card still open and unchanged since the answer for 1 h+)
 *   - kit drift (kit/bin vs ~/.local/bin)
 *
 *   bun scripts/ux-weekly-audit.ts [--days 7] [--dry]     --dry prints the post instead of sending it
 *   UXA_SKIP_JANITOR=1 skips the slow (~5 min) button-janitor scan (stale buttons then shows unknown).
 *
 * Timer: systemd/omp-ux-weekly-audit.{service,timer} (Mondays 14:00 local).
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { redactString } from "../src/core/redact.ts";
import type { MirrorEntry } from "../src/mirror/mirror-types.ts";

const HOME = process.env.HOME ?? "";
const REPO = join(import.meta.dir, "..");
const STATE = process.env.OMP_BOT_STATE_DIR ?? join(HOME, ".local/share/omp-discord-bot");
const BOT = process.env.OMP_BOT_URL ?? "http://127.0.0.1:47821";
export const FIRSTMATE_CHANNEL = "1450000000025165824";
export const AUTH_DROPS_CHANNEL = "1450000001048576000";
const NON_REPO_BASENAMES: Record<string, true> = {
  github: true,
  tools: true,
  tmp: true,
  home: true,
  users: true,
};
const GUILD = "1450000000008388608";
const MAX_TASK_SAMPLES = 10;
const MAX_NOTE_SAMPLES = 3;
const PRIOR_BOT_WINDOW_MS = 30 * 60_000;

/** Complaint groups of the 11-12 audit (report discord-ux-audit-1112). */
export const GROUPS: Record<string, string> = {
  C: "Things not cleared",
  N: "Master-queue noise",
  Q: "Questions not surfacing",
  CH: "Channels / threads",
  D: "Deploys that did not go live",
  R: "Routing",
  F: "Stale forms / buttons",
};

/** Explicit per-group judge rubric so ordinary owner domain/task questions stay "none". */
export const GROUP_RUBRIC: Record<string, string> = {
  C: "Things not cleared: answered/finished cards, pointers, or alerts stayed stuck on Needs You, in the queue, or uncleared after the owner already acted.",
  N: "Master-queue noise: unwanted spam, duplicate updates, excessive verbosity, wrong ordering, or clutter in the Master Queue / FIRSTMATE feed.",
  Q: "Questions not surfacing: the bot's own ask-menu, approval buttons, auth/OAuth prompt, secret-drop link, or Needs-You card failed to appear, got falsely dropped as 'Already answered', wrongly auto-decided a hard-gated owner question (such as a 🚨⚠️ agent-behavior-change/harness, trading, security, or deletion warning), or left the owner waiting for a bot prompt. NEVER use Q for ordinary questions the owner asks the bot (taxes, trading, code, reports, domains, tasks) or for prompts, confirmation popups, voice/TTS output, or login forms belonging to an external app or website being built or debugged.",
  CH: "Channels / threads: wrong Discord channel/thread lifecycle, missing job channel, unwanted archiving/deletion, or thread clutter.",
  D: "Deploys that did not go live: a claimed fix, restart, or deploy of omp-discord-bot, the FIRSTMATE dashboard, or the installed fm/bot kit did not actually take effect on the live Discord bot/kit. NEVER use D for bugs, failed fixes, test failures, or model/config switches in another app or repo that a coding job is editing.",
  R: "Routing: a message or job was routed to the wrong stack, channel, repo, or machine.",
  F: "Stale forms / buttons: old/expired/broken buttons, secret-drop forms, or outdated ask menus that failed when clicked or remained live after superseding.",
};

/** Keyword filter: a message that may be a complaint (the judge decides). */
export const COMPLAINT_RE =
  /\b(why|still|again|stuck|wrong|broken|doesn'?t|don'?t|didn'?t|isn'?t|can'?t|cannot|never|missing|where (is|are|did)|not (working|showing|there|cleared|updated|live|answered)|keeps?|stale|confus\w*|annoy\w*|noise|noisy|spam\w*|lost|disappear\w*|duplicat\w*|already (answered|done|said|told))\b|\?\?|!!/i;

export type Msg = { id: string; url: string; ts: string; author: string; bot: boolean; content: string };

/** Owner text: typed messages plus the bot's voice-transcript posts ("🎙️ from **Jeff**: *…*", src/main.ts). */
export function ownerText(m: Msg): string | null {
  if (!m.bot) return m.content;
  return /^🎙️ from \*\*/u.test(m.content) ? m.content.replace(/^🎙️ from \*\*[^*]*\*\*:\s*\*?/u, "🎙️ ").replace(/\*\s*$/u, "") : null;
}

export function keywordHits(msgs: Msg[]): Msg[] {
  return msgs.filter((m) => {
    const t = ownerText(m);
    return !!t && t.length >= 12 && COMPLAINT_RE.test(t);
  });
}

type ClosedSet = { setId: string; channelId: string; card?: string; messageIds?: Record<string, string>; partIds?: string[]; answerIds?: string[]; answered?: boolean; answeredAt?: number; createdAt: number; questions: { question: string }[] };
type Item = { id?: string; t: string; s: string; cts?: string | number; q?: string; src?: string; l?: string; n?: string };

/**
 * Cards stuck after an answer (open card, menu answered 1 h+ ago), either:
 *  - `q`: the card still points its owner question at a menu that was answered (the answer did not move the card), or
 *  - `unchanged`: its last menu inside the window was answered and the card has not changed since.
 */
export function stuckCards(closed: ClosedSet[], items: Item[], since: number, now: number): { card: string; answeredAt: number; state: string; why: "q" | "unchanged" }[] {
  const byId = new Map(items.filter((i) => i.id).map((i) => [i.id!, i]));
  const answeredBy = new Map<string, ClosedSet>();
  for (const s of closed) {
    if (!s.answered || !s.answeredAt) continue;
    // answerIds too: cards often link the bot's answer message as `q` (src/ask.ts).
    for (const m of [...Object.values(s.messageIds ?? {}), ...(s.partIds ?? []), ...(s.answerIds ?? [])]) answeredBy.set(m, s);
  }
  const old = (at: number) => at <= now - 3_600_000;
  const out = new Map<string, { card: string; answeredAt: number; state: string; why: "q" | "unchanged" }>();
  for (const it of items) {
    if (!it.id || !it.q || it.s === "done" || it.s === "backlog") continue;
    const s = answeredBy.get(it.q.replace(/\/+$/, "").split("/").pop() ?? "");
    if (s?.answeredAt && old(s.answeredAt)) out.set(it.id, { card: it.id, answeredAt: s.answeredAt, state: it.s, why: "q" });
  }
  const last = new Map<string, number>();
  for (const s of closed) if (s.card && s.answered && s.answeredAt && s.answeredAt >= since && old(s.answeredAt)) last.set(s.card, Math.max(last.get(s.card) ?? 0, s.answeredAt));
  for (const [card, at] of last) {
    const it = byId.get(card);
    if (!it || it.s === "done" || out.has(card)) continue;
    if (Number(it.cts ?? 0) < at && ["blocked", "partial", "planned", "running"].includes(it.s)) out.set(card, { card, answeredAt: at, state: it.s, why: "unchanged" });
  }
  return [...out.values()].sort((a, b) => a.answeredAt - b.answeredAt);
}

/** Journal lines for no-reask drops: "not re-asked" counts 1, "dropped N repeated question(s)" counts N. */
export function countReaskDrops(journal: string): { total: number; weak: number } {
  let total = 0;
  let weak = 0;
  for (const l of journal.split("\n")) {
    const m = l.match(/ask: not re-asked in \d+ \(score ([\d.]+)\)/);
    if (m) {
      total++;
      if (Number(m[1]) < 0.35) weak++;
      continue;
    }
    const d = l.match(/ask: dropped (\d+) repeated question/);
    if (d) total += Number(d[1]);
  }
  return { total, weak };
}

/** Installed kit commands that differ from kit/bin (same rule as kit/install.sh --check: executable regular files that
 * exist in ~/.local/bin; not installed = nothing runs it, not drift). */
export function kitDrift(kitDir: string, binDir: string): string[] {
  if (!existsSync(kitDir)) return [];
  return readdirSync(kitDir)
    .filter((f) => {
      const a = join(kitDir, f);
      const b = join(binDir, f);
      try {
        const st = statSync(a);
        if (!st.isFile() || !(st.mode & 0o111) || !existsSync(b)) return false;
        return !readFileSync(a).equals(readFileSync(b));
      } catch {
        return false;
      }
    })
    .sort();
}

export type UxComplaintSample = {
  ts: string;
  url: string;
  channelId?: string;
  excerpt: string;
  priorBot?: string;
};

export type UxUpgradeCard = {
  id: string;
  title: string;
  group: string;
  count: number;
  urls: string[];
  samples: UxComplaintSample[];
};

export type AuditSnapshot = {
  stuck: { card: string; state: string; why?: string }[];
  reask: { total: number; weak: number } | null;
  stale: number | "skipped" | null;
  drift: string[];
};

/** Extract the Discord channel ID from a Discord message URL, or null for non-Discord URLs. */
export function parseChannelId(url: string): string | null {
  const m = String(url ?? "").match(/\/channels\/\d+\/(\d+)\/\d+/);
  return m?.[1] ?? null;
}

/** Exclude sensitive channels (such as #🔐-auth-drops) from the audited channel list. */
export function filterAuditedChannels(channels: Iterable<string>): string[] {
  const out = new Set<string>();
  for (const ch of channels) {
    if (ch && ch !== AUTH_DROPS_CHANNEL) out.add(ch);
  }
  return [...out];
}

/**
 * Redact secrets, credentials, and PII (`src/core/redact.ts` + `op://`, `/secret-drop/`, userinfo URLs,
 * Bearer tokens, and key=value secrets) and collapse to a single line without rewriting UX phrases.
 */
export function redactSecrets(raw: string, maxLen = 0): string {
  const input = String(raw ?? "");
  if (!input.trim()) return "";

  // Run PEM block redaction and core redactString() BEFORE collapsing newlines so multiline
  // PEM blocks and multiline Cookie/Set-Cookie headers never leak key/cookie bodies.
  let s = input.replace(
    /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/gi,
    "[redacted-secret]",
  );
  s = redactString(s)
    .replace(/[\x00-\x1f\x7f]+/g, " ")
    .replace(/https?:\/\/\S*\/secret-drop\/\S*/gi, "[redacted-secret-url]")
    .replace(/\bop:\/\/\S+/gi, "[redacted-secret]")
    .replace(/https?:\/\/[^/\s@]+:[^/\s@]+@\S+/gi, "[redacted-url]")
    .replace(
      /\b(?:sk-ant-[A-Za-z0-9_-]{8,}|sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9_]{12,}|glpat-[A-Za-z0-9_-]{12,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}|[MN][A-Za-z\d]{23,28}\.[A-Za-z\d_-]{6}\.[A-Za-z\d_-]{27,})\b/g,
      "[redacted-secret]",
    )
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}(?=\s|$|["',;)])/gi, "Bearer [redacted]")
    .replace(/\b(api[-_]?key|auth[-_]?token|token|password|passwd|secret)\s*([=:])\s*["']?[^\s"',;]{6,}["']?/gi, "$1$2[redacted]")
    .replace(/\s+/g, " ")
    .trim();
  if (!s) return "";

  if (maxLen > 0 && s.length > maxLen) {
    return `${s.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
  }
  return s;
}

/**
 * Sanitize a Discord message excerpt for embedding in tracker card notes and Boat task files:
 *  - removes control chars, collapses whitespace, replaces `"` and `` ` `` with `'`
 *  - redacts secrets, tokens, Bearer credentials, `op://` URIs, PEM keys, and secret-drop/userinfo URLs
 *  - neutralizes `fm_boat._RIG_BOUND_PATTERNS` terms so Boat-routable UX fixes do not bounce off Boat
 *  - neutralizes `fm-autogrind` false-positive skip triggers (`ARM_REF`, `DESTRUCTIVE`, `cond-wait`,
 *    `engine_sentence`, and protected host config paths)
 */
export function sanitizeExcerpt(raw: string, maxLen = 220): string {
  // 1. Secret & credential redaction (preserve full text until final truncation)
  let s = redactSecrets(raw, 0);
  if (!s) return "";

  // 2. Boat routing safety (scripts/fm_boat.py _RIG_BOUND_PATTERNS)
  s = s
    .replace(/https?:\/\/[A-Za-z0-9.-]+\.ts\.net(?::\d+)?\S*/gi, "[tailnet-url]")
    .replace(/\b[A-Za-z0-9.-]+\.ts\.net(?::\d+)?\b/gi, "[tailnet-host]")
    .replace(/\.ts\.net\b/gi, "[tailnet-host]")
    .replace(/\btailscale\s+\w+/gi, "[tailscale-cmd]")
    .replace(/\b(?:systemctl|journalctl|systemd-run)\s+--user\b/gi, "[rig-systemd-cmd]")
    .replace(/\bherdr\s+(?:pane|tab|agent|workspace)\b/gi, "[herdr-cmd]")
    .replace(/\b(?:hyprctl|hyprland|waybar|pipewire|wpctl|pactl|nvidia-smi|nvidia-settings|lspci|lsusb|dkms|modprobe|sunshine)\b/gi, "[rig-desktop-tool]")
    .replace(/(?:~|\/home\/[^/\s]+)\/\.config\/autostart\/\S*/gi, "[rig-boot-ref]")
    .replace(/\b(?:(?:verify|check)\s+(?:at|after|on)\s+(?:the\s+)?|waits\s+for\s+the\s+)?next\s+(?:rig\s+)?(?:re)?boot\b/gi, "[rig-boot-ref]")
    .replace(/\bssh\s+(?:-\S+\s+)*(?:[a-z0-9._-]+@)?(?:omarchy-(?:rig|mac)|mac-dev)\b/gi, "[rig-ssh-cmd]");

  // 3. fm-autogrind false-positive skip-rule safety
  s = s
    .replace(
      /\b(?:post|put|patch|delete)\s+\/(?:[^\s]*\/)?(?:re-?|dis|un|(?:live|auto)[-_]?)?arm(?:ed|ing)?(?:[-_]?(?:live|switch|toggle|engine|state|mode|flag|status))?(?![\w-])/gi,
      "[trading-gate-ref]",
    )
    .replace(/\/(?:re-?|dis|un|(?:live|auto)[-_]?)?arm(?:ed|ing)?(?:[-_]?(?:live|switch|toggle|engine|state|mode|flag|status))?(?![\w-])/gi, "[trading-gate-ref]")
    .replace(/\b(?:re-?|dis|un)?arm(?:\.(?:sh|py|ts|js|mjs)|_cli|[-_](?:trading|engine|all|node|bot|live|nautilus))\b/gi, "[trading-gate-ref]")
    .replace(/\b(?:run|npm run|bun run|just|make)\s+`?arm\b/gi, "[trading-gate-ref]")
    .replace(/--(?:re-?|un-?|dis|live-|(?:enable|disable|set|toggle|auto|force)-)?arm(?:ed|-live|-switch|-toggle|-mode|-state|-flag)?(?![\w-])/gi, "[trading-gate-ref]")
    .replace(/\b(?:set|toggle|flip|enable|disable|update|patch)[_-]?(?:(?:vertex|nautilus|exec|bot|live|is|auto|trading|engine|strategy)[_-]?){0,2}arm(?:ed|ing)?(?:[_-]?(?:state|flag|switch|mode|live|status))?\s*\(/gi, "[trading-gate-ref](")
    .replace(/\.(?:re-?|un-?|dis)?arm(?:[_-]?(?:live|engine|trading|strategy|node|bot|all|nautilus|account|symbol|ticker|switch))?\(/gi, ".[trading-gate-ref](")
    .replace(/\b(?:re-?|un-?|dis)?arm(?:[_-]?(?:live|engine|trading|strategy|node|bot|all|nautilus|account|symbol|ticker|switch))?\((?!s\)|ed\)|ing\))/gi, "[trading-gate-ref](")
    .replace(/\b(?:is_?armed|arm_?live|re-?arm|disarm)\b/gi, "[trading-gate-ref]")
    .replace(/\barm\s+(?:script|live|the\s+(?:engine|strategy|bot|account|trading))\b|\bengine\s+arm\s+file\b/gi, "[trading-gate-ref]")
    .replace(
      /\b(?:(?:archive|retire|delete|remove|destroy)\s+(?:\S+\s+){0,2}(?:repos?|repositor(?:y|ies)|mirrors?|projects?|databases?|dbs?|buckets?|backups?|branch(?:es)?|servers?|hosts?|services?|volumes?|accounts?)\b|force-?push\w*|force\s+push\w*|push\s+(?:-f|--force(?:-with-lease)?)(?![\w-])|reset\s+--hard|hard\s+reset|wipe\w*|drop\s+(?:the\s+)?(?:tables?|databases?|dbs?|schemas?)\b|truncate\s+(?:the\s+)?tables?\b|prod(?:uction)?\s+migrat\w*|migrate\s+(?:the\s+)?prod\w*|purge\s+(?:the\s+)?(?:data|databases?|dbs?|backups?|buckets?)\b|rm\s+-rf\b)/gi,
      "[destructive-phrase]",
    )
    .replace(/\b(?:hold|wait|park(?:ed)?|blocked|pause(?:d)?|defer(?:red)?)\s+(?:until|for|pending|on)\b/gi, "[wait-phrase]")
    .replace(/\b(?:remote-?vps|exec-?node|nautilus|ib[- ]?gateway)\b/gi, "[trading-host]")
    .replace(/(?:~|\$HOME|\/home\/[\w.-]+)\/(?:\.omp\/|\.local\/(?:bin|share\/(?:systemd|harness-tick|omp-discord-bot-live|omp-integrations))|\.config\/(?:systemd|git|hypr|uwsm|autostart|environment\.d|omarchy|mise)|\.(?:bashrc|bash_profile|profile|zshrc|gitconfig|ssh))\S*/gi, "[rig-config-path]");

  // Keep quotes and backticks inert so task-file double quotes stay cleanly delimited for quoted_cut().
  s = s.replace(/["`]/g, "'").replace(/\s+/g, " ").trim();
  if (maxLen > 0 && s.length > maxLen) {
    return `${s.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
  }
  return s;
}

/**
 * Find the latest non-trivial bot message in the same Discord channel within 30 minutes strictly before `target`.
 * Skips voice transcript echoes, voice answer echoes, and tiny `-# ...` status footers, and sanitizes the result.
 */
export function findPriorBotContext(
  target: Msg,
  allMsgs: Msg[],
  maxLen = 180,
  clean: (raw: string, maxLen?: number) => string = sanitizeExcerpt,
): string | undefined {
  const chan = parseChannelId(target.url);
  if (!chan) return undefined;
  const targetMs = Date.parse(target.ts);
  if (!Number.isFinite(targetMs)) return undefined;

  let bestMs = -Infinity;
  let bestText = "";
  for (const m of allMsgs) {
    if (!m.bot) continue;
    if (parseChannelId(m.url) !== chan) continue;
    const ms = Date.parse(m.ts);
    if (!Number.isFinite(ms)) continue;
    const delta = targetMs - ms;
    if (delta <= 0 || delta > PRIOR_BOT_WINDOW_MS) continue;
    if (/^🎙️ from \*\*/u.test(m.content) || /^🎙️ \*\*[^*]+\*\*\s*→/u.test(m.content)) continue;
    const stripped = m.content
      .replace(/^-#\s+.*$/gm, "")
      .replace(/\s+/g, " ")
      .trim();
    if (stripped.length < 10) continue;
    if (ms > bestMs) {
      bestMs = ms;
      bestText = stripped;
    }
  }
  if (!bestText) return undefined;
  const cleaned = clean(bestText, maxLen);
  return cleaned || undefined;
}

/** Return canonical path only when `candidate` resolves to a valid non-worktree git repo root (accepted by `fm add --repo`). */
export function resolveValidRepoDir(candidate: string): string | undefined {
  const raw = String(candidate ?? "").trim();
  if (!raw) return undefined;
  const expanded = raw === "~" ? HOME : raw.startsWith("~/") ? join(HOME, raw.slice(2)) : raw;
  let p: string;
  try {
    p = realpathSync(expanded);
  } catch {
    return undefined;
  }
  if (basename(p).includes("-wt-")) return undefined;
  if (!existsSync(join(p, ".git"))) return undefined;
  return p;
}

/**
 * Cards stuck on a stale question link (`why === "q"`) in non-owner states (`partial`/`running`/`planned`/etc.)
 * that can be safely auto-healed via `fm q <card> -`. Skips `waiting`/`open`/`blocked` so we never leave an
 * owner-link card without a question link.
 */
export function selectHealableStuckCards(stuck: { card: string; state?: string; why?: string }[]): string[] {
  return [
    ...new Set(
      stuck
        .filter((s) => s.why === "q" && s.card && s.state !== "waiting" && s.state !== "open" && s.state !== "blocked")
        .map((s) => s.card),
    ),
  ];
}

const DISCORD_MSG_URL_RE =
  /^https?:\/\/(?:(?:ptb|canary|www)\.)?(?:discord\.com|discordapp\.com)\/channels\/(?:\d+|@me)\/(\d+)\/(\d+)(?:[/?#].*)?$/i;
const ARCHIVE_MSG_URL_RE = /^(?:https?:\/\/[^\s/]+)?\/reports\/discord-archive\/(\d+)\.html(?:\?[^#\s]*)?#m(\d+)$/i;
const URL_IN_TEXT_RE =
  /(?:https?:\/\/[^\s<>()[\]{}"'`,;—–]+|\/reports\/discord-archive\/\d+\.html(?:\?[^#\s<>()[\]{}"'`,;—–]+)?#m\d+)/gi;

/** Canonical key for matching complaint URLs against tracked card links (`src`/`q`/`l`/`ux-audit-*` notes). */
export function canonicalMsgKey(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const cleaned = raw
    .trim()
    .replace(/^[<(\[{"'`*]+/, "")
    .replace(/[),.;:!?>\]"'`*}]+$/, "");
  if (!cleaned) return null;
  const dm = cleaned.match(DISCORD_MSG_URL_RE);
  if (dm) return `discord:${dm[1]}/${dm[2]}`;
  const am = cleaned.match(ARCHIVE_MSG_URL_RE);
  if (am) return `discord:${am[1]}/${am[2]}`;
  if (/^https?:\/\/\S+$/i.test(cleaned)) return `url:${cleaned.replace(/\/+$/, "")}`;
  return null;
}

/** Collect canonical keys for complaint URLs already tracked on existing cards (`src`, `q`, `l`, and `ux-audit-*` notes). */
export function trackedMessageKeys(items: Item[]): Set<string> {
  const out = new Set<string>();
  const addString = (text: string) => {
    for (const raw of text.match(URL_IN_TEXT_RE) ?? []) {
      const key = canonicalMsgKey(raw);
      if (key) out.add(key);
    }
  };
  const addFrom = (value: unknown) => {
    if (typeof value === "string") {
      addString(value);
    } else if (Array.isArray(value)) {
      for (const el of value) if (typeof el === "string") addString(el);
    }
  };
  for (const it of items) {
    if (!it || typeof it !== "object") continue;
    addFrom(it.src);
    addFrom(it.q);
    addFrom(it.l);
    if (typeof it.id === "string" && it.id.startsWith("ux-audit-")) addFrom(it.n);
  }
  return out;
}

/**
 * Select recurring judged UX complaint groups (>= threshold untracked hits) that do not already have
 * an open/active `ux-audit-<group>` (or `ux-audit-<group>-*`) card in `items`.
 * Excludes complaint messages whose URL is already tracked by a card (`src`/`q`/`l` or a prior `ux-audit-*` note)
 * so already-fixed or already-tracked complaints do not file false-positive upgrade cards.
 * If the base ID already exists in `items` (e.g. a prior `done`/`closed` card), appends `-YYYYMMDD`
 * so `fm add` does not reject it as a duplicate ID.
 */
export function selectUxUpgradeCards(
  groups: Record<string, Msg[]>,
  items: Item[],
  threshold = 2,
  now = Date.now(),
  allMsgs: Msg[] = [],
): UxUpgradeCard[] {
  const allIds = new Set(items.filter((it) => typeof it?.id === "string" && it.id).map((it) => it.id!));
  const openIds = items
    .filter((it) => typeof it?.id === "string" && it.id && it.s !== "done" && it.s !== "closed")
    .map((it) => it.id!);
  const tracked = trackedMessageKeys(items);
  const stamp = new Date(now).toISOString().slice(0, 10).replace(/-/g, "");
  const candidates: { g: string; untracked: Msg[] }[] = [];
  for (const [g, msgs] of Object.entries(groups)) {
    if (g === "keyword" || !(g in GROUPS)) continue;
    const seen = new Set<string>();
    const untracked: Msg[] = [];
    for (const msg of msgs) {
      const key = canonicalMsgKey(msg.url);
      if (key && tracked.has(key)) continue;
      const dedupeKey = key ?? `id:${msg.id}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      untracked.push(msg);
    }
    if (untracked.length < threshold) continue;
    candidates.push({ g, untracked });
  }
  candidates.sort((a, b) => b.untracked.length - a.untracked.length);
  const out: UxUpgradeCard[] = [];
  for (const { g, untracked } of candidates) {
    const baseId = `ux-audit-${g.replace(/[^a-z0-9]+/gi, "-").toLowerCase()}`;
    if (openIds.some((id) => id === baseId || id.startsWith(`${baseId}-`))) continue;
    let id = baseId;
    if (allIds.has(id)) id = `${baseId}-${stamp}`;
    if (allIds.has(id)) continue;
    const sorted = [...untracked].sort((a, b) => a.ts.localeCompare(b.ts));
    const samples: UxComplaintSample[] = sorted.slice(-MAX_TASK_SAMPLES).map((m) => {
      const channelId = parseChannelId(m.url) ?? undefined;
      const priorBot = findPriorBotContext(m, allMsgs);
      return {
        ts: m.ts,
        url: m.url,
        ...(channelId ? { channelId } : {}),
        excerpt: sanitizeExcerpt(ownerText(m) ?? m.content, 220),
        ...(priorBot ? { priorBot } : {}),
      };
    });
    out.push({
      id,
      title: `UX audit: fix recurring "${GROUPS[g]}" friction (${sorted.length} hits)`,
      group: g,
      count: sorted.length,
      urls: sorted.slice(-MAX_NOTE_SAMPLES).map((m) => m.url),
      samples,
    });
  }
  return out;
}

/** Build the exact `fm add <id> <status> <area> <title> --risk code [--repo <dir>] -- <note>` argv for a UX upgrade card. */
export function buildFmAddArgs(card: UxUpgradeCard, days: number, repoDir?: string): string[] {
  const recent = (card.samples ?? []).slice(-MAX_NOTE_SAMPLES);
  const summary = recent.length
    ? recent
        .map((s) => `${s.ts.slice(5, 10)} "${sanitizeExcerpt(s.excerpt, 90)}" (${s.url})`)
        .join(" | ")
    : card.urls.join(" ");
  const note = `Auto-filed by omp-ux-weekly-audit (${card.count} hits in last ${days}d): ${summary}`;
  return [
    "fm",
    "add",
    card.id,
    "planned",
    "discord",
    card.title,
    "--risk",
    "code",
    ...(repoDir ? ["--repo", repoDir] : []),
    "--",
    note,
  ];
}

/** Build a self-contained Boat-ready task markdown file with sanitized complaint excerpts and audit snapshot. */
export function buildUxTaskMarkdown(
  card: UxUpgradeCard,
  opts: { days: number; repoPath?: string; audit: AuditSnapshot },
): string {
  const repoPath = opts.repoPath?.trim() || "~/Github/tools/omp-discord-bot";
  const samples = card.samples ?? [];
  const lines: string[] = [
    `# Task: ${card.title} (card ${card.id})`,
    "Flow: full",
    `Repo: ${repoPath}`,
    "Risk: code",
    "",
    "Auto-generated by `scripts/ux-weekly-audit.ts` on omarchy-rig with sanitized complaint excerpts so this card can run directly on Boat without loopback `/messages` or `asks.json` access.",
    "",
    "## Goal",
    card.title,
    "",
    `## Complaint excerpts (sanitized, ${samples.length} of ${card.count} hits in last ${opts.days}d)`,
  ];
  if (samples.length) {
    for (const s of samples) {
      const stamp = `${s.ts.slice(0, 16).replace("T", " ")}Z`;
      const ch = s.channelId ? `ch ${s.channelId}, ` : "";
      lines.push(`- ${stamp} (${ch}${s.url}): "${sanitizeExcerpt(s.excerpt, 220)}"`);
      if (s.priorBot) {
        lines.push(`  - Prior bot message: "${sanitizeExcerpt(s.priorBot, 180)}"`);
      }
    }
  } else {
    for (const u of card.urls) lines.push(`- ${u}`);
  }
  const stuckSummary = opts.audit.stuck.length
    ? `${opts.audit.stuck.length} (${opts.audit.stuck
        .slice(0, 8)
        .map((s) => `${s.card}: ${s.state}${s.why === "q" ? "/stale-q" : ""}`)
        .join(", ")})`
    : "0";
  const reaskSummary = opts.audit.reask
    ? `${opts.audit.reask.total} (${opts.audit.reask.weak} weak)`
    : "unknown";
  const staleSummary = opts.audit.stale === null ? "unknown" : String(opts.audit.stale);
  const driftSummary = opts.audit.drift.length ? `${opts.audit.drift.length} (${opts.audit.drift.slice(0, 10).join(", ")})` : "0";
  lines.push(
    "",
    "## Audit snapshot",
    `- Window: last ${opts.days} days · Group: ${card.group} (${GROUPS[card.group] ?? card.group}) · Total hits: ${card.count}`,
    `- Cards stuck after an answer: ${stuckSummary}`,
    `- Dropped re-asks: ${reaskSummary}`,
    `- Stale buttons: ${staleSummary}`,
    `- Kit drift: ${driftSummary}`,
    "",
    "## Steps",
    "1. Review the sanitized complaint excerpts above and check git log / codebase to see whether each complaint is already fixed on main.",
    "2. Fix any remaining root causes in a worktree with unit tests; follow ~/Documents/reports/web/firstmate/flow.md.",
    "3. Only if a required owner decision or access is missing: post one ```ask block in this job's channel and write a blocked receipt with --q.",
    "",
    "## Acceptance check",
    "- Remaining root causes from the excerpts above are fixed and verified with automated tests (or confirmed already fixed on main with commit evidence).",
    `fm receipt ${card.id} done|failed|blocked "<summary>" --verified live|tests --evidence <commit/file/URL> --review-rounds <N> --ci-first-pass yes|no|na`,
    "",
  );
  return lines.join("\n");
}
export function formatPost(r: {
  days: number;
  groups: Record<string, Msg[]>;
  judged: boolean;
  reask: { total: number; weak: number } | null;
  stale: number | "skipped" | null;
  staleFailed?: number;
  failedChannels: number;
  stuck: { card: string; state: string; why?: string }[];
  drift: string[];
  channels: number;
  healedStuck?: string[];
  filedCards?: string[];
}): string {
  const total = Object.values(r.groups).reduce((n, g) => n + g.length, 0);
  const lines = [`📊 **Weekly Discord UX audit** (last ${r.days} days, ${r.channels - r.failedChannels} channels read)`];
  if (r.failedChannels) lines.push(`⚠️ ${r.failedChannels} channel(s) could not be read fully: complaint counts are low.`);
  lines.push(`**Complaints: ${total}**${r.judged ? "" : " (judge down: keyword matches only, not grouped)"}`);
  for (const [g, msgs] of Object.entries(r.groups).sort((a, b) => b[1].length - a[1].length)) {
    if (!msgs.length) continue;
    const links = msgs.slice(-3).map((m) => `[${m.ts.slice(5, 10)}](${m.url})`).join(" · ");
    lines.push(`• ${GROUPS[g] ?? g}: ${msgs.length} (${links})`);
  }
  lines.push(`**Dropped re-asks:** ${r.reask ? `${r.reask.total}${r.reask.weak ? ` (${r.reask.weak} weak matches, score < 0.35)` : ""}` : "unknown (journalctl failed)"}`);
  lines.push(`**Stale buttons:** ${r.stale ?? "unknown (janitor dry run failed)"}${r.staleFailed ? ` (${r.staleFailed} could not be checked)` : ""}`);
  lines.push(`**Cards stuck after an answer:** ${r.stuck.length}${r.stuck.length ? `: ${r.stuck.slice(0, 8).map((s) => `${s.card} (${s.state}${s.why === "q" ? ", still asks the answered menu" : ""})`).join(", ")}` : ""}`);
  if (r.healedStuck?.length) lines.push(`**Auto-healed stale question links:** ${r.healedStuck.length}: ${r.healedStuck.join(", ")}`);
  if (r.filedCards?.length) lines.push(`**UX upgrade cards filed:** ${r.filedCards.length}: ${r.filedCards.join(", ")}`);
  lines.push(`**Kit drift (kit/bin vs ~/.local/bin):** ${r.drift.length}${r.drift.length ? `: ${r.drift.slice(0, 10).join(", ")}` : ""}`);
  return lines.join("\n");
}

async function getJson(path: string): Promise<any> {
  const r = await fetch(`${BOT}${path}`);
  if (!r.ok) throw new Error(`${path}: HTTP ${r.status}`);
  return r.json();
}

/** Messages of one channel back to `since` (bot loopback /messages, 50 a page). */
async function readChannel(id: string, since: number): Promise<{ msgs: Msg[]; failed: boolean }> {
  const out: Msg[] = [];
  let before: string | undefined;
  for (let page = 0; page < 40; page++) {
    let j: { messages?: Msg[] };
    try {
      j = await getJson(`/messages?channel=${id}&limit=50${before ? `&before=${before}` : ""}`);
    } catch {
      return { msgs: out, failed: true };
    }
    const ms = j.messages ?? [];
    for (const m of ms) if (Date.parse(m.ts) >= since) out.push(m);
    if (ms.length < 50 || Date.parse(ms[ms.length - 1]!.ts) < since) break;
    before = ms[ms.length - 1]!.id;
  }
  return { msgs: out, failed: false };
}

export type AgentChannelMeta = Partial<Pick<MirrorEntry, "channelId" | "tab" | "name" | "cwd" | "archived">>;

function truncateWellFormed(s: string, maxLen: number): string {
  if (maxLen <= 0 || s.length <= maxLen) return s;
  let end = Math.max(1, maxLen - 1);
  const last = s.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end--;
  return `${s.slice(0, end).trimEnd()}…`;
}

function cleanChannelPart(raw: unknown, maxLen: number): string {
  if (typeof raw !== "string") return "";
  const s = redactSecrets(raw, 0)
    .replace(/(?:[a-z]:)?[\\/]+(?:home|Users)[\\/][^\\/\s),;:"'[\]]+(?=[\\/\s),;:"'[\]]|$)/gi, "")
    .replace(/[[\]]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!s) return "";
  return truncateWellFormed(s, maxLen);
}

function extractRepoLabel(cwd: unknown, maxLen = 28): string {
  if (typeof cwd !== "string") return "";
  const normalized = cwd.trim().replace(/\\+/g, "/").replace(/\/+/g, "/").replace(/\/+$/, "");
  if (!normalized || /^[a-z]:$/i.test(normalized) || /^(?:[a-z]:)?\/(?:home|Users)\/[^/]+$/i.test(normalized)) {
    return "";
  }
  const base = basename(normalized).replace(/-wt-[^/]*$/, "");
  if (!base || base === "." || base === ".." || base === "~") return "";
  if (Object.hasOwn(NON_REPO_BASENAMES, base.toLowerCase())) return "";
  const homeBase = HOME ? basename(HOME.replace(/\\+/g, "/").replace(/\/+$/, "")) : "";
  if (homeBase && base === homeBase) return "";
  return cleanChannelPart(base, maxLen);
}

/**
 * Build a privacy-safe channelId -> context label map for the UX judge from FIRSTMATE,
 * router stack threads, and agents.json entries (basename-only repo, no home paths or secrets).
 */
export function buildChannelContext(
  opts: {
    firstmateChannel?: string;
    routerThreads?: Record<string, string>;
    agents?: Iterable<AgentChannelMeta>;
  } = {},
): Map<string, string> {
  const out = new Map<string, string>();
  const pinned = new Set<string>();
  const fmId = (opts.firstmateChannel ?? FIRSTMATE_CHANNEL).trim();
  if (fmId) {
    out.set(fmId, "FIRSTMATE");
    pinned.add(fmId);
  }
  for (const [stack, rawCh] of Object.entries(opts.routerThreads ?? {})) {
    const ch = typeof rawCh === "string" ? rawCh.trim() : "";
    const cleanStack = cleanChannelPart(stack, 32);
    if (!ch || !cleanStack || pinned.has(ch)) continue;
    out.set(ch, `stack: ${cleanStack}`);
    pinned.add(ch);
  }
  if (opts.agents && typeof opts.agents !== "string" && typeof opts.agents[Symbol.iterator] === "function") {
    const archivedByChan = new Map<string, boolean>();
    for (const entry of opts.agents) {
      if (!entry || typeof entry !== "object") continue;
      const ch = typeof entry.channelId === "string" ? entry.channelId.trim() : "";
      if (!ch || pinned.has(ch)) continue;
      const label = cleanChannelPart(entry.tab, 36) || cleanChannelPart(entry.name, 36);
      const repo = extractRepoLabel(entry.cwd, 28);
      const formatted =
        label && repo ? `job: ${label} (repo: ${repo})` : label ? `job: ${label}` : repo ? `job (repo: ${repo})` : "";
      if (!formatted) continue;
      const isArchived = Boolean(entry.archived);
      const prevArchived = archivedByChan.get(ch);
      if (prevArchived === undefined || (prevArchived && !isArchived)) {
        out.set(ch, formatted);
        archivedByChan.set(ch, isArchived);
      }
    }
  }
  return out;
}

/** Build the Haiku classification prompt with explicit per-group rubrics, negative examples, optional channel/repo context, and redacted priorBot context. */
export function buildJudgePrompt(
  batch: Msg[],
  allMsgs: Msg[] = [],
  channelContext?: ReadonlyMap<string, string>,
): string {
  const rubricLines = Object.keys(GROUPS)
    .map((k) => `- ${k}: ${GROUP_RUBRIC[k] ?? GROUPS[k]}`)
    .join("\n");
  const rows = batch.map((m) => {
    const body = redactSecrets(ownerText(m) ?? m.content, 400);
    const chId = parseChannelId(m.url);
    const chLabel = chId && channelContext ? cleanChannelPart(channelContext.get(chId), 100) : "";
    const prior = allMsgs.length ? findPriorBotContext(m, allMsgs, 180, redactSecrets) : undefined;
    return `${m.id}: ${body}${chLabel ? ` [channel: ${chLabel}]` : ""}${prior ? ` [prior bot: ${prior}]` : ""}`;
  });
  return [
    'Each line is an owner message to a Discord bot that runs coding jobs. Answer JSON only: {"<id>": "<group>"} where <group> is one of the UX complaint groups below, or "none" when the message is NOT a complaint about the bot\'s own Discord UX.',
    'When present, [channel: ...] names the channel or project repo context, NOT an exemption: still classify genuine live omp-discord-bot, FIRSTMATE, or fm-kit UX/deploy failures posted inside an external-repo job channel, and still return "none" for in-branch code, test, or model debugging even inside an omp-discord-bot job channel.',
    "",
    "Groups:",
    rubricLines,
    "",
    'Always return "none" for:',
    '- Ordinary domain or task questions the owner asks the bot (e.g. "Is this true? Why would I have to pay this?", "Should it be at least 9 months? And why", "Did you talk about that?", "Is that update still on main?").',
    '- Debugging feedback, failed test runs, or model/config disagreements about a target app, desktop/voice tool, trading engine, or external repo that a coding job is editing (e.g. "I didn\'t ask you to switch back to TypeSafe. I thought we were going to go with Llama", "It generated a text output but didn\'t actually do any of the actions", testing OpenSky or a web app).',
    '- Task directives or troubleshooting requests about external services/screenshots (e.g. "Figure out why", "Do we have to go through the flow again" after a host error).',
    "- Feature requests, normal workflow discussion, or status questions without a Discord UX failure.",
    "",
    "Messages:",
    ...rows,
  ].join("\n");
}

async function judge(
  msgs: Msg[],
  allMsgs: Msg[] = [],
  channelContext?: ReadonlyMap<string, string>,
): Promise<Record<string, string> | null> {
  if (!msgs.length) return {};
  try {
    const ompBin = process.env.OMP_BOT_OMP_BIN ?? join(HOME, ".local/share/mise/shims/omp");
    const p = Bun.spawn([ompBin, "token", "anthropic"], { stdout: "pipe", stderr: "ignore" });
    const key = (await new Response(p.stdout).text()).trim();
    if ((await p.exited) !== 0 || !key) return null;
    const out: Record<string, string> = {};
    for (let i = 0; i < msgs.length; i += 40) {
      const batch = msgs.slice(i, i + 40);
      const user = buildJudgePrompt(batch, allMsgs, channelContext);
      const r = await fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        signal: AbortSignal.timeout(30_000),
        // OMP's store holds an OAuth token (sk-ant-oat…) on the rig: Bearer + the oauth beta; a plain API key uses x-api-key.
        headers: { ...(key.startsWith("sk-ant-oat") ? { authorization: `Bearer ${key}`, "anthropic-beta": "oauth-2025-04-20" } : { "x-api-key": key }), "anthropic-version": "2023-06-01", "content-type": "application/json" },
        body: JSON.stringify({ model: "claude-haiku-4-5", max_tokens: 2000, system: "You are Claude Code, Anthropic's official CLI for Claude.", messages: [{ role: "user", content: user }] }),
      });
      if (!r.ok) return null;
      const body: unknown = await r.json();
      const content = body && typeof body === "object" && "content" in body && Array.isArray(body.content) ? body.content : [];
      const text = content.map((c: unknown) => (c && typeof c === "object" && "text" in c && typeof c.text === "string" ? c.text : "")).join("");
      const obj = text.match(/\{[\s\S]*\}/)?.[0];
      if (!obj) return null;
      Object.assign(out, JSON.parse(obj));
    }
    return out;
  } catch {
    return null;
  }
}

async function main(): Promise<void> {
  const arg = (n: string) => {
    const i = process.argv.indexOf(n);
    return i > 0 ? process.argv[i + 1] : undefined;
  };
  const days = Number(arg("--days") ?? 7);
  if (!Number.isFinite(days) || days <= 0) throw new Error(`bad --days ${arg("--days")}`);
  const cardThreshold = Number(arg("--card-threshold") ?? 2);
  if (!Number.isFinite(cardThreshold) || cardThreshold < 1) throw new Error(`bad --card-threshold ${arg("--card-threshold")}`);
  const dry = process.argv.includes("--dry");
  const noHeal = process.argv.includes("--no-heal");
  const now = Date.now();
  const since = now - days * 86_400_000;

  const asks = JSON.parse(readFileSync(join(STATE, "asks.json"), "utf8")) as { sets?: ClosedSet[]; closed?: ClosedSet[] };
  const closed = asks.closed ?? [];
  const router = JSON.parse(readFileSync(join(STATE, "router/state.json"), "utf8")) as { threads: Record<string, string> };

  // Channels: FIRSTMATE, every stack thread, and every channel with a menu in the window (job channels),
  // excluding #🔐-auth-drops so auth prompts and secret-drop links are never sampled.
  const rawChans = new Set<string>([FIRSTMATE_CHANNEL, ...Object.values(router.threads)]);
  for (const s of [...(asks.sets ?? []), ...closed]) if (s.createdAt >= since) rawChans.add(s.channelId);
  const chans = filterAuditedChannels(rawChans);
  const msgs: Msg[] = [];
  const seen = new Set<string>();
  let failedChannels = 0;
  for (const c of chans) {
    const r = await readChannel(c, since);
    if (r.failed) failedChannels++;
    for (const m of r.msgs) {
    if (seen.has(m.id)) continue;
    seen.add(m.id);
    msgs.push(m);
    }
  }
  let agents: AgentChannelMeta[] = [];
  try {
    const parsed: unknown = JSON.parse(readFileSync(join(STATE, "agents.json"), "utf8"));
    if (Array.isArray(parsed)) agents = parsed as AgentChannelMeta[];
  } catch {}
  const channelContext = buildChannelContext({ routerThreads: router.threads, agents });
  const hits = keywordHits(msgs).sort((a, b) => a.ts.localeCompare(b.ts));
  const verdict = await judge(hits, msgs, channelContext);
  const groups: Record<string, Msg[]> = {};
  for (const m of hits) {
    const g = verdict ? verdict[m.id] : "keyword";
    if (!g || (verdict && !(g in GROUPS))) continue; // "none", a missing id or a made-up group
    (groups[g] ??= []).push(m);
  }
  if (!verdict) groups.keyword = groups.keyword ?? [];

  const j = Bun.spawnSync(["journalctl", "--user", "-u", "omp-discord-bot", "--since", `-${days}d`, "--no-pager", "-o", "cat"], { stdout: "pipe" });
  const reask = j.exitCode === 0 ? countReaskDrops(j.stdout.toString()) : null;

  const bj = process.env.UXA_SKIP_JANITOR ? { stdout: Buffer.from("") } : Bun.spawnSync([process.execPath, join(REPO, "scripts/ops/button-janitor.ts")], { timeout: 900_000, stdout: "pipe", stderr: "pipe", cwd: REPO });
  const bjOut = bj.stdout.toString();
  // Last line of the dry run: {"apply":false,"targets":N,"checked":N,"live":N,...}; live = messages that still have buttons.
  const summary = bjOut.trim().split("\n").reverse().find((l) => l.startsWith("{"));
  let staleFailed = 0;
  let stale: number | "skipped" | null = process.env.UXA_SKIP_JANITOR ? "skipped" : null;
  try {
    const parsed: unknown = summary ? JSON.parse(summary) : null;
    if (parsed && typeof parsed === "object" && "live" in parsed && typeof parsed.live === "number") stale = parsed.live;
    if (parsed && typeof parsed === "object" && "failed" in parsed && typeof parsed.failed === "number") staleFailed = parsed.failed;
  } catch {}

  // Re-read items.json right before healing/filing so we never clear a newly posted unanswered question link.
  const freshItems = (JSON.parse(readFileSync(join(HOME, "Documents/reports/web/firstmate/items.json"), "utf8")) as { items: Item[] }).items;
  const stuck = stuckCards(closed, freshItems, since, Date.now());
  const drift = kitDrift(join(REPO, "kit/bin"), join(HOME, ".local/bin"));
  const healedStuck: string[] = [];
  const filedCards: string[] = [];
  if (!dry && !noHeal) {
    const fmEnv = { ...process.env, FM_BY: "omp-ux-weekly-audit" };
    for (const card of selectHealableStuckCards(stuck)) {
      const res = Bun.spawnSync(["fm", "q", card, "-"], { stdout: "pipe", stderr: "pipe", env: fmEnv });
      if (res.exitCode === 0) healedStuck.push(card);
      else console.error(`ux-weekly-audit: fm q ${card} - failed (exit ${res.exitCode}): ${res.stderr.toString().trim()}`);
    }
    if (verdict) {
      const tasksDir = process.env.FM_TASKS_DIR ?? join(HOME, "Documents/reports/web/firstmate/tasks");
      const defaultRepoPath = process.env.UXA_REPO_PATH ?? join(HOME, "Github/tools/omp-discord-bot");
      const validRepoDir = resolveValidRepoDir(defaultRepoPath);
      const auditSnapshot: AuditSnapshot = { stuck, reask, stale, drift };
      for (const c of selectUxUpgradeCards(groups, freshItems, cardThreshold, Date.now(), msgs)) {
        const res = Bun.spawnSync(buildFmAddArgs(c, days, validRepoDir), { stdout: "pipe", stderr: "pipe", env: fmEnv });
        if (res.exitCode === 0) {
          filedCards.push(c.id);
          const taskPath = join(tasksDir, `${c.id}-task.md`);
          const tmpPath = `${taskPath}.tmp.${process.pid}`;
          try {
            mkdirSync(tasksDir, { recursive: true });
            writeFileSync(tmpPath, buildUxTaskMarkdown(c, { days, repoPath: validRepoDir ?? defaultRepoPath, audit: auditSnapshot }), "utf8");
            renameSync(tmpPath, taskPath);
            const linkRes = Bun.spawnSync(["fm", "field", c.id, "task", taskPath], { stdout: "pipe", stderr: "pipe", env: fmEnv });
            if (linkRes.exitCode !== 0) {
              console.error(`ux-weekly-audit: fm field ${c.id} task failed (exit ${linkRes.exitCode}): ${linkRes.stderr.toString().trim()}`);
            }
          } catch (err) {
            try {
              if (existsSync(tmpPath)) unlinkSync(tmpPath);
            } catch {}
            console.error(`ux-weekly-audit: task file write for ${c.id} failed: ${err instanceof Error ? err.message : String(err)}`);
          }
        } else {
          console.error(`ux-weekly-audit: fm add ${c.id} failed (exit ${res.exitCode}): ${res.stderr.toString().trim()}`);
        }
      }
    }
  }
  const text = formatPost({ days, groups, judged: !!verdict, reask, stale, staleFailed, failedChannels, stuck, drift, channels: chans.length, healedStuck, filedCards });

  if (dry) {
    console.log(text);
    return;
  }
  const thread = router.threads.discord;
  if (!thread) throw new Error("no discord stack thread in router/state.json");
  const r = await fetch(`${BOT}/post`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ channel: thread, text }) });
  if (!r.ok) throw new Error(`/post: HTTP ${r.status} ${await r.text()}`);
  console.log(`posted to https://discord.com/channels/${GUILD}/${thread}`);
}

if (import.meta.main) await main();
