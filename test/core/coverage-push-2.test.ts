import { describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ButtonInteraction, ModalSubmitInteraction } from "discord.js";
import { loadToken, percentile, PROTECTED } from "../../src/channels/cleanup.ts";
import {
  overflowName,
  parseSweepOutput,
  parseSweepRun,
  pickArchive,
  pickPaneCategory,
  rateLimitWait,
  rejectLongChannelCreate,
  saveMirrorValue,
  saveOverflowIds,
} from "../../src/mirror/mirror-overflow.ts";
import {
  _setRigCmdRunnerForTest,
  blinds,
  blindsArgs,
  blindsEta,
  disk,
  logs,
  mac,
  nest,
  net,
  panes,
  positions,
  radio,
  restartService,
  services,
  stream,
  updates,
} from "../../src/ops/rigcmds.ts";

describe("src/rigcmds.ts read-only collectors and validators", () => {
  test("read-only rig command formatters return safe output without invoking live rig tools", async () => {
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async () => {
      throw new Error("offline in test");
    }) as unknown as typeof fetch);
    _setRigCmdRunnerForTest(async (cmd, args) => {
      if (cmd === "systemctl" && args[1] === "is-active") return { stdout: "inactive\n", stderr: "" };
      if (cmd === "systemctl" && args[1] === "show") return { stdout: "\n", stderr: "" };
      if (cmd === "systemctl") return { stdout: "", stderr: "" };
      if (cmd === "df") return { stdout: "Filesystem Mounted Size Used Avail Use%\n/dev/nvme0n1p2 / 1T 400G 600G 40%\n", stderr: "" };
      if (cmd === "bash") return { stdout: "12G\t/home/test/Github\n", stderr: "" };
      throw Object.assign(new Error(`stub ENOENT: ${cmd}`), { stdout: "", stderr: "" });
    });
    try {
      expect(await services()).toContain("Services");
      expect(await logs("not-a-service", (s) => s)).toContain("Unknown");
      expect(await logs("bot", (s) => s)).toContain("bot");
      expect(await disk()).toContain("Disk");
      await expect(positions()).rejects.toThrow();
      expect(await restartService("not-allowed", "/tmp")).toContain("can't be restarted");
      expect(typeof (await panes())).toBe("string");
      expect(typeof (await net())).toBe("string");
      expect(typeof (await stream())).toBe("string");
      expect(typeof (await nest())).toBe("string");
      expect(typeof (await radio())).toBe("string");
      expect(typeof (await updates())).toBe("string");
      expect(typeof (await mac())).toBe("string");
      expect(typeof (await blinds())).toBe("string");
      expect(blindsEta("open")).toBe(12);
      expect(blindsEta("stop")).toBe(5);
      expect(blindsArgs("open", "all")).not.toBeNull();
      expect(blindsArgs("bad-action", "all")).toBeNull();
    } finally {
      _setRigCmdRunnerForTest(null);
      fetchSpy.mockRestore();
    }
  });
});


describe("src/mirror-overflow.ts & src/cleanup.ts helpers", () => {
  test("mirror overflow selection, sweep parsing, rate-limit guard, and config save", () => {
    expect(pickArchive(["a1", "a2"], (id) => (id === "a1" ? 50 : 10))).toBe("a2");
    expect(pickArchive(["a1"], () => 50)).toBeUndefined();
    expect(pickPaneCategory(["p1", "p2"], (id) => (id === "p1" ? 50 : 5))).toBe("p2");
    expect(overflowName("🖥️ Rig", 0)).toBe("🖥️ Rig 1");
    expect(overflowName("🖥️ Rig", 2)).toBe("🖥️ Rig 3");

    expect(parseSweepOutput('{"deletedIds":["1","2"],"deletedNames":["old-a","old-b"]}\n')).toEqual({
      ids: ["1", "2"],
      names: ["old-a", "old-b"],
    });
    expect(parseSweepOutput('{"dryRun":true,"deletedIds":["1"]}')).toEqual({ ids: [], names: [] });
    expect(() => parseSweepOutput("not json")).toThrow("no JSON");
    expect(parseSweepRun("plain output", "dropped 9 old-chan\n")).toEqual({ r: { ids: ["9"], names: ["old-chan"] }, parsed: false });
    expect(parseSweepRun('{"deletedIds":["1"],"deletedNames":["a"]}', "").parsed).toBe(true);

    expect(rejectLongChannelCreate({ method: "POST", route: "/guilds/:id/channels", timeToReset: 90_000 })).toBe(true);
    expect(rejectLongChannelCreate({ method: "GET", route: "/guilds/:id/channels", timeToReset: 90_000 })).toBe(false);
    expect(rateLimitWait(Object.assign(new Error("rl"), { name: "RateLimitError", timeToReset: 5000 }))).toBe(5000);
    expect(rateLimitWait(new Error("other"))).toBeNull();

    const dir = mkdtempSync(join(tmpdir(), "mirror-ov-"));
    try {
      const cfg = join(dir, "config.json");
      writeFileSync(cfg, JSON.stringify({ mirror: {} }));
      saveOverflowIds(["ov-1", "ov-2"], cfg, "overflow");
      saveMirrorValue("customKey", true, cfg);
      const parsed = JSON.parse(readFileSync(cfg, "utf8")) as { mirror: { overflow: string[]; customKey: boolean } };
      expect(parsed.mirror.overflow).toEqual(["ov-1", "ov-2"]);
      expect(parsed.mirror.customKey).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("cleanup loadToken, percentile, and PROTECTED pattern", () => {
    const dir = mkdtempSync(join(tmpdir(), "cleanup-tok-"));
    try {
      const f = join(dir, "bot.env");
      writeFileSync(f, 'OTHER=1\nDISCORD_BOT_TOKEN="tok-123"\n');
      expect(loadToken(f)).toBe("tok-123");
      writeFileSync(f, "OTHER=1\n");
      expect(() => loadToken(f)).toThrow("DISCORD_BOT_TOKEN missing");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    expect(percentile([], 90)).toBe(0);
    expect(percentile([10, 20, 30, 40, 50], 90)).toBe(50);
    expect(PROTECTED.test("rig-github-firstmate")).toBe(true);
    expect(PROTECTED.test("random-work-branch")).toBe(false);
  });
});
