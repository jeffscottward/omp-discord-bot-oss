import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  addStackJobs,
  isStackJobLive,
  readStackJobs,
  saveStackJobs,
  STACK_JOB_GRACE_MS,
  STACK_JOBS_CAP,
  type StackJobRecord,
} from "../../src/mirror/stackjobs.ts";

function tmpFile(): { dir: string; file: string } {
  const dir = mkdtempSync(join(tmpdir(), "stackjobs-"));
  return { dir, file: join(dir, "stack-jobs.json") };
}

describe("src/mirror/stackjobs.ts", () => {
  test("readStackJobs handles missing/corrupt files and filters invalid entries", () => {
    const { dir, file } = tmpFile();
    try {
      expect(readStackJobs(file)).toEqual([]);
      writeFileSync(file, "{bad json");
      expect(readStackJobs(file)).toEqual([]);
      writeFileSync(
        file,
        JSON.stringify([
          { channelId: "c1", messageId: "m1", machine: "rig", paneId: "wB:p1", createdAt: 1000 },
          { channelId: "c2", messageId: "m2", machine: "other", paneId: "wB:p2", createdAt: 1000 },
          { channelId: "c3", messageId: "m3", machine: "mac", paneId: "wB:p3", createdAt: Number.NaN },
          null,
        ]),
      );
      expect(readStackJobs(file)).toEqual([{ channelId: "c1", messageId: "m1", machine: "rig", paneId: "wB:p1", createdAt: 1000 }]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("addStackJobs persists atomically, deduplicates messageId, and enforces cap", () => {
    const { dir, file } = tmpFile();
    try {
      const a: StackJobRecord = { channelId: "c1", messageId: "m1", machine: "rig", paneId: "wB:p1", createdAt: 1000 };
      const b: StackJobRecord = { channelId: "c2", messageId: "m2", machine: "rig", paneId: "wB:p1", createdAt: 1000 };
      addStackJobs(file, [a, b, a]);
      expect(readStackJobs(file)).toEqual([a, b]);

      const many: StackJobRecord[] = Array.from({ length: STACK_JOBS_CAP + 25 }, (_, idx) => ({
        channelId: "c",
        messageId: `msg-${idx}`,
        machine: "rig",
        paneId: `wB:p${idx}`,
        createdAt: 1000 + idx,
      }));
      saveStackJobs(file, many);
      const got = readStackJobs(file);
      expect(got).toHaveLength(STACK_JOBS_CAP);
      expect(got[0]?.messageId).toBe("msg-25");
      expect(got[got.length - 1]?.messageId).toBe(`msg-${STACK_JOBS_CAP + 24}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("isStackJobLive enforces grace window, Mac/null fail-safe, and rig pane liveness", () => {
    const t0 = 1_700_000_000_000;
    const rigJob: StackJobRecord = { channelId: "c1", messageId: "m1", machine: "rig", paneId: "wB:p47G", createdAt: t0 };
    const macJob: StackJobRecord = { channelId: "c2", messageId: "m2", machine: "mac", paneId: "wB:p99", createdAt: t0 };

    // Inside grace window: stays live even if pane is not listed yet.
    expect(isStackJobLive(rigJob, new Set(), t0 + STACK_JOB_GRACE_MS - 1)).toBe(true);
    // Past grace window: dead rig pane -> false, live rig pane -> true.
    expect(isStackJobLive(rigJob, new Set(), t0 + STACK_JOB_GRACE_MS)).toBe(false);
    expect(isStackJobLive(rigJob, new Set(["wB:p47G"]), t0 + STACK_JOB_GRACE_MS)).toBe(true);
    // Herdr unreachable (null): fail-safe true.
    expect(isStackJobLive(rigJob, null, t0 + STACK_JOB_GRACE_MS + 60_000)).toBe(true);
    // Non-rig (mac) pane: fail-safe true.
    expect(isStackJobLive(macJob, new Set(), t0 + STACK_JOB_GRACE_MS + 60_000)).toBe(true);
  });
});
