import { describe, expect, test } from "bun:test";
import { decisionsFetch, type ClaudeCallOpts, type JudgeInit } from "../../src/router/claudejudge.ts";
import { jevJudge, routeMessage, routerConfig, type Judge } from "../../src/router/router.ts";

// Card router-judge-timeout (owner 2026-11-15): 8 s per Claude attempt, one retry after a timeout, JEV backup,
// 12 s hard cap; a single keyword lead routes when both judges fail; the log detail lists every attempt.
const stacks = [
  { name: "discord", keywords: ["alphaword", "betaword"] },
  { name: "infra", keywords: ["gammaword"] },
];
const plain = "please look at the weekly plan for the garden project soon";
const lead = "the alphaword and betaword part plus gammaword need a look today please"; // discord 2, infra 1: weak lead
const tied = "the alphaword part and the gammaword part need a look today please"; // 1 : 1 tie

// Real timers on purpose: the code under test measures attempts and budgets with performance.now() and real
// AbortSignal deadlines across async fetch layers, which fake timers do not advance together.
const abortErr = () => Object.assign(new Error("aborted"), { name: "AbortError" });
/** Never settles until its signal aborts (a dead judge or a hung request). */
function hang<T>(signal?: AbortSignal | null): Promise<T> {
  const { promise, reject } = Promise.withResolvers<T>();
  signal?.addEventListener("abort", () => reject(abortErr()));
  return promise;
}
const dead: Judge = (_t, _s, o) => hang(o?.signal);
const hangFetch = (init?: RequestInit) => hang<Response>(init?.signal);
const claudeOk = (key: string) => new Response(JSON.stringify({ content: [{ type: "text", text: `"stack":{"${key}":0.97,"infra":0.02,"firstmate":0.01}}` }] }));
const orOk = () => Response.json({ answers: { stack: { choice: "infra", confidence: 0.9 } } });

/** Real decisionsFetch + jevJudge over a fake network: `claude[i]` answers attempt i, `or` the backup. */
function wire(claude: ((init?: RequestInit) => Promise<Response>)[], or: (init?: RequestInit) => Promise<Response>) {
  const calls: string[] = [];
  let i = 0;
  const fn = (async (url: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const anthropic = String(url).includes("anthropic");
    calls.push(anthropic ? "claude" : "openrouter");
    return anthropic ? claude[Math.min(i++, claude.length - 1)]!(init) : or(init);
  }) as typeof fetch;
  const df = decisionsFetch({ claudeKeyFn: async () => "k", fetchFn: fn });
  return { judge: jevJudge({ ompBin: "omp", fetchFn: df, keyFn: async () => "or-key" }), calls };
}

describe("router judge timeout", () => {
  test("defaults: 8 s per attempt, 12 s cap", () => {
    const c = routerConfig({});
    expect(c.judgeTimeoutMs).toBe(8_000);
    expect(c.judgeTotalMs ?? c.judgeTimeoutMs * 1.5).toBe(12_000);
  });

  test("a slow (5 s) Claude judge still routes with the default settings", async () => {
    const w = wire([async () => (await Bun.sleep(5_000), claudeOk("discord"))], async () => orOk());
    const d = await routeMessage(plain, {}, routerConfig({ stacks }), w.judge);
    expect(d.by).toBe("judge");
    expect(d.stack).toBe("discord");
    expect(d.judgeFailed).toBeUndefined();
    expect(d.detail).toMatch(/claude#1 ok \d+ms/);
    expect(w.calls).toEqual(["claude"]);
  }, 10_000);

  test("Claude timeout retries Claude once before the backup; each attempt is in the detail", async () => {
    const w = wire([hangFetch, async () => claudeOk("discord")], async () => orOk());
    const d = await routeMessage(plain, {}, routerConfig({ stacks, judgeTimeoutMs: 1_000, judgeTotalMs: 3_000 }), w.judge);
    expect(d.stack).toBe("discord");
    expect(d.by).toBe("judge");
    expect(d.detail).toMatch(/claude#1 timeout \d+ms, claude#2 ok \d+ms/);
    expect(w.calls).toEqual(["claude", "claude"]);
  });

  test("two Claude timeouts → the JEV backup answers inside the cap", async () => {
    const w = wire([hangFetch], async () => orOk());
    const t = performance.now();
    const d = await routeMessage(plain, {}, routerConfig({ stacks, judgeTimeoutMs: 1_000, judgeTotalMs: 3_000 }), w.judge);
    expect(performance.now() - t).toBeLessThan(4_000); // cap + 1 s slack for a loaded runner
    expect(d.stack).toBe("infra");
    expect(d.detail).toMatch(/claude#1 timeout \d+ms, claude#2 timeout \d+ms, openrouter ok \d+ms/);
    expect(w.calls).toEqual(["claude", "claude", "openrouter"]);
  });

  test("dead Claude and dead backup fall back within the cap and abort the backup", async () => {
    let aborted = false;
    const w = wire([hangFetch], (init) => (init?.signal?.addEventListener("abort", () => (aborted = true)), hangFetch(init)));
    const t = performance.now();
    const d = await routeMessage(plain, {}, routerConfig({ stacks, judgeTimeoutMs: 1_000, judgeTotalMs: 3_000 }), w.judge);
    const ms = performance.now() - t;
    expect(ms).toBeGreaterThanOrEqual(2_990);
    expect(ms).toBeLessThan(4_000); // cap + 1 s slack
    expect(d.by).toBe("fallback");
    expect(d.stack).toBe("firstmate");
    expect(d.judgeFailed).toBe("judge timeout");
    expect(aborted).toBe(true);
  });

  test("a dead judge at a small cap falls back on time", async () => {
    const t = performance.now();
    const d = await routeMessage(plain, {}, routerConfig({ stacks, judgeTimeoutMs: 200 }), dead);
    expect(performance.now() - t).toBeLessThan(1_300); // cap (300 ms) + 1 s slack
    expect(d.judgeFailed).toBe("judge timeout");
  });

  test("both judges fail with one clear keyword lead → that stack, no failure notice", async () => {
    const d = await routeMessage(lead, {}, routerConfig({ stacks, judgeTimeoutMs: 100 }), dead);
    expect(d.stack).toBe("discord");
    expect(d.by).toBe("keyword");
    expect(d.judgeFailed).toBeUndefined();
    expect(d.detail).toContain("judge timeout; keyword lead discord");
    const e = await routeMessage(lead, {}, routerConfig({ stacks }), async () => {
      throw new Error("HTTP 402");
    });
    expect(e.stack).toBe("discord");
    expect(e.judgeFailed).toBeUndefined();
  });

  test("both judges fail on a keyword tie or no keyword → FIRSTMATE with the notice", async () => {
    const d = await routeMessage(tied, {}, routerConfig({ stacks, judgeTimeoutMs: 100 }), dead);
    expect(d.stack).toBe("firstmate");
    expect(d.judgeFailed).toBe("judge timeout");
    const e = await routeMessage(plain, {}, routerConfig({ stacks }), async () => {
      throw new Error("HTTP 402");
    });
    expect(e.stack).toBe("firstmate");
    expect(e.judgeFailed).toContain("402");
  });
});

describe("Claude retry bookkeeping (decisionsFetch)", () => {
  const OR = "https://openrouter.ai/api/alpha/decisions";
  const body = JSON.stringify({
    model: "~typesafe/jev-latest",
    state: { task: "Route one owner message.", message: "restart the discord bot" },
    questions: { stack: { type: "choice", criteria: { discord: "Discord bot", infra: "Rig", firstmate: "General" }, instructions: { goal: "Pick the stack.", rules: ["Unclear: firstmate."] } } },
  });
  function setup() {
    let clock = 1_000_000;
    const calls: string[] = [];
    const fn = (async (url: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const anthropic = String(url).includes("anthropic");
      calls.push(anthropic ? "claude" : "openrouter");
      return anthropic ? hangFetch(init) : orOk();
    }) as typeof fetch;
    const df = decisionsFetch({ claudeKeyFn: async () => "k", fetchFn: fn, claudeTimeoutMs: 50, now: () => clock });
    const init = (claude?: ClaudeCallOpts): JudgeInit => ({ method: "POST", headers: { Authorization: "Bearer or-key" }, body, claude });
    return { calls, ask: (claude?: ClaudeCallOpts) => df(OR, init(claude)), tick: (ms: number) => (clock += ms) };
  }
  const steps = (trace: string[]) => trace.map((x) => x.split(" ")[0]);

  test("without init.claude: one attempt, then the backup (other judges keep the old behavior)", async () => {
    const s = setup();
    expect((await s.ask()).ok).toBe(true);
    expect(s.calls).toEqual(["claude", "openrouter"]);
  });

  test("a '2 timeouts in a row' backoff counts each timeout once; after it the router retries again", async () => {
    const s = setup();
    await s.ask(); // timeout 1 (no retry)
    const t1: string[] = [];
    await s.ask({ attemptMs: 50, retries: 1, until: performance.now() + 2_000, trace: t1 }); // timeout 2: backoff, no retry
    expect(steps(t1)).toEqual(["claude#1", "openrouter"]);
    const t2: string[] = [];
    await s.ask({ attemptMs: 50, retries: 1, until: performance.now() + 2_000, trace: t2 });
    expect(t2).toEqual(["claude skipped (backoff)", expect.stringMatching(/^openrouter ok/)]);
    s.tick(61_000);
    const t3: string[] = [];
    await s.ask({ attemptMs: 50, retries: 1, until: performance.now() + 2_000, trace: t3 });
    expect(steps(t3)).toEqual(["claude#1", "claude#2", "openrouter"]);
  });
});
