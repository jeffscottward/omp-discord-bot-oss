// Compares the CI jobs of this repo with the jobs that GitLab really runs (card ci-config-sync-omp-discord-bot-8-tests).
// Live CI does not run `.gitlab-ci.yml`: the project setting `ci_config_path` names a copy in the GitLab repo
// owner/ci-config. A command that is missing there never runs, and the pipeline is green without it.
// Usage: bun scripts/ci-list-check.ts    (hourly step in systemd/omp-discord-cleanup.steps; all files from `main`)
// Exit 0 = same, or different for less than GRACE_H hours (a merge and its copy are two steps). Exit 1 = different, one
// line per difference. Exit 2 = GitLab or a file was not readable. The token is never printed.
// Test hooks, as in ci-green.sh: OMP_GITLAB_API (API base), OMP_GITLAB_TOKEN_FILE.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const PROJECT = "owner/omp-discord-bot";
const FILE = ".gitlab-ci.yml";
/** Counted from the commit date: the slowest of the last 60 CI commits needed 1.7 h to reach main. */
const GRACE_H = 4;
/** Only the live file has these, on purpose: they choose the runner, and a branch must not. */
const LIVE_ONLY = ["default", "workflow"];

type Yaml = Record<string, unknown>;

function parse(yaml: string, name: string): Yaml {
  const doc = Bun.YAML.parse(yaml) as Yaml | null;
  // An empty or cut-off file must never count as "same".
  if (!Object.values(doc ?? {}).some((v) => (v as Yaml | null)?.script)) throw new Error(`the ${name} file has no CI job`);
  return doc!;
}

/** One line per difference between the repo's CI file and the live one; empty when they are the same. */
export function compareCi(repoYaml: string, liveYaml: string): string[] {
  const repo = parse(repoYaml, "repo");
  const live = parse(liveYaml, "live");
  const out: string[] = [];
  for (const name of new Set([...Object.keys(repo), ...Object.keys(live)])) {
    const a = repo[name] as Yaml | undefined;
    const b = live[name] as Yaml | undefined;
    if (Bun.deepEquals(a, b) || (LIVE_ONLY.includes(name) && a === undefined)) continue;
    if (a === undefined || b === undefined) {
      out.push(`${name}: only in the ${b === undefined ? "repo" : "live"} file`);
      continue;
    }
    if (!a?.script && !b?.script) {
      out.push(`${name}: different`);
      continue;
    }
    for (const key of new Set([...Object.keys(a ?? {}), ...Object.keys(b ?? {})])) {
      if (Bun.deepEquals(a?.[key], b?.[key])) continue;
      if (!key.endsWith("script")) {
        out.push(`${name}: ${key} is different`);
        continue;
      }
      const ours = [a?.[key] ?? []].flat(9).map(String);
      const theirs = [b?.[key] ?? []].flat(9).map(String);
      const missing = ours.filter((c) => !theirs.includes(c)).map((c) => `${name}: live CI does not run: ${c}`);
      const extra = theirs.filter((c) => !ours.includes(c)).map((c) => `${name}: only live CI runs: ${c}`);
      out.push(...missing, ...extra);
      if (!missing.length && !extra.length) out.push(`${name}: ${key} has another order or a repeated command`);
    }
  }
  return out;
}

async function main(): Promise<number> {
  const api = process.env.OMP_GITLAB_API ?? "http://127.0.0.1:8080/api/v4";
  const token = readFileSync(process.env.OMP_GITLAB_TOKEN_FILE ?? join(homedir(), ".config/gitlab-rig/token"), "utf8").trim();
  // fetch names a bad header value in its error text, and that would print the token.
  if (!/^[\x21-\x7e]+$/.test(token)) throw new Error("the token file has no usable token");
  const get = async (project: string, path = "") => {
    const url = `${api}/projects/${encodeURIComponent(project)}${path}`;
    const res = await fetch(url, { headers: { "PRIVATE-TOKEN": token }, signal: AbortSignal.timeout(15_000) });
    if (!res.ok) throw new Error(`GitLab answered ${res.status} for ${project} ${path}`);
    return res;
  };
  // Read the setting, so the check follows the file that GitLab runs. Form: <file>[@<project>]; empty = the repo's own file.
  const { ci_config_path } = (await (await get(PROJECT)).json()) as { ci_config_path: string | null };
  const [liveFile, liveProject = PROJECT] = (ci_config_path || FILE).split("@") as [string, string?];
  const files: [string, string][] = [[PROJECT, FILE], [liveProject, liveFile]];
  const [repo, live] = await Promise.all(
    files.map(async ([p, f]) => (await get(p, `/repository/files/${encodeURIComponent(f)}/raw?ref=main`)).text()),
  );
  const diff = compareCi(repo!, live!);
  if (!diff.length) {
    console.log("CI lists are the same");
    return 0;
  }
  const changed = await Promise.all(
    files.map(async ([p, f]) => {
      const commits = await (await get(p, `/repository/commits?ref_name=main&per_page=1&path=${encodeURIComponent(f)}`)).json();
      return Date.parse((commits as { committed_date: string }[])[0]!.committed_date);
    }),
  );
  const fresh = Date.now() - Math.max(...changed) < GRACE_H * 3_600_000;
  console.log(`CI LISTS DIFFER (${diff.length})${fresh ? `, last change less than ${GRACE_H} h ago: no failure yet` : ""}:\n${diff.join("\n")}`);
  console.log(`Fix: copy the jobs of ${FILE} (${PROJECT}) to ${liveFile} (${liveProject}), or the other way when only the live file is newer; then run a new main pipeline.`);
  return fresh ? 0 : 1;
}

if (import.meta.main) {
  // One exit code per meaning: Bun ends with 1 on an uncaught error, and 1 means "different" here.
  process.exit(
    await main().catch((e: unknown) => {
      console.log(`CI LISTS UNKNOWN: ${e instanceof Error ? e.message : String(e)}`);
      return 2;
    }),
  );
}
