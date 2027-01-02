import { describe, expect, test } from "bun:test";
import { jobRouteClickAllowed, jobRouteId, matchExactCardJob, matchJob, openJobs, parseJobRouteId, type JobJudge, type OpenJob } from "../../src/jobs/jobmatch.ts";
import type { McCard } from "../../src/board/masterqueue.ts";

const cards: McCard[] = [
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
  const trade: McCard[] = [{ id: "copytrade-leg", t: "Close SPY leg 40 contracts", s: "running", stack: "trading", job: "wB:pYK" }];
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

describe("discord-router-job-match-misroute (2026-12-31, message 1450000001765801984)", () => {
  // The owner's message as the router saw it; phone number and email address are replaced.
  const BUSINESS_CARDS =
    "I want to make Example Org business cards. One side will obviously be the green background with the logo and brand name and the underline. And then on the other side, it will be my email, my name, Jeff Scott Ward, founder and CEO of Example Org Incorporated or INC dot, just like you would match on the IRS tax forms. On the top right, it would say always be closing. In the bottom right, it would say the keyboard is lava. And I'm looking for like, the best print shops that do like, I don't know, high gloss or, different types of nice feeling paper. But yeah, one side has to be like printed with that correct color and logo. And then the other side is You know that. Oh, also my phone number, I forgot, which is five five five zero one zero zero. Owner at example.com for my email. I don't really want to put LinkedIn, that's lame as hell. And Twitter is like not really. I think that's fine. That would be it. I would want to match the fonts. From the brand logo, I think. Potentially. I need some variations on that. Maybe just a regular sans serif or something, or like a code font. I don't know, try like 10 or 20 different versions. And actually, you know what? Let's also do this the composer thing like we did for the website UI blocks. I want something like that for making a business card. So that I can like kind of feel out what the best one is. And yeah, let me know what like a top print shop here in New York would cost for like, I don't know, like 100 business cards. I don't need a lot, just like enough for now.";
  const STOPS: McCard = { id: "gr-buyer-reader-missed-stops", t: "Example Org: the AI reader of buyer messages misses clear stops such as 'This number is off limits to you from now on'", s: "running", stack: "example-org", job: "wB:pYK" };
  const IGNORE = ["example-org", "example org", "exampleorg"];
  const match = (text: string, judge?: JobJudge, more: McCard[] = []) => matchJob(text, openJobs([STOPS, ...more], "example-org", channelFor), judge, 0.8, 4000, IGNORE);
  const says = (choice: string, confidence: number): JobJudge => async () => ({ choice, confidence });

  test("a new request that shares only everyday words (number, you, now) is no follow-up", async () => {
    expect((await match(BUSINESS_CARDS)).kind).toBe("none");
    expect((await match(BUSINESS_CARDS, async () => null)).kind).toBe("none");
    expect((await match(BUSINESS_CARDS, says("new", 0.95))).kind).toBe("none");
    // As on that day: a second open job with everyday words made the old code post a menu.
    expect((await match(BUSINESS_CARDS, undefined, [{ id: "gr-ask-seller", t: "Example Org: say what you need right now", s: "running", stack: "example-org", job: "CI audit" }])).kind).toBe("none");
  });
  test("a sure judge \"new\" wins over two shared words; an unsure one does not", async () => {
    const text = "Show each buyer a map, and let the reader zoom in";
    expect(await match(text, says("new", 0.9))).toEqual({ kind: "none", by: "judge new 0.90" });
    expect((await match(text, says("new", 0.5))).kind).toBe("unsure");
    expect((await match(text)).kind).toBe("unsure");
  });
  test("real follow-ups still reach the job", async () => {
    const reached = async (text: string, judge?: JobJudge) => {
      const m = await match(text, judge);
      return m.kind === "match" && m.job.id;
    };
    expect(await reached("for gr-buyer-reader-missed-stops: also test Spanish")).toBe(STOPS.id);
    expect(await reached("The reader still misses stops in buyer messages, for example 'lose my number'", says("new", 0.9))).toBe(STOPS.id);
    expect(await reached("also try it with Spanish texts", says(STOPS.id, 0.85))).toBe(STOPS.id);
  });
});

describe("matchExactCardJob (card fm-route-ask-answers-to-stack)", () => {
  test("matches single open card by exact id (including area-only), skips done/unmapped/ambiguous", () => {
    const areaOnly: McCard = { id: "remotevps-kernel-watch", t: "RemoteVPS kernel watch", s: "waiting", area: "ops", job: "wB:p2" };
    expect(
      matchExactCardJob([...cards, areaOnly], ["remotevps-kernel-watch"], channelFor, { stack: "infra", areas: ["infra", "ops"], otherStackAreas: ["vertex", "discord"] }),
    ).toMatchObject({
      id: "remotevps-kernel-watch",
      channelId: "c4",
    });
    // Card with neither stack nor conflicting area stays eligible.
    const bareCard: McCard = { id: "bare-card", t: "Bare", s: "running", job: "wB:p2" };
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
    const infraLive: McCard = { id: "remotevps-kernel-watch", t: "RemoteVPS kernel watch", s: "running", stack: "infra", area: "ops", job: "wB:p2" };
    const vertexNoJob: McCard = { id: "vertex-chart-fix", t: "Vertex chart fix", s: "waiting", stack: "vertex", area: "vertex" };
    const areaOpsOnly: McCard = { id: "ops-area-only", t: "Ops area only", s: "running", area: "ops", job: "wB:p2" };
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
