import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { CONFIG, DEFAULT_CONFIG, STATE_DIR, commandEnabled, loadConfig } from "../../src/config.ts";

const ROOT = join(import.meta.dir, "..", "..");

describe("config", () => {
  test("tests run with the fake fixture config, never the real one", () => {
    expect(process.env.OMP_BOT_CONFIG).toEndWith("config.test.json");
    expect(process.env.OMP_BOT_CONFIG).not.toBe(join(import.meta.dir, "..", "fixtures", "config.test.json")); // a tmp copy
    expect(CONFIG.hostLabel).toBe("test-host");
  });
  test("tests run with an isolated temp STATE_DIR, never the live home state dir", () => {
    const tmpPrefix = `${resolve(tmpdir())}${sep}`;
    const liveStateDir = resolve(join(homedir(), ".local", "share", "omp-discord-bot"));
    const resolvedState = resolve(STATE_DIR);
    expect(resolvedState.startsWith(tmpPrefix)).toBe(true);
    expect(resolvedState).toBe(resolve(process.env.OMP_BOT_STATE_DIR!));
    expect(resolvedState).not.toBe(liveStateDir);
    expect(resolvedState.startsWith(`${liveStateDir}${sep}`)).toBe(false);
  });
  test("missing file gives the generic defaults (no personal values)", () => {
    const c = loadConfig("/nonexistent/config.json");
    expect(c.ownerId).toBe("");
    expect(c.channels).toEqual({});
    expect(c.dashboardUrl).toBe("");
    expect(c.fmDir).toBe(join(homedir(), ".local/share/omp-discord/reports-web/firstmate"));
    expect(c.optionalCommands).toEqual(DEFAULT_CONFIG.optionalCommands);
  });
  test("a partial fmClean block keeps the other defaults (card fm-clean-channel)", () => {
    const dir = mkdtempSync(join(tmpdir(), "cfg-"));
    const f = join(dir, "c.json");
    writeFileSync(f, JSON.stringify({ fmClean: { enabled: false } }));
    expect(loadConfig(f).fmClean).toEqual({ ...DEFAULT_CONFIG.fmClean, enabled: false });
  });
  test("unreadable file (for example masked in the sandbox) gives the defaults", () => {
    expect(loadConfig(import.meta.dir).ownerId).toBe("");
  });
  test("config.example.json parses; ~ paths expand; nested defaults merge", () => {
    const c = loadConfig(join(ROOT, "config.example.json"));
    expect(Object.values(c.channels)[0]?.cwd).toBe(join(homedir(), "Github"));
    expect(c.mirror.peers).toEqual([]);
    expect(c.features.crownLogin).toBe(false);
    expect(c.heeler).toEqual({ host: "", redirect: "" });
    expect(c.fmClean).toEqual(DEFAULT_CONFIG.fmClean);
  });
  test("optional owner-only slash commands are off unless listed", () => {
    expect(commandEnabled("cpu")).toBe(true);
    expect(commandEnabled("nest")).toBe(false);
    expect(commandEnabled("crown")).toBe(false);
  });
});
