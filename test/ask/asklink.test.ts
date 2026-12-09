import { describe, expect, test } from "bun:test";
import { answerAnchorPlan, answerNoteLine, askLinkLine, jobAskChannel, jobNoticeLine, menuFallback, movesToQuestions, needsAskLink, resolveAnswerAnchor } from "../../src/ask/asklink.ts";
import { startHttp } from "../../src/http.ts";

const FM = "100000000000000001";
const JOB = "100000000000000002";
const THREAD = "100000000000000003";
const MAC_JOB = "100000000000000004";
// Same pane id on both machines (Herdr ids repeat per host).
const entries = [
  { machine: "rig", paneId: "wF:p1", name: "rig-firstmate", channelId: FM, archived: false },
  { machine: "rig", paneId: "wB:p1FW", tabId: "wB:t2", name: "rig-asks", channelId: JOB, archived: false },
  { machine: "mac", paneId: "wB:p1FW", tabId: "wB:t2", name: "mac-other", channelId: MAC_JOB, archived: false },
  { machine: "rig", paneId: "wC:p9", name: "old", channelId: "100000000000000009", archived: true },
];
// Stand-in for mirror.byJob: rig entries only, not archived.
const byJob = (t: string) => entries.find((e) => e.machine === "rig" && !e.archived && [e.paneId, e.tabId, e.name].includes(t))?.channelId;
const cards = [
  { id: "c-job", job: "wB:t2", stack: "discord" },
  { id: "c-stack", stack: "discord" },
  { id: "c-none" },
  { id: "c-list", job: "wZ:p0, wB:t2", stack: "discord" },
  { id: "c-arr", job: ["wZ:p0", "wB:p1FW"], stack: "discord" },
];
const d = { byJob, cards, threads: { discord: THREAD }, firstmateId: FM };

describe("jobAskChannel", () => {
  test("pane → its mirrored channel", () => expect(jobAskChannel({ pane: "wB:p1FW" }, d)).toBe(JOB));
  test("card job (tab id) → job channel", () => expect(jobAskChannel({ card: "c-job" }, d)).toBe(JOB));
  test("card without job → stack thread", () => expect(jobAskChannel({ card: "c-stack" }, d)).toBe(THREAD));
  test("card job as a comma list or array: first token that resolves", () => {
    expect(jobAskChannel({ card: "c-list" }, d)).toBe(JOB);
    expect(jobAskChannel({ card: "c-arr" }, d)).toBe(JOB);
  });
  test("a Mac caller's pane is never matched to the rig pane with the same id", () => {
    expect(jobAskChannel({ pane: "wB:p1FW", machine: "mac" }, d)).toBeNull();
    expect(jobAskChannel({ pane: "wB:p1FW", machine: "rig" }, d)).toBe(JOB);
  });
  test("a named pane that does not resolve stays in FIRSTMATE (no card fallback to another session)", () => {
    expect(jobAskChannel({ pane: "wB:p1FW", machine: "mac", card: "c-stack" }, d)).toBeNull();
    expect(jobAskChannel({ pane: "wQ:p7", card: "c-job" }, d)).toBeNull();
  });
  test("FIRSTMATE's own asks stay (its pane, no card, unknown)", () => {
    expect(jobAskChannel({ pane: "wF:p1" }, d)).toBeNull();
    expect(jobAskChannel({}, d)).toBeNull();
    expect(jobAskChannel({ card: "c-none" }, d)).toBeNull();
    expect(jobAskChannel({ pane: "wC:p9" }, d)).toBeNull();
  });
});

describe("FIRSTMATE link line", () => {
  test("one terse line, title ≤ 60 chars, no options", () => {
    const l = askLinkLine(JOB, "**Which** retry shape should the bot use for the GitLab mirror when pushes fail twice?", "https://x/y");
    expect(l.split("\n").length).toBe(1);
    expect(l).toStartWith(`❓ Open question in <#${JOB}>: Which retry`);
    expect(l).toEndWith("… → https://x/y");
    expect(l.split(": ")[1]!.split(" → ")[0]!.length).toBeLessThanOrEqual(60);
  });
  test("only job channels / threads in them / stack threads get a link", () => {
    const base = { firstmateId: FM, dm: false, detached: false, stackThread: false, mirrorChannelId: undefined as string | undefined };
    expect(needsAskLink({ ...base, channelId: JOB, mirrorChannelId: JOB })).toBe(true);
    expect(needsAskLink({ ...base, channelId: "300", mirrorChannelId: JOB })).toBe(true); // thread in a job channel
    expect(needsAskLink({ ...base, channelId: THREAD, stackThread: true, mirrorChannelId: FM })).toBe(true);
    expect(needsAskLink({ ...base, channelId: FM, mirrorChannelId: FM })).toBe(false);
    expect(needsAskLink({ ...base, channelId: "301", mirrorChannelId: FM })).toBe(false); // FIRSTMATE's own thread
    expect(needsAskLink({ ...base, channelId: "200" })).toBe(false); // configured channel, not mirrored
    expect(needsAskLink({ ...base, channelId: "400", dm: true })).toBe(false);
    expect(needsAskLink({ ...base, channelId: "500", detached: true, mirrorChannelId: "500" })).toBe(false);
  });
});

describe("FIRSTMATE menus go to the questions channel (card fm-asks-never-in-firstmate)", () => {
  const Q = "100000000000000009";
  test("only the FIRSTMATE channel itself moves", () => {
    expect(movesToQuestions(FM, FM)).toBe(true);
    expect(movesToQuestions(JOB, FM)).toBe(false);
    expect(movesToQuestions(THREAD, FM)).toBe(false); // FIRSTMATE threads (stack threads) keep their menus
    expect(movesToQuestions(FM, "")).toBe(false); // no FIRSTMATE configured
  });
  test("a menu in the questions channel gets the one FIRSTMATE link line", () => {
    const base = { firstmateId: FM, dm: false, detached: false, stackThread: false, mirrorChannelId: undefined as string | undefined };
    expect(needsAskLink({ ...base, channelId: Q, questionsId: Q })).toBe(true);
    expect(needsAskLink({ ...base, channelId: Q })).toBe(false); // unknown questions channel: as before
    expect(needsAskLink({ ...base, channelId: FM, questionsId: FM })).toBe(false); // never a link in FIRSTMATE itself
  });
  test("answer anchor: relay message, else a note line, else the menu", () => {
    expect(answerAnchorPlan(undefined, false)).toBe("menu");
    expect(answerAnchorPlan({ channelId: FM, messageId: "7" }, true)).toBe("relay");
    expect(answerAnchorPlan({ channelId: FM, messageId: "7" }, false)).toBe("note"); // the owner message is gone
    expect(answerAnchorPlan({ channelId: FM }, false)).toBe("note"); // /post without replyTo
    expect(answerAnchorPlan({ channelId: FM }, true)).toBe("note");
  });
  test("answer note line is one terse line with a link", () => {
    const l = answerNoteLine(Q, "Remove **old** separators and old queue boards from FIRSTMATE (archived first)?", "https://x/y");
    expect(l.split("\n").length).toBe(1);
    expect(l).toStartWith(`📨 Answer from <#${Q}>: Remove old separators`);
    expect(l).toEndWith("… → https://x/y");
  });
  test("resolveAnswerAnchor: relay message, note, menu fallbacks (fakes)", async () => {
    const calls: string[] = [];
    const d = (msg: string | null, note: string | null, throws = false) => ({
      fetchMessage: async (c: string, m: string) => {
        calls.push(`fetch ${c}/${m}`);
        if (throws) throw new Error("network");
        return msg;
      },
      sendNote: async (c: string) => {
        calls.push(`note ${c}`);
        return note;
      },
    });
    expect(await resolveAnswerAnchor(undefined, "menu", d("x", "n"))).toEqual({ anchor: "menu", via: "menu" });
    expect(calls).toEqual([]); // no relay: no Discord calls
    expect(await resolveAnswerAnchor({ channelId: FM, messageId: "7" }, "menu", d("owner", "n"))).toEqual({ anchor: "owner", via: "relay" });
    expect(await resolveAnswerAnchor({ channelId: FM, messageId: "7" }, "menu", d(null, "n"))).toEqual({ anchor: "n", via: "note" }); // owner message deleted
    expect(await resolveAnswerAnchor({ channelId: FM, messageId: "7" }, "menu", d(null, "n", true))).toEqual({ anchor: "n", via: "note" }); // fetch error
    expect(await resolveAnswerAnchor({ channelId: FM }, "menu", d("owner", "n"))).toEqual({ anchor: "n", via: "note" }); // no message id
    expect(await resolveAnswerAnchor({ channelId: FM }, "menu", d(null, null))).toEqual({ anchor: "menu", via: "menu" }); // FIRSTMATE not sendable
    expect(calls.filter((c) => c.startsWith("fetch")).every((c) => c === `fetch ${FM}/7`)).toBe(true);
  });
  test("menuFallback: a refused first send in the questions channel goes back to the asking channel once", () => {
    const relay = { channelId: FM };
    // Moved inside sendQuestions or by the caller (sendText passes the questions channel and the relay): same answer.
    expect(menuFallback({ stay: false, sentAny: false, relay, targetId: Q })).toBe(FM);
    expect(menuFallback({ stay: true, sentAny: false, relay, targetId: FM })).toBeNull(); // the retry itself: rethrow
    expect(menuFallback({ stay: false, sentAny: true, relay, targetId: Q })).toBeNull(); // part of the menu is out
    expect(menuFallback({ stay: false, sentAny: false, relay: undefined, targetId: JOB })).toBeNull(); // not a moved menu
    expect(menuFallback({ stay: false, sentAny: false, relay: { channelId: Q }, targetId: Q })).toBeNull();
  });
});

describe("POST /post ask reroute", () => {
  const sent: { id: string; text: string }[] = [];
  const srv = startHttp({
    post: async (id, text) => void sent.push({ id, text }),
    health: () => ({}),
    askReroute: ({ targetId, ...who }) => (targetId === FM ? jobAskChannel(who, d) : null),
  }, 0);
  const post = (body: unknown) =>
    globalThis.fetch(`http://127.0.0.1:${srv.port}/post`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const ask = 'Q?\n```ask\n{"questions":[{"id":"a","question":"Pick?","options":["A","B","✏️ Other (type or dictate a reply)"]}]}\n```';
  test("a job ask aimed at FIRSTMATE lands in the job channel", async () => {
    const r = await post({ channel: FM, text: ask, pane: "wB:p1FW", card: "c-job", replyTo: "123456789012345678" });
    expect(r.status).toBe(200);
    expect(((await r.json()) as { rerouted?: string }).rerouted).toBe(JOB);
    expect(sent.at(-1)?.id).toBe(JOB);
  });
  test("FIRSTMATE's own ask (no pane/card) and plain text stay", async () => {
    await post({ channel: FM, text: ask });
    expect(sent.at(-1)?.id).toBe(FM);
    await post({ channel: FM, text: "plain note", pane: "wB:p1FW" });
    expect(sent.at(-1)?.id).toBe(FM);
  });
  test("a Mac caller with a rig-looking pane id stays in FIRSTMATE", async () => {
    const r = await post({ channel: FM, text: ask, pane: "wB:p1FW", machine: "mac" });
    expect(r.status).toBe(200);
    expect(sent.at(-1)?.id).toBe(FM);
  });
  test("bad pane or machine is refused", async () => {
    expect((await post({ channel: FM, text: ask, pane: "nope" })).status).toBe(400);
    expect((await post({ channel: FM, text: ask, pane: "wB:p1FW", machine: "pc" })).status).toBe(400);
    srv.stop(true);
  });
});

describe("POST /post: a gone job channel falls back to FIRSTMATE", () => {
  const sent: string[] = [];
  const srv = startHttp({
    post: async (id) => {
      if (id === JOB) throw new Error("channel not sendable");
      sent.push(id);
    },
    health: () => ({}),
    askReroute: ({ targetId, ...who }) => (targetId === FM ? jobAskChannel(who, d) : null),
  }, 0);
  test("menu lands in FIRSTMATE, no rerouted field", async () => {
    const ask = 'Q?\n```ask\n{"questions":[{"id":"a","question":"Pick?","options":["A","B","✏️ Other (type or dictate a reply)"]}]}\n```';
    const r = await globalThis.fetch(`http://127.0.0.1:${srv.port}/post`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ channel: FM, text: ask, pane: "wB:p1FW" }) });
    expect(r.status).toBe(200);
    expect(((await r.json()) as { rerouted?: string }).rerouted).toBeUndefined();
    expect(sent).toEqual([FM]);
    srv.stop(true);
  });
});

describe("POST /post toJob (card ux-live-proof-reply): a job notice lands in the job channel, FIRSTMATE gets one link", () => {
  const sent: { id: string; text: string }[] = [];
  const srv = startHttp({
    post: async (id, text) => {
      sent.push({ id, text });
      const url = `https://discord.com/channels/1/${id}/${sent.length}`;
      return { id: String(sent.length), url, messages: [{ id: String(sent.length), url }], attachments: [] };
    },
    health: () => ({}),
    askReroute: ({ targetId, ...who }) => (targetId === FM ? jobAskChannel(who, d) : null),
  }, 0);
  const post = (body: unknown) =>
    globalThis.fetch(`http://127.0.0.1:${srv.port}/post`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const notice = "━━━━\n🤖 **Bot restart**\n———\n⚠️ **Restart skipped:** the checks failed, so the bot keeps its current code.\n━━━━";
  test("notice to the job channel + one silent-style link line in FIRSTMATE", async () => {
    sent.length = 0;
    const r = await post({ channel: FM, text: notice, card: "c-job", toJob: true, urgent: true });
    expect(r.status).toBe(200);
    expect(((await r.json()) as { rerouted?: string }).rerouted).toBe(JOB);
    expect(sent.map((s) => s.id)).toEqual([JOB, FM]);
    expect(sent[1]!.text).toBe(`🔁 Notice in <#${JOB}>:\n⚠️ Restart skipped: the checks failed, so the bot keeps its…\n→ https://discord.com/channels/1/${JOB}/1`);
  });
  test("without toJob a plain notice stays in FIRSTMATE; an unknown card stays too", async () => {
    sent.length = 0;
    await post({ channel: FM, text: notice, card: "c-job", urgent: true });
    await post({ channel: FM, text: notice, card: "nope", toJob: true, urgent: true });
    expect(sent.map((s) => s.id)).toEqual([FM, FM]);
    expect((await post({ channel: FM, text: notice, card: "c-job", toJob: "yes" })).status).toBe(400);
    srv.stop(true);
  });
  test("jobNoticeLine skips the frame lines", () => {
    expect(jobNoticeLine(JOB, notice, "u")).toStartWith(`🔁 Notice in <#${JOB}>:\n⚠️ Restart skipped`);
  });
});
