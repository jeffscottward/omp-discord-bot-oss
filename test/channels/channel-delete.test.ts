import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HOSTS, Mirror, tabHasBusyPane } from "../../src/mirror/mirror.ts";

const saved = HOSTS[0]!.herdr;
const savedPs = HOSTS[0]!.psCmd;
afterEach(() => {
  HOSTS[0]!.herdr = saved;
  HOSTS[0]!.psCmd = savedPs;
});
/** Fake herdr: `pane list` prints the given panes; `tab close` records the id. */
function fakeHerdr(panes: object[]): { dir: string } {
  const dir = mkdtempSync(join(tmpdir(), "herdr-"));
  const bin = join(dir, "herdr");
  writeFileSync(join(dir, "panes.json"), JSON.stringify({ result: { panes } }));
  writeFileSync(bin, `#!/bin/sh\nif [ "$1 $2" = "pane list" ]; then cat ${dir}/panes.json; elif [ "$1 $2" = "tab close" ]; then echo "$3" > ${dir}/closed; else exit 1; fi\n`);
  chmodSync(bin, 0o755);
  HOSTS[0]!.herdr = bin;
  HOSTS[0]!.psCmd = "true";
  return { dir };
}

function mirror(): Mirror {
  const m = new Mirror(null, join(mkdtempSync(join(tmpdir(), "map-")), "agents.json"));
  m.entries = [{ machine: "rig", paneId: "w:p1", tabId: "w:t1", workspace: "w", tab: "Demo", name: "demo", channelId: "C1", archived: false }];
  return m;
}

test("idle tab is closed and the mapping dropped", async () => {
  const { dir } = fakeHerdr([{ pane_id: "w:p1", tab_id: "w:t1", agent_status: "idle" }]);
  const m = mirror();
  expect(await m.closeDeleted("C1")).toEqual({ tab: "Demo", result: "closed" });
  expect(readFileSync(join(dir, "closed"), "utf8").trim()).toBe("w:t1");
  expect(m.entries.length).toBe(0);
});

test("working or waiting tab stays open", async () => {
  for (const status of ["working", "blocked"]) {
    fakeHerdr([{ pane_id: "w:p1", tab_id: "w:t1", agent_status: status }]);
    const m = mirror();
    expect((await m.closeDeleted("C1"))?.result).toBe("busy");
    expect(m.entries.length).toBe(1);
  }
});

test("unknown pane state or unmapped channel does nothing", async () => {
  fakeHerdr([]);
  expect((await mirror().closeDeleted("C1"))?.result).toBe("unknown");
  expect(await mirror().closeDeleted("other")).toBeNull();
});

test("tabHasBusyPane detects working, blocked, and live Boat panes", () => {
  const panes = [
    { pane_id: "w:p1", tab_id: "w:t1", agent_status: "idle" },
    { pane_id: "w:p2", tab_id: "w:t1", agent_status: null },
    { pane_id: "w:p3", tab_id: "w:t2", agent_status: "idle" },
  ];
  expect(tabHasBusyPane(panes, "w:t1", new Set())).toBe(false);
  expect(tabHasBusyPane(panes, "w:t1", new Set(["w:p2"]))).toBe(true);
  expect(tabHasBusyPane(panes, "w:t2", new Set(["w:p2"]))).toBe(false);
});

test("live Boat pane (or sibling Boat pane in same tab) blocks tab close", async () => {
  // Boat pane itself reports agent_status: null in Herdr
  fakeHerdr([{ pane_id: "w:p1", tab_id: "w:t1", agent_status: null }]);
  HOSTS[0]!.psCmd = "printf 'python3 /r/fm-boat-worker --env omp-public --pane w:p1\\n'";
  const m1 = mirror();
  expect((await m1.closeDeleted("C1"))?.result).toBe("busy");
  expect(m1.entries.length).toBe(1);

  // Deleted channel's pane is idle, but sibling pane in the same tab runs fm-boat-worker
  fakeHerdr([
    { pane_id: "w:p1", tab_id: "w:t1", agent_status: "idle" },
    { pane_id: "w:p2", tab_id: "w:t1", agent_status: null },
  ]);
  HOSTS[0]!.psCmd = "printf 'python3 /r/fm-boat-worker --env omp-public --pane w:p2\\n'";
  const m2 = mirror();
  expect((await m2.closeDeleted("C1"))?.result).toBe("busy");
  expect(m2.entries.length).toBe(1);
});

test("closeDeleted fails closed (unknown) when ps command fails", async () => {
  fakeHerdr([{ pane_id: "w:p1", tab_id: "w:t1", agent_status: "idle" }]);
  HOSTS[0]!.psCmd = "exit 1";
  const m = mirror();
  expect((await m.closeDeleted("C1"))?.result).toBe("unknown");
  expect(m.entries.length).toBe(1);
});

test("closeDeleted fails closed (unknown) when zero-exit output omits separator", async () => {
  HOSTS[0]!.herdr = "echo '{\"result\":{\"panes\":[]}}'; exit 0 #";
  HOSTS[0]!.psCmd = "true";
  const m = mirror();
  expect((await m.closeDeleted("C1"))?.result).toBe("unknown");
  expect(m.entries.length).toBe(1);
});
