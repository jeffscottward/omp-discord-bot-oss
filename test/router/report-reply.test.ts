// Card fm-reply-to-report-stack-route (owner 2026-12-24): a reply in Chief to a bot report goes to the report's stack.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CONFIG } from "../../src/config.ts";
import { cardForMirroredPane, replyTargetOf } from "../../src/main/board-helpers.ts";
import { startHttp } from "../../src/http.ts";
import { DEFAULT_ROUTER, GENERAL, shouldKeepReplyInChief } from "../../src/router/router.ts";
import { StackRouter } from "../../src/router/stackroute.ts";

const PLAN = "📈 **Daily Vertex Full Confirmed-Bottom Redeployment Plan**\n- Regime: neutral\n- Next check: tomorrow";
const REPLY = "Can I play back how the portfolio changed over the last month?"; // the 16:00 case: no word "vertex"
const CARDS = [
  { id: "tts-voice-swap", stack: "infra", area: "Tools", s: "running" },
  { id: "area-only-card", area: "Vertex", s: "running" },
  { id: "old-pane-card", stack: "infra", area: "Tools", job: "wB:p3", s: "done" },
  { id: "new-pane-card", stack: "vertex", area: "Vertex", job: "wB:p3", s: "running" },
  { id: "general-card", stack: "chief", area: "Questions", s: "running" },
];

function makeRouter(dir = mkdtempSync(join(tmpdir(), "report-reply-"))): { router: StackRouter; dir: string } {
  writeFileSync(join(dir, "items.json"), JSON.stringify({ items: CARDS }));
  const cfg = { ...DEFAULT_ROUTER, stacks: DEFAULT_ROUTER.stacks.map((s) => ({ ...s })) };
  const router = new StackRouter(cfg, { stateFile: join(dir, "state.json"), statusFile: join(dir, "stacks.json"), itemsFile: join(dir, "items.json"), guildId: "G", log: () => {} });
  return { router, dir };
}

/** The path of routeChief (src/main.ts) for a plain owner reply: the gate, then the route decision. */
async function routeReply(router: StackRouter, text: string, refId: string, ref?: Partial<Parameters<StackRouter["replyStack"]>[0]>): Promise<string> {
  const inherited = router.inherited(["900", refId]) ?? (ref ? router.replyStack({ id: refId, content: "", fromBot: true, answer: false, menu: false, liveButtons: false, ...ref }) : undefined);
  if (shouldKeepReplyInChief({ answering: true, replyToMasterBoard: false, inherited, forced: false, text })) return "stays";
  return (await router.decide(text, { inherited })).stack;
}

describe("/post records the stack of a report", () => {
  const { router, dir } = makeRouter();
  let n = 1000;
  const posted: string[] = [];
  const deps: Parameters<typeof startHttp>[0] = {
    health: () => ({}),
    // Like main.ts: sendText keeps every Chief text first; two chunks and, for an ask, its menu message.
    post: async (_id, text) => {
      const ids = [String(n++), String(n++)];
      router.keep(ids);
      const menu = /```ask\b/.test(text) ? String(n++) : null;
      posted.push(text);
      return {
        id: ids[0]!,
        url: `https://discord.com/channels/1/2/${ids[0]}`,
        messages: [...ids, ...(menu ? [menu] : [])].map((id) => ({ id, url: `https://discord.com/channels/1/2/${id}` })),
        attachments: [],
        textIds: ids,
        ...(menu ? { asks: [{ setId: "s", questions: [{ id: "q", question: "?", url: `https://discord.com/channels/1/2/${menu}` }] }] } : {}),
      };
    },
    noteReport: (_channelId, ids, o) => router.noteReport(ids, o),
  };
  const srv = startHttp(deps, 0);
  const sandbox = startHttp(deps, 0, { sandbox: true });
  afterAll(() => {
    srv.stop(true);
    sandbox.stop(true);
  });
  type Posted = { status: number; stack?: string; error?: string; messages: { id: string }[] };
  const post = async (body: Record<string, unknown>, port = srv.port): Promise<Posted> => {
    const r = await globalThis.fetch(`http://127.0.0.1:${port}/post`, { method: "POST", headers: { "content-type": "application/json", ...(port === sandbox.port ? { host: "127.0.0.1:47821" } : {}) }, body: JSON.stringify({ channel: "debates", ...body }) });
    return { messages: [], ...((await r.json()) as object), status: r.status };
  };
  const ASK = `\n\`\`\`ask\n${JSON.stringify([{ id: "q", question: "Vertex: go?", options: ["Yes", "No"] }])}\n\`\`\``;

  test("the 16:00 case: a reply without the word vertex to the Daily Vertex plan goes to vertex", async () => {
    const r = await post({ text: PLAN });
    expect(r.stack).toBe("vertex");
    for (const m of r.messages) expect(await routeReply(router, REPLY, m.id)).toBe("vertex"); // every part of a long report
  });
  test("the poster's own stack field wins over the text and works without the word", async () => {
    const r = await post({ text: "Weekly bot audit, also mentions vertex", stack: "infra" });
    expect(r.stack).toBe("infra");
    expect(await routeReply(router, REPLY, r.messages[0]!.id)).toBe("infra");
    expect((await post({ text: "Confirmed-bottom plan", stack: "vertex" })).stack).toBe("vertex");
  });
  test("a job post takes the stack of its card (stack, else area)", async () => {
    expect((await post({ text: "Voice swap finished.", card: "tts-voice-swap", status: true })).stack).toBe("infra");
    expect((await post({ text: "Layout finished.", card: "area-only-card", status: true })).stack).toBe("vertex");
  });
  test("a pane names its open card, not a done one", async () => {
    expect((await post({ text: "Layout finished.", pane: "wB:p3", status: true })).stack).toBe("vertex");
  });
  test("a question without a menu counts by its title only", async () => {
    router.keep(["61", "62"]);
    expect(router.noteReport(["61"], { text: "The Vertex worker is stuck since 14:00. Should I restart it now?", question: true })).toBeUndefined();
    expect(router.noteReport(["62"], { text: `${PLAN}\nShould I apply it now?`, question: true })).toBe("vertex");
    // End to end: the ask gate runs on posts that name a pane or card.
    expect((await post({ text: "The Vertex worker is stuck. Should I restart it now?", card: "general-card" })).stack).toBeUndefined();
    expect((await post({ text: `${PLAN}\nShould I apply it now?`, card: "general-card" })).stack).toBe("vertex");
  });
  test("a job's question is not tagged with its card's stack: a typed yes stays with Chief", async () => {
    const q = "The voice worker is stuck. Should I restart it now?";
    expect((await post({ text: q, card: "tts-voice-swap" })).stack).toBeUndefined();
    expect((await post({ text: q, card: "tts-voice-swap", stack: "infra" })).stack).toBe("infra");
  });
  test("a sandboxed job's report is recorded too", async () => {
    expect((await post({ text: PLAN }, sandbox.port)).stack).toBe("vertex");
  });
  test("stack chief and an unknown stack: no tag from the name; chief also turns the word rule off", async () => {
    const own = await post({ text: PLAN, stack: "chief" });
    expect(own.stack).toBeUndefined();
    expect(await routeReply(router, REPLY, own.messages[0]!.id, { content: PLAN })).toBe("stays");
    expect((await post({ text: "hello", stack: "no-such-stack" })).stack).toBeUndefined();
    expect((await post({ text: PLAN, stack: "no-such-stack" })).stack).toBe("vertex");
  });
  test("the response hides the internal text ids; a copy post with stack chief stays", async () => {
    const r = await post({ text: PLAN });
    expect(r).not.toHaveProperty("textIds");
    router.noteReport(["60"], { text: PLAN, stack: "chief" }); // a copy post: nothing kept it before
    expect(await routeReply(router, REPLY, "60", { content: PLAN })).toBe("stays");
  });
  test("a malformed stack is refused before anything is posted", async () => {
    const before = posted.length;
    for (const stack of ["Bad Stack!", 5]) expect((await post({ text: "x", stack })).status).toBe(400);
    expect(posted.length).toBe(before);
  });
  test("an empty or null stack means no stack: the report is posted and its card decides", async () => {
    for (const stack of ["", null]) {
      const r = await post({ text: "Voice swap finished.", card: "tts-voice-swap", status: true, stack });
      expect([r.status, r.stack]).toEqual([200, "infra"]);
    }
  });
  test("an ask post keeps today's behavior: its text and its menu stay with Chief", async () => {
    const r = await post({ text: `Vertex question.${ASK}` });
    expect(r.stack).toBeUndefined();
    for (const m of r.messages) expect(await routeReply(router, "yes do it", m.id)).toBe("stays");
    // Also with a named stack: only the text of the report is tagged, never the menu message.
    const named = await post({ text: `Plan.${ASK}`, stack: "vertex" });
    expect(await routeReply(router, REPLY, named.messages[0]!.id)).toBe("vertex");
    expect(await routeReply(router, REPLY, named.messages[2]!.id)).toBe("stays");
  });
  test("a Chief answer sent through /post (replyTo) is no report", async () => {
    const r = await post({ text: "Vertex is up.", replyTo: "1450000000218103808" });
    expect(r.stack).toBeUndefined();
    expect(await routeReply(router, REPLY, r.messages[0]!.id, { content: "Vertex is up.", answer: true })).toBe("stays");
  });
  test("a general report stays, and so does a report whose only vertex is inside a link", async () => {
    for (const text of ["Usage today: fine.", "Report: https://rig.example/vertex/plan"]) {
      const r = await post({ text });
      expect(r.stack).toBeUndefined();
      expect(await routeReply(router, REPLY, r.messages[0]!.id, { content: text })).toBe("stays");
    }
  });
  test("tags and kept answers survive a restart", async () => {
    const r = await post({ text: PLAN });
    router.keep(["77"]);
    const again = makeRouter(dir).router;
    expect(await routeReply(again, REPLY, r.messages[1]!.id)).toBe("vertex");
    expect(again.replyStack({ id: "77", content: PLAN, fromBot: true, answer: false, menu: false, liveButtons: false })).toBeUndefined();
  });
});

describe("fallback: the text of the message the owner replied to", () => {
  const { router } = makeRouter();
  test("an unrecorded bot report with the word vertex goes to vertex", async () => {
    expect(await routeReply(router, REPLY, "1", { content: PLAN })).toBe("vertex");
  });
  test("a plain title with a date or a colon counts too", async () => {
    for (const title of ["Daily Vertex Full Confirmed-Bottom Redeployment Plan", "# Vertex plan · 2026-12-24", "**Vertex plan:**"]) expect(await routeReply(router, REPLY, "1", { content: `${title}\n- row` })).toBe("vertex");
  });
  test("an unrecorded report without the word stays", async () => {
    expect(await routeReply(router, REPLY, "2", { content: "📋 Report\n- nothing" })).toBe("stays");
  });
  test("real Chief answers stay, also when they talk about vertex", async () => {
    expect(await routeReply(router, REPLY, "3", { content: "The Vertex page is live.", answer: true })).toBe("stays");
    router.keep(["4"]); // an answer part or a run notice that is no Discord reply
    expect(await routeReply(router, REPLY, "4", { content: "The Vertex page is live." })).toBe("stays");
  });
  test("menus, messages with live buttons and other people's messages stay", async () => {
    for (const o of [{ menu: true }, { liveButtons: true }, { fromBot: false }]) expect(await routeReply(router, REPLY, "5", { content: PLAN, ...o })).toBe("stays");
  });
  test.each([
    "❓ Open question in <#123>: Vertex: go? → https://discord.com/channels/1/2/3",
    "✅ Answered in <#123>: Vertex: go? → https://discord.com/channels/1/2/3",
    "⏳ Still waiting: [Vertex: go?](<https://discord.com/channels/1/2/3>)",
    "⚙️ **Running** (1)\n- vertex job",
    "🖥️ **Chief** · terminal reply\nVertex is live.",
    "🔁 **Chief** · automatic continue\nVertex is live.",
    "⏱️ The run hit the 30 min limit and was stopped. Partial output: vertex",
    "🤖 decided: **Merge**, because the vertex tests pass",
    "🧭 → stack: 📈 **vertex** (keyword)",
    "🔔 Your message stays in Chief: vertex copy incomplete",
    "📋 **Daily to-do check**\n- Vertex billing",
    "▶️ Resume all: 2 card(s) back to running (vertex-perf, infra-x)",
    "🔁 Held back 2× as already answered: vertex go",
    "✅ Recorded as the answer to **Vertex go** → Yes",
    "🎙️ **Vertex go** → Yes",
    "📱 from **Shortcut**: vertex note",
    "🔐 **Approval needed** vertex deploy",
    "⚠️ No channel for vertex-perf",
    "The Vertex page is live.",
    "Done with two items\n- the vertex chart",
  ])("bot line is no report: %s", async (content) => {
    expect(await routeReply(router, REPLY, "6", { content })).toBe("stays");
  });
  test("the reply's own words still win: a stack prefix beats the report", async () => {
    const d = await router.decide("stack:infra restart it", { inherited: router.replyStack({ id: "7", content: PLAN, fromBot: true, answer: false, menu: false, liveButtons: false }) });
    expect(d).toMatchObject({ stack: "infra", by: "forced" });
  });
  test("a routed owner message replied to again keeps its remembered general stack", () => {
    router.remember(["8"], GENERAL);
    expect(router.inherited(["8"])).toBe(GENERAL);
  });
});

async function runNotify(delayMs = 0): Promise<{ out: string; code: number; seen: { path: string; body: unknown }[] }> {
  const seen: { path: string; body: unknown }[] = [];
  const bot = Bun.serve({
    port: 0,
    fetch: async (req) => {
      seen.push({ path: new URL(req.url).pathname, body: await req.json() });
      await Bun.sleep(delayMs);
      return Response.json({ ok: true, id: "42" });
    },
  });
  const home = mkdtempSync(join(tmpdir(), "notify-stack-"));
  mkdirSync(join(home, ".config", "omp-discord"), { recursive: true });
  writeFileSync(join(home, ".config", "omp-discord", "bot.env"), "DISCORD_BOT_TOKEN=x\n");
  writeFileSync(join(home, "config.json"), JSON.stringify({ ...CONFIG, chiefChannelId: "555555555555555555" }));
  const p = Bun.spawn(["bun", "scripts/notify-owner.ts", "Radio is back", "--stack", "infra"], {
    env: { ...process.env, HOME: home, OMP_BOT_CONFIG: join(home, "config.json"), OMP_BOT_HTTP_PORT: String(bot.port), OMP_NOTIFY_CHANNEL: "", ...(delayMs ? { OMP_NOTIFY_WAIT_MS: "200" } : {}) },
    stdout: "pipe",
  });
  const out = await new Response(p.stdout).text();
  const code = await p.exited;
  bot.stop(true);
  return { out: out.trim(), code, seen };
}
test("notify-owner --stack posts through the bot with its stack", async () => {
  const { out, code, seen } = await runNotify();
  expect([out, code]).toEqual(["posted 42", 0]);
  expect(seen).toEqual([{ path: "/post", body: { channel: "555555555555555555", text: "Radio is back", stack: "infra", status: true } }]);
});
test("notify-owner --stack does not claim success when the bot is too slow", async () => {
  const { out, code, seen } = await runNotify(3000);
  expect([out, code, seen.length]).toEqual(["unconfirmed: the bot did not answer in time", 1, 1]);
});

describe("replyTargetOf reads the replied-to Discord message", () => {
  const row = (...ids: (string | null)[]) => ({ toJSON: () => ({ type: 1, components: ids.map((id) => (id ? { type: 2, custom_id: id } : { type: 2, url: "https://x" })) }) });
  const msg = (o: object) => ({ id: "9", content: PLAN, embeds: [], components: [], author: { id: "BOT" }, reference: null, ...o }) as unknown as Parameters<typeof replyTargetOf>[0];
  const known = { botId: "BOT", answer: false, menu: false };
  const { router } = makeRouter();
  test("a plain report, also with the 🔊 button and links, is a report", () => {
    expect(router.replyStack(replyTargetOf(msg({}), known))).toBe("vertex");
    expect(router.replyStack(replyTargetOf(msg({ components: [row("speak:1", null)] }), known))).toBe("vertex");
  });
  test("a report in an embed counts by the embed text", () => {
    expect(router.replyStack(replyTargetOf(msg({ content: "", embeds: [{ title: "Daily Vertex plan", description: "x", fields: [] }] }), known))).toBe("vertex");
  });
  test("a Discord reply, a known answer, a menu, a Reverse button, another author: no report", () => {
    expect(router.replyStack(replyTargetOf(msg({ reference: { messageId: "1" } }), known))).toBeUndefined();
    expect(router.replyStack(replyTargetOf(msg({}), { ...known, answer: true }))).toBeUndefined();
    expect(router.replyStack(replyTargetOf(msg({}), { ...known, menu: true }))).toBeUndefined();
    expect(router.replyStack(replyTargetOf(msg({ components: [row("reverse:1")] }), known))).toBeUndefined();
    expect(router.replyStack(replyTargetOf(msg({ author: { id: "OWNER" } }), known))).toBeUndefined();
    expect(router.replyStack(replyTargetOf(msg({}), { ...known, botId: undefined }))).toBeUndefined();
  });
  test("cardForMirroredPane matches a pane or tab in the card's job", () => {
    const cards = [{ id: "a", job: "wB:p1, tab-a" }, { id: "b", job: ["wB:p2"] }] as unknown as Parameters<typeof cardForMirroredPane>[0];
    expect(cardForMirroredPane(cards, "wB:p2")?.id).toBe("b");
    expect(cardForMirroredPane(cards, undefined, "tab-a")?.id).toBe("a");
    expect(cardForMirroredPane(cards)).toBeUndefined();
    expect(cardForMirroredPane(null, "wB:p2")).toBeUndefined();
  });
});

test("routedAfter: a route after the time counts, an older one does not, also after a restart", () => {
  const { router, dir } = makeRouter();
  router.remember(["owner-1"], "trading");
  for (const r of [router, makeRouter(dir).router]) {
    expect(r.routedAfter("owner-1", Date.now() - 60_000)).toBe(true);
    expect(r.routedAfter("owner-1", Date.now() + 60_000)).toBe(false);
    expect(r.routedAfter("owner-2", 0)).toBe(false);
  }
});
