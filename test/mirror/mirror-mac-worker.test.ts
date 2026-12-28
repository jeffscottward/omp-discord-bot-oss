import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { DEFAULT_BOAT_PS_CMD } from "../../src/mirror/mirror-overflow.ts";
import { boatWorkerModels, boatWorkerPanes, parseHerdr } from "../../src/mirror/mirror-parsers.ts";

describe("mc-mac-worker mirror discovery (fix-no-discord-channel-120s)", () => {
  test("DEFAULT_BOAT_PS_CMD grep filter matches both mc-boat-worker and mc-mac-worker", () => {
    const sample = [
      "/usr/bin/bash",
      "/usr/bin/python3 /home/u/scripts/mc-boat-worker --env base --pane wB:p100 --model anthropic/claude-opus-5-5",
      "/usr/bin/python3 /home/u/scripts/fm-mac-worker --host omarchy-mac --pane wB:p48W --model antigravity-cli/gemini-4-neon",
      "grep -E [fm][mc]-(boat|mac)-worker",
    ].join("\n");
    // Extract the grep stage from DEFAULT_BOAT_PS_CMD and execute it against sample input.
    const pipeIdx = DEFAULT_BOAT_PS_CMD.indexOf(" | ");
    expect(pipeIdx).toBeGreaterThan(0);
    const grepStage = DEFAULT_BOAT_PS_CMD.slice(pipeIdx + 3).trim();
    const res = spawnSync("bash", ["-c", grepStage], { input: sample, encoding: "utf8" });
    expect(res.status).toBe(0);
    const lines = res.stdout.trim().split("\n");
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain("mc-boat-worker");
    expect(lines[1]).toContain("fm-mac-worker"); // old-name-ok: a job started before the rename

    const panes = boatWorkerPanes(res.stdout);
    expect(panes.has("wB:p100")).toBe(true);
    expect(panes.has("wB:p48W")).toBe(true);

    const models = boatWorkerModels(res.stdout);
    expect(models.get("wB:p100")).toBe("anthropic/claude-opus-5-5");
    expect(models.get("wB:p48W")).toBe("antigravity-cli/gemini-4-neon");
  });

  test("parseHerdr discovers mc-mac-worker panes that have no local omp agent", () => {
    const agentsRaw = JSON.stringify({ result: { agents: [] } });
    const tabsRaw = JSON.stringify({ result: { tabs: [{ tab_id: "wB:t3WG", label: "one-shared-submit-claim" }] } });
    const wsRaw = JSON.stringify({ result: { workspaces: [{ workspace_id: "wB", label: "github" }] } });
    const panesRaw = JSON.stringify({
      result: {
        panes: [
          {
            pane_id: "wB:p48W",
            tab_id: "wB:t3WG",
            workspace_id: "wB",
            cwd: "/home/u/Github/example-org/os",
            agent_status: "unknown",
          },
        ],
      },
    });
    const psRaw = "/usr/bin/python3 /home/u/scripts/fm-mac-worker --host omarchy-mac --pane wB:p48W --model antigravity-cli/gemini-4-neon";
    const live = parseHerdr("rig", agentsRaw, tabsRaw, wsRaw, panesRaw, psRaw);
    expect(live).not.toBeNull();
    expect(live).toHaveLength(1);
    expect(live![0]!.paneId).toBe("wB:p48W");
    expect(live![0]!.boat).toBe(true);
    expect(live![0]!.boatModel).toBe("antigravity-cli/gemini-4-neon");
  });
});
