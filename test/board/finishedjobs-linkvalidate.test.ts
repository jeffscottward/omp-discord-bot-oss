import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { extractDeliverableLinks, formatFinishedJobReport } from "../../src/board/finishedjobs.ts";
import type { BrokenLink } from "../../src/format/linkvalidate.ts";

describe("finishedjobs link validation", () => {
  const reportsRoot = mkdtempSync(join(tmpdir(), "finishedjobs-linkvalidate-"));
  mkdirSync(join(reportsRoot, "yt-voice-zgUVAMLCWGk"), { recursive: true });
  writeFileSync(join(reportsRoot, "yt-voice-zgUVAMLCWGk", "index.html"), "<h1>ok</h1>");

  test("omits 404 /reports/ links and truncated Discord URLs while preserving valid ones", () => {
    const omitted: BrokenLink[] = [];
    const card = {
      id: "yt-voice-test",
      t: "Extract voice",
      l: "https://omarchy-rig.example-tailnet.ts.net/reports/yt-voic",
      src: "https://discord.com/channels/1450000000008388608/1450000000268435456/1581",
      answers: [
        {
          summary: "Done",
          links: [
            "https://omarchy-rig.example-tailnet.ts.net/reports/yt-voic",
            "https://omarchy-rig.example-tailnet.ts.net/reports/yt-voice-zgUVAMLCWGk/",
            "https://discord.com/channels/1450000000008388608/1450000000268435456/1581",
          ],
        },
      ],
    };

    const links = extractDeliverableLinks(card, undefined, {
      reportsRoot,
      onOmittedLink: (b) => omitted.push(b),
    });
    expect(links).toEqual([
      "https://omarchy-rig.example-tailnet.ts.net/reports/yt-voice-zgUVAMLCWGk/",
    ]);
    expect(omitted.some((b) => b.reason === "truncated-discord-url")).toBe(true);

    const omittedFmt: BrokenLink[] = [];
    const msg = formatFinishedJobReport(card, {
      reportsRoot,
      onOmittedLink: (b) => omittedFmt.push(b),
    });
    expect(msg).toContain("https://omarchy-rig.example-tailnet.ts.net/reports/yt-voice-zgUVAMLCWGk/");
    expect(msg).not.toContain("/reports/yt-voic\n");
    expect(msg).not.toContain("/1581");
    expect(omittedFmt.some((b) => b.reason === "truncated-discord-url")).toBe(true);
  });

  test("omits standalone missing-local-report URL with no matching prefix sibling", () => {
    const omitted: BrokenLink[] = [];
    const card = {
      id: "standalone-missing-report",
      t: "Standalone missing report",
      answers: [
        {
          summary: "Done",
          links: [
            "https://omarchy-rig.example-tailnet.ts.net/reports/nonexistent-report/",
          ],
        },
      ],
    };
    const links = extractDeliverableLinks(card, undefined, {
      reportsRoot,
      onOmittedLink: (b) => omitted.push(b),
    });
    expect(links).toEqual([]);
    expect(omitted.some((b) => b.reason === "missing-local-report")).toBe(true);
  });
});
