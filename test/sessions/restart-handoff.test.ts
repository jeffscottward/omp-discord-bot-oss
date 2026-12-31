// Card restart-request-lost-when-busy: a restart request that arrives while another waiter is active is saved, and the
// active waiter starts it at its end. Real script, real git repo, real lock; fakes for CI, safe-restart and the notices.
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

setDefaultTimeout(30_000); // two or three waiter runs in one test, under full-suite load

const SCRIPT = resolve(import.meta.dir, "../../scripts/restart-when-idle.sh");
const gitEnv = { GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@example.com" };

let dir = "";
let repo = "";
let base = "", a = "", b = "", c = ""; // base is live; main is base -> a -> b -> c
let busy = false;
let srv: Bun.Server<undefined>;

const at = (...p: string[]) => join(dir, ...p);
const read = (...p: string[]) => (existsSync(at(...p)) ? readFileSync(at(...p), "utf8") : "");
const lines = (...p: string[]) => read(...p).split("\n").filter(Boolean);
const saved = () => (existsSync(at("lock.d")) ? readdirSync(at("lock.d")) : []);
const hold = (stage: "ci" | "safe") => writeFileSync(at(`hold-${stage}`), "");
const release = (stage: "ci" | "safe") => rmSync(at(`hold-${stage}`), { force: true });
const exe = (name: string, body: string) => writeFileSync(at(name), `#!/bin/bash\n${body}\n`, { mode: 0o755 });

// Polls a file that another process writes; there is no event to await and no fake clock across processes.
async function until(what: string, ok: () => boolean) {
  for (let i = 0; i < 1000; i++) {
    if (ok()) return;
    await Bun.sleep(10);
  }
  throw new Error(`timed out: ${what}`);
}

function commit(name: string): string {
  const git = (...args: string[]) => {
    const r = Bun.spawnSync(["git", "-C", repo, ...args], { env: { ...process.env, ...gitEnv } });
    if (r.exitCode !== 0) throw new Error(r.stderr.toString());
    return r.stdout.toString().trim();
  };
  git("commit", "-q", "--allow-empty", "-m", name);
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  return git("rev-parse", "HEAD");
}

/** A commit on top of `base` that is not on main. */
function unpushed(): string {
  const r = Bun.spawnSync(["git", "-C", repo, "commit-tree", `${base}^{tree}`, "-p", base, "-m", crypto.randomUUID()], { env: { ...process.env, ...gitEnv } });
  return r.stdout.toString().trim();
}

/** One request, as a job makes it. */
function request(sha: string, card: string, env: Record<string, string> = {}, script = SCRIPT) {
  const p = Bun.spawn(["bash", script, sha, "77"], {
    env: {
      ...process.env,
      OMP_BOT_HTTP_PORT: String(srv.port),
      BOT_INSTALL_DIR: at("bot"),
      OMP_RESTART_REPO: repo,
      OMP_RESTART_SLEEP: "true",
      OMP_RESTART_SAFE: at("safe"),
      OMP_RESTART_CI: at("ci"),
      OMP_RESTART_NOTIFY: at("notify"),
      OMP_RESTART_JOBPOST: at("jobpost"),
      OMP_RESTART_MC_CHANNEL: "100000000000000001",
      OMP_RESTART_LOCK: at("lock"),
      OMP_RESTART_STATE: at("state.json"),
      OMP_RESTART_FIXCARD: "true",
      OMP_RESTART_TAILSCALE: "",
      OMP_RESTART_TICK_DIR: "",
      OMP_RESTART_REGATE: "0",
      OMP_RESTART_CARD: card,
      OMP_RESTART_PANE: "",
      HERDR_PANE_ID: `pane-${card}`,
      OMP_MAINT_PAUSED: at("nope"),
      ...env,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const out = Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]).then((o) => o.join(""));
  return { p, done: async () => ({ out: await out, code: await p.exited }) };
}

/** Start a waiter for `sha` and return when its fake CI check or safe-restart runs (and waits for release()). */
async function active(sha: string, card: string, stage: "ci" | "safe", env: Record<string, string> = {}) {
  hold(stage);
  const w = request(sha, card, env);
  await until(`${card} in ${stage}`, () => lines(`${stage}.log`).some((l) => l.startsWith(sha)));
  return w;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "rwi-handoff-"));
  repo = at("repo");
  busy = false;
  Bun.spawnSync(["git", "init", "-q", "-b", "main", repo]);
  [base, a, b, c] = ["base", "a", "b", "c"].map(commit) as [string, string, string, string];
  mkdirSync(at("bot/current"), { recursive: true });
  writeFileSync(at("bot/current/INSTALLED_FROM"), `${base}\n`);
  // red-<sha>: CI is red. canceled-<sha>: GitLab canceled the pipeline. mronly-<sha>: only an MR pipeline. rc-<sha>: exit code of safe-restart. A good safe-restart changes the live commit.
  exe("ci", `echo "$1" >> ${dir}/ci.log\nwhile [ -e ${dir}/hold-ci ]; do sleep 0.02; done\n[ -e "${dir}/red-$1" ] && { echo "CI FAILED at \${1:0:7}: pipeline failed"; exit 1; }\n[ -e "${dir}/canceled-$1" ] && { echo "CI FAILED at \${1:0:7}: pipeline canceled"; exit 1; }\n[ -e "${dir}/mronly-$1" ] && { echo "CI NOT GREEN at \${1:0:7}: pipeline none (only an MR pipeline)"; exit 2; }\necho "CI GREEN"`);
  exe("safe", `echo "$1 $2 card=\${OMP_RESTART_CARD:-} pane=\${OMP_RESTART_PANE:-\${HERDR_PANE_ID:-}}" >> ${dir}/safe.log\nwhile [ -e ${dir}/hold-safe ]; do sleep 0.02; done\nrc=$(cat "${dir}/rc-$1" 2>/dev/null || echo 0)\n[ "$rc" = 0 ] && echo "$1" > ${dir}/bot/current/INSTALLED_FROM\nexit "$rc"`);
  exe("notify", `printf '%s\\n' "$*" >> ${dir}/notes`);
  exe("jobpost", `printf 'card=%s pane=%s %s\\n' "$OMP_RESTART_CARD" "$OMP_RESTART_PANE" "$(tr '\\n' ' ' <<<"$1")" >> ${dir}/jobs`);
  srv = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => Response.json({ ok: true, ready: true, voice: false, running: busy ? [{ id: 1 }] : [], queued: [], finishing: 0, boards: 0, approvals: 0 }),
  });
});
afterEach(() => {
  release("ci");
  release("safe");
  srv.stop(true);
  rmSync(dir, { recursive: true, force: true });
});

describe("restart request during another restart", () => {
  test("a newer commit: the request is saved, and the active waiter starts it at its end with the card, pane and timeout of that job", async () => {
    const first = await active(a, "job-a", "safe");
    const second = await request(b, "job-b").done();
    expect(second.code).toBe(0);
    expect(second.out).toContain(`it starts the restart of ${b.slice(0, 7)} at its end`);
    expect(saved().length).toBe(1);
    // The refused request leaves the state file of the active waiter (the Discord queue line) alone.
    expect(JSON.parse(read("state.json"))).toMatchObject({ phase: "restarting", sha: a, card: "job-a" });
    release("safe");
    const r = await first.done();
    expect(r.code).toBe(0);
    expect(r.out).toContain(`starting the saved restart request for ${b.slice(0, 7)} (card job-b)`);
    expect(lines("safe.log")).toEqual([`${a} 77 card=job-a pane=pane-job-a`, `${b} 77 card=job-b pane=pane-job-b`]);
    expect(lines("ci.log")).toEqual([a, b]); // the saved request has its own CI check
    expect(saved()).toEqual([]);
    expect(read("state.json")).toBe("");
  });

  test("the same or an older commit: no second restart after a good one", async () => {
    const first = await active(b, "job-b", "safe");
    await request(b, "job-same").done();
    await request(a, "job-old").done();
    expect(saved().length).toBe(2);
    release("safe");
    const r = await first.done();
    expect(r.code).toBe(0);
    expect(r.out).toContain(`dropped the saved restart request for ${a.slice(0, 7)}: the bot runs ${b.slice(0, 7)}`);
    expect(lines("safe.log").length).toBe(1);
    expect(saved()).toEqual([]);
    expect(read("jobs") + read("notes")).toBe(""); // a good restart stays quiet
  });

  test("three requests: only the newest one starts, in any arrival order", async () => {
    const first = await active(a, "job-a", "safe");
    await request(c, "job-c").done();
    await request(b, "job-b").done();
    release("safe");
    expect((await first.done()).code).toBe(0);
    expect(lines("safe.log").map((l) => l.split(" ")[0]!)).toEqual([a, c]);
    expect(saved()).toEqual([]);
  });

  test("the active waiter fails (red CI): the saved newer commit still starts", async () => {
    writeFileSync(at(`red-${a}`), "");
    const first = await active(a, "job-a", "ci");
    await request(b, "job-b").done();
    release("ci");
    expect((await first.done()).code).toBe(0);
    expect(lines("safe.log")).toEqual([`${b} 77 card=job-b pane=pane-job-b`]);
    expect(read("jobs")).toContain("card=job-a");
  });

  // rc 9: a code that safe-restart.sh does not document, such as a kill.
  test.each([[1, "failed its health check"], [2, "the bot is down"], [3, "was refused by the restart checks"], [6, "found no green GitLab pipeline"], [9, "ended with exit code 9"]] as const)(
    "the active waiter fails (exit %d): a saved request for the same commit does not run again, and its job gets one notice",
    async (rc, why) => {
      const stage = rc === 6 ? "ci" : "safe";
      writeFileSync(at(rc === 6 ? `red-${b}` : `rc-${b}`), String(rc));
      const first = await active(b, "job-b", stage);
      await request(b, "job-same").done();
      release(stage);
      expect((await first.done()).code).toBe(rc);
      expect(lines(`${stage}.log`).length).toBe(1);
      expect(saved()).toEqual([]);
      const jobs = lines("jobs");
      expect(jobs.length).toBe(2); // the failure for job-b, then the notice for job-same
      expect(jobs[1]).toStartWith("card=job-same pane=pane-job-same ");
      expect(jobs[1]).toContain(`your request for \`${b.slice(0, 7)}\` was saved during another restart, but it does not run: it waited behind the restart of \`${b.slice(0, 7)}\``);
      expect(jobs[1]).toContain(why);
    },
  );

  test("the active waiter ends before it tried its commit (exit 5, the checkout moved): the saved request for that commit runs", async () => {
    // The first waiter sees a, then an unpushed commit. The saved request keeps its own commit.
    exe("head", `if [ -e ${dir}/moved ]; then echo ${unpushed()}; else touch ${dir}/moved; echo ${a}; fi`);
    const first = await active(a, "job-head", "ci", { OMP_RESTART_HEAD: at("head"), OMP_RESTART_ALERT: "true" });
    await request(a, "job-a").done();
    release("ci");
    expect((await first.done()).code).toBe(0);
    expect(lines("safe.log")).toEqual([`${a} 77 card=job-a pane=pane-job-a`]);
  });

  test("the active waiter fails: a saved request older than the live commit never takes the bot back", async () => {
    writeFileSync(at("bot/current/INSTALLED_FROM"), `${b}\n`);
    writeFileSync(at(`red-${c}`), "");
    const first = await active(c, "job-c", "ci");
    await request(a, "job-old").done();
    release("ci");
    const r = await first.done();
    expect(r.code).toBe(6);
    expect(lines("safe.log")).toEqual([]);
    expect(r.out).toContain(`the bot runs ${b.slice(0, 7)}, which contains it`);
    expect(saved()).toEqual([]);
  });

  test("the active waiter rolls back: the bot has restarted, so a saved reload of the live commit does not run", async () => {
    writeFileSync(at(`rc-${a}`), "1");
    const first = await active(a, "job-a", "safe");
    await request(base, "job-reload").done();
    release("safe");
    expect((await first.done()).code).toBe(1);
    expect(lines("safe.log").length).toBe(1);
    expect(saved()).toEqual([]);
  });

  test("the restart fails and the bot is down: a saved older commit does not start, and its job gets a notice", async () => {
    writeFileSync(at(`rc-${b}`), "2");
    const first = await active(b, "job-b", "safe");
    await request(a, "job-old").done();
    release("safe");
    expect((await first.done()).code).toBe(2);
    expect(lines("safe.log").length).toBe(1);
    expect(lines("jobs").at(-1)).toMatch(/^card=job-old pane=pane-job-old .*the bot is down/);
  });

  test("the active waiter gives up on a busy bot: a newer commit gets its own wait, an older one gets a notice", async () => {
    const first = await active(b, "job-b", "ci", { OMP_RESTART_GIVE_UP_AFTER: "30", OMP_RESTART_ALERT: at("alert") });
    exe("alert", `echo gave-up >> ${dir}/alerts\nrm -f ${dir}/hold-ci`);
    await request(c, "job-c").done();
    await request(a, "job-old").done();
    await request(base, "job-live").done(); // a reload of the live commit
    busy = true;
    release("ci");
    const r = await first.done();
    expect(lines("alerts").length).toBe(2); // one for each commit
    expect(r.code).toBe(4);
    expect(lines("ci.log")).toEqual([b, c]);
    expect(lines("jobs").map((l) => l.split(" ")[0]!)).toEqual(["card=job-old", "card=job-live"]);
    for (const l of lines("jobs")) expect(l).toContain("because the bot stayed busy");
    expect(saved()).toEqual([]);
  });

  test("the waiter ends between the two lock tries: the request starts itself, unless the bot runs that code by then", async () => {
    // Fake flock: the first try fails, as if a waiter was active; later tries use the real lock.
    mkdirSync(at("bin"));
    exe("bin/flock", `if [ ! -e ${dir}/tried ]; then touch ${dir}/tried; exit 1; fi\nexec ${Bun.which("flock")} "$@"`);
    const env = { PATH: `${at("bin")}:${process.env.PATH}` };
    expect((await request(b, "job-b", env).done()).code).toBe(0);
    expect(lines("safe.log")).toEqual([`${b} 77 card=job-b pane=pane-job-b`]);
    expect(saved()).toEqual([]);
    // The bot runs b now. In the same situation b does not restart again, and a does not take the bot back.
    for (const sha of [b, a]) {
      rmSync(at("tried"));
      const late = await request(sha, "job-late", env).done();
      expect(late.code).toBe(0);
      expect(late.out).toContain(`dropped the saved restart request for ${sha.slice(0, 7)}: the bot runs ${b.slice(0, 7)}, which contains it`);
    }
    expect(lines("safe.log").length).toBe(1);
    expect(saved()).toEqual([]);
  });

  test("the lock is free before the saved requests are read (else a request in between is lost)", () => {
    const src = readFileSync(SCRIPT, "utf8");
    const finish = src.slice(src.indexOf("\nfinish() {"), src.indexOf("\n}\n", src.indexOf("\nfinish() {")));
    expect(finish.indexOf("exec 9>&-")).toBeGreaterThan(0);
    expect(finish.indexOf("exec 9>&-")).toBeLessThan(finish.indexOf("start_next"));
    // Every end after the lock goes through finish(); a plain exit there would skip the saved requests.
    const from = src.indexOf("\ntrap 'undrain; clear_state");
    expect(from).toBeGreaterThan(0);
    const held = src.slice(from);
    expect(held.match(/(^|[;&|{]|\bthen|\belse|\bdo)\s*exit\b/gm)).toBeNull();
  });

  test.each([[6, "ci"], [3, "safe"]] as const)("the active waiter fails without a restart (exit %d): a saved reload of the live commit still runs", async (rc, stage) => {
    writeFileSync(at(rc === 6 ? `red-${a}` : `rc-${a}`), String(rc));
    const first = await active(a, "job-a", stage);
    await request(base, "job-reload").done();
    release(stage);
    expect((await first.done()).code).toBe(0);
    expect(lines("safe.log").at(-1)).toBe(`${base} 77 card=job-reload pane=pane-job-reload`);
  });

  test("a saved branch commit never replaces newer code: it does not start, and its job gets a notice", async () => {
    const x = unpushed(); // on top of base
    const first = await active(a, "job-a", "safe");
    await request(x, "job-x").done();
    release("safe");
    expect((await first.done()).code).toBe(0);
    expect(lines("safe.log").length).toBe(1);
    expect(saved()).toEqual([]);
    expect(lines("jobs")).toEqual([expect.stringContaining(`it is not on main and does not contain \`${a.slice(0, 7)}\``)]);
    expect(lines("jobs")[0]).toStartWith("card=job-x pane=pane-job-x ");
  });

  test("the bot runs a branch commit: a saved commit of main still starts", async () => {
    const x = unpushed();
    const first = await active(x, "job-x", "safe");
    await request(a, "job-a").done();
    release("safe");
    expect((await first.done()).code).toBe(0);
    expect(lines("safe.log").map((l) => l.split(" ")[0]!)).toEqual([x, a]);
  });

  test("two saved branch commits that do not contain each other: the earlier one starts, the later one gets a notice", async () => {
    writeFileSync(at(`red-${a}`), "");
    const [x, y] = [unpushed(), unpushed()];
    const first = await active(a, "job-a", "ci");
    await request(x, "job-x").done();
    await request(y, "job-y").done();
    release("ci");
    expect((await first.done()).code).toBe(0);
    expect(lines("safe.log").map((l) => l.split(" ")[0]!)).toEqual([x]);
    expect(lines("jobs").at(-1)).toStartWith("card=job-y ");
  });

  test("the newest saved commit fails: the older saved one still runs", async () => {
    writeFileSync(at(`red-${c}`), "");
    const first = await active(a, "job-a", "safe");
    await request(b, "job-b").done();
    await request(c, "job-c").done();
    release("safe");
    expect((await first.done()).code).toBe(0);
    expect(lines("ci.log")).toEqual([a, c, b]);
    expect(lines("safe.log").map((l) => l.split(" ")[0]!)).toEqual([a, b]);
    expect(saved()).toEqual([]);
  });

  test("a signal stops the waiter during its CI wait: the lock is free at once, not after the CI wait", async () => {
    const first = await active(a, "job-a", "ci");
    first.p.kill("SIGTERM");
    await first.p.exited;
    const lock = Bun.spawnSync(["flock", "-w", "5", at("lock"), "true"]); // the orphaned CI check still runs
    expect(lock.exitCode).toBe(0);
  });

  test.each([["20", "after the CI check"], ["10", "between two looks at a busy bot"]] as const)("a signal stops the waiter in its %s s sleep (%s): the lock is free at once", async (secs) => {
    busy = true;
    writeFileSync(at("hold-nap"), "");
    exe("nap", `[ "$1" = ${secs} ] || exit 0\necho nap >> ${dir}/naps\nwhile [ -e ${dir}/hold-nap ]; do sleep 0.02; done`);
    const first = request(a, "job-a", { OMP_RESTART_SLEEP: at("nap") });
    await until("job-a sleeps", () => lines("naps").length > 0);
    first.p.kill("SIGTERM");
    await first.p.exited;
    const lock = Bun.spawnSync(["flock", "-w", "5", at("lock"), "true"]); // the orphaned sleep still runs
    rmSync(at("hold-nap"));
    expect(lock.exitCode).toBe(0);
  });

  test("a signal stops the run of a saved request: the request is saved again, and the next waiter starts it", async () => {
    const first = await active(a, "job-a", "safe");
    await request(b, "job-b").done();
    release("safe");
    hold("ci");
    await until("job-b in ci", () => lines("ci.log").includes(b));
    first.p.kill("SIGTERM"); // the same process, now for job-b
    await first.p.exited;
    release("ci");
    expect(saved().length).toBe(1);
    expect((await request(a, "job-again").done()).code).toBe(0);
    expect(lines("safe.log").at(-1)).toBe(`${b} 77 card=job-b pane=pane-job-b`);
    expect(saved()).toEqual([]);
  });

  test("a signal after the restart of a saved request has failed: the failed commit is not saved again", async () => {
    writeFileSync(at(`rc-${b}`), "1");
    exe("jobpost", `echo post >> ${dir}/jobs\nwhile [ -e ${dir}/hold-post ]; do sleep 0.02; done`);
    writeFileSync(at("hold-post"), "");
    const first = await active(a, "job-a", "safe");
    await request(b, "job-b").done();
    release("safe");
    await until("the failure notice of job-b", () => lines("jobs").length === 1);
    first.p.kill("SIGTERM");
    await first.p.exited;
    rmSync(at("hold-post"));
    expect(saved()).toEqual([]);
  });

  test("a saved request finds the lock taken by a child of the waiter that started it: it waits, it does not trust its own process number", async () => {
    // safe-restart.sh leaves a child that keeps the lock for a moment.
    exe("nap", `echo nap >> ${dir}/naps\nexec sleep 0.05`);
    exe("safe", `echo "$1" >> ${dir}/safe.log\nif [ "$1" = ${a} ]; then (while [ -e ${dir}/hold-child ]; do sleep 0.02; done) >/dev/null 2>&1 & fi\necho "$1" > ${dir}/bot/current/INSTALLED_FROM\nwhile [ -e ${dir}/hold-safe ]; do sleep 0.02; done`);
    writeFileSync(at("hold-child"), "");
    const first = await active(a, "job-a", "safe", { OMP_RESTART_SLEEP: at("nap") });
    await request(b, "job-b").done();
    const naps = lines("naps").length;
    release("safe");
    await until("job-b waits", () => lines("naps").length > naps + 1);
    rmSync(at("hold-child"));
    expect((await first.done()).code).toBe(0);
    expect(lines("safe.log")).toEqual([a, b]);
    expect(saved()).toEqual([]);
  });

  test("a signal stops the waiter during safe-restart: a new request waits for its end and then starts itself", async () => {
    const first = await active(a, "job-a", "safe");
    first.p.kill("SIGTERM");
    await first.p.exited;
    // safe-restart.sh still runs and keeps the lock, so two installs never overlap; no waiter is left to start b.
    exe("nap", `echo nap >> ${dir}/naps\nexec sleep 0.05`);
    const next = request(b, "job-b", { OMP_RESTART_SLEEP: at("nap") });
    await until("job-b waits", () => lines("naps").length > 1);
    expect(lines("safe.log").length).toBe(1);
    release("safe");
    expect((await next.done()).code).toBe(0);
    expect(lines("safe.log").map((l) => l.split(" ")[0]!)).toEqual([a, b]);
    expect(saved()).toEqual([]);
  });

  test("the lock stays taken without a live waiter: exit 7 and a notice, not a promise", async () => {
    const holder = Bun.spawn(["bash", "-c", 'exec 9>"$1"; flock 9; echo locked; exec sleep 30', "sh", at("lock")], { stdout: "pipe" });
    await holder.stdout.getReader().read();
    const r = await request(b, "job-b").done();
    holder.kill();
    expect(r.code).toBe(7);
    expect(r.out).not.toContain("at its end");
    expect(read("jobs")).toContain("has no live waiter");
    expect(saved().length).toBe(1); // the next restart handles it
  });

  test("a signal stops the waiter: the saved request does not start by itself; the next waiter starts it", async () => {
    const first = await active(a, "job-a", "safe");
    await request(b, "job-b").done();
    first.p.kill("SIGTERM");
    release("safe");
    expect((await first.done()).code).not.toBe(0);
    expect(lines("safe.log").length).toBe(1);
    expect(saved().length).toBe(1);
    const next = await request(a, "job-again").done();
    expect(next.code).toBe(0);
    expect(lines("safe.log").map((l) => l.split(" ")[0]!)).toEqual([a, a, b]);
    expect(saved()).toEqual([]);
  });

  test("the request cannot be saved: exit 7, and the job gets a notice", async () => {
    const first = await active(a, "job-a", "safe");
    writeFileSync(at("lock.d"), "a file, not a folder");
    const r = await request(b, "job-b").done();
    expect(r.code).toBe(7);
    expect(read("jobs")).toContain(`card=job-b `); // callers use systemd-run and never see the exit code
    expect(read("jobs")).toContain("could not be saved");
    release("safe");
    expect((await first.done()).code).toBe(0);
  });

  test("a bad file in the folder is removed and never reaches a restart", async () => {
    mkdirSync(at("lock.d"));
    writeFileSync(at("lock.d/1.json"), "{not json");
    writeFileSync(at("lock.d/2.json"), JSON.stringify({ sha: "HEAD" })); // only a full commit hash is valid
    writeFileSync(at("lock.d/4.json"), JSON.stringify({ sha: "a".repeat(40), card: "job-x" })); // not in the repo
    writeFileSync(at("lock.d/3.json"), JSON.stringify({ sha: b, timeout: "5; reboot", card: "job-b" }));
    const r = await request(a, "job-a").done();
    expect(r.code).toBe(0);
    expect(lines("safe.log")).toEqual([`${a} 77 card=job-a pane=pane-job-a`, `${b} 60 card=job-b pane=`]);
    expect(lines("jobs")).toEqual([expect.stringMatching(/^card=job-x pane= .*git does not know that commit/)]);
    expect(saved()).toEqual([]);
  });

  test("installed release: the saved request runs the script of the release that is live now", async () => {
    const old = at("bot/releases/old/scripts");
    mkdirSync(old, { recursive: true });
    mkdirSync(at("bot/releases/new/scripts"), { recursive: true });
    copyFileSync(SCRIPT, join(old, "restart-when-idle.sh"));
    exe("bot/releases/new/scripts/restart-when-idle.sh", `echo "new-release $1 $2 $OMP_RESTART_CARD"`);
    rmSync(at("bot/current"), { recursive: true });
    symlinkSync("releases/new", at("bot/current"));
    mkdirSync(at("lock.d"));
    writeFileSync(at("lock.d/1.json"), JSON.stringify({ sha: b, timeout: "77", card: "job-b" }));
    const r = await request(a, "job-a", {}, join(old, "restart-when-idle.sh")).done();
    expect(r.out).toContain(`new-release ${b} 77 job-b`);
  });
});

// Card restart-fix-e859253: GitLab cancels the waiting pipeline of a main commit when a newer one is pushed.
describe("the pipeline was canceled", () => {
  const cancel = (sha: string) => writeFileSync(at(`canceled-${sha}`), "");
  const git = (...args: string[]) => {
    const r = Bun.spawnSync(["git", "-C", repo, ...args], { env: { ...process.env, ...gitEnv } });
    if (r.exitCode !== 0) throw new Error(r.stderr.toString());
  };
  const fix = () => {
    exe("mc", `echo "$*" >> ${dir}/fixes`);
    return { OMP_RESTART_FIXCARD: at("mc") };
  };

  test("a newer main commit contains it: that commit restarts for the same job, without a notice or a fix card", async () => {
    cancel(a);
    const r = await request(a, "job-a", fix()).done();
    expect(r.code).toBe(0);
    expect(lines("ci.log")).toEqual([a, c]); // the newer commit has its own CI check
    expect(lines("safe.log")).toEqual([`${c} 77 card=job-a pane=pane-job-a`]);
    expect(read("jobs") + read("notes") + read("fixes")).toBe("");
    expect(read("state.json")).toBe("");
  });

  test("card ci-one-test-run-per-mr: the head of a merged MR has only an MR pipeline: the newest main commit restarts", async () => {
    writeFileSync(at(`mronly-${a}`), "");
    const r = await request(a, "job-a", fix()).done();
    expect(r.code).toBe(0);
    expect(lines("ci.log")).toEqual([a, c]);
    expect(lines("safe.log")).toEqual([`${c} 77 card=job-a pane=pane-job-a`]);
    expect(read("jobs") + read("notes") + read("fixes")).toBe("");
  });

  test("card ci-one-test-run-per-mr: the head of an MR that is not merged: skipped, and the notice says to merge it", async () => {
    const sha = unpushed();
    writeFileSync(at(`mronly-${sha}`), "");
    git("clone", "-q", "--bare", repo, at("origin.git"));
    git("remote", "add", "origin", at("origin.git"));
    expect((await request(sha, "job-x", fix()).done()).code).toBe(6);
    expect(lines("safe.log")).toEqual([]);
    expect(read("jobs")).toContain("only an MR pipeline): merge the MR if it is still open, then queue the restart again");
    expect(read("jobs")).not.toContain("never pushed");
    expect(read("fixes")).toBe(""); // nothing to fix on main
  });

  test("card ci-one-test-run-per-mr: an MR head, and origin/main cannot be read: no word of a missing push, no fix card", async () => {
    const sha = unpushed();
    writeFileSync(at(`mronly-${sha}`), "");
    expect((await request(sha, "job-x", fix()).done()).code).toBe(6); // the repo has no remote: each fetch fails
    expect(lines("safe.log")).toEqual([]);
    expect(read("jobs")).toContain("origin/main could not be read, so a newer main commit is not known: merge the MR if it is still open");
    expect(read("jobs")).not.toContain("never pushed");
    expect(read("fixes")).toBe("");
  });

  test("card ci-one-test-run-per-mr: merged a moment ago, the checkout does not know it yet: the CI check waits for the main pipeline", async () => {
    git("clone", "-q", "--bare", repo, at("origin.git"));
    git("remote", "add", "origin", at("origin.git"));
    git("update-ref", "refs/remotes/origin/main", b);
    exe("ci", `echo "$1 $2" >> ${dir}/ci.log\n[ "$2" = 0 ] && { echo "CI NOT GREEN: pipeline none (only an MR pipeline)"; exit 2; }\necho "CI GREEN"`);
    expect((await request(c, "job-c", fix()).done()).code).toBe(0);
    expect(lines("ci.log")).toEqual([`${c} 0`, `${c} 7200`]);
    expect(lines("safe.log")).toEqual([`${c} 77 card=job-c pane=pane-job-c`]);
  });

  /** GitLab merges `head` into main; the local origin/main stays old. Returns the merge commit. */
  const mergeOnGitlab = (head: string) => {
    git("merge", "-q", "--no-ff", "-m", "merge the MR", head);
    git("-C", at("origin.git"), "fetch", "-q", repo, "main:main");
    return Bun.spawnSync(["git", "-C", repo, "rev-parse", "main"]).stdout.toString().trim();
  };

  // The head of a merged MR can also have a green pipeline of its own (pushed before the MR was open).
  for (const own of ["only an MR pipeline", "its own green pipeline"])
    test(`card ci-one-test-run-per-mr: saved during another restart, merged a moment ago, ${own}: main restarts, not the older head`, async () => {
      const head = unpushed();
      if (own.startsWith("only")) writeFileSync(at(`mronly-${head}`), "");
      git("clone", "-q", "--bare", repo, at("origin.git"));
      git("remote", "add", "origin", at("origin.git"));
      const first = await active(a, "job-a", "safe");
      expect((await request(head, "job-x", fix()).done()).code).toBe(0);
      const merged = mergeOnGitlab(head);
      release("safe");
      expect((await first.done()).code).toBe(0);
      expect(lines("safe.log")).toEqual([`${a} 77 card=job-a pane=pane-job-a`, `${merged} 77 card=job-x pane=pane-job-x`]);
      expect(lines("ci.log").at(-1)).toBe(merged); // the merge commit has its own CI check
      expect(read("jobs") + read("notes") + read("fixes")).toBe("");
      expect(saved()).toEqual([]);
    });

  test("card ci-one-test-run-per-mr: a direct request for a merged green head that lacks the live code: main restarts", async () => {
    const head = unpushed();
    git("clone", "-q", "--bare", repo, at("origin.git"));
    git("remote", "add", "origin", at("origin.git"));
    writeFileSync(at("bot/current/INSTALLED_FROM"), `${a}\n`);
    const merged = mergeOnGitlab(head);
    expect((await request(head, "job-x", fix()).done()).code).toBe(0);
    expect(lines("safe.log")).toEqual([`${merged} 77 card=job-x pane=pane-job-x`]);
    expect(read("jobs") + read("fixes")).toBe("");
  });

  test("card ci-one-test-run-per-mr: the bot runs an unmerged branch commit on newer main code: a merged green head does not take that code back", async () => {
    const head = unpushed();
    git("clone", "-q", "--bare", repo, at("origin.git"));
    git("remote", "add", "origin", at("origin.git"));
    const branch = Bun.spawnSync(["git", "-C", repo, "commit-tree", `${c}^{tree}`, "-p", c, "-m", "branch"], { env: { ...process.env, ...gitEnv } });
    const live = branch.stdout.toString().trim();
    writeFileSync(at("bot/current/INSTALLED_FROM"), `${live}\n`);
    const merged = mergeOnGitlab(head);
    expect((await request(head, "job-x", fix()).done()).code).toBe(0);
    expect(lines("safe.log")).toEqual([`${merged} 77 card=job-x pane=pane-job-x`]);
  });

  // Two merge bases of the live commit and main: the head of the live branch, and m1. Git prints the newest one first.
  for (const newest of ["the branch head", "main"])
    test(`card ci-one-test-run-per-mr: live branch that took in main and was merged in part (${newest} is newer): no main code is lost`, async () => {
      const tree = (parents: string[], day: number) => {
        const date = `2026-01-0${day}T00:00:00Z`;
        const args = parents.flatMap((p) => ["-p", p]);
        const env = { ...process.env, ...gitEnv, GIT_COMMITTER_DATE: date, GIT_AUTHOR_DATE: date };
        return Bun.spawnSync(["git", "-C", repo, "commit-tree", `${base}^{tree}`, ...args, "-m", crypto.randomUUID()], { env }).stdout.toString().trim();
      };
      const [h, m1] = newest === "main" ? [tree([base], 1), tree([base], 2)] : [tree([base], 2), tree([base], 1)];
      const live = tree([h, m1], 3); // not on main
      const x = tree([h], 4); // built on h, lacks m1
      const main = tree([tree([m1, h], 5), x], 6);
      git("update-ref", "refs/remotes/origin/main", main);
      writeFileSync(at("bot/current/INSTALLED_FROM"), `${live}\n`);
      expect((await request(x, "job-x", fix()).done()).code).toBe(0);
      expect(lines("safe.log")).toEqual([`${main} 77 card=job-x pane=pane-job-x`]);
    });

  test("card ci-one-test-run-per-mr: a merged head that lacks the live code, and the newest main commit broke the bot before: skipped with a notice", async () => {
    const head = unpushed();
    git("clone", "-q", "--bare", repo, at("origin.git"));
    git("remote", "add", "origin", at("origin.git"));
    writeFileSync(at("bot/current/INSTALLED_FROM"), `${a}\n`);
    const merged = mergeOnGitlab(head);
    writeFileSync(at("lock.bad"), `${merged}\n`);
    expect((await request(head, "job-x", fix()).done()).code).toBe(6);
    expect(lines("safe.log")).toEqual([]);
    expect(read("jobs")).toContain(`Main contains both, and its newest commit is \`${merged.slice(0, 7)}\``);
  });

  test("card ci-one-test-run-per-mr: a request for an older main commit (a rollback by hand) stays as requested", async () => {
    writeFileSync(at("bot/current/INSTALLED_FROM"), `${c}\n`);
    expect((await request(a, "job-a", fix()).done()).code).toBe(0);
    expect(lines("safe.log")).toEqual([`${a} 77 card=job-a pane=pane-job-a`]);
  });

  test("card ci-one-test-run-per-mr: another waiter restarts a newer commit during the fetch: an older saved commit does not start", async () => {
    git("clone", "-q", "--bare", repo, at("origin.git"));
    git("remote", "add", "origin", at("origin.git"));
    git("config", "remote.origin.uploadpack", `echo ${c} > ${dir}/bot/current/INSTALLED_FROM; git-upload-pack`);
    const first = await active(a, "job-a", "safe");
    await request(unpushed(), "job-x").done();
    await request(b, "job-b").done();
    release("safe");
    await first.done();
    expect(lines("safe.log")).toEqual([`${a} 77 card=job-a pane=pane-job-a`]);
    expect(read("bot/current/INSTALLED_FROM").trim()).toBe(c);
  });

  test("card ci-one-test-run-per-mr: the lock file names no waiter while the last one lists the saved requests", async () => {
    git("remote", "add", "origin", at("origin.git"));
    git("config", "remote.origin.uploadpack", `ls ${dir} > ${dir}/during-fetch; false`);
    const first = await active(a, "job-a", "safe");
    expect(existsSync(at("lock.pid"))).toBe(true);
    await request(unpushed(), "job-x").done();
    release("safe");
    await first.done();
    expect(lines("during-fetch")).toContain("lock");
    expect(lines("during-fetch")).not.toContain("lock.pid");
  });

  test("card ci-one-test-run-per-mr: a saved MR head that is not merged: dropped after one fetch for all requests", async () => {
    const heads = [unpushed(), unpushed()];
    git("clone", "-q", "--bare", repo, at("origin.git"));
    git("remote", "add", "origin", at("origin.git"));
    git("config", "remote.origin.uploadpack", `echo x >> ${dir}/fetches; git-upload-pack`);
    const first = await active(a, "job-a", "safe");
    for (const h of heads) await request(h, "job-x").done();
    release("safe");
    await first.done();
    expect(lines("safe.log").length).toBe(1);
    expect(lines("fetches").length).toBe(1);
    expect(lines("jobs").length).toBe(2);
    expect(read("jobs")).toContain(`it is not on main and does not contain \`${a.slice(0, 7)}\``);
    expect(read("jobs")).not.toContain("could not be read");
  });

  test("card ci-one-test-run-per-mr: a saved MR head, and origin/main cannot be read: the notice says so", async () => {
    const first = await active(a, "job-a", "safe");
    await request(unpushed(), "job-x").done(); // the repo has no remote: each fetch fails
    release("safe");
    await first.done();
    expect(lines("safe.log").length).toBe(1);
    expect(read("jobs")).toContain("which the bot runs now; origin/main could not be read, so a merge a moment ago is not known");
  });

  test("card ci-one-test-run-per-mr: the newest main commit has only an MR pipeline: skipped with a fix card, no word of a merge", async () => {
    writeFileSync(at(`mronly-${c}`), "");
    git("clone", "-q", "--bare", repo, at("origin.git"));
    git("remote", "add", "origin", at("origin.git"));
    expect((await request(c, "job-c", fix()).done()).code).toBe(6);
    expect(read("jobs")).toContain("GitLab started no pipeline for main");
    expect(read("jobs")).not.toContain("merge the MR");
    expect(read("fixes")).toContain(`add restart-fix-${c.slice(0, 7)}`);
  });

  test("card ci-one-test-run-per-mr: the newer main commit broke the bot before: the notice names both commits", async () => {
    writeFileSync(at(`mronly-${a}`), "");
    writeFileSync(at("lock.bad"), `${c}\n`);
    expect((await request(a, "job-a", fix()).done()).code).toBe(6);
    expect(lines("safe.log")).toEqual([]);
    expect(read("jobs")).toContain(`has only an MR pipeline, and the newer main commit is \`${c.slice(0, 7)}\`, and the restart of`);
  });

  test("the newer commit is canceled for a third one, which only the remote has: the waiter fetches and follows again", async () => {
    git("clone", "-q", "--bare", repo, at("origin.git"));
    git("remote", "add", "origin", at("origin.git"));
    git("update-ref", "refs/remotes/origin/main", a); // the checkout knows neither b nor c on origin/main
    const remoteMain = (sha: string) => `git -C ${at("origin.git")} update-ref refs/heads/main ${sha}`;
    // b reaches the remote while the CI check of a runs, and c while the check of b runs.
    exe("ci", `echo "$1" >> ${dir}/ci.log\ncase "$1" in\n${a}) ${remoteMain(b)} ;;\n${b}) ${remoteMain(c)} ;;\n*) echo "CI GREEN"; exit 0 ;;\nesac\necho "CI FAILED: pipeline canceled"; exit 1`);
    expect((await request(a, "job-a", fix()).done()).code).toBe(0);
    expect(lines("ci.log")).toEqual([a, b, c]);
    expect(lines("safe.log")).toEqual([`${c} 77 card=job-a pane=pane-job-a`]);
    expect(read("jobs") + read("notes") + read("fixes")).toBe("");
  });

  test("saved requests for the commits in between end with that restart", async () => {
    for (const sha of [a, b]) cancel(sha);
    const first = await active(b, "job-b", "ci", fix());
    await request(a, "job-a").done();
    release("ci");
    expect((await first.done()).code).toBe(0);
    expect(lines("safe.log")).toEqual([`${c} 77 card=job-b pane=pane-job-b`]);
    expect(saved()).toEqual([]);
    expect(read("jobs") + read("notes") + read("fixes")).toBe("");
  });

  test("the newer commit was rolled back: a saved request for a canceled commit does not install it again", async () => {
    for (const sha of [a, b]) cancel(sha);
    writeFileSync(at(`rc-${c}`), "1");
    const first = await active(c, "job-c", "safe", fix());
    await request(b, "job-b").done();
    await request(a, "job-a").done();
    release("safe");
    expect((await first.done()).code).toBe(6);
    expect(lines("safe.log")).toEqual([`${c} 77 card=job-c pane=pane-job-c`]);
    expect(lines("ci.log")).toEqual([c, b, a]);
    const jobs = lines("jobs");
    expect(jobs.map((l) => l.split(" ")[0]!)).toEqual(["card=job-c", "card=job-b", "card=job-a"]);
    for (const l of jobs.slice(1)) expect(l).toContain(`the restart of \`${c.slice(0, 7)}\` failed before`);
    expect(lines("fixes").filter((l) => l.startsWith("add"))).toEqual([expect.stringContaining(`restart-fix-${c.slice(0, 7)} `)]); // only for the bad commit
    expect(saved()).toEqual([]);
  });

  test("the newer commit failed, then an older green one failed too: the newer one still does not come back", async () => {
    cancel(a);
    for (const sha of [b, c]) writeFileSync(at(`rc-${sha}`), "1");
    const first = await active(c, "job-c", "safe", fix());
    await request(b, "job-b").done();
    await request(a, "job-a").done();
    release("safe");
    expect((await first.done()).code).toBe(6);
    expect(lines("safe.log").map((l) => l.split(" ")[0]!)).toEqual([c, b]);
  });

  test("a later request does not bring the rolled-back commit back, and a good restart of a newer commit clears it", async () => {
    for (const sha of [a, b]) cancel(sha);
    writeFileSync(at(`rc-${c}`), "1");
    expect((await request(c, "job-c", fix()).done()).code).toBe(1);
    expect((await request(b, "job-b", fix()).done()).code).toBe(6); // a new waiter: nothing is left in its environment
    expect(lines("safe.log").length).toBe(1);
    expect(lines("lock.bad")).toEqual([c]);
    const d = commit("d");
    expect((await request(b, "job-b", fix()).done()).code).toBe(0);
    expect(lines("safe.log").at(-1)).toStartWith(`${d} `);
    expect(lines("lock.bad")).toEqual([]);
  });

  test("origin/main cannot be read: the notice says so", async () => {
    cancel(c);
    const r = await request(c, "job-c", fix()).done();
    expect(r.code).toBe(6);
    expect(read("jobs")).toContain("origin/main could not be read");
  });

  test.each(["the newest main commit (canceled by hand)", "a branch commit", "a failed pipeline with a newer main commit"])("%s: skipped, with a notice and a fix card", async (what) => {
    const sha = what.startsWith("the newest") ? c : what.startsWith("a branch") ? unpushed() : a;
    if (sha === a) writeFileSync(at(`red-${a}`), "");
    else cancel(sha);
    git("clone", "-q", "--bare", repo, at("origin.git"));
    git("remote", "add", "origin", at("origin.git"));
    const r = await request(sha, "job-x", fix()).done();
    expect(r.code).toBe(6);
    expect(lines("ci.log")).toEqual([sha]);
    expect(lines("safe.log")).toEqual([]);
    expect(read("jobs")).toContain("no green GitLab pipeline");
    expect(read("jobs")).not.toContain("could not be read");
    expect(read("fixes")).toContain(`add restart-fix-${sha.slice(0, 7)}`);
  });
});
