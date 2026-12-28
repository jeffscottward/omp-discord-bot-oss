import { describe, expect, test } from "bun:test";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  FABLE_MODEL,
  FABLE_PROBE_FAIL_TTL_MS,
  FABLE_PROBE_OK_TTL_MS,
  FABLE_PROBE_TIMEOUT_MS,
  VERTEX_OVERLAY,
  fableAvailable,
  fableProbeVerdict,
  refreshFableProbe,
  resolveTurnStackModel,
  runFableProbe,
  stackArgs,
  stackModel,
} from "../../src/providers/models.ts";

const dir = mkdtempSync(join(tmpdir(), "stackmodel-"));
const state = (windows: Record<string, { fraction: number; resetsAt?: number }>) => {
  const f = join(dir, `${Math.random()}.json`);
  writeFileSync(f, JSON.stringify({ windows }));
  return f;
};
const NOW = 1_000_000;
// a scratch probe cache for the limitwatch-only tests: never the real ~/.local/share file
const NO_PROBE = join(dir, "no-probe.json");
const probe = (p: object) => {
  const f = join(dir, `probe-${Math.random()}.json`);
  writeFileSync(f, JSON.stringify(p));
  return f;
};
/** A fake omp: prints `out` on stdout and `err` on stderr, exits `rc`, logs each call (args + PI_CONFIG_FILES). */
const fakeOmp = (rc: number, out: string, err = "", pre = "") => {
  const f = join(dir, `omp-${Math.random()}`);
  writeFileSync(f, `#!/bin/bash\necho "$* PI=\${PI_CONFIG_FILES-unset}" >> ${f}.calls\n${pre}\nprintf '%s' '${out}'\nprintf '%s' '${err}' >&2\nexit ${rc}\n`);
  chmodSync(f, 0o755);
  return f;
};
const TOO_MANY = `429 {"type":"error","error":{"type":"rate_limit_error"},"request_id":"req_x"} retry-after-ms=68672000`;
/** A reset a week from the real clock: the probe tests run on Date.now(), so windows must not have reset already. */
const FUT = Date.now() + 7 * 864e5;

describe("card model-fable-vertex-only", () => {
  test("vertex and vertex-ui get Fable; other stacks get the default", () => {
    const f = state({ "a|anthropic:7d:fable": { fraction: 0.2, resetsAt: NOW + 1 } });
    expect(stackModel("vertex", f, NOW, NO_PROBE)).toBe(FABLE_MODEL);
    expect(stackModel("vertex-ui", f, NOW, NO_PROBE)).toBe(FABLE_MODEL);
    expect(stackModel("infra", f, NOW, NO_PROBE)).toBeUndefined();
    expect(stackModel(undefined, f, NOW, NO_PROBE)).toBeUndefined();
  });
  test("falls back to Opus when every account's Fable week is used up", () => {
    const f = state({ "a|anthropic:7d:fable": { fraction: 1, resetsAt: NOW + 1 }, "b|anthropic:7d:fable": { fraction: 1, resetsAt: NOW + 5 }, "a|anthropic:7d": { fraction: 0.1 } });
    expect(fableAvailable(f, NOW, NO_PROBE)).toBe(false);
    expect(stackModel("vertex", f, NOW, NO_PROBE)).toBeUndefined();
  });
  test("an account whose shared week is used up cannot run Fable (live 11-09 shape)", () => {
    const f = state({ "a|anthropic:7d": { fraction: 1, resetsAt: NOW + 1 }, "a|anthropic:7d:fable": { fraction: 0 }, "c|anthropic:7d": { fraction: 0.47 }, "c|anthropic:7d:fable": { fraction: 1, resetsAt: NOW + 1 } });
    expect(fableAvailable(f, NOW, NO_PROBE)).toBe(false);
    expect(stackModel("vertex", f, NOW, NO_PROBE)).toBeUndefined();
  });
  test("one account with Fable left, a passed reset, or no data keeps Fable", () => {
    expect(fableAvailable(state({ "a|anthropic:7d:fable": { fraction: 1, resetsAt: NOW + 1 }, "b|anthropic:7d:fable": { fraction: 0.9 } }), NOW, NO_PROBE)).toBe(true);
    expect(fableAvailable(state({ "a|anthropic:7d:fable": { fraction: 1, resetsAt: NOW - 1 } }), NOW, NO_PROBE)).toBe(true);
    expect(fableAvailable(join(dir, "missing.json"), NOW, NO_PROBE)).toBe(true);
  });
  test("saved-resets overlay only for vertex stacks", () => {
    expect(stackArgs("vertex")).toEqual(["--config", VERTEX_OVERLAY]);
    expect(stackArgs("vertex-ui")).toEqual(["--config", VERTEX_OVERLAY]);
    expect(stackArgs("infra")).toEqual([]);
  });
});

// Card fable-429-spawn-fallback: the live 11-11 shape. Limitwatch shows 32* with Fable room, but OMP sends Fable to
// a1* (shared week spent) and gets 429. Fable needs a passed live probe too.
describe("card fable-429-spawn-fallback: live Fable probe", () => {
  const LIVE = state({
    "a1|anthropic:7d": { fraction: 1, resetsAt: FUT }, "a1|anthropic:7d:fable": { fraction: 0.03, resetsAt: FUT },
    "15|anthropic:7d": { fraction: 0.51, resetsAt: FUT }, "15|anthropic:7d:fable": { fraction: 1, resetsAt: FUT },
    "32|anthropic:7d": { fraction: 0.25, resetsAt: FUT }, "32|anthropic:7d:fable": { fraction: 0, resetsAt: FUT },
  });
  test("verdict: ok only for exit 0 with an answer; 429 keeps retry-after; anything else is an error", () => {
    expect(fableProbeVerdict(0, "ok\n", "")).toEqual({ ok: true, status: "ok" });
    expect(fableProbeVerdict(1, "", `Working...\n${TOO_MANY}`)).toEqual({ ok: false, status: "429", retryAfterMs: 68672000 });
    expect(fableProbeVerdict(1, "", "529 overloaded")).toMatchObject({ ok: false, status: "error", detail: "529 overloaded" });
    expect(fableProbeVerdict(0, "", "")).toMatchObject({ ok: false, status: "error" });
  });
  test("a fresh failed probe means Opus even while limitwatch shows room; a fresh ok probe means Fable", () => {
    expect(stackModel("vertex", LIVE, NOW, probe({ ok: false, status: "429", checkedAt: NOW - 60_000 }))).toBeUndefined();
    expect(stackModel("vertex", LIVE, NOW, probe({ ok: true, status: "ok", checkedAt: NOW - 60_000 }))).toBe(FABLE_MODEL);
  });
  test("an ok probe never overrides a limitwatch with no Fable room", () => {
    const spent = state({ "a|anthropic:7d": { fraction: 1, resetsAt: NOW + 9 }, "a|anthropic:7d:fable": { fraction: 0 } });
    expect(fableAvailable(spent, NOW, probe({ ok: true, status: "ok", checkedAt: NOW - 1 }))).toBe(false);
  });
  test("stale, future-dated or broken probe entries count as no probe (limitwatch alone)", () => {
    expect(fableAvailable(LIVE, NOW, probe({ ok: false, status: "429", checkedAt: NOW - FABLE_PROBE_FAIL_TTL_MS }))).toBe(true);
    expect(fableAvailable(LIVE, NOW, probe({ ok: true, status: "ok", checkedAt: NOW - FABLE_PROBE_OK_TTL_MS - 1 }))).toBe(true);
    expect(fableAvailable(LIVE, NOW, probe({ ok: false, status: "429", checkedAt: NOW + 5 }))).toBe(true);
    expect(fableAvailable(LIVE, NOW, probe({ ok: "no" }))).toBe(true);
  });
  test("runFableProbe: OMP's 429 is cached as a failed probe; an answer as ok; a missing omp as an error", async () => {
    const f429 = join(dir, `run-${Math.random()}.json`);
    expect(await runFableProbe(f429, fakeOmp(1, "", TOO_MANY))).toMatchObject({ ok: false, status: "429", retryAfterMs: 68672000, by: "bot" });
    expect(JSON.parse(readFileSync(f429, "utf8"))).toMatchObject({ ok: false, status: "429" });
    expect(fableAvailable(LIVE, Date.now(), f429)).toBe(false);
    const fok = join(dir, `run-${Math.random()}.json`);
    expect(await runFableProbe(fok, fakeOmp(0, "ok"))).toMatchObject({ ok: true, status: "ok" });
    expect(fableAvailable(LIVE, Date.now(), fok)).toBe(true);
    const fnone = join(dir, `run-${Math.random()}.json`);
    expect(await runFableProbe(fnone, join(dir, "no-such-omp"))).toMatchObject({ ok: false, status: "error" });
  });
  test("runFableProbe sends a plain Fable request with no overlay, even with PI_CONFIG_FILES set (never auto-redeems)", async () => {
    const omp = fakeOmp(0, "ok");
    process.env.PI_CONFIG_FILES = VERTEX_OVERLAY;
    try {
      await runFableProbe(join(dir, `run-${Math.random()}.json`), omp);
    } finally {
      delete process.env.PI_CONFIG_FILES;
    }
    const args = readFileSync(`${omp}.calls`, "utf8");
    expect(args).toContain(`--model ${FABLE_MODEL}`);
    expect(args).toContain("--no-session");
    expect(args).not.toContain("--config");
    expect(args).toContain("PI=unset");
  });
  test("a probe whose cache write fails still counts in this process (no Fable after a 429)", async () => {
    const blocker = join(dir, `file-${Math.random()}`);
    writeFileSync(blocker, "x");
    const pf = join(blocker, "fable-probe.json"); // its folder is a file: mkdir and write fail
    await runFableProbe(pf, fakeOmp(1, "", TOO_MANY));
    expect(existsSync(pf)).toBe(false);
    expect(stackModel("vertex", LIVE, Date.now(), pf)).toBeUndefined();
  });
  test("a hung omp that ignores SIGTERM is killed at the timeout and counts as no answer", async () => {
    const t0 = Date.now();
    const r = await runFableProbe(join(dir, `run-${Math.random()}.json`), fakeOmp(0, "ok", "", "trap '' TERM; exec sleep 30"), 300);
    expect(r).toMatchObject({ ok: false, status: "error" });
    expect(Date.now() - t0).toBeLessThan(5_000);
  });
  test("refreshFableProbe probes only for vertex stacks with limitwatch room and no fresh probe", async () => {
    const omp = fakeOmp(1, "", TOO_MANY);
    const pf = join(dir, `refresh-${Math.random()}.json`);
    await refreshFableProbe("infra", omp, LIVE, pf);
    expect(existsSync(`${omp}.calls`)).toBe(false);
    await refreshFableProbe("vertex", omp, state({ "a|anthropic:7d:fable": { fraction: 1, resetsAt: FUT } }), pf);
    expect(existsSync(`${omp}.calls`)).toBe(false);
    await refreshFableProbe("vertex", omp, LIVE, pf);
    await refreshFableProbe("vertex", omp, LIVE, pf); // fresh now: no second request
    expect(readFileSync(`${omp}.calls`, "utf8").trim().split("\n")).toHaveLength(1);
    expect(stackModel("vertex", LIVE, Date.now(), pf)).toBeUndefined();
  });
});

describe("mc-spawn per-stack OMP args", () => {
  /** Evaluate a Python expression on the mc-spawn module `x` (loaded from `script`) and return it as JSON. */
  const py = (expr: string, f: string, extra: Record<string, string> = {}, script = join(import.meta.dir, "..", "..", "scripts", "mc-spawn")) => {
    const code = `import importlib.util,importlib.machinery as m,json\nl=m.SourceFileLoader('fs','${script}')\ns=importlib.util.spec_from_loader('fs',l);x=importlib.util.module_from_spec(s);l.exec_module(x)\nprint(json.dumps(${expr}))`;
    // scratch state + stable overlay copy: a vertex pick never writes the real ~/.local/state/mc-spawn
    const scratch = join(dir, `st-${Math.random()}`);
    // card fm-spawn-no-openai-inherit: a Claude-default OMP config, so the host's config (or none in CI) never adds
    // the no-OpenAI roles overlay to these picks
    const ompCfg = join(dir, "omp-config-claude.yml");
    writeFileSync(ompCfg, "modelRoles:\n  default: anthropic/claude-opus-5-5\n");
    const env = { MC_SPAWN_FABLE_PROBE: join(dir, `py-${Math.random()}.json`), MC_SPAWN_OMP: fakeOmp(0, "ok"),
      MC_SPAWN_STATE: scratch, MC_SPAWN_VERTEX_OVERLAY: join(scratch, "vertex-overlay.yml"), MC_SPAWN_OMP_CONFIG: ompCfg,
      ...extra, MC_SPAWN_LIMITWATCH: f };
    const r = Bun.spawnSync(["python3", "-c", code], { env: { ...process.env, ...env } });
    return JSON.parse(r.stdout.toString());
  };
  const load = (f: string, stack: string, extra: Record<string, string> = {}) => py(`x.stack_omp_args('${stack}', ${NOW})`, f, extra) as string[];
  test("vertex jobs get Fable + overlay, others nothing, Opus fallback keeps the overlay", () => {
    const ok = state({ "a|anthropic:7d:fable": { fraction: 0.5 } });
    expect(load(ok, "vertex").slice(0, 3)).toEqual(["--model", FABLE_MODEL, "--config"]);
    expect(load(ok, "infra")).toEqual([]);
    const out = state({ "a|anthropic:7d:fable": { fraction: 1, resetsAt: NOW + 9 } });
    expect(load(out, "vertex-ui")[0]).toBe("--config");
    const shared = state({ "a|anthropic:7d": { fraction: 1, resetsAt: NOW + 9 }, "a|anthropic:7d:fable": { fraction: 0 } });
    expect(load(shared, "vertex")[0]).toBe("--config");
  });
  test("card fable-429-spawn-fallback: Opus while OMP's Fable request 429s, Fable once it answers", () => {
    const ok = state({ "a|anthropic:7d:fable": { fraction: 0.5 } });
    const omp429 = fakeOmp(1, "", TOO_MANY);
    const pf = join(dir, `py-${Math.random()}.json`);
    expect(load(ok, "vertex", { MC_SPAWN_OMP: omp429, MC_SPAWN_FABLE_PROBE: pf })[0]).toBe("--config");
    expect(JSON.parse(readFileSync(pf, "utf8"))).toMatchObject({ ok: false, status: "429", retryAfterMs: 68672000, by: "mc-spawn" });
    // the cached failure holds: no second request inside its TTL, and the TS rule reads the same file the same way
    expect(load(ok, "vertex", { MC_SPAWN_OMP: omp429, MC_SPAWN_FABLE_PROBE: pf })[0]).toBe("--config");
    expect(readFileSync(`${omp429}.calls`, "utf8").trim().split("\n")).toHaveLength(1);
    expect(stackModel("vertex", ok, NOW, pf)).toBeUndefined();
    const pok = join(dir, `py-${Math.random()}.json`);
    expect(load(ok, "vertex", { MC_SPAWN_OMP: fakeOmp(0, "ok\n"), MC_SPAWN_FABLE_PROBE: pok }).slice(0, 2)).toEqual(["--model", FABLE_MODEL]);
    expect(stackModel("vertex", ok, NOW, pok)).toBe(FABLE_MODEL);
    // a missing omp or a timeout is no answer: Opus
    expect(load(ok, "vertex", { MC_SPAWN_OMP: join(dir, "no-such-omp") })[0]).toBe("--config");
  });
  test("a probe the bot wrote is honored by mc-spawn (one shared file)", () => {
    const ok = state({ "a|anthropic:7d:fable": { fraction: 0.5 } });
    const omp = fakeOmp(0, "ok");
    expect(load(ok, "vertex", { MC_SPAWN_OMP: omp, MC_SPAWN_FABLE_PROBE: probe({ ok: false, status: "429", checkedAt: NOW - 1000, by: "bot" }) })[0]).toBe("--config");
    expect(existsSync(`${omp}.calls`)).toBe(false);
  });
  test("the probe never gets PI_CONFIG_FILES (no overlay, no auto-redeem) in mc-spawn either", () => {
    const ok = state({ "a|anthropic:7d:fable": { fraction: 0.5 } });
    const omp = fakeOmp(0, "ok");
    load(ok, "vertex", { MC_SPAWN_OMP: omp, PI_CONFIG_FILES: VERTEX_OVERLAY });
    const calls = readFileSync(`${omp}.calls`, "utf8");
    expect(calls).toContain("PI=unset");
    expect(calls).not.toContain("--config");
  });
  test("--dry-run's pick (probe=False) sends no request and reports the cache state", () => {
    const ok = state({ "a|anthropic:7d:fable": { fraction: 0.5 } });
    const omp = fakeOmp(1, "", TOO_MANY);
    expect(py(`[x.stack_omp_args('vertex', ${NOW}, probe=False), x.fable_probe_state(${NOW})]`, ok, { MC_SPAWN_OMP: omp })).toEqual([
      ["--model", FABLE_MODEL, "--config", expect.any(String)],
      "stale",
    ]);
    const failed = probe({ ok: false, status: "429", checkedAt: NOW - 1000 });
    expect(py(`[x.stack_omp_args('vertex', ${NOW}, probe=False)[0], x.fable_probe_state(${NOW})]`, ok, { MC_SPAWN_OMP: omp, MC_SPAWN_FABLE_PROBE: failed })).toEqual(["--config", "fresh-fail"]);
    expect(existsSync(`${omp}.calls`)).toBe(false);
  });
  test("Python and TS read OMP's answers the same way", () => {
    const cases: [number, string, string][] = [[0, "ok\n", ""], [1, "", `Working...\n${TOO_MANY}`], [1, "", "429 no header"], [1, "", "boom\n529 overloaded"], [0, "", ""], [1, "", ""]];
    const pyOut = py(`[x.fable_probe_verdict(*c) for c in ${JSON.stringify(cases)}]`, NO_PROBE);
    expect(pyOut).toEqual(cases.map(([rc, out, err]) => fableProbeVerdict(rc, out, err)));
  });
  // Card omp-task-overlay-repair (2026-11-22): mc-tick runs mc-spawn from harness-tick/releases/<sha>, and tick-install
  // deletes old releases. The --config path a job gets must still exist after a later install swapped and pruned them.
  test("the overlay path a Vertex job gets survives a release swap (tick-install layout)", () => {
    const root = join(dir, `ht-${Math.random()}`);
    const repoRoot = join(import.meta.dir, "..", "..");
    const release = (name: string, overlay: string) => {
      const r = join(root, "releases", name, "bot");
      mkdirSync(join(r, "scripts"), { recursive: true });
      mkdirSync(join(r, "config"), { recursive: true });
      cpSync(join(repoRoot, "scripts", "mc-spawn"), join(r, "scripts", "mc-spawn"));
      for (const f of readdirSync(join(repoRoot, "scripts"))) {
        if ((f.startsWith("mc_spawn_") || f === "mc_env.py") && f.endsWith(".py")) {
          cpSync(join(repoRoot, "scripts", f), join(r, "scripts", f));
        }
      }
      writeFileSync(join(r, "config", "vertex-overlay.yml"), overlay);
    };
    const swap = (name: string) => { // tick-install's swap: new link, then mv -T over `current`
      symlinkSync(`releases/${name}`, join(root, "current.new"));
      renameSync(join(root, "current.new"), join(root, "current"));
    };
    const stable = join(dir, `stable-${Math.random()}`, "vertex-overlay.yml");
    const env = { MC_SPAWN_OMP: join(dir, "no-such-omp"), MC_SPAWN_VERTEX_OVERLAY: stable };
    const pick = () => py(`x.stack_omp_args('vertex', ${NOW})`, NO_PROBE, env, join(root, "current", "bot", "scripts", "mc-spawn")) as string[];
    release("A", "claudeResets:\n  autoRedeem: \"yes\"\n# A\n");
    swap("A");
    const a = pick();
    expect(a).toEqual(["--config", stable]);
    expect(a[1]).not.toContain(realpathSync(root)); // never a path inside a release
    expect(readFileSync(stable, "utf8")).toContain("# A");
    // the next install: release B goes live, A is deleted (keep_prev aside, A is gone after two installs)
    release("B", "claudeResets:\n  autoRedeem: \"yes\"\n# B\n");
    swap("B");
    rmSync(join(root, "releases", "A"), { recursive: true, force: true });
    expect(existsSync(a[1] ?? "")).toBe(true); // the running job's path is still there
    expect(pick()).toEqual(["--config", stable]); // the next job gets the same path, refreshed in place to B
    expect(readFileSync(stable, "utf8")).toContain("# B");
    // an mc-spawn whose own release overlay is gone keeps the stable copy (never a missing file)
    release("C", "unused\n");
    rmSync(join(root, "releases", "C", "bot", "config", "vertex-overlay.yml"));
    const c = py(`x.stack_omp_args('vertex', ${NOW})`, NO_PROBE, env, join(root, "releases", "C", "bot", "scripts", "mc-spawn")) as string[];
    expect(c).toEqual(["--config", stable]);
    expect(readFileSync(stable, "utf8")).toContain("# B");
  });
  test("a dry run reports the stable path and writes nothing; a failed copy falls back to the release overlay", () => {
    const stable = join(dir, `stable-${Math.random()}`, "vertex-overlay.yml");
    const env = { MC_SPAWN_OMP: join(dir, "no-such-omp"), MC_SPAWN_VERTEX_OVERLAY: stable };
    expect(py(`x.stack_omp_args('vertex', ${NOW}, probe=False)`, NO_PROBE, env)).toEqual(["--model", FABLE_MODEL, "--config", stable]);
    expect(existsSync(stable)).toBe(false);
    const blocker = join(dir, `file-${Math.random()}`);
    writeFileSync(blocker, "not a folder");
    const got = py(`x.stack_omp_args('vertex', ${NOW})`, NO_PROBE, { ...env, MC_SPAWN_VERTEX_OVERLAY: join(blocker, "vertex-overlay.yml") }) as string[];
    expect(got).toEqual(["--config", realpathSync(VERTEX_OVERLAY)]);
  });
});


describe("card discord-stack-reply-no-90s-fable-block: non-blocking turn model resolution", () => {
  const LIVE = state({
    "a1|anthropic:7d": { fraction: 1, resetsAt: FUT }, "a1|anthropic:7d:fable": { fraction: 0.03, resetsAt: FUT },
    "32|anthropic:7d": { fraction: 0.25, resetsAt: FUT }, "32|anthropic:7d:fable": { fraction: 0, resetsAt: FUT },
  });

  test("FABLE_PROBE_TIMEOUT_MS is bounded to a sane background timeout (<= 20s, never 90s)", () => {
    expect(FABLE_PROBE_TIMEOUT_MS).toBeGreaterThanOrEqual(10_000);
    expect(FABLE_PROBE_TIMEOUT_MS).toBeLessThanOrEqual(20_000);
  });

  test("slow/hanging live Fable probe never blocks Vertex turn dispatch; background refresh updates cache for next turn", async () => {
    const omp = fakeOmp(0, "ok", "", "trap '' TERM; exec sleep 30");
    const pf = join(dir, `nonblock-hang-${Math.random()}.json`);
    const t0 = Date.now();
    const first = resolveTurnStackModel("vertex", undefined, omp, LIVE, Date.now(), pf, 600);
    const dispatchMs = Date.now() - t0;

    // Must return immediately without waiting on the hanging subprocess.
    expect(dispatchMs).toBeLessThan(250);
    expect(first.model).toBe(FABLE_MODEL);
    expect(first.probePromise).toBeDefined();

    // Background probe completes on its own timeout and records failure for subsequent turns.
    await first.probePromise;
    expect(JSON.parse(readFileSync(pf, "utf8"))).toMatchObject({ ok: false, status: "error", detail: "timeout", by: "bot" });

    // Next Vertex turn sees the cached failure synchronously, falls back to default, and does not re-probe.
    const next = resolveTurnStackModel("vertex", undefined, omp, LIVE, Date.now(), pf, 600);
    expect(next.model).toBeUndefined();
    expect(next.probePromise).toBeUndefined();
    expect(readFileSync(`${omp}.calls`, "utf8").trim().split("\n")).toHaveLength(1);
  });

  test("concurrent Vertex stack replies do not pile up behind an in-flight single-flight probe", async () => {
    const omp = fakeOmp(1, "", TOO_MANY, "sleep 0.6");
    const pf = join(dir, `nonblock-concurrent-${Math.random()}.json`);

    // Turn 1 (e.g. authDropsTurn forward to #vertex stack)
    const t1 = Date.now();
    const r1 = resolveTurnStackModel("vertex", undefined, omp, LIVE, Date.now(), pf, 3_000);
    expect(Date.now() - t1).toBeLessThan(250);
    expect(r1.model).toBe(FABLE_MODEL);
    expect(r1.probePromise).toBeDefined();

    // Turn 2 (owner direct reply in #vertex stack arriving while Turn 1's probe is still running)
    await Bun.sleep(25);
    const t2 = Date.now();
    const r2 = resolveTurnStackModel("vertex", undefined, omp, LIVE, Date.now(), pf, 3_000);
    expect(Date.now() - t2).toBeLessThan(250);
    expect(r2.model).toBe(FABLE_MODEL);
    expect(r2.probePromise).toBeDefined();

    // Wait for background single-flight probe to complete: only 1 subprocess ran, and Turn 3 honors cached 429.
    await Promise.all([r1.probePromise, r2.probePromise]);
    expect(readFileSync(`${omp}.calls`, "utf8").trim().split("\n")).toHaveLength(1);
    const r3 = resolveTurnStackModel("vertex", undefined, omp, LIVE, Date.now(), pf, 2_000);
    expect(r3.model).toBeUndefined();
    expect(r3.probePromise).toBeUndefined();
  });

  test("honors overrides, non-vertex stacks, closed limitwatch, fresh caches, and stale-while-revalidate without spawning unnecessary probes", async () => {
    const omp = fakeOmp(0, "ok");
    const pf = join(dir, `nonblock-skip-${Math.random()}.json`);

    // Channel override bypasses stack probe completely
    expect(resolveTurnStackModel("vertex", "antigravity-cli/gemini-4-neon", omp, LIVE, Date.now(), pf)).toEqual({
      model: "antigravity-cli/gemini-4-neon",
      probePromise: undefined,
    });
    // Non-vertex stack never probes
    expect(resolveTurnStackModel("discord", undefined, omp, LIVE, Date.now(), pf)).toEqual({
      model: undefined,
      probePromise: undefined,
    });
    // Closed limitwatch never probes
    const closed = state({ "a|anthropic:7d:fable": { fraction: 1, resetsAt: FUT } });
    expect(resolveTurnStackModel("vertex", undefined, omp, closed, Date.now(), pf)).toEqual({
      model: undefined,
      probePromise: undefined,
    });
    // Fresh failed probe falls back to default immediately with no probe
    const freshFail = probe({ ok: false, status: "429", checkedAt: Date.now() - 30_000 });
    expect(resolveTurnStackModel("vertex", undefined, omp, LIVE, Date.now(), freshFail)).toEqual({
      model: undefined,
      probePromise: undefined,
    });
    // Fresh ok probe uses Fable immediately with no probe
    const freshOk = probe({ ok: true, status: "ok", checkedAt: Date.now() - 30_000 });
    expect(resolveTurnStackModel("vertex", undefined, omp, LIVE, Date.now(), freshOk)).toEqual({
      model: FABLE_MODEL,
      probePromise: undefined,
    });
    expect(existsSync(`${omp}.calls`)).toBe(false);

    // Stale failed probe stays safely on default model while revalidating in background, then recovers to Fable
    const staleFail = probe({ ok: false, status: "429", checkedAt: Date.now() - FABLE_PROBE_FAIL_TTL_MS - 1_000 });
    const refreshed = resolveTurnStackModel("vertex", undefined, omp, LIVE, Date.now(), staleFail, 2_000);
    expect(refreshed.model).toBeUndefined();
    expect(refreshed.probePromise).toBeDefined();
    await refreshed.probePromise;
    expect(readFileSync(`${omp}.calls`, "utf8").trim().split("\n")).toHaveLength(1);
    expect(JSON.parse(readFileSync(staleFail, "utf8"))).toMatchObject({ ok: true, status: "ok", by: "bot" });
    expect(resolveTurnStackModel("vertex", undefined, omp, LIVE, Date.now(), staleFail, 2_000)).toEqual({
      model: FABLE_MODEL,
      probePromise: undefined,
    });

    // Stale ok probe serves Fable while revalidating in background
    const ompFail = fakeOmp(1, "", TOO_MANY);
    const staleOk = probe({ ok: true, status: "ok", checkedAt: Date.now() - FABLE_PROBE_OK_TTL_MS - 1_000 });
    const revalOk = resolveTurnStackModel("vertex", undefined, ompFail, LIVE, Date.now(), staleOk, 2_000);
    expect(revalOk.model).toBe(FABLE_MODEL);
    expect(revalOk.probePromise).toBeDefined();
    await revalOk.probePromise;
    expect(resolveTurnStackModel("vertex", undefined, ompFail, LIVE, Date.now(), staleOk, 2_000)).toEqual({
      model: undefined,
      probePromise: undefined,
    });
  });

  test("src/main.ts handleTurn resolves stack model via non-blocking resolveTurnStackModel and never awaits fableProbe before queue.enqueue", () => {
    const mainSrc = readFileSync(join(import.meta.dir, "..", "..", "src", "main.ts"), "utf8");
    const start = mainSrc.indexOf("async function handleTurn(");
    expect(start).toBeGreaterThan(-1);
    const enqueue = mainSrc.indexOf("queue.enqueue({", start);
    expect(enqueue).toBeGreaterThan(start);
    const preEnqueue = mainSrc.slice(start, enqueue);
    expect(preEnqueue).toContain("models.resolveTurnStackModel(");
    expect(preEnqueue).not.toMatch(/await\s+(?:fableProbe|models\.(?:refresh|run)FableProbe)/);
  });
});
