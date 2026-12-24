import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { reverseArgs } from "../../src/ask/card-gate.ts";

// Card decided-line-reverse-button: ↩️ Reverse puts the card back to waiting on the new menu (q set before the action).
test("handleAutoReverse sets the card's q to the new menu, then waiting with an action", () => {
  const src = readFileSync(new URL("../../src/main.ts", import.meta.url), "utf8");
  const body = src.slice(src.indexOf("async function handleAutoReverse"), src.indexOf("async function autoDecideDigest"));
  const calls = body.indexOf("of reverseArgs(card, menuUrl, undone)");
  expect(calls).toBeGreaterThan(0);
  expect(body.indexOf("sendQuestions(")).toBeLessThan(calls);
  const [q, set] = reverseArgs("c", "https://discord.com/channels/1/2/3");
  expect(q).toEqual(["q", "c", "https://discord.com/channels/1/2/3"]);
  expect(set!.slice(0, 3)).toEqual(["set", "c", "waiting"]);
  expect(set).toContain("--action");
});
