#!/usr/bin/env bun
/**
 * recommend-deny (owner 2026-11-08): when the advice is "do not approve", turn the request's Deny button green.
 * Usage: bun scripts/recommend-deny.ts <approval-id> "<short reason in plain words>"
 */
const [id, ...rest] = process.argv.slice(2);
if (!id) {
  console.error('usage: recommend-deny <approval-id> "<reason>"');
  process.exit(2);
}
const port = Number(process.env.OMP_BOT_HTTP_PORT ?? 47821);
const r = await globalThis.fetch(`http://127.0.0.1:${port}/approvals/recommend-deny`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ id, reason: rest.join(" ") || "not needed" }),
});
const j = (await r.json().catch(() => ({}))) as { ok?: boolean; result?: string; error?: string };
console.log(j.ok ? `⛔ ${id}: Deny is now the green, recommended button.` : `recommend-deny ${id}: ${j.result ?? j.error ?? `HTTP ${r.status}`}`);
process.exit(j.ok ? 0 : 1);
