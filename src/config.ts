import "./core/mc-env.ts";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import type { FastRouterSettings } from "./router/fastroute-types.ts";
import type { Effort } from "./jobs/ompsession.ts";
import type { RouterConfigInput } from "./router/router.ts";

const HOME = homedir();

/**
 * Per-install settings (Discord ids, channels, dashboard URL, host labels). They live in an untracked
 * JSON file so the repo has no personal values: `~/.config/omp-discord/config.json`, or the file in
 * `OMP_BOT_CONFIG`. `config.example.json` in the repo lists every key. Secrets stay in bot.env.
 */
export const CONFIG_FILE = process.env.OMP_BOT_CONFIG ?? join(HOME, ".config", "omp-discord", "config.json");

/** Per-channel run overrides (card trading-alerts-high-thinking). */
export type ChannelRunOverrides = {
  /** Pin thinking level for turns in this channel (disables auto thinking when non-"auto"). */
  thinking?: Effort;
  /** Set false to disable the fast-chat (Haiku) responder for this channel. */
  fastChat?: boolean;
};

export type ChannelConfig = { name: string; cwd: string } & ChannelRunOverrides;
export type AlertChannelConfig = {
  name: string;
  /** Card trading-alerts-listen: stack that answers the owner's messages here. */
  listen?: string;
} & ChannelRunOverrides;

export type BotConfig = {
  ownerId: string;
  guildId: string;
  /** Text channel id → { name, cwd }. Only these channels start agent runs. `cwd` may start with `~/`. */
  channels: Record<string, ChannelConfig>;
  /** Post-only channels reachable through the loopback /post endpoint (never start runs). */
  alertChannels: Record<string, AlertChannelConfig>;
  /** #omp-alerts: self-tests, limit alerts, sandbox approvals. */
  alertsChannelId: string;
  /** Standing rule 2026-11-24: 🔐-auth-drops receives all API key inputs, secret-drop forms, OAuth login links, and auth prompts. */
  authDropsChannelId: string;
  /** Chief (mirrored channel of the main coordinating session). */
  chiefChannelId: string;
  /** Card usage-channel: 📊-usage channel with the live /usage message (src/usagechannel.ts). Set by the bot. */
  usageChannelId: string;
  /** Card dedicated-master-queue-channel: 📋-master-queue channel with the live Master Queue board (src/masterqueue.ts). Set by the bot. */
  masterQueueChannelId: string;
  /** Card finished-jobs-channel: ✅-finished-jobs channel with itemized completion reports (src/board/finishedjobs.ts). Set by the bot. */
  finishedJobsChannelId: string;
  voiceChannelId: string;
  voiceTranscriptChannelId: string;
  longJobsChannelId: string;
  /** 🔔-needs-you (owner 2026-10-22): post-only channel with the live ✍️ Needs you board at the bottom (src/needsyou.ts). Empty: off. */
  needsYouChannelId: string;
  /** Card firstmate-channel-declutter: ⏰-reminders gets reminder pings instead of Chief. Empty: Chief. */
  remindersChannelId: string;
  /** Card firstmate-channel-declutter: 🚦-rate-limits gets rate-limit notices and rate-limited run failures. Empty: Chief. */
  rateLimitsChannelId: string;
  radioChannelId: string;
  /** 🧠-local-model (optional): owner messages there go only to a local llama.cpp model (src/localmodel.ts). */
  localModelChannelId: string;
  /** 🧠-local-omp (optional): owner messages there run one OMP turn with the local model and tools (src/localomp.ts). */
  localOmpChannelId: string;
  /** All local-omp channels (owner 2026-10-19). Each gets its own session and work dir; the first is the main one. Default: [localOmpChannelId]. */
  localOmpChannelIds: string[];
  /** Tools for the local-omp channels (comma list). Default read,grep,glob,write,edit; add ",bash" to allow commands (still sandboxed). */
  localOmpTools: string;
  /** 🔓-openrouter-venice channels (owner 2026-10-19): OMP turns with Venice Uncensored via OpenRouter only (src/venice.ts). */
  veniceChannelIds: string[];
  /** 🔓 Chief uncensored channels (owner 2026-10-22): a chief-style coordinator session on
   *  Venice Uncensored 1.2, own history, advisor and auto thinking off (src/chief-uncensored.ts). */
  uncensoredChannelIds: string[];
  /** Standing channels (owner 2026-10-22): never auto-archived by channel cleanup, their tabs never auto-closed. */
  keepChannelIds: string[];
  /** App/bot author ids whose guild messages are auto-deleted on arrival and swept on startup (owner 2026-12-22, card wordle-auto-delete-guard). DMs are never touched. Default: Wordle only. */
  autoDeleteAppIds: string[];
  /** 🔓-unrestricted-qwen channels (owner 2026-10-19): trusted OMP turns (no sandbox, cwd ~/Github) pinned to qwen3.8-27b-uncensored (policy.unrestrictedRoute). */
  unrestrictedChannelIds: string[];
  /** Owner 2026-10-19: channels (and their threads) where a turn stopped by the time limit gets an automatic
   * "continue", with no limit (❌ Stop ends it). 🔓-unrestricted-qwen channels are always included. */
  timeLimitContinueChannelIds: string[];
  /** Unused since the 🔓 channel became trusted (2026-10-19); kept so old config files still load. */
  unrestrictedTools: string;
  mirror: {
    /** Category ids: local host panes, peer host panes, archive for closed panes. */
    categories: { local: string; peer: string; archive: string };
    /** More archive categories, used in order when 📦 Archive holds 50 channels (Discord's per-category limit). */
    archives: string[];
    /** Optional (proposed 2026-10-24; the owner has not chosen it yet): more categories for this machine's live pane
     * channels, used in order when the local category holds 50 channels. Empty: a full category gets no new channel. */
    overflow: string[];
    /** Overflow categories for the Mac's pane channels (owner 2026-10-30). */
    overflowMac: string[];
    /** Owner 2026-10-30 (card bot-upgrades-1030): rig pane channels go to one category per stack. Stack name ->
     * [category id, overflow ids...]. Absent: no split (rig panes use categories.local + overflow). The mirror
     * adds ids when it creates a stack category. */
    stackCategories?: Record<string, string[]>;
    /** Owner 2026-10-30: text channel that holds one thread per pane while channel creates are blocked. */
    threadHome?: string;
    /** Card desktop-medic (owner 2026-12-26): a new pane whose tab name starts with `prefix` gets one thread in
     * `channel` instead of a channel of its own (decided once, when its place is made). Keep that channel in keepChannelIds. */
    tabThreads?: { prefix: string; channel: string }[];
    /** Extra machines whose Herdr panes are mirrored (over ssh). Empty: only this machine. */
    peers: { machine: string; ssh: string; herdr: string }[];
  };
  /** Chief dashboard base URL (ends with /). Empty: replies carry no dashboard link. */
  dashboardUrl: string;
  /** Vertex Research web app base URL; trading alerts link tickers to `<url>/charts?symbol=X`. Empty: no ticker links. */
  vertexAppUrl: string;
  /** Name of this machine in messages ("runs on <hostLabel>"). */
  hostLabel: string;
  /** Working indicator; a custom animated emoji such as `<a:spin_gear:123…>` or a plain emoji. */
  workingEmoji: string;
  /** Chief dashboard folder (items.json, web files). `~/` allowed. */
  mcDir: string;
  /** HEELER (iOS Herdr app) deep links: host name saved in Heeler, and an https redirect page (empty: no buttons). */
  heeler: { host: string; redirect: string };
  /** Chief clean channel (card mc-clean-channel, docs/designs/mc-clean-channel.md). `enabled: false` stops deletes only. */
  mcClean: { enabled: boolean; quickAnswerMs: number; sweepMs: number; keepFilesDays: number };
  /** Personal email + calendar feeds (card personal-email-feed, docs/designs/personal-email-feed.md). Off when absent. */
  personalFeed?: PersonalFeedConfig;
  /** Optional slash commands that need owner-specific hardware or accounts (see docs/FEATURES.md). */
  optionalCommands: string[];
  /**
   * Owner-only integrations (all off by default). fastRouter (card jev-fast-router, on by default since its tests):
   * casual owner messages get a streamed light reply; everything else runs today's path (src/fastroute.ts).
   * autoDecide (card autogrind-auto-decider, owner 2026-11-19, on by default): ask sets with no hard gate get no menu;
   * the bot answers them (src/decider.ts). false = every set goes to the owner.
   */
  features: { fastRouter: boolean; autoDecide: boolean };
  /** Fast-router knobs (src/fastroute.ts FAST_ROUTER_DEFAULTS); omitted = defaults. */
  fastRouter?: Partial<FastRouterSettings>;
  /** Sandboxed runs: extra public IPs the egress proxy refuses (for example a trading VPS). */
  sandbox: { denyIps: string[] };
  /** Chief fan-out router (src/router.ts): stacks, judge, parallel cap. Omitted: defaults (on). */
  router?: RouterConfigInput;
  /** JEV answer-shadow relevance check (card answer-shadow-jev, src/answershadow.ts). */
  answerShadow: AnswerShadowConfig;
};

export interface AnswerShadowConfig {
  /** Shadow owner answers with a JEV relevance check (default true). */
  enabled: boolean;
  /** Confidence threshold in 0..1 required before acting on partial/unrelated (default 0.6). */
  minConfidence: number;
  /** Send at most one same-run continuation nudge/re-ask on a miss (default true). */
  nudge: boolean;
  /** Escalate the re-ask turn to an advisor turn (`modelRoles.advisor` + `--advisor`) when eligible (default true). */
  advisorReask: boolean;
  /** Timeout in ms for the decisions API call (default 8000). */
  timeoutMs: number;
}
/** Standing rule 2026-11-24: default 🔐-auth-drops channel ID. */
export const DEFAULT_AUTH_DROPS_CHANNEL_ID = "1450000001073741824";
/** Card trading-alerts-high-thinking (owner 2026-12-03): #trading-alerts pins thinking=high (no auto) and disables fast-chat. */
export const DEFAULT_TRADING_ALERTS_CHANNEL_ID = "1450000000096468992";
/** Discord Wordle Activity application/author id (owner 2026-12-22, card wordle-auto-delete-guard). */
export const WORDLE_APP_ID = "1211781489931452447";
export const DEFAULT_AUTO_DELETE_APP_IDS: readonly string[] = [WORDLE_APP_ID];

/** Normalize an optional array of Discord snowflake ids; omits invalid entries and deduplicates while preserving an explicit empty array. */
export function normalizeSnowflakeIds(raw: unknown, fallback: readonly string[]): string[] {
  if (raw === undefined || !Array.isArray(raw)) return [...fallback];
  const out = new Set<string>();
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (/^\d{17,20}$/.test(trimmed)) out.add(trimmed);
  }
  return [...out];
}

const VALID_THINKING_LEVELS: ReadonlySet<string> = new Set<Effort>(["off", "minimal", "low", "medium", "high", "xhigh", "max", "auto"]);

export function normalizeThinkingLevel(v: unknown): Effort | undefined {
  if (typeof v !== "string") return undefined;
  const norm = v.trim().toLowerCase();
  return VALID_THINKING_LEVELS.has(norm) ? (norm as Effort) : undefined;
}

export function isValidThinkingLevel(v: unknown): v is Effort {
  return typeof v === "string" && VALID_THINKING_LEVELS.has(v);
}

export const DEFAULT_CHANNEL_RUN_OVERRIDES: Readonly<Record<string, ChannelRunOverrides>> = {
  [DEFAULT_TRADING_ALERTS_CHANNEL_ID]: { thinking: "high", fastChat: false },
};

/**
 * Effective per-channel thinking pin and fast-chat disable policy for a channel (or thread via its parent).
 * Precedence: explicit config on `channelId` > explicit config on `parentId` > `fastRouter.disabledChannelIds` > built-in defaults.
 */
export function channelRunOverrides(
  channelId: string | null | undefined,
  parentId: string | null | undefined,
  config: Pick<BotConfig, "channels" | "alertChannels" | "fastRouter"> = CONFIG,
): { thinking?: Effort; fastChatDisabled: boolean } {
  const ids = [channelId, parentId].filter((id): id is string => typeof id === "string" && id.trim().length > 0).map((id) => id.trim());
  const disabledIds = new Set(
    Array.isArray(config.fastRouter?.disabledChannelIds)
      ? config.fastRouter.disabledChannelIds.map((s) => (typeof s === "string" ? s.trim() : "")).filter(Boolean)
      : [],
  );

  let thinking: Effort | undefined;
  for (const id of ids) {
    const norm = normalizeThinkingLevel(config.alertChannels[id]?.thinking ?? config.channels[id]?.thinking);
    if (norm) {
      thinking = norm;
      break;
    }
  }
  if (!thinking) {
    for (const id of ids) {
      const def = DEFAULT_CHANNEL_RUN_OVERRIDES[id]?.thinking;
      if (def) {
        thinking = def;
        break;
      }
    }
  }

  let fastChatDisabled: boolean | undefined;
  for (const id of ids) {
    const raw = config.alertChannels[id]?.fastChat ?? config.channels[id]?.fastChat;
    if (typeof raw === "boolean") {
      fastChatDisabled = !raw;
      break;
    }
  }
  if (fastChatDisabled === undefined) {
    for (const id of ids) {
      if (disabledIds.has(id)) {
        fastChatDisabled = true;
        break;
      }
    }
  }
  if (fastChatDisabled === undefined) {
    for (const id of ids) {
      const def = DEFAULT_CHANNEL_RUN_OVERRIDES[id]?.fastChat;
      if (typeof def === "boolean") {
        fastChatDisabled = !def;
        break;
      }
    }
  }

  return { ...(thinking ? { thinking } : {}), fastChatDisabled: fastChatDisabled ?? false };
}

export const DEFAULT_CONFIG: BotConfig = {
  ownerId: "",
  guildId: "",
  channels: {},
  alertChannels: {},
  alertsChannelId: "",
  authDropsChannelId: DEFAULT_AUTH_DROPS_CHANNEL_ID,
  chiefChannelId: "",
  usageChannelId: "",
  masterQueueChannelId: "",
  finishedJobsChannelId: "",
  voiceChannelId: "",
  voiceTranscriptChannelId: "",
  longJobsChannelId: "",
  needsYouChannelId: "",
  remindersChannelId: "",
  rateLimitsChannelId: "",
  radioChannelId: "",
  localModelChannelId: "",
  localOmpChannelId: "",
  localOmpChannelIds: [],
  localOmpTools: "read,grep,glob,write,edit",
  veniceChannelIds: [],
  uncensoredChannelIds: [],
  keepChannelIds: [],
  autoDeleteAppIds: [...DEFAULT_AUTO_DELETE_APP_IDS],
  unrestrictedChannelIds: [],
  timeLimitContinueChannelIds: [],
  unrestrictedTools: "",
  mirror: { categories: { local: "", peer: "", archive: "" }, archives: [], overflow: [], overflowMac: [], peers: [] },
  dashboardUrl: "",
  vertexAppUrl: "",
  hostLabel: "this machine",
  workingEmoji: "⚙️",
  mcDir: "~/.local/share/omp-discord/reports-web/chief",
  heeler: { host: "", redirect: "" },
  mcClean: { enabled: true, quickAnswerMs: 30 * 60_000, sweepMs: 60_000, keepFilesDays: 90 },
  optionalCommands: [],
  features: { fastRouter: true, autoDecide: true },
  sandbox: { denyIps: [] },
  answerShadow: { enabled: true, minConfidence: 0.6, nudge: true, advisorReask: true, timeoutMs: 8_000 },
};
export interface PersonalFeedConfig {
  /** Gmail address used in Open-in-Gmail links (authuser=). */
  account: string;
  emailChannelId: string;
  calendarChannelId: string;
  /** IANA time zone for 07:00 plan, 09:00 re-alert and "today". */
  timeZone: string;
  /** Sender addresses or domains whose mail with a List-Unsubscribe header is noise. */
  noiseSenders: string[];
  /** Sender domains whose mail is always dropped as a secret (login codes). */
  secretSenders: string[];
  realertHour: number;
  planHour: number;
  realertCap: number;
}

export const PERSONAL_FEED_DEFAULTS: Omit<PersonalFeedConfig, "account" | "emailChannelId" | "calendarChannelId"> = {
  timeZone: "America/New_York",
  noiseSenders: [],
  secretSenders: [],
  realertHour: 9,
  planHour: 7,
  realertCap: 5,
};

/** Merge a raw personalFeed block with defaults; undefined when absent or when a channel id is not a snowflake. */
export function personalFeedConfig(raw: unknown): PersonalFeedConfig | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const r = raw as Partial<PersonalFeedConfig>;
  const snow = (s: unknown) => typeof s === "string" && /^\d{17,20}$/.test(s);
  if (!snow(r.emailChannelId) || !snow(r.calendarChannelId) || typeof r.account !== "string" || !r.account.includes("@")) return undefined;
  const c = { ...PERSONAL_FEED_DEFAULTS, ...r } as PersonalFeedConfig;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: c.timeZone });
  } catch {
    c.timeZone = PERSONAL_FEED_DEFAULTS.timeZone;
  }
  c.noiseSenders = (c.noiseSenders ?? []).map((s) => String(s).toLowerCase());
  c.secretSenders = (c.secretSenders ?? []).map((s) => String(s).toLowerCase());
  return c;
}

/** Merge a raw answerShadow block with validated defaults (cards answer-shadow-jev & answer-shadow-advisor-reask). */
export function answerShadowConfig(raw: unknown): AnswerShadowConfig {
  const d = DEFAULT_CONFIG.answerShadow;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { ...d };
  const r = raw as Record<string, unknown>;
  const enabled = typeof r.enabled === "boolean" ? r.enabled : d.enabled;
  const nudge = typeof r.nudge === "boolean" ? r.nudge : d.nudge;
  const advisorReask = typeof r.advisorReask === "boolean" ? r.advisorReask : d.advisorReask;
  const minConfidence =
    typeof r.minConfidence === "number" && Number.isFinite(r.minConfidence) && r.minConfidence >= 0 && r.minConfidence <= 1
      ? r.minConfidence
      : d.minConfidence;
  const timeoutMs =
    typeof r.timeoutMs === "number" && Number.isFinite(r.timeoutMs) && r.timeoutMs >= 1_000 && r.timeoutMs <= 60_000
      ? Math.round(r.timeoutMs)
      : d.timeoutMs;
  return { enabled, minConfidence, nudge, advisorReask, timeoutMs };
}
/** Optional slash commands; every other command is always registered. */
export const OPTIONAL_COMMANDS = ["rgb", "nest", "blinds", "positions", "stream", "mac"] as const;

function expandHome(p: string): string {
  if (p === "~") return HOME;
  if (p.startsWith("~/")) return join(HOME, p.slice(2));
  return isAbsolute(p) ? p : join(HOME, p);
}

/** Reads and merges a config file over the defaults. Missing file: defaults (the bot then ignores everyone). */
export function loadConfig(file = CONFIG_FILE): BotConfig {
  let raw: Partial<BotConfig> = {};
  let text: string | undefined;
  try {
    if (existsSync(file)) text = readFileSync(file, "utf8");
  } catch {
    text = undefined; // unreadable (for example masked inside a sandboxed run): use the defaults
  }
  if (text !== undefined) {
    try {
      raw = JSON.parse(text) as Partial<BotConfig>;
    } catch (e) {
      throw new Error(`config: ${file} is not valid JSON: ${(e as Error).message}`);
    }
  }
  const old = raw as Record<string, unknown>;
  for (const [was, now] of [["firstmateChannelId", "chiefChannelId"], ["fmDir", "mcDir"], ["fmClean", "mcClean"]] as const) { // old-name-ok: a config.json from before the rename
    if (old[was] !== undefined && old[now] === undefined) old[now] = old[was];
  }
  const c: BotConfig = {
    ...DEFAULT_CONFIG,
    ...raw,
    mirror: {
      categories: { ...DEFAULT_CONFIG.mirror.categories, ...raw.mirror?.categories },
      peers: raw.mirror?.peers ?? [],
      archives: raw.mirror?.archives ?? [],
      overflow: raw.mirror?.overflow ?? [],
      overflowMac: raw.mirror?.overflowMac ?? [],
      threadHome: raw.mirror?.threadHome ?? "",
      tabThreads: (Array.isArray(raw.mirror?.tabThreads) ? raw.mirror.tabThreads : []).filter(
        (x) => typeof x?.prefix === "string" && x.prefix.trim() !== "" && typeof x.channel === "string" && /^\d{17,20}$/.test(x.channel),
      ),
      ...(raw.mirror?.stackCategories && typeof raw.mirror.stackCategories === "object" ? { stackCategories: raw.mirror.stackCategories } : {}),
    },
    features: { ...DEFAULT_CONFIG.features, ...raw.features },
    heeler: { ...DEFAULT_CONFIG.heeler, ...raw.heeler },
    mcClean: { ...DEFAULT_CONFIG.mcClean, ...raw.mcClean },
    sandbox: { denyIps: raw.sandbox?.denyIps ?? [] },
    personalFeed: personalFeedConfig(raw.personalFeed),
    answerShadow: answerShadowConfig(raw.answerShadow),
  };
  c.mcDir = expandHome(c.mcDir);
  c.channels = Object.fromEntries(
    Object.entries(c.channels).map(([id, v]) => {
      const thinking = normalizeThinkingLevel(v.thinking);
      return [
        id,
        {
          name: v.name,
          cwd: expandHome(v.cwd),
          ...(thinking ? { thinking } : {}),
          ...(typeof v.fastChat === "boolean" ? { fastChat: v.fastChat } : {}),
        },
      ];
    }),
  );
  c.alertChannels = Object.fromEntries(
    Object.entries(c.alertChannels).map(([id, v]) => {
      const thinking = normalizeThinkingLevel(v.thinking);
      return [
        id,
        {
          name: v.name,
          ...(typeof v.listen === "string" && v.listen ? { listen: v.listen } : {}),
          ...(thinking ? { thinking } : {}),
          ...(typeof v.fastChat === "boolean" ? { fastChat: v.fastChat } : {}),
        },
      ];
    }),
  );
  if (c.dashboardUrl && !c.dashboardUrl.endsWith("/")) c.dashboardUrl += "/";
  c.localOmpChannelIds = [...new Set([c.localOmpChannelId, ...(c.localOmpChannelIds ?? [])].filter(Boolean))];
  c.uncensoredChannelIds = [...new Set((c.uncensoredChannelIds ?? []).filter(Boolean))];
  c.authDropsChannelId = (c.authDropsChannelId || DEFAULT_AUTH_DROPS_CHANNEL_ID).trim() || DEFAULT_AUTH_DROPS_CHANNEL_ID;
  c.keepChannelIds = [...new Set([...(c.keepChannelIds ?? []), c.authDropsChannelId, DEFAULT_AUTH_DROPS_CHANNEL_ID].filter(Boolean))];
  c.autoDeleteAppIds = normalizeSnowflakeIds(raw.autoDeleteAppIds, DEFAULT_CONFIG.autoDeleteAppIds);
  return c;
}

export const CONFIG = loadConfig();

export const OWNER_ID = CONFIG.ownerId;
export const GUILD_ID = CONFIG.guildId;

/** Text channel id → { name, cwd }. Only these channels start agent runs. */
export const CHANNELS: Record<string, ChannelConfig> = CONFIG.channels;

/**
 * Post-only alert channels (owner decision 2026-10-13: Discord replaces ntfy). Reachable through
 * the loopback /post endpoint; messages there never start agent runs.
 */
export const ALERT_CHANNELS: Record<string, AlertChannelConfig> = CONFIG.alertChannels;

/**
 * Card discord-config-hot-reload (2026-11-03): re-read only the `channels` map from `file` and update CHANNELS in place,
 * so a channel added to config.json routes without a restart (policy.ts reads CHANNELS per message).
 * Bad JSON, a missing/unreadable file or a non-object `channels` keeps the old map. Returns added/removed ids, or the error.
 */
export function reloadChannels(
  file = CONFIG_FILE,
  target: Record<string, ChannelConfig> = CHANNELS,
): { ok: true; added: string[]; removed: string[]; changed: string[] } | { ok: false; error: string } {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
  const ch = (raw as { channels?: unknown } | null)?.channels;
  if (!ch || typeof ch !== "object" || Array.isArray(ch)) return { ok: false, error: "channels is missing or not an object" };
  const next: Record<string, ChannelConfig> = {};
  for (const [id, v] of Object.entries(ch as Record<string, unknown>)) {
    const e = v as { name?: unknown; cwd?: unknown; thinking?: unknown; fastChat?: unknown } | null;
    if (!e || typeof e.name !== "string" || typeof e.cwd !== "string") return { ok: false, error: `channels.${id} needs string name and cwd` };
    const thinking = normalizeThinkingLevel(e.thinking);
    next[id] = {
      name: e.name,
      cwd: expandHome(e.cwd),
      ...(thinking ? { thinking } : {}),
      ...(typeof e.fastChat === "boolean" ? { fastChat: e.fastChat } : {}),
    };
  }
  if (Object.keys(next).length === 0) return { ok: false, error: "channels is empty" };
  const added = Object.keys(next).filter((id) => !(id in target));
  const removed = Object.keys(target).filter((id) => !(id in next));
  const changed = Object.keys(next).filter(
    (id) =>
      id in target &&
      (target[id]!.name !== next[id]!.name ||
        target[id]!.cwd !== next[id]!.cwd ||
        target[id]!.thinking !== next[id]!.thinking ||
        target[id]!.fastChat !== next[id]!.fastChat),
  );
  for (const id of removed) delete target[id];
  Object.assign(target, next);
  return { ok: true, added, removed, changed };
}

/** DMs have no channel mapping; they run in ~/Github. */
export const DM_CWD = join(HOME, "Github");

/**
 * Voice conversation mode (owner request 2026-10-13): "🎧 OMP Voice". The owner joining it turns
 * voice mode on; leaving turns it off.
 */
export const VOICE_CHANNEL_ID = CONFIG.voiceChannelId;
/** 📝 voice-transcript: log of every voice-call turn; also where spoken turns go when the owner has not written anywhere yet. */
export const VOICE_TRANSCRIPT_CHANNEL_ID = CONFIG.voiceTranscriptChannelId;
/** Where spoken turns run when the owner has not written anywhere since the bot started. Must be a channel
 * that starts runs (the transcript channel is post-only, so turns sent there were silently dropped). */
export const VOICE_FALLBACK_CHANNEL_ID = CONFIG.chiefChannelId;

/** Self-tests and sandbox-cli approvals post to #omp-alerts. */
export const DEV_CHANNEL_ID = CONFIG.alertsChannelId;
export const CHIEF_CHANNEL_ID = CONFIG.chiefChannelId;

export function resolveAuthDropsChannelId(env: Record<string, string | undefined> = process.env, cfg: Pick<BotConfig, "authDropsChannelId"> = CONFIG): string {
  return env.OMP_AUTH_DROPS_CHANNEL_ID?.trim() || cfg.authDropsChannelId?.trim() || DEFAULT_AUTH_DROPS_CHANNEL_ID;
}

export const AUTH_DROPS_CHANNEL_ID = resolveAuthDropsChannelId();
/** 🧠-local-model in 🔔 Alerts (owner 2026-10-19): owner messages go ONLY to the local llama.cpp model (src/localmodel.ts). Empty: off. */
export const LOCAL_MODEL_CHANNEL_ID = CONFIG.localModelChannelId;
/** 🧠-local-omp (owner 2026-10-19, card local-omp-channel): OMP turns with the local model only. Empty: off. */
export const LOCAL_OMP_CHANNEL_ID = CONFIG.localOmpChannelId;
export const NEEDS_YOU_CHANNEL_ID = CONFIG.needsYouChannelId;
export const DASHBOARD_BASE_URL = CONFIG.dashboardUrl;
export const HOST_LABEL = CONFIG.hostLabel;
export const MC_DIR = process.env.MC_DIR ?? CONFIG.mcDir;
export const WORKING_EMOJI = process.env.OMP_WORKING_EMOJI ?? CONFIG.workingEmoji;
export function commandEnabled(name: string): boolean {
  return !(OPTIONAL_COMMANDS as readonly string[]).includes(name) || CONFIG.optionalCommands.includes(name);
}

export const MAX_CONCURRENT = Number(process.env.OMP_BOT_MAX_CONCURRENT ?? 2);
/** Hard cap per run (safety net only). Owner 2026-10-19: runs end on inactivity (IDLE_TIMEOUT_MS), not on a 30-min clock. */
export const RUN_TIMEOUT_MS = Number(process.env.OMP_BOT_TIMEOUT_MIN ?? 240) * 60_000;
/**
 * Owner 2026-10-19: a run is stopped when its session log (main or subagent) has not changed for this long.
 * Measured 2026-10-19 over 105 bot sessions (14 days): model gaps p99.9 = 0.8 min; tool gaps p99.9 = 3.6 min,
 * longer gaps were almost all `wait` (max 20.8 min), one `read` 10.6 min, one `eval` 7.3 min.
 */
export const IDLE_TIMEOUT_MS = Number(process.env.OMP_BOT_IDLE_MIN ?? 10) * 60_000;

export const STATE_DIR =
  process.env.OMP_BOT_STATE_DIR ?? join(HOME, ".local", "share", "omp-discord-bot");
export const SESSIONS_DIR = join(STATE_DIR, "sessions");
/** Per-session writable scratch dirs, mounted at ~/discord-scratch inside the sandbox. */
export const SCRATCH_DIR = join(STATE_DIR, "scratch");
/** Persistent cache mounted at ~/.cache inside runs (uv, bun, npm caches). */
export const CACHE_DIR = join(STATE_DIR, "cache");
/** Password-gated approval queue (bridge-owned; hidden from runs). */
export const QUEUE_DIR = join(STATE_DIR, "approvals");
/** Herdr workspace (label) where approval tabs are created. */
export const APPROVAL_WORKSPACE = process.env.OMP_BOT_APPROVAL_WORKSPACE ?? "Github";

/**
 * #rig-github-chief: its own persistent headless session (cwd ~/Github). It never types
 * into the interactive Chief Herdr pane.
 */
export const CHIEF_SESSION = { key: "chief", cwd: join(HOME, "Github"), channelName: "rig-github-chief" };

export const OMP_BIN =
  process.env.OMP_BOT_OMP_BIN ?? join(HOME, ".local", "share", "mise", "shims", "omp");

export const HTTP_HOST = "127.0.0.1";
export const HTTP_PORT = Number(process.env.OMP_BOT_HTTP_PORT ?? 47821);

/** Outputs longer than this are attached as a .md file instead of many messages. */
export const ATTACH_THRESHOLD = 8000;

export const BOT_ENV_FILE = join(HOME, ".config", "omp-discord", "bot.env");

/**
 * Trusted mode (owner decision 2026-10-13): runs are not sandboxed, approvals are a Discord button
 * (no password), and answers can attach files. On while this flag file exists; checked per run, so
 * `rm ~/.config/omp-discord/trusted` restores the sandboxed model for the next run.
 */
export const TRUSTED_FLAG = join(HOME, ".config", "omp-discord", "trusted");
export function trusted(): boolean {
  return existsSync(TRUSTED_FLAG);
}
/** Largest file an answer may attach (Discord's default upload limit for bots). */
export const MAX_ATTACH_BYTES = 10 * 1024 * 1024;
