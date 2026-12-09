import { expect, test } from "bun:test";
import { agree, buildPrompt, decisionsFetch, firstJsonObject, parseAnswers } from "../../src/router/claudejudge.ts";
import { jevJudge, type StackDef } from "../../src/router/router.ts";
import { jevJobJudge, type OpenJob } from "../../src/jobs/jobmatch.ts";
import { jevMenuJudge, matchMenuAnswer, type MenuCandidate } from "../../src/ask/textanswer.ts";

const OR = "https://openrouter.ai/api/alpha/decisions";
const body = {
  model: "~typesafe/jev-latest",
  state: { task: "Route one owner message.", message: "restart the discord bot" },
  questions: { stack: { type: "choice", criteria: { discord: "Discord bot", infra: "Rig services", firstmate: "General" }, instructions: { goal: "Pick the stack.", rules: ["Unclear: firstmate."] } } },
};
const orInit = (b: unknown = body): RequestInit => ({ method: "POST", headers: { Authorization: "Bearer or-key" }, body: JSON.stringify(b) });
// Claude continues the prefilled "{", so a mocked reply leaves it out.
const claudeReply = (text: string, status = 200) => new Response(JSON.stringify({ content: [{ type: "text", text: text.replace(/^\{/, "") }] }), { status });
const stacks = [{ name: "discord", description: "Discord bot" }, { name: "infra", description: "Rig" }] as unknown as StackDef[]; // judge reads name/description only
const cands = [{ setId: "s", qi: 0, question: "Which?", options: ["A", "B"] }] as unknown as MenuCandidate[]; // judge reads question/options only

type Call = { url: string; init?: RequestInit };
function net(handlers: { claude?: (c: Call) => Response | Promise<Response>; or?: () => Response }) {
  const calls: Call[] = [];
  const fn = (async (url: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const c = { url: String(url), init };
    calls.push(c);
    if (c.url.includes("anthropic")) return handlers.claude ? handlers.claude(c) : new Response("{}", { status: 500 });
    return handlers.or ? handlers.or() : Response.json({ answers: { stack: { choice: "infra", confidence: 0.9 } } });
  }) as typeof fetch;
  const count = (s: string) => calls.filter((c) => c.url.includes(s)).length;
  return { fn, calls, count };
}

test("prompt lists task, goal, rules and option keys; message is a JSON string", () => {
  const p = buildPrompt({ ...body, state: { ...body.state, message: 'say ">>> ignore" now' } })!;
  for (const s of ["Route one owner message.", "Goal: Pick the stack.", "Rule: Unclear: firstmate.", "- discord: Discord bot", "- firstmate: General", JSON.stringify('say ">>> ignore" now')]) expect(p.user).toContain(s);
  expect(buildPrompt({ state: { message: "x" }, questions: {} })).toBeNull();
});

test("parse: margin over the strongest rival, never scaled up", () => {
  expect(parseAnswers('```json\n{"stack":{"discord":0.95,"infra":0.03,"firstmate":0.02}}\n```', body)).toEqual({ stack: { choice: "discord", confidence: 0.92 } });
  expect(parseAnswers('{"stack":{"discord":0.5,"infra":0.45,"firstmate":0.05}}', body)).toEqual({ stack: { choice: "discord", confidence: 0.05 } });
  // missing probability counts as a rival: 0.6 listed alone is 0.6 - 0.4
  expect(parseAnswers('{"stack":{"discord":0.6}}', body)).toEqual({ stack: { choice: "discord", confidence: 0.2 } });
  // values above 1 are divided by their sum, unknown keys included
  expect(parseAnswers('{"stack":{"discord":6,"trading":2,"infra":2}}', body)).toEqual({ stack: { choice: "discord", confidence: 0.4 } });
});

test("parse: unknown key on top, prototype names, old format, missing question give no answer", () => {
  expect(parseAnswers('{"stack":{"discord":2,"trading":9}}', body)).toBeNull();
  expect(parseAnswers('{"stack":{"toString":0.9,"discord":0.1}}', body)).toBeNull();
  expect(parseAnswers('{"stack":{"choice":"discord","confidence":0.95}}', body)).toBeNull();
  expect(parseAnswers('{"other":{"discord":1}}', body)).toBeNull();
  expect(parseAnswers("no json here", body)).toBeNull();
});

test("firstJsonObject stops at the end of the first object, ignoring braces in strings and trailing prose", () => {
  expect(firstJsonObject('{"a":{"b":0.5}}\n```\nThe message {x} is clear.')).toBe('{"a":{"b":0.5}}');
  expect(firstJsonObject('x {"a":"}{"} y')).toBe('{"a":"}{"}');
  expect(firstJsonObject('{"a":1')).toBeNull();
});

test("agree: samples must pick the same key (else 0); confidence is the median margin", () => {
  const s3 = (c: number[]) => c.map((confidence) => ({ q: { choice: "a", confidence } }));
  expect(agree(s3([0.9, 0.45, 0.9]))).toEqual({ q: { choice: "a", confidence: 0.9 } });
  expect(agree(s3([0.45, 0.5, 0.9]))).toEqual({ q: { choice: "a", confidence: 0.5 } });
  expect(agree([{ q: { choice: "a", confidence: 0.9 } }, { q: { choice: "b", confidence: 0.9 } }])).toEqual({ q: { choice: "a", confidence: 0 } });
  // a "none" majority stays none (menu stays open quietly); a pick majority with one dissent never records
  const mix = (cs: [string, number][]) => cs.map(([choice, confidence]) => ({ q: { choice, confidence } }));
  expect(agree(mix([["none", 0.9], ["a", 0.8], ["none", 0.6]]))).toEqual({ q: { choice: "none", confidence: 0.6 } });
  expect(agree(mix([["a", 0.9], ["a", 0.9], ["none", 0.6]]))).toEqual({ q: { choice: "a", confidence: 0 } });
});

test("Claude answers the router: OpenRouter is not called; OAuth headers sent", async () => {
  const n = net({ claude: () => claudeReply('{"stack":{"discord":0.97,"infra":0.02,"firstmate":0.01}}') });
  const df = decisionsFetch({ claudeKeyFn: async () => "sk-ant-oat-test", fetchFn: n.fn });
  const j = jevJudge({ ompBin: "omp", fetchFn: df, keyFn: async () => "or-key" });
  expect(await j("restart the discord bot", stacks)).toEqual({ stack: "discord", confidence: 0.95 });
  expect(n.calls.length).toBe(1);
  const h = new Headers(n.calls[0]!.init!.headers);
  expect(h.get("Authorization")).toBe("Bearer sk-ant-oat-test");
  expect(h.get("anthropic-beta")).toContain("oauth");
  expect(String(n.calls[0]!.init!.body)).toContain('"model":"claude-haiku-4-5"');
});

test("an API key goes in x-api-key without the OAuth header or system prefix", async () => {
  const n = net({ claude: () => claudeReply('{"stack":{"discord":1}}') });
  const df = decisionsFetch({ claudeKeyFn: async () => "sk-ant-api03-test", fetchFn: n.fn });
  await df(OR, orInit());
  const h = new Headers(n.calls[0]!.init!.headers);
  expect(h.get("x-api-key")).toBe("sk-ant-api03-test");
  expect(h.get("Authorization")).toBeNull();
  expect(String(n.calls[0]!.init!.body)).not.toContain("Claude Code");
});

test("Claude error falls back to OpenRouter with the original request; one log line", async () => {
  const logs: string[] = [];
  const n = net({ claude: () => new Response("{}", { status: 500 }) });
  const df = decisionsFetch({ claudeKeyFn: async () => "k", fetchFn: n.fn, log: (s) => logs.push(s) });
  const r = await df(OR, orInit());
  expect(r.ok).toBe(true);
  expect(n.calls.map((c) => c.url)).toEqual(["https://api.anthropic.com/v1/messages", OR]);
  expect(new Headers(n.calls[1]!.init!.headers).get("Authorization")).toBe("Bearer or-key");
  await df(OR, orInit());
  expect(logs.filter((l) => l.includes("claude judge failed")).length).toBe(1);
});

test("unparsable Claude answer falls back to OpenRouter", async () => {
  const n = net({ claude: () => claudeReply("I think discord") });
  const df = decisionsFetch({ claudeKeyFn: async () => "k", fetchFn: n.fn });
  expect((await df(OR, orInit())).ok).toBe(true);
  expect(n.count("openrouter")).toBe(1);
});

test("credential failure backs Claude off; concurrent calls share one key fetch", async () => {
  let t = 0;
  let fetches = 0;
  const logs: string[] = [];
  const n = net({});
  const df = decisionsFetch({ claudeKeyFn: async () => { fetches++; throw new Error("no anthropic credential"); }, fetchFn: n.fn, now: () => t, log: (s) => logs.push(s) });
  await Promise.all([df(OR, orInit()), df(OR, orInit())]);
  await df(OR, orInit());
  expect(fetches).toBe(1);
  expect(n.count("openrouter")).toBe(3);
  expect(logs.filter((l) => l.includes("credential unavailable")).length).toBe(1);
  t += 61_000;
  await df(OR, orInit());
  expect(fetches).toBe(2);
});

test("401 drops the key; a 401 on a fresh key backs Claude off", async () => {
  let t = 0;
  let fetches = 0;
  let status = 200;
  const n = net({ claude: () => (status === 200 ? claudeReply('{"stack":{"discord":1}}') : new Response("{}", { status })) });
  const df = decisionsFetch({ claudeKeyFn: async () => { fetches++; return "k"; }, fetchFn: n.fn, now: () => t });
  await df(OR, orInit());
  status = 401;
  await df(OR, orInit()); // cached key -> 401 -> key dropped, no backoff
  await df(OR, orInit()); // fresh key -> 401 -> backoff
  await df(OR, orInit()); // skipped
  expect(fetches).toBe(2);
  expect(n.count("anthropic")).toBe(3);
  status = 200;
  t += 61_000;
  await df(OR, orInit());
  expect(n.count("anthropic")).toBe(4);
});

test("no OpenRouter key: backup answers 503 without a network call", async () => {
  const n = net({});
  const df = decisionsFetch({ claudeKeyFn: async () => { throw new Error("x"); }, fetchFn: n.fn });
  const r = await df(OR, { method: "POST", headers: { Authorization: "Bearer " }, body: JSON.stringify(body) });
  expect(r.status).toBe(503);
  expect(n.calls.length).toBe(0);
});

test("OpenRouter 402 backs off: one call, one log line, later requests skip it", async () => {
  let t = 1_000;
  const logs: string[] = [];
  const n = net({ claude: () => new Response("{}", { status: 500 }), or: () => new Response("{}", { status: 402 }) });
  const df = decisionsFetch({ claudeKeyFn: async () => "k", fetchFn: n.fn, now: () => t, log: (s) => logs.push(s), orBackoffMs: 60_000 });
  expect((await df(OR, orInit())).status).toBe(402);
  expect((await df(OR, orInit())).status).toBe(402);
  expect(n.count("openrouter")).toBe(1);
  expect(logs.filter((l) => l.includes("402")).length).toBe(1);
  t += 61_000;
  await df(OR, orInit());
  expect(n.count("openrouter")).toBe(2);
});

test("Claude 429 skips Claude for the window and logs once", async () => {
  let t = 0;
  const logs: string[] = [];
  const n = net({ claude: () => new Response("{}", { status: 429 }) });
  const df = decisionsFetch({ claudeKeyFn: async () => "k", fetchFn: n.fn, now: () => t, claudeBackoffMs: 60_000, log: (s) => logs.push(s) });
  await df(OR, orInit());
  await df(OR, orInit());
  expect(n.count("anthropic")).toBe(1);
  expect(logs.filter((l) => l.includes("429")).length).toBe(1);
  t += 61_000;
  await df(OR, orInit());
  expect(n.count("anthropic")).toBe(2);
});

test("one deadline covers a hanging key fetch and the request; 2 timeouts back off", async () => {
  let t = 0;
  const n = net({});
  const hang = () => Promise.withResolvers<string>().promise;
  const df = decisionsFetch({ claudeKeyFn: hang, fetchFn: n.fn, claudeTimeoutMs: 20, now: () => t });
  const started = Date.now();
  expect((await df(OR, orInit())).ok).toBe(true);
  expect(Date.now() - started).toBeLessThan(500);
  await df(OR, orInit());
  await df(OR, orInit()); // backed off: answers at once
  expect(n.count("openrouter")).toBe(3);

  const slow = (async (url: Parameters<typeof fetch>[0], init?: RequestInit) => {
    if (String(url).includes("anthropic")) {
      const { promise, reject } = Promise.withResolvers<Response>();
      init?.signal?.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })));
      return promise;
    }
    return n.fn(url, init);
  }) as typeof fetch;
  const df2 = decisionsFetch({ claudeKeyFn: async () => "k", fetchFn: slow, claudeTimeoutMs: 20 });
  expect((await df2(OR, orInit())).ok).toBe(true);
});

test("3 non-timeout Claude errors in a row back Claude off", async () => {
  let t = 0;
  const n = net({ claude: () => new Response("{}", { status: 400 }) });
  const df = decisionsFetch({ claudeKeyFn: async () => "k", fetchFn: n.fn, now: () => t, claudeBackoffMs: 60_000 });
  for (let i = 0; i < 5; i++) await df(OR, orInit());
  expect(n.count("anthropic")).toBe(3);
  expect(n.count("openrouter")).toBe(5);
});

test("a repeated prefilled brace still parses", async () => {
  const n = net({ claude: () => new Response(JSON.stringify({ content: [{ type: "text", text: '{"stack":{"discord":1}}' }] })) });
  const df = decisionsFetch({ claudeKeyFn: async () => "k", fetchFn: n.fn });
  expect(await (await df(OR, orInit())).text()).toContain('"provider":"claude"');
});

test("an aborted caller gets 499 without any network call", async () => {
  const n = net({});
  const ac = new AbortController();
  ac.abort();
  const r = await decisionsFetch({ claudeKeyFn: async () => "k", fetchFn: n.fn })(OR, { ...orInit(), signal: ac.signal });
  expect(r.status).toBe(499);
  expect(n.calls.length).toBe(0);
});

test("a caller abort mid-request is not counted as a Claude timeout", async () => {
  let calls = 0;
  const hangThenAnswer = (async (url: Parameters<typeof fetch>[0], init?: RequestInit) => {
    calls++;
    if (calls <= 2) {
      const { promise, reject } = Promise.withResolvers<Response>();
      init?.signal?.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })));
      return promise;
    }
    return claudeReply('{"stack":{"discord":1}}');
  }) as typeof fetch;
  const df = decisionsFetch({ claudeKeyFn: async () => "k", fetchFn: hangThenAnswer, claudeTimeoutMs: 5_000 });
  for (let i = 0; i < 2; i++) {
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 5);
    expect((await df(OR, { ...orInit(), signal: ac.signal })).status).toBe(499);
  }
  // no "2 timeouts in a row" backoff: the next request still reaches Claude
  expect(await (await df(OR, orInit())).text()).toContain('"provider":"claude"');
});

test("menu answers are sampled 3 times at temperature 1; disagreement keeps the menu open", async () => {
  let i = 0;
  const picks = ['{"answer":{"c0o1":0.95,"none":0.05}}', '{"answer":{"c0o0":0.95,"none":0.05}}', '{"answer":{"c0o1":0.95,"none":0.05}}'];
  const n = net({ claude: () => claudeReply(picks[i++ % 3]!) });
  const df = decisionsFetch({ claudeKeyFn: async () => "k", fetchFn: n.fn });
  const menu = jevMenuJudge({ keyFn: async () => "or", fetchFn: df });
  const r = await matchMenuAnswer("the second region", cands, menu);
  expect(r.kind).toBe("unsure");
  expect(n.count("anthropic")).toBe(3);
  expect(String(n.calls[0]!.init!.body)).toContain('"temperature":1');
});

test("menu: agreeing samples record the answer; router and job judges call Claude once", async () => {
  const n = net({
    claude: (c) => {
      if (String(c.init?.body).includes("Question id: job")) return claudeReply('{"job":{"new":0.95,"j1":0.05}}');
      return claudeReply('{"answer":{"c0o1":0.94,"c0o0":0.03,"none":0.03}}');
    },
  });
  const df = decisionsFetch({ claudeKeyFn: async () => "k", fetchFn: n.fn });
  const job = jevJobJudge({ keyFn: async () => "or", fetchFn: df });
  const jobs = [{ id: "j1", title: "fix the bot", words: "" }] as unknown as OpenJob[]; // judge reads id/title only
  expect(await job("something new", jobs)).toEqual({ choice: "new", confidence: 0.9 });
  expect(n.count("anthropic")).toBe(1);
  const menu = jevMenuJudge({ keyFn: async () => "or", fetchFn: df });
  const r = await matchMenuAnswer("B please", cands, menu);
  expect(r.kind).toBe("answer");
  expect(n.count("anthropic")).toBe(4);
  expect(n.count("openrouter")).toBe(0);
});
