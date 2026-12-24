// Card rig-desktop-neon-cleanup (2026-12-23): nested test temp folders made Chrome's lock-socket path longer than
// the Unix limit. Chrome then aborted, and each abort was a core dump and a desktop crash alert on the rig.
import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

const LIB = resolve(import.meta.dir, "../../kit/dashboard/tests/lib.cjs");
const SOCKET = "/.org.chromium.Chromium.XXXXXX/SingletonSocket";
const LIMIT = process.platform === "linux" ? 107 : 103;
const PREFIX = "fm-contract-retry-";
const made: string[] = [];
afterEach(() => {
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** Runs runTmp() in a child with a TMPDIR of exactly `len` bytes; returns the folder and whether it existed there. */
function run(len: number) {
  const root = mkdtempSync("/tmp/csp-");
  made.push(root);
  const base = join(root, "x".repeat(len - root.length - 1));
  mkdirSync(base);
  const r = Bun.spawnSync(
    ["node", "-e", `const d=require(${JSON.stringify(LIB)}).runTmp(${JSON.stringify(PREFIX)});console.log(d, require("fs").existsSync(d))`],
    { env: { ...process.env, TMPDIR: base } },
  );
  const [dir = "", existed] = r.stdout.toString().trim().split(" ");
  return { base, dir, existed };
}

/** The longest TMPDIR in which a folder named `<name>XXXXXX` still leaves room for Chrome's socket. */
const longestBase = (name: string) => LIMIT - SOCKET.length - 1 - name.length - 6;

test.each([
  ["keeps the wanted name when the socket path fits exactly", longestBase(PREFIX), PREFIX, false],
  ["uses a short name in TMPDIR when the wanted name is one byte too long", longestBase(PREFIX) + 1, "r-", false],
  ["keeps the short name when it fits exactly", longestBase("r-"), "r-", false],
  ["uses /tmp when the short name is one byte too long", longestBase("r-") + 1, PREFIX, true],
])("runTmp %s", (_, len, name, inTmp) => {
  const { base, dir, existed } = run(len);
  expect(dirname(dir)).toBe(inTmp ? "/tmp" : base);
  expect(basename(dir)).toMatch(new RegExp(`^${name}.{6}$`));
  expect((dir + SOCKET).length).toBeLessThanOrEqual(LIMIT);
  expect(existed).toBe("true");
  expect(existsSync(dir)).toBe(false); // removed when the process exits
});

test("test setup hides the owner's live reports folder from the code under test", () => {
  const r = Bun.spawnSync(
    [process.execPath, "--preload", resolve(import.meta.dir, "../setup.ts"), "-e", "console.log('dirs', process.env.REPORTS_WEB_DIR, process.env.FM_DIR, process.env.OMP_KIT_ENV)"],
    { env: { ...process.env, REPORTS_WEB_DIR: "/live/web", FM_DIR: "/live/web/firstmate", OMP_KIT_ENV: "/live/kit.env" } },
  );
  expect(r.stdout.toString()).toContain("dirs undefined undefined undefined");
});
