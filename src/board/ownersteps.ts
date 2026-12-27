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
export type SignInLock = { host: string; op: string; attempt: string; pane: string; where?: SignInPlace; tsMs: number; expiresMs: number };
/** The names the owner sees in the Heeler phone app (never Herdr ids). */
export type SignInPlace = { machine?: string; workspace?: string; tab?: string; pane?: string };

const SNAPSHOT_MARK = "@@herdr-snapshot@@";
/** Shell command for `parseLocks`: the lock files; with a sign-in open also the host name (its name in Heeler) and the Herdr names. */
export const LOCKS_CMD = `l=$(cat ~/.local/state/auth-pane/*.lock 2>/dev/null); [ -n "$l" ] && { printf '%s\\n${SNAPSHOT_MARK}%s\\n' "$l" "$(uname -n)"; PATH="$HOME/.local/bin:$PATH" timeout 5 herdr api snapshot 2>/dev/null; }; true`;

/** One name for a Discord code span, without backticks, line breaks and Herdr ids (`wB:p40K`). */
function shownName(v: unknown): string | undefined {
  const t = typeof v === "string" ? v.replace(/\bw\w+:[pt]\w+/g, "").replace(/[`\s\p{Cc}\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]+/gu, " ").trim() : "";
  return t ? [...t].slice(0, 80).join("") : undefined;
}

type Named = { pane_id?: string; tab_id?: string; workspace_id?: string; label?: string | null };
/** Host name line and `herdr api snapshot` → the names of one pane; only the machine when Herdr did not answer or the pane is gone. */
function placeOf(out: string): (pane: string) => SignInPlace {
  const [host = "", snapshot = ""] = out.split("\n", 2);
  const machine = shownName(host);
  let s: { panes?: Named[]; tabs?: Named[]; workspaces?: Named[] } | undefined;
  try { s = (JSON.parse(snapshot) as { result?: { snapshot?: typeof s } }).result?.snapshot; } catch { /* no names */ }
  return (id) => {
    const p = s?.panes?.find((x) => x.pane_id === id);
    if (!p) return { machine };
    return {
      machine,
      workspace: shownName(s?.workspaces?.find((x) => x.workspace_id === p.workspace_id)?.label),
      tab: shownName(s?.tabs?.find((x) => x.tab_id === p.tab_id)?.label),
      pane: shownName(p.label),
    };
  };
}

function signInText(l: SignInLock): string {
  const w = l.where, machine = w?.machine ?? l.host;
  const path = [`machine \`${machine}\``, w?.workspace && `workspace \`${w.workspace}\``, w?.tab && `tab \`${w.tab}\``, w?.pane && `pane \`${w.pane}\``].filter(Boolean).join(" → ");
  const find = w?.tab ? "" : " (the tab name could not be read; look for the pane with 🔐 in its name)";
  return `🔐 **Sign-in is open:** \`${l.op}\` on ${machine}. Finish it in Heeler: ${path}${find}. It closes by itself <t:${Math.floor(l.expiresMs / 1000)}:R>.`;
}

/** Output of `LOCKS_CMD`: lock files one after another (each is one flat JSON object), then the Herdr snapshot. */
export function parseLocks(host: string, out: string): SignInLock[] {
  const [text = "", snapshot = ""] = out.split(SNAPSHOT_MARK);
  const place = placeOf(snapshot);
  return (text.match(/\{[^{}]*\}/g) ?? []).flatMap((t) => {
    try {
      const d = JSON.parse(t) as Partial<SignInLock>;
      return typeof d.op === "string" && typeof d.attempt === "string" && typeof d.tsMs === "number" && typeof d.expiresMs === "number"
        ? [{ host, op: d.op, attempt: d.attempt, pane: String(d.pane ?? "?"), where: place(String(d.pane)), tsMs: d.tsMs, expiresMs: d.expiresMs }] : [];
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
        const old = this.recs.get(k);
        if (old && (old.where?.tab || !l.where?.tab)) continue;
        if (old) { // Herdr did not answer when the line was posted; add the names now
          this.recs.set(k, { ...old, where: l.where });
          changed = true;
          await this.d.edit(old, signInText(l)).catch((e: Error) => this.d.log(`sign-in line ${old.messageId}: ${e.message}`));
          continue;
        }
        const m = await this.d.send(signInText(l));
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
