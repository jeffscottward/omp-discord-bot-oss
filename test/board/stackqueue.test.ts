import { describe, expect, test } from "bun:test";
import { renderStackRunningLines, renderStackSubQueue } from "../../src/board/stackqueue.ts";
import type { FmCard, Resolvers } from "../../src/board/masterqueue.ts";

describe("renderStackRunningLines", () => {
  const res: Resolvers = {
    job: (job) => {
      if (job === "wB:p1") return { channelId: "1450000000574619648", tab: "rig-stack-queue" };
      if (job === "wB:p2") return { tab: "rig-no-channel-yet", session: "s2" };
      if (job === "wB:p3") return { channelId: "1450000000583008256", tab: "rig-other-stack" };
      return undefined;
    },
    areaStack: (area) => (area === "discord-bot" ? "discord" : undefined),
  };

  test("lists running jobs for the stack with clickable <#channelId> links and omits finished/other-stack jobs", () => {
    const cards: FmCard[] = [
      { id: "c1", t: "Fix stack queue", s: "running", stack: "discord", job: "wB:p1" },
      { id: "c2", t: "Pending channel job", s: "running", area: "discord-bot", job: "wB:p2" },
      { id: "c3", t: "Finished job", s: "done", stack: "discord", job: "wB:p1" },
      { id: "c4", t: "Planned job", s: "planned", stack: "discord", job: "wB:p1" },
      { id: "c5", t: "Partial job", s: "partial", stack: "discord", job: "wB:p1" },
      { id: "c6", t: "Other stack job", s: "running", stack: "vertex", job: "wB:p3" },
      { id: "c7", t: "Background unit", s: "running", stack: "discord", job: "omp-discord-bot.service" },
      { id: "c8", t: "RemoteVPS unit", s: "running", stack: "discord", job: "remotevps:vertex-web" },
    ];

    const lines = renderStackRunningLines({
      stack: "discord",
      cards,
      res,
      dash: "https://dash.example/firstmate/",
    });

    expect(lines).toEqual([
      "⚙️ Fix stack queue → <#1450000000574619648>",
      "⚙️ [Pending channel job](<https://dash.example/firstmate/?item=c2>) (rig-no-channel-yet)",
    ]);
  });

  test("truncates when running jobs exceed maxItems", () => {
    const cards: FmCard[] = [
      { id: "a", t: "Job A", s: "running", stack: "discord", job: "wB:p1" },
      { id: "b", t: "Job B", s: "running", stack: "discord", job: "wB:p1" },
      { id: "c", t: "Job C", s: "running", stack: "discord", job: "wB:p1" },
    ];
    const lines = renderStackRunningLines({ stack: "discord", cards, res, maxItems: 2 });
    expect(lines).toEqual([
      "⚙️ Job A → <#1450000000574619648>",
      "⚙️ Job B → <#1450000000574619648>",
      "… 1 more",
    ]);
  });

  test("returns empty array when no running jobs exist for the stack", () => {
    const cards: FmCard[] = [
      { id: "c3", t: "Finished job", s: "done", stack: "discord", job: "wB:p1" },
    ];
    expect(renderStackRunningLines({ stack: "discord", cards, res })).toEqual([]);
  });
});
describe("renderStackSubQueue (live Stack Sub-Queue + 5-row component cap)", () => {
  test("renders host/Boat indicator, model, elapsed timestamp, tool + step count and <= 5 component rows for 1-4 jobs", () => {
    const T0 = 1_796_333_580_000;
    const cards: FmCard[] = [
      { id: "card-boat", t: "Boat live status card", s: "running", stack: "meta-dev", job: "wB:p1" },
      { id: "card-rig", t: "Rig guardrails polish", s: "running", stack: "meta-dev", job: "wB:p2" },
    ];
    const res: Resolvers = {
      job: (j) =>
        j === "wB:p1"
          ? { channelId: "1450000000574619648", tab: "boat-live", host: "boat" }
          : { channelId: "1450000000578813952", tab: "rig-guard", host: "rig" },
    };
    const sub = renderStackSubQueue({
      stack: "meta-dev",
      cards,
      res,
      live: {
        "card-boat": {
          host: "boat",
          model: "antigravity-cli/gemini-4-neon",
          startedAt: T0,
          lastTool: "bash",
          lastToolDone: false,
          steps: 14,
          paneId: "wB:p1",
          channelId: "1450000000574619648",
          sandboxId: "bx_abc123",
        },
        "card-rig": {
          host: "rig",
          model: "anthropic/claude-opus-5-5",
          startedAt: T0 - 120_000,
          lastTool: "edit",
          lastToolDone: true,
          steps: 7,
          paneId: "wB:p2",
          channelId: "1450000000578813952",
        },
      },
    });

    expect(sub.jobs.length).toBe(2);
    expect(sub.lines[0]).toContain("⛵");
    expect(sub.lines[0]).toContain("Boat live status card");
    expect(sub.lines[0]).toContain("<#1450000000574619648>");
    expect(sub.lines[0]).toContain("`gemini-4-neon`");
    expect(sub.lines[0]).toContain(`<t:${Math.floor(T0 / 1000)}:R>`);
    expect(sub.lines[0]).toContain("`bash`");
    expect(sub.lines[0]).toContain("14 steps");
    expect(sub.lines[1]).toContain("🖥️");
    expect(sub.lines[1]).toContain("`claude-opus-5-5`");
    expect(sub.lines[1]).toContain("7 steps");

    expect(sub.controls.mode).toBe("buttons");
    expect(sub.controls.rows.length).toBe(2);
    expect(sub.controls.rows.length + 1).toBeLessThanOrEqual(5);
  });

  test("switches to 2 select menus when >4 active jobs so total rows stay <= 5 (including Check row)", () => {
    const cards: FmCard[] = Array.from({ length: 6 }, (_, i) => ({
      id: `card-${i + 1}`,
      t: `Active Job ${i + 1}`,
      s: "running",
      stack: "meta-dev",
      job: `wB:p${i + 1}`,
    }));
    const res: Resolvers = {
      job: (j) => ({ channelId: `1450000000004194304${j.slice(-1)}`, tab: j, host: "boat" }),
    };
    const sub = renderStackSubQueue({ stack: "meta-dev", cards, res });
    expect(sub.jobs.length).toBe(6);
    expect(sub.controls.mode).toBe("select");
    expect(sub.controls.rows.length).toBe(2);
    expect(sub.controls.rows.length + 1).toBeLessThanOrEqual(5);
    if (sub.controls.mode === "select") {
      expect(sub.controls.rows[0]!.options.length).toBe(6);
      expect(sub.controls.rows[1]!.options.length).toBe(6);
    }
  });

  test("generates unique per-card custom_ids even when two running cards share the same paneId", () => {
    const cards: FmCard[] = [
      { id: "card-alpha", t: "Alpha task", s: "running", stack: "meta-dev", job: "wB:p1" },
      { id: "card-beta", t: "Beta task", s: "running", stack: "meta-dev", job: "wB:p1" },
    ];
    const res: Resolvers = {
      job: () => ({ channelId: "1450000000574619648", tab: "shared", host: "rig" }),
    };
    const sub = renderStackSubQueue({ stack: "meta-dev", cards, res });
    expect(sub.controls.mode).toBe("buttons");
    if (sub.controls.mode === "buttons") {
      const ids = sub.controls.rows.flatMap((r) => [r.inspectCustomId, ...(r.stopCustomId ? [r.stopCustomId] : [])]);
      expect(new Set(ids).size).toBe(ids.length);
      for (const id of ids) expect(id.length).toBeLessThanOrEqual(100);
    }
  });

  test("P2 review guard: non-Boat cards without a resolved paneId never fall back to ps:boat:<cardId>", () => {
    const cards: FmCard[] = [
      { id: "card-rig-nopane", t: "Rig tab-only job", s: "running", stack: "meta-dev", job: "rig-tab-label" },
      { id: "card-mac-nopane", t: "Mac tab-only job", s: "running", stack: "meta-dev", job: "wA:t5" },
      { id: "card-boat-nopane", t: "Boat card-only job", s: "running", stack: "meta-dev", job: "boat-tab" },
    ];
    const res: Resolvers = {
      job: (j) =>
        j === "boat-tab"
          ? { tab: j, host: "boat" }
          : j === "wA:t5"
            ? { tab: j, host: "mac" }
            : { tab: j, host: "rig" },
    };
    const sub = renderStackSubQueue({ stack: "meta-dev", cards, res });
    expect(sub.jobs[0]!.stopCustomId).toBeUndefined();
    expect(sub.jobs[1]!.stopCustomId).toBeUndefined();
    expect(sub.jobs[2]!.stopCustomId).toBe("ps:boat:card-boat-nopane");
    expect(sub.controls.mode).toBe("buttons");
    if (sub.controls.mode === "buttons") {
      expect(sub.controls.rows[0]!.stopCustomId).toBeUndefined();
      expect(sub.controls.rows[1]!.stopCustomId).toBeUndefined();
      expect(sub.controls.rows[2]!.stopCustomId).toBe("ps:boat:card-boat-nopane");
    }

    // In select mode (>4 jobs), unresolved non-Boat jobs appear in Inspect but not Stop
    const many: FmCard[] = [
      ...cards,
      { id: "card-rig-4", t: "Rig 4", s: "running", stack: "meta-dev", job: "tab-4" },
      { id: "card-rig-5", t: "Rig 5", s: "running", stack: "meta-dev", job: "tab-5" },
    ];
    const subMany = renderStackSubQueue({ stack: "meta-dev", cards: many, res });
    expect(subMany.controls.mode).toBe("select");
    if (subMany.controls.mode === "select") {
      expect(subMany.controls.rows[0]!.kind).toBe("inspect");
      expect(subMany.controls.rows[0]!.options.length).toBe(5);
      expect(subMany.controls.rows[1]!.kind).toBe("stop");
      expect(subMany.controls.rows[1]!.options.map((o) => o.value)).toEqual(["ps:boat:card-boat-nopane"]);
    }
  });

  test("B6: select menu option label never becomes empty when host is absent and title strips to empty", () => {
    const cards: FmCard[] = Array.from({ length: 5 }, (_, i) => ({
      id: `card-empty-${i + 1}`,
      t: i === 0 ? "~|@" : `Job ${i + 1}`,
      s: "running",
      stack: "meta-dev",
      job: `wB:p${i + 1}`,
    }));
    const sub = renderStackSubQueue({ stack: "meta-dev", cards });
    expect(sub.controls.mode).toBe("select");
    if (sub.controls.mode === "select") {
      for (const row of sub.controls.rows) {
        for (const opt of row.options) {
          expect(opt.label.length).toBeGreaterThanOrEqual(1);
          expect(opt.label.length).toBeLessThanOrEqual(100);
        }
        expect(row.options[0]!.label).toBe("card-empty-1");
      }
    }
  });
});
