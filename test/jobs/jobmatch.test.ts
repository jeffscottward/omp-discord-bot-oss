import { describe, expect, test } from "bun:test";
import { jobRouteClickAllowed, jobRouteId, matchExactCardJob, matchJob, openJobs, parseJobRouteId, type OpenJob } from "../../src/jobs/jobmatch.ts";
import type { FmCard } from "../../src/board/masterqueue.ts";

const cards: FmCard[] = [
  { id: "vertex-adx-filter", t: "Vertex: test ADX as strategy filter + add Relative Volume at Time", s: "running", stack: "vertex", job: "wB:pYK" },
  { id: "ci-speed-audit", t: "CI speed audit: DarkFactory, Vertex, Example Org", s: "partial", stack: "vertex", job: "CI audit" },
  { id: "vertex-done", t: "Vertex old job", s: "done", stack: "vertex", job: "wB:p1" },
  { id: "vertex-nochan", t: "Vertex no channel", s: "running", stack: "vertex", job: "gone" },
  { id: "infra-x", t: "Infra job", s: "running", stack: "infra", job: "wB:p2" },
];
const chans: Record<string, string> = { "wb:pyk": "c1", "ci audit": "c2", "wb:p1": "c3", "wb:p2": "c4" };
const channelFor = (t: string) => chans[t.toLowerCase()];

describe("openJobs", () => {
  test("keeps open cards of the stack with a mapped channel", () => {
    expect(openJobs(cards, "vertex", channelFor).map((j) => [j.id, j.channelId])).toEqual([
      ["vertex-adx-filter", "c1"],
      ["ci-speed-audit", "c2"],
    ]);
  });
  test("accepts a job list", () => {
    expect(openJobs([{ id: "a", s: "waiting", stack: "infra", job: ["nope", "wB:p2"] }], "infra", channelFor)[0]?.channelId).toBe("c4");
  });
});

describe("matchJob", () => {
  const jobs: OpenJob[] = openJobs(cards, "vertex", channelFor);
  test("no open job -> none", async () => {
    expect((await matchJob("anything about adx", [])).kind).toBe("none");
  });
  test("card id in the text -> match", async () => {
    const m = await matchJob("for ci-speed-audit also check the cache", jobs);
    expect(m.kind === "match" && m.job.id).toBe("ci-speed-audit");
  });
  test("clear keyword overlap -> match", async () => {
    const m = await matchJob("ADX filter results: also try relative volume at a 20 day window", jobs);
    expect(m.kind === "match" && m.job.id).toBe("vertex-adx-filter");
  });
  test("only the stack name/keywords shared -> none", async () => {
    expect((await matchJob("new vertex idea: momentum screener", jobs, undefined, 0.8, 4000, ["vertex"])).kind).toBe("none");
  });
  test("weak overlap, no judge -> unsure (menu)", async () => {
    const m = await matchJob("what about the ADX filter numbers", jobs);
    expect(m.kind).toBe("unsure");
    expect(m.kind !== "none" && m.job.id).toBe("vertex-adx-filter");
  });
  test("no overlap -> none (new job)", async () => {
    expect((await matchJob("build a momentum screener", jobs)).kind).toBe("none");
  });
  test("judge confident job -> match; confident new -> none; low -> unsure", async () => {
    const m1 = await matchJob("how is it going with that", jobs, async () => ({ choice: "ci-speed-audit", confidence: 0.9 }));
    expect(m1.kind === "match" && m1.job.id).toBe("ci-speed-audit");
    expect((await matchJob("build a momentum screener", jobs, async () => ({ choice: "new", confidence: 0.95 }))).kind).toBe("none");
    expect((await matchJob("build a momentum screener", jobs, async () => ({ choice: "ci-speed-audit", confidence: 0.5 }))).kind).toBe("unsure");
  });
  test("judge error falls back to keywords; financial text skips the judge", async () => {
    expect((await matchJob("ADX filter numbers", jobs, async () => { throw new Error("x"); })).kind).toBe("unsure");
    let called = false;
    await matchJob("sell 100 shares", jobs, async () => ((called = true), null));
    expect(called).toBe(false);
  });
});

describe("privacy and timeout", () => {
  const trade: FmCard[] = [{ id: "copytrade-leg", t: "Close SPY leg 40 contracts", s: "running", stack: "trading", job: "wB:pYK" }];
  test("trading card title never shown; keywords still match locally; no judge", async () => {
    const jobs = openJobs(trade, "trading", channelFor);
    expect(jobs[0]?.title).toBe("Trading card: copytrade-leg");
    let called = false;
    const m = await matchJob("about the spy leg close", jobs, async () => ((called = true), null));
    expect(called).toBe(false);
    expect(m.kind === "match" && m.job.id).toBe("copytrade-leg");
  });
  test("a hung judge times out to the keyword result", async () => {
    const jobs = openJobs(cards, "vertex", channelFor);
    const t0 = Date.now();
    const m = await matchJob("what about the ADX filter numbers", jobs, () => new Promise(() => {}), 0.8, 50);
    expect(m.kind).toBe("unsure");
    expect(Date.now() - t0).toBeLessThan(1000);
  });
});

describe("jobRouteClickAllowed", () => {
  test("owner on the bot's menu only", () => {
    expect(jobRouteClickAllowed("owner", "owner", "bot", "bot")).toBe(true);
    expect(jobRouteClickAllowed("someone", "owner", "bot", "bot")).toBe(false);
    expect(jobRouteClickAllowed("owner", "owner", "other", "bot")).toBe(false);
    expect(jobRouteClickAllowed("owner", "owner", "bot", undefined)).toBe(false);
  });
});

describe("router-misfile-unsure-match", () => {
  test("generic words (fixed, omp) are no job evidence: the 2026-11-07 restart rule matched no infra job", async () => {
    const jobs: OpenJob[] = [{ id: "prepush-shared-tmp-collision", title: "Pre-push lanes collide on fixed /tmp dirs (darkfactory-omp-worktrees, oil-omp-worktrees)", channelId: "c9" }];
    const text = "Restart skipped: the checks failed. Always fix it and then immediately try the restart again, update the original message with whether it was fixed or not. Discord bot is a separate thing from the HERDR OMP sessions.";
    expect(await matchJob(text, jobs, undefined, 0.8, 4000, ["infra", "herdr", "restart"])).toEqual({ kind: "none", by: "no overlap" });
    // Real title words still count.
    expect((await matchJob("the pre-push lanes still collide on tmp dirs", jobs)).kind).not.toBe("none");
  });
  test("menu ids round-trip, stack picks included; junk is rejected", () => {
    expect(parseJobRouteId(jobRouteId("123", "job"))).toEqual({ msgId: "123", pick: "job" });
    expect(parseJobRouteId(jobRouteId("123", "new"))).toEqual({ msgId: "123", pick: "new" });
    expect(parseJobRouteId(jobRouteId("123", "stack:discord"))).toEqual({ msgId: "123", pick: "stack", stack: "discord" });
    expect(parseJobRouteId(jobRouteId("123", "stack:3d-print_lab"))).toEqual({ msgId: "123", pick: "stack", stack: "3d-print_lab" });
    for (const bad of ["jobroute:123", "jobroute:abc:job", "jobroute:123:stack:", "jobroute:123:other", "autogrind:123:job"]) expect(parseJobRouteId(bad)).toBeNull();
  });
});

describe("matchExactCardJob (card fm-route-ask-answers-to-stack)", () => {
  test("matches single open card by exact id (including area-only), skips done/unmapped/ambiguous", () => {
    const areaOnly: FmCard = { id: "remotevps-kernel-watch", t: "RemoteVPS kernel watch", s: "waiting", area: "ops", job: "wB:p2" };
    expect(
      matchExactCardJob([...cards, areaOnly], ["remotevps-kernel-watch"], channelFor, { stack: "infra", areas: ["infra", "ops"], otherStackAreas: ["vertex", "discord"] }),
    ).toMatchObject({
      id: "remotevps-kernel-watch",
      channelId: "c4",
    });
    // Card with neither stack nor conflicting area stays eligible.
    const bareCard: FmCard = { id: "bare-card", t: "Bare", s: "running", job: "wB:p2" };
    expect(matchExactCardJob([...cards, bareCard], ["bare-card"], channelFor, { stack: "infra", areas: ["infra", "ops"], otherStackAreas: ["vertex"] })).toMatchObject({
      id: "bare-card",
      channelId: "c4",
    });
    // Done card or card without mapped channel -> null (falls back to stack thread).
    expect(matchExactCardJob(cards, ["vertex-done"], channelFor, { stack: "vertex" })).toBeNull();
    expect(matchExactCardJob(cards, ["vertex-nochan"], channelFor, { stack: "vertex" })).toBeNull();
    // Multiple live cards in same stack -> null (ambiguous).
    expect(matchExactCardJob(cards, ["vertex-adx-filter", "ci-speed-audit"], channelFor, { stack: "vertex" })).toBeNull();
  });

  test("enforces stack compatibility: prevents cross-stack job hijacking on multi-card asks and stack overrides", () => {
    const infraLive: FmCard = { id: "remotevps-kernel-watch", t: "RemoteVPS kernel watch", s: "running", stack: "infra", area: "ops", job: "wB:p2" };
    const vertexNoJob: FmCard = { id: "vertex-chart-fix", t: "Vertex chart fix", s: "waiting", stack: "vertex", area: "vertex" };
    const areaOpsOnly: FmCard = { id: "ops-area-only", t: "Ops area only", s: "running", area: "ops", job: "wB:p2" };
    const pool = [...cards, infraLive, vertexNoJob, areaOpsOnly];

    // Multi-card batched ask spanning infra (live job) + vertex (no live job), routed to vertex -> must NOT hijack infra's live job.
    expect(
      matchExactCardJob(pool, ["remotevps-kernel-watch", "vertex-chart-fix"], channelFor, { stack: "vertex", areas: ["vertex"], otherStackAreas: ["infra", "ops"] }),
    ).toBeNull();

    // Explicit stack override (e.g. stack:discord or vertex owner rule) on an infra card -> must NOT hijack infra's live job.
    expect(
      matchExactCardJob(pool, ["remotevps-kernel-watch"], channelFor, { stack: "discord", areas: ["discord"], otherStackAreas: ["infra", "ops"] }),
    ).toBeNull();

    // Area-only card owned by infra ("ops") must NOT be hijacked when turn routed to vertex.
    expect(
      matchExactCardJob(pool, ["ops-area-only"], channelFor, { stack: "vertex", areas: ["vertex"], otherStackAreas: ["infra", "ops"] }),
    ).toBeNull();

    // Same infra card when routed to infra -> matches its live job cleanly.
    expect(
      matchExactCardJob(pool, ["remotevps-kernel-watch"], channelFor, { stack: "infra", areas: ["infra", "ops"], otherStackAreas: ["vertex"] }),
    ).toMatchObject({ id: "remotevps-kernel-watch", channelId: "c4" });
  });
});
