#!/usr/bin/env bun
/**
 * Card provider-logo-emoji: upload one app emoji per model maker (prov_<maker>) and write their markup to
 * $OMP_BOT_STATE_DIR/provider-emojis.json, which the Master queue board reads (src/provider.ts).
 *
 * Source + licence: logos come from @lobehub/icons-static-svg (MIT licence, https://github.com/lobehub/lobe-icons),
 * pinned below. The marks themselves are trademarks of their owners; they are used only at emoji size in this private
 * Discord server to name the model of a job. Each logo is drawn on a light round badge so dark one-colour marks stay
 * visible in dark mode.
 *
 * Usage: bun scripts/ops/make-provider-emojis.ts [--dry-run]   (needs ImageMagick `magick` and the bot token)
 */
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { MAKERS, type Maker } from "../../src/providers/provider.ts";

const VERSION = "1.105.0";
const ICON: Record<Maker, string> = { anthropic: "claude-color", google: "gemini-color", openai: "openai", nous: "nousresearch", venice: "venice", openrouter: "openrouter", local: "ollama" };
const dry = process.argv.includes("--dry-run");
const dir = "/tmp/provider-emoji-build";
rmSync(dir, { recursive: true, force: true });
mkdirSync(dir, { recursive: true });
const run = (cmd: string[]): void => {
  const r = Bun.spawnSync(cmd);
  if (r.exitCode !== 0) throw new Error(`${cmd[0]}: ${r.stderr.toString().slice(0, 300)}`);
};

const files: Partial<Record<Maker, Buffer>> = {};
for (const m of MAKERS) {
  const res = await fetch(`https://unpkg.com/@lobehub/icons-static-svg@${VERSION}/icons/${ICON[m]}.svg`);
  if (!res.ok) throw new Error(`${m}: HTTP ${res.status}`);
  writeFileSync(join(dir, `${m}.svg`), await res.text());
  // 96 px logo centred on a 128 px light badge.
  run(["magick", "-size", "128x128", "xc:none", "-fill", "#f2f2f2", "-draw", "circle 64,64 64,1", "(", "-background", "none", "-density", "600", join(dir, `${m}.svg`), "-resize", "84x84", ")", "-gravity", "center", "-composite", join(dir, `${m}.png`)]);
  files[m] = readFileSync(join(dir, `${m}.png`));
  console.log(`${m}: ${files[m]!.length} bytes`);
}
if (dry) {
  console.log(`dry run: PNGs in ${dir}`);
  process.exit(0);
}

const tok = readFileSync(`${process.env.HOME}/.config/omp-discord/bot.env`, "utf8").match(/DISCORD_BOT_TOKEN=(.+)/)![1]!.trim().replace(/^["']|["']$/g, "");
const H = { Authorization: `Bot ${tok}`, "content-type": "application/json" };
const app = (await (await fetch("https://discord.com/api/v10/applications/@me", { headers: H })).json()) as { id: string };
const list = (await (await fetch(`https://discord.com/api/v10/applications/${app.id}/emojis`, { headers: H })).json()) as { items: { id: string; name: string }[] };
const out: Partial<Record<Maker, string>> = {};
for (const m of MAKERS) {
  const name = `prov_${m}`;
  const old = list.items?.find((e) => e.name === name);
  if (old) await fetch(`https://discord.com/api/v10/applications/${app.id}/emojis/${old.id}`, { method: "DELETE", headers: H });
  const r = await fetch(`https://discord.com/api/v10/applications/${app.id}/emojis`, { method: "POST", headers: H, body: JSON.stringify({ name, image: `data:image/png;base64,${files[m]!.toString("base64")}` }) });
  const j = (await r.json()) as { id?: string };
  if (!r.ok || !j.id) throw new Error(`${name}: HTTP ${r.status}`);
  out[m] = `<:${name}:${j.id}>`;
}
const stateDir = process.env.OMP_BOT_STATE_DIR ?? join(process.env.HOME!, ".local", "share", "omp-discord-bot");
writeFileSync(join(stateDir, "provider-emojis.json"), `${JSON.stringify(out, null, 2)}\n`);
console.log(JSON.stringify(out));
