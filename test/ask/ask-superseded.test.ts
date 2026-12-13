// Card fm-ask-close-and-stale-host (owner 2026-11-19): a card's open menu whose decision the owner already answered in
// another menu of the same card closes within one Needs-you audit (60 s), with its own closing reason. Fixture: the real
// sets of 2026-11-19 (test/fixtures/ask-superseded/sets.json): example-org-db-url-access mwo9zb874 (open) vs its re-worded
// copy mwoa13q05 (answered); vertex-merge-p1-6-payoff-lab mwn5k2gp4 (open) vs mwn6uw1w6, a different decision the owner
// answered first (he answered mwn5k2gp4 4 min later, so it must stay).
// Also: POST /asks/pointers/sweep answers at once and runs the scan in the background.
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startHttp, type PointerSweepResult } from "../../src/http.ts";
import { invalidateOwnerStepCache, liveQ, loadOpenMenus, NeedsYouBoard, openMenus, setOwnerStepSource, supersededSets, type AskSetLite, type ChanInfo, type FmItem, type MenuRow } from "../../src/board/needsyou.ts";
import { sameDecision } from "../../src/ask/onemenu.ts";

type Pair = { open: AskSetLite; answered: AskSetLite };
const FX = JSON.parse(readFileSync(join(import.meta.dir, "..", "fixtures", "ask-superseded", "sets.json"), "utf8")) as { glen: Pair; payoff: Pair };
const { glen, payoff } = FX;
const GLEN = "example-org-db-url-access";
const card = (s: string, extra: Partial<FmItem> = {}): FmItem => ({ id: GLEN, s, ...extra });
const copy = <T>(x: T): T => structuredClone(x);

describe("supersededSets: same card, same decision, answered after the menu was posted", () => {
  test("glen: the older open menu is superseded by its answered re-worded copy (card running or partial)", () => {
    for (const s of ["running", "partial", "done"]) {
      expect([...supersededSets([glen.open], [glen.open, glen.answered], [card(s)])]).toEqual(["mwo9zb874"]);
    }
  });

  test("payoff: a different decision of the same card stays open", () => {
    expect(sameDecision(payoff.open, payoff.answered)).toBe(false);
    expect([...supersededSets([payoff.open], [payoff.open, payoff.answered], [{ id: "vertex-merge-p1-6-payoff-lab", s: "running" }])]).toEqual([]);
  });

  test("a menu posted after the answer (a new question) stays", () => {
    const later = { ...copy(glen.open), setId: "later", createdAt: (glen.answered.answeredAt ?? 0) + 1 };
    expect([...supersededSets([later], [later, glen.answered], [card("running")])]).toEqual([]);
  });

  test("the owner's answer or input in progress keeps the menu", () => {
    const variants: Partial<AskSetLite>[] = [
      { answers: { dbaccess: ["Skip both"] } },
      { responded: { "0": { at: 1, via: "reply" } } },
      { clarify: { dbaccess: "what do you mean?" } },
      { pending: { "0": [1] } },
      { notes: { "0": "half typed" } },
    ];
    for (const v of variants) {
      const s = { ...copy(glen.open), ...v };
      expect([...supersededSets([s], [s, glen.answered], [card("running")])]).toEqual([]);
    }
  });

  test("another card, a cancelled or asked-back answer, or no card on the set: nothing is superseded", () => {
    const other = { ...copy(glen.answered), card: "another-card" };
    const cancelled = { ...copy(glen.answered), cancelled: true };
    const askedBack = { ...copy(glen.answered), clarify: { dbroute: "which roles?" } };
    const auto = { ...copy(glen.answered), answerVia: "auto" }; // card autogrind-auto-decider: the bot's own answer
    for (const a of [other, cancelled, askedBack, auto]) expect([...supersededSets([glen.open], [glen.open, a], [card("running")])]).toEqual([]);
    const cardless = { ...copy(glen.open), card: undefined };
    expect([...supersededSets([cardless], [cardless, glen.answered], [card("running")])]).toEqual([]);
  });

  test("an answer that leaves the decision open (later, not now, do X first) closes nothing", () => {
    for (const pick of ["Remind me later", "⛔ Not now", "Clarify constraints first"]) {
      const a = { ...copy(glen.answered), answers: { dbroute: [pick] } };
      expect([...supersededSets([glen.open], [glen.open, a], [card("running")])]).toEqual([]);
    }
  });

  test("a set whose second question was only deferred closes nothing (review round 2)", () => {
    const two = (base: AskSetLite, answers?: Record<string, string[]>) => ({ ...copy(base), questions: [...copy(base.questions), { id: "when", question: "When should the roles expire?", options: ["Expire after one hour", "Expire tonight at midnight"] }], ...(answers ? { answers } : {}) });
    const a = two(glen.answered, { dbroute: ["Create temp read-only roles"], when: ["Remind me later"] });
    const s = two(glen.open);
    expect([...supersededSets([s], [s, a], [card("running")])]).toEqual([]);
    const done = two(glen.answered, { dbroute: ["Create temp read-only roles"], when: ["Expire after one hour"] });
    expect([...supersededSets([s], [s, done], [card("running")])]).toEqual(["mwo9zb874"]);
  });

  test("review round 3: same-channel copy below 0.70 qSim (glen 0.67) and extra question keep the menu", () => {
    const sameChannel = { ...copy(glen.answered), channelId: glen.open.channelId };
    expect([...supersededSets([glen.open], [glen.open, sameChannel], [card("running")])]).toEqual([]);
    const extra = { ...copy(glen.open), questions: [...copy(glen.open.questions), { id: "sync", question: "Restart the sync worker afterwards?", options: ["Yes, do it now", "No, leave it as is"] }] };
    expect([...supersededSets([extra], [extra, glen.answered], [card("running")])]).toEqual([]);
  });

  test("the owner's pick must be an option of the open menu; a typed Other answer closes nothing", () => {
    const notOffered = { ...copy(glen.answered), answers: { dbroute: ["Approve Technical Plan and proceed"] } };
    const typed = { ...copy(glen.answered), answers: { dbroute: ["Other: create the roles but only for one hour"] } };
    for (const a of [notOffered, typed]) expect([...supersededSets([glen.open], [glen.open, a], [card("running")])]).toEqual([]);
  });

  test("a card that waits on the owner with q = this menu keeps it (the card row shows it)", () => {
    const q = `https://discord.com/channels/1/${glen.open.channelId}/${glen.open.messageIds?.["0"]}`;
    expect([...supersededSets([glen.open], [glen.open, glen.answered], [card("waiting", { q })])]).toEqual([]);
    expect([...supersededSets([glen.open], [glen.open, glen.answered], [card("running", { q })])]).toEqual(["mwo9zb874"]);
  });
});

describe("sameDecision guards", () => {
  const set = (question: string, options: string[]) => ({ questions: [{ question, options: [...options, "✏️ Other (type or dictate a reply)"] }] });
  test("question text alone never decides (onemenu.ts: 'Enable'/'Disable the gate?')", () => {
    expect(sameDecision(set("Merge the payoff lab branch now?", []), set("Merge the payoff lab branch now ?", []))).toBe(false);
  });
  test("opposite actions never match, even with near-identical options", () => {
    const opts = ["Turn the price gate on for every user", "Hold the change until Monday morning"];
    expect(sameDecision(set("Enable the price gate on the web app?", opts), set("Disable the price gate on the web app?", opts))).toBe(false);
    expect(sameDecision(set("Enable the price gate on the web app?", opts), set("Enable the price gate on the web app now?", opts))).toBe(true);
  });
  test("different #numbers never match", () => {
    expect(sameDecision(set("Merge PR #41 now?", ["Merge it now", "Wait for review"]), set("Merge PR #42 now?", ["Merge it now", "Wait for review"]))).toBe(false);
  });
  test("questions about different named subjects never match (review round 1)", () => {
    const opts = ["Yes, go ahead now", "No, skip it"];
    expect(sameDecision(set("Deploy vertex-api to prod tonight?", opts), set("Deploy vertex-web to prod tonight?", opts))).toBe(false);
    expect(sameDecision(set("Buy SPY calls for this week?", opts), set("Buy QQQ calls for this week?", opts))).toBe(false);
    expect(sameDecision(set("Apply the migration to staging now?", opts), set("Apply the migration to production now?", opts))).toBe(false);
  });
  test("review round 2: one swapped subject, versions, times, prefixes and generic options never match", () => {
    const content = ["Restart the service now with the new config", "Keep the current process running until Monday"];
    const pairs: [string, string, string[]][] = [
      ["Restart vertex-api on example-org tonight?", "Restart vertex-web on example-org tonight?", content],
      ["Ship v1.2 to the beta users now?", "Ship v1.3 to the beta users now?", content],
      ["Raise the daily limit at 10:00 today?", "Raise the daily limit at 10:30 today?", content],
      ["Rotate the database password on the main cluster now?", "Rotate the redis password on the main cluster now?", content],
      ["Pause the reminder bot for the weekend?", "Unpause the reminder bot for the weekend?", content],
      ["Upgrade the node version on the rig?", "Downgrade the node version on the rig?", content],
      ["Clean the old worktree folders on the rig?", "Clean the old worktree folders on the rig again?", ["Yes, do it now", "No, leave it as is"]],
    ];
    for (const [x, y, opts] of pairs) expect([x, sameDecision(set(x, opts), set(y, opts))]).toEqual([x, false]);
  });
  test("review round 3: a shared name does not hide different tickers or versions", () => {
    const hedge = ["Add to the hedge at the open", "Wait until midday for a better fill"];
    expect(sameDecision(set("SPY gapped down pre-market. Add to the hedge at the open?", hedge), set("QQQ is weak pre-market too; should I add to that hedge at the open?", hedge))).toBe(false);
    const deploy = ["Deploy to prod now", "Hold the deploy for review"];
    expect(sameDecision(set("Ship example-org-os v1.3 to prod tonight?", deploy), set("Ship example-org-os v1.4 to prod tonight, after the fix?", deploy))).toBe(false);
  });
  test("a question that says it is new never matches", () => {
    expect(sameDecision(set("New question (not the earlier menu): create roles?", ["Create temp read-only roles", "Skip both"]), glen.answered)).toBe(false);
  });
  test("one-word options (Yes/No) alone do not make two questions the same", () => {
    expect(sameDecision(set("Enable the gate on the web app?", ["Yes", "No"]), set("Rotate the bridge key tonight?", ["Yes", "No"]))).toBe(false);
  });
});

describe("Needs you: the superseded menu leaves the board and the audit closes it in one pass", () => {
  test("openMenus puts it in stale with reason answered", () => {
    const chans = new Map<string, ChanInfo>([[glen.open.channelId, { name: "🧑‍💻-example-org", archived: false, trading: false, liveJob: true }]]);
    const stale: MenuRow[] = [];
    const rows = openMenus([glen.open], [card("running")], chans, "1", new Set(), Date.now(), stale, new Set(["mwo9zb874"]));
    expect(rows).toEqual([]);
    expect(stale.map((m) => [m.key, m.reason])).toEqual([["mwo9zb874/dbaccess", "answered"]]);
    // Without the superseded mark the running card keeps it live (owner 2026-11-10, card open-question-needsyou).
    expect(openMenus([glen.open], [card("running")], chans, "1").map((m) => m.key)).toEqual(["mwo9zb874/dbaccess"]);
  });

  test("loadOpenMenus reads the answered copy from asks.json `closed`; the board closes it with reason answered", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ask-superseded-"));
    const asksFile = join(dir, "asks.json");
    writeFileSync(asksFile, JSON.stringify({ sets: [glen.open, payoff.open], closed: [{ ...glen.answered, closedAt: glen.answered.answeredAt }, { ...payoff.answered, closedAt: payoff.answered.answeredAt }] }));
    const itemsFile = join(dir, "items.json");
    writeFileSync(itemsFile, JSON.stringify({ items: [card("running", { job: "wB:p1" }), { id: "vertex-merge-p1-6-payoff-lab", s: "running" }] }));
    const live: ChanInfo = { name: "job", archived: false, trading: false, liveJob: true };
    const stale: MenuRow[] = [];
    const rows = await loadOpenMenus({ asksFile, chanInfo: async () => live, guildId: "1" }, JSON.parse(readFileSync(itemsFile, "utf8")).items, stale);
    expect(rows.map((m) => m.key)).toEqual([`mwn5k2gp4/${payoff.open.questions[0]!.id}`]);
    expect(stale.map((m) => [m.key.split("/")[0], m.reason])).toEqual([["mwo9zb874", "answered"]]);

    const closed: [string[], string | undefined][] = [];
    const ch = { send: async (o: { content: string }) => ({ id: "1", content: o.content, author: { id: "bot" }, edit: async () => {}, delete: async () => {} }), messages: { fetch: async () => new Map() } };
    const board = new NeedsYouBoard({ getChannel: async () => ch as never, botId: () => "bot", itemsFile, stateFile: join(dir, "s.json"), dash: "https://dash", log: () => {}, now: () => Date.now(),
      alerts: false, alertsOnly: true, asksFile, chanInfo: async () => live, guildId: "1", closeMenus: async (ids, reason) => (closed.push([ids, reason]), ids) });
    await board.refresh();
    expect(closed).toEqual([[["mwo9zb874"], "answered"]]);
  });
});

describe("mq-links-uniform-and-stats-audit: same-channel retry superseding, slug guards, and immediate cache invalidation", () => {
  const CH = "1450000000213909504";
  const T0 = 1_796_825_406_551;
  const mxgOld: AskSetLite = {
    setId: "mxg7gcwn0",
    channelId: CH,
    createdAt: T0,
    messageIds: { "0": "1450000001400897536" },
    questions: [{
      id: "exampleorg-dkim-2fa",
      question: "Once you approve the Google prompt in #auth-drops, tap below so I copy the DKIM key into Cloudflare and click Start authentication.",
      options: ["Approved — finish DKIM in Cloudflare now", "Prompt expired — resend it", "✏️ Other (type or dictate a reply)"],
    }],
    answers: {},
  };
  const mxgNew: AskSetLite = {
    setId: "mxg8hdsb2",
    channelId: CH,
    createdAt: T0 + 1_727_412,
    answered: true,
    answeredAt: T0 + 1_738_452,
    answerVia: "pick",
    messageIds: { "0": "1450000001405091840" },
    questions: [{
      id: "exampleorg-dkim-2fa-2",
      question: "Once you approve the fresh Google prompt in #auth-drops, tap below and I will finish the DKIM TXT record in Cloudflare.",
      options: ["Approved — finish DKIM now", "Prompt expired — resend it", "✏️ Other (type or dictate a reply)"],
    }],
    answers: { "exampleorg-dkim-2fa-2": ["Approved — finish DKIM now"] },
  };

  test("same-channel cardless refreshed prompt supersedes the older open prompt (mxg7gcwn0 -> mxg8hdsb2)", () => {
    expect(sameDecision(mxgOld, mxgNew)).toBe(true);
    expect([...supersededSets([mxgOld], [mxgOld, mxgNew], [])]).toEqual(["mxg7gcwn0"]);
  });

  test("same-channel superseding rejects older/stale (>24h), different-card, or option-entity-swapped answers", () => {
    const tooLate = { ...copy(mxgNew), createdAt: T0 + 25 * 3_600_000, answeredAt: T0 + 25 * 3_600_000 + 5_000 };
    expect([...supersededSets([mxgOld], [mxgOld, tooLate], [])]).toEqual([]);
    const earlier = { ...copy(mxgNew), createdAt: T0 - 1_000 };
    expect([...supersededSets([mxgOld], [mxgOld, earlier], [])]).toEqual([]);
    expect([...supersededSets([{ ...copy(mxgOld), card: "card-a" }], [{ ...copy(mxgOld), card: "card-a" }, { ...copy(mxgNew), card: "card-b" }], [])]).toEqual([]);
    const swappedOpt: AskSetLite = {
      ...copy(mxgNew),
      questions: [{ ...mxgNew.questions[0]!, options: ["Approved — finish DMARC now", "Prompt expired — resend it", "✏️ Other (type or dictate a reply)"] }],
      answers: { "exampleorg-dkim-2fa-2": ["Approved — finish DMARC now"] },
    };
    expect([...supersededSets([mxgOld], [mxgOld, swappedOpt], [])]).toEqual([]);
  });

  test("sameDecision rejects differing or one-sided backticked/bracketed card slugs even with shared hyphenated tokens", () => {
    const opts = ["Approve: go ahead (owner gate: security)", "Keep it parked", "✏️ Other (type or dictate a reply)"];
    const q1 = "🧱 `vertex-status-collector`: This owner-gate card in #auth-drops needs approval. How should it go on?";
    const q2 = "🧱 `vertex-deploy-readiness`: This owner-gate card in #auth-drops needs approval. How should it go on?";
    const q3 = "This owner-gate card in #auth-drops needs approval. How should it go on?";
    expect(sameDecision({ questions: [{ question: q1, options: opts }] }, { questions: [{ question: q2, options: opts }] })).toBe(false);
    expect(sameDecision({ questions: [{ question: q1, options: opts }] }, { questions: [{ question: q3, options: opts }] })).toBe(false);
    expect(sameDecision({ questions: [{ question: "[card-alpha] Approve owner-gate now?", options: opts }] }, { questions: [{ question: "[card-beta] Approve owner-gate now?", options: opts }] })).toBe(false);
  });

  test("invalidateOwnerStepCache immediately clears liveQ without waiting 5 seconds", () => {
    let live = new Set(["999999999999999999"]);
    setOwnerStepSource(() => new Set(live));
    try {
      const url = "https://discord.com/channels/1/2/999999999999999999";
      expect(liveQ(url)).toBe(true);
      live = new Set();
      expect(liveQ(url)).toBe(true);
      invalidateOwnerStepCache();
      expect(liveQ(url)).toBe(false);
    } finally {
      setOwnerStepSource(null);
    }
  });

  test("NeedsYouBoard.refresh rewrites needsteps.json immediately after closing superseded menus", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ask-sup-steps-"));
    const asksFile = join(dir, "asks.json");
    const itemsFile = join(dir, "items.json");
    const stepsCopy = join(dir, "needsteps.json");
    const openIds = new Set(["1450000001400897536"]);
    writeFileSync(asksFile, JSON.stringify({ sets: [mxgOld], closed: [{ ...mxgNew, closedAt: mxgNew.answeredAt }] }));
    writeFileSync(itemsFile, JSON.stringify({ items: [{ id: "exampleorg-dkim-dmarc-fix", s: "running" }] }));
    setOwnerStepSource(() => new Set(openIds));
    try {
      const ch = { send: async (o: { content: string }) => ({ id: "1", content: o.content, author: { id: "bot" }, edit: async () => {}, delete: async () => {} }), messages: { fetch: async () => new Map() } };
      const board = new NeedsYouBoard({
        getChannel: async () => ch as never,
        botId: () => "bot",
        itemsFile,
        stateFile: join(dir, "s.json"),
        stepsCopy,
        dash: "https://dash",
        log: () => {},
        now: () => T0 + 2_000_000,
        alerts: false,
        alertsOnly: true,
        asksFile,
        chanInfo: async () => ({ name: "devops", archived: false, trading: false, liveJob: true }),
        guildId: "1",
        closeMenus: async (ids) => {
          if (ids.includes("mxg7gcwn0")) openIds.delete("1450000001400897536");
          return ids;
        },
      });
      await board.refresh();
      const written = JSON.parse(readFileSync(stepsCopy, "utf8")) as { ids: string[] };
      expect(written.ids).toEqual([]);
    } finally {
      setOwnerStepSource(null);
    }
  });
});

describe("POST /asks/pointers/sweep runs in the background", () => {
  test("202 at once; one sweep at a time; GET returns the result", async () => {
    const scans: PromiseWithResolvers<PointerSweepResult>[] = [];
    const runs: boolean[] = [];
    const srv = startHttp({ post: async () => ({ id: "1", url: "u", messages: [], attachments: [] }), health: () => ({}), sweepPointers: (apply) => {
      runs.push(apply);
      scans.push(Promise.withResolvers<PointerSweepResult>());
      return scans.at(-1)!.promise;
    } }, 0);
    try {
      const base = `http://127.0.0.1:${srv.port}/asks/pointers/sweep`;
      const post = (apply: boolean) => globalThis.fetch(base, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ apply }) });
      const a = await post(true);
      expect(a.status).toBe(202);
      expect(await a.json()).toMatchObject({ ok: true, started: true, running: true, apply: true });
      const b = await post(false); // the first scan still runs
      expect(await b.json()).toMatchObject({ started: false, running: true, apply: true });
      expect(runs).toEqual([true]);
      expect(await (await globalThis.fetch(base)).json()).toMatchObject({ running: true, apply: true });
      scans[0]!.resolve({ scanned: 7, stale: [], deleted: 0 }); // the job's then/finally run before the next request
      expect(await (await globalThis.fetch(base)).json()).toMatchObject({ running: false, result: { scanned: 7, deleted: 0 } });
      expect(await (await post(false)).json()).toMatchObject({ started: true, apply: false });
      expect(runs).toEqual([true, false]);
      scans[1]!.reject(new Error("discord down")); // a failed scan frees the lock and reports its error
      expect(await (await globalThis.fetch(base)).json()).toMatchObject({ running: false, apply: false, error: "discord down" });
      expect(await (await post(true)).json()).toMatchObject({ started: true, apply: true });
    } finally {
      srv.stop(true);
    }
  });
});
