import { describe, expect, test } from "bun:test";
import { nextTurn } from "../../src/core/turns.ts";

/** Blocks the event loop, like a board render. */
function hold(ms: number): void {
  const end = performance.now() + ms;
  while (performance.now() < end) {}
}

describe("nextTurn (card bot-board-redraw-minute-stall)", () => {
  test("callers that wait at the same time each get their own turn, in order", async () => {
    let turn = 0;
    let counting = true;
    const count = (): void => { turn++; if (counting) setImmediate(count); };
    setImmediate(count);
    const steps: { name: string; turn: number }[] = [];
    const work = async (name: string): Promise<void> => { await nextTurn(); steps.push({ name, turn }); };
    await Promise.all(["a", "b", "c"].map(work));
    counting = false;
    expect(steps.map((s) => s.name)).toEqual(["a", "b", "c"]);
    expect(new Set(steps.map((s) => s.turn)).size).toBe(3);
  });

  test("the bot answers a network request between two steps of long work", async () => {
    await using server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("ok") });
    let stepsDone = 0;
    let answeredAfter = -1;
    let request: Promise<void> | undefined;
    // The request starts at the end of the first step: started before the work, it can be answered before any step.
    const step = async (): Promise<void> => {
      await nextTurn();
      hold(5);
      stepsDone++;
      request ??= fetch(server.url).then((r) => r.text()).then(() => { answeredAfter = stepsDone; });
    };
    await Promise.all(Array.from({ length: 40 }, step));
    await request;
    expect(answeredAfter).toBeGreaterThan(0);
    expect(answeredAfter).toBeLessThan(40);
  });
});
