/**
 * Secret-drop / secret-pickup Discord message lifecycle helpers and `/post` reply formatter.
 *
 * Extracted from `src/main.ts` with explicit dependency injection so every branch is unit-testable.
 */
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { promisify } from "node:util";
import { ActionRowBuilder, ButtonBuilder, ButtonStyle, type Message } from "discord.js";
import type { AskQuestion } from "../ask/ask.ts";
import { editReopening, errorCode, goneOrRetry, THREAD_ARCHIVED } from "../ask/buttonjanitor.ts";
import { dropCardCommands, type DropOutcome } from "../board/dropcards.ts";
import { parseCards } from "../board/queued.ts";
import type { PostResult } from "../http.ts";
import { SECRET_DROP_PATH, type Drop, type Pickup, type SecretCloseResult, type SecretDrops, type SecretKind, type SecretPickups } from "../security/secretdrop.ts";
import { addSecretForm, deleteLeftoverSecretForms, readSecretForms, removeSecretForm, type SecretForm, secretFormDone } from "../security/secretforms.ts";

export type { DropOutcome };
const execFileAsync = promisify(execFile);

export interface PickupMessageRef {
  id: string;
  name: string;
  chars: number;
  copies?: number;
  channelId?: string;
  messageId?: string;
}

export interface CopiedPickupRef {
  id: string;
  name: string;
  email?: string;
  note?: string;
  expiresAt: number;
  copies: number;
  state: string;
  channelId?: string;
  messageId?: string;
}

export interface PickupChannelLike {
  setArchived?: (archived: boolean, reason?: string) => Promise<unknown>;
  messages: {
    edit: (id: string, body: { content: string; components: ActionRowBuilder<ButtonBuilder>[] }) => Promise<unknown>;
    delete: (id: string) => Promise<unknown>;
    fetch: (id: string) => Promise<{ edit: (body: { content: string; components: ActionRowBuilder<ButtonBuilder>[] }) => Promise<unknown> } | null>;
  };
}

/** Run a Discord message mutation, temporarily unarchiving the thread on Discord 50083. Non-50083 errors rethrow. */
async function withReopenableThread(ch: PickupChannelLike, fn: () => Promise<unknown>): Promise<void> {
  try {
    await fn();
    return;
  } catch (e) {
    if (errorCode(e) !== THREAD_ARCHIVED || !ch.setArchived) throw e;
  }
  await ch.setArchived(false, "secret form cleanup");
  try {
    await fn();
  } finally {
    await ch.setArchived(true, "secret form cleanup").catch(() => {});
  }
}

export interface PickupMessageDeps {
  secretFormsFile: string;
  secretDropOrigin: string;
  privateChannel: (channelId: string) => Promise<PickupChannelLike | null | undefined>;
  log: (msg: string) => void;
  now?: () => number;
  removeSecretFormFn?: typeof removeSecretForm;
}

export async function finishDropMessage(
  d: Drop,
  outcome: DropOutcome,
  deps: PickupMessageDeps,
): Promise<boolean> {
  if (!d.messageId || !d.channelId) return false;
  secretFormDone(deps.secretFormsFile, d.messageId, deps.log);
  const ch = await deps.privateChannel(d.channelId).catch(() => null);
  if (!ch) return false;
  const removeForm = deps.removeSecretFormFn ?? removeSecretForm;
  try {
    if (outcome !== "expired") {
      await withReopenableThread(ch, () =>
        ch.messages.edit(d.messageId!, {
          content: outcome === "received"
            ? `🔐 Received **${d.name}** (${d.chars} characters). Saved on the rig (0600).`
            : `✅ **${d.name}**: the sign-in is done. This form is closed; nothing was saved.`,
          components: [],
        }),
      );
    } else {
      await withReopenableThread(ch, () => ch.messages.delete(d.messageId!));
    }
    removeForm(deps.secretFormsFile, d.messageId, deps.log);
    return true;
  } catch (e) {
    deps.log(`secret-drop message ${outcome}: ${(e as Error).message}`);
    if (goneOrRetry(e) === "gone") removeForm(deps.secretFormsFile, d.messageId, deps.log);
    return false;
  }
}

export function createPickupEditQueue(): {
  enqueue: (id: string, fn: () => Promise<void>) => Promise<void>;
  pendingCount: () => number;
} {
  const pickupEdits = new Map<string, Promise<void>>();
  return {
    enqueue(id, fn) {
      const prev = pickupEdits.get(id) ?? Promise.resolve();
      const next = prev.catch(() => {}).then(fn);
      pickupEdits.set(id, next);
      const cleanup = () => {
        if (pickupEdits.get(id) === next) pickupEdits.delete(id);
      };
      next.then(cleanup, cleanup);
      return next;
    },
    pendingCount: () => pickupEdits.size,
  };
}

export async function updatePickupCopiedMessage(p: CopiedPickupRef, deps: PickupMessageDeps): Promise<void> {
  const now = deps.now ?? Date.now;
  if (!p.channelId || !p.messageId || !deps.secretDropOrigin || p.state !== "waiting" || now() >= p.expiresAt) return;
  try {
    const ch = await deps.privateChannel(p.channelId);
    if (p.state !== "waiting" || now() >= p.expiresAt) return;
    const m = await ch?.messages.fetch(p.messageId).catch(() => null);
    if (!m || p.state !== "waiting" || now() >= p.expiresAt) return;
    const nowMs = now();
    const url = `${deps.secretDropOrigin}${SECRET_DROP_PATH}/pickup/${p.id}`;
    const mins = Math.max(1, Math.round((p.expiresAt - nowMs) / 60_000));
    const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel(`Open copy page (${mins} min)`).setEmoji("🔐").setURL(url),
    );
    const emailPart = p.email ? ` (Account: **${p.email}**)` : "";
    const notePart = p.note ? `\n⚠️ ${p.note}` : "";
    const expTs = Math.floor(p.expiresAt / 1000);
    await m.edit({
      content: `🔐 **Secret ready to copy: ${p.name}**${emailPart}\nTailnet pickup (reusable until <t:${expTs}:t>, or tap Clear now): ${url}${notePart}\n_Copied ${p.copies}x · link stays active until <t:${expTs}:t>_`,
      components: [row],
    });
  } catch (e) {
    deps.log(`secret-pickup message copied update: ${(e as Error).message}`);
  }
}

export async function finishPickupMessage(
  p: PickupMessageRef,
  outcome: "cleared" | "expired" | "closed",
  deps: PickupMessageDeps,
): Promise<void> {
  if (!p.channelId || !p.messageId) return;
  const removeForm = deps.removeSecretFormFn ?? removeSecretForm;
  try {
    const ch = await deps.privateChannel(p.channelId);
    // Card ux-audit-f: if channel lookup returns null (transient/gateway not ready), keep the form listed for buttonJanitor.
    if (!ch) return;
    const m = await ch.messages.fetch(p.messageId);
    if (!m) {
      removeForm(deps.secretFormsFile, p.messageId, deps.log);
      return;
    }
    const body =
      outcome === "cleared"
        ? {
            content: `🔐 Cleared **${p.name}** (${p.chars} chars${p.copies ? `, copied ${p.copies}x` : ""}). Pickup link removed.`,
            components: [],
          }
        : outcome === "closed"
        ? { content: `✅ **${p.name}**: the sign-in is done. The copy page is closed and its value is wiped.`, components: [] }
        : {
            content: `🔐 Expired **${p.name}** (${p.chars} chars). Pickup link removed.`,
            components: [],
          };
    await withReopenableThread(ch, () => m.edit(body));
    removeForm(deps.secretFormsFile, p.messageId, deps.log);
  } catch (e) {
    deps.log(`secret-pickup message ${outcome}: ${(e as Error).message}`);
    // Only drop from secret-forms.json when Discord confirms the channel/message is gone; transient errors stay for buttonJanitor.
    if (goneOrRetry(e) === "gone") removeForm(deps.secretFormsFile, p.messageId, deps.log);
  }
}

export interface PostResultSink {
  messages: Array<Pick<Message, "id" | "url"> & { attachments: { values(): Iterable<{ name: string; url: string }> } }>;
  asks: { setId: string; questions: AskQuestion[]; menus: Array<Pick<Message, "url"> | undefined> }[];
  already?: PostResult["alreadyAnswered"];
  stillOpen?: PostResult["stillOpen"];
  decided?: PostResult["decided"];
  textIds?: string[];
}

/** `/post` reply body (owner 2026-10-23, Discord UX item 1). */
export function formatPostResult(sink: PostResultSink, stillOpenHint: string): PostResult {
  const first = sink.messages[0];
  if (!first && sink.stillOpen?.length) {
    return { id: "", url: "", messages: [], attachments: [], stillOpen: sink.stillOpen, stillOpenHint };
  }
  if (!first) throw new Error("nothing was posted");
  return {
    id: first.id,
    url: first.url,
    messages: sink.messages.map((m) => ({ id: m.id, url: m.url })),
    attachments: sink.messages.flatMap((m) => [...m.attachments.values()].map((a) => ({ name: a.name, url: a.url }))),
    ...(sink.textIds ? { textIds: sink.textIds } : {}),
    ...(sink.already?.length ? { alreadyAnswered: sink.already } : {}),
    ...(sink.stillOpen?.length ? { stillOpen: sink.stillOpen, stillOpenHint } : {}),
    ...(sink.decided?.length ? { decided: sink.decided } : {}),
    ...(sink.asks.length
      ? {
          asks: sink.asks.map((a) => ({
            setId: a.setId,
            questions: a.questions.map((q, qi) => ({ id: q.id, question: q.question, url: a.menus[qi]?.url ?? "" })),
          })),
        }
      : {}),
  };
}

/** Tailnet origin of the secret form (same host as the dashboard: tailnet-only HTTPS, not the Funnel port). */
export function resolveSecretDropOrigin(dashboardBaseUrl: string | undefined): string {
  try {
    return dashboardBaseUrl ? new URL(dashboardBaseUrl).origin : "";
  } catch {
    return "";
  }
}

export interface ClearDropCardsDeps {
  itemsFile: string;
  mcBin: string;
  queuedBy: string;
  log: (msg: string) => void;
  onCleared?: () => void;
  execMcFn?: (argv: string[], env: NodeJS.ProcessEnv) => Promise<unknown>;
}

/** A received, closed or expired secret form clears the tracker cards waiting on its message. */
export async function clearDropCards(
  d: Pick<Drop, "name" | "messageId">,
  outcome: DropOutcome,
  deps: ClearDropCardsDeps,
): Promise<void> {
  if (!d.messageId) return;
  try {
    const { MC_AUTO: _auto, ...base } = process.env;
    const env = { ...base, MC_BY: deps.queuedBy };
    const cmds = dropCardCommands(parseCards(readFileSync(deps.itemsFile, "utf8")), d.messageId, outcome);
    const runMc = deps.execMcFn ?? ((argv, runEnv) => execFileAsync(deps.mcBin, argv, { env: runEnv, timeout: 10_000 }));
    for (const argv of cmds) {
      await runMc(argv, env).catch((e: Error) => deps.log(`secret-drop card: mc ${argv.slice(0, 2).join(" ")} failed: ${e.message.slice(0, 200)}`));
    }
    if (cmds.length) {
      deps.log(`secret-drop: ${outcome} "${d.name}" → cleared ${new Set(cmds.map((c) => c[1])).size} card(s)`);
      deps.onCleared?.();
    }
  } catch (e) {
    deps.log(`secret-drop card update failed: ${(e as Error).message}`);
  }
}

export interface SecretCloseDeps {
  drops: Pick<SecretDrops, "close" | "isLatestExpired">;
  pickups: Pick<SecretPickups, "close">;
  /** The Needs-you rows changed. */
  changed: () => void;
  /** The owner step behind this Discord message is done. */
  stepDone: (messageId: string | undefined) => void;
  clearCards: (d: Pick<Drop, "name" | "messageId">) => Promise<void>;
  /** Close the "still want to give this secret?" menu of this form name; returns the message ids of the closed menus. */
  formDone: (name: string) => Promise<string[]>;
  finishDrop: (d: Drop) => Promise<unknown>;
  finishPickup: (p: Omit<Pickup, "value">) => void;
  log: (msg: string) => void;
}

/**
 * Card secret-rows-close-on-success (owner 2026-12-28): the job that posted a form or copy page closes it by id when its
 * sign-in is verified. It wipes the value, removes the Needs-you row and marks the Discord message done. The result never
 * holds a value. Closing twice is fine (`already`). null: the bot does not know this id.
 */
export function closeSecret(kind: SecretKind, id: string, deps: SecretCloseDeps): SecretCloseResult | null {
  const drop = kind === "drop" ? deps.drops.close(id) : null;
  const pickup = kind === "pickup" ? deps.pickups.close(id) : null;
  const r = drop ?? pickup;
  if (!r) return null;
  const item = drop ? drop.drop : pickup!.pickup;
  if (!r.already) {
    deps.changed();
    if (drop) void deps.finishDrop(drop.drop);
    else deps.finishPickup(pickup!.pickup);
    deps.log(`secret-${kind}: closed "${item.name}" (its sign-in is done)`);
  }
  // A copy page that expired or was cleared can still have a card that waits on it.
  if (!r.already || pickup) {
    void deps.clearCards(item);
    deps.stepDone(item.messageId);
  }
  if (drop?.drop.state === "expired") void closeExpiredQuestion(drop.drop, deps).catch((e: Error) => deps.log(`expired form menu: ${e.message}`));
  return { id: item.id, state: item.state, already: r.already };
}

/** The menu can still be on its way to Discord (`asked`), and a later form of the same name owns the menu of that name. */
async function closeExpiredQuestion(d: Drop, deps: SecretCloseDeps): Promise<void> {
  await d.asked;
  if (!deps.drops.isLatestExpired(d)) return;
  for (const messageId of await deps.formDone(d.name)) await deps.clearCards({ name: d.name, messageId });
}

/**
 * On startup, before cleanupLeftoverSecretForms: forms that ended before this start can still be closed by id. Those the
 * restart itself ended are asked again (copy pages carry no name); those in `expiredFile` were asked when they expired.
 */
export function recallSecretForms(o: { drops: SecretDrops; formsFile: string; expiredFile: string; ask: (f: SecretForm & { name: string }) => Promise<unknown>; log: (msg: string) => void }): void {
  const recall = (f: SecretForm) => (f.id && f.name ? o.drops.recall({ id: f.id, name: f.name, channelId: f.channelId, messageId: f.messageId }) : null);
  readSecretForms(o.expiredFile).forEach(recall);
  for (const f of readSecretForms(o.formsFile)) {
    if (!f.name) continue;
    const asked = o.ask({ ...f, name: f.name });
    const d = recall(f);
    if (d) {
      d.asked = asked;
      addSecretForm(o.expiredFile, f, o.log);
    }
    secretFormDone(o.formsFile, f.messageId, o.log);
  }
}

export interface LeftoverSecretFormsDeps {
  secretFormsFile: string;
  privateChannel: (channelId: string) => Promise<(PickupChannelLike & { isThread?: () => boolean }) | null | undefined>;
  log: (msg: string) => void;
}

/** On startup, delete secret-drop form messages left over from before the restart (their memory links expired). */
export async function cleanupLeftoverSecretForms(deps: LeftoverSecretFormsDeps): Promise<void> {
  await deleteLeftoverSecretForms(
    deps.secretFormsFile,
    async (f) => {
      const ch = await deps.privateChannel(f.channelId);
      if (!ch) return false;
      return editReopening(
        ch.isThread?.() ? ch : {},
        () =>
          ch.messages.delete(f.messageId).catch((e: unknown) => {
            if (goneOrRetry(e) === "gone") return;
            throw e;
          }),
        (m) => deps.log(`secret-drop leftover delete ${f.messageId}: ${m}`),
      );
    },
    deps.log,
  );
}
