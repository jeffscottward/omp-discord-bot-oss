/**
 * Card jev-fast-router step 4: time to first text for 10 casual messages, today's path vs the fast router.
 *   bun scripts/bench/bench-fast-router.ts before   # runOmp exactly as the bot runs it (channel model, tools, own session)
 *   bun scripts/bench/bench-fast-router.ts after    # router decision + light omp run (what the bot streams)
 * "before": the answer reaches Discord only when the run ends, so first text = run duration (Discord post excluded).
 * "after": router ms + light spawn-to-first-delta (Discord post excluded). Prints JSON lines and the medians.
 */
import { join } from "node:path";
import { decisionsFetch, ompAnthropicKey, ompToken } from "../../src/router/claudejudge.ts";
import { OMP_BIN, STATE_DIR } from "../../src/config.ts";
import { decideRoute, routerSkipReason, lightArgs, lightCommand, lightFiles, lightPrompt, runLight, FAST_ROUTER_DEFAULTS } from "../../src/router/fastroute.ts";
import { resetSession, runOmp } from "../../src/jobs/omp.ts";
import { buildPrompt } from "../../src/providers/preamble.ts";

export const CASUAL = [
  "hey, how's it going?",
  "thanks, that's great",
  "lol nice",
  "good morning!",
  "what's the capital of Portugal?",
  "how do you say thank you in Japanese?",
  "ok cool, sounds good",
  "what does HTTP 429 mean?",
  "nice work today 👍",
  "quick one: is a tomato a fruit?",
];

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
};

const mode = process.argv[2];
const firsts: number[] = [];
if (mode === "before") {
  const key = `bench-fastrouter-${Date.now()}`;
  for (const [i, text] of CASUAL.entries()) {
    const prompt = buildPrompt({ source: { kind: "owner", authorId: "bench" }, content: text, threadUrl: "https://discord.com/channels/0/0", where: "#bench", followUp: i > 0 });
    const r = await runOmp(key, join(STATE_DIR, "scratch"), prompt, { channelId: "bench" });
    firsts.push(r.durationMs);
    console.log(JSON.stringify({ mode, i, text, ok: r.ok, firstTextMs: r.durationMs, model: r.model, answer: r.stdout.slice(0, 80) }));
  }
  resetSession(key);
} else if (mode === "after") {
  const fetchFn = decisionsFetch({ claudeKeyFn: ompAnthropicKey(OMP_BIN) });
  const files = lightFiles(join(STATE_DIR, "light"));
  for (const [i, text] of CASUAL.entries()) {
    const skip = routerSkipReason({ text, attachments: 0, chosenModel: false, pinned: false, refs: false, automatic: false });
    if (skip) {
      console.log(JSON.stringify({ mode, i, text, tier: "heavy", by: "rule", detail: skip, note: "today's path" }));
      continue;
    }
    const t0 = Date.now();
    const d = await decideRoute(text, { fetchFn, keyFn: ompToken(OMP_BIN, "openrouter") });
    const routerMs = Date.now() - t0;
    if (d.tier !== "light") {
      console.log(JSON.stringify({ mode, i, text, tier: d.tier, by: d.by, detail: d.detail, routerMs, note: "today's path" }));
      continue;
    }
    const cmd = lightCommand({ ompBin: OMP_BIN, args: lightArgs({ model: FAST_ROUTER_DEFAULTS.lightModel, prompt: lightPrompt(text, []), overlay: files.overlay }), emptyMcp: files.emptyMcp });
    const r = await runLight({ cmd, cwd: files.work });
    const first = routerMs + (r.firstTextMs ?? r.durationMs);
    // Handed back (<<HEAVY>>) = nothing streamed: today's path answers it, so it has no fast first text.
    if (r.ok && !r.escalate) firsts.push(first);
    console.log(JSON.stringify({ mode, i, text, tier: d.tier, routerMs, lightFirstMs: r.firstTextMs, firstTextMs: first, totalMs: routerMs + r.durationMs, ok: r.ok, escalate: r.escalate, error: r.error, model: r.model, answer: r.text.slice(0, 80) }));
  }
} else {
  console.error("usage: bun scripts/bench/bench-fast-router.ts before|after");
  process.exit(2);
}
console.log(JSON.stringify({ mode, n: firsts.length, medianFirstTextMs: firsts.length ? median(firsts) : null, all: firsts }));
process.exit(0);
