import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
  defaultUnixListen,
  evaluateTailscaleServeDrift,
  formatTailscaleServeAlert,
  formatTailscaleServeRecovery,
  isUnderRuntimeMask,
  listenTailscaleServer,
  prepareUnixSocket,
  readAllowedLogin,
  readTailscaleServeStatusJson,
  reportServeBindState,
  runTailscaleServeStartupCheck,
  sameOriginRefusal,
  serveEndpointLabel,
  stripMountPrefix,
  tailscaleCallerRefusal,
  toServeHealthSummary,
  type ExpectedServeMount,
  type ServeStatusReadResult,
} from "../../src/ops/tailscale-serve.ts";

const createdDirs: string[] = [];
const makeTmp = (prefix: string) => {
  const d = mkdtempSync(join(tmpdir(), prefix));
  createdDirs.push(d);
  return d;
};
afterAll(() => {
  for (const d of createdDirs) rmSync(d, { recursive: true, force: true });
});

describe("defaultUnixListen & isUnderRuntimeMask", () => {
  test("pins default path to /run/user/<uid>/omp-discord-bot/ even when XDG_RUNTIME_DIR is overridden", () => {
    const res = defaultUnixListen("OMP_BOT_SHORTCUT_SOCKET", "shortcut.sock", { XDG_RUNTIME_DIR: "/tmp/other" }, 1000);
    expect(res).toEqual({ unix: "/run/user/1000/omp-discord-bot/shortcut.sock" });
    expect(isUnderRuntimeMask(res.unix, 1000)).toBe(true);
    expect(isUnderRuntimeMask("/tmp/custom.sock", 1000)).toBe(false);
  });
  test("honors explicit socket env override under /run/user/<uid>/, ignores whitespace-only, and refuses out-of-mask overrides", () => {
    expect(defaultUnixListen("OMP_BOT_SHORTCUT_SOCKET", "shortcut.sock", { OMP_BOT_SHORTCUT_SOCKET: " /run/user/1000/custom.sock " }, 1000)).toEqual({
      unix: "/run/user/1000/custom.sock",
    });
    expect(defaultUnixListen("OMP_BOT_SHORTCUT_SOCKET", "shortcut.sock", { OMP_BOT_SHORTCUT_SOCKET: "   " }, 1000)).toEqual({
      unix: "/run/user/1000/omp-discord-bot/shortcut.sock",
    });
    expect(() => defaultUnixListen("OMP_BOT_SHORTCUT_SOCKET", "shortcut.sock", { OMP_BOT_SHORTCUT_SOCKET: "/tmp/escape.sock" }, 1000)).toThrow(/outside \/run\/user\/1000\//);
    expect(() => defaultUnixListen("OMP_BOT_SHORTCUT_SOCKET", "shortcut.sock", { OMP_BOT_SHORTCUT_SOCKET: "/home/u/.cache/s.sock" }, 1000)).toThrow(/outside \/run\/user\/1000\//);
    expect(() => defaultUnixListen("OMP_BOT_SHORTCUT_SOCKET", "shortcut.sock", { OMP_BOT_SHORTCUT_SOCKET: "/run/user/1000/../tmp/s.sock" }, 1000)).toThrow(/outside \/run\/user\/1000\//);
  });
});

describe("prepareUnixSocket & listenTailscaleServer", () => {
  test("rejects bad paths, sun_path overflow, root/home/shared/group-writable parents, ancestor & leaf symlinks, and non-socket targets", () => {
    const dir = makeTmp("ts-serve-");
    expect(() => prepareUnixSocket("relative.sock")).toThrow(/invalid Unix socket/);
    expect(() => prepareUnixSocket(`${dir}/../escape.sock`)).toThrow(/invalid Unix socket/);
    expect(() => prepareUnixSocket(`${dir}/./dot.sock`)).toThrow(/invalid Unix socket/);
    expect(() => prepareUnixSocket(`${dir}/trailing.sock/`)).toThrow(/invalid Unix socket/);
    expect(() => prepareUnixSocket(`${dir}/bad\0.sock`)).toThrow(/invalid Unix socket/);
    expect(() => prepareUnixSocket(`${dir}/${"a".repeat(110)}.sock`)).toThrow(/invalid Unix socket/);
    expect(() => prepareUnixSocket("/root.sock")).toThrow(/root or home/);
    expect(() => prepareUnixSocket(join(homedir(), "home.sock"))).toThrow(/root or home/);
    // /tmp is either owned by uid 0 or sticky/world-writable (01777 in bwrap/CI) — must always be refused
    expect(() => prepareUnixSocket("/tmp/direct-in-tmp.sock")).toThrow(/not owned by uid|shared\/group-or-world-writable/);

    const groupWritable = join(dir, "gw");
    mkdirSync(groupWritable, { mode: 0o770 });
    chmodSync(groupWritable, 0o770);
    expect(() => prepareUnixSocket(join(groupWritable, "a.sock"))).toThrow(/shared\/group-or-world-writable/);

    const realSub = join(dir, "real");
    mkdirSync(realSub, { mode: 0o700 });
    const linkSub = join(dir, "link");
    symlinkSync(realSub, linkSub);
    // Leaf symlink parent
    expect(() => prepareUnixSocket(join(linkSub, "a.sock"))).toThrow(/symlink/);
    // Intermediate ancestor symlink (must be rejected BEFORE mkdirSync creates nested subdir)
    expect(() => prepareUnixSocket(join(linkSub, "nested", "a.sock"))).toThrow(/symlink/);
    expect(existsSync(join(realSub, "nested"))).toBe(false);

    const reg = join(dir, "regular-file");
    writeFileSync(reg, "keep");
    expect(() => prepareUnixSocket(reg)).toThrow(/non-socket/);
    expect(existsSync(reg)).toBe(true); // must NOT unlink a regular file

    const targetLink = join(dir, "sock-link");
    symlinkSync(reg, targetLink);
    expect(() => prepareUnixSocket(targetLink)).toThrow(/non-socket/);
    expect(existsSync(reg)).toBe(true);
  });

  test("binds mode-0600 socket inside mode-0700 dir, unlinks stale socket, and serves HTTP over unix", async () => {
    const base = makeTmp("ts-unix-");
    const sub = join(base, "omp-discord-bot");
    const sock = join(sub, "test.sock");
    const listen = { unix: sock };
    const srv = listenTailscaleServer(listen, { fetch: () => Response.json({ ok: true }) });
    expect(serveEndpointLabel(listen, srv)).toBe(`unix:${sock}`);
    expect(statSync(sub).mode & 0o777).toBe(0o700);
    expect(statSync(sock).mode & 0o777).toBe(0o600);
    const r = await fetch("http://localhost/ping", { unix: sock } as RequestInit & { unix: string });
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ ok: true });
    srv.stop(true);
    // Create a genuine leftover stale Unix socket inode on disk (simulating SIGKILL) and verify prepareUnixSocket unlinks it.
    const mkStale = Bun.spawnSync(["python3", "-c", "import socket,sys; s=socket.socket(socket.AF_UNIX); s.bind(sys.argv[1]); s.close()", sock]);
    expect(mkStale.exitCode).toBe(0);
    expect(statSync(sock).isSocket()).toBe(true);
    const srv2 = listenTailscaleServer(listen, { fetch: () => new Response("ok2") });
    expect(statSync(sock).mode & 0o777).toBe(0o600);
    expect(await (await fetch("http://localhost/ping", { unix: sock } as RequestInit & { unix: string })).text()).toBe("ok2");
    srv2.stop(true);
  });

  test("serveEndpointLabel formats TCP test server", () => {
    const srv = listenTailscaleServer(0, { fetch: () => new Response("ok") });
    expect(serveEndpointLabel(0, srv)).toBe(`http://127.0.0.1:${srv.port}`);
    srv.stop(true);
  });
});

describe("stripMountPrefix & readAllowedLogin", () => {
  test("strips exact mount prefix while leaving other paths untouched", () => {
    expect(stripMountPrefix("/firstmate", "/firstmate")).toBe("/");
    expect(stripMountPrefix("/firstmate/", "/firstmate")).toBe("/");
    expect(stripMountPrefix("/firstmate/card-start", "/firstmate")).toBe("/card-start");
    expect(stripMountPrefix("/firstmate/setup/abc", "/firstmate")).toBe("/setup/abc");
    expect(stripMountPrefix("/", "/firstmate")).toBe("/");
    expect(stripMountPrefix("/card-start", "/firstmate")).toBe("/card-start");
    expect(stripMountPrefix("/firstmate2/card-start", "/firstmate")).toBe("/firstmate2/card-start");
    expect(stripMountPrefix("/health", "/firstmate")).toBe("/health");
    expect(stripMountPrefix("/secret-drop/abcdefghijklmnopqrst", "/secret-drop")).toBe("/abcdefghijklmnopqrst");
  });

  test("readAllowedLogin trims valid file and returns empty string for missing or whitespace-only file", () => {
    const d = makeTmp("ts-login-");
    expect(readAllowedLogin(join(d, "missing"))).toBe("");
    const ws = join(d, "ws");
    writeFileSync(ws, "   \n\t ");
    expect(readAllowedLogin(ws)).toBe("");
    const ok = join(d, "ok");
    writeFileSync(ok, " owner@example.com \n");
    expect(readAllowedLogin(ok)).toBe("owner@example.com");
  });
});

describe("sameOriginRefusal", () => {
  const mk = (h: Record<string, string>) => new Request("http://localhost/", { method: "POST", headers: h });

  test("normalizes default :443, case, and falls back from empty X-Forwarded-Host to Host", () => {
    expect(sameOriginRefusal(mk({ origin: "https://Rig.Example.ts.net:443", "x-forwarded-host": "rig.example.ts.net:443", "x-forwarded-proto": "https" }))).toBeNull();
    expect(sameOriginRefusal(mk({ origin: "https://rig.example.ts.net", "x-forwarded-host": "RIG.EXAMPLE.TS.NET" }))).toBeNull();
    expect(sameOriginRefusal(mk({ origin: "https://localhost", "x-forwarded-host": "", host: "localhost" }))).toBeNull();
    // Scheme mismatch when X-Forwarded-Proto is https
    expect(sameOriginRefusal(mk({ origin: "http://rig.example.ts.net", "x-forwarded-host": "rig.example.ts.net", "x-forwarded-proto": "https" }))).not.toBeNull();
    expect(sameOriginRefusal(mk({ origin: "not a url", "x-forwarded-host": "rig.example.ts.net" }))).not.toBeNull();
  });

  test("enforces Sec-Fetch-Site and gates Origin: null on non-cross-site", () => {
    expect(sameOriginRefusal(mk({ origin: "null", "sec-fetch-site": "cross-site", "x-forwarded-host": "rig.example.ts.net" }), { allowNullOriginUnlessCrossSite: true })).not.toBeNull();
    expect(sameOriginRefusal(mk({ origin: "null", "sec-fetch-site": "same-origin", "x-forwarded-host": "rig.example.ts.net" }), { allowNullOriginUnlessCrossSite: true })).toBeNull();
    expect(sameOriginRefusal(mk({ origin: "null", "x-forwarded-host": "rig.example.ts.net" }), { allowNullOriginUnlessCrossSite: true })).toBeNull();
    expect(sameOriginRefusal(mk({ origin: "null", "x-forwarded-host": "rig.example.ts.net" }))).not.toBeNull();
  });
});

describe("tailscaleCallerRefusal", () => {
  const selfIps = () => ["127.0.0.1", "::1", "100.74.219.10", "fd7a:115c:a1e0::682d:db0b", "fe80::1%tailscale0"];
  const mkReq = (h: Record<string, string>) => new Request("http://localhost/", { headers: h });

  test("allows remote tailnet IPv4 and IPv6 peers for the configured owner login", () => {
    expect(tailscaleCallerRefusal(mkReq({ "tailscale-user-login": "owner@example.com", "x-forwarded-for": "100.64.0.2" }), "owner@example.com", selfIps)).toBeNull();
    expect(tailscaleCallerRefusal(mkReq({ "tailscale-user-login": "owner@example.com", "x-forwarded-for": "fd7a:115c:a1e0::1" }), "owner@example.com", selfIps)).toBeNull();
  });

  test("fails closed when allowed login is empty or mismatched", () => {
    expect(tailscaleCallerRefusal(mkReq({ "x-forwarded-for": "100.64.0.2" }), "", selfIps)?.reason).toBe("not-configured");
    expect(tailscaleCallerRefusal(mkReq({ "tailscale-user-login": "other@example.com", "x-forwarded-for": "100.64.0.2" }), "owner@example.com", selfIps)?.reason).toBe("bad-login");
    expect(tailscaleCallerRefusal(mkReq({ "x-forwarded-for": "100.64.0.2" }), "owner@example.com", selfIps)?.reason).toBe("bad-login");
  });

  test("rejects missing, comma-separated, bracketed, zoned, port-suffixed, and non-tailnet X-Forwarded-For", () => {
    for (const bad of ["", "100.64.0.2, 100.74.219.10", "[100.64.0.2]", "[::1]", "100.64.0.2:443", "fe80::1%eth0", "not-an-ip", "010.0.0.1"]) {
      const r = tailscaleCallerRefusal(mkReq({ "tailscale-user-login": "owner@example.com", "x-forwarded-for": bad }), "owner@example.com", selfIps);
      expect(r?.reason).toBe("bad-xff");
    }
    for (const nonTs of ["127.0.0.1", "127.42.0.1", "0.0.0.0", "::1", "::", "192.168.1.50", "198.51.100.2", "::ffff:127.0.0.1"]) {
      const r = tailscaleCallerRefusal(mkReq({ "tailscale-user-login": "owner@example.com", "x-forwarded-for": nonTs }), "owner@example.com", selfIps);
      expect(r?.reason).toBe("non-tailnet");
    }
  });

  test("rejects self-node IPv4, IPv6 (compressed & expanded), and IPv4-mapped IPv6 (dotted & hex)", () => {
    for (const self of [
      "100.74.219.10",
      "::ffff:100.74.219.10",
      "::ffff:644a:db0a",
      "0:0:0:0:0:ffff:100.74.219.10",
      "0:0:0:0:0:ffff:644a:db0a",
      "fd7a:115c:a1e0::682d:db0b",
      "FD7A:115C:A1E0:0:0:0:682D:DB0B",
    ]) {
      const r = tailscaleCallerRefusal(mkReq({ "tailscale-user-login": "owner@example.com", "x-forwarded-for": self }), "owner@example.com", selfIps);
      expect(r?.reason).toBe("self-node");
    }
  });

  test("fails closed per address family when local interfaces omit that family's Tailscale IP", () => {
    const noTs = () => ["127.0.0.1", "192.168.1.159"];
    expect(tailscaleCallerRefusal(mkReq({ "tailscale-user-login": "owner@example.com", "x-forwarded-for": "100.64.0.2" }), "owner@example.com", noTs)?.reason).toBe("no-local-tailnet-ip");
    // IPv4-only local interfaces must fail closed for an IPv6 peer (prevents IPv6 self-hairpin during dual-stack bring-up)
    const v4Only = () => ["127.0.0.1", "100.74.219.10"];
    expect(tailscaleCallerRefusal(mkReq({ "tailscale-user-login": "owner@example.com", "x-forwarded-for": "fd7a:115c:a1e0::1" }), "owner@example.com", v4Only)?.reason).toBe("no-local-tailnet-ip");
    // IPv6-only local interfaces must fail closed for an IPv4 peer (and IPv4-mapped IPv6)
    const v6Only = () => ["::1", "fd7a:115c:a1e0::682d:db0b"];
    expect(tailscaleCallerRefusal(mkReq({ "tailscale-user-login": "owner@example.com", "x-forwarded-for": "100.64.0.2" }), "owner@example.com", v6Only)?.reason).toBe("no-local-tailnet-ip");
    expect(tailscaleCallerRefusal(mkReq({ "tailscale-user-login": "owner@example.com", "x-forwarded-for": "::ffff:100.64.0.2" }), "owner@example.com", v6Only)?.reason).toBe("no-local-tailnet-ip");
  });
});
const SC_SOCK = "/run/user/1000/omp-discord-bot/shortcut.sock";
const SD_SOCK = "/run/user/1000/omp-discord-bot/secret-drop.sock";
const BOTH_MOUNTS: ExpectedServeMount[] = [
  { mount: "/secret-drop", socketPath: SD_SOCK },
  { mount: "/firstmate", socketPath: SC_SOCK },
];

const serveJson = (obj: unknown) => JSON.stringify(obj);

describe("evaluateTailscaleServeDrift", () => {
  test("returns ok when TCP :443 HTTPS is enabled, Funnel is off on :443, and mounts match unix: or http+unix://", () => {
    const raw = serveJson({
      TCP: { "443": { HTTPS: true }, "10000": { TCPForward: "127.0.0.1:8797" } },
      Web: {
        "omarchy-rig.example.ts.net:443": {
          Handlers: {
            "/firstmate": { Proxy: `unix:${SC_SOCK}` },
            "/secret-drop": { Proxy: `http+unix://${SD_SOCK}` },
            "/reports": { Proxy: "http://127.0.0.1:8790" },
          },
        },
      },
      AllowFunnel: { "omarchy-rig.example.ts.net:10000": true },
    });
    const res = evaluateTailscaleServeDrift(raw, BOTH_MOUNTS, 1_700_000_000_000);
    expect(res).toEqual({ status: "ok", checkedAt: 1_700_000_000_000, mounts: ["/secret-drop", "/firstmate"] });
  });

  test("returns ok for a single active mount even if another unconfigured mount is missing or stale", () => {
    const raw = serveJson({
      TCP: { "443": { HTTPS: true } },
      Web: {
        "rig.ts.net:443": {
          Handlers: {
            "/secret-drop": { Proxy: `unix:${SD_SOCK}` },
            "/firstmate": { Proxy: "http://127.0.0.1:47823" },
          },
        },
      },
    });
    const res = evaluateTailscaleServeDrift(raw, [{ mount: "/secret-drop", socketPath: SD_SOCK }], 42);
    expect(res).toEqual({ status: "ok", checkedAt: 42, mounts: ["/secret-drop"] });
  });

  test("detects stale loopback TCP targets (11-27 incident), wrong unix sockets, missing mounts, empty config, and non-443 ports", () => {
    const staleTcp = serveJson({
      TCP: { "443": { HTTPS: true } },
      Web: {
        "rig.ts.net:443": {
          Handlers: {
            "/firstmate": { Proxy: "http://127.0.0.1:47823" },
            "/secret-drop": { Proxy: "http://127.0.0.1:47824/secret-drop" },
          },
        },
      },
    });
    const rTcp = evaluateTailscaleServeDrift(staleTcp, BOTH_MOUNTS, 100);
    expect(rTcp.status).toBe("drifted");
    if (rTcp.status === "drifted") {
      expect(rTcp.drifted).toHaveLength(2);
      expect(rTcp.drifted[0]).toEqual({
        mount: "/secret-drop",
        expected: `unix:${SD_SOCK}`,
        actual: "http://127.0.0.1:47824/secret-drop",
        fixCommand: `sudo tailscale serve --bg --set-path /secret-drop unix:${SD_SOCK}`,
      });
      expect(rTcp.drifted[1]).toEqual({
        mount: "/firstmate",
        expected: `unix:${SC_SOCK}`,
        actual: "http://127.0.0.1:47823/",
        fixCommand: `sudo tailscale serve --bg --set-path /firstmate unix:${SC_SOCK}`,
      });
    }

    const wrongSock = serveJson({
      TCP: { "443": { HTTPS: true } },
      Web: { "rig.ts.net:443": { Handlers: { "/firstmate": { Proxy: "unix:/run/user/1000/omp-discord-bot/wrong.sock" } } } },
    });
    const rWrong = evaluateTailscaleServeDrift(wrongSock, [{ mount: "/firstmate", socketPath: SC_SOCK }]);
    expect(rWrong.status).toBe("drifted");
    if (rWrong.status === "drifted") expect(rWrong.drifted[0]!.actual).toContain("wrong.sock");

    const only8443 = serveJson({
      TCP: { "443": { HTTPS: true }, "8443": { HTTPS: true } },
      Web: { "rig.ts.net:8443": { Handlers: { "/firstmate": { Proxy: `unix:${SC_SOCK}` } } } },
    });
    const r8443 = evaluateTailscaleServeDrift(only8443, [{ mount: "/firstmate", socketPath: SC_SOCK }]);
    expect(r8443.status).toBe("drifted");
    if (r8443.status === "drifted") expect(r8443.drifted[0]!.actual).toBe("(missing)");

    const emptyObj = evaluateTailscaleServeDrift("{}", [{ mount: "/firstmate", socketPath: SC_SOCK }]);
    expect(emptyObj.status).toBe("drifted");
    if (emptyObj.status === "drifted") {
      expect(emptyObj.drifted[0]!.actual).toContain("TCP :443 HTTPS disabled");
      expect(emptyObj.drifted[0]!.actual).toContain("(missing)");
    }
  });

  test("detects disabled/non-HTTPS TCP :443, AllowFunnel on :443, non-proxy handlers, shadowed subpaths, missing mounts on active :443, and multi-vhost conflicts", () => {
    // TCP["443"] TCPForward or HTTPS: false
    for (const tcp443 of [{ TCPForward: "127.0.0.1:4430" }, { HTTPS: false }]) {
      const noTcpHttps = serveJson({
        TCP: { "443": tcp443 },
        Web: { "rig.ts.net:443": { Handlers: { "/firstmate": { Proxy: `unix:${SC_SOCK}` } } } },
      });
      const rNoHttps = evaluateTailscaleServeDrift(noTcpHttps, [{ mount: "/firstmate", socketPath: SC_SOCK }]);
      expect(rNoHttps.status).toBe("drifted");
      if (rNoHttps.status === "drifted") expect(rNoHttps.drifted[0]!.actual).toContain("TCP :443 HTTPS disabled");
    }
    // AllowFunnel enabled on :443
    const funnel443 = serveJson({
      TCP: { "443": { HTTPS: true } },
      Web: { "rig.ts.net:443": { Handlers: { "/firstmate": { Proxy: `unix:${SC_SOCK}` } } } },
      AllowFunnel: { "rig.ts.net:443": true },
    });
    const rFunnel = evaluateTailscaleServeDrift(funnel443, [{ mount: "/firstmate", socketPath: SC_SOCK }]);
    expect(rFunnel.status).toBe("drifted");
    if (rFunnel.status === "drifted") expect(rFunnel.drifted[0]!.actual).toContain("AllowFunnel enabled on :443");

    // Non-proxy handlers (Path, Text, empty)
    for (const handler of [{ Path: "/var/www" }, { Text: "hello" }, {}]) {
      const nonProxy = serveJson({
        TCP: { "443": { HTTPS: true } },
        Web: { "rig.ts.net:443": { Handlers: { "/firstmate": handler } } },
      });
      const rNp = evaluateTailscaleServeDrift(nonProxy, [{ mount: "/firstmate", socketPath: SC_SOCK }]);
      expect(rNp.status).toBe("drifted");
      if (rNp.status === "drifted") expect(rNp.drifted[0]!.actual).toBe("(non-proxy handler)");
    }

    // Subpath shadowing (/firstmate/ or /firstmate/card-start pointing elsewhere)
    const shadowed = serveJson({
      TCP: { "443": { HTTPS: true } },
      Web: {
        "rig.ts.net:443": {
          Handlers: {
            "/firstmate": { Proxy: `unix:${SC_SOCK}` },
            "/firstmate/card-start": { Proxy: "http://127.0.0.1:47823/card-start" },
          },
        },
      },
    });
    const rShadow = evaluateTailscaleServeDrift(shadowed, [{ mount: "/firstmate", socketPath: SC_SOCK }]);
    expect(rShadow.status).toBe("drifted");
    if (rShadow.status === "drifted") {
      expect(rShadow.drifted[0]!.actual).toContain("subpath /firstmate/card-start -> http://127.0.0.1:47823/card-start");
    }

    // Subpath pointing at the same valid Unix socket is allowed
    const validSubpath = serveJson({
      TCP: { "443": { HTTPS: true } },
      Web: {
        "rig.ts.net:443": {
          Handlers: {
            "/firstmate": { Proxy: `unix:${SC_SOCK}` },
            "/firstmate/": { Proxy: `http+unix://${SC_SOCK}` },
          },
        },
      },
    });
    expect(evaluateTailscaleServeDrift(validSubpath, [{ mount: "/firstmate", socketPath: SC_SOCK }]).status).toBe("ok");

    // Active :443 Web config with only unrelated handlers (or only a subpath without exact mount) returns "(missing)"
    const active443Missing = serveJson({
      TCP: { "443": { HTTPS: true } },
      Web: { "rig.ts.net:443": { Handlers: { "/reports": { Proxy: "http://127.0.0.1:8790" } } } },
    });
    const rActiveMissing = evaluateTailscaleServeDrift(active443Missing, [{ mount: "/firstmate", socketPath: SC_SOCK }]);
    expect(rActiveMissing.status).toBe("drifted");
    if (rActiveMissing.status === "drifted") expect(rActiveMissing.drifted[0]!.actual).toBe("(missing)");

    const subpathOnlyMissing = serveJson({
      TCP: { "443": { HTTPS: true } },
      Web: { "rig.ts.net:443": { Handlers: { "/firstmate/card-start": { Proxy: `unix:${SC_SOCK}` } } } },
    });
    const rSubOnly = evaluateTailscaleServeDrift(subpathOnlyMissing, [{ mount: "/firstmate", socketPath: SC_SOCK }]);
    expect(rSubOnly.status).toBe("drifted");
    if (rSubOnly.status === "drifted") expect(rSubOnly.drifted[0]!.actual).toBe("(missing)");

    // Multi-vhost :443: second vhost without /firstmate (even with Funnel) is NOT drift;
    // a second vhost mapping /firstmate or a /firstmate/... subpath elsewhere, or enabling Funnel while touching it, IS drift.
    const multiVhostUnrelated = serveJson({
      TCP: { "443": { HTTPS: true } },
      Web: {
        "rig-a.ts.net:443": { Handlers: { "/firstmate": { Proxy: `unix:${SC_SOCK}` } } },
        "rig-b.ts.net:443": { Handlers: { "/public": { Proxy: "http://127.0.0.1:9999" } } },
      },
      AllowFunnel: { "rig-b.ts.net:443": true },
    });
    expect(evaluateTailscaleServeDrift(multiVhostUnrelated, [{ mount: "/firstmate", socketPath: SC_SOCK }]).status).toBe("ok");

    const multiVhostConflict = serveJson({
      TCP: { "443": { HTTPS: true } },
      Web: {
        "rig-a.ts.net:443": { Handlers: { "/firstmate": { Proxy: `unix:${SC_SOCK}` } } },
        "rig-b.ts.net:443": { Handlers: { "/firstmate": { Proxy: "http://127.0.0.1:47823" } } },
      },
    });
    const rMulti = evaluateTailscaleServeDrift(multiVhostConflict, [{ mount: "/firstmate", socketPath: SC_SOCK }]);
    expect(rMulti.status).toBe("drifted");
    if (rMulti.status === "drifted") expect(rMulti.drifted[0]!.actual).toBe("http://127.0.0.1:47823/");

    const multiVhostSubpathFunnel = serveJson({
      TCP: { "443": { HTTPS: true } },
      Web: {
        "rig-a.ts.net:443": { Handlers: { "/firstmate": { Proxy: `unix:${SC_SOCK}` } } },
        "rig-b.ts.net:443": { Handlers: { "/firstmate/card-start": { Proxy: "http://127.0.0.1:47823/card-start" } } },
      },
      AllowFunnel: { "rig-b.ts.net:443": true },
    });
    const rMultiSub = evaluateTailscaleServeDrift(multiVhostSubpathFunnel, [{ mount: "/firstmate", socketPath: SC_SOCK }]);
    expect(rMultiSub.status).toBe("drifted");
    if (rMultiSub.status === "drifted") {
      expect(rMultiSub.drifted[0]!.actual).toContain("subpath /firstmate/card-start -> http://127.0.0.1:47823/card-start");
      expect(rMultiSub.drifted[0]!.actual).toContain("AllowFunnel enabled on :443");
    }
  });

  test("returns parse error for blank or invalid JSON and skipped for empty expected list", () => {
    expect(evaluateTailscaleServeDrift("{}", [], 7)).toEqual({ status: "skipped", checkedAt: 7, mounts: [] });
    for (const bad of ["", "   ", "not-json", "null", "[]", "\"str\""]) {
      const r = evaluateTailscaleServeDrift(bad, BOTH_MOUNTS, 9);
      expect(r.status).toBe("error");
      if (r.status === "error") expect(r.errorKind).toBe("parse");
    }
  });

  test("sanitizes Proxy URLs across schemes (http/https/https+insecure/http+unix), redacts malformed URLs, strips control chars & backticks", () => {
    const raw = serveJson({
      TCP: { "443": { HTTPS: true } },
      Web: {
        "rig.ts.net:443": {
          Handlers: {
            "/firstmate": { Proxy: "HTTPS://user:secret-pass@127.0.0.1:47823/path?token=abc#frag" },
            "/firstmate/alt": { Proxy: "https+insecure://admin:pw@127.0.0.1:8443/api?key=xyz#h" },
            "/secret-drop": { Proxy: "https://bad host`with\ncontrol" },
          },
        },
      },
    });
    const r = evaluateTailscaleServeDrift(raw, BOTH_MOUNTS, 50);
    expect(r.status).toBe("drifted");
    if (r.status === "drifted") {
      expect(r.drifted[0]!.actual).toBe("(malformed URL)");
      expect(r.drifted[1]!.actual).toContain("https://127.0.0.1:47823/path");
      expect(r.drifted[1]!.actual).toContain("subpath /firstmate/alt -> https+insecure://127.0.0.1:8443/api");
      expect(r.drifted[1]!.actual).not.toContain("secret-pass");
      expect(r.drifted[1]!.actual).not.toContain("token=abc");
      expect(r.drifted[1]!.actual).not.toContain("admin:pw");
      expect(r.drifted[1]!.actual).not.toContain("key=xyz");
      expect(r.drifted[1]!.actual).not.toContain("frag");
    }

    // Trailing-slash mount does not duplicate itself as a subpath entry
    const trailing = evaluateTailscaleServeDrift(
      serveJson({
        TCP: { "443": { HTTPS: true } },
        Web: { "rig.ts.net:443": { Handlers: { "/firstmate/": { Proxy: "http://127.0.0.1:47823" } } } },
      }),
      [{ mount: "/firstmate/", socketPath: SC_SOCK }],
      51,
    );
    expect(trailing.status).toBe("drifted");
    if (trailing.status === "drifted") {
      expect(trailing.drifted[0]!.actual).toBe("http://127.0.0.1:47823/");
    }
  });
});

describe("readTailscaleServeStatusJson", () => {
  test("reads stdout on exit 0, classifies non-zero exit, missing binary, timeout, and AbortSignal", async () => {
    const dir = makeTmp("ts-status-");

    const okBin = join(dir, "ts-ok");
    writeFileSync(okBin, '#!/bin/sh\nprintf \'{"TCP":{"443":{"HTTPS":true}}}\'\n', { mode: 0o755 });
    const okRes = await readTailscaleServeStatusJson({ bin: okBin });
    expect(okRes).toEqual({ ok: true, stdout: '{"TCP":{"443":{"HTTPS":true}}}' });

    const failBin = join(dir, "ts-fail");
    writeFileSync(failBin, "#!/bin/sh\nprintf 'daemon `down`\\nline2\\n' >&2\nexit 1\n", { mode: 0o755 });
    const failRes = await readTailscaleServeStatusJson({ bin: failBin });
    expect(failRes.ok).toBe(false);
    if (!failRes.ok) {
      expect(failRes.errorKind).toBe("exit");
      expect(failRes.error).toContain("exited 1");
      expect(failRes.error).toContain("daemon down line2");
      expect(failRes.error).not.toContain("`");
    }

    const enoentRes = await readTailscaleServeStatusJson({ bin: join(dir, "definitely-missing-tailscale") });
    expect(enoentRes.ok).toBe(false);
    if (!enoentRes.ok) expect(enoentRes.errorKind).toBe("spawn");

    const slowBin = join(dir, "ts-slow");
    writeFileSync(slowBin, "#!/bin/sh\nexec sleep 10\n", { mode: 0o755 });
    const t0 = Date.now();
    const timeoutRes = await readTailscaleServeStatusJson({ bin: slowBin, timeoutMs: 150 });
    const elapsedTimeout = Date.now() - t0;
    expect(timeoutRes.ok).toBe(false);
    if (!timeoutRes.ok) expect(timeoutRes.errorKind).toBe("timeout");
    expect(elapsedTimeout).toBeLessThan(2_000);

    const ac = new AbortController();
    const t1 = Date.now();
    setTimeout(() => ac.abort(), 80);
    const abortRes = await readTailscaleServeStatusJson({ bin: slowBin, timeoutMs: 5_000, signal: ac.signal });
    const elapsedAbort = Date.now() - t1;
    expect(abortRes).toEqual({ ok: false, errorKind: "exit", error: "aborted" });
    expect(elapsedAbort).toBeLessThan(2_000);
  });
});

describe("formatTailscaleServeAlert, formatTailscaleServeRecovery, and toServeHealthSummary", () => {
  test("formats drifted alerts with POSIX-quoted fix commands, caps length under 1800 chars, and preserves non-secret /health summary", () => {
    const trickySock = "/run/user/1000/omp-discord-bot/my 'sock' $(id).sock";
    const driftedRes = evaluateTailscaleServeDrift(
      serveJson({
        TCP: { "443": { HTTPS: true } },
        Web: { "rig.ts.net:443": { Handlers: { "/firstmate": { Proxy: "http://127.0.0.1:47823" } } } },
      }),
      [{ mount: "/firstmate", socketPath: trickySock }],
      1234,
    );
    expect(driftedRes.status).toBe("drifted");
    if (driftedRes.status === "drifted") {
      const msg = formatTailscaleServeAlert(driftedRes);
      expect(msg).toContain("Tailscale serve drift detected at bot startup");
      expect(msg).toContain("/firstmate");
      expect(msg).toContain("http://127.0.0.1:47823/");
      expect(msg).toContain(`sudo tailscale serve --bg --set-path /firstmate 'unix:/run/user/1000/omp-discord-bot/my '\\''sock'\\'' $(id).sock'`);
      expect(msg.length).toBeLessThanOrEqual(1_800);

      const health = toServeHealthSummary(driftedRes);
      expect(health).toEqual({
        status: "drifted",
        checkedAt: 1234,
        mounts: ["/firstmate"],
        driftedMounts: ["/firstmate"],
      });
      expect(JSON.stringify(health)).not.toContain("47823");
      expect(JSON.stringify(health)).not.toContain(trickySock);
    }

    // Length cap preserves Fix commands even with many drifted mounts and long actual text
    const manyDrifted = Array.from({ length: 12 }, (_, i) => ({
      mount: `/m${i}`,
      expected: `unix:/run/user/1000/omp-discord-bot/s${i}.sock`,
      actual: "x".repeat(180),
      fixCommand: `sudo tailscale serve --bg --set-path /m${i} unix:/run/user/1000/omp-discord-bot/s${i}.sock`,
    }));
    const capped = formatTailscaleServeAlert({
      status: "drifted",
      checkedAt: 1,
      mounts: manyDrifted.map((d) => d.mount),
      drifted: manyDrifted,
    });
    expect(capped.length).toBeLessThanOrEqual(1_800);
    expect(capped).toContain("🔧 Fix:");
    expect(capped).toContain("sudo tailscale serve --bg --set-path /m11");

    // Error alert & non-secret health summary (no raw stderr in health)
    const errRes = {
      status: "error" as const,
      checkedAt: 555,
      mounts: ["/secret-drop", "/firstmate"],
      errorKind: "exit" as const,
      error: "secret-stderr-detail ".repeat(120),
    };
    const errMsg = formatTailscaleServeAlert(errRes);
    expect(errMsg).toContain("Tailscale serve startup check failed");
    expect(errMsg).toContain("/secret-drop");
    expect(errMsg.length).toBeLessThanOrEqual(1_800);
    const errHealth = toServeHealthSummary(errRes);
    expect(errHealth).toEqual({
      status: "error",
      checkedAt: 555,
      mounts: ["/secret-drop", "/firstmate"],
      driftedMounts: [],
      errorKind: "exit",
    });
    expect(JSON.stringify(errHealth)).not.toContain("secret-stderr-detail");

    // ok and skipped health summaries omit errorKind and report empty driftedMounts
    const okHealth = toServeHealthSummary({ status: "ok", checkedAt: 777, mounts: ["/secret-drop", "/firstmate"] });
    expect(okHealth).toEqual({ status: "ok", checkedAt: 777, mounts: ["/secret-drop", "/firstmate"], driftedMounts: [] });
    expect("errorKind" in okHealth).toBe(false);
    const skipHealth = toServeHealthSummary({ status: "skipped", checkedAt: 888, mounts: [] });
    expect(skipHealth).toEqual({ status: "skipped", checkedAt: 888, mounts: [], driftedMounts: [] });
    expect("errorKind" in skipHealth).toBe(false);

    expect(formatTailscaleServeRecovery(["/secret-drop", "/firstmate"])).toContain("Tailscale serve recovered");
  });
});

describe("runTailscaleServeStartupCheck and reportServeBindState", () => {
  const okJson = serveJson({
    TCP: { "443": { HTTPS: true } },
    Web: {
      "rig.ts.net:443": {
        Handlers: {
          "/secret-drop": { Proxy: `unix:${SD_SOCK}` },
          "/firstmate": { Proxy: `unix:${SC_SOCK}` },
        },
      },
    },
  });
  const driftJson = serveJson({
    TCP: { "443": { HTTPS: true } },
    Web: {
      "rig.ts.net:443": {
        Handlers: {
          "/secret-drop": { Proxy: "http://127.0.0.1:47824" },
          "/firstmate": { Proxy: `unix:${SC_SOCK}` },
        },
      },
    },
  });
  const driftJson2 = serveJson({
    TCP: { "443": { HTTPS: true } },
    Web: {
      "rig.ts.net:443": {
        Handlers: {
          "/secret-drop": { Proxy: "http://127.0.0.1:47824" },
          "/firstmate": { Proxy: "http://127.0.0.1:47823" },
        },
      },
    },
  });

  test("immediate ok performs 1 read and sends 0 alerts; empty expected skips with 0 reads", async () => {
    const alerts: string[] = [];
    const logs: string[] = [];
    let reads = 0;

    const skipRes = await runTailscaleServeStartupCheck({
      expected: [],
      readStatus: async () => {
        reads++;
        return { ok: true, stdout: okJson };
      },
      alert: (m) => (alerts.push(m), true),
      log: (m) => logs.push(m),
    });
    expect(skipRes?.status).toBe("skipped");
    expect(reads).toBe(0);
    expect(alerts).toHaveLength(0);

    const okRes = await runTailscaleServeStartupCheck({
      expected: BOTH_MOUNTS,
      readStatus: async () => {
        reads++;
        return { ok: true, stdout: okJson };
      },
      alert: (m) => (alerts.push(m), true),
      log: (m) => logs.push(m),
      retryDelaysMs: [10, 10, 10],
    });
    expect(okRes?.status).toBe("ok");
    expect(reads).toBe(1);
    expect(alerts).toHaveLength(0);
  });

  test("transient drift or read error healing on retry returns ok with 0 alerts", async () => {
    for (const first of [
      { ok: true as const, stdout: driftJson },
      { ok: false as const, errorKind: "exit" as const, error: "tailscaled starting" },
    ]) {
      const alerts: string[] = [];
      let n = 0;
      const res = await runTailscaleServeStartupCheck({
        expected: BOTH_MOUNTS,
        readStatus: async (): Promise<ServeStatusReadResult> => (++n === 1 ? first : { ok: true, stdout: okJson }),
        alert: (m) => (alerts.push(m), true),
        log: () => {},
        retryDelaysMs: [5, 5, 5],
      });
      expect(res?.status).toBe("ok");
      expect(n).toBe(2);
      expect(alerts).toHaveLength(0);
    }
  });

  test("persistent drift alerts once per incident signature (after 3 retries), suppresses duplicate, alerts on signature change, and posts recovery on ok", async () => {
    const dir = makeTmp("ts-dedup-");
    const stateFile = join(dir, "tailscale-serve-alert.json");
    const alerts: string[] = [];
    let reads = 0;

    // 1st incident -> 4 attempts (1 + 3 retries), 1 alert, persists mode-0600 state file
    const r1 = await runTailscaleServeStartupCheck({
      expected: BOTH_MOUNTS,
      readStatus: async () => {
        reads++;
        return { ok: true, stdout: driftJson };
      },
      alert: (m) => (alerts.push(m), true),
      log: () => {},
      retryDelaysMs: [1, 1, 1],
      stateFile,
    });
    expect(r1?.status).toBe("drifted");
    expect(reads).toBe(4);
    expect(alerts).toHaveLength(1);
    expect(existsSync(stateFile)).toBe(true);
    expect(statSync(stateFile).mode & 0o777).toBe(0o600);

    // Repeat identical drift -> suppressed (0 new alerts)
    const r2 = await runTailscaleServeStartupCheck({
      expected: BOTH_MOUNTS,
      readStatus: async () => ({ ok: true, stdout: driftJson }),
      alert: (m) => (alerts.push(m), true),
      log: () => {},
      retryDelaysMs: [1, 1, 1],
      stateFile,
    });
    expect(r2?.status).toBe("drifted");
    expect(alerts).toHaveLength(1);

    // Changed drift signature -> alerts again
    const r3 = await runTailscaleServeStartupCheck({
      expected: BOTH_MOUNTS,
      readStatus: async () => ({ ok: true, stdout: driftJson2 }),
      alert: (m) => (alerts.push(m), true),
      log: () => {},
      retryDelaysMs: [1, 1, 1],
      stateFile,
    });
    expect(r3?.status).toBe("drifted");
    expect(alerts).toHaveLength(2);

    // Subsequent ok -> 1 recovery alert and deletes empty stateFile
    const r4 = await runTailscaleServeStartupCheck({
      expected: BOTH_MOUNTS,
      readStatus: async () => ({ ok: true, stdout: okJson }),
      alert: (m) => (alerts.push(m), true),
      log: () => {},
      retryDelaysMs: [1, 1, 1],
      stateFile,
    });
    expect(r4?.status).toBe("ok");
    expect(alerts).toHaveLength(3);
    expect(alerts[2]).toContain("Tailscale serve recovered");
    expect(existsSync(stateFile)).toBe(false);

    // Next ok -> 0 additional alerts
    await runTailscaleServeStartupCheck({
      expected: BOTH_MOUNTS,
      readStatus: async () => ({ ok: true, stdout: okJson }),
      alert: (m) => (alerts.push(m), true),
      log: () => {},
      retryDelaysMs: [1, 1, 1],
      stateFile,
    });
    expect(alerts).toHaveLength(3);

    // Corrupted stateFile JSON degrades safely (logs + still alerts + overwrites with valid JSON)
    writeFileSync(stateFile, "{corrupted-json", { mode: 0o600 });
    const corruptLogs: string[] = [];
    await runTailscaleServeStartupCheck({
      expected: BOTH_MOUNTS,
      readStatus: async () => ({ ok: true, stdout: driftJson }),
      alert: (m) => (alerts.push(m), true),
      log: (m) => corruptLogs.push(m),
      retryDelaysMs: [],
      stateFile,
    });
    expect(alerts).toHaveLength(4);
    expect(corruptLogs.some((l) => l.includes("state read failed"))).toBe(true);
    expect(JSON.parse(readFileSync(stateFile, "utf8")).serve.sig).toContain("drifted:");
  });

  test("persistent read error alerts once, deduplicates repeats, and posts recovery on ok", async () => {
    const dir = makeTmp("ts-err-dedup-");
    const stateFile = join(dir, "tailscale-serve-alert.json");
    const alerts: string[] = [];
    let reads = 0;

    const r1 = await runTailscaleServeStartupCheck({
      expected: BOTH_MOUNTS,
      readStatus: async () => {
        reads++;
        return { ok: false, errorKind: "exit", error: "failed to connect to tailscaled" };
      },
      alert: (m) => (alerts.push(m), true),
      log: () => {},
      retryDelaysMs: [1, 1, 1],
      stateFile,
    });
    expect(r1?.status).toBe("error");
    expect(reads).toBe(4);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toContain("Tailscale serve startup check failed");

    await runTailscaleServeStartupCheck({
      expected: BOTH_MOUNTS,
      readStatus: async () => ({ ok: false, errorKind: "exit", error: "still down" }),
      alert: (m) => (alerts.push(m), true),
      log: () => {},
      retryDelaysMs: [1, 1, 1],
      stateFile,
    });
    expect(alerts).toHaveLength(1);

    await runTailscaleServeStartupCheck({
      expected: BOTH_MOUNTS,
      readStatus: async () => ({ ok: true, stdout: okJson }),
      alert: (m) => (alerts.push(m), true),
      log: () => {},
      retryDelaysMs: [1, 1, 1],
      stateFile,
    });
    expect(alerts).toHaveLength(2);
    expect(alerts[1]).toContain("Tailscale serve recovered");
  });

  test("reportServeBindState alerts once per failed-mount set, recovers cleanly, and preserves serve slot in stateFile", async () => {
    const dir = makeTmp("ts-bind-");
    const stateFile = join(dir, "tailscale-serve-alert.json");
    const alerts: string[] = [];

    // Seed serve slot via a drifted startup check
    await runTailscaleServeStartupCheck({
      expected: [{ mount: "/firstmate", socketPath: SC_SOCK }],
      readStatus: async () => ({ ok: true, stdout: driftJson2 }),
      alert: () => true,
      log: () => {},
      retryDelaysMs: [],
      stateFile,
    });
    expect(JSON.parse(readFileSync(stateFile, "utf8")).serve).toBeDefined();

    // Bind failure alerts once
    await reportServeBindState({ failedMounts: ["/secret-drop"], activeMounts: ["/firstmate"], stateFile, alert: (m) => (alerts.push(m), true), log: () => {} });
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toContain("failed to bind at startup");
    expect(alerts[0]).toContain("/secret-drop");

    // Duplicate bind failure suppressed
    await reportServeBindState({ failedMounts: ["/secret-drop"], activeMounts: ["/firstmate"], stateFile, alert: (m) => (alerts.push(m), true), log: () => {} });
    expect(alerts).toHaveLength(1);

    // Changed bind failure set alerts again
    await reportServeBindState({ failedMounts: ["/secret-drop", "/firstmate"], activeMounts: [], stateFile, alert: (m) => (alerts.push(m), true), log: () => {} });
    expect(alerts).toHaveLength(2);

    // Bind recovery posts 1 recovery line while preserving existing serve slot
    await reportServeBindState({ failedMounts: [], activeMounts: ["/secret-drop", "/firstmate"], stateFile, alert: (m) => (alerts.push(m), true), log: () => {} });
    expect(alerts).toHaveLength(3);
    expect(alerts[2]).toContain("Tailscale Unix-socket listeners recovered");
    const remaining = JSON.parse(readFileSync(stateFile, "utf8"));
    expect(remaining.bind).toBeUndefined();
    expect(remaining.serve).toBeDefined();
  });

  test("failed alert delivery does not persist or clear dedup state, so the next startup retries", async () => {
    const dir = makeTmp("ts-alert-fail-");
    const stateFile = join(dir, "tailscale-serve-alert.json");
    const delivered: string[] = [];
    let attempts = 0;

    // Drift alert fails -> stateFile must NOT be written
    await runTailscaleServeStartupCheck({
      expected: BOTH_MOUNTS,
      readStatus: async () => ({ ok: true, stdout: driftJson }),
      alert: async () => {
        attempts++;
        return false;
      },
      log: () => {},
      retryDelaysMs: [],
      stateFile,
    });
    expect(attempts).toBe(1);
    expect(existsSync(stateFile)).toBe(false);

    // Next startup retries drift alert -> succeeds -> stateFile written
    await runTailscaleServeStartupCheck({
      expected: BOTH_MOUNTS,
      readStatus: async () => ({ ok: true, stdout: driftJson }),
      alert: async (m) => {
        delivered.push(m);
        return true;
      },
      log: () => {},
      retryDelaysMs: [],
      stateFile,
    });
    expect(delivered).toHaveLength(1);
    expect(existsSync(stateFile)).toBe(true);

    // Recovery alert fails -> stateFile must NOT be cleared
    await runTailscaleServeStartupCheck({
      expected: BOTH_MOUNTS,
      readStatus: async () => ({ ok: true, stdout: okJson }),
      alert: async () => false,
      log: () => {},
      retryDelaysMs: [],
      stateFile,
    });
    expect(existsSync(stateFile)).toBe(true);

    // Next ok startup retries recovery alert -> succeeds -> stateFile removed
    await runTailscaleServeStartupCheck({
      expected: BOTH_MOUNTS,
      readStatus: async () => ({ ok: true, stdout: okJson }),
      alert: async (m) => {
        delivered.push(m);
        return true;
      },
      log: () => {},
      retryDelaysMs: [],
      stateFile,
    });
    expect(delivered).toHaveLength(2);
    expect(delivered[1]).toContain("Tailscale serve recovered");
    expect(existsSync(stateFile)).toBe(false);

    // Same confirmation rule for reportServeBindState (failure + recovery)
    await reportServeBindState({ failedMounts: ["/secret-drop"], activeMounts: [], stateFile, alert: async () => false, log: () => {} });
    expect(existsSync(stateFile)).toBe(false);
    await reportServeBindState({ failedMounts: ["/secret-drop"], activeMounts: [], stateFile, alert: async (m) => (delivered.push(m), true), log: () => {} });
    expect(delivered).toHaveLength(3);
    expect(existsSync(stateFile)).toBe(true);
    await reportServeBindState({ failedMounts: [], activeMounts: ["/secret-drop"], stateFile, alert: async () => false, log: () => {} });
    expect(existsSync(stateFile)).toBe(true);
    await reportServeBindState({ failedMounts: [], activeMounts: ["/secret-drop"], stateFile, alert: async (m) => (delivered.push(m), true), log: () => {} });
    expect(delivered).toHaveLength(4);
    expect(existsSync(stateFile)).toBe(false);
  });

  test("AbortSignal cancels before start, during read, and during retry wait without alerting", async () => {
    const alerts: string[] = [];

    // Already aborted
    const preAborted = new AbortController();
    preAborted.abort();
    let called = 0;
    const rPre = await runTailscaleServeStartupCheck({
      expected: BOTH_MOUNTS,
      readStatus: async () => {
        called++;
        return { ok: true, stdout: okJson };
      },
      alert: (m) => (alerts.push(m), true),
      log: () => {},
      signal: preAborted.signal,
    });
    expect(rPre).toBeNull();
    expect(called).toBe(0);

    // Aborted during retry wait resolves without waiting 10s
    const midWait = new AbortController();
    const t0 = Date.now();
    const p = runTailscaleServeStartupCheck({
      expected: BOTH_MOUNTS,
      readStatus: async () => {
        setTimeout(() => midWait.abort(), 30);
        return { ok: true, stdout: driftJson };
      },
      alert: (m) => (alerts.push(m), true),
      log: () => {},
      retryDelaysMs: [10_000],
      signal: midWait.signal,
    });
    expect(await p).toBeNull();
    expect(Date.now() - t0).toBeLessThan(1_000);

    // Aborted during in-flight read
    const midRead = new AbortController();
    const rRead = await runTailscaleServeStartupCheck({
      expected: BOTH_MOUNTS,
      readStatus: async (sig) => {
        midRead.abort();
        return { ok: false, errorKind: "exit", error: sig?.aborted ? "aborted" : "other" };
      },
      alert: (m) => (alerts.push(m), true),
      log: () => {},
      retryDelaysMs: [10_000],
      signal: midRead.signal,
    });
    expect(rRead).toBeNull();
    expect(alerts).toHaveLength(0);
  });
});
