// Card host-code-ci-gate: scripts/bot-install CI gate, immutable archive releases, rollback,
// ~/.local/bin symlinks, systemd unit installation, lock serialization, and static host-path audit.
import { afterAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  watch,
  writeFileSync,
  type FSWatcher,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const REPO = resolve(import.meta.dir, "..", "..");
const SCRIPT = join(REPO, "scripts/bot-install");
const work = mkdtempSync(join(tmpdir(), "bot-install-"));
afterAll(() => rmSync(work, { recursive: true, force: true }));

/**
 * The environment without the installer's own settings: mc-tests exports the live kit.env, and a set variable wins
 * over the test's kit.env, so kit/install.sh could relink the live report.css (card triage-approvals-close-when-over).
 */
const shellEnv = Object.fromEntries(
  Object.entries(process.env).filter(([k]) => !/^(REPORTS_WEB_DIR|MC_DIR|OMP_KIT_ENV|OMP_BOT_REPO|OMP_EXTENSIONS_DIR|KIT_SKIP_UNITS|PREFIX|BOT_INSTALL_.*)$/.test(k)),
);

const gitEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@t",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@t",
};

function git(cwd: string, ...args: string[]): string {
  const r = Bun.spawnSync(["git", "-C", cwd, ...args], { env: gitEnv });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr.toString()}`);
  return r.stdout.toString().trim();
}

function makeFakeRepo(name: string) {
  const repo = mkdtempSync(join(work, `${name}-`));
  mkdirSync(join(repo, "kit/bin"), { recursive: true });
  mkdirSync(join(repo, "kit/systemd"), { recursive: true });
  mkdirSync(join(repo, "scripts"), { recursive: true });
  mkdirSync(join(repo, "systemd"), { recursive: true });
  mkdirSync(join(repo, "node_modules/pkg"), { recursive: true });

  writeFileSync(join(repo, "bun.lock"), "lock-v1\n");
  writeFileSync(join(repo, "node_modules/pkg/index.js"), "export const v = 1;\n");
  writeFileSync(join(repo, "kit/bin/mc"), "#!/bin/sh\necho mc-v1\n", { mode: 0o755 });
  writeFileSync(join(repo, "kit/bin/mc-jobwatch"), "#!/bin/sh\necho jw-v1\n", { mode: 0o755 });
  writeFileSync(join(repo, "kit/bin/test_mc_jobwatch.py"), "#!/usr/bin/env python3\n", { mode: 0o755 });
  writeFileSync(join(repo, "kit/bin/mc_links.py"), "X = 1\n");
  writeFileSync(join(repo, "scripts/mc-spawn"), "#!/bin/sh\necho spawn-v1\n", { mode: 0o755 });
  writeFileSync(join(repo, "scripts/mc-autogrind"), "#!/bin/sh\necho ag-v1\n", { mode: 0o755 });
  writeFileSync(join(repo, "scripts/mc-audit"), "#!/bin/sh\necho audit-v1\n", { mode: 0o755 });
  writeFileSync(join(repo, "scripts/mc-freeze"), "#!/bin/sh\necho freeze-v1\n", { mode: 0o755 });
  writeFileSync(join(repo, "scripts/tmp-scratch-sweep"), "#!/bin/sh\necho sweep-v1\n", { mode: 0o755 });
  writeFileSync(join(repo, "scripts/mc_decisions.py"), "D = 1\n");
  writeFileSync(join(repo, "scripts/restart-when-idle.sh"), "#!/bin/sh\necho restart-v1\n", { mode: 0o755 });
  writeFileSync(join(repo, "scripts/bot-install"), readFileSync(SCRIPT), { mode: 0o755 });
  writeFileSync(join(repo, "systemd/omp-lofi-radio.service"), "[Service]\nWorkingDirectory=%h/.local/share/omp-discord-bot-live/current\n");
  writeFileSync(
    join(repo, "systemd/omp-discord-bot.service"),
    "[Service]\nWorkingDirectory=%h/.local/share/omp-discord-bot-live/current\nExecStart=/usr/bin/bun src/main.ts\n",
  );
  writeFileSync(
    join(repo, "systemd/daily-cleanup.steps"),
    "idle 60 0 1 /usr/bin/python3 ~/.local/share/omp-discord-bot-live/current/scripts/purge-archive.py\n",
  );
  writeFileSync(join(repo, "kit/systemd/mc-coord.service"), "[Service]\nExecStart=/usr/bin/env python3 @KIT@/bin/mc-coord\n");
  writeFileSync(join(repo, "kit/systemd/mc-needs-invariant.service"), "[Service]\nExecStart=/usr/bin/env python3 @KIT@/bin/mc-needs-invariant\n");
  writeFileSync(join(repo, ".gitignore"), "node_modules/\n");

  git(repo, "init", "-q", "-b", "main");
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "v1");
  return repo;
}

function makeCiStub(name: string, exitCode: number, msg: string) {
  const p = join(work, name);
  writeFileSync(p, `#!/bin/sh\necho "${msg} $1 $2"\nexit ${exitCode}\n`, { mode: 0o755 });
  return p;
}

function runInstall(repo: string, root: string, bin: string, units: string, args: string[], env: Record<string, string> = {}) {
  return Bun.spawnSync(["bash", SCRIPT, ...args], {
    env: {
      ...shellEnv,
      BOT_INSTALL_REPO: repo,
      BOT_INSTALL_DIR: root,
      BOT_INSTALL_BIN_DIR: bin,
      BOT_INSTALL_UNIT_DIR: units,
      BOT_INSTALL_NO_SYSTEMCTL: "1",
      BOT_INSTALL_NO_BUN_INSTALL: "1",
      ...env,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
}

describe("scripts/bot-install", () => {
  test("refuses non-green CI SHA (exit 2) without creating release, bin symlinks, or units", () => {
    const repo = makeFakeRepo("red");
    const root = join(work, "red-root");
    const bin = join(work, "red-bin");
    const units = join(work, "red-units");
    const redCi = makeCiStub("ci-red.sh", 1, "CI FAILED");

    const r = runInstall(repo, root, bin, units, ["--ref", "HEAD"], { BOT_INSTALL_CI_GREEN: redCi });
    expect(r.exitCode).toBe(2);
    expect(r.stderr.toString()).toContain("is not CI green; nothing installed");
    expect(existsSync(join(root, "current"))).toBe(false);
    expect(existsSync(bin)).toBe(false);
    expect(existsSync(units)).toBe(false);
  });

  // Card chief-internal-rename: a release with renamed commands still has the old paths, as links beside the new files.
  test("links the old command paths of scripts/mc-old-names.txt, and refuses a row that leaves its folder or names no file", () => {
    const repo = makeFakeRepo("oldnames");
    writeFileSync(join(repo, "kit/bin/mc"), "#!/bin/sh\necho mc\n", { mode: 0o755 });
    writeFileSync(join(repo, "scripts/mc-spawn"), "#!/bin/sh\necho mc-spawn\n", { mode: 0o755 });
    writeFileSync(join(repo, "scripts/mc-old-names.txt"), "# old new\nkit/bin/fm kit/bin/mc\nscripts/fm-spawn scripts/mc-spawn\n"); // old-name-ok: rows
    git(repo, "add", "-A");
    git(repo, "commit", "-qm", "rename");
    const [root, bin, units] = ["root", "bin", "units"].map((d) => join(work, `oldnames-${d}`)) as [string, string, string];
    const env = { BOT_INSTALL_CI_GREEN: makeCiStub("ci-oldnames.sh", 0, "ok") };
    const r = runInstall(repo, root, bin, units, ["--ref", "HEAD"], env);
    expect(r.exitCode).toBe(0);
    for (const [name, out] of [["fm", "mc"], ["mc", "mc"], ["fm-spawn", "mc-spawn"], ["mc-spawn", "mc-spawn"]] as const) { // old-name-ok: links
      expect(Bun.spawnSync([join(bin, name)]).stdout.toString().trim()).toBe(out);
    }
    expect(readlinkSync(join(root, "current/kit/bin/fm"))).toBe("mc"); // old-name-ok: link
    // A release that an older installer built has no links yet: the next activation of the same commit adds them.
    rmSync(join(root, "current/kit/bin/fm")); // old-name-ok: link
    expect(runInstall(repo, root, bin, units, ["--ref", "HEAD"], env).exitCode).toBe(0);
    expect(readlinkSync(join(root, "current/kit/bin/fm"))).toBe("mc"); // old-name-ok: link
    const before = readlinkSync(join(root, "current"));
    for (const row of ["kit/bin/fm scripts/mc-spawn", "kit/bin/x kit/bin/none", "kit/bin/../../x kit/bin/../../mc"]) { // old-name-ok: rows
      writeFileSync(join(repo, "scripts/mc-old-names.txt"), `${row}\n`);
      git(repo, "commit", "-qam", row);
      expect(runInstall(repo, root, bin, units, ["--ref", "HEAD"], env).exitCode).not.toBe(0);
      expect(readlinkSync(join(root, "current"))).toBe(before);
    }
  }, 60_000);

  test("installs green release from committed tree (ignoring dirty edits), links bin & atomic units, prunes old releases, and rolls back", () => {
    const repo = makeFakeRepo("green");
    const root = join(work, "green-root");
    const bin = join(work, "green-bin");
    const units = join(work, "green-units");
    const greenCi = makeCiStub("ci-green.sh", 0, "CI GREEN");
    mkdirSync(bin, { recursive: true });
    mkdirSync(units, { recursive: true });

    // Pre-existing legacy checkout symlinks + unit symlink to verify replacement.
    symlinkSync("/home/owner/Github/tools/omp-discord-bot/scripts/mc_decisions.py", join(bin, "mc_decisions.py"));
    symlinkSync("/some/unrelated/tool/mc_flow.py", join(bin, "mc_flow.py"));
    symlinkSync("/home/owner/Github/tools/omp-discord-bot/systemd/omp-discord-bot.service", join(units, "omp-discord-bot.service"));

    // Dirty edit in checkout must NEVER enter archived release.
    writeFileSync(join(repo, "kit/bin/mc"), "#!/bin/sh\necho DIRTY-UNCOMMITTED\n", { mode: 0o755 });

    const sha1 = git(repo, "rev-parse", "HEAD");
    const r1 = runInstall(repo, root, bin, units, ["--ref", "HEAD"], { BOT_INSTALL_CI_GREEN: greenCi });
    expect(r1.exitCode).toBe(0);
    expect(r1.stdout.toString().trim().split("\n").at(-1)).toBe(`bot-install: installed ${sha1.slice(0, 12)} into ${root}/current`);

    expect(readlinkSync(join(root, "current"))).toBe(`releases/${sha1.slice(0, 12)}`);
    expect(readFileSync(join(root, "current/INSTALLED_FROM"), "utf8").trim()).toBe(sha1);
    expect(readFileSync(join(root, "current/INSTALLED_REPO"), "utf8").trim()).toBe(repo);
    // Archive ran committed v1, ignoring dirty checkout edit.
    expect(Bun.spawnSync([join(bin, "mc")]).stdout.toString().trim()).toBe("mc-v1");
    // Mutable checkout node_modules must NEVER be copied into a fresh release.
    expect(existsSync(join(root, "current/node_modules"))).toBe(false);
    // Seed verified node_modules in installed current; v2 with matching bun.lock reflinks from current (not checkout).
    mkdirSync(join(root, "current/node_modules/verified-pkg"), { recursive: true });
    writeFileSync(join(root, "current/node_modules/verified-pkg/index.js"), "export const ok = true;\n");

    // Bin symlinks point into $root/current/... and skip test_*.py.
    expect(readlinkSync(join(bin, "mc"))).toBe(join(root, "current/kit/bin/mc"));
    expect(readlinkSync(join(bin, "mc-jobwatch"))).toBe(join(root, "current/kit/bin/mc-jobwatch"));
    expect(existsSync(join(bin, "test_mc_jobwatch.py"))).toBe(false);
    expect(readlinkSync(join(bin, "mc-spawn"))).toBe(join(root, "current/scripts/mc-spawn"));
    expect(readlinkSync(join(bin, "bot-install"))).toBe(join(root, "current/scripts/bot-install"));
    expect(readlinkSync(join(bin, "bot-restart"))).toBe(join(root, "current/scripts/restart-when-idle.sh"));
    // Legacy checkout link updated; unrelated link left untouched.
    expect(readlinkSync(join(bin, "mc_decisions.py"))).toBe(join(root, "current/scripts/mc_decisions.py"));
    expect(readlinkSync(join(bin, "mc_flow.py"))).toBe("/some/unrelated/tool/mc_flow.py");

    // Unit symlink replaced with regular copy, custom BOT_INSTALL_DIR substituted in service & .steps.
    expect(lstatSync(join(units, "omp-discord-bot.service")).isSymbolicLink()).toBe(false);
    expect(readFileSync(join(units, "omp-discord-bot.service"), "utf8")).toContain(`WorkingDirectory=${root}/current`);
    expect(readFileSync(join(units, "mc-coord.service"), "utf8")).toContain(`${root}/current/kit/bin/mc-coord`);
    expect(readFileSync(join(units, "mc-needs-invariant.service"), "utf8")).toContain(`${root}/current/kit/bin/mc-needs-invariant`);
    expect(readFileSync(join(root, "current/systemd/daily-cleanup.steps"), "utf8")).toContain(`${root}/current/scripts/purge-archive.py`);

    // Rollback with no previous release fails exit 1.
    const rbFail = runInstall(repo, root, bin, units, ["--rollback"]);
    expect(rbFail.exitCode).toBe(1);

    // Commit v2 (also removing mc-jobwatch to verify dangling symlink pruning) and install.
    writeFileSync(join(repo, "kit/bin/mc"), "#!/bin/sh\necho mc-v2\n", { mode: 0o755 });
    rmSync(join(repo, "kit/bin/mc-jobwatch"));
    git(repo, "add", "-A");
    git(repo, "commit", "-qm", "v2");
    const sha2 = git(repo, "rev-parse", "HEAD");
    const r2 = runInstall(repo, root, bin, units, ["--ref", "HEAD"], { BOT_INSTALL_CI_GREEN: greenCi });
    expect(r2.exitCode).toBe(0);
    expect(Bun.spawnSync([join(bin, "mc")]).stdout.toString().trim()).toBe("mc-v2");
    expect(readlinkSync(join(root, "previous"))).toBe(`releases/${sha1.slice(0, 12)}`);
    // Dangling symlink pointing into $root/current/ was pruned.
    expect(existsSync(join(bin, "mc-jobwatch"))).toBe(false);
    // Verified node_modules was reflinked from prior installed release (not mutable checkout).
    expect(existsSync(join(root, "current/node_modules/verified-pkg/index.js"))).toBe(true);
    expect(existsSync(join(root, "current/node_modules/pkg"))).toBe(false);

    // Commit v3 and install -> sha1 release must be pruned (only current=sha3 + previous=sha2 remain).
    writeFileSync(join(repo, "kit/bin/mc"), "#!/bin/sh\necho mc-v3\n", { mode: 0o755 });
    git(repo, "add", "-A");
    git(repo, "commit", "-qm", "v3");
    const sha3 = git(repo, "rev-parse", "HEAD");
    const r3 = runInstall(repo, root, bin, units, ["--ref", "HEAD"], { BOT_INSTALL_CI_GREEN: greenCi });
    expect(r3.exitCode).toBe(0);
    const rels = readdirSync(join(root, "releases")).sort();
    expect(rels).toEqual([sha2.slice(0, 12), sha3.slice(0, 12)].sort());

    // Rollback restores v2 atomically.
    const rb = runInstall(repo, root, bin, units, ["--rollback"]);
    expect(rb.exitCode).toBe(0);
    expect(rb.stdout.toString().trim().split("\n").at(-1)).toBe(`bot-install: rolled back to ${sha2.slice(0, 12)}`);
    expect(Bun.spawnSync([join(bin, "mc")]).stdout.toString().trim()).toBe("mc-v2");
    expect(readlinkSync(join(root, "previous"))).toBe(`releases/${sha3.slice(0, 12)}`);

    // Rollback when current symlink is missing still restores previous cleanly.
    rmSync(join(root, "current"));
    const rbMissingCur = runInstall(repo, root, bin, units, ["--rollback"]);
    expect(rbMissingCur.exitCode).toBe(0);
    expect(readlinkSync(join(root, "current"))).toBe(`releases/${sha3.slice(0, 12)}`);
    expect(existsSync(join(root, "previous"))).toBe(false);
  });

  test("replaces truncated/mismatched release dir without ENOTEMPTY and repairs drifted bin links idempotently", () => {
    const repo = makeFakeRepo("trunc");
    const root = join(work, "trunc-root");
    const bin = join(work, "trunc-bin");
    const units = join(work, "trunc-units");
    const sha = git(repo, "rev-parse", "HEAD");

    // Pre-create a non-empty truncated dir at releases/<sha12> with wrong INSTALLED_FROM.
    const badRel = join(root, "releases", sha.slice(0, 12));
    mkdirSync(join(badRel, "junk"), { recursive: true });
    writeFileSync(join(badRel, "INSTALLED_FROM"), "0000000000000000000000000000000000000000\n");

    const r = runInstall(repo, root, bin, units, ["--ref", "HEAD", "--no-ci-check"]);
    expect(r.exitCode).toBe(0);
    expect(readFileSync(join(root, "current/INSTALLED_FROM"), "utf8").trim()).toBe(sha);
    expect(existsSync(join(root, "current/junk"))).toBe(false);

    // Drift bin symlink and re-install same SHA -> repairs link idempotently.
    rmSync(join(bin, "mc"));
    symlinkSync("/wrong/target", join(bin, "mc"));
    const r2 = runInstall(repo, root, bin, units, ["--ref", "HEAD", "--no-ci-check"]);
    expect(r2.exitCode).toBe(0);
    expect(readlinkSync(join(bin, "mc"))).toBe(join(root, "current/kit/bin/mc"));
  });

  test("fails closed (exit 2) when sibling ci-green.sh is missing instead of running checkout ci-green.sh", () => {
    const repo = makeFakeRepo("noci");
    const root = join(work, "noci-root");
    const bin = join(work, "noci-bin");
    const units = join(work, "noci-units");
    // Put a permissive ci-green.sh in the mutable checkout; isolated copy of bot-install has no sibling ci-green.sh.
    writeFileSync(join(repo, "scripts/ci-green.sh"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const isolated = mkdtempSync(join(work, "iso-"));
    mkdirSync(join(isolated, "scripts"));
    writeFileSync(join(isolated, "scripts/bot-install"), readFileSync(SCRIPT), { mode: 0o755 });

    const r = Bun.spawnSync(["bash", join(isolated, "scripts/bot-install"), "--ref", "HEAD"], {
      env: {
        ...shellEnv,
        BOT_INSTALL_REPO: repo,
        BOT_INSTALL_DIR: root,
        BOT_INSTALL_BIN_DIR: bin,
        BOT_INSTALL_UNIT_DIR: units,
        BOT_INSTALL_NO_SYSTEMCTL: "1",
        BOT_INSTALL_NO_BUN_INSTALL: "1",
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(r.exitCode).toBe(2);
    expect(r.stderr.toString()).toContain("CI gate script is missing or not executable");
    expect(existsSync(join(root, "current"))).toBe(false);
  });

  test("dangling current symlink preserves valid previous release instead of overwriting it", () => {
    const repo = makeFakeRepo("dangle");
    const root = join(work, "dangle-root");
    const bin = join(work, "dangle-bin");
    const units = join(work, "dangle-units");

    const sha1 = git(repo, "rev-parse", "HEAD");
    expect(runInstall(repo, root, bin, units, ["--ref", "HEAD", "--no-ci-check"]).exitCode).toBe(0);
    // Point previous to valid sha1 and break current to a dangling path.
    symlinkSync(`releases/${sha1.slice(0, 12)}`, join(root, "previous"));
    rmSync(join(root, "current"));
    symlinkSync("releases/nonexistent", join(root, "current"));

    writeFileSync(join(repo, "kit/bin/mc"), "#!/bin/sh\necho mc-v2\n", { mode: 0o755 });
    git(repo, "add", "-A");
    git(repo, "commit", "-qm", "v2");
    expect(runInstall(repo, root, bin, units, ["--ref", "HEAD", "--no-ci-check"]).exitCode).toBe(0);
    // Valid previous was preserved, not overwritten with releases/nonexistent.
    expect(readlinkSync(join(root, "previous"))).toBe(`releases/${sha1.slice(0, 12)}`);
    expect(existsSync(join(root, "releases", sha1.slice(0, 12)))).toBe(true);
  });

  test("enforces .install.lock serialization (exits 1 on lock timeout)", async () => {
    const repo = makeFakeRepo("lock");
    const root = join(work, "lock-root");
    const bin = join(work, "lock-bin");
    const units = join(work, "lock-units");
    mkdirSync(root, { recursive: true });
    const lockPath = join(root, ".install.lock");

    // Hold lock in background process and wait deterministically for stdout signal once locked.
    const holder = Bun.spawn(["flock", lockPath, "sh", "-c", "echo locked; exec sleep 10"], { stdout: "pipe", stderr: "ignore" });
    const reader = holder.stdout.getReader();
    await reader.read();
    reader.releaseLock();
    try {
      const r = runInstall(repo, root, bin, units, ["--ref", "HEAD", "--no-ci-check"], {
        BOT_INSTALL_LOCK: lockPath,
        BOT_INSTALL_LOCK_WAIT: "1",
      });
      expect(r.exitCode).toBe(1);
      expect(r.stderr.toString()).toContain("install lock");
    } finally {
      holder.kill();
      await holder.exited;
    }
  });

  test("kit/install.sh --force never reverts ~/.local/bin symlinks back to checkout when a CI-gated release is installed", () => {
    const repo = makeFakeRepo("kitguard");
    const root = join(work, "kitguard-root");
    const bin = join(work, "kitguard-bin");
    const units = join(work, "kitguard-units");
    expect(runInstall(repo, root, bin, units, ["--ref", "HEAD", "--no-ci-check"]).exitCode).toBe(0);

    const scratchHome = mkdtempSync(join(work, "kithome-"));
    const kitEnv = join(scratchHome, "kit.env");
    writeFileSync(kitEnv, `OMP_BOT_REPO="${repo}"\n`);
    const r = Bun.spawnSync(["bash", join(REPO, "kit/install.sh"), "--force", "--prefix", bin], {
      env: { ...shellEnv, HOME: scratchHome, OMP_KIT_ENV: kitEnv, BOT_INSTALL_DIR: root },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(r.exitCode).toBe(0);
    // Links MUST remain pointed at $root/current/... and NEVER revert to mutable $repo.
    expect(readlinkSync(join(bin, "mc"))).toBe(join(root, "current/kit/bin/mc"));
    expect(readlinkSync(join(bin, "mc-spawn"))).toBe(join(root, "current/scripts/mc-spawn"));
    expect(readlinkSync(join(bin, "mc-audit"))).toBe(join(root, "current/scripts/mc-audit"));
    // Card tmp-sweep-byte-quota: the hourly timer starts this path; a copy by hand stayed old for seven weeks.
    expect(readlinkSync(join(bin, "tmp-scratch-sweep"))).toBe(join(root, "current/scripts/tmp-scratch-sweep"));
    expect(readlinkSync(join(bin, "mc-autogrind"))).toBe(join(root, "current/scripts/mc-autogrind"));
    const renderedUnit = readFileSync(join(scratchHome, ".config/systemd/user/mc-coord.service"), "utf8");
    expect(renderedUnit).toContain(join(root, "current/kit/bin/mc-coord"));
    expect(renderedUnit).not.toContain(repo);
  });


  test("card dash-web-release-sync: syncs kit/dashboard/web/* on install and rollback, preserves tracker data, respects --no-web", () => {
    const repo = makeFakeRepo("websync");
    mkdirSync(join(repo, "kit/dashboard/web"), { recursive: true });
    writeFileSync(join(repo, "kit/dashboard/web/index.html"), "<html>v1</html>\n");
    writeFileSync(join(repo, "kit/dashboard/web/app.js"), "console.log('v1');\n");
    git(repo, "add", "kit/dashboard/web");
    git(repo, "commit", "-m", "web v1");

    const root = join(work, "websync-root");
    const bin = join(work, "websync-bin");
    const units = join(work, "websync-units");
    const web = join(work, "websync-web");
    mkdirSync(web, { recursive: true });
    writeFileSync(join(web, "items.json"), '{"updated":"keep","items":[]}\n');

    const r1 = runInstall(repo, root, bin, units, ["--ref", "HEAD", "--no-ci-check"], {
      BOT_INSTALL_WEB_DIR: web,
    });
    expect(r1.exitCode).toBe(0);
    expect(readFileSync(join(web, "index.html"), "utf8")).toBe("<html>v1</html>\n");
    expect(readFileSync(join(web, "app.js"), "utf8")).toBe("console.log('v1');\n");
    expect(readFileSync(join(web, "items.json"), "utf8")).toBe('{"updated":"keep","items":[]}\n');

    // Commit v2 web assets and install.
    writeFileSync(join(repo, "kit/dashboard/web/index.html"), "<html>v2</html>\n");
    writeFileSync(join(repo, "kit/dashboard/web/app.js"), "console.log('v2');\n");
    git(repo, "add", "kit/dashboard/web");
    git(repo, "commit", "-m", "web v2");

    // --no-web skips updating web assets.
    const rNoWeb = runInstall(repo, root, bin, units, ["--ref", "HEAD", "--no-ci-check", "--no-web"], {
      BOT_INSTALL_WEB_DIR: web,
    });
    expect(rNoWeb.exitCode).toBe(0);
    expect(readFileSync(join(web, "app.js"), "utf8")).toBe("console.log('v1');\n");

    // Install v2 with web sync enabled (new commit v3 so current advances).
    writeFileSync(join(repo, "kit/dashboard/web/app.js"), "console.log('v3');\n");
    git(repo, "add", "kit/dashboard/web");
    git(repo, "commit", "-m", "web v3");
    const r3 = runInstall(repo, root, bin, units, ["--ref", "HEAD", "--no-ci-check"], {
      BOT_INSTALL_WEB_DIR: web,
    });
    expect(r3.exitCode).toBe(0);
    expect(readFileSync(join(web, "index.html"), "utf8")).toBe("<html>v2</html>\n");
    expect(readFileSync(join(web, "app.js"), "utf8")).toBe("console.log('v3');\n");
    expect(readFileSync(join(web, "items.json"), "utf8")).toBe('{"updated":"keep","items":[]}\n');

    // Simulate hand-edited live drift (differs from previous release v3) -> backed up before overwrite.
    // r3 may already have backed up the --no-web leftover (v1 differs from release v2); its stamp has one-second
    // resolution, so count only the backups r4 adds (CI pipeline 1902 saw 2 when r3 and r4 ran in different seconds).
    const isBak = (f: string) => f.startsWith("app.js.bak-bot-install-");
    const before = new Map(readdirSync(web).filter(isBak).map((f) => [f, readFileSync(join(web, f), "utf8")]));
    writeFileSync(join(web, "app.js"), "console.log('hand-edit');\n");
    writeFileSync(join(repo, "kit/dashboard/web/app.js"), "console.log('v4');\n");
    git(repo, "add", "kit/dashboard/web");
    git(repo, "commit", "-m", "web v4");
    const r4 = runInstall(repo, root, bin, units, ["--ref", "HEAD", "--no-ci-check"], {
      BOT_INSTALL_WEB_DIR: web,
    });
    expect(r4.exitCode).toBe(0);
    expect(readFileSync(join(web, "app.js"), "utf8")).toBe("console.log('v4');\n");
    const backups = readdirSync(web).filter(isBak).filter((f) => before.get(f) !== readFileSync(join(web, f), "utf8"));
    expect(backups.length).toBe(1);
    expect(readFileSync(join(web, backups[0]!), "utf8")).toBe("console.log('hand-edit');\n");

    // Rollback restores previous release's web assets (v3).
    const rb = runInstall(repo, root, bin, units, ["--rollback"], {
      BOT_INSTALL_WEB_DIR: web,
    });
    expect(rb.exitCode).toBe(0);
    expect(readFileSync(join(web, "app.js"), "utf8")).toBe("console.log('v3');\n");
    expect(readFileSync(join(web, "items.json"), "utf8")).toBe('{"updated":"keep","items":[]}\n');
  });

  test("card dash-web-release-sync: kit/install.sh --check flags kit/dashboard/web/* drift in MC_DIR", () => {
    const scratchHome = mkdtempSync(join(work, "webcheck-"));
    const mcDir = join(scratchHome, "mc");
    const binDir = join(scratchHome, "bin");
    mkdirSync(mcDir, { recursive: true });
    mkdirSync(binDir, { recursive: true });

    // Copy kit/dashboard/web/index.html verbatim -> --check passes.
    writeFileSync(join(mcDir, "index.html"), readFileSync(join(REPO, "kit/dashboard/web/index.html")));
    const ok = Bun.spawnSync(["bash", join(REPO, "kit/install.sh"), "--check", "--prefix", binDir], {
      env: { ...shellEnv, HOME: scratchHome, MC_DIR: mcDir },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(ok.exitCode).toBe(0);

    // Mutate MC_DIR/index.html -> --check fails with DRIFT on stderr.
    writeFileSync(join(mcDir, "index.html"), "<html>drifted</html>\n");
    const bad = Bun.spawnSync(["bash", join(REPO, "kit/install.sh"), "--check", "--prefix", binDir], {
      env: { ...shellEnv, HOME: scratchHome, MC_DIR: mcDir },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(bad.exitCode).toBe(1);
    expect(bad.stderr.toString()).toContain("DRIFT");
    expect(bad.stderr.toString()).toContain("index.html");
  });

  test("card unit-firstmate-tests-fix: kit/install.sh --force never overwrites MC_DIR dashboard assets from a mutable checkout when a CI-gated release is installed", () => {
    const repo = makeFakeRepo("kitwebguard");
    mkdirSync(join(repo, "kit/dashboard/web"), { recursive: true });
    mkdirSync(join(repo, "kit/dashboard/docs"), { recursive: true });
    mkdirSync(join(repo, "kit/reports"), { recursive: true });
    writeFileSync(join(repo, "kit/install.sh"), readFileSync(join(REPO, "kit/install.sh")), { mode: 0o755 });
    writeFileSync(join(repo, "kit/dashboard/web/index.html"), "<html>v1</html>\n");
    writeFileSync(join(repo, "kit/dashboard/web/app.js"), "console.log('v1');\n");
    writeFileSync(join(repo, "kit/dashboard/docs/flow.md"), "# v1\n");
    writeFileSync(join(repo, "kit/reports/report.css"), "body { color: #fff; }\n");
    git(repo, "add", "kit");
    git(repo, "commit", "-qm", "kit web v1");

    const root = join(work, "kitwebguard-root");
    const bin = join(work, "kitwebguard-bin");
    const units = join(work, "kitwebguard-units");
    const scratchHome = mkdtempSync(join(work, "kitwebhome-"));
    const reportsWeb = join(scratchHome, "reports-web");
    const web = join(reportsWeb, "chief");
    mkdirSync(web, { recursive: true });

    expect(
      runInstall(repo, root, bin, units, ["--ref", "HEAD", "--no-ci-check"], {
        BOT_INSTALL_WEB_DIR: web,
      }).exitCode,
    ).toBe(0);

    // Mutate the checkout/worktree with unreleased v2 web/docs/css files.
    writeFileSync(join(repo, "kit/dashboard/web/index.html"), "<html>v2-checkout</html>\n");
    writeFileSync(join(repo, "kit/dashboard/web/app.js"), "console.log('v2-checkout');\n");
    writeFileSync(join(repo, "kit/dashboard/docs/flow.md"), "# v2-checkout\n");
    writeFileSync(join(repo, "kit/reports/report.css"), "body { color: red; }\n");

    const kitEnv = join(scratchHome, "kit.env");
    writeFileSync(kitEnv, `OMP_BOT_REPO="${repo}"\nREPORTS_WEB_DIR="${reportsWeb}"\nMC_DIR="${web}"\n`);
    const r = Bun.spawnSync(["bash", join(repo, "kit/install.sh"), "--force", "--prefix", bin], {
      env: { ...shellEnv, HOME: scratchHome, OMP_KIT_ENV: kitEnv, BOT_INSTALL_DIR: root },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(r.exitCode).toBe(0);
    expect(readFileSync(join(web, "index.html"), "utf8")).toBe("<html>v1</html>\n");
    expect(readFileSync(join(web, "app.js"), "utf8")).toBe("console.log('v1');\n");
    expect(readFileSync(join(web, "flow.md"), "utf8")).toBe("# v1\n");
    expect(readlinkSync(join(reportsWeb, "assets/report.css"))).toBe(join(root, "current/kit/reports/report.css"));

    // Live release --check stays clean (zero drift).
    const chk = Bun.spawnSync(["bash", join(root, "current/kit/install.sh"), "--check", "--prefix", bin], {
      env: { ...shellEnv, HOME: scratchHome, OMP_KIT_ENV: kitEnv, BOT_INSTALL_DIR: root },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(chk.exitCode).toBe(0);

    // Hand-drifted MC_DIR/app.js is repaired back to the CI-gated live release (v1), never checkout v2.
    writeFileSync(join(web, "app.js"), "console.log('hand-edit');\n");
    const repair = Bun.spawnSync(["bash", join(repo, "kit/install.sh"), "--force", "--prefix", bin], {
      env: { ...shellEnv, HOME: scratchHome, OMP_KIT_ENV: kitEnv, BOT_INSTALL_DIR: root },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(repair.exitCode).toBe(0);
    expect(readFileSync(join(web, "app.js"), "utf8")).toBe("console.log('v1');\n");
  });

  test("card triage-approvals-close-when-over: these tests never touch the live web folder that the shell exports", () => {
    const live = join(work, "live-web");
    const css = join(live, "assets/report.css");
    mkdirSync(join(live, "assets"), { recursive: true });
    mkdirSync(join(live, "chief"));
    writeFileSync(css, "live\n");
    const r = Bun.spawnSync([process.execPath, "test", "--timeout", "20000", import.meta.path, "-t", "never overwrites MC_DIR dashboard assets"], {
      env: { ...process.env, REPORTS_WEB_DIR: live, MC_DIR: join(live, "chief") },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(r.stderr.toString()).toContain("1 pass");
    expect(r.exitCode).toBe(0);
    expect([lstatSync(css).isSymbolicLink(), readFileSync(css, "utf8"), readdirSync(join(live, "chief"))]).toEqual([false, "live\n", []]);
  }, 30_000);

  test("card unit-firstmate-tests-fix: kit/install.sh --check from an immutable release serializes on .install.lock and re-resolves current after concurrent bot-install", async () => {
    const repo = makeFakeRepo("kitdriftlock");
    mkdirSync(join(repo, "kit/dashboard/web"), { recursive: true });
    writeFileSync(join(repo, "kit/install.sh"), readFileSync(join(REPO, "kit/install.sh")), { mode: 0o755 });
    writeFileSync(join(repo, "kit/dashboard/web/index.html"), "<html>v1</html>\n");
    writeFileSync(join(repo, "kit/dashboard/web/app.js"), "console.log('v1');\n");
    git(repo, "add", "kit");
    git(repo, "commit", "-qm", "drift v1");
    const sha1 = git(repo, "rev-parse", "HEAD");

    const root = join(work, "kitdriftlock-root");
    const bin = join(work, "kitdriftlock-bin");
    const units = join(work, "kitdriftlock-units");
    const scratchHome = mkdtempSync(join(work, "kitdrifthome-"));
    const web = join(scratchHome, "mc");
    mkdirSync(web, { recursive: true });

    expect(
      runInstall(repo, root, bin, units, ["--ref", "HEAD", "--no-ci-check"], {
        BOT_INSTALL_WEB_DIR: web,
      }).exitCode,
    ).toBe(0);
    const oldCheck = join(root, "releases", sha1.slice(0, 12), "kit/install.sh");

    // Upgrade to v2 while a test process still holds the path to v1's kit/install.sh.
    writeFileSync(join(repo, "kit/bin/mc"), "#!/bin/sh\necho mc-v2\n", { mode: 0o755 });
    writeFileSync(join(repo, "kit/dashboard/web/index.html"), "<html>v2</html>\n");
    writeFileSync(join(repo, "kit/dashboard/web/app.js"), "console.log('v2');\n");
    git(repo, "add", "kit");
    git(repo, "commit", "-qm", "drift v2");
    const sha2 = git(repo, "rev-parse", "HEAD");

    expect(
      runInstall(repo, root, bin, units, ["--ref", "HEAD", "--no-ci-check"], {
        BOT_INSTALL_WEB_DIR: web,
      }).exitCode,
    ).toBe(0);

    // Invoking the superseded v1 release's --check (without BOT_INSTALL_DIR set) re-resolves current (v2) and passes.
    const cleanEnv: Record<string, string | undefined> = { ...shellEnv, HOME: scratchHome, MC_DIR: web };
    delete cleanEnv.BOT_INSTALL_DIR;
    delete cleanEnv.BOT_INSTALL_LOCK;
    const upgraded = Bun.spawnSync(["bash", oldCheck, "--check", "--prefix", bin], {
      env: cleanEnv,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(upgraded.exitCode).toBe(0);
    expect(upgraded.stdout.toString()).toContain(`releases/${sha2.slice(0, 12)}/kit`);

    // Genuine drift in MC_DIR is still flagged.
    writeFileSync(join(web, "app.js"), "console.log('real-drift');\n");
    const drifted = Bun.spawnSync(["bash", oldCheck, "--check", "--prefix", bin], {
      env: cleanEnv,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(drifted.exitCode).toBe(1);
    expect(drifted.stderr.toString()).toContain("DRIFT");
    expect(drifted.stderr.toString()).toContain("app.js");

    // Mid-install serialization: while exclusive .install.lock is held and MC_DIR is transiently inconsistent,
    // --check blocks on shared flock until the lock holder finishes syncing and releases the lock.
    const lockPath = join(root, ".install.lock");
    const holder = Bun.spawn(["flock", lockPath, "sh", "-c", "echo locked; read _"], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "ignore",
    });
    const reader = holder.stdout.getReader();
    await reader.read();
    reader.releaseLock();
    let checker: ReturnType<typeof Bun.spawn> | undefined;
    try {
      writeFileSync(join(web, "app.js"), "console.log('mid-deploy');\n");
      checker = Bun.spawn(["bash", oldCheck, "--check", "--prefix", bin], {
        env: { ...cleanEnv, BOT_INSTALL_LOCK_WAIT: "5" },
        stdout: "pipe",
        stderr: "pipe",
      });
      await Bun.sleep(150);
      expect(checker.exitCode).toBeNull();
      writeFileSync(join(web, "app.js"), "console.log('v2');\n");
      holder.stdin.end();
      await holder.exited;
      const rc = await checker.exited;
      expect(rc).toBe(0);
    } finally {
      try { holder.stdin.end(); } catch {}
      holder.kill();
      await holder.exited;
      if (checker && checker.exitCode === null) {
        checker.kill();
        await checker.exited;
      }
    }

    // Lock timeout fails closed (exit 1).
    const blocker = Bun.spawn(["flock", lockPath, "sh", "-c", "echo locked; read _"], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "ignore",
    });
    const breader = blocker.stdout.getReader();
    await breader.read();
    breader.releaseLock();
    try {
      const timedOut = Bun.spawnSync(["bash", oldCheck, "--check", "--prefix", bin], {
        env: { ...cleanEnv, BOT_INSTALL_LOCK_WAIT: "1" },
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(timedOut.exitCode).toBe(1);
      expect(timedOut.stderr.toString()).toContain("install lock");
    } finally {
      try { blocker.stdin.end(); } catch {}
      blocker.kill();
      await blocker.exited;
    }
  });

  test("card build-running-fm-gates-fallback: bot-install maintains MC_DIR build-running.py and build-index.py symlinks on install, repair, rollback, and respects --no-web", () => {
    const repo = makeFakeRepo("dashscripts");
    mkdirSync(join(repo, "kit/dashboard/web"), { recursive: true });
    writeFileSync(join(repo, "kit/dashboard/web/index.html"), "<html>v1</html>\n");
    writeFileSync(join(repo, "kit/dashboard/build-running.py"), "#!/usr/bin/python3\n# v1\n", { mode: 0o755 });
    writeFileSync(join(repo, "kit/dashboard/build-index.py"), "#!/usr/bin/python3\n# v1\n", { mode: 0o755 });
    git(repo, "add", "kit/dashboard");
    git(repo, "commit", "-qm", "dash scripts v1");

    const root = join(work, "dashscripts-root");
    const bin = join(work, "dashscripts-bin");
    const units = join(work, "dashscripts-units");
    const web = join(work, "dashscripts-web");
    mkdirSync(web, { recursive: true });

    // Seed pre-existing plain copies (one hand-edited, one identical to v1).
    writeFileSync(join(web, "build-running.py"), "#!/usr/bin/python3\n# hand-edited-plain-copy\n");
    writeFileSync(join(web, "build-index.py"), "#!/usr/bin/python3\n# v1\n");

    const r1 = runInstall(repo, root, bin, units, ["--ref", "HEAD", "--no-ci-check"], {
      BOT_INSTALL_WEB_DIR: web,
    });
    expect(r1.exitCode).toBe(0);

    // Both runner scripts become atomic symlinks to $root/current/kit/dashboard/*.
    expect(lstatSync(join(web, "build-running.py")).isSymbolicLink()).toBe(true);
    expect(readlinkSync(join(web, "build-running.py"))).toBe(join(root, "current/kit/dashboard/build-running.py"));
    expect(lstatSync(join(web, "build-index.py")).isSymbolicLink()).toBe(true);
    expect(readlinkSync(join(web, "build-index.py"))).toBe(join(root, "current/kit/dashboard/build-index.py"));
    expect(readFileSync(join(web, "build-running.py"), "utf8")).toContain("# v1");

    // Hand-edited plain copy was backed up; byte-identical copy created no backup clutter.
    const brBaks = readdirSync(web).filter((f) => f.startsWith("build-running.py.bak-bot-install-"));
    const biBaks = readdirSync(web).filter((f) => f.startsWith("build-index.py.bak-bot-install-"));
    expect(brBaks.length).toBe(1);
    expect(readFileSync(join(web, brBaks[0]!), "utf8")).toContain("# hand-edited-plain-copy");
    expect(biBaks.length).toBe(0);

    // Commit v2 and verify --no-web leaves drifted symlink untouched, then full install repairs it.
    writeFileSync(join(repo, "kit/dashboard/build-running.py"), "#!/usr/bin/python3\n# v2\n", { mode: 0o755 });
    writeFileSync(join(repo, "kit/dashboard/build-index.py"), "#!/usr/bin/python3\n# v2\n", { mode: 0o755 });
    git(repo, "add", "kit/dashboard");
    git(repo, "commit", "-qm", "dash scripts v2");

    // Replace build-running.py with a stale checkout symlink and verify --no-web skips it.
    rmSync(join(web, "build-running.py"));
    symlinkSync(join(repo, "kit/dashboard/build-running.py"), join(web, "build-running.py"));
    const rNoWeb = runInstall(repo, root, bin, units, ["--ref", "HEAD", "--no-ci-check", "--no-web"], {
      BOT_INSTALL_WEB_DIR: web,
    });
    expect(rNoWeb.exitCode).toBe(0);
    expect(readlinkSync(join(web, "build-running.py"))).toBe(join(repo, "kit/dashboard/build-running.py"));

    // Full install repairs stale checkout symlink back to $root/current/kit/dashboard/build-running.py.
    const r2 = runInstall(repo, root, bin, units, ["--ref", "HEAD", "--no-ci-check"], {
      BOT_INSTALL_WEB_DIR: web,
    });
    expect(r2.exitCode).toBe(0);
    expect(readlinkSync(join(web, "build-running.py"))).toBe(join(root, "current/kit/dashboard/build-running.py"));
    expect(readFileSync(join(web, "build-running.py"), "utf8")).toContain("# v2");

    // Break symlink with a plain file matching v2, then --rollback restores symlink to v1 without extra backup.
    rmSync(join(web, "build-index.py"));
    writeFileSync(join(web, "build-index.py"), "#!/usr/bin/python3\n# v2\n");
    const rb = runInstall(repo, root, bin, units, ["--rollback"], {
      BOT_INSTALL_WEB_DIR: web,
    });
    expect(rb.exitCode).toBe(0);
    expect(lstatSync(join(web, "build-index.py")).isSymbolicLink()).toBe(true);
    expect(readlinkSync(join(web, "build-index.py"))).toBe(join(root, "current/kit/dashboard/build-index.py"));
    expect(readFileSync(join(web, "build-index.py"), "utf8")).toContain("# v1");
    expect(readdirSync(web).filter((f) => f.startsWith("build-index.py.bak-bot-install-")).length).toBe(0);
  });

  test("card build-running-fm-gates-fallback: kit/install.sh installs and --check drift-checks MC_DIR dashboard runner symlinks", () => {
    const repo = makeFakeRepo("dashcheck");
    mkdirSync(join(repo, "kit/dashboard/web"), { recursive: true });
    writeFileSync(join(repo, "kit/install.sh"), readFileSync(join(REPO, "kit/install.sh")), { mode: 0o755 });
    writeFileSync(join(repo, "kit/dashboard/web/index.html"), "<html>v1</html>\n");
    writeFileSync(join(repo, "kit/dashboard/build-running.py"), "#!/usr/bin/python3\n# v1\n", { mode: 0o755 });
    writeFileSync(join(repo, "kit/dashboard/build-index.py"), "#!/usr/bin/python3\n# v1\n", { mode: 0o755 });
    git(repo, "add", "kit");
    git(repo, "commit", "-qm", "dash check v1");

    const root = join(work, "dashcheck-root");
    const bin = join(work, "dashcheck-bin");
    const units = join(work, "dashcheck-units");
    const scratchHome = mkdtempSync(join(work, "dashcheck-home-"));
    const web = join(scratchHome, "mc");
    mkdirSync(web, { recursive: true });

    expect(
      runInstall(repo, root, bin, units, ["--ref", "HEAD", "--no-ci-check"], {
        BOT_INSTALL_WEB_DIR: web,
      }).exitCode,
    ).toBe(0);

    const kitEnv = join(scratchHome, "kit.env");
    writeFileSync(kitEnv, `OMP_BOT_REPO="${repo}"\nMC_DIR="${web}"\n`);
    const baseEnv = { ...shellEnv, HOME: scratchHome, OMP_KIT_ENV: kitEnv, BOT_INSTALL_DIR: root };

    // 1. Live release --check passes when symlinks point into current release.
    const liveCheck = join(root, "current/kit/install.sh");
    const okLive = Bun.spawnSync(["bash", liveCheck, "--check", "--prefix", bin], {
      env: baseEnv,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(okLive.exitCode).toBe(0);

    // 2. Checkout --check also passes when checkout matches the installed live release.
    const okCheckout = Bun.spawnSync(["bash", join(repo, "kit/install.sh"), "--check", "--prefix", bin], {
      env: baseEnv,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(okCheckout.exitCode).toBe(0);

    // 3. Replacing build-running.py with a byte-identical PLAIN FILE must still fail --check with DRIFT.
    rmSync(join(web, "build-running.py"));
    writeFileSync(join(web, "build-running.py"), "#!/usr/bin/python3\n# v1\n", { mode: 0o755 });
    const plainDrift = Bun.spawnSync(["bash", liveCheck, "--check", "--prefix", bin], {
      env: baseEnv,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(plainDrift.exitCode).toBe(1);
    expect(plainDrift.stderr.toString()).toContain("DRIFT");
    expect(plainDrift.stderr.toString()).toContain("build-running.py");
    expect(plainDrift.stderr.toString()).toContain("plain file");

    // 4. Dangling symlink on build-index.py fails --check with DRIFT.
    rmSync(join(web, "build-index.py"));
    symlinkSync(join(work, "does-not-exist-build-index.py"), join(web, "build-index.py"));
    const danglingDrift = Bun.spawnSync(["bash", liveCheck, "--check", "--prefix", bin], {
      env: baseEnv,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(danglingDrift.exitCode).toBe(1);
    expect(danglingDrift.stderr.toString()).toContain("dangling");
    expect(danglingDrift.stderr.toString()).toContain("build-index.py");

    // 5. Symlink pointing to mutable checkout (even with identical bytes) fails BOTH live-release and checkout --check.
    rmSync(join(web, "build-running.py"));
    symlinkSync(join(repo, "kit/dashboard/build-running.py"), join(web, "build-running.py"));
    rmSync(join(web, "build-index.py"));
    symlinkSync(join(root, "current/kit/dashboard/build-index.py"), join(web, "build-index.py"));
    const checkoutLinkDrift = Bun.spawnSync(["bash", liveCheck, "--check", "--prefix", bin], {
      env: baseEnv,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(checkoutLinkDrift.exitCode).toBe(1);
    expect(checkoutLinkDrift.stderr.toString()).toContain("DRIFT");
    expect(checkoutLinkDrift.stderr.toString()).toContain("build-running.py");

    const checkoutCheckCatchesCheckoutLink = Bun.spawnSync(["bash", join(repo, "kit/install.sh"), "--check", "--prefix", bin], {
      env: baseEnv,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(checkoutCheckCatchesCheckoutLink.exitCode).toBe(1);
    expect(checkoutCheckCatchesCheckoutLink.stderr.toString()).toContain("live release");

    // 6. Pinning directly to releases/<sha>/... (bypassing current) is flagged as DRIFT and repaired by live kit/install.sh --force.
    const sha1 = git(repo, "rev-parse", "HEAD").slice(0, 12);
    rmSync(join(web, "build-running.py"));
    symlinkSync(join(root, "releases", sha1, "kit/dashboard/build-running.py"), join(web, "build-running.py"));
    const pinnedDrift = Bun.spawnSync(["bash", liveCheck, "--check", "--prefix", bin], {
      env: baseEnv,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(pinnedDrift.exitCode).toBe(1);
    expect(pinnedDrift.stderr.toString()).toContain("pinned to");

    // Running live release's own kit/install.sh --force routes through current (never pins releases/<sha>).
    const liveForce = Bun.spawnSync(["bash", liveCheck, "--force", "--prefix", bin], {
      env: baseEnv,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(liveForce.exitCode).toBe(0);
    expect(readlinkSync(join(web, "build-running.py"))).toBe(join(root, "current/kit/dashboard/build-running.py"));

    // 7. kit/install.sh --force from checkout repairs MC_DIR symlinks to the CI-gated live release (never checkout),
    //    and checkout --check reports a clear deploy hint when checkout has unreleased edits.
    rmSync(join(web, "build-running.py"));
    writeFileSync(join(web, "build-running.py"), "#!/usr/bin/python3\n# drifted-plain\n");
    writeFileSync(join(repo, "kit/dashboard/build-running.py"), "#!/usr/bin/python3\n# v2-checkout\n", { mode: 0o755 });
    const repair = Bun.spawnSync(["bash", join(repo, "kit/install.sh"), "--force", "--prefix", bin], {
      env: baseEnv,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(repair.exitCode).toBe(0);
    expect(lstatSync(join(web, "build-running.py")).isSymbolicLink()).toBe(true);
    expect(readlinkSync(join(web, "build-running.py"))).toBe(join(root, "current/kit/dashboard/build-running.py"));
    expect(readFileSync(join(web, "build-running.py"), "utf8")).toContain("# v1");

    const okAfterRepair = Bun.spawnSync(["bash", liveCheck, "--check", "--prefix", bin], {
      env: baseEnv,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(okAfterRepair.exitCode).toBe(0);

    const checkoutContentDrift = Bun.spawnSync(["bash", join(repo, "kit/install.sh"), "--check", "--prefix", bin], {
      env: baseEnv,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(checkoutContentDrift.exitCode).toBe(1);
    expect(checkoutContentDrift.stderr.toString()).toContain("commit and deploy via bot-install");

    // 8. --help prints the full header including --check and scratch HOME note.
    const help = Bun.spawnSync(["bash", join(repo, "kit/install.sh"), "--help"], { stdout: "pipe", stderr: "pipe" });
    expect(help.exitCode).toBe(0);
    expect(help.stdout.toString()).toContain("[--check]");
    expect(help.stdout.toString()).toContain("scratch HOME");
  });

  test("card build-running-fm-gates-fallback: bot-install rollback prunes dangling runner symlinks when target release lacks them", () => {
    const repo = makeFakeRepo("dashprune");
    const root = join(work, "dashprune-root");
    const bin = join(work, "dashprune-bin");
    const units = join(work, "dashprune-units");
    const web = join(work, "dashprune-web");
    mkdirSync(web, { recursive: true });

    // v1 has no kit/dashboard runner scripts.
    expect(
      runInstall(repo, root, bin, units, ["--ref", "HEAD", "--no-ci-check"], {
        BOT_INSTALL_WEB_DIR: web,
      }).exitCode,
    ).toBe(0);

    // v2 adds kit/dashboard/build-running.py and build-index.py.
    mkdirSync(join(repo, "kit/dashboard"), { recursive: true });
    writeFileSync(join(repo, "kit/dashboard/build-running.py"), "#!/usr/bin/python3\n# v2\n", { mode: 0o755 });
    writeFileSync(join(repo, "kit/dashboard/build-index.py"), "#!/usr/bin/python3\n# v2\n", { mode: 0o755 });
    git(repo, "add", "kit/dashboard");
    git(repo, "commit", "-qm", "add dash scripts");
    expect(
      runInstall(repo, root, bin, units, ["--ref", "HEAD", "--no-ci-check"], {
        BOT_INSTALL_WEB_DIR: web,
      }).exitCode,
    ).toBe(0);
    expect(lstatSync(join(web, "build-running.py")).isSymbolicLink()).toBe(true);
    expect(lstatSync(join(web, "build-index.py")).isSymbolicLink()).toBe(true);

    // Rollback to v1 prunes the now-dangling $root/current/kit/dashboard/* symlinks from MC_DIR.
    expect(
      runInstall(repo, root, bin, units, ["--rollback"], {
        BOT_INSTALL_WEB_DIR: web,
      }).exitCode,
    ).toBe(0);
    expect(existsSync(join(web, "build-running.py"))).toBe(false);
    expect(readdirSync(web)).not.toContain("build-running.py");
    expect(readdirSync(web)).not.toContain("build-index.py");
  });
  test("card autogrind-claude-lane-still-routes-omp-public-1128: syncs harness-tick bot bundle on install, same-SHA repair, rollback, pruning, and respects --no-tick", () => {
    const repo = makeFakeRepo("tick-sync");
    const greenCi = makeCiStub("ci-green-tick.sh", 0, "CI GREEN");
    const root = join(work, "tick-sync-root");
    const bin = join(work, "tick-sync-bin");
    const units = join(work, "tick-sync-units");
    const tickDir = join(work, "tick-sync-harness");

    // Seed an existing harness-tick release with harness SHA hSha and stale bot SHA oldBotSha.
    const hSha = "f39219b68f6d3dcf28b87ef971f2acecf9070216";
    const oldBotSha = "4a30273d4f37d02941e3dee14543c03bff0ec5da";
    const oldTickName = `${hSha.slice(0, 12)}-${oldBotSha.slice(0, 12)}`;
    const oldTickRel = join(tickDir, "releases", oldTickName);
    mkdirSync(join(oldTickRel, "harness/bin"), { recursive: true });
    mkdirSync(join(oldTickRel, "bot/scripts"), { recursive: true });
    writeFileSync(join(oldTickRel, "harness/INSTALLED_FROM"), `${hSha}\n`);
    writeFileSync(join(oldTickRel, "harness/bin/tick-runner"), "#!/bin/sh\necho harness-v1\n");
    writeFileSync(join(oldTickRel, "bot/INSTALLED_FROM"), `${oldBotSha}\n`);
    writeFileSync(join(oldTickRel, "bot/scripts/mc-spawn"), "#!/bin/sh\necho stale-bot\n");
    symlinkSync(`releases/${oldTickName}`, join(tickDir, "current"));

    // 1. Install v1: harness-tick current moves to <h12>-<sha1_12>, keeping harness/ intact and previous -> old.
    writeFileSync(join(repo, "scripts/mc-old-names.txt"), "scripts/fm-spawn scripts/mc-spawn\n"); // old-name-ok: row
    git(repo, "add", "-A");
    git(repo, "commit", "-qm", "second names");
    const sha1 = git(repo, "rev-parse", "HEAD");
    const r1 = runInstall(repo, root, bin, units, ["--ref", "HEAD"], {
      BOT_INSTALL_CI_GREEN: greenCi,
      BOT_INSTALL_TICK_DIR: tickDir,
    });
    expect(r1.exitCode).toBe(0);
    const out1 = r1.stdout.toString().trim().split("\n");
    expect(out1.at(-1)).toBe(`bot-install: installed ${sha1.slice(0, 12)} into ${root}/current`);
    expect(out1.join("\n")).toContain(`bot-install: synced harness-tick to ${hSha.slice(0, 12)}-${sha1.slice(0, 12)}`);
    expect(readlinkSync(join(tickDir, "current"))).toBe(`releases/${hSha.slice(0, 12)}-${sha1.slice(0, 12)}`);
    expect(readlinkSync(join(tickDir, "previous"))).toBe(`releases/${oldTickName}`);
    expect(readFileSync(join(tickDir, "current/harness/INSTALLED_FROM"), "utf8").trim()).toBe(hSha);
    expect(readFileSync(join(tickDir, "current/harness/bin/tick-runner"), "utf8")).toContain("harness-v1");
    expect(readFileSync(join(tickDir, "current/bot/INSTALLED_FROM"), "utf8").trim()).toBe(sha1);
    expect(lstatSync(join(tickDir, "current/bot")).isDirectory()).toBe(true);
    expect(readFileSync(join(tickDir, "current/bot/scripts/mc-spawn"), "utf8")).toContain("v1");

    // 2. Commit v2 with --no-tick: bot updates to sha2, harness-tick stays at sha1.
    writeFileSync(join(repo, "scripts/mc-spawn"), "#!/bin/sh\necho v2\n");
    git(repo, "add", "scripts/mc-spawn");
    git(repo, "commit", "-qm", "v2");
    const sha2 = git(repo, "rev-parse", "HEAD");
    const r2NoTick = runInstall(repo, root, bin, units, ["--ref", "HEAD", "--no-tick"], {
      BOT_INSTALL_CI_GREEN: greenCi,
      BOT_INSTALL_TICK_DIR: tickDir,
    });
    expect(r2NoTick.exitCode).toBe(0);
    expect(readFileSync(join(tickDir, "current/bot/INSTALLED_FROM"), "utf8").trim()).toBe(sha1);

    // 3. Same-SHA re-install of sha2 (without --no-tick): repairs stale harness-tick to sha2 and prunes oldTickName.
    const r2Repair = runInstall(repo, root, bin, units, ["--ref", "HEAD"], {
      BOT_INSTALL_CI_GREEN: greenCi,
      BOT_INSTALL_TICK_DIR: tickDir,
    });
    expect(r2Repair.exitCode).toBe(0);
    expect(readlinkSync(join(tickDir, "current"))).toBe(`releases/${hSha.slice(0, 12)}-${sha2.slice(0, 12)}`);
    expect(readlinkSync(join(tickDir, "previous"))).toBe(`releases/${hSha.slice(0, 12)}-${sha1.slice(0, 12)}`);
    expect(readFileSync(join(tickDir, "current/bot/scripts/mc-spawn"), "utf8")).toContain("v2");
    expect(existsSync(oldTickRel)).toBe(false);

    // 4. Rollback to sha1: harness-tick rolls back to sha1 too (reusing existing release dir).
    // tick-install builds bot/ from a plain git archive: the reused release has no link yet (card chief-internal-rename).
    rmSync(join(tickDir, "previous/bot/scripts/fm-spawn")); // old-name-ok: link
    const rb = runInstall(repo, root, bin, units, ["--rollback"], {
      BOT_INSTALL_TICK_DIR: tickDir,
    });
    expect(rb.exitCode).toBe(0);
    expect(rb.stdout.toString().trim().split("\n").at(-1)).toBe(`bot-install: rolled back to ${sha1.slice(0, 12)}`);
    expect(readlinkSync(join(tickDir, "current"))).toBe(`releases/${hSha.slice(0, 12)}-${sha1.slice(0, 12)}`);
    expect(readFileSync(join(tickDir, "current/bot/scripts/mc-spawn"), "utf8")).toContain("spawn-v1");
    expect(readFileSync(join(tickDir, "current/bot/scripts/fm-spawn"), "utf8")).toContain("spawn-v1"); // old-name-ok: link

    // 5. Failure in sync_tick aborts cleanly and rolls back bot-live without flipping harness-tick.
    writeFileSync(join(repo, "scripts/mc-spawn"), "#!/bin/sh\necho v3\n");
    git(repo, "add", "scripts/mc-spawn");
    git(repo, "commit", "-qm", "v3");
    const sha3 = git(repo, "rev-parse", "HEAD");
    // Deterministic even under uid 0: pre-point the target release name at the active release (collision guard).
    const collidePath = join(tickDir, "releases", `${hSha.slice(0, 12)}-${sha3.slice(0, 12)}`);
    symlinkSync(join(tickDir, "releases", `${hSha.slice(0, 12)}-${sha1.slice(0, 12)}`), collidePath);
    try {
      const rCollide = runInstall(repo, root, bin, units, ["--ref", "HEAD"], {
        BOT_INSTALL_CI_GREEN: greenCi,
        BOT_INSTALL_TICK_DIR: tickDir,
      });
      expect(rCollide.exitCode).toBe(1);
      expect(rCollide.stderr.toString()).toContain("restored previous release");
      expect(readlinkSync(join(root, "current"))).toBe(`releases/${sha1.slice(0, 12)}`);
      expect(readlinkSync(join(tickDir, "current"))).toBe(`releases/${hSha.slice(0, 12)}-${sha1.slice(0, 12)}`);
    } finally {
      rmSync(collidePath, { force: true });
    }
    if (typeof process.getuid === "function" && process.getuid() !== 0) {
      chmodSync(join(tickDir, "releases"), 0o555);
      try {
        const rRo = runInstall(repo, root, bin, units, ["--ref", "HEAD"], {
          BOT_INSTALL_CI_GREEN: greenCi,
          BOT_INSTALL_TICK_DIR: tickDir,
        });
        expect(rRo.exitCode).toBe(1);
        expect(rRo.stderr.toString()).toContain("restored previous release");
        expect(readlinkSync(join(root, "current"))).toBe(`releases/${sha1.slice(0, 12)}`);
        expect(readlinkSync(join(tickDir, "current"))).toBe(`releases/${hSha.slice(0, 12)}-${sha1.slice(0, 12)}`);
      } finally {
        chmodSync(join(tickDir, "releases"), 0o755);
      }
    }
  });

  test("card unit-firstmate-tests-fix: bot-install defers pruning a release held by a shared flock lease and prunes it once released", async () => {
    const repo = makeFakeRepo("lease-prune");
    const root = join(work, "lease-root");
    const bin = join(work, "lease-bin");
    const units = join(work, "lease-units");
    const greenCi = makeCiStub("ci-green-lease", 0, "green");

    const sha1 = git(repo, "rev-parse", "HEAD");
    expect(runInstall(repo, root, bin, units, ["--ref", "HEAD"], { BOT_INSTALL_CI_GREEN: greenCi }).exitCode).toBe(0);

    writeFileSync(join(repo, "kit/bin/mc"), "#!/bin/sh\necho mc-v2\n", { mode: 0o755 });
    git(repo, "add", "-A");
    git(repo, "commit", "-qm", "v2");
    const sha2 = git(repo, "rev-parse", "HEAD");
    expect(runInstall(repo, root, bin, units, ["--ref", "HEAD"], { BOT_INSTALL_CI_GREEN: greenCi }).exitCode).toBe(0);

    const rel1 = join(root, "releases", sha1.slice(0, 12));
    const holder = Bun.spawn(["bash", "-c", 'exec 8<"$1"; flock -s 8; echo leased; exec sleep 15', "_", rel1], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
    });
    const reader = holder.stdout.getReader();
    try {
      const { value } = await reader.read();
      expect(new TextDecoder().decode(value)).toContain("leased");

      writeFileSync(join(repo, "kit/bin/mc"), "#!/bin/sh\necho mc-v3\n", { mode: 0o755 });
      git(repo, "add", "-A");
      git(repo, "commit", "-qm", "v3");
      const sha3 = git(repo, "rev-parse", "HEAD");
      const r3 = runInstall(repo, root, bin, units, ["--ref", "HEAD"], { BOT_INSTALL_CI_GREEN: greenCi });
      expect(r3.exitCode).toBe(0);
      expect(r3.stderr.toString()).toContain(`deferring prune of release ${sha1.slice(0, 12)}`);
      expect(existsSync(rel1)).toBe(true);
      expect(readdirSync(join(root, "releases")).sort()).toEqual(
        [sha1.slice(0, 12), sha2.slice(0, 12), sha3.slice(0, 12)].sort(),
      );

      holder.kill();
      await holder.exited;

      writeFileSync(join(repo, "kit/bin/mc"), "#!/bin/sh\necho mc-v4\n", { mode: 0o755 });
      git(repo, "add", "-A");
      git(repo, "commit", "-qm", "v4");
      const sha4 = git(repo, "rev-parse", "HEAD");
      const r4 = runInstall(repo, root, bin, units, ["--ref", "HEAD"], { BOT_INSTALL_CI_GREEN: greenCi });
      expect(r4.exitCode).toBe(0);
      expect(existsSync(rel1)).toBe(false);
      expect(readdirSync(join(root, "releases")).sort()).toEqual([sha3.slice(0, 12), sha4.slice(0, 12)].sort());
    } finally {
      reader.releaseLock();
      holder.kill();
      await holder.exited;
    }
  });

  test("card unit-firstmate-tests-fix: bot-install defers pruning unleased releases with active process cwd and in-use harness-tick releases", async () => {
    const repo = makeFakeRepo("proc-prune");
    const root = join(work, "proc-root");
    const bin = join(work, "proc-bin");
    const units = join(work, "proc-units");
    const tickDir = join(work, "proc-tick");
    const greenCi = makeCiStub("ci-green-proc", 0, "green");

    const hSha = "abcdef1234567890abcdef1234567890abcdef12";
    const seedName = `${hSha.slice(0, 12)}-000000000000`;
    mkdirSync(join(tickDir, "releases", seedName, "harness"), { recursive: true });
    mkdirSync(join(tickDir, "releases", seedName, "bot"), { recursive: true });
    writeFileSync(join(tickDir, "releases", seedName, "harness/INSTALLED_FROM"), `${hSha}\n`);
    writeFileSync(join(tickDir, "releases", seedName, "bot/INSTALLED_FROM"), "0000000000000000000000000000000000000000\n");
    symlinkSync(`releases/${seedName}`, join(tickDir, "current"));

    const sha1 = git(repo, "rev-parse", "HEAD");
    expect(
      runInstall(repo, root, bin, units, ["--ref", "HEAD"], {
        BOT_INSTALL_CI_GREEN: greenCi,
        BOT_INSTALL_TICK_DIR: tickDir,
      }).exitCode,
    ).toBe(0);

    writeFileSync(join(repo, "kit/bin/mc"), "#!/bin/sh\necho mc-v2\n", { mode: 0o755 });
    git(repo, "add", "-A");
    git(repo, "commit", "-qm", "v2");
    const sha2 = git(repo, "rev-parse", "HEAD");
    expect(
      runInstall(repo, root, bin, units, ["--ref", "HEAD"], {
        BOT_INSTALL_CI_GREEN: greenCi,
        BOT_INSTALL_TICK_DIR: tickDir,
      }).exitCode,
    ).toBe(0);

    const rel1 = join(root, "releases", sha1.slice(0, 12));
    const tickRel1Name = `${hSha.slice(0, 12)}-${sha1.slice(0, 12)}`;
    const tickRel1 = join(tickDir, "releases", tickRel1Name);

    const cwdHolder = Bun.spawn(["bash", "-c", "echo cwd-ready; exec sleep 15"], {
      cwd: rel1,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
    });
    const tickHolder = Bun.spawn(["bash", "-c", 'exec 8<"$1"; flock -s 8; echo tick-leased; exec sleep 15', "_", tickRel1], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
    });
    const cwdReader = cwdHolder.stdout.getReader();
    const tickReader = tickHolder.stdout.getReader();
    try {
      expect(new TextDecoder().decode((await cwdReader.read()).value)).toContain("cwd-ready");
      expect(new TextDecoder().decode((await tickReader.read()).value)).toContain("tick-leased");

      writeFileSync(join(repo, "kit/bin/mc"), "#!/bin/sh\necho mc-v3\n", { mode: 0o755 });
      git(repo, "add", "-A");
      git(repo, "commit", "-qm", "v3");
      const sha3 = git(repo, "rev-parse", "HEAD");
      const r3 = runInstall(repo, root, bin, units, ["--ref", "HEAD"], {
        BOT_INSTALL_CI_GREEN: greenCi,
        BOT_INSTALL_TICK_DIR: tickDir,
      });
      expect(r3.exitCode).toBe(0);
      expect(r3.stderr.toString()).toContain(`deferring prune of release ${sha1.slice(0, 12)}`);
      expect(r3.stderr.toString()).toContain(`deferring prune of harness-tick release ${tickRel1Name}`);
      expect(existsSync(rel1)).toBe(true);
      expect(existsSync(tickRel1)).toBe(true);

      cwdHolder.kill();
      tickHolder.kill();
      await Promise.all([cwdHolder.exited, tickHolder.exited]);

      writeFileSync(join(repo, "kit/bin/mc"), "#!/bin/sh\necho mc-v4\n", { mode: 0o755 });
      git(repo, "add", "-A");
      git(repo, "commit", "-qm", "v4");
      const sha4 = git(repo, "rev-parse", "HEAD");
      const r4 = runInstall(repo, root, bin, units, ["--ref", "HEAD"], {
        BOT_INSTALL_CI_GREEN: greenCi,
        BOT_INSTALL_TICK_DIR: tickDir,
      });
      expect(r4.exitCode).toBe(0);
      expect(existsSync(rel1)).toBe(false);
      expect(existsSync(tickRel1)).toBe(false);
      expect(readdirSync(join(root, "releases")).sort()).toEqual([sha3.slice(0, 12), sha4.slice(0, 12)].sort());
    } finally {
      cwdReader.releaseLock();
      tickReader.releaseLock();
      cwdHolder.kill();
      tickHolder.kill();
      await Promise.all([cwdHolder.exited, tickHolder.exited]);
    }
  });

  test("card unit-firstmate-tests-fix: mc-tests pins its immutable release across concurrent deploys without leaking lease fd to stray children", async () => {
    const repo = makeFakeRepo("fmtests-lease");
    const root = join(work, "fmtests-root");
    const bin = join(work, "fmtests-bin");
    const units = join(work, "fmtests-units");
    const fakeHome = join(work, "fmtests-home");
    const syncDir = join(work, "fmtests-sync");
    const greenCi = makeCiStub("ci-green-fmtests", 0, "green");
    mkdirSync(join(repo, "kit/dashboard/tests"), { recursive: true });
    mkdirSync(fakeHome, { recursive: true });
    mkdirSync(syncDir, { recursive: true });

    writeFileSync(join(repo, "kit/bin/mc-tests"), readFileSync(join(REPO, "kit/bin/mc-tests")), { mode: 0o755 });
    writeFileSync(join(repo, "kit/bin/mc-autoclear"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    writeFileSync(join(repo, "kit/bin/mc-sweep"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    writeFileSync(join(repo, "kit/install.sh"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    writeFileSync(join(repo, "kit/dashboard/tests/mc-unit-test.py"), "print('ok')\n");
    writeFileSync(join(repo, "kit/dashboard/tests/sweep-notify-test.py"), "print('ok')\n");
    writeFileSync(join(repo, "kit/dashboard/tests/lib-serve-fixture-test.cjs"), "console.log('ok');\n");
    writeFileSync(
      join(repo, "kit/dashboard/tests/01-sync-e2e.cjs"),
      [
        'const fs = require("node:fs");',
        'const { spawn } = require("node:child_process");',
        'const os = require("node:os");',
        "const syncDir = process.env.MC_TEST_SYNC_DIR;",
        '// Spawn a detached stray child (like Chrome) outside the release cwd to verify fd 8/9 are not leaked.',
        'const stray = spawn("sleep", ["20"], { cwd: os.tmpdir(), detached: true, stdio: "ignore" });',
        'fs.writeFileSync(syncDir + "/stray.pid", String(stray.pid));',
        "stray.unref();",
        'const goPath = syncDir + "/go";',
        "const w = fs.watch(syncDir, () => {",
        "  if (fs.existsSync(goPath)) { w.close(); process.exit(0); }",
        "});",
        'fs.writeFileSync(syncDir + "/started", "1");',
        "if (fs.existsSync(goPath)) { w.close(); process.exit(0); }",
      ].join("\n") + "\n",
    );
    writeFileSync(
      join(repo, "kit/dashboard/tests/02-after-deploy-e2e.cjs"),
      'const fs = require("node:fs"); if (!fs.existsSync(process.cwd())) process.exit(1); console.log("after-deploy-ok");\n',
    );
    git(repo, "add", "-A");
    git(repo, "commit", "-qm", "add-mc-tests");
    const sha1 = git(repo, "rev-parse", "HEAD");
    expect(runInstall(repo, root, bin, units, ["--ref", "HEAD"], { BOT_INSTALL_CI_GREEN: greenCi }).exitCode).toBe(0);

    const rel1 = join(root, "releases", sha1.slice(0, 12));
    const runner = Bun.spawn([join(bin, "mc-tests")], {
      env: {
        ...shellEnv,
        HOME: fakeHome,
        BOT_INSTALL_DIR: root,
        MC_TEST_SYNC_DIR: syncDir,
        MC_TESTS_LIVE: "0",
        FMDB_REPO: join(work, "no-fmdb-repo"),
      },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    let strayPid = 0;
    let watcher: FSWatcher | undefined;
    try {
      const startedFile = join(syncDir, "started");
      const startedGate = Promise.withResolvers<void>();
      if (existsSync(startedFile)) {
        startedGate.resolve();
      } else {
        watcher = watch(syncDir, () => {
          if (existsSync(startedFile)) startedGate.resolve();
        });
        if (existsSync(startedFile)) startedGate.resolve();
        void runner.exited.then((code) => startedGate.reject(new Error(`mc-tests exited early with ${code}`)));
      }
      await startedGate.promise;
      watcher?.close();
      watcher = undefined;
      strayPid = Number(readFileSync(join(syncDir, "stray.pid"), "utf8").trim());
      expect(strayPid).toBeGreaterThan(0);

      // Deploy v2 and v3 while mc-tests is mid-run out of rel1.
      writeFileSync(join(repo, "kit/bin/mc"), "#!/bin/sh\necho mc-v2\n", { mode: 0o755 });
      git(repo, "add", "-A");
      git(repo, "commit", "-qm", "v2");
      expect(runInstall(repo, root, bin, units, ["--ref", "HEAD"], { BOT_INSTALL_CI_GREEN: greenCi }).exitCode).toBe(0);

      writeFileSync(join(repo, "kit/bin/mc"), "#!/bin/sh\necho mc-v3\n", { mode: 0o755 });
      git(repo, "add", "-A");
      git(repo, "commit", "-qm", "v3");
      const sha3 = git(repo, "rev-parse", "HEAD");
      const r3 = runInstall(repo, root, bin, units, ["--ref", "HEAD"], { BOT_INSTALL_CI_GREEN: greenCi });
      expect(r3.exitCode).toBe(0);
      expect(r3.stderr.toString()).toContain(`deferring prune of release ${sha1.slice(0, 12)}`);
      expect(existsSync(rel1)).toBe(true);

      // Unblock mc-tests so 02-after-deploy-e2e.cjs runs from rel1 and completes cleanly.
      writeFileSync(join(syncDir, "go"), "1");
      const exitCode = await runner.exited;
      const out = await new Response(runner.stdout).text();
      const err = await new Response(runner.stderr).text();
      expect(exitCode, `stdout=${out}\nstderr=${err}`).toBe(0);
      expect(out).toContain("ok   02-after-deploy-e2e.cjs");
      expect(out).toContain("PASS:");

      // Stray detached child is still alive, yet rel1 must now prune because fd 8 was closed on children.
      expect(() => process.kill(strayPid, 0)).not.toThrow();
      writeFileSync(join(repo, "kit/bin/mc"), "#!/bin/sh\necho mc-v4\n", { mode: 0o755 });
      git(repo, "add", "-A");
      git(repo, "commit", "-qm", "v4");
      const sha4 = git(repo, "rev-parse", "HEAD");
      const r4 = runInstall(repo, root, bin, units, ["--ref", "HEAD"], { BOT_INSTALL_CI_GREEN: greenCi });
      expect(r4.exitCode).toBe(0);
      expect(existsSync(rel1)).toBe(false);
      expect(readdirSync(join(root, "releases")).sort()).toEqual([sha3.slice(0, 12), sha4.slice(0, 12)].sort());
    } finally {
      watcher?.close();
      writeFileSync(join(syncDir, "go"), "1");
      runner.kill();
      await runner.exited;
      if (strayPid > 0) {
        try {
          process.kill(strayPid, "SIGTERM");
        } catch {}
      }
    }
  });

  test("card unit-firstmate-tests-fix: mc-tests re-execs current once if its release tests dir vanished before lease acquisition", () => {
    const root = join(work, "reexec-root");
    const fakeHome = join(work, "reexec-home");
    const oldRel = join(root, "releases", "111111111111");
    const curRel = join(root, "releases", "222222222222");
    mkdirSync(join(oldRel, "kit/bin"), { recursive: true });
    mkdirSync(join(curRel, "kit/bin"), { recursive: true });
    mkdirSync(fakeHome, { recursive: true });
    writeFileSync(join(oldRel, "INSTALLED_FROM"), "1111111111111111111111111111111111111111\n");
    writeFileSync(join(curRel, "INSTALLED_FROM"), "2222222222222222222222222222222222222222\n");
    writeFileSync(join(oldRel, "kit/bin/mc-tests"), readFileSync(join(REPO, "kit/bin/mc-tests")), { mode: 0o755 });
    writeFileSync(join(curRel, "kit/bin/mc-tests"), '#!/bin/sh\necho "reexec-current:${MC_TESTS_REEXEC:-0}:$*"\n', {
      mode: 0o755,
    });
    symlinkSync("releases/222222222222", join(root, "current"));

    const r = Bun.spawnSync([join(oldRel, "kit/bin/mc-tests"), "--live"], {
      env: { ...shellEnv, HOME: fakeHome, BOT_INSTALL_DIR: root },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(r.exitCode).toBe(0);
    expect(r.stdout.toString().trim()).toBe("reexec-current:1:--live");

    // Guard against infinite re-exec loop when MC_TESTS_REEXEC=1 is already set.
    const rLoop = Bun.spawnSync([join(oldRel, "kit/bin/mc-tests")], {
      env: { ...shellEnv, HOME: fakeHome, BOT_INSTALL_DIR: root, MC_TESTS_REEXEC: "1" },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(rLoop.exitCode).toBe(2);

    // Mid-prune half-deleted release: oldRel and kit/dashboard/tests still exist, but INSTALLED_FROM was unlinked.
    rmSync(join(oldRel, "INSTALLED_FROM"));
    mkdirSync(join(oldRel, "kit/dashboard/tests"), { recursive: true });
    const rHalf = Bun.spawnSync([join(oldRel, "kit/bin/mc-tests"), "--alert"], {
      env: { ...shellEnv, HOME: fakeHome, BOT_INSTALL_DIR: root },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(rHalf.exitCode).toBe(0);
    expect(rHalf.stdout.toString().trim()).toBe("reexec-current:1:--alert");
  });

  test("static audit: zero host-run units, steps, or call sites execute Github/tools/omp-discord-bot/scripts or checkout bin", () => {
    const systemdFiles = readdirSync(join(REPO, "systemd"))
      .filter((f) => f.endsWith(".service") || f.endsWith(".steps"))
      .map((f) => join("systemd", f));
    const hostPaths = [
      ...systemdFiles,
      "scripts/ops/approvals-no-expiry.sh",
      "src/providers/preamble.ts",
      "src/ops/rigcmds.ts",
      "src/ops/maintpause.ts",
      "scripts/mc-spawn",
      "kit/bin/longjob",
      "kit/install.sh",
      "kit/reminders-inbox/daily.ts",
      "kit/reminders-inbox/server.ts",
      "kit/dashboard/docs/task-template.md",
    ];
    const forbidden = [
      /Github\/tools\/omp-discord-bot\/scripts\//,
      /Github\/tools\/omp-discord-bot\/kit\/bin\//,
      /WorkingDirectory=.*Github\/tools\/omp-discord-bot\b/,
      /Github\/tools\/self-healing-harness\/bin\//,
    ];
    const violations: string[] = [];
    for (const rel of hostPaths) {
      const lines = readFileSync(join(REPO, rel), "utf8").split("\n");
      lines.forEach((line, idx) => {
        if (line.trimStart().startsWith("#")) return;
        for (const re of forbidden) {
          if (re.test(line)) violations.push(`${rel}:${idx + 1}: ${line.trim()}`);
        }
      });
    }
    expect(violations).toEqual([]);
  });

  test("sync_units legacy rollback fallback installs scripts/omp-lofi-radio.service when systemd/ copy is absent", () => {
    const repo = makeFakeRepo("radio-rollback");
    const root = join(work, "radio-rollback-live");
    const bin = join(work, "radio-rollback-bin");
    const units = join(work, "radio-rollback-units");
    rmSync(join(repo, "systemd/omp-lofi-radio.service"));
    writeFileSync(
      join(repo, "scripts/omp-lofi-radio.service"),
      "[Service]\nDescription=Legacy Radio\nWorkingDirectory=%h/.local/share/omp-discord-bot-live/current\n",
    );
    git(repo, "add", "-A");
    git(repo, "commit", "-qm", "legacy radio location");
    const r = runInstall(repo, root, bin, units, ["--ref", "HEAD", "--no-ci-check"]);
    expect(r.exitCode).toBe(0);
    const installed = readFileSync(join(units, "omp-lofi-radio.service"), "utf8");
    expect(installed).toContain("Description=Legacy Radio");
    expect(installed).toContain(`WorkingDirectory=${root}/current`);
  });

  test("sync_extensions installs atomic regular files, replaces symlinks, preserves unmanaged extensions, and cleans up on rollback", () => {
    const repo = makeFakeRepo("ext-sync");
    const root = join(work, "ext-sync-live");
    const bin = join(work, "ext-sync-bin");
    const units = join(work, "ext-sync-units");
    const ext = join(work, "ext-sync-dir");
    mkdirSync(join(repo, "kit/omp-extensions"), { recursive: true });
    writeFileSync(join(repo, "kit/omp-extensions/mc-runfeed.ts"), "export default function () { /* v1 */ }\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-qm", "v1 with mc-runfeed only");

    // Pre-existing unmanaged extension and a symlink at mc-runfeed.ts (must be replaced with regular file)
    mkdirSync(ext, { recursive: true });
    writeFileSync(join(ext, "safo-guard.ts"), "// unmanaged user extension\n");
    symlinkSync(join(repo, "kit/omp-extensions/mc-runfeed.ts"), join(ext, "mc-runfeed.ts"));

    const r1 = runInstall(repo, root, bin, units, ["--ref", "HEAD", "--no-ci-check"], {
      BOT_INSTALL_EXTENSIONS_DIR: ext,
    });
    expect(r1.exitCode).toBe(0);
    expect(lstatSync(join(ext, "mc-runfeed.ts")).isSymbolicLink()).toBe(false);
    expect(readFileSync(join(ext, "mc-runfeed.ts"), "utf8")).toContain("v1");
    expect(readFileSync(join(ext, "safo-guard.ts"), "utf8")).toContain("unmanaged");

    // v2 adds e2big-env-guard.ts
    writeFileSync(join(repo, "kit/omp-extensions/e2big-env-guard.ts"), "export default function () { /* guard v2 */ }\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-qm", "v2 adds e2big-env-guard");

    const r2 = runInstall(repo, root, bin, units, ["--ref", "HEAD", "--no-ci-check"], {
      BOT_INSTALL_EXTENSIONS_DIR: ext,
    });
    expect(r2.exitCode).toBe(0);
    expect(lstatSync(join(ext, "e2big-env-guard.ts")).isSymbolicLink()).toBe(false);
    expect(readFileSync(join(ext, "e2big-env-guard.ts"), "utf8")).toContain("guard v2");

    // Rollback to v1 removes dropped kit extension e2big-env-guard.ts while keeping mc-runfeed.ts and unmanaged safo-guard.ts
    const r3 = runInstall(repo, root, bin, units, ["--rollback"], {
      BOT_INSTALL_EXTENSIONS_DIR: ext,
    });
    expect(r3.exitCode).toBe(0);
    expect(existsSync(join(ext, "e2big-env-guard.ts"))).toBe(false);
    expect(existsSync(join(ext, "mc-runfeed.ts"))).toBe(true);
    expect(readFileSync(join(ext, "safo-guard.ts"), "utf8")).toContain("unmanaged");

    // Local drift in mc-runfeed.ts is backed up (.bak-bot-install-*) before replacement
    writeFileSync(join(ext, "mc-runfeed.ts"), "// local hand edit\n");
    const r4 = runInstall(repo, root, bin, units, ["--ref", "HEAD", "--no-ci-check"], {
      BOT_INSTALL_EXTENSIONS_DIR: ext,
    });
    expect(r4.exitCode).toBe(0);
    expect(readFileSync(join(ext, "mc-runfeed.ts"), "utf8")).toContain("v1");
    const baks = readdirSync(ext).filter((f) => f.startsWith("mc-runfeed.ts.bak-bot-install-"));
    expect(baks.length).toBeGreaterThanOrEqual(1);

    // --no-extensions skips modifying ext_dir
    writeFileSync(join(ext, "mc-runfeed.ts"), "// keep under --no-extensions\n");
    const r5 = runInstall(repo, root, bin, units, ["--ref", "HEAD", "--no-ci-check", "--no-extensions"], {
      BOT_INSTALL_EXTENSIONS_DIR: ext,
    });
    expect(r5.exitCode).toBe(0);
    expect(readFileSync(join(ext, "mc-runfeed.ts"), "utf8")).toContain("keep under --no-extensions");
  });

  test("ambient OMP_EXTENSIONS_DIR is ignored for non-default BOT_INSTALL_DIR and failed activation cleans up new extensions", () => {
    const repo = makeFakeRepo("ext-iso");
    const root = join(work, "ext-iso-live");
    const bin = join(work, "ext-iso-bin");
    const units = join(work, "ext-iso-units");
    const ambientExt = join(work, "ext-iso-ambient");
    const explicitExt = join(work, "ext-iso-explicit");
    mkdirSync(join(repo, "kit/omp-extensions"), { recursive: true });
    writeFileSync(join(repo, "kit/omp-extensions/mc-runfeed.ts"), "export default function () { /* v1 */ }\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-qm", "v1");

    // Ambient OMP_EXTENSIONS_DIR must NOT be touched when BOT_INSTALL_DIR != default_root
    mkdirSync(ambientExt, { recursive: true });
    const r1 = runInstall(repo, root, bin, units, ["--ref", "HEAD", "--no-ci-check"], {
      OMP_EXTENSIONS_DIR: ambientExt,
    });
    expect(r1.exitCode).toBe(0);
    expect(existsSync(join(ambientExt, "mc-runfeed.ts"))).toBe(false);

    // Install v1 cleanly into explicitExt
    const r2 = runInstall(repo, root, bin, units, ["--ref", "HEAD", "--no-ci-check"], {
      BOT_INSTALL_EXTENSIONS_DIR: explicitExt,
    });
    expect(r2.exitCode).toBe(0);
    expect(readFileSync(join(explicitExt, "mc-runfeed.ts"), "utf8")).toContain("v1");

    // v2 modifies mc-runfeed.ts and adds e2big-env-guard.ts, but sync_tick fails via unwritable BOT_INSTALL_TICK_DIR file
    writeFileSync(join(repo, "kit/omp-extensions/mc-runfeed.ts"), "export default function () { /* v2 */ }\n");
    writeFileSync(join(repo, "kit/omp-extensions/e2big-env-guard.ts"), "export default function () { /* v2 */ }\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-qm", "v2");

    const badTick = join(work, "ext-iso-bad-tick");
    mkdirSync(join(badTick, "current/harness"), { recursive: true });
    writeFileSync(join(badTick, "current/harness/INSTALLED_FROM"), "abcdef1234567890\n");
    writeFileSync(join(badTick, "releases"), "not-a-directory\n");
    const r3 = runInstall(repo, root, bin, units, ["--ref", "HEAD", "--no-ci-check"], {
      BOT_INSTALL_EXTENSIONS_DIR: explicitExt,
      BOT_INSTALL_TICK_DIR: badTick,
    });
    expect(r3.exitCode).toBe(1);
    // Restored cleanly: v2's added e2big-env-guard.ts removed, mc-runfeed.ts restored to v1 with no spurious .bak
    expect(existsSync(join(explicitExt, "e2big-env-guard.ts"))).toBe(false);
    expect(readFileSync(join(explicitExt, "mc-runfeed.ts"), "utf8")).toContain("v1");
    expect(readdirSync(explicitExt).filter((f) => f.includes(".bak-bot-install-"))).toEqual([]);
  });

  test("sync_web links <reports-web>/assets/report.css to the installed release", () => {
    const repo = makeFakeRepo("report-css");
    const root = join(work, "report-css-live");
    const bin = join(work, "report-css-bin");
    const units = join(work, "report-css-units");
    const reportsWeb = join(work, "report-css-web");
    const mcWeb = join(reportsWeb, "chief");
    mkdirSync(join(repo, "kit/reports"), { recursive: true });
    writeFileSync(join(repo, "kit/reports/report.css"), "/* report css v1 */\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-qm", "report css v1");

    const r1 = runInstall(repo, root, bin, units, ["--ref", "HEAD", "--no-ci-check"], {
      BOT_INSTALL_WEB_DIR: mcWeb,
    });
    expect(r1.exitCode).toBe(0);
    const linked = join(reportsWeb, "assets/report.css");
    expect(lstatSync(linked).isSymbolicLink()).toBe(true);
    expect(readlinkSync(linked)).toBe(join(root, "current/kit/reports/report.css"));
    expect(readFileSync(linked, "utf8")).toContain("report css v1");
  });

  function waitForWorkFile(target: string, proc: { exited: Promise<number> }, timeoutMs = 5000): Promise<void> {
    if (existsSync(target)) return Promise.resolve();
    const { promise, resolve: resolveWait, reject: rejectWait } = Promise.withResolvers<void>();
    const signal = AbortSignal.timeout(timeoutMs);
    let settled = false;
    let watcher: FSWatcher | undefined;
    const onAbort = () => done(new Error(`timed out after ${timeoutMs}ms waiting for ${target}`));
    const done = (err?: Error) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      watcher?.close();
      if (err) rejectWait(err);
      else resolveWait();
    };
    signal.addEventListener("abort", onAbort, { once: true });
    watcher = watch(work, () => {
      if (existsSync(target)) done();
    });
    if (existsSync(target)) {
      done();
      return promise;
    }
    proc.exited.then(() => {
      if (!existsSync(target)) done(new Error(`process exited before creating ${target}`));
    });
    return promise;
  }

  test("card unit-firstmate-tests-fix: bot-install does not hold .install.lock while waiting on ci-green.sh (--ci-wait)", async () => {
    const repo = makeFakeRepo("ciwait-lock");
    mkdirSync(join(repo, "kit/dashboard/web"), { recursive: true });
    writeFileSync(join(repo, "kit/install.sh"), readFileSync(join(REPO, "kit/install.sh")), { mode: 0o755 });
    writeFileSync(join(repo, "kit/dashboard/web/index.html"), "<html>v1</html>\n");
    git(repo, "add", "kit");
    git(repo, "commit", "-qm", "ciwait v1");
    const sha1 = git(repo, "rev-parse", "HEAD");

    const root = join(work, "ciwait-root");
    const bin = join(work, "ciwait-bin");
    const units = join(work, "ciwait-units");
    const scratchHome = mkdtempSync(join(work, "ciwaithome-"));
    const web = join(scratchHome, "mc");
    mkdirSync(web, { recursive: true });

    expect(
      runInstall(repo, root, bin, units, ["--ref", "HEAD", "--no-ci-check"], {
        BOT_INSTALL_WEB_DIR: web,
      }).exitCode,
    ).toBe(0);

    writeFileSync(join(repo, "kit/dashboard/web/index.html"), "<html>v2</html>\n");
    git(repo, "add", "kit");
    git(repo, "commit", "-qm", "ciwait v2");
    const sha2 = git(repo, "rev-parse", "HEAD");

    const startedFile = join(work, "ciwait-started");
    const gateFile = join(work, "ciwait-release");
    const ciStub = join(work, "ciwait-stub.sh");
    writeFileSync(
      ciStub,
      `#!/bin/sh\nprintf '%s\\n' "$1 $2" > "${startedFile}.tmp"\nmv -f "${startedFile}.tmp" "${startedFile}"\nwhile [ ! -f "${gateFile}" ]; do sleep 0.05; done\nexit 0\n`,
      { mode: 0o755 },
    );

    const installer = Bun.spawn(["bash", SCRIPT, "--ref", "HEAD", "--ci-wait", "30"], {
      env: {
        ...shellEnv,
        BOT_INSTALL_REPO: repo,
        BOT_INSTALL_DIR: root,
        BOT_INSTALL_BIN_DIR: bin,
        BOT_INSTALL_UNIT_DIR: units,
        BOT_INSTALL_WEB_DIR: web,
        BOT_INSTALL_CI_GREEN: ciStub,
        BOT_INSTALL_NO_SYSTEMCTL: "1",
        BOT_INSTALL_NO_BUN_INSTALL: "1",
      },
      stdout: "pipe",
      stderr: "pipe",
    });

    try {
      await waitForWorkFile(startedFile, installer);
      expect(readFileSync(startedFile, "utf8").trim()).toBe(`${sha2} 30`);
      expect(installer.exitCode).toBeNull();

      // While bot-install is waiting inside ci-green.sh, kit/install.sh --check must acquire shared .install.lock immediately.
      const v1Check = join(root, "releases", sha1.slice(0, 12), "kit/install.sh");
      const cleanEnv: Record<string, string | undefined> = {
        ...shellEnv,
        HOME: scratchHome,
        MC_DIR: web,
        BOT_INSTALL_LOCK_WAIT: "1",
      };
      delete cleanEnv.BOT_INSTALL_DIR;
      delete cleanEnv.BOT_INSTALL_LOCK;
      const midCheck = Bun.spawnSync(["bash", v1Check, "--check", "--prefix", bin], {
        env: cleanEnv,
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(midCheck.exitCode).toBe(0);
      expect(midCheck.stdout.toString()).toContain(`releases/${sha1.slice(0, 12)}/kit`);

      // Release ci-green.sh and confirm bot-install completes and activates v2.
      writeFileSync(gateFile, "go\n");
      const rc = await installer.exited;
      expect(rc).toBe(0);

      const postCheck = Bun.spawnSync(["bash", v1Check, "--check", "--prefix", bin], {
        env: cleanEnv,
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(postCheck.exitCode).toBe(0);
      expect(postCheck.stdout.toString()).toContain(`releases/${sha2.slice(0, 12)}/kit`);
    } finally {
      writeFileSync(gateFile, "go\n");
      if (installer.exitCode === null) {
        installer.kill();
        await installer.exited;
      }
    }
  });

  test("card unit-firstmate-tests-fix: bot-install releases .install.lock across slow bun install and re-acquires it before activating", async () => {
    const repo = makeFakeRepo("buninstall-lock");
    mkdirSync(join(repo, "kit/dashboard/web"), { recursive: true });
    writeFileSync(join(repo, "kit/install.sh"), readFileSync(join(REPO, "kit/install.sh")), { mode: 0o755 });
    writeFileSync(join(repo, "kit/dashboard/web/index.html"), "<html>v1</html>\n");
    git(repo, "add", "kit");
    git(repo, "commit", "-qm", "bunlock v1");
    const sha1 = git(repo, "rev-parse", "HEAD");

    const root = join(work, "bunlock-root");
    const bin = join(work, "bunlock-bin");
    const units = join(work, "bunlock-units");
    const scratchHome = mkdtempSync(join(work, "bunlockhome-"));
    const web = join(scratchHome, "mc");
    mkdirSync(web, { recursive: true });

    expect(
      runInstall(repo, root, bin, units, ["--ref", "HEAD", "--no-ci-check"], {
        BOT_INSTALL_WEB_DIR: web,
      }).exitCode,
    ).toBe(0);

    // Change bun.lock so bot-install takes the bun install branch instead of reflinking.
    writeFileSync(join(repo, "bun.lock"), "lock-v2\n");
    writeFileSync(join(repo, "kit/dashboard/web/index.html"), "<html>v2</html>\n");
    git(repo, "add", "bun.lock", "kit");
    git(repo, "commit", "-qm", "bunlock v2");
    const sha2 = git(repo, "rev-parse", "HEAD");

    const fakeBin = mkdtempSync(join(work, "fake-bun-"));
    const startedFile = join(work, "buninstall-started");
    const bunDoneFile = join(work, "buninstall-done");
    const gateFile = join(work, "buninstall-release");
    writeFileSync(
      join(fakeBin, "bun"),
      `#!/bin/sh\nprintf '%s\\n' "$*" > "${startedFile}.tmp"\nmv -f "${startedFile}.tmp" "${startedFile}"\nwhile [ ! -f "${gateFile}" ]; do sleep 0.05; done\nmkdir -p node_modules/fake-pkg\nprintf 'done\\n' > "${bunDoneFile}.tmp"\nmv -f "${bunDoneFile}.tmp" "${bunDoneFile}"\nexit 0\n`,
      { mode: 0o755 },
    );

    const installEnv: Record<string, string | undefined> = {
      ...shellEnv,
      PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
      BOT_INSTALL_REPO: repo,
      BOT_INSTALL_DIR: root,
      BOT_INSTALL_BIN_DIR: bin,
      BOT_INSTALL_UNIT_DIR: units,
      BOT_INSTALL_WEB_DIR: web,
      BOT_INSTALL_NO_SYSTEMCTL: "1",
    };
    delete installEnv.BOT_INSTALL_NO_BUN_INSTALL;

    const installer = Bun.spawn(["bash", SCRIPT, "--ref", "HEAD", "--no-ci-check"], {
      env: installEnv,
      stdout: "pipe",
      stderr: "pipe",
    });

    const lockPath = join(root, ".install.lock");
    let reacquireBlocker: Bun.Subprocess<"pipe", "pipe", "ignore"> | undefined;
    try {
      await waitForWorkFile(startedFile, installer);
      expect(readFileSync(startedFile, "utf8")).toContain("install --frozen-lockfile");
      expect(installer.exitCode).toBeNull();

      // While fake bun install is running, kit/install.sh --check must not block on .install.lock.
      const v1Check = join(root, "releases", sha1.slice(0, 12), "kit/install.sh");
      const cleanEnv: Record<string, string | undefined> = {
        ...shellEnv,
        HOME: scratchHome,
        MC_DIR: web,
        BOT_INSTALL_LOCK_WAIT: "1",
      };
      delete cleanEnv.BOT_INSTALL_DIR;
      delete cleanEnv.BOT_INSTALL_LOCK;
      const midCheck = Bun.spawnSync(["bash", v1Check, "--check", "--prefix", bin], {
        env: cleanEnv,
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(midCheck.exitCode).toBe(0);
      expect(midCheck.stdout.toString()).toContain(`releases/${sha1.slice(0, 12)}/kit`);

      // Hold .install.lock before fake bun finishes to prove bot-install re-acquires .install.lock before activating v2.
      reacquireBlocker = Bun.spawn(["flock", lockPath, "sh", "-c", "echo locked; read _"], {
        stdin: "pipe",
        stdout: "pipe",
        stderr: "ignore",
      });
      const breader = reacquireBlocker.stdout.getReader();
      await breader.read();
      breader.releaseLock();

      writeFileSync(gateFile, "go\n");
      await waitForWorkFile(bunDoneFile, installer);
      expect(installer.exitCode).toBeNull();
      expect(readlinkSync(join(root, "current"))).toBe(`releases/${sha1.slice(0, 12)}`);

      // Release .install.lock so bot-install re-acquires it and completes activation of v2.
      reacquireBlocker.stdin.end();
      await reacquireBlocker.exited;

      const rc = await installer.exited;
      expect(rc).toBe(0);
      expect(existsSync(join(root, "releases", sha2.slice(0, 12), "node_modules/fake-pkg"))).toBe(true);

      const postCheck = Bun.spawnSync(["bash", v1Check, "--check", "--prefix", bin], {
        env: cleanEnv,
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(postCheck.exitCode).toBe(0);
      expect(postCheck.stdout.toString()).toContain(`releases/${sha2.slice(0, 12)}/kit`);
    } finally {
      writeFileSync(gateFile, "go\n");
      if (reacquireBlocker) {
        try { reacquireBlocker.stdin.end(); } catch {}
        if (reacquireBlocker.exitCode === null) {
          reacquireBlocker.kill();
          await reacquireBlocker.exited;
        }
      }
      if (installer.exitCode === null) {
        installer.kill();
        await installer.exited;
      }
    }
  });
});
