/**
 * Voice status, voice-picker interaction, spoken-question formatting, and hold-track discovery
 * extracted from `src/main.ts` (P0-2).
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, readdirSync, renameSync, rmSync } from "node:fs";
import { connect as netConnect } from "node:net";
import { dirname, join } from "node:path";
import { AttachmentBuilder, MessageFlags, type StringSelectMenuInteraction } from "discord.js";
import type { AskQuestion } from "../ask/ask.ts";
import { synthesize } from "../voice/speech.ts";
import * as voicepick from "../voice/voicepick.ts";

export interface VoiceAskLike {
  questions: AskQuestion[];
  qi: number;
}

/** Format the current open ask question for TTS playback in voice mode. */
export function spokenQuestion(a: VoiceAskLike): string {
  const q = a.questions[a.qi]!;
  const head = a.questions.length > 1 ? `Question ${a.qi + 1} of ${a.questions.length}. ` : "";
  const opts = q.options.map((o, i) => `${i + 1}. ${o}`).join(". ");
  return `${head}${q.question} ${opts}.${q.multi ? " You can say more than one number." : ""}`;
}

/** Pre-encoded hold-music clips (`scripts/hold-music.sh`). */
export function holdTracks(stateDir: string): string[] {
  try {
    const dir = join(stateDir, "hold-music", "ready");
    return readdirSync(dir)
      .filter((f) => f.endsWith(".ogg") && !f.includes(".tmp") && !f.includes(".part"))
      .map((f) => join(dir, f));
  } catch {
    return [];
  }
}

/** Ephemeral `/voice-change` picker payload. */
export function voiceChangeMenu(stateDir: string) {
  return voicepick.pickerMenu(voicepick.readVoice(stateDir));
}

/** True when a select-menu interaction belongs to `/voice-change` ("use" or "hear"). */
export function isVoicePickCustomId(customId: string): boolean {
  return customId.startsWith(voicepick.SET_PREFIX) || customId.startsWith(voicepick.HEAR_PREFIX);
}

/** `/voice-status`: saved voice, speech server socket and unit state, cached samples. */
export async function voiceStatus(stateDir: string): Promise<string> {
  const sock = join(process.env.XDG_RUNTIME_DIR ?? "/tmp", "omp-tts.sock");
  const { promise: serverUpPromise, resolve: resolveServerUp } = Promise.withResolvers<boolean>();
  const c = netConnect(sock);
  c.setTimeout(2000, () => (c.destroy(), resolveServerUp(false)));
  c.on("connect", () => (c.destroy(), resolveServerUp(true)));
  c.on("error", () => resolveServerUp(false));
  const serverUp = await serverUpPromise;
  const service = spawnSync("systemctl", ["--user", "is-active", "omp-tts.service"], { encoding: "utf8", timeout: 5000 }).stdout.trim() || "unknown";
  const cached = voicepick.ALL_VOICES.filter((v) => voicepick.cachedPreview(stateDir, v)).length;
  return voicepick.statusText({ voice: voicepick.readVoice(stateDir), serverUp, service, cached });
}

export interface VoicePickDeps {
  ownerId: string;
  stateDir: string;
  log: (msg: string) => void;
  synthesizeFn?: typeof synthesize;
}

/** `/voice-change` menus: "use" saves the voice and removes the menu; "hear" posts a cached sample clip. */
export async function handleVoicePick(i: StringSelectMenuInteraction, deps: VoicePickDeps): Promise<void> {
  if (i.user.id !== deps.ownerId) {
    await i.reply({ content: "Only the owner can change the voice.", flags: MessageFlags.Ephemeral });
    return;
  }
  const v = i.values[0] ?? "";
  if (!voicepick.isVoice(v)) {
    await i.reply({ content: "❌ Unknown voice.", flags: MessageFlags.Ephemeral });
    return;
  }
  if (i.customId.startsWith(voicepick.SET_PREFIX)) {
    voicepick.writeVoice(deps.stateDir, v);
    deps.log(`/voice-change: ${v}`);
    await i.update({ content: `✅ Voice set to **${voicepick.voiceLabel(v)}** (\`${v}\`). New spoken answers use it.`, components: [] });
    return;
  }
  await i.deferReply({ flags: MessageFlags.Ephemeral });
  let file = voicepick.cachedPreview(deps.stateDir, v);
  if (!file) {
    const out = voicepick.previewPath(deps.stateDir, v);
    mkdirSync(dirname(out), { recursive: true });
    // Write to a temp name and rename on success: a cut-off or concurrent clip never lands in the cache.
    const tmp = `${out}.${process.pid}.${Date.now()}.tmp.ogg`;
    const synth = deps.synthesizeFn ?? synthesize;
    const made = await synth(voicepick.PREVIEW_TEXT, { voice: v, out: tmp, raw: true });
    if (made) {
      renameSync(tmp, out);
      file = out;
    } else rmSync(tmp, { force: true });
  }
  if (!file) {
    await i.editReply("❌ The speech server did not answer. Check `/voice-status`.");
    return;
  }
  await i.editReply({ content: `🔊 **${voicepick.voiceLabel(v)}** (\`${v}\`)`, files: [new AttachmentBuilder(file, { name: `${v}.ogg` })] });
}
