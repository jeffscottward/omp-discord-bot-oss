/**
 * Shared Unix-socket listener and Tailscale caller guard for tailnet-only bot HTTP endpoints
 * (`src/shortcut.ts` and `src/secretdrop.ts`).
 *
 * Card card-start-loopback-header-forge:
 * - Layer 1: Bind mode-0600 Unix sockets under `/run/user/<uid>/omp-discord-bot/` (masked with an empty
 *   private tmpfs inside every `fm_isolate` bwrap job and `fm_push_broker` transient unit; reachable by
 *   `tailscaled` running as root). Numeric TCP ports are accepted only as explicit test arguments.
 * - Layer 2: Fail closed on missing login config (read per request), wrong `Tailscale-User-Login`,
 *   missing/malformed/non-tailnet `X-Forwarded-For`, missing local tailnet IP for the peer's address family,
 *   or self-node `X-Forwarded-For` (blocks tailnet hairpin from shared-netns sandboxes).
 */
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { BlockList, isIP } from "node:net";
import { homedir, networkInterfaces } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/** Tailnet login allowed to use `/firstmate` and `/secret-drop` (forwarded by `tailscale serve` as `Tailscale-User-Login`). */
export const LOGIN_FILE = join(homedir(), ".config", "omp-discord", "shortcut-login");

export type ServeListen = number | { unix: string };

export type CallerRefusal = { message: string; reason: string };

/** Linux `sockaddr_un.sun_path` limit (108 bytes including NUL terminator). */
const MAX_UNIX_SOCKET_BYTES = 107;

/** Tailscale peer IPv4 (CGNAT 100.64.0.0/10) and IPv6 (ULA fd7a:115c:a1e0::/48) ranges tracked per family. */
const TAILSCALE_V4 = new BlockList();
TAILSCALE_V4.addSubnet("100.64.0.0", 10, "ipv4");
const TAILSCALE_V6 = new BlockList();
TAILSCALE_V6.addSubnet("fd7a:115c:a1e0::", 48, "ipv6");

/**
 * Resolve the production Unix-socket listen target.
 * Deliberately pins default sockets under `/run/user/<uid>/omp-discord-bot/` (ignoring `XDG_RUNTIME_DIR`)
 * so they remain inside the `/run/user/<uid>` tmpfs mask enforced by `scripts/fm_isolate.py` and `scripts/fm_push_broker.py`.
 */
export function defaultUnixListen(
  envVar: string,
  fileName: string,
  env: NodeJS.ProcessEnv = process.env,
  uid?: number,
): { unix: string } {
  const id = uid ?? process.getuid?.();
  if (typeof id !== "number") {
    throw new Error(`cannot determine UID for Unix socket path (${fileName})`);
  }
  const override = env[envVar]?.trim();
  if (override) {
    if (!isUnderRuntimeMask(override, id) || override.split("/").includes("..")) {
      throw new Error(`refusing ${envVar} outside /run/user/${id}/: ${override}`);
    }
    return { unix: override };
  }
  return { unix: `/run/user/${id}/omp-discord-bot/${fileName}` };
}

/** Return true when `socketPath` sits inside the bwrap-masked `/run/user/<uid>/` tree. */
export function isUnderRuntimeMask(socketPath: string, uid?: number): boolean {
  const id = uid ?? process.getuid?.();
  if (typeof id !== "number") return false;
  return socketPath.startsWith(`/run/user/${id}/`);
}

/**
 * Validate and prepare a Unix-socket path synchronously before binding.
 * Walks existing ancestors of `dirname(socketPath)` with `lstatSync` to reject symlinks before creating or
 * chmodding directories, refuses sticky/group/world-writable or root/home parents, and unlinks an existing
 * target only when `lstatSync` confirms it is a Unix socket.
 */
export function prepareUnixSocket(socketPath: string): string {
  const segs = socketPath.split("/");
  if (
    !socketPath ||
    socketPath.includes("\0") ||
    !isAbsolute(socketPath) ||
    socketPath.endsWith("/") ||
    segs.includes("..") ||
    segs.includes(".") ||
    Buffer.byteLength(socketPath, "utf8") > MAX_UNIX_SOCKET_BYTES
  ) {
    throw new Error(`refusing invalid Unix socket path: ${socketPath}`);
  }
  const myUid = process.getuid?.();
  if (typeof myUid !== "number") {
    throw new Error("cannot determine current UID for Unix socket ownership check");
  }
  const dir = dirname(socketPath);
  const home = homedir();
  if (dir === "/" || dir === home) {
    throw new Error(`refusing root or home directory as socket parent: ${dir}`);
  }

  // Walk every existing ancestor component from `/` down to `dir` so no intermediate symlink redirects mkdir/chmod.
  const parts = dir.split("/").filter(Boolean);
  let cur = "";
  for (const part of parts) {
    cur += `/${part}`;
    try {
      const st = lstatSync(cur);
      if (st.isSymbolicLink() || !st.isDirectory()) {
        throw new Error(`refusing non-directory or symlink socket ancestor: ${cur}`);
      }
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") break;
      throw e;
    }
  }

  let dirExists = false;
  try {
    const st = lstatSync(dir);
    dirExists = true;
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new Error(`refusing non-directory or symlink socket parent: ${dir}`);
    }
    if (st.uid !== myUid) {
      throw new Error(`refusing socket parent not owned by uid ${myUid}: ${dir} (uid ${st.uid})`);
    }
    if ((st.mode & 0o1022) !== 0) {
      throw new Error(`refusing shared/group-or-world-writable socket parent: ${dir}`);
    }
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  if (!dirExists) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const st = lstatSync(dir);
    if (st.isSymbolicLink() || !st.isDirectory() || st.uid !== myUid) {
      throw new Error(`socket parent failed post-create check: ${dir}`);
    }
  }
  chmodSync(dir, 0o700);

  try {
    const st = lstatSync(socketPath);
    if (!st.isSocket()) {
      throw new Error(`refusing to unlink non-socket at ${socketPath}`);
    }
    unlinkSync(socketPath);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  return socketPath;
}

/** Bind a Tailscale-fronted HTTP server on a mode-0600 Unix socket (or loopback TCP port for tests). */
export function listenTailscaleServer(
  listen: ServeListen,
  opts: {
    fetch: (req: Request) => Response | Promise<Response>;
    error?: (e: Error) => Response;
    maxRequestBodySize?: number;
  },
): Bun.Server<undefined> {
  if (typeof listen === "number") {
    return Bun.serve({ hostname: "127.0.0.1", port: listen, ...opts });
  }
  const sock = prepareUnixSocket(listen.unix);
  const srv = Bun.serve({ unix: sock, ...opts });
  try {
    chmodSync(sock, 0o600);
  } catch (e) {
    srv.stop(true);
    throw e;
  }
  return srv;
}

/** Human-readable log label for a bound `ServeListen` endpoint. */
export function serveEndpointLabel(listen: ServeListen, server: { hostname?: string; port?: number }): string {
  if (typeof listen === "number") {
    return `http://${server.hostname ?? "127.0.0.1"}:${server.port ?? listen}`;
  }
  return `unix:${listen.unix}`;
}

/**
 * Strip an exact leading `tailscale serve --set-path <mount>` prefix so handlers accept both
 * prefixed (`/firstmate/card-start`, `/secret-drop/<id>`) and `unix:`-stripped (`/card-start`, `/<id>`) paths.
 */
export function stripMountPrefix(pathname: string, mount: string): string {
  if (pathname === mount) return "/";
  if (pathname.startsWith(`${mount}/`)) return pathname.slice(mount.length);
  return pathname;
}

/** Read the allowed Tailscale login per request (returns "" on missing/unreadable/empty file -> fails closed). */
export function readAllowedLogin(loginFile = LOGIN_FILE): string {
  try {
    return readFileSync(loginFile, "utf8").trim();
  } catch {
    return "";
  }
}

/**
 * Shared same-origin CSRF check for `Origin` + `Sec-Fetch-Site` headers.
 * Normalizes `X-Forwarded-Host` / `Host` (case + default `:443`/`:80` stripping) and checks scheme when
 * `X-Forwarded-Proto` is `"https"` or `"http"`.
 * When `allowNullOriginUnlessCrossSite` is true (secret-drop HTML form POSTs from older/strict browsers),
 * `Origin: null` is tolerated ONLY when `Sec-Fetch-Site` is not cross-site.
 */
export function sameOriginRefusal(
  req: Request,
  opts: { allowNullOriginUnlessCrossSite?: boolean } = {},
): string | null {
  const secFetchSite = (req.headers.get("sec-fetch-site") ?? "").trim().toLowerCase();
  if (secFetchSite && secFetchSite !== "same-origin" && secFetchSite !== "none") {
    return "Cross-site request refused.";
  }
  const origin = req.headers.get("origin");
  if (!origin) return null;
  if (origin === "null" && opts.allowNullOriginUnlessCrossSite) return null;

  const rawProto = (req.headers.get("x-forwarded-proto") ?? "").trim().toLowerCase();
  const hasProto = rawProto === "https" || rawProto === "http";
  const proto = hasProto ? rawProto : "https";
  const rawHost = req.headers.get("x-forwarded-host")?.trim() || req.headers.get("host")?.trim() || "";
  if (!rawHost) return "Wrong origin.";

  let expectedHost = "";
  let originUrl: URL;
  try {
    expectedHost = new URL(`${proto}://${rawHost}`).host;
    originUrl = new URL(origin);
  } catch {
    return "Wrong origin.";
  }
  if (!expectedHost || originUrl.host !== expectedHost) return "Wrong origin.";
  if (hasProto && originUrl.protocol !== `${proto}:`) return "Wrong origin.";
  return null;
}

/** Collect all local interface IP addresses dynamically (per request; avoids startup boot-race staleness). */
export function localHostIps(): string[] {
  const out: string[] = [];
  for (const addrs of Object.values(networkInterfaces())) {
    if (!addrs) continue;
    for (const a of addrs) {
      if (a.address) out.push(a.address);
    }
  }
  return out;
}

/**
 * Layer 2 caller authentication and self-node hairpin guard.
 * Must run FIRST in every handler (before `Guard` rate-limit/lockout, routing, or body reads).
 * Enforces per-address-family local tailnet IP presence so an IPv4-only local snapshot cannot fail open for IPv6 hairpin (and vice versa).
 */
export function tailscaleCallerRefusal(
  req: Request,
  allowed: string,
  getLocalIps: () => Iterable<string> = localHostIps,
): CallerRefusal | null {
  if (!allowed) {
    return { reason: "not-configured", message: "Not configured." };
  }
  if (req.headers.get("tailscale-user-login") !== allowed) {
    return { reason: "bad-login", message: "Not allowed." };
  }
  const xff = (req.headers.get("x-forwarded-for") ?? "").trim();
  const kind = !xff || xff.includes("%") ? 0 : isIP(xff);
  if (kind === 0) {
    return { reason: "bad-xff", message: "Missing or invalid forwarded address." };
  }
  const ipType = kind === 6 ? "ipv6" : "ipv4";
  const isV4Peer = TAILSCALE_V4.check(xff, ipType); // matches IPv4 100.64/10 AND IPv4-mapped IPv6 ::ffff:100.64/10
  const isV6Peer = !isV4Peer && TAILSCALE_V6.check(xff, ipType);
  if (!isV4Peer && !isV6Peer) {
    return { reason: "non-tailnet", message: "Missing or invalid forwarded address." };
  }

  const localBlock = new BlockList();
  let hasLocalV4 = false;
  let hasLocalV6 = false;
  for (const raw of getLocalIps()) {
    const clean = raw.trim().split("%")[0] ?? "";
    const k = isIP(clean);
    if (k === 0) continue;
    const t = k === 6 ? "ipv6" : "ipv4";
    localBlock.addAddress(clean, t);
    if (TAILSCALE_V4.check(clean, t)) hasLocalV4 = true;
    if (TAILSCALE_V6.check(clean, t)) hasLocalV6 = true;
  }
  if ((isV4Peer && !hasLocalV4) || (isV6Peer && !hasLocalV6)) {
    return { reason: "no-local-tailnet-ip", message: "Self-node verification unavailable." };
  }
  if (localBlock.check(xff, ipType)) {
    return { reason: "self-node", message: "Self-node requests are not allowed. Use another tailnet device." };
  }
  return null;
}
export interface ExpectedServeMount {
  /** Tailscale serve mount path on `:443`, e.g. `"/firstmate"` or `"/secret-drop"`. */
  mount: string;
  /** Absolute Unix socket path bound by the local bot listener. */
  socketPath: string;
}

export interface ServeMountDrift {
  mount: string;
  expected: string;
  actual: string;
  fixCommand: string;
}

export type ServeCheckErrorKind = "spawn" | "timeout" | "exit" | "parse";

export type ServeDriftCheckResult =
  | { status: "skipped"; checkedAt: number; mounts: string[] }
  | { status: "ok"; checkedAt: number; mounts: string[] }
  | { status: "drifted"; checkedAt: number; mounts: string[]; drifted: ServeMountDrift[] }
  | { status: "error"; checkedAt: number; mounts: string[]; errorKind: ServeCheckErrorKind; error: string };

export interface ServeHealthSummary {
  status: "pending" | "skipped" | "ok" | "drifted" | "error";
  checkedAt: number | null;
  mounts: string[];
  driftedMounts: string[];
  errorKind?: ServeCheckErrorKind;
}

export type ServeStatusReadResult =
  | { ok: true; stdout: string }
  | { ok: false; errorKind: Exclude<ServeCheckErrorKind, "parse">; error: string };

export interface StartupServeCheckOptions {
  expected: readonly ExpectedServeMount[];
  /** Defaults to `readTailscaleServeStatusJson({ signal })`. */
  readStatus?: (signal?: AbortSignal) => Promise<ServeStatusReadResult>;
  /** Returns `true` when delivered (or queued under alert pause), `false` if delivery failed. */
  alert: (text: string) => boolean | Promise<boolean>;
  log: (msg: string) => void;
  /** Backoff delays between retries after Attempt 1 fails. Defaults to `[2_000, 5_000, 10_000]`. */
  retryDelaysMs?: readonly number[];
  /** Optional path (e.g. `STATE_DIR/tailscale-serve-alert.json`) for once-per-incident dedup and recovery notices. */
  stateFile?: string;
  /** Defaults to `Date.now`. */
  now?: () => number;
  /** Aborts in-flight subprocess reads and retry waits during shutdown. */
  signal?: AbortSignal;
}

export interface ServeBindReportOptions {
  failedMounts: readonly string[];
  activeMounts: readonly string[];
  stateFile?: string;
  /** Returns `true` when delivered (or queued under alert pause), `false` if delivery failed. */
  alert: (text: string) => boolean | Promise<boolean>;
  log: (msg: string) => void;
  now?: () => number;
}

const DEFAULT_SERVE_RETRY_DELAYS_MS: readonly number[] = [2_000, 5_000, 10_000];
const DEFAULT_SERVE_STATUS_TIMEOUT_MS = 5_000;
const MAX_ALERT_CHARS = 1_800;

interface AlertSlot {
  sig: string;
  at: number;
}

interface ServeAlertState {
  serve?: AlertSlot;
  bind?: AlertSlot;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function sanitizeServeText(raw: string, maxLen: number): string {
  const clean = raw
    .replace(/[\x00-\x1f\x7f]+/g, " ")
    .replace(/`/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (clean.length <= maxLen) return clean;
  return maxLen > 1 ? `${clean.slice(0, maxLen - 1)}…` : clean.slice(0, maxLen);
}

function sanitizeServeTarget(raw: string): string {
  const trimmed = raw.trim();
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
    try {
      const u = new URL(trimmed);
      return sanitizeServeText(`${u.protocol}//${u.host}${u.pathname}`, 120);
    } catch {
      return "(malformed URL)";
    }
  }
  return sanitizeServeText(trimmed, 120);
}

function posixQuote(arg: string): string {
  return /^[A-Za-z0-9._/:+-]+$/.test(arg) ? arg : `'${arg.replace(/'/g, "'\\''")}'`;
}

function readAlertState(stateFile: string | undefined, log: (m: string) => void): ServeAlertState {
  if (!stateFile) return {};
  try {
    const parsed = JSON.parse(readFileSync(stateFile, "utf8")) as unknown;
    if (!isPlainObject(parsed)) return {};
    const out: ServeAlertState = {};
    for (const key of ["serve", "bind"] as const) {
      const slot = parsed[key];
      if (isPlainObject(slot) && typeof slot.sig === "string" && slot.sig.length > 0 && typeof slot.at === "number") {
        out[key] = { sig: slot.sig, at: slot.at };
      }
    }
    return out;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") {
      log(`tailscale-serve alert state read failed: ${(e as Error).message}`);
    }
    return {};
  }
}

function writeAlertState(stateFile: string | undefined, state: ServeAlertState, log: (m: string) => void): void {
  if (!stateFile) return;
  if (!state.serve && !state.bind) {
    try {
      rmSync(stateFile, { force: true });
    } catch (e) {
      log(`tailscale-serve alert state cleanup failed: ${(e as Error).message}`);
    }
    return;
  }
  const tmp = `${stateFile}.tmp.${process.pid}.${randomBytes(4).toString("hex")}`;
  try {
    mkdirSync(dirname(stateFile), { recursive: true, mode: 0o700 });
    writeFileSync(tmp, `${JSON.stringify(state)}\n`, { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, stateFile);
  } catch (e) {
    try {
      rmSync(tmp, { force: true });
    } catch {}
    log(`tailscale-serve alert state write failed: ${(e as Error).message}`);
  }
}

function serveIncidentSignature(result: Extract<ServeDriftCheckResult, { status: "drifted" | "error" }>): string {
  if (result.status === "drifted") {
    return `drifted:${result.drifted
      .map((d) => `${d.mount}|${d.expected}|${d.actual}`)
      .sort()
      .join(";")}`;
  }
  return `error:${result.errorKind}:${[...result.mounts].sort().join(",")}`;
}

function cancellableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted || ms <= 0) return Promise.resolve();
  const { promise, resolve } = Promise.withResolvers<void>();
  const onAbort = () => {
    clearTimeout(timer);
    resolve();
  };
  const timer = setTimeout(() => {
    signal?.removeEventListener("abort", onAbort);
    resolve();
  }, ms);
  timer.unref?.();
  signal?.addEventListener("abort", onAbort, { once: true });
  return promise;
}

/**
 * Evaluate `tailscale serve status --json` output against active bot Unix-socket mounts on HTTPS `:443`.
 * Requires `TCP["443"].HTTPS === true` and at least one `:443` `Web` entry mapping each mount to its bound Unix socket;
 * rejects any `:443` entry that maps the mount or a `<mount>/...` subpath elsewhere or enables `AllowFunnel` while touching them.
 */
export function evaluateTailscaleServeDrift(
  rawJson: string,
  expected: readonly ExpectedServeMount[],
  now = Date.now(),
): ServeDriftCheckResult {
  if (expected.length === 0) {
    return { status: "skipped", checkedAt: now, mounts: [] };
  }
  const mounts = expected.map((e) => e.mount);
  if (!rawJson.trim()) {
    return { status: "error", checkedAt: now, mounts, errorKind: "parse", error: "empty output from tailscale serve status --json" };
  }
  let data: unknown;
  try {
    data = JSON.parse(rawJson);
  } catch {
    return { status: "error", checkedAt: now, mounts, errorKind: "parse", error: "invalid JSON from tailscale serve status --json" };
  }
  if (!isPlainObject(data)) {
    return { status: "error", checkedAt: now, mounts, errorKind: "parse", error: "invalid JSON from tailscale serve status --json" };
  }

  const tcp443 = isPlainObject(data.TCP) && isPlainObject(data.TCP["443"]) ? data.TCP["443"] : null;
  const https443Enabled = tcp443?.HTTPS === true;
  const allowFunnel = isPlainObject(data.AllowFunnel) ? data.AllowFunnel : null;
  const web443: [string, Record<string, unknown>][] = [];
  if (isPlainObject(data.Web)) {
    for (const [hostPort, cfg] of Object.entries(data.Web)) {
      if (hostPort.length > 4 && hostPort.endsWith(":443") && isPlainObject(cfg)) {
        web443.push([hostPort, cfg]);
      }
    }
  }

  const drifted: ServeMountDrift[] = [];
  for (const { mount, socketPath } of expected) {
    const expectedTarget = `unix:${socketPath}`;
    const accepted = new Set([expectedTarget, `http+unix://${socketPath}`]);
    const fixCommand = `sudo tailscale serve --bg --set-path ${posixQuote(mount)} ${posixQuote(expectedTarget)}`;
    const reasons: string[] = [];

    if (!https443Enabled) reasons.push("TCP :443 HTTPS disabled");
    if (web443.length === 0) {
      reasons.push("(missing)");
    } else {
      const subPrefix = mount.endsWith("/") ? mount : `${mount}/`;
      let matched = false;
      let hasWrongMount = false;
      for (const [hostPort, cfg] of web443) {
        const handlers = isPlainObject(cfg.Handlers) ? cfg.Handlers : null;
        let hostTouchesMount = false;
        if (handlers && Object.prototype.hasOwnProperty.call(handlers, mount) && isPlainObject(handlers[mount])) {
          hostTouchesMount = true;
          const h = handlers[mount] as Record<string, unknown>;
          if (typeof h.Proxy === "string" && h.Proxy.trim() !== "") {
            const proxy = h.Proxy.trim();
            if (accepted.has(proxy)) matched = true;
            else {
              hasWrongMount = true;
              reasons.push(sanitizeServeTarget(proxy));
            }
          } else {
            hasWrongMount = true;
            reasons.push("(non-proxy handler)");
          }
        }
        if (handlers) {
          for (const key of Object.keys(handlers).sort()) {
            if (key === mount || !key.startsWith(subPrefix)) continue;
            hostTouchesMount = true;
            const sh = handlers[key];
            const sProxy = isPlainObject(sh) && typeof sh.Proxy === "string" && sh.Proxy.trim() !== "" ? sh.Proxy.trim() : null;
            if (!sProxy) {
              reasons.push(`subpath ${sanitizeServeText(key, 60)} -> (non-proxy handler)`);
            } else if (!accepted.has(sProxy)) {
              reasons.push(`subpath ${sanitizeServeText(key, 60)} -> ${sanitizeServeTarget(sProxy)}`);
            }
          }
        }
        if (hostTouchesMount && allowFunnel?.[hostPort] === true) {
          reasons.push("AllowFunnel enabled on :443");
        }
      }
      if (!matched && !hasWrongMount) {
        reasons.push("(missing)");
      }
    }
    const uniqueReasons = [...new Set(reasons)];
    if (uniqueReasons.length > 0) {
      drifted.push({
        mount,
        expected: expectedTarget,
        actual: sanitizeServeText(uniqueReasons.join("; "), 200),
        fixCommand,
      });
    }
  }

  return drifted.length > 0
    ? { status: "drifted", checkedAt: now, mounts, drifted }
    : { status: "ok", checkedAt: now, mounts };
}

/** Run read-only `tailscale serve status --json` without `sudo`, enforcing timeout and `AbortSignal`. */
export async function readTailscaleServeStatusJson(opts?: {
  bin?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<ServeStatusReadResult> {
  const bin = opts?.bin ?? "tailscale";
  const timeoutMs = opts?.timeoutMs ?? DEFAULT_SERVE_STATUS_TIMEOUT_MS;
  if (opts?.signal?.aborted) {
    return { ok: false, errorKind: "exit", error: "aborted" };
  }
  try {
    const { stdout } = await execFileAsync(bin, ["serve", "status", "--json"], {
      timeout: timeoutMs,
      killSignal: "SIGKILL",
      maxBuffer: 1024 * 1024,
      encoding: "utf8",
      signal: opts?.signal,
    });
    return { ok: true, stdout: String(stdout ?? "") };
  } catch (e) {
    const err = e as NodeJS.ErrnoException & { killed?: boolean; signal?: string | null; stderr?: string | Buffer; code?: string | number };
    if (opts?.signal?.aborted || err.name === "AbortError" || err.code === "ABORT_ERR") {
      return { ok: false, errorKind: "exit", error: "aborted" };
    }
    if (err.code !== "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" && ((err.killed && err.signal === "SIGKILL") || err.code === "ETIMEDOUT")) {
      return { ok: false, errorKind: "timeout", error: `tailscale serve status timed out after ${timeoutMs}ms` };
    }
    if (typeof err.code === "string" && err.code !== "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
      return { ok: false, errorKind: "spawn", error: sanitizeServeText(err.message || err.code, 200) };
    }
    const stderr = typeof err.stderr === "string" ? err.stderr : Buffer.isBuffer(err.stderr) ? err.stderr.toString("utf8") : "";
    const detail = sanitizeServeText(stderr || err.message || "unknown error", 200);
    const prefix = typeof err.code === "number" ? `tailscale serve status exited ${err.code}` : "tailscale serve status failed";
    return { ok: false, errorKind: "exit", error: sanitizeServeText(detail ? `${prefix}: ${detail}` : prefix, 200) };
  }
}

/** Format a Discord `#omp-alerts` message for persistent drift or status-read failure (capped under 2000 chars). */
export function formatTailscaleServeAlert(
  result: Extract<ServeDriftCheckResult, { status: "drifted" | "error" }>,
): string {
  if (result.status === "error") {
    const header = "⚠️ **Tailscale serve startup check failed**";
    const mountsLine = `- Unverified mounts: ${result.mounts.map((m) => `\`${sanitizeServeText(m, 60)}\``).join(", ")}`;
    const prefix = `${header}\n${mountsLine}\n- Error: \``;
    const suffix = "`";
    const budget = Math.max(16, MAX_ALERT_CHARS - prefix.length - suffix.length);
    return `${prefix}${sanitizeServeText(result.error, budget)}${suffix}`;
  }

  const header = "⚠️ **Tailscale serve drift detected at bot startup**";
  const fixLines = ["🔧 Fix:", ...result.drifted.map((d) => `- \`${sanitizeServeText(d.fixCommand, 240)}\``)];
  const fixBlock = fixLines.join("\n");

  const build = (actualCap: number): string => {
    const details = result.drifted.map(
      (d) => `- \`${sanitizeServeText(d.mount, 60)}\`: points at \`${sanitizeServeText(d.actual, actualCap)}\`, expected \`${sanitizeServeText(d.expected, 140)}\``,
    );
    return `${header}\n${details.join("\n")}\n${fixBlock}`;
  };

  for (const cap of [200, 120, 60, 24]) {
    const msg = build(cap);
    if (msg.length <= MAX_ALERT_CHARS) return msg;
  }
  const summary = `${header}\n- Drifted mounts: ${result.drifted.map((d) => `\`${sanitizeServeText(d.mount, 60)}\``).join(", ")}\n${fixBlock}`;
  if (summary.length <= MAX_ALERT_CHARS) return summary;
  return `${header}\n${fixBlock}`.slice(0, MAX_ALERT_CHARS);
}

/** Format one concise `#omp-alerts` recovery line when a previously alerted serve incident resolves. */
export function formatTailscaleServeRecovery(mounts: readonly string[]): string {
  const list = mounts.map((m) => `\`${sanitizeServeText(m, 60)}\``).join(", ");
  return `✅ **Tailscale serve recovered**: ${list} now point at the bot Unix sockets.`;
}

/** Project a drift-check result into the fixed non-secret `/health.tailscaleServeCheck` shape (safe for `sandboxServer`). */
export function toServeHealthSummary(result: ServeDriftCheckResult): ServeHealthSummary {
  if (result.status === "drifted") {
    return {
      status: "drifted",
      checkedAt: result.checkedAt,
      mounts: [...result.mounts],
      driftedMounts: result.drifted.map((d) => d.mount),
    };
  }
  if (result.status === "error") {
    return {
      status: "error",
      checkedAt: result.checkedAt,
      mounts: [...result.mounts],
      driftedMounts: [],
      errorKind: result.errorKind,
    };
  }
  return {
    status: result.status,
    checkedAt: result.checkedAt,
    mounts: [...result.mounts],
    driftedMounts: [],
  };
}

/**
 * Deduplicate and report startup Unix-socket bind failures for configured endpoints (once per incident + recovery).
 * Uses the `bind` slot of `stateFile` without disturbing the `serve` slot.
 */
export async function reportServeBindState(opts: ServeBindReportOptions): Promise<void> {
  const now = opts.now ?? Date.now;
  const state = readAlertState(opts.stateFile, opts.log);
  const failed = [...opts.failedMounts].sort();

  if (failed.length > 0) {
    const sig = `bind:${failed.join(",")}`;
    if (state.bind?.sig === sig) {
      opts.log(`tailscale-serve bind failure already alerted (${failed.join(", ")}); suppressing duplicate`);
      return;
    }
    const list = failed.map((m) => `\`${sanitizeServeText(m, 60)}\``).join(", ");
    const delivered = await opts.alert(`⚠️ **Tailscale Unix-socket listener failed to bind at startup**\n- Failed mounts: ${list}\n- Check \`journalctl --user -u omp-discord-bot\` for the bind error.`);
    if (!delivered) {
      opts.log(`tailscale-serve bind alert delivery failed (${failed.join(", ")}); keeping state unchanged for retry`);
      return;
    }
    state.bind = { sig, at: now() };
    writeAlertState(opts.stateFile, state, opts.log);
    return;
  }

  if (opts.activeMounts.length > 0 && state.bind) {
    const list = opts.activeMounts.map((m) => `\`${sanitizeServeText(m, 60)}\``).join(", ");
    const delivered = await opts.alert(`✅ **Tailscale Unix-socket listeners recovered**: ${list} bound cleanly at startup.`);
    if (!delivered) {
      opts.log(`tailscale-serve bind recovery delivery failed (${opts.activeMounts.join(", ")}); keeping state unchanged for retry`);
      return;
    }
    delete state.bind;
    writeAlertState(opts.stateFile, state, opts.log);
    opts.log(`tailscale-serve bind recovered (${opts.activeMounts.join(", ")})`);
  }
}

/**
 * Run the bot startup `tailscale serve` drift check with bounded retries, `AbortSignal` cancellation,
 * once-per-incident alert deduplication, and recovery notification.
 * Returns `null` when aborted by `signal` during shutdown.
 */
export async function runTailscaleServeStartupCheck(
  opts: StartupServeCheckOptions,
): Promise<ServeDriftCheckResult | null> {
  const readStatus = opts.readStatus ?? ((sig?: AbortSignal) => readTailscaleServeStatusJson({ signal: sig }));
  const retryDelaysMs = opts.retryDelaysMs ?? DEFAULT_SERVE_RETRY_DELAYS_MS;
  const now = opts.now ?? Date.now;

  if (opts.signal?.aborted) return null;
  if (opts.expected.length === 0) {
    opts.log("tailscale-serve check skipped: no unix-socket endpoints active");
    return { status: "skipped", checkedAt: now(), mounts: [] };
  }

  const mounts = opts.expected.map((e) => e.mount);
  let lastResult: ServeDriftCheckResult | null = null;

  for (let attempt = 0; attempt <= retryDelaysMs.length; attempt++) {
    const read = await readStatus(opts.signal);
    if (opts.signal?.aborted) return null;

    const res: ServeDriftCheckResult = read.ok
      ? evaluateTailscaleServeDrift(read.stdout, opts.expected, now())
      : { status: "error", checkedAt: now(), mounts, errorKind: read.errorKind, error: read.error };
    lastResult = res;

    if (res.status === "ok") {
      opts.log(
        attempt > 0
          ? `tailscale-serve check ok after ${attempt} ${attempt === 1 ? "retry" : "retries"}: ${res.mounts.join(", ")} -> unix sockets`
          : `tailscale-serve check ok: ${res.mounts.join(", ")} -> unix sockets`,
      );
      const state = readAlertState(opts.stateFile, opts.log);
      if (state.serve) {
        const delivered = await opts.alert(formatTailscaleServeRecovery(res.mounts));
        if (delivered) {
          delete state.serve;
          writeAlertState(opts.stateFile, state, opts.log);
        } else {
          opts.log("tailscale-serve recovery alert delivery failed; keeping incident state for retry");
        }
      }
      return res;
    }
    if (attempt < retryDelaysMs.length) {
      const delayMs = retryDelaysMs[attempt]!;
      const detail = res.status === "drifted" ? res.drifted.map((d) => `${d.mount}=${d.actual}`).join(", ") : res.status === "error" ? res.error : "";
      opts.log(`tailscale-serve check ${res.status} on attempt ${attempt + 1} (${detail}); retrying in ${delayMs}ms`);
      await cancellableSleep(delayMs, opts.signal);
      if (opts.signal?.aborted) return null;
    }
  }

  if (!lastResult || lastResult.status === "ok" || lastResult.status === "skipped") return lastResult;

  const summary =
    lastResult.status === "drifted"
      ? lastResult.drifted.map((d) => `${d.mount} -> ${d.actual} (expected ${d.expected})`).join("; ")
      : `${lastResult.errorKind}: ${lastResult.error}`;
  const sig = serveIncidentSignature(lastResult);
  const state = readAlertState(opts.stateFile, opts.log);
  if (state.serve?.sig === sig) {
    opts.log(`tailscale-serve check ${lastResult.status} (already alerted; suppressing duplicate): ${summary}`);
    return lastResult;
  }

  opts.log(`tailscale-serve check ${lastResult.status}: ${summary}`);
  const delivered = await opts.alert(formatTailscaleServeAlert(lastResult));
  if (!delivered) {
    opts.log(`tailscale-serve alert delivery failed (${lastResult.status}); keeping dedup state unchanged for retry`);
    return lastResult;
  }
  state.serve = { sig, at: lastResult.checkedAt };
  writeAlertState(opts.stateFile, state, opts.log);
  return lastResult;
}
