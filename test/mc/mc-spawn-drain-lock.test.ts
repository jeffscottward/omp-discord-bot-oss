import { expect, test } from "bun:test";
import { join } from "node:path";

// Card fm-spawn-drain-ps-lock: the Python tests of the queue drain run here, because live GitLab CI takes its command
// list from another repo (ci-config) but always runs `bun test`.
test("a queue drain reads ps and spawned.jsonl once per lock hold (Python tests)", () => {
  const script = join(import.meta.dir, "../../scripts/test_mc_spawn_drain_lock.py");
  const r = Bun.spawnSync(["python3", "-W", "ignore", script], { stdout: "pipe", stderr: "pipe", timeout: 60_000 });
  expect(`${r.exitCode} ${r.stderr.toString()}`).toMatch(/^0 [\s\S]*Ran [1-9]\d* tests[\s\S]*\nOK/);
}, 60_000);
