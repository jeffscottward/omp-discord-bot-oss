// Card needsyou-stack-thread-menus (owner 2026-11-14, msg 1450000000763363328): a cardless menu posted in a stack
// thread (younger than STALE_MENU_MS) must appear under ✍️ Needs you on the master queue.
import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadOpenMenus } from "../../src/board/needsyou.ts";
import { needsRows, renderMasterPages } from "../../src/board/masterqueue.ts";

const THREAD = "1450000000255852544";
const now = 1_794_700_000_000;
const set = {
  setId: "mwgzznwt1",
  channelId: THREAD,
  card: null,
  questions: [{ id: "autostart", question: "Let autogrind start more cards by itself?", options: ["Yes", "No"] }],
  messageIds: { "0": "1450000000742391808" },
  createdAt: now - 30 * 60_000,
  sourceId: "1450000000738197504",
};

function asksFile(): string {
  const d = mkdtempSync(join(tmpdir(), "ny-thread-"));
  writeFileSync(join(d, "asks.json"), JSON.stringify({ sets: [set] }));
  return join(d, "asks.json");
}

// A stack thread under FIRSTMATE: not archived, no card named after it, no live job pane, not FIRSTMATE itself.
const threadInfo = async () => ({ name: "💬 discord stack", archived: false, trading: false });
const doneCard = { id: "ntfy-tap-discord", s: "done", t: "done card whose id ends like the thread name", cts: now - 3600_000 };

test("cardless stack-thread menu (<6 h) is listed under Needs you on the master queue", async () => {
  const menus = await loadOpenMenus({ asksFile: asksFile(), guildId: "g", chanInfo: threadInfo }, [doneCard] as never, undefined, now);
  expect(menus.map((m) => m.key)).toEqual(["mwgzznwt1/autostart"]);
  const rows = needsRows([], now, "", menus);
  const text = renderMasterPages(rows, now, "", 1900).join("\n");
  expect(text).toContain("✍️ **Needs you** (1)");
  expect(text).toContain(`/${THREAD}/1450000000742391808`);
});

test("a failed channel lookup is logged and keeps the row without the question text", async () => {
  const logs: string[] = [];
  const menus = await loadOpenMenus({ asksFile: asksFile(), guildId: "g", chanInfo: async () => { throw new Error("boom"); }, log: (s) => logs.push(s) }, [], undefined, now);
  expect(menus.map((m) => [m.key, m.label])).toEqual([["mwgzznwt1/autostart", "Question from another channel"]]);
  expect(logs.join("\n")).toContain(`chanInfo ${THREAD} failed: boom`);
  expect(logs.join("\n")).toContain("could not be read");
});
