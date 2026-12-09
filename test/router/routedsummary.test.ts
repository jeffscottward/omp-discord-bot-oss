import { describe, expect, test } from "bun:test";
import { lastRoutedLine, type Entry } from "../../src/channels/fmclean.ts";
import { routedFallbackTitle, routedSource, safeLabel, summarizeRouted } from "../../src/router/routedsummary.ts";

const routed = (p: Partial<Entry>): Entry => ({ id: "1", kind: "owner-routed", state: "tracked", channelId: "c", at: 1, stack: "discord", copyUrl: "https://discord.com/channels/1/2/3", ...p }) as Entry;
const okFetch = (text: string, seen?: { body?: string }) => (async (_u: unknown, init?: RequestInit) => {
  if (seen) seen.body = String(init?.body);
  return new Response(JSON.stringify({ content: [{ type: "text", text }] }), { status: 200 });
}) as unknown as typeof fetch;

describe("routed rows (card routed-rows-short)", () => {
  test("URL-only message: never a URL label", () => {
    const t = routedFallbackTitle("https://www.instagram.com/reel/DQabc123/?igsh=xyz");
    expect(t).toBe("Instagram link: reel");
    const line = lastRoutedLine([routed({ title: "https://www.instagram.com/reel/DQabc123/" })], 5, () => "💬");
    expect(line).toContain("[Instagram link: reel](<https://discord.com/channels/1/2/3>)");
    expect(line).not.toMatch(/\[https?:/);
  });
  test("drops 'from <user>:' and cuts to 20", () => {
    expect(routedSource("from x.r0ck: fix the board")).toBe("fix the board");
    const t = routedFallbackTitle(`from x.r0ck: ${"word ".repeat(30)}`);
    expect(t.startsWith("from")).toBe(false);
    expect(t.length).toBeLessThanOrEqual(20);
  });
  test("markdown characters removed, brackets escaped", () => {
    expect(safeLabel("**Fix** `the` [board] <now>")).toBe("Fix the \\[board\\] now");
    expect(safeLabel("see https://github.com/a/b/pull/3 now")).toBe("see GitHub PR now");
  });
  test("summary: Haiku answer used and cached on the row", async () => {
    const seen: { body?: string } = {};
    const s = await summarizeRouted("from x.r0ck: please make the master queue rows short and readable", { keyFn: async () => "tok", fetchFn: okFetch("Shorten master queue rows.", seen) });
    expect(s).toBe("Shorten master queue rows");
    expect(JSON.parse(seen.body!).model).toBe("claude-haiku-4-5");
    expect(seen.body).not.toContain("x.r0ck");
    const line = lastRoutedLine([routed({ title: "please make the master queue rows short", summary: s! })]);
    expect(line).toContain("[Shorten master queue rows](<");
  });
  test("fallback: model failure or bad output gives null", async () => {
    const fail = (async () => new Response("err", { status: 500 })) as unknown as typeof fetch;
    expect(await summarizeRouted("hello there", { keyFn: async () => "tok", fetchFn: fail })).toBeNull();
    expect(await summarizeRouted("hello there", { keyFn: async () => { throw new Error("no key"); } })).toBeNull();
    expect(await summarizeRouted("hello", { keyFn: async () => "tok", fetchFn: okFetch("one two three four five six seven eight nine ten eleven") })).toBeNull();
    expect(lastRoutedLine([routed({ title: "fix the thing now please" })])).toContain("[fix the thing now p…](<");
  });
});
