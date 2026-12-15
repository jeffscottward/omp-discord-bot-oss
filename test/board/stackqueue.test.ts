import { describe, expect, test } from "bun:test";
import { renderStackRunningLines, renderStackSubQueue } from "../../src/board/stackqueue.ts";
import type { FmCard, Resolvers } from "../../src/board/masterqueue.ts";

describe("renderStackRunningLines", () => {
  const res: Resolvers = {
    job: (job) => {
      if (job === "wB:p1") return { channelId: "1450000000578813952", tab: "rig-stack-queue" };
      if (job === "wB:p2") return { tab: "rig-no-channel-yet", session: "s2" };
      if (job === "wB:p3") return { channelId: "1450000000587202560", tab: "rig-other-stack" };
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
      "⚙️ Fix stack queue → <#1450000000578813952>",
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
      "⚙️ Job A → <#1450000000578813952>",
      "⚙️ Job B → <#1450000000578813952>",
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
          ? { channelId: "1450000000578813952", tab: "boat-live", host: "boat" }
          : { channelId: "1450000000583008256", tab: "rig-guard", host: "rig" },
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
          channelId: "1450000000578813952",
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
          channelId: "1450000000583008256",
        },
      },
    });

    expect(sub.jobs.length).toBe(2);
    expect(sub.lines[0]).toContain("⛵");
    expect(sub.lines[0]).toContain("Boat live status card");
    expect(sub.lines[0]).toContain("<#1450000000578813952>");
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
      job: () => ({ channelId: "1450000000578813952", tab: "shared", host: "rig" }),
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

  test("ux-audit-d-20261214: translates wait tool to active plain wording in rows and select descriptions", () => {
    const T0 = 1_796_333_580_000;
    const cards: FmCard[] = [
      { id: "c-bg", t: "Daily Sweep", s: "running", stack: "vertex", job: "wB:p1" },
      { id: "c-sub1", t: "Sell the Double", s: "running", stack: "vertex", job: "wB:p2" },
      { id: "c-sub2", t: "Gann Reversal", s: "running", stack: "vertex", job: "wB:p3" },
      { id: "c-done", t: "Done wait", s: "running", stack: "vertex", job: "wB:p4" },
      { id: "c-empty", t: "Empty tool", s: "running", stack: "vertex", job: "wB:p5" },
    ];
    const res: Resolvers = {
      job: (j) => ({ channelId: `1450000000004194304${j.slice(-1)}`, tab: j, host: "rig" }),
    };
    const sub = renderStackSubQueue({
      stack: "vertex",
      cards,
      res,
      live: {
        "c-bg": { host: "rig", model: "anthropic/claude-opus-5-5", startedAt: T0, lastTool: "wait", lastToolDone: false, steps: 314 },
        "c-sub1": { host: "rig", model: "anthropic/claude-opus-5-5", startedAt: T0, lastTool: "wait", lastToolDone: false, activeSubagents: ["reviewer"], steps: 89 },
        "c-sub2": { host: "boat", model: "antigravity-cli/gemini-4-neon", startedAt: T0, lastTool: "WAIT", lastToolDone: false, activeSubagents: ["g1", "g2"], steps: 54 },
        "c-done": { host: "rig", model: "anthropic/claude-opus-5-5", startedAt: T0, lastTool: "wait", lastToolDone: true, steps: 10 },
        "c-empty": { host: "rig", model: "anthropic/claude-opus-5-5", startedAt: T0, lastTool: "<>", lastToolDone: false, steps: 2 },
      },
    });

    expect(sub.lines[0]).toContain("🛠️ running background task");
    expect(sub.lines[0]).not.toContain("`wait`");
    expect(sub.lines[1]).toContain("🛠️ running subagent");
    expect(sub.lines[2]).toContain("🛠️ running 2 subagents");
    expect(sub.lines[3]).toContain("🛠️ background task (done)");
    expect(sub.lines[4]).not.toContain("🛠️");

    expect(sub.controls.mode).toBe("select");
    if (sub.controls.mode === "select") {
      const opts = sub.controls.rows[0]!.options;
      expect(opts[0]!.description).toContain("running background task");
      expect(opts[0]!.description).not.toContain("`");
      expect(opts[1]!.description).toContain("running subagent");
      expect(opts[2]!.description).toContain("running 2 subagents");
      expect(opts[3]!.description).toContain("background task (done)");
      for (const opt of opts) expect((opt.description ?? "").length).toBeLessThanOrEqual(100);
    }
  });

  test("Step 6 review: redacts secrets in lastTool before slicing for both rows and select descriptions", () => {
    // built at runtime so the public-mirror secret scan (scripts/oss_scrub.py github-pat) does not flag this fixture
    const secret = "ghp" + "_1234567890abcdefghijklmnopqrstuvwxyz";
    const cards: FmCard[] = Array.from({ length: 5 }, (_, i) => ({
      id: `c-sec-${i + 1}`,
      t: `Job ${i + 1}`,
      s: "running",
      stack: "vertex",
      job: `wB:p${i + 1}`,
    }));
    const sub = renderStackSubQueue({
      stack: "vertex",
      cards,
      live: {
        "c-sec-1": { host: "rig", lastTool: secret, lastToolDone: false, steps: 1 },
      },
    });
    expect(sub.lines[0]).not.toContain("ghp_1234567890");
    expect(sub.jobs[0]!.lastTool).not.toContain("ghp_1234567890");
    expect(sub.controls.mode).toBe("select");
    if (sub.controls.mode === "select") {
      expect(sub.controls.rows[0]!.options[0]!.description).not.toContain("ghp_1234567890");
    }
  });
});
