import { describe, expect, test } from "bun:test";
import { HTTP_PORT } from "../../src/config.ts";
import { sandboxRouteAllowed, startHttp } from "../../src/http.ts";

// Card bwrap-loopback-filter: the restricted listener sandboxed jobs reach through pasta.
describe("sandbox listener", () => {
  test("route allow-list", () => {
    expect(sandboxRouteAllowed("POST", "/post")).toBe(true);
    expect(sandboxRouteAllowed("GET", "/health")).toBe(true);
    expect(sandboxRouteAllowed("GET", "/messages")).toBe(true);
    expect(sandboxRouteAllowed("POST", "/hook")).toBe(true);
    expect(sandboxRouteAllowed("GET", "/secret-drop/abcdefghijklmnopqrstuv")).toBe(true);
    for (const p of ["/incident", "/drain", "/secret-drop", "/secret-drop/abcdefghijklmnopqrstuv/close", "/secret-pickup/abcdefghijklmnopqrstuv/close", "/asks/close", "/asks/pointers/sweep", "/approvals/recommend-deny"])
      expect(sandboxRouteAllowed("POST", p)).toBe(false);
    expect(sandboxRouteAllowed("GET", "/logs")).toBe(false);
    expect(sandboxRouteAllowed("GET", "/asks/pointers/sweep")).toBe(false);
  });

  test("blocks /incident /drain /secret-drop, keeps /post and /health", async () => {
    let drained = 0;
    let incidents = 0;
    let drops = 0;
    const posted: string[] = [];
    const srv = startHttp(
      {
        post: async (_id, text) => void posted.push(text),
        health: () => ({ ok: true }),
        drain: () => (drained++, {}) as never,
        incident: async () => (incidents++, { started: true }),
        secretDrop: async () => (drops++, { error: "x" }) as never,
        resolveExtra: (ref) => (ref === "job-x" ? { id: "900000000000000001", name: "job-x" } : null),
      },
      0,
      { sandbox: true },
    );
    const call = (method: string, path: string, body?: object) =>
      globalThis.fetch(`http://127.0.0.1:${srv.port}${path}`, {
        method,
        headers: { host: `127.0.0.1:${HTTP_PORT}`, "content-type": "application/json" },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
    try {
      expect((await call("POST", "/drain", { on: true })).status).toBe(403);
      expect((await call("POST", "/incident", { unit: "x" })).status).toBe(403);
      expect((await call("POST", "/secret-drop", { name: "a", dest: "b" })).status).toBe(403);
      expect(drained + incidents + drops).toBe(0);
      expect((await call("GET", "/health")).status).toBe(200);
      const p = await call("POST", "/post", { channel: "job-x", text: "hello" });
      expect(p.status).toBe(200);
      expect(posted.length).toBe(1);
    } finally {
      srv.stop(true);
    }
  });
});
