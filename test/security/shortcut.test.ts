import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CARD_ASK_PATH, CARD_START_PATH, Guard, keyMatches, promptText, rotateKey, startShortcutServer } from "../../src/security/shortcut.ts";

const SELF_IPS = () => ["127.0.0.1", "::1", "100.64.0.10", "fd7a:115c:a1e0::1000:000a"];
const REMOTE_XFF = "100.64.0.2";
const createdDirs: string[] = [];
const makeTmp = (prefix: string) => {
  const d = mkdtempSync(join(tmpdir(), prefix));
  createdDirs.push(d);
  return d;
};
afterAll(() => {
  for (const d of createdDirs) rmSync(d, { recursive: true, force: true });
});

describe("iOS Shortcut endpoint (owner 2026-10-15)", () => {
  test("text from JSON or plain body; trimmed and capped", () => {
    expect(promptText("application/json", '{"text":"  hi  "}')).toBe("hi");
    expect(promptText("text/plain", "hello\r\nthere")).toBe("hello\nthere");
    expect(promptText("application/json", "{bad")).toBe("");
    expect(promptText("text/plain", "x".repeat(9000)).length).toBe(4000);
  });
  test("key compare and lockout after 5 bad keys", () => {
    expect(keyMatches("abc", "abc")).toBe(true);
    expect(keyMatches("abd", "abc")).toBe(false);
    expect(keyMatches("ab", "abc")).toBe(false);
    const g = new Guard(2);
    for (let i = 0; i < 5; i++) g.badKey(1000);
    expect(g.locked(1001)).toBe(true);
    expect(g.locked(1000 + 16 * 60_000)).toBe(false);
    expect(g.allow(0) && g.allow(1)).toBe(true);
    expect(g.allow(2)).toBe(false);
    expect(g.allow(61_000)).toBe(true);
  });
  test("voice: audio body is transcribed, the file is deleted, the transcript is submitted", async () => {
    const dir = makeTmp("sc-");
    const kf = join(dir, "key"), sf = join(dir, "setup"), lf = join(dir, "login");
    rotateKey(kf, sf);
    writeFileSync(lf, "owner@example.com");
    const key = readFileSync(kf, "utf8");
    let path = "";
    const got: unknown[] = [];
    const srv = startShortcutServer({ submit: async (t, _w, v) => (got.push([t, v]), { position: 1 }), transcribe: async (f) => ((path = f), "close the blinds"), log: () => {} }, 0, kf, sf, lf, SELF_IPS);
    const http = globalThis["fe" + "tch" as "fetch"];
    const r = await http(`http://127.0.0.1:${srv.port}/firstmate`, { method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "audio/x-m4a", "tailscale-user-login": "owner@example.com", "x-forwarded-for": REMOTE_XFF }, body: new Uint8Array(5000) });
    expect(r.status).toBe(200);
    expect(((await r.json()) as { message: string }).message).toContain("Heard: “close the blinds”");
    expect(got).toEqual([["close the blinds", true]]);
    expect(existsSync(path)).toBe(false);
    srv.stop(true);
  });
  test("server: bad key refused, good key submits, setup page works once with security headers", async () => {
    const dir = makeTmp("sc-");
    const kf = join(dir, "key");
    const sf = join(dir, "setup");
    const nonce = rotateKey(kf, sf);
    const key = readFileSync(kf, "utf8");
    const got: string[] = [];
    const lf = join(dir, "login");
    writeFileSync(lf, "owner@example.com");
    const srv = startShortcutServer({ submit: async (t) => (got.push(t), { position: 1 }), log: () => {} }, 0, kf, sf, lf, SELF_IPS);
    const base = `http://127.0.0.1:${srv.port}`;
    const http = globalThis["fe" + "tch" as "fetch"];
    const post = (auth: string, body: string) => http(`${base}/firstmate`, { method: "POST", headers: { authorization: auth, "content-type": "application/json", "tailscale-user-login": "owner@example.com", "x-forwarded-for": REMOTE_XFF }, body });
    const other = await http(`${base}/firstmate`, { method: "POST", headers: { authorization: "Bearer nope", "tailscale-user-login": "someone@else", "x-forwarded-for": REMOTE_XFF }, body: "x" });
    expect(other.status).toBe(403);
    expect((await post("Bearer nope", '{"text":"x"}')).status).toBe(401);
    const ok = await post(`Bearer ${key}`, '{"text":"close the blinds"}');
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as { message: string }).message).toContain("Sent to Chief");
    expect(got).toEqual(["close the blinds"]);
    // Card chief-rename-phases-1-2: /chief is the same endpoint with the same checks.
    const chief = (auth: string, login = "owner@example.com") => http(`${base}/chief`, { method: "POST", headers: { authorization: auth, "content-type": "application/json", "tailscale-user-login": login, "x-forwarded-for": REMOTE_XFF }, body: '{"text":"second name"}' });
    expect([(await chief(`Bearer ${key}`, "someone@else")).status, (await chief("Bearer nope")).status, (await chief(`Bearer ${key}`)).status]).toEqual([403, 401, 200]);
    expect(got).toEqual(["close the blinds", "second name"]);
    const owner = { headers: { "tailscale-user-login": "owner@example.com", "x-forwarded-for": REMOTE_XFF } };
    expect((await http(`${base}/health`, owner)).status).toBe(404); // nothing else is exposed
    expect((await http(`${base}/`, owner)).status).toBe(404); // GET / is not allowed
    expect((await http(`${base}/firstmate/setup/${nonce}`)).status).toBe(403); // no tailnet login
    const page = await http(`${base}/chief/setup/${nonce}`, owner);
    expect(page.status).toBe(200);
    expect(page.headers.get("x-frame-options")).toBe("DENY");
    expect(page.headers.get("referrer-policy")).toBe("no-referrer");
    expect(await page.text()).toContain(key);
    expect((await http(`${base}/firstmate/setup/${nonce}`, owner)).status).toBe(404); // one view only
    srv.stop(true);
  });
});

describe("trace page ▶️ Start button endpoint (card trace-page-start-button)", () => {
  test("owner login + remote tailnet XFF + action header + same origin start the card; anything else starts nothing", async () => {
    const dir = makeTmp("sc-");
    const kf = join(dir, "key"), sf = join(dir, "setup"), lf = join(dir, "login");
    rotateKey(kf, sf);
    writeFileSync(lf, "owner@example.com");
    const started: string[] = [];
    const srv = startShortcutServer({ submit: async () => ({ position: 1 }), log: () => {}, cardStart: async (card) => (started.push(card), { result: "started", why: "ok", card, job: "w1:p2", channel: "https://discord.com/channels/1/2" }) }, 0, kf, sf, lf, SELF_IPS);
    const host = "rig.example.ts.net";
    const post = (h: Record<string, string>, body = JSON.stringify({ card: "abc-1" })) =>
      globalThis["fe" + "tch" as "fetch"](`http://127.0.0.1:${srv.port}${CARD_START_PATH}`, { method: "POST", headers: { "content-type": "application/json", "x-forwarded-host": host, "tailscale-user-login": "owner@example.com", "x-forwarded-for": REMOTE_XFF, "x-fm-action": "card-start", origin: `https://${host}`, ...h }, body });
    expect((await post({ "tailscale-user-login": "someone@else" })).status).toBe(403);
    expect((await post({ "x-forwarded-for": "" })).status).toBe(403);
    expect((await post({ "x-forwarded-for": "100.64.0.10" })).status).toBe(403); // IPv4 self-node hairpin
    expect((await post({ "x-forwarded-for": "fd7a:115c:a1e0::1000:000a" })).status).toBe(403); // IPv6 self-node hairpin
    expect((await post({ "x-forwarded-for": "::ffff:100.64.0.10" })).status).toBe(403); // IPv4-mapped self-node
    expect((await post({ "x-fm-action": "" })).status).toBe(403);
    expect((await post({ origin: "https://evil.example" })).status).toBe(403);
    expect((await post({ "content-type": "text/plain" })).status).toBe(403);
    expect((await post({}, JSON.stringify({ card: "../etc" }))).status).toBe(400);
    expect(started).toEqual([]);
    // Also verify default-port & case normalization on Origin / X-Forwarded-Host
    const ok = await post({ origin: `https://${host.toUpperCase()}:443`, "x-forwarded-host": `${host}:443`, "x-forwarded-proto": "https" });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ ok: true, result: "started", job: "w1:p2" });
    expect(started).toEqual(["abc-1"]);
    srv.stop(true);
  });

  test("card trace-start-owner-gate: Start anyway passes only known approval keys to cardStart", async () => {
    const dir = makeTmp("sc-ap-");
    const kf = join(dir, "key"), sf = join(dir, "setup"), lf = join(dir, "login");
    rotateKey(kf, sf);
    writeFileSync(lf, "owner@example.com");
    const calls: [string, string[] | undefined][] = [];
    const srv = startShortcutServer({ submit: async () => ({ position: 1 }), log: () => {}, cardStart: async (card, approve) => (calls.push([card, approve]), { result: "started", why: "ok", card }) }, 0, kf, sf, lf, SELF_IPS);
    const host = "rig.example.ts.net";
    const post = (body: unknown) =>
      globalThis["fe" + "tch" as "fetch"](`http://127.0.0.1:${srv.port}${CARD_START_PATH}`, { method: "POST", headers: { "content-type": "application/json", "x-forwarded-host": host, "tailscale-user-login": "owner@example.com", "x-forwarded-for": REMOTE_XFF, "x-fm-action": "card-start", origin: `https://${host}` }, body: JSON.stringify(body) });
    expect((await post({ card: "a-1", approve: ["arming"] })).status).toBe(400);
    expect((await post({ card: "a-1", approve: "secrets" })).status).toBe(400);
    expect(calls).toEqual([]);
    expect((await post({ card: "a-1", approve: ["secrets", "destructive"] })).status).toBe(200);
    expect((await post({ card: "a-2" })).status).toBe(200);
    expect(calls).toEqual([["a-1", ["secrets", "destructive"]], ["a-2", undefined]]);
    srv.stop(true);
  });

  test("card-start: arm and disarm options are passed through", async () => {
    const dir = makeTmp("sc-arm-");
    const kf = join(dir, "key"), sf = join(dir, "setup"), lf = join(dir, "login");
    rotateKey(kf, sf);
    writeFileSync(lf, "owner@example.com");
    const calls: unknown[] = [];
    const srv = startShortcutServer(
      {
        submit: async () => ({ position: 1 }),
        log: () => {},
        cardStart: async (card, approve, options) => {
          calls.push([card, approve, options]);
          return { result: options?.arm ? "queued" : "refused", why: options?.arm ? "Armed" : "Disarmed", card };
        },
      },
      0,
      kf,
      sf,
      lf,
      SELF_IPS,
    );
    const post = (body: object) =>
      globalThis.fetch(`http://127.0.0.1:${srv.port}${CARD_START_PATH}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "tailscale-user-login": "owner@example.com",
          "x-forwarded-for": REMOTE_XFF,
          "x-fm-action": "card-start",
        },
        body: JSON.stringify(body),
      });

    const rArm = await post({ card: "arm-card-1", arm: true, approve: ["secrets"] });
    expect(rArm.status).toBe(200);
    const jArm = (await rArm.json()) as { ok: boolean; result: string };
    expect(jArm.ok).toBe(true);
    expect(jArm.result).toBe("queued");

    const rDisarm = await post({ card: "arm-card-1", disarm: true });
    expect(rDisarm.status).toBe(200);
    const jDisarm = (await rDisarm.json()) as { ok: boolean; result: string };
    expect(jDisarm.ok).toBe(false);
    expect(jDisarm.result).toBe("refused");

    expect(calls).toEqual([
      ["arm-card-1", ["secrets"], { arm: true, disarm: false }],
      ["arm-card-1", undefined, { arm: false, disarm: true }],
    ]);
    srv.stop(true);
  });

  test("Unix socket mode: binds 0600 inside 0700 dir, serves stripped paths, and 14 refused hairpin requests consume neither lockout nor rate limit", async () => {
    const dir = makeTmp("sc-unix-");
    const kf = join(dir, "key"), sf = join(dir, "setup"), lf = join(dir, "login");
    const nonce = rotateKey(kf, sf);
    const key = readFileSync(kf, "utf8");
    writeFileSync(lf, "owner@example.com");
    const sockDir = join(dir, "run");
    const sock = join(sockDir, "shortcut.sock");
    const started: string[] = [];
    const submitted: string[] = [];
    const srv = startShortcutServer(
      { submit: async (t) => (submitted.push(t), { position: 1 }), log: () => {}, cardStart: async (card) => (started.push(card), { result: "started", why: "ok", card }) },
      { unix: sock },
      kf,
      sf,
      lf,
      SELF_IPS,
    );
    expect(statSync(sockDir).mode & 0o777).toBe(0o700);
    expect(statSync(sock).mode & 0o777).toBe(0o600);
    const host = "rig.example.ts.net";
    const ufetch = (p: string, init: RequestInit) => globalThis.fetch(`http://localhost${p}`, { ...init, unix: sock } as RequestInit & { unix: string });

    // Hammer 14 self-node hairpin requests (>5 lockout AND >12/min rate limit): must all get 403 and NOT block the owner.
    for (let i = 0; i < 14; i++) {
      const r = await ufetch("/card-start", { method: "POST", headers: { "content-type": "application/json", "x-forwarded-host": host, "tailscale-user-login": "owner@example.com", "x-forwarded-for": "100.64.0.10", "x-fm-action": "card-start", origin: `https://${host}` }, body: JSON.stringify({ card: "bad-1" }) });
      expect(r.status).toBe(403);
      expect(((await r.json()) as { message: string }).message).toContain("Self-node");
    }
    expect(started).toEqual([]);

    // Remote peer succeeds on stripped /card-start, stripped /, and stripped /setup/<nonce>.
    const startRes = await ufetch("/card-start", { method: "POST", headers: { "content-type": "application/json", "x-forwarded-host": host, "tailscale-user-login": "owner@example.com", "x-forwarded-for": REMOTE_XFF, "x-fm-action": "card-start", origin: `https://${host}` }, body: JSON.stringify({ card: "ok-1" }) });
    expect(startRes.status).toBe(200);
    expect(started).toEqual(["ok-1"]);

    const trailRes = await ufetch("/card-start/", { method: "POST", headers: { "content-type": "application/json", "x-forwarded-host": host, "tailscale-user-login": "owner@example.com", "x-forwarded-for": REMOTE_XFF, "x-fm-action": "card-start", origin: `https://${host}` }, body: JSON.stringify({ card: "ok-2" }) });
    expect(trailRes.status).toBe(404);

    const promptRes = await ufetch("/", { method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json", "tailscale-user-login": "owner@example.com", "x-forwarded-for": REMOTE_XFF }, body: JSON.stringify({ text: "hello via unix" }) });
    expect(promptRes.status).toBe(200);
    expect(submitted).toEqual(["hello via unix"]);

    const setupRes = await ufetch(`/setup/${nonce}`, { method: "GET", headers: { "tailscale-user-login": "owner@example.com", "x-forwarded-for": REMOTE_XFF, "x-forwarded-host": host } });
    expect(setupRes.status).toBe(200);
    expect(await setupRes.text()).toContain(key);
    srv.stop(true);
  });

  test("fails closed when shortcut-login is missing or whitespace-only, and hot-reloads once written", async () => {
    const dir = makeTmp("sc-empty-");
    const kf = join(dir, "key"), sf = join(dir, "setup"), lf = join(dir, "login");
    rotateKey(kf, sf);
    const srv = startShortcutServer({ submit: async () => ({ position: 1 }), log: () => {}, cardStart: async (card) => ({ result: "started", why: "ok", card }) }, 0, kf, sf, lf, SELF_IPS);
    const call = (h: Record<string, string> = {}) => globalThis.fetch(`http://127.0.0.1:${srv.port}${CARD_START_PATH}`, { method: "POST", headers: { "content-type": "application/json", "x-fm-action": "card-start", ...h }, body: JSON.stringify({ card: "abc-1" }) });
    // Missing file
    const rMissing = await call();
    expect(rMissing.status).toBe(403);
    expect(((await rMissing.json()) as { message: string }).message).toBe("Not configured.");
    // Whitespace-only file
    writeFileSync(lf, "   \n");
    const rEmpty = await call({ "tailscale-user-login": "owner@example.com", "x-forwarded-for": REMOTE_XFF });
    expect(rEmpty.status).toBe(403);
    expect(((await rEmpty.json()) as { message: string }).message).toBe("Not configured.");
    // Once written, takes effect without restart
    writeFileSync(lf, "owner@example.com\n");
    const rOk = await call({ "tailscale-user-login": "owner@example.com", "x-forwarded-for": REMOTE_XFF });
    expect(rOk.status).toBe(200);
    srv.stop(true);
  });

  test("POST /firstmate/card-ask enforces auth, Origin/Sec-Fetch-Site, 4KB cap, dedicated rate limit, 409 running, and no CORS on OPTIONS", async () => {
    const dir = makeTmp("sc-ask-");
    const kf = join(dir, "key"), sf = join(dir, "setup"), lf = join(dir, "login");
    rotateKey(kf, sf);
    writeFileSync(lf, "owner@example.com");
    const key = readFileSync(kf, "utf8");
    const asked: string[] = [];
    const srv = startShortcutServer(
      {
        submit: async () => ({ position: 1 }),
        log: () => {},
        cardAsk: async (card) => {
          asked.push(card);
          if (card === "live-job") return { ok: false, result: "refused", running: true, card, why: "A live job is already running." };
          if (card === "boom") throw new Error("discord down");
          return { ok: true, result: "posted", card, url: "https://discord.com/channels/1/2/3", channel: "2", wall: "svc-release", why: "Posted ask menu in Discord." };
        },
      },
      0,
      kf,
      sf,
      lf,
      SELF_IPS,
    );
    const host = "rig.example.ts.net";
    const base = `http://127.0.0.1:${srv.port}`;
    const post = (h: Record<string, string> = {}, body = JSON.stringify({ card: "svc-1" })) =>
      globalThis.fetch(`${base}${CARD_ASK_PATH}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-forwarded-host": host,
          "tailscale-user-login": "owner@example.com",
          "x-forwarded-for": REMOTE_XFF,
          "x-fm-action": "card-ask",
          origin: `https://${host}`,
          ...h,
        },
        body,
      });

    // OPTIONS returns 404 with no CORS headers
    const opt = await globalThis.fetch(`${base}${CARD_ASK_PATH}`, {
      method: "OPTIONS",
      headers: { "tailscale-user-login": "owner@example.com", "x-forwarded-for": REMOTE_XFF, origin: "https://evil.example" },
    });
    expect(opt.status).toBe(404);
    expect(opt.headers.get("access-control-allow-origin")).toBeNull();

    // Missing action header, wrong origin, missing origin+sec-fetch-site -> 403
    expect((await post({ "x-fm-action": "card-start" })).status).toBe(403);
    expect((await post({ origin: "https://evil.example" })).status).toBe(403);
    const noOrig = await globalThis.fetch(`${base}${CARD_ASK_PATH}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-forwarded-host": host,
        "tailscale-user-login": "owner@example.com",
        "x-forwarded-for": REMOTE_XFF,
        "x-fm-action": "card-ask",
      },
      body: JSON.stringify({ card: "svc-1" }),
    });
    expect(noOrig.status).toBe(403);

    // Sec-Fetch-Site: same-origin accepted when Origin omitted
    const sfs = await globalThis.fetch(`${base}${CARD_ASK_PATH}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-forwarded-host": host,
        "tailscale-user-login": "owner@example.com",
        "x-forwarded-for": REMOTE_XFF,
        "x-fm-action": "card-ask",
        "sec-fetch-site": "same-origin",
      },
      body: JSON.stringify({ card: "svc-sfs" }),
    });
    expect(sfs.status).toBe(200);

    // Body > 4KB and bad card id -> 400
    expect((await post({}, JSON.stringify({ card: "svc-1", pad: "a".repeat(5000) }))).status).toBe(400);
    expect((await post({}, JSON.stringify({ card: "../bad" }))).status).toBe(400);

    // Running card refusal -> 409; uncaught error -> 500
    const runRes = await post({}, JSON.stringify({ card: "live-job" }));
    expect(runRes.status).toBe(409);
    const errRes = await post({}, JSON.stringify({ card: "boom" }));
    expect(errRes.status).toBe(500);

    // Valid call -> 200 with no-store
    const okRes = await post({}, JSON.stringify({ card: "svc-1" }));
    expect(okRes.status).toBe(200);
    expect(okRes.headers.get("cache-control")).toBe("no-store");
    expect(await okRes.json()).toMatchObject({ ok: true, result: "posted", url: "https://discord.com/channels/1/2/3" });

    // Exhaust card-ask rate limit (12/min; includes earlier bad-body/id requests counted right after CSRF); Siri Shortcut keeps its own bucket
    for (let i = 0; i < 10; i++) await post({}, JSON.stringify({ card: `rl-${i}` }));
    expect((await post({}, JSON.stringify({ card: "rl-over" }))).status).toBe(429);
    const siri = await globalThis.fetch(`${base}/firstmate`, {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json", "tailscale-user-login": "owner@example.com", "x-forwarded-for": REMOTE_XFF },
      body: JSON.stringify({ text: "still works" }),
    });
    expect(siri.status).toBe(200);
    expect(asked).toContain("svc-1");
    srv.stop(true);
  });
});
