import { describe, expect, test } from "bun:test";
import { parseMirrorEnsure, startHttp, type MirrorEnsureResult } from "../../src/http.ts";

describe("POST /mirror/ensure", () => {
  test("parseMirrorEnsure validates Herdr pane ids", () => {
    expect(parseMirrorEnsure({ pane: "wB:p2J9" })).toEqual({ pane: "wB:p2J9" });
    expect("error" in parseMirrorEnsure({})).toBe(true);
    expect("error" in parseMirrorEnsure({ pane: "bad pane" })).toBe(true);
    expect("error" in parseMirrorEnsure(null)).toBe(true);
  });

  test("endpoint validates body and returns ensure result", async () => {
    const calls: string[] = [];
    const srv = startHttp(
      {
        health: () => ({ ok: true }),
        post: async () => undefined,
        mirrorEnsure: async (pane): Promise<MirrorEnsureResult> => {
          calls.push(pane);
          return { ok: true, channelId: "1450000000968884224", threadOnly: false, synced: true, pausedUntil: 0 };
        },
      },
      0,
    );
    try {
      const base = `http://127.0.0.1:${srv.port}`;

      const badType = await fetch(`${base}/mirror/ensure`, { method: "POST", body: "{}" });
      expect(badType.status).toBe(415);

      const badBody = await fetch(`${base}/mirror/ensure`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ pane: "not-a-pane" }),
      });
      expect(badBody.status).toBe(400);

      const ok = await fetch(`${base}/mirror/ensure`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ pane: "wB:p2JW" }),
      });
      expect(ok.status).toBe(200);
      expect(await ok.json()).toEqual({
        ok: true,
        channelId: "1450000000968884224",
        threadOnly: false,
        synced: true,
        pausedUntil: 0,
      });
      expect(calls).toEqual(["wB:p2JW"]);
    } finally {
      srv.stop(true);
    }
  });
});
