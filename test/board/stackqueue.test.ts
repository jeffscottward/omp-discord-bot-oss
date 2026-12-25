import { describe, expect, test } from "bun:test";
import { ComponentType, type APIStringSelectComponent } from "discord.js";
import { buildSubQueueRows } from "../../src/main/board-helpers.ts";
import { MenuGeneration, renderStackRunningLines, renderStackSubQueue } from "../../src/board/stackqueue.ts";
import type { FmCard, Resolvers } from "../../src/board/masterqueue.ts";

describe("renderStackRunningLines", () => {
  const res: Resolvers = {
    job: (job) => {
      if (job === "wB:p1") return { channelId: "1450000000612368384", tab: "rig-stack-queue" };
      if (job === "wB:p2") return { tab: "rig-no-channel-yet", session: "s2" };
      if (job === "wB:p3") return { channelId: "1450000000620756992", tab: "rig-other-stack" };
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
      "⚙️🤖 [Fix stack queue](<https://dash.example/firstmate/?item=c1>)\n\u2003\u2003↳ 💬 <#1450000000612368384>",
      "⚙️🤖 [Pending channel job](<https://dash.example/firstmate/?item=c2>)\n\u2003\u2003↳ 📝 rig-no-channel-yet",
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
      "⚙️🤖 Job A\n\u2003\u2003↳ 💬 <#1450000000612368384>",
      "⚙️🤖 Job B\n\u2003\u2003↳ 💬 <#1450000000612368384>",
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
describe("renderStackSubQueue (live Stack Sub-Queue + two dropdown controls)", () => {
  test("renders host/Boat indicator, model, elapsed timestamp, tool + step count and the two dropdowns for 2 jobs", () => {
    const T0 = 1_796_333_580_000;
    const cards: FmCard[] = [
      { id: "card-boat", t: "Boat live status card", s: "running", stack: "meta-dev", job: "wB:p1" },
      { id: "card-rig", t: "Rig guardrails polish", s: "running", stack: "meta-dev", job: "wB:p2" },
    ];
    const res: Resolvers = {
      job: (j) =>
        j === "wB:p1"
          ? { channelId: "1450000000612368384", tab: "boat-live", host: "boat" }
          : { channelId: "1450000000616562688", tab: "rig-guard", host: "rig" },
    };
    const sub = renderStackSubQueue({
      stack: "meta-dev",
      cards,
      res,
      now: T0 + 300_000,
      live: {
        "card-boat": {
          host: "boat",
          model: "antigravity-cli/gemini-4-neon",
          startedAt: T0,
          lastTool: "bash",
          lastToolDone: false,
          steps: 14,
          paneId: "wB:p1",
          channelId: "1450000000612368384",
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
          channelId: "1450000000616562688",
        },
      },
    });

    expect(sub.jobs.length).toBe(2);
    expect(sub.lines[0]).toContain("⛵");
    expect(sub.lines[0]).toContain("Boat live status card");
    expect(sub.lines[0]).toContain("<#1450000000612368384>");
    expect(sub.lines[0]).toContain("`gemini-4-neon`");
    expect(sub.lines[0]).toContain(" · 5m");
    expect(sub.lines[0]).toContain("`bash`");
    expect(sub.lines[0]).toContain("14 steps");
    expect(sub.lines[1]).toContain("🖥️");
    expect(sub.lines[1]).toContain(" · 7m");
    expect(sub.lines[1]).toContain("`claude-opus-5-5`");
    expect(sub.lines[1]).toContain("7 steps");

    expect(sub.controls.mode).toBe("select");
    expect(sub.controls.rows.map((r) => r.kind)).toEqual(["inspect", "stop"]);
  });

  const nJobs = (n: number): FmCard[] =>
    Array.from({ length: n }, (_, i) => ({ id: `card-${i + 1}`, t: `Active Job ${i + 1}`, s: "running", stack: "meta-dev", job: `wB:p${i + 1}` }));
  const rigRes: Resolvers = { job: (j) => ({ tab: j, host: "rig" }) };

  test("0 jobs: no controls", () => {
    const sub = renderStackSubQueue({ stack: "meta-dev", cards: [], res: rigRes });
    expect(sub.controls).toEqual({ mode: "none", rows: [] });
    expect(buildSubQueueRows(sub.controls)).toEqual([]);
  });

  for (const n of [1, 4, 5, 30]) {
    test(`${n} job(s): exactly one Inspect and one Stop dropdown, never per-job buttons`, () => {
      const sub = renderStackSubQueue({ stack: "meta-dev", cards: nJobs(n), res: rigRes });
      const shown = Math.min(n, 25);
      expect(sub.jobs.length).toBe(n);
      const rows = buildSubQueueRows(sub.controls).map((r) => r.toJSON().components);
      expect(rows.map((r) => r.map((c) => c.type))).toEqual([[ComponentType.StringSelect], [ComponentType.StringSelect]]);
      const [inspect, stop] = rows.map((r) => r[0] as APIStringSelectComponent);
      expect(inspect!.placeholder).toBe(`🔍 Inspect a running job (${n} active)…`);
      expect(stop!.placeholder).toBe(`❌ Stop a running job (${n} active)…`);
      // Values are the same ids the retired per-job buttons used, so both routes reach the same handlers.
      expect(inspect!.options.map((o) => o.value)).toEqual(Array.from({ length: shown }, (_, i) => `ji:card:card-${i + 1}`));
      expect(stop!.options.map((o) => o.value)).toEqual(Array.from({ length: shown }, (_, i) => `ps:rig:wB:p${i + 1}#card-${i + 1}`));
    });
  }

  test("menu ids carry the board's generation: a pick gives new ids, and no later render or restart reuses an old one", () => {
    let clock = 1_000;
    const gen = new MenuGeneration(() => clock);
    const ids = (g: MenuGeneration) =>
      renderStackSubQueue({ stack: "meta-dev", cards: nJobs(1), res: rigRes, menuGen: g.get("meta-dev") }).controls.rows.map((r) => r.customId);
    const seen = [ids(gen)];
    expect(seen[0]!.map((id) => id.slice(0, 13))).toEqual(["sqi:meta-dev~", "sqs:meta-dev~"]);
    expect(ids(gen)).toEqual(seen[0]!); // stable without a pick: no extra board edits
    gen.bump("other-stack");
    expect(ids(gen)).toEqual(seen[0]!);
    for (let n = 0; n < 3; n++) {
      gen.bump("meta-dev"); // same millisecond: still a new id
      seen.push(ids(gen));
    }
    clock = 2_000;
    seen.push(ids(new MenuGeneration(() => clock))); // after a restart
    expect(new Set(seen.flat()).size).toBe(seen.length * 2);
  });

  test("no Stop dropdown when no job is stoppable; a stoppable job past the first 25 still gets one", () => {
    const cards = nJobs(30).map((c) => ({ ...c, job: `tab-${c.id}` }));
    const none = renderStackSubQueue({ stack: "meta-dev", cards: cards.slice(0, 1), res: rigRes });
    expect(none.controls.rows.map((r) => r.kind)).toEqual(["inspect"]);
    cards[29]!.job = "wB:p30";
    const late = renderStackSubQueue({ stack: "meta-dev", cards, res: rigRes });
    expect(late.controls.rows[1]!.placeholder).toBe("❌ Stop a running job (1 active)…");
    expect(late.controls.rows[1]!.options.map((o) => o.value)).toEqual(["ps:rig:wB:p30#card-30"]);
  });

  test("generates unique per-card custom_ids even when two running cards share the same paneId", () => {
    const cards: FmCard[] = [
      { id: "card-alpha", t: "Alpha task", s: "running", stack: "meta-dev", job: "wB:p1" },
      { id: "card-beta", t: "Beta task", s: "running", stack: "meta-dev", job: "wB:p1" },
    ];
    const res: Resolvers = {
      job: () => ({ channelId: "1450000000612368384", tab: "shared", host: "rig" }),
    };
    const sub = renderStackSubQueue({ stack: "meta-dev", cards, res });
    const ids = sub.controls.rows.flatMap((r) => [r.customId, ...r.options.map((o) => o.value)]);
    expect(ids.length).toBe(6);
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of ids) expect(id.length).toBeLessThanOrEqual(100);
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

    // Unresolved non-Boat jobs appear in Inspect but not Stop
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

  test("Master Queue format: animated spinning gear, provider/think/fast/bees icons, [Chat] link, c.cts age fallback, and scoped Stats + Needs you", () => {
    const GEAR = "<a:spin_gear:1450000000100663296>";
    const GOOGLE = "<:prov_google:1450000001023410176>";
    const NOW = 1_797_400_000_000;
    const cards: FmCard[] = [
      { id: "run-1", t: "Match stack boards", s: "running", stack: "meta-dev", job: "wB:p1", cts: String(NOW - 180_000) },
      { id: "plan-1", t: "Planned item", s: "planned", stack: "meta-dev" },
      { id: "pause-1", t: "Paused item", s: "partial", stack: "meta-dev", n: "⏹️ Paused: maintenance" },
      { id: "blk-1", t: "Blocked item", s: "blocked", stack: "meta-dev" },
      { id: "back-1", t: "Backlog item", s: "backlog", stack: "meta-dev" },
      { id: "need-1", t: "Approve stack config", s: "waiting", stack: "meta-dev", action: "Tap approve", q: "https://discord.com/channels/1450000000012582912/1450000001140850688/1450000001497366528", cts: NOW - 600_000 },
      { id: "down-other", t: "Downstream in another stack", s: "blocked", stack: "vertex", blockedBy: ["need-1"] },
      { id: "other-stack-run", t: "Other stack running", s: "running", stack: "vertex", job: "wB:p9" },
    ];
    const res: Resolvers = {
      guild: "1450000000012582912",
      job: (j) =>
        j === "wB:p1"
          ? { channelId: "1450000001488977920", tab: "stack-board", host: "rig", mark: GOOGLE, think: "🚀", fast: true, bees: 2 }
          : { channelId: "1450000001493172224", tab: "other", host: "boat" },
    };

    const sub = renderStackSubQueue({
      stack: "meta-dev",
      cards,
      res,
      dash: "https://dash.example/firstmate/",
      gear: GEAR,
      now: NOW,
      live: {
        "run-1": { host: "rig", model: "antigravity-cli/gemini-4-neon", lastTool: "edit", lastToolDone: false, steps: 9 },
      },
    });

    expect(sub.jobs.length).toBe(1);
    const line0 = sub.lines[0]!;
    expect(line0).toStartWith(`${GEAR}🖥️${GOOGLE}🚀⚡🐝2 `);
    expect(line0).toContain("https://dash.example/firstmate/?item=run-1");
    expect(line0).toContain(" · 3m");
    expect(line0).toContain(" · [Chat](<https://discord.com/channels/1450000000012582912/1450000001488977920>)");
    // No duplicate job-channel URL bullet when top line already has [Chat]
    expect(line0).not.toContain("💬 [job channel]");
    expect(line0).toContain("\u2003\u2003↳ 🤖 `gemini-4-neon` · 🛠️ `edit` (running) · 9 steps");

    // Controls preserved
    expect(sub.controls.rows.map((r) => r.options.map((o) => o.value))).toEqual([["ji:card:run-1"], ["ps:rig:wB:p1#run-1"]]);

    // Scoped Stats matches Master Queue semantics (paused detected, blocked excludes needs-you)
    expect(sub.statsLines).toEqual([
      "\u200b",
      "📊 **Stats**",
      "———————————",
      "📋 **Planned:** 1 · ⛔ **Blocked:** 1 · ⏸️ **Paused:** 1 · 🗃️ **Backlog:** 1",
    ]);

    // Scoped Needs you preserves cross-stack unblocks
    const needsText = sub.needsYouLines.join("\n");
    expect(needsText).toContain("✍️ **Needs you** (1)");
    expect(needsText).toContain("Approve stack config");
    expect(needsText).toContain("🔓 unblocks 1 card");

    // Blocked cards that are already in Needs you stay excluded from Stats -> Blocked
    const blockedNeedSub = renderStackSubQueue({
      stack: "meta-dev",
      cards: [
        ...cards,
        {
          id: "blk-need",
          t: "Approve blocked step",
          s: "blocked",
          stack: "meta-dev",
          action: "Confirm step",
          q: "https://discord.com/channels/1450000000012582912/1450000001140850688/1450000001501560832",
          cts: NOW - 90_000,
        },
      ],
      res,
      now: NOW,
    });
    expect(blockedNeedSub.statsLines).toEqual([
      "\u200b",
      "📊 **Stats**",
      "———————————",
      "📋 **Planned:** 1 · ⛔ **Blocked:** 1 · ⏸️ **Paused:** 1 · 🗃️ **Backlog:** 1",
    ]);
    expect(blockedNeedSub.needsYouLines.join("\n")).toContain("✍️ **Needs you** (2)");

    // Blank gear falls back cleanly to static ⚙️
    const fallback = renderStackSubQueue({ stack: "meta-dev", cards, res, gear: "   ", now: NOW });
    expect(fallback.lines[0]).toStartWith(`⚙️🖥️${GOOGLE}🚀⚡🐝2 `);
  });
});

