/**
 * Card secret-rows-close-on-success: `--close <id>` of scripts/secret-drop.ts and scripts/secret-pickup.ts. The job that
 * posted the form or copy page runs it when the sign-in is verified; it prints the state only, never a value.
 */
import type { SecretKind } from "./secretdrop.ts";

/** The id after `--close`; null: no `--close`. Throws on a bad id or on any other argument. */
export function parseCloseArg(args: readonly string[]): string | null {
  const i = args.indexOf("--close");
  if (i < 0) return null;
  const id = args[i + 1];
  if (!id || !/^[\w-]{20,64}$/.test(id)) throw new Error("--close needs the id that was printed when the link was posted");
  if (args.length !== 2) throw new Error("--close <id> takes no other option");
  return id;
}

/** The command a job runs later to close what it posted. */
export const closeCommand = (script: string, id: string): string => `bun ${script} --close ${id}`;

/** Runs the close call; returns the exit code. */
export async function runClose(kind: SecretKind, id: string, port: number): Promise<number> {
  const tag = `secret-${kind}`;
  try {
    const r = await globalThis.fetch(`http://127.0.0.1:${port}/${tag}/${id}/close`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    const j = (await r.json().catch(() => null)) as { ok?: boolean; already?: boolean; state?: string; error?: string } | null;
    if (r.ok && j?.ok) {
      console.log(j.already ? `✅ Already closed (${j.state}).` : "✅ Closed: the row is gone from Needs you and the link no longer works.");
      return 0;
    }
    console.error(`${tag}: ${r.status === 404 ? "the bot does not know this id (wrong id, or a bot restart already removed the link)" : (j?.error ?? `HTTP ${r.status}`)}`);
  } catch (e) {
    console.error(`${tag}: bot loopback unreachable (${(e as Error).message})`);
  }
  return 1;
}
