/**
 * Auto-decider log (card autogrind-auto-decider, owner 2026-11-19): decisions.jsonl in the bot data folder (0600), one
 * JSON line per auto-decision and per owner-gate verdict, plus decider-state.json (kill switch, last digest time).
 */
import { appendFileSync, chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface DecisionEntry {
  /** Ask set id for menus the bot decided or sent to the owner; "d-<ms>" for a session-made decision (/post `decided`). */
  id: string;
  at: number;
  channelId: string;
  card?: string;
  /**
   * "pick" / "delegate": the bot answered; "agent": a session decided and posted it; "owner": a hard gate kept the
   * owner menu (logged with `hit`, so the false-gate rate can be measured).
   */
  kind: "pick" | "delegate" | "agent" | "owner" | "repeat-warn";
  question: string;
  questionId?: string;
  options?: string[];
  choice: string;
  why: string;
  sources?: string[];
  /** "owner": the gate kind and the words that hit it. */
  gate?: string;
  hit?: string;
  /** Card gate-menu-auto-approve: this pick approved `card` (scripts/fm_gates.py gate_auto_approved reads it). */
  cardGate?: true;
  /** Normalised question (delegation repeat check). */
  key?: string;
  /** The 🤖 line with the Reverse button. */
  messageId?: string;
  /** Other messages the auto answer used (the answer turn's anchor: a relay note or the FIRSTMATE source). */
  otherIds?: string[];
  reversedAt?: number;
}

interface DeciderState {
  off?: boolean;
  digestAt?: number;
  /** Backlog + planned size at the last burn-down line (card backlog-burndown-autodecide). */
  burndownSize?: number;
}

export class DecisionLog {
  readonly file: string;
  private readonly stateFile: string;
  constructor(dir: string) {
    this.file = join(dir, "decisions.jsonl");
    this.stateFile = join(dir, "decider-state.json");
  }
  private cache: DecisionEntry[] | null = null;
  append(e: DecisionEntry): void {
    const fresh = !existsSync(this.file);
    appendFileSync(this.file, JSON.stringify(e) + "\n", { mode: 0o600 });
    if (fresh) chmodSync(this.file, 0o600);
    this.cache = null;
  }
  /** Every entry; a later line for the same id + question (a reversal) replaces the earlier one. */
  all(): DecisionEntry[] {
    if (this.cache) return this.cache;
    if (!existsSync(this.file)) return [];
    const by = new Map<string, DecisionEntry>();
    for (const line of readFileSync(this.file, "utf8").split("\n")) {
      if (!line.trim()) continue;
      try {
        const e = JSON.parse(line) as DecisionEntry;
        by.set(`${e.id}\u0000${e.questionId ?? e.question}`, e);
      } catch {
        // a torn last line after a crash: skip it
      }
    }
    this.cache = [...by.values()];
    return this.cache;
  }
  forSet(id: string): DecisionEntry[] {
    return this.all().filter((e) => e.id === id);
  }
  /** Mark every unreversed entry of a decision as reversed (appends newer lines). Returns the entries it marked. */
  markReversed(id: string, now = Date.now()): DecisionEntry[] {
    const out = this.forSet(id).filter((e) => !e.reversedAt && e.kind !== "owner").map((e) => ({ ...e, reversedAt: now }));
    for (const e of out) this.append(e);
    return out;
  }
  /** Record one more message an auto answer used (appends newer lines for the decision's entries). */
  addMessage(id: string, messageId: string): void {
    for (const e of this.forSet(id)) this.append({ ...e, otherIds: [...new Set([...(e.otherIds ?? []), messageId])] });
  }
  /** True when this message id belongs to an auto-decision (kit/bin/fm --owner-answer refuses those). */
  isDecisionMessage(messageId: string): boolean {
    return this.all().some((e) => e.kind !== "owner" && (e.messageId === messageId || e.otherIds?.includes(messageId)));
  }
  /**
   * The state, or null when the file exists but cannot be read (the caller treats that as "off": fail-closed).
   * A missing file is the default state (on).
   */
  state(): DeciderState | null {
    if (!existsSync(this.stateFile)) return {};
    try {
      const s = JSON.parse(readFileSync(this.stateFile, "utf8"));
      return s && typeof s === "object" && !Array.isArray(s) ? (s as DeciderState) : null;
    } catch {
      return null;
    }
  }
  private save(patch: DeciderState): void {
    const tmp = `${this.stateFile}.tmp`;
    // An unreadable state counts as off; a rewrite keeps it off unless the patch sets `off` itself.
    writeFileSync(tmp, JSON.stringify({ ...(this.state() ?? { off: true }), ...patch }), { mode: 0o600 });
    renameSync(tmp, this.stateFile);
  }
  /** Kill switch: true = every question goes to the owner again. An unreadable state file counts as off. */
  off(): boolean {
    const s = this.state();
    return s === null || s.off === true;
  }
  setOff(off: boolean): void {
    this.save({ off });
  }
  digestAt(): number | undefined {
    return this.state()?.digestAt;
  }
  setDigestAt(ms: number): void {
    this.save({ digestAt: ms });
  }
  burndownSize(): number | undefined {
    return this.state()?.burndownSize;
  }
  setBurndownSize(n: number): void {
    this.save({ burndownSize: n });
  }
}
