// Voice messages → text (owner request 2026-10-13): transcribed locally with Cohere Transcribe 2.0
// (scripts/whisper_server.py), shown in the thread, and used as the owner's typed message. There is no second engine
// (owner 2026-12-28, card remove-whisper-backup).
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect } from "node:net";

/** How long to wait for a speech server that is down: a restart takes 20 s (RestartSec) plus the model load. */
const SERVER_WAIT_MS = 60_000;

/** The server gave no reply: no socket, connection refused, or it stopped during the request. */
class ServerDown extends Error {}

export function isVoice(a: { name: string; contentType?: string | null }): boolean {
  return /^audio\//.test(a.contentType ?? "") || /\.(ogg|oga|opus|m4a|mp3|wav)$/i.test(a.name);
}

/** Download a Discord CDN audio file and transcribe it. Returns "" when nothing was heard. */
export async function transcribe(url: string): Promise<string> {
  const u = new URL(url);
  if (u.protocol !== "https:" || !["cdn.discordapp.com", "media.discordapp.net"].includes(u.hostname)) throw new Error("not a Discord CDN URL");
  const r = await fetch(u, { signal: AbortSignal.timeout(30_000) });
  if (!r.ok) throw new Error(`download failed (${r.status})`);
  const dir = mkdtempSync(join(tmpdir(), "voice-"));
  const file = join(dir, "voice");
  writeFileSync(file, Buffer.from(await r.arrayBuffer()));
  try {
    return await transcribeFile(file);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Transcribe a local audio file (anything ffmpeg reads). The caller owns the file and must delete
 * it: no audio is kept after this returns. Returns "" when nothing was heard. Waits up to `waitMs` for a
 * server that is down (service restart), counted from the first failed try, so a stop late in a long request gets
 * the full wait too. An error that the server reports is not tried again.
 */
export async function transcribeFile(file: string, waitMs = SERVER_WAIT_MS): Promise<string> {
  let deadline: number | null = null;
  for (;;) {
    try {
      return await viaServer(file);
    } catch (e) {
      if (!(e instanceof ServerDown)) throw e;
      deadline ??= Date.now() + waitMs;
      if (Date.now() >= deadline) throw e;
      await Bun.sleep(Math.min(1000, Math.max(0, deadline - Date.now())));
    }
  }
}

function viaServer(file: string): Promise<string> {
  return new Promise((resolve, reject) => {
    // Read on each call, so a test can point XDG_RUNTIME_DIR away from the live server's socket.
    const sock = connect(join(process.env.XDG_RUNTIME_DIR ?? "/tmp", "omp-whisper.sock"));
    let buf = "";
    // 5 min: a long voice note on the CPU can be slow.
    sock.setTimeout(5 * 60_000, () => sock.destroy(new Error("speech server timeout")));
    sock.on("connect", () => sock.write(`${file}\n`));
    sock.on("data", (d) => (buf += d));
    sock.on("error", (e: NodeJS.ErrnoException) =>
      reject(e.code ? new ServerDown(`speech server (omp-whisper.service) is down: ${e.code}`) : e));
    sock.on("close", () => {
      // The server ends each reply with a newline. Without it, the server stopped before or during the reply.
      if (!buf.endsWith("\n")) return reject(new ServerDown("speech server (omp-whisper.service) stopped without a full reply"));
      try {
        const r: { text?: string; error?: string } = JSON.parse(buf);
        r.error === undefined && typeof r.text === "string" ? resolve(r.text) : reject(new Error(`transcription failed: ${r.error ?? "bad reply"}`));
      } catch (e) {
        reject(e);
      }
    });
  });
}
