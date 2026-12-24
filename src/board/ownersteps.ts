/**
 * Card needsyou-catch-all-questions (owner 2026-12-23): live owner steps that are no ask menu, one row each on Needs you:
 * Approve buttons, secret forms, copy pages, questions that wait in a Herdr pane, and open sign-ins (auth-pane).
 */
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import type { OwnerStep } from "./needsyou.ts";

type Form = { name: string; channelId?: string; messageId?: string; createdAt: number };
type PaneEntry = { tab: string; channelId: string; archived?: boolean; wait?: { msgId?: string; ts: number; question?: string; ask?: { question: string } } };

export type StepSources = {
  guildId: string;
  /** True for channels whose text must not reach the board (trading). */
  hidden: (channelId: string) => boolean;
  approvals: { id: string; channelId: string; messageId: string; reason?: string; createdAt: number }[];
  secrets: Form[];
  pickups: Form[];
  panes: PaneEntry[];
  signins: OwnerStep[];
};

export function ownerStepRows(s: StepSources): OwnerStep[] {
  const link = (ch: string, id: string) => `https://discord.com/channels/${s.guildId}/${ch}/${id}`;
  const form = (kind: "secret" | "copy", text: string) => (f: Form): OwnerStep[] =>
    f.messageId && f.channelId ? [{ id: f.messageId, kind, label: `${text}: ${f.name}`, link: link(f.channelId, f.messageId), createdAt: f.createdAt }] : [];
  return [
    ...s.approvals.map((a): OwnerStep => ({ id: a.messageId, kind: "approve", label: `Approve ${a.id}${a.reason && !s.hidden(a.channelId) ? `: ${a.reason}` : ""}`, link: link(a.channelId, a.messageId), createdAt: a.createdAt })),
    ...s.secrets.flatMap(form("secret", "Enter a secret")),
    ...s.pickups.flatMap(form("copy", "Copy a secret")),
    ...s.panes.flatMap((p): OwnerStep[] => p.wait?.msgId && !p.archived
      ? [{ id: p.wait.msgId, kind: "pane", label: `Terminal question in ${p.tab}${s.hidden(p.channelId) ? "" : `: ${p.wait.ask?.question ?? p.wait.question ?? ""}`}`, link: link(p.channelId, p.wait.msgId), createdAt: p.wait.ts }] : []),
    ...s.signins,
  ];
}

/** The channels of these Approve requests and pane questions whose text may reach the board; `canShow` runs once per channel. */
export async function shownChannels(s: Pick<StepSources, "approvals" | "panes">, canShow: (channelId: string) => Promise<boolean>): Promise<Set<string>> {
  const ids = [...new Set([...s.approvals, ...s.panes.filter((p) => p.wait?.msgId && !p.archived)].map((x) => x.channelId))];
  const ok = await Promise.all(ids.map(canShow));
  return new Set(ids.filter((_, i) => ok[i]));
}

/** One open auth-pane sign-in (~/.local/state/auth-pane/<op>.lock). */
export type SignInLock = { host: string; op: string; attempt: string; pane: string; tsMs: number; expiresMs: number };

/** Lock files printed one after another (`cat *.lock`); each is one flat JSON object. */
export function parseLocks(host: string, text: string): SignInLock[] {
  return (text.match(/\{[^{}]*\}/g) ?? []).flatMap((t) => {
    try {
      const d = JSON.parse(t) as Partial<SignInLock>;
      return typeof d.op === "string" && typeof d.attempt === "string" && typeof d.tsMs === "number" && typeof d.expiresMs === "number"
        ? [{ host, op: d.op, attempt: d.attempt, pane: String(d.pane ?? "?"), tsMs: d.tsMs, expiresMs: d.expiresMs }] : [];
    } catch { return []; }
  });
}

type SignInRec = SignInLock & { channelId: string; messageId: string; link: string };
export type SignInDeps = {
  file: string;
  /** Open locks per host; a host that could not be read is absent, so its rows stay until they expire. */
  read: () => Promise<Map<string, SignInLock[]>>;
  send: (text: string) => Promise<{ channelId: string; messageId: string; link: string } | null>;
  edit: (r: { channelId: string; messageId: string }, text: string) => Promise<void>;
  log: (s: string) => void;
  now?: () => number;
};

/** Posts one line per open sign-in (the row opens it) and closes the line when the sign-in ends. */
export class SignInWatch {
  private recs = new Map<string, SignInRec>();
  private busy = false;
  constructor(private d: SignInDeps) {
    try { for (const r of JSON.parse(readFileSync(d.file, "utf8")) as SignInRec[]) this.recs.set(this.key(r), r); } catch { /* none yet */ }
  }
  private key(l: SignInLock): string { return `${l.host}|${l.op}|${l.attempt}`; }
  private now(): number { return (this.d.now ?? Date.now)(); }
  private save(): void {
    writeFileSync(`${this.d.file}.tmp`, JSON.stringify([...this.recs.values()]));
    renameSync(`${this.d.file}.tmp`, this.d.file);
  }
  /** True when the open sign-ins changed. */
  async sync(): Promise<boolean> {
    if (this.busy) return false;
    this.busy = true;
    let changed = false;
    try {
      const got = await this.d.read();
      const now = this.now();
      const open = new Map([...got.values()].flat().filter((l) => l.expiresMs > now).map((l) => [this.key(l), l]));
      for (const [k, l] of open) {
        if (this.recs.has(k)) continue;
        const m = await this.d.send(`🔐 **Sign-in is open:** \`${l.op}\` on ${l.host}. Finish it in the 🔐 Herdr pane \`${l.pane}\`. It closes by itself <t:${Math.floor(l.expiresMs / 1000)}:R>.`);
        if (!m) continue; // tried again at the next sync
        this.recs.set(k, { ...l, ...m });
        changed = true;
      }
      for (const [k, r] of this.recs) {
        if (open.has(k) || (!got.has(r.host) && r.expiresMs > now)) continue;
        this.recs.delete(k);
        changed = true;
        await this.d.edit(r, `✅ Sign-in closed: \`${r.op}\` on ${r.host}.`).catch((e: Error) => this.d.log(`sign-in line ${r.messageId}: ${e.message}`));
      }
      if (changed) this.save();
    } finally { this.busy = false; }
    return changed;
  }
  steps(): OwnerStep[] {
    const now = this.now();
    return [...this.recs.values()].filter((r) => r.expiresMs > now).map((r) => ({ id: r.messageId, kind: "signin", label: `Sign in: ${r.op} on ${r.host}`, link: r.link, createdAt: r.tsMs }));
  }
}
