import { describe, expect, test } from "bun:test";
import { appGuardDelete, assertNotChiefDelete, boardDelete, mcDeleteBlocked, guardRest, ownerDelete } from "../../src/channels/mcguard.ts";

const MC = "1450000000037748736";
const OTHER = "1111111111111111111";

function fakeRest() {
  const sent: string[] = [];
  const rest = { request: async (o: { method: string; fullRoute: string }) => void sent.push(`${o.method} ${o.fullRoute}`) };
  const logs: string[] = [];
  guardRest(rest, MC, (s) => logs.push(s));
  return { rest, sent, logs };
}

describe("fm-no-deletes-all guard", () => {
  test("Chief message delete is refused and logged; nothing is sent", async () => {
    const { rest, sent, logs } = fakeRest();
    await expect(rest.request({ method: "DELETE", fullRoute: `/channels/${MC}/messages/123456789012345678` })).rejects.toThrow("blocked");
    expect(sent).toEqual([]);
    expect(logs[0]).toContain("mc-guard: kept");
  });
  test("Chief bulk-delete is refused", async () => {
    const { rest, sent } = fakeRest();
    await expect(rest.request({ method: "POST", fullRoute: `/channels/${MC}/messages/bulk-delete` })).rejects.toThrow();
    expect(sent).toEqual([]);
  });
  test("the same deletes in another channel still go out", async () => {
    const { rest, sent } = fakeRest();
    await rest.request({ method: "DELETE", fullRoute: `/channels/${OTHER}/messages/123456789012345678` });
    await rest.request({ method: "POST", fullRoute: `/channels/${OTHER}/messages/bulk-delete` });
    expect(sent.length).toBe(2);
  });
  test("other Chief requests (post, edit, own reaction removal) still go out", async () => {
    const { rest, sent } = fakeRest();
    await rest.request({ method: "POST", fullRoute: `/channels/${MC}/messages` });
    await rest.request({ method: "PATCH", fullRoute: `/channels/${MC}/messages/123456789012345678` });
    await rest.request({ method: "DELETE", fullRoute: `/channels/${MC}/messages/123456789012345678/reactions/%E2%9C%85/@me` });
    expect(sent.length).toBe(3);
  });
  test("board pages may replace themselves inside boardDelete, also across awaits", async () => {
    const { rest, sent } = fakeRest();
    await boardDelete(async () => {
      await Promise.resolve();
      await rest.request({ method: "DELETE", fullRoute: `/channels/${MC}/messages/123456789012345678` });
    });
    expect(sent.length).toBe(1);
    await expect(rest.request({ method: "DELETE", fullRoute: `/channels/${MC}/messages/123456789012345679` })).rejects.toThrow();
  });
  test("script helper: full API URL in Chief throws; other channel passes", () => {
    expect(() => assertNotChiefDelete("DELETE", `https://discord.com/api/v10/channels/${MC}/messages/1234567890123456789`, MC)).toThrow();
    expect(() => assertNotChiefDelete("DELETE", `https://discord.com/api/v10/channels/${OTHER}/messages/1234567890123456789`, MC)).not.toThrow();
    expect(mcDeleteBlocked("DELETE", `/channels/${MC}/messages/1`, "")).toBe(false);
  });
});

describe("fm-no-deletes-all paths", () => {
  test("master queue dropMessages may still replace its own board pages in Chief", async () => {
    const { dropMessages } = await import("../../src/board/masterqueue.ts");
    const { rest, sent } = fakeRest();
    const msg = (id: string) => ({ id, delete: () => rest.request({ method: "DELETE", fullRoute: `/channels/${MC}/messages/${id}` }) });
    const ch = { bulkDelete: (ids: string[]) => rest.request({ method: "POST", fullRoute: `/channels/${MC}/messages/bulk-delete` }).then(() => ids) };
    await dropMessages(ch as never, [msg("1"), msg("2")] as never, Date.now());
    expect(sent.length).toBe(2);
  });
  test("a plain (non-board) Chief delete through the same message object is kept", async () => {
    const { rest, sent } = fakeRest();
    await rest.request({ method: "DELETE", fullRoute: `/channels/${MC}/messages/1` }).catch(() => undefined);
    expect(sent).toEqual([]);
  });
  for (const script of ["mc-history-sweep.ts", "ops/chief-declutter.ts"]) {
    test(`${script} --apply refuses before any Discord call`, () => {
      const p = Bun.spawnSync(["bun", `scripts/${script}`, "--apply"], { env: { ...process.env, DISCORD_BOT_TOKEN: "x" } });
      expect(p.exitCode).toBe(2);
      expect(p.stderr.toString()).toContain("refused");
    });
  }
  test("notify-owner --delete in Chief throws before fetch", async () => {
    const src = await Bun.file("scripts/notify-owner.ts").text();
    expect(src.indexOf("assertNotChiefDelete(")).toBeLessThan(src.indexOf('method: "DELETE"'));
  });
});

describe("fm-remove-button-guard: owner Remove", () => {
  test("ownerDelete lets exactly the named ids through, across awaits", async () => {
    const { rest, sent } = fakeRest();
    await ownerDelete(["111111111111111111", "222222222222222222"], async () => {
      await Promise.resolve();
      await rest.request({ method: "DELETE", fullRoute: `/channels/${MC}/messages/111111111111111111` });
      await rest.request({ method: "DELETE", fullRoute: `/channels/${MC}/messages/222222222222222222` });
      await expect(rest.request({ method: "DELETE", fullRoute: `/channels/${MC}/messages/333333333333333333` })).rejects.toThrow("blocked");
      await expect(rest.request({ method: "POST", fullRoute: `/channels/${MC}/messages/bulk-delete` })).rejects.toThrow("blocked");
    });
    expect(sent.length).toBe(2);
  });
  test("automatic deletes outside the owner scope stay blocked", async () => {
    const { rest, sent } = fakeRest();
    await ownerDelete(["111111111111111111"], async () => {});
    await expect(rest.request({ method: "DELETE", fullRoute: `/channels/${MC}/messages/111111111111111111` })).rejects.toThrow("blocked");
    expect(sent).toEqual([]);
  });
});

describe("wordle-auto-delete-guard: appGuardDelete", () => {
  test("appGuardDelete lets exactly the named ids through in Chief, across awaits, and keeps bulk-delete blocked", async () => {
    const { rest, sent } = fakeRest();
    await appGuardDelete(["111111111111111111"], async () => {
      await Promise.resolve();
      await rest.request({ method: "DELETE", fullRoute: `/channels/${MC}/messages/111111111111111111` });
      await expect(rest.request({ method: "DELETE", fullRoute: `/channels/${MC}/messages/222222222222222222` })).rejects.toThrow("blocked");
      await expect(rest.request({ method: "POST", fullRoute: `/channels/${MC}/messages/bulk-delete` })).rejects.toThrow("blocked");
    });
    expect(sent).toEqual([`DELETE /channels/${MC}/messages/111111111111111111`]);
    await expect(rest.request({ method: "DELETE", fullRoute: `/channels/${MC}/messages/111111111111111111` })).rejects.toThrow("blocked");
  });
});
