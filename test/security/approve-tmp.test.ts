import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createEntry } from "../../gate/queue.ts";

const req = (command: string) => ({ command, cwd: "/", reason: "t", channelId: "c", sessionKey: "k", runId: "r" });

test("omp-approve refuses commands that reference /tmp (owner 2026-11-14)", () => {
  const dir = mkdtempSync(join(tmpdir(), "aq-"));
  expect(() => createEntry(dir, req("python3 /tmp/fm-stsem-fix.py"))).toThrow(/\/tmp/);
  expect(() => createEntry(dir, req("git apply '/tmp/x.patch'"))).toThrow(/\/tmp/);
  expect(createEntry(dir, req("python3 ~/.local/state/shh/proposals/a/fix.py")).id).toBeTruthy();
  expect(createEntry(dir, req("cat /var/tmp-not/x")).id).toBeTruthy();
  expect(() => createEntry(dir, req("cd ~/x && bash /tmp/fix.sh"))).toThrow(/\/tmp/);
  expect(() => createEntry(dir, req("patch -p1 < /tmp/a.diff"))).toThrow(/\/tmp/);
  // plain mentions stay allowed: cleanup, output files
  expect(createEntry(dir, req("rm /tmp/omp-gate-e2e/marker")).id).toBeTruthy();
  expect(createEntry(dir, req("journalctl -n 50 > /tmp/log.txt")).id).toBeTruthy();
});
