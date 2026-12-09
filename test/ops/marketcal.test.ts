import { describe, expect, test } from "bun:test";
import { cardTimeGate } from "../../src/board/mainblocker.ts";
import { closeMin, EARLY_CLOSE_MIN, marketHours, readCalendar, serviceStartOk, windowOpen } from "../../src/ops/marketcal.ts";

// Card flow-unblock-engine (owner 2026-11-26): same cases as scripts/test_fm_gates_market.py, same table
// (config/nyse-calendar.json).
/** Epoch ms of an ET wall time (offset -05:00 EST unless given). */
const et = (s: string, off = "-05:00") => Date.parse(`${s}${off}`);

describe("NYSE calendar", () => {
  test("table covers next year and early closes are not holidays", () => {
    const t = readCalendar();
    for (const y of [2025, 2026, 2027, 2028]) expect(t.years).toContain(y); // fixed years: no date-bound CI failure
    expect([...t.early].filter((d) => t.holidays.has(d))).toEqual([]);
  });
  test("known days", () => {
    expect(closeMin("2026-11-26", 3)).toBeNull();
    expect(closeMin("2026-11-27", 4)).toBe(EARLY_CLOSE_MIN);
    expect(closeMin("2025-01-09", 3)).toBeNull();
    expect(closeMin("2035-11-22", 3)).toBe(16 * 60); // outside the table: a 16:00 trading day
  });
  test("unreadable table fails closed", () => {
    const empty = readCalendar("/nonexistent/nyse.json");
    expect(marketHours(et("2026-11-26T11:00"), empty)).toBe(true);
    expect(serviceStartOk(et("2026-11-26T11:00"), empty)).toBe(false);
  });
  test("market hours and windows", () => {
    expect(marketHours(et("2026-11-26T11:00"))).toBe(false); // Thanksgiving
    expect(marketHours(et("2026-11-27T12:59"))).toBe(true);
    expect(marketHours(et("2026-11-27T13:00"))).toBe(false); // early close
    expect(marketHours(et("2026-11-30T08:29"))).toBe(false);
    expect(marketHours(et("2026-11-30T08:30"))).toBe(true);
    expect(serviceStartOk(et("2026-11-26T12:05"))).toBe(true);
    expect(serviceStartOk(et("2026-11-27T02:00"))).toBe(false); // first morning after the holiday
    expect(serviceStartOk(et("2026-11-30T02:00"))).toBe(false); // Monday morning
    expect(serviceStartOk(et("2026-12-01T02:00"))).toBe(true);
    expect(serviceStartOk(et("2026-12-01T07:36"))).toBe(false);
    expect(serviceStartOk(et("2026-01-20T02:00"))).toBe(false); // Tuesday after MLK Day
    expect(windowOpen("market-closed", et("2026-04-03T10:00", "-04:00"))).toBe(true); // Good Friday
    expect(windowOpen("market-closed", et("2026-11-30T09:00"))).toBe(false);
    expect(windowOpen("nope", et("2026-11-26T12:00"))).toBe(false);
  });
  test("board time gate: holiday has none, early close says 13:00", () => {
    const card = { id: "c", s: "planned", risk: "service-deploy" };
    expect(cardTimeGate(card, et("2026-11-26T12:05"))).toBeUndefined();
    expect(cardTimeGate(card, et("2026-11-27T10:00"))).toEqual({ icon: "⏰", label: "next 13:00 ET" });
    expect(cardTimeGate({ id: "m", s: "planned", window: "market-closed" }, et("2026-11-30T10:00"))).toEqual({ icon: "⏰", label: "next 16:00 ET" });
  });
});
