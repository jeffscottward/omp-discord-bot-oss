// Card host-code-ci-gate: safe-restart.sh installs committed SHA via bot-install (ignoring dirty checkout edits
// without mutating or stashing them), never runs host checkout restart-gate.sh, guards same-SHA reload and
// systemctl restart exit status, and rolls back via bot-install --rollback only when current actually changed.
import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

setDefaultTimeout(15_000);

const SAFE_SCRIPT = resolve(import.meta.dir, "../../scripts/safe-restart.sh");
const INSTALL_SCRIPT = resolve(import.meta.dir, "../../scripts/bot-install");
const work = mkdtempSync(join(tmpdir(), "safe-restart-"));
afterAll(() => rmSync(work, { recursive: true, force: true }));

function sh(cwd: string, ...cmd: string[]): string {
  const r = Bun.spawnSync(cmd, {
    cwd,
    env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" },
  });
  if (r.exitCode !== 0) throw new Error(`cmd failed: ${r.stderr.toString()}`);
  return r.stdout.toString().trim();
}

function makeRepo(name: string) {
  const dir = mkdtempSync(join(work, `${name}-`));
  mkdirSync(join(dir, "scripts"), { recursive: true });
  mkdirSync(join(dir, "kit/bin"), { recursive: true });
  writeFileSync(join(dir, "scripts/trusted.sh"), "#!/bin/sh\necho trusted-off >> \"$TRUSTED_LOG\"\n", { mode: 0o755 });
  writeFileSync(join(dir, "app.ts"), "v1\n");
  writeFileSync(join(dir, "kit/bin/fm"), "#!/bin/sh\necho fm-v1\n", { mode: 0o755 });
  sh(dir, "git", "init", "-q", "-b", "main");
  sh(dir, "git", "add", "-A");
  sh(dir, "git", "commit", "-qm", "v1");
  return dir;
}

async function runSafe(opts: {
  repo: string;
  installRoot: string;
  binDir: string;
  unitDir: string;
  healthySequence?: boolean[];
  restartFail?: boolean;
  ciFail?: boolean;
  rev?: string;
}) {
  const execDir = mkdtempSync(join(work, "exec-"));
  mkdirSync(join(execDir, "scripts"), { recursive: true });
  copyFileSync(SAFE_SCRIPT, join(execDir, "scripts/safe-restart.sh"));
  copyFileSync(INSTALL_SCRIPT, join(execDir, "scripts/bot-install"));
  const trustedLog = join(execDir, "trusted.log");
  writeFileSync(join(execDir, "scripts/trusted.sh"), `#!/bin/sh\necho "$@" >> "${trustedLog}"\n`, { mode: 0o755 });
  const ciStub = join(execDir, "scripts/ci-green.sh");
  writeFileSync(
    ciStub,
    opts.ciFail ? "#!/bin/sh\necho 'CI FAILED'\nexit 1\n" : "#!/bin/sh\necho 'CI GREEN'\nexit 0\n",
    { mode: 0o755 },
  );
  // Simulate running safe-restart.sh from an installed release without .git.
  writeFileSync(join(execDir, "INSTALLED_REPO"), `${opts.repo}\n`);

  const seq = opts.healthySequence ?? [true];
  const fakeSystemctl = join(execDir, "systemctl");
  const scCount = join(execDir, "sc.count");
  writeFileSync(
    fakeSystemctl,
    `#!/bin/sh
if [ "$2" = "restart" ]; then
  n=$(( $(cat "${scCount}" 2>/dev/null || echo 0) + 1 ))
  echo "$n" > "${scCount}"
  ${opts.restartFail ? "exit 1" : "exit 0"}
fi
exit 0
`,
    { mode: 0o755 },
  );

  const srv = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => {
      let restartCalls = 0;
      try {
        restartCalls = Number(readFileSync(scCount, "utf8").trim()) || 0;
      } catch {}
      const idx = Math.max(0, Math.min(restartCalls - 1, seq.length - 1));
      return Response.json({ ready: seq[idx] ?? false });
    },
  });

  const p = Bun.spawn(["bash", join(execDir, "scripts/safe-restart.sh"), opts.rev ?? "HEAD", "1"], {
    cwd: execDir,
    env: {
      ...process.env,
      OMP_BOT_HTTP_PORT: String(srv.port),
      OMP_SAFE_RESTART_SYSTEMCTL: fakeSystemctl,
      OMP_SAFE_RESTART_CI: ciStub,
      OMP_SAFE_RESTART_POLL_SLEEP: "0.1",
      BOT_INSTALL_DIR: opts.installRoot,
      BOT_INSTALL_BIN_DIR: opts.binDir,
      BOT_INSTALL_UNIT_DIR: opts.unitDir,
      BOT_INSTALL_NO_SYSTEMCTL: "1",
      BOT_INSTALL_NO_BUN_INSTALL: "1",
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const code = await p.exited;
  srv.stop(true);
  const out = (await new Response(p.stdout).text()) + (await new Response(p.stderr).text());
  const trustedCalls = existsSync(trustedLog) ? readFileSync(trustedLog, "utf8").trim() : "";
  return { code, out, trustedCalls };
}

describe("safe-restart.sh with CI-gated releases", () => {
  test("ignores dirty checkout edits without mutating/stashing them and installs exact committed SHA", async () => {
    const repo = makeRepo("dirty");
    const root = join(work, "dirty-root");
    const bin = join(work, "dirty-bin");
    const units = join(work, "dirty-units");
    writeFileSync(join(repo, "app.ts"), "v2 dirty uncommitted\n");
    const poisonMarker = join(work, "poison-ran");
    writeFileSync(join(repo, "scripts/restart-gate.sh"), `#!/bin/sh\ntouch "${poisonMarker}"\nexit 0\n`, { mode: 0o755 });

    const sha1 = sh(repo, "git", "rev-parse", "HEAD");
    const r = await runSafe({ repo, installRoot: root, binDir: bin, unitDir: units });
    expect(r.code).toBe(0);
    expect(r.out).toContain(`OK: omp-discord-bot.service healthy at ${sha1.slice(0, 7)}`);
    expect(readFileSync(join(repo, "app.ts"), "utf8")).toBe("v2 dirty uncommitted\n");
    expect(sh(repo, "git", "stash", "list")).toBe("");
    expect(existsSync(poisonMarker)).toBe(false);
    expect(readFileSync(join(root, "current/app.ts"), "utf8")).toBe("v1\n");
  });

  test("refuses restart (exit 3) when CI is not green and leaves current untouched", async () => {
    const repo = makeRepo("ci-fail");
    const root = join(work, "cifail-root");
    const bin = join(work, "cifail-bin");
    const units = join(work, "cifail-units");

    const r = await runSafe({ repo, installRoot: root, binDir: bin, unitDir: units, ciFail: true });
    expect(r.code).toBe(3);
    expect(r.out).toContain("NOT RESTARTED:");
    expect(existsSync(join(root, "current"))).toBe(false);
  });

  test("on health failure after release change, rolls back via bot-install --rollback (exit 1) without mutating checkout", async () => {
    const repo = makeRepo("rb");
    const root = join(work, "rb-root");
    const bin = join(work, "rb-bin");
    const units = join(work, "rb-units");

    const sha1 = sh(repo, "git", "rev-parse", "HEAD");
    expect((await runSafe({ repo, installRoot: root, binDir: bin, unitDir: units, healthySequence: [true] })).code).toBe(0);

    writeFileSync(join(repo, "app.ts"), "v2 broken\n");
    sh(repo, "git", "add", "-A");
    sh(repo, "git", "commit", "-qm", "v2");
    const sha2 = sh(repo, "git", "rev-parse", "HEAD");

    const r2 = await runSafe({ repo, installRoot: root, binDir: bin, unitDir: units, healthySequence: [false, true] });
    expect(r2.code).toBe(1);
    expect(r2.out).toContain(`RECOVERED at ${sha1.slice(0, 7)}`);
    expect(r2.trustedCalls).toBe("off");
    expect(readlinkSync(join(root, "current"))).toBe(`releases/${sha1.slice(0, 12)}`);
    expect(sh(repo, "git", "rev-parse", "HEAD")).toBe(sha2);
  });

  test("same-SHA reload failing health does NOT roll back onto previous release", async () => {
    const repo = makeRepo("same");
    const root = join(work, "same-root");
    const bin = join(work, "same-bin");
    const units = join(work, "same-units");

    expect((await runSafe({ repo, installRoot: root, binDir: bin, unitDir: units, healthySequence: [true] })).code).toBe(0);
    writeFileSync(join(repo, "app.ts"), "v2\n");
    sh(repo, "git", "add", "-A");
    sh(repo, "git", "commit", "-qm", "v2");
    const sha2 = sh(repo, "git", "rev-parse", "HEAD");
    expect((await runSafe({ repo, installRoot: root, binDir: bin, unitDir: units, healthySequence: [true] })).code).toBe(0);

    // Reload same sha2 with transient health failure: must NOT downgrade current back to sha1.
    const r = await runSafe({ repo, installRoot: root, binDir: bin, unitDir: units, healthySequence: [false] });
    expect(r.code).toBe(2);
    expect(r.out).toContain("NO ROLLBACK: current release did not change");
    expect(readlinkSync(join(root, "current"))).toBe(`releases/${sha2.slice(0, 12)}`);
  });

  test("systemctl restart failure does not false-pass on old /health ready:true", async () => {
    const repo = makeRepo("scfail");
    const root = join(work, "scfail-root");
    const bin = join(work, "scfail-bin");
    const units = join(work, "scfail-units");

    const r = await runSafe({ repo, installRoot: root, binDir: bin, unitDir: units, healthySequence: [true], restartFail: true });
    expect(r.code).toBe(2);
    expect(r.out).toContain("FAIL: omp-discord-bot.service not healthy");
  });
});
