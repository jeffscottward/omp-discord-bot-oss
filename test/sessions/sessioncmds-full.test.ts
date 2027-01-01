import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Interaction, SendableChannels } from "discord.js";
import { openRpc, withRpc } from "../../src/jobs/ompsession.ts";
import { PREFIX, SessionCommands, type Deps, type JobInfo, type SessionCtx } from "../../src/jobs/sessioncmds.ts";

let workDir = "";
let fakeOmpBin = "";
let sessionsRoot = "";

function makeFakeRpcScript(path: string, exportFile: string): void {
  const script = `#!/usr/bin/env python3
import sys, json

for raw in sys.stdin:
    raw = raw.strip()
    if not raw:
        continue
    msg = json.loads(raw)
    mid = msg.get("id", "0")
    t = msg.get("type", "")
    if t == "get_session_stats":
        resp = {"id": mid, "type": "response", "success": True, "data": {
            "sessionName": "Demo Session",
            "model": "anthropic/claude-opus-5-5",
            "totalMessages": 6,
            "userMessages": 3,
            "assistantMessages": 3,
            "tokens": {"input": 4200, "output": 1800, "total": 6000, "context": 6000, "contextWindow": 200000},
            "cost": 0.12,
        }}
    elif t == "get_state":
        resp = {"id": mid, "type": "response", "success": True, "data": {
            "sessionName": "Demo Session",
            "model": {"provider": "anthropic", "id": "claude-opus-5-5"},
            "thinkingLevel": "medium",
            "messageCount": 6,
            "tokens": 6000,
            "contextPercent": 3,
        }}
    elif t == "get_branch_messages":
        resp = {"id": mid, "type": "response", "success": True, "data": {
            "messages": [
                {"entryId": "e1", "text": "first prompt"},
                {"entryId": "e2", "text": "second prompt"},
            ]
        }}
    elif t == "get_tree":
        resp = {"id": mid, "type": "response", "success": True, "data": {
            "tree": [
                {"id": "e1", "parentId": None, "role": "user", "preview": "root prompt", "active": True},
                {"id": "e2", "parentId": "e1", "role": "assistant", "preview": "reply", "active": True},
            ]
        }}
    elif t == "compact":
        resp = {"id": mid, "type": "response", "success": True, "data": {
            "summary": "Compacted cleanly",
            "tokensBefore": 12000,
            "tokensAfter": 2500,
        }}
    elif t == "btw":
        resp = {"id": mid, "type": "response", "success": True, "data": {"record": {"answer": "Side:\\n\\x60\\x60\\x60mermaid\\nsequenceDiagram\\n  A->>B: hi\\n\\x60\\x60\\x60"}} if "diagram" in msg.get("question", "") else {"answer": "Side answer"}}
    elif t == "export_html":
        resp = {"id": mid, "type": "response", "success": True, "data": {"path": ${JSON.stringify(exportFile)}}}
    elif t == "handoff":
        resp = {"id": mid, "type": "response", "success": True, "data": {"prompt": "Handoff summary text"}}
    elif t == "branch":
        resp = {"id": mid, "type": "response", "success": True, "data": {"cancelled": False}}
    elif t == "set_session_name":
        resp = {"id": mid, "type": "response", "success": True, "data": {"name": msg.get("name", "")}}
    elif t == "prompt":
        m = msg.get("message", "")
        if m == "/context":
            print(json.dumps({"type": "command_output", "text": "Context: 3% (6k/200k)"}), flush=True)
        elif m == "/todo":
            print(json.dumps({"type": "command_output", "text": "- [x] Step 1\\n- [ ] Step 2"}), flush=True)
        elif m == "/tools":
            print(json.dumps({"type": "command_output", "text": "bash, read, edit"}), flush=True)
        elif m == "/mcp":
            print(json.dumps({"type": "command_output", "text": "No MCP servers"}), flush=True)
        elif m == "/changelog":
            print(json.dumps({"type": "command_output", "text": "v1.2.3 changelog"}), flush=True)
        elif m == "/shake":
            print(json.dumps({"type": "command_output", "text": "Shook 4 items"}), flush=True)
        else:
            print(json.dumps({"type": "command_output", "text": f"ran {m}"}), flush=True)
        resp = {"id": mid, "type": "response", "success": True, "data": {"agentInvoked": False}}
    elif t == "abort":
        resp = {"id": mid, "type": "response", "success": True, "data": {}}
    else:
        resp = {"id": mid, "type": "response", "success": False, "error": f"unknown {t}"}
    print(json.dumps(resp), flush=True)
`;
  writeFileSync(path, script);
  chmodSync(path, 0o755);
}

function writeSampleSession(dir: string, name: string, promptText: string): string {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, name);
  const lines = [
    JSON.stringify({ type: "session", id: name.replace(".jsonl", ""), timestamp: "2026-12-06T10:00:00Z", cwd: workDir }),
    JSON.stringify({ type: "session_info", name: `Title ${name}` }),
    JSON.stringify({
      type: "message",
      id: "m1",
      message: { role: "user", content: [{ type: "text", text: promptText }] },
    }),
    JSON.stringify({
      type: "message",
      id: "m2",
      message: {
        role: "assistant",
        provider: "anthropic",
        model: "claude-opus-5-5",
        content: [{ type: "text", text: "Done." }],
      },
    }),
  ];
  writeFileSync(file, `${lines.join("\n")}\n`);
  return file;
}

function makeInteraction(kind: "cmd" | "btn" | "sel" | "modal", opts: Record<string, unknown> = {}) {
  const log: Record<string, unknown[]> = {
    reply: [],
    deferReply: [],
    editReply: [],
    followUp: [],
    update: [],
    deferUpdate: [],
    showModal: [],
    send: [],
  };
  let deferred = false;
  let replied = false;
  const strings = (opts.strings as Record<string, string | null> | undefined) ?? {};
  const ints = (opts.ints as Record<string, number | null> | undefined) ?? {};
  const fields = (opts.fields as Record<string, string> | undefined) ?? {};
  const createdThread = {
    id: "thread-fork-1",
    send: async (p: unknown) => {
      log.send!.push(p);
      return { id: "tm1" };
    },
  };
  const channel = {
    id: (opts.channelId as string) ?? "ch-1",
    isThread: () => false,
    isSendable: () => true,
    send: async (p: unknown) => {
      log.send!.push(p);
      return { id: "m1", startThread: async () => createdThread };
    },
    threads: {
      create: async () => createdThread,
    },
  };
  const base = {
    user: { id: (opts.userId as string) ?? "owner-1" },
    channelId: (opts.channelId as string) ?? "ch-1",
    channel,
    commandName: (opts.commandName as string) ?? "",
    customId: (opts.customId as string) ?? "",
    values: (opts.values as string[]) ?? [],
    get deferred() {
      return deferred;
    },
    get replied() {
      return replied;
    },
    isChatInputCommand: () => kind === "cmd",
    isButton: () => kind === "btn",
    isStringSelectMenu: () => kind === "sel",
    isModalSubmit: () => kind === "modal",
    options: {
      getString: (k: string) => strings[k] ?? null,
      getInteger: (k: string) => ints[k] ?? null,
    },
    fields: {
      getTextInputValue: (k: string) => fields[k] ?? "",
    },
    reply: async (p: unknown) => {
      replied = true;
      log.reply!.push(p);
    },
    deferReply: async (p: unknown) => {
      deferred = true;
      log.deferReply!.push(p);
    },
    editReply: async (p: unknown) => {
      log.editReply!.push(p);
    },
    followUp: async (p: unknown) => {
      log.followUp!.push(p);
    },
    update: async (p: unknown) => {
      replied = true;
      log.update!.push(p);
    },
    deferUpdate: async () => {
      deferred = true;
      log.deferUpdate!.push(true);
    },
    showModal: async (p: unknown) => {
      log.showModal!.push(p);
    },
    message: {
      content: "Previous message",
      components: [],
      edit: async () => {},
    },
  };
  return { i: base as unknown as Interaction, log };
}

beforeAll(() => {
  workDir = mkdtempSync(join(tmpdir(), "sc-full-"));
  fakeOmpBin = join(workDir, "fake-omp");
  sessionsRoot = join(workDir, "sessions");
  const exportHtml = join(workDir, "export.html");
  writeFileSync(exportHtml, "<html><body>exported</body></html>");
  makeFakeRpcScript(fakeOmpBin, exportHtml);
});

afterAll(() => {
  rmSync(workDir, { recursive: true, force: true });
});

describe("src/ompsession.ts openRpc / withRpc integration", () => {
  test("withRpc executes RPC commands and slash commands cleanly against fake omp process", async () => {
    const dir = join(sessionsRoot, "rpc-test");
    const file = writeSampleSession(dir, "2026-12-06_s1.jsonl", "hello rpc");
    const res = await withRpc({ bin: fakeOmpBin, sessionDir: dir, cwd: workDir, resumeFile: file }, async (rpc) => {
      const st = await rpc.call({ type: "get_state" });
      const ctx = await rpc.slash("/context");
      const bad = await rpc.call({ type: "nonexistent" });
      return { st, ctx, bad };
    });
    expect(res.st.success).toBe(true);
    expect(res.ctx).toContain("Context: 3%");
    expect(res.bad.success).toBe(false);

    const rpc2 = openRpc({ bin: fakeOmpBin, sessionDir: dir, cwd: workDir });
    await expect(rpc2.slash("/rm-rf")).rejects.toThrow("not an allowed session command");
    rpc2.close();
  });
});

describe("src/sessioncmds.ts full slash, button, select, and modal coverage", () => {
  function setupCmds(opts: { busy?: boolean; protectedReason?: string; jobs?: JobInfo[] } = {}) {
    const key = `ch-${Math.random().toString(36).slice(2, 8)}`;
    const dir = join(sessionsRoot, key);
    writeSampleSession(dir, "2026-12-06_a.jsonl", "First task prompt");
    writeSampleSession(dir, "2026-12-06_b.jsonl", "Second task prompt");
    const turns: string[] = [];
    const stopped: number[] = [];
    const logs: string[] = [];
    const ctx: SessionCtx = {
      key,
      dir,
      cwd: workDir,
      channelId: "ch-1",
      isolatedArgs: [],
      modelArgs: () => ["--model", "anthropic/claude-opus-5-5"],
      protectedReason: opts.protectedReason,
    };
    const deps: Deps = {
      ownerId: "owner-1",
      ompBin: fakeOmpBin,
      stateFile: join(workDir, `state-${key}.json`),
      overlayDir: join(workDir, `overlays-${key}`),
      resolve: (_ch, id) => (id === "bad-ch" ? "Not a configured channel." : ctx),
      busy: () => Boolean(opts.busy),
      runTurn: async (_ch: SendableChannels, text: string) => {
        turns.push(text);
      },
      jobs: () => opts.jobs ?? [{ id: 7, label: "#dev fix", channelId: "ch-1", since: Date.now() - 5000, running: true }],
      stopJob: (id) => {
        stopped.push(id);
        return `Stopped #${id}`;
      },
      sessionDirFor: (k) => join(sessionsRoot, k),
      log: (s) => logs.push(s),
    };
    return { sc: new SessionCommands(deps), ctx, turns, stopped, logs };
  }

  test("owns(), runSettings(), afterRun(), planRow(), retryRow(), and non-owner refusal", async () => {
    const { sc, ctx } = setupCmds();
    expect(sc.owns(makeInteraction("cmd", { commandName: "session" }).i)).toBe(true);
    expect(sc.owns(makeInteraction("cmd", { commandName: "unknown" }).i)).toBe(false);
    expect(sc.owns(makeInteraction("btn", { customId: `${PREFIX}new` }).i)).toBe(true);
    expect(sc.owns(makeInteraction("sel", { customId: `${PREFIX}effort` }).i)).toBe(true);
    expect(sc.owns(makeInteraction("modal", { customId: `${PREFIX}m-rename` }).i)).toBe(true);

    const nonOwner = makeInteraction("cmd", { userId: "stranger", commandName: "session" });
    await sc.handle(nonOwner.i);
    expect(nonOwner.log.reply).toHaveLength(1);

    sc.setMode(ctx.key, { effort: "high", plan: true, advisor: true, goal: "Ship it" });
    const rs = sc.runSettings(ctx.key, false);
    expect(rs.extraArgs.length).toBeGreaterThan(0);
    expect(rs.preamble).toContain("Ship it");
    expect(rs.plan).toBe(true);
    sc.afterRun(ctx.key);
    expect(sc.planRow().components).toHaveLength(2);
    expect(SessionCommands.retryRow(1).components).toHaveLength(1);
    expect(sc.stopLoop(999)).toContain("already ended");
  });

  test("an old Stop loop button from before a bot restart does not stop a new loop with the same number", async () => {
    const { sc, ctx } = setupCmds();
    const run = { id: 1, channelId: ctx.channelId, prompt: "p", count: 5, limitMs: 60_000, started: 500, done: 0, stopped: false };
    sc.loops.set(1, run);
    for (const old of ["oc:loop-stop:1", "oc:loop-stop:1-400"]) {
      const b = makeInteraction("btn", { customId: old });
      await sc.handle(b.i);
      expect(JSON.stringify(b.log.update)).toContain("already ended");
    }
    expect(run.stopped).toBe(false);
    await sc.handle(makeInteraction("btn", { customId: "oc:loop-stop:1-500" }).i);
    expect(run.stopped).toBe(true);
  });

  test("/btw sends a Mermaid answer as a picture (card discord-mermaid-always-image)", async () => {
    const { sc } = setupCmds();
    const m = makeInteraction("cmd", { commandName: "btw", strings: { question: "draw a diagram" } });
    (m.i as unknown as { editReply: () => Promise<unknown> }).editReply = async () => ({ startThread: async () => null });
    await sc.handle(m.i);
    expect(m.log.followUp).toHaveLength(1);
    const sent = m.log.followUp![0] as { content: string; files: { name: string }[] };
    expect(sent.content).toContain("📈 Chart: Sequence diagram");
    expect(sent.content).not.toContain("```");
    expect(sent.files.map((f) => f.name)).toEqual(["chart.png"]);
  }, 60_000);

  test("handles slash commands: session, context, resume, compact, mode, todo, tools, mcp, changelog, branch, tree, fork, btw, goal, seance, loop", async () => {
    const { sc, ctx, turns } = setupCmds();

    for (const [commandName, extra] of [
      ["session", {}],
      ["context", {}],
      ["resume", {}],
      ["compact", { strings: { focus: "tests" } }],
      ["mode", {}],
      ["todo", {}],
      ["tools", {}],
      ["mcp", {}],
      ["changelog", {}],
      ["branch", {}],
      ["tree", {}],
      ["fork", { strings: { name: "Forked thread" } }],
      ["btw", { strings: { question: "Quick check?" } }],
      ["goal", { strings: { text: "Finish milestone" } }],
      ["goal", { strings: { text: "clear" } }],
      ["seance", { strings: { question: "What changed?" } }],
      ["loop", { strings: { prompt: "Check build" }, ints: { count: 1, every: 1 } }],
    ] as const) {
      const m = makeInteraction("cmd", { commandName, ...extra });
      await sc.handle(m.i);
      const totalResponses = m.log.reply!.length + m.log.editReply!.length + m.log.followUp!.length;
      expect(totalResponses).toBeGreaterThan(0);
    }
    // Cancel any running loop timer cleanly
    for (let id = 1; id <= 5; id++) sc.stopLoop(id);
  });

  test("handles buttons, select menus, modals, protected-session write guard, and busy guard", async () => {
    const { sc, ctx, turns } = setupCmds();

    // Buttons: mode toggles, plan-ok/plan-no, goal-clear, session actions, confirm/cancel, rename modal, export, handoff, shake, todo-refresh
    for (const action of [
      "new",
      "cancel",
      "clear",
      "delete",
      "resume",
      "context",
      "compact",
      "shake",
      "rename",
      "export",
      "handoff",
      "branch",
      "todo-refresh",
      "t-plan",
      "t-fast",
      "t-advisor",
      "t-ext",
      "goal-clear",
      "plan-ok",
      "plan-no",
      "do-new",
      "do-clear",
      "do-delete",
    ]) {
      const b = makeInteraction("btn", { customId: `${PREFIX}${action}` });
      await sc.handle(b.i);
      const touched = b.log.reply!.length + b.log.editReply!.length + b.log.update!.length + b.log.showModal!.length + b.log.followUp!.length;
      expect(touched).toBeGreaterThan(0);
    }
    expect(turns.length).toBeGreaterThanOrEqual(1);


    // Exercise pick-resume, pick-seance, pick-branch select menus
    const rv = sc.resumeView(ctx);
    const resumeMenu = rv.components[0]?.toJSON() as { components?: Array<{ options?: Array<{ value: string }> }> } | undefined;
    const firstResumeVal = resumeMenu?.components?.[0]?.options?.[0]?.value;
    if (firstResumeVal) {
      const pickR = makeInteraction("sel", { customId: `${PREFIX}pick-resume`, values: [firstResumeVal] });
      await sc.handle(pickR.i);
      expect(pickR.log.update!.length + pickR.log.editReply!.length).toBeGreaterThan(0);
    }
    const sv = sc.seanceView(ctx, "What happened?");
    const seanceMenu = sv.components[0]?.toJSON() as { components?: Array<{ custom_id?: string; options?: Array<{ value: string }> }> } | undefined;
    const firstSeanceVal = seanceMenu?.components?.[0]?.options?.[0]?.value;
    const seanceCid = seanceMenu?.components?.[0]?.custom_id ?? `${PREFIX}pick-seance`;
    if (firstSeanceVal) {
      const pickS = makeInteraction("sel", { customId: seanceCid, values: [firstSeanceVal] });
      await sc.handle(pickS.i);
      expect(pickS.log.reply!.length + pickS.log.update!.length + pickS.log.editReply!.length + pickS.log.followUp!.length).toBeGreaterThan(0);
    }
    const bv = await sc.branchView(ctx);
    const branchMenu = bv.components[0]?.toJSON() as { components?: Array<{ options?: Array<{ value: string }> }> } | undefined;
    const firstBranchVal = branchMenu?.components?.[0]?.options?.[0]?.value;
    if (firstBranchVal) {
      const pickB = makeInteraction("sel", { customId: `${PREFIX}pick-branch`, values: [firstBranchVal] });
      await sc.handle(pickB.i);
      expect(pickB.log.update!.length + pickB.log.editReply!.length).toBeGreaterThan(0);
    }

    // Select: effort
    const selEffort = makeInteraction("sel", { customId: `${PREFIX}effort`, values: ["high"] });
    await sc.handle(selEffort.i);
    expect(selEffort.log.update!.length + selEffort.log.editReply!.length).toBeGreaterThan(0);

    // Modal: rename
    const modal = makeInteraction("modal", { customId: `${PREFIX}m-rename`, fields: { name: "Renamed Session" } });
    await sc.handle(modal.i);
    expect(modal.log.editReply!.length + modal.log.reply!.length).toBeGreaterThan(0);

    // Protected session blocks write actions cleanly
    const prot = setupCmds({ protectedReason: "Chief session is read-only here." });
    const blocked = makeInteraction("cmd", { commandName: "compact" });
    await prot.sc.handle(blocked.i);
    expect(blocked.log.reply!.length + blocked.log.editReply!.length).toBeGreaterThan(0);

    // Busy channel blocks idle-only commands cleanly
    const busy = setupCmds({ busy: true });
    const busyCmd = makeInteraction("cmd", { commandName: "compact" });
    await busy.sc.handle(busyCmd.i);
    expect(busyCmd.log.reply!.length + busyCmd.log.editReply!.length).toBeGreaterThan(0);

    // jobsView renders active jobs + stop button
    const jv = sc.jobsView();
    expect(jv.content).toContain("#dev fix");
  });
});
