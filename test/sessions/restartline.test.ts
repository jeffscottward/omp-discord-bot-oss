import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readRestartState, restartLine, type RestartState } from "../../src/jobs/restartline.ts";

const now = Date.parse("2026-11-14T14:00:00Z");
const base: RestartState = { at: "2026-11-14T13:59:00Z", phase: "wait", why: "bot busy: 1 running job(s)", sha: "abc1234ffff", round: 0, pid: 42, next: 1763136000 };
const live = { isAlive: () => true };

test("waiting for an idle bot: one line with sha, reason and give-up time", () => {
  expect(restartLine(base, now, live)).toBe("🔁 **Restart queued** · `abc1234` · waiting: bot busy: 1 running job(s) · gives up <t:1763136000:t>");
});

test("CI pending, re-check round and the job that queued it", () => {
  const l = restartLine({ ...base, phase: "ci", why: "GitLab CI for `abc1234` running", round: 2, card: "x-card" }, now, live);
  expect(l).toBe("🔁 **Restart queued** · `abc1234` · waiting: CI pending (GitLab CI for `abc1234` running) · re-check 2/5 · gives up <t:1763136000:t> · by `x-card`");
});

test("fix phase links the fix card and clears when the card is done", () => {
  const s: RestartState = { at: "2026-11-14T13:00:00Z", phase: "fix", why: "checks failed at `abc1234`", sha: "abc1234", fix: "restart-fix-abc1234" };
  const l = restartLine(s, now, { cardDone: () => false, cardUrl: (id) => `https://d/#${id}` });
  expect(l).toBe("🔁 **Restart queued** · `abc1234` · waiting: fix job (checks failed at `abc1234`) · fix: [restart-fix-abc1234](<https://d/#restart-fix-abc1234>)");
  expect(restartLine(s, now, { cardDone: () => true })).toBe("");
  expect(restartLine(s, now + 25 * 3600_000, { cardDone: () => false })).toBe("");
});

test("no line when the waiter is gone or there is no file", () => {
  expect(restartLine(base, now, { isAlive: () => false })).toBe("");
  expect(restartLine(null, now)).toBe("");
  const dir = mkdtempSync(join(tmpdir(), "rl-"));
  expect(readRestartState(join(dir, "none.json"))).toBeNull();
  writeFileSync(join(dir, "s.json"), JSON.stringify(base));
  expect(readRestartState(join(dir, "s.json"))?.sha).toBe("abc1234ffff");
});

test("checks phase: no repeated words", () => {
  expect(restartLine({ ...base, phase: "gate", why: "restart checks running", next: undefined }, now, live)).toBe("🔁 **Restart queued** · `abc1234` · waiting: restart checks running");
});

test("re-check time says next check; voice wait shows no give-up time", () => {
  expect(restartLine({ ...base, why: "checkout has another job's uncommitted edit", nextKind: "check" }, now, live)).toContain("next check <t:1763136000:t>");
  expect(restartLine({ ...base, why: "owner in 🎧 OMP Voice", next: undefined }, now, live)).not.toContain("gives up");
});

test("no line text asks the owner to act", () => {
  for (const phase of ["gate", "ci", "wait", "restarting", "fix"] as const)
    expect(restartLine({ ...base, phase, fix: "f" }, now, { ...live, cardDone: () => false })).not.toMatch(/please|you should|queue the restart again|fix it\b/i);
});
