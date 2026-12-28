/**
 * Owner 2026-10-15: talk to Chief from the iPhone home screen (iOS Shortcut: Siri, widget, Action Button)
 * without opening Discord. A separate Unix-socket server that only `tailscale serve` exposes, tailnet-only, at
 * https://<rig>.ts.net/chief. Every prompt needs the secret key (Bearer); it then runs exactly like an owner
 * message in #rig-github-chief (a visible "📱 from Shortcut" note is posted first, the answer arrives in Discord).
 *
 * This is a second way to send prompts with owner authority, so it is narrow on purpose:
 * one route, one channel, key compared in constant time, size and rate limits, lockout after bad keys,
 * and a one-time setup page that shows the key once.
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  defaultUnixListen,
  listenTailscaleServer,
  localHostIps,
  LOGIN_FILE,
  readAllowedLogin,
  sameOriginRefusal,
  type ServeListen,
  stripMountPrefix,
  tailscaleCallerRefusal,
} from "../ops/tailscale-serve.ts";
export { LOGIN_FILE };
export const SHORTCUT_PATH = "/chief";
/** The old mount of the same socket. Same checks. It stays: iPhone Shortcuts and saved trace pages post to it. */
export const SHORTCUT_ALIAS_PATH = "/firstmate"; // old-name-ok: address in use outside this repo
export function defaultShortcutListen(env: NodeJS.ProcessEnv = process.env, uid?: number): { unix: string } {
  return defaultUnixListen("OMP_BOT_SHORTCUT_SOCKET", "shortcut.sock", env, uid);
}
export const KEY_FILE = join(homedir(), ".config", "omp-discord", "shortcut-key");
/** One-time setup nonce; deleted after the setup page is shown once (or after 12 h). */
export const SETUP_FILE = join(homedir(), ".config", "omp-discord", "shortcut-setup");
const MAX_TEXT = 4000;
/** Owner 2026-10-15: voice notes from the Shortcut (Record Audio, .m4a), transcribed locally like Discord voice messages. */
const MAX_AUDIO = 25 * 1024 * 1024;
export const isAudioType = (ct: string) => /^(audio\/|video\/mp4|application\/octet-stream)/.test(ct);
const SETUP_TTL_MS = 12 * 60 * 60_000;

export function readKey(file = KEY_FILE): string | null {
  try {
    const k = readFileSync(file, "utf8").trim();
    return k.length >= 32 ? k : null;
  } catch {
    return null;
  }
}

/** Create the key (and a fresh setup nonce). Returns the setup nonce, never the key. */
export function rotateKey(file = KEY_FILE, setupFile = SETUP_FILE): string {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, randomBytes(32).toString("base64url"), { mode: 0o600 });
  chmodSync(file, 0o600);
  const nonce = randomBytes(18).toString("base64url");
  writeFileSync(setupFile, JSON.stringify({ nonce, at: Date.now() }), { mode: 0o600 });
  return nonce;
}

export function keyMatches(given: string, key: string): boolean {
  const a = Buffer.from(given);
  const b = Buffer.from(key);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Text from the Shortcut: JSON {"text": …} or a plain-text body. */
export function promptText(contentType: string, raw: string): string {
  let t = raw;
  if (contentType.startsWith("application/json")) {
    try {
      const j = JSON.parse(raw) as { text?: unknown };
      t = typeof j.text === "string" ? j.text : "";
    } catch {
      t = "";
    }
  }
  return t.replace(/\r\n/g, "\n").trim().slice(0, MAX_TEXT);
}

/** Sliding-window limiter plus lockout after repeated bad keys. Pure state, injectable clock. */
export class Guard {
  private hits: number[] = [];
  private bad: number[] = [];
  private lockedUntil = 0;
  constructor(private perMin = 12, private badMax = 5, private lockMs = 15 * 60_000) {}
  locked(now = Date.now()): boolean {
    return now < this.lockedUntil;
  }
  badKey(now = Date.now()): void {
    this.bad = [...this.bad.filter((t) => now - t < 10 * 60_000), now];
    if (this.bad.length >= this.badMax) {
      this.lockedUntil = now + this.lockMs;
      this.bad = [];
    }
  }
  allow(now = Date.now()): boolean {
    this.hits = this.hits.filter((t) => now - t < 60_000);
    if (this.hits.length >= this.perMin) return false;
    this.hits.push(now);
    return true;
  }
}

export interface ShortcutDeps {
  /** Post the visible note and start the run; resolves once queued. */
  submit: (text: string, via: string, voice?: boolean) => Promise<{ position: number }>;
  /** Transcribe a local audio file (caller deletes it). Returns "" when nothing was heard. */
  transcribe?: (file: string) => Promise<string>;
  log: (s: string) => void;
  /** Card trace-page-start-button: start one card on the owner's say-so (scripts/mc-autogrind --start-now). */
  cardStart?: (card: string, approve?: string[], options?: { arm?: boolean; disarm?: boolean }) => Promise<CardStartResult>;
  /** Card fm-card-destroy: destroy one card on the owner's say-so (mc destroy <id> --yes). */
  cardDestroy?: (card: string, reason?: string) => Promise<CardDestroyResult>;
  /** Card dash-ask-discord-and-force-start-ux: post (or return existing) Discord ask menu for one card. */
  cardAsk?: (card: string) => Promise<CardAskResult>;
}

export type CardStartResult = { result: "started" | "queued" | "running" | "refused" | "failed"; why: string; card: string; job?: string | null; channel?: string | null; holds?: string[] };
export const CARD_START_PATH = "/chief/card-start";
export type CardDestroyResult = { ok: boolean; card: string; title?: string; cleaned?: Record<string, unknown>; message: string };
export const CARD_DESTROY_PATH = "/chief/card-destroy";
export type CardAskResult = {
  ok: boolean;
  result: "posted" | "existing" | "refused" | "failed";
  card: string;
  url?: string;
  channel?: string | null;
  wall?: string | null;
  running?: boolean;
  why: string;
};
export const CARD_ASK_PATH = "/chief/card-ask";
export const CARD_ASK_MAX_BYTES = 4096;
export const CARD_ID_RE = /^[a-z0-9][a-z0-9._-]{0,99}$/i;
/** Card trace-start-owner-gate: owner-approvable hard holds ("▶️ Start anyway (I approve)"); mc-autogrind decides the rest. */
export const CARD_APPROVE_KEYS = ["secrets", "destructive", "paid-cost"] as const;

/**
 * Card trace-page-start-button: the ▶️ Start button on the trace pages (same tailnet host, /reports/...). The caller is
 * already the owner's tailnet login (checked before this). CSRF: a foreign page cannot send the custom header without
 * a CORS preflight (which this server never answers), and Origin, when sent, must be this host. -> error text or null.
 */
/** The action header; pages saved before the rename send the old name. */
function actionHeader(req: Request): string | null {
  return req.headers.get("x-mc-action") ?? req.headers.get("x-fm-action"); // old-name-ok: saved trace pages, open tabs
}

export function cardStartRefusal(req: Request): string | null {
  if (actionHeader(req) !== "card-start") return "Missing action header.";
  if (!(req.headers.get("content-type") ?? "").toLowerCase().startsWith("application/json")) return "JSON only.";
  return sameOriginRefusal(req) ? "Wrong origin." : null;
}

export function cardDestroyRefusal(req: Request): string | null {
  if (actionHeader(req) !== "card-destroy") return "Missing action header.";
  if (!(req.headers.get("content-type") ?? "").toLowerCase().startsWith("application/json")) return "JSON only.";
  return sameOriginRefusal(req) ? "Wrong origin." : null;
}

export function cardAskRefusal(req: Request): string | null {
  if (actionHeader(req) !== "card-ask") return "Missing action header.";
  if (!(req.headers.get("content-type") ?? "").toLowerCase().startsWith("application/json")) return "JSON only.";
  const hasOrigin = Boolean(req.headers.get("origin")?.trim());
  const secFetchSite = (req.headers.get("sec-fetch-site") ?? "").trim().toLowerCase();
  if (!hasOrigin && secFetchSite !== "same-origin") return "Missing origin.";
  return sameOriginRefusal(req) ? "Wrong origin." : null;
}

const escHtml = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

const SETUP_PAGE = (key: string, base: string) => `<!doctype html><meta name=viewport content="width=device-width,initial-scale=1">
<title>Chief Shortcut setup</title>
<style>body{font:17px -apple-system,system-ui;margin:20px;max-width:640px;background:#111;color:#eee}code,textarea{font:14px ui-monospace,monospace}
textarea{width:100%;height:5em;background:#222;color:#eee;border:1px solid #555;border-radius:8px;padding:8px}button{font-size:17px;padding:10px 16px;border-radius:8px;margin:8px 0}
li{margin:6px 0}.w{color:#fc6}</style>
<h2>📱 Chief Shortcut</h2>
<p class=w>⚠️ This page works once. Copy the key now. Anyone with it can command the rig from your tailnet.</p>
<p><b>Key</b></p><textarea id=k readonly>${key}</textarea>
<button onclick="k.select();document.execCommand('copy');this.textContent='Copied ✓'">Copy key</button>
<h3>Build the Shortcut (Shortcuts app → +)</h3>
<ol>
<li><b>Dictate Text</b> (or <b>Ask for Input</b> → Text). Optional: Stop Listening <i>After Pause</i>.</li>
<li><b>Get Contents of URL</b>: URL <code>${base}${SHORTCUT_PATH}</code><br>Method <b>POST</b>, Request Body <b>JSON</b>: key <code>text</code> = the dictated text<br>
Headers: <code>Authorization</code> = <code>Bearer </code> + the key (one space after Bearer).</li>
<li><b>Get Dictionary Value</b> <code>message</code> from Contents of URL, then <b>Show Notification</b> with it.</li>
<li>Name it <b>Chief</b>. Then: Add to Home Screen, add a Shortcuts widget, set the Action Button, or say "Hey Siri, Chief".</li>
</ol>
<h3>🎙️ Voice instead of dictation (better transcription)</h3>
<p>Replace step 1 with <b>Record Audio</b> (Audio Quality Normal, Start Recording <i>Immediately</i>, Finish Recording <i>On Tap</i>).
In step 2 set Request Body to <b>File</b> and pick the <i>Recorded Audio</i>. The rig transcribes it like a Discord voice message.</p>
<p>Tailscale must be on (the URL is tailnet-only). The answer arrives in Discord #chief.</p>`;

export function startShortcutServer(
  deps: ShortcutDeps,
  listen: ServeListen = defaultShortcutListen(),
  keyFile = KEY_FILE,
  setupFile = SETUP_FILE,
  loginFile = LOGIN_FILE,
  getLocalIps: () => Iterable<string> = localHostIps,
) {
  const guard = new Guard();
  const askGuard = new Guard();
  return listenTailscaleServer(listen, {
    maxRequestBodySize: MAX_AUDIO + 1024,
    async fetch(req) {
      // Layer 2 guard runs FIRST (before guard lockout/rate-limit, routing, or body reads) and fails closed on
      // missing login config, wrong login, missing/non-tailnet X-Forwarded-For, or self-node hairpin.
      const allowed = readAllowedLogin(loginFile);
      const refused = tailscaleCallerRefusal(req, allowed, getLocalIps);
      if (refused) {
        deps.log(`shortcut: rejected "${refused.reason}"`);
        return Response.json({ ok: false, message: refused.message }, { status: 403 });
      }
      const who = allowed;
      if (guard.locked()) return (deps.log(`shortcut: rejected "Locked for 15 min after bad keys." from ${who}`), Response.json({ ok: false, message: "Locked for 15 min after bad keys." }, { status: 429 }));
      const url = new URL(req.url);
      const sub = stripMountPrefix(url.pathname, /^\/firstmate(?:\/|$)/.test(url.pathname) ? SHORTCUT_ALIAS_PATH : SHORTCUT_PATH); // old-name-ok: old mount
      const setup = sub.match(/^\/setup\/([\w-]{16,64})$/);
      if (req.method === "GET" && setup) {
        let s: { nonce?: string; at?: number } = {};
        try {
          s = JSON.parse(readFileSync(setupFile, "utf8"));
        } catch {}
        const key = readKey(keyFile);
        if (!key || !s.nonce || !keyMatches(setup[1]!, s.nonce) || Date.now() - (s.at ?? 0) > SETUP_TTL_MS) {
          guard.badKey();
          return new Response("This setup link has expired or was already used.", { status: 404 });
        }
        writeFileSync(setupFile, "{}", { mode: 0o600 }); // one view only
        deps.log(`shortcut: setup page shown to ${who}`);
        const rawHost = req.headers.get("x-forwarded-host")?.trim() || req.headers.get("host")?.trim() || "the-rig";
        const base = `https://${escHtml(rawHost)}`;
        return new Response(SETUP_PAGE(key, base), { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-frame-options": "DENY", "referrer-policy": "no-referrer" } });
      }

      if (req.method === "POST" && sub === "/card-start" && deps.cardStart) {
        const bad = cardStartRefusal(req);
        if (bad) return (deps.log(`card-start: rejected "${bad}" from ${who}`), Response.json({ ok: false, message: bad }, { status: 403 }));
        if (!guard.allow()) return Response.json({ ok: false, message: "Too many presses; wait a minute." }, { status: 429 });
        let card = "";
        let approve: unknown;
        let arm = false;
        let disarm = false;
        try {
          const body = (await req.json()) as { card?: unknown; approve?: unknown; arm?: unknown; disarm?: unknown };
          card = String(body.card ?? "");
          approve = body.approve;
          arm = Boolean(body.arm);
          disarm = Boolean(body.disarm);
        } catch {}
        if (!CARD_ID_RE.test(card)) return Response.json({ ok: false, message: "Bad card id." }, { status: 400 });
        const ok = (x: unknown): x is string[] => Array.isArray(x) && x.length <= 3 && x.every((k) => (CARD_APPROVE_KEYS as readonly unknown[]).includes(k));
        if (approve !== undefined && !ok(approve)) return Response.json({ ok: false, message: "Bad approval." }, { status: 400 });
        const approved = approve as string[] | undefined;
        try {
          const opts = arm || disarm ? { arm, disarm } : undefined;
          const r = await deps.cardStart(card, approved, opts);
          deps.log(`card-start: ${card} by ${who}${approved?.length ? ` (approved ${approved.join(",")})` : ""}${arm ? " (arm)" : ""}${disarm ? " (disarm)" : ""}: ${r.result} (${r.why.slice(0, 160)})`);
          return Response.json({ ok: r.result === "started" || r.result === "queued", ...r }, { headers: { "cache-control": "no-store" } });
        } catch (e) {
          deps.log(`card-start: ${card} failed: ${(e as Error).message}`);
          return Response.json({ ok: false, result: "failed", card, why: `start did not finish: ${(e as Error).message.slice(0, 200)}` }, { status: 500 });
        }
      }
      if (req.method === "POST" && sub === "/card-destroy" && deps.cardDestroy) {
        const bad = cardDestroyRefusal(req);
        if (bad) return (deps.log(`card-destroy: rejected "${bad}" from ${who}`), Response.json({ ok: false, message: bad }, { status: 403 }));
        if (!guard.allow()) return Response.json({ ok: false, message: "Too many presses; wait a minute." }, { status: 429 });
        let card = "";
        let reason = "";
        try {
          const body = (await req.json()) as { card?: unknown; reason?: unknown };
          card = String(body.card ?? "");
          if (typeof body.reason === "string") reason = body.reason.trim().slice(0, 200);
        } catch {}
        if (!CARD_ID_RE.test(card)) return Response.json({ ok: false, message: "Bad card id." }, { status: 400 });
        try {
          const r = await deps.cardDestroy(card, reason || "Destroyed from dashboard");
          deps.log(`card-destroy: ${card} by ${who}: ${r.ok ? "ok" : "failed"} (${r.message.slice(0, 160)})`);
          return Response.json(r, { status: r.ok ? 200 : 400, headers: { "cache-control": "no-store" } });
        } catch (e) {
          deps.log(`card-destroy: ${card} failed: ${(e as Error).message}`);
          return Response.json({ ok: false, card, message: `destroy did not finish: ${(e as Error).message.slice(0, 200)}` }, { status: 500 });
        }
      }
      if (req.method === "POST" && sub === "/card-ask" && deps.cardAsk) {
        const bad = cardAskRefusal(req);
        if (bad) return (deps.log(`card-ask: rejected "${bad}" from ${who}`), Response.json({ ok: false, message: bad }, { status: 403 }));
        if (!askGuard.allow()) return Response.json({ ok: false, message: "Too many presses; wait a minute." }, { status: 429 });
        const clHeader = Number(req.headers.get("content-length") ?? "0");
        if (Number.isFinite(clHeader) && clHeader > CARD_ASK_MAX_BYTES) {
          return Response.json({ ok: false, message: "Body too large." }, { status: 400 });
        }
        let rawText = "";
        try {
          if (req.body) {
            const reader = req.body.getReader();
            const chunks: Uint8Array[] = [];
            let total = 0;
            while (true) {
              const { done, value } = await reader.read();
              if (done) break;
              if (!value) continue;
              total += value.byteLength;
              if (total > CARD_ASK_MAX_BYTES) {
                await reader.cancel().catch(() => {});
                return Response.json({ ok: false, message: "Body too large." }, { status: 400 });
              }
              chunks.push(value);
            }
            const merged = new Uint8Array(total);
            let off = 0;
            for (const c of chunks) {
              merged.set(c, off);
              off += c.byteLength;
            }
            rawText = new TextDecoder().decode(merged);
          }
        } catch {
          return Response.json({ ok: false, message: "Bad JSON body." }, { status: 400 });
        }
        let card = "";
        try {
          const body = JSON.parse(rawText) as { card?: unknown };
          card = String(body.card ?? "");
        } catch {
          return Response.json({ ok: false, message: "Bad JSON body." }, { status: 400 });
        }
        if (!CARD_ID_RE.test(card)) return Response.json({ ok: false, message: "Bad card id." }, { status: 400 });
        try {
          const r = await deps.cardAsk(card);
          deps.log(`card-ask: ${card} by ${who}: ${r.result} (${r.why.slice(0, 160)})`);
          const status = r.result === "refused" && r.running ? 409 : 200;
          return Response.json(r, { status, headers: { "cache-control": "no-store" } });
        } catch (e) {
          deps.log(`card-ask: ${card} failed: ${(e as Error).message}`);
          return Response.json(
            { ok: false, result: "failed", card, why: `ask did not finish: ${(e as Error).message.slice(0, 200)}` },
            { status: 500, headers: { "cache-control": "no-store" } },
          );
        }
      }
      if (req.method !== "POST" || sub !== "/") return (deps.log(`shortcut: rejected "not found" from ${who}`), Response.json({ ok: false, message: "not found" }, { status: 404 }));
      const key = readKey(keyFile);
      const auth = req.headers.get("authorization") ?? "";
      const given = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
      if (!key || !given || !keyMatches(given, key)) {
        guard.badKey();
        deps.log(`shortcut: bad key from ${who}`);
        return (deps.log(`shortcut: rejected "Bad key." from ${who}`), Response.json({ ok: false, message: "Bad key." }, { status: 401 }));
      }
      if (!guard.allow()) return (deps.log(`shortcut: rejected "Too many prompts; wait a minute." from ${who}`), Response.json({ ok: false, message: "Too many prompts; wait a minute." }, { status: 429 }));
      const ct = (req.headers.get("content-type") ?? "").toLowerCase();
      let text: string;
      const voice = isAudioType(ct);
      if (voice) {
        if (!deps.transcribe) return (deps.log(`shortcut: rejected "Voice is not enabled." from ${who}`), Response.json({ ok: false, message: "Voice is not enabled." }, { status: 415 }));
        const buf = Buffer.from(await req.arrayBuffer());
        if (buf.length > MAX_AUDIO) return (deps.log(`shortcut: rejected "Recording too long." from ${who}`), Response.json({ ok: false, message: "Recording too long." }, { status: 413 }));
        if (buf.length < 1000) return (deps.log(`shortcut: rejected "Empty recording." from ${who}`), Response.json({ ok: false, message: "Empty recording." }, { status: 400 }));
        const dir = mkdtempSync(join(tmpdir(), "shortcut-"));
        try {
          const file = join(dir, "voice");
          writeFileSync(file, buf, { mode: 0o600 });
          text = (await deps.transcribe(file)).trim().slice(0, MAX_TEXT);
        } catch (e) {
          deps.log(`shortcut: transcription failed: ${(e as Error).message}`);
          return (deps.log(`shortcut: rejected "Couldn't transcribe that. Try again." from ${who}`), Response.json({ ok: false, message: "Couldn't transcribe that. Try again." }, { status: 502 }));
        } finally {
          rmSync(dir, { recursive: true, force: true }); // no audio is kept
        }
        if (!text) return (deps.log(`shortcut: rejected "I didn't hear anything." from ${who}`), Response.json({ ok: false, message: "I didn't hear anything." }, { status: 400 }));
      } else {
        const raw = await req.text();
        if (raw.length > 64 * 1024) return (deps.log(`shortcut: rejected "Too long." from ${who}`), Response.json({ ok: false, message: "Too long." }, { status: 413 }));
        text = promptText(ct, raw);
        if (!text) return (deps.log(`shortcut: rejected "Empty prompt." from ${who}`), Response.json({ ok: false, message: "Empty prompt." }, { status: 400 }));
      }
      try {
        const { position } = await deps.submit(text, who, voice);
        deps.log(`shortcut: ${voice ? "voice" : "prompt"} from ${who} (${text.length} chars), position ${position}`);
        const heard = voice ? ` Heard: “${text.length > 120 ? `${text.slice(0, 119)}…` : text}”` : "";
        const message = `${position > 1 ? `📨 Sent to Chief (#${position} in line).` : "📨 Sent to Chief."}${heard}`;
        return Response.json({ ok: true, message });
      } catch (e) {
        deps.log(`shortcut: submit failed: ${(e as Error).message}`);
        return (deps.log(`shortcut: rejected "The bot could not take it (Discord not ready?). Try again." from ${who}`), Response.json({ ok: false, message: "The bot could not take it (Discord not ready?). Try again." }, { status: 503 }));
      }
    },
    error() {
      return Response.json({ ok: false, message: "Internal error." }, { status: 500 });
    },
  });
}

export const shortcutConfigured = (file = KEY_FILE) => existsSync(file) && readKey(file) !== null;
