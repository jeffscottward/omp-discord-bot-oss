import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { appendFileSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyEvent, gitNotes, Mirror, PROGRESS_EDIT_MS, PROGRESS_STEPS, renderProgress, sessionEvents, stepLabel, type MirrorEntry } from "../../src/mirror/mirror.ts";

const T0 = Date.parse("2026-10-15T22:00:00Z");
const at = (s: number) => new Date(T0 + s * 1000).toISOString();
const user = (s: number, text: string) => ({ type: "message", timestamp: at(s), message: { role: "user", content: [{ type: "text", text }] } });
const tools = (s: number, ...calls: [string, Record<string, unknown>][]) => ({
  type: "message",
  timestamp: at(s),
  message: { role: "assistant", stopReason: "toolUse", content: calls.map(([name, args]) => ({ type: "toolCall", name, arguments: args })) },
});
const final = (s: number, text: string, stopReason = "stop") => ({ type: "message", timestamp: at(s), message: { role: "assistant", stopReason, content: [{ type: "text", text }] } });
const jsonl = (...lines: object[]) => `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`;

afterEach(() => setSystemTime());

describe("mirror live progress (owner 2026-10-15)", () => {
  test("step labels: tool name plus intent only, one line, no markdown or mentions", () => {
    expect(stepLabel("bash", { command: "cat ~/.secret", i: "run  diagnostics\non CPU" })).toBe("bash · run diagnostics on CPU");
    expect(stepLabel("read", { path: "/x" })).toBe("read");
    expect(stepLabel("edit", { i: "fix `x` @everyone <t:1:R>" })).toBe("edit · fix x everyone t:1:R");
    expect(stepLabel(42, null)).toBe("tool");
  });

  test("events in order; partial last line left for later", () => {
    const body = jsonl(user(0, "go"), tools(5, ["bash", { i: "a" }], ["read", { i: "b" }]), final(9, "Done"), final(10, "", "aborted"));
    const { events, consumed } = sessionEvents(Buffer.from(`${body}{"type":"mess`));
    expect(consumed).toBe(Buffer.byteLength(body));
    expect(events.map((e) => e.kind)).toEqual(["turn", "step", "step", "reply", "stopped"]);
    expect(events[1]).toEqual({ kind: "step", ts: T0 + 5000, label: "bash · a", tool: "bash", intent: "a" });
  });

  test("state: steps keep only the latest few; finish is urgent; steering keeps the turn", () => {
    let p = applyEvent(undefined, { kind: "turn", ts: T0 }).p;
    for (let i = 0; i < PROGRESS_STEPS + 3; i++) p = applyEvent(p, { kind: "step", ts: T0 + i, label: `s${i}` }).p;
    expect(p!.count).toBe(PROGRESS_STEPS + 3);
    expect(p!.steps.length).toBe(PROGRESS_STEPS);
    expect(applyEvent(p, { kind: "turn", ts: T0 + 99 }).p).toBe(p);
    const done = applyEvent(p, { kind: "reply", ts: T0 + 600_000, text: "ok" });
    expect(done.urgent).toBe(true);
    expect(renderProgress("OFF-BOOK", done.p!)).toBe(`✅ **OFF-BOOK** · turn finished <t:${(T0 + 600_000) / 1000}:R> · ${PROGRESS_STEPS + 3} steps in 10 min`);
    const stopped = applyEvent(p, { kind: "stopped", ts: T0 + 60_000, reason: "aborted" }).p!;
    expect(renderProgress("X", stopped)).toContain("⏹️ **X** · turn stopped (aborted)");
    // A reply with no tool steps needs no status message.
    expect(applyEvent(applyEvent(undefined, { kind: "turn", ts: T0 }).p, { kind: "reply", ts: T0, text: "hi" })).toEqual({ p: undefined, urgent: false });
  });

  test("tail: one status message created, throttled edits, finished before the reply posts", async () => {
    const dir = mkdtempSync(join(tmpdir(), "progress-"));
    const session = join(dir, "s.jsonl");
    writeFileSync(session, "");
    const m = new Mirror(null, join(dir, "agents.json"));
    const e: MirrorEntry = { machine: "rig", paneId: "wB:p5S", tabId: "wB:t2Y", workspace: "wB", tab: "OFF-BOOK", name: "off", channelId: "C1", archived: false, sessionFile: session };
    m.entries = [e];
    const log: string[] = [];
    const post = async (_c: string, text: string) => void log.push(`post ${text.split("\n")[1]}`);
    const status = async (_c: string, text: string, msgId?: string) => {
      log.push(`${msgId ? "edit" : "send"} ${text.split("\n")[0]}`);
      return msgId ?? "M1";
    };

    setSystemTime(new Date(T0));
    await m.tail(post, status); // first sight: start from the current end
    appendFileSync(session, jsonl(user(0, "go"), tools(1, ["bash", { i: "build" }], ["read", { i: "docs" }])));
    await m.tail(post, status);
    expect(log).toEqual([`send ⚙️ **OFF-BOOK** · working · started <t:${T0 / 1000}:R> · 2 steps · last step <t:${T0 / 1000 + 1}:R>`]);
    expect(e.progress?.msgId).toBe("M1");

    appendFileSync(session, jsonl(tools(2, ["grep", { i: "find" }])));
    await m.tail(post, status); // inside the throttle window: no edit yet
    expect(log.length).toBe(1);
    setSystemTime(new Date(T0 + PROGRESS_EDIT_MS + 1_000));
    await m.tail(post, status); // nothing new read, but the pending edit goes out
    expect(log[1]).toContain("edit ⚙️ **OFF-BOOK** · working");
    expect(log[1]).toContain("3 steps");

    appendFileSync(session, jsonl(tools(3, ["bash", { i: "test" }]), final(4, "All done")));
    await m.tail(post, status);
    expect(log.slice(2)).toEqual([`edit ✅ **OFF-BOOK** · turn finished <t:${T0 / 1000 + 4}:R> · 4 steps in 0 min`, "post All done"]);
    // The progress survives a bot restart (persisted with the entry).
    expect(new Mirror(null, join(dir, "agents.json")).entries[0]?.progress).toMatchObject({ msgId: "M1", state: "done", count: 4 });

    // Next turn without tools: reply only, the old status message stays as it is.
    appendFileSync(session, jsonl(user(10, "thanks"), final(11, "You're welcome")));
    await m.tail(post, status);
    expect(log.slice(4)).toEqual(["post You're welcome"]);

    // Next turn with tools: the SAME card is edited (job-status-last; the keeper moves it to the bottom).
    appendFileSync(session, jsonl(user(20, "more"), tools(21, ["bash", { i: "again" }])));
    await m.tail(post, status);
    expect(log[5]).toStartWith("edit ⚙️ **OFF-BOOK** · working");
  });
});

test("progress shows the task, eval titles and the agent's narration (owner 2026-10-15)", async () => {
  const { sessionEvents, applyEvent, renderProgress } = await import("../../src/mirror/mirror.ts");
  const lines = [
    { type: "message", timestamp: "2026-10-15T23:00:00Z", message: { role: "user", content: "rules…\n--- owner message ---\nTranscribe the profile\n--- end owner message ---" } },
    { type: "message", timestamp: "2026-10-15T23:00:05Z", message: { role: "assistant", stopReason: "toolUse", content: [{ type: "text", text: "Now I'll list the posts." }, { type: "toolCall", name: "eval", arguments: { title: "Harvest shortcodes", code: "secret()" } }] } },
  ].map((l) => JSON.stringify(l)).join("\n") + "\n";
  let p: any;
  for (const ev of sessionEvents(Buffer.from(lines)).events) p = applyEvent(p, ev).p;
  const t = renderProgress("tab", p);
  expect(t).toContain("📝 **Task:** Transcribe the profile");
  expect(t).not.toContain("rules");
  expect(t).toContain("💬 Now I'll list the posts.");
  expect(t).toContain("eval · Harvest shortcodes");
  expect(t).not.toContain("secret()");
  expect(t).toContain("1 step ");
});

describe("git notes in the status (owner 2026-10-15)", () => {
  const call = (s: number, id: string, command: string) => ({
    type: "message",
    timestamp: at(s),
    message: { role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id, name: "bash", arguments: { command, i: "git" } }] },
  });
  const result = (s: number, id: string, text: string, isError = false) => ({
    type: "message",
    timestamp: at(s),
    message: { role: "toolResult", toolCallId: id, toolName: "bash", isError, content: [{ type: "text", text }] },
  });

  test("gitNotes: commit, push, PR; failures and no-ops give nothing", () => {
    expect(gitNotes("git commit -qm 'docs: add x'", "")).toEqual(["📝 Committed: docs: add x"]);
    expect(gitNotes("git commit -m x", "[main 1a2b3c4d] docs: add notes\n 1 file changed")).toEqual(["📝 Committed 1a2b3c4 on main: docs: add notes"]);
    expect(gitNotes("git commit -m x", "nothing to commit, working tree clean")).toEqual([]);
    expect(gitNotes("git push -u origin feat/a_b", "To github.com:Org/repo.git\n * [new branch]      feat/a_b -> feat/a_b")).toEqual(["⬆️ Pushed feat/a_b to Org/repo"]);
    expect(gitNotes("git push -q -u origin docs/x 2>&1 | tail -3", "")).toEqual(["⬆️ Pushed docs/x"]);
    expect(gitNotes("git push", "Everything up-to-date")).toEqual([]);
    expect(gitNotes("git push origin main", " ! [rejected]        main -> main (fetch first)\nerror: failed to push")).toEqual([]);
    expect(gitNotes("git stash push", "")).toEqual([]);
    expect(gitNotes("gh pr create --fill", "https://github.com/ExampleOrgAI/example-org-os/pull/2\n")).toEqual(["🔀 Opened PR ExampleOrgAI/example-org-os#2"]);
    expect(gitNotes("git log --oneline", "abc commit")).toEqual([]);
    expect(gitNotes("cat > /tmp/b.md <<'EOF'\nThen git push and git commit -m x\nEOF\ngh pr view 2", "")).toEqual([]);
    expect(gitNotes("echo run git push later", "")).toEqual([]);
  });

  test("call and result in separate chunks; error results ignored; notes survive the finished status", () => {
    const a = sessionEvents(Buffer.from(jsonl(user(0, "ship it"), call(1, "c1", "git push origin main"))));
    const b = sessionEvents(Buffer.from(jsonl(result(2, "c1", ""), call(3, "c2", "gh pr create"), result(4, "c2", "boom", true), final(5, "Done"))));
    const events = [...a.events, ...b.events];
    // Plan P5: every tool result is an event too (it closes the open call).
    expect(events.map((e) => e.kind)).toEqual(["turn", "step", "result", "git", "step", "result", "reply"]);
    let p: ReturnType<typeof applyEvent>["p"];
    for (const e of events) p = applyEvent(p, e).p;
    expect(p!.state).toBe("done");
    const text = renderProgress("tab", p!);
    expect(text.split("\n")[1]).toStartWith("⬆️ Pushed main · <t:");
  });
});

test("channel titles get a topic emoji (owner 2026-10-17)", async () => {
  const { channelTitle } = await import("../../src/mirror/mirror.ts");
  expect(channelTitle("rig-github-firstmate", "rig")).toBe("👷‍♂️-rig-github-firstmate");
  expect(channelTitle("rig-github-kb-skydweller", "rig")).toBe("📚-rig-github-kb-skydweller");
  expect(channelTitle("rig-github-vertex-research", "rig")).toBe("📊-rig-github-vertex-research");
  expect(channelTitle("mac-home-misc", "mac")).toBe("💻-mac-home-misc");
  expect(channelTitle("rig-github-fxplex-dev", "rig")).toBe("🛠️-rig-github-fxplex-dev"); // owner 2026-10-19
});

test("channels sort by emoji group, then name (owner 2026-10-17)", async () => {
  const { channelTitle, sortKey } = await import("../../src/mirror/mirror.ts");
  const names = ["rig-github-roboquant", "rig-github-firstmate", "rig-github-kb-skydweller", "rig-github-reel-ai-agents-vertex", "rig-github-zzz"];
  const sorted = names.map((n) => channelTitle(n, "rig")).sort((a, b) => sortKey(a).localeCompare(sortKey(b)));
  expect(sorted).toEqual(["👷‍♂️-rig-github-firstmate", "📱-rig-github-reel-ai-agents-vertex", "📚-rig-github-kb-skydweller", "📊-rig-github-roboquant", "🤖-rig-github-zzz"]);
});

// Owner 2026-11-14 (card fm-no-status-card): FIRSTMATE shows only the Master queue, never a pane status card.
test("no status card in FIRSTMATE; a job channel still gets one", async () => {
  const dir = mkdtempSync(join(tmpdir(), "progress-fm-"));
  const mk = (name: string, channelId: string) => {
    const session = join(dir, `${name}.jsonl`);
    writeFileSync(session, "");
    return { session, e: { machine: "rig", paneId: `wB:${name}`, tabId: `wB:t${name}`, workspace: "wB", tab: name, name, channelId, archived: false, sessionFile: session } as MirrorEntry };
  };
  const fm = mk("FIRSTMATE", "FM");
  const job = mk("job", "C9");
  const m = new Mirror(null, join(dir, "agents.json"));
  m.entries = [fm.e, job.e];
  m.firstmateId = "FM"; // fixed id: the test runs the same in CI (no config) and on the rig
  const sent: string[] = [];
  const post = async () => {};
  const status = async (c: string, _t: string, msgId?: string) => { sent.push(c); return msgId ?? `M-${c}`; };
  setSystemTime(new Date(T0));
  await m.tail(post, status);
  for (const x of [fm, job]) appendFileSync(x.session, jsonl(user(0, "go"), tools(1, ["bash", { i: "build" }])));
  await m.tail(post, status);
  expect(sent).toEqual(["C9"]);
});

test("rig turn-start shows working card promptly when task/model is known, and 2-chunk reply-only turn closes it cleanly", async () => {
  const dir = mkdtempSync(join(tmpdir(), "progress-prompt-"));
  const session = join(dir, "s.jsonl");
  writeFileSync(session, "");
  const m = new Mirror(null, join(dir, "agents.json"));
  const e: MirrorEntry = { machine: "rig", paneId: "wB:pPR", tabId: "wB:tPR", workspace: "wB", tab: "PROMPT", name: "prompt", channelId: "C_PR", archived: false, sessionFile: session };
  m.entries = [e];
  const log: string[] = [];
  const post = async (_c: string, text: string) => void log.push(`post ${text.split("\n")[1]}`);
  const status = async (_c: string, text: string, msgId?: string) => {
    log.push(`${msgId ? "edit" : "send"} ${text.split("\n")[0]}`);
    return msgId ?? "M_PR";
  };

  setSystemTime(new Date(T0));
  await m.tail(post, status);
  // Chunk 1: user turn starts (no tool calls yet) -> status card appears promptly!
  appendFileSync(session, jsonl({ type: "model_change", timestamp: at(0), model: "anthropic/claude-opus-5-5" }, user(0, "Check the logs")));
  await m.tail(post, status);
  expect(log.length).toBe(1);
  expect(log[0]).toStartWith("send ⚙️ **PROMPT** · working");

  // Chunk 2: reply arrives without any tool calls -> working card MUST transition to finished before reply posts!
  setSystemTime(new Date(T0 + 2_000));
  appendFileSync(session, jsonl(final(2, "Logs look clean.")));
  await m.tail(post, status);
  expect(log.slice(1)).toEqual([
    `edit ✅ **PROMPT** · turn finished <t:${T0 / 1000 + 2}:R> · 0 steps in 0 min`,
    "post Logs look clean.",
  ]);
});

test("B5: 2-chunk 0-tool rig turn still closes working card after StatusKeeper move or bot restart", async () => {
  const dir = mkdtempSync(join(tmpdir(), "progress-b5-"));
  const agents = join(dir, "agents.json");
  const session = join(dir, "s.jsonl");
  writeFileSync(session, "");
  const m1 = new Mirror(null, agents);
  m1.entries = [{ machine: "rig", paneId: "wB:pB5", tabId: "wB:tB5", workspace: "wB", tab: "B5", name: "b5", channelId: "C_B5", archived: false, sessionFile: session }];
  const log: string[] = [];
  const post = async (_c: string, text: string) => void log.push(`post ${text.split("\n")[1]}`);
  const status = async (_c: string, text: string, msgId?: string) => {
    log.push(`${msgId ? "edit" : "send"} ${text.split("\n")[0]}`);
    return msgId ?? "M_B5";
  };

  setSystemTime(new Date(T0));
  await m1.tail(post, status);
  appendFileSync(session, jsonl({ type: "model_change", timestamp: at(0), model: "anthropic/claude-opus-5-5" }, user(0, "Check")));
  await m1.tail(post, status);
  expect(log.length).toBe(1);
  expect(m1.entries[0]!.progress?.workingShown).toBe(true);

  // Simulate StatusKeeper move + full bot restart (wipes in-memory #lastRendered)
  m1.setStatusMsg("C_B5", "M_B5_MOVED");
  const m2 = new Mirror(null, agents);
  setSystemTime(new Date(T0 + 3_000));
  appendFileSync(session, jsonl(final(3, "Done without tools.")));
  await m2.tail(post, status);
  expect(log.slice(1)).toEqual([
    `edit ✅ **B5** · turn finished <t:${T0 / 1000 + 3}:R> · 0 steps in 0 min`,
    "post Done without tools.",
  ]);
  expect(m2.entries[0]!.progress?.workingShown).toBeUndefined();
});

test("ux-audit-d-20261214: renderProgress translates active wait tool using subagents or background task", () => {
  const base = {
    startTs: T0,
    lastTs: T0 + 10_000,
    count: 3,
    steps: [{ ts: T0 + 10_000, label: "wait" }],
    state: "working" as const,
    lastTool: { ts: T0 + 10_000, tool: "wait", intent: "Wait for resolve", done: false },
  };
  const bg = renderProgress("SWEEP", base);
  expect(bg).toContain("🛠️ **Last tool:** running background task · called <t:");
  expect(bg).not.toContain("`wait`");
  expect(bg).not.toContain("Wait for resolve");

  const withSub = renderProgress("SWEEP", {
    ...base,
    subagents: [
      { name: "reviewer", done: false, calls: 2, lastWrite: T0 + 9_000 },
      { name: "scout", done: true, calls: 4, lastWrite: T0 + 5_000 },
    ],
  });
  expect(withSub).toContain("🛠️ **Last tool:** running subagent **reviewer** · called <t:");

  const doneWait = renderProgress("SWEEP", {
    ...base,
    lastTool: { ts: T0 + 10_000, tool: "wait", intent: "", done: true },
  });
  expect(doneWait).toContain("🛠️ **Last tool:** background task · done · called <t:");
});
