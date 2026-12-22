import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BOT_DROPPED_NOTE, BOT_ENDED_NOTE, BOT_LABEL, classifyHerdrHealth, DELIVERED_NOTE, HELD_NOTE, herdrErrorText, INTERRUPT_COOLDOWN_MS, MAX_INTERRUPT_ATTEMPTS, PaneJobQueue, QUEUE_LABEL, QUEUED_NOTE, queuedPrompt, shouldAutoInterrupt, STEERING_NOTE, type QueuedItem } from "../../src/jobs/jobqueue.ts";
import { sh } from "../../src/mirror/mirror.ts";

const SESS = join(process.env.HOME ?? "/home/x", ".omp", "agent", "sessions", "a", "s.jsonl");
const PANE = "w1:p1";
const IDLE_TAIL = `${JSON.stringify({ type: "message", message: { role: "assistant", stopReason: "stop" } })}\n`;
const SCREEN = "\ue0b6 ~/x \ue0b0\n╰─\n";

function setup(o: { live?: boolean; status?: string; focused?: boolean; file?: string; paused?: boolean; screen?: string; tail?: string } = {}) {
  const file = o.file ?? join(mkdtempSync(join(tmpdir(), "jq-")), "q.json");
  const s = { live: o.live ?? true, status: o.status ?? "working", focused: o.focused ?? false, paused: o.paused ?? false, screen: o.screen ?? SCREEN, pausedAfter: Infinity, pausedCalls: 0, size: 100, prompts: [] as string[], runs: [] as QueuedItem[], undelivered: [] as QueuedItem[], edits: [] as string[], now: Date.now(), tail: o.tail ?? IDLE_TAIL, alerts: [] as string[], escCalls: [] as string[], scheduledTicks: [] as number[] };
  const herdr = async (a: string[]) => {
    if (a[0] === "agent" && a[1] === "get") return { code: 0, out: JSON.stringify({ result: { agent: { pane_id: PANE, agent: "omp", agent_status: s.status, agent_session: { kind: "path", value: SESS }, tab_id: "t" } } }) };
    if (a[0] === "pane" && a[1] === "list") return { code: 0, out: JSON.stringify({ result: { panes: [{ pane_id: PANE, agent: "omp", agent_session: { kind: "path", value: SESS }, focused: s.focused }] } }) };
    if (a[0] === "agent" && a[1] === "read") return { code: 0, out: s.screen };
    if (a[0] === "agent" && a[1] === "send-keys" && a[3] === "esc") {
      s.escCalls.push(a[2]!);
      return { code: 0, out: "" };
    }
    if (a[0] === "agent" && a[1] === "prompt") {
      s.prompts.push(a[3]!);
      s.size += 50;
      return { code: 0, out: "" };
    }
    return { code: 1, out: "" };
  };
  const logs: string[] = [];
  const q = new PaneJobQueue({
    file,
    herdr,
    readTail: () => s.tail,
    now: () => s.now,
    alert: async (x) => void s.alerts.push(x),
    scheduleTick: (ms) => { s.scheduledTicks.push(ms); },
    fileSize: () => s.size,
    jobLive: async () => s.live,
    editNote: async (_c, n, t) => void s.edits.push(`${n}:${t}`),
    latestAfter: async () => "https://discord.com/channels/g/c/reply",
    runNormally: async (it) => void s.runs.push(it),
    botUndelivered: async (it) => void s.undelivered.push(it),
    log: (...a) => void logs.push(a.map(String).join(" ")),
    // pausedAfter: the pause starts after that many calls (a pause that begins in the middle of a tick).
    paused: () => s.paused || ++s.pausedCalls > s.pausedAfter,
  });
  return { q, s, file, logs };
}
const item = (n: number) => ({ messageId: `m${n}`, channelId: "c", noteId: `n${n}`, url: `https://d/m${n}`, text: `hello ${n}` });

test("busy pane: messages wait, nothing is sent, and wait reason is logged once per change", async () => {
  const { q, s, logs } = setup();
  q.add(PANE, item(1));
  await q.tick();
  await q.tick();
  expect(s.prompts).toEqual([]);
  expect(s.runs).toEqual([]);
  expect(q.queues.get(PANE)!.items.length).toBe(1);
  expect(logs.filter((l) => l.includes("waiting (agent working)")).length).toBe(1);
});

test("stale Herdr working: delivers when OMP sessionIdle + idle status-bar glyph + empty editor all agree", async () => {
  const idleScreen = "\ue0b6 \u{f0d57} \ue0b1 Gemini 4 Neon \ue0b0──5%─\n╰─\n";
  const { q, s } = setup({ status: "working", focused: true, screen: idleScreen });
  q.add(PANE, item(1));
  await q.tick();
  expect(s.prompts.length).toBe(1);
  expect(s.prompts[0]).toContain("hello 1");
});

test("blocked pane: never bypasses Herdr blocked status even if status bar looks idle", async () => {
  const idleScreen = "\ue0b6 \u{f0d57} \ue0b1 Gemini 4 Neon \ue0b0──5%─\n╰─\n";
  const { q, s, logs } = setup({ status: "blocked", focused: true, screen: idleScreen });
  q.add(PANE, item(1));
  await q.tick();
  expect(s.prompts).toEqual([]);
  expect(logs.some((l) => l.includes("waiting (agent blocked)"))).toBe(true);
});

test("focused pane: owner reply delivers once idle with empty editor (even during pause) and links reply", async () => {
  const { q, s } = setup({ status: "idle", focused: true, paused: true });
  q.add(PANE, item(1));
  await q.tick();
  await q.tick();
  expect(s.prompts.length).toBe(1);
  expect(s.prompts[0]).toContain("hello 1");
  expect(s.edits.some((e) => e.startsWith("n1:") && e.includes(DELIVERED_NOTE))).toBe(true);
  expect(s.edits.some((e) => e.includes("reply"))).toBe(true);
});

test("focused pane: owner reply still waits when owner has typed text in editor", async () => {
  const { q, s } = setup({ status: "idle", focused: true, screen: "\ue0b6 ~/x \ue0b0\n╰─ draft text\n" });
  q.add(PANE, item(1));
  await q.tick();
  expect(s.prompts).toEqual([]);
});

test("focused pane: automated bot notice still waits while focused", async () => {
  const { q, s } = setup({ status: "idle", focused: true });
  q.add(PANE, { ...item(1), bot: true });
  await q.tick();
  expect(s.prompts).toEqual([]);
});

test("overlapping tick: item added mid-tick is delivered in a coalesced follow-up pass", async () => {
  const { q, s } = setup({ status: "idle", focused: true });
  q.add("w1:p2", item(1));
  const orig = (q as unknown as { d: { jobLive: (c: string) => Promise<boolean> } }).d.jobLive;
  let injected = false;
  (q as unknown as { d: { jobLive: (c: string) => Promise<boolean> } }).d.jobLive = async (c) => {
    if (!injected) {
      injected = true;
      q.add(PANE, item(2));
      void q.tick();
    }
    return orig(c);
  };
  await q.tick();
  expect(s.prompts.some((p) => p.includes("hello 2"))).toBe(true);
});

test("job ended: each message runs the normal way", async () => {
  const { q, s } = setup({ live: false });
  q.add(PANE, item(1));
  q.add(PANE, item(2));
  await q.tick();
  expect(s.runs.map((x) => x.messageId)).toEqual(["m1", "m2"]);
  expect(s.prompts).toEqual([]);
  expect(q.queues.size).toBe(0);
});

test("restart keeps the queue", () => {
  const { q, file } = setup();
  q.add(PANE, item(1));
  const again = setup({ file }).q;
  expect(again.queues.get(PANE)!.items.map((x) => x.messageId)).toEqual(["m1"]);
});

test("prompt keeps the order of several messages", () => {
  const p = queuedPrompt([item(1), item(2)].map((x) => ({ ...x, at: 0 })));
  expect(p.indexOf("hello 1")).toBeLessThan(p.indexOf("hello 2"));
  expect(p).toContain("Message 2 of 2");
});

test("idle pane: delivered once as one prompt, then linked to the reply", async () => {
  const { q, s } = setup({ status: "idle" });
  q.add(PANE, item(1));
  q.add(PANE, item(2));
  await q.tick();
  await q.tick();
  if (s.prompts.length === 0) throw new Error("not delivered: check SCREEN layout vs editorEmpty");
  expect(s.prompts.length).toBe(1);
  expect(s.edits.some((e) => e.startsWith("n1:") && e.includes(DELIVERED_NOTE))).toBe(true);
  expect(s.edits.some((e) => e.includes("reply"))).toBe(true);
});

test("job ended: a message queued during the fallback run is kept", async () => {
  const { q, s } = setup({ live: false });
  q.add(PANE, item(1));
  (q as unknown as { d: { runNormally: (it: QueuedItem) => Promise<void> } }).d.runNormally = async (it) => {
    s.runs.push(it);
    if (it.messageId === "m1") q.add(PANE, item(2));
  };
  await q.tick();
  expect(q.queues.get(PANE)?.items.map((x) => x.messageId)).toEqual(["m2"]);
});

// Card ux-ask-or-bounce: the bot's "use an ask block" notice rides the same queue, labelled as the bot's.
const notice = { messageId: "r1", channelId: "c", noteId: "b1", url: "https://d/r1", text: "use an ask block", bot: true, note: "↩️ Sent back to the job" };

test("bot notice: delivered with the bot label and its own note text", async () => {
  const { q, s } = setup({ status: "idle" });
  q.add(PANE, notice);
  await q.tick();
  expect(s.prompts).toHaveLength(1);
  expect(s.prompts[0]!.startsWith(BOT_LABEL)).toBe(true);
  expect(s.prompts[0]).toContain("--- Bot notice 1 of 1 (https://d/r1) ---\nuse an ask block");
  expect(s.edits).toEqual(["b1:↩️ Sent back to the job (waiting for its reply)"]);
  await q.tick();
  expect(s.edits.at(-1)).toBe("b1:↩️ Sent back to the job: [reply](https://discord.com/channels/g/c/reply)");
});

test("bot notice: dropped (never run as an owner turn) when the job ended", async () => {
  const { q, s } = setup({ live: false });
  q.add(PANE, { ...notice, question: "Which name?" });
  await q.tick();
  expect(s.runs).toEqual([]);
  expect(s.undelivered.map((x) => x.question)).toEqual(["Which name?"]); // main.ts posts the fallback menu
  expect(s.edits[0]).toBe(`b1:${BOT_ENDED_NOTE}`);
});

test("queuedPrompt: owner label when an owner message rides with a bot notice", () => {
  const p = queuedPrompt([{ ...notice, at: 1 }, { ...item(2), at: 2 }]);
  expect(p.startsWith(QUEUE_LABEL)).toBe(true);
  expect(p).toContain("--- Bot notice 1 of 2");
  expect(p).toContain("--- Message 2 of 2");
});

test("bot notice: an owner message for the pane drops it (stale), and dropBot drops it on a newer reply", async () => {
  const { q, s } = setup();
  q.add(PANE, notice);
  q.add(PANE, item(2));
  expect(q.queues.get(PANE)!.items.map((x) => x.messageId)).toEqual(["m2"]);
  await Promise.resolve();
  expect(s.edits).toEqual([`b1:${BOT_DROPPED_NOTE}`]);
  const b = setup();
  b.q.add(PANE, { ...notice, messageId: "r2" });
  expect(b.q.dropBot(PANE)).toBe(1);
  expect(b.q.dropBot(PANE)).toBe(0);
  expect(b.q.queues.get(PANE)!.items).toEqual([]);
});

test("bot notice: not queued behind an owner message that is already waiting", () => {
  const { q } = setup();
  expect(q.add(PANE, item(1))).toBe(true);
  expect(q.hasOwnerItem(PANE)).toBe(true);
  expect(q.add(PANE, notice)).toBe(false); // (c): main.ts posts the fallback menu instead
  expect(q.queues.get(PANE)!.items.map((x) => x.messageId)).toEqual(["m1"]);
});

test("job ended with a bot notice and an owner message: owner runs normally, the notice is dropped, no bot prompt", async () => {
  const { q, s } = setup({ live: false });
  q.add(PANE, { ...notice, question: "Which name?" });
  q.add(PANE, item(2));
  await q.tick();
  expect(s.runs.map((x) => x.messageId)).toEqual(["m2"]);
  expect(s.edits).toContain(`b1:${BOT_DROPPED_NOTE}`);
  expect(s.prompts.some((p) => p.startsWith(BOT_LABEL))).toBe(false);
});

// Card egm-visuals-gate: picture bounces are a separate item kind.
const pic = (n: number) => ({ ...item(n), noteId: `p${n}`, text: `picture ${n}`, bot: true, kind: "picture" as const });
const askB = (n: number) => ({ ...item(n), text: `ask ${n}`, bot: true });

test("picture bounce: an ask bounce for the same reply replaces it", () => {
  const { q, s } = setup();
  expect(q.add(PANE, pic(1))).toBe(true);
  expect(q.add(PANE, askB(1))).toBe(true);
  expect(q.queues.get(PANE)!.items.map((x) => x.text)).toEqual(["ask 1"]);
  expect(s.edits.some((e) => e.startsWith("p1:↩️ Picture request not sent"))).toBe(true);
});

test("picture bounce: skipped when an ask bounce for the same reply is queued", () => {
  const { q } = setup();
  expect(q.add(PANE, askB(1))).toBe(true);
  expect(q.add(PANE, pic(1))).toBe(false);
  expect(q.queues.get(PANE)!.items.map((x) => x.text)).toEqual(["ask 1"]);
});

test("picture bounce: a repeat for the same reply is not queued twice", () => {
  const { q } = setup();
  expect(q.add(PANE, pic(1))).toBe(true);
  expect(q.add(PANE, pic(1))).toBe(false);
});

test("picture bounce: the job ended first, so nothing goes to the owner", async () => {
  const { q, s } = setup({ live: false });
  q.add(PANE, pic(1));
  await q.tick();
  expect(s.undelivered).toEqual([]);
  expect(s.runs).toEqual([]);
  expect(s.edits).toContain(`p1:${BOT_ENDED_NOTE}`);
});

test("picture bounce: an ask item the job never got still gets its fallback", async () => {
  const { q, s } = setup({ live: false });
  q.add(PANE, askB(2));
  await q.tick();
  expect(s.undelivered.length).toBe(1);
});

test("picture bounce: delivered to an idle job as a bot notice", async () => {
  const { q, s } = setup({ status: "idle" });
  q.add(PANE, pic(1));
  await q.tick();
  expect(s.prompts.length).toBe(1);
  expect(s.prompts[0]).toContain(BOT_LABEL);
  expect(s.prompts[0]).toContain("picture 1");
});

import { isAfter } from "../../src/jobs/jobqueue.ts";
test("isAfter compares Discord snowflakes numerically (card link-audit-followups)", () => {
  expect(isAfter("1450000000826277888", "1450000000822083584")).toBe(true);
  expect(isAfter("999", "1000")).toBe(false);
  expect(isAfter("x", "1")).toBe(false);
});

// Card pane-queue-respects-pause (owner pick 2026-11-15): hold items older than the pause; deliver live owner messages.
test("pause: an idle pane does not get messages queued before the pause; the note says held; resume delivers", async () => {
  const { q, s } = setup({ status: "idle" });
  q.add(PANE, item(1));
  s.paused = true;
  await q.tick();
  await q.tick();
  expect(s.prompts).toEqual([]);
  expect(s.edits.filter((e) => e === `n1:${HELD_NOTE}`).length).toBe(1);
  expect(q.queues.get(PANE)!.items[0]!.held).toBe(true);
  s.paused = false;
  await q.tick();
  expect(s.prompts.length).toBe(1);
  expect(s.prompts[0]).toContain("hello 1");
  expect(s.edits).toContain(`n1:${QUEUED_NOTE}`);
});

test("pause: an owner message sent during the pause goes to the idle pane; the older one stays held", async () => {
  const { q, s } = setup({ status: "idle" });
  q.add(PANE, item(1));
  s.paused = true;
  q.add(PANE, item(2));
  await q.tick();
  expect(s.prompts.length).toBe(1);
  expect(s.prompts[0]).toContain("hello 2");
  expect(s.prompts[0]).not.toContain("hello 1");
  expect(q.queues.get(PANE)!.items.map((x) => x.messageId)).toEqual(["m1"]);
});

test("pause: a bot notice is held (it would start the job), even when queued during the pause", async () => {
  const { q, s } = setup({ status: "idle", paused: true });
  q.add(PANE, { ...item(1), bot: true });
  await q.tick();
  expect(s.prompts).toEqual([]);
  expect(s.edits).toEqual([]);
  expect(q.queues.get(PANE)!.items.length).toBe(1);
});

test("pause: job ended: an old owner message waits for resume, a live one runs", async () => {
  const { q, s } = setup({ live: false });
  q.add(PANE, item(1));
  s.paused = true;
  q.add(PANE, item(2));
  await q.tick();
  expect(s.runs.map((x) => x.messageId)).toEqual(["m2"]);
  expect(q.queues.get(PANE)!.items.map((x) => x.messageId)).toEqual(["m1"]);
  s.paused = false;
  await q.tick();
  expect(s.runs.map((x) => x.messageId)).toEqual(["m2", "m1"]);
  expect(q.queues.size).toBe(0);
});

test("pause: the live flag survives a bot restart", async () => {
  const { q, s, file } = setup({ paused: true });
  q.add(PANE, item(1));
  const r = setup({ file, status: "idle", paused: true });
  await r.q.tick();
  expect(r.s.prompts.length).toBe(1);
  expect(s.prompts).toEqual([]);
});

test("pause: job ended: a bot notice still gets its fallback menu (no job start)", async () => {
  const { q, s } = setup({ live: false, paused: true });
  q.add(PANE, { ...item(1), bot: true, question: "Which?" });
  await q.tick();
  expect(s.undelivered.map((x) => x.messageId)).toEqual(["m1"]);
  expect(s.runs).toEqual([]);
  expect(q.queues.size).toBe(0);
});

test("pause: a message sent during an earlier pause is not live in a later pause", async () => {
  const { q, s } = setup({ paused: true });
  q.add(PANE, item(1));
  s.paused = false;
  await q.tick(); // busy pane: still waiting; the earlier pause ended
  s.paused = true;
  s.status = "idle";
  await q.tick();
  expect(s.prompts).toEqual([]);
  expect(s.edits).toContain(`n1:${HELD_NOTE}`);
});

test("pause: a bot notice is not queued behind a held owner message", async () => {
  const { q, s } = setup({ status: "idle" });
  q.add(PANE, item(1));
  s.paused = true;
  await q.tick();
  expect(q.add(PANE, { ...item(2), bot: true })).toBe(false);
});

test("pause: a pause that starts during the idle checks stops the delivery", async () => {
  const { q, s } = setup({ status: "idle" });
  q.add(PANE, item(1)); // call 1
  s.pausedAfter = 2; // tick start = call 2 (not paused), re-check before the prompt = call 3 (paused)
  await q.tick();
  expect(s.prompts).toEqual([]);
  expect(q.queues.get(PANE)!.items.length).toBe(1);
});

test("pause: job ended: a pause that starts during the runs keeps the rest queued in order", async () => {
  const { q, s } = setup({ live: false });
  q.add(PANE, item(1));
  q.add(PANE, item(2));
  q.add(PANE, item(3)); // calls 1-3
  s.pausedAfter = 5; // tick start = 4, m1 check = 5 (runs), m2 check = 6 (paused)
  await q.tick();
  expect(s.runs.map((x) => x.messageId)).toEqual(["m1"]);
  expect(q.queues.get(PANE)!.items.map((x) => x.messageId)).toEqual(["m2", "m3"]);
});

test("herdrErrorText prefers stderr and combines non-duplicate stdout", () => {
  expect(herdrErrorText({ out: "", err: ' {"error":{"code":"agent_blocked"}} ' })).toBe('{"error":{"code":"agent_blocked"}}');
  expect(herdrErrorText({ out: "stdout detail", err: "stderr detail" })).toBe("stderr detail | stdout: stdout detail");
  expect(herdrErrorText({ out: "only out", err: "" })).toBe("only out");
  expect(herdrErrorText({ out: "", err: "" })).toBe("");
});

test("classifyHerdrHealth detects gone panes from stderr when stdout is empty", () => {
  expect(
    classifyHerdrHealth({
      code: 1,
      out: "",
      err: '{"error":{"code":"agent_not_found","message":"agent target wD:p12 not found"},"id":"cli:agent:prompt"}',
    }),
  ).toBe("gone");
  expect(
    classifyHerdrHealth({
      code: 1,
      out: "",
      err: '{"error":{"code":"agent_not_found"}}',
    }),
  ).toBe("gone");
  expect(
    classifyHerdrHealth({
      code: 1,
      out: "",
      err: '{"error":{"code":"agent_blocked","message":"agent is blocked"}}',
    }),
  ).toBe("unknown");
});

test("sh() captures stderr alongside stdout on non-zero exit", async () => {
  const r = await sh(null, 'printf "out-msg"; printf "err-msg" >&2; exit 1', 5_000);
  expect(r.code).toBe(1);
  expect(r.out.toString("utf8")).toBe("out-msg");
  expect(r.err.toString("utf8")).toBe("err-msg");
});

test("PaneJobQueue logs herdr agent prompt stderr, backs off repeated exit-1 failures, and re-logs on changed stderr", async () => {
  const dir = mkdtempSync(join(tmpdir(), "jq-stderr-"));
  let now = 1_000_000;
  let promptCalls = 0;
  let promptErr = '{"error":{"code":"agent_blocked","message":"agent is blocked"}}';
  const logs: string[] = [];

  const q = new PaneJobQueue({
    file: join(dir, "q.json"),
    now: () => now,
    log: (...a) => logs.push(a.map(String).join(" ")),
    herdr: async (args) => {
      if (args[0] === "agent" && args[1] === "get") {
        return { code: 0, out: JSON.stringify({ result: { agent: { pane_id: PANE, agent: "omp", agent_status: "idle", agent_session: { kind: "path", value: SESS }, tab_id: "t" } } }) };
      }
      if (args[0] === "pane" && args[1] === "list") {
        return { code: 0, out: JSON.stringify({ result: { panes: [{ pane_id: PANE, agent: "omp", agent_session: { kind: "path", value: SESS }, focused: false }] } }) };
      }
      if (args[0] === "agent" && args[1] === "read") {
        return { code: 0, out: SCREEN };
      }
      if (args[0] === "agent" && args[1] === "prompt") {
        promptCalls++;
        return { code: 1, out: "", err: promptErr };
      }
      return { code: 0, out: "" };
    },
    readTail: () => IDLE_TAIL,
    fileSize: () => 100,
    jobLive: async () => true,
    editNote: async () => {},
    latestAfter: async () => null,
    runNormally: async () => {},
  });

  q.add(PANE, item(1));
  await q.tick();
  expect(promptCalls).toBe(1);
  expect(logs.some((l) => l.includes("agent_blocked") && l.includes("retry in 30s"))).toBe(true);

  // Within 30s backoff window: must not call herdr agent prompt again or spam logs.
  now += 15_000;
  await q.tick();
  expect(promptCalls).toBe(1);

  // After 30s backoff window with same stderr: retries once, backs off to 60s, no duplicate log.
  const logCountBefore = logs.length;
  now += 20_000;
  await q.tick();
  expect(promptCalls).toBe(2);
  expect(logs.length).toBe(logCountBefore);

  // After 60s backoff window with a DIFFERENT non-gone stderr: retries and logs the new stderr.
  promptErr = '{"error":{"code":"agent_not_ready","message":"agent not ready"}}';
  now += 65_000;
  await q.tick();
  expect(promptCalls).toBe(3);
  expect(logs.some((l) => l.includes("agent_not_ready") && l.includes("retry in 120s"))).toBe(true);

  // After 120s backoff window with agent_not_found stderr: logs once and continues backoff (no 15s spam loop).
  promptErr = '{"error":{"code":"agent_not_found","message":"agent target wD:p12 not found"}}';
  now += 125_000;
  await q.tick();
  expect(promptCalls).toBe(4);
  expect(logs.some((l) => l.includes("agent_not_found") && l.includes("retry in 240s"))).toBe(true);
  const logsAfterGone = logs.length;
  now += 15_000;
  await q.tick();
  expect(promptCalls).toBe(4);
  expect(logs.length).toBe(logsAfterGone);
});

// Card zero-idle-pickup: herdr says idle, the session tail still reads "turn in progress".
const BUSY_TAIL = `${JSON.stringify({ type: "message", message: { role: "user" } })}\n`;
test("stuck turn: owner item waits 5 min, then goes to a herdr-idle pane (safety net) and is logged", async () => {
  const { q, s, logs } = setup({ status: "idle", tail: BUSY_TAIL });
  q.add(PANE, item(1));
  await q.tick();
  expect(s.prompts).toEqual([]);
  s.now += 4 * 60_000;
  await q.tick();
  expect(s.prompts).toEqual([]);
  s.now += 61_000;
  await q.tick();
  expect(s.prompts.length).toBe(1);
  expect(logs.some((l) => l.includes("safety net"))).toBe(true);
  expect(s.alerts).toEqual([]);
});

test("stuck turn: bot notices and herdr-working panes never use the safety net", async () => {
  const bot = setup({ status: "idle", tail: BUSY_TAIL });
  bot.q.add(PANE, { ...item(1), bot: true });
  bot.s.now += 10 * 60_000;
  await bot.q.tick();
  expect(bot.s.prompts).toEqual([]);
  const busy = setup({ status: "working", tail: BUSY_TAIL });
  busy.q.add(PANE, item(1));
  busy.s.now += 10 * 60_000;
  await busy.q.tick();
  expect(busy.s.prompts).toEqual([]);
});

test("stuck turn: still not deliverable after 6 min alerts once", async () => {
  const { q, s } = setup({ status: "idle", tail: BUSY_TAIL, screen: "\ue0b6 ~/x \ue0b0\n╰─ draft text\n" });
  q.add(PANE, item(1));
  await q.tick();
  s.now += 7 * 60_000;
  await q.tick();
  await q.tick();
  expect(s.prompts).toEqual([]);
  expect(s.alerts.length).toBe(1);
  expect(s.alerts[0]).toContain(PANE);
});

test("stuck turn: the 5 min count starts when herdr first says idle, not when the item was queued", async () => {
  const { q, s } = setup({ status: "working", tail: BUSY_TAIL });
  q.add(PANE, item(1));
  s.now += 20 * 60_000;
  await q.tick();
  s.status = "idle"; // a short idle report inside a long turn
  await q.tick();
  expect(s.prompts).toEqual([]);
  s.status = "working";
  s.now += 4 * 60_000;
  await q.tick();
  s.status = "idle";
  s.now += 2 * 60_000;
  await q.tick();
  expect(s.prompts).toEqual([]); // the clock restarted after "working"
  s.now += 5 * 60_000;
  await q.tick();
  expect(s.prompts.length).toBe(1);
});

test("stuck turn: a session file that keeps growing restarts the 5 min count (no forced delivery mid-turn)", async () => {
  const { q, s } = setup({ status: "idle", tail: BUSY_TAIL });
  q.add(PANE, item(1));
  await q.tick();
  for (let i = 0; i < 4; i++) {
    s.now += 3 * 60_000;
    s.size += 10; // the turn still writes
    await q.tick();
  }
  expect(s.prompts).toEqual([]);
  s.now += 5 * 60_000;
  await q.tick();
  expect(s.prompts.length).toBe(1);
});

test("shouldAutoInterrupt only interrupts active working states", () => {
  expect(shouldAutoInterrupt({ ok: false, reason: "agent working" })).toBe(true);
  expect(shouldAutoInterrupt({ ok: false, reason: "turn in progress" })).toBe(true);
  expect(shouldAutoInterrupt({ ok: false, reason: "session is being written" })).toBe(true);
  expect(shouldAutoInterrupt({ ok: true })).toBe(false);
  expect(shouldAutoInterrupt({ ok: false, reason: "agent working", transient: true })).toBe(false);
  expect(shouldAutoInterrupt({ ok: false, reason: "agent blocked" })).toBe(false);
  expect(shouldAutoInterrupt({ ok: false, reason: "editor not empty" })).toBe(false);
  expect(shouldAutoInterrupt({ ok: false, reason: "the pane is focused (the owner may type there)" })).toBe(false);
  expect(STEERING_NOTE).toContain("Steering");
});

test("auto-steer: owner follow-up on working pane sends Esc, schedules tick, and delivers on idle", async () => {
  const { q, s } = setup({ status: "working", tail: BUSY_TAIL });
  q.add(PANE, { ...item(1), text: "change direction now" });
  await q.tick();
  expect(s.escCalls).toEqual([PANE]);
  expect(s.scheduledTicks).toEqual([1500]);
  expect(s.prompts).toEqual([]);

  // Pane becomes idle after Esc aborts the current turn
  s.status = "idle";
  s.tail = IDLE_TAIL;
  await q.tick();
  expect(s.prompts.length).toBe(1);
  expect(s.prompts[0]).toContain("change direction now");
});

test("auto-steer: bot notice on working pane does not send Esc", async () => {
  const { q, s } = setup({ status: "working", tail: BUSY_TAIL });
  q.add(PANE, { ...item(1), text: "bot reminder", bot: true });
  await q.tick();
  expect(s.escCalls).toEqual([]);
  expect(s.scheduledTicks).toEqual([]);
  expect(s.prompts).toEqual([]);
});

test("auto-steer: respects Esc cooldown and max attempts cap", async () => {
  const { q, s } = setup({ status: "working", tail: BUSY_TAIL });
  q.add(PANE, { ...item(1), text: "steer" });
  await q.tick();
  expect(s.escCalls.length).toBe(1);

  // Within cooldown: no second Esc
  s.now += INTERRUPT_COOLDOWN_MS - 1;
  await q.tick();
  expect(s.escCalls.length).toBe(1);

  // Past cooldown up to MAX_INTERRUPT_ATTEMPTS
  for (let i = 1; i < MAX_INTERRUPT_ATTEMPTS; i++) {
    s.now += INTERRUPT_COOLDOWN_MS;
    await q.tick();
    expect(s.escCalls.length).toBe(i + 1);
  }

  // Beyond cap: no more Esc
  s.now += INTERRUPT_COOLDOWN_MS;
  await q.tick();
  expect(s.escCalls.length).toBe(MAX_INTERRUPT_ATTEMPTS);
});

test("auto-steer: concurrent owner follow-up supersedes verified delivery and sends Esc", async () => {
  const { q, s } = setup({ status: "idle", tail: IDLE_TAIL });
  q.add(PANE, { ...item(1), text: "first follow-up" });
  await q.tick();
  expect(s.prompts.length).toBe(1);

  // Simulate pane actively working on first follow-up (session grew -> verified)
  s.size += 20;
  s.status = "working";
  s.tail = BUSY_TAIL;

  // Owner sends second follow-up while first is still running
  q.add(PANE, { ...item(2), text: "actually do X instead" });
  await q.tick();
  expect(s.escCalls).toEqual([PANE]);
  expect(s.prompts.length).toBe(1);

  // Pane becomes idle -> second follow-up delivers immediately
  s.status = "idle";
  s.tail = IDLE_TAIL;
  await q.tick();
  expect(s.prompts.length).toBe(2);
  expect(s.prompts[1]).toContain("actually do X instead");
});

test("auto-steer: does not send Esc when editor box is not empty", async () => {
  const { q, s } = setup({ status: "idle", tail: IDLE_TAIL, screen: " ~/x \n╰─ user typing\n" });
  q.add(PANE, { ...item(1), text: "steer" });
  await q.tick();
  expect(s.escCalls).toEqual([]);
  expect(s.prompts).toEqual([]);
});

test("auto-steer: does not send Esc on working pane when editor box is not empty", async () => {
  const { q, s } = setup({ status: "working", tail: BUSY_TAIL, screen: " ~/x \n╰─ user typing\n" });
  q.add(PANE, { ...item(1), text: "steer" });
  await q.tick();
  expect(s.escCalls).toEqual([]);
  expect(s.prompts).toEqual([]);
});

test("auto-steer: does not send Esc on already-idle stuck pane", async () => {
  expect(shouldAutoInterrupt({ ok: false, reason: "turn in progress", stuck: true })).toBe(false);
  const { q, s } = setup({ status: "idle", tail: BUSY_TAIL });
  q.add(PANE, { ...item(1), text: "steer" });
  await q.tick();
  expect(s.escCalls).toEqual([]);
});

test("auto-steer: new owner add() resets attempt cap while preserving cooldown", async () => {
  const { q, s } = setup({ status: "working", tail: BUSY_TAIL });
  q.add(PANE, { ...item(1), text: "steer 1" });
  for (let i = 0; i < MAX_INTERRUPT_ATTEMPTS; i++) {
    if (i > 0) s.now += INTERRUPT_COOLDOWN_MS;
    await q.tick();
  }
  expect(s.escCalls.length).toBe(MAX_INTERRUPT_ATTEMPTS);

  // New owner message resets attempts, still respects cooldown
  q.add(PANE, { ...item(2), text: "steer 2" });
  await q.tick();
  expect(s.escCalls.length).toBe(MAX_INTERRUPT_ATTEMPTS);

  s.now += INTERRUPT_COOLDOWN_MS;
  await q.tick();
  expect(s.escCalls.length).toBe(MAX_INTERRUPT_ATTEMPTS + 1);
});

test("card channel-prompt-pickup-after-pane-end: delivers immediately when session ends with session_activation and screen shows ADHD ON footer", async () => {
  const tailWithActivation = `${IDLE_TAIL}${JSON.stringify({ type: "custom", customType: "session_activation" })}\n`;
  const screenWithAdhd = "\ue0b6 \u{f0d57} \ue0b1 Gemini 4 Neon \ue0b0──33%──1M─\n╰─\n● ADHD ON\n";
  const { q, s } = setup({ status: "idle", tail: tailWithActivation, screen: screenWithAdhd });
  q.add(PANE, { ...item(1), text: "publish it to a public URL" });
  q.add(PANE, { ...item(2), text: "Also, are there any blockers here?" });
  await q.tick();
  expect(s.prompts.length).toBe(1);
  expect(s.prompts[0]).toContain("publish it to a public URL");
  expect(s.prompts[0]).toContain("Also, are there any blockers here?");
});

test("card channel-prompt-pickup-after-pane-end: two back-to-back owner prompts during steering fall back to runNormally in order when pane ends", async () => {
  const { q, s } = setup({ status: "working", tail: BUSY_TAIL });
  q.add(PANE, { ...item(1), text: "first prompt" });
  q.add(PANE, { ...item(2), text: "second prompt" });
  await q.tick();
  expect(s.escCalls.length).toBe(1);
  expect(s.runs).toEqual([]);

  // Pane ends before delivery
  s.live = false;
  await q.tick();
  expect(s.runs.map((x) => x.text)).toEqual(["first prompt", "second prompt"]);
});
