import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  appendShadowLine,
  buildAdvisorReaskPrompt,
  buildNudgePrompt,
  buildShadowBody,
  createShadowJudge,
  DEFAULT_DECISIONS_ENDPOINT,
  DEFAULT_MIN_CONFIDENCE,
  DEFAULT_SHADOW_MODEL,
  formatShadowCardNote,
  formatShadowLine,
  isAllowedDecisionsEndpoint,
  MAX_ADVISOR_EXCERPT_CHARS,
  MAX_ANSWER_CHARS,
  MAX_ASK_CHARS,
  parseShadowResponse,
  recordShadowCard,
  resolveAdvisorReaskTarget,
  resolveShadowCardIds,
  runAnswerShadow,
  SHADOW_ADVISOR_PREFIX,
  SHADOW_NUDGE_PREFIX,
  shadowDecision,
  ShadowNudgeCap,
  shouldNudgeVerdict,
  shouldSkipShadow,
  VERDICT_CRITERIA,
} from "../../src/ask/answershadow.ts";
import { parseAnswers } from "../../src/router/claudejudge.ts";
import { answerShadowConfig, DEFAULT_AUTH_DROPS_CHANNEL_ID, DEFAULT_TRADING_ALERTS_CHANNEL_ID } from "../../src/config.ts";
import { parseOmpAdvisorConfigText } from "../../src/core/model-resolver.ts";
import { resolveEffortArgs } from "../../src/router/fastroute.ts";
import { PaneJobQueue } from "../../src/jobs/jobqueue.ts";
import { ompArgs } from "../../src/jobs/omp.ts";
import { SessionCommands } from "../../src/jobs/sessioncmds.ts";
const VALID_ASK = "What port does the Discord bot loopback HTTP server listen on?";
const VALID_ANSWER = "The Discord bot loopback HTTP server listens on 127.0.0.1:47821 by default via POST /post.";

function mockFetchJson(payload: unknown, status = 200): typeof fetch {
  return (async () =>
    new Response(JSON.stringify(payload), {
      status,
      headers: { "Content-Type": "application/json" },
    })) as unknown as typeof fetch;
}

describe("answershadow: shadowDecision verdicts, parsing, errors, firewall", () => {
  test("maps all four verdicts (answered, partial, unrelated, ambiguous) and confidence", async () => {
    const cases: Array<["answered" | "partial" | "unrelated" | "ambiguous", number, boolean]> = [
      ["answered", 0.9, false],
      ["partial", 0.75, true],
      ["unrelated", 0.85, true],
      ["ambiguous", 0.9, false],
    ];
    for (const [verdict, confidence, expectedNudge] of cases) {
      const res = await shadowDecision(VALID_ASK, VALID_ANSWER, {
        keyFn: async () => "test-key",
        fetchFn: mockFetchJson({ answers: { verdict: { choice: verdict, confidence } } }),
      });
      expect(res).not.toBeNull();
      expect(res!.verdict).toBe(verdict);
      expect(res!.confidence).toBe(confidence);
      expect(shouldNudgeVerdict(res, DEFAULT_MIN_CONFIDENCE)).toBe(expectedNudge);
    }
  });

  test("threshold gates partial and unrelated misses cleanly", () => {
    expect(shouldNudgeVerdict({ verdict: "unrelated", confidence: 0.59, ms: 10 }, 0.6)).toBe(false);
    expect(shouldNudgeVerdict({ verdict: "unrelated", confidence: 0.6, ms: 10 }, 0.6)).toBe(true);
    expect(shouldNudgeVerdict({ verdict: "partial", confidence: 0.4, ms: 10 }, 0.6)).toBe(false);
    expect(shouldNudgeVerdict({ verdict: "partial", confidence: 0.7, ms: 10 }, 0.6)).toBe(true);
    expect(shouldNudgeVerdict({ verdict: "answered", confidence: 0.3, ms: 10 }, 0.6)).toBe(false);
    expect(shouldNudgeVerdict({ verdict: "ambiguous", confidence: 0.95, ms: 10 }, 0.6)).toBe(false);
    expect(shouldNudgeVerdict(null, 0.6)).toBe(false);
    expect(shouldNudgeVerdict({ verdict: "unrelated", confidence: 0.3, ms: 10 }, 0.3)).toBe(true);
  });

  test("parseShadowResponse falls back to probabilities[choice] and clamps confidence to 0..1", () => {
    const fromProb = parseShadowResponse(
      { answers: { verdict: { choice: "partial", probabilities: { partial: 0.72, answered: 0.28 } } } },
      12,
    );
    expect(fromProb).toEqual({ verdict: "partial", confidence: 0.72, ms: 12 });

    const clamped = parseShadowResponse({ answers: { verdict: { choice: "answered", confidence: 1.5 } } }, 5);
    expect(clamped?.confidence).toBe(1);

    expect(parseShadowResponse({ answers: { verdict: { choice: "bogus", confidence: 0.9 } } }, 5)).toBeNull();
    expect(parseShadowResponse({}, 5)).toBeNull();
    expect(parseShadowResponse(null, 5)).toBeNull();
  });

  test("partial-vs-unrelated margin split in claudejudge or OpenRouter probabilities still triggers nudge when combined miss >= threshold", () => {
    const body = buildShadowBody(VALID_ASK, VALID_ANSWER);
    // Simulated claudejudge.ts parseAnswers on a 95% miss split across unrelated (0.70) and partial (0.25)
    const claudeMiss = parseAnswers(
      JSON.stringify({
        verdict: { unrelated: 0.7, partial: 0.25, answered: 0.03, ambiguous: 0.02 },
        addressed: { no: 0.95, yes: 0.05 },
      }),
      body,
    );
    expect(claudeMiss).not.toBeNull();
    const parsedMiss = parseShadowResponse({ answers: claudeMiss }, 15);
    expect(parsedMiss?.verdict).toBe("unrelated");
    expect(parsedMiss?.confidence).toBe(0.45);
    expect(parsedMiss?.missConfidence).toBe(0.9);
    expect(shouldNudgeVerdict(parsedMiss, 0.6)).toBe(true);

    // Uncertain split where answered is close (0.35) does NOT trigger nudge
    const claudeUncertain = parseAnswers(
      JSON.stringify({
        verdict: { unrelated: 0.4, answered: 0.35, partial: 0.1, ambiguous: 0.15 },
        addressed: { no: 0.55, yes: 0.45 },
      }),
      body,
    );
    const parsedUncertain = parseShadowResponse({ answers: claudeUncertain }, 15);
    expect(shouldNudgeVerdict(parsedUncertain, 0.6)).toBe(false);

    // OpenRouter probabilities combined miss (0.55 + 0.35 = 0.90) with low margin confidence (0.20)
    const orSplit = parseShadowResponse(
      {
        answers: {
          verdict: {
            choice: "unrelated",
            confidence: 0.2,
            probabilities: { unrelated: 0.55, partial: 0.35, answered: 0.05, ambiguous: 0.05 },
          },
        },
      },
      20,
    );
    expect(orSplit?.missConfidence).toBe(0.9);
    expect(shouldNudgeVerdict(orSplit, 0.6)).toBe(true);
  });
  test("firewall allows only OpenRouter decisions endpoint or loopback /decisions", () => {
    expect(isAllowedDecisionsEndpoint("https://openrouter.ai/api/alpha/decisions")).toBe(true);
    expect(isAllowedDecisionsEndpoint("http://127.0.0.1:8080/api/alpha/decisions")).toBe(true);
    expect(isAllowedDecisionsEndpoint("http://localhost:9000/decisions")).toBe(true);

    expect(isAllowedDecisionsEndpoint("https://evil.example.com/api/alpha/decisions")).toBe(false);
    expect(isAllowedDecisionsEndpoint("https://openrouter.ai/api/v1/chat/completions")).toBe(false);
    expect(isAllowedDecisionsEndpoint("http://evil.example.com/decisions")).toBe(false);
    expect(isAllowedDecisionsEndpoint("http://127.0.0.1:47821/post")).toBe(false);
    expect(isAllowedDecisionsEndpoint("not-a-url")).toBe(false);
  });

  test("never throws on key error, hung keyFn timeout, HTTP error, fetch timeout, non-Error rejection, or invalid JSON", async () => {
    const logs: string[] = [];
    const log = (s: string) => logs.push(s);

    // key error (Error)
    expect(
      await shadowDecision(VALID_ASK, VALID_ANSWER, {
        keyFn: async () => {
          throw new Error("omp token failed");
        },
        fetchFn: mockFetchJson({}),
        log,
      }),
    ).toBeNull();

    // non-Error string rejection in keyFn
    expect(
      await shadowDecision(VALID_ASK, VALID_ANSWER, {
        keyFn: async () => {
          throw "plain string key failure";
        },
        fetchFn: mockFetchJson({}),
        log,
      }),
    ).toBeNull();

    // hung keyFn must respect timeoutMs
    expect(
      await shadowDecision(VALID_ASK, VALID_ANSWER, {
        keyFn: async () => Promise.withResolvers<string>().promise,
        timeoutMs: 30,
        fetchFn: mockFetchJson({}),
        log,
      }),
    ).toBeNull();

    // HTTP 500
    expect(
      await shadowDecision(VALID_ASK, VALID_ANSWER, {
        keyFn: async () => "k",
        fetchFn: mockFetchJson({ error: "boom" }, 500),
        log,
      }),
    ).toBeNull();

    // invalid JSON
    expect(
      await shadowDecision(VALID_ASK, VALID_ANSWER, {
        keyFn: async () => "k",
        fetchFn: (async () => new Response("not-json{{{", { status: 200 })) as unknown as typeof fetch,
        log,
      }),
    ).toBeNull();

    // non-Error rejection in fetchFn
    expect(
      await shadowDecision(VALID_ASK, VALID_ANSWER, {
        keyFn: async () => "k",
        fetchFn: (async () => {
          throw { code: "ECONNRESET" };
        }) as unknown as typeof fetch,
        log,
      }),
    ).toBeNull();

    // fetch timeout
    expect(
      await shadowDecision(VALID_ASK, VALID_ANSWER, {
        keyFn: async () => "k",
        timeoutMs: 30,
        fetchFn: (async (_u: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
          const { promise, reject } = Promise.withResolvers<Response>();
          init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
          return promise;
        }) as unknown as typeof fetch,
        log,
      }),
    ).toBeNull();

    // refused arbitrary HTTPS endpoint (firewall)
    let called = false;
    expect(
      await shadowDecision(VALID_ASK, VALID_ANSWER, {
        keyFn: async () => "k",
        endpoint: "https://evil.example.com/api/alpha/decisions",
        fetchFn: (async () => {
          called = true;
          return new Response("{}");
        }) as unknown as typeof fetch,
        log,
      }),
    ).toBeNull();
    expect(called).toBe(false);
    expect(logs.length).toBeGreaterThanOrEqual(8);
  });

  test("redacts secrets and truncates ask (<=1500) and answer (<=2500) before sending", async () => {
    const fakeSecret = "sk-ant-api03-1234567890abcdefghijklmno";
    const fakeOrKey = "sk-or-v1-1234567890abcdefghijklmnop";
    const longAsk = `Check key ${fakeSecret} ` + "a".repeat(2000);
    const longAns = `Found ${fakeOrKey} ` + "b".repeat(3000);
    const body = buildShadowBody(longAsk, longAns);
    expect(body.model).toBe(DEFAULT_SHADOW_MODEL);
    expect(body.state.owner_request.length).toBeLessThanOrEqual(MAX_ASK_CHARS);
    expect(body.state.final_answer.length).toBeLessThanOrEqual(MAX_ANSWER_CHARS);
    expect(body.state.owner_request).not.toContain(fakeSecret);
    expect(body.state.final_answer).not.toContain(fakeOrKey);
    expect(body.state.message).not.toContain(fakeSecret);
    expect(body.state.message).not.toContain(fakeOrKey);
    expect(body.questions.verdict.criteria).toEqual(VERDICT_CRITERIA);

    let sentUrl = "";
    await shadowDecision(longAsk, longAns, {
      keyFn: async () => "k",
      fetchFn: (async (url: Parameters<typeof fetch>[0]) => {
        sentUrl = String(url);
        return new Response(JSON.stringify({ answers: { verdict: { choice: "answered", confidence: 0.9 } } }));
      }) as unknown as typeof fetch,
    });
    expect(sentUrl).toBe(DEFAULT_DECISIONS_ENDPOINT);
  });

  test("createShadowJudge never caches empty key, caches non-empty key, and invalidates on 401/403", async () => {
    let keyCalls = 0;
    let req = 0;
    const judge = createShadowJudge({
      keyFn: async () => {
        keyCalls++;
        return keyCalls === 1 ? "" : `key-${keyCalls}`;
      },
      fetchFn: (async () => {
        req++;
        if (req === 3) return new Response("unauthorized", { status: 401 });
        return new Response(JSON.stringify({ answers: { verdict: { choice: "answered", confidence: 0.85 } } }));
      }) as unknown as typeof fetch,
    });
    // Call 1 returns "": not cached
    expect((await judge(VALID_ASK, VALID_ANSWER))?.verdict).toBe("answered");
    expect(keyCalls).toBe(1);
    // Call 2 re-fetches and caches "key-2"
    expect((await judge(VALID_ASK, VALID_ANSWER))?.verdict).toBe("answered");
    expect(keyCalls).toBe(2);
    // Call 3 uses cached "key-2", receives 401, invalidates cache
    expect(await judge(VALID_ASK, VALID_ANSWER)).toBeNull();
    expect(keyCalls).toBe(2);
    // Call 4 re-fetches "key-3"
    expect((await judge(VALID_ASK, VALID_ANSWER))?.verdict).toBe("answered");
    expect(keyCalls).toBe(3);
  });
});

describe("answershadow: skip rules", () => {
  test("skips empty/short answer (<40 chars) and empty ask", () => {
    expect(shouldSkipShadow({ askText: VALID_ASK, answerText: "" })).toBe("short-answer");
    expect(shouldSkipShadow({ askText: VALID_ASK, answerText: "Too short answer." })).toBe("short-answer");
    expect(shouldSkipShadow({ askText: "   ", answerText: VALID_ANSWER })).toBe("empty-ask");
  });

  test("skips voice turns, voice channels, and voice-prefixed text", () => {
    expect(shouldSkipShadow({ askText: VALID_ASK, answerText: VALID_ANSWER, isVoice: true })).toBe("voice");
    expect(
      shouldSkipShadow({
        askText: VALID_ASK,
        answerText: VALID_ANSWER,
        channelId: "111",
        voiceChannelIds: ["111", "222"],
      }),
    ).toBe("voice");
    expect(shouldSkipShadow({ askText: "🎙️ What is the status?", answerText: VALID_ANSWER })).toBe("voice");
    expect(shouldSkipShadow({ askText: VALID_ASK, answerText: "🎙️ " + VALID_ANSWER })).toBe("voice");
  });

  test("skips menu picks (including multi-digit) and short/emoji acknowledgements", () => {
    for (const pick of ["A", "B.", "1", "#2", "10", "#12", "option 10", "yes", "no", "approve"]) {
      expect(shouldSkipShadow({ askText: pick, answerText: VALID_ANSWER })).toBe("menu-pick");
    }
    expect(shouldSkipShadow({ askText: "Pick the first option", answerText: VALID_ANSWER, isMenuPick: true })).toBe("menu-pick");
    for (const ack of ["ok", "thanks!", "got it", "sounds good", "👍", "done."]) {
      expect(shouldSkipShadow({ askText: ack, answerText: VALID_ANSWER })).toBe("short-ack");
    }
    // Long emoji-only answer (>= 40 chars) is still skipped as short-ack
    expect(shouldSkipShadow({ askText: VALID_ASK, answerText: "👍 ".repeat(25) })).toBe("short-ack");
  });

  test("skips trading alert channels and auth-drops channels", () => {
    expect(
      shouldSkipShadow({ askText: VALID_ASK, answerText: VALID_ANSWER, channelId: DEFAULT_AUTH_DROPS_CHANNEL_ID }),
    ).toBe("auth-drops");
    expect(
      shouldSkipShadow({
        askText: VALID_ASK,
        answerText: VALID_ANSWER,
        channelId: "999",
        parentId: "888",
        authDropsChannelId: "888",
      }),
    ).toBe("auth-drops");
    expect(
      shouldSkipShadow({ askText: VALID_ASK, answerText: VALID_ANSWER, channelId: DEFAULT_TRADING_ALERTS_CHANNEL_ID }),
    ).toBe("trading-alert");
    expect(
      shouldSkipShadow({
        askText: VALID_ASK,
        answerText: VALID_ANSWER,
        channelId: "555",
        alertChannels: { "555": { name: "trading-alerts", listen: "trading" } },
      }),
    ).toBe("trading-alert");
    expect(
      shouldSkipShadow({ askText: VALID_ASK, answerText: VALID_ANSWER, channelName: "🔐-auth-drops" }),
    ).toBe("auth-drops");
  });

  test("skips auto turns, shadow-nudge turns, and persisted shadow-nudge prefix asks (anti-recursion)", () => {
    expect(shouldSkipShadow({ askText: VALID_ASK, answerText: VALID_ANSWER, isAutoTurn: true })).toBe("auto-turn");
    expect(shouldSkipShadow({ askText: VALID_ASK, answerText: VALID_ANSWER, isNudgeTurn: true })).toBe("nudge-turn");
    expect(
      shouldSkipShadow({
        askText: `${SHADOW_NUDGE_PREFIX} JEV flagged your last reply as "unrelated"`,
        answerText: VALID_ANSWER,
      }),
    ).toBe("nudge-turn");
  });

  test("allows real owner questions with substantive answers", () => {
    expect(shouldSkipShadow({ askText: VALID_ASK, answerText: VALID_ANSWER, channelId: "12345" })).toBeNull();
  });
});

describe("answershadow: formatting, nudge cap, config, jobqueue", () => {
  test("formatShadowLine truncates toward zero so 0.59 never renders as 0.6", () => {
    expect(formatShadowLine({ verdict: "answered", confidence: 0.84, ms: 40 })).toBe("🙋 JEV: answered (0.8)");
    expect(formatShadowLine({ verdict: "unrelated", confidence: 0.59, ms: 40 })).toBe("🙋 JEV: unrelated (0.5)");
    expect(formatShadowLine({ verdict: "unrelated", confidence: 0.6, ms: 40 })).toBe("🙋 JEV: unrelated (0.6)");
    expect(formatShadowCardNote({ verdict: "unrelated", confidence: 0.91, ms: 50 }, "nudged once")).toBe(
      "shadow: unrelated 0.9, nudged once",
    );
  });

  test("appendShadowLine handles normal, shadow-only replacement, empty, code-fence truncation, and surrogate pairs", () => {
    const once = appendShadowLine("Hello world", "🙋 JEV: answered (0.8)");
    expect(once).toBe("Hello world\n-# 🙋 JEV: answered (0.8)");
    // Replaces existing shadow line instead of duplicating
    expect(appendShadowLine(once, "🙋 JEV: partial (0.7)")).toBe("Hello world\n-# 🙋 JEV: partial (0.7)");
    // Empty content and shadow-only content replacement
    const only = appendShadowLine("", "🙋 JEV: answered (0.8)");
    expect(only).toBe("-# 🙋 JEV: answered (0.8)");
    expect(appendShadowLine(only, "🙋 JEV: partial (0.7)")).toBe("-# 🙋 JEV: partial (0.7)");

    // Standard 2000-char clamp
    const longBody = "x".repeat(1995);
    const clamped = appendShadowLine(longBody, "🙋 JEV: answered (0.8)", 2000);
    expect(clamped.length).toBeLessThanOrEqual(2000);
    expect(clamped.endsWith("…\n-# 🙋 JEV: answered (0.8)")).toBe(true);

    // Code-fence closure when truncated mid-fence
    const fenced = "Header\n```ts\n" + "const x = 1;\n".repeat(200) + "```";
    const fencedOut = appendShadowLine(fenced, "🙋 JEV: answered (0.8)", 200);
    expect(fencedOut.length).toBeLessThanOrEqual(200);
    expect((fencedOut.match(/```/g) ?? []).length % 2).toBe(0);
    expect(fencedOut.endsWith("\n```\n-# 🙋 JEV: answered (0.8)")).toBe(true);

    // Surrogate-pair safety (no lone high surrogate before …)
    const emojis = "😀".repeat(60);
    const emojiOut = appendShadowLine(emojis, "🙋 JEV: answered (0.8)", 80);
    expect(emojiOut.length).toBeLessThanOrEqual(80);
    const beforeEllipsis = emojiOut.charCodeAt(emojiOut.indexOf("…") - 1);
    expect(beforeEllipsis >= 0xd800 && beforeEllipsis <= 0xdbff).toBe(false);
  });

  test("ShadowNudgeCap enforces strictly one nudge per run and bounded memory", () => {
    const cap = new ShadowNudgeCap(3);
    expect(cap.tryClaim("run-1")).toBe(true);
    expect(cap.tryClaim("run-1")).toBe(false);
    expect(cap.tryClaim("run-1")).toBe(false);
    expect(cap.tryClaim("run-2")).toBe(true);
    expect(cap.tryClaim("run-3")).toBe(true);
    expect(cap.size()).toBe(3);
    expect(cap.tryClaim("run-4")).toBe(true);
    expect(cap.size()).toBe(3);
    expect(cap.has("run-1")).toBe(false);
  });

  test("answerShadowConfig applies defaults and clamps invalid values", () => {
    expect(answerShadowConfig(undefined)).toEqual({
      enabled: true,
      minConfidence: 0.6,
      nudge: true,
      advisorReask: true,
      timeoutMs: 8_000,
    });
    expect(answerShadowConfig({ enabled: false, minConfidence: 0.75, nudge: false, advisorReask: false })).toEqual({
      enabled: false,
      minConfidence: 0.75,
      nudge: false,
      advisorReask: false,
      timeoutMs: 8_000,
    });
    expect(answerShadowConfig({ minConfidence: 1.5, timeoutMs: 50, advisorReask: "yes" })).toEqual({
      enabled: true,
      minConfidence: 0.6,
      nudge: true,
      advisorReask: true,
      timeoutMs: 8_000,
    });
  });

  test("PaneJobQueue handles kind='shadow' (passive, ask replaces shadow, owner blocks shadow, botUndelivered on end, onOwnerDelivered)", async () => {
    const qDir = mkdtempSync(join(tmpdir(), "answershadow-jq-"));
    const undelivered: Array<{ kind?: string; shadowLine?: string }> = [];
    const deliveredOwners: Array<{ channelId: string; messageIds: string[]; afterId: string }> = [];
    try {
      const q = new PaneJobQueue({
        file: join(qDir, "queue.json"),
        herdr: async () => ({ code: 1, out: "" }),
        readTail: () => null,
        fileSize: () => 0,
        jobLive: async () => false,
        editNote: async () => {},
        latestAfter: async () => null,
        runNormally: async () => {
          throw new Error("shadow nudge must never runNormally");
        },
        botUndelivered: async (it) => {
          undelivered.push({ kind: it.kind, shadowLine: it.shadowLine });
        },
        onOwnerDelivered: (info) => deliveredOwners.push(info),
        log: () => {},
      });

      // Shadow nudge queues when pane has no owner item
      expect(
        q.add("pane-1", {
          messageId: "m1",
          channelId: "ch1",
          noteId: null,
          url: "https://discord.com/channels/1/2/3",
          text: buildNudgePrompt(VALID_ASK, { verdict: "unrelated", confidence: 0.9, ms: 20 }),
          bot: true,
          kind: "shadow",
          shadowLine: "shadow: unrelated 0.9, needs check",
        }),
      ).toBe(true);
      // Duplicate shadow nudge for same reply is rejected
      expect(
        q.add("pane-1", {
          messageId: "m1",
          channelId: "ch1",
          noteId: null,
          url: "https://discord.com/channels/1/2/3",
          text: "second",
          bot: true,
          kind: "shadow",
        }),
      ).toBe(false);
      // Ended pane fires botUndelivered with shadowLine
      await q.tick();
      expect(undelivered).toEqual([{ kind: "shadow", shadowLine: "shadow: unrelated 0.9, needs check" }]);

      // Ask bounce replaces a waiting shadow nudge for the same reply
      expect(
        q.add("pane-2", {
          messageId: "m2",
          channelId: "ch2",
          noteId: null,
          url: "https://discord.com/channels/1/2/4",
          text: "shadow prompt",
          bot: true,
          kind: "shadow",
        }),
      ).toBe(true);
      expect(
        q.add("pane-2", {
          messageId: "m2",
          channelId: "ch2",
          noteId: null,
          url: "https://discord.com/channels/1/2/4",
          text: "ask bounce",
          bot: true,
          kind: "ask",
        }),
      ).toBe(true);
      expect(q.queues.get("pane-2")?.items.map((x) => x.kind)).toEqual(["ask"]);
      expect(q.dropBot("pane-2")).toBe(1);

      // Shadow nudge is rejected when an owner item is already waiting
      expect(
        q.add("pane-3", {
          messageId: "owner-1",
          channelId: "ch3",
          noteId: null,
          url: "https://discord.com/channels/1/2/5",
          text: "owner question",
        }),
      ).toBe(true);
      expect(
        q.add("pane-3", {
          messageId: "reply-0",
          channelId: "ch3",
          noteId: null,
          url: "https://discord.com/channels/1/2/6",
          text: "shadow nudge",
          bot: true,
          kind: "shadow",
        }),
      ).toBe(false);
      expect(deliveredOwners).toEqual([]);
    } finally {
      rmSync(qDir, { recursive: true, force: true });
    }
  });
});

describe("answershadow: end-to-end local decisions server + fake fm CLI + anti-recursion", () => {
  let server: Bun.Server<undefined>;
  let decisionsCalls = 0;
  let tmpDir: string;
  let fmLogPath: string;
  let fakeFmPath: string;
  let itemsPath: string;
  let runningPath: string;

  beforeAll(() => {
    server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        decisionsCalls++;
        const body = (await req.json()) as { state?: { final_answer?: string } };
        const ans = body.state?.final_answer ?? "";
        if (ans.includes("47821")) {
          return Response.json({ answers: { verdict: { choice: "answered", confidence: 0.92 } } });
        }
        if (ans.includes("weak-confidence")) {
          return Response.json({ answers: { verdict: { choice: "partial", confidence: 0.59 } } });
        }
        return Response.json({ answers: { verdict: { choice: "unrelated", confidence: 0.91 } } });
      },
    });
    tmpDir = mkdtempSync(join(tmpdir(), "answershadow-e2e-"));
    fmLogPath = join(tmpDir, "fm.log");
    fakeFmPath = join(tmpDir, "fm");
    itemsPath = join(tmpDir, "items.json");
    runningPath = join(tmpDir, "running.json");
    writeFileSync(
      fakeFmPath,
      `#!/usr/bin/env bash\necho "$FM_BY|$*" >> "${fmLogPath}"\n`,
      "utf8",
    );
    chmodSync(fakeFmPath, 0o755);
    writeFileSync(
      itemsPath,
      JSON.stringify({
        items: [
          { id: "card-active", s: "running", job: "pane-42" },
          { id: "card-waiting", s: "waiting", job: "pane-99" },
          { id: "card-open", s: "open", job: "pane-98" },
          { id: "card-done", s: "done", job: "pane-97" },
        ],
      }),
    );
    writeFileSync(runningPath, JSON.stringify({ jobs: [{ id: "pane-42", tab: "card-active" }] }));
  });

  afterAll(() => {
    server.stop(true);
    rmSync(tmpDir, { recursive: true, force: true });
  });

  test("right answer -> answered badge, 1 decisions call, 0 nudges, 0 bot runs", async () => {
    decisionsCalls = 0;
    const edits: string[] = [];
    const nudges: string[] = [];
    const logs: string[] = [];
    const cap = new ShadowNudgeCap();

    const out = await runAnswerShadow({
      config: { enabled: true, minConfidence: 0.6, nudge: true, timeoutMs: 4_000 },
      runKey: "ch-scratch:msg-1",
      channelId: "ch-scratch",
      askText: VALID_ASK,
      answerText: VALID_ANSWER,
      answerContent: VALID_ANSWER,
      skip: { channelId: "ch-scratch" },
      judgeOpts: {
        endpoint: `http://127.0.0.1:${server.port}/api/alpha/decisions`,
        keyFn: async () => "local-test-key",
        log: (s) => logs.push(s),
      },
      nudgeCap: cap,
      editAnswer: async (next) => {
        edits.push(next);
      },
      nudge: async (p) => {
        nudges.push(p);
        return "sent";
      },
      log: (s) => logs.push(s),
    });

    expect(out.status).toBe("ok");
    expect(decisionsCalls).toBe(1);
    expect(nudges.length).toBe(0);
    expect(edits).toEqual([`${VALID_ANSWER}\n-# 🙋 JEV: answered (0.9)`]);
    expect(logs.some((l) => l.includes("[1 decisions call, 0 bot runs]"))).toBe(true);
  });

  test("low-confidence miss (0.59 < 0.6) edits badge as (0.5), does NOT nudge or touch card", async () => {
    decisionsCalls = 0;
    const edits: string[] = [];
    let nudged = false;
    let cardTouched = false;
    const ans = "This is a weak-confidence partial response that mentions the bot loosely.";
    const out = await runAnswerShadow({
      config: { enabled: true, minConfidence: 0.6, nudge: true, timeoutMs: 4_000 },
      runKey: "ch-scratch:msg-low",
      channelId: "ch-scratch",
      askText: VALID_ASK,
      answerText: ans,
      answerContent: ans,
      skip: { channelId: "ch-scratch" },
      judgeOpts: {
        endpoint: `http://127.0.0.1:${server.port}/api/alpha/decisions`,
        keyFn: async () => "local-test-key",
      },
      nudgeCap: new ShadowNudgeCap(),
      editAnswer: async (next) => {
        edits.push(next);
      },
      nudge: async () => {
        nudged = true;
        return "sent";
      },
      recordCard: async () => {
        cardTouched = true;
      },
    });
    expect(out.status).toBe("ok");
    expect(nudged).toBe(false);
    expect(cardTouched).toBe(false);
    expect(edits).toEqual([`${ans}\n-# 🙋 JEV: partial (0.5)`]);
  });

  test("unrelated answer -> unrelated badge, exactly 1 nudge, card status written, zero recursion on nudge turn", async () => {
    decisionsCalls = 0;
    writeFileSync(fmLogPath, "", "utf8");
    const edits: string[] = [];
    const nudges: string[] = [];
    const cap = new ShadowNudgeCap();
    const wrongAnswer = "Here is a recipe for sourdough bread: mix flour, water, salt, and starter overnight.";

    const first = await runAnswerShadow({
      config: { enabled: true, minConfidence: 0.6, nudge: true, timeoutMs: 4_000 },
      runKey: "ch-scratch:msg-2",
      channelId: "ch-scratch",
      askText: VALID_ASK,
      answerText: wrongAnswer,
      answerContent: wrongAnswer,
      skip: { channelId: "ch-scratch" },
      judgeOpts: {
        endpoint: `http://127.0.0.1:${server.port}/api/alpha/decisions`,
        keyFn: async () => "local-test-key",
      },
      nudgeCap: cap,
      editAnswer: async (next) => {
        edits.push(next);
      },
      nudge: async (p) => {
        nudges.push(p);
        return "sent";
      },
      recordCard: async (r, outcome, markNeedsCheck) => {
        await recordShadowCard({
          paneId: "pane-42",
          note: formatShadowCardNote(r, outcome),
          markNeedsCheck,
          itemsFile: itemsPath,
          runningFile: runningPath,
          fmBin: fakeFmPath,
        });
      },
    });

    expect(first.status).toBe("miss");
    expect(first.status === "miss" && first.nudged).toBe(true);
    expect(decisionsCalls).toBe(1);
    expect(nudges.length).toBe(1);
    expect(nudges[0]).toContain("unrelated");
    expect(edits).toEqual([`${wrongAnswer}\n-# 🙋 JEV: unrelated (0.9)`]);

    const fmLines = readFileSync(fmLogPath, "utf8").trim().split("\n");
    expect(fmLines).toEqual(["answer-shadow|status card-active shadow: unrelated 0.9, nudged once"]);

    // Nudge turn's own answer must NEVER trigger another decisions call or nudge (no recursion)
    const onNudgeTurn = await runAnswerShadow({
      config: { enabled: true, minConfidence: 0.6, nudge: true, timeoutMs: 4_000 },
      runKey: "ch-scratch:msg-2",
      channelId: "ch-scratch",
      askText: nudges[0]!,
      answerText: VALID_ANSWER,
      answerContent: VALID_ANSWER,
      skip: { channelId: "ch-scratch", isNudgeTurn: true, isAutoTurn: true },
      judgeOpts: {
        endpoint: `http://127.0.0.1:${server.port}/api/alpha/decisions`,
        keyFn: async () => "local-test-key",
      },
      nudgeCap: cap,
      editAnswer: async () => {
        throw new Error("should not edit on nudge turn");
      },
      nudge: async () => {
        throw new Error("should not nudge on nudge turn");
      },
    });
    expect(onNudgeTurn).toEqual({ status: "skipped", reason: "nudge-turn" });
    expect(decisionsCalls).toBe(1);

    // Even if invoked again for the same runKey without isNudgeTurn, nudge cap blocks a second nudge
    const secondTry = await runAnswerShadow({
      config: { enabled: true, minConfidence: 0.6, nudge: true, timeoutMs: 4_000 },
      runKey: "ch-scratch:msg-2",
      channelId: "ch-scratch",
      askText: VALID_ASK,
      answerText: wrongAnswer,
      answerContent: wrongAnswer,
      skip: { channelId: "ch-scratch" },
      judgeOpts: {
        endpoint: `http://127.0.0.1:${server.port}/api/alpha/decisions`,
        keyFn: async () => "local-test-key",
      },
      nudgeCap: cap,
      editAnswer: async () => {},
      nudge: async () => {
        nudges.push("should-not-happen");
        return "sent";
      },
    });
    expect(secondTry.status).toBe("miss");
    expect(secondTry.status === "miss" && secondTry.outcome).toBe("nudge capped");
    expect(nudges.length).toBe(1);
  });

  test("config.nudge=false records 'nudge off' and skips nudge; 'skipped' nudge never downgrades live card", async () => {
    writeFileSync(fmLogPath, "", "utf8");
    const wrongAnswer = "The weather tomorrow looks partly cloudy with a light breeze from the west.";
    const nudgeOff = await runAnswerShadow({
      config: { enabled: true, minConfidence: 0.6, nudge: false, timeoutMs: 4_000 },
      runKey: "ch-scratch:msg-off",
      channelId: "ch-scratch",
      askText: VALID_ASK,
      answerText: wrongAnswer,
      answerContent: wrongAnswer,
      skip: { channelId: "ch-scratch" },
      judgeOpts: {
        endpoint: `http://127.0.0.1:${server.port}/api/alpha/decisions`,
        keyFn: async () => "local-test-key",
      },
      nudgeCap: new ShadowNudgeCap(),
      editAnswer: async () => {},
      nudge: async () => {
        throw new Error("should not call nudge when config.nudge is false");
      },
      recordCard: async (r, outcome, markNeedsCheck) => {
        await recordShadowCard({
          paneId: "pane-42",
          note: formatShadowCardNote(r, outcome),
          markNeedsCheck,
          itemsFile: itemsPath,
          runningFile: runningPath,
          fmBin: fakeFmPath,
        });
      },
    });
    expect(nudgeOff.status).toBe("miss");
    expect(nudgeOff.status === "miss" && nudgeOff.outcome).toBe("nudge off");
    expect(readFileSync(fmLogPath, "utf8").trim().split("\n")).toEqual([
      "answer-shadow|status card-active shadow: unrelated 0.9, nudge off",
    ]);

    // Live pane nudge skipped (e.g. stale replySeq or waiting owner item) does NOT mark partial needs check
    writeFileSync(fmLogPath, "", "utf8");
    const skipped = await runAnswerShadow({
      config: { enabled: true, minConfidence: 0.6, nudge: true, timeoutMs: 4_000 },
      runKey: "ch-scratch:msg-skip",
      channelId: "ch-scratch",
      askText: VALID_ASK,
      answerText: wrongAnswer,
      answerContent: wrongAnswer,
      skip: { channelId: "ch-scratch" },
      judgeOpts: {
        endpoint: `http://127.0.0.1:${server.port}/api/alpha/decisions`,
        keyFn: async () => "local-test-key",
      },
      nudgeCap: new ShadowNudgeCap(),
      editAnswer: async () => {},
      nudge: async () => "skipped",
      recordCard: async (r, outcome, markNeedsCheck) => {
        await recordShadowCard({
          paneId: "pane-42",
          note: formatShadowCardNote(r, outcome),
          markNeedsCheck,
          itemsFile: itemsPath,
          runningFile: runningPath,
          fmBin: fakeFmPath,
        });
      },
    });
    expect(skipped.status).toBe("miss");
    expect(skipped.status === "miss" && skipped.outcome).toBe("nudge skipped");
    expect(readFileSync(fmLogPath, "utf8").trim().split("\n")).toEqual([
      "answer-shadow|status card-active shadow: unrelated 0.9, nudge skipped",
    ]);
  });

  test("ended run -> CAS --from partial 'needs check', excludes done cards, never clobbers waiting/open cards", async () => {
    writeFileSync(fmLogPath, "", "utf8");
    const cap = new ShadowNudgeCap();
    const wrongAnswer = "The weather tomorrow looks partly cloudy with a light breeze from the west.";

    const ended = await runAnswerShadow({
      config: { enabled: true, minConfidence: 0.6, nudge: true, timeoutMs: 4_000 },
      runKey: "ch-scratch:msg-3",
      channelId: "ch-scratch",
      askText: VALID_ASK,
      answerText: wrongAnswer,
      answerContent: wrongAnswer,
      skip: { channelId: "ch-scratch" },
      judgeOpts: {
        endpoint: `http://127.0.0.1:${server.port}/api/alpha/decisions`,
        keyFn: async () => "local-test-key",
      },
      nudgeCap: cap,
      editAnswer: async () => {},
      nudge: async () => "ended", // run already ended
      recordCard: async (r, outcome, markNeedsCheck) => {
        await recordShadowCard({
          paneId: "pane-42",
          note: formatShadowCardNote(r, outcome),
          markNeedsCheck,
          itemsFile: itemsPath,
          runningFile: runningPath,
          fmBin: fakeFmPath,
        });
      },
    });

    expect(ended.status).toBe("miss");
    expect(ended.status === "miss" && ended.outcome).toBe("needs check");
    expect(readFileSync(fmLogPath, "utf8").trim().split("\n")).toEqual([
      "answer-shadow|status card-active shadow: unrelated 0.9, needs check",
      "answer-shadow|set card-active partial --from running,partial,planned,backlog needs check · shadow: unrelated 0.9, needs check",
    ]);

    // Done cards matched via tab or cardId are never resolved or reopened
    expect(
      resolveShadowCardIds({ tab: "card-done", cardId: "card-done", itemsFile: itemsPath, runningFile: runningPath }).ids,
    ).toEqual([]);

    // Waiting and open cards get status line only, never fm set
    writeFileSync(fmLogPath, "", "utf8");
    await recordShadowCard({
      paneId: "pane-99",
      note: "shadow: unrelated 0.9, needs check",
      markNeedsCheck: true,
      itemsFile: itemsPath,
      runningFile: runningPath,
      fmBin: fakeFmPath,
    });
    await recordShadowCard({
      paneId: "pane-98",
      note: "shadow: unrelated 0.9, needs check",
      markNeedsCheck: true,
      itemsFile: itemsPath,
      runningFile: runningPath,
      fmBin: fakeFmPath,
    });
    expect(readFileSync(fmLogPath, "utf8").trim().split("\n")).toEqual([
      "answer-shadow|status card-waiting shadow: unrelated 0.9, needs check",
      "answer-shadow|status card-open shadow: unrelated 0.9, needs check",
    ]);

    // CAS exit code 3 (card moved) is treated as a clean no-op without logging an error
    const logs: string[] = [];
    const touched = await recordShadowCard({
      paneId: "pane-42",
      note: "shadow: unrelated 0.9, needs check",
      markNeedsCheck: true,
      itemsFile: itemsPath,
      runningFile: runningPath,
      execFm: async (_bin, args) => {
        if (args[0] === "set") throw Object.assign(new Error("card moved"), { code: 3 });
      },
      log: (s) => logs.push(s),
    });
    expect(touched).toEqual(["card-active"]);
    expect(logs).toEqual([]);
  });

  test("advisor re-ask: miss triggers advisor turn once, skips plain nudge, records card status, zero recursion", async () => {
    writeFileSync(fmLogPath, "", "utf8");
    const callsBefore = decisionsCalls;
    const cap = new ShadowNudgeCap();
    const wrongAnswer = "The weather tomorrow looks partly cloudy with a light breeze from the west.";
    const edits: string[] = [];
    const advisorPrompts: string[] = [];
    const plainNudges: string[] = [];

    const miss = await runAnswerShadow({
      config: { enabled: true, minConfidence: 0.6, nudge: true, advisorReask: true, timeoutMs: 4_000 },
      runKey: "ch-adv:msg-1",
      channelId: "ch-adv",
      askText: VALID_ASK,
      answerText: wrongAnswer,
      answerContent: wrongAnswer,
      skip: { channelId: "ch-adv" },
      judgeOpts: {
        endpoint: `http://127.0.0.1:${server.port}/api/alpha/decisions`,
        keyFn: async () => "local-test-key",
      },
      nudgeCap: cap,
      editAnswer: async (next) => {
        edits.push(next);
      },
      advisorReask: async (prompt) => {
        advisorPrompts.push(prompt);
        return "sent";
      },
      nudge: async (prompt) => {
        plainNudges.push(prompt);
        return "sent";
      },
      recordCard: async (r, outcome, markNeedsCheck) => {
        await recordShadowCard({
          paneId: "pane-42",
          note: formatShadowCardNote(r, outcome),
          markNeedsCheck,
          itemsFile: itemsPath,
          runningFile: runningPath,
          fmBin: fakeFmPath,
        });
      },
    });

    expect(miss.status).toBe("miss");
    if (miss.status === "miss") {
      expect(miss.nudged).toBe(true);
      expect(miss.advisorReasked).toBe(true);
      expect(miss.outcome).toBe("advisor re-asked once");
    }
    expect(decisionsCalls - callsBefore).toBe(1);
    expect(edits).toEqual([`${wrongAnswer}\n-# 🙋 JEV: unrelated (0.9)`]);
    expect(advisorPrompts.length).toBe(1);
    expect(advisorPrompts[0]).toContain(SHADOW_ADVISOR_PREFIX);
    expect(advisorPrompts[0]).toContain(VALID_ASK);
    expect(advisorPrompts[0]).toContain(wrongAnswer);
    expect(plainNudges).toEqual([]);
    expect(readFileSync(fmLogPath, "utf8").trim().split("\n")).toEqual([
      "answer-shadow|status card-active shadow: unrelated 0.9, advisor re-asked once",
    ]);

    // Anti-recursion: the advisor re-ask turn's own answer is skipped (0 extra decisions calls), even without in-memory flag
    const reaskTurn = await runAnswerShadow({
      config: { enabled: true, minConfidence: 0.6, nudge: true, advisorReask: true, timeoutMs: 4_000 },
      runKey: "ch-adv:msg-1-reply",
      channelId: "ch-adv",
      askText: advisorPrompts[0]!,
      answerText: VALID_ANSWER,
      answerContent: VALID_ANSWER,
      skip: { channelId: "ch-adv" },
      judgeOpts: {
        endpoint: `http://127.0.0.1:${server.port}/api/alpha/decisions`,
        keyFn: async () => "local-test-key",
      },
      nudgeCap: cap,
      advisorReask: async () => {
        throw new Error("should never recurse into advisorReask");
      },
      nudge: async () => {
        throw new Error("should never recurse into nudge");
      },
    });
    expect(reaskTurn).toEqual({ status: "skipped", reason: "nudge-turn" });
    expect(decisionsCalls - callsBefore).toBe(1);

    // Second miss on the same runKey is capped (0 further advisor or nudge calls)
    const capped = await runAnswerShadow({
      config: { enabled: true, minConfidence: 0.6, nudge: true, advisorReask: true, timeoutMs: 4_000 },
      runKey: "ch-adv:msg-1",
      channelId: "ch-adv",
      askText: VALID_ASK,
      answerText: wrongAnswer,
      answerContent: wrongAnswer,
      skip: { channelId: "ch-adv" },
      judgeOpts: {
        endpoint: `http://127.0.0.1:${server.port}/api/alpha/decisions`,
        keyFn: async () => "local-test-key",
      },
      nudgeCap: cap,
      advisorReask: async () => {
        advisorPrompts.push("should-not-run");
        return "sent";
      },
      nudge: async () => {
        plainNudges.push("should-not-run");
        return "sent";
      },
    });
    expect(capped.status).toBe("miss");
    if (capped.status === "miss") {
      expect(capped.outcome).toBe("nudge capped");
      expect(capped.advisorReasked).toBe(false);
      expect(capped.nudged).toBe(false);
    }
    expect(advisorPrompts.length).toBe(1);
    expect(plainNudges.length).toBe(0);
  });

  test("advisor re-ask fallback, config.advisorReask=false, ended, skipped, and error handling", async () => {
    writeFileSync(fmLogPath, "", "utf8");
    const wrongAnswer = "The weather tomorrow looks partly cloudy with a light breeze from the west.";

    // 1. advisorReask returns "fallback" -> falls through to plain nudge inside the same single cap slot
    const nudges: string[] = [];
    const fb = await runAnswerShadow({
      config: { enabled: true, minConfidence: 0.6, nudge: true, advisorReask: true, timeoutMs: 4_000 },
      runKey: "ch-adv:fb",
      channelId: "ch-adv",
      askText: VALID_ASK,
      answerText: wrongAnswer,
      answerContent: wrongAnswer,
      skip: { channelId: "ch-adv" },
      judgeOpts: {
        endpoint: `http://127.0.0.1:${server.port}/api/alpha/decisions`,
        keyFn: async () => "local-test-key",
      },
      nudgeCap: new ShadowNudgeCap(),
      advisorReask: async () => "fallback",
      nudge: async (prompt) => {
        nudges.push(prompt);
        return "sent";
      },
      recordCard: async (r, outcome, markNeedsCheck) => {
        await recordShadowCard({
          paneId: "pane-42",
          note: formatShadowCardNote(r, outcome),
          markNeedsCheck,
          itemsFile: itemsPath,
          runningFile: runningPath,
          fmBin: fakeFmPath,
        });
      },
    });
    expect(fb.status).toBe("miss");
    if (fb.status === "miss") {
      expect(fb.advisorReasked).toBe(false);
      expect(fb.nudged).toBe(true);
      expect(fb.outcome).toBe("nudged once");
    }
    expect(nudges.length).toBe(1);
    expect(nudges[0]).toContain(SHADOW_NUDGE_PREFIX);
    expect(readFileSync(fmLogPath, "utf8").trim().split("\n")).toEqual([
      "answer-shadow|status card-active shadow: unrelated 0.9, nudged once",
    ]);

    // 2. config.advisorReask=false skips advisorReask and calls plain nudge directly
    let advCalled = 0;
    const advOff = await runAnswerShadow({
      config: { enabled: true, minConfidence: 0.6, nudge: true, advisorReask: false, timeoutMs: 4_000 },
      runKey: "ch-adv:off",
      channelId: "ch-adv",
      askText: VALID_ASK,
      answerText: wrongAnswer,
      answerContent: wrongAnswer,
      skip: { channelId: "ch-adv" },
      judgeOpts: {
        endpoint: `http://127.0.0.1:${server.port}/api/alpha/decisions`,
        keyFn: async () => "local-test-key",
      },
      nudgeCap: new ShadowNudgeCap(),
      advisorReask: async () => {
        advCalled++;
        return "sent";
      },
      nudge: async () => "sent",
    });
    expect(advCalled).toBe(0);
    expect(advOff.status === "miss" && advOff.outcome).toBe("nudged once");
    expect(advOff.status === "miss" && advOff.advisorReasked).toBe(false);

    // 3. advisorReask returns "ended" -> marks partial needs check and does NOT call plain nudge
    writeFileSync(fmLogPath, "", "utf8");
    let plainCalled = 0;
    const ended = await runAnswerShadow({
      config: { enabled: true, minConfidence: 0.6, nudge: true, advisorReask: true, timeoutMs: 4_000 },
      runKey: "ch-adv:ended",
      channelId: "ch-adv",
      askText: VALID_ASK,
      answerText: wrongAnswer,
      answerContent: wrongAnswer,
      skip: { channelId: "ch-adv" },
      judgeOpts: {
        endpoint: `http://127.0.0.1:${server.port}/api/alpha/decisions`,
        keyFn: async () => "local-test-key",
      },
      nudgeCap: new ShadowNudgeCap(),
      advisorReask: async () => "ended",
      nudge: async () => {
        plainCalled++;
        return "sent";
      },
      recordCard: async (r, outcome, markNeedsCheck) => {
        await recordShadowCard({
          paneId: "pane-42",
          note: formatShadowCardNote(r, outcome),
          markNeedsCheck,
          itemsFile: itemsPath,
          runningFile: runningPath,
          fmBin: fakeFmPath,
        });
      },
    });
    expect(plainCalled).toBe(0);
    expect(ended.status === "miss" && ended.outcome).toBe("needs check");
    expect(readFileSync(fmLogPath, "utf8").trim().split("\n")).toEqual([
      "answer-shadow|status card-active shadow: unrelated 0.9, needs check",
      "answer-shadow|set card-active partial --from running,partial,planned,backlog needs check · shadow: unrelated 0.9, needs check",
    ]);

    // 4. advisorReask throws -> logged, treated as "nudge skipped" (never throws, never downgrades card, never double-sends)
    const logs: string[] = [];
    const errored = await runAnswerShadow({
      config: { enabled: true, minConfidence: 0.6, nudge: true, advisorReask: true, timeoutMs: 4_000 },
      runKey: "ch-adv:err",
      channelId: "ch-adv",
      askText: VALID_ASK,
      answerText: wrongAnswer,
      answerContent: wrongAnswer,
      skip: { channelId: "ch-adv" },
      judgeOpts: {
        endpoint: `http://127.0.0.1:${server.port}/api/alpha/decisions`,
        keyFn: async () => "local-test-key",
      },
      nudgeCap: new ShadowNudgeCap(),
      advisorReask: async () => {
        throw new Error("boom");
      },
      nudge: async () => {
        plainCalled++;
        return "sent";
      },
      log: (s) => logs.push(s),
    });
    expect(plainCalled).toBe(0);
    expect(errored.status === "miss" && errored.outcome).toBe("nudge skipped");
    expect(logs.some((l) => l.includes("advisor re-ask failed (boom)"))).toBe(true);

    // 5. config.nudge=false with config.advisorReask=true disables BOTH advisorReask and plain nudge
    let bothCalled = 0;
    const nudgeOffAdvOn = await runAnswerShadow({
      config: { enabled: true, minConfidence: 0.6, nudge: false, advisorReask: true, timeoutMs: 4_000 },
      runKey: "ch-adv:nudge-off",
      channelId: "ch-adv",
      askText: VALID_ASK,
      answerText: wrongAnswer,
      answerContent: wrongAnswer,
      skip: { channelId: "ch-adv" },
      judgeOpts: {
        endpoint: `http://127.0.0.1:${server.port}/api/alpha/decisions`,
        keyFn: async () => "local-test-key",
      },
      nudgeCap: new ShadowNudgeCap(),
      advisorReask: async () => {
        bothCalled++;
        return "sent";
      },
      nudge: async () => {
        bothCalled++;
        return "sent";
      },
    });
    expect(bothCalled).toBe(0);
    expect(nudgeOffAdvOn.status === "miss" && nudgeOffAdvOn.outcome).toBe("nudge off");
  });
});

describe("answershadow: advisor config parsing, eligibility firewall, prompt redaction, and turn CLI flags", () => {
  test("parseOmpAdvisorConfigText parses modelRoles.advisor and advisor.enabled without leaking nested sections", () => {
    const yaml = `
setupVersion: 3
modelRoles:
  default: antigravity-cli/gemini-4-neon
  advisor: "anthropic/claude-opus-5-5:high" # advisor role
defaultThinkingLevel: auto
advisor:
  enabled: true
  nested:
    enabled: false
retry:
  fallbackChains:
    default:
      - antigravity-cli/gemini-4-neon
    advisor:
      - openai-codex/gpt-5
`;
    const cfg = parseOmpAdvisorConfigText(yaml);
    expect(cfg.model).toBe("antigravity-cli/gemini-4-neon");
    expect(cfg.rawAdvisor).toBe("anthropic/claude-opus-5-5:high");
    expect(cfg.advisorModel).toBe("anthropic/claude-opus-5-5");
    expect(cfg.advisorThinking).toBe("high");
    expect(cfg.advisorEnabled).toBe(true);

    const disabled = parseOmpAdvisorConfigText("advisor:\n  enabled: false # omarchy-mac user choice\nmodelRoles:\n  advisor: antigravity-cli/gemini-4-neon:high\n");
    expect(disabled.advisorEnabled).toBe(false);
    expect(disabled.advisorModel).toBe("antigravity-cli/gemini-4-neon");
    expect(disabled.advisorThinking).toBe("high");

    // Flow-style YAML + UTF-8 BOM + YAML 1.1 boolean ("no") + sequence modelRoles.advisor
    const flowAndList = parseOmpAdvisorConfigText(
      "\uFEFFadvisor: { enabled: no }\nmodelRoles:\n  default: antigravity-cli/gemini-4-neon\n  advisor:\n    - openai-codex/gpt-5\n",
    );
    expect(flowAndList.advisorEnabled).toBe(false);
    expect(flowAndList.advisorInvalid).toBe(true);
    expect(flowAndList.rawAdvisor).toBeUndefined();

    // Non-scalar list modelRoles.advisor with advisor.enabled=true MUST fail closed (never treated as absent)
    const listEnabled = parseOmpAdvisorConfigText(
      "modelRoles:\n  default: antigravity-cli/gemini-4-neon\n  advisor:\n    - openai-codex/gpt-5\nadvisor:\n  enabled: true\n",
    );
    expect(listEnabled.advisorInvalid).toBe(true);
    expect(resolveAdvisorReaskTarget({ ompConfig: listEnabled })).toEqual({
      eligible: false,
      reason: "advisor-model-not-pooled",
    });
  });

  test("resolveAdvisorReaskTarget enforces isolation firewall, advisor.enabled=false, and pooled-only advisor models", () => {
    // Pooled default + pooled modelRoles.advisor with thinking suffix -> eligible
    expect(
      resolveAdvisorReaskTarget({
        channelModel: "antigravity-cli/gemini-4-neon",
        ompConfig: {
          model: "antigravity-cli/gemini-4-neon",
          rawAdvisor: "antigravity-cli/gemini-4-neon:high",
          advisorModel: "antigravity-cli/gemini-4-neon",
          advisorThinking: "high",
          advisorEnabled: true,
        },
      }),
    ).toEqual({
      eligible: true,
      model: "antigravity-cli/gemini-4-neon",
      thinking: "high",
      enableAdvisor: true,
    });

    // Pooled channel + advisor.enabled=true without modelRoles.advisor -> eligible on session model with --advisor
    expect(
      resolveAdvisorReaskTarget({
        channelModel: "anthropic/claude-sonnet-4-5",
        ompConfig: { model: "anthropic/claude-sonnet-4-5", advisorEnabled: true },
      }),
    ).toEqual({ eligible: true, enableAdvisor: true });

    // Host with advisor.enabled=false (e.g. omarchy-mac) -> never forces advisor back on
    expect(
      resolveAdvisorReaskTarget({
        channelModel: "antigravity-cli/gemini-4-neon",
        ompConfig: {
          model: "antigravity-cli/gemini-4-neon",
          rawAdvisor: "antigravity-cli/gemini-4-neon:high",
          advisorModel: "antigravity-cli/gemini-4-neon",
          advisorThinking: "high",
          advisorEnabled: false,
        },
      }),
    ).toEqual({ eligible: false, reason: "advisor-disabled" });

    // Isolated and small-context channel models NEVER escalate to pooled advisor
    for (const isolated of [
      "venice/venice-uncensored",
      "unrestricted/qwen3.8-27b-uncensored",
      "local-coder/qwen3",
      "openai-codex/gpt-5",
      "openrouter/anthropic/claude-opus-5-5",
    ]) {
      expect(
        resolveAdvisorReaskTarget({
          channelModel: isolated,
          ompConfig: {
            model: "antigravity-cli/gemini-4-neon",
            rawAdvisor: "antigravity-cli/gemini-4-neon:high",
            advisorModel: "antigravity-cli/gemini-4-neon",
            advisorThinking: "high",
            advisorEnabled: true,
          },
        }),
      ).toEqual({ eligible: false, reason: "isolated-model" });
    }
    expect(
      resolveAdvisorReaskTarget({
        channelModel: "  inkling/inkling-2-mini  ",
        ompConfig: {
          model: "antigravity-cli/gemini-4-neon",
          rawAdvisor: "antigravity-cli/gemini-4-neon:high",
          advisorModel: "antigravity-cli/gemini-4-neon",
          advisorEnabled: true,
        },
      }),
    ).toEqual({ eligible: false, reason: "small-context-model" });

    // Bare unprefixed model selectors and missing default model fail closed (positive pooled allow-list)
    for (const bare of ["qwen3", "venice-uncensored", "gpt-5", "inkling-2-mini"]) {
      expect(
        resolveAdvisorReaskTarget({
          channelModel: bare,
          ompConfig: {
            model: "antigravity-cli/gemini-4-neon",
            rawAdvisor: "antigravity-cli/gemini-4-neon:high",
            advisorModel: "antigravity-cli/gemini-4-neon",
            advisorEnabled: true,
          },
        }),
      ).toEqual({ eligible: false, reason: "isolated-model" });
    }
    expect(
      resolveAdvisorReaskTarget({
        ompConfig: {
          rawAdvisor: "antigravity-cli/gemini-4-neon:high",
          advisorModel: "antigravity-cli/gemini-4-neon",
          advisorEnabled: true,
        },
      }),
    ).toEqual({ eligible: false, reason: "isolated-model" });

    // Stored isolated session model (mirrored pane / /resume) blocks pooled advisor even with no channel override
    expect(
      resolveAdvisorReaskTarget({
        channelModel: undefined,
        storedModel: "venice/venice-uncensored",
        ompConfig: {
          model: "antigravity-cli/gemini-4-neon",
          rawAdvisor: "antigravity-cli/gemini-4-neon:high",
          advisorModel: "antigravity-cli/gemini-4-neon",
          advisorThinking: "high",
          advisorEnabled: true,
        },
      }),
    ).toEqual({ eligible: false, reason: "isolated-model" });
    expect(
      resolveAdvisorReaskTarget({
        channelModel: undefined,
        storedModel: "inkling/inkling-2-mini",
        ompConfig: {
          model: "antigravity-cli/gemini-4-neon",
          rawAdvisor: "antigravity-cli/gemini-4-neon:high",
          advisorModel: "antigravity-cli/gemini-4-neon",
          advisorEnabled: true,
        },
      }),
    ).toEqual({ eligible: false, reason: "small-context-model" });
    // Non-pooled modelRoles.advisor (Codex / OpenRouter / Venice) rejected
    for (const badAdvisor of ["openai-codex/gpt-5", "openrouter/anthropic/claude-opus-5-5", "venice/glm-5.2"]) {
      expect(
        resolveAdvisorReaskTarget({
          channelModel: "antigravity-cli/gemini-4-neon",
          ompConfig: {
            model: "antigravity-cli/gemini-4-neon",
            rawAdvisor: badAdvisor,
            advisorModel: badAdvisor,
            advisorEnabled: true,
          },
        }),
      ).toEqual({ eligible: false, reason: "advisor-model-not-pooled" });
    }

    // Unconfigured advisor -> ineligible
    expect(
      resolveAdvisorReaskTarget({
        channelModel: "antigravity-cli/gemini-4-neon",
        ompConfig: { model: "antigravity-cli/gemini-4-neon" },
      }),
    ).toEqual({ eligible: false, reason: "advisor-unconfigured" });

    // Reads from a real config.yml file on disk
    const dir = mkdtempSync(join(tmpdir(), "answershadow-cfg-"));
    try {
      const cfgPath = join(dir, "config.yml");
      writeFileSync(cfgPath, "modelRoles:\n  default: antigravity-cli/gemini-4-neon\n  advisor: anthropic/claude-opus-5-5:xhigh\nadvisor:\n  enabled: true\n", "utf8");
      expect(resolveAdvisorReaskTarget({ configFile: cfgPath })).toEqual({
        eligible: true,
        model: "anthropic/claude-opus-5-5",
        thinking: "xhigh",
        enableAdvisor: true,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("buildAdvisorReaskPrompt redacts secrets in ask and answer, caps length safely, and triggers skip guard", () => {
    const secretAsk = "Check sk-ant-api03-SECRETSECRETSECRETSECRETSECRET12345 " + "a".repeat(900);
    const secretAns = "Here is ghp_1234567890abcdefghijklmnopqrstuvwxyz1234 " + "b".repeat(900);
    const prompt = buildAdvisorReaskPrompt(secretAsk, secretAns, { verdict: "partial", confidence: 0.78, ms: 90 });
    expect(prompt.startsWith(SHADOW_ADVISOR_PREFIX)).toBe(true);
    expect(prompt).toContain('(0.7)');
    expect(prompt).not.toContain("sk-ant-api03-SECRET");
    expect(prompt).not.toContain("ghp_1234567890");
    expect(prompt.length).toBeLessThan(MAX_ADVISOR_EXCERPT_CHARS * 2 + 400);
    expect(shouldSkipShadow({ askText: prompt, answerText: VALID_ANSWER })).toBe("nudge-turn");
  });

  test("SessionCommands.runSettings({ forceAdvisor: true, ignorePin: true }) enables --advisor without mutating /mode or stealing /new|/resume pins", () => {
    const dir = mkdtempSync(join(tmpdir(), "answershadow-sc-"));
    try {
      const stateFile = join(dir, "session-state.json");
      const overlayDir = join(dir, "overlays");
      const pinnedResumeFile = join(dir, "pinned.jsonl");
      writeFileSync(pinnedResumeFile, "{}\n", "utf8");
      writeFileSync(
        stateFile,
        JSON.stringify({
          "ch-1": { mode: { advisor: false, extendedContext: true, effort: "low" }, pin: { fresh: true } },
          "ch-2": { pin: { file: pinnedResumeFile } },
        }),
        "utf8",
      );
      const sc = new SessionCommands({
        ownerId: "owner-1",
        ompBin: "omp",
        stateFile,
        overlayDir,
        resolve: () => "unused",
        busy: () => false,
        runTurn: async () => {},
        jobs: () => [],
        stopJob: () => "ok",
        sessionDirFor: () => dir,
        log: () => {},
      });

      // Normal turn respects /mode advisor: false and sees pending /new pin
      const normal = sc.runSettings("ch-1", false);
      expect(normal.extraArgs).not.toContain("--advisor");
      expect(normal.fresh).toBe(true);
      const normalCfgIdx = normal.extraArgs.indexOf("--config");
      expect(normalCfgIdx).toBeGreaterThan(-1);
      expect(readFileSync(normal.extraArgs[normalCfgIdx + 1]!, "utf8")).toContain("enabled: false");

      // Advisor re-ask turn enables --advisor, strips advisor-off from separate overlay, preserves extendedContext,
      // and ignores pending /new and /resume pins so the re-ask continues the SAME session
      const forced = sc.runSettings("ch-1", false, { forceAdvisor: true, ignorePin: true });
      expect(forced.extraArgs).toContain("--advisor");
      expect(forced.fresh).toBe(false);
      expect(forced.resumeFile).toBeUndefined();
      const forcedCfgIdx = forced.extraArgs.indexOf("--config");
      expect(forcedCfgIdx).toBeGreaterThan(-1);
      const forcedOverlayPath = forced.extraArgs[forcedCfgIdx + 1]!;
      expect(forcedOverlayPath).toContain("ch-1-advisor");
      const forcedOverlay = readFileSync(forcedOverlayPath, "utf8");
      expect(forcedOverlay).not.toContain("enabled: false");
      expect(forcedOverlay).toContain("extendedContext: true");

      const forcedResume = sc.runSettings("ch-2", false, { forceAdvisor: true, ignorePin: true });
      expect(forcedResume.resumeFile).toBeUndefined();
      expect(sc.runSettings("ch-2", false).resumeFile).toBe(pinnedResumeFile);

      // Verify one-turn effort override + ompArgs argv cleanly sets advisor model, --advisor, and --thinking high,
      // logs "advisor re-ask" reason, and subsequent normal turn resets back to --thinking auto when /mode has no effort
      const effort1 = resolveEffortArgs({
        base: forced.extraArgs,
        asked: "high",
        askedReason: "advisor re-ask",
        isolated: false,
        hadTurnOverride: false,
      });
      expect(effort1.nextTurnOverride).toBe(true);
      expect(effort1.reason).toBe("advisor re-ask");
      const argv = ompArgs("ch-1", "re-ask prompt", true, undefined, "antigravity-cli/gemini-4-neon", effort1.args);
      expect(argv).toContain("--model");
      expect(argv[argv.indexOf("--model") + 1]).toBe("antigravity-cli/gemini-4-neon");
      expect(argv).toContain("--advisor");
      expect(argv.filter((a) => a === "--thinking").length).toBe(1);
      expect(argv[argv.indexOf("--thinking") + 1]).toBe("high");
      expect(argv).toContain("--continue");

      const resetTurn = resolveEffortArgs({ base: [], asked: null, isolated: false, hadTurnOverride: effort1.nextTurnOverride });
      expect(resetTurn.args).toEqual(["--thinking", "auto"]);
      expect(resetTurn.nextTurnOverride).toBe(false);

      // Next normal turn still sees untouched /mode (advisor: false) and untouched /new pin
      const after = sc.runSettings("ch-1", false);
      expect(after.extraArgs).not.toContain("--advisor");
      expect(after.fresh).toBe(true);
      const afterCfgIdx = after.extraArgs.indexOf("--config");
      expect(readFileSync(after.extraArgs[afterCfgIdx + 1]!, "utf8")).toContain("enabled: false");

      // Isolated channels completely ignore forceAdvisor
      const iso = sc.runSettings("ch-1", true, { forceAdvisor: true, ignorePin: true });
      expect(iso.extraArgs).not.toContain("--advisor");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
