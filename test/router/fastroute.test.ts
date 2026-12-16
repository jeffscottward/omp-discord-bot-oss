import { describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  decideRoute,
  ESCALATE,
  fallbackDecision,
  LightLog,
  lightArgs,
  isLightMessageText,
  LIGHT_CHAT_TAG,
  lightCommand,
  lightFinal,
  lightModelLabel,
  lightPrompt,
  nowLine,
  maybeEscalation,
  parseRoute,
  REF_RE,
  routerBody,
  routerSkipReason,
  runLight,
  Settle,
  StreamEditor,
  botAsked,
  cachedKey,
  FAST_ROUTER_DEFAULTS,
  fastSettingsFrom,
  KeyGate,
  visibleText,
  CALL_SYSTEM,
  DEFAULT_ACK,
  SentenceChunker,
  type EligibilityInput,
} from "../../src/router/fastroute.ts";
import { ompArgs } from "../../src/jobs/omp.ts";

const answers = (tier: string, tc: number, input = "complete", ic = 0.9) => ({ answers: { tier: { choice: tier, confidence: tc }, input: { choice: input, confidence: ic } } });
const jsonRes = (j: unknown, status = 200) => new Response(JSON.stringify(j), { status, headers: { "content-type": "application/json" } });
const key = async () => "k";

describe("router answer parsing", () => {
  test("a confident light pick is the light tier: haiku, no tools, streamed", () => {
    const d = parseRoute(answers("light", 0.9), 0.7, 800)!;
    expect(d).toMatchObject({ tier: "light", model: "haiku", reasoning: "none", tools: false, delivery: "stream", wait_for_complete_input: false, by: "jev", ms: 800 });
  });
  test("a light pick below the bar runs today's path (medium)", () => {
    expect(parseRoute(answers("light", 0.5), 0.7, 1)).toMatchObject({ tier: "medium", tools: true, delivery: "final_only" });
  });
  test("heavy keeps tools and one final answer", () => {
    expect(parseRoute(answers("heavy", 0.9), 0.7, 1)).toMatchObject({ tier: "heavy", tools: true, delivery: "final_only", wait_for_complete_input: false });
  });
  test("only a confident 'incomplete' waits for more input", () => {
    expect(parseRoute(answers("heavy", 0.9, "incomplete", 0.9), 0.7, 1)!.wait_for_complete_input).toBe(true);
    expect(parseRoute(answers("heavy", 0.9, "incomplete", 0.4), 0.7, 1)!.wait_for_complete_input).toBe(false);
  });
  test("a missing or unknown tier is no decision", () => {
    expect(parseRoute({ answers: {} }, 0.7, 1)).toBeNull();
    expect(parseRoute(answers("huge", 0.9), 0.7, 1)).toBeNull();
    expect(parseRoute(null, 0.7, 1)).toBeNull();
  });
  test("probabilities stand in for a missing confidence", () => {
    expect(parseRoute({ answers: { tier: { choice: "light", probabilities: { light: 0.8 } } } }, 0.7, 1)!.tier).toBe("light");
  });
});

describe("router request", () => {
  test("only the redacted message text leaves, cut to 1500 characters", () => {
    const secret = "sk-ant-api03-" + "a".repeat(40);
    const body = routerBody(`hello ${secret} ${"x".repeat(3000)}`) as { state: Record<string, string>; questions: Record<string, unknown> };
    expect(Object.keys(body.state).sort()).toEqual(["message", "task"]);
    expect(body.state.message!.length).toBeLessThanOrEqual(1500);
    expect(body.state.message).not.toContain(secret);
    expect(Object.keys(body.questions).sort()).toEqual(["input", "tier"]);
  });
});

describe("router fallback (today's path)", () => {
  test("a good answer routes", async () => {
    const d = await decideRoute("thanks!", { fetchFn: (async () => jsonRes(answers("light", 0.9))) as unknown as typeof fetch, keyFn: key });
    expect(d.tier).toBe("light");
    expect(d.by).toBe("jev");
  });
  test("an HTTP error = heavy fallback", async () => {
    const d = await decideRoute("thanks!", { fetchFn: (async () => jsonRes({}, 500)) as unknown as typeof fetch, keyFn: key });
    expect(d).toMatchObject({ tier: "heavy", by: "fallback", tools: true });
    expect(d.detail).toContain("500");
  });
  test("a network error = heavy fallback", async () => {
    const d = await decideRoute("thanks!", { fetchFn: (async () => { throw new Error("boom"); }) as unknown as typeof fetch, keyFn: key });
    expect(d).toMatchObject({ tier: "heavy", by: "fallback" });
  });
  test("a slow router = heavy fallback at the deadline", async () => {
    const slow = (async () => { await Bun.sleep(2_000); return jsonRes(answers("light", 0.9)); }) as unknown as typeof fetch;
    const t0 = Date.now();
    const d = await decideRoute("thanks!", { fetchFn: slow, keyFn: key, timeoutMs: 100 });
    expect(Date.now() - t0).toBeLessThan(1_000);
    expect(d).toMatchObject({ tier: "heavy", by: "fallback" });
    expect(d.detail).toContain("slower than 100");
  });
  test("a missing key still asks (the Claude-first judge needs none)", async () => {
    let auth: string | null = "unset";
    const f = (async (_u: string, init: RequestInit) => { auth = new Headers(init.headers).get("authorization"); return jsonRes(answers("light", 0.9)); }) as unknown as typeof fetch;
    const d = await decideRoute("hi", { fetchFn: f, keyFn: async () => { throw new Error("no key"); } });
    expect(d.tier).toBe("light");
    expect(auth).toBeNull();
  });
  test("fallbackDecision is today's path", () => {
    expect(fallbackDecision(5, "x")).toMatchObject({ tier: "heavy", model: "opus", tools: true, delivery: "final_only", wait_for_complete_input: false });
  });
});

describe("router eligibility", () => {
  const base: EligibilityInput = { text: "thanks!", attachments: 0, chosenModel: false, pinned: false, refs: false, automatic: false };
  test("a short plain owner message may ask the router", () => expect(routerSkipReason(base)).toBeNull());
  test.each([
    [{ text: "  " }, "no text"],
    [{ automatic: true }, "automatic"],
    [{ attachments: 1 }, "attachments"],
    [{ chosenModel: true }, "chosen"],
    [{ pinned: true }, "/mode"],
    [{ refs: true }, "reply"],
    [{ text: "x".repeat(601) }, "long"],
    [{ text: "look ```ts\nx\n```" }, "code"],
    [{ text: "yes do it" }, "go-ahead"],
    [{ text: "ok go" }, "go-ahead"],
    [{ text: "Ship it 🚀" }, "go-ahead"],
    [{ text: "no, not that one" }, "go-ahead"],
    [{ text: "continue" }, "go-ahead"],
    [{ text: "👍" }, "go-ahead"],
    [{ text: "🚀🚀" }, "go-ahead"],
    [{ text: "2" }, "go-ahead"],
    [{ text: "option b" }, "go-ahead"],
    [{ text: "both" }, "go-ahead"],
    [{ text: "the first one" }, "go-ahead"],
  ] as [Partial<EligibilityInput>, string][])("%o skips the router (%s)", (over, why) => {
    expect(routerSkipReason({ ...base, ...over })).toContain(why);
  });
  test("an acknowledgement with thanks is casual, not a go-ahead", () => {
    for (const text of ["ok thanks", "sure, thanks!", "right, makes sense", "ok cool 👍", "yep, got it"]) expect(routerSkipReason({ ...base, text })).toBeNull();
    expect(routerSkipReason({ ...base, text: "ok thanks, merge it" })).toContain("go-ahead");
  });
  test("casual words that only start like a go-ahead stay eligible", () => {
    for (const text of ["thanks, that's great", "good morning!", "what's the capital of Portugal?", "nobody asked lol", "okra is tasty", "a joke please", "both cats are asleep 😴 lol", "thanks 🙏"]) expect(routerSkipReason({ ...base, text })).toBeNull();
  });
  test("message links and card tokens count as references", () => {
    expect(REF_RE.test("see https://discord.com/channels/1/2/3")).toBe(true);
    expect(REF_RE.test("⚓ item: jev-fast-router")).toBe(true);
    expect(REF_RE.test("thanks!")).toBe(false);
  });
});

describe("light omp run", () => {
  test("arguments: print mode, JSON events, no tools, no session, never --continue", () => {
    const a = lightArgs({ model: "anthropic/claude-haiku-4-5", prompt: "hi", overlay: "/o.yml" });
    for (const f of ["-p", "--no-tools", "--no-session", "--no-extensions", "--no-skills", "--no-context-files"]) expect(a).toContain(f);
    expect(a.slice(a.indexOf("--mode"), a.indexOf("--mode") + 2)).toEqual(["--mode", "json"]);
    expect(a.slice(a.indexOf("--thinking"), a.indexOf("--thinking") + 2)).toEqual(["--thinking", "off"]);
    expect(a).not.toContain("--continue");
    expect(a).not.toContain("--session-dir");
    expect(a.at(-1)).toBe("hi");
  });
  test("bwrap hides only mcp.json; the real agent dir (login) stays in place", () => {
    const c = lightCommand({ ompBin: "/bin/omp", args: ["-p"], emptyMcp: "/s/empty.json", home: "/h", exists: () => true });
    expect(c.slice(0, 7)).toEqual(["bwrap", "--dev-bind", "/", "/", "--ro-bind", "/s/empty.json", "/h/.omp/agent/mcp.json"]);
    expect(c.slice(-2)).toEqual(["/bin/omp", "-p"]);
    expect(c.join(" ")).not.toContain("agent.db");
  });
  test("no mcp.json = no bind (a bind onto a missing path would create the file on the host)", () => {
    const c = lightCommand({ ompBin: "/bin/omp", args: ["-p"], emptyMcp: "/s/empty.json", home: "/h", exists: () => false });
    expect(c).not.toContain("--ro-bind");
  });
  test("prompt: recent context oldest first, capped, then the new message", () => {
    const p = lightPrompt("and you?", [{ who: "Jeff", text: "hi" }, { who: "OMP", text: "hello" }, { who: "Jeff", text: "" }]);
    expect(p).toBe("Recent messages in this Discord channel (context only, oldest first):\n[Jeff] hi\n[OMP] hello\n\nJeff's new message:\nand you?");
    const big = lightPrompt("x", Array.from({ length: 40 }, (_, i) => ({ who: "Jeff", text: `${i} ${"y".repeat(800)}` })));
    expect(big.length).toBeLessThan(5_300);
    expect(big).toContain("[Jeff] 39 "); // the newest lines are kept
    expect(lightPrompt("hi", [])).toBe("Jeff's new message:\nhi");
    // Owner live test 2026-11-11: the light run knows the date and time (no tool needed for "what's today's date?").
    const at = new Date("2026-11-11T19:33:00Z");
    expect(nowLine(at, "America/New_York")).toBe("Wednesday, November 11, 2026 at 2:33 PM EST");
    expect(lightPrompt("what's the date?", [], 500, 5000, at).startsWith("Now: ")).toBe(true);
  });

  const dir = mkdtempSync(join(tmpdir(), "fastroute-"));
  const fake = (lines: unknown[], exit = 0) => {
    const f = join(dir, `${Math.random()}.jsonl`);
    writeFileSync(f, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
    return () => spawn("sh", ["-c", `cat '${f}'; exit ${exit}`], { stdio: ["ignore", "pipe", "pipe"], detached: true });
  };
  const delta = (d: string) => ({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: d } });
  const end = (text: string, extra: Record<string, unknown> = {}) => ({ type: "message_end", message: { role: "assistant", provider: "anthropic", model: "claude-haiku-4-5", content: [{ type: "text", text }], ...extra } });

  test("streams each delta and returns the final text", async () => {
    const seen: string[] = [];
    const r = await runLight({ cmd: [], cwd: dir, spawnFn: fake([{ type: "session" }, delta("Hel"), delta("lo!"), end("Hello!")]), onText: (t) => seen.push(t) });
    expect(seen).toEqual(["Hel", "Hello!"]);
    expect(r).toMatchObject({ ok: true, text: "Hello!", escalate: false, model: "anthropic/claude-haiku-4-5" });
    expect(r.firstTextMs).toBeGreaterThanOrEqual(0);
  });
  test("the escalation marker never reaches Discord and hands the turn back", async () => {
    const seen: string[] = [];
    const r = await runLight({ cmd: [], cwd: dir, spawnFn: fake([delta("<<HE"), delta("AVY>>"), end(ESCALATE)]), onText: (t) => seen.push(t) });
    expect(seen).toEqual([]);
    expect(r).toMatchObject({ ok: true, escalate: true, text: "" });
  });
  test("a marker after some text hands back too (the streamed part is then deleted)", async () => {
    const r = await runLight({ cmd: [], cwd: dir, spawnFn: fake([delta("I need to check. "), delta("<<HEAVY>>"), end("I need to check. <<HEAVY>>")]) });
    expect(r).toMatchObject({ ok: true, escalate: true, text: "" });
  });
  test.each(["I can't check that from here.", "I don't have live access to your jobs.", "I cannot see your files."])("a refusal hands back: %s", async (text) => {
    const r = await runLight({ cmd: [], cwd: dir, spawnFn: fake([delta(text), end(text)]) });
    expect(r.escalate).toBe(true);
  });
  test("a tool call on the light path escalates", async () => {
    const r = await runLight({ cmd: [], cwd: dir, spawnFn: fake([{ type: "tool_execution_start", toolName: "read" }, end("x")]) });
    expect(r).toMatchObject({ ok: false, escalate: true });
  });
  test("a provider error is a failure (today's path then answers)", async () => {
    const r = await runLight({ cmd: [], cwd: dir, spawnFn: fake([end("", { content: [], errorMessage: "400 prompt is too long", stopReason: "error" })], 1) });
    expect(r.ok).toBe(false);
    expect(r.escalate).toBe(false);
    expect(r.error).toContain("prompt is too long");
  });
  test("a command that cannot start is a failure, not a hang", async () => {
    const r = await runLight({ cmd: ["/nonexistent/bwrap-x"], cwd: dir });
    expect(r.ok).toBe(false);
    expect(r.escalate).toBe(false);
  });
  test("a trailing start of the marker is never streamed", async () => {
    const seen: string[] = [];
    await runLight({ cmd: [], cwd: dir, spawnFn: fake([delta("Sure "), delta("<<HEA"), delta("VY>>"), end("Sure <<HEAVY>>")]), onText: (t) => seen.push(t) });
    expect(seen).toEqual(["Sure ", "Sure "]);
    expect(visibleText("ok <")).toBe("ok ");
    expect(visibleText("a < b")).toBe("a < b");
    expect(visibleText("x <<HEAVY")).toBe("x ");
  });
  test("a stray process holding the pipes never hangs the run", async () => {
    // sh exits at once, but a detached sleep keeps stdout and stderr open for 30 s.
    const spawnFn = () => spawn("sh", ["-c", "setsid sleep 30 & echo '{\"type\":\"session\"}'; exit 0"], { stdio: ["ignore", "pipe", "pipe"], detached: true });
    const t0 = Date.now();
    const r = await runLight({ cmd: [], cwd: dir, spawnFn, timeoutMs: 300 });
    expect(Date.now() - t0).toBeLessThan(5_000);
    expect(r.ok).toBe(false);
  }, 10_000);
  test("voice front: the sentence after the marker is the spoken acknowledgement; nothing of it is shown", async () => {
    const seen: string[] = [];
    const ack = "Okay, I'll check the CI and tell you.";
    const r = await runLight({ cmd: [], cwd: dir, keepAfterMarker: true, spawnFn: fake([delta("<<HEAVY>> "), delta(ack), end(`<<HEAVY>> ${ack}`)]), onText: (t) => seen.push(t) });
    expect(seen).toEqual([]);
    expect(r).toMatchObject({ ok: true, escalate: true, ack });
  });
  test("an aborted run ends at once as a failure", async () => {
    const ctl = new AbortController();
    const spawnFn = () => spawn("sh", ["-c", "sleep 30"], { stdio: ["ignore", "pipe", "pipe"], detached: true });
    const p = runLight({ cmd: [], cwd: dir, spawnFn, signal: ctl.signal, timeoutMs: 10_000 });
    ctl.abort();
    const r = await p;
    expect(r).toMatchObject({ ok: false, escalate: false, error: "aborted" });
  }, 10_000);
  test("maybeEscalation holds only marker prefixes", () => {
    expect(maybeEscalation("<<")).toBe(true);
    expect(maybeEscalation(" <<HEAVY>>")).toBe(true);
    expect(maybeEscalation("Hi")).toBe(false);
  });
});

// The throttle and the settle hold ARE wall-clock behavior (Discord rate limits, owner quiet time): these tests use
// short real intervals (<= 0.5 s in total) instead of fake timers, so the real setTimeout scheduling is what passes.
describe("stream edit throttle", () => {
  test("first text posts at once; later text edits at most once per interval; the last text always lands", async () => {
    const calls: { kind: string; content: string; at: number }[] = [];
    const t0 = Date.now();
    const ed = new StreamEditor<{ id: number }>({
      post: async (content) => (calls.push({ kind: "post", content, at: Date.now() - t0 }), { id: 1 }),
      edit: async (_m, content) => void calls.push({ kind: "edit", content, at: Date.now() - t0 }),
      render: (t) => t,
      everyMs: 100,
    });
    let text = "";
    for (let i = 0; i < 30; i++) {
      text += `w${i} `;
      ed.update(text);
      await Bun.sleep(10);
    }
    await Bun.sleep(150);
    const m = await ed.finish();
    expect(m).toEqual({ id: 1 });
    expect(calls[0]!.kind).toBe("post");
    expect(calls[0]!.at).toBeLessThan(50);
    expect(calls.at(-1)!.content).toBe(text);
    // ~300 ms of text at one edit per 100 ms: far fewer calls than the 30 updates.
    expect(calls.length).toBeLessThanOrEqual(6);
    for (let i = 2; i < calls.length; i++) expect(calls[i]!.at - calls[i - 1]!.at).toBeGreaterThanOrEqual(90);
  });
  test("an unchanged render makes no call; nothing posted = no message", async () => {
    let n = 0;
    const ed = new StreamEditor<number>({ post: async () => (n++, 1), edit: async () => void n++, render: () => "", everyMs: 10 });
    ed.update("<<");
    expect(await ed.finish()).toBeUndefined();
    expect(n).toBe(0);
  });
  test("a failed later edit never restarts a stopped stream", async () => {
    let edits = 0;
    const ed = new StreamEditor<number>({ post: async () => 1, edit: async () => { edits++; throw new Error("rate limited"); }, render: (t) => t, everyMs: 1 });
    ed.update("a");
    await ed.finish();
    ed.update("ab");
    await Bun.sleep(5);
    ed.stop();
    await ed.finish();
    const after = edits;
    ed.update("abc");
    await Bun.sleep(10);
    expect(edits).toBe(after);
  });
  test("a failed first post stops the stream", async () => {
    let edits = 0;
    const ed = new StreamEditor<number>({ post: async () => { throw new Error("no access"); }, edit: async () => void edits++, render: (t) => t, everyMs: 1 });
    ed.update("a");
    await Bun.sleep(5);
    ed.update("ab");
    expect(await ed.finish()).toBeUndefined();
    expect(edits).toBe(0);
  });
});

describe("final light message", () => {
  test("a plain answer is edited in place with the quick-chat model tail", () => {
    const out = lightFinal("Lisbon 🇵🇹", "anthropic/claude-haiku-4-5");
    expect(out).toBe(`Lisbon 🇵🇹\n\n- 🧠 anthropic/claude-haiku-4-5\n- ${LIGHT_CHAT_TAG}`);
    expect(isLightMessageText(out!)).toBe(true);
    expect(lightModelLabel("anthropic/claude-haiku-4-5")).toBe(`anthropic/claude-haiku-4-5\n- ${LIGHT_CHAT_TAG}`);
  });
  test("menus and long answers go through the full sender", () => {
    expect(lightFinal('```ask\n{"questions":[{"id":"a","question":"Q?","options":[{"label":"x"}]}]}\n```', "m")).toBeNull();
    expect(lightFinal("x ".repeat(1500), "m")).toBeNull();
  });
});

describe("wait for complete input", () => {
  test("later parts join a held prompt; it starts after the quiet time", async () => {
    const s = new Settle<string>();
    const held = s.hold("k", "part one:", 60, 5_000);
    expect(s.size).toBe(1);
    await Bun.sleep(30);
    expect(s.absorb("k", "part two", "m2")).toBe(true);
    expect(s.absorb("other", "x")).toBe(false);
    expect(await held).toEqual({ text: "part one:\n\npart two", refs: ["m2"] });
    expect(s.pending("k")).toBe(false);
  });
  test("flush ends a hold at once (a message that cannot join must not overtake it)", async () => {
    const s = new Settle();
    const held = s.hold("k", "a:", 10_000, 10_000);
    s.flush("k");
    expect(await held).toEqual({ text: "a:", refs: [] });
    s.flush("none"); // no hold: nothing happens
  });
  test("the max wait ends a hold that keeps growing", async () => {
    const s = new Settle();
    const held = s.hold("k", "a", 50, 120);
    const t = setInterval(() => s.absorb("k", "b"), 20);
    const out = await held;
    clearInterval(t);
    expect(out.text.startsWith("a\n\nb")).toBe(true);
    expect(s.absorb("k", "late")).toBe(false);
  });
});

describe("message order per place", () => {
  test("a later message waits until the earlier one left the gate; other places do not wait", async () => {
    const g = new KeyGate();
    const order: string[] = [];
    const a = g.enter("k", 5_000);
    const b = g.enter("k", 5_000);
    const c = g.enter("other", 5_000);
    expect(g.size).toBe(3);
    void b.ready.then(() => order.push("b"));
    void c.ready.then(() => order.push("c"));
    await a.ready;
    await Promise.resolve();
    expect(order).toEqual(["c"]);
    a.release();
    a.release(); // twice is harmless
    await b.ready;
    expect(order).toEqual(["c", "b"]);
    expect(g.count("k")).toBe(1);
    b.release();
    c.release();
    expect(g.size).toBe(0);
    expect(g.count("k")).toBe(0);
  });
  test("the safety time runs from the message's turn, not its arrival", async () => {
    const g = new KeyGate();
    const a = g.enter("k", 5_000);
    const b = g.enter("k", 30);
    await Bun.sleep(60); // longer than b's safety time, but b's turn has not come
    expect(g.count("k")).toBe(2);
    a.release();
    await b.ready;
    await Bun.sleep(60);
    expect(g.count("k")).toBe(0); // now it ran out
  });
  test("the safety time frees a gate whose holder never left", async () => {
    const g = new KeyGate();
    g.enter("k", 20);
    const t0 = Date.now();
    await g.enter("k", 5_000).ready;
    expect(Date.now() - t0).toBeLessThan(1_000);
  });
});

describe("speaking while the text streams", () => {
  test("whole sentences come out as soon as they end; the rest at the end", () => {
    const c = new SentenceChunker();
    expect(c.push("Hey Jeff")).toEqual([]);
    expect(c.push("Hey Jeff! All good")).toEqual(["Hey Jeff!"]);
    expect(c.push("Hey Jeff! All good here. Pi is 3.14 and")).toEqual(["All good here."]);
    expect(c.push("Hey Jeff! All good here. Pi is 3.14 and more.\nNext")).toEqual(["Pi is 3.14 and more."]);
    expect(c.flush("Hey Jeff! All good here. Pi is 3.14 and more.\nNext line")).toBe("Next line");
    expect(c.flush("Hey Jeff! All good here. Pi is 3.14 and more.\nNext line")).toBe("");
  });
  test("no break after an abbreviation or a list number; a code block stays one piece", () => {
    const c = new SentenceChunker();
    expect(c.push("Use e.g. the U.S. one, ask Dr. Smith. Then go. ")).toEqual(["Use e.g. the U.S. one, ask Dr. Smith.", "Then go."]);
    const l = new SentenceChunker();
    expect(l.push("Steps:\n1. Open it\n2. Close it\n")).toEqual(["Steps:", "1. Open it", "2. Close it"]);
    const f = new SentenceChunker();
    expect(f.push("Run this:\n```ts\nconst x = 1;\nfoo();\n")).toEqual(["Run this:"]); // unclosed block: wait
    expect(f.push("Run this:\n```ts\nconst x = 1;\nfoo();\n```\nDone. ")).toEqual(["```ts\nconst x = 1;\nfoo();\n```", "Done."]);
  });
  test("flush with the untrimmed streamed text keeps the whole last sentence (review: leading blank lines)", () => {
    const c = new SentenceChunker();
    expect(c.push("\n\nHi there. How are you")).toEqual(["Hi there."]);
    expect(c.flush("\n\nHi there. How are you")).toBe("How are you");
  });
  test("the voice front prompt asks for the marker plus one spoken sentence", () => {
    expect(CALL_SYSTEM).toContain("<<HEAVY>> followed by ONE short spoken sentence");
    expect(DEFAULT_ACK.length).toBeLessThan(80);
  });
});

describe("settings", () => {
  test("knobs of the wrong type fall back to the defaults", () => {
    const s = fastSettingsFrom({
      lightTimeoutMs: null as unknown as number,
      timeoutMs: 1500,
      settle: "no" as unknown as boolean,
      editEveryMs: -1,
      lightModel: "anthropic/claude-x",
      disabledChannelIds: ["1450000000083886080", "", 123 as unknown as string],
    });
    expect(s.lightTimeoutMs).toBe(FAST_ROUTER_DEFAULTS.lightTimeoutMs);
    expect(s.timeoutMs).toBe(1500);
    expect(s.settle).toBe(true);
    expect(s.editEveryMs).toBe(FAST_ROUTER_DEFAULTS.editEveryMs);
    expect(s.lightModel).toBe("anthropic/claude-x");
    expect(s.disabledChannelIds).toEqual(["1450000000083886080"]);
    expect(fastSettingsFrom(undefined)).toEqual(FAST_ROUTER_DEFAULTS);
  });
});

describe("router key cache", () => {
  test("asks once per ttl and again after a failure", async () => {
    let n = 0;
    let now = 0;
    const k = cachedKey(async () => `k${++n}`, 1_000, () => now);
    expect(await k()).toBe("k1");
    expect(await k()).toBe("k1");
    now = 2_000;
    expect(await k()).toBe("k2");
    let fail = true;
    const f = cachedKey(async () => { if (fail) throw new Error("x"); return "ok"; }, 1_000, () => 0);
    await expect(f()).rejects.toThrow("x");
    await Promise.resolve();
    fail = false;
    expect(await f()).toBe("ok");
  });
});

describe("answers to the bot stay with the agent that asked", () => {
  test("the bot's last message asked a question", () => {
    expect(botAsked([{ who: "OMP", text: "Plan: A or B. Which one?\n\n- 🧠 anthropic/claude-opus-5-5" }])).toBe(true);
    expect(botAsked([{ who: "OMP", text: "Done ✅\n\n- 🧠 anthropic/claude-opus-5-5" }, { who: "Jeff", text: "what?" }])).toBe(false);
    expect(botAsked([{ who: "OMP", text: "Shall I merge?" }, { who: "OMP", text: "Merged." }])).toBe(false);
    expect(botAsked([])).toBe(false);
  });
  test("only the newest line counts, and never a light reply's own small talk", () => {
    expect(botAsked([{ who: "OMP", text: "Shall I merge?" }, { who: "Jeff", text: "one sec" }])).toBe(false);
    expect(botAsked([{ who: "OMP", text: "Hey Jeff! What's up?", light: true }])).toBe(false);
    expect(botAsked([{ who: "OMP", text: lightFinal("Hey Jeff! What's up?", "anthropic/claude-haiku-4-5")! }])).toBe(false);
  });
});

describe("heavy path unchanged", () => {
  test("no light chat = no prompt change", () => {
    const l = new LightLog();
    expect(l.take("k")).toBe("");
  });
  test("light chat goes to the next heavy prompt once with model attribution", () => {
    const l = new LightLog(2);
    l.add("k", "hi", "hello", "anthropic/claude-haiku-4-5");
    l.add("k", "thanks", "np", "anthropic/claude-haiku-4-5");
    l.add("k", "lol", "😄", "anthropic/claude-haiku-4-5");
    const note = l.take("k");
    expect(note).toContain("separate fast-chat model without tools, NOT by this session");
    expect(note).toContain("anthropic/claude-haiku-4-5");
    expect(note).toContain("Jeff: thanks");
    expect(note).toContain("Jeff: lol");
    expect(note).not.toContain("Jeff: hi");
    expect(l.take("k")).toBe("");
  });
  test("the light log keeps at most maxKeys places", () => {
    const l = new LightLog(6, 2);
    l.add("a", "1", "1");
    l.add("b", "2", "2");
    l.add("c", "3", "3");
    expect(l.take("a")).toBe("");
    expect(l.take("c")).toContain("Jeff: 3");
  });
  test("today's omp arguments are untouched", () => {
    expect(ompArgs("abc", "hello", true)).toEqual(["-p", "--session-dir", expect.stringContaining("abc"), "--max-time", expect.stringMatching(/m$/), "--continue", "hello"]);
  });
});
