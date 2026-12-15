// Card ux-button-janitor (owner 2026-11-12, Discord UX audit group F). Out-of-process run of the bot's button janitor,
// for the live check and the one-time cleanup of the leftovers from before the janitor existed.
//
//   bun scripts/ops/button-janitor.ts            dry run: list every message from the bot's records that still has a live
//                                            button (closed ask menus, approvals no longer pending, dead secret forms)
//   bun scripts/ops/button-janitor.ts --legacy   also scan channel history (back to --since, default 2026-10-20) for
//                                            secret-form messages from before 11-09
//                                            (secret-forms.json only lists forms posted since a51f6ec); a form is the
//                                            bot's own message with a link button to /secret-drop/
//   --apply                                  remove the buttons (same rows/line as the bot's hourly sweep)
//
// The bot's own sweep (src/main.ts buttonJanitor) does the record part at startup and every hour; this script does not
// write its state file. Secret forms listed in secret-forms.json are skipped here (only the bot knows whether they are
// still open).
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ID_RE, listPosted, readEntry } from "../../gate/queue.ts";
import { editReopening, JANITOR_LINES, janitorTargets, sweepButtons, type JanitorTarget } from "../../src/ask/buttonjanitor.ts";
import { parseHerdrPanes } from "../../src/board/masterqueue.ts";
import { PANE_STOP_PREFIX, parsePaneStopId } from "../../src/mirror/panestop.ts";
import { STACK_JOB_GRACE_MS } from "../../src/mirror/stackjobs.ts";
import { SECRET_DROP_PATH } from "../../src/security/secretdrop.ts";
import { readSecretForms } from "../../src/security/secretforms.ts";

const home = process.env.HOME ?? "";
const STATE_DIR = process.env.OMP_BOT_STATE_DIR ?? join(home, ".local", "share", "omp-discord-bot");
const env = readFileSync(`${home}/.config/omp-discord/bot.env`, "utf8");
const tok = env.match(/DISCORD_BOT_TOKEN=(.+)/)?.[1]?.trim().replace(/^["']|["']$/g, "");
const cfg: { guildId: string } = JSON.parse(readFileSync(`${home}/.config/omp-discord/config.json`, "utf8"));
const H = { Authorization: `Bot ${tok}`, "content-type": "application/json" };
const apply = process.argv.includes("--apply");
const legacy = process.argv.includes("--legacy");
// Secret forms exist since 2026-10-23; the legacy scan reads each channel back to this date (--since=YYYY-MM-DD).
const since = Date.parse(process.argv.find((a) => a.startsWith("--since="))?.slice(8) ?? "2026-10-20");

type Msg = { id: string; content: string; author?: { id?: string }; timestamp: string; components?: { components?: { style?: number; url?: string; custom_id?: string; disabled?: boolean }[] }[] };
type Ch = { id: string; name: string; type: number; parent_id?: string; thread_metadata?: { archived?: boolean; locked?: boolean } };

/** Discord REST call; 429 waits and retries. Returns status and parsed body. */
async function api(path: string, init: RequestInit = {}): Promise<{ status: number; body: unknown }> {
  for (let tries = 0; ; tries++) {
    const r = await fetch(`https://discord.com/api/v10${path}`, { ...init, headers: H });
    if (r.status === 429 && tries < 20) {
      const b = (await r.json().catch(() => ({}))) as { retry_after?: number };
      await Bun.sleep(Math.ceil((b.retry_after ?? 2) * 1000) + 100);
      continue;
    }
    return { status: r.status, body: await r.json().catch(() => null) };
  }
}
const GONE = new Set([10003, 10008]);
const errCode = (b: unknown): number => (b && typeof b === "object" && "code" in b && typeof b.code === "number" ? b.code : 0);

const channels = new Map<string, Ch | null>();
async function channel(id: string): Promise<Ch | null> {
  if (!channels.has(id)) {
    const r = await api(`/channels/${id}`);
    channels.set(id, r.status === 200 ? (r.body as Ch) : null);
  }
  return channels.get(id) ?? null;
}

/** Edit one message; an archived thread (50083) is opened, edited, and archived again only when this call opened it. */
async function edit(channelId: string, messageId: string, content: string, components: unknown[]): Promise<boolean> {
  const patch = async () => {
    const r = await api(`/channels/${channelId}/messages/${messageId}`, { method: "PATCH", body: JSON.stringify({ content, components }) });
    if (r.status !== 200) throw Object.assign(new Error(`${r.status} ${JSON.stringify(r.body).slice(0, 200)}`), { code: errCode(r.body) });
  };
  const thread = {
    setArchived: async (archived: boolean) => {
      const r = await api(`/channels/${channelId}`, { method: "PATCH", body: JSON.stringify({ archived }) });
      if (r.status !== 200) throw new Error(`${r.status} ${JSON.stringify(r.body).slice(0, 200)}`);
    },
  };
  return editReopening(thread, patch, (m) => console.error(`edit ${channelId}/${messageId}: ${m}`));
}

async function main() {
  const asks = JSON.parse(readFileSync(join(STATE_DIR, "asks.json"), "utf8")) as {
    sets: { messageIds?: Record<string, string>; partIds?: string[] }[];
    closed: { setId: string; channelId: string; reason: string; closedAt: number; edited?: boolean; messageIds?: Record<string, string>; partIds?: string[] }[];
  };
  const qdir = join(STATE_DIR, "approvals");
  const targets = janitorTargets({
    closedSets: asks.closed,
    openMessageIds: new Set(asks.sets.flatMap((s) => [...Object.values(s.messageIds ?? {}), ...(s.partIds ?? [])])),
    posted: listPosted(qdir),
    isPending: (id) => {
      if (!ID_RE.test(id)) return false;
      const e = readEntry(qdir, "pending", id);
      return !!e && Date.now() <= e.expiresAt;
    },
    secretForms: [],
    liveForms: new Set(),
    done: new Set(),
  });

  if (legacy) {
    const me = (await api("/users/@me")).body as { id: string };
    const herdrOut = spawnSync("herdr", ["pane", "list"], { encoding: "utf8", timeout: 5_000 });
    const parsedPanes = herdrOut.status === 0 ? parseHerdrPanes(herdrOut.stdout) : null;
    const liveRigPanes = parsedPanes ? new Set(parsedPanes.map((p) => p.pane_id)) : null;
    const top = ((await api(`/guilds/${cfg.guildId}/channels`)).body as Ch[]).filter((c) => c.type === 0 || c.type === 5 || c.type === 15);
    const threads = ((await api(`/guilds/${cfg.guildId}/threads/active`)).body as { threads: Ch[] }).threads;
    for (const c of top) {
      for (const kind of ["public", "private"]) {
        for (let before = "", more = true; more; ) {
          const r = await api(`/channels/${c.id}/threads/archived/${kind}?limit=100${before ? `&before=${before}` : ""}`);
          const b = r.body as { threads?: (Ch & { thread_metadata?: { archive_timestamp?: string } })[]; has_more?: boolean } | null;
          if (r.status !== 200 || !b?.threads?.length) break;
          threads.push(...b.threads);
          more = !!b.has_more;
          before = b.threads[b.threads.length - 1]!.thread_metadata?.archive_timestamp ?? "";
          if (!before) break;
        }
      }
    }
    for (const t of threads) channels.set(t.id, t);
    for (const c of top) channels.set(c.id, c);
    const scan = [...top.filter((c) => c.type !== 15), ...threads];
    let scanned = 0;
    for (const c of scan) {
      for (let before = ""; ; ) {
        const r = await api(`/channels/${c.id}/messages?limit=100${before ? `&before=${before}` : ""}`);
        const page = r.status === 200 ? (r.body as Msg[]) : [];
        if (!page.length) break;
        scanned += page.length;
        for (const m of page) {
          if (m.author?.id !== me.id) continue;
          const ageMs = Date.now() - Date.parse(m.timestamp);
          // A form lives at most 60 min (MAX_TTL_MS): a younger one may still be open.
          if (ageMs >= 61 * 60_000) {
            const form = (m.components ?? []).some((row) => (row.components ?? []).some((b) => b.style === 5 && (b.url ?? "").includes(`${SECRET_DROP_PATH}/`)));
            if (form && !targets.some((t) => t.messageId === m.id)) targets.push({ kind: "secret-form", channelId: c.id, messageId: m.id, ref: `legacy ${m.timestamp.slice(0, 10)}` });
          }
          // Legacy fallback /stack-job posts ("📝 **Terminal job**" / "⚠️ Terminal job") with stale rig Stop buttons.
          if (liveRigPanes && ageMs >= STACK_JOB_GRACE_MS && /^(?:📝 \*\*Terminal job\*\*|⚠️ Terminal job\b)/.test(m.content)) {
            const stopBtn = (m.components ?? [])
              .flatMap((row) => row.components ?? [])
              .find((b) => !b.disabled && typeof b.custom_id === "string" && b.custom_id.startsWith(PANE_STOP_PREFIX));
            const ref = stopBtn?.custom_id ? parsePaneStopId(stopBtn.custom_id) : null;
            if (ref && ref.machine === "rig" && !liveRigPanes.has(ref.paneId) && !targets.some((t) => t.messageId === m.id)) {
              targets.push({ kind: "stack-job", channelId: c.id, messageId: m.id, ref: `${ref.machine}:${ref.paneId}` });
            }
          }
        }
        before = page[page.length - 1]!.id;
        if (Date.parse(page[page.length - 1]!.timestamp) < since) break; // older than the first secret form
      }
    }
    console.error(`legacy scan: ${scan.length} channels/threads, ${scanned} messages`);
  }

  // Forms the bot lists itself are its own to judge (still open or not): re-read just before the sweep.
  const listed = new Set(readSecretForms(join(STATE_DIR, "secret-forms.json")).map((f) => f.messageId));
  const sweep = targets.filter((t) => !(t.kind === "secret-form" && listed.has(t.messageId)));
  const live: (JanitorTarget & { archived: boolean })[] = [];
  const res = await sweepButtons(sweep, {
    fetch: async (t) => {
      const r = await api(`/channels/${t.channelId}/messages/${t.messageId}`);
      if (r.status === 200) {
        const m = r.body as Msg;
        return { content: m.content, components: m.components ?? [] };
      }
      return GONE.has(errCode(r.body)) ? "gone" : null;
    },
    edit: async (t, content, rows) => {
      live.push({ ...t, archived: !!(await channel(t.channelId))?.thread_metadata?.archived });
      return apply ? edit(t.channelId, t.messageId, content, rows) : true;
    },
  });
  const byKind = (k: string) => live.filter((t) => t.kind === k);
  for (const k of Object.keys(JANITOR_LINES)) {
    const l = byKind(k);
    console.log(`${k}: ${l.length} with live buttons${apply ? " (stripped)" : ""}, ${l.filter((t) => t.archived).length} in archived threads`);
    for (const t of l) console.log(`  ${t.ref} https://discord.com/channels/${cfg.guildId}/${t.channelId}/${t.messageId}`);
  }
  console.log(JSON.stringify({ apply, targets: sweep.length, checked: res.checked, live: live.length, stripped: apply ? res.stripped.length : 0, gone: res.gone, failed: res.failed }));
}
main().catch((e) => {
  console.error(`button-janitor: ${(e as Error)?.message ?? e}`);
  process.exit(1);
});
