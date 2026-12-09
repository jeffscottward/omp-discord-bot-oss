import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

// Card decided-line-reverse-button: ↩️ Reverse puts the card back to waiting on the new menu (q set before the action).
test("handleAutoReverse sets the card's q to the new menu, then waiting with an action", () => {
  const src = readFileSync(new URL("../../src/main.ts", import.meta.url), "utf8");
  const body = src.slice(src.indexOf("async function handleAutoReverse"), src.indexOf("async function autoDecideDigest"));
  const q = body.indexOf('["q", card, menuUrl]');
  const w = body.indexOf('["set", card, "waiting"');
  expect(q).toBeGreaterThan(0);
  expect(w).toBeGreaterThan(q);
  expect(body.indexOf("sendQuestions(")).toBeLessThan(q);
});
