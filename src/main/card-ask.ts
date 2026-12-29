/**
 * Dashboard "Ask me in Discord" card action (card dash-ask-discord-and-force-start-ux).
 *
 * Extracted from `src/main.ts` with explicit dependency injection so every branch (open-ask dedupe,
 * in-flight coalescing, running/done refusals, wall-aware options, red vs amber infographic flag,
 * state-aware `mc q` / `mc set`, and rollback restoring prior `card.q`) is unit-testable.
 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { AskSet } from "../ask/ask.ts";
import type { PostResult } from "../http.ts";
import { CARD_ID_RE, type CardAskResult } from "../security/shortcut.ts";

export interface CardRecord {
  id: string;
  t?: string;
  s?: string;
  n?: string;
  q?: string;
  risk?: string;
  stack?: string;
  area?: string;
  job?: string | string[];
  until?: string;
  window?: string;
  action?: string;
}

export interface CardGateInfo {
  wall: string | null;
  reason: string;
  matched: string;
  /** Host holds only (scripts/mc_releasable.py host_step): the step and what it uses, in the card's own words. */
  step?: string;
  uses?: string;
  eta: string | null;
  holds: string[];
  hardGate: boolean;
}

export interface CardAskDeps {
  guildId: string;
  chiefChannelId: string;
  openAsks: () => AskSet[];
  resolveChannel: (card: string) => string | null;
  postAsk: (channelId: string, text: string, files: { path: string; name: string }[], card: string) => Promise<PostResult>;
  onOwnerStepChanged: () => void;
  log: (s: string) => void;
  mcBin?: string;
  scriptsDir?: string;
  unblockIndexPath?: string;
  gatesPath?: string;
  spawnCmd?: (argv: string[]) => Promise<{ exitCode: number | null; out: string; err: string }>;
  renderInfographic?: (card: CardRecord, info: CardGateInfo) => Promise<string | null>;
  nowMs?: () => number;
}

const DISCORD_MSG_URL_RE = /^https:\/\/discord\.com\/channels\/\d+\/\d+\/(\d+)$/;
const HARD_OWNER_WALLS: Record<string, true> = {
  arming: true,
  orders: true,
  "engine-deploy": true,
  "risk-settings": true,
  money: true,
  secrets: true,
  destructive: true,
  "paid-cost": true,
  "trading-stack": true,
  "gate-card": true,
  "risk-declared": true,
  unknown: true,
};
const RELEASE_WALLS: Record<string, true> = { "svc-release": true, "ingest-release": true };
/** What a release menu asks for, in plain words. scripts/mc_releasable.py PLAIN_WALL holds the same two sentences. */
export const PLAIN_WALL: Record<string, string> = {
  "svc-release": "It changes a running service, so it needs your yes.",
  "ingest-release": "It installs a market data service on the rig, so it needs your yes.",
};
/** One line of card text without characters or Discord markup (spoiler, strikethrough) that can hide the rest of the
 *  question from the owner. scripts/mc_releasable.py _visible does the same. */
export const visible = (s: string): string =>
  s.replace(/(?!\u200d)\p{Cf}/gu, "").replace(/\s+/g, " ").replace(/~{2,}/g, "~").replace(/\|{2,}/g, "|").trim();
/** What a rig access menu says first; scripts/mc_releasable.py HOST_NEED is the same sentence. */
export const HOST_NEED = "It needs access on the rig that a normal job does not have, so it needs your yes.";
/** The end of `uses` for the signed-in Chrome or the desktop; scripts/mc_gates.py DESKTOP_NEED is the same sentence. */
export const DESKTOP_NEED = "it needs the signed-in Chrome or the desktop";
const HOST_NEED_MAC = "It needs access to the Mac that a normal job does not have, so it needs your yes.";
const SANDBOX_WALLS: Record<string, true> = { "host-ro-path": true, "isolate-off": true };

export function discordMsgIdFromUrl(url: unknown): string | null {
  if (typeof url !== "string") return null;
  const m = url.trim().match(DISCORD_MSG_URL_RE);
  return m ? m[1]! : null;
}

export function isValidDiscordMsgUrl(url: unknown): url is string {
  return typeof url === "string" && DISCORD_MSG_URL_RE.test(url.trim());
}

export function hasLiveJobField(card: CardRecord): boolean {
  if (Array.isArray(card.job)) return card.job.some((x) => typeof x === "string" && x.trim().length > 0);
  return typeof card.job === "string" && card.job.trim().length > 0;
}

export function findOpenAskForCard(
  openSets: AskSet[],
  cardId: string,
  cardQ: unknown,
  guildId: string,
): { url: string; channelId: string; setId: string } | null {
  const qMid = discordMsgIdFromUrl(cardQ);
  for (const s of openSets) {
    if (!s || s.answered) continue;
    const mids = Object.values(s.messageIds ?? {}).filter((x): x is string => typeof x === "string" && /^\d+$/.test(x));
    const hasUnanswered = s.questions.some((q) => !s.answers?.[q.id]?.length);
    if (!hasUnanswered || !mids.length) continue;
    const matchByCard = s.card === cardId;
    const matchByQ = Boolean(qMid && mids.includes(qMid));
    if (!matchByCard && !matchByQ) continue;
    const pickedMid = matchByQ && qMid ? qMid : mids[0]!;
    return {
      url: `https://discord.com/channels/${guildId}/${s.channelId}/${pickedMid}`,
      channelId: s.channelId,
      setId: s.setId,
    };
  }
  return null;
}

function readJsonQuiet(path: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export function inspectCardGate(
  card: CardRecord,
  unblockIndexPath = join(homedir(), "Documents", "reports", "web", "chief", "unblock", "index.json"),
  gatesPath = join(homedir(), ".local", "state", "mc-spawn", "gates.json"),
): CardGateInfo {
  const cid = card.id;
  const unblock = readJsonQuiet(unblockIndexPath);
  const unblockCards = (unblock?.cards && typeof unblock.cards === "object" ? unblock.cards : null) as
    | Record<string, { wall?: unknown; eta?: unknown }>
    | null;
  const uEntry = unblockCards?.[cid];
  const wallFromUnblock = typeof uEntry?.wall === "string" && uEntry.wall.trim() ? uEntry.wall.trim() : null;
  const etaFromUnblock = typeof uEntry?.eta === "string" && uEntry.eta.trim() ? uEntry.eta.trim() : null;

  const gatesDoc = readJsonQuiet(gatesPath);
  const gatesCards = (gatesDoc?.cards && typeof gatesDoc.cards === "object" ? gatesDoc.cards : null) as
    | Record<string, { gates?: Array<{ rule?: unknown; reason?: unknown; matched?: unknown; step?: unknown; uses?: unknown; eta?: unknown }> }>
    | null;
  const rawGates = Array.isArray(gatesCards?.[cid]?.gates) ? gatesCards![cid]!.gates! : [];
  const holds = rawGates
    .map((g) => String(g?.reason ?? g?.rule ?? "").trim())
    .filter(Boolean);
  const firstGate = rawGates[0];
  const rawRiskWall = card.risk?.trim() ? card.risk.trim().toLowerCase() : null;
  const riskWall =
    rawRiskWall === "service-deploy"
      ? "svc-release"
      : rawRiskWall === "ingest-install"
        ? "ingest-release"
        : rawRiskWall;
  const wall =
    wallFromUnblock ||
    (typeof firstGate?.rule === "string" && firstGate.rule.trim() ? firstGate.rule.trim() : null) ||
    riskWall;
  const reason =
    (typeof firstGate?.reason === "string" && firstGate.reason.trim()) ||
    (wall ? `Blocked by policy gate: ${wall}` : "Card requires an owner decision before starting.");
  const matched = typeof firstGate?.matched === "string" ? firstGate.matched.trim() : "";
  const eta =
    etaFromUnblock ||
    (typeof firstGate?.eta === "string" && firstGate.eta.trim() ? firstGate.eta.trim() : null) ||
    (card.until?.trim() ? card.until.trim() : null);

  const riskTokens = String(card.risk ?? "")
    .toLowerCase()
    .split(/[|,\s]+/)
    .filter(Boolean);
  const hardGate = Boolean(
    (wall && HARD_OWNER_WALLS[wall]) ||
      riskTokens.some((r) => HARD_OWNER_WALLS[r]) ||
      rawGates.some((g) => typeof g?.rule === "string" && HARD_OWNER_WALLS[g.rule]),
  );
  const host = rawGates.find((g) => typeof g?.rule === "string" && SANDBOX_WALLS[g.rule]);
  const said = (v: unknown) => (typeof v === "string" ? visible(v) : "");
  return { wall, reason, matched, step: said(host?.step), uses: said(host?.uses), eta, holds, hardGate };
}

/** Strip internal CLI/flag hints from gate reasons before showing them in Discord menus. */
export function displayReason(reason: string): string {
  let s = String(reason ?? "").trim();
  if (!s) return s;
  if (/^service deploy waits: autostart has no host release record/i.test(s)) {
    return "service deploy waits for a verified host release";
  }
  if (/^service deploy waits for the owner's release \(autostart\)$/i.test(s)) {
    return "service deploy waits for your release";
  }
  if (/^ingest install waits: set the card fields risk ingest-install and autostart 1$/i.test(s)) {
    return "rig ingest install waits for your release";
  }
  if (/^ingest install waits for a release \(autostart\)$/i.test(s)) {
    return "rig ingest install waits for your release";
  }
  s = s.replace(/\s*\((?:`?autostart(?:\s+1)?`?|(?:FIRSTMATE|Chief):\s*(?:fm|mc) field [^)]+)\)/gi, "").trim();
  return s || reason.trim();
}

export function buildCardAskPayload(
  card: CardRecord,
  info: CardGateInfo,
  nowMs = Date.now(),
): { text: string; qid: string; actionSummary: string } {
  const cid = card.id;
  const title = (card.t || cid).trim().slice(0, 140);
  const wall = info.wall || "owner-gate";
  const cleanReason = displayReason(info.reason);
  const ts36 = Math.max(0, Math.floor(nowMs)).toString(36).slice(-6);
  const slug = cid
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 26) || "card";
  const qid = `da-${slug}-${ts36}`.slice(0, 40);
  const hitLine = info.matched ? `\nMatched: ${info.matched.slice(0, 220)}` : "";
  const windowNote = info.eta ? ` (window/clock opens ${info.eta})` : "";

  let qText: string;
  let options: Array<string | { label: string; description: string }>;
  let gate: string;
  let actionSummary: string;

  if (RELEASE_WALLS[wall]) {
    // scripts/mc_releasable.py release_question_rule accepts a Release only on exactly this text and these four options.
    const why = info.matched ? `\nWhy I ask: ${visible(info.matched.slice(0, 220))}` : "";
    qText = `🔓 May this job go ahead?\n**${visible(title) || cid}**\n${PLAIN_WALL[wall]}${why}\nCard: \`${cid}\``;
    options = [
      {
        label: "Release: start it",
        description: info.eta
          ? `Yes. The job starts when the market is closed (${info.eta}).`
          : "Yes. The job starts and does what the title says.",
      },
      { label: "Keep it parked", description: "Not now. Nothing happens until you say so." },
      { label: "Drop the card", description: "No. This work is not needed any more." },
      "✏️ Other (type or dictate a reply)",
    ];
    gate = "risk";
    actionSummary = `Answer the Discord release menu for ${wall}`;
  } else if (SANDBOX_WALLS[wall]) {
    // mc_host_steps gave this one step to the owner: its reason says what the step is (mc_releasable.py _host_question).
    const own = /^needs your yes: ([\s\S]+)$/.exec(info.reason)?.[1];
    qText =
      `🔓 May this job go ahead?\n**${title}**\n` +
      (/^needs ssh to the Mac/i.test(info.reason) ? HOST_NEED_MAC : HOST_NEED) +
      (own ? `\nWhy I ask: ${visible(own.slice(0, 220))}` : "") +
      (!own && info.step ? `\nThe step: ${info.step}.` : "") +
      (!own && info.uses ? `\nWhat it uses on the rig: ${info.uses}.` : "") +
      (own && info.uses?.endsWith(DESKTOP_NEED) ? `\nWhat it uses on the rig: ${DESKTOP_NEED}.` : "") +
      `\nCard: \`${cid}\``;
    options = [
      {
        label: "Let it run on the rig",  // no "yes"/"allow" word: mc-autogrind reads those as a release of a service profile
        description: "Chief starts the job with that access.",
      },
      {
        label: "Do only the safe part",
        description: "The job does what it can without that access.",
      },
      { label: "Keep it parked", description: "Leave the card parked for now." },
      { label: "Drop the card", description: "Close/destroy this card if no longer needed." },
      "✏️ Other (type or dictate a reply)",
    ];
    gate = "owner-fact";
    actionSummary = `Answer the Discord menu for ${wall}`;
  } else if (info.hardGate) {
    qText =
      `New dashboard request for \`${cid}\`: ${title}\n` +
      `Blocked by required owner gate \`${wall}\`: ${cleanReason}.${hitLine}\n` +
      `Choose how to proceed:`;
    options = [
      {
        label: "Approve & unblock in Discord",
        description: "Record owner approval and tell Chief how to proceed.",
      },
      {
        label: "Re-scope to remove gate",
        description: "Update the card/task so it stays inside automated safety limits.",
      },
      { label: "Keep it parked", description: "Leave the card parked until you decide." },
      { label: "Drop the card", description: "Close/destroy this card if no longer needed." },
      "✏️ Other (type or dictate a reply)",
    ];
    gate = wall === "secrets" ? "security" : "risk";
    actionSummary = `Answer the Discord owner-gate menu for ${wall}`;
  } else {
    qText =
      `New dashboard request for \`${cid}\`: ${title}\n` +
      `Current hold (\`${wall}\`): ${cleanReason}${windowNote}.${hitLine}\n` +
      `Choose the next step:`;
    options = [
      { label: "Unblock & start it", description: "Clear the hold and let Chief start this card." },
      { label: "Re-scope / adjust task", description: "Update the card scope or task before starting." },
      { label: "Keep it parked", description: "Leave the card parked for later." },
      { label: "Drop the card", description: "Close/destroy this card if no longer needed." },
      "✏️ Other (type or dictate a reply)",
    ];
    gate = "owner-fact";
    actionSummary = `Answer the Discord menu for ${wall}`;
  }

  const ask = {
    questions: [
      {
        id: qid,
        question: qText,
        options,
        recommended: 0,
        multi: false,
        gate,
      },
    ],
  };
  const headerIcon = info.hardGate ? "⛔" : "💬";
  const head = RELEASE_WALLS[wall] || SANDBOX_WALLS[wall]
    ? `${headerIcon} You asked about \`${cid}\` on the dashboard.`
    : `${headerIcon} Dashboard question requested for \`${cid}\` (\`${wall}\`).`;
  const text = `${head}\n\`\`\`ask\n${JSON.stringify(ask)}\n\`\`\``;
  return { text, qid, actionSummary };
}

async function defaultSpawn(argv: string[]): Promise<{ exitCode: number | null; out: string; err: string }> {
  const p = Bun.spawn(argv, { stdout: "pipe", stderr: "pipe", stdin: "ignore" });
  const kill = setTimeout(() => p.kill(), 30_000);
  const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]).finally(() =>
    clearTimeout(kill),
  );
  return { exitCode: p.exitCode, out, err };
}

async function defaultRenderInfographic(
  card: CardRecord,
  info: CardGateInfo,
  scriptsDir: string,
  spawnCmd: (argv: string[]) => Promise<{ exitCode: number | null; out: string; err: string }>,
): Promise<string | null> {
  const payload = JSON.stringify({
    card: { id: card.id, t: card.t || card.id, stack: card.stack || card.area || "general" },
    rule: info.wall || "owner-gate",
    reason: info.reason,
    matched: info.matched,
    hard_gate: info.hardGate,
  });
  const py = [
    "import json, sys",
    `sys.path.insert(0, ${JSON.stringify(scriptsDir)})`,
    "import mc_releasable",
    "d = json.loads(sys.argv[1])",
    "p = mc_releasable.render_releasable_infographic(d['card'], d['rule'], d['reason'], d['matched'], hard_gate=bool(d['hard_gate']))",
    "print(p or '')",
  ].join("; ");
  try {
    const res = await spawnCmd(["python3", "-c", py, payload]);
    const path = res.out.trim().split("\n").pop()?.trim() || "";
    return res.exitCode === 0 && path.endsWith(".png") ? path : null;
  } catch {
    return null;
  }
}

export function createCardAskHandler(deps: CardAskDeps): (card: string) => Promise<CardAskResult> {
  const inflight = new Map<string, Promise<CardAskResult>>();
  const mcBin = deps.mcBin ?? join(import.meta.dir, "..", "..", "kit", "bin", "mc");
  const scriptsDir = deps.scriptsDir ?? join(import.meta.dir, "..", "..", "scripts");
  const spawnCmd = deps.spawnCmd ?? defaultSpawn;
  const nowMs = deps.nowMs ?? (() => Date.now());

  const runMc = (args: string[]) => spawnCmd([mcBin, ...args]);

  const execute = async (cardId: string): Promise<CardAskResult> => {
    if (!CARD_ID_RE.test(cardId)) {
      return { ok: false, result: "refused", card: cardId, why: "Bad card id." };
    }
    const got = await runMc(["get", cardId]);
    if (got.exitCode !== 0 || !got.out.trim()) {
      return { ok: false, result: "refused", card: cardId, why: `Card not found: ${cardId}` };
    }
    let card: CardRecord;
    try {
      card = JSON.parse(got.out.trim()) as CardRecord;
    } catch {
      return { ok: false, result: "failed", card: cardId, why: "Could not parse tracker card record." };
    }
    const st = String(card.s || "").trim().toLowerCase();
    if (st === "done" || st === "destroyed" || st === "dropped") {
      return { ok: false, result: "refused", card: cardId, why: `Card is already ${st}.` };
    }
    if (st === "running" || hasLiveJobField(card)) {
      return {
        ok: false,
        result: "refused",
        running: true,
        card: cardId,
        why: "A live job is already running on this card.",
      };
    }

    const info = inspectCardGate(card, deps.unblockIndexPath, deps.gatesPath);

    // 1. Open-ask dedupe (never spam duplicate menus).
    const existing = findOpenAskForCard(deps.openAsks(), cardId, card.q, deps.guildId);
    if (existing) {
      if (card.q !== existing.url) {
        const bf = await runMc(["q", cardId, existing.url]);
        if (bf.exitCode === 0) {
          deps.onOwnerStepChanged();
        } else {
          deps.log(`card-ask: ${cardId}: backfill mc q failed: ${(bf.err || bf.out).slice(0, 140)}`);
        }
      }
      return {
        ok: true,
        result: "existing",
        card: cardId,
        url: existing.url,
        channel: existing.channelId,
        wall: info.wall,
        why: "An open ask menu already exists in Discord.",
      };
    }

    // 2. Build wall-aware ask menu + dark PNG infographic.
    const { text, qid, actionSummary } = buildCardAskPayload(card, info, nowMs());
    const pngPath = deps.renderInfographic
      ? await deps.renderInfographic(card, info).catch(() => null)
      : await defaultRenderInfographic(card, info, scriptsDir, spawnCmd);
    const files = pngPath ? [{ path: pngPath, name: "card-ask-gate.png" }] : [];

    // 3. Resolve target channel (job channel / stack thread -> Chief fallback).
    const routed = deps.resolveChannel(cardId);
    const primaryChannel = routed || deps.chiefChannelId;
    let landedChannel = primaryChannel;
    let res: PostResult;
    try {
      res = await deps.postAsk(primaryChannel, text, files, cardId);
    } catch (e) {
      const notSendable = (e as Error).message === "channel not sendable";
      if (notSendable && primaryChannel !== deps.chiefChannelId) {
        landedChannel = deps.chiefChannelId;
        res = await deps.postAsk(deps.chiefChannelId, text, files, cardId);
      } else {
        throw e;
      }
    }

    const menuUrl =
      res.asks
        ?.flatMap((a) => a.questions)
        .find((q) => q.id === qid && isValidDiscordMsgUrl(q.url))?.url ||
      res.asks
        ?.flatMap((a) => a.questions)
        .find((q) => isValidDiscordMsgUrl(q.url))?.url ||
      null;

    if (!menuUrl) {
      return {
        ok: false,
        result: "failed",
        card: cardId,
        channel: landedChannel,
        wall: info.wall,
        why: "Bot did not return a live Discord menu URL.",
      };
    }

    // 4. Record card.q and update card state/action safely (snapshot & restore prior card.q on error).
    const priorQ = typeof card.q === "string" && card.q.trim() ? card.q.trim() : null;
    const rq = await runMc(["q", cardId, menuUrl]);
    if (rq.exitCode !== 0) {
      return {
        ok: false,
        result: "failed",
        card: cardId,
        url: menuUrl,
        channel: landedChannel,
        wall: info.wall,
        why: `Posted menu in Discord, but mc q failed: ${(rq.err || rq.out).trim().slice(0, 140)}`,
      };
    }

    const mark = `[dashboard: ask menu open (${info.wall || "owner-gate"})]`;
    const oldNote = String(card.n || "").trim();
    const nextNote = (oldNote.includes(mark) ? oldNote : `${oldNote} ${mark}`.trim()).slice(-560);
    let setArgs: string[] | null = null;
    if (st === "planned" || st === "backlog" || st === "partial") {
      setArgs = ["set", cardId, "waiting", nextNote, "--action", actionSummary, "--from", "planned,backlog,partial"];
    } else if (st === "waiting" || st === "open") {
      setArgs = ["set", cardId, st, nextNote, "--action", actionSummary, "--from", "waiting,open"];
    } else if (st === "blocked") {
      setArgs = ["set", cardId, "blocked", nextNote, "--action", actionSummary, "--from", "blocked"];
    }

    if (setArgs) {
      const rs = await runMc(setArgs);
      if (rs.exitCode !== 0) {
        // Restore prior card.q (never wipe a previously valid link) and surface the live menu URL.
        await runMc(["q", cardId, priorQ || "-"]).catch(() => {});
        return {
          ok: false,
          result: "failed",
          card: cardId,
          url: menuUrl,
          channel: landedChannel,
          wall: info.wall,
          why: `Posted menu in Discord, but card update failed: ${(rs.err || rs.out).trim().slice(0, 140)}`,
        };
      }
    }

    deps.onOwnerStepChanged();

    return {
      ok: true,
      result: "posted",
      card: cardId,
      url: menuUrl,
      channel: landedChannel,
      wall: info.wall,
      why: "Posted ask menu in Discord.",
    };
  };

  return (card: string) => {
    const key = String(card || "").trim();
    const existing = inflight.get(key);
    if (existing) return existing;
    const p = execute(key).finally(() => {
      inflight.delete(key);
    });
    inflight.set(key, p);
    return p;
  };
}
