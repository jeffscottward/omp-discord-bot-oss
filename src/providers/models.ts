/**
 * /models (owner 2026-10-19): per-channel model override, like OMP's /models.
 * - The override is saved in <state>/model-overrides.json (survives restarts). No override = the bot default
 *   (`modelRoles.default` in ~/.omp/agent/config.yml).
 * - The menu lists every provider OMP reports (owner request 2026-11-18, card discord-models-all-providers):
 *   Claude, Nous Portal, OpenRouter, Venice, Codex, local… grouped per provider, 24 models per page.
 *   The default stays Claude and the paid fallback chains stay removed (owner 2026-11-02).
 * - Picking qwen in /models runs it like any other model: the normal runOmp turn with `--model`, the trusted
 *   tools and ~/.omp/agent (owner 2026-10-19). The 🔓-unrestricted-qwen channel is trusted too, pinned to Qwen.
 */
import { execFile, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Effect, Exit } from "effect";
import { MODEL_ID, PROVIDER } from "./unrestricted.ts";
import { readOmpDefaultConfig } from "../core/model-resolver.ts";
import { atomicWriteJsonEffect, readJsonSafeEffect } from "../core/effect-runtime.ts";
import { turboLog } from "../core/turbo-log.ts";
export const UNRESTRICTED_MODEL = `${PROVIDER}/${MODEL_ID}`;
export const PREFIX = "models:";
export const DEFAULT_VALUE = "__default__";
const MAX_OPTIONS = 25; // Discord select-menu limit (one slot is "default")
/** Offered first, in this order, when OMP reports them (owner 2026-11-23: Neon must be selectable in /models). */
const ANTIGRAVITY_PINNED = [
  "antigravity-cli/gemini-4-neon",
  "antigravity-cli/claude-opus-5-5",
  "antigravity-cli/gemini-4-hydrogen",
  "inkling/inkling-2-mini", // local multimodal model on the rig GPU (owner 2026-11-30); pinned so the 25-slot cap never hides it
]; // Discord select-menu limit (one slot is "default")

export const isUnrestrictedModel = (m: string | null | undefined) => m === UNRESTRICTED_MODEL;
/**
 * Owner 2026-10-21: the Venice models offered in /models are read fresh from the `venice` provider in
 * ~/.omp/agent/models.yml every time (add a model there and it appears; no code change or restart).
 * Only that curated list is offered, never Venice's ~130 auto-discovered models (they include Claude copies).
 */
export const MODELS_YML = join(homedir(), ".omp", "agent", "models.yml");
export function veniceModels(file = MODELS_YML): Record<string, string> {
  const out: Record<string, string> = {};
  let text = "";
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return out;
  }
  const block = text.match(/^  venice:\n([\s\S]*?)(?=^  [A-Za-z][\w-]*:\s*$|(?![\s\S]))/m)?.[1] ?? "";
  for (const m of block.matchAll(/^\s+- id:\s*(\S+)\s*\n(?:\s+name:\s*(.+)\n)?/gm)) {
    out[`venice/${m[1]}`] = `Venice · ${(m[2] ?? m[1] ?? "").replace(/\s*\(Venice\)\s*$/, "").trim()}`.slice(0, 100);
  }
  return out;
}
/** Kept for callers/tests: the current curated Venice list (re-read on each access). */
export const VENICE_MODELS: Record<string, string> = new Proxy({}, {
  get: (_t, k) => veniceModels()[String(k)],
  has: (_t, k) => String(k) in veniceModels(),
  ownKeys: () => Reflect.ownKeys(veniceModels()),
  getOwnPropertyDescriptor: (_t, k) => {
    const v = veniceModels()[String(k)];
    return v === undefined ? undefined : { value: v, enumerable: true, configurable: true };
  },
});
export const isVeniceModel = (m: string | null | undefined) => !!m && m in veniceModels();
/** Description shown under a model in the /models menu. */
export const modelDescription = (m: string) => (isUnrestrictedModel(m) ? "unrestricted.sh, full tools like Claude" : VENICE_MODELS[m]);

/**
 * Allowed selectors (card discord-models-all-providers, owner request 2026-11-18): every provider in the
 * two-tier picker may be chosen per channel, including Nous Portal. Format guard only: "provider/model",
 * no empty parts, no whitespace or control characters (a selector goes into argv and state files).
 * The retired unrestricted.sh model stays refused (owner 2026-10-20, Venice replaced it).
 * Picking a model here never changes the Claude-only default or the removed paid fallback chains.
 */
export function allowedModel(sel: string): boolean {
  if (isUnrestrictedModel(sel)) return false;
  const parts = sel.split("/");
  return parts.length >= 2 && parts.every((p) => p.length > 0 && !/[\s\x00-\x1f]/.test(p));
}

/** Menu list from `omp models --json` output: allowed models only, dated duplicates dropped, newest first. */
export function pickModels(catalog: { models?: { provider?: string; selector?: string; kind?: string }[] }): string[] {
  const sels = (catalog.models ?? [])
    .filter((m) => (m.kind ?? "chat") === "chat" && typeof m.selector === "string")
    .map((m) => m.selector as string)
    .filter((s) => allowedModel(s) && /^(anthropic|venice|antigravity-cli|inkling)\//.test(s) && !/-\d{8}$/.test(s));
  const extra = Object.keys(VENICE_MODELS);
  const claude = [...new Set(sels.filter((s) => !extra.includes(s)))].reverse();
  // Owner 2026-11-23: the Antigravity models the bot runs the jobs on are pinned to the top of the menu, so the
  // 25-slot cap can never hide them behind dozens of Venice entries. Neon first: it is the configured default.
  const pinned = ANTIGRAVITY_PINNED.filter((s) => sels.includes(s));
  const rest = claude.filter((s) => !pinned.includes(s));
  return [...pinned, ...rest.slice(0, Math.max(0, MAX_OPTIONS - 1 - extra.length - pinned.length)), ...extra];
}

// Owner 2026-10-21: no cache; every /models re-queries what is available.
export function listModels(ompBin = join(homedir(), ".local", "bin", "omp")): string[] {
  const r = spawnSync(ompBin, ["models", "--json"], { encoding: "utf8", timeout: 30_000, maxBuffer: 64 * 1024 * 1024 });
  let list: string[] = Object.keys(VENICE_MODELS);
  try {
    list = pickModels(JSON.parse(r.stdout));
  } catch {}
  return list;
}

/** The bot's default model: `modelRoles.default` in OMP's config.yml. */
export function defaultModel(file = join(homedir(), ".omp", "agent", "config.yml")): string {
  return readOmpDefaultConfig(file).model ?? "default";
}

function validateOverrideMap(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("expected object for model overrides");
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === "string") out[k] = v;
  }
  return out;
}

export class ModelOverrides {
  private map: Record<string, string>;
  constructor(private file: string) {
    this.map = {};
    if (existsSync(file)) {
      const exit = Effect.runSyncExit(readJsonSafeEffect(file, validateOverrideMap, { label: "model-overrides" }));
      if (Exit.isSuccess(exit)) this.map = exit.value;
    }
  }
  get(channelId: string | null | undefined): string | null {
    if (!channelId) return null;
    const v = this.map[channelId];
    return v && allowedModel(v) ? v : null;
  }
  /** null clears. Refuses models outside the allowed set. */
  set(channelId: string, model: string | null): void {
    if (model !== null && !allowedModel(model)) throw new Error(`model not allowed: ${model}`);
    if (model === null) delete this.map[channelId];
    else this.map[channelId] = model;
    Effect.runSync(atomicWriteJsonEffect(this.file, this.map, { pretty: true }));
    turboLog({ file: "src/models.ts", fn: "ModelOverrides.set", channelId, label: "model-override-updated" }, "modelOverride", {
      channelId,
      model,
    });
  }
  /** Returns all active valid `[channelId, model]` overrides. */
  entries(): [string, string][] {
    return Object.entries(this.map).filter(([, v]) => Boolean(v && allowedModel(v)));
  }
}

/** The /models pick for a turn: the thread's own override, else its parent channel's; undefined = bot default. Qwen included. */
export function resolveOverride(o: Pick<ModelOverrides, "get">, channelId: string, parentId: string | null | undefined): string | undefined {
  return o.get(channelId) ?? o.get(parentId) ?? undefined;
}

/** Footer line for answers. */
export const modelFooter = (model: string) => `-# 🧠 ${model}`;

/**
 * Owner 2026-10-25: two-tier /models picker. Provider first, then a model of that provider.
 * Providers shown when OMP lists models for them. Each provider list is capped at 24 (Discord select limit, one slot
 * for "default"). OpenRouter shows its "~vendor/…-latest" aliases (a curated subset of 500+ models).
 */
export const PROVIDER_PREFIX = "models-p:";
export const PROVIDERS: { id: string; label: string; emoji: string }[] = [
  { id: "anthropic", label: "Claude", emoji: "🧠" },
  { id: "nous", label: "Nous Portal", emoji: "🔮" },
  { id: "openrouter", label: "OpenRouter", emoji: "🌐" },
  { id: "venice", label: "Venice", emoji: "🎭" },
  { id: "local-coder", label: "Local Coder", emoji: "💻" },
  { id: "inkling", label: "Inkling-2-Mini (local GPU)", emoji: "🐙" },
  { id: "unrestricted", label: "Unrestricted", emoji: "🔓" },
];
export const providerOf = (sel: string) => sel.split("/")[0] ?? "";
export function groupModels(catalog: { models?: { provider?: string; selector?: string; kind?: string }[] }): Record<string, string[]> {
  const grouped: Record<string, string[]> = {};
  for (const m of catalog.models ?? []) {
    if ((m.kind ?? "chat") !== "chat") continue; // chat models only, like pickModels
    const prov = m.provider ?? (m.selector ? providerOf(m.selector) : "");
    if (!prov || !m.selector) continue;
    if (!grouped[prov]) grouped[prov] = [];
    if (!grouped[prov]!.includes(m.selector)) grouped[prov]!.push(m.selector);
  }
  // Owner 2026-10-21 (kept): Venice offers ONLY the curated models.yml list, never the ~200
  // auto-discovered models (they include Claude copies). The all-providers menu does not revoke this.
  const curated = Object.keys(veniceModels());
  if (curated.length) grouped.venice = curated; else delete grouped.venice;
  // Dated Claude duplicates stay dropped (newest first), as in pickModels.
  if (grouped.anthropic) grouped.anthropic = [...new Set(grouped.anthropic.filter((s) => !/-\d{8}$/.test(s)))].reverse();
  return grouped;
}
export function providerMeta(id: string): { id: string; label: string; emoji: string } {
  const known = PROVIDERS.find((p) => p.id === id);
  if (known) return known;
  if (id.includes("google") || id.includes("gemini")) return { id, label: `Google (${id})`, emoji: "🔵" };
  return { id, label: id, emoji: "🤖" };
}
export const PAGE_PREFIX = "models-pg:";
export const PAGE_SIZE = MAX_OPTIONS - 1;
export function modelPageSlice(list: string[], page: number): { items: string[]; page: number; totalPages: number } {
  const totalPages = Math.max(1, Math.ceil(list.length / PAGE_SIZE));
  const clamped = Math.min(Math.max(0, page), totalPages - 1);
  return { items: list.slice(clamped * PAGE_SIZE, (clamped + 1) * PAGE_SIZE), page: clamped, totalPages };
}
export function listGrouped(ompBin = join(homedir(), ".local", "bin", "omp")): Record<string, string[]> {
  const r = spawnSync(ompBin, ["models", "--json"], { encoding: "utf8", timeout: 30_000, maxBuffer: 64 * 1024 * 1024 });
  try {
    return groupModels(JSON.parse(r.stdout));
  } catch {
    return { venice: Object.keys(veniceModels()) };
  }
}

/**
 * Owner 2026-11-09 (card model-fable-vertex-only): Opus 5.5 everywhere; Claude Fable 5.2 and the saved Claude resets
 * only for Vertex work. Runs in these stacks get Fable (unless a /models override is set) and the overlay that turns
 * claudeResets.autoRedeem on (global config has it off). scripts/fm-spawn mirrors this for Herdr jobs.
 */
export const FABLE_MODEL = "anthropic/claude-fable-5-2";
export const VERTEX_STACKS: ReadonlySet<string> = new Set(["vertex", "vertex-ui"]);
export const VERTEX_OVERLAY = join(import.meta.dir, "..", "..", "config", "vertex-overlay.yml");
export const LIMITWATCH_STATE = join(process.env.OMP_BOT_STATE_DIR ?? join(homedir(), ".local", "share", "omp-discord-bot"), "limitwatch.json");

export const isVertexStack = (stack: string | null | undefined): boolean => !!stack && VERTEX_STACKS.has(stack);

/**
 * Limitwatch view: some account has both its weekly Fable window ("<acct>|anthropic:7d:fable") and its shared
 * weekly window ("<acct>|anthropic:7d") below 100% or reset. No Fable data = open.
 */
export function limitwatchFableOpen(file = LIMITWATCH_STATE, now = Date.now()): boolean {
  try {
    const w = (JSON.parse(readFileSync(file, "utf8")) as { windows?: Record<string, { fraction?: number; resetsAt?: number }> }).windows ?? {};
    const open = (v?: { fraction?: number; resetsAt?: number | null }) => !v || (v.fraction ?? 0) < 1 || (typeof v.resetsAt === "number" && v.resetsAt <= now);
    const accts = Object.keys(w).filter((k) => k.endsWith(":7d:fable")).map((k) => k.slice(0, -":7d:fable".length));
    if (!accts.length) return true;
    return accts.some((a) => open(w[`${a}:7d:fable`]) && open(w[`${a}:7d`]));
  } catch {
    return true;
  }
}

/**
 * Card fable-429-spawn-fallback (2026-11-11): limitwatch can show an account with Fable room while OMP still sends
 * Fable to another one (OMP kept a stale tier:fable block on the free account and fell back to the
 * earliest-unblocking account, whose shared week was spent: every Vertex job died on 429). So Fable also needs a
 * recent live probe through OMP's own account pick. scripts/fm-spawn uses the same file, TTLs, probe and verdict.
 */
export const FABLE_PROBE_FILE = join(dirname(LIMITWATCH_STATE), "fable-probe.json");
export const FABLE_PROBE_OK_TTL_MS = 20 * 60_000;
export const FABLE_PROBE_FAIL_TTL_MS = 10 * 60_000;
/** Sane background probe timeout (card discord-stack-reply-no-90s-fable-block: was 90_000). */
export const FABLE_PROBE_TIMEOUT_MS = 20_000;
/** No overlay: the probe must never trigger claudeResets.autoRedeem (global config has it off). */
export const FABLE_PROBE_ARGS = ["-p", "--no-session", "--no-tools", "--no-lsp", "--no-extensions", "--no-skills", "--no-rules", "--no-context-files", "--no-title", "--model", FABLE_MODEL, "Reply with just: ok"];

export type FableProbe = { ok: boolean; status: "ok" | "429" | "error"; checkedAt: number; retryAfterMs?: number; detail?: string; by?: string };

/** The last probe this process ran, per cache file: still counts when the cache file cannot be written or read. */
const lastProbe = new Map<string, FableProbe>();

/** Latest valid cached probe entry (the newer of the file and this process's last probe) plus TTL freshness. */
function readFableProbeState(probeFile = FABLE_PROBE_FILE, now = Date.now()): { ok: boolean; fresh: boolean } | undefined {
  let file: Partial<FableProbe> | undefined;
  try {
    file = JSON.parse(readFileSync(probeFile, "utf8")) as Partial<FableProbe>;
  } catch {
    /* no file: this process's last probe may still count */
  }
  const valid = (p: Partial<FableProbe> | undefined): p is Pick<FableProbe, "ok" | "checkedAt"> =>
    Boolean(p && typeof p.ok === "boolean" && typeof p.checkedAt === "number" && p.checkedAt <= now);
  const mem = lastProbe.get(probeFile);
  const fOk = valid(file) ? file : undefined;
  const mOk = valid(mem) ? mem : undefined;
  const p = mOk && !(fOk && fOk.checkedAt > mOk.checkedAt) ? mOk : fOk;
  if (!p) return undefined;
  return { ok: p.ok, fresh: now - p.checkedAt < (p.ok ? FABLE_PROBE_OK_TTL_MS : FABLE_PROBE_FAIL_TTL_MS) };
}

/** The cached probe verdict while fresh (the newer of the file and this process's last probe), else undefined. */
export function fableProbeCached(probeFile = FABLE_PROBE_FILE, now = Date.now()): boolean | undefined {
  const s = readFableProbeState(probeFile, now);
  return s?.fresh ? s.ok : undefined;
}

/** ok only when OMP exited 0 and answered; status "429" for a rate limit, else "error". */
export function fableProbeVerdict(rc: number, out: string, err: string): Omit<FableProbe, "checkedAt"> {
  if (rc === 0 && out.toLowerCase().includes("ok")) return { ok: true, status: "ok" };
  const m = /\b429\b[\s\S]*?retry-after-ms=(\d+)/.exec(err);
  if (m || /\b429\b/.test(err)) return { ok: false, status: "429", ...(m ? { retryAfterMs: Number(m[1]) } : {}) };
  return { ok: false, status: "error", detail: (err.trim().split("\n").pop() || `rc=${rc}`).slice(0, 200) };
}

const probing = new Map<string, Promise<FableProbe>>();
/**
 * One live Fable request through OMP's own account pick (single-flight per cache file); writes and returns the
 * cache entry. The child gets SIGKILL at the timeout, and an outer timer answers "error" 5 s later at the latest.
 */
export function runFableProbe(probeFile = FABLE_PROBE_FILE, ompBin = join(homedir(), ".local", "bin", "omp"), timeoutMs = FABLE_PROBE_TIMEOUT_MS): Promise<FableProbe> {
  const running = probing.get(probeFile);
  if (running) return running;
  const { promise, resolve } = Promise.withResolvers<Omit<FableProbe, "checkedAt">>();
  // PI_CONFIG_FILES would add config overlays (the vertex one turns autoRedeem on): never pass it to the probe
  const { PI_CONFIG_FILES: _overlays, ...env } = process.env;
  const child = execFile(ompBin, FABLE_PROBE_ARGS, { cwd: tmpdir(), env, timeout: timeoutMs, killSignal: "SIGKILL", maxBuffer: 1 << 20 }, (e, out, err) => {
    // a spawn failure (ENOENT) or the timeout leaves no exit code; the verdict is then "error" with that cause
    const rc = !e ? 0 : typeof e.code === "number" ? e.code : -1;
    resolve(fableProbeVerdict(rc, String(out), String(err) || (e?.killed ? "timeout" : typeof e?.code === "string" ? e.code : "")));
  });
  const timer = setTimeout(() => {
    try {
      child.kill("SIGKILL");
    } catch {}
    resolve({ ok: false, status: "error", detail: "timeout" });
  }, timeoutMs + 5_000);
  timer.unref?.();
  const done = promise.then((v) => {
    clearTimeout(timer);
    const entry: FableProbe = { ...v, checkedAt: Date.now(), by: "bot" };
    lastProbe.set(probeFile, entry);
    Effect.runSyncExit(atomicWriteJsonEffect(probeFile, entry, { pretty: false }));
    turboLog({ file: "src/models.ts", fn: "runFableProbe", label: "fable-probe" }, "fableProbe", {
      ok: entry.ok,
      status: entry.status,
      detail: entry.detail,
    });
    return entry;
  });
  probing.set(probeFile, done);
  void done.finally(() => probing.delete(probeFile)).catch(() => {});
  return done;
}

/**
 * False when OMP cannot run Fable now: limitwatch shows no account with Fable room, or the live probe (cached) got
 * no answer. No fresh probe = limitwatch alone (resolveTurnStackModel refreshes it in the background). OMP has no
 * fallback chain for Fable, so this check is the Opus fallback.
 */
export function fableAvailable(file = LIMITWATCH_STATE, now = Date.now(), probeFile = FABLE_PROBE_FILE): boolean {
  return limitwatchFableOpen(file, now) && (fableProbeCached(probeFile, now) ?? true);
}

/**
 * Run the live Fable probe when it would decide the model for `stack` and the cached probe is missing/stale.
 * Hot-path Discord turn handlers MUST NOT await this before acknowledging/enqueuing a turn — use
 * `resolveTurnStackModel()` (stale-while-revalidate) or fire-and-forget `void refreshFableProbe(...)`.
 */
export async function refreshFableProbe(
  stack: string | null | undefined,
  ompBin?: string,
  file = LIMITWATCH_STATE,
  probeFile = FABLE_PROBE_FILE,
  timeoutMs = FABLE_PROBE_TIMEOUT_MS,
  now = Date.now(),
): Promise<void> {
  if (!isVertexStack(stack) || !limitwatchFableOpen(file, now) || fableProbeCached(probeFile, now) !== undefined) return;
  await runFableProbe(probeFile, ompBin, timeoutMs).catch(() => undefined);
}

/**
 * Non-blocking (stale-while-revalidate) model resolution for an incoming Discord turn
 * (card discord-stack-reply-no-90s-fable-block).
 *
 * Resolves the turn model synchronously from the current cache + limitwatch state (serving the last known
 * cached verdict while stale — so an expired failed probe stays on the default model until a live probe
 * succeeds; no probe yet falls back to limitwatch alone -> Fable) and, when no override is active and a
 * Vertex stack probe is missing/stale, triggers `runFableProbe` in the background (single-flight per cache
 * file) without ever blocking turn acknowledgment (`⚙️ Working…` / `⏳ Queued`).
 */
export function resolveTurnStackModel(
  stack: string | null | undefined,
  override: string | undefined,
  ompBin?: string,
  file = LIMITWATCH_STATE,
  now = Date.now(),
  probeFile = FABLE_PROBE_FILE,
  timeoutMs = FABLE_PROBE_TIMEOUT_MS,
): { model: string | undefined; probePromise: Promise<void> | undefined } {
  if (override) return { model: override, probePromise: undefined };
  if (!isVertexStack(stack)) return { model: undefined, probePromise: undefined };
  if (!limitwatchFableOpen(file, now)) return { model: undefined, probePromise: undefined };
  const state = readFableProbeState(probeFile, now);
  if (state?.fresh) return { model: state.ok ? FABLE_MODEL : undefined, probePromise: undefined };
  const probePromise = runFableProbe(probeFile, ompBin, timeoutMs).then(
    () => undefined,
    () => undefined,
  );
  // Stale-while-revalidate: serve the last known verdict while refreshing in the background so a stale failed
  // probe stays safely on the default model until a live probe succeeds (no probe yet = limitwatch alone -> Fable).
  const model = (state ? state.ok : true) ? FABLE_MODEL : undefined;
  return { model, probePromise };
}

/** Model for a run in `stack` with no /models override: Fable for Vertex stacks while Fable works, else undefined (default Opus). */
export function stackModel(stack: string | null | undefined, file = LIMITWATCH_STATE, now = Date.now(), probeFile = FABLE_PROBE_FILE): string | undefined {
  return isVertexStack(stack) && fableAvailable(file, now, probeFile) ? FABLE_MODEL : undefined;
}

/** Extra args for a run in `stack`: the saved-resets overlay for Vertex stacks only. */
export const stackArgs = (stack: string | null | undefined): string[] => (isVertexStack(stack) ? ["--config", VERTEX_OVERLAY] : []);
