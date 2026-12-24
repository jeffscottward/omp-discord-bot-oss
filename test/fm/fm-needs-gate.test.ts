import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Card needs-ntfy-live-step (2026-11-07): `fm needs` (and fm-needs-ntfy, same fm_steps.py) apply the Needs-you gate:
// a card counts only when its q is a live owner step. Without the bot's needs-you-steps.json the fallback reads
// asks.json (open, unanswered menus) and the approval queue (pending, posted requests).
const FM = join(import.meta.dir, "..", "..", "kit", "bin", "fm");
const U = "https://discord.com/channels/1/2/";

function run(dir: string, bot: string) {
  const r = Bun.spawnSync(["python3", "-B", FM, "needs"], {
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: join(dir, "home"), OMP_KIT_ENV: "/nonexistent", FM_DIR: dir, FM_BOT_STATE_DIR: bot },
  });
  return r.stdout.toString().split("\n").filter(Boolean).map((l) => l.split(" | ")[0]);
}

test("fm needs lists cards with an open owner step (a live menu, Approve or bot step, or a named step without a menu)", () => {
  const dir = mkdtempSync(join(tmpdir(), "fm-needs-"));
  const bot = join(dir, "bot");
  mkdirSync(join(dir, "home"));
  for (const d of ["approvals/posted", "approvals/pending", "approvals/closed"]) mkdirSync(join(bot, d), { recursive: true });
  writeFileSync(join(dir, "items.json"), JSON.stringify({ updated: "", items: [
    { id: "menu", t: "M", s: "waiting", action: "Pick", q: `${U}10` },
    { id: "answered", t: "A", s: "waiting", action: "Pick", q: `${U}11` },
    { id: "followup", t: "F", s: "waiting", action: "Answer the open question menu", q: `${U}1450000000549453824` },
    { id: "approve", t: "P", s: "waiting", action: "Approve", q: `${U}12` },
    { id: "drop", t: "D", s: "waiting", action: "Answer the open question menu", q: `${U}13` },
    { id: "step", t: "St", s: "waiting", action: "Pay the invoice" },
    { id: "step-queued", t: "Sq", s: "waiting", action: "Pay the invoice", queued: 1 },
    { id: "step-waits", t: "Sw", s: "blocked", action: "Pay the invoice", blockedBy: ["ext:registrar"] },
    { id: "alertsrc", t: "S", s: "blocked", action: "Read the linked message and reply", src: `${U}14`, n: "working on MR" },
    { id: "rcpt-live", t: "RL", s: "blocked", src: `${U}10`, n: "🧾 Receipt blocked (12-07): pick option" },
    { id: "rcpt-dead", t: "RD", s: "blocked", src: `${U}11`, n: "🧾 Receipt blocked (12-07): pick option" },
  ] }));
  writeFileSync(join(bot, "asks.json"), JSON.stringify({ sets: [
    { setId: "a", channelId: "2", questions: [{ id: "x", question: "Q" }], createdAt: 0, messageIds: { "0": "10" } },
    { setId: "b", channelId: "2", questions: [{ id: "x", question: "Q" }], createdAt: 0, messageIds: { "0": "11" }, answered: true },
  ] }));
  writeFileSync(join(bot, "approvals/posted/ab12cd34.json"), JSON.stringify({ id: "ab12cd34", hash: "h", msgId: "12" }));
  writeFileSync(join(bot, "approvals/pending/ab12cd34.json"), JSON.stringify({ id: "ab12cd34", expiresAt: Date.now() + 3600_000 }));
  // Before the bot ever published its list, a finished step is not known: the card stays listed.
  expect(run(dir, bot).sort()).toEqual(["answered", "approve", "menu", "rcpt-live", "step"]);
  // The bot's published ids (secret drops included) win while fresh; dead/answered receipt src (11) is excluded.
  writeFileSync(join(bot, "needs-you-steps.json"), JSON.stringify({ at: Date.now(), done: ["answered"], ids: ["10", "13"] }));
  expect(run(dir, bot).sort()).toEqual(["approve", "drop", "menu", "rcpt-live", "step"]);
  // Card needsyou-catch-all-questions: published rows without a card are printed too.
  writeFileSync(join(bot, "needs-you-steps.json"), JSON.stringify({ at: Date.now(), done: ["answered"], ids: ["10", "13"], rows: [{ key: "a/x", kind: "menu", label: "Q", link: `${U}10`, createdAt: 0 }, { key: "card:step", kind: "card", label: "St", link: "", createdAt: 0, card: "step" }] }));
  expect(run(dir, bot).sort()).toEqual(["-", "step"]);
  // A stale file (bot down or paused) falls back to asks.json + approvals.
  writeFileSync(join(bot, "needs-you-steps.json"), JSON.stringify({ at: Date.now() - 3600_000, done: ["answered"], ids: ["13"] }));
  expect(run(dir, bot).sort()).toEqual(["approve", "menu", "rcpt-live", "step"]);
});

// kit/bin/fm-needs-ntfy (moved into the kit, card needs-ntfy-live-step): its own self-test covers the push plan,
// including the vertex-close case (a plain follow-up q never pushes).
test("kit fm-needs-ntfy self-test passes", () => {
  const r = Bun.spawnSync(["python3", "-B", join(import.meta.dir, "..", "..", "kit", "bin", "fm-needs-ntfy"), "--test"], { env: { ...process.env, OMP_KIT_ENV: "/nonexistent" } });
  expect(r.stdout.toString() + r.stderr.toString()).toContain("all tests passed");
  expect(r.exitCode).toBe(0);
});
