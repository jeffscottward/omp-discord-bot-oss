import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

/** Valid OMP thinking-level suffixes supported on model selectors (`provider/model:level`). */
export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max" | "auto";

export const THINKING_LEVEL_MAP: Readonly<Record<ThinkingLevel, true>> = {
  off: true,
  minimal: true,
  low: true,
  medium: true,
  high: true,
  xhigh: true,
  max: true,
  auto: true,
};

export function isThinkingLevel(value: string): value is ThinkingLevel {
  return Object.prototype.hasOwnProperty.call(THINKING_LEVEL_MAP, value);
}

/**
 * First-class subscription / free-promo failover pool providers.
 * These share normal OMP sessions and NEVER receive `veniceOverlay` or forced `--thinking off`.
 */
export const POOLED_PROVIDERS: ReadonlySet<string> = new Set(["anthropic", "antigravity-cli"]);

/** Isolated tags that get their own session directory (`-<tag>`) without an isolation config overlay. */
const NO_OVERLAY_ISOLATED_TAGS: Readonly<Record<string, true>> = {
  codex: true,
  openrouter: true,
  local: true,
};

/** Canonical model id for pinned 🔓-unrestricted-qwen turns. */
export const UNRESTRICTED_QWEN_MODEL = "unrestricted/qwen3.8-27b-uncensored";

/** Canonical maker keys matching `src/provider.ts` (`Maker`). */
export type CanonicalMaker = "anthropic" | "google" | "openai" | "nous" | "venice" | "openrouter" | "local";

export interface ParsedModelSpec {
  raw: string;
  model: string;
  provider: string;
  modelId: string;
  thinking?: string;
}

export interface OmpDefaultConfig {
  rawDefault?: string;
  model?: string;
  provider?: string;
  defaultThinkingFromModel?: string;
  defaultThinkingLevel?: string;
}

/** Advisor-related fields parsed from `~/.omp/agent/config.yml` (card answer-shadow-advisor-reask). */
export interface OmpAdvisorConfig {
  /** Clean `provider/model` parsed from `modelRoles.default` (used to detect isolated global defaults). */
  model?: string;
  /** Raw `modelRoles.advisor` selector (e.g. `antigravity-cli/gemini-4-neon:high`). */
  rawAdvisor?: string;
  /** Clean `provider/model` parsed from `modelRoles.advisor`. */
  advisorModel?: string;
  /** Optional trailing `:thinking` suffix parsed from `modelRoles.advisor`. */
  advisorThinking?: string;
  /** True when `modelRoles.advisor` is present in an unsupported/non-scalar shape (e.g. a YAML list). */
  advisorInvalid?: boolean;
  /** Explicit `advisor.enabled` boolean when present. */
  advisorEnabled?: boolean;
}

export interface CanonicalRunModelResult {
  model?: string;
  thinking?: string;
  source: "override" | "config-default" | "stored-isolated" | "none";
}

export interface TurnModelInput {
  channelId: string;
  parentId?: string | null;
  channelOverride?: string;
  parentOverride?: string;
  stackModel?: string;
  pinnedQwen?: boolean;
  configuredDefault?: string;
  storedSessionModel?: string;
  askedEffort?: string;
  modeThinking?: string;
}

export type TurnModelSource =
  | "pinned-qwen"
  | "channel-override"
  | "parent-override"
  | "stack-model"
  | "config-default"
  | "stored-isolated"
  | "none";

export interface TurnModelResolution {
  source: TurnModelSource;
  requestedModel?: string;
  requestedThinking?: string;
  isolationTag: string | null;
  sessionKeySuffix: string;
  useOverlay: boolean;
  inheritedFrom?: string;
  warnings: string[];
}

/**
 * Parse a raw model selector such as `"antigravity-cli/gemini-4-neon:xhigh"` into its
 * clean model selector (`provider/modelId`) and optional trailing thinking level.
 * Non-thinking colons (e.g. `openrouter/foo:free`) are preserved inside `model` and `modelId`.
 */
export function parseModelSpec(raw: string | null | undefined): ParsedModelSpec | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;

  let model = trimmed;
  let thinking: string | undefined;

  const lastColon = trimmed.lastIndexOf(":");
  if (lastColon > 0) {
    const candidate = trimmed.slice(lastColon + 1).toLowerCase();
    if (isThinkingLevel(candidate)) {
      const prefix = trimmed.slice(0, lastColon).trim();
      if (prefix) {
        model = prefix;
        thinking = candidate;
      }
    }
  }

  const slash = model.indexOf("/");
  const provider = slash > 0 ? model.slice(0, slash) : "";
  const modelId = slash > 0 ? model.slice(slash + 1) : model;
  if (!modelId) return undefined;

  return {
    raw: trimmed,
    model,
    provider,
    modelId,
    ...(thinking !== undefined ? { thinking } : {}),
  };
}

/** Extract a scalar YAML value, handling matching single/double quotes and unquoted inline `#` comments. */
function parseYamlScalar(rawValue: string): string | undefined {
  const s = rawValue.trim();
  if (!s || s.startsWith("#")) return undefined;

  const first = s[0];
  if (first === '"' || first === "'") {
    const end = s.indexOf(first, 1);
    const inner = (end > 0 ? s.slice(1, end) : s.slice(1)).trim();
    return inner || undefined;
  }

  const commentIdx = s.search(/[ \t]+#/);
  const clean = (commentIdx >= 0 ? s.slice(0, commentIdx) : s).trim();
  if (!clean || clean === "~" || clean.toLowerCase() === "null") return undefined;
  return clean;
}

/** Pure parser for OMP `config.yml` default model and thinking settings. */
export function parseOmpConfigText(text: string): OmpDefaultConfig {
  let rawDefault: string | undefined;
  let defaultThinkingLevel: string | undefined;
  let inModelRoles = false;

  const lines = text.split(/\r?\n/);
  for (const line of lines) {
    if (!line.trim() || /^\s*#/.test(line)) continue;

    if (!/^[ \t]/.test(line)) {
      inModelRoles = /^modelRoles:\s*(?:#.*)?$/.test(line);
      if (!inModelRoles) {
        const thinkMatch = /^defaultThinkingLevel:[ \t]*(.*)$/.exec(line);
        if (thinkMatch?.[1] !== undefined) {
          const val = parseYamlScalar(thinkMatch[1]);
          if (val) defaultThinkingLevel = val.toLowerCase();
        }
      }
      continue;
    }

    if (inModelRoles) {
      const defMatch = /^[ \t]+default:[ \t]*(.*)$/.exec(line);
      if (defMatch?.[1] !== undefined) {
        const val = parseYamlScalar(defMatch[1]);
        if (val) rawDefault = val;
      }
    }
  }

  const parsed = parseModelSpec(rawDefault);
  const out: OmpDefaultConfig = {};
  if (rawDefault) out.rawDefault = rawDefault;
  if (parsed?.model) out.model = parsed.model;
  if (parsed?.provider) out.provider = parsed.provider;
  if (parsed?.thinking) out.defaultThinkingFromModel = parsed.thinking;
  if (defaultThinkingLevel) out.defaultThinkingLevel = defaultThinkingLevel;
  return out;
}

function parseYamlBooleanValue(v: unknown): boolean | undefined {
  if (typeof v === "boolean") return v;
  if (typeof v === "string") {
    const norm = v.trim().toLowerCase();
    if (norm === "true" || norm === "yes") return true;
    if (norm === "false" || norm === "no") return false;
  }
  return undefined;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * Pure parser for OMP `config.yml` advisor role (`modelRoles.advisor`) and `advisor.enabled`.
 * Uses `Bun.YAML.parse` (handles BOM, flow mappings, comments, quotes, and block sequences)
 * and fails closed on parse errors or non-scalar `modelRoles.advisor` values.
 */
export function parseOmpAdvisorConfigText(text: string): OmpAdvisorConfig {
  const cleanText = text.replace(/^\uFEFF/, "");
  if (!cleanText.trim()) return {};
  let doc: unknown;
  try {
    doc = Bun.YAML.parse(cleanText);
  } catch {
    return { advisorInvalid: true };
  }
  if (!isPlainObject(doc)) return {};

  const out: OmpAdvisorConfig = {};
  const roles = doc.modelRoles;
  if (isPlainObject(roles)) {
    if (typeof roles.default === "string") {
      const parsedDefault = parseModelSpec(roles.default);
      if (parsedDefault?.model) out.model = parsedDefault.model;
    }
    if ("advisor" in roles && roles.advisor !== null && roles.advisor !== undefined) {
      if (typeof roles.advisor === "string") {
        const trimmed = roles.advisor.trim();
        if (trimmed) {
          out.rawAdvisor = trimmed;
          const parsedAdvisor = parseModelSpec(trimmed);
          if (parsedAdvisor?.model) out.advisorModel = parsedAdvisor.model;
          if (parsedAdvisor?.thinking) out.advisorThinking = parsedAdvisor.thinking;
        }
      } else {
        // Non-scalar (e.g. YAML sequence/fallback list or object): never treat as absent/safe.
        out.advisorInvalid = true;
      }
    }
  }

  const advisor = doc.advisor;
  if (isPlainObject(advisor) && "enabled" in advisor) {
    const b = parseYamlBooleanValue(advisor.enabled);
    if (b !== undefined) out.advisorEnabled = b;
  }
  return out;
}

/**
 * Single canonical parser for `~/.omp/agent/config.yml`.
 * Returns an empty object if the file is missing or unreadable.
 */
export function readOmpDefaultConfig(file = join(homedir(), ".omp", "agent", "config.yml")): OmpDefaultConfig {
  try {
    return parseOmpConfigText(readFileSync(file, "utf8"));
  } catch {
    return {};
  }
}

/** Read advisor settings (`modelRoles.advisor` and `advisor.enabled`) from `~/.omp/agent/config.yml`. */
export function readOmpAdvisorConfig(file = join(homedir(), ".omp", "agent", "config.yml")): OmpAdvisorConfig {
  try {
    return parseOmpAdvisorConfigText(readFileSync(file, "utf8"));
  } catch {
    return {};
  }
}
/** True when `model`'s provider belongs to `POOLED_PROVIDERS` (`anthropic`, `antigravity-cli`). */
export function isPooledProvider(model: string | null | undefined): boolean {
  const parsed = parseModelSpec(model);
  if (!parsed?.provider) return false;
  return POOLED_PROVIDERS.has(parsed.provider.toLowerCase());
}

/**
 * Returns the session-isolation tag for `model`, or `null` for pooled providers (`anthropic/*` and `antigravity-cli/*`).
 * Strips any trailing `:thinking` suffix before classification.
 */
export function canonicalIsolatedTag(model: string | null | undefined): string | null {
  const parsed = parseModelSpec(model);
  if (!parsed || !parsed.provider) return null;

  const prov = parsed.provider.toLowerCase();
  if (POOLED_PROVIDERS.has(prov)) return null;
  if (prov === "unrestricted") return "qwen";
  if (prov === "venice") return "venice";
  if (prov === "openai-codex") return "codex";
  if (prov === "openrouter") return "openrouter";
  if (prov === "local-coder") return "local";

  const sanitized = prov.replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "");
  return sanitized || null;
}

/** Compute the effective session key for `baseKey` and `model` (`<baseKey>-<tag>` for isolated providers). */
export function sessionKeyForModel(baseKey: string, model: string | null | undefined): string {
  const tag = canonicalIsolatedTag(model);
  return tag ? `${baseKey}-${tag}` : baseKey;
}

/**
 * True ONLY for isolated providers that require an isolation config overlay (`venice/*`, `unrestricted/*`, `nous/*`, etc.).
 * Pooled providers (`anthropic/*`, `antigravity-cli/*`) and `codex` / `openrouter` / `local` return `false`.
 */
export function needsIsolationOverlay(model: string | null | undefined): boolean {
  const tag = canonicalIsolatedTag(model);
  return tag !== null && !Object.prototype.hasOwnProperty.call(NO_OVERLAY_ISOLATED_TAGS, tag);
}

/** Legacy paid-route Claude fallback (`openrouter/anthropic/claude-*`, without `/~` alias marker). */
function isLegacyPaidClaudeFallback(model: string): boolean {
  const clean = parseModelSpec(model)?.model ?? model;
  return /^openrouter\/anthropic\/claude-/i.test(clean) && !clean.includes("/~");
}

/**
 * True when a stored session model belongs to a strictly isolated provider that must not be overwritten
 * by a pooled default. Pooled providers (`anthropic/*`, `antigravity-cli/*`) and legacy non-tilde
 * `openrouter/anthropic/claude-*` return `false`; `nous/~anthropic/*`, `openrouter/~*`, `openai-codex/*`,
 * `venice/*`, etc. return `true`.
 */
function isStrictlyIsolatedStoredModel(stored: string): boolean {
  const parsed = parseModelSpec(stored);
  if (!parsed) return false;
  if (parsed.provider) {
    const tag = canonicalIsolatedTag(parsed.model);
    if (tag === null) return false;
    return !isLegacyPaidClaudeFallback(parsed.model);
  }
  return !/claude|opus|sonnet|haiku|fable|gemini/i.test(parsed.modelId);
}

/**
 * Canonical model + thinking resolver for a single OMP run.
 * - Explicit `override` always wins.
 * - Pooled `configuredRaw` (including `antigravity-cli/gemini-4-neon:xhigh`) is used as `config-default`,
 *   unless `stored` belongs to a strictly isolated session (preserving third-party session boundaries).
 * - Isolated `configuredRaw` is never forced globally (`source: "none"`).
 */
export function canonicalRunModel(
  override: string | null | undefined,
  configuredRaw: string | undefined,
  stored?: string,
): CanonicalRunModelResult {
  const parsedOverride = parseModelSpec(override);
  if (parsedOverride) {
    return {
      model: parsedOverride.model,
      ...(parsedOverride.thinking !== undefined ? { thinking: parsedOverride.thinking } : {}),
      source: "override",
    };
  }

  const configured = parseModelSpec(configuredRaw);
  if (!configured || canonicalIsolatedTag(configured.model) !== null) {
    return { source: "none" };
  }

  if (stored && isStrictlyIsolatedStoredModel(stored)) {
    return { source: "stored-isolated" };
  }

  return {
    model: configured.model,
    ...(configured.thinking !== undefined ? { thinking: configured.thinking } : {}),
    source: "config-default",
  };
}

/** True when `--thinking <level>` should be emitted (only if `thinking` is set and `extraArgs` does not already set `--thinking`). */
export function shouldEmitThinkingFlag(thinking: string | undefined, extraArgs: readonly string[] = []): boolean {
  if (!thinking) return false;
  return !extraArgs.some((arg) => arg === "--thinking" || arg.startsWith("--thinking="));
}

function normalizeThinkingArg(value: string | undefined, label: string, warnings: string[]): string | undefined {
  if (!value) return undefined;
  const trimmed = value.trim().toLowerCase();
  if (!trimmed) return undefined;
  if (!isThinkingLevel(trimmed)) {
    warnings.push(`unrecognized ${label} thinking level: ${value.trim()}`);
    return undefined;
  }
  return trimmed;
}

/**
 * Full turn-level model, thinking, and session-isolation resolver.
 * Precedence: `pinnedQwen` > `channelOverride` > `parentOverride` > `stackModel` > `configuredDefault` (guarded by `storedSessionModel`).
 */
export function resolveTurnModel(input: TurnModelInput): TurnModelResolution {
  const warnings: string[] = [];

  let source: TurnModelSource = "none";
  let requestedModel: string | undefined;
  let thinkingFromModel: string | undefined;
  let inheritedFrom: string | undefined;

  if (input.pinnedQwen) {
    const parsed = parseModelSpec(UNRESTRICTED_QWEN_MODEL)!;
    source = "pinned-qwen";
    requestedModel = parsed.model;
    if (input.channelOverride || input.parentOverride) {
      warnings.push("pinnedQwen channel ignores channel/parent model overrides");
    }
  } else {
    const chanParsed = parseModelSpec(input.channelOverride);
    const parentParsed = parseModelSpec(input.parentOverride);
    const stackParsed = parseModelSpec(input.stackModel);

    if (chanParsed) {
      source = "channel-override";
      requestedModel = chanParsed.model;
      thinkingFromModel = chanParsed.thinking;
    } else if (parentParsed) {
      source = "parent-override";
      requestedModel = parentParsed.model;
      thinkingFromModel = parentParsed.thinking;
      inheritedFrom = input.parentId ?? "parent";
    } else if (stackParsed) {
      source = "stack-model";
      requestedModel = stackParsed.model;
      thinkingFromModel = stackParsed.thinking;
    } else {
      const run = canonicalRunModel(undefined, input.configuredDefault, input.storedSessionModel);
      source = run.source === "override" ? "channel-override" : run.source;
      requestedModel = run.model;
      thinkingFromModel = run.thinking;

      if (run.source === "stored-isolated") {
        warnings.push(`stored session model (${input.storedSessionModel}) is isolated; configured default not forced`);
      } else if (run.source === "none" && input.configuredDefault) {
        const cfgParsed = parseModelSpec(input.configuredDefault);
        if (cfgParsed && canonicalIsolatedTag(cfgParsed.model) !== null) {
          warnings.push(`configured default (${cfgParsed.model}) is an isolated provider and is not forced globally`);
        }
      }
    }
  }

  const isolationTag = canonicalIsolatedTag(requestedModel);
  const sessionKeySuffix = isolationTag ? `-${isolationTag}` : "";
  const useOverlay = needsIsolationOverlay(requestedModel);

  const askedThinking = normalizeThinkingArg(input.askedEffort, "askedEffort", warnings);
  const modeThinking = normalizeThinkingArg(input.modeThinking, "modeThinking", warnings);

  let requestedThinking: string | undefined;
  if (useOverlay) {
    requestedThinking = "off";
    const nonOff = askedThinking ?? modeThinking ?? thinkingFromModel;
    if (nonOff && nonOff !== "off") {
      warnings.push(`isolation overlay for ${requestedModel} forces thinking=off (ignoring ${nonOff})`);
    }
  } else {
    requestedThinking = askedThinking ?? modeThinking ?? thinkingFromModel;
  }

  return {
    source,
    ...(requestedModel !== undefined ? { requestedModel } : {}),
    ...(requestedThinking !== undefined ? { requestedThinking } : {}),
    isolationTag,
    sessionKeySuffix,
    useOverlay,
    ...(inheritedFrom !== undefined ? { inheritedFrom } : {}),
    warnings,
  };
}

/**
 * Canonical maker classification preserving `src/provider.ts` model-maker-first semantics:
 * strips any trailing `:thinking` suffix before matching, recognizes `local-coder`, and returns
 * `undefined` for unknown/unrecognized labs (matching `test/provider-logo.test.ts:10-23`).
 */
export function canonicalMakerOf(model: string | null | undefined): CanonicalMaker | undefined {
  const parsed = parseModelSpec(model);
  if (!parsed) return undefined;

  const m = parsed.model.toLowerCase();
  const provider = parsed.provider.toLowerCase();
  const parts = m.split("/");
  const id = parts[parts.length - 1] ?? m;

  // Model's maker first: proxies (antigravity-cli, openrouter, venice) carry other makers' models.
  if (/claude|opus|sonnet|haiku|fable/.test(id)) return "anthropic";
  if (/gemini|gemma/.test(id)) return "google";
  if (/^(gpt|o\d|codex|chatgpt)|gpt-oss/.test(id)) return "openai";
  if (/hermes/.test(id)) return "nous";

  // provider/lab/model (nous/qwen/..., openrouter/anthropic/...): middle part names the lab; unknown lab -> undefined.
  if (parts.length >= 3) {
    const lab = (parts[1] ?? "").replace(/^~+/, "");
    if (lab === "anthropic") return "anthropic";
    if (lab === "google") return "google";
    if (lab.startsWith("openai")) return "openai";
    if (lab === "nousresearch" || lab === "nous") return "nous";
    return undefined;
  }

  if (provider === "anthropic") return "anthropic";
  if (provider === "google" || provider === "antigravity-cli" || provider === "google-vertex") return "google";
  if (provider.startsWith("openai")) return "openai";
  if (provider === "nous" || provider === "nousresearch") return "nous";
  if (provider === "venice") return "venice";
  if (provider === "openrouter") return "openrouter";
  if (provider === "local" || provider === "local-coder" || provider === "ollama" || provider === "llama-cpp" || provider === "lmstudio") {
    return "local";
  }
  return undefined;
}

function getErrnoCode(err: unknown): string | undefined {
  if (err && typeof err === "object" && "code" in err && typeof err.code === "string") {
    return err.code;
  }
  return undefined;
}

function isInsideOrEqualReal(target: string, realDir: string): boolean {
  if (target === realDir) return true;
  if (!target.startsWith(realDir + sep)) return false;
  const rel = relative(realDir, target);
  return Boolean(rel) && !rel.startsWith("..") && !isAbsolute(rel);
}

function isStrictlyInsideDir(file: string, dir: string): boolean {
  const absDir = resolve(dir);
  const absFile = resolve(file);
  if (!absFile.startsWith(absDir + sep)) return false;

  const rel = relative(absDir, absFile);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) return false;

  let realDir: string;
  try {
    realDir = realpathSync(absDir);
  } catch (dirErr) {
    // Only allow a non-existent session directory when it is genuinely ENOENT and not a dangling symlink.
    if (getErrnoCode(dirErr) !== "ENOENT") return false;
    try {
      if (lstatSync(absDir).isSymbolicLink()) return false;
      return false;
    } catch (lstatErr) {
      return getErrnoCode(lstatErr) === "ENOENT";
    }
  }

  try {
    const realFile = realpathSync(absFile);
    if (!realFile.startsWith(realDir + sep)) return false;
    const realRel = relative(realDir, realFile);
    return Boolean(realRel) && !realRel.startsWith("..") && !isAbsolute(realRel);
  } catch (fileErr) {
    // Reject dangling symlinks, symlink loops, permission errors, and any non-ENOENT resolution error.
    try {
      if (lstatSync(absFile).isSymbolicLink()) return false;
    } catch (lstatErr) {
      if (getErrnoCode(lstatErr) !== "ENOENT") return false;
    }
    if (getErrnoCode(fileErr) !== "ENOENT") return false;

    // Verify the parent chain up to absDir does not escape realDir via a symlinked subdirectory.
    let cur = dirname(absFile);
    while (true) {
      try {
        const realCur = realpathSync(cur);
        return isInsideOrEqualReal(realCur, realDir);
      } catch (curErr) {
        try {
          if (lstatSync(cur).isSymbolicLink()) return false;
        } catch (lstatErr) {
          if (getErrnoCode(lstatErr) !== "ENOENT") return false;
        }
        if (getErrnoCode(curErr) !== "ENOENT") return false;
        if (cur === absDir) return false;
        const parent = dirname(cur);
        if (parent === cur) return false;
        cur = parent;
      }
    }
  }
}

/**
 * Fixes RC-8: determines whether resuming `resumeFile` is allowed for `model` inside `expectedSessionDir`.
 * - No `resumeFile` -> allowed (`true`).
 * - Pooled provider (`canonicalIsolatedTag(model) === null`) -> allowed (`true`).
 * - Isolated provider (`tag !== null`) -> rejected UNLESS `resolve(resumeFile)` is strictly inside
 *   `resolve(expectedSessionDir) + sep` AND `(sessionKey ?? basename(expectedSessionDir)).endsWith("-" + tag)`.
 */
export function isResumeAllowedForModel(
  model: string | null | undefined,
  resumeFile: string | undefined,
  expectedSessionDir: string,
  sessionKey?: string,
): boolean {
  if (!resumeFile) return true;
  const tag = canonicalIsolatedTag(model);
  if (tag === null) return true;
  if (!expectedSessionDir) return false;

  const absDir = resolve(expectedSessionDir);
  const effectiveKey = sessionKey ?? basename(absDir);
  if (!effectiveKey.endsWith(`-${tag}`)) return false;

  return isStrictlyInsideDir(resumeFile, absDir);
}
