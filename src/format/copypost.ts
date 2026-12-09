/**
 * Complete message copies (card fm-clean-channel, design docs/designs/fm-clean-channel.md G1/G2).
 * The FIRSTMATE original may only be deleted after its copy carries the whole body (split into parts, never cut) and
 * every file (downloaded to the local store, then uploaded again). `copyCheck` verifies what Discord stored.
 */
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { AttachmentBuilder, MessageFlags, type Message, type MessageCreateOptions } from "discord.js";
import { splitMessage } from "./split.ts";

const QUIET = { flags: MessageFlags.SuppressNotifications as const, allowedMentions: { parse: [] as [] } };
/** Discord's upload limit for bots without boosts (bytes). Larger files stay in the local store only. */
export const UPLOAD_LIMIT = 10 * 1024 * 1024;
export const PART_MAX = 1900;

export type SourceFile = { url: string; name: string; size: number };
/** What the original holds that a text + file copy cannot carry. Any true = the copy is incomplete. */
export type Extras = { snapshots?: boolean; stickers?: boolean; poll?: boolean };
export type CopyCheck = { ok: boolean; reason?: string };
export type CopyResult = { parts: Message[]; canonical: Message; check: CopyCheck; localFiles: { path: string; name: string; size: number }[] };

const sha = (s: string) => createHash("sha256").update(s).digest("hex");

/** Pure: the body parts as they will be posted (header on part 0 only). */
export function copyParts(header: string, body: string, max = PART_MAX): string[] {
  const parts = body.trim() ? splitMessage(body, max - header.length - 1) : [""];
  return parts.map((p, i) => (i === 0 ? `${header}\n${p}`.trimEnd() : p));
}

/**
 * Pure: is the posted copy complete? Compares the joined posted body (header removed) with the body we split, plus
 * the file count and sizes (files over the upload limit count when they are in the local store).
 */
export function copyCheck(o: { header: string; body: string; files: SourceFile[]; extras?: Extras; posted: { content: string; sizes: number[] }[]; localOnly: number }): CopyCheck {
  if (o.extras?.snapshots) return { ok: false, reason: "forwarded message" };
  if (o.extras?.stickers) return { ok: false, reason: "sticker" };
  if (o.extras?.poll) return { ok: false, reason: "poll" };
  const want = copyParts(o.header, o.body).map((p, i) => (i === 0 ? p.slice(o.header.length).replace(/^\n/, "") : p)).join("");
  const got = o.posted.map((p, i) => (i === 0 ? p.content.slice(o.header.length).replace(/^\n/, "") : p.content)).join("");
  if (sha(want) !== sha(got)) return { ok: false, reason: "text differs" };
  const sizes = o.posted.flatMap((p) => p.sizes).sort((a, b) => a - b);
  const expected = o.files.filter((f) => f.size <= UPLOAD_LIMIT).map((f) => f.size).sort((a, b) => a - b);
  if (sizes.length !== expected.length || sizes.some((s, i) => s !== expected[i])) return { ok: false, reason: "files differ" };
  if (o.files.length - expected.length !== o.localOnly) return { ok: false, reason: "large file not stored" };
  return { ok: true };
}

/** Download one attachment into `dir` (0600). null = failed. */
async function download(f: SourceFile, index: number, dir: string, fetcher: typeof fetch): Promise<string | null> {
  try {
    const r = await fetcher(f.url);
    if (!r.ok) return null;
    const buf = Buffer.from(await r.arrayBuffer());
    if (buf.length !== f.size) return null;
    // Index prefix: pasted images are all "image.png"; "body.txt" is the stored text.
    const path = join(dir, `${index}-${f.name.replace(/[^\w.\-]+/g, "_") || "file"}`);
    writeFileSync(path, buf, { mode: 0o600 });
    return path;
  } catch {
    return null;
  }
}

/**
 * Post a complete copy in `target`: text parts, then files (10 per message, on the last parts), `components` on the
 * last message. Text and files are also written to `storeDir` (0700/0600). Never throws for a failed file: the check
 * then fails and the original stays.
 */
export async function postCopy(
  target: { send(options: MessageCreateOptions): Promise<Message> },
  o: { header: string; body: string; files: SourceFile[]; extras?: Extras; storeDir: string; components?: unknown[]; fetcher?: typeof fetch },
): Promise<CopyResult> {
  mkdirSync(o.storeDir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(o.storeDir, 0o700);
  } catch {}
  writeFileSync(join(o.storeDir, "body.txt"), o.body, { mode: 0o600 });
  const localFiles: { path: string; name: string; size: number }[] = [];
  let failed = 0;
  for (const [i, f] of o.files.entries()) {
    const p = await download(f, i, o.storeDir, o.fetcher ?? fetch);
    if (p) localFiles.push({ path: p, name: f.name, size: f.size });
    else failed++;
  }
  const uploads = localFiles.filter((f) => f.size <= UPLOAD_LIMIT);
  const localOnly = localFiles.length - uploads.length;
  const texts = copyParts(o.header, o.body);
  const parts: Message[] = [];
  for (let i = 0; i < texts.length; i++) {
    const last = i === texts.length - 1;
    const files = last ? uploads.slice(0, 10).map((f) => new AttachmentBuilder(f.path, { name: f.name })) : [];
    parts.push(await target.send({ content: texts[i] || "\u200b", files, ...(last && uploads.length <= 10 && o.components ? { components: o.components as never } : {}), ...QUIET }));
  }
  for (let j = 10; j < uploads.length; j += 10) {
    const last = j + 10 >= uploads.length;
    parts.push(await target.send({ content: "", files: uploads.slice(j, j + 10).map((f) => new AttachmentBuilder(f.path, { name: f.name })), ...(last && o.components ? { components: o.components as never } : {}), ...QUIET }));
  }
  const posted = parts.map((m) => ({ content: m.content === "\u200b" ? "" : m.content, sizes: [...m.attachments.values()].map((a) => a.size) }));
  const check = failed ? { ok: false, reason: `${failed} file(s) not fetched` } : copyCheck({ header: o.header, body: o.body, files: o.files, extras: o.extras, posted, localOnly });
  return { parts, canonical: parts[0]!, check, localFiles };
}
