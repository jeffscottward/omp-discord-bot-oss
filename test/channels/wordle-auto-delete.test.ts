import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  deleteAutoDeleteAppMessage,
  guardRest,
  handleAutoDeleteAppMessage,
  isAutoDeleteAppMessage,
  sweepGuildAutoDeleteAppMessages,
  type AutoDeleteMessageLike,
  type AutoDeleteSweepRest,
} from "../../src/channels/fmguard.ts";
import { WORDLE_APP_ID } from "../../src/config.ts";

const GUILD = "100000000000000002";
const OTHER_GUILD = "100000000000000099";
const FM_CHANNEL = "100000000000000031";
const MQ_CHANNEL = "100000000000000044";
const THREAD_CHANNEL = "100000000000000055";
const DM_CHANNEL = "100000000000000066";
const OWNER = "100000000000000001";
const OTHER_APP = "100000000000000777";
const SECOND_BLOCKED_APP = "100000000000000888";

function makeMessage(overrides: Partial<AutoDeleteMessageLike> = {}): {
  msg: AutoDeleteMessageLike;
  deleted: () => number;
} {
  let deleteCalls = 0;
  const msg: AutoDeleteMessageLike = {
    id: "110000000000000001",
    channelId: MQ_CHANNEL,
    guildId: GUILD,
    author: { id: WORDLE_APP_ID },
    channel: { isDMBased: () => false },
    delete: async () => {
      deleteCalls++;
    },
    ...overrides,
  };
  return { msg, deleted: () => deleteCalls };
}

describe("wordle-auto-delete-guard: live MessageCreate handler", () => {
  test("Wordle-authored guild message is deleted, logged once, and blocks downstream routing", async () => {
    const logs: string[] = [];
    const { promise, resolve } = Promise.withResolvers<boolean>();
    const { msg, deleted } = makeMessage();
    let routed = false;

    const handled = handleAutoDeleteAppMessage(msg, {
      appIds: [WORDLE_APP_ID],
      guildId: GUILD,
      log: (line) => logs.push(line),
      onDone: resolve,
    });
    if (!handled) routed = true;

    expect(handled).toBe(true);
    expect(routed).toBe(false);
    expect(await promise).toBe(true);
    expect(deleted()).toBe(1);
    expect(logs).toEqual([
      `auto-delete-app: deleted msg ${msg.id} by app ${WORDLE_APP_ID} in channel ${MQ_CHANNEL} (live)`,
    ]);
  });

  test("Wordle-authored message in FIRSTMATE is deleted through guardRest while non-Wordle FIRSTMATE deletes stay blocked", async () => {
    const sent: string[] = [];
    const logs: string[] = [];
    const rest = {
      request: async (o: { method: string; fullRoute: string }) => {
        sent.push(`${o.method} ${o.fullRoute}`);
      },
    };
    guardRest(rest, FM_CHANNEL, (line) => logs.push(line));

    const wordleInFm: AutoDeleteMessageLike = {
      id: "110000000000000010",
      channelId: FM_CHANNEL,
      guildId: GUILD,
      author: { id: WORDLE_APP_ID },
      channel: { isDMBased: () => false },
      delete: () => rest.request({ method: "DELETE", fullRoute: `/channels/${FM_CHANNEL}/messages/110000000000000010` }),
    };
    const ownerInFm: AutoDeleteMessageLike = {
      id: "110000000000000011",
      channelId: FM_CHANNEL,
      guildId: GUILD,
      author: { id: OWNER },
      channel: { isDMBased: () => false },
      delete: () => rest.request({ method: "DELETE", fullRoute: `/channels/${FM_CHANNEL}/messages/110000000000000011` }),
    };

    const ok = await deleteAutoDeleteAppMessage(wordleInFm, {
      appIds: [WORDLE_APP_ID],
      guildId: GUILD,
      log: (line) => logs.push(line),
    });
    expect(ok).toBe(true);
    expect(sent).toEqual([`DELETE /channels/${FM_CHANNEL}/messages/110000000000000010`]);

    // Non-Wordle message in FIRSTMATE is untouched by the guard AND direct delete remains blocked by fmguard.
    expect(await deleteAutoDeleteAppMessage(ownerInFm, { appIds: [WORDLE_APP_ID], guildId: GUILD })).toBe(false);
    await expect(ownerInFm.delete()).rejects.toThrow("blocked");
  });

  test("Wordle-authored message in a guild thread is deleted", async () => {
    const { msg, deleted } = makeMessage({ channelId: THREAD_CHANNEL });
    const ok = await deleteAutoDeleteAppMessage(msg, { appIds: [WORDLE_APP_ID], guildId: GUILD });
    expect(ok).toBe(true);
    expect(deleted()).toBe(1);
  });

  test("other authors and apps are untouched and continue to normal routing", async () => {
    for (const authorId of [OWNER, OTHER_APP]) {
      const { msg, deleted } = makeMessage({ author: { id: authorId } });
      const handled = handleAutoDeleteAppMessage(msg, { appIds: [WORDLE_APP_ID], guildId: GUILD });
      expect(handled).toBe(false);
      expect(deleted()).toBe(0);
    }
    const noAuthor = makeMessage({ author: null });
    expect(handleAutoDeleteAppMessage(noAuthor.msg, { appIds: [WORDLE_APP_ID], guildId: GUILD })).toBe(false);
    expect(noAuthor.deleted()).toBe(0);
  });

  test("DM messages from Wordle are never touched", async () => {
    const dmNullGuild = makeMessage({
      channelId: DM_CHANNEL,
      guildId: null,
      channel: { isDMBased: () => true },
    });
    expect(isAutoDeleteAppMessage(dmNullGuild.msg, { appIds: [WORDLE_APP_ID], guildId: GUILD })).toBe(false);
    expect(handleAutoDeleteAppMessage(dmNullGuild.msg, { appIds: [WORDLE_APP_ID], guildId: GUILD })).toBe(false);
    expect(dmNullGuild.deleted()).toBe(0);

    // Defense in depth: even if guildId were somehow populated, a DM-based channel is never touched.
    const dmFlag = makeMessage({
      channelId: DM_CHANNEL,
      guildId: GUILD,
      channel: { isDMBased: () => true },
    });
    expect(handleAutoDeleteAppMessage(dmFlag.msg, { appIds: [WORDLE_APP_ID], guildId: GUILD })).toBe(false);
    expect(dmFlag.deleted()).toBe(0);
  });

  test("messages from another guild or when appIds is empty are untouched", async () => {
    const otherGuild = makeMessage({ guildId: OTHER_GUILD });
    expect(handleAutoDeleteAppMessage(otherGuild.msg, { appIds: [WORDLE_APP_ID], guildId: GUILD })).toBe(false);
    expect(otherGuild.deleted()).toBe(0);

    const disabled = makeMessage();
    expect(handleAutoDeleteAppMessage(disabled.msg, { appIds: [], guildId: GUILD })).toBe(false);
    expect(disabled.deleted()).toBe(0);
  });

  test("delete failure is logged and non-fatal, and message is still not routed", async () => {
    const logs: string[] = [];
    const { promise, resolve } = Promise.withResolvers<boolean>();
    const { msg } = makeMessage({
      delete: async () => {
        throw new Error("Missing Permissions (50013)");
      },
    });

    const handled = handleAutoDeleteAppMessage(msg, {
      appIds: [WORDLE_APP_ID],
      guildId: GUILD,
      log: (line) => logs.push(line),
      onDone: resolve,
    });
    expect(handled).toBe(true);
    expect(await promise).toBe(false);
    expect(logs).toEqual([
      `auto-delete-app: failed to delete msg ${msg.id} by app ${WORDLE_APP_ID} in channel ${MQ_CHANNEL} (live): Missing Permissions (50013)`,
    ]);
  });
});

describe("wordle-auto-delete-guard: startup guild sweep", () => {
  test("sweeps surviving Wordle messages across channels including FIRSTMATE, skipping context messages from other authors", async () => {
    const sent: string[] = [];
    const queries: string[] = [];
    const logs: string[] = [];
    const rawRest = {
      request: async (o: { method: string; fullRoute: string }) => {
        sent.push(`${o.method} ${o.fullRoute}`);
      },
    };
    guardRest(rawRest, FM_CHANNEL, (line) => logs.push(line));

    const rest: AutoDeleteSweepRest = {
      get: async (route, opts) => {
        queries.push(`${route}?${opts?.query?.toString() ?? ""}`);
        return {
          total_results: 2,
          messages: [
            [
              { id: "110000000000000100", channel_id: FM_CHANNEL, author: { id: OWNER }, hit: false },
              { id: "110000000000000101", channel_id: FM_CHANNEL, author: { id: WORDLE_APP_ID }, hit: true },
            ],
            [
              { id: "110000000000000102", channel_id: MQ_CHANNEL, author: { id: WORDLE_APP_ID }, hit: true },
              { id: "110000000000000103", channel_id: MQ_CHANNEL, author: { id: OTHER_APP }, hit: false },
            ],
          ],
        };
      },
      delete: (route) => rawRest.request({ method: "DELETE", fullRoute: route }),
    };

    const res = await sweepGuildAutoDeleteAppMessages({
      rest,
      guildId: GUILD,
      appIds: [WORDLE_APP_ID],
      log: (line) => logs.push(line),
    });

    expect(queries).toEqual([`/guilds/${GUILD}/messages/search?author_id=${WORDLE_APP_ID}&include_nsfw=true`]);
    expect(res).toEqual({ scannedApps: 1, matched: 2, deleted: 2, failed: 0, truncated: false });
    expect(sent).toEqual([
      `DELETE /channels/${FM_CHANNEL}/messages/110000000000000101`,
      `DELETE /channels/${MQ_CHANNEL}/messages/110000000000000102`,
    ]);
    expect(logs.filter((l) => l.includes("deleted msg"))).toEqual([
      `auto-delete-app: deleted msg 110000000000000101 by app ${WORDLE_APP_ID} in channel ${FM_CHANNEL} (startup-sweep)`,
      `auto-delete-app: deleted msg 110000000000000102 by app ${WORDLE_APP_ID} in channel ${MQ_CHANNEL} (startup-sweep)`,
    ]);
  });

  test("paginates before deleting, deduplicates ids, and retries 202 indexing responses", async () => {
    const deletedRoutes: string[] = [];
    const sleeps: number[] = [];
    let getCalls = 0;

    const rest: AutoDeleteSweepRest = {
      get: async (_route, opts) => {
        getCalls++;
        const offset = Number(opts?.query?.get("offset") ?? "0");
        if (getCalls === 1) return { retry_after: 2 };
        if (offset === 0) {
          return {
            total_results: 27,
            messages: [
              [{ id: "110000000000000201", channel_id: MQ_CHANNEL, author: { id: WORDLE_APP_ID } }],
              [{ id: "110000000000000202", channel_id: MQ_CHANNEL, author: { id: WORDLE_APP_ID } }],
            ],
          };
        }
        return {
          total_results: 27,
          messages: [
            [{ id: "110000000000000202", channel_id: MQ_CHANNEL, author: { id: WORDLE_APP_ID } }], // duplicate
            [{ id: "110000000000000203", channel_id: THREAD_CHANNEL, author: { id: WORDLE_APP_ID } }],
          ],
        };
      },
      delete: async (route) => {
        // Must have completed all search pages before issuing any delete.
        expect(getCalls).toBe(3);
        deletedRoutes.push(route);
      },
    };

    const res = await sweepGuildAutoDeleteAppMessages({
      rest,
      guildId: GUILD,
      appIds: [WORDLE_APP_ID],
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });

    expect(sleeps).toEqual([2000]);
    expect(res).toEqual({ scannedApps: 1, matched: 3, deleted: 3, failed: 0, truncated: false });
    expect(deletedRoutes).toEqual([
      `/channels/${MQ_CHANNEL}/messages/110000000000000201`,
      `/channels/${MQ_CHANNEL}/messages/110000000000000202`,
      `/channels/${THREAD_CHANNEL}/messages/110000000000000203`,
    ]);
  });

  test("continues deleting remaining hits when one delete fails, and continues across app ids on search error", async () => {
    const logs: string[] = [];
    const deletedRoutes: string[] = [];
    const rest: AutoDeleteSweepRest = {
      get: async (_route, opts) => {
        const author = opts?.query?.get("author_id");
        if (author === WORDLE_APP_ID) throw new Error("transient 503");
        return {
          total_results: 2,
          messages: [
            [{ id: "110000000000000301", channel_id: MQ_CHANNEL, author: { id: SECOND_BLOCKED_APP } }],
            [{ id: "110000000000000302", channel_id: MQ_CHANNEL, author: { id: SECOND_BLOCKED_APP } }],
          ],
        };
      },
      delete: async (route) => {
        if (route.endsWith("301")) throw new Error("Unknown Message (10008)");
        deletedRoutes.push(route);
      },
    };

    const res = await sweepGuildAutoDeleteAppMessages({
      rest,
      guildId: GUILD,
      appIds: [WORDLE_APP_ID, SECOND_BLOCKED_APP],
      log: (line) => logs.push(line),
    });

    expect(res).toEqual({ scannedApps: 2, matched: 2, deleted: 1, failed: 1, truncated: false });
    expect(deletedRoutes).toEqual([`/channels/${MQ_CHANNEL}/messages/110000000000000302`]);
    expect(logs.some((l) => l.includes("startup sweep search failed") && l.includes("transient 503"))).toBe(true);
    expect(logs.some((l) => l.includes("failed to delete msg 110000000000000301") && l.includes("Unknown Message"))).toBe(true);
    expect(logs.some((l) => l.includes("deleted msg 110000000000000302"))).toBe(true);
  });

  test("no-op when appIds is empty or guildId is missing", async () => {
    let calls = 0;
    const rest: AutoDeleteSweepRest = {
      get: async () => {
        calls++;
        return { messages: [] };
      },
      delete: async () => {
        calls++;
      },
    };
    expect(await sweepGuildAutoDeleteAppMessages({ rest, guildId: GUILD, appIds: [] })).toEqual({
      scannedApps: 0,
      matched: 0,
      deleted: 0,
      failed: 0,
      truncated: false,
    });
    expect(await sweepGuildAutoDeleteAppMessages({ rest, guildId: "", appIds: [WORDLE_APP_ID] })).toEqual({
      scannedApps: 0,
      matched: 0,
      deleted: 0,
      failed: 0,
      truncated: false,
    });
    expect(calls).toBe(0);
  });
});

describe("wordle-auto-delete-guard: main.ts MessageCreate ordering", () => {
  test("handleAutoDeleteAppMessage runs first in MessageCreate before all routing and board hooks", () => {
    const mainSrc = readFileSync(join(import.meta.dir, "..", "..", "src", "main.ts"), "utf8");
    const marker = "client.on(Events.MessageCreate, (msg) => {";
    const idx = mainSrc.indexOf(marker);
    expect(idx).toBeGreaterThan(-1);
    const body = mainSrc.slice(idx + marker.length, idx + marker.length + 300);
    const firstLine = body.trimStart().split("\n")[0] ?? "";
    expect(firstLine).toContain("handleAutoDeleteAppMessage(msg,");
    expect(firstLine).toContain("return;");
  });
});
