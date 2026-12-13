import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startHttp } from "../../src/http.ts";

describe("POST /post outbound link validation", () => {
  const reportsRoot = mkdtempSync(join(tmpdir(), "http-linkvalidate-reports-"));
  mkdirSync(join(reportsRoot, "yt-voice-zgUVAMLCWGk"), { recursive: true });
  writeFileSync(join(reportsRoot, "yt-voice-zgUVAMLCWGk", "index.html"), "<h1>ok</h1>");

  function makeServer() {
    const posted: string[] = [];
    const srv = startHttp(
      {
        post: async (_ch, text) => {
          posted.push(text);
        },
        health: () => ({ ok: true }),
        resolveExtra: (ref) => ({ id: ref, name: ref }),
        reportsRoot,
      },
      0,
    );
    return { srv, posted, url: `http://127.0.0.1:${srv.port}/post` };
  }

  test("rejects 404 /reports/ URL and truncated Discord URL with 400 broken-link", async () => {
    const { srv, posted, url } = makeServer();
    try {
      const r1 = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          channel: "1450000000222298112",
          text: "📄 Report: https://omarchy-rig.example-tailnet.ts.net/reports/yt-voic",
        }),
      });
      expect(r1.status).toBe(400);
      const j1 = (await r1.json()) as { error: string; broken: { reason: string }[] };
      expect(j1.error).toBe("broken-link");
      expect(j1.broken[0]?.reason).toBe("missing-local-report");

      const r2 = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          channel: "1450000000222298112",
          text: "See https://discord.com/channels/1450000000008388608/1450000000222298112/1581",
        }),
      });
      expect(r2.status).toBe(400);
      const j2 = (await r2.json()) as { error: string; broken: { reason: string }[] };
      expect(j2.error).toBe("broken-link");
      expect(j2.broken[0]?.reason).toBe("truncated-discord-url");
      expect(posted.length).toBe(0);
    } finally {
      srv.stop(true);
    }
  });

  test("allows valid report URL, skipLinkCheck:true, and rejects non-boolean skipLinkCheck", async () => {
    const { srv, posted, url } = makeServer();
    try {
      const rOk = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          channel: "1450000000222298112",
          text: "📄 Report: https://omarchy-rig.example-tailnet.ts.net/reports/yt-voice-zgUVAMLCWGk/",
        }),
      });
      expect(rOk.status).toBe(200);

      const rBadType = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          channel: "1450000000222298112",
          text: "hello",
          skipLinkCheck: "yes",
        }),
      });
      expect(rBadType.status).toBe(400);

      const rSkip = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          channel: "1450000000222298112",
          text: "Debug note: https://omarchy-rig.example-tailnet.ts.net/reports/yt-voic",
          skipLinkCheck: true,
        }),
      });
      expect(rSkip.status).toBe(200);
      expect(posted.length).toBe(2);
    } finally {
      srv.stop(true);
    }
  });
});
