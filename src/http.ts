import { jobNoticeLine } from "./ask/asklink.ts";
import { isMainChannelName, stackKey } from "./core/chief.ts";
import { extractAsk, OPTION_FORMAT_HINT, parseGateField } from "./ask/ask.ts";
import { bounceNotice, falseInteraction, type GateResult, withOwnerMenu } from "./ask/askgate.ts";
import { parseHookEvent, type HookEvent } from "./jobs/runfeed.ts";
import { checkPostFiles } from "./format/attach.ts";
import { postFix } from "./format/picturegate.ts";
import { validateOutboundLinks } from "./format/linkvalidate.ts";
import { ALERT_CHANNELS, CHANNELS, CHIEF_CHANNEL_ID, HTTP_HOST, HTTP_PORT } from "./config.ts";
import { parseIncident, type Incident } from "./ops/triage.ts";
import { GATE_LABEL, gateOfDecision, type DecisionInput } from "./ask/decider.ts";
import { routeChief } from "./channels/declutter.ts";
import {
  createObservabilityHandlers,
  isObservabilityHandlers,
  type ObservabilityHandlers,
  type ObservabilityHandlersDeps,
} from "./runtime/observability-http.ts";
import type { ReportPost } from "./router/reportstack.ts";
import type { SecretCloseResult, SecretKind } from "./security/secretdrop.ts";
import type { AarDecisionResult, AarProposal, AarProposalStatus, AarSyncResult } from "./ops/aar-queue.ts";
/** Card autogrind-auto-decider: the /post `decided` body (a session decided a non-gate question itself). */
export interface SessionDecision extends DecisionInput {
  sources: string[];
  options: string[];
}

export function parseDecided(v: unknown): SessionDecision | { error: string } {
  const o = v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  const str = (x: unknown, n: number) => (typeof x === "string" ? x.trim().slice(0, n) : "");
  const list = (x: unknown) => (Array.isArray(x) ? x.filter((s): s is string => typeof s === "string" && !!s.trim()).map((s) => s.trim().slice(0, 300)).slice(0, 10) : []);
  if (!o || !str(o.question, 1200) || !str(o.choice, 600) || !str(o.why, 600))
    return { error: "decided needs {question, choice, why} (strings) and optional sources[] and options[]" };
  return { question: str(o.question, 1200), choice: str(o.choice, 600), why: str(o.why, 600), sources: list(o.sources), options: list(o.options), ...parseGateField(o.gate) };
}

/** What /post returns (owner 2026-10-23, Discord UX item 1): agents need ids/links without the bot token. */
export interface PostResult {
  /** First message posted (the one to link). */
  id: string;
  url: string;
  messages: { id: string; url: string }[];
  attachments: { name: string; url: string }[];
  /** Messages that hold the posted text (no menu, pointer or re-ask line); not in the /post response. */
  textIds?: string[];
  /** Menu messages of an ask block, one per question. */
  asks?: { setId: string; questions: { id: string; question: string; url: string }[] }[];
  /** Owner 2026-10-31 (card no-reask-answered): questions not posted because the owner already answered them. */
  alreadyAnswered?: { question: string; answer: string[]; url: string }[];
  /** Card ux-one-menu-per-card: questions not posted because their menu is still open (link it; do not close and post it again). */
  stillOpen?: { question: string; url: string }[];
  stillOpenHint?: string;
  /**
   * Card autogrind-auto-decider (owner 2026-11-19): questions the bot answered itself (no hard gate): no menu, one 🤖
   * line (`url`) with ↩️ Reverse. "pick" = the recommended option; "delegate" = the asker decides (it gets a turn).
   * Producers must not set a card to `waiting` for these.
   */
  decided?: { setId: string; id: string; question: string; choice: string; kind: "pick" | "delegate" | "owner"; url: string }[];
}

/** One message for GET /messages (text redacted; no embeds, no attachment URLs with tokens beyond Discord's own). */
export interface MessageView {
  id: string;
  url: string;
  ts: string;
  author: string;
  bot: boolean;
  content: string;
  attachments: string[];
  /** True when the message carries buttons (menus, Stop …). */
  buttons: boolean;
  replyTo?: string;
}

/** One open ask set for GET /asks. */
export interface AskView {
  setId: string;
  channelId: string;
  createdAt: number;
  questions: { id: string; question: string; answered: boolean; url: string | null }[];
}

export interface HttpDeps {
  /** `copy`: owner 2026-10-19 copy-ready message: the exact text only (no dashboard link, buttons or files). */
  post: (channelId: string, text: string, files?: { path: string; name: string }[], opts?: { copy?: boolean; replyTo?: string; card?: string }) => Promise<PostResult | void>;
  /** Card autogrind-auto-decider: /post `decided`: post the 🤖 line with ↩️ Reverse and log the session's decision. */
  postDecision?: (channelId: string, d: SessionDecision, card?: string) => Promise<{ id: string; url: string } | { error: string; why: string }>;
  /** Optional override for local `/reports/` web root (defaults to REPORTS_WEB_DIR or ~/Documents/reports/web). */
  reportsRoot?: string;
  health: () => unknown;
  /** Personal feed (card personal-email-feed): wake the posting loop. Body ignored. */
  feedFlush?: () => void;
  /** Personal feed channels (and their threads) are never readable through GET /messages. */
  isPrivateChannel?: (channelId: string) => boolean | Promise<boolean>;
  /** Extra channels (mirrored Herdr tab channels): name/id → id, or null. */
  resolveExtra?: (ref: string) => { id: string; name: string } | null;
  /** P1 drain: `on` false ends it; `ttlMs` is how long it lasts unless renewed. */
  drain?: (on: boolean, ttlMs?: number) => { draining: boolean; since: number; until: number };
  /** P12: start a triage run for an incident (contract with harness-watch: {ok, started, reason?}). */
  incident?: (i: Incident) => Promise<{ started: boolean; reason?: string }>;
  /** GET /messages: newest first, redacted. `channelId` is resolved, or a raw id (thread) the dep must check. */
  messages?: (channelId: string, limit: number, before?: string) => Promise<MessageView[] | null>;
  /** GET /asks: open menu sets. */
  asks?: (channelId?: string) => AskView[];
  /**
   * POST /asks/close: close open sets by id. An unanswered set closes only with evidence (src/ask/closeguard.ts);
   * `answeredBy` links the owner's message that answers it. The others come back in `refused` with the reason.
   */
  /** The channel is Chief, a stack thread or a job channel: plain questions posted there get a menu. */
  isJobTalk?: (channelId: string) => boolean;
  closeAsks?: (setIds: string[], reason: string, answeredBy?: string) => Promise<{ closed: string[]; refused: { setId: string; why: string }[] }>;
  /** Owner 2026-11-08: turn a posted approval's Deny button green with a reason. */
  recommendDeny?: (id: string, reason: string) => Promise<"ok" | "unknown" | "closed" | "failed">;
  /** Card delete-answered-pointers: POST /asks/pointers/sweep {apply}: list (dry run) or delete stale pointer lines. */
  sweepPointers?: (apply: boolean) => Promise<PointerSweepResult>;
  /** Owner 2026-10-23 (item 2): POST /secret-drop creates a one-time tailnet form and posts its button. */
  secretDrop?: (o: { name: string; dest: string; overwrite: boolean; ttlMs?: number; fields?: unknown; ownRetry?: boolean; channelId?: string; pane?: string; card?: string; machine?: "rig" | "mac" }) => Promise<{ id: string; url: string; expiresAt: number; message?: string } | { error: string }>;
  /**
   * Card fm-12h-triage (owner 2026-11-29): every trusted /post records its poster (pane/card, or none = Chief), so
   * the owner's replies in #🔐-auth-drops (text, screenshots) go back to that job (src/authdrops.ts).
   */
  notePoster?: (channelId: string, messageIds: string[], who: { pane?: string; card?: string; machine?: "rig" | "mac" }) => void;
  /**
   * Card fm-reply-to-report-stack-route: every sent /post tells which report it is (src/router/reportstack.ts), so an
   * owner reply to it goes to its stack. Returns the recorded stack (also in the /post response), if any.
   */
  noteReport?: (channelId: string, messageIds: string[], o: ReportPost & { machine?: "rig" | "mac" }) => string | undefined;
  /**
   * Owner alert pause (src/alertpause.ts): returns the pause end when this post was held instead of sent, else null.
   * `urgent` posts (sign-in/password waits) are never held.
   */
  holdAlert?: (channelId: string, text: string) => { until: number } | null;
  /** GET /secret-drop/<id>: state only (never the value). */
  secretDropStatus?: (id: string) => unknown | null;
  /** POST /secret-pickup: register a one-time tailnet Copy page and post its link in 🔐-auth-drops. */
  secretPickup?: (o: { name: string; value: string; email?: string; note?: string; ttlMs?: number; channelId?: string; pane?: string; card?: string; machine?: "rig" | "mac" }) => Promise<{ id: string; url: string; expiresAt: number; message?: string } | { error: string }>;
  /** GET /secret-pickup/<id>: state only (never the value). */
  secretPickupStatus?: (id: string) => unknown | null;
  /** POST /secret-drop/<id>/close and /secret-pickup/<id>/close: the sign-in is done (never returns the value). */
  secretClose?: (kind: SecretKind, id: string) => SecretCloseResult | null;
  /**
   * POST /stack-job (owner 2026-10-28, mc-spawn): a terminal job that got no mirrored channel is posted into its
   * stack thread with a ❌ Stop button for its pane, and Chief gets an alert with the same button.
   */
  /** POST /hook: one worker tool event (card agenttrail-run-feed). */
  hook?: (e: HookEvent) => unknown;
  stackJob?: (o: StackJobPost) => Promise<{ url: string; thread: string; alert?: string } | { error: string }>;
  /** POST /mirror/ensure: trigger one coalesced mirror sync if a live pane lacks a dedicated channel. */
  mirrorEnsure?: (pane: string) => Promise<MirrorEnsureResult>;
  /**
   * Owner 2026-11-04 (card fm-asks-in-job-channels): a job's ask block aimed at Chief goes to the job's channel.
   * Returns that channel id, or null (keep the target). Only called for ask posts that name a `pane` or `card`.
   */
  askReroute?: (o: { targetId: string; pane?: string; card?: string; machine?: "rig" | "mac" }) => string | null;
  /**
   * Card egm-visuals-gate (src/picturegate.ts): a job post that names an EGM document needs a picture. `files` are the
   * checked /post files; the dep adds the trusted-mode 📎 attach files. null = not checked (no EGM document, gate off
   * or checker error: fail open).
   */
  pictureCheck?: (o: { text: string; files: string[]; pane?: string; card?: string }) => { doc: string; picture: boolean } | null;
  /** Optional Turbo Console Logging + XState statechart observability hooks (defaults to shared turboHub + default registry). */
  observability?: ObservabilityHandlersDeps | ObservabilityHandlers;
  /** Card greg-nightly-aar-queue: daily-skill-bot AAR proposal approve/reject queue (host-only). */
  aarQueue?: {
    list: (status?: AarProposalStatus | "all") => AarProposal[];
    counts: () => { pending: number; approved: number; rejected: number };
    sync: () => Promise<AarSyncResult>;
    approve: (id: string, by: string) => Promise<AarDecisionResult>;
    reject: (id: string, by: string, note?: string) => Promise<AarDecisionResult>;
  };
}

export const MAX_MESSAGES = 50;

/** Longest drain one request may ask for (the waiter renews a short drain every 10 s). */
export const MAX_DRAIN_TTL_MS = 30 * 60_000;

/** Read a JSON body (size and content-type checked). Returns the parsed body or an error response. */
async function readJson(req: Request): Promise<{ body: unknown } | Response> {
  if (!(req.headers.get("content-type") ?? "").startsWith("application/json"))
    return Response.json({ error: "content-type must be application/json" }, { status: 415 });
  const raw = await req.text();
  if (raw.length > MAX_BODY) return Response.json({ error: "body too large" }, { status: 413 });
  try {
    return { body: JSON.parse(raw) };
  } catch {
    return Response.json({ error: "invalid json" }, { status: 400 });
  }
}

const MAX_BODY = 64 * 1024;

/** Resolve "dev" / "#dev" / a mapped channel id to a channel id. */
export function resolveChannel(ref: string): string | null {
  const r = ref.trim().replace(/^#/, "");
  if (CHANNELS[r] || ALERT_CHANNELS[r]) return r;
  const hit = [...Object.entries(CHANNELS), ...Object.entries(ALERT_CHANNELS)].find(([, c]) => c.name === r);
  return hit ? hit[0] : null;
}

/**
 * Local-only guard: loopback Host header (blocks DNS rebinding), no browser Origin
 * (blocks cross-site requests), JSON content type (forces a CORS preflight we never answer).
 */
export function checkLocalRequest(req: Request, port = HTTP_PORT): string | null {
  const host = req.headers.get("host") ?? "";
  if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) return "bad host";
  if (req.headers.get("origin")) return "browser origin not allowed";
  return null;
}

/** One pointer sweep (card delete-answered-pointers): messages scanned, stale pointer lines found, lines deleted. */
export type PointerSweepResult = { scanned: number; stale: { channelId: string; messageId: string; content: string }[]; deleted: number };
/** Card fm-ask-close-and-stale-host: the pointer sweep that runs (or last ran) in the background. */
type SweepJob = { apply: boolean; startedAt: number; finishedAt?: number; result?: PointerSweepResult; error?: string };
/** A background pointer sweep older than this no longer blocks a new one (a scan takes about 60 s). */
const SWEEP_STUCK_MS = 10 * 60_000;

/** Card bwrap-loopback-filter: the restricted listener for sandboxed jobs (pasta maps their 127.0.0.1:47821 here). */
export const SANDBOX_HTTP_PORT = Number(process.env.OMP_BOT_SANDBOX_HTTP_PORT ?? 47822);

/** Routes a sandboxed job may call. Not here: /incident (starts an unsandboxed run), /secret-drop (owner secret
 *  form), /drain (pauses the bot), /asks/close, /asks/pointers/sweep, /approvals/recommend-deny, observability. */
export function sandboxRouteAllowed(method: string, pathname: string): boolean {
  if (method === "GET") return pathname === "/health" || pathname === "/messages" || pathname === "/asks" || /^\/secret-drop\/[\w-]{20,64}$/.test(pathname);
  if (method === "POST") return ["/post", "/hook", "/mirror/ensure", "/stack-job", "/feed/flush"].includes(pathname);
  return false;
}

export function startHttp(deps: HttpDeps, port = HTTP_PORT, opts: { sandbox?: boolean } = {}) {
  let sweep: SweepJob | null = null;
  const obs: ObservabilityHandlers = isObservabilityHandlers(deps.observability)
    ? deps.observability
    : createObservabilityHandlers(deps.observability);
  return Bun.serve({
    hostname: HTTP_HOST,
    port,
    async fetch(req, server) {
      // Port 0 = OS-assigned (tests): check the Host header against the port actually bound. The sandbox listener
      // sees the job's own Host header (the public port 47821; pasta keeps it).
      const bad = checkLocalRequest(req, opts.sandbox ? HTTP_PORT : (server.port ?? port));
      if (bad) return Response.json({ error: bad }, { status: 403 });
      const url = new URL(req.url);
      if (opts.sandbox && !sandboxRouteAllowed(req.method, url.pathname))
        return Response.json({ error: "not allowed from the job sandbox" }, { status: 403 });
      if (req.method === "GET" && url.pathname === "/health") {
        const baseHealth = deps.health();
        if (baseHealth !== null && typeof baseHealth === "object" && !Array.isArray(baseHealth)) {
          const record = baseHealth as Record<string, unknown>;
          if (!("observability" in record)) {
            return Response.json({ ...record, observability: obs.getHealthSummary() });
          }
        }
        return Response.json(baseHealth);
      }
      const obsRes = obs.handleRoute(req, url, server);
      if (obsRes !== null) return obsRes;
      if (req.method === "POST" && url.pathname === "/drain" && deps.drain) {
        const r = await readJson(req);
        if (r instanceof Response) return r;
        const b = r.body as { on?: unknown; ttlSec?: unknown } | null;
        if (!b || typeof b !== "object" || typeof b.on !== "boolean") return Response.json({ error: "expected {on: boolean, ttlSec?: number}" }, { status: 400 });
        if (b.ttlSec !== undefined && (typeof b.ttlSec !== "number" || !(b.ttlSec > 0)))
          return Response.json({ error: "ttlSec must be a positive number" }, { status: 400 });
        const ttlMs = typeof b.ttlSec === "number" ? Math.min(b.ttlSec * 1000, MAX_DRAIN_TTL_MS) : undefined;
        return Response.json({ ok: true, ...deps.drain(b.on, ttlMs) });
      }
      if (req.method === "POST" && url.pathname === "/incident" && deps.incident) {
        const r = await readJson(req);
        if (r instanceof Response) return r;
        const i = parseIncident(r.body);
        if ("error" in i) return Response.json({ ok: false, error: i.error }, { status: 400 });
        try {
          const res = await deps.incident(i);
          return Response.json({ ok: true, started: res.started, ...(res.reason ? { reason: res.reason } : {}) });
        } catch (e) {
          return Response.json({ ok: true, started: false, reason: `start failed: ${(e as Error).message}` });
        }
      }
      if (req.method === "GET" && url.pathname === "/messages" && deps.messages) {
        const ref = url.searchParams.get("channel") ?? "";
        if (!ref.trim()) return Response.json({ error: "expected ?channel=<name or id>&limit=<1-50>" }, { status: 400 });
        const lim = Number(url.searchParams.get("limit") ?? 20);
        if (!Number.isInteger(lim) || lim < 1) return Response.json({ error: "limit must be a positive integer" }, { status: 400 });
        const before = url.searchParams.get("before") ?? undefined;
        if (before !== undefined && !/^\d{17,20}$/.test(before)) return Response.json({ error: "before must be a message id" }, { status: 400 });
        const id = resolveAny(ref, deps);
        if (!id) return Response.json({ error: "unknown channel" }, { status: 400 });
        if (await deps.isPrivateChannel?.(id.id)) return Response.json({ error: "private channel" }, { status: 403 });
        try {
          const msgs = await deps.messages(id.id, Math.min(lim, MAX_MESSAGES), before);
          if (!msgs) return Response.json({ error: "unknown channel" }, { status: 400 });
          return Response.json({ ok: true, channel: id.id, messages: msgs });
        } catch (e) {
          return Response.json({ error: `read failed: ${(e as Error).message}` }, { status: 502 });
        }
      }
      if (req.method === "GET" && url.pathname === "/asks" && deps.asks) {
        const ref = url.searchParams.get("channel");
        const id = ref ? resolveAny(ref, deps) : null;
        if (ref && !id) return Response.json({ error: "unknown channel" }, { status: 400 });
        return Response.json({ ok: true, asks: deps.asks(id?.id) });
      }
      if (req.method === "POST" && url.pathname === "/approvals/recommend-deny" && deps.recommendDeny) {
        const rr = await readJson(req);
        if (rr instanceof Response) return rr;
        const b = rr.body as { id?: unknown; reason?: unknown } | null;
        if (!b || typeof b.id !== "string" || !/^[a-z0-9]{6,12}$/.test(b.id)) return Response.json({ error: "expected {id, reason}" }, { status: 400 });
        const res = await deps.recommendDeny(b.id, typeof b.reason === "string" ? b.reason.slice(0, 200) : "not needed");
        return Response.json({ ok: res === "ok", result: res }, { status: res === "ok" ? 200 : res === "closed" ? 409 : 404 });
      }
      if (req.method === "POST" && url.pathname === "/feed/flush" && deps.feedFlush) {
        deps.feedFlush();
        return Response.json({ ok: true });
      }
      if (req.method === "POST" && url.pathname === "/asks/close" && deps.closeAsks) {
        const r = await readJson(req);
        if (r instanceof Response) return r;
        const b = r.body as { setIds?: unknown; reason?: unknown; answeredBy?: unknown } | null;
        if (!b || !Array.isArray(b.setIds) || !b.setIds.every((x) => typeof x === "string" && /^[a-z0-9]{1,24}$/.test(x)))
          return Response.json({ error: "expected {setIds: string[], reason?: string, answeredBy?: string}" }, { status: 400 });
        const res = await deps.closeAsks(b.setIds as string[], typeof b.reason === "string" ? b.reason.slice(0, 80) : "closed", typeof b.answeredBy === "string" ? b.answeredBy : undefined);
        return Response.json({ ok: true, ...res });
      }
      // Card fm-ask-close-and-stale-host (Chief 2026-11-19): the scan pages every ask channel (~60 s), so the POST
      // starts it in the background and answers at once (202). One sweep at a time: a POST while one runs starts
      // nothing (`started: false`, `apply` names the running one). GET returns the running or last sweep and its result.
      if (url.pathname === "/asks/pointers/sweep" && deps.sweepPointers && (req.method === "POST" || req.method === "GET")) {
        if (req.method === "GET") return Response.json({ ok: true, running: !!sweep && !sweep.finishedAt, ...(sweep ?? {}) });
        const r = await readJson(req);
        if (r instanceof Response) return r;
        const b = r.body as { apply?: unknown } | null;
        // A sweep that never settles (a hung Discord fetch) stops blocking new ones after SWEEP_STUCK_MS.
        if (sweep && !sweep.finishedAt && Date.now() - sweep.startedAt < SWEEP_STUCK_MS) return Response.json({ ok: true, started: false, running: true, apply: sweep.apply, startedAt: sweep.startedAt }, { status: 202 });
        const job: SweepJob = { apply: b?.apply === true, startedAt: Date.now() };
        sweep = job;
        void Promise.resolve().then(() => deps.sweepPointers!(job.apply)).then(
          (res) => { job.result = res; },
          (e: unknown) => { job.error = e instanceof Error ? e.message : String(e); },
        ).finally(() => { job.finishedAt = Date.now(); });
        return Response.json({ ok: true, started: true, running: true, apply: job.apply, startedAt: job.startedAt }, { status: 202 });
      }
      if (req.method === "POST" && url.pathname === "/secret-drop" && deps.secretDrop) {
        const r = await readJson(req);
        if (r instanceof Response) return r;
        const b = r.body as { name?: unknown; dest?: unknown; overwrite?: unknown; ttlMin?: unknown; channel?: unknown; fields?: unknown; ownRetry?: unknown } | null;
        if (!b || typeof b.name !== "string" || typeof b.dest !== "string") return Response.json({ error: "expected {name, dest, channel?, overwrite?, ttlMin?, fields?, pane?, card?}" }, { status: 400 });
        if (b.overwrite !== undefined && typeof b.overwrite !== "boolean") return Response.json({ error: "overwrite must be a boolean" }, { status: 400 });
        if (b.ttlMin !== undefined && (typeof b.ttlMin !== "number" || !(b.ttlMin > 0))) return Response.json({ error: "ttlMin must be a positive number" }, { status: 400 });
        const ch = typeof b.channel === "string" ? resolveAny(b.channel, deps) : null; // default: AUTH_DROPS_CHANNEL_ID (the dep)
        if (typeof b.channel === "string" && !ch) return Response.json({ error: "unknown channel" }, { status: 400 });
        const sdWho = askCaller(b);
        if ("error" in sdWho) return Response.json(sdWho, { status: 400 });
        const res = await deps.secretDrop({ name: b.name, dest: b.dest, overwrite: b.overwrite === true, ttlMs: typeof b.ttlMin === "number" ? b.ttlMin * 60_000 : undefined, ...(b.fields !== undefined ? { fields: b.fields } : {}), ...(b.ownRetry === true ? { ownRetry: true } : {}), ...(ch ? { channelId: ch.id } : {}), ...sdWho }).catch((e: Error) => ({ error: `post failed: ${e.message}` }));
        return "error" in res ? Response.json(res, { status: 400 }) : Response.json({ ok: true, ...res });
      }
      if (req.method === "POST" && url.pathname === "/secret-pickup" && deps.secretPickup) {
        const r = await readJson(req);
        if (r instanceof Response) return r;
        const b = r.body as { name?: unknown; value?: unknown; email?: unknown; note?: unknown; ttlMin?: unknown; channel?: unknown } | null;
        if (!b || typeof b.name !== "string" || typeof b.value !== "string") return Response.json({ error: "expected {name, value, email?, note?, channel?, ttlMin?, pane?, card?}" }, { status: 400 });
        if (b.email !== undefined && typeof b.email !== "string") return Response.json({ error: "email must be a string" }, { status: 400 });
        if (b.note !== undefined && typeof b.note !== "string") return Response.json({ error: "note must be a string" }, { status: 400 });
        if (b.ttlMin !== undefined && (typeof b.ttlMin !== "number" || !(b.ttlMin > 0))) return Response.json({ error: "ttlMin must be a positive number" }, { status: 400 });
        const ch = typeof b.channel === "string" ? resolveAny(b.channel, deps) : null;
        if (typeof b.channel === "string" && !ch) return Response.json({ error: "unknown channel" }, { status: 400 });
        const spWho = askCaller(b);
        if ("error" in spWho) return Response.json(spWho, { status: 400 });
        const res = await deps.secretPickup({ name: b.name, value: b.value, ...(typeof b.email === "string" ? { email: b.email } : {}), ...(typeof b.note === "string" ? { note: b.note } : {}), ttlMs: typeof b.ttlMin === "number" ? b.ttlMin * 60_000 : undefined, ...(ch ? { channelId: ch.id } : {}), ...spWho }).catch((e: Error) => ({ error: `post failed: ${e.message}` }));
        return "error" in res ? Response.json(res, { status: 400 }) : Response.json({ ok: true, ...res });
      }
      if (req.method === "POST" && url.pathname === "/hook" && deps.hook) {
        const r = await readJson(req);
        if (r instanceof Response) return r;
        const e = parseHookEvent(r.body);
        if ("error" in e) return Response.json(e, { status: 400 });
        try {
          return Response.json({ ok: true, entry: deps.hook(e) });
        } catch (err) {
          return Response.json({ error: `hook failed: ${(err as Error).message}` }, { status: 500 });
        }
      }
      if (req.method === "POST" && url.pathname === "/mirror/ensure" && deps.mirrorEnsure) {
        const r = await readJson(req);
        if (r instanceof Response) return r;
        const p = parseMirrorEnsure(r.body);
        if ("error" in p) return Response.json({ error: p.error }, { status: 400 });
        try {
          return Response.json(await deps.mirrorEnsure(p.pane));
        } catch (e) {
          return Response.json({ error: `mirror ensure failed: ${(e as Error).message}` }, { status: 502 });
        }
      }
      if (req.method === "POST" && url.pathname === "/stack-job" && deps.stackJob) {
        const r = await readJson(req);
        if (r instanceof Response) return r;
        const p = parseStackJob(r.body);
        if ("error" in p) return Response.json({ error: p.error }, { status: 400 });
        try {
          const res = await deps.stackJob(p);
          return "error" in res ? Response.json(res, { status: 400 }) : Response.json({ ok: true, ...res });
        } catch (e) {
          return Response.json({ error: `post failed: ${(e as Error).message}` }, { status: 502 });
        }
      }
      const sc = url.pathname.match(/^\/secret-(drop|pickup)\/([\w-]{20,64})\/close$/);
      if (req.method === "POST" && sc && deps.secretClose) {
        const r = await readJson(req);
        if (r instanceof Response) return r;
        let res: SecretCloseResult | null;
        try {
          res = deps.secretClose(sc[1] as SecretKind, sc[2]!);
        } catch (e) {
          return Response.json({ error: `not closed: ${(e as Error).message}` }, { status: 503 });
        }
        return res ? Response.json({ ok: true, ...res }) : Response.json({ error: `unknown ${sc[1]}` }, { status: 404 });
      }
      const sd = url.pathname.match(/^\/secret-drop\/([\w-]{20,64})$/);
      if (req.method === "GET" && sd && deps.secretDropStatus) {
        const st = deps.secretDropStatus(sd[1]!);
        return st ? Response.json({ ok: true, ...(st as object) }) : Response.json({ error: "unknown drop" }, { status: 404 });
      }
      const sp = url.pathname.match(/^\/secret-pickup\/([\w-]{20,64})$/);
      if (req.method === "GET" && sp && deps.secretPickupStatus) {
        const st = deps.secretPickupStatus(sp[1]!);
        return st ? Response.json({ ok: true, ...(st as object) }) : Response.json({ error: "unknown pickup" }, { status: 404 });
      }
      if (req.method === "GET" && url.pathname === "/aar/proposals" && deps.aarQueue) {
        const rawStatus = (url.searchParams.get("status") ?? "all").trim();
        if (rawStatus !== "all" && rawStatus !== "pending" && rawStatus !== "approved" && rawStatus !== "rejected") {
          return Response.json({ error: "status must be pending|approved|rejected|all" }, { status: 400 });
        }
        return Response.json({ ok: true, counts: deps.aarQueue.counts(), proposals: deps.aarQueue.list(rawStatus) });
      }
      if (req.method === "POST" && url.pathname === "/aar/sync" && deps.aarQueue) {
        try {
          const res = await deps.aarQueue.sync();
          return Response.json({ ok: true, ...res });
        } catch (e) {
          return Response.json({ error: `aar sync failed: ${(e as Error).message}` }, { status: 500 });
        }
      }
      const aarAct = url.pathname.match(/^\/aar\/proposals\/([a-f0-9]{10})\/(approve|reject)$/);
      if (req.method === "POST" && aarAct && deps.aarQueue) {
        const [, id, action] = aarAct;
        let note = "";
        if (action === "reject" && (req.headers.get("content-type") ?? "").startsWith("application/json")) {
          const r = await readJson(req);
          if (r instanceof Response) return r;
          if (r.body && typeof r.body === "object" && !Array.isArray(r.body) && "note" in r.body && typeof r.body.note === "string") {
            note = r.body.note;
          }
        }
        try {
          const res = action === "approve" ? await deps.aarQueue.approve(id!, "http") : await deps.aarQueue.reject(id!, "http", note);
          return res.ok
            ? Response.json({ ok: true, proposal: res.proposal, ...(res.alreadyDecided ? { alreadyDecided: true } : {}) })
            : Response.json({ ok: false, error: res.error }, { status: res.status });
        } catch (e) {
          return Response.json({ ok: false, error: `aar ${action} failed: ${(e as Error).message}` }, { status: 500 });
        }
      }
      if (req.method !== "POST" || url.pathname !== "/post") return Response.json({ error: "not found" }, { status: 404 });
      const parsed = await readJson(req);
      if (parsed instanceof Response) return parsed;
      const body = parsed.body;
      // Card autogrind-auto-decider: {channel, decided} (no text) logs a session's own decision.
      const isDecided = !!body && typeof body === "object" && "decided" in body;
      if (!body || typeof body !== "object" || !("channel" in body) || (!("text" in body) && !isDecided))
        return Response.json({ error: "expected {channel, text}" }, { status: 400 });
      const channel = (body as { channel?: unknown }).channel;
      const text = isDecided && !("text" in body) ? "-" : (body as { text?: unknown }).text;
      if (typeof channel !== "string" || typeof text !== "string" || !text.trim())
        return Response.json({ error: "channel and text must be non-empty strings" }, { status: 400 });
      const holdOnly = "holdOnly" in body ? body.holdOnly : undefined;
      if (holdOnly !== undefined && typeof holdOnly !== "boolean")
        return Response.json({ error: "holdOnly must be a boolean" }, { status: 400 });
      if (holdOnly === true) {
        // Card bwrap-ro-omp-notify-state: read-only sandbox fallback from notify.mjs during an active alert pause.
        // Runs before conversational ask/decided gates so input alerts (✍️ + numbered lines) or ```ask text never
        // get rejected (400) or bypass the pause, and never publishes live via deps.post().
        const hUrgent = "urgent" in body ? body.urgent : undefined;
        const hCopy = "copy" in body ? body.copy : undefined;
        const hToJob = "toJob" in body ? body.toJob : undefined;
        const hFiles = "files" in body ? body.files : undefined;
        const hReplyTo = "replyTo" in body ? body.replyTo : undefined;
        if (hUrgent !== undefined && typeof hUrgent !== "boolean")
          return Response.json({ error: "urgent must be a boolean" }, { status: 400 });
        if (hCopy !== undefined && typeof hCopy !== "boolean")
          return Response.json({ error: "copy must be a boolean" }, { status: 400 });
        if (hToJob !== undefined && typeof hToJob !== "boolean")
          return Response.json({ error: "toJob must be a boolean" }, { status: 400 });
        if (isDecided || hUrgent === true || hFiles !== undefined || hReplyTo !== undefined || hCopy === true || hToJob === true)
          return Response.json({ error: "holdOnly accepts plain text without urgent, files, replyTo, copy, toJob, or decided" }, { status: 400 });
        const hChannelId = resolveChannel(channel);
        const hExtra = hChannelId ? null : (deps.resolveExtra?.(channel.trim().replace(/^#/, "")) ?? null);
        const hRaw = hChannelId || hExtra ? null : resolveAny(channel, deps);
        if (!hChannelId && !hExtra && !hRaw) return Response.json({ error: "unknown channel" }, { status: 400 });
        const hAsked = hChannelId ?? hExtra?.id ?? hRaw!.id;
        const hName = hChannelId ? (CHANNELS[hChannelId] ?? ALERT_CHANNELS[hChannelId])!.name : (hExtra?.name ?? hAsked);
        let held: { until: number } | null;
        try {
          held = deps.holdAlert?.(hAsked, text) ?? null;
        } catch (e) {
          return Response.json({ error: `hold failed: ${(e as Error).message}` }, { status: 500 });
        }
        return Response.json({ ok: true, channel: hName, held: Boolean(held), ...(held ? { until: held.until } : {}) });
      }
      const stackErr = checkStackField(body);
      if (stackErr) return Response.json({ error: stackErr }, { status: 400 });
      const stack = "stack" in body && typeof body.stack === "string" && body.stack ? stackKey(body.stack) : undefined;
      const askErr = askBlockError(text);
      if (askErr) return Response.json({ error: askErr }, { status: 400 });
      const checked = checkPostFiles((body as { files?: unknown }).files);
      if ("error" in checked) return Response.json({ error: checked.error }, { status: 400 });
      const channelId = resolveChannel(channel);
      const extra = channelId ? null : (deps.resolveExtra?.(channel.trim().replace(/^#/, "")) ?? null);
      // Same rule as /messages: a raw snowflake (a job channel that is not mirrored); the dep checks it is in the guild.
      const raw = channelId || extra ? null : resolveAny(channel, deps);
      if (!channelId && !extra && !raw) return Response.json({ error: "unknown channel" }, { status: 400 });
      const asked = channelId ?? extra?.id ?? raw!.id;
      const who = askCaller(body);
      if ("error" in who) return Response.json({ error: who.error }, { status: 400 });
      if (isDecided) {
        // One thing per post (review): a decision carries no text, ask block or files that would be dropped.
        if ("text" in body || (body as { files?: unknown }).files !== undefined)
          return Response.json({ error: "decided goes alone: post {channel, pane|card, decided} without text or files" }, { status: 400 });
        const d = parseDecided((body as { decided?: unknown }).decided);
        if ("error" in d) return Response.json({ error: d.error }, { status: 400 });
        const topGate = parseGateField("gate" in body ? body.gate : undefined);
        if (topGate.gate && !d.gate) d.gate = topGate.gate;
        // A session may not decide a hard gate itself: that stays an owner menu.
        const g = gateOfDecision(d);
        if (g) return Response.json({ error: "hard-gate", gate: g.gate, hit: g.hit, fix: `This is an owner decision (${GATE_LABEL[g.gate]}): post an ask block with "gate": "${g.gate}" instead.` }, { status: 400 });
        if (!deps.postDecision) return Response.json({ error: "decisions are not supported here" }, { status: 501 });
        const to = who.pane || who.card ? (deps.askReroute?.({ targetId: asked, ...who }) ?? asked) : asked;
        try {
          const r = await deps.postDecision(to, d, who.card);
          if ("error" in r) return Response.json(r, { status: 400 });
          return Response.json({ ok: true, ...r });
        } catch (e) {
          return Response.json({ error: `post failed: ${(e as Error).message}` }, { status: 502 });
        }
      }
      // Card ux-ask-or-bounce: a job's post (pane or card named) that asks the owner without an ask block gets a
      // menu built from its choices or a yes/no question; an open question gets a basic menu and the job gets `askBounce`.
      // Card needsyou-catch-all-questions: posts without pane/card into Chief, stack threads and job channels too.
      // `status: true`: a script's status line, never a question to the owner.
      // Card ux-live-proof-reply: `toJob: true` moves a plain notice too (restart skipped etc.) to the job's channel;
      // the channel the caller named gets one link line (jobNoticeLine).
      const toJob = (body as { toJob?: unknown }).toJob;
      if (toJob !== undefined && typeof toJob !== "boolean") return Response.json({ error: "toJob must be a boolean" }, { status: 400 });
      // A toJob notice is a status line, never an owner question (no menu, no askBounce).
      const status = "status" in body ? body.status : undefined;
      if (status !== undefined && typeof status !== "boolean") return Response.json({ error: "status must be a boolean" }, { status: 400 });
      const taskEcho = "taskEcho" in body && body.taskEcho === true;
      const asksOwner = (who.pane || who.card || deps.isJobTalk?.(asked)) && !("copy" in body && body.copy === true) && toJob !== true && !status && !taskEcho;
      const { gate, text: out } = asksOwner ? withOwnerMenu(text) : { gate: null, text };
      // Card decided-line-reverse-button: refuse owner-facing text that names a click/reply with no control. Runs on
      // `out` (a gate-added menu is a real control); reply/tap lines count only on job posts (pane or card).
      // `taskEcho: true`: the job's own task text echoed by mc-jobwatch (written to the job, not the owner).
      const skipLinkCheck = "skipLinkCheck" in body ? body.skipLinkCheck : undefined;
      if (skipLinkCheck !== undefined && typeof skipLinkCheck !== "boolean")
        return Response.json({ error: "skipLinkCheck must be a boolean" }, { status: 400 });
      if (!("copy" in body && body.copy === true) && toJob !== true && !taskEcho) {
        const fi = falseInteraction(out);
        if (fi && (fi.kind === "decided-text" || who.pane || who.card)) return Response.json({ error: "false-interaction", kind: fi.kind, hit: fi.hit, fix: fi.fix }, { status: 400 });
        if (skipLinkCheck !== true) {
          const lv = validateOutboundLinks(out, { reportsRoot: deps.reportsRoot });
          if (!lv.ok) {
            return Response.json(
              {
                error: "broken-link",
                broken: lv.broken,
                fix: "Fix or remove broken /reports/ or truncated Discord URLs before posting.",
              },
              { status: 400 },
            );
          }
        }
      }
      const isAsk = /```ask\b/.test(out);
      const to = (who.pane || who.card) && (isAsk || toJob) ? (deps.askReroute?.({ targetId: asked, ...who }) ?? null) : null;
      const moved = !!to && to !== asked;
      // Card firstmate-channel-declutter: reminders and rate-limit notices for Chief go to their own channels.
      const id = moved ? to! : routeChief(asked, out);
      const copy = (body as { copy?: unknown }).copy;
      if (copy !== undefined && typeof copy !== "boolean") return Response.json({ error: "copy must be a boolean" }, { status: 400 });
      if (copy && checked.files.length) return Response.json({ error: "copy messages cannot carry files" }, { status: 400 });
      // A moved menu cannot reply to a Chief message (other channel): the reply target is dropped.
      // A post rerouted to a side channel (declutter) cannot reply into Chief either.
      const routed = !moved && id !== asked;
      const replyTo = moved || routed ? undefined : parseReplyTo((body as { replyTo?: unknown }).replyTo, id);
      if (replyTo && "error" in replyTo) return Response.json({ error: replyTo.error }, { status: 400 });
      if (copy && replyTo) return Response.json({ error: "copy messages cannot reply" }, { status: 400 });
      // Card egm-visuals-gate: refuse a job post that names an EGM document without a picture (copy messages cannot
      // carry files; toJob notices are bot-to-job status lines).
      if ((who.pane || who.card) && !copy && toJob !== true && deps.pictureCheck) {
        const pic = deps.pictureCheck({ text: out, files: checked.files.map((f) => f.path), pane: who.pane, card: who.card });
        if (pic && !pic.picture) return Response.json({ error: "egm-picture-missing", doc: pic.doc, fix: postFix(pic.doc) }, { status: 400 });
      }
      const urgent = (body as { urgent?: unknown }).urgent;
      if (urgent !== undefined && typeof urgent !== "boolean") return Response.json({ error: "urgent must be a boolean" }, { status: 400 });
      const chName = moved || routed ? (deps.resolveExtra?.(id)?.name ?? id) : channelId ? (CHANNELS[channelId] ?? ALERT_CHANNELS[channelId])!.name : (extra?.name ?? id);
      // Only plain text is held: a post with files, a reply target, a copy message or an ask menu is sent as before
      // (the digest keeps text only, and the caller would not know that the rest was dropped).
      const plain = !checked.files.length && !replyTo && !copy && !/```ask\b/.test(out);
      const held = urgent || toJob || !plain ? null : (deps.holdAlert?.(id, out) ?? null);
      if (held) return Response.json({ ok: true, channel: chName, held: true, until: held.until, ...gateFields(gate, who) });
      let res: PostResult | void;
      let landed = id;
      try {
        // Card needsyou-no-dead-links: an ask menu remembers its card, so Needs you can check that card's state.
        const card = who.card && /```ask\b/.test(out) ? { card: who.card } : {};
        res = await deps.post(id, out, checked.files, copy ? { copy: true } : replyTo ? { replyTo: replyTo.id, ...card } : who.card ? card : undefined);
      } catch (e) {
        const notSendable = (e as Error).message === "channel not sendable";
        // A job channel that is gone (mirror entry not archived yet): the menu goes to the target the caller named.
        if (moved && notSendable) {
          try {
            res = await deps.post(asked, out, checked.files, copy ? { copy: true } : who.card && /```ask\b/.test(out) ? { card: who.card } : undefined);
            landed = asked;
          } catch (e2) {
            return Response.json({ error: `post failed: ${(e2 as Error).message}` }, { status: 502 });
          }
        } else if (notSendable) return Response.json({ error: "unknown channel" }, { status: 400 });
        else return Response.json({ error: `post failed: ${(e as Error).message}` }, { status: 502 });
      }
      // Sandboxed jobs post through the restricted listener: they never become the auth-drops target (review F2).
      if (res && !opts.sandbox) deps.notePoster?.(landed, res.messages.map((m) => m.id), who);
      const { textIds, ...sent } = res ?? {};
      // Card fm-reply-to-report-stack-route: `text`, not `out`: a question the bot found itself does not
      // make it an ask post, but then only its title can name the stack.
      const tagged = res
        ? deps.noteReport?.(landed, textIds ?? res.messages.map((m) => m.id), { text, ...(stack ? { stack } : {}), ...who, ask: /```ask\b/.test(text), answer: !!replyTo, question: gate !== null && gate.kind !== "none" })
        : undefined;
      const hint = askMultiHint(out);
      // Not awaited: the caller (curl --max-time) must not time out on the second post and send the notice again.
      if (toJob && !isAsk && moved && landed === id && res) void Promise.resolve(deps.post(asked, jobNoticeLine(id, out, res.url)))
          .then((n) => void (n && deps.noteReport?.(asked, n.messages.map((m) => m.id), { text: "", ...(stack ? { stack } : {}), ...who })))
          .catch(() => undefined);
      const outName = landed === id ? chName : channelId ? (CHANNELS[channelId] ?? ALERT_CHANNELS[channelId])!.name : (extra?.name ?? asked);
      return Response.json({ ok: true, channel: outName, ...(moved && landed === id ? { rerouted: id } : {}), ...sent, ...(tagged ? { stack: tagged } : {}), ...(hint ? { hint } : {}), ...gateFields(gate, who) });
    },
  });
}

/** Optional `stack` of /post (card fm-reply-to-report-stack-route): the stack that owns the report. null and "" mean no stack; an unknown name is logged and ignored: a report is never lost for it. */
export function checkStackField(body: object): string | null {
  const v = "stack" in body ? body.stack : undefined;
  return v === undefined || v === null || v === "" || (typeof v === "string" && /^[a-z0-9][a-z0-9-]{1,29}$/.test(v)) ? null : "stack must be a stack name";
}

/** Card ux-ask-or-bounce: what /post tells the job about its prose question (menu added, or post it again as a menu). */
export function gateFields(gate: GateResult | null, who: { pane?: string; card?: string }): { askMenuAdded?: string; askBounce?: string } {
  if (gate?.kind === "menu") return { askMenuAdded: `Your post asked the owner without an ask block; the bot added a menu: "${gate.question.slice(0, 200)}". Next time end the post with one \`\`\`ask block.` };
  if (gate?.kind === "bounce") return { askBounce: bounceNotice(gate.question, who) };
  return {};
}

export type MirrorEnsureResult = {
  ok: boolean;
  channelId: string | null;
  threadOnly: boolean;
  synced: boolean;
  pausedUntil: number;
};

/** Validate a /mirror/ensure body (pure): {pane}. */
export function parseMirrorEnsure(b: unknown): { pane: string } | { error: string } {
  if (!b || typeof b !== "object") return { error: "expected {pane}" };
  const pane = (b as Record<string, unknown>).pane;
  if (typeof pane !== "string" || !/^w[A-Za-z0-9]+:p[A-Za-z0-9]+$/.test(pane)) {
    return { error: "pane must be a Herdr pane id (wX:pY)" };
  }
  return { pane };
}

export type StackJobPost = { stack: string; text: string; pane?: string; machine: "rig" | "mac"; alert: string };

/** Validate a /stack-job body (pure): {stack, text, pane?, machine?, alert?}. */
export function parseStackJob(b: unknown): StackJobPost | { error: string } {
  if (!b || typeof b !== "object") return { error: "expected {stack, text, pane?, machine?, alert?}" };
  const o = b as Record<string, unknown>; // parsed JSON; each field is checked below
  const { stack, text, pane, machine, alert } = o;
  if (typeof stack !== "string" || !/^[a-z0-9][a-z0-9-]{1,29}$/.test(stack)) return { error: "stack must be a stack name" };
  if (typeof text !== "string" || !text.trim()) return { error: "text must be a non-empty string" };
  if (pane !== undefined && (typeof pane !== "string" || !/^w[A-Za-z0-9]+:p[A-Za-z0-9]+$/.test(pane))) return { error: "pane must be a Herdr pane id (wX:pY)" };
  if (machine !== undefined && machine !== "rig" && machine !== "mac") return { error: "machine must be rig or mac" };
  if (alert !== undefined && typeof alert !== "string") return { error: "alert must be a string" };
  return { stack, text: text.slice(0, 1900), ...(pane ? { pane } : {}), machine: machine ?? "rig", alert: (alert ?? "").slice(0, 600) };
}

/**
 * Optional `pane` (Herdr pane id), `card` (tracker id) and `machine` ("rig" default, "mac") of /post: who asks
 * (card fm-asks-in-job-channels). Pane ids repeat per machine, so a Mac caller says `"machine": "mac"`.
 */
export function askCaller(body: object): { pane?: string; card?: string; machine?: "rig" | "mac" } | { error: string } {
  const { pane, card, machine } = body as { pane?: unknown; card?: unknown; machine?: unknown };
  if (pane !== undefined && pane !== "" && (typeof pane !== "string" || !/^w[A-Za-z0-9]+:p[A-Za-z0-9]+$/.test(pane))) return { error: "pane must be a Herdr pane id (wX:pY)" };
  if (card !== undefined && card !== "" && (typeof card !== "string" || !/^[\w.-]{1,80}$/.test(card))) return { error: "card must be a tracker card id" };
  if (machine !== undefined && machine !== "rig" && machine !== "mac") return { error: "machine must be rig or mac" };
  return {
    ...(typeof pane === "string" && pane ? { pane } : {}),
    ...(typeof card === "string" && card ? { card } : {}),
    ...(machine === "rig" || machine === "mac" ? { machine } : {}),
  };
}

/**
 * `replyTo` of /post (owner 2026-10-23): a message id or a Discord message link in the same channel, so the post
 * and its menus show which request they answer. Undefined when absent.
 */
export function parseReplyTo(v: unknown, channelId: string): { id: string } | { error: string } | undefined {
  if (v === undefined || v === null || v === "") return undefined;
  if (typeof v !== "string") return { error: "replyTo must be a message id or a Discord message link" };
  const s = v.trim();
  if (/^\d{17,20}$/.test(s)) return { id: s };
  const m = s.match(/^https:\/\/(?:ptb\.|canary\.)?discord(?:app)?\.com\/channels\/\d+\/(\d{17,20})\/(\d{17,20})$/);
  if (!m) return { error: "replyTo must be a message id or a Discord message link" };
  if (m[1] !== channelId) return { error: "replyTo must be a message in the same channel" };
  return { id: m[2]! };
}

/** A configured, alert or mirrored channel by name/id, or a raw snowflake (a thread; the dep checks its parent). */
function resolveAny(ref: string, deps: HttpDeps): { id: string } | null {
  const r = ref.trim().replace(/^#/, "");
  // Card chief-rename-phases-1-2: scripts post to the main channel by name ("rig-github-firstmate", "chief").
  const id = resolveChannel(r) ?? (isMainChannelName(r) && CHIEF_CHANNEL_ID ? CHIEF_CHANNEL_ID : null) ?? deps.resolveExtra?.(r)?.id ?? (/^\d{17,20}$/.test(r) ? r : null);
  return id ? { id } : null;
}

/**
 * Owner 2026-10-23: a /post whose ask block cannot become a menu is refused with the reason, so the
 * sender learns about it (a side session once reported "ask posted" for raw JSON with no menu).
 */
/** A plain-text question to the owner: a "Choose"/"Pick"/✍️ line followed by 2+ numbered options, without an ask block. */
export function looksLikeTextMenu(text: string): boolean {
  if (/```ask\b/.test(text)) return false;
  const lines = text.split("\n");
  const i = lines.findIndex((l) => /(✍️|\bchoose\b|\bpick\b|which (?:one|option)|reply with (?:a )?number)/i.test(l));
  if (i < 0) return false;
  const opts = lines.slice(i + 1).filter((l) => /^\s*(?:\d+[.)]|[1-9]\uFE0F?\u20E3)\s+\S/.test(l));
  return opts.length >= 2;
}
/**
 * Owner 2026-11-03 (card bot-ask-multi-other): a single-select question worded so several options can apply together
 * ("which of these", "which phases/features", "all that apply") gets a hint to set "multi": true. Not a refusal.
 */
export function askMultiHint(text: string): string | null {
  if (!/```ask\b/.test(text)) return null;
  const a = extractAsk(text);
  const ids = (a.questions ?? []).filter((q) => !q.multi && /\b(which of (these|the) (?!two\b|\d)|which (\w+ )?(phases|features|items|steps|ones|options|parts|names|channels|cards|tasks|fixes|changes)\b|all that apply|select all)/i.test(q.question) && !/\b(first|prefer|best|one)\b/i.test(q.question)).map((q) => q.id);
  return ids.length ? `question(s) ${ids.join(", ")} look like several options can apply together; set "multi": true so the owner can tick several and add an Other note` : null;
}
export function askBlockError(text: string): string | null {
  if (looksLikeTextMenu(text))
    return "owner questions need buttons: post them as a fenced ```ask JSON block (options = plain strings or {label, description}, last option \"✏️ Other (type or dictate a reply)\"), not as a numbered list";
  if (!/```ask\b/.test(text)) return null;
  const a = extractAsk(text);
  if (a.error) return `ask block rejected: ${a.error.includes(OPTION_FORMAT_HINT) ? a.error : `${a.error}. ${OPTION_FORMAT_HINT}`}`;
  if (!a.questions) return "ask block not recognised: the ```ask fence and the closing ``` must each start a line.";
  if (/```ask\b/.test(a.text)) return "only one ask block per message";
  return null;
}
