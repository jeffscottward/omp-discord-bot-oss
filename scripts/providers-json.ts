#!/usr/bin/env bun
/**
 * Card dash-status-provider-quotas (owner 2026-11-25): writes providers.json for the FIRSTMATE dashboard
 * status modal: every provider /usage shows, with shortened account names only. Run by
 * fm-providers-json.timer (5 min). Atomic write; a failed fetch keeps the last good file.
 */
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { dashboardProviders, usageData } from "../src/providers/usage.ts";

const out = process.env.PROVIDERS_JSON || join(homedir(), "Documents/reports/web/firstmate/providers.json");
const paused: Record<string, true> = {};
try {
  const lane = JSON.parse(readFileSync(join(homedir(), ".local/state/fm-spawn/neon-lane.json"), "utf8")) as { groups?: Record<string, { pausedUntilMs?: number }> };
  for (const [g, v] of Object.entries(lane.groups ?? {})) if ((v?.pausedUntilMs ?? 0) > Date.now()) paused[g] = true;
} catch {
  /* no lane file: nothing paused */
}
const data = dashboardProviders(await usageData(process.env.OMP_BIN || "omp"), paused);
// Providers with no usage meter still get a row (owner task: list ALL providers), state "unknown".
const extra = (id: string, name: string, dot: string, note: string) =>
  data.providers.push({ id, name, dot, accounts: 1, worstPct: null, nextReset: null, state: "unknown", note, rows: [] });
let models = "";
try {
  models = readFileSync(join(homedir(), ".omp/agent/models.yml"), "utf8");
} catch {
  /* no models.yml */
}
if (/^\s{2}venice:/m.test(models) && !data.providers.some((p) => p.id === "venice")) extra("venice", "Venice", "🟤", "API key · quota not reported");
const boatOff = existsSync(join(homedir(), ".local/state/fm-spawn/boat.off"));
const pausedGroups = Object.keys(paused);
// Card lane-auto-group-switch: a paused quota group no longer pauses the Antigravity lane (it moves to the next model
// in neonModels), so the note names the paused groups, not a paused lane.
// The lane's groups come from autogrind.json neonModels (else neonModel), mapped like fm_agquota.model_group.
const laneGroups = new Set<string>();
try {
  const ag = JSON.parse(readFileSync(join(homedir(), ".config/omp-discord/autogrind.json"), "utf8")) as { neonModels?: unknown; neonModel?: unknown };
  const list = Array.isArray(ag.neonModels) && ag.neonModels.length ? ag.neonModels : [ag.neonModel ?? "antigravity-cli/gemini-4-neon"];
  for (const m of list) {
    const name = String(m ?? "").toLowerCase().split("/").pop() ?? "";
    if (!name) continue;
    laneGroups.add(/^(claude|gpt)/.test(name) ? "3p" : /^(gemini|orchestrator)/.test(name) ? "gemini" : "all");
  }
} catch {
  laneGroups.add("3p").add("gemini"); // no config: the default two-model lane
}
const lanePaused = Boolean(paused.all) || [...laneGroups].every((g) => g === "all" ? pausedGroups.length > 0 : paused[g]);
const groupNote = lanePaused ? "Antigravity lane paused (every quota group of the lane paused)" : "the lane uses the next model";
extra("boat", "Boat lane", "⛵", (boatOff ? "off (boat.off kill switch)" : "on") + (pausedGroups.length ? ` · Antigravity quota group paused: ${pausedGroups.join(", ")} (${groupNote})` : " · no Antigravity group pause") + " · runs on Claude/Antigravity quota above");
writeFileSync(`${out}.tmp`, JSON.stringify(data));
renameSync(`${out}.tmp`, out);
console.log(`providers.json: ${data.providers.length} providers`);
