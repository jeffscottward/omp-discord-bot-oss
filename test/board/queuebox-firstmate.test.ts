import { expect, test } from "bun:test";
import { queueBoxAllowed } from "../../src/board/masterqueue.ts";

test("no per-message Queue box in the FIRSTMATE channel; other channels keep it", () => {
  expect(queueBoxAllowed("1450000000029360128", "1450000000029360128")).toBe(false);
  expect(queueBoxAllowed("123", "1450000000029360128")).toBe(true);
  expect(queueBoxAllowed("123", undefined)).toBe(true);
});
