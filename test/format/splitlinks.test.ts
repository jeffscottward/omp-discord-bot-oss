import { expect, test } from "bun:test";
import { splitLongLine, splitMessage } from "../../src/format/split.ts";
import { linkTickers } from "../../src/format/tickerlinks.ts";

// Real #trading-alerts message 1450000000595591168 (2026-11-10): the long "Check stops" line was cut
// at 1000 chars inside the LMND link, so LMND/TSEM showed as raw markdown.
const BASE = "https://remotevps-vertex.example-tailnet.ts.net:3451";
const SYMS = "AEHR, AMD, ANET, CIEN, COHR, DELL, GLW, INTC, LITE, LMND, LRCX, META, MOD, MRVL, NBIS, NFLX, NOK, NVDA, ORCL, SMCI, TSEM, TSM, VRT, VST".split(", ");

test("no masked link is split across messages", () => {
  const text = linkTickers(`Next:\nCheck stops/sizing for ${SYMS.join(", ")}; confirm breadth (RSP) before adding on strength.`, BASE);
  const chunks = splitMessage(text);
  for (const c of chunks) {
    expect(c.length).toBeLessThanOrEqual(2000);
    const stripped = c.replace(/\[[A-Z.]+\]\(<[^>\s]+>\)/g, "");
    expect(stripped).not.toMatch(/charts\?symbol|\]\(|\[[A-Z]+\]/);
  }
  for (const s of SYMS) expect(chunks.join("\n")).toContain(`[${s}](<${BASE}/charts?symbol=${s}>)`);
});

test("review edge cases: code exact, indent kept, parens URL, no blowup", () => {
  const code = "```ts\n    " + "x".repeat(1500) + "  " + "y".repeat(600) + "\n```";
  const lines = splitMessage(code).join("\n").split("\n").filter((l) => !l.startsWith("```"));
  expect(lines.join("")).toBe("    " + "x".repeat(1500) + "  " + "y".repeat(600));
  expect(splitLongLine("- " + "h".repeat(1500), 1000)[0]!.length).toBe(1000);
  const L = "[wiki](<https://en.wikipedia.org/wiki/Foo_(bar)>)";
  expect(splitLongLine("y".repeat(1001 - L.length) + L + "zzz", 1000)[1]).toStartWith(L);
  const t = Date.now();
  splitMessage("[a ".repeat(70_000));
  splitMessage("[".repeat(50_000));
  expect(Date.now() - t).toBeLessThan(2000);
});
