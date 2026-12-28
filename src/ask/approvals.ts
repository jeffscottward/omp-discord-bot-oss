// Approval manager (bridge side). For every `omp-approve` request it posts the exact command in the
// run's Discord thread, opens a dedicated "Approve <id>" Herdr tab on this machine running
// gate/approve.ts (AGENTS.md: created with OMP_AUTO_START=0 and --no-focus, plain shell verified
// with `herdr pane process-info`, never captured), then posts the receipt. `!deny <id>` and expiry
// cancel. Results are also handed to the next prompt of the same session.
import { ownerNtfy } from "../ops/ownerntfy.ts";
import { spawnSync } from "node:child_process";
import { rmSync } from "node:fs";
import { join, resolve } from "node:path";
import type { SendableChannels } from "discord.js";
import { APPROVAL_WORKSPACE, HOST_LABEL, QUEUE_DIR, trusted } from "../config.ts";
import { runFromButton } from "../../gate/run.ts";
import { JANITOR_LINES } from "./buttonjanitor.ts";
import type { LinkButton } from "../mirror/heeler.ts";
import {
  cancelEntry,
  ensureQueue,
  hashEntry,
  ID_RE,
  listPending,
  listPosted,
  readEntry,
  readReceipt,
  writePosted,
  type Entry,
  readPosted,
  type Posted,
  type Receipt,
} from "../../gate/queue.ts";

const REPO_DIR = resolve(import.meta.dir, "../..");
const SHELLS = new Set(["bash", "zsh", "sh", "fish", "dash"]);

export interface ApprovalDeps {
  /** Resolve a channel id to a sendable channel, only if it is one of the owner's private channels. */
  privateChannel: (id: string) => Promise<SendableChannels | null>;
  /** Returns the posted message id when known (card needsyou-no-dead-links: the request is a live owner step). */
  send: (ch: SendableChannels, text: string, links?: LinkButton[]) => Promise<void | { id: string }>;
  /** Trusted mode: post the request with an Approve button (custom id `approve:<id>`). Returns the
   *  button message's URL, so menus that ask the owner to approve can link to it (owner 2026-10-23). */
  sendApproval?: (ch: SendableChannels, text: string, id: string) => Promise<string | void>;
  /** Card ux-audit-f: called when a posted approval finishes (ran, denied, cancelled, expired) so its Discord buttons clear right away.
   *  For a withdrawn request (`r.withdrawn`): true = the request message now shows the reason, so the thread gets no extra line. */
  onClosed?: (p: Posted, r: Receipt) => Promise<boolean | void> | boolean | void;
  log: (...a: unknown[]) => void;
  queueDir?: string;
  herdr?: (args: string[]) => { code: number; out: string };
  /** Clock for the post retry backoff (tests). */
  now?: () => number;
  /** Trusted mode, where the Approve button works (default: the flag file, config.ts). Tests set it. */
  trusted?: () => boolean;
}

/** Wait before retry n (1-based) of a failed approval post: 10 s doubling, at most 5 min. */
export const postRetryDelayMs = (n: number): number => Math.min(300_000, 10_000 * 2 ** Math.max(0, n - 1));

const fence = (s: string) => s.replace(/```/g, "ˋˋˋ");
const sq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

function defaultHerdr(args: string[]): { code: number; out: string } {
  const r = spawnSync("herdr", args, { encoding: "utf8", timeout: 15_000 });
  return { code: r.status ?? 1, out: r.stdout ?? "" };
}

export function requestText(e: Entry): string {
  const mins = Math.round((e.expiresAt - Date.now()) / 60_000);
  return [
    `🔐 **Approval needed** \`${e.id}\` — this run asked for an action it has no capability for. Nothing has run.`,
    "```",
    fence(e.command),
    "```",
    `In: \`${e.cwd}\`${e.reason ? `\nReason given: ${e.reason}` : ""}`,
    `Open HEELER → terminal list → 'Approve ${e.id}' tab on ${HOST_LABEL}, check the command, enter your Omarchy password.`,
    `\`!deny ${e.id}\` here cancels. No expiry.`,
  ].join("\n");
}

/** Result of an Approve tap (Approvals.approveButton). */
export type ApproveResult = "started" | "gone" | "changed" | "expired" | "unknown" | "off";
/** Its receipt, "claimed" (approved, no result yet), or null (nothing on disk). */
export type ApproveOutcome = Receipt | "claimed" | null;

export const APPROVE_PREFIX = "approve:";
/** Owner 2026-11-08: a Deny button sits next to Approve; recommend-deny turns it green. */
export const DENY_PREFIX = "deny:";
/**
 * Approve/Deny buttons. Deny is red; `recommendDeny`: Deny comes first, green, "⛔ Deny (Recommended)", and Approve turns
 * grey (owner 2026-11-08, card deny-button: "a deny button that is also green and shows the deny flag in the button text").
 */
export function approvalButtons(id: string, recommendDeny = false): { id: string; label: string; style: "success" | "secondary" | "danger" }[] {
  return recommendDeny
    ? [{ id: `${DENY_PREFIX}${id}`, label: `⛔ Deny (Recommended) · ${id}`, style: "success" }, { id: `${APPROVE_PREFIX}${id}`, label: `Approve ${id}`, style: "secondary" }]
    : [{ id: `${APPROVE_PREFIX}${id}`, label: `Approve ${id}`, style: "success" }, { id: `${DENY_PREFIX}${id}`, label: `⛔ Deny ${id}`, style: "danger" }];
}
/** The line a denied approval message ends with (card deny-button). */
export const DENIED_LINE = "⛔ **Denied** by the owner (Deny button). Nothing ran.";

export function trustedRequestText(e: Entry): string {
  const mins = Math.round((e.expiresAt - Date.now()) / 60_000);
  return [
    `🔐 **Approval needed** \`${e.id}\` — nothing has run yet.`,
    "```",
    fence(e.command),
    "```",
    `In: \`${e.cwd}\`${e.reason ? `\nReason given: ${e.reason}` : ""}`,
    `Tap **Approve** to run it now (no password), or \`!deny ${e.id}\`. No expiry.`,
  ].join("\n");
}

export function receiptText(r: Receipt): string {
  if (r.status === "ran") {
    const out = r.output?.trim() ? `\n\`\`\`\n${fence(r.output.trim())}\n\`\`\`` : "";
    const how = r.detail.includes("Discord button") ? "ran" : "ran after password verification";
    return `${r.exitCode === 0 ? "✅" : "⚠️"} Approval \`${r.id}\` ${how}: ${r.detail}.${out}`;
  }
  return `🚫 Approval \`${r.id}\` ${r.status}: ${r.detail}. Nothing ran.`;
}

/**
 * Owner 2026-10-23: a menu that asks the owner to tap Approve must link to the message with the button.
 * Returns each still-pending approval id named in `text` whose button message URL is known.
 */
export function approvalLinks(text: string, posted: Iterable<Posted>, isPending: (id: string) => boolean): { id: string; url: string }[] {
  const out: { id: string; url: string }[] = [];
  // Check each known id (few at a time) as its own token: chunking the text could split an id.
  const named = (id: string) => ID_RE.test(id) && new RegExp(`(?<![A-Za-z0-9])${id}(?![A-Za-z0-9])`).test(text);
  for (const p of posted) if (p.url && named(p.id) && isPending(p.id)) out.push({ id: p.id, url: p.url });
  return out;
}

/** The line a closed request message ends with: the reason when the bot withdrew it. */
export function closedLine(r: Receipt | null): string {
  return r?.withdrawn ? `-# ⌛ Closed by the bot: ${r.detail}. Nothing ran.` : JANITOR_LINES.approval;
}

export class Approvals {
  readonly dir: string;
  private readonly herdr: (args: string[]) => { code: number; out: string };
  private readonly trusted: () => boolean;
  private readonly known = new Map<string, Posted>();
  private readonly results = new Map<string, string[]>();
  private readonly inflight = new Set<string>();
  private readonly retry = new Map<string, { n: number; at: number }>();
  private ticking = false;

  constructor(private readonly deps: ApprovalDeps) {
    this.dir = deps.queueDir ?? QUEUE_DIR;
    this.herdr = deps.herdr ?? defaultHerdr;
    this.trusted = deps.trusted ?? trusted;
    ensureQueue(this.dir);
    for (const p of listPosted(this.dir)) if (!p.resultPosted) this.known.set(p.id, p);
  }

  /** Called for each new queue entry (from the run's host-exec socket). */
  onRequest(e: Entry): void {
    void this.post(e).catch((err) => this.deps.log(`approval ${e.id}: post failed: ${(err as Error).message}`));
  }

  /** Results for the next prompt of this session (consumed). */
  takeResults(sessionKey: string): string[] {
    const r = this.results.get(sessionKey) ?? [];
    this.results.delete(sessionKey);
    return r;
  }

  private async post(e: Entry): Promise<void> {
    if (this.known.has(e.id) || this.inflight.has(e.id)) return;
    this.inflight.add(e.id);
    try {
      const ch = await this.deps.privateChannel(e.channelId);
      if (!ch) {
        cancelEntry(this.dir, e.id, "rejected", "the request did not come from one of the owner's private channels");
        this.deps.log(`approval ${e.id}: rejected (channel ${e.channelId} not private)`);
        return;
      }
      const posted: Posted = { id: e.id, hash: hashEntry(e) };
      this.known.set(e.id, posted);
      writePosted(this.dir, posted);
      // A failed first post must not leave the request "known" (tick() would never post it again, and the owner
      // would never see it): forget it, so the next tick retries.
      const unpost = (err: unknown): never => {
        this.known.delete(e.id);
        rmSync(join(this.dir, "posted", `${e.id}.json`), { force: true });
        throw err;
      };
      if (this.trusted() && this.deps.sendApproval) {
        const url = await this.deps.sendApproval(ch, trustedRequestText(e), e.id).catch(unpost);
        if (url) {
          posted.url = url;
          writePosted(this.dir, posted);
        }
        this.deps.log(`approval ${e.id}: posted with Discord button (trusted mode)`);
        return;
      }
      // Heeler links reach Agent panes only, so the button opens the rig's Console (see src/heeler.ts).
      const sent = await this.deps.send(ch, requestText(e)).catch(unpost);
      if (sent) posted.msgId = sent.id;
      const tab = this.openTab(e, posted.hash);
      Object.assign(posted, tab);
      writePosted(this.dir, posted);
      if (!tab.tabId) await this.deps.send(ch, `⚠️ Could not open the approval tab for \`${e.id}\` (${tab.error}). It stays pending until it expires or \`!deny ${e.id}\`.`);
      if (!this.deps.queueDir) {
        const lead = requestText(e).split("\n").find((l) => l.trim())?.trim() ?? "";
        ownerNtfy(`approval:${e.id}`, "approval", lead ? `Approve ${e.id}\n\n- ${lead}` : `Approve ${e.id}`, undefined, { log: this.deps.log });
      }

      this.deps.log(`approval ${e.id}: posted; tab ${tab.tabId ?? "none"}`);
    } finally {
      this.inflight.delete(e.id);
    }
  }

  /** Create the dedicated tab, verify a plain shell, start the approval script. */
  openTab(e: Entry, hash: string): { tabId?: string; paneId?: string; error?: string } {
    const ws = this.herdr(["workspace", "list"]);
    let workspace: string | undefined;
    try {
      const list = JSON.parse(ws.out).result.workspaces as { workspace_id: string; label: string }[];
      workspace = (list.find((w) => w.label === APPROVAL_WORKSPACE) ?? list[0])?.workspace_id;
    } catch {}
    if (!workspace) return { error: "no Herdr workspace" };
    const created = this.herdr(["tab", "create", "--workspace", workspace, "--cwd", e.cwd, "--label", `Approve ${e.id}`, "--env", "OMP_AUTO_START=0", "--no-focus"]);
    let tabId: string | undefined;
    let paneId: string | undefined;
    try {
      const r = JSON.parse(created.out).result;
      tabId = r.tab.tab_id;
      paneId = r.root_pane.pane_id;
    } catch {}
    if (!tabId || !paneId) return { error: "herdr tab create failed" };
    // Only start the script once the new pane runs a plain shell (not an auto-started agent).
    let ready = false;
    for (let i = 0; i < 40 && !ready; i++) {
      Bun.sleepSync(250);
      try {
        const info = JSON.parse(this.herdr(["pane", "process-info", "--pane", paneId]).out).result.process_info;
        const fg = info.foreground_processes as { name: string; argv: string[] }[];
        ready = fg.length === 1 && SHELLS.has(fg[0]!.name) && info.shell_pid === info.foreground_process_group_id;
      } catch {}
    }
    if (!ready) {
      this.herdr(["tab", "close", tabId]);
      return { error: "the new pane did not show a plain shell" };
    }
    const cmd = `exec ${sq(process.execPath)} ${sq(`${REPO_DIR}/gate/approve.ts`)} ${sq(this.dir)} ${e.id} ${hash}`;
    if (this.herdr(["pane", "run", paneId, cmd]).code !== 0) {
      this.herdr(["tab", "close", tabId]);
      return { error: "herdr pane run failed" };
    }
    return { tabId, paneId };
  }

  private closeTab(p: Posted): void {
    if (p.tabId) this.herdr(["tab", "close", p.tabId]);
  }

  /** Pending approvals named in `text`, with the URL of their Approve button message. */
  /** Card needsyou-no-dead-links: Discord message ids of still-pending Approve buttons (live owner steps). */
  pendingMessageIds(now = Date.now()): string[] {
    return [...this.known.values()].filter((p) => !p.resultPosted && (readEntry(this.dir, "pending", p.id)?.expiresAt ?? 0) >= now)
      .map((p) => p.msgId ?? /\/(\d+)\/?$/.exec(p.url ?? "")?.[1] ?? "").filter(Boolean);
  }

  /** Card needsyou-catch-all-questions: pending requests with a posted message, one Needs-you row each. */
  pendingSteps(now = Date.now()): { id: string; channelId: string; messageId: string; reason?: string; createdAt: number }[] {
    return [...this.known.values()].flatMap((p) => {
      const e = p.resultPosted ? null : readEntry(this.dir, "pending", p.id);
      const m = /\/(\d+)\/(\d+)\/?$/.exec(p.url ?? "");
      const messageId = p.msgId ?? m?.[2];
      return e && e.expiresAt >= now && messageId ? [{ id: p.id, channelId: m?.[1] ?? e.channelId, messageId, reason: e.reason, createdAt: e.createdAt }] : [];
    });
  }

  /** The request still waits for the owner (not approved, denied, cancelled or expired). */
  isPending(id: string): boolean {
    if (!ID_RE.test(id)) return false;
    const e = readEntry(this.dir, "pending", id);
    return !!e && Date.now() <= e.expiresAt;
  }

  pendingLinks(text: string): { id: string; url: string }[] {
    return approvalLinks(text, this.known.values(), (id) => this.isPending(id));
  }

  /** Trusted mode: the owner tapped Approve. */
  approveButton(id: string, by: string): ApproveResult {
    if (!this.trusted()) return "off";
    if (!ID_RE.test(id)) return "unknown";
    const p = this.known.get(id);
    if (!p) return "unknown";
    const r = runFromButton(this.dir, id, p.hash, by);
    if (r.state === "expired") cancelEntry(this.dir, id, "expired", "not approved");
    void r.done?.catch((err) => this.deps.log(`approval ${id}: run failed: ${(err as Error).message}`));
    return r.state;
  }

  /** What the queue files say about a request that is no longer pending; also after `known` forgot it. */
  outcome(id: string): ApproveOutcome {
    return readReceipt(this.dir, id) ?? (readEntry(this.dir, "claimed", id) ? "claimed" : null);
  }

  /** Posted message link of a pending request (for recommend-deny). */
  postedUrl(id: string): string | undefined {
    // From disk too: requests posted before the last bot restart (owner 2026-11-10).
    return this.known.get(id)?.url ?? readPosted(this.dir, id)?.url;
  }

  /** `!deny <id>` / CLI cancel ("cancelled"); the ⛔ Deny button records the owner's decision as "denied" (card deny-button). */
  deny(id: string, by: string, status: "cancelled" | "denied" = "cancelled"): "cancelled" | "running" | "unknown" {
    if (!ID_RE.test(id)) return "unknown";
    if (!readEntry(this.dir, "pending", id)) return readEntry(this.dir, "claimed", id) ? "running" : "unknown";
    if (!cancelEntry(this.dir, id, status, status === "denied" ? `by ${by}` : `cancelled by ${by}`)) return "running";
    const p = this.known.get(id);
    if (p) this.closeTab(p);
    return "cancelled";
  }

  /**
   * Card triage-approvals-close-when-over: the bot closes a request nobody needs any more. It never runs; the next
   * tick shows `reason` to the owner. False when it is no longer pending (e.g. the owner tapped Approve first).
   */
  withdraw(id: string, reason: string): boolean {
    return cancelEntry(this.dir, id, "cancelled", reason, true);
  }

  /**
   * A failed post is retried with backoff, and it never stops the tick: entries after it and the receipt loop still
   * run (review 2026-10-25: an uncaught throw here blocked every later approval and receipt for up to 30 min).
   */
  private async postWithRetry(e: Entry): Promise<void> {
    const now = this.deps.now?.() ?? Date.now();
    const r = this.retry.get(e.id);
    if (r && now < r.at) return;
    try {
      await this.post(e);
      this.retry.delete(e.id);
    } catch (err) {
      const n = (r?.n ?? 0) + 1;
      this.retry.set(e.id, { n, at: now + postRetryDelayMs(n) });
      this.deps.log(`approval ${e.id}: post failed (try ${n}), next try in ${postRetryDelayMs(n) / 1000} s: ${(err as Error)?.message ?? err}`);
    }
  }

  /** Poll: post new entries (e.g. after a restart), receipts and expiries. */
  async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
    for (const id of listPending(this.dir)) {
      const e = readEntry(this.dir, "pending", id);
      if (!e) continue;
      if (Date.now() > e.expiresAt) cancelEntry(this.dir, id, "expired", "not approved");
      else if (!this.known.has(id)) await this.postWithRetry(e);
    }
    for (const p of [...this.known.values()]) {
      const r = readReceipt(this.dir, p.id);
      if (!r) continue;
      const e = readEntry(this.dir, "claimed", p.id) ?? readEntry(this.dir, "closed", p.id);
      if (r.status !== "ran") this.closeTab(p);
      const ch = e ? await this.deps.privateChannel(e.channelId) : null;
      // A withdrawn request says why on its own message; a thread line would open an old archived thread again.
      if (ch && !r.withdrawn) await this.deps.send(ch, receiptText(r));
      let shown: boolean | void = false;
      if (this.deps.onClosed) {
        try {
          shown = await this.deps.onClosed(p, r);
        } catch (err) {
          this.deps.log(`approval ${p.id}: close-button cleanup failed: ${(err as Error).message}`);
        }
      }
      if (ch && r.withdrawn && !shown) await this.deps.send(ch, receiptText(r));
      if (e) {
        const list = this.results.get(e.sessionKey) ?? [];
        list.push(`${p.id}: \`${e.command.slice(0, 300)}\` → ${r.status} (${r.detail})${r.output ? `\n${r.output.slice(0, 1500)}` : ""}`);
        this.results.set(e.sessionKey, list);
      }
      p.resultPosted = true;
      writePosted(this.dir, p);
      this.known.delete(p.id);
      this.deps.log(`approval ${p.id}: ${r.status} (${r.detail})`);
    }
    } finally {
      this.ticking = false;
    }
  }
}
