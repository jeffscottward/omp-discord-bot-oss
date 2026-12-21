/**
 * Smart-home TaHoma RTS blinds UI and interaction handlers extracted from `src/main.ts` (P0-2).
 */
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  type ButtonInteraction,
  type ChatInputCommandInteraction,
} from "discord.js";
import * as rig from "../ops/rigcmds.ts";

export const BLINDS_PREFIX = rig.BLINDS_PREFIX;

/** `/blinds` buttons: open / stop / close / My. customId = blind:<action>:<target>. */
export function blindsRows(target: string): ActionRowBuilder<ButtonBuilder>[] {
  const b = (action: string, label: string, emoji?: string, style = ButtonStyle.Secondary) => {
    const x = new ButtonBuilder().setCustomId(`${rig.BLINDS_PREFIX}${action}:${target}`.slice(0, 100)).setLabel(label).setStyle(style);
    return emoji ? x.setEmoji(emoji) : x;
  };
  return [
    // One-way RTS motors: no position feedback and no % moves, so no position row.
    new ActionRowBuilder<ButtonBuilder>().addComponents(
      b("open", "Open", "⬆️", ButtonStyle.Primary),
      b("stop", "Stop", "⏹️"),
      b("close", "Close", "⬇️", ButtonStyle.Primary),
      b("my", "My", "⭐"),
    ),
  ];
}

export interface BlindsDeps {
  ownerId: string;
  log: (msg: string) => void;
  blindsFn?: typeof rig.blinds;
  blindsActFn?: typeof rig.blindsAct;
  blindsEtaFn?: typeof rig.blindsEta;
}

export async function handleBlindsCommand(
  i: ChatInputCommandInteraction,
  deps: Pick<BlindsDeps, "blindsFn"> = {},
): Promise<void> {
  await i.deferReply();
  const target = (i.options.getString("blind") ?? "all").trim() || "all";
  const blinds = deps.blindsFn ?? rig.blinds;
  const text = await blinds().catch((e) => `❌ ${(e as Error).message.split("\n")[0]}`);
  await i.editReply({ content: `${text}\n🎯 Buttons act on: **${target}**`, components: blindsRows(target), allowedMentions: { parse: [] } });
}

export async function handleBlindsButton(i: ButtonInteraction, deps: BlindsDeps): Promise<void> {
  if (i.user.id !== deps.ownerId) return;
  const [action = "", ...rest] = i.customId.slice(rig.BLINDS_PREFIX.length).split(":");
  const target = rest.join(":");
  const blinds = deps.blindsFn ?? rig.blinds;
  const blindsAct = deps.blindsActFn ?? rig.blindsAct;
  const blindsEta = deps.blindsEtaFn ?? rig.blindsEta;
  await i.deferUpdate();
  const head = `${await blinds()}\n🎯 Buttons act on: **${target}**`;
  // Signals do not always get through the walls, so open/close are sent 3x and checked.
  const reps = action === "open" || action === "close" ? " 3×" : "";
  await i.editReply({
    content: `${head}\n⏳ Sending **${action}**${reps} and waiting for the box (~${blindsEta(action)} s)…`,
    components: [],
    allowedMentions: { parse: [] },
  });
  const result = await blindsAct(action, target);
  deps.log(`/blinds ${action} ${target}: ${result}`);
  const note = "\n📻 One-way radio: the box can't see whether a blind moved. If one didn't, press again.";
  await i.editReply({ content: `${head}\n${result}${note}`, components: blindsRows(target), allowedMentions: { parse: [] } });
}
