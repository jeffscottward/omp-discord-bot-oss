/**
 * Card jev-voice-warm-front: time to first text of the voice front, today's cold `omp -p` per turn vs the resident
 * `omp --mode rpc` process (src/warmlight.ts). Same flags, prompt and system prompt as the bot (CALL_SYSTEM).
 *   bun scripts/bench/bench-warm-light.ts            # 10 casual messages each way; JSON lines, then the medians
 */
import { join } from "node:path";
import { OMP_BIN, STATE_DIR } from "../../src/config.ts";
import { CALL_SYSTEM, LIGHT_MODEL, lightArgs, lightCommand, lightFiles, lightPrompt, runLight, warmLightArgs, type LightResult } from "../../src/router/fastroute.ts";
import { WarmLight } from "../../src/router/warmlight.ts";

// The same 10 casual messages as scripts/bench/bench-fast-router.ts (importing it would run that script).
const CASUAL = [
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
const paths = lightFiles(join(STATE_DIR, "light"));
const prompt = (text: string) => lightPrompt(text, [], undefined, undefined, new Date());
const line = (mode: string, text: string, r: LightResult) =>
  console.log(JSON.stringify({ mode, text, firstTextMs: r.firstTextMs, durationMs: r.durationMs, ok: r.ok, escalate: r.escalate, warm: Boolean(r.warm) }));

const cold: number[] = [];
for (const text of CASUAL) {
  const cmd = lightCommand({ ompBin: OMP_BIN, args: lightArgs({ model: LIGHT_MODEL, prompt: prompt(text), overlay: paths.overlay, system: CALL_SYSTEM }), emptyMcp: paths.emptyMcp });
  const r = await runLight({ cmd, cwd: paths.work, keepAfterMarker: true });
  line("cold", text, r);
  if (r.firstTextMs !== undefined) cold.push(r.firstTextMs);
}

const ready = Promise.withResolvers<void>();
const warm = new WarmLight({
  name: "bench",
  cmd: () => lightCommand({ ompBin: OMP_BIN, args: warmLightArgs({ model: LIGHT_MODEL, overlay: paths.overlay, system: CALL_SYSTEM }), emptyMcp: paths.emptyMcp }),
  cwd: paths.work,
  log: (l) => (console.error(l), l.includes("warm-up") && ready.resolve()),
  warmup: "hi",
});
warm.start();
await ready.promise;
const hot: number[] = [];
for (const text of CASUAL) {
  while (warm.state !== "idle") await Bun.sleep(20); // the reset after the previous turn
  const r = await warm.run({ prompt: prompt(text), keepAfterMarker: true });
  if (!r) throw new Error(`warm process not idle (${warm.state})`);
  line("warm", text, r);
  if (r.firstTextMs !== undefined) hot.push(r.firstTextMs);
}
warm.close();
console.log(JSON.stringify({ coldMedianMs: median(cold), warmMedianMs: median(hot), coldRange: [Math.min(...cold), Math.max(...cold)], warmRange: [Math.min(...hot), Math.max(...hot)] }));
