import { describe, expect, test } from "bun:test";
import { deleteOldStackCopy } from "../../src/channels/fmclean.ts";

describe("deleteOldStackCopy", () => {
  const FM_ID = "1450000000025165824";
  const SOURCE_THREAD_ID = "1450000000192937984";
  const OLD_MSG_ID = "1450000001023410176";

  test("deletes the old copy in the source stack thread", async () => {
    const calls: string[] = [];
    const deleted = await deleteOldStackCopy(
      `https://discord.com/channels/1450000000008388608/${SOURCE_THREAD_ID}/${OLD_MSG_ID}`,
      FM_ID,
      {
        fetchChannel: async (chId) => {
          calls.push(`ch:${chId}`);
          return {
            fetchMessage: async (msgId) => {
              calls.push(`msg:${msgId}`);
              return {
                delete: async () => {
                  calls.push("delete");
                },
              };
            },
          };
        },
      },
    );

    expect(deleted).toBe(true);
    expect(calls).toEqual([`ch:${SOURCE_THREAD_ID}`, `msg:${OLD_MSG_ID}`, "delete"]);
  });

  test("never deletes messages in FIRSTMATE", async () => {
    let fetched = false;
    const deleted = await deleteOldStackCopy(
      `https://discord.com/channels/1450000000008388608/${FM_ID}/${OLD_MSG_ID}`,
      FM_ID,
      {
        fetchChannel: async () => {
          fetched = true;
          return null;
        },
      },
    );

    expect(deleted).toBe(false);
    expect(fetched).toBe(false);
  });

  test("is non-fatal when the old copy is already deleted or missing", async () => {
    const missing = await deleteOldStackCopy(
      `https://discord.com/channels/1450000000008388608/${SOURCE_THREAD_ID}/${OLD_MSG_ID}`,
      FM_ID,
      {
        fetchChannel: async () => ({
          fetchMessage: async () => null,
        }),
      },
    );
    expect(missing).toBe(false);

    const threw = await deleteOldStackCopy(
      `https://discord.com/channels/1450000000008388608/${SOURCE_THREAD_ID}/${OLD_MSG_ID}`,
      FM_ID,
      {
        fetchChannel: async () => ({
          fetchMessage: async () => ({
            delete: async () => {
              throw new Error("Unknown Message");
            },
          }),
        }),
      },
    );
    expect(threw).toBe(false);

    expect(await deleteOldStackCopy(undefined, FM_ID, { fetchChannel: async () => null })).toBe(false);
  });

  test("also deletes bot replies referencing the old copy (e.g. Stopped) and leaves other messages", async () => {
    const deletedIds: string[] = [];
    const deleted = await deleteOldStackCopy(
      `https://discord.com/channels/1450000000008388608/${SOURCE_THREAD_ID}/${OLD_MSG_ID}`,
      FM_ID,
      {
        fetchChannel: async () => ({
          fetchMessage: async () => ({
            delete: async () => {
              deletedIds.push(OLD_MSG_ID);
            },
          }),
          fetchAfter: async () => [
            {
              bot: true,
              replyTo: OLD_MSG_ID,
              delete: async () => {
                deletedIds.push("stopped-reply");
              },
            },
            {
              bot: false,
              replyTo: OLD_MSG_ID,
              delete: async () => {
                deletedIds.push("user-reply");
              },
            },
            {
              bot: true,
              replyTo: "other-msg-id",
              delete: async () => {
                deletedIds.push("unrelated-bot-reply");
              },
            },
          ],
        }),
      },
    );

    expect(deleted).toBe(true);
    expect(deletedIds).toEqual([OLD_MSG_ID, "stopped-reply"]);
  });
});
