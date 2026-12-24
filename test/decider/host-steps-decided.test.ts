/**
 * Card autodecide-routine-sandbox-release: the report lines of scripts/fm_host_steps.py must pass the bot's own hard gate
 * for `decided` posts, or a routine step would silently turn into an owner question.
 */
import { expect, test } from "bun:test";
import { join } from "node:path";
import { decidedLine, gateOfDecision } from "../../src/ask/decider.ts";

const PY = `
import json, sys
sys.path.insert(0, sys.argv[1])
import fm_host_steps as hs
sha = "abcdef0123456789abcdef0123456789abcdef01"
out = [hs.describe(hs.Verdict("routine", op="install-units", files={u: "" for u in ("toolbox.service", "toolbox.timer")}, repo=r, sha=sha)) for r in hs.SERVICE_REPOS]
out.append(hs.describe(hs.Verdict("routine", op="remove-units", units=["old-page.service", "old-page.service.bak-20261030"])))
out.append(hs.describe(hs.Verdict("routine", op="dashboard-deploy", sha=sha, live=sha)))
print(json.dumps(out))
`;

test("every routine step report passes the decided gate and uses plain words", () => {
  const p = Bun.spawnSync(["python3", "-c", PY, join(import.meta.dir, "..", "..", "scripts")]);
  expect(p.stderr.toString()).toBe("");
  const all = JSON.parse(p.stdout.toString()) as { question: string; choice: string; why: string; sources: string[]; options: string[] }[];
  expect(all.length).toBeGreaterThanOrEqual(3);
  for (const d of all) {
    expect(gateOfDecision(d)).toBeNull();
    expect(d.options).toEqual(["Keep it", "Undo it"]);
    expect(decidedLine([d])).not.toMatch(/sandbox|isolate|bwrap|elevat|profile/i);
  }
});
