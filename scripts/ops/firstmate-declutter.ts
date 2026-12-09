// Card firstmate-channel-declutter: list (default) or delete (--apply) the bot's FIRSTMATE clutter.
// Usage: bun scripts/ops/firstmate-declutter.ts [--apply] [--pages N] [--ttl-hours H] [--only <message id>] [--report <file.md>]
// --only limits the run to one message (e2e tests of the TTL rule with --ttl-hours 0).
// Same rules as the bot's hourly sweep (src/declutter.ts). Only bot-authored messages; the token is never printed.
import { readFileSync, writeFileSync } from "node:fs";
import { assertNotFirstmateDelete } from "../../src/channels/fmguard.ts";
import { FIRSTMATE_CHANNEL_ID } from "../../src/config.ts";
import { pickDeletions, TTL_MS, type SweepMsg } from "../../src/channels/declutter.ts";

const args = process.argv.slice(2);
const opt = (k: string): string | undefined => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : undefined; };
const apply = args.includes("--apply");
if (apply) { console.error("firstmate-declutter: --apply refused: FIRSTMATE keeps every message (card fm-no-deletes-all)"); process.exit(2); }
const pages = Number(opt("--pages") ?? 20);
const ttl = opt("--ttl-hours") !== undefined ? Number(opt("--ttl-hours")) * 3600_000 : TTL_MS;
const report = opt("--report");
const env = readFileSync(`${process.env.HOME}/.config/omp-discord/bot.env`, "utf8");
const tok = env.match(/DISCORD_BOT_TOKEN=(.+)/)?.[1]?.trim().replace(/^["']|["']$/g, "");
if (!tok || !FIRSTMATE_CHANNEL_ID) process.exit(1);
const H = { Authorization: `Bot ${tok}` };
const api = async (path: string, init: RequestInit = {}): Promise<Response> => {
  for (;;) {
    const r = await fetch(`https://discord.com/api/v10${path}`, { ...init, headers: H });
    if (r.status !== 429) return r;
    const j = (await r.json().catch(() => ({}))) as { retry_after?: number };
    await Bun.sleep(Math.ceil((j.retry_after ?? 2) * 1000));
  }
};
const me = (await (await api("/users/@me")).json()) as { id: string };
type Raw = { id: string; author: { id: string }; content: string; timestamp: string; components?: unknown[]; interaction_metadata?: { name?: string }; interaction?: { name?: string } };
const msgs: SweepMsg[] = [];
let before = "";
for (let p = 0; p < pages; p++) {
  const r = await api(`/channels/${FIRSTMATE_CHANNEL_ID}/messages?limit=100${before ? `&before=${before}` : ""}`);
  const j = (await r.json()) as Raw[];
  if (!Array.isArray(j) || !j.length) break;
  for (const m of j) msgs.push({ id: m.id, authorId: m.author.id, content: m.content, createdMs: Date.parse(m.timestamp), components: (m.components ?? []).length, interaction: m.interaction_metadata?.name ?? m.interaction?.name ?? null });
  before = j[j.length - 1]!.id;
}
const only = opt("--only");
const del = pickDeletions(only ? msgs.filter((m) => m.id === only) : msgs, me.id, Date.now(), ttl);
const byId = new Map(msgs.map((m) => [m.id, m]));
const lines = del.map((d) => `- ${d.id} · ${d.kind} · ${new Date(byId.get(d.id)!.createdMs).toISOString().slice(0, 16)} · ${JSON.stringify(byId.get(d.id)!.content.replace(/^[\u2063\u200b\s]+/u, "").slice(0, 60))}`);
const counts: Record<string, number> = {};
for (const d of del) counts[d.kind] = (counts[d.kind] ?? 0) + 1;
const head = `${apply ? "Deleting" : "Dry run:"} ${del.length} of ${msgs.length} FIRSTMATE messages · ${JSON.stringify(counts)}`;
if (report) writeFileSync(report, `# FIRSTMATE declutter ${apply ? "apply" : "dry run"} ${new Date().toISOString()}\n\n${head}\n\n${lines.join("\n")}\n`);
console.log(head);
if (!apply) process.exit(0);
let ok = 0;
for (const d of del) {
  assertNotFirstmateDelete("DELETE", `/channels/${FIRSTMATE_CHANNEL_ID}/messages/${d.id}`, FIRSTMATE_CHANNEL_ID);
  const r = await api(`/channels/${FIRSTMATE_CHANNEL_ID}/messages/${d.id}`, { method: "DELETE" });
  if (r.ok || r.status === 404) ok++;
  else console.log(`delete ${d.id}: ${r.status}`);
}
console.log(`deleted ${ok}/${del.length}`);
