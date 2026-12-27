/**
 * Card stack-job-channel-update (owner 2026-12-26): decides when the "no Discord channel" notices of a terminal job
 * (`/stack-job`, tracked in stack-jobs.json) are final: the job got its own channel, or it ended. The button janitor
 * does the edits. main.ts passes in the mirror, Herdr and Discord parts.
 */
import { readJanitorState } from "../ask/buttonjanitor.ts";
import { channelMention } from "../format/mention.ts";
import type { Mirror } from "../mirror/mirror.ts";
import { addStackJobs, EndedPanes, endedInProbe, isStackJobLive, paneProbeScript, readStackJobs, STACK_JOB_GRACE_MS, type StackJobRecord } from "../mirror/stackjobs.ts";

export { addStackJobs, readStackJobs, type StackJobRecord };

export interface StackJobWatchDeps {
  jobsFile: string;
  janitorFile: string;
  mirror: Pick<Mirror, "entries" | "ownChannel">;
  channelExists: (id: string) => boolean;
  /** Open rig panes, or null when Herdr did not answer. */
  liveRigPanes: () => ReadonlySet<string> | null;
  sh: (script: string) => Promise<{ code: number; out: Buffer }>;
  janitor: () => Promise<void>;
}

export class StackJobWatch {
  #ended = new EndedPanes();
  #sweeping = false;
  constructor(private d: StackJobWatchDeps) {}

  /** Mention of the channel the job got after its notice, else null. */
  channel = (j: StackJobRecord): string | null => {
    const id = this.d.mirror.ownChannel(j.machine, j.paneId, this.d.channelExists);
    return id ? channelMention(id, "") || null : null;
  };

  isLive = (j: StackJobRecord): boolean => isStackJobLive(j, this.d.liveRigPanes(), Date.now(), this.#ended.confirmed());

  /** Just before an edit: the notice must still have the outcome found at the start of the pass (`nowChannel`, else ended). */
  stillFinal(j: StackJobRecord | undefined, nowChannel: string | undefined): boolean {
    if (!j) return false;
    const channel = this.channel(j);
    return channel || nowChannel ? channel === (nowChannel ?? null) : !this.isLive(j);
  }

  /** Check which open rig panes of `jobs` lost their job process. A failed check clears every candidate. */
  async #check(jobs: readonly StackJobRecord[]): Promise<void> {
    const mirrored = new Set(this.d.mirror.entries.filter((e) => e.machine === "rig" && !e.archived).map((e) => e.paneId));
    const due = jobs.filter((j) => j.machine === "rig" && Date.now() - j.createdAt >= STACK_JOB_GRACE_MS && !mirrored.has(j.paneId));
    const script = paneProbeScript([...new Set(due.map((j) => j.paneId))]);
    const r = script ? await this.d.sh(script) : null;
    this.#ended.record(r?.code === 0 ? endedInProbe(r.out.toString("utf8")) : new Set());
  }

  /** After each mirror sync: run the janitor only when a notice became final. */
  async sweep(): Promise<void> {
    if (this.#sweeping) return;
    this.#sweeping = true;
    try {
      await this.#sweep();
    } finally {
      this.#sweeping = false;
    }
  }

  async #sweep(): Promise<void> {
    const state = readJanitorState(this.d.janitorFile);
    const open = readStackJobs(this.d.jobsFile).filter((j) => !state.done.has(j.messageId));
    if (!open.length) return;
    // Also the notices whose edit failed: without their check the janitor would take them for live and forget its tries.
    await this.#check(open);
    // A failed edit waits for a later janitor run instead of a retry every 15 s.
    if (open.some((j) => !state.tries[j.messageId] && (this.channel(j) || !this.isLive(j)))) await this.d.janitor();
  }
}
