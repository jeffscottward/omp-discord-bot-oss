import { expect, test } from "bun:test";
import { afterAll } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TRUSTED_RULES } from "../../src/providers/preamble";

const SCRIPT = join(import.meta.dir, "..", "..", "scripts", "launch-gui");

/** A PATH dir with fake tools; each records its argv in <dir>/<name>.log and runs <body>. */
const dirs: string[] = [];
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
function fakeBin(tools: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "launch-gui-"));
  dirs.push(dir);
  for (const [name, body] of Object.entries(tools)) {
    writeFileSync(join(dir, name), `#!/bin/sh\necho "$*" >> "${dir}/${name}.log"\n${body}\n`);
    chmodSync(join(dir, name), 0o755);
  }
  return dir;
}
const log = (dir: string, name: string) => {
  try { return readFileSync(join(dir, `${name}.log`), "utf8"); } catch { return ""; }
};
const run = (args: string[], env: Record<string, string>) =>
  Bun.spawnSync([SCRIPT, ...args], { env: { ...process.env, LAUNCH_GUI_SETTLE: "0", ...env } });

test("dry run without uwsm: transient systemd-run service, shell-quoted", () => {
  const r = run(["sh", "-c", "a b"], { LAUNCH_GUI_DRY: "1", LAUNCH_GUI_NO_UWSM: "1" });
  expect(r.exitCode).toBe(0);
  expect(r.stdout.toString()).toMatch(/^systemd-run --user --collect --quiet -p Type=exec -p ExitType=cgroup (--slice=app-graphical\.slice )?--unit app-omp-sh-\d+-\d+\.service -- sh -c a\\ b \n$/);
});

test("dry run with uwsm: uwsm app service unit", () => {
  const bin = fakeBin({ uwsm: "exit 0" });
  const r = run(["sh"], { LAUNCH_GUI_DRY: "1", PATH: `${bin}:${process.env.PATH}` });
  expect(r.exitCode).toBe(0);
  expect(r.stdout.toString()).toMatch(/^uwsm app -t service -u app-omp-sh-\d+-\d+\.service -- sh \n$/);
});

test("no command exits 2; unknown command exits 1 without starting anything", () => {
  const bin = fakeBin({ "systemd-run": "exit 0", systemctl: "exit 0" });
  const env = { LAUNCH_GUI_NO_UWSM: "1", PATH: `${bin}:${process.env.PATH}` };
  expect(run([], env).exitCode).toBe(2);
  const r = run(["no-such-app-xyz"], env);
  expect(r.exitCode).toBe(1);
  expect(r.stderr.toString()).toContain("command not found");
  expect(log(bin, "systemd-run")).toBe("");
});

test("active unit: prints started <unit>, exit 0", () => {
  const bin = fakeBin({ "systemd-run": "exit 0", systemctl: "exit 0", journalctl: "exit 0" });
  const r = run(["sh"], { LAUNCH_GUI_NO_UWSM: "1", PATH: `${bin}:${process.env.PATH}` });
  expect(r.exitCode).toBe(0);
  expect(r.stdout.toString()).toMatch(/^started app-omp-sh-\d+-\d+\.service\n$/);
  expect(log(bin, "systemctl")).toMatch(/is-active --quiet app-omp-sh-/);
});

test("systemd-run failure is reported, exit 1", () => {
  const bin = fakeBin({ "systemd-run": "echo boom >&2; exit 1", systemctl: "exit 0" });
  const r = run(["sh"], { LAUNCH_GUI_NO_UWSM: "1", PATH: `${bin}:${process.env.PATH}` });
  expect(r.exitCode).toBe(1);
  expect(r.stderr.toString()).toContain("could not start");
  expect(r.stdout.toString()).not.toContain("started");
});

test("unit dead after settle: journal shown, exit 1", () => {
  const bin = fakeBin({
    "systemd-run": "exit 0",
    systemctl: 'case "$*" in *is-active*) exit 3;; esac; exit 0',
    journalctl: "echo cannot open display",
  });
  const r = run(["sh"], { LAUNCH_GUI_NO_UWSM: "1", PATH: `${bin}:${process.env.PATH}` });
  expect(r.exitCode).toBe(1);
  expect(r.stderr.toString()).toContain("cannot open display");
});

test("uwsm path for real: runs uwsm app service, checks it", () => {
  const bin = fakeBin({ uwsm: "exit 0", systemctl: "exit 0" });
  const r = run(["sh"], { PATH: `${bin}:${process.env.PATH}` });
  expect(r.exitCode).toBe(0);
  expect(log(bin, "uwsm")).toMatch(/^app -t service -u app-omp-sh-\d+-\d+\.service -- sh\n$/);
  expect(r.stdout.toString()).toMatch(/^started app-omp-sh-/);
});

test("unit exited 0 (handed off to a running instance): success", () => {
  const bin = fakeBin({
    "systemd-run": "exit 0",
    systemctl: 'case "$*" in *is-active*) exit 3;; esac; exit 0',
    journalctl: "echo 'x.service: Deactivated successfully.'",
  });
  const r = run(["sh"], { LAUNCH_GUI_NO_UWSM: "1", PATH: `${bin}:${process.env.PATH}` });
  expect(r.exitCode).toBe(0);
  expect(r.stdout.toString()).toContain("handed off to a running instance");
});

test("trusted rules point runs at launch-gui, not setsid, and say how to read the result", () => {
  const line = TRUSTED_RULES.find((l) => l.includes("scripts/launch-gui"));
  expect(line).toBeDefined();
  expect(line).toContain("Never `setsid`");
  expect(line).toContain("started <unit>");
  expect(line).toContain("non-zero exit, tell the owner it did not open");
});
