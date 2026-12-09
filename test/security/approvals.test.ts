import { expect, test } from "bun:test";

test("owner 2026-11-08: Deny button next to Approve; recommend-deny makes Deny green and labelled", async () => {
  const { approvalButtons } = await import("../../src/ask/approvals.ts");
  expect(approvalButtons("abc123")).toEqual([
    { id: "approve:abc123", label: "Approve abc123", style: "success" },
    { id: "deny:abc123", label: "⛔ Deny abc123", style: "danger" },
  ]);
  const r = approvalButtons("abc123", true);
  expect(r[0]).toEqual({ id: "deny:abc123", label: "⛔ Deny (Recommended) · abc123", style: "success" });
  expect(r[1]!.style).toBe("secondary");
});
