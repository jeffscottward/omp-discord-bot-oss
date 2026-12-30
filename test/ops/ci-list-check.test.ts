import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { compareCi } from "../../scripts/ci-list-check.ts";

// Card ci-config-sync-omp-discord-bot-8-tests: 8 listed Python tests never ran in live CI, and 8 more were in no list.
const ROOT = join(import.meta.dir, "../..");
const LIVE_HEAD = "default:\n  tags: [rig]\nworkflow:\n  rules:\n    - when: always\n";
const ci = (script: string[], image = "bun") => `stages: [test]\ntest:\n  image: ${image}\n  script:\n${script.map((c) => `    - ${c}\n`).join("")}`;

test("compareCi: same jobs are the same; the live-only runner keys and comments do not count", () => {
  expect(compareCi(ci(["a", "b"]), `${LIVE_HEAD}# a comment\n${ci(["a", "b"])}`)).toEqual([]);
});

test("compareCi names each kind of difference", () => {
  expect(compareCi(ci(["a", "b"]), ci(["a", "c"]))).toEqual(["test: live CI does not run: b", "test: only live CI runs: c"]);
  expect(compareCi(ci(["a", "b"]), ci(["b", "a"]))).toEqual(["test: script has another order or a repeated command"]);
  expect(compareCi(ci(["a"]), ci(["a"], "node"))).toEqual(["test: image is different"]);
  expect(compareCi(ci(["a"]), `${ci(["a"])}  before_script: [x]\n`)).toEqual(["test: only live CI runs: x"]);
  expect(compareCi(`${ci(["a"])}more:\n  script: b\n`, ci(["a"]))).toEqual(["more: only in the repo file"]);
  expect(compareCi(ci(["a"]), `${ci(["a"])}more:\n  trigger: x/y\n`)).toEqual(["more: only in the live file"]);
  expect(compareCi(ci(["a"]), ci(["a"]).replace("[test]", "[test, x]"))).toEqual(["stages: different"]);
  expect(compareCi(`${LIVE_HEAD}${ci(["a"])}`, ci(["a"]))).toEqual(["default: only in the repo file", "workflow: only in the repo file"]);
});

test("compareCi refuses a file without a job, so an empty answer is never 'same'", () => {
  for (const bad of ["", "stages: [test]\n", "null"]) {
    expect(() => compareCi(bad, bad)).toThrow("has no CI job");
    expect(() => compareCi(ci(["a"]), bad)).toThrow("the live file has no CI job");
  }
});

const tmp = mkdtempSync(join(tmpdir(), "ci-list-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));
const tokenFile = join(tmp, "token");
writeFileSync(tokenFile, "glpat-secret\n");

/** Runs the script against a fake GitLab. `files`: "<project>/<file>" -> content; a missing one gives 404. */
async function run(files: Record<string, string>, { setting = "omp-discord-bot.yml@x/ci" as string | null, ageH = 5, token = tokenFile } = {}) {
  const server = Bun.serve({
    port: 0,
    fetch(req) {
      const url = new URL(req.url);
      if (req.headers.get("PRIVATE-TOKEN") !== "glpat-secret") return new Response("no", { status: 401 });
      const [, project, rest = ""] = url.pathname.match(/^\/projects\/([^/]+)(\/.*)?$/)!.map((s) => decodeURIComponent(s ?? ""));
      if (rest === "") return Response.json({ ci_config_path: setting });
      if (rest === "/repository/commits") return Response.json([{ committed_date: new Date(Date.now() - ageH * 3_600_000).toISOString() }]);
      const body = files[`${project}${rest.replace("/repository/files", "").replace(/\/raw$/, "")}`];
      return body === undefined || url.searchParams.get("ref") !== "main" ? new Response("no", { status: 404 }) : new Response(body);
    },
  });
  const proc = Bun.spawn([process.execPath, "scripts/ci-list-check.ts"], {
    cwd: ROOT,
    env: { ...process.env, OMP_GITLAB_API: `http://127.0.0.1:${server.port}`, OMP_GITLAB_TOKEN_FILE: token },
    stdout: "pipe",
    stderr: "pipe",
  });
  const out = (await new Response(proc.stdout).text()) + (await new Response(proc.stderr).text());
  const code = await proc.exited;
  await server.stop(true);
  expect(out).not.toContain("glpat-secret");
  return { code, out };
}
const REPO = "owner/omp-discord-bot/.gitlab-ci.yml";
const LIVE = "x/ci/omp-discord-bot.yml";

test("the script: 0 = same, 1 = different with the commands, 0 with the commands inside the first 4 hours", async () => {
  expect(await run({ [REPO]: ci(["a"]), [LIVE]: LIVE_HEAD + ci(["a"]) })).toEqual({ code: 0, out: "CI lists are the same\n" });
  const files = { [REPO]: ci(["a", "b"]), [LIVE]: ci(["a"]) };
  const old = await run(files);
  expect(old.code).toBe(1);
  expect(old.out).toContain("live CI does not run: b");
  expect(old.out).toContain("omp-discord-bot.yml (x/ci)");
  const fresh = await run(files, { ageH: 1 });
  expect(fresh.code).toBe(0);
  expect(fresh.out).toContain("live CI does not run: b");
});

test("the script follows ci_config_path; without it GitLab runs the repo file", async () => {
  expect((await run({ [REPO]: ci(["a"]), "y/other/z.yml": ci(["b"]) }, { setting: "z.yml@y/other" })).code).toBe(1);
  expect((await run({ [REPO]: ci(["a"]) }, { setting: null })).code).toBe(0);
  expect((await run({ [REPO]: ci(["a"]) }, { setting: "" })).code).toBe(0);
});

test("the script: 2 when a file, the YAML or the token is not usable", async () => {
  const twoLines = join(tmp, "two");
  writeFileSync(twoLines, "glpat-secret\nsecond\n"); // fetch would quote this header value in its error
  const bad = [
    await run({ [REPO]: ci(["a"]) }),
    await run({ [REPO]: ci(["a"]), [LIVE]: "" }),
    await run({ [REPO]: ci(["a"]), [LIVE]: "a: [b" }),
    await run({ [REPO]: ci(["a"]), [LIVE]: ci(["a"]) }, { token: join(tmp, "none") }),
    await run({ [REPO]: ci(["a"]), [LIVE]: ci(["a"]) }, { token: twoLines }),
  ];
  for (const r of bad) expect(r).toEqual({ code: 2, out: expect.stringContaining("CI LISTS UNKNOWN") });
});

/** Python test files that CI runs in another way than by a `python3 <file>` command in a list. */
const RUN_ELSEWHERE: Record<string, string> = {
  "scripts/test_mc_audit_selftest.py": "scripts/mc-audit --test",
  "scripts/test_mc_autogrind_selftest.py": "scripts/mc-autogrind --test",
  "scripts/test_mc_unblock_selftest.py": "scripts/mc-unblock --test",
  "kit/bin/test_mc_autoclear_selftest.py": "mc-autoclear --test",
  "kit/bin/test_mc_stallheal_selftest.py": "mc-stallheal --test",
  "kit/bin/test_mc_tabwatch_selftest.py": "mc-tabwatch --test",
  "scripts/test_mc_spawn_drain_lock.py": "test/mc/mc-spawn-drain-lock.test.ts",
  "scripts/test_mc_rename.py": "test/ops/mc-rename.test.ts",
  "scripts/test_mc_env.py": "test/ops/mc-rename.test.ts",
  "scripts/test_oss_sync.py": "test/ops/oss-sync-limits.test.ts (its other tests do not run in CI)",
};

/** Files that no command runs. A comment or the py_compile list of kit/test.sh names a file and does not run it. */
function unlisted(files: string[], runLines: string[]): string[] {
  const python = runLines.filter((l) => !/^\s*#/.test(l) && /\bpython3\s/.test(l)).join("\n");
  return files.filter((f) => !(f in RUN_ELSEWHERE) && !new RegExp(`(^|[/\\s"])${RegExp.escape(basename(f))}(["\\s]|$)`, "m").test(python));
}

test("unlisted: a comment, a py_compile list or a longer name does not count as a run", () => {
  const f = ["scripts/test_x.py"];
  expect(unlisted(f, ["# python3 scripts/test_x.py", 'PY=("$KIT/../scripts/test_x.py")', "python3 scripts/other_test_x.py"])).toEqual(f);
  expect(unlisted(f, ["python3 -W ignore scripts/test_x.py"])).toEqual([]);
  expect(unlisted(f, ['t "x" python3 "$KIT/../scripts/test_x.py"'])).toEqual([]);
});

// The public copy of this repo has no .gitlab-ci.yml.
test.skipIf(!existsSync(join(ROOT, ".gitlab-ci.yml")))("each Python test file is run by .gitlab-ci.yml, kit/test.sh or RUN_ELSEWHERE", () => {
  const doc = Bun.YAML.parse(readFileSync(join(ROOT, ".gitlab-ci.yml"), "utf8")) as { test: { script: string[] } };
  const kit = readFileSync(join(ROOT, "kit/test.sh"), "utf8").split("\n").filter((l) => !/^\s*#/.test(l));
  const tracked = Bun.spawnSync(["git", "ls-files", "*.py"], { cwd: ROOT }).stdout.toString().split("\n");
  const files = tracked.filter((f) => /(^|\/)(test[_-][^/]*|[^/]*[_-]test)\.py$/.test(f));
  expect(files.length).toBeGreaterThan(80);
  expect(unlisted(files, [...doc.test.script, ...kit])).toEqual([]);
  expect(doc.test.script.filter((c, i, all) => all.indexOf(c) !== i)).toEqual([]); // no command twice
  for (const [f, by] of Object.entries(RUN_ELSEWHERE)) {
    const tool = by.split(" ")[0]!;
    if (!existsSync(join(ROOT, f))) throw new Error(`RUN_ELSEWHERE names a missing file: ${f}`);
    if (tool.endsWith(".ts")) expect(readFileSync(join(ROOT, tool), "utf8")).toContain(basename(f));
    else expect([...doc.test.script, ...kit].some((l) => l.includes(basename(tool)) && l.includes("--test"))).toBe(true);
  }
});
