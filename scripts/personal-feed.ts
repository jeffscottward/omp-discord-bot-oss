#!/usr/bin/env bun
/**
 * Personal email + calendar feed job steps (card personal-email-feed, docs/designs/personal-email-feed.md).
 * Run by tick-runner (systemd/personal-feed.steps):
 *   bun scripts/personal-feed.ts mail            read new mail, classify, write rows, wake the bot
 *   bun scripts/personal-feed.ts cal             calendar reminders, invites, day plan
 *   bun scripts/personal-feed.ts mail --dry-run  rules only: no store writes, no model call
 *   bun scripts/personal-feed.ts strip-buttons   rollback: remove buttons from every posted card
 * Exit 1 with one "<kind>: <hint>" line on a run failure (tick-runner alerts after 3 in a row).
 * A Claude usage limit is a wait, not a fault: the mail step logs its "limit:" line and exits 0 (card unit-personal-feed-fix).
 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { CONFIG, HTTP_HOST, HTTP_PORT, OMP_BIN, STATE_DIR } from "../src/config";
import { runCal } from "../src/pfeed/caljob";
import { classifyOne, killClassifiers } from "../src/pfeed/classify";
import { parseMessage, type GmailMessage } from "../src/pfeed/gmailparse";
import { FeedError, gwsRead } from "../src/pfeed/gwsread";
import { MAIL_QUERY, runMail } from "../src/pfeed/mailjob";
import { ruleFor } from "../src/pfeed/rules";
import { FeedStore } from "../src/pfeed/store";

export const STORE_PATH = join(STATE_DIR, "personal-feed.sqlite");
/** The mail step timeout is 280 s (systemd/personal-feed.steps); 10 s stay for the flush and the store close. */
export const MAIL_BUDGET_MS = 270_000;
const START_MS = Date.now();

const HINTS: Record<string, string> = {
  "gws-auth": "the gws Google login expired; on omarchy-rig run: gws auth login",
  gws: "gws call failed; check: gws gmail users messages list --params '{\"userId\":\"me\",\"maxResults\":1}'",
  limit: "Claude usage limit; mail stays pending and is retried",
  timeout: "classifier timed out; mail stays pending and is retried",
  classify: "classifier answer rejected",
  store: "SQLite store error",
};

const log = (line: string) => console.log(line);

async function flush(): Promise<void> {
  try {
    await fetch(`http://${HTTP_HOST}:${HTTP_PORT}/feed/flush`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}", signal: AbortSignal.timeout(5000) });
  } catch {
    log("flush: bot not reachable; it polls the store every minute");
  }
}

async function dryRun(): Promise<void> {
  const cfg = CONFIG.personalFeed!;
  const r = (await gwsRead("messages.list", { userId: "me", q: MAIL_QUERY, maxResults: 100 })) as { messages?: { id: string }[] };
  const counts: Record<string, number> = {};
  for (const m of (r.messages ?? []).slice(0, 50)) {
    const p = parseMessage((await gwsRead("messages.get", { userId: "me", id: m.id, format: "full" })) as GmailMessage);
    const o = ruleFor({ subject: p.subject, snippet: p.snippet, fromAddr: p.fromAddr, fromDomain: p.fromDomain, hasUnsubscribe: p.hasUnsubscribe, hasCalendarPart: p.hasCalendarPart }, cfg);
    const k = !o ? "model" : "drop" in o ? `drop:${o.drop}` : `bucket:${o.bucket}`;
    counts[k] = (counts[k] ?? 0) + 1;
  }
  log(`dry-run (rules only, first 50 of ${r.messages?.length ?? 0}): ${JSON.stringify(counts)}`);
}

async function stripButtons(): Promise<void> {
  const cfg = CONFIG.personalFeed!;
  const token = /^DISCORD_BOT_TOKEN=(.*)$/m.exec(readFileSync(join(homedir(), ".config", "omp-discord", "bot.env"), "utf8"))?.[1]?.trim();
  if (!token) throw new Error("no bot token");
  const store = new FeedStore(STORE_PATH);
  let n = 0;
  for (const r of store.allMessageIds()) {
    const ch = r.kind === "mail" ? cfg.emailChannelId : cfg.calendarChannelId;
    for (const id of r.ids) {
      const res = await fetch(`https://discord.com/api/v10/channels/${ch}/messages/${id}`, {
        method: "PATCH",
        headers: { authorization: `Bot ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ components: [] }),
      });
      if (res.ok) n++;
      await Bun.sleep(300);
    }
  }
  log(`strip-buttons: ${n} messages edited`);
}

/** Exit code of the mail step for a run's failKind. A usage limit is an expected wait (mail stays pending and the
 * next run retries), so it exits 0: a failed unit there only started unitheal triage runs, which also need Claude
 * (card unit-personal-feed-fix, 126 failed runs 2026-11-17/18). A full-length classifier timeout still exits 1. */
export function mailExitCode(failKind: string | null | undefined): number {
  return failKind === "timeout" ? 1 : 0;
}

async function main(): Promise<number> {
  const cmd = process.argv[2];
  const cfg = CONFIG.personalFeed;
  if (!cfg) {
    log("personalFeed is not configured in ~/.config/omp-discord/config.json; nothing to do");
    return 0;
  }
  if (cmd === "mail" && process.argv.includes("--dry-run")) return dryRun().then(() => 0);
  if (cmd === "strip-buttons") return stripButtons().then(() => 0);
  const store = new FeedStore(STORE_PATH);
  const classify = (kind: "mail" | "event") => (env: string, timeoutMs?: number) => classifyOne(env, kind, { ompBin: OMP_BIN, stateDir: STATE_DIR, timeoutMs });
  const gws = (call: Parameters<typeof gwsRead>[0], params: Record<string, unknown>) => gwsRead(call, params);
  try {
    if (cmd === "mail") {
      const r = await runMail({ store, gws, classify: classify("mail"), flush, log, cfg, deadline: START_MS + MAIL_BUDGET_MS });
      log(`mail: listed=${r.listed} baseline=${r.baseline} ready=${r.ready} dropped=${r.dropped} pending=${r.pending} deferred=${r.deferred}`);
      if (r.failKind === "limit" || r.failKind === "timeout") {
        log(`${r.failKind}: ${HINTS[r.failKind]}`);
        return mailExitCode(r.failKind);
      }
      return 0;
    }
    if (cmd === "cal") {
      await runCal({ store, gws, classify: classify("event"), flush, log, cfg });
      return 0;
    }
    log("usage: personal-feed.ts mail|cal|strip-buttons [--dry-run]");
    return 2;
  } catch (e) {
    const kind = e instanceof FeedError ? e.kind : "store";
    log(`${kind}: ${HINTS[kind] ?? "unexpected error"} (${e instanceof Error ? e.message.slice(0, 120) : "?"})`);
    return 1;
  } finally {
    store.close();
  }
}

if (import.meta.main) {
  for (const sig of ["SIGTERM", "SIGINT"] as const)
    process.once(sig, () => {
      killClassifiers();
      process.exit(1);
    });
  process.exit(await main());
}
