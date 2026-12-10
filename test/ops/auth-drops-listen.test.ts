// Card fm-12h-triage (owner 2026-11-29): the owner's replies in #🔐-auth-drops (text, screenshots, voice) reach the
// agent that posted the sign-in. Poster records come from /post and /secret-drop (pane/card); routing is pure.
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AuthDropPosters,
  authDropNoteLine,
  authDropTarget,
  authDropTurnText,
  MAX_POSTERS,
  maskCodes,
  pickPoster,
  POSTER_TTL_MS,
  posterOf,
  RECENT_MS,
  type AuthPoster,
} from "../../src/security/authdrops.ts";
import { HTTP_PORT } from "../../src/config.ts";
import { startHttp } from "../../src/http.ts";
import { buildSecretDropBody } from "../../scripts/secret-drop.ts";

const FM = "1450000000025165824";
const AD = "1450000001015021568";
const M1 = "1450000001140850688";
const M2 = "1450000001145044992";

describe("posterOf", () => {
  test("keeps only valid pane, card and machine; no job named = empty (FIRSTMATE)", () => {
    expect(posterOf({ pane: "wB:p3CC", card: "fm-12h-triage", machine: "rig" })).toEqual({ pane: "wB:p3CC", card: "fm-12h-triage", machine: "rig" });
    expect(posterOf({ pane: "nope", card: "x y" })).toEqual({});
    expect(posterOf({})).toEqual({});
    expect(posterOf({ card: "c1", machine: "mac" })).toEqual({ card: "c1" });
  });
});

describe("pickPoster", () => {
  const now = 10 * RECENT_MS;
  const posters: AuthPoster[] = [
    { messageId: M1, pane: "wB:p1", at: now - RECENT_MS - 1 },
    { messageId: M2, pane: "wB:p2", card: "c2", at: now - 60_000 },
  ];
  test("a reply goes to the replied-to message's poster, even an old one", () => {
    expect(pickPoster(posters, M1, now)).toEqual({ poster: posters[0]!, why: "reply" });
  });
  test("a reply to a message with no recorded poster picks nobody (FIRSTMATE), never a guess", () => {
    expect(pickPoster(posters, "1450000001153433600", now)).toBeNull();
  });
  test("no reply: the newest poster of the recent window", () => {
    expect(pickPoster(posters, undefined, now)).toEqual({ poster: posters[1]!, why: "recent" });
    expect(pickPoster([posters[0]!], undefined, now)).toBeNull();
  });
  test("review F1: a newer FIRSTMATE post (no job named) wins over an older job post", () => {
    const fm: AuthPoster = { messageId: "1450000001153433600", at: now - 1000 };
    expect(pickPoster([...posters, fm], undefined, now)).toEqual({ poster: fm, why: "recent" });
  });
});

describe("authDropTarget", () => {
  const seen: unknown[] = [];
  const resolve = (who: { pane?: string; card?: string }) => {
    seen.push(who);
    return who.pane === "wB:p2" ? "111" : who.card === "c3" ? "333" : who.pane === "wB:pF" ? FM : null;
  };
  test("the poster's job channel, found by pane or by card", () => {
    expect(authDropTarget({ pane: "wB:p2" }, resolve, FM)).toEqual({ channelId: "111", kind: "job" });
    expect(authDropTarget({ card: "c3" }, resolve, FM)).toEqual({ channelId: "333", kind: "job" });
  });
  test("FIRSTMATE when nothing resolves, the lookup says FIRSTMATE, or no job is named", () => {
    expect(authDropTarget({ pane: "wB:p9" }, resolve, FM)).toEqual({ channelId: FM, kind: "firstmate" });
    expect(authDropTarget({ pane: "wB:pF" }, resolve, FM)).toEqual({ channelId: FM, kind: "firstmate" });
    const before = seen.length;
    expect(authDropTarget({}, resolve, FM)).toEqual({ channelId: FM, kind: "firstmate" });
    expect(authDropTarget(null, resolve, FM)).toEqual({ channelId: FM, kind: "firstmate" });
    expect(seen.length).toBe(before);
  });
});

describe("turn text and note line", () => {
  test("the turn says where it came from and that screenshots are attached", () => {
    const t = authDropTurnText({ said: "it failed", masked: 0, attachmentCount: 1, url: "https://discord.com/channels/g/c/9", poster: { pane: "wB:p2", card: "c2" }, why: "reply" });
    expect(t).toContain("#🔐-auth-drops (https://discord.com/channels/g/c/9)");
    expect(t).toContain("card c2, pane wB:p2");
    expect(t).toContain("1 attachment(s)");
    expect(t.endsWith("\nit failed")).toBe(true);
    expect(authDropTurnText({ said: "", masked: 2, attachmentCount: 1, url: "u", poster: null, why: "none" })).toContain("no poster is recorded");
  });
  test("the note line names the channel and the count, never an attachment URL", () => {
    const l = authDropNoteLine(AD, "", 2, "https://discord.com/channels/g/c/9");
    expect(l).toBe(`🔐 Owner reply in <#${AD}>: attachment (+2 attachments) → https://discord.com/channels/g/c/9`);
  });
  test("a masked message tells the agent to use a secret-drop form", () => {
    const t = authDropTurnText({ said: "[code hidden]", masked: 1, attachmentCount: 0, url: "u", poster: null, why: "none" });
    expect(t).toContain("1 part(s) that look like a code or token were hidden");
    expect(t).toContain("secret-drop");
    expect(authDropTurnText({ said: "x", masked: 0, attachmentCount: 0, url: "u", poster: null, why: "none" })).not.toContain("secret-drop");
  });
});

describe("maskCodes: codes never reach the model", () => {
  test("hides OAuth codes, tokens and code-bearing URL queries; keeps plain words and plain links", () => {
    const r = maskCodes("here is the code ZTVqL2k3dHhYbVpvR3pMcWJ3cHhG#a1b2c3d4 and 4/0AanRRrt-long-google-code-ABC123XYZ ok");
    expect(r.masked).toBe(2);
    expect(r.text).toBe("here is the code [code hidden] and [code hidden] ok");
    const u = maskCodes("callback http://localhost:54545/callback?code=abc&state=xyz failed");
    expect(u).toEqual({ text: "callback http://localhost:54545/callback?[query hidden] failed", masked: 1 });
    const plain = "the sign-in page said Missing scope, see https://claude.ai/login";
    expect(maskCodes(plain)).toEqual({ text: plain, masked: 0 });
    expect(maskCodes("my code is 482913.")).toEqual({ text: "my code is [code hidden]", masked: 1 });
    expect(maskCodes("port 54545 and year 2026").masked).toBe(0);
  });
  test("review F3: a code or callback URL never reaches the visible note line", () => {
    const safe = maskCodes("http://localhost:8080/?code=4/0AbXYZ&scope=x and 123456");
    const line = authDropNoteLine(AD, safe.text, 0, "https://discord.com/channels/g/c/9");
    expect(line).not.toContain("4/0AbXYZ");
    expect(line).not.toContain("123456");
  });
});

describe("AuthDropPosters store", () => {
  test("records, persists, replaces the same id, drops old and bad records", () => {
    const dir = mkdtempSync(join(tmpdir(), "authdrops-"));
    const file = join(dir, "posters.json");
    let now = 1_000_000_000_000;
    const s = new AuthDropPosters(file, () => now);
    expect(s.record([M1], { pane: "wB:p1" })).toBe(1);
    expect(s.record(["not-an-id", undefined], { pane: "wB:p1" })).toBe(0);
    // No job named (FIRSTMATE's own post): recorded too, with no pane or card (review F1).
    expect(s.record([M2], {})).toBe(1);
    const t0 = now;
    now += 1000;
    expect(s.record([M1], { card: "c9" })).toBe(1);
    expect(s.items).toEqual([{ messageId: M2, at: t0 }, { messageId: M1, card: "c9", at: now }]);
    const again = new AuthDropPosters(file, () => now);
    expect(again.pick(M1)?.poster.card).toBe("c9");
    now += POSTER_TTL_MS + 1;
    expect(new AuthDropPosters(file, () => now).items).toEqual([]);
  });
  test("a corrupt file starts empty; the size stays bounded", () => {
    const dir = mkdtempSync(join(tmpdir(), "authdrops-"));
    const file = join(dir, "posters.json");
    writeFileSync(file, "{not json");
    const s = new AuthDropPosters(file, () => 5);
    expect(s.items).toEqual([]);
    for (let i = 0; i < MAX_POSTERS + 5; i++) s.record([String(1_000_000_000_000_000 + i)], { pane: "wB:p1" });
    expect(s.items.length).toBe(MAX_POSTERS);
    expect(JSON.parse(readFileSync(file, "utf8")).length).toBe(MAX_POSTERS);
  });
});

describe("loopback: /post and /secret-drop pass the poster on", () => {
  const noted: { ch: string; ids: string[]; who: unknown }[] = [];
  const drops: unknown[] = [];
  const deps = {
    post: async () => ({ id: "10", url: "https://discord.com/channels/g/c/10", messages: [{ id: "10", url: "u10" }, { id: "11", url: "u11" }], attachments: [] }),
    health: () => ({}),
    secretDrop: async (o: unknown) => {
      drops.push(o);
      return { id: "x".repeat(32), url: "https://rig.ts.net/secret-drop/xxx", expiresAt: 1 };
    },
    notePoster: (ch: string, ids: string[], who: unknown) => void noted.push({ ch, ids, who }),
  };
  const srv = startHttp(deps, 0);
  const sandbox = startHttp(deps, 0, { sandbox: true });
  // The sandbox listener checks the job's own Host header (the public port).
  const post = (port: number | undefined, path: string, body: unknown) =>
    globalThis.fetch(`http://127.0.0.1:${port}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(port === sandbox.port ? { host: `127.0.0.1:${HTTP_PORT}` } : {}) },
      body: JSON.stringify(body),
    });

  test("a job post records its pane and card for every message it posted", async () => {
    expect((await post(srv.port, "/post", { channel: "debates", text: "🔐 sign in here", pane: "wB:p3CC", card: "fm-12h-triage" })).status).toBe(200);
    expect(noted.at(-1)).toMatchObject({ ids: ["10", "11"], who: { pane: "wB:p3CC", card: "fm-12h-triage" } });
  });
  test("a post with no pane or card is recorded with no job (FIRSTMATE's own post)", async () => {
    expect((await post(srv.port, "/post", { channel: "debates", text: "plain" })).status).toBe(200);
    expect(noted.at(-1)).toMatchObject({ ids: ["10", "11"], who: {} });
  });
  test("review F2: a sandboxed job's post is never recorded", async () => {
    const before = noted.length;
    expect((await post(sandbox.port, "/post", { channel: "debates", text: "🔐 sign in", pane: "wB:p9" })).status).toBe(200);
    expect(noted.length).toBe(before);
  });
  test("/secret-drop passes pane and card through and refuses a bad pane", async () => {
    expect((await post(srv.port, "/secret-drop", { name: "T", dest: "/home/u/.config/t", pane: "wB:p3CC", card: "c1" })).status).toBe(200);
    expect(drops.at(-1)).toMatchObject({ pane: "wB:p3CC", card: "c1" });
    expect((await post(srv.port, "/secret-drop", { name: "T", dest: "/home/u/.config/t", pane: "bad" })).status).toBe(400);
  });
});

describe("scripts/secret-drop.ts sends the job's pane and --card", () => {
  test("pane from HERDR_PANE_ID, card from --card; bad values are left out", () => {
    const b = buildSecretDropBody(["--name", "K", "--dest", "~/.config/k", "--card", "fm-12h-triage"], { HERDR_PANE_ID: "wB:p3CC" }, "/home/u");
    expect(b).toMatchObject({ pane: "wB:p3CC", card: "fm-12h-triage", channel: AD });
    const bad = buildSecretDropBody(["--name", "K", "--dest", "~/.config/k", "--card", "a b"], { HERDR_PANE_ID: "junk" }, "/home/u");
    expect(bad).not.toHaveProperty("pane");
    expect(bad).not.toHaveProperty("card");
    expect(buildSecretDropBody(["--name", "K", "--dest", "~/.config/k", "--card", "--no-wait"], {}, "/home/u")).not.toHaveProperty("card");
  });
});
