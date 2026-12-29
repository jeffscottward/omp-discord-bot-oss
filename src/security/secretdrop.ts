/**
 * Owner 2026-10-23 (Discord UX item 2): a safe way to hand over a token from the phone. Pasting into a Herdr pane
 * through Heeler failed several times, and once a key was pasted into a Discord message.
 *
 * An agent asks the bot (loopback POST /secret-drop) for a one-time form. The bot posts a button with the link.
 * The form is served only on the tailnet (`tailscale serve` path /secret-drop on the tailnet-only HTTPS port, never
 * the Funnel port and never the Cloudflare share mirror). The owner pastes the value; the server writes it straight
 * to the destination file with mode 0600 and answers "Received, N characters". The value is never logged, never
 * posted to Discord, never stored elsewhere and never reaches a model. Each link works once and expires (60 min default).
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { closeSync, constants, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, normalize, sep } from "node:path";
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
import { checkFields, collectValues, FIELD_CSS, type Field, isSingleSecret, LEGACY_FIELDS, renderField, serializeValues, TOGGLE_SCRIPT, TOGGLE_SCRIPT_HASH } from "./secretfields.ts";
export function defaultSecretDropListen(env: NodeJS.ProcessEnv = process.env, uid?: number): { unix: string } {
  return defaultUnixListen("OMP_BOT_SECRET_DROP_SOCKET", "secret-drop.sock", env, uid);
}
export const SECRET_DROP_PATH = "/secret-drop";
/** Default upload-form TTL (60 min; waiting upload drops store zero secret material). */
export const DEFAULT_TTL_MS = 60 * 60_000;
export const MAX_TTL_MS = 60 * 60_000;
/** Tighter TTL for secret pickups (15 min default / 60 min max; pickups hold live secrets in RAM). */
export const PICKUP_DEFAULT_TTL_MS = 15 * 60_000;
export const PICKUP_MAX_TTL_MS = 60 * 60_000;
export const MAX_VALUE = 16 * 1024;
const MAX_OPEN = 20;

export interface Drop {
  id: string;
  name: string;
  dest: string;
  overwrite: boolean;
  createdAt: number;
  expiresAt: number;
  /** "failed": the write failed; the link is used up and the agent must ask again. "closed": its sign-in finished without it. */
  state: "waiting" | "received" | "expired" | "failed" | "closed";
  chars?: number;
  receivedAt?: number;
  /** Channel to tell when the value arrived (no value, only the length). */
  channelId?: string;
  /** Discord message id of the posted form link (cards point their q at it). */
  messageId?: string;
  /** Card secret-drop-typed-forms: the form fields (default: one masked value, the old form). */
  fields: Field[];
  /** The poster asks again by itself (claude-login-watch), so the bot posts no "still want to give this secret?" menu. */
  ownRetry?: boolean;
  /** Set on expiry: settles when the bot has asked whether the owner still wants to give this secret. */
  asked?: Promise<unknown>;
}

/** Answer of a close by id: `already` means it was no longer open. Never a value. */
export type SecretKind = "drop" | "pickup";
export type SecretCloseResult = { id: string; state: string; already: boolean };

/** Status view (no secret, ever). */
export type DropStatus = Pick<Drop, "id" | "name" | "dest" | "state" | "expiresAt"> & { chars?: number };

/** Folders a drop may write into (under $HOME). Code-running config folders are excluded. */
const ALLOWED = [".config", ".local/state", ".local/share", ".secrets"];
const DENIED = [".config/systemd", ".config/autostart", ".config/environment.d", ".config/hypr", ".config/omarchy", ".config/omp-discord", ".local/share/applications", ".local/share/systemd", ".ssh", ".gnupg"];

/** Why `dest` may not receive a drop (null: allowed). */
export function destDenied(dest: string, home = homedir()): string | null {
  if (!isAbsolute(dest)) return "dest must be an absolute path";
  const p = normalize(dest);
  if (p !== dest.replace(/\/+$/, "") || dest.includes("/../") || dest.endsWith("/..")) return "dest must be a normalized path";
  const rel = p.startsWith(home + sep) ? p.slice(home.length + 1) : null;
  if (rel === null) return `dest must be under ${home}`;
  if (!ALLOWED.some((a) => rel.startsWith(a + "/"))) return `dest must be under ~/${ALLOWED.join(", ~/")}`;
  if (DENIED.some((d) => rel === d || rel.startsWith(d + "/"))) return "dest is in a protected folder";
  // Every existing part of the path must be a real directory (no symlink can lead the write elsewhere).
  let cur = home;
  for (const part of rel.split("/").slice(0, -1)) {
    cur = join(cur, part);
    try {
      const st = lstatSync(cur);
      if (st.isSymbolicLink() || !st.isDirectory()) return `${cur} is not a plain directory`;
    } catch {
      break; // missing: created 0700 on write
    }
  }
  try {
    const st = lstatSync(p);
    if (st.isSymbolicLink()) return "dest is a symlink";
    if (!st.isFile()) return "dest exists and is not a regular file";
  } catch {}
  return null;
}

/** Write `value` to `dest` with mode 0600 (tmp file O_EXCL + fsync + rename). */
export function writeSecretFile(dest: string, value: string, overwrite: boolean): void {
  let exists = false;
  try {
    lstatSync(dest);
    exists = true;
  } catch {}
  if (exists && !overwrite) throw new Error("dest exists (overwrite not allowed)");
  mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });
  const tmp = join(dirname(dest), `.${randomBytes(6).toString("hex")}.secret-drop.tmp`);
  const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    writeSync(fd, value.endsWith("\n") ? value : `${value}\n`);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    renameSync(tmp, dest);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}

/** Constant-time lookup by id. */
function findById<T extends { id: string }>(items: Iterable<T>, id: string): T | null {
  const given = Buffer.from(id);
  for (const x of items) {
    const b = Buffer.from(x.id);
    if (b.length === given.length && timingSafeEqual(b, given)) return x;
  }
  return null;
}

export class SecretDrops {
  private drops = new Map<string, Drop>();
  /** Called once when a waiting drop expires (lazy on any access, or via sweep()). */
  onExpired?: (d: Drop) => void;
  constructor(private home = homedir()) {}

  create(o: { name: string; dest: string; overwrite?: boolean; ttlMs?: number; channelId?: string; fields?: unknown; ownRetry?: boolean }, now = Date.now()): Drop | { error: string } {
    this.prune(now);
    const name = o.name.trim();
    if (!/^[\w .:@+-]{1,60}$/.test(name)) return { error: "name: 1-60 letters, digits, space or . _ - : @ +" };
    const bad = destDenied(o.dest, this.home);
    if (bad) return { error: bad };
    if (!o.overwrite) {
      try {
        lstatSync(o.dest);
        return { error: "dest exists; pass overwrite: true to replace it" };
      } catch {}
    }
    const fields = o.fields === undefined ? LEGACY_FIELDS : checkFields(o.fields);
    if ("error" in fields) return fields;
    if ([...this.drops.values()].filter((d) => d.state === "waiting").length >= MAX_OPEN) return { error: "too many open drops" };
    const ttl = Math.min(Math.max(o.ttlMs ?? DEFAULT_TTL_MS, 60_000), MAX_TTL_MS);
    const d: Drop = { id: randomBytes(24).toString("base64url"), name, dest: o.dest, overwrite: !!o.overwrite, createdAt: now, expiresAt: now + ttl, state: "waiting", fields, ...(o.channelId ? { channelId: o.channelId } : {}), ...(o.ownRetry ? { ownRetry: true } : {}) };
    this.drops.set(d.id, d);
    return d;
  }

  /** Constant-time lookup by id. */
  get(id: string, now = Date.now()): Drop | null {
    this.prune(now);
    return findById(this.drops.values(), id);
  }

  /**
   * Card secret-rows-close-on-success: the sign-in this form serves is done, so the form takes no value any more.
   * `already`: it was no longer open. No prune first: a form that is just past its time closes without the "expired" question.
   */
  close(id: string): { drop: Drop; already: boolean } | null {
    const drop = findById(this.drops.values(), id);
    if (!drop) return null;
    const already = drop.state !== "waiting" && drop.state !== "failed";
    if (!already) drop.state = "closed";
    return { drop, already };
  }

  status(id: string, now = Date.now()): DropStatus | null {
    const d = this.get(id, now);
    return d ? { id: d.id, name: d.name, dest: d.dest, state: d.state, expiresAt: d.expiresAt, ...(d.chars !== undefined ? { chars: d.chars } : {}) } : null;
  }

  /**
   * Store the values for a waiting drop. `value` is the form reader (input name -> raw value), or one string for a
   * one-field form. Returns the length written, or an error (no secret in it).
   */
  receive(id: string, value: string | ((key: string) => string | null), now = Date.now()): { chars: number; drop: Drop } | { error: string; status: number } {
    const d = this.get(id, now);
    if (!d) return { error: "This link is not valid.", status: 404 };
    if (d.state === "received" || d.state === "failed") return { error: "This link was already used.", status: 410 };
    if (d.state === "closed") return { error: "This form is closed: the sign-in is already done.", status: 410 };
    if (d.state === "expired" || now > d.expiresAt) return { error: "This link has expired.", status: 410 };
    const get = typeof value === "string" ? () => value : value;
    const got = collectValues(d.fields, get);
    if ("error" in got) return { error: d.fields === LEGACY_FIELDS ? got.error.replace(/^Value/, "The value") : got.error, status: /too long/.test(got.error) ? 413 : 400 };
    const v = serializeValues(d.fields, got.values);
    const bad = destDenied(d.dest, this.home);
    if (bad) return { error: "The destination is no longer allowed.", status: 409 };
    try {
      writeSecretFile(d.dest, v, d.overwrite);
    } catch {
      d.state = "failed"; // one use only; the status tells the agent nothing was saved
      return { error: "Could not save the value. Ask the agent for a new link.", status: 500 };
    }
    d.state = "received";
    d.chars = got.chars;
    d.receivedAt = now;
    return { chars: got.chars, drop: d };
  }

  /** A form that ended before this start of the bot, so its job can still close it by id. It takes no value. */
  recall(f: { id: string; name: string; channelId: string; messageId: string }, now = Date.now()): Drop {
    const d: Drop = { ...f, dest: "", overwrite: false, createdAt: now, expiresAt: now, state: "expired", fields: LEGACY_FIELDS };
    this.drops.set(d.id, d);
    return d;
  }

  /** False: a later form of the same name expired too, so the "expired" question of that name is not about this one. */
  isLatestExpired(d: Drop): boolean {
    return [...this.drops.values()].findLast((x) => x.name === d.name && x.state === "expired" && !x.ownRetry) === d;
  }

  /** Card needsyou-no-dead-links: message ids of drops still waiting for the owner's paste (live owner steps). */
  waitingMessageIds(now = Date.now()): string[] {
    return this.waiting(now).map((d) => d.messageId!);
  }

  /** Card needsyou-catch-all-questions: forms still waiting for the owner, one Needs-you row each. */
  waiting(now = Date.now()): Drop[] {
    return [...this.drops.values()].filter((d) => d.state === "waiting" && d.expiresAt > now && d.messageId);
  }

  /** Record the Discord message that holds the form link. */
  setMessage(id: string, messageId: string): void {
    const d = this.drops.get(id);
    if (d) d.messageId = messageId;
  }

  /**
   * Owner 2026-11-09: a new form for the same secret in the same channel replaces any older waiting one. The old
   * drops expire (their links stop working) and are returned so the caller removes their Discord messages.
   */
  supersede(name: string, channelId: string | undefined, keepId: string): Drop[] {
    const out: Drop[] = [];
    for (const d of this.drops.values()) {
      if (d.id === keepId || d.state !== "waiting" || d.name !== name || d.channelId !== channelId) continue;
      d.state = "expired";
      out.push(d);
    }
    return out;
  }

  /** Expire due drops; returns the drops that changed to "expired" in this call. */
  sweep(now = Date.now()): Drop[] {
    return this.prune(now);
  }

  private prune(now: number): Drop[] {
    const expired: Drop[] = [];
    for (const [k, d] of this.drops) {
      if (d.state === "waiting" && now > d.expiresAt) {
        d.state = "expired";
        this.drops.delete(k); // to the end: isLatestExpired goes by the order of expiry
        this.drops.set(k, d);
        expired.push(d);
        this.onExpired?.(d);
      }
      // An expired form stays: its question has no time limit, and the job closes it by this id.
      if (now - d.expiresAt > 24 * 60 * 60_000 && (d.state !== "expired" || d.ownRetry)) this.drops.delete(k);
    }
    return expired;
  }
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const PAGE = (title: string, body: string, script = false) =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="same-origin"><meta name="robots" content="noindex"><title>${esc(title)}</title><style>body{font:16px/1.45 system-ui,sans-serif;background:#111;color:#eee;margin:0;padding:24px;max-width:520px}h1{font-size:20px}label{display:block;margin:16px 0 6px}${FIELD_CSS}button{margin-top:14px;font-size:17px;padding:12px 18px;border:0;border-radius:8px;background:#2f7d46;color:#fff;width:100%}.m{color:#aaa;font-size:14px}code{background:#222;padding:1px 4px;border-radius:4px}</style></head><body>${body}${script ? `<script>${TOGGLE_SCRIPT}</script>` : ""}</body></html>`;

export function formPage(d: Drop, now = Date.now()): string {
  const mins = Math.max(1, Math.round((d.expiresAt - now) / 60_000));
  const intro = isSingleSecret(d.fields) ? "Paste the value." : "Fill in the form. Fields with * are required.";
  return PAGE(
    `Secret drop: ${d.name}`,
    `<h1>🔐 ${esc(d.name)}</h1><p class="m">${intro} It is saved to <code>${esc(d.dest.replace(homedir(), "~"))}</code> on the rig (mode 0600). It is not sent to Discord, logs or any AI model. This link works once and expires in ${mins} min.</p><form method="post">${d.fields.map(renderField).join("")}<button type="submit">Save on the rig</button></form>`,
    d.fields.some((f) => f.type === "secret"),
  );
}

export const messagePage = (title: string, text: string) => PAGE(title, `<h1>${esc(title)}</h1><p>${esc(text)}</p>`);

/** Tailnet secret-pickup (rig -> owner copy page). Value lives in memory only and stays reusable until TTL expiry or explicit Clear. */
export interface Pickup {
  id: string;
  name: string;
  email?: string;
  note?: string;
  value: string | null;
  chars: number;
  createdAt: number;
  expiresAt: number;
  state: "waiting" | "cleared" | "expired";
  copies: number;
  lastCopiedAt?: number;
  clearedAt?: number;
  channelId?: string;
  messageId?: string;
}

/** Status view (never includes the secret value). */
export type PickupStatus = Pick<Pickup, "id" | "name" | "email" | "state" | "expiresAt" | "chars" | "copies" | "lastCopiedAt" | "clearedAt">;

export class SecretPickups {
  private pickups = new Map<string, Pickup>();
  onExpired?: (p: Pickup) => void;

  create(o: { name: string; value: string; email?: string; note?: string; ttlMs?: number; channelId?: string }, now = Date.now()): Pickup | { error: string } {
    this.prune(now);
    const name = o.name.trim();
    if (!/^[\w .:@+-]{1,80}$/.test(name)) return { error: "name: 1-80 letters, digits, space or . _ - : @ +" };
    const value = o.value;
    if (!value || !value.trim()) return { error: "value must not be empty" };
    if (Buffer.byteLength(value, "utf8") > MAX_VALUE) return { error: `value too long (max ${MAX_VALUE} bytes)` };
    const email = o.email?.trim() || undefined;
    if (email && email.length > 120) return { error: "email too long (max 120 chars)" };
    const note = o.note?.trim() || undefined;
    if (note && note.length > 240) return { error: "note too long (max 240 chars)" };
    if ([...this.pickups.values()].filter((p) => p.state === "waiting").length >= MAX_OPEN) return { error: "too many open pickups" };
    const ttl = Math.min(Math.max(o.ttlMs ?? PICKUP_DEFAULT_TTL_MS, 60_000), PICKUP_MAX_TTL_MS);
    const p: Pickup = {
      id: randomBytes(24).toString("base64url"),
      name,
      ...(email ? { email } : {}),
      ...(note ? { note } : {}),
      value,
      chars: value.length,
      createdAt: now,
      expiresAt: now + ttl,
      state: "waiting",
      copies: 0,
      ...(o.channelId ? { channelId: o.channelId } : {}),
    };
    this.pickups.set(p.id, p);
    return p;
  }

  /** Constant-time lookup by id. */
  get(id: string, now = Date.now()): Pickup | null {
    this.prune(now);
    return findById(this.pickups.values(), id);
  }

  /** The sign-in this copy page serves is done: wipe the value. `already`: it was no longer open. */
  close(id: string, now = Date.now()): { pickup: Omit<Pickup, "value">; already: boolean } | null {
    const p = findById(this.pickups.values(), id);
    if (!p) return null;
    const already = p.state !== "waiting";
    p.value = null;
    if (!already) {
      p.state = "cleared";
      p.clearedAt = now;
    }
    const { value: _value, ...pickup } = p;
    return { pickup, already };
  }

  status(id: string, now = Date.now()): PickupStatus | null {
    const p = this.get(id, now);
    return p
      ? {
          id: p.id,
          name: p.name,
          ...(p.email ? { email: p.email } : {}),
          state: p.state,
          expiresAt: p.expiresAt,
          chars: p.chars,
          copies: p.copies,
          ...(p.lastCopiedAt !== undefined ? { lastCopiedAt: p.lastCopiedAt } : {}),
          ...(p.clearedAt !== undefined ? { clearedAt: p.clearedAt } : {}),
        }
      : null;
  }

  /** Return the secret value without burning it; reusable until TTL expiry or explicit clear(). */
  consume(id: string, now = Date.now()): { value: string; chars: number; copies: number; pickup: Pickup } | { error: string; status: number } {
    const p = this.get(id, now);
    if (!p) return { error: "This link is not valid.", status: 404 };
    if (p.state === "cleared") return { error: "This secret was cleared.", status: 410 };
    if (p.state === "expired" || now > p.expiresAt || p.value === null) {
      p.state = "expired";
      p.value = null;
      return { error: "This link has expired and the secret has been cleared.", status: 410 };
    }
    p.copies += 1;
    p.lastCopiedAt = now;
    return { value: p.value, chars: p.chars, copies: p.copies, pickup: p };
  }

  /** Explicitly wipe the secret value from memory and mark the pickup cleared. */
  clear(id: string, now = Date.now()): { ok: true; pickup: Pickup } | { error: string; status: number } {
    const p = this.get(id, now);
    if (!p) return { error: "This link is not valid.", status: 404 };
    if (p.state === "cleared") return { error: "This secret was already cleared.", status: 410 };
    if (p.state === "expired" || now > p.expiresAt) {
      p.state = "expired";
      p.value = null;
      return { error: "This link has expired and the secret has been cleared.", status: 410 };
    }
    p.value = null;
    p.state = "cleared";
    p.clearedAt = now;
    return { ok: true, pickup: p };
  }

  /** Card ux-audit-f: message ids of pickups still live and waiting (button janitor + Needs-you live steps). */
  waitingMessageIds(now = Date.now()): string[] {
    return this.waiting(now).map((p) => p.messageId!);
  }

  /** Copy pages still open, without the secret value. */
  waiting(now = Date.now()): Omit<Pickup, "value">[] {
    return [...this.pickups.values()].filter((p) => p.state === "waiting" && p.expiresAt > now && p.messageId).map(({ value: _value, ...p }) => p);
  }

  setMessage(id: string, messageId: string): void {
    const p = this.pickups.get(id);
    if (p) p.messageId = messageId;
  }

  /** Immediately wipe and remove an unposted pickup (e.g. if Discord send failed). */
  discard(id: string): void {
    const p = this.pickups.get(id);
    if (p) {
      p.value = null;
      p.state = "expired";
      this.pickups.delete(id);
    }
  }

  sweep(now = Date.now()): void {
    this.prune(now);
  }

  private prune(now: number): void {
    for (const [id, p] of this.pickups) {
      if (p.state === "waiting" && now > p.expiresAt) {
        p.state = "expired";
        p.value = null;
        this.onExpired?.(p);
      }
      if (p.state !== "waiting" && now - p.expiresAt > 24 * 3600_000) this.pickups.delete(id);
    }
  }
}

const PICKUP_SCRIPT = `(function(){var val=null,inflight=null,shown=false,cleared=false,copyBtn=document.getElementById('copy-btn'),revBtn=document.getElementById('reveal-btn'),clearBtn=document.getElementById('clear-btn'),box=document.getElementById('secret-box'),st=document.getElementById('status');function setSt(t,ok){st.textContent=t;st.className='st '+(ok?'ok':'err');}function wipeUi(msg){cleared=true;val=null;inflight=null;shown=false;box.textContent='';box.style.display='none';copyBtn.disabled=true;revBtn.disabled=true;clearBtn.disabled=true;setSt(msg,true);}function claim(){if(cleared)return Promise.reject(new Error('This secret was cleared.'));if(val!==null)return Promise.resolve(val);if(inflight)return inflight;inflight=fetch(location.pathname.replace(/\\/+$/,'')+'/claim',{method:'POST',credentials:'same-origin'}).then(function(r){return r.json().then(function(j){if(!r.ok||!j.ok)throw new Error(j.error||'Could not retrieve secret');if(cleared)throw new Error('This secret was cleared.');val=j.value;return val;});}).catch(function(e){inflight=null;throw e;});return inflight;}function fallbackCopy(v){var ta=document.createElement('textarea');ta.value=v;ta.setAttribute('readonly','');ta.style.position='fixed';ta.style.opacity='0';document.body.appendChild(ta);ta.select();var ok=false;try{ok=document.execCommand('copy');}catch(e){}document.body.removeChild(ta);return ok?Promise.resolve():Promise.reject(new Error('Clipboard copy failed'));}function doCopy(v){if(navigator.clipboard&&navigator.clipboard.writeText){return navigator.clipboard.writeText(v).catch(function(){return fallbackCopy(v);});}return fallbackCopy(v);}copyBtn.addEventListener('click',function(){if(cleared)return;copyBtn.disabled=true;var p;if(val===null&&navigator.clipboard&&navigator.clipboard.write&&typeof ClipboardItem!=='undefined'){p=navigator.clipboard.write([new ClipboardItem({'text/plain':claim().then(function(v){return new Blob([v],{type:'text/plain'});})})]).catch(function(e){if(!cleared&&val!==null)return doCopy(val);throw e;});}else{p=claim().then(function(v){return doCopy(v);});}p.then(function(){if(cleared)return;copyBtn.disabled=false;copyBtn.textContent='Copy again';setSt('Copied! Link stays active until it expires, or tap Clear now when done.',true);}).catch(function(e){if(cleared)return;copyBtn.disabled=false;if(val!==null){copyBtn.textContent='Copy again';setSt('Loaded on this page, but clipboard copy failed. Tap Copy again or Reveal.',false);}else{setSt(e.message||'Failed to copy',false);}});});revBtn.addEventListener('click',function(){if(cleared)return;if(val!==null){shown=!shown;box.textContent=shown?val:'••••••••';box.style.display=shown?'block':'none';revBtn.textContent=shown?'Hide secret':'Reveal secret';return;}revBtn.disabled=true;claim().then(function(v){if(cleared)return;revBtn.disabled=false;shown=true;box.textContent=v;box.style.display='block';revBtn.textContent='Hide secret';copyBtn.textContent='Copy secret';setSt('Revealed! Link stays active until it expires, or tap Clear now when done.',true);}).catch(function(e){if(cleared)return;revBtn.disabled=false;setSt(e.message||'Failed to reveal',false);});});clearBtn.addEventListener('click',function(){if(cleared)return;clearBtn.disabled=true;fetch(location.pathname.replace(/\\/+$/,'')+'/clear',{method:'POST',credentials:'same-origin'}).then(function(r){return r.json().catch(function(){return {};}).then(function(j){if(r.status===410){wipeUi(j.error||'This secret was already cleared.');return;}if(!r.ok||!j.ok)throw new Error(j.error||'Could not clear secret');wipeUi('Cleared! Secret wiped from the rig.');});}).catch(function(e){if(cleared)return;clearBtn.disabled=false;setSt(e.message||'Failed to clear',false);});});})();`;
export const PICKUP_SCRIPT_HASH = `sha256-${createHash("sha256").update(PICKUP_SCRIPT).digest("base64")}`;

export function pickupPage(p: Pickup, now = Date.now()): string {
  const mins = Math.max(1, Math.round((p.expiresAt - now) / 60_000));
  const emailHtml = p.email ? `<div class="meta">Account: <code>${esc(p.email)}</code></div>` : "";
  const noteHtml = p.note ? `<p class="note">${esc(p.note)}</p>` : "";
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Secret pickup: ${esc(p.name)}</title><style>body{font:16px/1.45 system-ui,sans-serif;background:#111;color:#eee;margin:0;padding:24px;max-width:520px}h1{font-size:20px;margin:0 0 10px}.m{color:#aaa;font-size:14px;margin:8px 0 14px}.meta{background:#1c1c1c;border:1px solid #2e2e2e;border-radius:8px;padding:10px 12px;margin:10px 0;font-size:15px}.note{background:#2a2210;border:1px solid #5c4818;color:#f5d58a;border-radius:8px;padding:10px 12px;margin:10px 0;font-size:14px}code{background:#222;padding:2px 5px;border-radius:4px}button{margin-top:12px;font-size:17px;padding:13px 18px;border:0;border-radius:8px;color:#fff;width:100%;cursor:pointer}#copy-btn{background:#2f7d46;font-weight:600}#reveal-btn{background:#2a2a2a;border:1px solid #444;color:#ddd;font-size:15px}#clear-btn{background:#3a1d1d;border:1px solid #6b2b2b;color:#f8b4b4;font-size:15px;margin-top:18px}button:disabled{opacity:.6;cursor:wait}#secret-box{display:none;margin-top:14px;padding:14px;background:#1a1a1a;border:1px solid #333;border-radius:8px;font:15px/1.4 ui-monospace,SFMono-Regular,Menlo,monospace;word-break:break-all;white-space:pre-wrap;user-select:all}.st{margin-top:14px;font-size:14px;min-height:20px}.st.ok{color:#6ee7a0}.st.err{color:#f87171}</style></head><body><h1>🔐 ${esc(p.name)}</h1>${emailHtml}${noteHtml}<p class="m">Tailnet pickup (${p.chars} chars). Reusable until it expires in ${mins} min, or tap Clear now when done.</p><button id="copy-btn" type="button">Copy secret</button><button id="reveal-btn" type="button">Reveal secret</button><pre id="secret-box"></pre><div id="status" class="st" role="status" aria-live="polite"></div><button id="clear-btn" type="button">Clear now</button><script>${PICKUP_SCRIPT}</script></body></html>`;
}

export interface SecretDropDeps {
  drops: SecretDrops;
  pickups?: SecretPickups;
  log: (m: string) => void;
  /** Called after a value was saved (name, dest, length only). */
  onReceived?: (d: Drop) => void;
  /** Called after a pickup secret was copied/revealed (no secret value). */
  onCopied?: (p: Pickup) => void;
  /** Called after a pickup secret was explicitly cleared (no secret value). */
  onCleared?: (p: Pickup) => void;
}

const HTML = { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-frame-options": "DENY", "content-security-policy": `default-src 'none'; style-src 'unsafe-inline'; script-src '${TOGGLE_SCRIPT_HASH}'; form-action 'self'; base-uri 'none'`, "referrer-policy": "same-origin" };
const PICKUP_HTML = { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-frame-options": "DENY", "content-security-policy": `default-src 'none'; style-src 'unsafe-inline'; script-src '${PICKUP_SCRIPT_HASH}'; connect-src 'self'; base-uri 'none'`, "referrer-policy": "same-origin" };
const JSON_NO_STORE = { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-frame-options": "DENY", "referrer-policy": "same-origin" };

/**
 * Unix-socket server that `tailscale serve` exposes at https://<rig>.ts.net/secret-drop/<id> (tailnet-only).
 * Fails closed when `shortcut-login` is missing/empty, when the tailnet login mismatches, or when the request
 * originates from this host itself (self-node hairpin).
 */
export function startSecretDropServer(
  deps: SecretDropDeps,
  listen: ServeListen = defaultSecretDropListen(),
  loginFile = LOGIN_FILE,
  getLocalIps: () => Iterable<string> = localHostIps,
) {
  return listenTailscaleServer(listen, {
    maxRequestBodySize: 64 * 1024,
    async fetch(req) {
      const allowed = readAllowedLogin(loginFile);
      const refused = tailscaleCallerRefusal(req, allowed, getLocalIps);
      if (refused) {
        deps.log(`secret-drop: refused (${refused.reason})`);
        const body = refused.reason === "bad-login" ? "This page is only for the owner." : refused.message;
        return new Response(messagePage("Not allowed", body), { status: 403, headers: HTML });
      }
      const url = new URL(req.url);
      const sub = stripMountPrefix(url.pathname, SECRET_DROP_PATH);
      const pm = sub.match(/^\/pickup\/([\w-]{20,64})(\/claim|\/clear|\/burn)?$/);
      if (pm) {
        if (!deps.pickups) return new Response(messagePage("Not found", "This link is not valid."), { status: 404, headers: HTML });
        const pid = pm[1]!;
        const action = pm[2] ?? "";
        if (!action) {
          if (req.method !== "GET") return new Response("method not allowed", { status: 405, headers: PICKUP_HTML });
          const p = deps.pickups.get(pid);
          if (!p) return new Response(messagePage("Not found", "This link is not valid."), { status: 404, headers: HTML });
          if (p.state === "cleared") return new Response(messagePage("Cleared", "This secret was cleared."), { status: 410, headers: HTML });
          if (p.state === "expired") return new Response(messagePage("Expired", "This link has expired and the secret has been cleared."), { status: 410, headers: HTML });
          return new Response(pickupPage(p), { headers: PICKUP_HTML });
        }
        if (req.method !== "POST") return new Response(JSON.stringify({ error: "method not allowed" }), { status: 405, headers: JSON_NO_STORE });
        if (sameOriginRefusal(req, { allowNullOriginUnlessCrossSite: true })) {
          return new Response(JSON.stringify({ error: "Cross-site request refused." }), { status: 403, headers: JSON_NO_STORE });
        }
        if (action === "/clear" || action === "/burn") {
          const r = deps.pickups.clear(pid);
          if ("error" in r) {
            deps.log(`secret-pickup: refused clear (${r.status})`);
            return new Response(JSON.stringify({ error: r.error }), { status: r.status, headers: JSON_NO_STORE });
          }
          deps.log(`secret-pickup: cleared "${r.pickup.name}" (${r.pickup.chars} characters, ${r.pickup.copies} copies)`);
          try {
            deps.onCleared?.(r.pickup);
          } catch {}
          return new Response(JSON.stringify({ ok: true }), { headers: JSON_NO_STORE });
        }
        const r = deps.pickups.consume(pid);
        if ("error" in r) {
          deps.log(`secret-pickup: refused claim (${r.status})`);
          return new Response(JSON.stringify({ error: r.error }), { status: r.status, headers: JSON_NO_STORE });
        }
        deps.log(`secret-pickup: copied "${r.pickup.name}" (${r.chars} characters, copy #${r.copies})`);
        try {
          deps.onCopied?.(r.pickup);
        } catch {}
        return new Response(JSON.stringify({ ok: true, value: r.value, chars: r.chars, copies: r.copies }), { headers: JSON_NO_STORE });
      }
      const m = sub.match(/^\/([\w-]{20,64})$/);
      if (!m) return new Response(messagePage("Not found", "This link is not valid."), { status: 404, headers: HTML });
      const id = m[1]!;
      if (req.method === "GET") {
        const d = deps.drops.get(id);
        if (!d) return new Response(messagePage("Not found", "This link is not valid."), { status: 404, headers: HTML });
        if (d.state === "received" || d.state === "failed") return new Response(messagePage("Already used", "This link was already used. Ask the agent for a new one if needed."), { status: 410, headers: HTML });
        if (d.state === "closed") return new Response(messagePage("Closed", "This form is closed: the sign-in is already done."), { status: 410, headers: HTML });
        if (d.state === "expired") return new Response(messagePage("Expired", "This link has expired. Ask the agent for a new one."), { status: 410, headers: HTML });
        return new Response(formPage(d), { headers: HTML });
      }
      if (req.method !== "POST") return new Response("method not allowed", { status: 405 });
      // Same-origin CSRF check (normalizes Host/Origin, checks Sec-Fetch-Site, and tolerates Origin: null only when not cross-site).
      if (sameOriginRefusal(req, { allowNullOriginUnlessCrossSite: true })) {
        return new Response(messagePage("Not allowed", "Cross-site request refused."), { status: 403, headers: HTML });
      }
      let get: (key: string) => string | null;
      try {
        const ct = req.headers.get("content-type") ?? "";
        if (ct.startsWith("application/x-www-form-urlencoded") || ct.startsWith("multipart/form-data")) {
          const fd = await req.formData();
          get = (k) => {
            const v = fd.get(k);
            return typeof v === "string" ? v : null;
          };
        }
        else return new Response(messagePage("Bad request", "Use the form on this page."), { status: 415, headers: HTML });
      } catch {
        return new Response(messagePage("Bad request", "The form could not be read."), { status: 400, headers: HTML });
      }
      const r = deps.drops.receive(id, get);
      if ("error" in r) {
        deps.log(`secret-drop: refused a submit (${r.status})`);
        return new Response(messagePage("Not saved", r.error), { status: r.status, headers: HTML });
      }
      deps.log(`secret-drop: received "${r.drop.name}" (${r.chars} characters) → ${r.drop.dest}`);
      try {
        deps.onReceived?.(r.drop);
      } catch {}
      return new Response(messagePage("Received", `Received, ${r.chars} characters. Saved on the rig. You can close this page.`), { headers: HTML });
    },
    error() {
      return new Response("error", { status: 500 }); // never echo the request
    },
  });
}
