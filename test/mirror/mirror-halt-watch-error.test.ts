import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Mirror, type MirrorEntry } from "../../src/mirror/mirror.ts";

describe("Mirror #halt drops watch.error.until on pane close", () => {
  test("closing a 429-dead pane clears e.watch.error", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mirror-halt-"));
    try {
      const m = new Mirror({} as ConstructorParameters<typeof Mirror>[0], join(dir, "mirror.json"), new Set<string>());
      const entry: MirrorEntry = {
        machine: "rig",
        paneId: "wB:p429",
        tabId: "wB:t429",
        workspace: "Github",
        tab: "test-429",
        name: "test-429",
        cwd: "/tmp",
        channelId: "ch-429",
        sessionFile: "/tmp/s.jsonl",
        archived: false,
        watch: {
          open: {},
          lastGrowth: 1000,
          error: { message: "429 rate_limit_error", ts: 1000, until: Date.now() + 600_000 },
        },
      };
      m.entries.push(entry);

      const fakeGuild = {
        channels: {
          cache: new Map(),
        },
      } as unknown as Parameters<Mirror["apply"]>[0];

      // Empty live pane list => pane closed => archive + #halt
      await m.apply(fakeGuild, "rig", []);

      expect(entry.archived).toBe(true);
      expect(entry.watch?.error).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
