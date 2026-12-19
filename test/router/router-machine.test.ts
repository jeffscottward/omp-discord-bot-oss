import { expect, test } from "bun:test";
import { createActor, fromPromise, waitFor } from "xstate";
import {
  driveLiveRouter,
  messageMachine,
  routerMachine,
  stackMachine,
} from "../../docs/router/router.machine.ts";
import { routerMachine as canonicalRouterMachine } from "../../src/machines/router.machine.ts";

const withJudge = (out: { stack: string; confidence: number } | null) =>
  messageMachine.provide({ actors: { judge: fromPromise(async () => out) } });

test("state chart: keyword message → dispatch to its stack → queued → running → reported", () => {
  const a = createActor(withJudge(null), { input: {} }).start();
  a.send({ type: "OWNER_MESSAGE", text: "check the copy trading book" });
  expect(a.getSnapshot().value).toBe("queued");
  expect(a.getSnapshot().context.decision?.stack).toBe("trading");
  a.send({ type: "START" });
  a.send({ type: "DONE" });
  expect(a.getSnapshot().status).toBe("done");
  expect(a.getSnapshot().context.outcome).toBe("done");
});

test("state chart: ambiguous message → judge (confident) or fallback to FIRSTMATE; answers stay with FIRSTMATE", async () => {
  const j = createActor(withJudge({ stack: "personal", confidence: 0.9 }), { input: {} }).start();
  j.send({ type: "OWNER_MESSAGE", text: "book a table for saturday" });
  await waitFor(j, (s) => s.matches("queued"));
  expect(j.getSnapshot().context.decision).toMatchObject({ stack: "personal", by: "judge" });

  const low = createActor(withJudge({ stack: "personal", confidence: 0.3 }), { input: {} }).start();
  low.send({ type: "OWNER_MESSAGE", text: "hmm" });
  await waitFor(low, (s) => s.matches("queued"));
  expect(low.getSnapshot().context.decision).toMatchObject({ stack: "firstmate", by: "fallback" });

  const ans = createActor(withJudge(null), { input: {} }).start();
  ans.send({ type: "OWNER_MESSAGE", text: "option 2", answering: true });
  expect(ans.getSnapshot().context.decision?.stack).toBe("firstmate");
  ans.send({ type: "CANCEL" });
  expect(ans.getSnapshot().value).toBe("stopped");
});

test("stack machine: serial queue, failure does not block the next job", () => {
  const s = createActor(stackMachine).start();
  s.send({ type: "ENQUEUE" });
  s.send({ type: "ENQUEUE" });
  s.send({ type: "SLOT" });
  expect(s.getSnapshot().value).toBe("busy");
  s.send({ type: "JOB_FAILED" });
  expect(s.getSnapshot().value).toBe("ready");
  s.send({ type: "SLOT" });
  s.send({ type: "JOB_DONE" });
  expect(s.getSnapshot().value).toBe("idle");
  expect(s.getSnapshot().context).toEqual({ waiting: 0, done: 1, failed: 1 });
});

test("docs/router/router.machine.ts re-exports the live canonical routerMachine", () => {
  expect(routerMachine).toBe(canonicalRouterMachine);
  expect(routerMachine.id).toBe("router");
});

test("driveLiveRouter drives the live canonical routerMachine with real rules, judge, and fallback", async () => {
  const ruleHit = await driveLiveRouter({ text: "check the copy trading book" });
  expect(ruleHit.finalState).toBe("dispatched");
  expect(ruleHit.dispatchTarget).toBe("stackThread");
  expect(ruleHit.targetStack).toBe("trading");

  const judged = await driveLiveRouter({
    text: "book a table for saturday",
    judge: async () => ({ stack: "personal", confidence: 0.92 }),
  });
  expect(judged.finalState).toBe("dispatched");
  expect(judged.dispatchTarget).toBe("stackThread");
  expect(judged.targetStack).toBe("personal");
  expect(judged.by).toBe("judge");

  const fallback = await driveLiveRouter({
    text: "hmm",
    judge: async () => ({ stack: "personal", confidence: 0.2 }),
  });
  expect(fallback.finalState).toBe("dispatched");
  expect(fallback.dispatchTarget).toBe("firstmateGeneral");
  expect(fallback.targetStack).toBe("general");
  expect(fallback.by).toBe("fallback");

  const ans = await driveLiveRouter({ text: "option 2", answering: true });
  expect(ans.finalState).toBe("dispatched");
  expect(ans.dispatchTarget).toBe("firstmateGeneral");
  expect(ans.targetStack).toBe("general");

  let judgeCalled = false;
  const finNoMatch = await driveLiveRouter({
    text: "ambiguous account question",
    isFinancial: true,
    judge: async () => {
      judgeCalled = true;
      return { stack: "personal", confidence: 0.99 };
    },
  });
  expect(judgeCalled).toBe(false);
  expect(finNoMatch.finalState).toBe("dispatched");
  expect(finNoMatch.context.isFinancial).toBe(true);
  expect(finNoMatch.dispatchTarget).toBe("firstmateGeneral");
  expect(finNoMatch.targetStack).toBe("firstmate");
  expect(finNoMatch.by).toBe("fallback");
});
