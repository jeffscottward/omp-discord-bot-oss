import { describe, expect, test } from "bun:test";
import { messageProvenance, speakerId, turnSource } from "../../src/security/policy.ts";
import { OWNER_ID } from "../../src/config.ts";

const BOT = "1450000000020971520";
describe("bot-author-verify", () => {
  test("bot/app id author is not the owner", () => {
    expect(turnSource(BOT)).toEqual({ kind: "bridge", reason: `unverified author id ${BOT}` });
    expect(messageProvenance({ authorId: BOT, isBot: true, isWebhook: false, isSystem: false, botUserId: BOT })).toBe("bridge");
  });
  test("relayed owner voice shows the original owner id", () => {
    const relays = new Map([["posted1", OWNER_ID]]);
    const id = speakerId("posted1", BOT, relays);
    expect(id).toBe(OWNER_ID);
    expect(turnSource(id)).toEqual({ kind: "owner", authorId: OWNER_ID });
  });
  test("unknown relay speaker is unverified", () => {
    expect(turnSource(speakerId("x", BOT, new Map())).kind).toBe("bridge");
    expect(turnSource(undefined).kind).toBe("bridge");
  });
  test("webhook is not the owner", () => {
    expect(messageProvenance({ authorId: OWNER_ID, isBot: false, isWebhook: true, isSystem: false, botUserId: BOT })).not.toBe("owner");
    expect(messageProvenance({ authorId: "999", isBot: true, isWebhook: true, isSystem: false, botUserId: BOT })).not.toBe("owner");
  });
});
