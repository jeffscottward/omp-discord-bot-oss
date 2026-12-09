// Card host-code-ci-gate: build commit and source repo lookup in archived releases without .git.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readInstalledCommit, readInstalledRepo, resolveBuildCommit } from "../../src/ops/buildrev.ts";

const work = mkdtempSync(join(tmpdir(), "buildrev-"));
afterAll(() => rmSync(work, { recursive: true, force: true }));

function sh(cwd: string, ...cmd: string[]): string {
  const r = Bun.spawnSync(cmd, {
    cwd,
    env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" },
  });
  if (r.exitCode !== 0) throw new Error(r.stderr.toString());
  return r.stdout.toString().trim();
}

describe("src/buildrev.ts", () => {
  test("readInstalledCommit validates hex SHA and rejects corrupt content", () => {
    const d = mkdtempSync(join(work, "ic-"));
    expect(readInstalledCommit(d)).toBe("");
    writeFileSync(join(d, "INSTALLED_FROM"), "not-a-sha!!\n");
    expect(readInstalledCommit(d)).toBe("");
    writeFileSync(join(d, "INSTALLED_FROM"), "abc123\n"); // too short (<7)
    expect(readInstalledCommit(d)).toBe("");
    const full = "0123456789abcdef0123456789abcdef01234567";
    writeFileSync(join(d, "INSTALLED_FROM"), `  ${full}  \n`);
    expect(readInstalledCommit(d)).toBe(full);
  });

  test("readInstalledRepo returns existing directory only", () => {
    const d = mkdtempSync(join(work, "ir-"));
    const target = join(work, "real-repo");
    mkdirSync(target, { recursive: true });
    expect(readInstalledRepo(d)).toBe("");
    writeFileSync(join(d, "INSTALLED_REPO"), join(work, "does-not-exist") + "\n");
    expect(readInstalledRepo(d)).toBe("");
    const filePath = join(work, "a-file");
    writeFileSync(filePath, "hi\n");
    writeFileSync(join(d, "INSTALLED_REPO"), filePath + "\n");
    expect(readInstalledRepo(d)).toBe("");
    writeFileSync(join(d, "INSTALLED_REPO"), `${target}\n`);
    expect(readInstalledRepo(d)).toBe(target);
  });

  test("resolveBuildCommit precedence: env > INSTALLED_FROM > git rev-parse HEAD", () => {
    const repo = mkdtempSync(join(work, "git-"));
    sh(repo, "git", "init", "-q", "-b", "main");
    writeFileSync(join(repo, "a.txt"), "1\n");
    sh(repo, "git", "add", "-A");
    sh(repo, "git", "commit", "-qm", "init");
    const head = sh(repo, "git", "rev-parse", "HEAD");

    // 3) Fallback to git rev-parse HEAD when neither env nor INSTALLED_FROM exists
    expect(resolveBuildCommit(repo)).toBe(head);

    // 2) INSTALLED_FROM overrides git rev-parse HEAD (and works without .git)
    const archived = mkdtempSync(join(work, "arch-"));
    const installedSha = "deadbeefcafebabe0123456789abcdef01234567";
    writeFileSync(join(archived, "INSTALLED_FROM"), installedSha + "\n");
    expect(resolveBuildCommit(archived)).toBe(installedSha);

    // 1) Explicit envCommit overrides both
    expect(resolveBuildCommit(archived, "1111111")).toBe("1111111");
  });
});
