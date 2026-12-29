/**
 * Owner 2026-11-09: secret drops live only in memory, so a bot restart kills every open form link. The form messages
 * are listed in a small state file; on the next start the bot deletes the ones left over (their links no longer work).
 *
 * No Discord client and no global state here: the state-file path and the "delete one message" function are passed
 * in, so test/secretforms.test.ts covers the startup-delete path without Discord.
 */
import { readFileSync, renameSync, writeFileSync } from "node:fs";

/** `name`, `card`, `id`: secret forms only (not copy pages), so a form lost by a restart is asked again and can be closed. */
export type SecretForm = { channelId: string; messageId: string; name?: string; card?: string; id?: string };

/** The state file keeps only the newest entries. */
export const SECRET_FORMS_CAP = 200;

/** The listed form messages. A missing file, broken JSON or a non-array value gives an empty list. */
export function readSecretForms(file: string): SecretForm[] {
  try {
    const v: unknown = JSON.parse(readFileSync(file, "utf8"));
    return Array.isArray(v) ? v.filter((x): x is SecretForm => !!x && typeof x === "object" && "channelId" in x && "messageId" in x) : [];
  } catch {
    return [];
  }
}

/** Atomic write (tmp + rename) of the last SECRET_FORMS_CAP entries. A failure is logged, never thrown. */
export function saveSecretForms(file: string, list: SecretForm[], log: (msg: string) => void = () => {}): void {
  try {
    writeFileSync(`${file}.tmp`, JSON.stringify(list.slice(-SECRET_FORMS_CAP)));
    renameSync(`${file}.tmp`, file);
  } catch (e) {
    log(`secret-forms state: ${(e as Error).message}`);
  }
}

/** A form message was posted. */
export function addSecretForm(file: string, form: SecretForm, log?: (msg: string) => void): void {
  saveSecretForms(file, [...readSecretForms(file), form], log);
}

/** The form is done, but its message is not edited yet: a restart cleans the message up and does not ask again. */
export function secretFormDone(file: string, messageId: string, log?: (msg: string) => void): void {
  const list = readSecretForms(file);
  if (!list.some((f) => f.messageId === messageId && f.name)) return;
  saveSecretForms(file, list.map((f) => (f.messageId === messageId ? { channelId: f.channelId, messageId } : f)), log);
}

/** A form message was used (it became the receipt) or it expired (it was deleted). */
export function removeSecretForm(file: string, messageId: string, log?: (msg: string) => void): void {
  saveSecretForms(file, readSecretForms(file).filter((f) => f.messageId !== messageId), log);
}

/**
 * Startup: delete the form messages left from before the restart.
 * The state file is emptied before the first delete (and before the first await), so a crash mid-way does not delete
 * twice. `deleteOne` resolves true when the message was deleted (or is already gone); false or a throw (channel lookup
 * or delete failed) is not counted and does not stop the run. Card ux-button-janitor: those failed forms are listed
 * again after the run (with any form posted meanwhile), so the hourly button janitor still sees them.
 * An empty list makes no delete call and no file write, and returns null.
 */
export async function deleteLeftoverSecretForms(
  file: string,
  deleteOne: (form: SecretForm) => Promise<boolean>,
  log: (msg: string) => void = () => {},
): Promise<{ deleted: number; total: number; failed: SecretForm[] } | null> {
  const left = readSecretForms(file);
  if (!left.length) return null;
  saveSecretForms(file, [], log);
  let deleted = 0;
  const failed: SecretForm[] = [];
  for (const f of left) {
    try {
      if (await deleteOne(f)) deleted++;
      else failed.push(f);
    } catch {
      // one failed lookup or delete: go on with the next message
      failed.push(f);
    }
  }
  if (failed.length) {
    // Deduplicated: when the first save failed, the file still lists them.
    const now = readSecretForms(file);
    saveSecretForms(file, [...failed.filter((f) => !now.some((n) => n.messageId === f.messageId)), ...now], log);
  }
  log(`secret-drop: deleted ${deleted} of ${left.length} form message(s) left from before the restart`);
  return { deleted, total: left.length, failed };
}
