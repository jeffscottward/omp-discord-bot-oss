import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AskSet } from "../../src/ask/ask.ts";
import { extractAsk } from "../../src/ask/ask-parse.ts";
import {
  buildCardAskPayload,
  PLAIN_WALL,
  HOST_NEED,
  DESKTOP_NEED,
  createCardAskHandler,
  displayReason,
  findOpenAskForCard,
  inspectCardGate,
  type CardAskDeps,
  type CardGateInfo,
  type CardRecord,
} from "../../src/main/card-ask.ts";

const tmpDirs: string[] = [];
const makeTmp = () => {
  const d = mkdtempSync(join(tmpdir(), "card-ask-test-"));
  tmpDirs.push(d);
  return d;
};
afterAll(() => {
  for (const d of tmpDirs) rmSync(d, { recursive: true, force: true });
});

function writeGateFixtures(dir: string) {
  const unblockPath = join(dir, "unblock.json");
  const gatesPath = join(dir, "gates.json");
  writeFileSync(
    unblockPath,
    JSON.stringify({
      cards: {
        "svc-card": { wall: "svc-release", eta: "2026-12-16T16:00:00-05:00" },
        "ro-card": { wall: "host-ro-path", eta: null },
        "arm-card": { wall: "arming", eta: null },
      },
    }),
  );
  writeFileSync(
    gatesPath,
    JSON.stringify({
      cards: {
        "svc-card": { gates: [{ rule: "svc-release", reason: "service deploy waits for the owner's release (autostart)", matched: "" }] },
        "ro-card": { gates: [{ rule: "host-ro-path", reason: "edits a read-only host path", matched: "Remove ~/.config/systemd/user/foo.timer" }] },
        "arm-card": { gates: [{ rule: "arming", reason: "trading orders/arming", matched: "arm live switch" }] },
      },
    }),
  );
  return { unblockPath, gatesPath };
}

function makeDeps(overrides: Partial<CardAskDeps> & { cards?: Record<string, CardRecord> } = {}) {
  const dir = makeTmp();
  const { unblockPath, gatesPath } = writeGateFixtures(dir);
  const cards: Record<string, CardRecord> = overrides.cards ?? {
    "svc-card": { id: "svc-card", t: "Deploy web tab", s: "planned", risk: "service-deploy", stack: "vertex" },
    "ro-card": { id: "ro-card", t: "Remove timer", s: "planned", risk: "kb-build", stack: "kb" },
    "arm-card": { id: "arm-card", t: "Arm engine", s: "waiting", q: "https://discord.com/channels/1/2/999", risk: "arming", stack: "vertex" },
    "blk-card": { id: "blk-card", t: "Blocked task", s: "blocked", stack: "dashboard" },
    "run-card": { id: "run-card", t: "Live task", s: "running", job: "wB:p1", stack: "dashboard" },
    "done-card": { id: "done-card", t: "Done task", s: "done", stack: "dashboard" },
  };
  const mcCalls: string[][] = [];
  const posted: Array<{ channelId: string; text: string; files: { path: string; name: string }[]; card: string }> = [];
  const rendered: Array<{ card: string; hardGate: boolean; wall: string | null }> = [];
  let ownerStepChanges = 0;

  const deps: CardAskDeps = {
    guildId: "111",
    chiefChannelId: "222",
    openAsks: () => [],
    resolveChannel: () => "333",
    postAsk: async (channelId, text, files, card) => {
      posted.push({ channelId, text, files, card });
      const m = text.match(/"id":"([^"]+)"/);
      const qid = m ? m[1]! : "q1";
      return {
        id: "555",
        url: `https://discord.com/channels/111/${channelId}/555`,
        messages: [{ id: "555", url: `https://discord.com/channels/111/${channelId}/555` }],
        attachments: [],
        asks: [{ setId: "set1", questions: [{ id: qid, question: "q", url: `https://discord.com/channels/111/${channelId}/555` }] }],
      };
    },
    onOwnerStepChanged: () => {
      ownerStepChanges++;
    },
    log: () => {},
    mcBin: "mc",
    unblockIndexPath: unblockPath,
    gatesPath,
    renderInfographic: async (c, info) => {
      rendered.push({ card: c.id, hardGate: info.hardGate, wall: info.wall });
      return "/tmp/mock-card-ask.png";
    },
    spawnCmd: async (argv) => {
      const args = argv.slice(1);
      mcCalls.push(args);
      if (args[0] === "get") {
        const rec = cards[args[1]!];
        return rec ? { exitCode: 0, out: JSON.stringify(rec), err: "" } : { exitCode: 1, out: "", err: "not found" };
      }
      if (args[0] === "set") {
        const VALID_STATUSES = new Set(["open", "waiting", "blocked", "partial", "running", "planned", "backlog", "done"]);
        const fi = args.indexOf("--from");
        if (fi >= 0) {
          const bad = (args[fi + 1] || "").split(",").filter((s) => s && !VALID_STATUSES.has(s));
          if (bad.length) return { exitCode: 2, out: "", err: `unknown --from status: ${bad.join(",")}` };
        }
      }
      return { exitCode: 0, out: "ok", err: "" };
    },
    nowMs: () => 1_797_450_000_000,
    ...overrides,
  };

  return { deps, mcCalls, posted, rendered, getOwnerStepChanges: () => ownerStepChanges, unblockPath, gatesPath };
}

describe("card-ask handler (card dash-ask-discord-and-force-start-ux)", () => {
  test("open-ask dedupe matches by set.card or trailing card.q snowflake and backfills card.q", async () => {
    const openSet: AskSet = {
      setId: "s1",
      channelId: "444",
      card: "svc-card",
      createdAt: Date.now(),
      questions: [{ id: "q1", question: "Release?", options: ["Release: start it"], multi: false }],
      answers: {},
      messageIds: { "0": "888" },
      answered: false,
      status: "open",
    };
    const { deps, mcCalls, posted } = makeDeps({ openAsks: () => [openSet] });
    const handler = createCardAskHandler(deps);
    const res = await handler("svc-card");
    expect(res).toMatchObject({
      ok: true,
      result: "existing",
      url: "https://discord.com/channels/111/444/888",
      channel: "444",
    });
    expect(posted.length).toBe(0);
    // card.q was unset -> backfilled via `mc q` and triggers onOwnerStepChanged
    expect(mcCalls.some((a) => a[0] === "q" && a[1] === "svc-card" && a[2] === "https://discord.com/channels/111/444/888")).toBe(true);

    // Matching by card.q snowflake even if set.card is absent
    const openByQ: AskSet = { ...openSet, card: undefined, messageIds: { "0": "999" } };
    expect(findOpenAskForCard([openByQ], "arm-card", "https://discord.com/channels/111/444/999", "111")).toMatchObject({
      url: "https://discord.com/channels/111/444/999",
    });
    // Answered sets are never treated as open
    expect(findOpenAskForCard([{ ...openSet, answered: true }], "svc-card", undefined, "111")).toBeNull();
  });

  test("posts svc-release ask menu with Release: start it, amber infographic, routes via resolveChannel, sets waiting + q, calls onOwnerStepChanged", async () => {
    const { deps, mcCalls, posted, rendered, getOwnerStepChanges } = makeDeps();
    const handler = createCardAskHandler(deps);
    const res = await handler("svc-card");
    expect(res).toMatchObject({
      ok: true,
      result: "posted",
      url: "https://discord.com/channels/111/333/555",
      channel: "333",
      wall: "svc-release",
    });
    expect(getOwnerStepChanges()).toBe(1);
    expect(rendered).toEqual([{ card: "svc-card", hardGate: false, wall: "svc-release" }]);
    expect(posted.length).toBe(1);
    expect(posted[0]!.text).toContain("Release: start it");
    expect(posted[0]!.text).toContain("✏️ Other (type or dictate a reply)");
    expect(posted[0]!.text).toContain('"gate":"risk"');
    expect(mcCalls.some((a) => a[0] === "q" && a[1] === "svc-card" && a[2] === "https://discord.com/channels/111/333/555")).toBe(true);
    expect(mcCalls.some((a) => a[0] === "set" && a[1] === "svc-card" && a[2] === "waiting")).toBe(true);
  });

  test("hard owner gate uses red hardGate=true infographic and keeps waiting/blocked states intact", async () => {
    const { deps, mcCalls, posted, rendered } = makeDeps();
    const handler = createCardAskHandler(deps);

    const armRes = await handler("arm-card");
    expect(armRes.ok).toBe(true);
    expect(rendered[0]).toEqual({ card: "arm-card", hardGate: true, wall: "arming" });
    expect(posted[0]!.text).toContain("Approve & unblock in Discord");
    expect(mcCalls.some((a) => a[0] === "set" && a[1] === "arm-card" && a[2] === "waiting" && a.includes("waiting,open"))).toBe(true);

    const blkRes = await handler("blk-card");
    expect(blkRes.ok).toBe(true);
    expect(mcCalls.some((a) => a[0] === "set" && a[1] === "blk-card" && a[2] === "blocked" && a.includes("blocked"))).toBe(true);
  });

  test("refuses running, done, and missing cards; coalesces concurrent in-flight requests", async () => {
    let postCalls = 0;
    const gate = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    const { deps } = makeDeps({
      postAsk: async (channelId, text, _files, _card) => {
        postCalls++;
        started.resolve();
        await gate.promise;
        const m = text.match(/"id":"([^"]+)"/);
        return {
          id: "777",
          url: `https://discord.com/channels/111/${channelId}/777`,
          messages: [{ id: "777", url: `https://discord.com/channels/111/${channelId}/777` }],
          attachments: [],
          asks: [{ setId: "s7", questions: [{ id: m ? m[1]! : "q", question: "q", url: `https://discord.com/channels/111/${channelId}/777` }] }],
        };
      },
    });
    const handler = createCardAskHandler(deps);

    expect(await handler("run-card")).toMatchObject({ ok: false, result: "refused", running: true });
    expect(await handler("done-card")).toMatchObject({ ok: false, result: "refused" });
    expect(await handler("missing-card")).toMatchObject({ ok: false, result: "refused" });

    // Concurrent calls for same card coalesce into ONE postAsk
    const p1 = handler("ro-card");
    const p2 = handler("ro-card");
    await started.promise;
    gate.resolve();
    const [a, b] = await Promise.all([p1, p2]);
    expect(a.result).toBe("posted");
    expect(b.result).toBe("posted");
    expect(postCalls).toBe(1);
  });

  test("restores prior card.q (never wipes) if mc set fails and falls back to Chief when routed channel is unsendable", async () => {
    const mcCalls: string[][] = [];
    const { deps } = makeDeps({
      postAsk: async (channelId, text) => {
        if (channelId === "333") throw new Error("channel not sendable");
        const m = text.match(/"id":"([^"]+)"/);
        return {
          id: "666",
          url: `https://discord.com/channels/111/${channelId}/666`,
          messages: [{ id: "666", url: `https://discord.com/channels/111/${channelId}/666` }],
          attachments: [],
          asks: [{ setId: "s6", questions: [{ id: m ? m[1]! : "q", question: "q", url: `https://discord.com/channels/111/${channelId}/666` }] }],
        };
      },
      spawnCmd: async (argv) => {
        const args = argv.slice(1);
        mcCalls.push(args);
        if (args[0] === "get") {
          return {
            exitCode: 0,
            out: JSON.stringify({ id: "arm-card", t: "Arm engine", s: "waiting", q: "https://discord.com/channels/1/2/999", risk: "arming" }),
            err: "",
          };
        }
        if (args[0] === "set") return { exitCode: 1, out: "", err: "state mismatch" };
        return { exitCode: 0, out: "ok", err: "" };
      },
    });
    const handler = createCardAskHandler(deps);
    const res = await handler("arm-card");
    expect(res).toMatchObject({
      ok: false,
      result: "failed",
      channel: "222",
      url: "https://discord.com/channels/111/222/666",
    });
    // Verify rollback restored prior q instead of wiping to "-"
    const qCalls = mcCalls.filter((a) => a[0] === "q");
    expect(qCalls.length).toBe(2);
    expect(qCalls[1]).toEqual(["q", "arm-card", "https://discord.com/channels/1/2/999"]);
  });

  test("fails closed when postAsk returns header res.url with empty res.asks, and fires onOwnerStepChanged only after mc q/set succeed", async () => {
    const order: string[] = [];
    const { deps } = makeDeps({
      postAsk: async (channelId) => ({
        id: "555",
        url: `https://discord.com/channels/111/${channelId}/555`,
        messages: [{ id: "555", url: `https://discord.com/channels/111/${channelId}/555` }],
        attachments: [],
        asks: [],
      }),
      onOwnerStepChanged: () => order.push("owner-step"),
    });
    const handler = createCardAskHandler(deps);
    const res = await handler("svc-card");
    expect(res).toMatchObject({ ok: false, result: "failed" });
    expect(order).toEqual([]);

    // Verify ordering on success: mc q -> mc set -> onOwnerStepChanged
    const { deps: okDeps } = makeDeps({
      onOwnerStepChanged: () => order.push("owner-step"),
      spawnCmd: async (argv) => {
        const args = argv.slice(1);
        order.push(args[0]!);
        if (args[0] === "get") {
          return { exitCode: 0, out: JSON.stringify({ id: "svc-card", t: "Deploy web", s: "planned", risk: "service-deploy" }), err: "" };
        }
        return { exitCode: 0, out: "ok", err: "" };
      },
    });
    const okRes = await createCardAskHandler(okDeps)("svc-card");
    expect(okRes.ok).toBe(true);
    expect(order).toEqual(["get", "q", "set", "owner-step"]);
  });

  test("inspectCardGate maps fallback service-deploy/ingest-install risks to release walls and buildCardAskPayload covers sandbox walls", () => {
    const dir = makeTmp();
    const { unblockPath, gatesPath } = writeGateFixtures(dir);
    const info: CardGateInfo = inspectCardGate({ id: "ro-card", t: "Remove timer", risk: "kb-build" }, unblockPath, gatesPath);
    expect(info.wall).toBe("host-ro-path");
    expect(info.hardGate).toBe(false);
    const { text } = buildCardAskPayload({ id: "ro-card", t: "Remove timer" }, info, 1_797_450_000_000);
    expect(text).toContain("Let it run on the rig");
    expect(text).toContain("Do only the safe part");
    expect(text).not.toMatch(/sandbox|isolate|host-ro-path/i);
    // Card gate-menu-rig-wording: the hold says which access is missing, never that a file changes, and names the step.
    expect(text).toContain(HOST_NEED);
    expect(text).not.toMatch(/\b(?:change|edit|write)/i);
    const step = { ...info, step: "the signed-in live check", uses: "the mailbox tool" };
    const named = buildCardAskPayload({ id: "ro-card", t: "Remove timer" }, step, 1_797_450_000_000).text;
    expect(named).toContain("The step: the signed-in live check.");
    expect(named).toContain("What it uses on the rig: the mailbox tool.");
    const mac = buildCardAskPayload({ id: "m", t: "T" }, { ...info, reason: "needs ssh to the Mac (x)" }, 1_797_450_000_000).text;
    expect(mac).toContain("It needs access to the Mac");
    const own = buildCardAskPayload({ id: "o", t: "T" }, { ...step, reason: "needs your yes: it touches keys" }, 1_797_450_000_000).text;
    expect(own).toContain("Why I ask: it touches keys");
    expect(own).not.toContain("The step:");
    expect(own).not.toContain("What it uses");
    const chrome = buildCardAskPayload({ id: "o", t: "T" }, { ...step, reason: "needs your yes: it touches keys", uses: `GPU; ${DESKTOP_NEED}` }, 1_797_450_000_000).text;
    expect(chrome).toContain(`What it uses on the rig: ${DESKTOP_NEED}.`);
    expect(readFileSync(join(import.meta.dir, "..", "..", "scripts", "mc_gates.py"), "utf8")).toContain(`DESKTOP_NEED = "${DESKTOP_NEED}"`);

    // Missing unblock/gates files: card.risk service-deploy & ingest-install map to release walls
    const missing = join(dir, "nope.json");
    const svcInfo = inspectCardGate({ id: "unlisted-svc", t: "Deploy web", risk: "service-deploy" }, missing, missing);
    expect(svcInfo.wall).toBe("svc-release");
    const svcText = buildCardAskPayload({ id: "unlisted-svc", t: "Deploy web" }, svcInfo, 1_797_450_000_000).text;
    expect(svcText).toContain("Release: start it");
    // Contract with scripts/mc_autogrind_pickup.py _release_menu_profile (card autogrind-release-link-cleared).
    expect(svcText).toContain('"id":"da-');
    expect(svcText).toContain("It changes a running service, so it needs your yes.");
    expect(svcText).not.toMatch(/sandbox|isolate|svc-release/i);
    const py = readFileSync(join(import.meta.dir, "..", "..", "scripts", "mc_releasable.py"), "utf8");
    for (const [wall, line] of Object.entries(PLAIN_WALL)) expect(py).toContain(`"${wall}": "${line}",`);
    expect(svcText).not.toContain("autostart 1");
    expect(svcText).not.toContain("mc field");
    const ingInfo = inspectCardGate({ id: "unlisted-ing", t: "Install ingest", risk: "ingest-install" }, missing, missing);
    expect(ingInfo.wall).toBe("ingest-release");
    for (const name of ["FIRSTMATE", "Chief"]) {
      const rawSvcText = buildCardAskPayload(
        { id: "raw-svc", t: "Deploy web" },
        {
          wall: "svc-release",
          reason: `service deploy waits: autostart has no host release record (${name}: mc field <id> autostart 1 on the host)`,
          matched: "",
          eta: "16:00 ET",
          holds: [],
          hardGate: false,
        },
        1_797_450_000_000,
      ).text;
      expect(rawSvcText).toContain(PLAIN_WALL["svc-release"]!);
      expect(rawSvcText).toContain("Yes. The job starts when the market is closed (16:00 ET).");
      expect(rawSvcText).not.toContain("autostart 1");
      expect(rawSvcText).not.toContain("mc field");
    }
    for (const name of ["FIRSTMATE", "Chief"])
      expect(displayReason(`step waits (${name}: mc field x autostart 1 on the host)`)).toBe("step waits");
    expect(displayReason("ingest install waits: set the card fields risk ingest-install and autostart 1")).toBe("rig ingest install waits for your release");
  });
});

describe("card autogrind-linked-pick-profile-check: autogrind reads the release menu as the bot stores it", () => {
  test("the real menus name their release; text that could hide the question is cleaned", () => {
    const py = `
import json, sys
sys.path.insert(0, ${JSON.stringify(join(import.meta.dir, "..", "..", "scripts"))})
import mc_releasable as R
q = json.load(sys.stdin)
print(json.dumps(R.release_question_rule(q, "svc-card")))`;
    const titles = ["Deploy web tab", "Fix ||it|| ~~now~~\n\u202eabc 👷\u200d♂️", "||", "x".repeat(300)];
    for (const wall of Object.keys(PLAIN_WALL)) {
      for (const t of titles) {
        for (const matched of ["", "line one ||\nline two ~~", "y".repeat(400)]) {
          for (const eta of [null, "2026-12-16T16:00:00-05:00"]) {
            const { text } = buildCardAskPayload({ id: "svc-card", t }, { wall, reason: "r", matched, eta } as CardGateInfo);
            const q = extractAsk(text).questions![0]!;
            const r = Bun.spawnSync(["python3", "-c", py], { stdin: Buffer.from(JSON.stringify(q)) });
            expect(JSON.parse(r.stdout.toString() || "null")).toBe(wall);
          }
        }
      }
    }
  }, 60_000);
});
