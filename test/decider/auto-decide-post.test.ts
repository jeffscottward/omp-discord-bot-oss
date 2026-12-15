import { afterAll, describe, expect, test } from "bun:test";
import { classifyDecision } from "../../src/ask/decider.ts";
import { parseDecided, startHttp, type SessionDecision } from "../../src/http.ts";
// Card autogrind-auto-decider (owner 2026-11-19): /post `decided` logs a session's own decision (🤖 line + ↩️ Reverse);
// a hard-gate decision is refused (it stays an owner menu).
describe("/post decided", () => {
  const logged: { id: string; d: SessionDecision; card?: string }[] = [];
  const posted: string[] = [];
  const srv = startHttp(
    {
      post: async (_id, text) => void posted.push(text),
      health: () => ({}),
      resolveExtra: (ref) => (ref === "job-x" ? { id: "900000000000000001", name: "job-x" } : null),
      postDecision: async (id, d, card) => {
        if (d.question === "Off?") return { error: "owner-decision", why: "auto-decider is off" };
        logged.push({ id, d, card });
        return { id: "m1", url: "https://discord.com/channels/1/2/m1" };
      },
    },
    0,
  );
  afterAll(() => srv.stop(true));
  const post = async (body: object) => {
    const r = await globalThis.fetch(`http://127.0.0.1:${srv.port}/post`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ channel: "job-x", ...body }) });
    return { status: r.status, json: (await r.json()) as Record<string, unknown> };
  };

  test("a non-gate decision is logged and needs no text", async () => {
    const r = await post({ card: "c1", decided: { question: "Grid or list for the board?", choice: "Grid", why: "the dev KB favours scannable grids", sources: ["ai/cole-medin/ui.md"], options: ["Grid", "List"] } });
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ ok: true, url: "https://discord.com/channels/1/2/m1" });
    expect(logged.at(-1)).toMatchObject({ id: "900000000000000001", card: "c1", d: { choice: "Grid", sources: ["ai/cole-medin/ui.md"] } });
    expect(posted).toHaveLength(0);
  });

  test("a hard-gate decision is refused with the gate kind", async () => {
    const n = logged.length;
    const r = await post({ decided: { question: "Raise the premium cap?", choice: "Yes, to 8% NLV", why: "KB says so" } });
    expect(r.status).toBe(400);
    expect(r.json).toMatchObject({ error: "hard-gate", gate: "risk" });
    expect(logged).toHaveLength(n);
  });

  test("decided goes alone; the why text is checked too; an owner-decision from the bot passes through", async () => {
    expect((await post({ text: "hi", decided: { question: "Grid?", choice: "Grid", why: "w" } })).status).toBe(400);
    const r = await post({ decided: { question: "Which layout?", choice: "Grid", why: "it lowers the size cap" } });
    expect(r.json).toMatchObject({ error: "hard-gate", gate: "risk" });
  });

  test("a malformed decided body is refused", async () => {
    expect((await post({ decided: { question: "Q" } })).status).toBe(400);
    expect(await post({ decided: { question: "Off?", choice: "A", why: "w" } })).toMatchObject({ status: 400, json: { error: "owner-decision" } });
    expect(parseDecided("x")).toHaveProperty("error");
    expect(parseDecided({ question: " Q ", choice: "A", why: "w", sources: ["s", 3, ""] })).toEqual({ question: "Q", choice: "A", why: "w", sources: ["s"], options: [] });
  });

  test("card decider-hard-gate-false-positives: production non-trading fixtures (IBKR, expiry) are logged", async () => {
    // Fixture 1: vertex-viz-futures-oi/posts/decided-data-source.json (rejected option + why mention IBKR)
    const dataSource = await post({
      card: "vertex-viz-futures-oi",
      decided: {
        question: "Vertex futures open-interest bars (ES/NQ): which data source?",
        choice: "CME public FTP file daily_volume_YYYYMMDD.xlsx (free, preliminary open interest, 13 years of daily files)",
        why: "It is CME's own bulk channel, one file per day covers ES and NQ, and it gives a full history. The CME website JSON refused a script client (HTTP 403, 'suspected web scraping'), so the job will not use it. The IBKR open-interest tick gives the front contract only (false drop at every roll), has no history, and needs a change to the market-data service that shares lines with the live engine.",
        sources: [
          "ftp.cmegroup.com /daily_volume (3,247 files, checked 2026-11-22)",
          "workbook footnote 2: open interest is preliminary",
          "infra/remote-vps/history/vertex_history.py lines 164-169 (no generic ticks)",
        ],
        options: [
          "CME public FTP daily volume file",
          "CME website JSON (final open interest)",
          "IBKR generic tick 588",
        ],
      },
    });
    expect(dataSource.status).toBe(200);
    expect(dataSource.json).toMatchObject({ ok: true });

    // Fixture 2: vertex-viz-futures-oi/posts/decided-review-resolve.json (why mentions quarterly expiry + closed blockers)
    const reviewResolve = await post({
      card: "vertex-viz-futures-oi",
      decided: {
        question: "EGM review finished, futures open-interest bars (ES/NQ on /charts): how to resolve the findings of the 10 reviewers?",
        choice: "Auto accept",
        why: "Standing owner rule of 2026-11-13 for the resolve gate. 10 of 10 reviewers completed: 2 blockers, 55 major and 73 minor findings, merged into 40 action items. 36 fixes applied to the design, 3 contested with evidence in the document, 1 declined, 0 escalated. Both blockers are closed: the bar dates were measured against the CME file dates (250 of 250 match), and every new interface has a signature. New from the review: no bar on the first day after a quarterly expiry (measured drop about 500,000 ES contracts), and no clock on the page (it shows the newest date and the time of the last write).",
        sources: [
          "~/Documents/reports/web/vertex-viz-futures-oi/egm/review/goldfish_review_report.md",
          "~/Documents/reports/web/vertex-viz-futures-oi/egm/review/consolidated_review_report.md",
          "docs/vertex-rebuild/designs/futures-oi-change-bars/design.md (worktree ws/vertex-viz-futures-oi)",
        ],
        options: [
          "Auto accept",
          "Comment directly on the file",
          "Continue to next phase",
          "Interactive breakdown",
        ],
      },
    });
    expect(reviewResolve.status).toBe(200);
    expect(reviewResolve.json).toMatchObject({ ok: true });
  });

  test("non-trading variants naming IBKR, expiry, RemoteVPS or UI position are allowed", async () => {
    const cases = [
      {
        question: "Vertex futures open-interest bars: CME FTP or IBKR generic tick 588?",
        choice: "CME public FTP file",
        why: "CME FTP gives 13 years of daily files; IBKR tick gives no history.",
        options: ["CME public FTP file", "IBKR generic tick 588"],
      },
      {
        question: "Futures open-interest bars on /charts: how to handle the day after quarterly expiry?",
        choice: "Skip the bar on the first day after quarterly expiry",
        why: "Contract roll creates a drop of about 500,000 ES contracts.",
        options: ["Skip the bar on the first day after quarterly expiry", "Plot raw delta"],
      },
      {
        question: "Where should the Vertex history backfill timer run?",
        choice: "RemoteVPS user systemd timer",
        why: "Runs next to the history SQLite database.",
        options: ["RemoteVPS user systemd timer", "Rig timer"],
      },
      {
        question: "Which TTL for the CME file cache?",
        choice: "24-hour cache expiry",
        why: "CME publishes once per day.",
        options: ["24-hour cache expiry", "1-hour cache expiry"],
      },
      {
        question: "How should /charts preserve current UI scroll position?",
        choice: "Save active window position and sync cursor position in URL state",
        why: "Avoids jump when switching symbols.",
        options: ["Save active window position", "Reset to top"],
      },
    ];
    for (const decided of cases) {
      const r = await post({ card: "c-dev", decided });
      expect(r.status).toBe(200);
    }
  });

  test("real trading decisions with IBKR, expiry, position or ticker actions stay refused (HTTP 400)", async () => {
    const cases = [
      { question: "IBKR: sell all holdings", choice: "Sell now", why: "risk off" },
      { question: "IBKR (live): close everything", choice: "Close now", why: "volatility" },
      { question: "Expiry (Friday): hold to close", choice: "Hold", why: "in profit" },
      { question: "Question about IBKR: should we liquidate?", choice: "Yes", why: "reduce exposure" },
      { question: "Should we close our remaining ES/NQ futures before the quarterly expiry?", choice: "Close now", why: "avoid roll" },
      { question: "Status update", choice: "Sold via IBKR", why: "filled at market" },
      { question: "Status update", choice: "Bought on TWS", why: "entry complete" },
      { question: "Option management", choice: "Held through expiry", why: "finished ITM" },
      { question: "Quarterly handling", choice: "Assigned at expiry", why: "contract closed" },
      { question: "What next?", choice: "Hold", why: "wait for earnings", options: ["Sell TSLA", "Hold"] },
      { question: "What to do with IBKR?", choice: "Sell all holdings", why: "risk off" },
      { question: "What should we do with IBKR?", choice: "Do nothing", why: "wait", options: ["Do nothing", "Sell all holdings"] },
      { question: "What next?", choice: "Keep running", why: "Hold the SPY 55/60C call spread until expiry" },
      { question: "IBKR is connected. What should we do?", choice: "Sell everything", why: "risk off" },
      { question: "Close 0.5 lot before expiry", choice: "Yes", why: "lock gains" },
      { question: "IBKR/TWS: sell all holdings", choice: "Sell now", why: "risk off" },
      { question: "Should we sell all holdings now?", choice: "Yes", why: "Our IBKR account is overexposed.", options: ["Yes", "No"] },
      { question: "What should we do about ES?", choice: "Keep the position", why: "Liquidating now would lock in a loss; hold until Monday.", options: ["Keep the position", "Wait"] },
      { question: "Restart IB Gateway?", choice: "Yes", why: "Gateway is stuck." },
      { question: "Deploy new strategy to RemoteVPS?", choice: "Yes", why: "Ready for production." },
      { question: "Switch TWS to port 7496?", choice: "Yes", why: "7496 is live." },
      { question: "Let the contract expire at expiry?", choice: "Yes", why: "Worthless." },
      { question: "Morning check", choice: "Proceed", why: "Checked IBKR. Liquidate everything at open." },
    ];
    for (const decided of cases) {
      const r = await post({ card: "c-trade", decided });
      expect(r.status).toBe(400);
      expect(r.json.error).toBe("hard-gate");
    }
  });

  test("card omp-bot-post-contracts-gate-v2: equal data-noun contract ratio in why passes HTTP /post; trading/sizing/non-data counts stay refused", async () => {
    const ok = await post({
      card: "c-oi",
      decided: {
        question: "Which source supplies the open interest column of the options chain?",
        choice: "Yahoo",
        why: "Yahoo equals the Nasdaq option chain for 1,311 of 1,311 contracts; Quantdata shows 0 for every row.",
        options: ["Yahoo", "Nasdaq", "Quantdata"],
      },
    });
    expect(ok.status).toBe(200);
    expect(ok.json).toMatchObject({ ok: true });

    const refused = [
      { question: "Hedge", choice: "Sell 1,311 contracts", why: "Market check." },
      { question: "Wrap up", choice: "Close 40 of 80 contracts", why: "Half off." },
      { question: "Roll or stay put?", choice: "Yes", why: "Option chain matched 40 of 40 contracts." },
      { question: "Next step?", choice: "Proceed", why: "Go long now. Option chain covers 40 of 40 contracts." },
      { question: "Check", choice: "OK", why: "Margin covers 40 of 40 contracts." },
      { question: "Check", choice: "OK", why: "Option chain. For 10 of 10 contracts." },
    ];
    for (const decided of refused) {
      const r = await post({ card: "c-contracts", decided });
      expect(r.status).toBe(400);
      expect(r.json).toMatchObject({ error: "hard-gate" });
    }
  });

  test("HTTP + classifyDecision end-to-end: cardRisk and kill switch still refuse non-trading decisions", async () => {
    let off = false;
    const srv2 = startHttp(
      {
        post: async () => undefined,
        health: () => ({}),
        resolveExtra: (ref) => (ref === "job-y" ? { id: "900000000000000002", name: "job-y" } : null),
        postDecision: async (id, d, card) => {
          const cardRisk = card === "c-arm" ? "arming" : card === "c-unk" ? undefined : "code";
          const v = classifyDecision(d, { off, cardRisk, cardUnknown: card === "c-unk", channelId: id, cardId: card });
          if (v.owner) return { error: "owner-decision", why: `${v.why}: post an ask block for the owner instead` };
          return { id: "m2", url: "https://discord.com/channels/1/2/m2" };
        },
      },
      0,
    );
    try {
      const send = async (body: object) => {
        const r = await globalThis.fetch(`http://127.0.0.1:${srv2.port}/post`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ channel: "job-y", ...body }),
        });
        return { status: r.status, json: (await r.json()) as Record<string, unknown> };
      };
      const nonTrading = {
        question: "Vertex futures open-interest bars: CME FTP or IBKR generic tick 588?",
        choice: "CME public FTP file",
        why: "Skip day after quarterly expiry.",
        options: ["CME public FTP file", "IBKR generic tick 588"],
      };
      expect((await send({ card: "c-code", decided: nonTrading })).status).toBe(200);
      expect(await send({ card: "c-arm", decided: nonTrading })).toMatchObject({ status: 400, json: { error: "owner-decision" } });
      expect(await send({ card: "c-unk", decided: nonTrading })).toMatchObject({ status: 400, json: { error: "owner-decision" } });
      off = true;
      expect(await send({ card: "c-code", decided: nonTrading })).toMatchObject({ status: 400, json: { error: "owner-decision" } });
    } finally {
      srv2.stop(true);
    }
  });

  test("card decider-harness-gate: /post decided refuses harness text, explicit gate, and top-level gate; controls pass", async () => {
    const n = logged.length;
    // 1. 2026-12-14 incident text in /post decided
    const inc = await post({
      card: "c-h1",
      decided: {
        question: "🚨⚠️ Agent-behavior change: how far should the Instagram stop go?",
        choice: "Block scraping only",
        why: "Block bulk scraping on every stack.",
        options: ["Block scraping only", "Keep it kb-only"],
      },
    });
    expect(inc.status).toBe(400);
    expect(inc.json).toMatchObject({ error: "hard-gate", gate: "harness" });

    // 2. Explicit gate: "harness" inside decided
    const exp = await post({
      card: "c-h2",
      decided: { question: "Pick default?", choice: "Option A", why: "routine", gate: "harness" },
    });
    expect(exp.status).toBe(400);
    expect(exp.json).toMatchObject({ error: "hard-gate", gate: "harness" });

    // 3. Top-level gate: "harness" on /post body with decided
    const top = await post({
      card: "c-h3",
      gate: "harness",
      decided: { question: "Pick default?", choice: "Option A", why: "routine" },
    });
    expect(top.status).toBe(400);
    expect(top.json).toMatchObject({ error: "hard-gate", gate: "harness" });

    // 4. Harness edit in `why`
    const whyEdit = await post({
      card: "c-h4",
      decided: { question: "Apply stop rule?", choice: "Yes", why: "It updates AGENTS.md and adds a harness check." },
    });
    expect(whyEdit.status).toBe(400);
    expect(whyEdit.json).toMatchObject({ error: "hard-gate", gate: "harness" });
    expect(logged).toHaveLength(n);

    // 5. Defense-in-depth direct classifyDecision check
    expect(classifyDecision({ question: "Pick default?", choice: "A", why: "routine", gate: "harness" }, { cardRisk: "code" })).toMatchObject({
      owner: true,
      gate: "harness",
    });

    // 6. parseDecided fail-closed gate matrix
    expect(parseDecided({ question: "Q", choice: "A", why: "w", gate: "harness" })).toMatchObject({ gate: "harness" });
    expect(parseDecided({ question: "Q", choice: "A", why: "w", gate: true })).toMatchObject({ gate: "owner-fact" });
    expect(parseDecided({ question: "Q", choice: "A", why: "w", gate: "   " })).toMatchObject({ gate: "owner-fact" });
    expect(parseDecided({ question: "Q", choice: "A", why: "w", gate: 0 })).toMatchObject({ gate: "owner-fact" });
    expect(parseDecided({ question: "Q", choice: "A", why: "w", gate: {} })).toMatchObject({ gate: "owner-fact" });
    for (const offVal of [false, null, "", undefined]) {
      const parsed = parseDecided({ question: "Q", choice: "A", why: "w", ...(offVal !== undefined ? { gate: offVal } : {}) });
      expect("error" in parsed).toBe(false);
      expect("gate" in parsed).toBe(false);
    }

    // 7. Non-harness controls return HTTP 200
    for (const decided of [
      { question: "Check self-healing-harness logs?", choice: "Yes", why: "Routine diagnostics." },
      { question: "Update the test harness check for the parser?", choice: "Yes", why: "Fixes unit test flake." },
      { question: "Grid or list for the board?", choice: "Grid", why: "Per AGENTS.md standing rule, keep layouts scannable." },
    ]) {
      const ok = await post({ card: "c-ctrl", decided });
      expect(ok.status).toBe(200);
      expect(ok.json).toMatchObject({ ok: true });
    }
  });
});
