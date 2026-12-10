/**
 * Actionable approve/reject queue for nightly `daily-skill-bot` AAR fix proposals (card greg-nightly-aar-queue).
 *
 * Reads completed daily runs (`~/.local/state/daily-skill-bot/runs/YYYY-MM-DD/aggregate.aar.json` + `report.md`),
 * enforces the 2-counterfactual validation gate (`positiveTrigger` + distinct `nearMissNegative`), deduplicates
 * across restarts and recent rejections, posts interactive Approve & Queue / Reject cards to `#omp-alerts`, and
 * turns approved proposals into ready-to-run `planned` FIRSTMATE cards + task files for `fm-autogrind`.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  MessageFlags,
  type ButtonInteraction,
} from "discord.js";
import { redactText } from "../core/redact.ts";

export const AAR_PREFIX = "aar:";
export const AAR_APPROVE_PREFIX = "aar:approve:";
export const AAR_REJECT_PREFIX = "aar:reject:";

export const AAR_ID_RE = /^[a-f0-9]{10}$/;
export const DAILY_RUN_DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
export const DAILY_AAR_POST_RE = /\*\*Daily AAR\*\*|Daily AAR\s+\d{4}-\d{2}-\d{2}/;

export const DEFAULT_INITIAL_LOOKBACK_DAYS = 1;
export const DEFAULT_LOOKBACK_DAYS = 7;
export const DEFAULT_REJECT_SUPPRESS_MS = 30 * 24 * 3_600_000;
export const DEFAULT_MAX_PER_DAY = 4;

export type AarProposalStatus = "pending" | "approved" | "rejected";

export interface AarProposal {
  id: string;
  fingerprint: string;
  day: string;
  index: number;
  target: string;
  edit: string;
  reason: string;
  positiveTrigger: string;
  nearMissNegative: string;
  status: AarProposalStatus;
  createdAt: number;
  postedAt?: number;
  channelId?: string;
  messageId?: string;
  messageUrl?: string;
  decidedAt?: number;
  decidedBy?: string;
  cardId?: string;
  rejectNote?: string;
}

export interface AarQueueState {
  version: 1;
  lastSyncedAt: number;
  minDay?: string;
  proposals: AarProposal[];
}

export interface AarChannel {
  channelId: string;
  send: (payload: {
    content: string;
    components: ActionRowBuilder<ButtonBuilder>[];
    allowedMentions: { parse: [] };
    flags?: number;
  }) => Promise<{ id: string; url: string }>;
  edit: (
    messageId: string,
    payload: {
      content: string;
      components: ActionRowBuilder<ButtonBuilder>[];
    },
  ) => Promise<void>;
}

export interface AarSyncResult {
  added: number;
  posted: number;
  pending: number;
  skippedUnverified: number;
  skippedDuplicate: number;
}

export type AarDecisionResult =
  | { ok: true; proposal: AarProposal; alreadyDecided?: boolean }
  | { ok: false; error: string; status: number };

export interface AarQueueDeps {
  runsDir: string;
  stateFile: string;
  fmDir: string;
  fmBin: string;
  dashboardUrl: string;
  ownerId: string;
  botUserId: () => string | undefined;
  getChannel: () => Promise<AarChannel | null>;
  isAlertsPaused?: () => boolean;
  runFm?: (argv: string[]) => Promise<{ exitCode: number | null; out: string; err: string }>;
  homeDir?: string;
  now?: () => number;
  log?: (msg: string) => void;
  initialLookbackDays?: number;
  lookbackDays?: number;
  rejectSuppressMs?: number;
  maxPerDay?: number;
}

export interface ProposalPlacement {
  repo?: string;
  hostRig: boolean;
  dualMachine: boolean;
  rigNeed?: string;
}

const DISCORD_MSG_URL_RE = /^https:\/\/discord\.com\/channels\/\d+\/\d+\/\d+$/;

function normalizeKeyPart(s: string): string {
  return s.trim().replace(/\s+/g, " ").toLowerCase();
}

function cleanField(raw: unknown, maxLen: number): string {
  if (typeof raw !== "string") return "";
  const cleaned = redactText(raw.trim().replace(/\r\n/g, "\n")).text.trim();
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 1).trimEnd()}…` : cleaned;
}

function truncateLine(s: string, maxLen: number): string {
  const one = s.replace(/\s+/g, " ").trim();
  return one.length > maxLen ? `${one.slice(0, maxLen - 1).trimEnd()}…` : one;
}

/** Validate the 2-counterfactual requirement matching daily-skill-bot/src/run.py. */
export function isValidCounterfactuals(raw: unknown): { positiveTrigger: string; nearMissNegative: string } | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const entry = raw as Record<string, unknown>;
  if (entry.counterfactualsValid === false) return null;
  const cf = entry.counterfactuals;
  if (!cf || typeof cf !== "object" || Array.isArray(cf)) return null;
  const obj = cf as Record<string, unknown>;
  if (typeof obj.positiveTrigger !== "string" || typeof obj.nearMissNegative !== "string") return null;
  const pos = redactText(obj.positiveTrigger.trim()).text.trim();
  const neg = redactText(obj.nearMissNegative.trim()).text.trim();
  if (!pos || !neg || pos.toLowerCase() === neg.toLowerCase()) return null;
  return { positiveTrigger: pos.slice(0, 400), nearMissNegative: neg.slice(0, 400) };
}

/** Content fingerprint of (target, edit) used to suppress duplicates across days. */
export function proposalFingerprint(target: string, edit: string): string {
  return createHash("sha256")
    .update(`${normalizeKeyPart(target)}\0${normalizeKeyPart(edit)}`)
    .digest("hex")
    .slice(0, 16);
}

/** Deterministic 10-hex proposal ID for one daily run entry. */
export function proposalId(day: string, target: string, edit: string): string {
  return createHash("sha256")
    .update(`${day}\0${normalizeKeyPart(target)}\0${normalizeKeyPart(edit)}`)
    .digest("hex")
    .slice(0, 10);
}

/** Deterministic `fm` card ID for an approved AAR proposal. */
export function cardIdForProposal(p: Pick<AarProposal, "day" | "id">): string {
  const compactDay = p.day.replaceAll("-", "");
  return `aar-${compactDay}-${p.id.slice(0, 6)}`;
}

/** Parse a Discord customId for AAR approve/reject buttons. */
export function parseAarButtonId(customId: string): { action: "approve" | "reject"; id: string } | null {
  if (customId.startsWith(AAR_APPROVE_PREFIX)) {
    const id = customId.slice(AAR_APPROVE_PREFIX.length);
    return AAR_ID_RE.test(id) ? { action: "approve", id } : null;
  }
  if (customId.startsWith(AAR_REJECT_PREFIX)) {
    const id = customId.slice(AAR_REJECT_PREFIX.length);
    return AAR_ID_RE.test(id) ? { action: "reject", id } : null;
  }
  return null;
}

/** Build the Approve & Queue / Reject Discord button row for a pending proposal. */
export function proposalButtons(id: string): ActionRowBuilder<ButtonBuilder> {
  return new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(`${AAR_APPROVE_PREFIX}${id}`)
      .setLabel("Approve & Queue")
      .setEmoji("✅")
      .setStyle(ButtonStyle.Success),
    new ButtonBuilder()
      .setCustomId(`${AAR_REJECT_PREFIX}${id}`)
      .setLabel("Reject")
      .setEmoji("❌")
      .setStyle(ButtonStyle.Danger),
  );
}

/** Resolve git repo root and rig-host routing for an AAR proposal target file. */
export function resolveProposalPlacement(target: string, homeDir = homedir()): ProposalPlacement {
  const cleanTarget = target.trim();
  const normHome = resolve(homeDir);
  const expanded = cleanTarget.startsWith("~/")
    ? join(normHome, cleanTarget.slice(2))
    : cleanTarget === "~"
      ? normHome
      : cleanTarget;

  const ompAgentPrefix = join(normHome, ".omp", "agent") + "/";
  const dualMachine = cleanTarget.startsWith("~/.omp/agent/") || expanded.startsWith(ompAgentPrefix);

  const isHostPath =
    dualMachine ||
    cleanTarget.startsWith("~/.omp/") ||
    cleanTarget.startsWith("~/.config/") ||
    cleanTarget.startsWith("~/.agents/") ||
    cleanTarget.startsWith("~/.local/") ||
    cleanTarget.startsWith("~/Documents/") ||
    expanded.startsWith(join(normHome, ".omp") + "/") ||
    expanded.startsWith(join(normHome, ".config") + "/") ||
    expanded.startsWith(join(normHome, ".agents") + "/") ||
    expanded.startsWith(join(normHome, ".local") + "/") ||
    expanded.startsWith(join(normHome, "Documents") + "/");

  let repo: string | undefined;
  if (!isHostPath && expanded.startsWith("/")) {
    let cur = dirname(resolve(expanded));
    for (let depth = 0; depth < 8; depth++) {
      if (cur === "/" || cur === normHome) break;
      const base = cur.split("/").pop() ?? "";
      if (!base.includes("-wt-") && existsSync(join(cur, ".git"))) {
        repo = cur;
        break;
      }
      const parent = dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
  }

  const githubRoot = join(normHome, "Github") + "/";
  const inGithub = Boolean(repo && repo.startsWith(githubRoot));
  const hostRig = isHostPath || !inGithub;
  const rigNeed = hostRig
    ? dualMachine
      ? `rig files: ${truncateLine(cleanTarget, 100)}; ssh to the Mac (both hosts)`
      : `rig files: ${truncateLine(cleanTarget, 100)}`
    : undefined;
  return { ...(repo ? { repo } : {}), hostRig, dualMachine, ...(rigNeed ? { rigNeed } : {}) };
}

/** Generate a ready-to-run `fm-spawn` task file for an approved AAR proposal. */
export function buildProposalTaskDoc(p: AarProposal, placement: ProposalPlacement): string {
  const cardId = cardIdForProposal(p);
  const lines = [
    `# Apply Approved AAR Proposal (${p.day} #${p.index + 1})`,
    "Flow: short",
    ...(placement.hostRig ? [`Host: rig (${placement.rigNeed ?? `rig files: ${truncateLine(p.target, 100)}`})`] : []),
    placement.repo ? `Repo: ${placement.repo}` : "Repo: none (rig files only)",
    "",
    "## Goal",
    `Update \`${p.target}\` per owner-approved nightly AAR proposal \`${p.id}\`.`,
    "",
    "## Target & Proposed Edit",
    `- **Target:** \`${p.target}\``,
    `- **Proposed edit:** ${p.edit}`,
    "",
    "## Evidence (Why)",
    p.reason || "Proposed by daily-skill-bot after recurring session errors.",
    `- Source AAR run: \`~/.local/state/daily-skill-bot/runs/${p.day}/aggregate.aar.json\``,
    "",
    "## Counterfactual Checks",
    `- **Positive trigger:** ${p.positiveTrigger}`,
    `- **Near-miss negative:** ${p.nearMissNegative}`,
    ...(placement.dualMachine
      ? [
          "",
          "## Dual-Machine Scope",
          "Target is inside `~/.omp/agent/`: update the same file on both `omarchy-rig` and `omarchy-mac` (ssh to `omarchy-mac`) and verify both hosts per AGENTS.md.",
        ]
      : []),
    "",
    "## Acceptance check",
    `- \`${p.target}\` contains the approved rule cleanly integrated without breaking surrounding structure or duplicating an existing rule.`,
    ...(placement.dualMachine ? ["- Verified updated on both `omarchy-rig` and `omarchy-mac` (or pending host explicitly reported)."] : []),
    `- Run \`fm receipt ${cardId} done "<summary>" --verified live --evidence <commit/file> --review-rounds 0 --ci-first-pass na --decisions-none\`.`,
    "",
  ];
  return lines.join("\n");
}

/** Format the Discord message body for a proposal in pending, approved, or rejected state. */
export function formatProposalMessage(p: AarProposal, dashboardUrl = ""): string {
  const target = truncateLine(redactText(p.target).text, 140);
  const edit = truncateLine(redactText(p.edit).text, 550);
  const reason = truncateLine(redactText(p.reason).text, 320);
  const trigger = truncateLine(redactText(p.positiveTrigger).text, 220);
  const nearMiss = truncateLine(redactText(p.nearMissNegative).text, 220);

  const lines = [
    `🔧 **AAR Fix Proposal** (\`${p.day}\` #${p.index + 1}) · \`${p.id}\``,
    `📄 **Target:** \`${target}\``,
    `✍️ **Edit:** ${edit}`,
    ...(reason ? [`🔍 **Why:** ${reason}`] : []),
    `✅ **Trigger:** ${trigger}`,
    `🛡️ **Near-miss:** ${nearMiss}`,
  ];

  if (p.status === "approved") {
    const cid = p.cardId ?? cardIdForProposal(p);
    const link = dashboardUrl ? ` · [Card ↗](<${dashboardUrl.replace(/\/?$/, "/")}?item=${encodeURIComponent(cid)}>)` : "";
    lines.push("", `✅ **Approved & queued** as card \`${cid}\` (\`planned\`, stack \`meta-dev\`)${link}`);
  } else if (p.status === "rejected") {
    const note = p.rejectNote ? ` — ${truncateLine(redactText(p.rejectNote).text, 140)}` : "";
    lines.push("", `❌ **Rejected** by owner (suppressed 30d)${note}.`);
  } else {
    lines.push("-# Tap **Approve & Queue** to create a `planned` card for autogrind, or **Reject** to dismiss (suppressed 30d).");
  }

  const out = lines.join("\n");
  return out.length > 1990 ? `${out.slice(0, 1989)}…` : out;
}

/** List completed daily run directories (`YYYY-MM-DD` with aggregate.aar.json + report.md), ascending. */
export function readCompletedDailyRuns(runsDir: string, maxDays: number): Array<{ day: string; aggFile: string }> {
  if (!existsSync(runsDir) || maxDays <= 0) return [];
  let entries: string[];
  try {
    entries = readdirSync(runsDir);
  } catch {
    return [];
  }
  const days = entries
    .filter((name) => DAILY_RUN_DAY_RE.test(name))
    .sort()
    .map((day) => ({ day, aggFile: join(runsDir, day, "aggregate.aar.json"), reportFile: join(runsDir, day, "report.md") }))
    .filter((d) => existsSync(d.aggFile) && existsSync(d.reportFile))
    .map(({ day, aggFile }) => ({ day, aggFile }));
  return days.slice(-maxDays);
}

/** Extract counterfactual-verified fixPlans from a parsed aggregate.aar.json object. */
export function extractVerifiedProposals(
  day: string,
  agg: unknown,
  maxPerDay = DEFAULT_MAX_PER_DAY,
): {
  valid: Array<Omit<AarProposal, "status" | "createdAt">>;
  skippedUnverified: number;
} {
  if (!agg || typeof agg !== "object" || Array.isArray(agg) || !("fixPlans" in agg)) return { valid: [], skippedUnverified: 0 };
  const rawList = agg.fixPlans;
  if (!Array.isArray(rawList)) return { valid: [], skippedUnverified: 0 };

  const valid: Array<Omit<AarProposal, "status" | "createdAt">> = [];
  let skippedUnverified = 0;
  for (let idx = 0; idx < rawList.length; idx++) {
    const item = rawList[idx];
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      skippedUnverified++;
      continue;
    }
    const rec = item as Record<string, unknown>;
    const target = cleanField(rec.target, 220);
    const edit = cleanField(rec.edit, 1500);
    const reason = cleanField(rec.reason, 800);
    const cf = isValidCounterfactuals(rec);
    if (!target || !edit || !cf) {
      skippedUnverified++;
      continue;
    }
    if (valid.length >= maxPerDay) break;
    valid.push({
      id: proposalId(day, target, edit),
      fingerprint: proposalFingerprint(target, edit),
      day,
      index: idx,
      target,
      edit,
      reason,
      positiveTrigger: cf.positiveTrigger,
      nearMissNegative: cf.nearMissNegative,
    });
  }
  return { valid, skippedUnverified };
}

async function defaultRunFm(fmBin: string, argv: string[]): Promise<{ exitCode: number | null; out: string; err: string }> {
  const { HERDR_PANE_ID: _pane, FM_AUTO: _auto, ...restEnv } = process.env;
  const env = { ...restEnv, FM_BY: "aar-queue" };
  const p = Bun.spawn([fmBin, ...argv], { stdout: "pipe", stderr: "pipe", stdin: "ignore", env });
  const kill = setTimeout(() => p.kill(), 30_000);
  const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]).finally(() =>
    clearTimeout(kill),
  );
  return { exitCode: p.exitCode, out, err };
}

export class AarProposalQueue {
  private state: AarQueueState;
  private timer: NodeJS.Timeout | null = null;
  private syncInFlight: Promise<AarSyncResult> | null = null;
  private readonly deciding = new Set<string>();

  constructor(private readonly d: AarQueueDeps) {
    this.state = this.loadState();
  }

  private now(): number {
    return (this.d.now ?? Date.now)();
  }

  private log(msg: string): void {
    this.d.log?.(`aar-queue: ${msg}`);
  }

  private loadState(): AarQueueState {
    if (!existsSync(this.d.stateFile)) {
      return { version: 1, lastSyncedAt: 0, proposals: [] };
    }
    try {
      const parsed = JSON.parse(readFileSync(this.d.stateFile, "utf8")) as Partial<AarQueueState>;
      const proposals = Array.isArray(parsed.proposals) ? parsed.proposals : [];
      const minDay = typeof parsed.minDay === "string" && DAILY_RUN_DAY_RE.test(parsed.minDay) ? parsed.minDay : undefined;
      return {
        version: 1,
        lastSyncedAt: typeof parsed.lastSyncedAt === "number" ? parsed.lastSyncedAt : 0,
        ...(minDay ? { minDay } : {}),
        proposals,
      };
    } catch (e) {
      this.log(`failed to read state (${(e as Error).message}); starting empty`);
      return { version: 1, lastSyncedAt: 0, proposals: [] };
    }
  }

  private saveState(): void {
    mkdirSync(dirname(this.d.stateFile), { recursive: true });
    const tmp = `${this.d.stateFile}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.state, null, 2), { mode: 0o600 });
    renameSync(tmp, this.d.stateFile);
  }

  start(intervalMs = 15 * 60_000): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.sync().catch((e) => this.log(`sync error: ${(e as Error).message}`)), intervalMs);
    this.timer.unref?.();
    void this.sync().catch((e) => this.log(`initial sync error: ${(e as Error).message}`));
  }

  stop(): void {
    clearInterval(this.timer ?? undefined);
    this.timer = null;
  }

  get(id: string): AarProposal | undefined {
    return this.state.proposals.find((p) => p.id === id);
  }

  list(status: AarProposalStatus | "all" = "all"): AarProposal[] {
    const items = status === "all" ? this.state.proposals : this.state.proposals.filter((p) => p.status === status);
    return [...items].sort((a, b) => (b.day !== a.day ? b.day.localeCompare(a.day) : a.index - b.index));
  }

  counts(): { pending: number; approved: number; rejected: number } {
    let pending = 0;
    let approved = 0;
    let rejected = 0;
    for (const p of this.state.proposals) {
      if (p.status === "pending") pending++;
      else if (p.status === "approved") approved++;
      else if (p.status === "rejected") rejected++;
    }
    return { pending, approved, rejected };
  }

  private isSuppressedFingerprint(fingerprint: string, nowMs: number): boolean {
    const suppressMs = this.d.rejectSuppressMs ?? DEFAULT_REJECT_SUPPRESS_MS;
    for (const existing of this.state.proposals) {
      if (existing.fingerprint !== fingerprint) continue;
      if (existing.status === "pending" || existing.status === "approved") return true;
      if (existing.status === "rejected" && nowMs - (existing.decidedAt ?? existing.createdAt) < suppressMs) {
        return true;
      }
    }
    return false;
  }

  /** Scan daily-skill-bot runs, ingest new verified proposals, and post unposted pending proposals to Discord. */
  sync(): Promise<AarSyncResult> {
    if (this.syncInFlight) return this.syncInFlight;
    this.syncInFlight = this.runSync().finally(() => {
      this.syncInFlight = null;
    });
    return this.syncInFlight;
  }

  private async runSync(): Promise<AarSyncResult> {
    const nowMs = this.now();
    const isBootstrap = this.state.lastSyncedAt === 0 && this.state.proposals.length === 0;
    const lookback = isBootstrap
      ? (this.d.initialLookbackDays ?? DEFAULT_INITIAL_LOOKBACK_DAYS)
      : (this.d.lookbackDays ?? DEFAULT_LOOKBACK_DAYS);
    const maxPerDay = this.d.maxPerDay ?? DEFAULT_MAX_PER_DAY;

    const rawRuns = readCompletedDailyRuns(this.d.runsDir, lookback);
    if (isBootstrap && !this.state.minDay) {
      this.state.minDay = rawRuns[0]?.day ?? new Date(nowMs).toISOString().slice(0, 10);
    }
    const minDay = this.state.minDay;
    const runs = minDay ? rawRuns.filter((r) => r.day >= minDay) : rawRuns;
    let added = 0;
    let skippedUnverified = 0;
    let skippedDuplicate = 0;
    let dirty = isBootstrap;

    for (const run of runs) {
      let agg: unknown;
      try {
        agg = JSON.parse(readFileSync(run.aggFile, "utf8"));
      } catch (e) {
        this.log(`skipping unreadable ${run.aggFile}: ${(e as Error).message}`);
        continue;
      }
      const extracted = extractVerifiedProposals(run.day, agg, maxPerDay);
      skippedUnverified += extracted.skippedUnverified;
      for (const candidate of extracted.valid) {
        if (this.state.proposals.some((p) => p.id === candidate.id)) {
          skippedDuplicate++;
          continue;
        }
        if (this.isSuppressedFingerprint(candidate.fingerprint, nowMs)) {
          skippedDuplicate++;
          continue;
        }
        this.state.proposals.push({
          ...candidate,
          status: "pending",
          createdAt: nowMs,
        });
        added++;
        dirty = true;
      }
    }

    this.state.lastSyncedAt = nowMs;
    if (dirty || !existsSync(this.d.stateFile)) this.saveState();

    let posted = 0;
    const unposted = this.state.proposals
      .filter((p) => p.status === "pending" && !p.messageId)
      .sort((a, b) => (a.day !== b.day ? a.day.localeCompare(b.day) : a.index - b.index));

    if (unposted.length > 0 && !this.d.isAlertsPaused?.()) {
      const ch = await this.d.getChannel().catch(() => null);
      if (ch) {
        for (const p of unposted) {
          if (p.status !== "pending" || p.messageId) continue;
          try {
            const msg = await ch.send({
              content: formatProposalMessage(p, this.d.dashboardUrl),
              components: [proposalButtons(p.id)],
              allowedMentions: { parse: [] },
              flags: MessageFlags.SuppressNotifications,
            });
            p.channelId = ch.channelId;
            p.messageId = msg.id;
            p.messageUrl = msg.url;
            p.postedAt = this.now();
            this.saveState();
            posted++;
            if (p.status !== "pending") {
              await this.editPostedMessage(p);
            }
          } catch (e) {
            this.log(`failed posting proposal ${p.id}: ${(e as Error).message}`);
          }
        }
      }
    }

    const pending = this.counts().pending;
    if (added > 0 || posted > 0) {
      this.log(`sync complete: added=${added} posted=${posted} pending=${pending} skippedUnverified=${skippedUnverified}`);
    }
    return { added, posted, pending, skippedUnverified, skippedDuplicate };
  }

  private async runFmCmd(argv: string[]): Promise<{ exitCode: number | null; out: string; err: string }> {
    if (this.d.runFm) return this.d.runFm(argv);
    return defaultRunFm(this.d.fmBin, argv);
  }

  private async editPostedMessage(p: AarProposal): Promise<void> {
    if (!p.messageId) return;
    try {
      const ch = await this.d.getChannel();
      if (!ch) return;
      await ch.edit(p.messageId, {
        content: formatProposalMessage(p, this.d.dashboardUrl),
        components: [],
      });
    } catch (e) {
      this.log(`failed editing proposal message ${p.messageId}: ${(e as Error).message}`);
    }
  }

  /** Approve a pending proposal: write task file, queue a `planned` card via `fm`, persist decision. */
  async approve(id: string, by: string, opts: { skipDiscordEdit?: boolean } = {}): Promise<AarDecisionResult> {
    if (!AAR_ID_RE.test(id)) return { ok: false, error: "invalid proposal id", status: 400 };
    if (this.deciding.has(id)) return { ok: false, error: "proposal decision already in progress", status: 409 };

    const p = this.get(id);
    if (!p) return { ok: false, error: "proposal not found", status: 404 };
    if (p.status === "approved") return { ok: true, proposal: p, alreadyDecided: true };
    if (p.status === "rejected") return { ok: false, error: "proposal was already rejected", status: 409 };

    this.deciding.add(id);
    try {
      const cardId = cardIdForProposal(p);
      const placement = resolveProposalPlacement(p.target, this.d.homeDir ?? homedir());
      const tasksDir = join(this.d.fmDir, "tasks");
      mkdirSync(tasksDir, { recursive: true });
      const taskFile = join(tasksDir, `${cardId}-task.md`);
      writeFileSync(taskFile, buildProposalTaskDoc(p, placement), "utf8");

      const title = truncateLine(`AAR update (${p.day}): ${p.target}`, 110);
      const dualSuffix = placement.dualMachine ? " on both omarchy-rig and omarchy-mac (ssh to omarchy-mac)" : "";
      const note = truncateLine(
        `Update ${p.target}${dualSuffix} per approved daily-skill-bot AAR proposal ${p.id} (${p.day}). Edit: ${p.edit}`,
        380,
      );
      const addArgs = ["add", cardId, "planned", "firstmate", title];
      if (p.messageUrl && DISCORD_MSG_URL_RE.test(p.messageUrl)) {
        addArgs.push("--src", p.messageUrl);
      }
      if (placement.repo) {
        addArgs.push("--repo", placement.repo);
      }
      if (placement.hostRig) {
        addArgs.push("--host", "rig", "--rig-need", placement.rigNeed ?? `rig files: ${truncateLine(p.target, 100)}`);
      }
      addArgs.push("--", note);

      const addRes = await this.runFmCmd(addArgs);
      const alreadyExists = addRes.exitCode !== 0 && /id exists/i.test(`${addRes.out}\n${addRes.err}`);
      if (addRes.exitCode !== 0 && !alreadyExists) {
        const msg = (addRes.err || addRes.out || `fm add exit ${addRes.exitCode}`).trim().slice(0, 240);
        return { ok: false, error: `fm add failed: ${msg}`, status: 500 };
      }

      const stackRes = await this.runFmCmd(["field", cardId, "stack", "meta-dev"]);
      if (stackRes.exitCode !== 0) {
        this.log(`fm field ${cardId} stack meta-dev failed: ${(stackRes.err || stackRes.out).trim().slice(0, 160)}`);
      }
      const prioRes = await this.runFmCmd(["field", cardId, "priority", "p2"]);
      if (prioRes.exitCode !== 0) {
        this.log(`fm field ${cardId} priority p2 failed: ${(prioRes.err || prioRes.out).trim().slice(0, 160)}`);
      }

      p.status = "approved";
      p.cardId = cardId;
      p.decidedAt = this.now();
      p.decidedBy = by;
      this.saveState();
      this.log(`approved proposal ${p.id} -> card ${cardId}`);
      if (!opts.skipDiscordEdit) await this.editPostedMessage(p);
      return { ok: true, proposal: p };
    } finally {
      this.deciding.delete(id);
    }
  }

  /** Reject a pending proposal and suppress its fingerprint for 30 days. */
  async reject(id: string, by: string, note = "", opts: { skipDiscordEdit?: boolean } = {}): Promise<AarDecisionResult> {
    if (!AAR_ID_RE.test(id)) return { ok: false, error: "invalid proposal id", status: 400 };
    if (this.deciding.has(id)) return { ok: false, error: "proposal decision already in progress", status: 409 };

    const p = this.get(id);
    if (!p) return { ok: false, error: "proposal not found", status: 404 };
    if (p.status === "rejected") return { ok: true, proposal: p, alreadyDecided: true };
    if (p.status === "approved") return { ok: false, error: "proposal was already approved", status: 409 };

    this.deciding.add(id);
    try {
      p.status = "rejected";
      p.decidedAt = this.now();
      p.decidedBy = by;
      const trimmed = note.trim();
      if (trimmed) p.rejectNote = redactText(trimmed).text.slice(0, 200);
      this.saveState();
      this.log(`rejected proposal ${p.id}`);
      if (!opts.skipDiscordEdit) await this.editPostedMessage(p);
      return { ok: true, proposal: p };
    } finally {
      this.deciding.delete(id);
    }
  }

  /** Discord button handler for `aar:approve:<id>` and `aar:reject:<id>`. */
  async onButton(i: ButtonInteraction): Promise<void> {
    const botId = this.d.botUserId();
    if (i.user.id !== this.d.ownerId || !botId || i.message.author.id !== botId) {
      await i.reply({ content: "Only the owner can decide AAR proposals.", flags: MessageFlags.Ephemeral });
      return;
    }
    const parsed = parseAarButtonId(i.customId);
    if (!parsed) {
      await i.reply({ content: "Invalid AAR proposal action.", flags: MessageFlags.Ephemeral });
      return;
    }

    await i.deferUpdate().catch(() => {});
    const res =
      parsed.action === "approve"
        ? await this.approve(parsed.id, i.user.id, { skipDiscordEdit: true })
        : await this.reject(parsed.id, i.user.id, "", { skipDiscordEdit: true });

    if (!res.ok) {
      if (res.status === 404) {
        await i.editReply({ components: [] }).catch(() => {});
        await i.followUp({ content: "This AAR proposal is no longer in the queue.", flags: MessageFlags.Ephemeral }).catch(() => {});
        return;
      }
      const existing = this.get(parsed.id);
      if (existing && existing.status !== "pending") {
        const edited = await i
          .editReply({ content: formatProposalMessage(existing, this.d.dashboardUrl), components: [] })
          .then(() => true, () => false);
        if (!edited) await this.editPostedMessage(existing);
      }
      await i.followUp({ content: `⚠️ ${res.error}`, flags: MessageFlags.Ephemeral }).catch(() => {});
      return;
    }

    const edited = await i
      .editReply({
        content: formatProposalMessage(res.proposal, this.d.dashboardUrl),
        components: [],
      })
      .then(() => true, () => false);
    if (!edited) await this.editPostedMessage(res.proposal);

    if (res.alreadyDecided) {
      await i
        .followUp({ content: `Already ${res.proposal.status}.`, flags: MessageFlags.Ephemeral })
        .catch(() => {});
    }
  }
}
