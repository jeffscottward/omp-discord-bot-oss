import { expect, test } from "bun:test";
import { formatResolvedPointer, pointerIsStale, pointerTargets } from "../../src/ask/asklink.ts";

test("formatResolvedPointer: transforms open question pointer for answered and closed", () => {
  const line = "❓ Open question in <#1450000000239075328>: Approve PR #568 → https://discord.com/channels/1450000000012582912/1450000000239075328/1450000001337982976";
  const answered = formatResolvedPointer(line, "answered");
  expect(answered).toBe("✅ Answered in <#1450000000239075328>: Approve PR #568 → https://discord.com/channels/1450000000012582912/1450000000239075328/1450000001337982976");
  const closed = formatResolvedPointer(line, "closed");
  expect(closed).toBe("✅ Closed in <#1450000000239075328>: Approve PR #568 → https://discord.com/channels/1450000000012582912/1450000000239075328/1450000001337982976");
});

test("formatResolvedPointer: transforms still waiting pointer and is idempotent", () => {
  const line = "⏳ Still waiting: https://discord.com/channels/1/2/3";
  const answered = formatResolvedPointer(line, "answered");
  expect(answered).toBe("✅ Answered: https://discord.com/channels/1/2/3");
  expect(formatResolvedPointer(answered!, "answered")).toBe(answered);
  expect(formatResolvedPointer(answered!, "closed")).toBe(answered);

  const closed = formatResolvedPointer(line, "closed");
  expect(closed).toBe("✅ Closed: https://discord.com/channels/1/2/3");
  expect(formatResolvedPointer(closed!, "answered")).toBe(closed);
});

test("formatResolvedPointer: returns null for non-pointer text", () => {
  expect(formatResolvedPointer("Hello world")).toBeNull();
  expect(formatResolvedPointer("🔔 Needs you: something")).toBeNull();
});

test("pointerTargets and pointerIsStale: ignores already-resolved lines", () => {
  const open = "❓ Open question in <#1>: Title → https://discord.com/channels/1/2/3";
  const targets = pointerTargets(open);
  expect(targets).toEqual(["3"]);
  expect(pointerIsStale(targets!, (id) => id === "3")).toBe(true);
  expect(pointerTargets(formatResolvedPointer(open, "answered")!)).toBeNull();
});
