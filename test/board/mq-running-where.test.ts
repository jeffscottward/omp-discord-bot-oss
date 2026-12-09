import { describe, expect, test } from "bun:test";
import { boatWorkerPanes } from "../../src/mirror/mirror.ts";
import { cardRows, herdrPlace, jobHost, rowLine, type FmCard, type JobPlace, type Resolvers } from "../../src/board/masterqueue.ts";

// Card mq-running-where (owner 2026-11-22): each Running row shows one emoji for where the job runs.
const NOW = 1_800_000_000_000;
const panes = [{ pane_id: "wB:p1", tab_id: "wB:t1" }, { pane_id: "wB:p2", tab_id: "wB:t2" }];
const tabs = [{ tab_id: "wB:t1", label: "rig-job" }, { tab_id: "wB:t2", label: "boat-job" }];
const boat = boatWorkerPanes("bash\n/usr/bin/python3 /home/u/.local/bin/fm-boat-worker --card x --pane wB:p2\n");

function lineFor(job: string): string {
  const res: Resolvers = {
    job: (j) => {
      const live = herdrPlace(j, panes, tabs);
      const host = jobHost(j, live, boat);
      return live ? { ...live, ...(host ? { host } : {}) } : host ? ({ host } as JobPlace) : undefined;
    },
  };
  const cards: FmCard[] = [{ id: "c1", t: "Card one", s: "running", job, cts: NOW - 60_000 }];
  const rows = cardRows(cards, new Map(), NOW, "", res);
  expect(rows).toHaveLength(1);
  return rowLine(rows[0]!, NOW).split("\n")[0]!;
}

describe("running row host emoji", () => {
  test("rig Herdr pane -> 🖥️", () => expect(lineFor("wB:p1")).toStartWith("⚙️🖥️🤖 "));
  test("rig tab label -> 🖥️", () => expect(lineFor("rig-job")).toStartWith("⚙️🖥️🤖 "));
  test("Boat worker pane -> ⛵", () => expect(lineFor("wB:p2")).toStartWith("⚙️⛵🤖 "));
  test("no Mac source today -> no emoji, never guessed", () => expect(lineFor("mac:wA:p9")).toStartWith("⚙️🤖 Card one"));
  test("closed or unknown pane -> no emoji", () => {
    expect(lineFor("wB:p77")).toStartWith("⚙️🤖 Card one");
    expect(lineFor("some-label")).toStartWith("⚙️🤖 Card one");
  });
  test("Herdr not reachable -> no emoji", () => expect(jobHost("wB:p1", undefined, new Set())).toBeUndefined());
  test("RemoteVPS -> ☁️ host (bot row, not a Running row)", () => expect(jobHost("remote-vps:x.service", undefined, new Set())).toBe("vps"));
  test("non-running rows get no host emoji", () => {
    const line = rowLine({ key: "card:x", title: "Queued", where: "w", state: "queued", at: NOW, host: "rig" }, NOW);
    expect(line).not.toContain("🖥️");
  });
});

test("boatWorkerModels: pane -> --model of a live fm-boat-worker (card provider-logo-emoji)", () => {
  const { boatWorkerModels } = require("../../src/mirror/mirror.ts");
  const m = boatWorkerModels("/usr/bin/python3 /home/u/.local/bin/fm-boat-worker --card x --pane wB:p2 --model anthropic/claude-opus-5-5\n/usr/bin/python3 fm-boat-worker --card y --pane wB:p3\nvim --model z --pane q\n");
  expect(m.get("wB:p2")).toBe("anthropic/claude-opus-5-5");
  expect(m.has("wB:p3")).toBe(false);
  expect(m.has("q")).toBe(false);
});
