import { describe, expect, test } from "bun:test";
import { endEvent, jobTransition } from "../../src/jobs/jobstate.ts";
import { healedJobs } from "../../src/board/masterqueue.ts";
import { DEFAULT_RATE_LIMIT_WAIT_MS, MAX_RATE_LIMIT_WAIT_MS, rateLimitLine, rateLimitUntil, RateLimited } from "../../src/providers/ratelimit.ts";
import { JobQueue } from "../../src/jobs/queue.ts";

const NOW = Date.parse("2026-11-15T22:19:00Z");

describe("card autocontinue-fable-429: rate limit is a wait", () => {
  test("non-rate-limit errors are not waits", () => {
    expect(rateLimitUntil("overloaded_error 529", NOW)).toBeNull();
    expect(rateLimitUntil("ECONNRESET", NOW)).toBeNull();
  });
  test("retry-after seconds", () => {
    expect(rateLimitUntil('429 {"type":"rate_limit_error"} retry-after: 600', NOW)).toBe(NOW + 600_000);
  });
  test("reset time", () => {
    expect(rateLimitUntil("429 rate_limit_error; resets at 2026-11-16T01:00:00Z", NOW)).toBe(Date.parse("2026-11-16T01:00:00Z"));
  });
  test("no hint: default wait; capped at the maximum", () => {
    expect(rateLimitUntil("429 rate_limit_error", NOW)).toBe(NOW + DEFAULT_RATE_LIMIT_WAIT_MS);
    expect(rateLimitUntil("429 retry-after: 999999", NOW)).toBe(NOW + MAX_RATE_LIMIT_WAIT_MS);
  });
  test("status line", () => {
    expect(rateLimitLine(Date.parse("2026-11-15T23:05:00Z"))).toBe("waiting: rate limit until 18:05");
  });
  test("a RateLimited run ends stopped, never failed", () => {
    expect(jobTransition("running", endEvent(undefined, new RateLimited(NOW)))).toBe("stopped");
    expect(jobTransition("running", endEvent(undefined, new Error("x")))).toBe("failed");
  });
  test("simulated 429 through the queue records no failed row", async () => {
    const states: string[] = [];
    const q = new JobQueue<unknown>(1);
    q.onSettled = (j) => states.push(j.state);
    const { promise, resolve } = Promise.withResolvers<string>();
    q.enqueue({ key: "k", label: "automatic continue", preview: "", run: async () => { throw new RateLimited(NOW + 60_000); }, onDone: (_r, err, st) => { expect(err).toBeInstanceOf(RateLimited); resolve(st); } });
    expect(await promise).toBe("stopped");
    expect(states).not.toContain("failed");
  });
});

describe("healedJobs: linkless failed runs", () => {
  test("a later ok run in the same channel heals a linkless failed run", () => {
    const h = healedJobs([], [
      { id: 1, channelId: "c", state: "failed", at: 1 },
      { id: 2, channelId: "c", state: "done", at: 2 },
    ]);
    expect(h.has(1)).toBe(true);
  });
  test("a later live run heals it too", () => {
    expect(healedJobs([{ id: 5, channelId: "c" }], [{ id: 1, channelId: "c", state: "failed", at: 1 }]).has(1)).toBe(true);
  });
  test("another channel or an earlier run does not heal it", () => {
    expect(healedJobs([{ id: 5, channelId: "x" }], [{ id: 1, channelId: "c", state: "failed", at: 1 }]).size).toBe(0);
    expect(healedJobs([], [{ id: 2, channelId: "c", state: "failed", at: 2 }, { id: 1, channelId: "c", state: "done", at: 1 }]).size).toBe(0);
  });
  test("a linked failed run still needs the same link", () => {
    expect(healedJobs([{ id: 5, channelId: "c", link: "b" }], [{ id: 1, channelId: "c", state: "failed", at: 1, link: "a" }]).size).toBe(0);
  });
});

describe("stall.ts: a saved rate-limit wait survives a restart", () => {
  test("the continue fires at until, from a rebuilt (JSON) state, without using an attempt", async () => {
    const { freshWatch, watchCheck } = await import("../../src/jobs/stall.ts");
    const w = freshWatch(NOW);
    w.error = { message: "429 rate_limit_error", ts: NOW, until: NOW + 3 * 3_600_000 };
    const rebuilt = JSON.parse(JSON.stringify(w));
    expect(watchCheck(rebuilt, NOW + 3_600_000)).toEqual([]);
    expect(watchCheck(rebuilt, NOW + 7 * 3_600_000 + 1)).toEqual([{ kind: "continue", message: "429 rate_limit_error", attempt: 1 }]);
    expect(rebuilt.continues ?? []).toEqual([]);
    expect(watchCheck(rebuilt, NOW + 8 * 3_600_000)).toEqual([]);
  });
});

describe("review fixes", () => {
  test("retry-after unit never comes from the next line", () => {
    expect(rateLimitUntil("429 retry-after: 300\nmessage: slow down", NOW)).toBe(NOW + 300_000);
  });
  test("a stop during a saved wait keeps the wait (no second schedule)", async () => {
    const { freshWatch, watchEvents, watchCheck } = await import("../../src/jobs/stall.ts");
    const w = freshWatch(NOW);
    w.error = { message: "429 rate_limit_error", ts: NOW, until: NOW + 3_600_000 };
    watchEvents(w, [{ kind: "stopped", reason: "error", error: "429 rate_limit_error", ts: NOW + 60_000 } as never], 10, NOW + 60_000);
    expect(w.error?.until).toBe(NOW + 3_600_000);
    expect(watchCheck(w, NOW + 30 * 60_000)).toEqual([]);
    expect(watchCheck(w, NOW + 3_600_000).map((x) => x.kind)).toEqual(["continue"]);
  });
  test("a new turn ends the wait", async () => {
    const { freshWatch, watchEvents, watchCheck } = await import("../../src/jobs/stall.ts");
    const w = freshWatch(NOW);
    w.error = { message: "429", ts: NOW, until: NOW + 60_000 };
    watchEvents(w, [{ kind: "turn", ts: NOW + 1 } as never], 10, NOW + 1);
    expect(watchCheck(w, NOW + 120_000)).toEqual([]);
  });
});

test("real omp 429 text: retry-after-ms (capped at the maximum)", () => {
  const real = '429 {"type":"error","error":{"type":"rate_limit_error","message":"This request would exceed your account\'s rate limit. Please try again later."}} retry-after-ms=261825000';
  expect(rateLimitUntil(real, NOW)).toBe(NOW + MAX_RATE_LIMIT_WAIT_MS);
  expect(rateLimitUntil("429 retry-after-ms=120000", NOW)).toBe(NOW + 120_000);
});
