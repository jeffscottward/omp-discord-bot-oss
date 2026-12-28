/**
 * Where a card's job runs: the channel, tab, machine and model of the Herdr pane that the card's `job` names.
 * Card bot-board-redraw-minute-stall: the data comes from the mirror (its sync asks Herdr every 15 s in the background),
 * so a board never holds the bot while `herdr` or `ps` runs.
 */
import { herdrPlace, jobHost, parseHerdrPanes, parseHerdrTabs, type HerdrPane, type HerdrTab, type JobPlace } from "../board/masterqueue-types.ts";
import { boatWorkerModels, boatWorkerPanes } from "../mirror/mirror-parsers.ts";
import type { MirrorEntry, RigHerdr } from "../mirror/mirror-types.ts";
import { boardMark, loadProviderEmojis, makerOf, sessionFast, sessionModel, sessionThinking, thinkMark } from "../providers/provider.ts";

/** Panes, tabs and Boat workers of the rig at one moment. */
export type HerdrSnapshot = { panes: HerdrPane[]; tabs: HerdrTab[]; boat: Set<string>; boatModels: Map<string, string> };
export type JobPlacesDeps = {
  /** Bot state folder (provider-emojis.json). */
  stateDir: string;
  /** Mirrored panes, live and archived (mirror.ts). */
  entries: () => readonly MirrorEntry[];
  /** The last raw Herdr answer for the rig (mirror.ts rigHerdr). */
  herdr: () => RigHerdr | null;
  now?: () => number;
};
/** An older Herdr answer proves nothing about a pane. */
export const HERDR_MAX_AGE_MS = 120_000;

export class JobPlaces {
  private parsed: { from: RigHerdr; snap: HerdrSnapshot | null } | null = null;

  constructor(private readonly d: JobPlacesDeps) {}

  /** The rig's panes and tabs; null = unknown (no answer yet, Herdr down, or an old answer), never an empty list. */
  snapshot(): HerdrSnapshot | null {
    const raw = this.d.herdr();
    if (!raw || (this.d.now ?? Date.now)() - raw.at > HERDR_MAX_AGE_MS) return null;
    if (this.parsed?.from !== raw) {
      const panes = parseHerdrPanes(raw.panes);
      const tabs = panes && parseHerdrTabs(raw.tabs);
      // Card mq-running-where: rig panes that wrap a Boat sandbox run a live mc-boat-worker process.
      this.parsed = { from: raw, snap: panes && tabs ? { panes, tabs, boat: boatWorkerPanes(raw.ps), boatModels: boatWorkerModels(raw.ps) } : null };
    }
    return this.parsed.snap;
  }

  /** The mirrored pane of a job (pane id, tab id or tab name). Herdr ids are per host: card jobs are rig panes. */
  private entry(job: string): MirrorEntry | undefined {
    return this.d.entries().find((x) => (x.machine ?? "rig") === "rig" && (x.paneId === job || x.tabId === job || x.tab === job));
  }

  /** Only the open Discord channel of the job's pane: cheap enough for a pass over all cards. */
  channel(job: string): string | undefined {
    const a = this.entry(job);
    return a && !a.archived ? a.channelId : undefined;
  }

  place(job: string): JobPlace | undefined {
    const a = this.entry(job);
    const snap = this.snapshot();
    // Owner 2026-10-24: a live pane without a mirror entry still names its tab; "closed tab" only when Herdr confirms it.
    const live = snap ? herdrPlace(job, snap.panes, snap.tabs) : undefined;
    const host = jobHost(job, live, snap?.boat ?? new Set());
    // Card provider-logo-emoji: the model maker's logo for the job's own session (mirror entry), when known.
    // A Boat (⛵) job has no local session file: its worker's --model is the only source.
    const boatModel = host === "boat" ? (snap?.boatModels.get(live?.session ?? "") ?? snap?.boatModels.get(job)) : undefined;
    const file = a?.sessionFile ?? undefined;
    const model = a?.progress?.model ?? sessionModel(file) ?? boatModel;
    const mark = model && makerOf(model) ? { mark: boardMark(model, loadProviderEmojis(this.d.stateDir)) } : {};
    if (!a) return live ? { ...live, ...(host ? { host } : {}), ...mark } : host ? { host, ...mark } : undefined;
    // Owner pick 2026-11-22: 🐝×N = live subagents of the job's working turn.
    const bees = a.progress?.state === "working" ? (a.progress.subagents ?? []).filter((x) => !x.done).length : 0;
    const think = thinkMark(a.progress?.thinking ?? a.thinking ?? sessionThinking(file));
    const tab = a.tab || live?.tab;
    return {
      ...(a.channelId && !a.archived ? { channelId: a.channelId } : {}),
      ...(tab ? { tab } : {}),
      ...(live?.gone ? { gone: true } : {}),
      ...(live?.session ? { session: live.session } : {}),
      ...(live?.agent ? { agent: live.agent } : {}),
      ...(host ? { host } : {}),
      ...mark,
      ...(bees ? { bees } : {}),
      ...(think ? { think } : {}),
      ...(sessionFast(file, model) ? { fast: true } : {}),
    };
  }
}
