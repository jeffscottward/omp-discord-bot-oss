// Card bot-firstmate-tests-v4-runner (plan docs/firstmate-tests-v4-runner/plan.md): `firstmate-tests --v4` is the shared
// runner for the v4 dashboard suites. firstmate-dashboard scripts/v4-parity.mjs calls it, so these rules must hold.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";

const REPO = join(import.meta.dir, "..", "..");
const RUNNER_SRC = join(REPO, "kit/bin/firstmate-tests");
let work = "";
let n = 0;

beforeAll(() => {
  work = mkdtempSync(join(tmpdir(), "fmtests-v4-"));
});
afterAll(() => {
  rmSync(work, { recursive: true, force: true });
});

// A stub suite appends one JSON record per attempt (argv, env, cwd) and exits with the code its plan says.
// plan: "pass", "fail", "flaky" (fails on the first attempt only), "sleep" (runs 30 s).
function suite(plan: string): string {
  return `const fs = require("node:fs");
const rec = process.env.REC;
const name = require("node:path").basename(__filename);
const prev = fs.existsSync(rec) ? fs.readFileSync(rec, "utf8").split("\\n").filter((l) => l && JSON.parse(l).name === name).length : 0;
fs.appendFileSync(rec, JSON.stringify({ name, argv: process.argv.slice(2), BASE: process.env.BASE ?? null, DATA: process.env.DATA ?? null,
  OUT: process.env.OUT ?? null, SHOT_DIR: process.env.SHOT_DIR ?? null, cwd: process.cwd() }) + "\\n");
console.log("suite " + name + " attempt " + (prev + 1));
const plan = ${JSON.stringify(plan)};
if (plan === "sleep") setTimeout(() => process.exit(0), 30000);
else process.exit(plan === "pass" || (plan === "flaky" && prev > 0) ? 0 : 1);
`;
}

type Setup = { dir: string; kit: string; home: string; suites: string; rec: string; runner: string };

function setup(plans: Record<string, string>): Setup {
  const dir = join(work, `case-${++n}`);
  const kit = join(dir, "kit");
  const suites = join(kit, "dashboard/tests");
  mkdirSync(join(kit, "bin"), { recursive: true });
  mkdirSync(suites, { recursive: true });
  const runner = join(kit, "bin/firstmate-tests");
  writeFileSync(runner, readFileSync(RUNNER_SRC));
  chmodSync(runner, 0o755);
  for (const [name, plan] of Object.entries(plans)) writeFileSync(join(suites, name), suite(plan));
  const home = join(dir, "home");
  mkdirSync(home, { recursive: true });
  return { dir, kit, home, suites, rec: join(dir, "rec.jsonl"), runner };
}

function env(s: Setup, extra: Record<string, string> = {}): Record<string, string> {
  const e: Record<string, string> = { ...(process.env as Record<string, string>), HOME: s.home, OMP_KIT_ENV: "/dev/null", REC: s.rec };
  for (const k of ["BASE", "DATA", "OUT", "SHOT_DIR", "FM_DIR", "FM_WEB_DIR", "FM_TESTS_LIVE", "BOT_INSTALL_DIR", "REPORTS_PORT",
    "REPORTS_WEB_DIR", "FMDB_REPO", "FM_V4_URL", "FM_DASHBOARD_URL", "FM_TESTS_REEXEC", "OMP_NOTIFY"]) delete e[k];
  return { ...e, ...extra };
}

function run(s: Setup, args: string[], extra: Record<string, string> = {}) {
  const r = spawnSync(s.runner, args, { env: env(s, extra), encoding: "utf8", timeout: 60000 });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

function records(s: Setup): Array<Record<string, any>> {
  if (!existsSync(s.rec)) return [];
  return readFileSync(s.rec, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
}

const FRONT = "http://127.0.0.1:9/reports/firstmate/";
const DATA = "http://127.0.0.1:9/firstmate/";

describe("firstmate-tests --v4 (card bot-firstmate-tests-v4-runner)", () => {
  test("check 1: link-contract gets <front>?tab=all and no BASE/DATA; other suites get BASE and DATA, own OUT/SHOT_DIR, cwd = suites", () => {
    const s = setup({ "link-contract-e2e.cjs": "pass", "queued-state-e2e.cjs": "pass", "helper.cjs": "fail" });
    const r = run(s, ["--v4", FRONT, DATA, "--suites", s.suites], { BASE: "leak", DATA: "leak" });
    expect(r.code, r.out + r.err).toBe(0);
    expect(r.out).toContain("ok   v4:link-contract-e2e.cjs\n");
    expect(r.out).toContain("ok   v4:queued-state-e2e.cjs\n");
    expect(r.out).toMatch(/^PASS: 2 passed, 0 failed$/m);
    const recs = records(s);
    expect(recs.map((x) => x.name)).toEqual(["link-contract-e2e.cjs", "queued-state-e2e.cjs"]);
    const [lc, qs] = recs as [Record<string, any>, Record<string, any>];
    expect(lc.argv).toEqual([`${FRONT}?tab=all`]);
    expect(lc.BASE).toBeNull();
    expect(lc.DATA).toBeNull();
    expect(qs.argv).toEqual([]);
    expect(qs.BASE).toBe(FRONT);
    expect(qs.DATA).toBe(DATA);
    expect(qs.OUT).toMatch(/firstmate-tests\.[^/]+\/shots\/queued-state-e2e\.cjs$/);
    expect(qs.SHOT_DIR).toBe(qs.OUT);
    expect(qs.cwd).toBe(s.suites);
  });

  test("default suites folder is the kit copy next to the runner", () => {
    const s = setup({ "a-e2e.cjs": "pass" });
    const r = run(s, ["--v4", FRONT, DATA]);
    expect(r.code, r.out + r.err).toBe(0);
    expect(records(s).map((x) => x.name)).toEqual(["a-e2e.cjs"]);
  });

  test("check 2: one retry; flaky pass line; a second failure prints FAIL, its log tail and exits 1", () => {
    const s = setup({ "a-e2e.cjs": "flaky", "b-e2e.cjs": "fail" });
    const r = run(s, ["--v4", FRONT, DATA, "--suites", s.suites]);
    expect(r.code).toBe(1);
    expect(r.out).toContain("ok   v4:a-e2e.cjs (flaky: passed on retry)\n");
    expect(r.out).toContain("FAIL v4:b-e2e.cjs\n    suite b-e2e.cjs attempt 1\n    ---- retry v4:b-e2e.cjs\n    suite b-e2e.cjs attempt 2\n");
    expect(r.out).not.toContain("suite a-e2e.cjs attempt");
    expect(r.out).toMatch(/^FAIL: 1 passed, 1 failed \(v4:b-e2e\.cjs\)$/m);
    expect(records(s).filter((x) => x.name === "b-e2e.cjs")).toHaveLength(2);
  });

  test("--out keeps the v4 log and the per-suite screenshot folders", () => {
    const s = setup({ "a-e2e.cjs": "pass" });
    const out = join(s.dir, "out");
    const r = run(s, ["--v4", FRONT, DATA, "--suites", s.suites, "--out", out]);
    expect(r.code, r.out + r.err).toBe(0);
    expect(readFileSync(join(out, "v4.log"), "utf8")).toContain("suite a-e2e.cjs attempt 1");
    expect(existsSync(join(out, "shots/a-e2e.cjs"))).toBe(true);
    expect(records(s)[0]?.OUT).toBe(join(out, "shots/a-e2e.cjs"));
  });

  test("a process a suite leaves behind is killed after its attempt", () => {
    const s = setup({});
    const pidFile = join(s.dir, "left.pid");
    writeFileSync(
      join(s.suites, "leaves-e2e.cjs"),
      `const { spawn } = require("node:child_process");
const c = spawn("sleep", ["60"], { stdio: "ignore" }); c.unref();
require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(c.pid));
process.exit(0);
`,
    );
    const r = run(s, ["--v4", FRONT, DATA, "--suites", s.suites]);
    expect(r.code, r.out + r.err).toBe(0);
    const pid = Number(readFileSync(pidFile, "utf8"));
    // SIGKILL was sent before the runner exited; the kernel may need a moment to finish it, and a killed orphan can
    // stay a zombie until PID 1 reaps it. Gone = no /proc entry or state Z (real processes; no fake clock applies).
    const gone = () => {
      try {
        return / Z /.test(readFileSync(`/proc/${pid}/stat`, "utf8").replace(/^\d+ \(.*\)/, ""));
      } catch {
        return true; // no /proc entry: reaped
      }
    };
    const t0 = Date.now();
    while (!gone() && Date.now() - t0 < 2000) Bun.sleepSync(20);
    expect(gone()).toBe(true);
  });

  test("a re-exec of the current release gets every argument", () => {
    const root = join(work, `reexec-${++n}`);
    const oldRel = join(root, "releases", "111111111111");
    const curRel = join(root, "releases", "222222222222");
    const home = join(root, "home");
    mkdirSync(join(oldRel, "kit/bin"), { recursive: true });
    mkdirSync(join(curRel, "kit/bin"), { recursive: true });
    mkdirSync(home, { recursive: true });
    writeFileSync(join(curRel, "INSTALLED_FROM"), "2\n");
    writeFileSync(join(oldRel, "kit/bin/firstmate-tests"), readFileSync(RUNNER_SRC));
    chmodSync(join(oldRel, "kit/bin/firstmate-tests"), 0o755);
    writeFileSync(join(curRel, "kit/bin/firstmate-tests"), '#!/bin/sh\nprintf "%s|" "$@"\n');
    chmodSync(join(curRel, "kit/bin/firstmate-tests"), 0o755);
    spawnSync("ln", ["-s", "releases/222222222222", join(root, "current")]);
    const r = spawnSync(join(oldRel, "kit/bin/firstmate-tests"), ["--v4", FRONT, DATA, "--only", "a", "--", "sh", "-c", "echo x"], {
      env: { ...(process.env as Record<string, string>), HOME: home, BOT_INSTALL_DIR: root, OMP_KIT_ENV: "/dev/null" },
      encoding: "utf8",
    });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toBe(`--v4|${FRONT}|${DATA}|--only|a|--|sh|-c|echo x|`);
  });

  test("the file carries the protocol marker that callers read", () => {
    expect(readFileSync(RUNNER_SRC, "utf8")).toMatch(/^# firstmate-tests-v4-protocol: 1$/m);
  });

  test("check 3: an attempt longer than --timeout fails", () => {
    const s = setup({ "slow-e2e.cjs": "sleep" });
    const t0 = Date.now();
    const r = run(s, ["--v4", FRONT, DATA, "--suites", s.suites, "--timeout", "1"]);
    expect(r.code).toBe(1);
    expect(r.out).toContain("FAIL v4:slow-e2e.cjs\n");
    expect(Date.now() - t0).toBeLessThan(20000);
  });

  test("check 4: the before command runs before each attempt; its failure exits 2 and stops the run", () => {
    const s = setup({ "a-e2e.cjs": "flaky", "b-e2e.cjs": "pass" });
    const log = join(s.dir, "before.log");
    // A relative path in the before command means the caller's folder (the runner itself cds into the suites folder).
    const r = spawnSync(s.runner, ["--v4", FRONT, DATA, "--suites", s.suites, "--", "sh", "-c", "echo hook >> before.log"], {
      env: env(s),
      encoding: "utf8",
      cwd: s.dir,
    });
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(readFileSync(log, "utf8").trim().split("\n")).toHaveLength(3); // a twice, b once

    const s2 = setup({ "a-e2e.cjs": "pass", "b-e2e.cjs": "pass" });
    const r2 = run(s2, ["--v4", FRONT, DATA, "--suites", s2.suites, "--", "sh", "-c", "echo sync broke; exit 7"]);
    expect(r2.code).toBe(2);
    expect(r2.out).toContain("SETUP ERROR: v4 before command failed (exit 7); last lines:\n    sync broke\n");
    expect(records(s2)).toHaveLength(0);
  });

  test("check 5: --only runs only the named suites (with or without -e2e.cjs); an unknown name exits 2", () => {
    const s = setup({ "a-e2e.cjs": "pass", "b-e2e.cjs": "pass", "c-e2e.cjs": "pass" });
    const r = run(s, ["--v4", FRONT, DATA, "--suites", s.suites, "--only", "c,a-e2e.cjs"]);
    expect(r.code, r.out + r.err).toBe(0);
    expect(records(s).map((x) => x.name)).toEqual(["a-e2e.cjs", "c-e2e.cjs"]);

    const r2 = run(s, ["--v4", FRONT, DATA, "--suites", s.suites, "--only", "a,nope"]);
    expect(r2.code).toBe(2);
    expect(r2.err).toContain("unknown suite: nope-e2e.cjs");
    const r3 = run(s, ["--v4", FRONT, DATA, "--suites", s.suites, "--only", `a,../${s.suites.split("/").pop()}/b`]);
    expect(r3.code).toBe(2);
    expect(r3.err).toContain("suite name must be a file name");
  });

  test("usage and setup errors exit 2", () => {
    const s = setup({ "a-e2e.cjs": "pass" });
    const empty = join(s.dir, "empty");
    mkdirSync(empty);
    expect(run(s, ["--v4", FRONT]).code).toBe(2);
    expect(run(s, ["--v4", FRONT, DATA, "--live"]).code).toBe(2);
    expect(run(s, ["--alert", "--v4", FRONT, DATA]).code).toBe(2);
    expect(run(s, ["--only", "a"]).code).toBe(2);
    expect(run(s, ["--v4", FRONT, DATA, "--timeout", "0"]).code).toBe(2);
    expect(run(s, ["--v4", FRONT, DATA, "--"]).code).toBe(2);
    expect(run(s, ["--v4", FRONT, DATA, "--suites", join(s.dir, "missing")]).code).toBe(2);
    const r = run(s, ["--v4", FRONT, DATA, "--suites", empty]);
    expect(r.code).toBe(2);
    expect(r.out).toContain("SETUP ERROR: no *-e2e.cjs suites");
    const h = run(s, ["--help"]);
    expect(h.code).toBe(0);
    expect(h.out).toContain("--v4 <front> <data>");
    expect(records(s)).toHaveLength(0);
  });

  test("check 6: --v4 runs while run.lock is held and leaves the timer state files unchanged", async () => {
    const s = setup({ "a-e2e.cjs": "fail" });
    const state = join(s.home, ".local/state/firstmate-tests");
    mkdirSync(state, { recursive: true });
    const files = { "last.log": "timer log\n", fails: "2\n", "history.log": "old line\n", alerted: "" };
    for (const [f, v] of Object.entries(files)) writeFileSync(join(state, f), v);
    // Hold run.lock as a timer run would; the holder prints "held" once it has the lock.
    const holder = spawn("flock", ["-x", join(state, "run.lock"), "sh", "-c", "echo held; exec sleep 20"], {
      stdio: ["ignore", "pipe", "ignore"],
      detached: true, // own group, so finally can stop flock and its sleep together
    });
    try {
      await once(holder.stdout!, "data");
      const r = run(s, ["--v4", FRONT, DATA, "--suites", s.suites]);
      expect(r.code).toBe(1);
      expect(r.out).not.toContain("already running");
      expect(r.out).toContain("FAIL v4:a-e2e.cjs");
      for (const [f, v] of Object.entries(files)) expect(readFileSync(join(state, f), "utf8")).toBe(v);
    } finally {
      process.kill(-holder.pid!, "SIGKILL");
    }
  });

  test("SIGTERM stops the running suite at once (timeout's own process group)", async () => {
    const s = setup({ "slow-e2e.cjs": "sleep" });
    const child = spawn(s.runner, ["--v4", FRONT, DATA, "--suites", s.suites], { env: env(s), stdio: "ignore" });
    const t0 = Date.now();
    // The suite runs in another process (timeout's own group) with output in the runner's log: the record file is the
    // only start signal, so poll it (real processes; fake timers cannot drive them).
    while (records(s).length === 0 && Date.now() - t0 < 15000) await Bun.sleep(50);
    expect(records(s)).toHaveLength(1);
    const pids = spawnSync("pgrep", ["-f", `${s.suites}/slow-e2e.cjs`], { encoding: "utf8" }).stdout.trim();
    expect(pids).not.toBe("");
    const t1 = Date.now();
    child.kill("SIGTERM");
    const [code] = await once(child, "exit");
    expect(code).toBe(143);
    expect(Date.now() - t1).toBeLessThan(5000);
    // stop_child waits for timeout(1), which waits for its child, so the suite is gone when the runner exits.
    for (const pid of pids.split("\n")) expect(() => process.kill(Number(pid), 0)).toThrow();
  });

  test("check 7: the timer v4 block runs v4-dbsync once, then the same v4 rules (no before command, no OUT)", () => {
    const s = setup({ "link-contract-e2e.cjs": "pass", "queued-state-e2e.cjs": "pass" });
    // Stubs for the non-v4 timer steps, so only the v4 block is under test.
    writeFileSync(join(s.kit, "bin/fm-autoclear"), "#!/bin/sh\nexit 0\n");
    writeFileSync(join(s.kit, "install.sh"), "#!/bin/sh\nexit 0\n");
    chmodSync(join(s.kit, "bin/fm-autoclear"), 0o755);
    chmodSync(join(s.kit, "install.sh"), 0o755);
    for (const f of ["fm-unit-test.py", "sweep-notify-test.py"]) writeFileSync(join(s.suites, f), "print('ok')\n");
    writeFileSync(join(s.suites, "lib-serve-fixture-test.cjs"), "console.log('ok');\n");
    const fmdb = join(s.dir, "fmdb");
    mkdirSync(join(fmdb, "scripts"), { recursive: true });
    const syncLog = join(s.dir, "sync.log");
    writeFileSync(join(fmdb, "scripts/fmdb-sync.py"), `open(${JSON.stringify(syncLog)}, "a").write("sync\\n")\n`);
    const stubBin = join(s.dir, "stubbin");
    mkdirSync(stubBin);
    writeFileSync(join(stubBin, "systemctl"), "#!/bin/sh\nexit 0\n");
    chmodSync(join(stubBin, "systemctl"), 0o755);
    const v4 = "http://127.0.0.1:9/v4/";
    const r = run(s, [], {
      PATH: `${stubBin}:${process.env.PATH}`,
      FMDB_REPO: fmdb,
      FM_V4_URL: v4,
      REPORTS_PORT: "9",
      FM_TESTS_LIVE: "0",
      FM_DIR: join(s.dir, "no-fm-dir"),
    });
    expect(r.code, r.out + r.err).toBe(0);
    expect(r.out).toContain("ok   v4-dbsync\n");
    expect(r.out).toContain("ok   v4:link-contract-e2e.cjs\n");
    expect(r.out).toContain("ok   v4:queued-state-e2e.cjs\n");
    expect(readFileSync(syncLog, "utf8")).toBe("sync\n");
    const v4recs = records(s).filter((x) => x.BASE === v4 || x.argv[0]?.startsWith(v4));
    expect(v4recs).toEqual([
      { name: "link-contract-e2e.cjs", argv: [`${v4}?tab=all`], BASE: null, DATA: null, OUT: null, SHOT_DIR: null, cwd: s.suites },
      { name: "queued-state-e2e.cjs", argv: [], BASE: v4, DATA: "http://127.0.0.1:9/firstmate/", OUT: null, SHOT_DIR: null, cwd: s.suites },
    ]);
    // The timer path still writes its state.
    expect(readFileSync(join(s.home, ".local/state/firstmate-tests/history.log"), "utf8")).toMatch(/pass=\d+ fail=0/);
  });
});
