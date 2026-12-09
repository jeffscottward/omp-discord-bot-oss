/**
 * Card host-code-ci-gate: resolve build commit and source git checkout when running from an
 * immutable archived release (~/.local/share/omp-discord-bot-live/current) that has no .git directory.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const HEX_SHA = /^[0-9a-f]{7,40}$/i;

/** Read full commit SHA written by scripts/bot-install (INSTALLED_FROM), or "" if missing/invalid. */
export function readInstalledCommit(dir: string): string {
  try {
    const raw = readFileSync(join(dir, "INSTALLED_FROM"), "utf8").trim();
    return HEX_SHA.test(raw) ? raw : "";
  } catch {
    return "";
  }
}

/** Read source git repository path written by scripts/bot-install (INSTALLED_REPO), or "" if missing/absent. */
export function readInstalledRepo(dir: string): string {
  try {
    const raw = readFileSync(join(dir, "INSTALLED_REPO"), "utf8").trim();
    if (!raw || !existsSync(raw)) return "";
    return statSync(raw).isDirectory() ? raw : "";
  } catch {
    return "";
  }
}

/** Resolve build commit: (1) explicit env override, (2) INSTALLED_FROM, (3) git rev-parse HEAD in dir. */
export function resolveBuildCommit(dir: string, envCommit = ""): string {
  const fromEnv = envCommit.trim();
  if (fromEnv) return fromEnv;
  const installed = readInstalledCommit(dir);
  if (installed) return installed;
  try {
    return spawnSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8", timeout: 2000 }).stdout?.trim() ?? "";
  } catch {
    return "";
  }
}
