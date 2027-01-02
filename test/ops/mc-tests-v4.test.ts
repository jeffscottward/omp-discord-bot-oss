// Card bot-firstmate-tests-v4-runner (plan docs/mc-tests-v4-runner/plan.md): `mc-tests --v4` is the shared
// runner for the v4 dashboard suites. mc-dashboard scripts/v4-parity.mjs calls it, so these rules must hold.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";

const REPO = join(import.meta.dir, "..", "..");
const RUNNER_SRC = join(REPO, "kit/bin/mc-tests");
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
  OUT: process.env.OUT ?? null, SHOT_DIR: process.env.SHOT_DIR ?? null, MC_DASHBOARD_URL: process.env.MC_DASHBOARD_URL ?? null, cwd: process.cwd() }) + "\\n");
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
  const runner = join(kit, "bin/mc-tests");
  writeFileSync(runner, readFileSync(RUNNER_SRC));
  chmodSync(runner, 0o755);
  for (const [name, plan] of Object.entries(plans)) writeFileSync(join(suites, name), suite(plan));
  const home = join(dir, "home");
  mkdirSync(home, { recursive: true });
  return { dir, kit, home, suites, rec: join(dir, "rec.jsonl"), runner };
}

function env(s: Setup, extra: Record<string, string> = {}): Record<string, string> {
  const e: Record<string, string> = { ...(process.env as Record<string, string>), HOME: s.home, OMP_KIT_ENV: "/dev/null", REC: s.rec };
  for (const k of ["BASE", "DATA", "OUT", "SHOT_DIR", "MC_DIR", "MC_WEB_DIR", "MC_TESTS_LIVE", "MC_V2_SMOKE", "BOT_INSTALL_DIR", "REPORTS_PORT",
    "REPORTS_WEB_DIR", "FMDB_REPO", "MC_V4_URL", "MC_DASHBOARD_URL", "MC_TESTS_REEXEC", "OMP_NOTIFY"]) delete e[k];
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

const FRONT = "http://127.0.0.1:9/reports/chief/";
const DATA = "http://127.0.0.1:9/chief/";

describe("mc-tests --v4 (card bot-firstmate-tests-v4-runner)", () => {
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
    expect(qs.OUT).toMatch(/mc-tests\.[^/]+\/shots\/queued-state-e2e\.cjs$/);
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

  // Card unit-mc-tests-fix: the rig's /tmp quota was full, so every browser suite failed with EDQUOT.
  describe("run folder", () => {
    // The Discord sandbox mounts / read-only; there the runner falls back to /tmp.
    const writable = (dir: string) => {
      try {
        rmSync(mkdtempSync(join(dir, "fmtests-w-")), { recursive: true });
        return true;
      } catch {
        return false;
      }
    };
    const tmpSuite = `require("node:fs").writeFileSync(process.env.REC, process.env.TMPDIR);`;
    const runTmp = (extra: Record<string, string>, noWrite = "") => {
      const s = setup({});
      writeFileSync(join(s.suites, "a-e2e.cjs"), tmpSuite);
      const e = env(s);
      delete e.TMPDIR;
      if (noWrite) {
        // A mktemp that cannot write there.
        const bin = join(s.dir, "bin");
        mkdirSync(bin);
        writeFileSync(join(bin, "mktemp"), `#!/bin/sh\ncase "$*" in *${noWrite}/*) exit 1 ;; esac\nPATH=\${PATH#*:} exec mktemp "$@"\n`);
        chmodSync(join(bin, "mktemp"), 0o755);
        extra = { PATH: `${bin}:${e.PATH}` };
      }
      const r = spawnSync(s.runner, ["--v4", "http://127.0.0.1:1/", "/dev/null"], { env: { ...e, ...extra }, encoding: "utf8", timeout: 60000 });
      expect(r.stdout + r.stderr).toContain("ok   v4:a-e2e.cjs");
      const used = readFileSync(s.rec, "utf8");
      expect(existsSync(used)).toBe(false); // removed when the run ends
      return used;
    };
    test.skipIf(!writable("/var/tmp"))("is on disk (/var/tmp) when TMPDIR is not set", () => {
      expect(runTmp({})).toMatch(/^\/var\/tmp\/mc-tests\.\w{6}$/);
    });
    test("falls back to /tmp when /var/tmp cannot be written", () => {
      expect(runTmp({}, "/var/tmp")).toMatch(/^\/tmp\/mc-tests\.\w{6}$/);
    });
    test("no browser suite writes to a fixed /tmp folder (it must use the run folder)", () => {
      const dir = join(REPO, "kit/dashboard/tests");
      // Any quoted path that starts with /tmp, except the last choice of runTmp and the input of the escape test.
      const allowed = ['path.join("/tmp", prefix)', 'lib.serveFixture({ "/tmp/escape.json": "x" })'];
      const fixed = readdirSync(dir).filter((f) => {
        if (!f.endsWith(".cjs")) return false;
        const src = allowed.reduce((t, a) => t.replace(a, ""), readFileSync(join(dir, f), "utf8"));
        return /["'`]\/tmp(?![\w-])/.test(src);
      });
      expect(fixed).toEqual([]);
    });
    test("is in TMPDIR when that is set", () => {
      const own = mkdtempSync(join(work, "own-"));
      expect(runTmp({ TMPDIR: own }).startsWith(`${own}/mc-tests.`)).toBe(true);
    });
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
    writeFileSync(join(oldRel, "kit/bin/mc-tests"), readFileSync(RUNNER_SRC));
    chmodSync(join(oldRel, "kit/bin/mc-tests"), 0o755);
    writeFileSync(join(curRel, "kit/bin/mc-tests"), '#!/bin/sh\nprintf "%s|" "$@"\n');
    chmodSync(join(curRel, "kit/bin/mc-tests"), 0o755);
    spawnSync("ln", ["-s", "releases/222222222222", join(root, "current")]);
    const r = spawnSync(join(oldRel, "kit/bin/mc-tests"), ["--v4", FRONT, DATA, "--only", "a", "--", "sh", "-c", "echo x"], {
      env: { ...(process.env as Record<string, string>), HOME: home, BOT_INSTALL_DIR: root, OMP_KIT_ENV: "/dev/null" },
      encoding: "utf8",
    });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toBe(`--v4|${FRONT}|${DATA}|--only|a|--|sh|-c|echo x|`);
  });

  test("the file carries the protocol marker that callers read", () => {
    expect(readFileSync(RUNNER_SRC, "utf8")).toMatch(/^# mc-tests-v4-protocol: 1$/m);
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
    const state = join(s.home, ".local/state/mc-tests");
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
    writeFileSync(join(s.kit, "bin/mc-autoclear"), "#!/bin/sh\nexit 0\n");
    writeFileSync(join(s.kit, "install.sh"), "#!/bin/sh\nexit 0\n");
    chmodSync(join(s.kit, "bin/mc-autoclear"), 0o755);
    chmodSync(join(s.kit, "install.sh"), 0o755);
    for (const f of ["mc-unit-test.py", "sweep-notify-test.py"]) writeFileSync(join(s.suites, f), "print('ok')\n");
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
      MC_V4_URL: v4,
      REPORTS_PORT: "9",
      MC_TESTS_LIVE: "0",
      MC_DIR: join(s.dir, "no-mc-dir"),
    });
    expect(r.code, r.out + r.err).toBe(0);
    expect(r.out).toContain("ok   v4-dbsync\n");
    expect(r.out).toContain("ok   v4:link-contract-e2e.cjs\n");
    expect(r.out).toContain("ok   v4:queued-state-e2e.cjs\n");
    expect(readFileSync(syncLog, "utf8")).toBe("sync\n");
    const v4recs = records(s).filter((x) => x.BASE === v4 || x.argv[0]?.startsWith(v4));
    expect(v4recs).toEqual([
      { name: "link-contract-e2e.cjs", argv: [`${v4}?tab=all`], BASE: null, DATA: null, OUT: null, SHOT_DIR: null, MC_DASHBOARD_URL: null, cwd: s.suites },
      { name: "queued-state-e2e.cjs", argv: [], BASE: v4, DATA: "http://127.0.0.1:9/chief/", OUT: null, SHOT_DIR: null, MC_DASHBOARD_URL: null, cwd: s.suites },
    ]);
    // The timer path still writes its state.
    expect(readFileSync(join(s.home, ".local/state/mc-tests/history.log"), "utf8")).toMatch(/pass=\d+ fail=0/);
  });
});

// Helper to stub the non-e2e timer steps for testing timer live/host/v4 routing rules.
function setupTimer(
  plans: Record<string, string>,
  opts: { frontActive: boolean; trailbaseActive?: boolean; hostSuites?: Record<string, string>; v2SmokePlan?: string },
) {
  const s = setup(plans);
  writeFileSync(join(s.kit, "bin/mc-autoclear"), "#!/bin/sh\nexit 0\n");
  writeFileSync(join(s.kit, "install.sh"), "#!/bin/sh\nexit 0\n");
  chmodSync(join(s.kit, "bin/mc-autoclear"), 0o755);
  chmodSync(join(s.kit, "install.sh"), 0o755);
  for (const f of ["mc-unit-test.py", "sweep-notify-test.py"]) writeFileSync(join(s.suites, f), "print('ok')\n");
  writeFileSync(join(s.suites, "lib-serve-fixture-test.cjs"), "console.log('ok');\n");
  writeFileSync(join(s.suites, "v2-smoke.cjs"), suite(opts.v2SmokePlan ?? "pass"));
  const fmdb = join(s.dir, "fmdb");
  mkdirSync(join(fmdb, "scripts"), { recursive: true });
  writeFileSync(join(fmdb, "scripts/fmdb-sync.py"), "print('sync')\n");
  const mcDir = join(s.dir, "mc-dir");
  mkdirSync(mcDir, { recursive: true });
  for (const [name, plan] of Object.entries(opts.hostSuites ?? {})) writeFileSync(join(mcDir, name), suite(plan));
  const stubBin = join(s.dir, "stubbin");
  mkdirSync(stubBin);
  const tbActive = opts.trailbaseActive ?? opts.frontActive;
  writeFileSync(
    join(stubBin, "systemctl"),
    `#!/bin/sh
for a in "$@"; do
  case "$a" in
    mc-front.service) exit ${opts.frontActive ? 0 : 1} ;;
    mc-trailbase.service) exit ${tbActive ? 0 : 1} ;;
  esac
done
exit 1
`,
  );
  chmodSync(join(stubBin, "systemctl"), 0o755);
  return { s, fmdb, mcDir, stubBin };
}

describe("mc-tests legacy v1 routing after v2 default flip (card firstmate-tests-v2-default-route)", () => {
  test("front active + live mode maps /reports/chief variants to /v1/ for kit live + host suites while keeping MC_DASHBOARD_URL intact", () => {
    const variants = [
      "https://rig.ts.net/reports/chief/",
      "https://rig.ts.net/reports/chief",
      "https://rig.ts.net/reports/chief//",
      "https://rig.ts.net/reports/chief/index.html",
      "https://rig.ts.net/reports/chief/?tab=all",
      "https://rig.ts.net/reports/chief/#frag",
      "https://rig.ts.net/reports/chief/v2",
      "https://rig.ts.net/reports/chief/v2/",
      "https://rig.ts.net/reports/chief/v2/index.html",
      "https://rig.ts.net/reports/chief/v1",
      "https://rig.ts.net/reports/chief/v1/",
    ];
    for (const url of variants) {
      const { s, fmdb, mcDir, stubBin } = setupTimer(
        { "link-contract-e2e.cjs": "pass", "queued-state-e2e.cjs": "pass" },
        { frontActive: true, trailbaseActive: false, hostSuites: { "scheduled-section-e2e.cjs": "pass" } },
      );
      const r = run(s, [], {
        PATH: `${stubBin}:${process.env.PATH}`,
        FMDB_REPO: fmdb,
        MC_DASHBOARD_URL: url,
        MC_TESTS_LIVE: "1",
        MC_DIR: mcDir,
      });
      expect(r.code, `variant=${url}\n${r.out}\n${r.err}`).toBe(0);
      const recs = records(s);
      const liveKit = recs.find((x) => x.name === "link-contract-e2e.cjs");
      const queuedKit = recs.find((x) => x.name === "queued-state-e2e.cjs");
      const hostSuite = recs.find((x) => x.name === "scheduled-section-e2e.cjs");
      expect(liveKit?.BASE, url).toBe("https://rig.ts.net/reports/chief/v1/");
      expect(liveKit?.MC_DASHBOARD_URL, url).toBe(url);
      expect(queuedKit?.BASE, url).toBeNull();
      expect(hostSuite?.BASE, url).toBe("https://rig.ts.net/reports/chief/v1/");
      expect(hostSuite?.MC_DASHBOARD_URL, url).toBe(url);
    }
  }, 90_000); // 11 full runner runs: 20 s was too short on a busy CI host (pipeline 3269)

  test("front inactive (static-only tailscale host) never rewrites /reports/chief/ in live or MC_TESTS_LIVE=0 host-only mode", () => {
    for (const live of ["1", "0"]) {
      const { s, fmdb, mcDir, stubBin } = setupTimer(
        { "a-e2e.cjs": "pass" },
        { frontActive: false, hostSuites: { "scheduled-section-e2e.cjs": "pass" } },
      );
      const url = "https://static.example.ts.net/reports/chief/";
      const r = run(s, [], {
        PATH: `${stubBin}:${process.env.PATH}`,
        FMDB_REPO: fmdb,
        MC_DASHBOARD_URL: url,
        MC_TESTS_LIVE: live,
        MC_DIR: mcDir,
      });
      expect(r.code, `live=${live}\n${r.out}\n${r.err}`).toBe(0);
      const recs = records(s);
      const kitSuite = recs.find((x) => x.name === "a-e2e.cjs");
      const hostSuite = recs.find((x) => x.name === "scheduled-section-e2e.cjs");
      expect(kitSuite?.BASE, `live=${live}`).toBe(live === "1" ? url : null);
      expect(hostSuite?.BASE, `live=${live}`).toBe(url);
    }
  });

  test("static loopback URL (unset MC_DASHBOARD_URL or :8790/chief/) stays without /v1/ even when front is active", () => {
    for (const extra of [{ REPORTS_PORT: "8790" }, { MC_DASHBOARD_URL: "http://127.0.0.1:8790/chief/" }] as Array<Record<string, string>>) {
      const { s, fmdb, mcDir, stubBin } = setupTimer(
        { "a-e2e.cjs": "pass" },
        { frontActive: true, trailbaseActive: false, hostSuites: { "scheduled-section-e2e.cjs": "pass" } },
      );
      const r = run(s, [], {
        PATH: `${stubBin}:${process.env.PATH}`,
        FMDB_REPO: fmdb,
        MC_TESTS_LIVE: "1",
        MC_DIR: mcDir,
        ...extra,
      });
      expect(r.code, r.out + r.err).toBe(0);
      const recs = records(s);
      expect(recs.find((x) => x.name === "a-e2e.cjs")?.BASE).toBe("http://127.0.0.1:8790/chief/");
      expect(recs.find((x) => x.name === "scheduled-section-e2e.cjs")?.BASE).toBe("http://127.0.0.1:8790/chief/");
    }
  });

  test("timer v4 parity block defaults V4 to :8791/reports/chief/v1/ when MC_V4_URL is unset and normalizes explicit MC_V4_URL", () => {
    const { s, fmdb, mcDir, stubBin } = setupTimer(
      { "link-contract-e2e.cjs": "pass", "queued-state-e2e.cjs": "pass" },
      { frontActive: true, trailbaseActive: true },
    );
    const r = run(s, [], {
      PATH: `${stubBin}:${process.env.PATH}`,
      FMDB_REPO: fmdb,
      REPORTS_PORT: "9",
      MC_TESTS_LIVE: "0",
      MC_DIR: mcDir,
    });
    expect(r.code, r.out + r.err).toBe(0);
    const v4Default = "http://127.0.0.1:8791/reports/chief/v1/";
    const v4recs = records(s).filter((x) => x.BASE === v4Default || x.argv[0]?.startsWith(v4Default));
    expect(v4recs).toEqual([
      { name: "link-contract-e2e.cjs", argv: [`${v4Default}?tab=all`], BASE: null, DATA: null, OUT: null, SHOT_DIR: null, MC_DASHBOARD_URL: null, cwd: s.suites },
      { name: "queued-state-e2e.cjs", argv: [], BASE: v4Default, DATA: "http://127.0.0.1:9/chief/", OUT: null, SHOT_DIR: null, MC_DASHBOARD_URL: null, cwd: s.suites },
    ]);

    const t2 = setupTimer(
      { "link-contract-e2e.cjs": "pass", "queued-state-e2e.cjs": "pass" },
      { frontActive: true, trailbaseActive: true },
    );
    const r2 = run(t2.s, [], {
      PATH: `${t2.stubBin}:${process.env.PATH}`,
      FMDB_REPO: t2.fmdb,
      MC_V4_URL: "http://127.0.0.1:9/v4?x=1",
      REPORTS_PORT: "9",
      MC_TESTS_LIVE: "0",
      MC_DIR: t2.mcDir,
    });
    expect(r2.code, r2.out + r2.err).toBe(0);
    const v4Norm = "http://127.0.0.1:9/v4/";
    const v4recs2 = records(t2.s).filter((x) => x.BASE === v4Norm || x.argv[0]?.startsWith(v4Norm));
    expect(v4recs2.map((x) => ({ name: x.name, argv: x.argv, BASE: x.BASE }))).toEqual([
      { name: "link-contract-e2e.cjs", argv: [`${v4Norm}?tab=all`], BASE: null },
      { name: "queued-state-e2e.cjs", argv: [], BASE: v4Norm },
    ]);
  });

  test("gate mode --v4 passes <front> verbatim even when MC_DASHBOARD_URL and MC_V4_URL are set", () => {
    const s = setup({ "link-contract-e2e.cjs": "pass", "queued-state-e2e.cjs": "pass" });
    const r = run(s, ["--v4", FRONT, DATA, "--suites", s.suites], {
      MC_DASHBOARD_URL: "https://rig.ts.net/reports/chief/",
      MC_V4_URL: "http://127.0.0.1:8791/reports/chief/v1/",
    });
    expect(r.code, r.out + r.err).toBe(0);
    const recs = records(s);
    expect(recs[0]?.argv).toEqual([`${FRONT}?tab=all`]);
    expect(recs[1]?.BASE).toBe(FRONT);
  });
});

describe("mc-tests Dashboard v2 default-route smoke wiring (card firstmate-tests-v2-smoke)", () => {
  test("front active + live mode runs v2-smoke on /reports/chief/ (and /v2 variants) plus v4:v2-smoke on :8791", () => {
    for (const url of [
      "https://rig.ts.net/reports/chief/",
      "https://rig.ts.net/reports/chief",
      "https://rig.ts.net/reports/chief/index.html?x=1",
      "https://rig.ts.net/reports/chief/v2/",
      "https://rig.ts.net/reports/chief/v2",
    ]) {
      const { s, fmdb, mcDir, stubBin } = setupTimer(
        { "a-e2e.cjs": "pass" },
        { frontActive: true, trailbaseActive: true },
      );
      const r = run(s, [], {
        PATH: `${stubBin}:${process.env.PATH}`,
        FMDB_REPO: fmdb,
        MC_DASHBOARD_URL: url,
        MC_TESTS_LIVE: "1",
        MC_DIR: mcDir,
        REPORTS_PORT: "9",
      });
      expect(r.code, `url=${url}\n${r.out}\n${r.err}`).toBe(0);
      expect(r.out).toContain("ok   v2-smoke\n");
      expect(r.out).toContain("ok   v4:v2-smoke\n");
      const v2Recs = records(s).filter((x) => x.name === "v2-smoke.cjs");
      expect(v2Recs.map((x) => x.BASE), url).toEqual([
        "https://rig.ts.net/reports/chief/",
        "http://127.0.0.1:8791/reports/chief/",
      ]);
      expect(v2Recs[0]?.MC_DASHBOARD_URL, url).toBe(url);
    }
  });

  test("explicit /reports/chief/v1/ in MC_DASHBOARD_URL skips live v2-smoke", () => {
    const { s, fmdb, mcDir, stubBin } = setupTimer(
      { "a-e2e.cjs": "pass" },
      { frontActive: true, trailbaseActive: false },
    );
    const r = run(s, [], {
      PATH: `${stubBin}:${process.env.PATH}`,
      FMDB_REPO: fmdb,
      MC_DASHBOARD_URL: "https://rig.ts.net/reports/chief/v1/",
      MC_TESTS_LIVE: "1",
      MC_DIR: mcDir,
    });
    expect(r.code, r.out + r.err).toBe(0);
    expect(r.out).not.toContain("v2-smoke");
    expect(records(s).filter((x) => x.name === "v2-smoke.cjs")).toHaveLength(0);
  });

  test("MC_V2_SMOKE=0 rollback toggle skips both v2-smoke and v4:v2-smoke while keeping legacy v1 suites running", () => {
    const { s, fmdb, mcDir, stubBin } = setupTimer(
      { "a-e2e.cjs": "pass" },
      { frontActive: true, trailbaseActive: true },
    );
    const r = run(s, [], {
      PATH: `${stubBin}:${process.env.PATH}`,
      FMDB_REPO: fmdb,
      MC_DASHBOARD_URL: "https://rig.ts.net/reports/chief/",
      MC_TESTS_LIVE: "1",
      MC_V2_SMOKE: "0",
      MC_DIR: mcDir,
      REPORTS_PORT: "9",
    });
    expect(r.code, r.out + r.err).toBe(0);
    expect(r.out).not.toContain("v2-smoke");
    expect(records(s).filter((x) => x.name === "v2-smoke.cjs")).toHaveLength(0);
    expect(records(s).filter((x) => x.name === "a-e2e.cjs")).toHaveLength(2);
  });

  test("MC_TESTS_LIVE=0 with front+trailbase active skips live v2-smoke but runs v4:v2-smoke on :8791", () => {
    const { s, fmdb, mcDir, stubBin } = setupTimer(
      { "a-e2e.cjs": "pass" },
      { frontActive: true, trailbaseActive: true },
    );
    const r = run(s, [], {
      PATH: `${stubBin}:${process.env.PATH}`,
      FMDB_REPO: fmdb,
      MC_DASHBOARD_URL: "https://rig.ts.net/reports/chief/",
      MC_TESTS_LIVE: "0",
      MC_DIR: mcDir,
      REPORTS_PORT: "9",
    });
    expect(r.code, r.out + r.err).toBe(0);
    expect(r.out).not.toContain("ok   v2-smoke\n");
    expect(r.out).toContain("ok   v4:v2-smoke\n");
    expect(records(s).filter((x) => x.name === "v2-smoke.cjs").map((x) => x.BASE)).toEqual([
      "http://127.0.0.1:8791/reports/chief/",
    ]);
  });

  test("static-only host (FRONT_ACTIVE=0) runs neither v2-smoke nor v4:v2-smoke", () => {
    const { s, fmdb, mcDir, stubBin } = setupTimer(
      { "a-e2e.cjs": "pass" },
      { frontActive: false, trailbaseActive: false },
    );
    const r = run(s, [], {
      PATH: `${stubBin}:${process.env.PATH}`,
      FMDB_REPO: fmdb,
      MC_DASHBOARD_URL: "https://static.example.ts.net/reports/chief/",
      MC_TESTS_LIVE: "1",
      MC_DIR: mcDir,
    });
    expect(r.code, r.out + r.err).toBe(0);
    expect(r.out).not.toContain("v2-smoke");
    expect(records(s).filter((x) => x.name === "v2-smoke.cjs")).toHaveLength(0);
  });

  test("static loopback MC_DASHBOARD_URL (unset or :8790) and custom MC_V4_URL skip v2-smoke and v4:v2-smoke", () => {
    for (const extra of [{}, { MC_DASHBOARD_URL: "http://127.0.0.1:8790/chief/" }] as Array<Record<string, string>>) {
      const { s, fmdb, mcDir, stubBin } = setupTimer(
        { "a-e2e.cjs": "pass" },
        { frontActive: true, trailbaseActive: true },
      );
      const r = run(s, [], {
        PATH: `${stubBin}:${process.env.PATH}`,
        FMDB_REPO: fmdb,
        MC_V4_URL: "http://127.0.0.1:9/v4?x=1",
        MC_TESTS_LIVE: "1",
        MC_DIR: mcDir,
        REPORTS_PORT: "9",
        ...extra,
      });
      expect(r.code, r.out + r.err).toBe(0);
      expect(r.out).not.toContain("v2-smoke");
      expect(records(s).filter((x) => x.name === "v2-smoke.cjs")).toHaveLength(0);
    }
  });

  test("v2-smoke failure fails mc-tests with exit 1 and logs FAIL v2-smoke", () => {
    const { s, fmdb, mcDir, stubBin } = setupTimer(
      { "a-e2e.cjs": "pass" },
      { frontActive: true, trailbaseActive: false, v2SmokePlan: "fail" },
    );
    const r = run(s, [], {
      PATH: `${stubBin}:${process.env.PATH}`,
      FMDB_REPO: fmdb,
      MC_DASHBOARD_URL: "https://rig.ts.net/reports/chief/",
      MC_TESTS_LIVE: "1",
      MC_DIR: mcDir,
    });
    expect(r.code).toBe(1);
    expect(r.out).toContain("FAIL v2-smoke\n");
  });

  test("gate mode --v4 never runs v2-smoke.cjs even when present in suites folder", () => {
    const s = setup({ "a-e2e.cjs": "pass" });
    writeFileSync(join(s.suites, "v2-smoke.cjs"), suite("fail"));
    const r = run(s, ["--v4", FRONT, DATA, "--suites", s.suites]);
    expect(r.code, r.out + r.err).toBe(0);
    expect(records(s).map((x) => x.name)).toEqual(["a-e2e.cjs"]);
  });
});
