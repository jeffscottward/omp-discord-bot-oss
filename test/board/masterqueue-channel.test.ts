import { describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MASTER_QUEUE_CHANNEL_NAME, MasterQueueChannelResolver, saveMasterQueueChannelId } from "../../src/board/masterqueue.ts";
import { sortedChannelIds } from "../../src/mirror/mirror.ts";

describe("dedicated Master Queue channel", () => {
  test("returns existing channel id without creating", async () => {
    let created = 0;
    const resolver = new MasterQueueChannelResolver({
      getChannelId: () => "MQ1",
      createChannel: async () => {
        created++;
        return "MQ2";
      },
      saveChannelId: () => {},
      log: () => {},
    });
    expect(await resolver.resolve()).toBe("MQ1");
    expect(created).toBe(0);
  });

  test("creates channel once when unset and saves id", async () => {
    let id = "";
    let created = 0;
    const logs: string[] = [];
    const resolver = new MasterQueueChannelResolver({
      getChannelId: () => id,
      createChannel: async () => {
        created++;
        return "MQ9";
      },
      saveChannelId: (saved) => {
        id = saved;
      },
      log: (s) => logs.push(s),
    });

    const [a, b] = await Promise.all([resolver.resolve(), resolver.resolve()]);
    expect(a).toBe("MQ9");
    expect(b).toBe("MQ9");
    expect(created).toBe(1);
    expect(id).toBe("MQ9");
    expect(logs.some((l) => l.includes(MASTER_QUEUE_CHANNEL_NAME) && l.includes("MQ9"))).toBe(true);
  });

  test("never retries channel creation in a loop after failure", async () => {
    let created = 0;
    const logs: string[] = [];
    const resolver = new MasterQueueChannelResolver({
      getChannelId: () => "",
      createChannel: async () => {
        created++;
        throw new Error("missing permissions");
      },
      saveChannelId: () => {},
      log: (s) => logs.push(s),
    });

    expect(await resolver.resolve()).toBe("");
    expect(await resolver.resolve()).toBe("");
    expect(created).toBe(1);
    expect(logs.some((l) => l.includes("create failed"))).toBe(true);
  });

  test("saveMasterQueueChannelId writes backup and updates config.json", () => {
    const dir = mkdtempSync(join(tmpdir(), "mq-chan-"));
    const f = join(dir, "config.json");
    writeFileSync(f, JSON.stringify({ guildId: "g", chiefChannelId: "MC1" }) + "\n", { mode: 0o600 });
    saveMasterQueueChannelId(f, "MQ9");
    expect(JSON.parse(readFileSync(f, "utf8"))).toEqual({
      guildId: "g",
      chiefChannelId: "MC1",
      masterQueueChannelId: "MQ9",
    });
    expect(readdirSync(dir).some((n) => n.startsWith("config.json.before-master-queue-"))).toBe(true);
  });

  test("sortedChannelIds hoists masterQueueId #1, chiefId #2, usageId #3 ahead of all other channels", () => {
    const chans = [
      { id: "z", name: "🎮-z" },
      { id: "u", name: "📊-usage" },
      { id: "mq", name: "📋-master-queue" },
      { id: "mc", name: "👷‍♂️-chief" },
      { id: "a", name: "👷‍♂️-aaa-before-chief" },
      { id: "b", name: "🛠️-fxplex" },
    ];
    expect(sortedChannelIds(chans, "mc", "u", "mq")).toEqual(["mq", "mc", "u", "a", "b", "z"]);
    expect(sortedChannelIds(chans, "mc", "u", "")).toEqual(["mc", "u", "a", "b", "z", "mq"]);
    expect(sortedChannelIds(chans, "mc", "u", "other-cat")).toEqual(["mc", "u", "a", "b", "z", "mq"]);
  });

  test("sortedChannelIds places finishedJobsId at index 2 (right under chief, above usage) and authDropsId at index 4", () => {
    const chans = [
      { id: "z", name: "🎮-z" },
      { id: "ad", name: "🔐-auth-drops" },
      { id: "u", name: "📊-usage" },
      { id: "fj", name: "✅-finished-jobs" },
      { id: "mq", name: "📋-master-queue" },
      { id: "mc", name: "👷‍♂️-chief" },
      { id: "a", name: "👷‍♂️-aaa-before-chief" },
    ];
    expect(sortedChannelIds(chans, "mc", "u", "mq", "fj", "ad")).toEqual(["mq", "mc", "fj", "u", "ad", "a", "z"]);
    // When auth-drops is in another category, remaining channels follow usage
    expect(sortedChannelIds(chans.filter((c) => c.id !== "ad"), "mc", "u", "mq", "fj", "ad")).toEqual(["mq", "mc", "fj", "u", "a", "z"]);
  });

  test("sortedChannelIds handles missing chiefId or duplicate pinned ids cleanly", () => {
    const chans = [
      { id: "z", name: "🎮-z" },
      { id: "mq", name: "📋-master-queue" },
      { id: "u", name: "📊-usage" },
    ];
    expect(sortedChannelIds(chans, "", "u", "mq")).toEqual(["mq", "u", "z"]);
    expect(sortedChannelIds(chans, "mq", "u", "mq")).toEqual(["mq", "u", "z"]);
  });
});
