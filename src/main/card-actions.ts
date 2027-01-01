/**
 * Discord card destroy, retry, and stop button handlers.
 *
 * Extracted from `src/main.ts` with explicit dependency injection so every branch is unit-testable.
 */
import { join } from "node:path";
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  MessageFlags,
  type ButtonInteraction,
} from "discord.js";
import type { OwnerTurnState } from "../board/queuestate.ts";
import type { CardDestroyResult } from "../security/shortcut.ts";

export const CARD_DESTROY_PREFIX = "carddestroy:";
export const CARD_DESTROY_OK_PREFIX = "carddestroyok:";
export const CARD_DESTROY_NO_PREFIX = "carddestroyno:";

export const CARD_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export interface McDestroyDeps {
  mcBin?: string;
  onDestroyed?: () => void;
  spawnCmd?: (argv: string[]) => Promise<{ exitCode: number | null; out: string; err: string }>;
}

export async function runMcDestroy(
  card: string,
  reason: string,
  deps: McDestroyDeps = {},
): Promise<CardDestroyResult> {
  if (!CARD_ID_RE.test(card)) return { ok: false, card, message: "Bad card id." };
  const mcBin = deps.mcBin ?? join(import.meta.dir, "..", "..", "kit", "bin", "mc");
  const argv = [mcBin, "destroy", card, "--yes", "--json", "--reason", reason.slice(0, 200)];
  let exitCode: number | null;
  let out: string;
  let err: string;
  if (deps.spawnCmd) {
    ({ exitCode, out, err } = await deps.spawnCmd(argv));
  } else {
    const p = Bun.spawn(argv, { stdout: "pipe", stderr: "pipe", stdin: "ignore" });
    const kill = setTimeout(() => p.kill(), 60_000);
    [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]).finally(() =>
      clearTimeout(kill),
    );
    exitCode = p.exitCode;
  }
  const line = out.trim().split("\n").pop() ?? "";
  try {
    const j = JSON.parse(line) as { ok?: boolean; card?: string; title?: string; cleaned?: Record<string, unknown>; error?: string };
    if (j.ok) {
      deps.onDestroyed?.();
      return {
        ok: true,
        card: j.card || card,
        title: j.title,
        cleaned: j.cleaned,
        message: `Destroyed ${j.card || card}${j.title ? `: ${j.title}` : ""}`,
      };
    }
    return { ok: false, card, message: j.error || err.trim() || `mc destroy exit ${exitCode}` };
  } catch {
    return { ok: false, card, message: (err.trim() || line || `mc destroy exit ${exitCode}`).slice(0, 200) };
  }
}

export function cardDestroyRow(cardId: string, done = false): ActionRowBuilder<ButtonBuilder> {
  const safeId = cardId.slice(0, 86);
  return new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(`${CARD_DESTROY_PREFIX}${safeId}`)
      .setLabel(done ? "Destroyed" : "Destroy")
      .setEmoji("🗑️")
      .setStyle(ButtonStyle.Danger)
      .setDisabled(done),
  );
}

export function replaceDestroyRow(
  i: Pick<ButtonInteraction, "message">,
  nextRow: ActionRowBuilder<ButtonBuilder>,
): Array<ActionRowBuilder<ButtonBuilder> | ButtonInteraction["message"]["components"][number]> {
  const rows = i.message.components ?? [];
  let replaced = false;
  const out = rows.map((row) => {
    const comps = "components" in row ? row.components : [];
    const hasDestroy = comps.some(
      (c) =>
        "customId" in c &&
        typeof c.customId === "string" &&
        [CARD_DESTROY_PREFIX, CARD_DESTROY_OK_PREFIX, CARD_DESTROY_NO_PREFIX].some((p) => c.customId!.startsWith(p)),
    );
    if (hasDestroy) {
      replaced = true;
      return nextRow;
    }
    return row;
  });
  return replaced ? out : [...out, nextRow];
}

export interface CardDestroyButtonDeps {
  ownerId: string;
  botUserId: string | undefined;
  destroyCard: (card: string, reason: string) => Promise<CardDestroyResult>;
}

export async function handleCardDestroyButton(i: ButtonInteraction, deps: CardDestroyButtonDeps): Promise<void> {
  if (i.user.id !== deps.ownerId || i.message.author.id !== deps.botUserId) {
    await i.reply({ content: "Only the owner can destroy a card.", flags: MessageFlags.Ephemeral });
    return;
  }
  const colonIdx = i.customId.indexOf(":");
  const id = colonIdx >= 0 ? i.customId.slice(colonIdx + 1) : "";
  if (!CARD_ID_RE.test(id) || id.length > 86) {
    await i.reply({ content: "Invalid card ID.", flags: MessageFlags.Ephemeral });
    return;
  }
  if (i.customId.startsWith(CARD_DESTROY_NO_PREFIX)) {
    await i.update({ components: replaceDestroyRow(i, cardDestroyRow(id)) as never });
    return;
  }
  if (i.customId.startsWith(CARD_DESTROY_PREFIX)) {
    const confirm = new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder().setCustomId(`${CARD_DESTROY_OK_PREFIX}${id}`).setLabel("Confirm destroy?").setEmoji("🗑️").setStyle(ButtonStyle.Danger),
      new ButtonBuilder().setCustomId(`${CARD_DESTROY_NO_PREFIX}${id}`).setLabel("Cancel").setStyle(ButtonStyle.Secondary),
    );
    await i.update({ components: replaceDestroyRow(i, confirm) as never });
    return;
  }
  if (!i.customId.startsWith(CARD_DESTROY_OK_PREFIX)) {
    await i.reply({ content: "Invalid card ID.", flags: MessageFlags.Ephemeral });
    return;
  }
  await i.deferUpdate().catch(() => {});
  const res = await deps.destroyCard(id, "Destroyed from Discord button");
  if (res.ok) {
    // Card ux-audit-f: destroying the card closes its ask set and strips its buttons; never restore stale pre-destroy rows.
    await i.editReply({ components: [cardDestroyRow(id, true)] as never }).catch(() => {});
    await i.followUp({ content: `🗑️ ${res.message}`, flags: MessageFlags.Ephemeral }).catch(() => {});
  } else {
    await i.editReply({ components: replaceDestroyRow(i, cardDestroyRow(id)) as never }).catch(() => {});
    await i.followUp({ content: `⚠️ Destroy failed: ${res.message.slice(0, 1800)}`, flags: MessageFlags.Ephemeral }).catch(() => {});
  }
}

/**
 * A button that runs its saved entry one time (SavedMap.take). The message shows at once that the tap counts; the buttons
 * go when the work was handed over. False: the entry is gone.
 */
export async function runTaken<V>(
  i: Pick<ButtonInteraction, "update" | "reply"> & { message: { content: string } },
  take: (work: (v: V) => Promise<void>) => Promise<"done" | "busy" | "gone">,
  text: { doing: string; done: string },
  work: (v: V) => Promise<void>,
): Promise<boolean> {
  const before = i.message.content;
  // Only texts: a failed edit does not change what ran, and src/ask/tapguard.ts has logged it.
  const show = (body: { content: string; components?: [] }) => i.update({ ...body, content: body.content.slice(0, 2000) }).catch(() => {});
  const r = await take(async (v) => {
    await show({ content: text.doing });
    try {
      await work(v);
    } catch (e) {
      await show({ content: before });
      throw e;
    }
  });
  if (r === "busy") await i.reply({ content: "⏳ Your first tap is still being handled.", flags: MessageFlags.Ephemeral });
  if (r === "done") await show({ content: text.done, components: [] });
  return r !== "gone";
}

export interface RetryJobEntry<TMsg, TAtt = unknown> {
  msg: TMsg;
  text: string;
  attachments: TAtt;
  /** Card bot-run-hold-edge-cases: the owner turn that the retry goes on with, and the failed job it runs again. */
  turn?: OwnerTurnState;
  retryOf?: number;
}

export interface RetryButtonDeps<TMsg, TAtt = unknown> {
  ownerId: string;
  sessionPrefix: string;
  /** Run the entry one time; it leaves after the run was handed over (SavedMap.take). */
  takeJob: (id: string, run: (job: RetryJobEntry<TMsg, TAtt>) => Promise<void>) => Promise<"done" | "busy" | "gone">;
  onRetry: (job: RetryJobEntry<TMsg, TAtt>) => Promise<void>;
}

export async function handleRetryButton<TMsg, TAtt = unknown>(
  i: ButtonInteraction,
  deps: RetryButtonDeps<TMsg, TAtt>,
): Promise<void> {
  if (i.user.id !== deps.ownerId) {
    await i.reply({ content: "Only the owner can retry.", flags: MessageFlags.Ephemeral });
    return;
  }
  const id = i.customId.slice(`${deps.sessionPrefix}retry:`.length);
  const text = { doing: `${i.message.content}\n-# ⏳ Retrying…`, done: `${i.message.content}\n-# 🔁 Retrying…` };
  if (!(await runTaken<RetryJobEntry<TMsg, TAtt>>(i, (work) => deps.takeJob(id, work), text, deps.onRetry))) {
    await i.update({ components: [] }).catch(() => {});
    await i
      .followUp({
        content: "This retry is no longer available (it already ran, its message is gone, or it is older than 7 days). Send the message again if needed.",
        flags: MessageFlags.Ephemeral,
      })
      .catch(() => {});
  }
}

export interface StopButtonDeps {
  ownerId: string;
  botUserId: string | undefined;
  stopPrefix: string;
  cancelQueued: (id: number) => boolean;
  jobKeys: ReadonlyMap<number, string>;
  stopRun: (key: string) => boolean;
}

export async function handleStopButton(i: ButtonInteraction, deps: StopButtonDeps): Promise<void> {
  if (i.user.id !== deps.ownerId || i.message.author.id !== deps.botUserId) {
    await i.reply({ content: "Only the owner can stop a job.", flags: MessageFlags.Ephemeral });
    return;
  }
  const rawId = i.customId.slice(deps.stopPrefix.length);
  const id = /^\d+$/.test(rawId) ? Number(rawId) : NaN;
  if (Number.isFinite(id) && deps.cancelQueued(id)) {
    await i.update({ content: "🛑 Cancelled before it started.", components: [] });
    return;
  }
  const key = deps.jobKeys.get(id);
  if (key && deps.stopRun(key)) {
    await i.update({ content: "🛑 Stopping…", components: [] });
    return;
  }
  await i.update({ components: [] }).catch(() => {});
  await i.followUp({ content: "That job already finished.", flags: MessageFlags.Ephemeral }).catch(() => {});
}
