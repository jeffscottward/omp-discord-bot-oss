// Card stack-job-channel-update (owner 2026-12-26): a job without a Discord channel gets two notices with a Stop button.
// They change when the job gets its channel, or when it ends. Runs without Discord and Herdr; all ids are made up.
import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Guild } from "discord.js";
import { JANITOR_LINES, readJanitorState, runButtonJanitor, type JanitorTarget } from "../../src/ask/buttonjanitor.ts";
import { StackJobWatch } from "../../src/main/stackjob-watch.ts";
import { CATEGORY_IDS, Mirror, type LivePane, type MirrorEntry } from "../../src/mirror/mirror.ts";
import { addStackJobs, ENDED_CONFIRM_MS, ENDED_MAX_GAP_MS, EndedPanes, endedInProbe, paneProbeScript, STACK_JOB_GRACE_MS, type StackJobRecord } from "../../src/mirror/stackjobs.ts";

const dir = mkdtempSync(join(tmpdir(), "stackjob-notices-"));
let seq = 0;
const T0 = 1_800_000_000_000;
const PANE = "wB:p1";
const CHANNEL = "1450000001665138688";
const GONE = "1450000001669332992";
const THREAD = "📝 **Terminal job** (mc-spawn): demo\nCard: `c1` · stack: infra · pane `wB:p1`\nIt has no Discord channel yet. The bot keeps trying and updates this message. ❌ Stop sends Esc to its OMP turn.\nTask file: `/t.md`";
/** The thread notice without the line that promises more tries and explains Stop. */
const THREAD_REST = "📝 **Terminal job** (mc-spawn): demo\nCard: `c1` · stack: infra · pane `wB:p1`\nTask file: `/t.md`";
const ALERT = "⚠️ Terminal job **demo** got no Discord channel within 120 s (card `c1`, pane `wB:p1`). Posted in the 🏗️ infra stack: https://discord.com/channels/1/2/3";
const stop = [{ type: 1, components: [{ type: 2, style: 4, custom_id: `ps:rig:${PANE}`, label: "Stop" }] }];
const jobs: StackJobRecord[] = ["thread", "alert"].map((messageId) => ({ channelId: "c", messageId, machine: "rig", paneId: PANE, createdAt: T0 }));

const info = (procs: { name: string; argv: string[] }[], pane = PANE) => JSON.stringify({ result: { process_info: { pane_id: pane, shell_pid: 100, foreground_processes: procs } } });
const SHELL = [{ name: "bash", argv: ["/usr/bin/bash"] }];
const probe = (paneInfo: string, ps = "100 1 bash /usr/bin/bash") => `${paneInfo}\n\n@@\n${ps}\n`;
const ENDED_PROBE = probe(info(SHELL));
const LIVE_PROBE = probe(info(SHELL), "100 1 bash /usr/bin/bash\n101 100 python3 python3 /x/mc-mac-worker --pane wB:p1");

const live: LivePane = { machine: "rig", paneId: PANE, tabId: "t1", workspace: "w", tab: "demo", name: "demo", cwd: "/x", sessionFile: null };
function mirrorWith(...entries: Partial<MirrorEntry>[]): Mirror {
  const m = new Mirror(null, join(dir, `agents-${seq++}.json`), new Set());
  m.entries = entries.map((e) => ({ ...live, channelId: CHANNEL, archived: false, ...e }));
  return m;
}

/** Messages as Discord holds them, and mirror passes over them through the bot's StackJobWatch and button janitor. */
function setup(mirror: Mirror, panes: ReadonlySet<string> | null = new Set([PANE]), editOk = true) {
  let edits = 0;
  let probeOut = "";
  let beforeEdit = () => {};
  const msgs: Record<string, { content: string; components: unknown[] }> = { thread: { content: THREAD, components: stop }, alert: { content: ALERT, components: stop } };
  const file = join(dir, `janitor-${seq++}.json`);
  const jobsFile = join(dir, `jobs-${seq++}.json`);
  addStackJobs(jobsFile, jobs);
  const janitor = async () => {
    await runButtonJanitor(
      file,
      (done) => ({
        closedSets: [], openMessageIds: new Set(), posted: [], isPending: () => false, secretForms: [], liveForms: new Set(), done,
        stackJobs: jobs, isStackJobLive: watch.isLive, stackJobChannel: watch.channel,
      }),
      {
        fetch: async (t: JanitorTarget) => (beforeEdit(), { ...msgs[t.messageId]! }),
        edit: async (t, content, components) => {
          edits++;
          if (editOk) msgs[t.messageId] = { content, components };
          return editOk;
        },
        stillStale: (t) => watch.stillFinal(jobs.find((j) => j.messageId === t.messageId), t.nowChannel),
      },
    );
  };
  const watch: StackJobWatch = new StackJobWatch({
    jobsFile, janitorFile: file, mirror, channelExists: (id) => id !== GONE, liveRigPanes: () => panes, janitor,
    sh: async () => ({ code: probeOut ? 0 : 1, out: Buffer.from(probeOut) }),
  });
  const pass = async (at: number, out: string) => {
    setSystemTime(new Date(at));
    probeOut = out;
    await watch.sweep();
  };
  return { msgs, file, pass, janitor, edits: () => edits, onFetch: (f: () => void) => (beforeEdit = f) };
}
afterEach(() => setSystemTime());
const LATER = T0 + STACK_JOB_GRACE_MS;
const unchanged = (msgs: Record<string, unknown>) => expect(msgs).toEqual({ thread: { content: THREAD, components: stop }, alert: { content: ALERT, components: stop } });

describe("stack-job notices", () => {
  test("the channel appears later: both notices lose Stop, get ✅ and link the channel; no later pass adds Ended", async () => {
    const m = mirrorWith();
    const s = setup(m);
    await s.pass(T0 + 1_000, LIVE_PROBE);
    unchanged(s.msgs);
    m.entries = mirrorWith({}).entries; // the mirror made the channel
    await s.pass(T0 + 16_000, LIVE_PROBE); // no grace period for a channel
    expect(s.msgs.thread).toEqual({ components: [], content: `${THREAD_REST}\n✅ Now has its channel: <#${CHANNEL}>` });
    expect(s.msgs.alert).toEqual({ components: [], content: `${ALERT.replace("⚠️", "✅")}\n✅ Now has its channel: <#${CHANNEL}>` });
    const after = structuredClone(s.msgs);
    m.entries[0]!.archived = true;
    await s.pass(LATER, ENDED_PROBE);
    await s.pass(LATER + ENDED_CONFIRM_MS, ENDED_PROBE);
    expect(s.msgs).toEqual(after);
    expect([...readJanitorState(s.file).done].sort()).toEqual(["alert", "thread"]);
  });

  test("the job ended and its shell stays open: Stop goes and the Ended line comes, after 60 s of equal checks", async () => {
    const s = setup(mirrorWith({ archived: true }));
    await s.pass(LATER, ENDED_PROBE);
    await s.pass(LATER + ENDED_CONFIRM_MS - 1, ENDED_PROBE);
    unchanged(s.msgs);
    await s.pass(LATER + ENDED_CONFIRM_MS, ENDED_PROBE);
    expect(s.msgs).toEqual({
      thread: { components: [], content: `${THREAD_REST}\n${JANITOR_LINES["stack-job"]}` },
      alert: { components: [], content: `${ALERT}\n${JANITOR_LINES["stack-job"]}` },
    });
  });

  test("a worker that comes back within the 60 s starts the wait over", async () => {
    const s = setup(mirrorWith({ archived: true }));
    await s.pass(LATER, ENDED_PROBE);
    await s.pass(LATER + 30_000, LIVE_PROBE);
    await s.pass(LATER + ENDED_CONFIRM_MS, ENDED_PROBE);
    unchanged(s.msgs);
  });

  test("one old check is no proof: a gap in the checks starts the wait over", () => {
    const e = new EndedPanes();
    e.record(new Set([PANE]), T0);
    expect(e.confirmed(T0 + ENDED_CONFIRM_MS).size).toBe(0); // no second check yet
    e.record(new Set([PANE]), T0 + ENDED_CONFIRM_MS);
    expect([...e.confirmed(T0 + ENDED_CONFIRM_MS)]).toEqual([PANE]);
    expect(e.confirmed(T0 + ENDED_CONFIRM_MS + ENDED_MAX_GAP_MS + 1).size).toBe(0);
    e.record(new Set([PANE]), T0 + ENDED_CONFIRM_MS + ENDED_MAX_GAP_MS + 1);
    expect(e.confirmed(T0 + ENDED_CONFIRM_MS + ENDED_MAX_GAP_MS + 1).size).toBe(0);
  });

  test("the owner tapped Stop before the channel came: the notice still gets the link, once", async () => {
    const s = setup(mirrorWith({}));
    s.msgs.thread = { content: `${THREAD_REST}\n-# ⏹️ Stopped by owner.`, components: [] };
    await s.pass(LATER, LIVE_PROBE);
    await s.pass(LATER + 15_000, LIVE_PROBE);
    expect(s.msgs.thread!.content).toBe(`${THREAD_REST}\n-# ⏹️ Stopped by owner.\n✅ Now has its channel: <#${CHANNEL}>`);
    expect(s.edits()).toBe(2); // one per notice
    rmSync(s.file); // the done list was lost: a linked notice needs no second edit
    await s.pass(LATER + 30_000, LIVE_PROBE);
    expect(s.edits()).toBe(2);
  });

  test("the outcome changes just before the edit: no Ended line; the next pass links the channel", async () => {
    const m = mirrorWith();
    const s = setup(m);
    await s.pass(LATER, ENDED_PROBE);
    s.onFetch(() => (m.entries = mirrorWith({}).entries));
    await s.pass(LATER + ENDED_CONFIRM_MS, ENDED_PROBE);
    expect(s.msgs.thread!.components).toEqual(stop);
    await s.pass(LATER + ENDED_CONFIRM_MS + 15_000, ENDED_PROBE);
    expect(s.msgs.thread!.content).toBe(`${THREAD_REST}\n✅ Now has its channel: <#${CHANNEL}>`);
    expect(s.msgs.alert!.content).not.toContain("Ended");
  });

  test("an edit that keeps failing is tried once by the 15 s pass, then by janitor runs, 6 tries in total", async () => {
    const s = setup(mirrorWith({ archived: true }), new Set([PANE]), false);
    for (let i = 0; i <= 10; i++) await s.pass(LATER + i * 15_000, ENDED_PROBE);
    expect(s.edits()).toBe(2);
    for (let i = 11; i <= 20; i++) {
      await s.pass(LATER + i * 15_000, ENDED_PROBE);
      await s.janitor();
    }
    expect(s.edits()).toBe(12); // two notices, 6 tries each
  });

  for (const [what, entries, probeOut, panes] of [
    ["live job without a channel", [], LIVE_PROBE, new Set([PANE])],
    ["live thread-only pane", [{ threadOnly: true }], LIVE_PROBE, new Set([PANE])],
    ["mirrored channel that Discord no longer has", [{ channelId: GONE }], LIVE_PROBE, new Set([PANE])],
    ["same pane id on the Mac", [{ machine: "mac" }], LIVE_PROBE, new Set([PANE])],
    ["Herdr pane list unreadable", [], ENDED_PROBE, null],
    ["process info unreadable", [], probe('{"error":{"code":"timeout"}}'), new Set([PANE])],
    ["process check failed", [], "", new Set([PANE])],
    ["empty process list", [], probe(info(SHELL), ""), new Set([PANE])],
  ] as [string, Partial<MirrorEntry>[], string, ReadonlySet<string> | null][]) {
    test(`${what}: unchanged`, async () => {
      const s = setup(mirrorWith(...entries), panes);
      for (let i = 0; i <= 8; i++) await s.pass(LATER + i * 15_000, probeOut);
      unchanged(s.msgs);
    });
  }
});

describe("pane probe", () => {
  test("one script for all panes; ids that are not plain pane ids are left out", () => {
    expect(paneProbeScript([])).toBe("");
    expect(paneProbeScript(["x'; rm -rf /"])).toBe("");
    expect(paneProbeScript(["wB:p1", "wB:p2"]).match(/process-info/g)).toHaveLength(2);
  });
  test("several panes: only those without a job process are ended", () => {
    const omp = JSON.stringify({ result: { process_info: { pane_id: "wB:p2", shell_pid: 200, foreground_processes: [{ name: "omp", argv: ["omp"] }] } } });
    expect([...endedInProbe(`${info(SHELL)}\n\n@@\n${omp}\n\n@@\n100 1 bash bash\n200 1 bash bash\n`)]).toEqual([PANE]);
  });
});

describe("thread-only panes move to channels in turn", () => {
  // `error`: the answer for a create of the first pane. Hourly passes, rig before Mac, as Mirror.sync runs them.
  for (const [what, error, second] of [
    ["generic refusal", "Invalid Form Body", "rig"],
    ["category-full refusal", "Maximum number of channels in category reached (50)", "rig"],
    ["the refused pane is on the rig, the next one on the Mac", "Invalid Form Body", "mac"],
  ] as const) {
    test(`a pane that Discord always refuses does not block the next pane for ever: ${what}`, async () => {
      const bad: LivePane = { ...live, paneId: "a", tabId: "ta", name: "bad" };
      const good: LivePane = { ...live, machine: second, paneId: "b", tabId: "tb", name: "good" };
      const m = mirrorWith({ ...bad, channelId: "T1", threadOnly: true }, { ...good, channelId: "T2", threadOnly: true });
      const cache = new Map<string, unknown>([
        ["T1", { id: "T1", isThread: () => false }],
        ["T2", { id: "T2", isThread: () => false }],
        ...[CATEGORY_IDS.rig, CATEGORY_IDS.mac].map((id): [string, unknown] => [id!, { id, name: "🖥️", parentId: null, type: 4, position: 2, permissionOverwrites: { cache: new Map() } }]),
      ]);
      const tries: string[] = [];
      const g = { channels: { cache, setPositions: async () => {}, create: async (o: { name: string; parent?: string }) => {
        tries.push(o.name);
        if (o.name.includes("bad")) throw new Error(error);
        const c = { id: "777", name: o.name, parentId: o.parent ?? null, type: 0, topic: "", setTopic: async () => {} };
        cache.set(c.id, c);
        return c;
      } } } as unknown as Guild;
      const sync = async () => {
        await m.apply(g, "rig", second === "rig" ? [bad, good] : [bad]);
        if (second === "mac") await m.apply(g, "mac", [good]);
      };
      setSystemTime(new Date(T0));
      await sync();
      await sync();
      expect(tries.filter((n) => n.includes("bad"))).toHaveLength(1); // one refused create an hour
      setSystemTime(new Date(T0 + 61 * 60_000));
      await sync();
      expect(m.ownChannel(second, "b", () => true)).toBe("777");
      expect(m.ownChannel("rig", "a", () => true)).toBeUndefined();
    });
  }
});
