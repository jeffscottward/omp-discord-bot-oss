import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  applyEvent,
  Mirror,
  renderProgress,
  sanitizeCrashError,
  sessionEvents,
  TURN_CRASH_PREFIX,
  type MirrorEntry,
} from "../../src/mirror/mirror.ts";
import { isStatusCard, isWorkingCard } from "../../src/mirror/statuskeeper.ts";

const T0 = Date.parse("2026-12-13T22:10:27.527Z");

// Exact fixture structure from the 2026-12-13 gr-retell-business-profile-address E2BIG turn-1 crash.
const E2BIG_INCIDENT_LINES = [
  { type: "session", version: 3, id: "01a27175-1247-7621-bf1d-7ae520b84eca", timestamp: "2026-12-13T22:10:27.527Z", cwd: "/home/owner/Github/example-org/os" },
  { type: "model_change", id: "0e89bd1c", parentId: null, timestamp: "2026-12-13T22:10:27.729Z", model: "antigravity-cli/gemini-4-neon" },
  {
    type: "message",
    id: "6bfee016",
    parentId: "32b5ebe6",
    timestamp: "2026-12-13T22:10:32.600Z",
    message: { role: "user", content: [{ type: "text", text: "Read task.md and do the task." }] },
  },
  {
    type: "message",
    id: "b14c8db2",
    parentId: "7cdb6ae0",
    timestamp: "2026-12-13T22:10:32.616Z",
    message: {
      role: "assistant",
      content: [],
      api: "antigravity-acp",
      provider: "antigravity-cli",
      model: "gemini-4-neon",
      stopReason: "error",
      errorMessage: "E2BIG: argument list too long, posix_spawn '/home/owner/.omp/antigravity-cli/bin/1.5.30/agy'",
    },
  },
];

const toJsonl = (rows: object[]) => `${rows.map((r) => JSON.stringify(r)).join("\n")}\n`;

afterEach(() => setSystemTime());

describe("mirror turn-crash error visibility (card dead-channel-e2big-error-guard)", () => {
  test("sanitizeCrashError strips mentions and backticks while preserving underscores and paths", () => {
    expect(sanitizeCrashError("E2BIG: posix_spawn '/home/u/.omp/agy'\nwith `ticks` @everyone <@12345>")).toBe(
      "E2BIG: posix_spawn '/home/u/.omp/agy' with 'ticks' @\u200beveryone [mention]",
    );
    expect(sanitizeCrashError("")).toBe("unknown error");
    expect(sanitizeCrashError(undefined)).toBe("unknown error");
  });

  test("turn-1 E2BIG crash (p.count === 0, no working card) posts visible error and deduplicates across restart", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mirror-e2big-"));
    try {
      const session = join(dir, "s.jsonl");
      const store = join(dir, "agents.json");
      writeFileSync(session, "");
      const m = new Mirror(null, store);
      const entry: MirrorEntry = {
        machine: "rig",
        paneId: "wB:p472",
        tabId: "wB:t472",
        workspace: "wB",
        tab: "gr-retell-business-profile-address",
        name: "gr-retell-business-profile-address",
        channelId: "C_RET",
        archived: false,
        sessionFile: session,
      };
      m.entries = [entry];

      const posted: string[] = [];
      const statusCalls: string[] = [];
      const post = async (_ch: string, text: string) => void posted.push(text);
      const status = async (_ch: string, text: string, msgId?: string) => {
        statusCalls.push(`${msgId ? "edit" : "send"}:${text}`);
        return msgId ?? "S1";
      };

      setSystemTime(new Date(T0));
      await m.tail(post, status); // first sight on empty session

      appendFileSync(session, toJsonl(E2BIG_INCIDENT_LINES));
      setSystemTime(new Date(T0 + 6_000));
      await m.tail(post, status);

      expect(posted).toHaveLength(1);
      expect(posted[0]).toStartWith(`${TURN_CRASH_PREFIX} (\`error\`): `);
      expect(posted[0]).toContain("E2BIG: argument list too long, posix_spawn");
      expect(posted[0]).toContain("agy");
      expect(entry.lastErrorKey).toBe(`${session}:b14c8db2`);

      // Simulate bot restart loading agents.json from disk and re-tailing (even if offset resets): no duplicate spam.
      const m2 = new Mirror(null, store);
      expect(m2.entries[0]?.lastErrorKey).toBe(`${session}:b14c8db2`);
      m2.entries[0]!.offset = 0;
      await m2.tail(post, status);
      expect(posted).toHaveLength(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("first-sight turn-1 crash (crash landed before first mirror.tail poll) still posts once", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mirror-firstsight-"));
    try {
      const session = join(dir, "s.jsonl");
      const store = join(dir, "agents.json");
      writeFileSync(session, toJsonl(E2BIG_INCIDENT_LINES));
      const m = new Mirror(null, store);
      m.entries = [
        {
          machine: "rig",
          paneId: "wB:p472",
          tabId: "wB:t472",
          workspace: "wB",
          tab: "os",
          name: "os",
          channelId: "C_FS",
          archived: false,
          sessionFile: session,
        },
      ];
      const posted: string[] = [];
      const post = async (_ch: string, text: string) => void posted.push(text);

      // Bot discovers the pane 10 seconds after the turn-1 E2BIG crash already occurred.
      setSystemTime(new Date(T0 + 15_000));
      await m.tail(post, undefined, undefined, () => T0 + 15_000);
      expect(posted).toHaveLength(1);
      expect(posted[0]).toContain("E2BIG: argument list too long");

      // Old session (> 5 min old) on first sight does NOT spam.
      const mOld = new Mirror(null, join(dir, "agents-old.json"));
      mOld.entries = [
        {
          machine: "rig",
          paneId: "wB:pOLD",
          tabId: "wB:tOLD",
          workspace: "wB",
          tab: "old",
          name: "old",
          channelId: "C_OLD",
          archived: false,
          sessionFile: session,
        },
      ];
      const oldPosted: string[] = [];
      await mOld.tail(async (_c, t) => void oldPosted.push(t), undefined, undefined, () => T0 + 20 * 60_000);
      expect(oldPosted).toHaveLength(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("working progress card closes as ❌ Crashed instead of ✅ Finished, and isStatusCard distinguishes card vs alert", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mirror-card-crash-"));
    try {
      const session = join(dir, "s.jsonl");
      writeFileSync(session, "");
      const m = new Mirror(null, join(dir, "agents.json"));
      const entry: MirrorEntry = {
        machine: "rig",
        paneId: "wB:pWORK",
        tabId: "wB:tWORK",
        workspace: "wB",
        tab: "JOB1",
        name: "job1",
        channelId: "C_WORK",
        archived: false,
        sessionFile: session,
      };
      m.entries = [entry];
      const posted: string[] = [];
      const statuses: string[] = [];
      const post = async (_ch: string, text: string) => void posted.push(text);
      const status = async (_ch: string, text: string, msgId?: string) => {
        statuses.push(text);
        return msgId ?? "M_CARD";
      };

      setSystemTime(new Date(T0));
      await m.tail(post, status);
      appendFileSync(
        session,
        toJsonl([
          { type: "message", id: "u1", timestamp: new Date(T0 + 1000).toISOString(), message: { role: "user", content: "work" } },
          {
            type: "message",
            id: "a1",
            timestamp: new Date(T0 + 2000).toISOString(),
            message: { role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id: "tc1", name: "bash", arguments: { i: "run" } }] },
          },
        ]),
      );
      await m.tail(post, status);
      expect(statuses.at(-1)).toContain("⚙️ **JOB1** · working");

      appendFileSync(
        session,
        toJsonl([
          {
            type: "message",
            id: "a2",
            timestamp: new Date(T0 + 4000).toISOString(),
            message: { role: "assistant", stopReason: "error", content: [], errorMessage: "upstream boom" },
          },
        ]),
      );
      await m.tail(post, status);

      const closedCard = statuses.at(-1)!;
      expect(closedCard).toContain("❌ **JOB1** · Crashed");
      expect(closedCard).not.toContain("✅");
      expect(isStatusCard(closedCard)).toBe(true);
      expect(isWorkingCard(closedCard)).toBe(false);
      // Standalone crash notice must NEVER be mistaken for a status card (StatusKeeper must not delete it).
      expect(posted).toHaveLength(1);
      expect(isStatusCard(posted[0]!)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("reused 0-tool status card flips urgently to ❌ Crashed on turn-1 error", () => {
    const reused = { msgId: "M1", startTs: T0, lastTs: T0, count: 0, steps: [], state: "working" as const };
    const r = applyEvent(reused, { kind: "stopped", ts: T0 + 3000, reason: "error", error: "E2BIG", entryId: "e1" });
    expect(r.urgent).toBe(true);
    expect(r.p?.state).toBe("stopped");
    expect(r.p?.reason).toBe("error");
    expect(renderProgress("OS", r.p!)).toContain("❌ **OS** · Crashed");
  });

  test("sessionEvents preserves entryId on stopped events when present", () => {
    const { events } = sessionEvents(Buffer.from(toJsonl(E2BIG_INCIDENT_LINES)));
    const stop = events.find((ev) => ev.kind === "stopped");
    expect(stop).toMatchObject({
      kind: "stopped",
      reason: "error",
      entryId: "b14c8db2",
    });
  });
});
