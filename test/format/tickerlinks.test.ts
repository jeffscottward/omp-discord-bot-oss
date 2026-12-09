import { describe, expect, test } from "bun:test";
import { linkTickers, tickerUrl } from "../../src/format/tickerlinks.ts";
import { prepareOutbound } from "../../src/format/outbound.ts";

// Real #trading-alerts messages from 2026-10-22 (no account data in them).
const FX: Record<string, string> = {
  "rally": "📈 **Market · Rig · alert**\n📈 RALLY ALERT (2 names)\n\nCRWD $238.32\n   +7.7% vs 20d low\nVST $140.18\n   +5.1% vs 20d low\n\nNext:\nCheck stops/sizing for CRWD, VST; confirm breadth (RSP) before adding on strength.",
  "drop": "🚨 **Market · Rig · alert**\n🔻 DROP ALERT (4 names)\n\nBE $214.66\n   -29.0% vs 20d high\nWULF $11.13\n   today -12.8%\nPortfolio\n   today -8.3%\nORCL $124.29\n   today -3.7%\n\nNext:\nCheck stops/sizing for BE, ORCL, WULF; confirm breadth (RSP) before adding to the dip.",
  "heartbeat": "📈 **Market · Rig · heartbeat**\n🟡 Exit urgency 30% WATCH\n\n🕒 15:35 ET\nSPY -1.4% │ QQQ -3.0% │ VIX 19.7 (+18%)\n\nWarning signs 1/3:\n   Breadth narrow (RSP +0.5%) │ 10Y 4.95% falling │ NVDA below prior close\n\nPortfolio today -8.3% │ -24.3% vs 20d high\nBest PANW +2.9% │ Worst MTSI -15.8%"
};
const B = "https://vertex.example.ts.net:3451";
const L = (t: string) => `[${t}](<${B}/charts?symbol=${t}>)`;

describe("linkTickers", () => {
  test("rally alert: price lines and stops list", () => {
    const out = linkTickers(FX.rally!, B);
    expect(out).toContain(`${L("CRWD")} $238.32`);
    expect(out).toContain(`${L("VST")} $140.18`);
    expect(out).toContain(`Check stops/sizing for ${L("CRWD")}, ${L("VST")};`);
    expect(out).toContain("confirm breadth (RSP)");
    expect(out).not.toContain("[ALERT]");
  });
  test("drop alert: Portfolio and Next stay plain", () => {
    const out = linkTickers(FX.drop!, B);
    expect(out).toContain(`${L("BE")} $214.66`);
    expect(out).toContain("\nPortfolio\n");
    expect(out).toContain("\nNext:\n");
    expect(out).toContain(`${L("BE")}, ${L("ORCL")}, ${L("WULF")};`);
  });
  test("heartbeat has no ticker+price lines: unchanged", () => {
    expect(linkTickers(FX.heartbeat!, B)).toBe(FX.heartbeat!);
  });
  test("code blocks untouched; empty base is a no-op", () => {
    const code = "```\nCRWD $1\n```\n`MU $2`";
    expect(linkTickers(code, B)).toBe(code);
    expect(linkTickers(FX.rally!, "")).toBe(FX.rally!);
  });
  test("swing list: ticker + grade + price (real 2026-10-22 message)", () => {
    const swing = "LONG\nHAS A+ $117.23 breakout │ +2.8% 1d\n  ↳ Closed above 20-bar high at $114.05\nP B+ $130.96 bear flag\nSHORT\nTrade? 30/100 NO";
    const out = linkTickers(swing, B);
    expect(out).toContain(`${L("HAS")} A+ $117.23`);
    expect(out).toContain(`${L("P")} B+ $130.96`);
    expect(out.startsWith("LONG\n")).toBe(true);
    expect(out).toContain("\nSHORT\n");
  });
  test("class suffix and trailing slash", () => {
    expect(tickerUrl(B + "/", "BRK.B")).toBe(`${B}/charts?symbol=BRK.B`);
    expect(linkTickers("BRK.B $500.10", B)).toBe(`${L("BRK.B")} $500.10`);
  });
  test("links survive the outbound filter and fit 2000 chars", () => {
    const out = prepareOutbound(linkTickers(FX.drop!, B));
    expect(out.messages.map((m) => m.content).join("")).toContain(L("ORCL"));
    for (const m of out.messages) expect(m.content.length).toBeLessThanOrEqual(2000);
  });
});
