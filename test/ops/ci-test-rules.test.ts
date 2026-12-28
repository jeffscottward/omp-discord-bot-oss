import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

// Card ci-one-test-run-per-mr: one 28 min test run per push to an open MR, and always one on main (restart gate).
const FILE = join(import.meta.dir, "../../.gitlab-ci.yml");
type Rule = { if: string; when?: string };
type Vars = Record<string, string>;

/** GitLab `if` with the forms used here: `$A`, `$A == "x"`, `$A == $B`, joined by `&&`. Another form throws. */
function matches(expr: string, vars: Vars): boolean {
  return expr.split("&&").every((part) => {
    const m = /^\s*\$(\w+)(?:\s*==\s*(?:"([^"]*)"|\$(\w+)))?\s*$/.exec(part);
    if (!m) throw new Error(`unknown rule form: ${part}`);
    const [, name, text, other] = m;
    if (text === undefined && other === undefined) return !!vars[name!];
    return vars[name!] === (other === undefined ? text : vars[other]);
  });
}

/** GitLab takes the first rule that matches; no match = the job is not in the pipeline. */
function runs(rules: Rule[], vars: Vars): boolean {
  for (const r of rules) {
    const known = Object.keys(r).every((k) => k === "if" || k === "when") && (r.when ?? "never") === "never";
    if (!known) throw new Error(`unknown rule form: ${JSON.stringify(r)}`);
  }
  const hit = rules.find((r) => matches(r.if, { CI_DEFAULT_BRANCH: "main", ...vars }));
  return !!hit && hit.when !== "never";
}

// The public copy of this repo has no .gitlab-ci.yml.
test.skipIf(!existsSync(FILE))("the test job runs once per push to an open MR, and always on main and tags", () => {
  const ci = Bun.YAML.parse(readFileSync(FILE, "utf8")) as { test: { rules: Rule[] } };
  const mr = "owner/omp-discord-bot!1";
  const cases: [string, Vars, boolean][] = [
    ["MR pipeline", { CI_PIPELINE_SOURCE: "merge_request_event", CI_OPEN_MERGE_REQUESTS: mr }, true],
    ["push, open MR", { CI_PIPELINE_SOURCE: "push", CI_COMMIT_BRANCH: "ws/a", CI_OPEN_MERGE_REQUESTS: mr }, false],
    ["push, no MR", { CI_PIPELINE_SOURCE: "push", CI_COMMIT_BRANCH: "ws/a" }, true],
    ["push to main", { CI_PIPELINE_SOURCE: "push", CI_COMMIT_BRANCH: "main" }, true],
    ["push to main, main is an MR source", { CI_PIPELINE_SOURCE: "push", CI_COMMIT_BRANCH: "main", CI_OPEN_MERGE_REQUESTS: mr }, true],
    ["started by hand, open MR", { CI_PIPELINE_SOURCE: "api", CI_COMMIT_BRANCH: "ws/a", CI_OPEN_MERGE_REQUESTS: mr }, true],
    ["tag", { CI_PIPELINE_SOURCE: "push", CI_COMMIT_TAG: "v1" }, true],
  ];
  expect(cases.map(([name, vars]) => [name, runs(ci.test.rules, vars)])).toEqual(cases.map(([name, , want]) => [name, want]));
});
