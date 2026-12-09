import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Mirror, type MirrorEntry } from "../../src/mirror/mirror.ts";

const e = (id: string, archived: boolean, extra: Partial<MirrorEntry> = {}): MirrorEntry =>
  ({ machine: "rig", paneId: id, tabId: `t-${id}`, workspace: "w", tab: id, name: id, channelId: `c-${id}`, archived, ...extra }) as MirrorEntry;

test("pruneArchived drops only archived entries whose channel is gone", () => {
  const m = new Mirror(null, join(mkdtempSync(join(tmpdir(), "prune-")), "agents.json"), new Set(["c-det"]));
  m.entries = [e("live", false), e("liveGone", false), e("arch", true), e("archGone", true), e("thr", true, { threadOnly: true }), e("det", true)];
  const have = new Set(["c-live", "c-arch"]);
  expect(m.pruneArchived((id) => have.has(id))).toBe(1);
  expect(m.entries.map((x) => x.paneId)).toEqual(["live", "liveGone", "arch", "thr", "det"]);
});
