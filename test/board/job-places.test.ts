import { describe, expect, test } from "bun:test";
import { HERDR_MAX_AGE_MS, JobPlaces } from "../../src/main/job-places.ts";
import type { MirrorEntry, RigHerdr } from "../../src/mirror/mirror-types.ts";

const NOW = 1_800_000_000_000;
const entry = (o: Partial<MirrorEntry>): MirrorEntry => ({ machine: "rig", paneId: "wB:p1", tabId: "wB:t1", tab: "fix-login", channelId: "11", name: "rig-fix-login", ...o }) as MirrorEntry;
const herdr = (o: Partial<RigHerdr> = {}): RigHerdr => ({
  at: NOW,
  panes: JSON.stringify({ result: { panes: [{ pane_id: "wB:p1", tab_id: "wB:t1", agent_status: "working" }, { pane_id: "wB:p2", tab_id: "wB:t2" }] } }),
  tabs: JSON.stringify({ result: { tabs: [{ tab_id: "wB:t1", label: "fix-login" }, { tab_id: "wB:t2", label: "boat-job" }] } }),
  ps: "python3 /x/mc-boat-worker --pane wB:p2 --model anthropic/claude-opus-5-6\n",
  ...o,
});
const places = (entries: MirrorEntry[], h: RigHerdr | null, now = NOW) => new JobPlaces({ stateDir: "/nonexistent", entries: () => entries, herdr: () => h, now: () => now });

describe("JobPlaces (card bot-board-redraw-minute-stall)", () => {
  test("a mirrored pane is found by pane id, tab id and tab name", () => {
    const p = places([entry({})], herdr());
    for (const job of ["wB:p1", "wB:t1", "fix-login"]) {
      expect(p.place(job)).toMatchObject({ channelId: "11", tab: "fix-login", session: "wB:p1", agent: "working", host: "rig" });
      expect(p.channel(job)).toBe("11");
    }
  });
  test("an archived pane keeps its tab name, without a channel; a pane of another machine is no match", () => {
    const old = places([entry({ archived: true })], herdr());
    expect(old.channel("wB:p1")).toBeUndefined();
    expect(old.place("wB:p1")).toMatchObject({ tab: "fix-login" });
    expect(old.place("wB:p1")).not.toHaveProperty("channelId");
    expect(places([entry({ machine: "mac" })], null).place("wB:p1")).toBeUndefined();
  });
  test("a Boat job without a mirrored pane has its host and the mark of its worker's model", () => {
    const place = places([], herdr()).place("wB:p2");
    expect(place).toMatchObject({ tab: "boat-job", host: "boat" });
    expect(place?.mark).toBeTruthy();
  });
  test("a pane that Herdr does not list is closed; without a good, new answer nothing is known", () => {
    expect(places([], herdr()).place("wB:p9")).toEqual({ gone: true });
    for (const p of [places([], null), places([], herdr({ panes: "error" })), places([], herdr(), NOW + HERDR_MAX_AGE_MS + 1)]) {
      expect(p.snapshot()).toBeNull();
      expect(p.place("wB:p9")).toBeUndefined();
    }
  });
  test("one Herdr answer is parsed once; a new one is used at once", () => {
    let now = herdr();
    const p = new JobPlaces({ stateDir: "/nonexistent", entries: () => [], herdr: () => now, now: () => NOW });
    const first = p.snapshot();
    expect(p.snapshot()).toBe(first);
    now = herdr({ panes: JSON.stringify({ result: { panes: [] } }) });
    expect(p.snapshot()?.panes).toEqual([]);
  });
});
