import { expect, test } from "bun:test";
import { cardRows, reasonChip, rowLine, type FmCard, type Receipt } from "../../src/board/masterqueue.ts";
import { needsYouGroup, setOwnerStepSource, type FmItem } from "../../src/board/needsyou.ts";

const Q = "https://discord.com/channels/1/2/333";
const base = { open: [], byId: new Map(), dash: "", parked: false, reason: "" };

test("ux-owner-row-action: 🙋 you only with an open menu", () => {
  expect(reasonChip({ ...base, qUrl: Q })).toBe(`🙋 [you](<${Q}>)`);
  // a reason that mentions the owner, with no menu, is not shown as on-owner
  const c = reasonChip({ ...base, qUrl: "", reason: "needs owner approval" });
  expect(c).not.toContain("🙋");
  expect(c).toMatchSnapshot();
  expect(reasonChip({ ...base, qUrl: "", reason: "needs an API token" })).toBe("⛔ blocked");
  // with a provider, a dead (answered/closed) question link is no 🙋 row: masterqueue passes qUrl "" then
});

test("ux-owner-row-action: blocked receipt src without an open menu is no owner row", () => {
  const it = { id: "x", s: "blocked", src: Q, n: "🧾 Receipt blocked: q" } as FmItem;
  setOwnerStepSource(() => new Set(["333"]));
  expect(needsYouGroup(it)).toBe("blocked");
  setOwnerStepSource(() => new Set());
  expect(needsYouGroup(it)).toBeNull();
  expect(needsYouGroup({ ...it, src: undefined, q: Q })).toBeNull();
  setOwnerStepSource(null);
});

// Advisory 2026-11-13: a blocked receipt whose summary asks the owner ("Needs your approval …") must not reach the
// board as an owner-directed row when the card's q is no open menu. The rendered line shows only the neutral chip.
test("ux-owner-row-action: blocked row with owner wording and no open menu renders neutral", () => {
  const now = Date.parse("2026-11-13T12:00:00Z");
  const card: FmCard = { id: "x", t: "Some card", s: "partial", q: Q };
  const receipts = new Map<string, Receipt>([["x", { result: "blocked", tsMs: now - 60_000, summary: "Needs your approval for the deploy. Details follow." }]]);
  const line = (steps: Set<string>) => {
    setOwnerStepSource(() => steps);
    const [row] = cardRows([card], receipts, now, "https://dash/");
    return row ? rowLine(row, now) : "";
  };
  const dead = line(new Set());
  expect(dead).not.toMatch(/🙋|🔑|your approval|question/);
  expect(dead).toMatchSnapshot();
  expect(line(new Set(["333"]))).toContain(`🙋 [you](<${Q}>)`);
  setOwnerStepSource(null);
});
