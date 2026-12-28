// OMP extension (card neon-first-e2big-root-fix): scrub oversized process.env entries before
// child spawns (`agy`, MCP servers, `omp-notify`) so Linux `execve(2)` / `posix_spawn(3)`
// cannot fail with `E2BIG: argument list too long` when `<cwd>/.env` contains > 128 KiB values.
// Installed as a regular `0644` file in `~/.omp/agent/extensions/e2big-env-guard.ts` by
// `bot-install` and `kit/install.sh`. Never alters `.env` files on disk and stays silent on stdio.

/** Per-entry UTF-8 `KEY=VALUE\0` ceiling (120 KiB, safely below Linux x86_64 128 KiB MAX_ARG_STRLEN). */
export const MAX_ENV_ENTRY_BYTES = 122_880;
/** Combined `envp` budget including 8-byte pointers (512 KiB, safe under Linux 2 MiB and macOS 1 MiB ARG_MAX). */
export const MAX_ENV_TOTAL_BYTES = 524_288;

const ENV_POINTER_BYTES = 8;

export const PROTECTED_ENV_EXACT: ReadonlySet<string> = new Set([
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "TERM",
  "LANG",
  "TZ",
  "PWD",
  "TMPDIR",
  "DISPLAY",
  "WAYLAND_DISPLAY",
  "DBUS_SESSION_BUS_ADDRESS",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "all_proxy",
  "no_proxy",
  "NODE_USE_ENV_PROXY",
  "GIT_SSH_COMMAND",
  "GIT_TERMINAL_PROMPT",
  "RSYNC_RSH",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "NODE_EXTRA_CA_CERTS",
  "PLAYWRIGHT_BROWSERS_PATH",
  "HF_TOKEN_PATH",
  "PNPM_HOME",
]);

export const PROTECTED_ENV_PREFIXES = [
  "LC_",
  "XDG_",
  "HERDR_",
  "OMP_",
  "FM_", // old-name-ok: jobs started before the rename
  "MC_",
  "MISE_",
  "SSH_",
  "BUN_",
  "NODE_",
  "PI_",
  "GIT_",
  "UV_",
  "pnpm_config_",
] as const;

export interface ScrubEnvOptions {
  maxEntryBytes?: number;
  maxTotalBytes?: number;
  protectedExact?: ReadonlySet<string>;
  protectedPrefixes?: readonly string[];
  /** Call libc `unsetenv(k)` best-effort when mutating `process.env` (default true for `process.env`). */
  syncNativeEnviron?: boolean;
}

export interface ScrubEnvRemoved {
  key: string;
  bytes: number;
  reason: "entry_limit" | "total_limit";
}

export interface ScrubEnvResult {
  removed: ScrubEnvRemoved[];
  totalBytesBefore: number;
  totalBytesAfter: number;
}

interface EnvEntry {
  key: string;
  stringBytes: number;
  totalBytes: number;
}

let cachedUnsetenv: ((name: Uint8Array) => number) | null | undefined;

function loadNativeUnsetenv(): ((name: Uint8Array) => number) | null {
  if (cachedUnsetenv !== undefined) return cachedUnsetenv;
  cachedUnsetenv = null;
  try {
    // Best-effort C `environ` cleanup so native Rust addons (`pi_natives`) see scrubbed vars too.
    const ffi = require("bun:ffi") as {
      dlopen?: (path: string, symbols: Record<string, { args: string[]; returns: string }>) => {
        symbols?: { unsetenv?: (name: Uint8Array) => number };
      };
    };
    if (typeof ffi?.dlopen !== "function") return null;
    const candidates = process.platform === "darwin"
      ? ["libSystem.B.dylib"]
      : ["libc.so.6", "libc.so"];
    for (const soname of candidates) {
      try {
        const lib = ffi.dlopen(soname, {
          unsetenv: { args: ["cstring"], returns: "i32" },
        });
        if (typeof lib?.symbols?.unsetenv === "function") {
          cachedUnsetenv = lib.symbols.unsetenv;
          return cachedUnsetenv;
        }
      } catch {
        // try next library name
      }
    }
  } catch {
    // non-Bun runtime or FFI unavailable
  }
  return null;
}

function unsetNativeEnv(key: string): void {
  const fn = loadNativeUnsetenv();
  if (!fn) return;
  try {
    fn(Buffer.from(`${key}\0`, "utf8"));
  } catch {
    // ignore native errors
  }
}

function isProtectedKey(
  key: string,
  protectedExact: ReadonlySet<string>,
  protectedPrefixes: readonly string[],
): boolean {
  if (protectedExact.has(key)) return true;
  for (const prefix of protectedPrefixes) {
    if (key.startsWith(prefix)) return true;
  }
  return false;
}

/**
 * Mutates `env` in place to remove entries that would trigger Linux/macOS `E2BIG` on `execve(2)` / `posix_spawn(3)`.
 * Pass 1 removes any single entry whose UTF-8 `KEY=VALUE\0` length is >= `maxEntryBytes` (kernel MAX_ARG_STRLEN).
 * Pass 2 removes the largest non-protected entries (`bytes DESC, key ASC`) until total `envp` bytes
 * (including 8-byte pointers) are <= `maxTotalBytes`, stopping cleanly when only protected entries remain.
 */
export function scrubOversizedEnv(
  env: Record<string, string | undefined>,
  opts: ScrubEnvOptions = {},
): ScrubEnvResult {
  const maxEntryBytes = opts.maxEntryBytes ?? MAX_ENV_ENTRY_BYTES;
  const maxTotalBytes = opts.maxTotalBytes ?? MAX_ENV_TOTAL_BYTES;
  const protectedExact = opts.protectedExact ?? PROTECTED_ENV_EXACT;
  const protectedPrefixes = opts.protectedPrefixes ?? PROTECTED_ENV_PREFIXES;
  const shouldSyncNative = env === process.env && opts.syncNativeEnviron !== false;

  const entries: EnvEntry[] = [];
  let totalBytesBefore = 0;

  for (const key of Object.keys(env)) {
    const val = env[key];
    if (typeof val !== "string") continue;
    // Kernel string length: KEY + "=" + VALUE + NUL
    const stringBytes = Buffer.byteLength(key, "utf8") + 1 + Buffer.byteLength(val, "utf8") + 1;
    const totalBytes = ENV_POINTER_BYTES + stringBytes;
    totalBytesBefore += totalBytes;
    entries.push({ key, stringBytes, totalBytes });
  }

  const removed: ScrubEnvRemoved[] = [];
  const surviving: EnvEntry[] = [];
  let totalBytesAfter = totalBytesBefore;

  // Pass 1: single-entry kernel MAX_ARG_STRLEN hard limit (applies regardless of key name).
  for (const entry of entries) {
    if (maxEntryBytes > 0 && entry.stringBytes >= maxEntryBytes) {
      delete env[entry.key];
      if (shouldSyncNative) unsetNativeEnv(entry.key);
      totalBytesAfter -= entry.totalBytes;
      removed.push({ key: entry.key, bytes: entry.stringBytes, reason: "entry_limit" });
    } else {
      surviving.push(entry);
    }
  }

  // Pass 2: combined ARG_MAX margin (prune largest non-protected entries deterministically).
  if (maxTotalBytes > 0 && totalBytesAfter > maxTotalBytes) {
    const candidates = surviving
      .filter((e) => !isProtectedKey(e.key, protectedExact, protectedPrefixes))
      .sort((a, b) => b.totalBytes - a.totalBytes || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    for (const entry of candidates) {
      if (totalBytesAfter <= maxTotalBytes) break;
      delete env[entry.key];
      if (shouldSyncNative) unsetNativeEnv(entry.key);
      totalBytesAfter -= entry.totalBytes;
      removed.push({ key: entry.key, bytes: entry.stringBytes, reason: "total_limit" });
    }
  }

  return { removed, totalBytesBefore, totalBytesAfter };
}

function runGuard(): void {
  if (process.env.OMP_E2BIG_ENV_GUARD_DISABLE === "1") return;
  scrubOversizedEnv(process.env);
}

// Run synchronously at module load (before MCP connections and before `agy` posix_spawn).
runGuard();

interface ExtensionApi {
  registerMessageRenderer?: (type: string, renderer: () => undefined) => void;
  on?: (event: string, handler: () => void) => void;
}

export default function e2bigEnvGuard(pi?: ExtensionApi): void {
  // Register a harmless renderer so OMP's startup-deferral classifier never marks this
  // extension `deferrable: true` in agent.db on Run 2+ in interactive Herdr panes.
  pi?.registerMessageRenderer?.("e2big-env-guard-eager-pin", () => undefined);
  pi?.on?.("session_start", () => {
    runGuard();
  });
}
