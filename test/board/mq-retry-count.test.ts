import { expect, test } from "bun:test";
import { JobQueue } from "../../src/jobs/queue.ts";
import { masterFinishHooks, type FinishedView } from "../../src/board/masterqueue.ts";

// Card mq-retry-count: the real JobQueue with the real Master queue Finished hooks (src/main.ts wires them the same way).
function wire() {
  const q = new JobQueue<{ ok: boolean }>(2);
  const autoRetryIds = new Set<number>();
  const links = new Map<number, string>(); // like main.ts jobLinks/jobOwnerLinks: deleted by onSettled/onDone
  const finished: { label: string; state: string; view: FinishedView }[] = [];
  let shuttingDown = false;
  const labels = new Map<number, string>();
  const hooks = masterFinishHooks({
    view: (id, label) => ({ id, title: label, channelId: links.has(id) ? "c1" : "", link: links.get(id) }),
    finished: (id, state, view) => finished.push({ label: labels.get(id)!, state, view }),
    takeAutoRetry: (id) => autoRetryIds.delete(id),
    isShuttingDown: () => shuttingDown,
  });
  const ended = new Map<number, () => void>();
  q.onSettled = (j) => hooks.settled(j);
  q.onFinished = (j) => {
    hooks.done(j);
    ended.get(j.id)?.();
  };
  const run = (label: string, fail: boolean, autoRetry: boolean) => {
    const { promise, resolve } = Promise.withResolvers<void>();
    const { id } = q.enqueue({
      key: label,
      label,
      onStart: () => {
        links.set(id, `https://discord.test/${label}`);
      },
      run: async () => {
        if (fail) throw new Error("rate limit");
        return { ok: true };
      },
      onDone: async (_r, e) => {
        await Promise.resolve(); // onDone awaits Discord before it decides
        links.delete(id); // main.ts onDone drops jobKeys/jobLinks before it returns
        if (e && autoRetry) autoRetryIds.add(id);
      },
    });
    labels.set(id, label);
    ended.set(id, resolve);
    return promise;
  };
  return { autoRetryIds, finished, run, shutdown: () => { shuttingDown = true; } };
}

const rows = (w: ReturnType<typeof wire>) => w.finished.map((f) => `${f.label}:${f.state}`);

test("an auto-retried failure writes no Finished row, and its id does not leak", async () => {
  const w = wire();
  await w.run("a", true, true);
  expect(w.finished).toEqual([]);
  expect(w.autoRetryIds.size).toBe(0);
  await w.run("a-retry", false, false); // the retry's own run
  expect(rows(w)).toEqual(["a-retry:done"]);
});

test("a plain failure writes exactly one Finished row", async () => {
  const w = wire();
  await w.run("b", true, false);
  expect(rows(w)).toEqual(["b:failed"]);
});

test("a retry that fails for good writes exactly one failed row", async () => {
  const w = wire();
  await w.run("c", true, true);
  await w.run("c-retry", true, false);
  expect(rows(w)).toEqual(["c-retry:failed"]);
});

test("success is unchanged", async () => {
  const w = wire();
  await w.run("d", false, false);
  expect(rows(w)).toEqual(["d:done"]);
});

test("the row keeps its channel and link although onDone deleted them (review of 7ebeda2)", async () => {
  const w = wire();
  await w.run("e", true, false);
  expect(w.finished[0]!.view).toMatchObject({ channelId: "c1", link: "https://discord.test/e" });
});

test("a run that settles during the shutdown gets no row (it runs again after the start)", async () => {
  const w = wire();
  w.shutdown();
  await w.run("f", false, false);
  expect(w.finished).toEqual([]);
});
