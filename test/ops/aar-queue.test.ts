import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ButtonInteraction } from "discord.js";
import { HTTP_PORT } from "../../src/config.ts";
import { sandboxRouteAllowed, startHttp } from "../../src/http.ts";
import {
  AAR_APPROVE_PREFIX,
  AAR_REJECT_PREFIX,
  AarProposalQueue,
  buildProposalTaskDoc,
  cardIdForProposal,
  extractVerifiedProposals,
  formatProposalMessage,
  isValidCounterfactuals,
  parseAarButtonId,
  proposalButtons,
  proposalFingerprint,
  proposalId,
  readCompletedDailyRuns,
  resolveProposalPlacement,
  type AarChannel,
} from "../../src/ops/aar-queue.ts";

const tmpDirs: string[] = [];

function makeTmp(prefix = "aar-queue-test-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

function writeDailyRun(runsDir: string, day: string, agg: unknown, withReport = true): void {
  const dir = join(runsDir, day);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "aggregate.aar.json"), JSON.stringify(agg, null, 2));
  if (withReport) writeFileSync(join(dir, "report.md"), `Daily AAR ${day}\n`);
}

function sampleFixPlan(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    target: "~/.omp/agent/AGENTS.md",
    edit: "Under ## Engineering practice, add plain Node JS rule for ctx_execute.",
    reason: "11 sessions hit ctx_execute JS syntax and import errors.",
    counterfactuals: {
      positiveTrigger: "Before calling ctx_execute(language=\"javascript\"), the agent writes plain ESM Node JS.",
      nearMissNegative: "When editing a Bun TypeScript test file, the agent keeps TypeScript syntax.",
    },
    counterfactualsValid: true,
    promotionStatus: "verified",
    ...overrides,
  };
}

function makeFakeChannel(channelId = "1450000000092274688") {
  let seq = 1000;
  const sent: Array<{ id: string; url: string; content: string; components: unknown[] }> = [];
  const edited: Array<{ messageId: string; content: string; components: unknown[] }> = [];
  const channel: AarChannel = {
    channelId,
    send: async (p) => {
      const id = String(++seq);
      const url = `https://discord.com/channels/1450000000012582912/${channelId}/${id}`;
      sent.push({ id, url, content: p.content, components: p.components });
      return { id, url };
    },
    edit: async (messageId, p) => {
      edited.push({ messageId, content: p.content, components: p.components });
    },
  };
  return { channel, sent, edited };
}

function makeFakeInteraction(opts: {
  customId: string;
  userId?: string;
  authorId?: string;
  messageId?: string;
}) {
  const replies: Array<{ content?: string; flags?: unknown }> = [];
  const edits: Array<{ content?: string; components?: unknown[] }> = [];
  const followUps: Array<{ content?: string; flags?: unknown }> = [];
  let deferred = false;
  const interaction = {
    customId: opts.customId,
    user: { id: opts.userId ?? "owner-1" },
    message: { id: opts.messageId ?? "1001", author: { id: opts.authorId ?? "bot-1" } },
    reply: async (p: { content?: string; flags?: unknown }) => {
      replies.push(p);
    },
    deferUpdate: async () => {
      deferred = true;
    },
    editReply: async (p: { content?: string; components?: unknown[] }) => {
      edits.push(p);
    },
    followUp: async (p: { content?: string; flags?: unknown }) => {
      followUps.push(p);
    },
  } as unknown as ButtonInteraction;
  return { interaction, replies, edits, followUps, isDeferred: () => deferred };
}

describe("aar-queue pure helpers", () => {
  test("isValidCounterfactuals enforces distinct non-empty trigger and near-miss", () => {
    expect(isValidCounterfactuals(sampleFixPlan())).toEqual({
      positiveTrigger: 'Before calling ctx_execute(language="javascript"), the agent writes plain ESM Node JS.',
      nearMissNegative: "When editing a Bun TypeScript test file, the agent keeps TypeScript syntax.",
    });
    expect(isValidCounterfactuals(sampleFixPlan({ counterfactualsValid: false }))).toBeNull();
    expect(isValidCounterfactuals(sampleFixPlan({ counterfactuals: { positiveTrigger: "same", nearMissNegative: "SAME" } }))).toBeNull();
    expect(isValidCounterfactuals(sampleFixPlan({ counterfactuals: { positiveTrigger: "only pos", nearMissNegative: "   " } }))).toBeNull();
    expect(isValidCounterfactuals({ target: "x" })).toBeNull();
    expect(isValidCounterfactuals(null)).toBeNull();
  });

  test("proposalId, proposalFingerprint, cardIdForProposal, and parseAarButtonId are deterministic", () => {
    const id1 = proposalId("2026-12-09", " ~/.omp/agent/AGENTS.md ", "Add   rule  A");
    const id2 = proposalId("2026-12-09", "~/.omp/agent/agents.md", "add rule a");
    expect(id1).toBe(id2);
    expect(id1).toMatch(/^[a-f0-9]{10}$/);
    expect(proposalFingerprint("~/.omp/agent/AGENTS.md", "Add rule A")).toBe(
      proposalFingerprint(" ~/.omp/agent/agents.md ", "add   rule a"),
    );
    expect(cardIdForProposal({ day: "2026-12-09", id: id1 })).toBe(`aar-20261209-${id1.slice(0, 6)}`);

    expect(parseAarButtonId(`${AAR_APPROVE_PREFIX}${id1}`)).toEqual({ action: "approve", id: id1 });
    expect(parseAarButtonId(`${AAR_REJECT_PREFIX}${id1}`)).toEqual({ action: "reject", id: id1 });
    expect(parseAarButtonId("aar:approve:not-hex")).toBeNull();
    expect(parseAarButtonId("other:prefix")).toBeNull();

    const row = proposalButtons(id1).toJSON();
    expect(row.components.length).toBe(2);
    expect((row.components[0] as { custom_id?: string }).custom_id).toBe(`${AAR_APPROVE_PREFIX}${id1}`);
    expect((row.components[1] as { custom_id?: string }).custom_id).toBe(`${AAR_REJECT_PREFIX}${id1}`);
  });

  test("resolveProposalPlacement detects git repos, skips worktrees, and flags rig host paths", () => {
    const fakeHome = makeTmp("aar-home-");
    mkdirSync(join(fakeHome, ".omp", "agent", ".git"), { recursive: true });
    mkdirSync(join(fakeHome, "Documents", "reports", "web", "firstmate"), { recursive: true });
    mkdirSync(join(fakeHome, "Github", "tools", "demo-repo", ".git"), { recursive: true });
    mkdirSync(join(fakeHome, "Github", "tools", "demo-repo", "src"), { recursive: true });
    mkdirSync(join(fakeHome, "Github", "tools", "demo-repo-wt-branch", ".git"), { recursive: true });

    const agentsPlacement = resolveProposalPlacement("~/.omp/agent/AGENTS.md", fakeHome);
    expect(agentsPlacement.repo).toBeUndefined();
    expect(agentsPlacement.hostRig).toBe(true);
    expect(agentsPlacement.dualMachine).toBe(true);
    expect(agentsPlacement.rigNeed).toContain("rig files:");
    expect(agentsPlacement.rigNeed).toContain("ssh to the Mac");

    const absAgentsPlacement = resolveProposalPlacement(join(fakeHome, ".omp", "agent", "AGENTS.md"), fakeHome);
    expect(absAgentsPlacement.repo).toBeUndefined();
    expect(absAgentsPlacement.hostRig).toBe(true);
    expect(absAgentsPlacement.dualMachine).toBe(true);

    const flowPlacement = resolveProposalPlacement("~/Documents/reports/web/firstmate/flow.md", fakeHome);
    expect(flowPlacement.repo).toBeUndefined();
    expect(flowPlacement.hostRig).toBe(true);
    expect(flowPlacement.dualMachine).toBe(false);
    expect(flowPlacement.rigNeed).toContain("rig files:");

    const ghPlacement = resolveProposalPlacement("~/Github/tools/demo-repo/src/index.ts", fakeHome);
    expect(ghPlacement.repo).toBe(join(fakeHome, "Github", "tools", "demo-repo"));
    expect(ghPlacement.hostRig).toBe(false);
    expect(ghPlacement.dualMachine).toBe(false);
    expect(ghPlacement.rigNeed).toBeUndefined();

    const wtPlacement = resolveProposalPlacement("~/Github/tools/demo-repo-wt-branch/src/index.ts", fakeHome);
    expect(wtPlacement.repo).toBeUndefined();
  });

  test("buildProposalTaskDoc and formatProposalMessage render clean content and redact secrets", () => {
    const base = extractVerifiedProposals("2026-12-09", {
      fixPlans: [sampleFixPlan({ reason: "Saw leaked sk-ant-api03-1234567890abcdefghijklmnop in logs" })],
    }).valid[0]!;
    const prop = { ...base, status: "pending" as const, createdAt: 1000 };

    const doc = buildProposalTaskDoc(prop, {
      hostRig: true,
      dualMachine: true,
      rigNeed: "rig files: ~/.omp/agent/AGENTS.md; ssh to the Mac (both hosts)",
    });
    expect(doc).toContain("Flow: short");
    expect(doc).toContain("Host: rig (rig files: ~/.omp/agent/AGENTS.md; ssh to the Mac (both hosts))");
    expect(doc).toContain("Repo: none (rig files only)");
    expect(doc).toContain("## Dual-Machine Scope");
    expect(doc).toContain("## Acceptance check");

    const nonRepoDoc = buildProposalTaskDoc(
      { ...prop, target: "~/Documents/reports/web/firstmate/flow.md" },
      { hostRig: true, dualMachine: false, rigNeed: "rig files: ~/Documents/reports/web/firstmate/flow.md" },
    );
    expect(nonRepoDoc).toContain("Repo: none (rig files only)");
    expect(nonRepoDoc).not.toContain("## Dual-Machine Scope");
    const pendingMsg = formatProposalMessage(prop, "https://rig.ts.net/reports/firstmate/");
    expect(pendingMsg).toContain("AAR Fix Proposal");
    expect(pendingMsg).toContain("Approve & Queue");
    expect(pendingMsg).not.toContain("sk-ant-api03-1234567890");
    expect(pendingMsg.length).toBeLessThanOrEqual(2000);

    const approvedMsg = formatProposalMessage(
      { ...prop, status: "approved", cardId: "aar-20261209-abcdef" },
      "https://rig.ts.net/reports/firstmate",
    );
    expect(approvedMsg).toContain("Approved & queued");
    expect(approvedMsg).toContain("https://rig.ts.net/reports/firstmate/?item=aar-20261209-abcdef");

    const rejectedMsg = formatProposalMessage({ ...prop, status: "rejected", rejectNote: "already covered" });
    expect(rejectedMsg).toContain("Rejected");
    expect(rejectedMsg).toContain("already covered");
  });

  test("readCompletedDailyRuns skips dry/tag/incomplete runs and extractVerifiedProposals drops unverified", () => {
    const runsDir = makeTmp("aar-runs-");
    writeDailyRun(runsDir, "2026-12-07", { fixPlans: [sampleFixPlan()] }, true);
    writeDailyRun(runsDir, "2026-12-08-dry", { fixPlans: [sampleFixPlan()] }, true);
    writeDailyRun(runsDir, "2026-12-08-backfill", { fixPlans: [sampleFixPlan()] }, true);
    writeDailyRun(runsDir, "2026-12-08", { fixPlans: [sampleFixPlan()] }, false); // missing report.md
    writeDailyRun(runsDir, "2026-12-09", { fixPlans: [sampleFixPlan()] }, true);

    const runs = readCompletedDailyRuns(runsDir, 7);
    expect(runs.map((r) => r.day)).toEqual(["2026-12-07", "2026-12-09"]);
    expect(readCompletedDailyRuns(runsDir, 1).map((r) => r.day)).toEqual(["2026-12-09"]);

    const extracted = extractVerifiedProposals("2026-12-09", {
      fixPlans: [
        sampleFixPlan(),
        sampleFixPlan({ counterfactualsValid: false, target: "~/.omp/agent/other.md" }),
        { target: "~/.omp/agent/missing-cf.md", edit: "do X" },
        "not-an-object",
      ],
    });
    expect(extracted.valid.length).toBe(1);
    expect(extracted.skippedUnverified).toBe(3);
  });
});

describe("AarProposalQueue lifecycle & interactions", () => {
  test("bootstrap ingests only latest run, posts once, and persists across restart", async () => {
    const root = makeTmp("aar-q-");
    const runsDir = join(root, "runs");
    const stateFile = join(root, "state", "aar-proposals.json");
    const fmDir = join(root, "fm");
    const { channel, sent } = makeFakeChannel();

    writeDailyRun(runsDir, "2026-12-08", { fixPlans: [sampleFixPlan({ edit: "Older edit from Dec 08" })] });
    writeDailyRun(runsDir, "2026-12-09", {
      fixPlans: [
        sampleFixPlan({ edit: "Dec 09 proposal one" }),
        sampleFixPlan({ edit: "Dec 09 unverified", counterfactualsValid: false }),
      ],
    });

    const queue = new AarProposalQueue({
      runsDir,
      stateFile,
      fmDir,
      fmBin: "/bin/true",
      dashboardUrl: "https://rig.ts.net/reports/firstmate/",
      ownerId: "owner-1",
      botUserId: () => "bot-1",
      getChannel: async () => channel,
      now: () => 1_700_000_000_000,
    });

    const r1 = await queue.sync();
    expect(r1.added).toBe(1);
    expect(r1.posted).toBe(1);
    expect(r1.pending).toBe(1);
    expect(r1.skippedUnverified).toBe(1);
    expect(sent.length).toBe(1);
    expect(sent[0]!.content).toContain("Dec 09 proposal one");

    // Re-instantiating from persisted state never double-posts Dec 09.
    const reloaded = new AarProposalQueue({
      runsDir,
      stateFile,
      fmDir,
      fmBin: "/bin/true",
      dashboardUrl: "https://rig.ts.net/reports/firstmate/",
      ownerId: "owner-1",
      botUserId: () => "bot-1",
      getChannel: async () => channel,
      now: () => 1_700_000_001_000,
    });
    // Second sync with default lookbackDays=7 must NOT backfill older 2026-12-08 run (minDay watermark).
    const r2 = await reloaded.sync();
    expect(r2.added).toBe(0);
    expect(r2.posted).toBe(0);
    expect(r2.pending).toBe(1);
    expect(sent.length).toBe(1);

    // New day >= minDay IS ingested on subsequent sync.
    writeDailyRun(runsDir, "2026-12-10", { fixPlans: [sampleFixPlan({ edit: "Dec 10 fresh proposal" })] });
    const r3 = await reloaded.sync();
    expect(r3.added).toBe(1);
    expect(r3.posted).toBe(1);
    expect(sent.length).toBe(2);
  });

  test("defers posting while alerts are paused and posts once unpaused", async () => {
    const root = makeTmp("aar-pause-");
    const runsDir = join(root, "runs");
    const stateFile = join(root, "aar-proposals.json");
    const { channel, sent } = makeFakeChannel();
    writeDailyRun(runsDir, "2026-12-09", { fixPlans: [sampleFixPlan()] });

    let paused = true;
    const queue = new AarProposalQueue({
      runsDir,
      stateFile,
      fmDir: join(root, "fm"),
      fmBin: "/bin/true",
      dashboardUrl: "",
      ownerId: "owner-1",
      botUserId: () => "bot-1",
      getChannel: async () => channel,
      isAlertsPaused: () => paused,
    });

    const r1 = await queue.sync();
    expect(r1.added).toBe(1);
    expect(r1.posted).toBe(0);
    expect(sent.length).toBe(0);

    paused = false;
    const r2 = await queue.sync();
    expect(r2.added).toBe(0);
    expect(r2.posted).toBe(1);
    expect(sent.length).toBe(1);
  });

  test("approve writes task file, calls fm add + field, updates message, and is idempotent", async () => {
    const root = makeTmp("aar-approve-");
    const runsDir = join(root, "runs");
    const stateFile = join(root, "aar-proposals.json");
    const fmDir = join(root, "fm");
    const fakeHome = join(root, "home");
    mkdirSync(join(fakeHome, ".omp", "agent", ".git"), { recursive: true });
    writeDailyRun(runsDir, "2026-12-09", { fixPlans: [sampleFixPlan()] });

    const { channel, edited } = makeFakeChannel();
    const fmCalls: string[][] = [];
    const queue = new AarProposalQueue({
      runsDir,
      stateFile,
      fmDir,
      fmBin: "/usr/bin/fm",
      dashboardUrl: "https://rig.ts.net/reports/firstmate/",
      ownerId: "owner-1",
      botUserId: () => "bot-1",
      getChannel: async () => channel,
      homeDir: fakeHome,
      runFm: async (argv) => {
        fmCalls.push(argv);
        return { exitCode: 0, out: "added", err: "" };
      },
      now: () => 1_700_000_000_000,
    });

    await queue.sync();
    const [prop] = queue.list("pending");
    expect(prop).toBeDefined();

    const res1 = await queue.approve(prop!.id, "owner-1");
    expect(res1.ok).toBe(true);
    if (!res1.ok) throw new Error("expected ok");
    expect(res1.proposal.status).toBe("approved");
    expect(res1.proposal.cardId).toBe(cardIdForProposal(prop!));

    // Task file created with Host: rig (<named need>) and Repo: none (no rogue worktree in ~/.omp/)
    const taskPath = join(fmDir, "tasks", `${res1.proposal.cardId}-task.md`);
    expect(existsSync(taskPath)).toBe(true);
    const taskText = readFileSync(taskPath, "utf8");
    expect(taskText).toContain("Flow: short");
    expect(taskText).toContain("Host: rig (rig files: ~/.omp/agent/AGENTS.md; ssh to the Mac (both hosts))");
    expect(taskText).toContain("Repo: none (rig files only)");
    expect(taskText).toContain("## Dual-Machine Scope");

    // fm add + stack + priority invoked; host path omits --repo and includes explicit edit verb + Mac wording
    expect(fmCalls.length).toBe(3);
    expect(fmCalls[0]!.slice(0, 4)).toEqual(["add", res1.proposal.cardId!, "planned", "firstmate"]);
    expect(fmCalls[0]![4]).toContain("AAR update (2026-12-09):");
    expect(fmCalls[0]![4]).not.toMatch(/\bfix\b/i);
    expect(fmCalls[0]).toContain("--src");
    expect(fmCalls[0]).not.toContain("--repo");
    expect(fmCalls[0]).toContain("--host");
    expect(fmCalls[0]).toContain("--rig-need");
    expect(fmCalls[0]![fmCalls[0]!.length - 1]).toContain("Update ~/.omp/agent/AGENTS.md on both omarchy-rig and omarchy-mac");
    expect(fmCalls[1]).toEqual(["field", res1.proposal.cardId!, "stack", "meta-dev"]);
    expect(fmCalls[2]).toEqual(["field", res1.proposal.cardId!, "priority", "p2"]);
    expect(edited.length).toBe(1);
    expect(edited[0]!.components).toEqual([]);
    expect(edited[0]!.content).toContain("Approved & queued");

    // Idempotent second approve does not call fm again
    const res2 = await queue.approve(prop!.id, "owner-1");
    expect(res2.ok).toBe(true);
    if (res2.ok) expect(res2.alreadyDecided).toBe(true);
    expect(fmCalls.length).toBe(3);

    // Reject after approve fails with 409
    const rej = await queue.reject(prop!.id, "owner-1");
    expect(rej.ok).toBe(false);
    if (!rej.ok) expect(rej.status).toBe(409);
  });

  test("reject suppresses same proposal for 30 days and allows re-proposal after expiry", async () => {
    const root = makeTmp("aar-reject-");
    const runsDir = join(root, "runs");
    const stateFile = join(root, "aar-proposals.json");
    const { channel, sent, edited } = makeFakeChannel();

    let clock = 1_700_000_000_000;
    writeDailyRun(runsDir, "2026-12-09", { fixPlans: [sampleFixPlan()] });

    const queue = new AarProposalQueue({
      runsDir,
      stateFile,
      fmDir: join(root, "fm"),
      fmBin: "/bin/true",
      dashboardUrl: "",
      ownerId: "owner-1",
      botUserId: () => "bot-1",
      getChannel: async () => channel,
      now: () => clock,
      rejectSuppressMs: 30 * 24 * 3_600_000,
    });

    await queue.sync();
    const [p1] = queue.list("pending");
    const rej = await queue.reject(p1!.id, "owner-1", "handled elsewhere");
    expect(rej.ok).toBe(true);
    expect(edited.length).toBe(1);
    expect(edited[0]!.content).toContain("Rejected");
    expect(edited[0]!.content).toContain("handled elsewhere");

    // Next day with identical target+edit -> suppressed!
    clock += 24 * 3_600_000;
    writeDailyRun(runsDir, "2026-12-10", { fixPlans: [sampleFixPlan()] });
    const s2 = await queue.sync();
    expect(s2.added).toBe(0);
    expect(s2.skippedDuplicate).toBeGreaterThanOrEqual(1);
    expect(sent.length).toBe(1);

    // After 31 days -> allowed again!
    clock += 31 * 24 * 3_600_000;
    writeDailyRun(runsDir, "2027-01-11", { fixPlans: [sampleFixPlan()] });
    const s3 = await queue.sync();
    expect(s3.added).toBe(1);
    expect(s3.posted).toBe(1);
    expect(sent.length).toBe(2);
  });

  test("onButton enforces owner check, handles approve/reject, failure retry, and missing IDs", async () => {
    const root = makeTmp("aar-btn-");
    const runsDir = join(root, "runs");
    const stateFile = join(root, "aar-proposals.json");
    const { channel } = makeFakeChannel();
    writeDailyRun(runsDir, "2026-12-09", {
      fixPlans: [sampleFixPlan({ edit: "Edit A" }), sampleFixPlan({ edit: "Edit B" })],
    });

    let failFm = true;
    const queue = new AarProposalQueue({
      runsDir,
      stateFile,
      fmDir: join(root, "fm"),
      fmBin: "/bin/true",
      dashboardUrl: "https://rig.ts.net/reports/firstmate/",
      ownerId: "owner-1",
      botUserId: () => "bot-1",
      getChannel: async () => channel,
      runFm: async () => (failFm ? { exitCode: 1, out: "", err: "disk busy" } : { exitCode: 0, out: "ok", err: "" }),
    });

    await queue.sync();
    const [pA, pB] = queue.list("pending");

    // Non-owner blocked
    const nonOwner = makeFakeInteraction({ customId: `${AAR_APPROVE_PREFIX}${pA!.id}`, userId: "intruder" });
    await queue.onButton(nonOwner.interaction);
    expect(nonOwner.replies.length).toBe(1);
    expect(nonOwner.replies[0]!.content).toContain("Only the owner");

    // Bad customId rejected
    const badId = makeFakeInteraction({ customId: "aar:approve:xyz" });
    await queue.onButton(badId.interaction);
    expect(badId.replies[0]!.content).toContain("Invalid AAR proposal");

    // Missing proposal clears stale buttons
    const missing = makeFakeInteraction({ customId: `${AAR_REJECT_PREFIX}deadbeef00` });
    await queue.onButton(missing.interaction);
    expect(missing.edits[0]!.components).toEqual([]);
    expect(missing.followUps[0]!.content).toContain("no longer in the queue");

    // Failed fm add keeps proposal pending and reports error ephemerally
    const failTap = makeFakeInteraction({ customId: `${AAR_APPROVE_PREFIX}${pA!.id}` });
    await queue.onButton(failTap.interaction);
    expect(failTap.isDeferred()).toBe(true);
    expect(failTap.edits.length).toBe(0);
    expect(failTap.followUps[0]!.content).toContain("fm add failed: disk busy");
    expect(queue.get(pA!.id)?.status).toBe("pending");

    // Retry succeeds
    failFm = false;
    const okTap = makeFakeInteraction({ customId: `${AAR_APPROVE_PREFIX}${pA!.id}` });
    await queue.onButton(okTap.interaction);
    expect(okTap.edits.length).toBe(1);
    expect(okTap.edits[0]!.components).toEqual([]);
    expect(okTap.edits[0]!.content).toContain("Approved & queued");
    expect(queue.get(pA!.id)?.status).toBe("approved");

    // Reject tap works
    const rejTap = makeFakeInteraction({ customId: `${AAR_REJECT_PREFIX}${pB!.id}` });
    await queue.onButton(rejTap.interaction);
    expect(rejTap.edits.length).toBe(1);
    expect(rejTap.edits[0]!.components).toEqual([]);
    expect(rejTap.edits[0]!.content).toContain("Rejected");
    expect(queue.get(pB!.id)?.status).toBe("rejected");

    // Start/stop timer works cleanly
    queue.start(60_000);
    queue.stop();
  });

  test("HTTP endpoints expose list/sync/approve/reject on host listener and block on sandbox listener", async () => {
    const root = makeTmp("aar-http-");
    const runsDir = join(root, "runs");
    const stateFile = join(root, "aar-proposals.json");
    const { channel } = makeFakeChannel();
    writeDailyRun(runsDir, "2026-12-09", {
      fixPlans: [sampleFixPlan({ edit: "HTTP proposal 1" }), sampleFixPlan({ edit: "HTTP proposal 2" })],
    });

    const queue = new AarProposalQueue({
      runsDir,
      stateFile,
      fmDir: join(root, "fm"),
      fmBin: "/bin/true",
      dashboardUrl: "https://rig.ts.net/reports/firstmate/",
      ownerId: "owner-1",
      botUserId: () => "bot-1",
      getChannel: async () => channel,
      runFm: async () => ({ exitCode: 0, out: "ok", err: "" }),
    });

    const aarDeps = {
      list: (status?: "pending" | "approved" | "rejected" | "all") => queue.list(status),
      counts: () => queue.counts(),
      sync: () => queue.sync(),
      approve: (id: string, by: string) => queue.approve(id, by),
      reject: (id: string, by: string, note?: string) => queue.reject(id, by, note),
    };

    const hostSrv = startHttp({ post: async () => {}, health: () => ({ ok: true }), aarQueue: aarDeps }, 0);
    const sandboxSrv = startHttp({ post: async () => {}, health: () => ({ ok: true }), aarQueue: aarDeps }, 0, { sandbox: true });

    try {
      const hostCall = (method: string, path: string, body?: object) =>
        globalThis.fetch(`http://127.0.0.1:${hostSrv.port}${path}`, {
          method,
          headers: {
            host: `127.0.0.1:${hostSrv.port}`,
            ...(body ? { "content-type": "application/json" } : {}),
          },
          ...(body ? { body: JSON.stringify(body) } : {}),
        });

      const syncRes = await hostCall("POST", "/aar/sync");
      expect(syncRes.status).toBe(200);
      const syncJson = (await syncRes.json()) as { ok: boolean; added: number; posted: number };
      expect(syncJson.ok).toBe(true);
      expect(syncJson.added).toBe(2);
      expect(syncJson.posted).toBe(2);

      const listRes = await hostCall("GET", "/aar/proposals?status=pending");
      expect(listRes.status).toBe(200);
      const listJson = (await listRes.json()) as { ok: boolean; counts: { pending: number }; proposals: Array<{ id: string }> };
      expect(listJson.counts.pending).toBe(2);
      const [first, second] = listJson.proposals;

      const badStatus = await hostCall("GET", "/aar/proposals?status=bogus");
      expect(badStatus.status).toBe(400);

      const approveRes = await hostCall("POST", `/aar/proposals/${first!.id}/approve`);
      expect(approveRes.status).toBe(200);
      const approveJson = (await approveRes.json()) as { ok: boolean; proposal: { status: string; cardId: string } };
      expect(approveJson.proposal.status).toBe("approved");
      expect(approveJson.proposal.cardId).toMatch(/^aar-20261209-/);

      const rejectRes = await hostCall("POST", `/aar/proposals/${second!.id}/reject`, { note: "not needed" });
      expect(rejectRes.status).toBe(200);
      const rejectJson = (await rejectRes.json()) as { ok: boolean; proposal: { status: string; rejectNote: string } };
      expect(rejectJson.proposal.status).toBe("rejected");
      expect(rejectJson.proposal.rejectNote).toBe("not needed");

      // Sandbox blocks every /aar/* route
      expect(sandboxRouteAllowed("GET", "/aar/proposals")).toBe(false);
      expect(sandboxRouteAllowed("POST", "/aar/sync")).toBe(false);
      expect(sandboxRouteAllowed("POST", `/aar/proposals/${first!.id}/approve`)).toBe(false);
      const sbRes = await globalThis.fetch(`http://127.0.0.1:${sandboxSrv.port}/aar/sync`, {
        method: "POST",
        headers: { host: `127.0.0.1:${HTTP_PORT}` },
      });
      expect(sbRes.status).toBe(403);
    } finally {
      hostSrv.stop(true);
      sandboxSrv.stop(true);
    }
  });

  test("defaultRunFm strips HERDR_PANE_ID, sets FM_BY=aar-queue, and recovers from id-exists", async () => {
    const root = makeTmp("aar-default-fm-");
    const runsDir = join(root, "runs");
    const stateFile = join(root, "aar-proposals.json");
    const fmDir = join(root, "fm");
    const logFile = join(root, "fm-calls.log");
    const fakeFm = join(root, "fake-fm.sh");
    writeFileSync(
      fakeFm,
      `#!/bin/sh\necho "FM_BY=$FM_BY PANE=$HERDR_PANE_ID ARGS=$*" >> "${logFile}"\nif [ "$1" = "add" ]; then echo "id exists: $2" >&2; exit 1; fi\nexit 0\n`,
    );
    chmodSync(fakeFm, 0o755);
    writeDailyRun(runsDir, "2026-12-09", { fixPlans: [sampleFixPlan()] });

    const { channel } = makeFakeChannel();
    const queue = new AarProposalQueue({
      runsDir,
      stateFile,
      fmDir,
      fmBin: fakeFm,
      dashboardUrl: "",
      ownerId: "owner-1",
      botUserId: () => "bot-1",
      getChannel: async () => channel,
    });

    await queue.sync();
    const [prop] = queue.list("pending");
    const res = await queue.approve(prop!.id, "owner-1");
    expect(res.ok).toBe(true);
    const logged = readFileSync(logFile, "utf8");
    expect(logged).toContain("FM_BY=aar-queue PANE= ARGS=add");
    expect(logged).toContain("ARGS=field");
  });

  test("concurrent HTTP reject during sync posting clears buttons immediately", async () => {
    const root = makeTmp("aar-race-");
    const runsDir = join(root, "runs");
    const stateFile = join(root, "aar-proposals.json");
    writeDailyRun(runsDir, "2026-12-09", {
      fixPlans: [sampleFixPlan({ edit: "Race A" }), sampleFixPlan({ edit: "Race B" })],
    });

    let seq = 2000;
    const sent: Array<{ id: string; content: string }> = [];
    const edited: Array<{ messageId: string; content: string; components: unknown[] }> = [];
    let onFirstSend!: () => Promise<void>;
    const channel: AarChannel = {
      channelId: "1450000000092274688",
      send: async (p) => {
        const id = String(++seq);
        sent.push({ id, content: p.content });
        if (sent.length === 1) await onFirstSend();
        return { id, url: `https://discord.com/channels/1450000000012582912/1450000000092274688/${id}` };
      },
      edit: async (messageId, p) => {
        edited.push({ messageId, content: p.content, components: p.components });
      },
    };

    const queue = new AarProposalQueue({
      runsDir,
      stateFile,
      fmDir: join(root, "fm"),
      fmBin: "/bin/true",
      dashboardUrl: "",
      ownerId: "owner-1",
      botUserId: () => "bot-1",
      getChannel: async () => channel,
    });

    onFirstSend = async () => {
      // Reject BOTH proposals while proposal #1 is mid-send and proposal #2 has not been sent yet.
      for (const p of queue.list("pending")) {
        await queue.reject(p.id, "http");
      }
    };

    await queue.sync();
    // Proposal #2 must NEVER be sent because it was decided before its send; proposal #1 must be edited to clear buttons.
    expect(sent.length).toBe(1);
    expect(edited.length).toBe(1);
    expect(edited[0]!.messageId).toBe(sent[0]!.id);
    expect(edited[0]!.components).toEqual([]);
    expect(edited[0]!.content).toContain("Rejected");
  });

  test("onButton fails closed when botUserId is undefined and falls back to channel edit when editReply fails", async () => {
    const root = makeTmp("aar-fallback-");
    const runsDir = join(root, "runs");
    const stateFile = join(root, "aar-proposals.json");
    const { channel, edited } = makeFakeChannel();
    writeDailyRun(runsDir, "2026-12-09", { fixPlans: [sampleFixPlan()] });

    let botId: string | undefined = undefined;
    const queue = new AarProposalQueue({
      runsDir,
      stateFile,
      fmDir: join(root, "fm"),
      fmBin: "/bin/true",
      dashboardUrl: "",
      ownerId: "owner-1",
      botUserId: () => botId,
      getChannel: async () => channel,
    });

    await queue.sync();
    const [prop] = queue.list("pending");

    // Undefined botUserId must fail closed.
    const noBot = makeFakeInteraction({ customId: `${AAR_REJECT_PREFIX}${prop!.id}` });
    await queue.onButton(noBot.interaction);
    expect(noBot.replies[0]!.content).toContain("Only the owner");
    expect(queue.get(prop!.id)?.status).toBe("pending");

    // When editReply rejects, fallback calls channel.edit to remove live buttons.
    botId = "bot-1";
    const failingEdit = {
      customId: `${AAR_REJECT_PREFIX}${prop!.id}`,
      user: { id: "owner-1" },
      message: { id: prop!.messageId!, author: { id: "bot-1" } },
      reply: async () => {},
      deferUpdate: async () => {
        throw new Error("Unknown interaction");
      },
      editReply: async () => {
        throw new Error("Interaction has already expired");
      },
      followUp: async () => {},
    } as unknown as ButtonInteraction;

    await queue.onButton(failingEdit);
    expect(queue.get(prop!.id)?.status).toBe("rejected");
    expect(edited.length).toBe(1);
    expect(edited[0]!.messageId).toBe(prop!.messageId!);
    expect(edited[0]!.components).toEqual([]);
  });

  test("HTTP approve/reject catches unexpected errors and returns JSON 500", async () => {
    const srv = startHttp(
      {
        post: async () => {},
        health: () => ({ ok: true }),
        aarQueue: {
          list: () => [],
          counts: () => ({ pending: 0, approved: 0, rejected: 0 }),
          sync: async () => ({ added: 0, posted: 0, pending: 0, skippedUnverified: 0, skippedDuplicate: 0 }),
          approve: async () => {
            throw new Error("disk full");
          },
          reject: async () => {
            throw new Error("boom");
          },
        },
      },
      0,
    );
    try {
      const res = await globalThis.fetch(`http://127.0.0.1:${srv.port}/aar/proposals/abcdef1234/approve`, {
        method: "POST",
        headers: { host: `127.0.0.1:${srv.port}` },
      });
      expect(res.status).toBe(500);
      const body = (await res.json()) as { ok: boolean; error: string };
      expect(body.ok).toBe(false);
      expect(body.error).toContain("disk full");
    } finally {
      srv.stop(true);
    }
  });
});
