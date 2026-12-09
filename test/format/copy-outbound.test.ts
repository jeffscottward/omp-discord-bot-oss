import { describe, expect, test } from "bun:test";
import { startHttp } from "../../src/http.ts";
import { prepareCopy, prepareOutbound } from "../../src/format/outbound.ts";

describe("prepareCopy (owner 2026-10-19 copy-ready messages)", () => {
  test("keeps URLs exactly as written (no [host ↗](<url>) rewrite)", () => {
    const t = "/watch url:https://archive.org/download/BigBuckBunny_124/Content/big_buck_bunny_720p_surround.mp4";
    expect(prepareCopy(t)).toEqual({ content: t, hits: {} });
  });
  test("keeps backticked URLs and single-URL fenced blocks untouched for copy: true", () => {
    const inline = "`https://omarchy-rig.example-tailnet.ts.net/reports/foo/`";
    const fenced = "```\nhttps://omarchy-rig.example-tailnet.ts.net/reports/foo/\n```";
    expect(prepareCopy(inline)).toEqual({ content: inline, hits: {} });
    expect(prepareCopy(fenced)).toEqual({ content: fenced, hits: {} });
  });
  test("/post with copy: true preserves backticked URL while normal /post unwraps it", async () => {
    const delivered: { content: string; copy: boolean }[] = [];
    const srv = startHttp(
      {
        post: async (_id, text, _files, opts) => {
          if (opts?.copy) {
            const out = prepareCopy(text);
            if ("error" in out) throw new Error(out.error);
            delivered.push({ content: out.content, copy: true });
            return;
          }
          const out = prepareOutbound(text);
          delivered.push({ content: out.messages.map((m) => m.content).join("\n"), copy: false });
        },
        health: () => ({ ok: true }),
        resolveExtra: (ref) => (ref === "job-links" ? { id: "900000000000000099", name: "job-links" } : null),
      },
      0,
    );
    const url = "https://omarchy-rig.example-tailnet.ts.net/reports/foo/";
    const post = (body: object) =>
      globalThis.fetch(`http://127.0.0.1:${srv.port}/post`, {
        method: "POST",
        headers: { host: `127.0.0.1:${srv.port}`, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    try {
      const rCopy = await post({ channel: "job-links", text: `\`${url}\``, copy: true });
      expect(rCopy.status).toBe(200);
      const rNormal = await post({ channel: "job-links", text: `Report: \`${url}\`` });
      expect(rNormal.status).toBe(200);
      expect(delivered).toEqual([
        { content: `\`${url}\``, copy: true },
        { content: `Report: [omarchy-rig.example-tailnet.ts.net/foo ↗](<${url}>)`, copy: false },
      ]);
    } finally {
      srv.stop(true);
    }
  });
  test("still redacts secrets", () => {
    const r = prepareCopy("token ghp_" + "a".repeat(36));
    expect("content" in r && r.content.includes("a".repeat(36))).toBe(false);
  });
  test("rejects empty or too-long text", () => {
    expect(prepareCopy("   ")).toHaveProperty("error");
    expect(prepareCopy("x".repeat(2001))).toHaveProperty("error");
  });
});
