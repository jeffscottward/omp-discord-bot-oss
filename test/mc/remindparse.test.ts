import { describe, expect, test } from "bun:test";
import { onCalendar, parseReminder } from "../../src/ops/remindparse.ts";

// Thu 2026-10-15 21:15:00 local time
const NOW = new Date(2026, 9, 15, 21, 15, 0);
const ok = (s: string) => {
  const r = parseReminder(s, NOW);
  if (!r.ok) throw new Error(r.error);
  return { at: onCalendar(r.when), msg: r.message };
};

describe("/remind free text (owner 2026-10-15)", () => {
  test("relative times keep the current clock time", () => {
    expect(ok("in 2 hours call mom")).toEqual({ at: "2026-10-15 23:15:00", msg: "Call mom" });
    expect(ok("call mom in 45 minutes")).toEqual({ at: "2026-10-15 22:00:00", msg: "Call mom" });
    expect(ok("in 1h30m stretch")).toEqual({ at: "2026-10-15 22:45:00", msg: "Stretch" });
    expect(ok("in 3 days renew copytrade")).toEqual({ at: "2026-10-18 21:15:00", msg: "Renew copytrade" });
    expect(ok("in 3 hours bot self-test")).toEqual({ at: "2026-10-16 00:15:00", msg: "Bot self-test" });
    expect(ok("in 2 weeks review repos").at).toBe("2026-10-29 21:15:00");
  });
  test("clock times and dates; a date alone means 09:00; past clock time means tomorrow", () => {
    expect(ok("remind me tomorrow at 9am to pay rent")).toEqual({ at: "2026-10-16 09:00:00", msg: "Pay rent" });
    expect(ok("tomorrow take out trash")).toEqual({ at: "2026-10-16 09:00:00", msg: "Take out trash" });
    expect(ok("at 5pm check oven")).toEqual({ at: "2026-10-16 17:00:00", msg: "Check oven" });
    expect(ok("next friday noon dentist").at).toBe("2026-10-23 12:00:00");
    expect(ok("Oct 20 at 3:15pm call the bank")).toEqual({ at: "2026-10-20 15:15:00", msg: "Call the bank" });
  });
  test("no message gives a plain label; errors are explained", () => {
    expect(ok("in 10 minutes").msg).toBe("Reminder");
    const none = parseReminder("call mom", NOW);
    expect(none.ok).toBe(false);
    expect(parseReminder("in 2 years do taxes", NOW).ok).toBe(false);
    expect(parseReminder("   ", NOW).ok).toBe(false);
  });
});
