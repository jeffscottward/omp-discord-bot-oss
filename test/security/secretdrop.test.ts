// Owner 2026-10-23 (Discord UX item 2): one-time tailnet secret form; value only in a 0600 file.
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_TTL_MS, destDenied, MAX_TTL_MS, SecretDrops, startSecretDropServer, writeSecretFile } from "../../src/security/secretdrop.ts";

const home = mkdtempSync(join(tmpdir(), "sdrop-"));
mkdirSync(join(home, ".config", "tahoma"), { recursive: true });
mkdirSync(join(home, ".ssh"));
mkdirSync(join(home, "elsewhere"));
symlinkSync(join(home, "elsewhere"), join(home, ".config", "link"));

describe("destDenied", () => {
  test("allows files under ~/.config, ~/.local/state, ~/.secrets", () => {
    expect(destDenied(join(home, ".config/tahoma/token"), home)).toBeNull();
    expect(destDenied(join(home, ".local/state/x/key"), home)).toBeNull();
    expect(destDenied(join(home, ".secrets/k"), home)).toBeNull();
  });
  test("refuses other places, protected folders, symlinked dirs and bad paths", () => {
    expect(destDenied("rel/token", home)).not.toBeNull();
    expect(destDenied("/etc/token", home)).not.toBeNull();
    expect(destDenied(join(home, ".bashrc"), home)).not.toBeNull();
    expect(destDenied(join(home, ".ssh/authorized_keys"), home)).not.toBeNull();
    expect(destDenied(join(home, ".config/systemd/user/x.service"), home)).not.toBeNull();
    expect(destDenied(join(home, ".config/link/token"), home)).toContain("not a plain directory");
    expect(destDenied(`${home}/.config/../.bashrc`, home)).not.toBeNull();
    expect(destDenied(join(home, ".config/tahoma"), home)).toContain("not a regular file");
  });
});

test("writeSecretFile writes 0600, refuses overwrite unless asked", () => {
  const f = join(home, ".config/tahoma/w1");
  writeSecretFile(f, "abc", false);
  expect(readFileSync(f, "utf8")).toBe("abc\n");
  expect(statSync(f).mode & 0o777).toBe(0o600);
  expect(() => writeSecretFile(f, "x", false)).toThrow();
  writeSecretFile(f, "new", true);
  expect(readFileSync(f, "utf8")).toBe("new\n");
});

describe("SecretDrops", () => {
  test("one use, length only, expiry", () => {
    const d = new SecretDrops(home);
    const t0 = Date.now();
    const a = d.create({ name: "TaHoma token", dest: join(home, ".config/tahoma/token") }, t0);
    if ("error" in a) throw new Error(a.error);
    expect(a.id.length).toBeGreaterThanOrEqual(32);
    const r = d.receive(a.id, "  s3cr3t-value\n", t0 + 1000);
    expect("chars" in r && r.chars).toBe(12);
    expect(JSON.stringify(d.status(a.id, t0 + 1000))).not.toContain("s3cr3t");
    expect(d.receive(a.id, "again", t0 + 2000)).toMatchObject({ status: 410 });
    const b = d.create({ name: "late", dest: join(home, ".config/tahoma/late") }, t0);
    if ("error" in b) throw new Error(b.error);
    expect(DEFAULT_TTL_MS).toBe(60 * 60_000);
    expect(d.status(b.id, t0 + 16 * 60_000)!.state).toBe("waiting");
    expect(d.status(b.id, t0 + DEFAULT_TTL_MS)!.state).toBe("waiting");
    expect(d.receive(b.id, "v", t0 + DEFAULT_TTL_MS + 1)).toMatchObject({ status: 410 });
    expect(d.status(b.id, t0 + DEFAULT_TTL_MS + 1)!.state).toBe("expired");
    const capped = d.create({ name: "capped", dest: join(home, ".config/tahoma/capped"), ttlMs: MAX_TTL_MS * 3 }, t0);
    if ("error" in capped) throw new Error(capped.error);
    expect(capped.expiresAt - t0).toBe(MAX_TTL_MS);
    const floored = d.create({ name: "floored", dest: join(home, ".config/tahoma/floored"), ttlMs: 1_000 }, t0);
    if ("error" in floored) throw new Error(floored.error);
    expect(floored.expiresAt - t0).toBe(60_000);
  });
  test("a failed write is reported as failed, never as received", () => {
    const d = new SecretDrops(home);
    const dest = join(home, ".config/tahoma/race");
    const a = d.create({ name: "race", dest });
    if ("error" in a) throw new Error(a.error);
    writeFileSync(dest, "existing"); // appears after create; overwrite is off
    expect(d.receive(a.id, "v")).toMatchObject({ status: 500 });
    expect(d.status(a.id)!.state).toBe("failed");
    expect(d.status(a.id)!.chars).toBeUndefined();
    expect(d.receive(a.id, "v")).toMatchObject({ status: 410 });
    expect(readFileSync(dest, "utf8")).toBe("existing");
  });
  test("the bot's own config folder is protected", () => {
    expect(destDenied(join(home, ".config/omp-discord/shortcut-login"), home)).toContain("protected");
    expect(destDenied(join(home, ".local/share/systemd/user/x.service"), home)).toContain("protected");
  });
  test("create refuses existing dest without overwrite and bad names", () => {
    const d = new SecretDrops(home);
    expect(d.create({ name: "x", dest: join(home, ".config/tahoma/w1") })).toHaveProperty("error");
    expect(d.create({ name: "x", dest: join(home, ".config/tahoma/w1"), overwrite: true })).not.toHaveProperty("error");
    expect(d.create({ name: "<script>", dest: join(home, ".config/tahoma/n") })).toHaveProperty("error");
  });
});

describe("server", () => {
  const selfIps = () => ["127.0.0.1", "::1", "100.64.0.10", "fd7a:115c:a1e0::1000:000a"];
  const login = join(home, "login");
  writeFileSync(login, "owner@example.com\n");
  const drops = new SecretDrops(home);
  const logs: string[] = [];
  const received: string[] = [];
  // Port 0 = OS-assigned: a random port in the kernel ephemeral range can be held by an outgoing loopback
  // connection ("Failed to start server. Is port 45756 in use?", gate run 2026-10-23).
  const srv = startSecretDropServer({ drops, log: (m) => logs.push(m), onReceived: (d) => received.push(d.name) }, 0, login, selfIps);
  const base = `http://127.0.0.1:${srv.port}/secret-drop`;
  const H = { "tailscale-user-login": "owner@example.com", "x-forwarded-for": "100.64.0.2" };
  const SECRET = "tok-9f8e7d6c5b4a";

  test("only the owner's remote tailnet login is served (blocks missing/wrong login, missing XFF, self-node hairpin)", async () => {
    const d = drops.create({ name: "k1", dest: join(home, ".config/tahoma/k1") });
    if ("error" in d) throw new Error(d.error);
    expect((await globalThis.fetch(`${base}/${d.id}`)).status).toBe(403);
    expect((await globalThis.fetch(`${base}/${d.id}`, { headers: { "tailscale-user-login": "other@x", "x-forwarded-for": "100.64.0.2" } })).status).toBe(403);
    expect((await globalThis.fetch(`${base}/${d.id}`, { headers: { "tailscale-user-login": "owner@example.com" } })).status).toBe(403);
    const selfV4 = await globalThis.fetch(`${base}/${d.id}`, { headers: { "tailscale-user-login": "owner@example.com", "x-forwarded-for": "100.64.0.10" } });
    expect(selfV4.status).toBe(403);
    expect(await selfV4.text()).toContain("Self-node");
    const selfV6 = await globalThis.fetch(`${base}/${d.id}`, { headers: { "tailscale-user-login": "owner@example.com", "x-forwarded-for": "fd7a:115c:a1e0::1000:000a" } });
    expect(selfV6.status).toBe(403);
    const page = await globalThis.fetch(`${base}/${d.id}`, { headers: H });
    expect(page.status).toBe(200);
    expect(page.headers.get("cache-control")).toBe("no-store");
    expect(await page.text()).toContain("<form method=\"post\"");
  });
  test("a submit writes the file once; the value is never logged or echoed", async () => {
    const d = drops.create({ name: "k2", dest: join(home, ".config/tahoma/k2") });
    if ("error" in d) throw new Error(d.error);
    const post = () => globalThis.fetch(`${base}/${d.id}`, { method: "POST", headers: { ...H, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ value: SECRET }) });
    const r = await post();
    const t = await r.text();
    expect(r.status).toBe(200);
    expect(t).toContain(`Received, ${SECRET.length} characters`);
    expect(t).not.toContain(SECRET);
    expect(readFileSync(join(home, ".config/tahoma/k2"), "utf8")).toBe(`${SECRET}\n`);
    expect(statSync(join(home, ".config/tahoma/k2")).mode & 0o777).toBe(0o600);
    expect((await post()).status).toBe(410);
    expect((await globalThis.fetch(`${base}/${d.id}`, { headers: H })).status).toBe(410);
    expect(received).toContain("k2");
    expect(logs.join("\n")).not.toContain(SECRET);
  });
  test("cross-site, Sec-Fetch-Site: cross-site, and malformed Origins are refused; matching same-origin & non-cross-site Origin: null succeed", async () => {
    const d = drops.create({ name: "k3", dest: join(home, ".config/tahoma/k3") });
    if ("error" in d) throw new Error(d.error);
    const formRes = await globalThis.fetch(`${base}/${d.id}`, { headers: H });
    expect(formRes.headers.get("referrer-policy")).toBe("same-origin");
    const xs = await globalThis.fetch(`${base}/${d.id}`, { method: "POST", headers: { ...H, origin: "https://evil.example", "content-type": "application/x-www-form-urlencoded" }, body: "value=x" });
    expect(xs.status).toBe(403);
    const crossNull = await globalThis.fetch(`${base}/${d.id}`, { method: "POST", headers: { ...H, origin: "null", "sec-fetch-site": "cross-site", "content-type": "application/x-www-form-urlencoded" }, body: "value=x" });
    expect(crossNull.status).toBe(403);
    const bad = await globalThis.fetch(`${base}/${d.id}`, { method: "POST", headers: { ...H, origin: "not a url", "content-type": "application/x-www-form-urlencoded" }, body: "value=x" });
    expect(bad.status).toBe(403);
    // Same-origin Origin (with default :443 / case normalization) succeeds
    const sameOrig = await globalThis.fetch(`${base}/${d.id}`, { method: "POST", headers: { ...H, origin: "https://Rig.Example.ts.net:443", "x-forwarded-host": "rig.example.ts.net:443", "x-forwarded-proto": "https", "sec-fetch-site": "same-origin", "content-type": "application/x-www-form-urlencoded" }, body: "value=ok-same-origin" });
    expect(sameOrig.status).toBe(200);
    expect(readFileSync(join(home, ".config/tahoma/k3"), "utf8")).toBe("ok-same-origin\n");

    // Non-cross-site Origin: null (older/strict browser fallback) is still accepted
    const dNull = drops.create({ name: "k3-null", dest: join(home, ".config/tahoma/k3-null") });
    if ("error" in dNull) throw new Error(dNull.error);
    const nullOrig = await globalThis.fetch(`${base}/${dNull.id}`, { method: "POST", headers: { ...H, origin: "null", "sec-fetch-site": "same-origin", "content-type": "application/x-www-form-urlencoded" }, body: "value=ok-from-null-origin" });
    expect(nullOrig.status).toBe(200);
    expect((await globalThis.fetch(`${base}/${"A".repeat(32)}`, { headers: H })).status).toBe(404);
    expect((await globalThis.fetch(`http://127.0.0.1:${srv.port}/other`, { headers: H })).status).toBe(404);
  });
  test("Unix socket mode serves stripped /<id> paths (0600 inside 0700), fails closed on missing/empty login, and hot-reloads login", async () => {
    const runDir = join(home, "run");
    const sock = join(runDir, "secret-drop.sock");
    const uSrv = startSecretDropServer({ drops, log: () => {} }, { unix: sock }, login, selfIps);
    expect(statSync(runDir).mode & 0o777).toBe(0o700);
    expect(statSync(sock).mode & 0o777).toBe(0o600);
    const d = drops.create({ name: "k-unix", dest: join(home, ".config/tahoma/k-unix") });
    if ("error" in d) throw new Error(d.error);
    const getRes = await globalThis.fetch(`http://localhost/${d.id}`, { headers: H, unix: sock } as RequestInit & { unix: string });
    expect(getRes.status).toBe(200);
    const postRes = await globalThis.fetch(`http://localhost/${d.id}`, { method: "POST", headers: { ...H, origin: "https://rig.example.ts.net", "x-forwarded-host": "rig.example.ts.net", "content-type": "application/x-www-form-urlencoded" }, body: "value=unix-secret", unix: sock } as RequestInit & { unix: string });
    expect(postRes.status).toBe(200);
    expect(readFileSync(join(home, ".config/tahoma/k-unix"), "utf8")).toBe("unix-secret\n");
    uSrv.stop(true);

    const dynLogin = join(home, "dynamic-login");
    const closedSrv = startSecretDropServer({ drops, log: () => {} }, 0, dynLogin, selfIps);
    const d2 = drops.create({ name: "k-dyn", dest: join(home, ".config/tahoma/k-dyn") });
    if ("error" in d2) throw new Error(d2.error);
    // Missing login file -> 403
    const rMissing = await globalThis.fetch(`http://127.0.0.1:${closedSrv.port}/secret-drop/${d2.id}`, { headers: H });
    expect(rMissing.status).toBe(403);
    expect(await rMissing.text()).toContain("Not configured.");
    // Whitespace-only login file -> 403
    writeFileSync(dynLogin, "  \n");
    expect((await globalThis.fetch(`http://127.0.0.1:${closedSrv.port}/secret-drop/${d2.id}`, { headers: H })).status).toBe(403);
    // Once written, takes effect without restart
    writeFileSync(dynLogin, "owner@example.com\n");
    expect((await globalThis.fetch(`http://127.0.0.1:${closedSrv.port}/secret-drop/${d2.id}`, { headers: H })).status).toBe(200);
    closedSrv.stop(true);
  });
  test("stop", () => srv.stop(true));
});

import { SecretDrops as SD2 } from "../../src/security/secretdrop.ts";
import { test as tsd, expect as esd } from "bun:test";
tsd("a newer form for the same secret replaces the older waiting one (owner 2026-11-09)", () => {
  const home = mkdtempSync(join(tmpdir(), "sd-super-"));
  const s = new SD2(home);
  const a = s.create({ name: "Key X", dest: join(home, ".config/x/k"), channelId: "c1" });
  const b = s.create({ name: "Key X", dest: join(home, ".config/x/k"), channelId: "c1" });
  const other = s.create({ name: "Key Y", dest: join(home, ".config/y/k"), channelId: "c1" });
  if ("error" in a || "error" in b || "error" in other) throw new Error("create failed");
  const gone = s.supersede("Key X", "c1", b.id);
  esd(gone.map((d) => d.id)).toEqual([a.id]);
  esd(s.status(a.id)?.state).toBe("expired");
  esd(s.status(b.id)?.state).toBe("waiting");
  esd(s.status(other.id)?.state).toBe("waiting");
});
