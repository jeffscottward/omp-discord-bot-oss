import { describe, expect, test } from "bun:test";
import { pauseLine } from "../../src/ops/alertpause.ts";
import { maintLine } from "../../src/ops/maintpause.ts";
import { ageless } from "../../src/board/masterqueue.ts";
import { ago } from "../../src/jobs/ompsession.ts";
import { shortAge } from "../../src/providers/shortage.ts";

const S = 1000, M = 60 * S, H = 60 * M, D = 24 * H;

describe("shortAge (owner 2026-11-14: one-letter units)", () => {
  test("seconds, minutes, hours, days, rounded down", () => {
    expect(shortAge(0)).toBe("0s");
    expect(shortAge(1 * S)).toBe("1s");
    expect(shortAge(45 * S + 900)).toBe("45s");
    expect(shortAge(5 * M + 59 * S)).toBe("5m");
    expect(shortAge(3 * H + 59 * M)).toBe("3h");
    expect(shortAge(7 * D + 23 * H)).toBe("7d");
    expect(shortAge(-5 * S)).toBe("0s");
  });
  test("ompsession ago() has no word ago", () => {
    expect(ago(1_000_000 - 5 * M, 1_000_000)).toBe("5m");
  });
});

describe("board pause notices", () => {
  const NOW = Date.UTC(2026, 10, 14, 12, 0, 0);
  test("with now: bot-computed short ages; without: Discord's live stamp", () => {
    const m = { since: new Date(NOW - 10 * M).toISOString(), reason: "Rig maintenance" };
    expect(maintLine(m, NOW)).toContain("(since 10m)");
    expect(maintLine(m)).toContain(`(since <t:${(NOW - 10 * M) / 1000}:R>)`);
    const p = { until: NOW + 2 * H, reason: "Meeting", setAt: NOW - 5 * M, by: "owner" };
    expect(pauseLine(p, NOW)).toContain("(2h left)");
    expect(pauseLine(p)).toContain(":R>)");
  });
  test("a minute tick of the pause ages alone does not count as a board change", () => {
    const board = (now: number) => ["━", "📋 head", maintLine({ since: new Date(NOW).toISOString(), reason: "x" }, now), pauseLine({ until: NOW + 3 * H, reason: "", setAt: NOW, by: "owner" }, now)].join("\n");
    expect(ageless(board(NOW + 5 * M))).toBe(ageless(board(NOW + 65 * M)));
  });
});
