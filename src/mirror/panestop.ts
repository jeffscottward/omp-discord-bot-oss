/**
 * ❌ Stop for a terminal or Boat job (owner 2026-10-28, card stack-catalog; extended by
 * job-channel-live-status-and-stack-subqueue): every spawned job must have a working Stop control in Discord.
 * - Rig/Mac Herdr OMP pane: sends Esc to the OMP agent in that exact Herdr pane.
 * - Boat sandbox job (wrapped by `mc-boat-worker` on the rig, or explicit `ps:boat:<id>`): sends SIGTERM to the
 *   exact `mc-boat-worker` PID FIRST (so `_on_signal` exits cleanly without filing a spurious failed receipt or
 *   triggering auto-boat-off), then runs `boat stop <sandbox>` as follow-up (or directly when no worker PID lives).
 *
 * Guards: the owner pressed it (checked by the caller); every press is logged.
 * Custom id: `ps:<machine>:<paneId>` (optional `#<cardId>` disambiguator for unique Stack Sub-Queue buttons)
 * or `ps:boat:<cardOrSandboxId>`.
 */
export const PANE_STOP_PREFIX = "ps:";

export type PaneRef = { machine: string; paneId: string; cardId?: string };

export interface BoatStopInfo {
  isBoat: true;
  sandboxId?: string | null;
  workerPid?: number | null;
  cardId?: string | null;
}

export interface BoatStopper {
  resolve: (ref: PaneRef) => BoatStopInfo | null;
  stopSandbox: (sandboxId: string) => Promise<{ ok: boolean; notFound?: boolean; out: string }>;
  signalWorker: (pid: number) => boolean;
}

export interface StopPaneResult {
  ok: boolean;
  text: string;
  isBoat?: boolean;
  alreadyStopped?: boolean;
  cardId?: string | null;
}

export function paneStopId(t: PaneRef): string {
  const base = `${PANE_STOP_PREFIX}${t.machine}:${t.paneId}`;
  if (t.cardId && /^[A-Za-z0-9][\w.-]{0,79}$/.test(t.cardId)) {
    const full = `${base}#${t.cardId}`;
    if (full.length <= 100) return full;
  }
  return base;
}

/** Herdr pane ids look like `wB:pWG`; explicit Boat targets may be a pane id or card/sandbox id. */
export function parsePaneStopId(customId: string): PaneRef | null {
  if (!customId.startsWith(PANE_STOP_PREFIX)) return null;
  const raw = customId.slice(PANE_STOP_PREFIX.length);
  const hashIdx = raw.indexOf("#");
  const rest = hashIdx >= 0 ? raw.slice(0, hashIdx) : raw;
  const rawCard = hashIdx >= 0 ? raw.slice(hashIdx + 1) : undefined;
  if (rawCard !== undefined && (!/^[A-Za-z0-9][\w.-]{0,79}$/.test(rawCard) || rawCard.includes(".."))) return null;

  const herdr = rest.match(/^(rig|mac):(w[A-Za-z0-9]+:p[A-Za-z0-9]+)$/);
  if (herdr) return { machine: herdr[1]!, paneId: herdr[2]!, ...(rawCard ? { cardId: rawCard } : {}) };
  const boat = rest.match(/^boat:([A-Za-z0-9][A-Za-z0-9:._-]{0,79})$/);
  if (boat && !boat[1]!.includes("..")) return { machine: "boat", paneId: boat[1]!, ...(rawCard ? { cardId: rawCard } : {}) };
  return null;
}

/**
 * Pure: extract the exact PID of a live `mc-boat-worker` matching `paneId` (or `--card <id>`) from `ps -eo pid,args`
 * output. Avoids `pgrep -f` / `pkill -f` (repo guardrail).
 */
export function boatWorkerPidForPane(psRaw: string, paneOrCard: string): number | null {
  for (const line of psRaw.split("\n")) {
    const m = line.trim().match(/^(\d+)\s+(.+)$/);
    if (!m) continue;
    const pid = Number(m[1]);
    const cmd = m[2]!;
    if (!Number.isInteger(pid) || pid <= 0) continue;
    if (pid === process.pid) continue;
    if (!/^(?:(?:\/usr\/bin\/)?env\s+(?:-S\s+)?)?(?:(?:\S+\/)?python3?(?:\.\d+)?\s+)?(?:\S+\/)?(?:fm|mc)-(?:boat|mac)-worker(?:\s|$)/.test(cmd)) continue;

    const pane = cmd.match(/\s--pane[=\s]+(\S+)/)?.[1]?.replace(/^['"]|['"]$/g, "");
    const card = cmd.match(/\s--card[=\s]+(\S+)/)?.[1]?.replace(/^['"]|['"]$/g, "");
    if (pane === paneOrCard || card === paneOrCard) return pid;
  }
  return null;
}

interface LedgerRow {
  event?: string;
  sandbox?: string;
  card?: string;
  name?: string;
  pane?: string;
  pid?: number;
}

function parseLedgerRows(ledgerText: string): { stopped: Set<string>; started: LedgerRow[] } {
  const stopped = new Set<string>();
  const started: LedgerRow[] = [];
  for (const raw of ledgerText.split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    try {
      const row = JSON.parse(line) as LedgerRow;
      if (!row.sandbox || typeof row.sandbox !== "string") continue;
      if (row.event === "stopped") stopped.add(row.sandbox);
      else if (row.event === "started") started.push(row);
    } catch {
      continue;
    }
  }
  return { stopped, started };
}

/**
 * Pure: find the newest live (unstopped) Boat sandbox id for `cardOrPaneOrName` in `boat-sandboxes.jsonl` ledger text.
 */
export function sandboxIdFromLedger(ledgerText: string, cardOrPaneOrName: string): string | null {
  if (!cardOrPaneOrName) return null;
  const { stopped, started } = parseLedgerRows(ledgerText);
  for (let i = started.length - 1; i >= 0; i--) {
    const row = started[i]!;
    if ((row.card === cardOrPaneOrName || row.pane === cardOrPaneOrName || row.name === cardOrPaneOrName || row.sandbox === cardOrPaneOrName) && !stopped.has(row.sandbox!)) {
      return row.sandbox!;
    }
  }
  return null;
}

/** Pure: find the card id associated with a Boat sandbox or pane in `boat-sandboxes.jsonl` ledger text. */
export function cardIdFromLedger(ledgerText: string, sandboxOrPane: string): string | null {
  if (!sandboxOrPane) return null;
  const { started } = parseLedgerRows(ledgerText);
  for (let i = started.length - 1; i >= 0; i--) {
    const row = started[i]!;
    if ((row.sandbox === sandboxOrPane || row.pane === sandboxOrPane) && typeof row.card === "string" && row.card.trim()) {
      return row.card.trim();
    }
  }
  return null;
}

type Herdr = (t: PaneRef, args: string[]) => Promise<{ code: number; out: string }>;

/** Stop a Boat worker + sandbox cleanly (SIGTERM worker FIRST, then boat stop follow-up). */
async function stopBoatTarget(
  t: PaneRef,
  info: BoatStopInfo,
  boat: BoatStopper,
  log: (s: string) => void,
): Promise<StopPaneResult> {
  const sid = info.sandboxId?.trim() || null;
  const pid = info.workerPid ?? null;
  let workerSignalled = false;
  let sandboxStopped = false;
  let sandboxMissing = false;
  let sandboxFailed = false;
  let sandboxOut = "";

  // Signal worker FIRST so _on_signal exits cleanly without filing a spurious failed receipt / auto-boat-off.
  if (pid && pid > 0) {
    workerSignalled = boat.signalWorker(pid);
    log(`pane-stop(boat): ${t.paneId} worker pid=${pid} sigterm=${workerSignalled}`);
  }
  if (sid) {
    const r = await boat.stopSandbox(sid);
    sandboxStopped = r.ok;
    sandboxMissing = Boolean(r.notFound);
    sandboxFailed = !r.ok && !sandboxMissing;
    sandboxOut = r.out?.trim() ?? "";
    log(`pane-stop(boat): ${t.paneId} sandbox=${sid} ok=${r.ok} notFound=${sandboxMissing}`);
  }

  const cardId = info.cardId ?? t.cardId ?? null;
  if (workerSignalled || sandboxStopped) {
    const parts: string[] = [];
    if (workerSignalled) parts.push("worker signalled");
    if (sid && sandboxStopped) parts.push(`sandbox \`${sid}\` stopped`);
    else if (sid && sandboxMissing) parts.push(`sandbox \`${sid}\` already gone`);
    else if (sid && sandboxFailed) parts.push(`sandbox \`${sid}\` stop follow-up failed`);
    return {
      ok: true,
      isBoat: true,
      cardId,
      text: `🛑 Stopped Boat job \`${t.paneId}\` (${parts.join(", ")}).`,
    };
  }

  if (sid && sandboxFailed) {
    return {
      ok: false,
      isBoat: true,
      alreadyStopped: false,
      cardId,
      text: `Stopping Boat job \`${t.paneId}\` (sandbox \`${sid}\`) failed${sandboxOut ? `: ${sandboxOut.slice(0, 160)}` : ""}. Card left running.`,
    };
  }

  return {
    ok: false,
    isBoat: true,
    alreadyStopped: true,
    cardId,
    text: `Boat job \`${t.paneId}\`${sid ? ` (sandbox \`${sid}\`)` : ""} is already stopped or not running.`,
  };
}

/** Send Esc to a Herdr OMP pane, or cleanly stop a Boat worker + sandbox when the target is a Boat job. */
export async function stopPane(
  t: PaneRef,
  herdr: Herdr,
  log: (s: string) => void = () => {},
  boat?: BoatStopper,
): Promise<StopPaneResult> {
  if (boat && (t.machine === "boat" || t.machine === "rig")) {
    const b = boat.resolve(t);
    if (b?.isBoat) return stopBoatTarget(t, b, boat, log);
    if (t.machine === "boat") {
      return {
        ok: false,
        isBoat: true,
        alreadyStopped: true,
        cardId: t.cardId ?? null,
        text: `Boat job \`${t.paneId}\` is already stopped or not running.`,
      };
    }
  } else if (t.machine === "boat") {
    return { ok: false, isBoat: true, cardId: t.cardId ?? null, text: `Boat stopper is not available for \`${t.paneId}\`.` };
  }

  const list = await herdr(t, ["pane", "list"]);
  if (list.code !== 0) return { ok: false, text: `Could not reach Herdr on ${t.machine}. Nothing was sent.` };
  let agent: unknown;
  let found = false;
  try {
    const panes: unknown = JSON.parse(list.out)?.result?.panes;
    const pane: unknown = Array.isArray(panes) ? panes.find((p) => p && typeof p === "object" && "pane_id" in p && p.pane_id === t.paneId) : undefined;
    if (pane && typeof pane === "object") {
      found = true;
      agent = "agent" in pane ? pane.agent : undefined;
    }
  } catch {
    return { ok: false, text: "Herdr returned an unreadable pane list. Nothing was sent." };
  }
  if (!found) return { ok: false, cardId: t.cardId ?? null, text: `Pane \`${t.paneId}\` is closed. Nothing to stop.` };
  if (agent !== "omp") return { ok: false, cardId: t.cardId ?? null, text: `Pane \`${t.paneId}\` does not run OMP now. Nothing was sent.` };
  const r = await herdr(t, ["agent", "send-keys", t.paneId, "esc"]);
  log(`pane-stop: ${t.machine}:${t.paneId} esc ${r.code === 0 ? "sent" : `failed (${r.code})`}`);
  return r.code === 0
    ? { ok: true, cardId: t.cardId ?? null, text: `🛑 Stop sent to pane \`${t.paneId}\` (Esc interrupts its OMP turn; the session stays).` }
    : { ok: false, cardId: t.cardId ?? null, text: `Sending Stop to pane \`${t.paneId}\` failed.` };
}
