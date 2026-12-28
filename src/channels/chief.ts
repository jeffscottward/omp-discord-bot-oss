// "Send to Chief" (owner-only button on paste blocks). User decision 2026-10-12: deliver the
// block to the interactive Chief pane, the one exception to "never type into panes", and only
// when it is safe:
//   1. Chief's omp is not working: `herdr agent get` reports idle/done AND the session JSONL's
//      last turn entry is a completed assistant turn (stopReason "stop");
//   2. its input box is empty: `herdr agent read --source visible --lines 6` (bottom of the screen
//      only: status bar + editor), checked in memory, never logged or posted. Anything that does
//      not match the known empty-editor layout is refused.
// Both are checked when the button is pressed and again immediately before `herdr agent prompt`.
// Only the configured Chief pane (tab label CHIEF or Chief, omp agent) is ever a target.
import { spawnSync } from "node:child_process";
import { isChiefName } from "../core/chief.ts";
import { appendFileSync, closeSync, fstatSync, mkdirSync, openSync, readSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { STATE_DIR } from "../config.ts";

export const CHIEF_PANE = process.env.OMP_BOT_CHIEF_PANE ?? "wB:p3D";
export const SEND_BUTTON_ID = "mc-send";
/** Ids of this button, also on messages from before the rename. */
export const SEND_BUTTON_IDS: readonly string[] = ["fm-send", "mc-send"];
export const BUSY_TEXT = "Chief is busy or you are typing — try again";
export const SENT_LABEL = "[Sent from Discord by the owner via button]";
const DELIVERY_LOG = join(STATE_DIR, "chief-deliveries.jsonl");
const SESSIONS_ROOT = join(homedir(), ".omp", "agent", "sessions");
const MAX_BLOCK = 60_000;
const TAIL_BYTES = 256 * 1024;
const REPEAT_MS = 30_000;

export type Check = { ok: true } | { ok: false; reason: string };
type Herdr = (args: string[]) => { code: number; out: string };

/** Parse `herdr agent get <pane>` for an omp pane's session file and status without requiring idle/done. */
export function parseAgentPane(raw: string, pane: string): { ok: true; sessionFile: string; tabId: string; status: string } | { ok: false; reason: string } {
  let a: Record<string, unknown>;
  try {
    a = JSON.parse(raw).result.agent;
  } catch {
    return { ok: false, reason: "Chief pane not found" };
  }
  if (a?.pane_id !== pane || a.agent !== "omp") return { ok: false, reason: "Chief pane is not an omp agent" };
  const s = a.agent_session as { kind?: string; value?: unknown } | undefined;
  if (s?.kind !== "path" || typeof s.value !== "string" || !s.value.endsWith(".jsonl") || !s.value.startsWith(`${SESSIONS_ROOT}/`))
    return { ok: false, reason: "no session file" };
  return { ok: true, sessionFile: s.value, tabId: String(a.tab_id ?? ""), status: String(a.agent_status ?? "unknown") };
}

/** `herdr agent get <pane>` → the pane's session file, if it is an idle omp agent on that pane. */
export function agentState(raw: string, pane: string): { ok: true; sessionFile: string; tabId: string } | { ok: false; reason: string } {
  const p = parseAgentPane(raw, pane);
  if (!p.ok) return p;
  if (p.status !== "idle" && p.status !== "done") return { ok: false, reason: `agent ${p.status}` };
  return { ok: true, sessionFile: p.sessionFile, tabId: p.tabId };
}

/** `herdr tab get <tab>` → true when it is the main tab ("CHIEF", or the older "Chief"). */
export function isChiefTab(raw: string): boolean {
  try {
    return isChiefName(JSON.parse(raw).result.tab.label);
  } catch {
    return false;
  }
}

/** Entries OMP appends after a finished turn that do not start a new one. */
const AFTER_TURN: Record<string, true> = {
  model_usage: true,
  title: true,
  title_change: true,
  thinking_level_change: true,
  model_change: true,
  service_tier_change: true,
  "custom:todo_hud_state": true,
  "custom:session_exit": true,
  "custom:date-cwd-reminder": true,
  "custom:system-prompt-digest": true,
  credential_pin: true,
  mode_change: true,
  "custom_message:advisor": true,
  "custom_message:eval-state-context": true,
  "custom:session_activation": true,
};

/** Session tail: the last turn entry must be a completed assistant turn. */
export function sessionIdle(tail: string): Check {
  if (!tail.endsWith("\n")) return { ok: false, reason: "session is being written" };
  const lines = tail.split("\n").filter((l) => l.trim());
  // The first line of a tail read may be cut; it is only parsed if nothing after it decides.
  for (let i = lines.length - 1; i >= 0; i--) {
    let e: { type?: string; customType?: string; message?: { role?: string; stopReason?: string } };
    try {
      e = JSON.parse(lines[i]!);
    } catch {
      return { ok: false, reason: "session unreadable" };
    }
    const kind = e.customType ? `${e.type}:${e.customType}` : String(e.type);
    if (AFTER_TURN[kind]) continue;
    // Owner 2026-11-25 (card stopped-job-resume): a turn the owner stopped (Esc -> "aborted") is finished too; without
    // this the queued correction waited forever on "turn in progress". "error" stays busy: OMP may auto-retry it.
    const stop = e.message?.stopReason;
    if (e.type === "message" && e.message?.role === "assistant" && (stop === "stop" || stop === "aborted")) return { ok: true };
    // Card stopped-job-resume: background results that arrive after a Stop do not start a turn. Walk back over only
    // async-result and after-turn entries; idle only when the first other entry is an aborted assistant message.
    if (kind === "custom_message:async-result") {
      for (let j = i - 1; j >= 0; j--) {
        let p: typeof e;
        try { p = JSON.parse(lines[j]!); } catch { break; }
        const pk = p.customType ? `${p.type}:${p.customType}` : String(p.type);
        if (AFTER_TURN[pk] || pk === "custom_message:async-result") continue;
        if (p.type === "message" && p.message?.role === "assistant" && p.message.stopReason === "aborted") return { ok: true };
        break;
      }
    }
    return { ok: false, reason: "turn in progress" };
  }
  return { ok: false, reason: "no completed turn" };
}

// Single-line OMP Powerline status bar (standard or narrow-clipped on mobile Heeler cols=52).
const STATUS_BAR_RE = /^\ue0b6.*(?:\ue0b0|\ue0b1)/;
// Continuation line when a narrow pane wraps the Powerline status bar across two rows.
const STATUS_CONT_RE = /(?:\ue0b0|\ue0b1|─\d+%)/;
/** Right-aligned hint OMP shows in an empty editor while background/idle agents exist (2+ spaces on narrow panes). */
const EMPTY_HINT_RE = /^\s{2,}(?:←\s*)*to see \d+ (?:(?:running|idle|background)\s+)?agents?\s*$/;
/** OMP extension footer badges rendered below the ╰─ editor line (not user-typed draft text). */
const EDITOR_FOOTER_RE = /^\s*●\s+ADHD\s+(?:ON|OFF)\s*$/;
/** OMP idle glyph in status bar (󰵗) and working Braille spinners. */
const IDLE_GLYPH_RE = /\u{f0d57}/u;
const SPINNER_RE = /[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/;

function statusBarText(lines: string[], editorIdx: number): string | null {
  if (editorIdx < 1) return null;
  const prev = lines[editorIdx - 1]!;
  if (STATUS_BAR_RE.test(prev)) return prev;
  if (editorIdx >= 2 && lines[editorIdx - 2]!.startsWith("\ue0b6") && STATUS_CONT_RE.test(prev)) {
    return `${lines[editorIdx - 2]!}${prev}`;
  }
  return null;
}

// eslint-disable-next-line no-control-regex
const ANSI_CSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
// eslint-disable-next-line no-control-regex
const ANSI_TOKEN_RE = /\x1b\[([0-9;]*)m|\x1b\[[0-9;?]*[ -/]*[@-~]/g;

function stripAnsi(s: string): string {
  return s.replace(ANSI_CSI_RE, "");
}

/**
 * True when every non-whitespace character in the raw ANSI editor content (after "╰─", including
 * wrapped continuation lines) is styled in OMP's dimmed/muted ghost-suggestion color (e.g.
 * SGR 2, 90, 256-color gray 238..248, or 24-bit muted gray such as #5f6673). Unstyled/default
 * foreground or bright text (real user draft) returns false.
 */
function isGhostOnlyAnsi(rawChunks: string[]): boolean {
  let dim = false;
  let mutedFg = false;
  let sawText = false;
  for (const chunk of rawChunks) {
    ANSI_TOKEN_RE.lastIndex = 0;
    let pos = 0;
    for (let m = ANSI_TOKEN_RE.exec(chunk); m !== null; m = ANSI_TOKEN_RE.exec(chunk)) {
      const seg = chunk.slice(pos, m.index);
      if (seg.trim()) {
        if (!dim && !mutedFg) return false;
        sawText = true;
      }
      if (m[1] !== undefined) {
        const codes = m[1] === "" ? [0] : m[1].split(";").map((x) => Number.parseInt(x || "0", 10));
        for (let k = 0; k < codes.length; k++) {
          const c = codes[k]!;
          if (c === 0) {
            dim = false;
            mutedFg = false;
          } else if (c === 2) {
            dim = true;
          } else if (c === 22) {
            dim = false;
          } else if (c === 39) {
            mutedFg = false;
          } else if (c === 90) {
            mutedFg = true;
          } else if ((c >= 30 && c <= 37) || (c >= 91 && c <= 97)) {
            mutedFg = false;
          } else if (c === 38) {
            if (codes[k + 1] === 5 && codes[k + 2] !== undefined) {
              const n = codes[k + 2]!;
              mutedFg = n >= 238 && n <= 248;
              k += 2;
            } else if (codes[k + 1] === 2 && codes[k + 4] !== undefined) {
              const r = codes[k + 2]!;
              const g = codes[k + 3]!;
              const b = codes[k + 4]!;
              const hi = Math.max(r, g, b);
              const lo = Math.min(r, g, b);
              mutedFg = hi <= 140 && hi - lo <= 35;
              k += 4;
            }
          } else if (c === 48 || c === 58) {
            if (codes[k + 1] === 5 && codes[k + 2] !== undefined) {
              k += 2;
            } else if (codes[k + 1] === 2 && codes[k + 4] !== undefined) {
              k += 4;
            }
          }
        }
      }
      pos = ANSI_TOKEN_RE.lastIndex;
    }
    const tail = chunk.slice(pos);
    if (tail.trim()) {
      if (!dim && !mutedFg) return false;
      sawText = true;
    }
  }
  return sawText;
}

/** True when OMP's own rendered status bar above ╰─ shows its idle icon (󰵗) and no working spinner. */
export function statusBarIdle(screen: string): boolean {
  const lines = stripAnsi(screen).replace(/\r/g, "").replace(/\n+$/, "").split("\n");
  let i = lines.length - 1;
  while (i >= 0 && !lines[i]!.startsWith("╰─")) i--;
  const bar = statusBarText(lines, i);
  return Boolean(bar && IDLE_GLYPH_RE.test(bar) && !SPINNER_RE.test(bar));
}

/**
 * Bottom lines of the pane (`--source visible [--ansi]`): OMP's status bar, then the editor whose
 * first line starts with "╰─". Empty means nothing after "╰─" (or only the known right-aligned
 * hint or OMP's dimmed ANSI ghost-text suggestion) and nothing non-ghost below it.
 */
export function editorEmpty(screen: string): Check {
  const rawLines = screen.replace(/\r/g, "").replace(/\n+$/, "").split("\n");
  const lines = rawLines.map(stripAnsi);
  let i = lines.length - 1;
  while (i >= 0 && !lines[i]!.startsWith("╰─")) i--;
  if (statusBarText(lines, i) === null) return { ok: false, reason: "input box not recognized" };
  const rest = lines[i]!.slice(2);
  const belowRaw = rawLines.slice(i + 1).filter((raw) => !EDITOR_FOOTER_RE.test(stripAnsi(raw)));
  const below = belowRaw.map(stripAnsi);
  if ((!rest.trim() || EMPTY_HINT_RE.test(rest)) && !below.some((l) => l.trim())) return { ok: true };
  // OMP 19.1.0 renders AI-generated next-prompt ghost suggestions in muted gray ANSI inside ╰─.
  const rawLine = rawLines[i]!;
  const pIdx = rawLine.indexOf("╰─");
  if (pIdx >= 0 && isGhostOnlyAnsi([rawLine.slice(pIdx + 2), ...belowRaw])) return { ok: true };
  return { ok: false, reason: "input box not empty" };
}

function readTail(file: string): string | null {
  try {
    const fd = openSync(file, "r");
    try {
      const size = fstatSync(fd).size;
      const len = Math.min(size, TAIL_BYTES);
      const buf = Buffer.alloc(len);
      readSync(fd, buf, 0, len, size - len);
      return buf.toString("utf8");
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
}

function defaultHerdr(args: string[]): { code: number; out: string } {
  const r = spawnSync("herdr", args, { encoding: "utf8", timeout: 10_000 });
  return { code: r.status ?? 1, out: r.stdout ?? "" };
}

export interface SenderDeps {
  herdr?: Herdr;
  readTail?: (file: string) => string | null;
  log?: (...a: unknown[]) => void;
  pane?: string;
  logFile?: string;
  now?: () => number;
}

export class ChiefSender {
  private readonly herdr: Herdr;
  private readonly tail: (file: string) => string | null;
  private readonly log: (...a: unknown[]) => void;
  readonly pane: string;
  private readonly logFile: string;
  private readonly now: () => number;
  private readonly lastSent = new Map<string, number>();

  constructor(deps: SenderDeps = {}) {
    this.herdr = deps.herdr ?? defaultHerdr;
    this.tail = deps.readTail ?? readTail;
    this.log = deps.log ?? (() => {});
    this.pane = deps.pane ?? CHIEF_PANE;
    this.logFile = deps.logFile ?? DELIVERY_LOG;
    this.now = deps.now ?? Date.now;
  }

  /** Both guards: not working (herdr + session JSONL) and an empty input box. */
  check(): Check {
    const st = agentState(this.herdr(["agent", "get", this.pane]).out, this.pane);
    if (!st.ok) return st;
    if (!isChiefTab(this.herdr(["tab", "get", st.tabId]).out)) return { ok: false, reason: "pane is not in the Chief tab" };
    const tail = this.tail(st.sessionFile);
    if (tail === null) return { ok: false, reason: "session unreadable" };
    const idle = sessionIdle(tail);
    if (!idle.ok) return idle;
    const screen = this.herdr(["agent", "read", this.pane, "--source", "visible", "--lines", "6", "--ansi"]);
    if (screen.code !== 0) return { ok: false, reason: "input box unreadable" };
    return editorEmpty(screen.out);
  }

  /** Re-check immediately before sending, then submit the labelled block. Logs id/time, never content. */
  deliver(block: string, messageId: string): { ok: true; id: string } | { ok: false; reason: string } {
    const id = `mc-${this.now().toString(36)}`;
    const record = (status: string, reason?: string) => {
      try {
        mkdirSync(STATE_DIR, { recursive: true });
        appendFileSync(this.logFile, `${JSON.stringify({ id, at: new Date(this.now()).toISOString(), messageId, status, reason, chars: block.length })}\n`, { mode: 0o600 });
      } catch {}
      this.log(`chief-send ${id} msg=${messageId} ${status}${reason ? ` (${reason})` : ""}`);
    };
    if (!block.trim() || block.length > MAX_BLOCK) {
      record("refused", "empty or too long");
      return { ok: false, reason: "empty or too long" };
    }
    const prev = this.lastSent.get(messageId);
    if (prev && this.now() - prev < REPEAT_MS) {
      record("refused", "just sent");
      return { ok: false, reason: "this block was sent a moment ago" };
    }
    const c = this.check();
    if (!c.ok) {
      record("refused", c.reason);
      return c;
    }
    const r = this.herdr(["agent", "prompt", this.pane, `${SENT_LABEL}\n\n${block}`]);
    if (r.code !== 0) {
      record("failed", "herdr agent prompt failed");
      return { ok: false, reason: "herdr agent prompt failed" };
    }
    this.lastSent.set(messageId, this.now());
    record("delivered");
    return { ok: true, id };
  }
}

/** Owner-only: the button must be pressed by the owner, on one of the bridge's own messages, in the owner's server or DM. */
export function buttonAllowed(p: { userId: string; ownerId: string; guildId: string | null; ownGuildId: string; isDM: boolean; messageAuthorId: string; botId: string | undefined }): boolean {
  if (p.userId !== p.ownerId) return false;
  if (!p.botId || p.messageAuthorId !== p.botId) return false;
  return p.isDM ? p.guildId === null : p.guildId === p.ownGuildId;
}
