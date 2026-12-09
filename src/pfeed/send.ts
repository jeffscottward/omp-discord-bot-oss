/**
 * Reply sending for the personal feed (card personal-email-feed). Runs only after the owner's separate 📤 Send
 * tap. Headers go in a 0600 draft file read by `neomutt -H` (never `-e`, which runs muttrc commands); every
 * header value is validated first.
 */
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const NEOMUTT = process.env.PFEED_NEOMUTT ?? "/usr/bin/neomutt";

const ADDR = /^[A-Za-z0-9.!#$%&'*+/=?^_{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;
/** RFC 5322 msg-id with no quotes, backslash, backtick, semicolon, spaces or angle brackets inside. */
const MSGID = /^<[A-Za-z0-9!#$%&'*+/=?^_{|}~.-]+@[A-Za-z0-9!#$%&'*+/=?^_{|}~.\[\]:-]+>$/;

export function validAddress(a: string): boolean {
  return a.length <= 254 && ADDR.test(a);
}

export function validMessageId(id: string | null | undefined): id is string {
  return !!id && id.length <= 300 && MSGID.test(id) && !/['`;\\]/.test(id);
}

const clean = (s: string) => s.replace(/[\r\n\t\u0000-\u001f\u007f]+/g, " ").trim();

export interface OutMail {
  to: string;
  subject: string;
  inReplyTo: string | null;
  body: string;
}

/** The draft file content. Throws when the recipient is not exactly one valid address. */
export function draftFile(m: OutMail): string {
  const to = clean(m.to);
  if (!validAddress(to)) throw new Error("recipient is not one valid address");
  const subject = clean(m.subject).slice(0, 250);
  const lines = [`To: ${to}`, `Subject: ${subject}`];
  if (validMessageId(m.inReplyTo)) lines.push(`In-Reply-To: ${m.inReplyTo}`, `References: ${m.inReplyTo}`);
  return `${lines.join("\n")}\n\n${m.body.replace(/\r\n?/g, "\n")}\n`;
}

export function replySubject(subject: string): string {
  const s = clean(subject);
  return /^re:/i.test(s) ? s : `Re: ${s}`;
}

export type SendRunner = (argv: string[], timeoutMs: number) => Promise<{ code: number | null; stderr: string }>;

const spawnSend: SendRunner = (argv, timeoutMs) => {
  const { promise, resolve } = Promise.withResolvers<{ code: number | null; stderr: string }>();
  const p = spawn(argv[0]!, argv.slice(1), { stdio: ["ignore", "ignore", "pipe"] });
  let stderr = "";
  const t = setTimeout(() => p.kill("SIGKILL"), timeoutMs);
  p.stderr.on("data", (d) => (stderr += d));
  p.on("error", (e) => (stderr += String(e)));
  p.on("close", (code) => {
    clearTimeout(t);
    resolve({ code, stderr: stderr.slice(-300) });
  });
  return promise;
};

/** Send one reply. Returns the neomutt exit code (0 = handed to SMTP). */
export async function sendReply(m: OutMail, run: SendRunner = spawnSend): Promise<{ ok: boolean; code: number | null }> {
  const content = draftFile(m);
  const dir = mkdtempSync(join(tmpdir(), "pfeed-send-"));
  const file = join(dir, "draft.eml");
  try {
    writeFileSync(file, content, { mode: 0o600 });
    const r = await run([NEOMUTT, "-H", file], 60_000);
    return { ok: r.code === 0, code: r.code };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
