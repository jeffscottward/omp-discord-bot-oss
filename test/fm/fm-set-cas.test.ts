import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Card sma-fm-set-cas (state-machine-audit finding #7): automated writers decide from a snapshot read outside the
// tracker lock. `fm set --from <state>` is the compare-and-set guard: fm writes only when the card is still in the
// state the writer read, and exits 3 ("card moved") otherwise.
const KIT = join(import.meta.dir, "..", "..", "kit", "bin");
const FM = join(KIT, "fm");
const MOVED = 3;
let dir = "";
let env: Record<string, string> = {};

function items(list: object[]) {
  writeFileSync(join(dir, "items.json"), JSON.stringify({ updated: "", items: list }));
}
function card(id: string) {
  return JSON.parse(readFileSync(join(dir, "items.json"), "utf8")).items.find((i: { id: string }) => i.id === id);
}
function fm(...args: string[]) {
  const r = Bun.spawnSync(["python3", "-B", FM, ...args], { env });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
}
// An fm stand-in that lets another writer change the card first (the race window), then runs the real fm.
function racer(id: string, state: string, note: string) {
  const p = join(dir, "racer-fm");
  writeFileSync(p, `#!/bin/sh\nFM_AUTO= FM_BY=other python3 -B '${FM}' set '${id}' '${state}' '${note}' >/dev/null\nexec python3 -B '${FM}' "$@"\n`);
  chmodSync(p, 0o755);
  return p;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "fm-cas-"));
  mkdirSync(join(dir, "home"));
  env = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: join(dir, "home"),
    OMP_KIT_ENV: "/nonexistent",
    FM_DIR: dir,
    REPORTS_WEB_DIR: dir,
    FM_ITEMS: join(dir, "items.json"),
    FM_SPAWN_STATE: join(dir, "spawn"),
    FM_SPAWN_PATH: "/nonexistent",
    OMP_BOT_ENV: join(dir, "no-bot.env"),
    FM_AUTOCLEAR_POST_URL: "http://127.0.0.1:9/post",
  };
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

test("reproduction: without --from an older snapshot overwrites a newer state", () => {
  items([{ id: "c", t: "C", s: "running", job: "tab" }]);
  // prwatch read "running" and closes the card; the overseer read "running" earlier and still writes partial.
  expect(fm("set", "c", "done", "PR merged").code).toBe(0);
  expect(fm("set", "c", "partial", "needs check").code).toBe(0);
  expect(card("c").s).toBe("partial"); // the done state is lost: this is the bug the guard prevents
});

test("fm set --from refuses when the card moved, writes nothing, exits 3", () => {
  items([{ id: "c", t: "C", s: "running", job: "tab" }]);
  expect(fm("set", "c", "done", "PR merged", "--from", "running").code).toBe(0);
  const r = fm("set", "c", "partial", "needs check", "--from", "running");
  expect(r.code).toBe(MOVED);
  expect(r.err).toContain("card moved: c is done");
  expect(card("c").s).toBe("done");
  expect(card("c").n).toBe("PR merged");
});

test("fm set --from accepts a state list; manual fm set without --from still works", () => {
  items([{ id: "c", t: "C", s: "partial" }]);
  expect(fm("set", "c", "planned", "x", "--from", "running,partial").code).toBe(0);
  expect(card("c").s).toBe("planned");
  const m = fm("set", "c", "done", "manual close");
  expect(m.code).toBe(0);
  expect(card("c")).toMatchObject({ s: "done", n: "manual close" });
});

test("fm set --from rejects an unknown or empty state", () => {
  items([{ id: "c", t: "C", s: "partial" }]);
  expect(fm("set", "c", "done", "--from", "runing").code).toBe(1);
  expect(fm("set", "c", "done", "--from").code).toBe(1);
  expect(card("c").s).toBe("partial");
});

test("fm stop --from keeps the reason text clean and honours the guard", () => {
  items([{ id: "c", t: "C", s: "done" }]);
  expect(fm("stop", "c", "owner", "--from", "running").code).toBe(MOVED);
  expect(card("c").s).toBe("done");
  items([{ id: "d", t: "D", s: "running", job: "tab" }]);
  expect(fm("stop", "d", "owner", "--from", "running").code).toBe(0);
  expect(card("d").n).toBe("⏹️ Stopped: owner");
});

test("fm-prwatch passes --from and skips a card that moved after its read", () => {
  items([{ id: "c", t: "C", s: "partial", l: "https://github.com/owner/r/pull/1" }]);
  const bin = join(dir, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "gh"), `#!/bin/sh\necho '{"state":"MERGED","mergedAt":"2026-01-01T00:00:00Z","mergeCommit":{"oid":"abcdef1"}}'\n`);
  chmodSync(join(bin, "gh"), 0o755);
  const log = join(dir, "prwatch.log");
  const r = Bun.spawnSync(["python3", "-B", join(KIT, "fm-prwatch")], {
    env: {
      ...env, PATH: `${bin}:${env.PATH}`, FM_BIN: racer("c", "planned", "moved by owner"), FM_PRWATCH_LOG: log,
      FM_PRWATCH_STATE: join(dir, "prw-state.json"), FM_PRWATCH_RUNNING: join(dir, "running.json"),
    },
  });
  expect(r.exitCode).toBe(0);
  expect(readFileSync(log, "utf8")).toContain("c: card moved since the read");
  expect(card("c")).toMatchObject({ s: "planned", n: "moved by owner" });
});

test("fm-prwatch closes the card when it did not move", () => {
  items([{ id: "c", t: "C", s: "partial", l: "https://github.com/owner/r/pull/1" }]);
  const bin = join(dir, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "gh"), `#!/bin/sh\necho '{"state":"MERGED","mergedAt":"2026-01-01T00:00:00Z","mergeCommit":{"oid":"abcdef1"}}'\n`);
  chmodSync(join(bin, "gh"), 0o755);
  const r = Bun.spawnSync(["python3", "-B", join(KIT, "fm-prwatch")], {
    env: {
      ...env, PATH: `${bin}:${env.PATH}`, FM_BIN: FM, FM_PRWATCH_LOG: join(dir, "prwatch.log"),
      FM_PRWATCH_STATE: join(dir, "prw-state.json"), FM_PRWATCH_RUNNING: join(dir, "running.json"),
    },
  });
  expect(r.exitCode).toBe(0);
  expect(card("c").s).toBe("done");
});

test("fm-autoclear passes --from and skips the rest of a card's actions when it moved", () => {
  // R7: a waiting card without a q/src link gets the "no owner link" flag. Another writer moves it first.
  items([{ id: "w", t: "W", s: "waiting", action: "do it", area: "x" }]);
  const r = Bun.spawnSync(["python3", "-B", join(KIT, "fm-autoclear")], {
    env: { ...env, FM_BIN: racer("w", "partial", "owner answered") },
  });
  const out = r.stdout.toString() + r.stderr.toString();
  expect(out).toContain("R7 no owner link");
  const log = readFileSync(join(dir, "autoclear.log"), "utf8");
  expect(log).toContain("SKIPPED: card moved");
  expect(card("w")).toMatchObject({ s: "partial", n: "owner answered" });
});

// Card fm-action-from-guard (2026-11-07): R18 removes a stale owner action with `fm action <id> - --from <state>`,
// so a card that a job moved (and gave a new step) after the run read it keeps its action.
test("fm action --from refuses when the card moved, writes nothing, exits 3", () => {
  items([{ id: "a", t: "A", s: "running", action: "new step", area: "x" }]);
  expect(fm("action", "a", "-", "--from", "partial").code).toBe(MOVED);
  expect(card("a").action).toBe("new step");
  expect(fm("action", "a", "-", "--from", "running").code).toBe(0);
  expect(card("a").action).toBeUndefined();
});

test("fm-autoclear R18 clears a stale action, but not after the card moved", () => {
  items([{ id: "d", t: "D", s: "done", action: "Answer the open question menu", area: "x" }]);
  let r = Bun.spawnSync(["python3", "-B", join(KIT, "fm-autoclear")], { env: { ...env, FM_BIN: racer("d", "partial", "reopened with a new step") } });
  expect(r.stdout.toString() + r.stderr.toString()).toContain("R18 stale owner action");
  expect(readFileSync(join(dir, "autoclear.log"), "utf8")).toContain("SKIPPED: card moved");
  expect(card("d")).toMatchObject({ s: "partial", action: "Answer the open question menu" });
  items([{ id: "d", t: "D", s: "done", action: "Answer the open question menu", area: "x" }]);
  r = Bun.spawnSync(["python3", "-B", join(KIT, "fm-autoclear")], { env: { ...env, FM_BIN: FM } });
  expect(r.exitCode).toBe(0);
  expect(card("d").action).toBeUndefined();
});

// Card infra-autoclear-done-over-until (2026-12-27, seen on gr-crm-chat-email-merge): blocked receipt with --until, early
// resume, done receipt. The card stayed running until the old wait ended.
const FUTURE = "2099-01-01T00:00:00Z";
test("fm set running ends an until wait on a resume only; window and dated gate cards keep theirs", () => {
  items([
    { id: "c", t: "C", s: "partial", job: "tab", until: FUTURE, window: "remotevps-deploy" },
    { id: "r", t: "R", s: "running", job: "tab", until: FUTURE },
    { id: "p", t: "P", s: "partial", until: FUTURE },
    { id: "g", t: "Gate: Monday", s: "partial", job: "tab", until: FUTURE },
  ]);
  expect(fm("set", "c", "running", "resumed early").code).toBe(0);
  expect(card("c")).toMatchObject({ s: "running", window: "remotevps-deploy" });
  expect(card("c").until).toBeUndefined();
  expect(fm("set", "r", "running", "note rewrite").code).toBe(0);
  expect(card("r").until).toBe(FUTURE);
  expect(fm("set", "p", "planned", "queued again").code).toBe(0);
  expect(card("p").until).toBe(FUTURE);
  expect(fm("set", "g", "running", "started").code).toBe(0);
  expect(card("g").until).toBe(FUTURE);
});

test("an automatic resume keeps a wait that is still active and removes an expired one", () => {
  items([
    { id: "a", t: "A", s: "partial", job: "tab", until: FUTURE },
    { id: "e", t: "E", s: "partial", job: "tab", until: "2020-01-01T00:00:00Z" },
  ]);
  for (const id of ["a", "e"]) {
    const r = Bun.spawnSync(["python3", "-B", FM, "set", id, "running", "working", "--from", "partial"], {
      env: { ...env, FM_AUTO: "R3 job working" },
    });
    expect(r.exitCode).toBe(0);
  }
  expect(card("a")).toMatchObject({ s: "running", until: FUTURE });
  expect(card("e").until).toBeUndefined();
});

test("fm-autoclear applies a done receipt while an old until wait is active", () => {
  const now = Date.now();
  items([{ id: "c", t: "C", s: "running", job: "tab", area: "x", until: FUTURE, receipt: String(now - 600_000), cts: now - 300_000 }]);
  mkdirSync(join(dir, "receipts"));
  writeFileSync(join(dir, "receipts", "c.json"), JSON.stringify({
    card: "c", result: "done", summary: "merged", evidence: ["commit abc"], verified: "tests", tsMs: now, decisionsNone: true,
  }));
  const r = Bun.spawnSync(["python3", "-B", join(KIT, "fm-autoclear")], { env: { ...env, FM_BIN: FM } });
  expect(r.exitCode).toBe(0);
  expect(card("c")).toMatchObject({ s: "done", receipt: String(now) });
  expect(card("c").until).toBeUndefined();
});

// Card bot-ask-closes-on-card: the Needs-you audit keeps a menu posted after the card's done time live, so fm records
// that time on the move to done only (a done -> done note rewrite keeps it) and drops it when the card leaves done.
test("fm set records doneAt on the move to done, keeps it on rewrites, drops it on leaving done", async () => {
  items([{ id: "c", t: "C", s: "running", job: "tab" }]);
  const before = Date.now();
  expect(fm("set", "c", "done", "shipped").code).toBe(0);
  const at = card("c").doneAt as number;
  expect(at).toBeGreaterThanOrEqual(before);
  expect(at).toBeLessThanOrEqual(Date.now());
  await Bun.sleep(5);
  expect(fm("set", "c", "done", "shipped (note rewrite)").code).toBe(0);
  expect(card("c").doneAt).toBe(at);
  expect(card("c").cts).toBeGreaterThan(at);
  expect(fm("set", "c", "partial", "needs check").code).toBe(0);
  expect(card("c").doneAt).toBeUndefined();
});

test("a done card from before doneAt keeps its old done time on later writes; fm add done records it", () => {
  items([{ id: "old", t: "Old", s: "done", cts: 1000 }]);
  expect(fm("set", "old", "done", "note rewrite").code).toBe(0);
  expect(card("old").doneAt).toBe(1000);
  expect(card("old").cts).toBeGreaterThan(1000);
  items([{ id: "old", t: "Old", s: "done", cts: 2000 }]);
  expect(fm("field", "old", "job", "x").code).toBe(0);
  expect(card("old").doneAt).toBe(2000);
  expect(fm("add", "fresh", "done", "firstmate", "Fresh").code).toBe(0);
  expect(card("fresh").doneAt).toBe(card("fresh").cts);
});

// Card fm-prwatch-reopen-guard: a card reopened from done (non-FM_AUTO) or via --reopen records reopenedAt (+ reopenedPr
// when l holds a PR/MR), survives automated watcher moves, and is protected by both fm-prwatch and fm lock-side CAS.
function fakeGh(payload: object) {
  const bin = join(dir, "gh-bin-" + Math.random().toString(36).slice(2, 8));
  mkdirSync(bin);
  writeFileSync(join(bin, "gh"), `#!/bin/sh\necho '${JSON.stringify(payload)}'\n`);
  chmodSync(join(bin, "gh"), 0o755);
  return bin;
}

function runPrwatch(ghBin: string, extraEnv: Record<string, string> = {}) {
  const log = join(dir, "prwatch.log");
  const r = Bun.spawnSync(["python3", "-B", join(KIT, "fm-prwatch")], {
    env: {
      ...env,
      PATH: `${ghBin}:${env.PATH}`,
      FM_BIN: FM,
      FM_PRWATCH_LOG: log,
      FM_PRWATCH_STATE: join(dir, "prw-state.json"),
      FM_PRWATCH_RUNNING: join(dir, "running.json"),
      FM_PRGUARD: "off",
      ...extraEnv,
    },
  });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString(), log: readFileSync(log, "utf8") };
}

test("fm-prwatch-reopen-guard: incident reproduction — done card reopened to planned stays planned", () => {
  const pr = "https://github.com/owner/vertex-research-public/pull/461";
  items([{ id: "v", t: "V", s: "done", l: pr, doneAt: 1767225600000 }]);
  const rSet = Bun.spawnSync(["python3", "-B", FM, "set", "v", "planned", "live check 5 failed"], {
    env: { ...env, HERDR_PANE_ID: "wB:p369" },
  });
  expect(rSet.exitCode).toBe(0);
  expect(typeof card("v").reopenedAt).toBe("number");
  expect(card("v").reopenedPr).toBe("github.com/owner/vertex-research-public#461");
  const gh = fakeGh({ state: "MERGED", mergedAt: "2026-01-01T00:00:00Z", mergeCommit: { oid: "b69e8c4" } });
  const r = runPrwatch(gh);
  expect(r.code).toBe(0);
  expect(r.log).toContain("v: reopened after merge, not changed");
  expect(card("v").s).toBe("planned");
});

test("fm-prwatch-reopen-guard: reopenedAt survives fm-spawn running and FM_AUTO partial", () => {
  const pr = "https://github.com/owner/r/pull/461";
  items([{ id: "v", t: "V", s: "done", l: pr }]);
  expect(fm("set", "v", "planned", "reopened").code).toBe(0);
  const reopenedAt = card("v").reopenedAt;
  expect(fm("field", "v", "job", "wB:p400").code).toBe(0);
  expect(fm("set", "v", "running", "fm-spawn: started").code).toBe(0);
  expect(card("v").reopenedAt).toBe(reopenedAt);
  const rAuto = Bun.spawnSync(["python3", "-B", FM, "set", "v", "partial", "job ended; no receipt"], {
    env: { ...env, FM_AUTO: "R1 dead job" },
  });
  expect(rAuto.exitCode).toBe(0);
  expect(fm("field", "v", "job", "-").code).toBe(0);
  expect(card("v").reopenedAt).toBe(reopenedAt);
  const gh = fakeGh({ state: "MERGED", mergedAt: "2026-01-01T00:00:00Z", mergeCommit: { oid: "abcdef1" } });
  const r = runPrwatch(gh);
  expect(r.code).toBe(0);
  expect(card("v").s).toBe("partial");
  expect(r.log).toContain("v: reopened after merge, not changed");
});

test("fm-prwatch-reopen-guard: unreceipted merge with FM_AUTO partial + fm-jobwatch W3 planned still closes", () => {
  const pr = "https://github.com/owner/r/pull/462";
  items([{ id: "u", t: "U", s: "running", job: "dead-tab", l: pr }]);
  // fm-autoclear moves running -> partial (FM_AUTO), then fm-jobwatch W3 moves partial -> planned (no FM_AUTO)
  const rAuto = Bun.spawnSync(["python3", "-B", FM, "set", "u", "partial", "job ended; no receipt; needs check"], {
    env: { ...env, FM_AUTO: "R1 dead job" },
  });
  expect(rAuto.exitCode).toBe(0);
  expect(fm("field", "u", "job", "-").code).toBe(0);
  expect(fm("set", "u", "planned", "auto-healed by fm-jobwatch").code).toBe(0);
  expect(card("u").reopenedAt).toBeUndefined();
  const gh = fakeGh({ state: "MERGED", mergedAt: "2026-01-01T00:00:00Z", mergeCommit: { oid: "abcdef1" } });
  const r = runPrwatch(gh);
  expect(r.code).toBe(0);
  expect(card("u").s).toBe("done");
});

test("fm-prwatch-reopen-guard: explicit --reopen protects non-done card; --reopen with done is rejected", () => {
  const pr = "https://github.com/owner/r/pull/463";
  items([{ id: "c", t: "C", s: "partial", l: pr }]);
  expect(fm("set", "c", "done", "nope", "--reopen").code).not.toBe(0);
  expect(fm("set", "c", "planned", "live check failed", "--reopen").code).toBe(0);
  expect(typeof card("c").reopenedAt).toBe("number");
  expect(card("c").reopenedPr).toBe("github.com/owner/r#463");
  const gh = fakeGh({ state: "MERGED", mergedAt: "2026-01-01T00:00:00Z", mergeCommit: { oid: "abcdef1" } });
  const r = runPrwatch(gh);
  expect(r.code).toBe(0);
  expect(card("c").s).toBe("planned");
});

test("fm-prwatch-reopen-guard: unread queued owner reply blocks fm-prwatch", () => {
  const pr = "https://github.com/owner/r/pull/464";
  items([{ id: "q", t: "Q", s: "partial", l: pr, queued: Date.now() }]);
  const gh = fakeGh({ state: "MERGED", mergedAt: "2026-01-01T00:00:00Z", mergeCommit: { oid: "abcdef1" } });
  const r = runPrwatch(gh);
  expect(r.code).toBe(0);
  expect(r.log).toContain("q: queued owner reply, not changed");
  expect(card("q").s).toBe("partial");
});

test("fm-prwatch-reopen-guard: new PR/MR clears guard; same PR (including after l = -) keeps it", () => {
  const pr1 = "https://github.com/owner/r/pull/461";
  items([{ id: "c", t: "C", s: "done", l: pr1 }]);
  expect(fm("set", "c", "planned", "reopened").code).toBe(0);
  const at = card("c").reopenedAt;
  // Same PR with trailing slash, case, and /files subpath variants keep reopenedAt
  expect(fm("field", "c", "l", "https://github.com/owner/r/pull/461/").code).toBe(0);
  expect(card("c").reopenedAt).toBe(at);
  expect(fm("field", "c", "l", "https://github.com/owner/R/pull/461/files").code).toBe(0);
  expect(card("c").reopenedAt).toBe(at);
  // Deep /blob/.../pull/N URL is NOT a PR URL and must not clear reopenedAt
  expect(fm("field", "c", "l", "https://github.com/owner/r/blob/main/docs/pull/999").code).toBe(0);
  expect(card("c").reopenedAt).toBe(at);
  // Clearing l with - or setting a non-PR URL keeps reopenedAt & reopenedPr
  expect(fm("field", "c", "l", "-").code).toBe(0);
  expect(card("c").reopenedAt).toBe(at);
  expect(card("c").reopenedPr).toBe("github.com/owner/r#461");
  expect(fm("field", "c", "l", "https://omarchy-rig.example/reports/test/").code).toBe(0);
  expect(card("c").reopenedAt).toBe(at);
  // Re-linking the same PR after intermediate l = - STILL keeps reopenedAt
  expect(fm("field", "c", "l", pr1).code).toBe(0);
  expect(card("c").reopenedAt).toBe(at);
  // Linking a different GitHub PR clears reopenedAt & reopenedPr
  expect(fm("field", "c", "l", "https://github.com/owner/r/pull/500").code).toBe(0);
  expect(card("c").reopenedAt).toBeUndefined();
  expect(card("c").reopenedPr).toBeUndefined();
  // GitLab MR with /-/merge_requests/ and nested subgroup clears reopenedAt
  expect(fm("set", "c", "done", "closed").code).toBe(0);
  expect(fm("set", "c", "planned", "reopened again").code).toBe(0);
  expect(typeof card("c").reopenedAt).toBe("number");
  expect(fm("field", "c", "l", "https://gitlab.com/org/sub/repo/-/merge_requests/17").code).toBe(0);
  expect(card("c").reopenedAt).toBeUndefined();
  expect(card("c").reopenedPr).toBeUndefined();
  // Self-hosted GitLab host:port MR clears reopenedAt; reopening with no l then linking a PR clears reopenedAt
  expect(fm("set", "c", "done", "closed 2").code).toBe(0);
  expect(fm("set", "c", "planned", "reopened 2").code).toBe(0);
  expect(fm("field", "c", "l", "https://omarchy-rig.ts.net:8443/owner/bot/-/merge_requests/9").code).toBe(0);
  expect(card("c").reopenedAt).toBeUndefined();
  items([{ id: "nol", t: "NoL", s: "done" }]);
  expect(fm("set", "nol", "planned", "reopened without l").code).toBe(0);
  expect(typeof card("nol").reopenedAt).toBe("number");
  expect(card("nol").reopenedPr).toBeUndefined();
  expect(fm("field", "nol", "l", "https://github.com/owner/r/pull/501").code).toBe(0);
  expect(card("nol").reopenedAt).toBeUndefined();
  // PR in src (l empty): reopening records reopenedPr from src, so copying same PR to l keeps reopenedAt
  items([{ id: "srcpr", t: "SrcPR", s: "done", src: pr1 }]);
  expect(fm("set", "srcpr", "planned", "reopened with src pr").code).toBe(0);
  expect(card("srcpr").reopenedPr).toBe("github.com/owner/r#461");
  expect(fm("field", "srcpr", "l", pr1).code).toBe(0);
  expect(typeof card("srcpr").reopenedAt).toBe("number");
});

test("fm-prwatch-reopen-guard: lock-side CAS stops ABA reopen, same-state PR swap, and concurrent queued", () => {
  const pr1 = "https://github.com/owner/r/pull/1";
  const pr2 = "https://github.com/owner/r/pull/2";
  const gh = fakeGh({ state: "MERGED", mergedAt: "2026-01-01T00:00:00Z", mergeCommit: { oid: "abcdef1" } });

  // 1) ABA reopen: partial -> done -> partial while gh pr view ran
  items([{ id: "aba", t: "ABA", s: "partial", l: pr1 }]);
  const abaRacer = join(dir, "aba-fm");
  writeFileSync(
    abaRacer,
    `#!/bin/sh\nFM_AUTO= python3 -B '${FM}' set aba done 'closed' >/dev/null\nFM_AUTO= python3 -B '${FM}' set aba planned 'reopen' >/dev/null\nFM_AUTO= python3 -B '${FM}' set aba partial 'back to partial' >/dev/null\nexec python3 -B '${FM}' "$@"\n`,
  );
  chmodSync(abaRacer, 0o755);
  let r = runPrwatch(gh, { FM_BIN: abaRacer });
  expect(r.code).toBe(0);
  expect(r.log).toContain("aba: card moved since the read");
  expect(card("aba").s).toBe("partial");
  expect(typeof card("aba").reopenedAt).toBe("number");

  // 2) Same-state PR swap: partial with PR #1 -> l changed to PR #2 while gh pr view ran
  items([{ id: "swap", t: "Swap", s: "partial", l: pr1 }]);
  const swapRacer = join(dir, "swap-fm");
  writeFileSync(swapRacer, `#!/bin/sh\nFM_AUTO= python3 -B '${FM}' field swap l '${pr2}' >/dev/null\nexec python3 -B '${FM}' "$@"\n`);
  chmodSync(swapRacer, 0o755);
  r = runPrwatch(gh, { FM_BIN: swapRacer });
  expect(r.code).toBe(0);
  expect(r.log).toContain("swap: card moved since the read");
  expect(card("swap").s).toBe("partial");
  expect(card("swap").l).toBe(pr2);

  // 3) Concurrent queued set on same state
  items([{ id: "qr", t: "QR", s: "partial", l: pr1 }]);
  const qRacer = join(dir, "q-fm");
  writeFileSync(qRacer, `#!/bin/sh\nFM_AUTO= python3 -B '${FM}' field qr queued '${Date.now()}' >/dev/null\nexec python3 -B '${FM}' "$@"\n`);
  chmodSync(qRacer, 0o755);
  r = runPrwatch(gh, { FM_BIN: qRacer });
  expect(r.code).toBe(0);
  expect(r.log).toContain("qr: card moved since the read");
  expect(card("qr").s).toBe("partial");
});

test("fm-prwatch-reopen-guard: CLOSED unmerged PR, fail-closed unknown merge time, same-second, malformed, FM_AUTO reopen", () => {
  const pr = "https://github.com/owner/r/pull/470";
  // CLOSED unmerged PR does not overwrite reopened card
  items([{ id: "cl", t: "CL", s: "done", l: pr }]);
  expect(fm("set", "cl", "planned", "rework on new branch").code).toBe(0);
  const ghClosed = fakeGh({ state: "CLOSED", closedAt: "2026-01-01T00:00:00Z" });
  let r = runPrwatch(ghClosed);
  expect(r.code).toBe(0);
  expect(r.log).toContain("cl: reopened after close, not changed");
  expect(card("cl").s).toBe("planned");
  expect(card("cl").n).toBe("rework on new branch");

  // Fail-closed when reopenedAt is valid and mergedAt is missing/unparseable
  items([{ id: "unk", t: "Unk", s: "planned", l: pr, reopenedAt: 1767225700000 }]);
  const ghNoTs = fakeGh({ state: "MERGED", mergedAt: "t", mergeCommit: { oid: "abcdef1" } });
  r = runPrwatch(ghNoTs);
  expect(r.code).toBe(0);
  expect(r.log).toContain("unk: reopened (merge time unknown), not changed");
  expect(card("unk").s).toBe("planned");

  // Same-second pre-merge reopenedAt (T.500Z vs T.000Z) does NOT block closing; T+1s DOES block
  const prTs = "https://github.com/owner/r/pull/471";
  const mergeSecMs = Date.parse("2026-01-01T00:00:00Z");
  items([
    { id: "same-sec", t: "SameSec", s: "partial", l: prTs, reopenedAt: mergeSecMs + 500 },
    { id: "next-sec", t: "NextSec", s: "partial", l: prTs, reopenedAt: mergeSecMs + 1000 },
    { id: "bad-bool", t: "Bool", s: "partial", l: prTs, reopenedAt: true },
    { id: "bad-str", t: "Str", s: "partial", l: prTs, reopenedAt: "9999999999999" },
    { id: "bad-neg", t: "Neg", s: "partial", l: prTs, reopenedAt: -5 },
  ]);
  const ghTs = fakeGh({ state: "MERGED", mergedAt: "2026-01-01T00:00:00Z", mergeCommit: { oid: "abcdef1" } });
  r = runPrwatch(ghTs);
  expect(r.code).toBe(0);
  expect(card("same-sec").s).toBe("done");
  expect(card("next-sec").s).toBe("partial");
  expect(card("bad-bool").s).toBe("done");
  expect(card("bad-str").s).toBe("done");
  expect(card("bad-neg").s).toBe("done");

  // Naive ISO timestamp (no timezone) fails closed when reopenedAt is valid
  const prNaive = "https://github.com/owner/r/pull/472";
  items([{ id: "naive", t: "Naive", s: "planned", l: prNaive, reopenedAt: mergeSecMs - 10000 }]);
  const ghNaive = fakeGh({ state: "MERGED", mergedAt: "2026-01-01T00:00:00", mergeCommit: { oid: "abcdef1" } });
  r = runPrwatch(ghNaive);
  expect(r.code).toBe(0);
  expect(r.log).toContain("naive: reopened (merge time unknown), not changed");
  expect(card("naive").s).toBe("planned");

  // Pre-1970 mergedAt fails closed as unknown when reopenedAt is valid
  const prOld = "https://github.com/owner/r/pull/473";
  items([{ id: "oldts", t: "OldTs", s: "planned", l: prOld, reopenedAt: 1767225700000 }]);
  const ghOld = fakeGh({ state: "MERGED", mergedAt: "1969-12-31T23:59:59Z", mergeCommit: { oid: "abcdef1" } });
  r = runPrwatch(ghOld);
  expect(r.code).toBe(0);
  expect(r.log).toContain("oldts: reopened (merge time unknown), not changed");
  expect(card("oldts").s).toBe("planned");

  // Raw JSON NaN / Infinity reopenedAt is rejected by math.isfinite (ignored -> card closes)
  const prNan = "https://github.com/owner/r/pull/474";
  writeFileSync(
    join(dir, "items.json"),
    `{"updated":"","items":[{"id":"nan-c","t":"NaN","s":"partial","l":"${prNan}","reopenedAt":NaN},{"id":"inf-c","t":"Inf","s":"partial","l":"${prNan}","reopenedAt":Infinity}]}`,
  );
  const ghNan = fakeGh({ state: "MERGED", mergedAt: "2026-01-01T00:00:00Z", mergeCommit: { oid: "abcdef1" } });
  r = runPrwatch(ghNan);
  expect(r.code).toBe(0);
  expect(card("nan-c").s).toBe("done");
  expect(card("inf-c").s).toBe("done");

  // FM_AUTO reopen from done does not stamp reopenedAt, so fm-prwatch closes it cleanly
  const prAut = "https://github.com/owner/r/pull/475";
  items([{ id: "aut", t: "Aut", s: "done", l: prAut }]);
  const rAuto = Bun.spawnSync(["python3", "-B", FM, "set", "aut", "planned", "prguard reopen"], {
    env: { ...env, FM_AUTO: "fm-prguard" },
  });
  expect(rAuto.exitCode).toBe(0);
  expect(card("aut").reopenedAt).toBeUndefined();
  r = runPrwatch(ghNan);
  expect(r.code).toBe(0);
  expect(card("aut").s).toBe("done");

  // Card with GitLab MR in l and GitHub PR in src does not trigger MOVED retry loop in fm-prwatch
  items([{ id: "gl", t: "GL", s: "partial", l: "https://gitlab.com/org/repo/-/merge_requests/7", src: prAut }]);
  r = runPrwatch(ghNan);
  expect(r.code).toBe(0);
  expect(card("gl").s).toBe("partial");
  expect(r.log).not.toContain("gl: card moved");

  // CLI validation: duplicate or malformed --expect-pr / --not-reopened-after rejected
  items([{ id: "cli", t: "CLI", s: "partial", l: prAut }]);
  expect(fm("set", "cli", "done", "x", "--expect-pr", "--action").code).not.toBe(0);
  expect(fm("set", "cli", "done", "x", "--expect-pr", "github.com/o/r#1", "--expect-pr", "github.com/o/r#2").code).not.toBe(0);
  expect(fm("set", "cli", "done", "x", "--not-reopened-after", "1000", "--not-reopened-after", "2000").code).not.toBe(0);
});

// Card prwatch-post-merge-deploy-cards: a deploy card made after the merge, with the merged PR linked, was closed within
// a minute, so the deploy never ran (vertex-deploy-macro-sentiment-pr642: merged 15:02:09Z, made 15:02:59Z, closed 15:03:27Z).
test("fm-prwatch created guard: a real `fm add` + `fm field l` deploy card for a merged PR stays planned", () => {
  items([]);
  expect(fm("add", "deploy", "planned", "vertex", "Off-hours vertex-openbb install (PR #642)").code).toBe(0);
  expect(fm("field", "deploy", "l", "https://github.com/owner/r/pull/642").code).toBe(0);
  const gh = fakeGh({ state: "MERGED", mergedAt: "2026-01-01T00:00:00Z", mergeCommit: { oid: "0dbe970" } });
  let r = runPrwatch(gh);
  expect(r.code).toBe(0);
  expect(r.log).toContain("deploy: card made after merge, not changed");
  expect(card("deploy").s).toBe("planned");
  // Logged once, not every minute.
  r = runPrwatch(gh);
  expect(r.log.split("deploy: card made after merge").length).toBe(2);
});

test("fm-prwatch created guard: only a card made in a later second than the merge/close is kept", () => {
  const l = "https://github.com/owner/r/pull/480";
  const at = Date.parse("2026-01-01T00:00:00Z");
  const base = { t: "T", s: "planned", l };
  items([
    { ...base, id: "before", created: at - 60_000 },
    { ...base, id: "same-sec", created: at + 999 },
    { ...base, id: "after", created: at + 1000 },
    { ...base, id: "no-created" },
    { ...base, id: "bad-created", created: "9999999999999" },
    { ...base, id: "orphan-pr-r-480", created: at + 5000 }, // its goal is the PR itself
    { ...base, id: "finish-pr-480-r", created: at + 5000 }, // same goal, card made by hand
  ]);
  const merged = { state: "MERGED", mergedAt: "2026-01-01T00:00:00Z", mergeCommit: { oid: "abcdef1" } };
  expect(runPrwatch(fakeGh(merged)).code).toBe(0);
  expect(card("after").s).toBe("planned");
  for (const id of ["before", "same-sec", "no-created", "bad-created", "orphan-pr-r-480", "finish-pr-480-r"]) expect(card(id).s).toBe("done");

  // No valid merge time: as before, the card closes.
  const lu = "https://github.com/owner/r/pull/483";
  items([{ ...base, l: lu, id: "no-merge-time", created: at + 5000 }, { ...base, id: "after", created: at + 1000 }]);
  expect(runPrwatch(fakeGh({ ...merged, mergedAt: null })).code).toBe(0);
  expect(card("no-merge-time").s).toBe("done");
  expect(card("after").s).toBe("planned"); // its merge time is cached from the first run

  // Its own later PR still closes the card.
  expect(fm("field", "after", "l", "https://github.com/owner/r/pull/481").code).toBe(0);
  expect(runPrwatch(fakeGh({ ...merged, mergedAt: "2026-01-02T00:00:00Z" })).code).toBe(0);
  expect(card("after").s).toBe("done");

  // A PR closed without merge: a card made later is not set to partial, an older card is.
  const lc = "https://github.com/owner/r/pull/482";
  items([{ ...base, l: lc, id: "redo", created: at + 1000 }, { ...base, l: lc, id: "old", created: at - 1000 }]);
  const r = runPrwatch(fakeGh({ state: "CLOSED", closedAt: "2026-01-01T00:00:00Z" }));
  expect(r.log).toContain("redo: card made after close, not changed");
  expect(card("redo").s).toBe("planned");
  expect(card("old").s).toBe("partial");
});

// Card orphan-pr-omp-discord-bot-338: fm-autoclear reads by + auto to know its own last write, so its stopped receipt run
// is retried. Every automatic write must stamp its reason, `fm q` and `fm action` too.
test("fm q and fm action stamp the automatic reason, and a stopped receipt run is retried", () => {
  const q = "https://discord.com/channels/1/2/3";
  const at = Date.now() - 600_000;
  items([{ id: "c", t: "C", area: "tools", s: "running", job: "tab", cts: at - 1000 }]);
  mkdirSync(join(dir, "receipts"), { recursive: true });
  writeFileSync(join(dir, "receipts", "c.json"), JSON.stringify({ card: "c", result: "blocked", summary: "needs a choice", q, tsMs: at }));
  env.FM_AUTO = "R11 receipt link"; // the first write of a run that stops here
  expect(fm("q", "c", q).code).toBe(0);
  expect(card("c").by).toBe("autoclear");
  expect(card("c").auto).toContain(" R11 receipt link");
  delete env.FM_AUTO;
  // The next run: the receipt is 10 minutes older than that write, and it still applies.
  const r = Bun.spawnSync(["python3", "-B", join(KIT, "fm-autoclear")], { env: { ...env, FM_BIN: FM } });
  expect(r.exitCode).toBe(0);
  expect(card("c").s).toBe("waiting");
  expect(card("c").receipt).toBe(String(at));
  env.FM_AUTO = "fm-needs-invariant";
  expect(fm("action", "c", "Answer the menu").code).toBe(0);
  expect(card("c").auto).toContain(" fm-needs-invariant");
});
