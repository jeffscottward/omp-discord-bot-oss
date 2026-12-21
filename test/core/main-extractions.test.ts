import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { blindsRows, BLINDS_PREFIX, handleBlindsButton } from "../../src/main/blinds.ts";
import { buildHelpText, RSVC_PREFIX, STAT_COMMANDS } from "../../src/main/menus.ts";
import { resolveSecretDropOrigin } from "../../src/main/pickup-messages.ts";
import { holdTracks, isVoicePickCustomId, spokenQuestion } from "../../src/main/voice-helpers.ts";

describe("src/main/* extracted domain modules (P0-2)", () => {
  test("blindsRows renders open/stop/close/my buttons with target customIds", () => {
    const rows = blindsRows("office");
    expect(rows).toHaveLength(1);
    const ids = rows[0]!.components.map((c) => {
      const json = c.toJSON();
      return "custom_id" in json ? json.custom_id : undefined;
    });
    expect(ids).toEqual([
      `${BLINDS_PREFIX}open:office`,
      `${BLINDS_PREFIX}stop:office`,
      `${BLINDS_PREFIX}close:office`,
      `${BLINDS_PREFIX}my:office`,
    ]);
  });

  test("handleBlindsButton ignores non-owner and updates reply for owner", async () => {
    const edits: unknown[] = [];
    const logs: string[] = [];
    const fakeInteraction = (userId: string) => ({
      user: { id: userId },
      customId: `${BLINDS_PREFIX}open:office`,
      deferUpdate: async () => {},
      editReply: async (payload: unknown) => {
        edits.push(payload);
      },
    });
    await handleBlindsButton(fakeInteraction("someone-else") as never, {
      ownerId: "owner-1",
      log: (m) => logs.push(m),
    });
    expect(edits).toEqual([]);

    await handleBlindsButton(fakeInteraction("owner-1") as never, {
      ownerId: "owner-1",
      log: (m) => logs.push(m),
      blindsFn: async () => "Blinds online",
      blindsActFn: async (a, t) => `sent ${a} to ${t}`,
      blindsEtaFn: () => 5,
    });
    expect(edits).toHaveLength(2);
    expect(logs).toEqual(["/blinds open office: sent open to office"]);
  });

  test("spokenQuestion formats multi-question and single-question prompts", () => {
    const q1 = { id: "a", question: "Pick one?", options: ["Alpha", "Beta"], multi: false };
    const q2 = { id: "b", question: "Pick many?", options: ["X", "Y"], multi: true };
    expect(spokenQuestion({ questions: [q1], qi: 0 })).toBe("Pick one? 1. Alpha. 2. Beta.");
    expect(spokenQuestion({ questions: [q1, q2], qi: 1 })).toBe("Question 2 of 2. Pick many? 1. X. 2. Y. You can say more than one number.");
  });

  test("holdTracks lists only finalized .ogg files and ignores .tmp/.part", () => {
    const dir = mkdtempSync(join(tmpdir(), "holdtracks-"));
    try {
      const ready = join(dir, "hold-music", "ready");
      mkdirSync(ready, { recursive: true });
      writeFileSync(join(ready, "track1.ogg"), "ok");
      writeFileSync(join(ready, "track2.tmp.ogg"), "skip");
      writeFileSync(join(ready, "track3.part.ogg"), "skip");
      writeFileSync(join(ready, "readme.txt"), "skip");
      expect(holdTracks(dir)).toEqual([join(ready, "track1.ogg")]);
      expect(holdTracks(join(dir, "missing"))).toEqual([]);
      expect(isVoicePickCustomId("voice-set:abc")).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("buildHelpText respects commandEnabled filter and resolveSecretDropOrigin validates URLs", () => {
    expect(STAT_COMMANDS.some((c) => c.name === "blinds")).toBe(true);
    expect(RSVC_PREFIX).toBe("rsvc:");
    const text = buildHelpText((name) => name === "help" || name === "models", []);
    expect(text).toContain("`/help`");
    expect(text).toContain("`/models`");
    expect(text).not.toContain("`/blinds");

    expect(resolveSecretDropOrigin("https://omarchy-rig.example-tailnet.ts.net/firstmate/")).toBe(
      "https://omarchy-rig.example-tailnet.ts.net",
    );
    expect(resolveSecretDropOrigin("not-a-url")).toBe("");
    expect(resolveSecretDropOrigin(undefined)).toBe("");
  });
});
