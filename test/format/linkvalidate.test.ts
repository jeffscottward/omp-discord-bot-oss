import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  isTruncatedDiscordUrl,
  resolveLocalReportPath,
  validateLocalReportUrl,
  validateOutboundLinks,
} from "../../src/format/linkvalidate.ts";

describe("isTruncatedDiscordUrl", () => {
  test("accepts valid 3-segment and 2-segment Discord URLs including @me, ptb, canary, query/hash", () => {
    expect(
      isTruncatedDiscordUrl("https://discord.com/channels/1450000000008388608/1450000000222298112/1450000001438646272"),
    ).toBe(false);
    expect(
      isTruncatedDiscordUrl("https://discord.com/channels/1450000000008388608/1450000000222298112"),
    ).toBe(false);
    expect(
      isTruncatedDiscordUrl("https://discord.com/channels/@me/1450000000222298112/1450000001438646272"),
    ).toBe(false);
    expect(
      isTruncatedDiscordUrl("https://ptb.discord.com/channels/1450000000008388608/1450000000222298112/1450000001438646272?foo=1#bar"),
    ).toBe(false);
    expect(
      isTruncatedDiscordUrl("https://canary.discordapp.com/channels/1450000000008388608/1450000000222298112"),
    ).toBe(false);
    expect(isTruncatedDiscordUrl("https://github.com/owner/omp-discord-bot/pull/123")).toBe(false);
  });

  test("flags truncated Discord channel/message snowflakes", () => {
    expect(
      isTruncatedDiscordUrl("https://discord.com/channels/1450000000008388608/1450000000222298112/1581"),
    ).toBe(true);
    expect(isTruncatedDiscordUrl("https://discord.com/channels/1450000000008388608/15657")).toBe(true);
    expect(isTruncatedDiscordUrl("https://discord.com/channels/1511/1450000000222298112")).toBe(true);
    expect(isTruncatedDiscordUrl("https://discord.com/channels/@me/15657/1581")).toBe(true);
  });
});

describe("validateLocalReportUrl & validateOutboundLinks", () => {
  const root = mkdtempSync(join(tmpdir(), "linkvalidate-reports-"));
  mkdirSync(join(root, "yt-voice-zgUVAMLCWGk"), { recursive: true });
  writeFileSync(join(root, "yt-voice-zgUVAMLCWGk", "index.html"), "<h1>ok</h1>");
  mkdirSync(join(root, "tables"), { recursive: true });

  test("passes existing report directories and files, fails 404 truncated report", () => {
    const ok = validateLocalReportUrl(
      "https://omarchy-rig.example-tailnet.ts.net/reports/yt-voice-zgUVAMLCWGk/",
      { reportsRoot: root },
    );
    expect(ok.ok).toBe(true);

    const okDir = validateLocalReportUrl("http://127.0.0.1:8791/reports/tables/", { reportsRoot: root });
    expect(okDir.ok).toBe(true);

    const bad = validateLocalReportUrl(
      "https://omarchy-rig.example-tailnet.ts.net/reports/yt-voic",
      { reportsRoot: root },
    );
    expect(bad.ok).toBe(false);
    expect(bad.reason).toBe("missing-local-report");
  });

  test("allows dynamic /reports/firstmate routes and ignores non-default ports", () => {
    expect(
      validateLocalReportUrl(
        "https://omarchy-rig.example-tailnet.ts.net/reports/firstmate/?item=foo#top",
        { reportsRoot: root },
      ).ok,
    ).toBe(true);
    expect(
      resolveLocalReportPath("https://omarchy-rig.example-tailnet.ts.net:8446/reports/anything", root),
    ).toBeNull();
  });

  test("rejects path traversal and malformed percent-encoding", () => {
    const trav = validateLocalReportUrl(
      "https://omarchy-rig.example-tailnet.ts.net/reports/%2e%2e/secret.txt",
      { reportsRoot: root },
    );
    expect(trav.ok).toBe(false);
    expect(trav.reason).toBe("invalid-report-path");

    const badEnc = validateLocalReportUrl(
      "https://omarchy-rig.example-tailnet.ts.net/reports/%E0%A4%A",
      { reportsRoot: root },
    );
    expect(badEnc.ok).toBe(false);
    expect(badEnc.reason).toBe("invalid-report-path");
  });

  test("skips local fs check when reportsRoot does not exist", () => {
    const res = validateLocalReportUrl(
      "https://omarchy-rig.example-tailnet.ts.net/reports/nonexistent-in-ci/",
      { reportsRoot: join(root, "does-not-exist") },
    );
    expect(res.ok).toBe(true);
  });

  test("validateOutboundLinks catches both broken report and truncated Discord URL in prose/markdown/backticks", () => {
    const text = [
      "Report: [voice](<https://omarchy-rig.example-tailnet.ts.net/reports/yt-voic>).",
      "Good: https://omarchy-rig.example-tailnet.ts.net/reports/yt-voice-zgUVAMLCWGk/",
      "Msg: `https://discord.com/channels/1450000000008388608/1450000000222298112/1581`",
    ].join("\n");
    const res = validateOutboundLinks(text, { reportsRoot: root });
    expect(res.ok).toBe(false);
    expect(res.broken.map((b) => b.reason).sort()).toEqual([
      "missing-local-report",
      "truncated-discord-url",
    ]);
  });

  test("strips trailing ! and markdown bold/italic/strikethrough around valid URLs", () => {
    const text = [
      "Report ready: https://omarchy-rig.example-tailnet.ts.net/reports/yt-voice-zgUVAMLCWGk/!",
      "**https://discord.com/channels/1450000000008388608/1450000000222298112/1450000001438646272**",
      "~~https://omarchy-rig.example-tailnet.ts.net/reports/yt-voice-zgUVAMLCWGk/~~",
    ].join("\n");
    const res = validateOutboundLinks(text, { reportsRoot: root });
    expect(res.ok).toBe(true);
    expect(res.broken).toEqual([]);
  });

  test("rejects /reports/firstmate/%2e%2e traversal and escape attempts", () => {
    const esc = validateLocalReportUrl(
      "https://omarchy-rig.example-tailnet.ts.net/reports/firstmate/%2e%2e/%2e%2e/etc/passwd",
      { reportsRoot: root },
    );
    expect(esc.ok).toBe(false);
    expect(esc.reason).toBe("invalid-report-path");

    const sibling = validateLocalReportUrl(
      "https://omarchy-rig.example-tailnet.ts.net/reports/firstmate/%2e%2e/yt-voic",
      { reportsRoot: root },
    );
    expect(sibling.ok).toBe(false);
    expect(sibling.reason).toBe("missing-local-report");
  });

  test("catches single-segment and empty truncated Discord channel URLs", () => {
    expect(isTruncatedDiscordUrl("https://discord.com/channels/")).toBe(true);
    expect(isTruncatedDiscordUrl("https://discord.com/channels/1511")).toBe(true);
    expect(isTruncatedDiscordUrl("https://discord.com/channels/1450000000008388608")).toBe(true);
    expect(isTruncatedDiscordUrl("https://discord.com/channels/1450000000008388608/")).toBe(true);
    expect(isTruncatedDiscordUrl("https://discord.com/channels/@me")).toBe(false);
  });
});
