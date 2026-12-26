/**
 * Slash command catalog, `/help`, `/models` two-tier picker, `/restart` confirmation,
 * and stat/rig slash command router extracted from `src/main.ts` (P0-2).
 */
import {
  ActionRowBuilder,
  ApplicationCommandOptionType,
  ButtonBuilder,
  ButtonStyle,
  MessageFlags,
  StringSelectMenuBuilder,
  type ApplicationCommandDataResolvable,
  type ButtonInteraction,
  type ChatInputCommandInteraction,
  type StringSelectMenuInteraction,
} from "discord.js";
import { turboLog } from "../core/turbo-log.ts";
import { channelMention } from "../format/mention.ts";
import * as automations from "../ops/automations.ts";
import { setRgb } from "../ops/rgb.ts";
import * as rig from "../ops/rigcmds.ts";
import { rigReport, type StatKind } from "../ops/rigstats.ts";
import * as models from "../providers/models.ts";
import { usageReportMessage } from "../providers/usage.ts";
import { redact } from "../security/redact.ts";
import { handleBlindsCommand } from "./blinds.ts";
import { voiceChangeMenu, voiceStatus } from "./voice-helpers.ts";

export { BLINDS_PREFIX, handleBlindsButton } from "./blinds.ts"; // the /blinds buttons, with the other command handlers
export const RSVC_PREFIX = "rsvc:";

export const STAT_COMMANDS: (ApplicationCommandDataResolvable & { name: string })[] = [
  { name: "cpu", description: "Rig CPU usage, load, temperature and top programs" },
  { name: "gpu", description: "Rig GPU load, VRAM, temperature, power and top programs" },
  { name: "memory", description: "Rig memory and swap usage and top programs" },
  { name: "stats", description: "Rig CPU, GPU and memory in one report" },
  { name: "usage", description: "AI provider usage limits for every account (like omp usage)" },
  {
    name: "rgb",
    description: "Toggle all rig lights, or set them on or off",
    options: [
      {
        type: ApplicationCommandOptionType.String,
        name: "state",
        description: "on or off (leave empty to toggle)",
        required: false,
        choices: [
          { name: "on", value: "on" },
          { name: "off", value: "off" },
        ],
      },
    ],
  },
  ...(() => {
    const svc = (list: readonly string[], desc: string) => ({
      type: ApplicationCommandOptionType.String as const,
      name: "service",
      description: desc,
      required: true,
      choices: list.map((s) => ({ name: s, value: s })),
    });
    return [
      { name: "services", description: "Status of the bot, radio, IG bot, IBKR monitor, Sunshine and other services" },
      { name: "logs", description: "Last 20 log lines of one service", options: [svc(Object.keys(rig.SERVICES), "Which service")] },
      { name: "disk", description: "Free space per drive and the largest folders in ~" },
      { name: "positions", description: "Open IBKR positions and P&L (read-only)" },
      { name: "restart", description: "Restart one service (asks first)", options: [svc(rig.RESTARTABLE, "Which service")] },
      { name: "panes", description: "Herdr tabs on the rig" },
      { name: "net", description: "Tailscale exit node, egress location, ping to the peer machine" },
      { name: "stream", description: "Sunshine status, monitor power and VRAM leak check" },
      {
        name: "remind",
        description: "Set an Omarchy reminder on the rig, in plain words",
        options: [
          { type: ApplicationCommandOptionType.String as const, name: "what", description: "When and what, e.g. in 2 hours call mom · tomorrow 9am pay rent", required: true, max_length: 300 },
        ],
      },
      { name: "nest", description: "Nest thermostat temperatures and modes" },
      {
        name: "blinds",
        description: "TaHoma blinds: list plus open/stop/close/My buttons",
        options: [{ type: ApplicationCommandOptionType.String as const, name: "blind", description: "Blind or room, e.g. office, living room, master bedroom 2 (default: all)", required: false, max_length: 60 }],
      },
      { name: "radio", description: "Lofi Radio status and recent log" },
      { name: "updates", description: "Pending repo and AUR updates (list only)" },
      { name: "mac", description: "Is the Mac reachable, uptime and battery" },
      { name: "automations", description: "All timers (rig + RemoteVPS): next/last run, result; Run now / Pause / Resume" },
      { name: "pause", description: "Pause all agent work: the queue starts nothing new; fm-spawn and sweeps wait", options: [{ type: ApplicationCommandOptionType.String as const, name: "reason", description: "Why (shown on the boards)", required: false, max_length: 200 }] },
      { name: "resume-work", description: "Resume agent work after /pause and continue the saved sessions" },
    ];
  })(),
  { name: "models", description: "Show or switch the model used in this channel" },
  { name: "model", description: "Show or switch the model used in this channel (same as /models)" },
  {
    name: "alerts",
    description: "Pause or resume owner alerts (#omp-alerts, Needs-you pings, OMP notices); every pause ends by itself",
    options: [
      {
        type: ApplicationCommandOptionType.String,
        name: "action",
        description: "Pause for how long, resume now, or show the state",
        required: true,
        choices: ["1h", "4h", "8h", "24h", "resume", "status"].map((v) => ({ name: /^\d/.test(v) ? `pause ${v}` : v, value: v })),
      },
      { type: ApplicationCommandOptionType.String, name: "reason", description: "Shown on the boards (optional)", required: false },
    ],
  },
  { name: "voice-change", description: "Pick the voice that reads answers aloud (hear samples first)" },
  { name: "voice-status", description: "Show the text-to-speech voice and whether the speech server answers" },
  { name: "help", description: "List the bot's slash commands" },
];

/** `/help` text: every registered command with its description and options. */
export function buildHelpText(
  commandEnabled: (name: string) => boolean,
  sessionCommands: readonly (ApplicationCommandDataResolvable & { name: string })[],
): string {
  const lines = ["📖 **Slash commands**", "———————————"];
  for (const c of STAT_COMMANDS.filter((x) => commandEnabled(x.name))) {
    const opts = "options" in c && Array.isArray(c.options) ? (c.options as { name: string; choices?: { name: string }[] }[]) : [];
    const args = opts.map((o) => ` [${o.name}:${o.choices?.map((x) => x.name).join("|") ?? "…"}]`).join("");
    lines.push(`\`/${c.name}${args}\` · ${"description" in c ? c.description : ""}`);
  }
  for (const c of sessionCommands) lines.push(`\`/${c.name}\` · ${"description" in c ? c.description : ""}`);
  lines.push("`/handoff to:<channel> [note]` · Move this conversation to another channel (also: long-press a message → Apps → Send to another channel)");
  lines.push("", "💬 Anything else: just write a message here.");
  return lines.join("\n");
}

export interface ModelsMenuDeps {
  ownerId: string;
  firstmateChannelId: string;
  unrestrictedChannelIds: readonly string[];
  hasLocalOmp: (channelId: string) => boolean;
  modelOverrides: Pick<models.ModelOverrides, "get" | "set" | "entries">;
  stackThreads: () => Record<string, string | undefined>;
  lookupChannel: (channelId: string) => { parentId?: string | null; name?: string } | undefined;
  log: (msg: string) => void;
}

export function createModelsMenuController(deps: ModelsMenuDeps) {
  const modelsProvider = new Map<string, string>();
  const modelsPage = new Map<string, number>();

  function buildMenu(channelId: string): { content: string; components: ActionRowBuilder<StringSelectMenuBuilder | ButtonBuilder>[] } {
    const def = models.defaultModel();
    if (deps.hasLocalOmp(channelId)) return { content: "📌 This channel is pinned to its own sandboxed model; /models cannot change it.", components: [] };
    if (deps.unrestrictedChannelIds.includes(channelId)) {
      return { content: `📌 This channel is pinned to **${models.UNRESTRICTED_MODEL}** (full tools, no sandbox); /models cannot change it.`, components: [] };
    }
    const cur = deps.modelOverrides.get(channelId);
    const grouped = models.listGrouped();
    const provs = Object.keys(grouped).filter((id) => grouped[id]?.length).slice(0, 25).map((id) => models.providerMeta(id));
    const pick = modelsProvider.get(channelId) ?? models.providerOf(cur ?? def);
    const prov = provs.some((p) => p.id === pick) ? pick : (provs[0]?.id ?? "anthropic");
    const list = grouped[prov] ?? [];
    const { items, page, totalPages } = models.modelPageSlice(list, modelsPage.get(channelId) ?? 0);
    modelsPage.set(channelId, page);
    const provMenu = new StringSelectMenuBuilder()
      .setCustomId(`${models.PROVIDER_PREFIX}${channelId}`)
      .setPlaceholder("1. Pick a provider")
      .addOptions(provs.map((p) => ({ label: `${p.label} (${grouped[p.id]!.length})`.slice(0, 100), value: p.id, emoji: p.emoji, default: p.id === prov })));
    const modelMenu = new StringSelectMenuBuilder()
      .setCustomId(`${models.PREFIX}${channelId}`)
      .setPlaceholder(totalPages > 1 ? `2. Pick a model (page ${page + 1}/${totalPages})` : "2. Pick a model")
      .addOptions(
        { label: `default (${def})`.slice(0, 100), value: models.DEFAULT_VALUE, default: !cur },
        ...items.map((m) => ({
          label: m.slice(0, 100),
          value: m,
          default: m === cur,
          ...(models.modelDescription(m) ? { description: models.modelDescription(m)!.slice(0, 100) } : {}),
        })),
      );
    const rows: ActionRowBuilder<StringSelectMenuBuilder | ButtonBuilder>[] = [
      new ActionRowBuilder<StringSelectMenuBuilder | ButtonBuilder>().addComponents(provMenu),
      new ActionRowBuilder<StringSelectMenuBuilder | ButtonBuilder>().addComponents(modelMenu),
    ];
    if (totalPages > 1) {
      rows.push(
        new ActionRowBuilder<StringSelectMenuBuilder | ButtonBuilder>().addComponents(
          new ButtonBuilder().setCustomId(`${models.PAGE_PREFIX}${channelId}:prev`).setLabel("◀ Prev").setStyle(ButtonStyle.Secondary).setDisabled(page <= 0),
          new ButtonBuilder().setCustomId(`${models.PAGE_PREFIX}${channelId}:info`).setLabel(`Page ${page + 1}/${totalPages} (${list.length} models)`).setStyle(ButtonStyle.Secondary).setDisabled(true),
          new ButtonBuilder().setCustomId(`${models.PAGE_PREFIX}${channelId}:next`).setLabel("Next ▶").setStyle(ButtonStyle.Secondary).setDisabled(page >= totalPages - 1),
        ),
      );
    }
    return {
      content: cur ? `🧠 Model in this channel: **${cur}**` : `🧠 Model in this channel: **${def}** (default)`,
      components: rows,
    };
  }

  function handleProviderPick(i: StringSelectMenuInteraction): void {
    if (i.user.id !== deps.ownerId) return;
    const ch = i.customId.slice(models.PROVIDER_PREFIX.length);
    modelsProvider.set(ch, i.values[0] ?? "anthropic");
    modelsPage.set(ch, 0);
    void i.update(buildMenu(ch)).catch((e) => deps.log(`models-provider error: ${(e as Error).message}`));
  }

  function handlePageButton(i: ButtonInteraction): void {
    if (i.user.id !== deps.ownerId) return;
    const rest = i.customId.slice(models.PAGE_PREFIX.length);
    const sep = rest.lastIndexOf(":");
    const ch = sep >= 0 ? rest.slice(0, sep) : rest;
    const dir = sep >= 0 ? rest.slice(sep + 1) : "";
    const curPage = modelsPage.get(ch) ?? 0;
    modelsPage.set(ch, dir === "next" ? curPage + 1 : Math.max(0, curPage - 1));
    void i.update(buildMenu(ch)).catch((e) => deps.log(`models-page error: ${(e as Error).message}`));
  }

  async function handleModelPick(i: StringSelectMenuInteraction): Promise<void> {
    if (i.user.id !== deps.ownerId) return;
    const ch = i.customId.slice(models.PREFIX.length);
    const v = i.values[0] ?? models.DEFAULT_VALUE;
    if (deps.hasLocalOmp(ch)) {
      await i.update(buildMenu(ch));
      return;
    }
    deps.modelOverrides.set(ch, v === models.DEFAULT_VALUE ? null : v);
    deps.log(`/models ${ch}: ${v}`);
    const menu = buildMenu(ch);
    // RC-7: when clearing a parent/FIRSTMATE channel back to __default__, surface any routed stack threads
    // or child threads that still hold their own explicit model override so the owner is never surprised.
    if (v === models.DEFAULT_VALUE) {
      const stackThreadNames = new Map<string, string>();
      if (ch === deps.firstmateChannelId) {
        for (const [stackName, threadId] of Object.entries(deps.stackThreads())) {
          if (threadId) stackThreadNames.set(threadId, `${stackName} stack`);
        }
      }
      const lingering: { id: string; label: string; model: string }[] = [];
      for (const [overrideId, overrideModel] of deps.modelOverrides.entries()) {
        if (overrideId === ch) continue;
        const stackLabel = stackThreadNames.get(overrideId);
        const cached = deps.lookupChannel(overrideId);
        const isChildThread = Boolean(cached && cached.parentId === ch);
        if (stackLabel || isChildThread) {
          const label = stackLabel ?? (cached?.name ? `#${cached.name}` : overrideId);
          lingering.push({ id: overrideId, label, model: overrideModel });
        }
      }
      if (lingering.length) {
        turboLog(
          { file: "src/main/menus.ts", fn: "modelsSelectHandler", channelId: ch, label: "models-default-lingering-thread-overrides" },
          "lingeringOverrides",
          lingering,
          `${lingering.length} thread override(s) still active after setting ${ch} to default`,
        );
        const lines = lingering.slice(0, 8).map((o) => `• ${channelMention(o.id, o.label)}: **${o.model}**`);
        const more = lingering.length > 8 ? `\n• …and ${lingering.length - 8} more` : "";
        menu.content = `${menu.content}\n⚠️ Active thread override${lingering.length === 1 ? "" : "s"} still pinned:\n${lines.join("\n")}${more}`.slice(0, 2000);
      }
    }
    await i.update(menu);
  }

  return { buildMenu, handleProviderPick, handlePageButton, handleModelPick };
}

export interface StatCommandDeps {
  ownerId: string;
  stateDir: string;
  ompBin: string;
  commandEnabled: (name: string) => boolean;
  automationsDeps: automations.AutoDeps;
  maintAction: (i: ChatInputCommandInteraction, action: "pause" | "resume", reason: string) => Promise<void>;
  modelsMenu: (channelId: string) => { content: string; components: ActionRowBuilder<StringSelectMenuBuilder | ButtonBuilder>[] };
  helpText: () => string;
  alertsCommand: (action: string, reason: string) => string;
  log: (msg: string) => void;
}

export async function handleStatCommand(i: ChatInputCommandInteraction, deps: StatCommandDeps): Promise<void> {
  if (i.user.id !== deps.ownerId) {
    await i.reply({ content: "These commands are for the owner only.", flags: MessageFlags.Ephemeral });
    return;
  }
  if (!deps.commandEnabled(i.commandName)) {
    await i.reply({ content: `/${i.commandName} is turned off (config.json optionalCommands).`, flags: MessageFlags.Ephemeral });
    return;
  }
  if (i.commandName === "restart") {
    const svc = i.options.getString("service", true);
    const yes = new ButtonBuilder().setCustomId(`${RSVC_PREFIX}${svc}`).setLabel(`Restart ${svc}`).setEmoji("🔄").setStyle(ButtonStyle.Danger);
    await i.reply({ content: `🔄 Restart **${svc}**?`, components: [new ActionRowBuilder<ButtonBuilder>().addComponents(yes)], flags: MessageFlags.Ephemeral });
    return;
  }
  if (i.commandName === "automations") {
    await automations.handleCommand(i, deps.automationsDeps);
    return;
  }
  if (i.commandName === "pause") {
    await deps.maintAction(i, "pause", i.options.getString("reason") ?? "");
    return;
  }
  if (i.commandName === "resume-work") {
    await deps.maintAction(i, "resume", "");
    return;
  }
  if (i.commandName === "models" || i.commandName === "model") {
    await i.reply({ ...deps.modelsMenu(i.channelId), flags: MessageFlags.Ephemeral });
    return;
  }
  if (i.commandName === "voice-change") {
    await i.reply({ ...voiceChangeMenu(deps.stateDir), flags: MessageFlags.Ephemeral });
    return;
  }
  if (i.commandName === "voice-status") {
    await i.reply({ content: await voiceStatus(deps.stateDir), flags: MessageFlags.Ephemeral });
    return;
  }
  if (i.commandName === "blinds") {
    await handleBlindsCommand(i);
    return;
  }
  if (i.commandName === "usage") {
    await i.deferReply({ flags: MessageFlags.Ephemeral });
    try {
      const msg = await usageReportMessage(deps.ompBin);
      await i.editReply({ content: msg.content, embeds: msg.embeds, allowedMentions: { parse: [] } });
    } catch (e) {
      const errText = `⚠️ **/usage failed:** ${(e as Error).message.split("\n")[0]?.slice(0, 300)}`;
      deps.log(`/usage error: ${(e as Error).message}`);
      await i.editReply({ content: errText, embeds: [], allowedMentions: { parse: [] } });
    }
    return;
  }
  await i.deferReply();
  let text: string;
  try {
    const name = i.commandName;
    text =
      name === "help" ? deps.helpText()
      : name === "alerts" ? deps.alertsCommand(i.options.getString("action", true), i.options.getString("reason") ?? "")
      : name === "rgb" ? await setRgb((i.options.getString("state") as "on" | "off" | null) ?? "toggle")
      : name === "services" ? await rig.services()
      : name === "logs" ? await rig.logs(i.options.getString("service", true), (s) => redact(s).text)
      : name === "disk" ? await rig.disk()
      : name === "positions" ? await rig.positions()
      : name === "panes" ? await rig.panes()
      : name === "net" ? await rig.net()
      : name === "stream" ? await rig.stream()
      : name === "remind" ? await rig.remind(i.options.getString("what", true))
      : name === "nest" ? await rig.nest()
      : name === "radio" ? await rig.radio((s) => redact(s).text)
      : name === "updates" ? await rig.updates()
      : name === "mac" ? await rig.mac()
      : await rigReport(name as StatKind);
  } catch (e) {
    text = `⚠️ **/${i.commandName} failed:** ${(e as Error).message.split("\n")[0]?.slice(0, 300)}`;
    deps.log(`/${i.commandName} error: ${(e as Error).message}`);
  }
  await i.editReply({ content: text, allowedMentions: { parse: [] } });
}

export async function handleRestartServiceButton(
  i: ButtonInteraction,
  deps: { ownerId: string; repoDir: string; log: (msg: string) => void },
): Promise<void> {
  if (i.user.id !== deps.ownerId) return;
  const svc = i.customId.slice(RSVC_PREFIX.length);
  await i.update({ content: `🔄 Restarting **${svc}**…`, components: [] });
  const text = await rig.restartService(svc, deps.repoDir).catch((e) => `❌ ${(e as Error).message.split("\n")[0]}`);
  await i.editReply({ content: text });
  deps.log(`/restart ${svc}: ${text}`);
}
