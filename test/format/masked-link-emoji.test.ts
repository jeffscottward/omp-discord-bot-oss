import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

// Style rule (owner 2026-11-14, msg 1450000000759169024): an emoji goes before a masked link, never inside its
// text, as in the master queue: `🗂️ [Deleted messages](<url>)`. Whether an emoji inside the text stops Discord from
// rendering the link is not confirmed.
test("no masked-link text in src starts with an emoji", () => {
  const dir = join(import.meta.dir, "..", "..", "src");
  const bad: string[] = [];
  for (const f of readdirSync(dir, { recursive: true }) as string[]) {
    if (!f.endsWith(".ts")) continue;
    readFileSync(join(dir, f), "utf8").split("\n").forEach((line, i) => {
      if (/\[\s*\p{Extended_Pictographic}[^\]\n]*\]\(<?https?:|\[\s*\p{Extended_Pictographic}[^\]\n]*\]\(<?\$\{/u.test(line)) bad.push(`${f}:${i + 1}`);
    });
  }
  expect(bad).toEqual([]);
});
