import { describe, expect, test } from "bun:test";
import { extractAsk, isOtherOption } from "../../src/ask/ask.ts";
import { bounceNotice, bounceRoute, falseInteraction, fallbackMenu, gateOwnerQuestion, dropPending, isRepeatQuestion, NO_OPTION, recordAsked, REPEAT_WINDOW_MS, sameQuestion, NOT_NOW_OPTION, OTHER_OPTION, YES_OPTION } from "../../src/ask/askgate.ts";
import { startHttp } from "../../src/http.ts";

const TAIL = "\n\n- ⚓ [FIRSTMATE dashboard ↗](<https://example.net/reports/firstmate/>)";

function menuOf(text: string) {
  const g = gateOwnerQuestion(text);
  expect(g.kind).toBe("menu");
  if (g.kind !== "menu") throw new Error("no menu");
  // The generated block is a valid ask block for the normal menu path, with ✏️ Other last.
  const ask = extractAsk(g.text);
  expect(ask.error).toBeUndefined();
  expect(ask.questions).toHaveLength(1);
  expect(isOtherOption(ask.questions![0]!.options.at(-1)!)).toBe(true);
  expect(ask.text).toContain(text.trim().split("\n")[0]!);
  return { g, q: ask.questions![0]! };
}

test("numbered choices under a question become a menu", () => {
  const { q } = menuOf(
    "Cutting NBIS in half gives two versions.\n\nWhich version do you approve?\n1. **A:** NBIS 12 / BE 11\n2. **B:** NBIS 11 / BE 12\n3. Hold, submit nothing" + TAIL,
  );
  expect(q.question).toBe("Which version do you approve?");
  expect(q.options).toEqual(["A: NBIS 12 / BE 11", "B: NBIS 11 / BE 12", "Hold, submit nothing", OTHER_OPTION]);
  expect(q.multi).toBe(false);
});

test("a choice list followed by the question becomes a menu", () => {
  const { q } = menuOf("Two ways to fix the cron:\n\n1. Move it to 06:00\n2. Drop the weekend run\n\nWhich one should I do?");
  expect(q.question).toBe("Which one should I do?");
  expect(q.options.slice(0, 2)).toEqual(["Move it to 06:00", "Drop the weekend run"]);
});

test("'what you need to do' with listed alternatives (claude-reset-heal reply) becomes a menu", () => {
  const text = [
    "🖥️ **claude-reset-heal-pr** · terminal reply",
    "The PR is still not open: I have two different answers about the required sentence, and I can't settle which one applies.",
    "",
    '1. **Newer answer:** on my menu you picked "I\'ll type my sentence (reply below)", but no sentence has arrived yet.',
    '2. **Older answer:** on a menu that had already closed you picked "Use an explanation from our findings".',
    "",
    "**To unblock it, either:**",
    "- Reply with your sentence, or",
    "- Explicitly confirm that the PR may go out without one, even though that breaks the repo's rule.",
    "",
    "Once I have either, I'll open the upstream PR from commit `51147fbfe5`. You told me not to ask again outside that one menu, so I haven't posted a new one.",
  ].join("\n");
  const { q } = menuOf(text + TAIL);
  expect(q.question).toBe("To unblock it: which one?");
  expect(q.options).toEqual([
    "Reply with your sentence",
    "Explicitly confirm that the PR may go out without one, even though that breaks the repo's rule",
    OTHER_OPTION,
  ]);
});

test("a yes/no question becomes a Yes / No / Other menu", () => {
  const { q } = menuOf("The fix is merged and CI is green on `abc123`.\n\nShould I restart the bot now?" + TAIL);
  expect(q.question).toBe("Should I restart the bot now?");
  expect(q.options).toEqual([YES_OPTION, NO_OPTION, OTHER_OPTION]);
});

test("an open question goes back to the job", () => {
  const g = gateOwnerQuestion("I staged the PlanetScale branch.\n\nWhat name do you want for the new database?" + TAIL);
  expect(g).toEqual({ kind: "bounce", question: "What name do you want for the new database?", why: "open question" });
});

test("owner steps without choices or a question go back to the job", () => {
  const text = [
    "Still nothing submitted: the approval socket is missing in this session.",
    "",
    "**To go ahead:** start this task (card `ibkr-port-leaps`) from a Discord bridge run. That run will:",
    "1. Re-read the account, open orders and live mids.",
    "2. Queue the staged order script through `omp-approve`.",
    "3. After the fills, place the stop-losses.",
  ].join("\n");
  const g = gateOwnerQuestion(text + TAIL);
  expect(g.kind).toBe("bounce");
  if (g.kind === "bounce") {
    expect(g.why).toBe("owner steps");
    expect(g.question).toContain("To go ahead:");
  }
});

test("a plain report with a numbered list and no question stays as is", () => {
  const text = [
    "Done: the bot restarted at 18:40Z and the menu test passed.",
    "",
    "What changed:",
    "1. Menus keep their card.",
    "2. The Needs you board drops answered menus.",
    "3. Tests: 412 pass.",
    "",
    "**Why?**",
    "- The old board kept answered menus for 6 h.",
  ].join("\n");
  expect(gateOwnerQuestion(text + TAIL)).toEqual({ kind: "none" });
});

test("a reply that already has an ask block, or points at its own menu, stays as is", () => {
  expect(gateOwnerQuestion('Which one?\n1. A\n2. B\n\n```ask\n{"questions":[{"id":"x","question":"Which one?","options":["A","B"]}]}\n```').kind).toBe("none");
  expect(gateOwnerQuestion("Nothing can be submitted until you pick one of the buttons below.\n\nWhich version do you approve?").kind).toBe("none");
});

test("questions in quotes, block quotes and code are not questions to the owner", () => {
  const text = [
    'You asked "should I keep the old cron?" earlier; I kept it.',
    "> Can you check the logs?",
    "```",
    "if (ok?) run()",
    "```",
    "All checks pass.",
  ].join("\n");
  expect(gateOwnerQuestion(text)).toEqual({ kind: "none" });
});

test("bounce notice names the ask block, the Other option and the caller ids", () => {
  const n = bounceNotice("What name do you want?", { pane: "wB:p232", card: "ux-ask-or-bounce" });
  expect(n).toContain("```ask");
  expect(n).toContain(OTHER_OPTION);
  expect(n).toContain('"pane": "wB:p232"');
  expect(n).toContain('"card": "ux-ask-or-bounce"');
  expect(n).toContain("not from the owner");
});

describe("POST /post from a job (pane or card named)", () => {
  const sent: { id: string; text: string }[] = [];
  const srv = startHttp(
    {
      post: async (id, text) => void sent.push({ id, text }),
      health: () => ({}),
      resolveExtra: (ref) => (ref === "job-x" ? { id: "900000000000000001", name: "job-x" } : null),
    },
    0,
  );
  const post = async (body: object) => {
    const r = await globalThis.fetch(`http://127.0.0.1:${srv.port}/post`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ channel: "job-x", ...body }) });
    return { status: r.status, json: (await r.json()) as { askMenuAdded?: string; askBounce?: string } };
  };
  test("numbered choices: posted with a menu; the job is told", async () => {
    const r = await post({ pane: "wB:p232", text: "Which fix do you want?\n1. Restart now\n2. Wait for the drain" });
    expect(r.status).toBe(200);
    expect(r.json.askMenuAdded).toContain("Which fix do you want?");
    expect(r.json.askBounce).toBeUndefined();
    const ask = extractAsk(sent.at(-1)!.text);
    expect(ask.questions?.[0]?.options).toEqual(["Restart now", "Wait for the drain", OTHER_OPTION]);
  });
  test("open question: posted as is; the job gets the bounce notice", async () => {
    const text = "Staged the branch.\n\nWhat name do you want for the database?";
    const r = await post({ card: "ux-ask-or-bounce", text });
    expect(r.status).toBe(200);
    expect(sent.at(-1)!.text).toBe(text);
    expect(r.json.askBounce).toContain("```ask");
    expect(r.json.askBounce).toContain('"card": "ux-ask-or-bounce"');
  });
  test("no pane/card, or a plain report: untouched", async () => {
    const q = "What name do you want for the database?";
    const a = await post({ text: q });
    expect(sent.at(-1)!.text).toBe(q);
    expect(a.json.askBounce).toBeUndefined();
    const rep = "Done.\n\nWhat changed:\n1. Menus keep their card.\n2. Tests pass.";
    const b = await post({ pane: "wB:p232", text: rep });
    expect(sent.at(-1)!.text).toBe(rep);
    expect(b.json).not.toHaveProperty("askBounce");
    expect(b.json).not.toHaveProperty("askMenuAdded");
    srv.stop(true);
  });
});

// Review round 1 (fresh-context review): false positives and broken menus.
test("a listed 'Other' item is not doubled (one ✏️ Other button)", () => {
  const { q } = menuOf("Which database should I use?\n- Postgres\n- SQLite\n- Other");
  expect(q.options).toEqual(["Postgres", "SQLite", OTHER_OPTION]);
});

test("common closing lines are not owner steps", () => {
  for (const t of [
    "Fixed.\n\nLet me know if anything else breaks.",
    "Done. Tell me if you see it again.",
    "To use it, you need to restart the app.",
    "Now the server will reply with a 404 for unknown ids.",
    "The hook will tell me to retry on failure.",
  ])
    expect([t, gateOwnerQuestion(t).kind]).toEqual([t, "none"]);
});

test("explaining lists after a cue line are not menus", () => {
  for (const t of [
    "Options:\n- --force overwrites the file\n- --dry-run prints the plan",
    "The build fails when either:\n- the cache is cold\n- the lockfile changed",
    "Alternatives considered:\n- a mutex\n- a queue",
  ])
    expect([t, gateOwnerQuestion(t).kind]).toEqual([t, "none"]);
});

test("questions the reply answers itself get no menu and no bounce", () => {
  for (const t of [
    "Is this a regression? Not really, it was always broken.",
    "Is this a regression?\nNo, it was always broken.",
    "What do you think caused it? The cache was stale between runs.",
  ])
    expect([t, gateOwnerQuestion(t).kind]).toEqual([t, "none"]);
});

test("a bold closing question and 'If you want, ...?' get Yes/No menus", () => {
  expect(menuOf("Finished.\n\n**Should I deploy?**").q.options).toEqual([YES_OPTION, NO_OPTION, OTHER_OPTION]);
  expect(menuOf("Tests pass.\n\nIf you want, I can also add tests?").q.options).toEqual([YES_OPTION, NO_OPTION, OTHER_OPTION]);
});

test("inline code with ? is not a question; nested numbered steps are not options", () => {
  expect(gateOwnerQuestion("The config is `you ? 1 : 0` now.").kind).toBe("none");
  const { q } = menuOf("Which plan do you prefer?\n1. Plan A\n   1. step one\n2. Plan B\n3. Or keep plan C");
  expect(q.options).toEqual(["Plan A", "Plan B", "keep plan C", OTHER_OPTION]);
});

// Review round 2.
test("an oversized choice list under an owner question bounces instead of posting prose only", () => {
  const long = "x".repeat(150);
  const g = gateOwnerQuestion(`Which approach should I take?\n1. ${long}\n2. ${long}\n\nMore notes.\nAnd more.\nAnd more.\nEnd.`);
  expect(g).toEqual({ kind: "bounce", question: "Which approach should I take?", why: "open question" });
  const ten = Array.from({ length: 10 }, (_, i) => `${i + 1}. c${i}`).join("\n");
  expect(gateOwnerQuestion(`Which one should I ship?\n${ten}`).kind).toBe("bounce");
});

test("'X or Y' questions are not Yes/No menus; nudges and closers ask nothing", () => {
  expect(gateOwnerQuestion("Do you want me to merge or rebase?").kind).toBe("bounce");
  expect(gateOwnerQuestion("Should I merge now, or wait for CI?").kind).toBe("bounce");
  for (const t of ["PR is up. Please review when you get a chance.", "Done.\n\nAnything else you need?", "Done.\n\nWhat would you like next?"])
    expect([t, gateOwnerQuestion(t).kind]).toEqual([t, "none"]);
});

test("'No rush' is not an answer; a labelled yes/no question and inline code keep their text", () => {
  expect(menuOf("Should I deploy? No rush.").q.options[0]).toBe(YES_OPTION);
  expect(menuOf("**Next step:** should I deploy?").q.question).toBe("Next step: should I deploy?");
  expect(menuOf("Shall I run `deploy --prod`?").q.question).toBe("Shall I run deploy --prod?");
  expect(menuOf("There is no menu below. Should I pick A?").q.options[0]).toBe(YES_OPTION);
});

// A bounce that cannot reach the job still gives the owner buttons (fallback menu, lists in Needs you).
test("fallback menu: the question with Not now and ✏️ Other, a valid ask block", () => {
  const ask = extractAsk(fallbackMenu("What name do you want for the database?"));
  expect(ask.error).toBeUndefined();
  expect(ask.questions?.[0]?.question).toStartWith("What name do you want for the database?");
  // An open question says where the answer goes (owner 2026-11-15: "why is there no other option?").
  expect(ask.questions?.[0]?.question).toContain("press ✏️ Other and type or dictate your answer");
  expect(ask.questions?.[0]?.options).toEqual([NOT_NOW_OPTION, OTHER_OPTION]);
});

test("fallback menu offers real choices, never only Not now + Other for a decision (owner msg 1450000000826277888)", () => {
  const opts = (q: string) => extractAsk(fallbackMenu(q)).questions?.[0]?.options;
  // Live menus from 2026-11-13/14 that showed only "⏸️ Not now" + ✏️ Other:
  expect(opts("Decision for you: do you want more agent capacity (an extra rig or a VPS)?")).toEqual(["Extra rig", "VPS", NOT_NOW_OPTION, OTHER_OPTION]);
  expect(opts("I found the cause but haven't fixed it yet. The task needs your OK before I change the shared context-mode extension. May I change it?")).toEqual([YES_OPTION, NO_OPTION, NOT_NOW_OPTION, OTHER_OPTION]);
  expect(opts("Still open for you: the RemoteVPS Caddy step for #97, which needs your approval.")).toEqual([YES_OPTION, NO_OPTION, NOT_NOW_OPTION, OTHER_OPTION]);
  const q = extractAsk(fallbackMenu("Do you want X?")).questions?.[0]?.question;
  expect(q).toBe("Do you want X?");
});

test("bounce route: no live job pane, cooldown, or a waiting owner message -> fallback menu; newer reply -> skip", () => {
  const base = { stale: false, cooling: false, live: true, ownerWaiting: false };
  expect(bounceRoute(base).route).toBe("queue");
  expect(bounceRoute({ ...base, live: false })).toEqual({ route: "menu", why: "no live job pane" }); // (a) Mac/ended/other folder
  expect(bounceRoute({ ...base, cooling: true })).toEqual({ route: "menu", why: "bounced recently" }); // (b)
  expect(bounceRoute({ ...base, ownerWaiting: true })).toEqual({ route: "menu", why: "an owner message is waiting for the job" }); // (c)
  expect(bounceRoute({ ...base, stale: true, live: false }).route).toBe("skip");
});

test("ask gate: a repeated free-text question gets no second menu (owner 2026-11-14 double question)", () => {
  const a = "Still open: CI does not run a type-check or next build yet. Both need a Convex deploy key saved as the repo secret CONVEX_DEPLOY_KEY. No key is on the rig, so this needs your decision.";
  const b = "Still open: CI does not run a type-check or next build. Both need a Convex deploy key saved as the repo secret CONVEX_DEPLOY_KEY, and that needs your decision. PR #1 is green, but I left the merge to its own card.";
  expect(sameQuestion(a, b)).toBe(true);
  expect(sameQuestion(a, "Should I restart the Sunshine service now?")).toBe(false);
  const now = 1_000_000_000;
  expect(isRepeatQuestion(b, [{ question: a, at: now - 60_000 }], now)).toBe(true);
  expect(isRepeatQuestion(b, [{ question: a, at: now - REPEAT_WINDOW_MS - 1 }], now)).toBe(false);
  const base = { stale: false, cooling: true, live: true, ownerWaiting: false };
  expect(bounceRoute({ ...base, repeat: true })).toEqual({ route: "skip", why: "same question already asked in this channel" });
  expect(bounceRoute(base).route).toBe("menu");
  expect(bounceRoute({ ...base, cooling: false, repeat: true }).route).toBe("skip");
});

test("ask gate: near-miss questions are not repeats", () => {
  const pairs: [string, string][] = [
    ["Should I merge PR #41?", "Should I merge PR #42?"],
    ["Deploy v1.2 to staging now?", "Deploy v1.3 to staging now?"],
    ["Should I restart the Sunshine service now?", "Should I stop the Sunshine service now?"],
    ["Do you want me to delete the old branch?", "Do you want me to keep the old branch?"],
    ["Should I use port 80?", "Should I use port 443?"],
  ];
  for (const [a, b] of pairs) expect(sameQuestion(a, b)).toBe(false);
  expect(sameQuestion("Should I merge PR #41?", "should i merge pr 41")).toBe(true);
});

test("ask gate: a dropped pending bounce is forgotten, a posted menu is kept", () => {
  const now = 1_000_000_000;
  const q = "Should I merge PR #41?";
  let list = recordAsked([], q, now, true);
  expect(isRepeatQuestion(q, list, now + 1)).toBe(true);
  list = dropPending(list);
  expect(isRepeatQuestion(q, list, now + 1)).toBe(false);
  list = dropPending(recordAsked(list, q, now, false));
  expect(isRepeatQuestion(q, list, now + 1)).toBe(true);
});

describe("STEPS third-person choose (card askgate-owner-steps-false-positive)", () => {
  test("third-person subjects are not owner steps", () => {
    expect(gateOwnerQuestion("- Done.\n- The exec node already has the same client file on RemoteVPS, with a matching hash. The brief lists it as a second source that needs no download; the 🐟 review will choose between it and the PyPI file.").kind).toBe("none");
    expect(gateOwnerQuestion("Done. The job will pick one of the two files.").kind).toBe("none");
  });
  test("imperative and you forms still count", () => {
    expect(gateOwnerQuestion("Done. Choose between A and B.").kind).not.toBe("none");
    expect(gateOwnerQuestion("You need to choose one of these:\n- A\n- B").kind).not.toBe("none");
    expect(gateOwnerQuestion("- Pick one: A or B").kind).not.toBe("none");
  });
});

// Card askgate-report-truncated-menu: a finished report that links its already-posted menu got a fallback menu
// whose question was the report's first 200 characters ("... green on the PR head. Pos").
describe("finished report that links its posted ask", () => {
  const report = [
    "PR #343 is merged as 04a53841. It gives each fund two gate labels, one for the monthly expiry and one for the weekly expiry. The tests pass (592), and the main CI checks were green on the PR head. Postgres storage was not built: that needs your answer on timing.",
    "",
    "**Decision for you**",
    "- The stage 2 card also planned to store these labels in Postgres.",
    "- The question has buttons, 2 options and a timing chart: [store now, or wait](https://discord.com/channels/1450000000012582912/1450000000775946240/1450000000960495616). I recommend \"wait\".",
    "",
    "**Card status**",
    "- `x` is done.",
  ].join("\n");
  test("gets no menu and no bounce", () => {
    expect(gateOwnerQuestion(report).kind).toBe("none");
  });
  test("without the link, the bounce quotes only the step sentence, never a cut word", () => {
    const g = gateOwnerQuestion(report.replace(/- The question has buttons.*\n/, ""));
    expect(g.kind).toBe("bounce");
    if (g.kind !== "bounce") return;
    expect(g.question).toBe("Postgres storage was not built: that needs your answer on timing.");
  });
  test("a plain Discord link without menu words still gates", () => {
    expect(gateOwnerQuestion("Log: https://discord.com/channels/1/2/3\nWhat you need to do: approve the deploy.").kind).toBe("bounce");
    expect(gateOwnerQuestion("Log: https://discord.com/channels/1/2/3 should I add a menu or buttons?").kind).not.toBe("none");
    expect(gateOwnerQuestion("The menu at https://discord.com/channels/1/2/3 has no buttons. Should I post it again?").kind).not.toBe("none");
  });
});

// Card decided-line-reverse-button (owner 2026-11-25): text that names a click or reply with no control is refused.
describe("falseInteraction", () => {
  test("typed 🤖 decided line with a reply-to-reverse instruction", () => {
    const r = falseInteraction("🤖 decided: **single long call**, because the KB says so. Reverse: reply 'single long put'.");
    expect(r?.kind).toBe("decided-text");
    expect(r?.fix).toContain("decided:");
  });
  test("reply 'x' / tap Approve with no control", () => {
    expect(falseInteraction("Ready to ship. Reply \"go\" to deploy.")?.kind).toBe("dead-instruction");
    expect(falseInteraction("Tap Approve when you are ready.")?.kind).toBe("dead-instruction");
    expect(falseInteraction("Click the button to confirm.")?.kind).toBe("dead-instruction");
  });
  test("real controls and plain reports pass", () => {
    expect(falseInteraction('Pick one.\n```ask\n{"questions":[{"id":"q","question":"Go?","options":["Yes","✏️ Other (type or dictate a reply)"]}]}\n```')).toBeNull();
    expect(falseInteraction("Tap Approve on the menu below.")).toBeNull();
    expect(falseInteraction("Tap Approve here: https://discord.com/channels/1/2/3")).toBeNull();
    expect(falseInteraction("✅ Deployed. Tests pass; the bot replied to the job.")).toBeNull();
    expect(falseInteraction("Run `fm reply 'x'` in the shell.")).toBeNull();
    expect(falseInteraction("> 🤖 decided: quoted from the owner")).toBeNull();
    for (const t of ["✅ Done. The sweep hit no stale jobs.", 'Tests pass; the logs say "connection refused" once.', "The schema field has type 'string' now.", "I'll reply 'done' in this channel when the build finishes.", "Owner asked me to answer 'no' to the installer prompt; done.", 'Type "continue" in the channel to resume.'])
      expect(falseInteraction(t)).toBeNull();
    expect(falseInteraction("🤖 Decided: X")?.kind).toBe("decided-text");
    expect(falseInteraction("- 🤖 **Auto-decided ():** Set back to planned to try once more.")).toBeNull();
    expect(falseInteraction("Reply “go” to deploy.")?.kind).toBe("dead-instruction");
  });
  test("/post refuses it with the fix; copy messages pass", async () => {
    const sent: string[] = [];
    const srv = startHttp({ post: async (_id, text) => void sent.push(text), health: () => ({}), resolveExtra: (ref) => (ref === "job-x" ? { id: "900000000000000001", name: "job-x" } : null) }, 0);
    const post = async (body: object) => {
      const r = await globalThis.fetch(`http://127.0.0.1:${srv.port}/post`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ channel: "job-x", ...body }) });
      return { status: r.status, json: (await r.json()) as { error?: string; kind?: string; fix?: string } };
    };
    try {
      const bad = await post({ card: "c", text: "🤖 decided: X, because Y. Reverse: reply 'Z'" });
      expect(bad.status).toBe(400);
      expect(bad.json.error).toBe("false-interaction");
      expect(sent.length).toBe(0);
      const menu = await post({ card: "c", text: "Ready to deploy. Should I deploy now? Reply 'yes' to go ahead." });
      expect(menu.status).toBe(200);
      expect((await post({ pane: "wB:p1", taskEcho: true, text: "Reply 'go' to deploy." })).status).toBe(200);
      expect((await post({ pane: "wB:p1", text: "Reply 'go' to deploy." })).status).toBe(400);
      const hook = await post({ text: "Reply 'go' to deploy." });
      expect(hook.status).toBe(200);
      const ok = await post({ text: "🤖 decided: X", copy: true });
      expect(ok.status).toBe(200);
    } finally {
      srv.stop(true);
    }
  });
});

test("status lines that only mention owner steps are not asks", () => {
  for (const t of [
    "Sweep is done.\n\n- There were no idle cards to handle and nothing needs your decision.",
    "All 3 jobs run. Nothing needs your decision.",
    "- ✅ Turning it on stays your call: the task file has the job build it but leave it off by default.",
    "The feature ships off. This doesn't need your approval now.",
  ])
    expect(gateOwnerQuestion(t).kind).toBe("none");
  expect(gateOwnerQuestion("Deploy is ready. It needs your approval before I push.").kind).toBe("bounce");
  expect(gateOwnerQuestion("It's your call: ship today.").kind).toBe("bounce");
  // A negation in another clause must not hide the ask.
  expect(gateOwnerQuestion("It is not live, it needs your approval.").kind).toBe("bounce");
  expect(gateOwnerQuestion("I have not deployed yet; this needs your approval.").kind).toBe("bounce");
  // Review of 04aa672: a negation in another clause, or choices after "your call:", still ask.
  for (const t of [
    "I could not finish the deploy because it needs your approval.",
    "The migration did not run and now needs your approval.",
    "Not urgent but this needs your decision.",
    "None of the tests failed so the merge needs your approval.",
    "The bot is no longer running and needs your approval to restart.",
    "This is still your call: ship today or wait.",
    "The rollout order remains your call: A first or B first.",
    "Which region to use will be your call: east or west.",
  ])
    expect(gateOwnerQuestion(t).kind).not.toBe("none");
  expect(gateOwnerQuestion("Zero items need your decision.").kind).toBe("none");
  // Review r2: a status clause must not hide an ask in another clause of the same sentence.
  for (const t of [
    "Nothing else needs your input; please approve the deploy.",
    "It does not need your review; it needs your approval to merge.",
    "Nobody needs your input on the docs, but what you need to do is approve the PR.",
    "Turning it on stays your call: tell me which region you want.",
    "Deploy remains your call: let me know whether to ship today.",
    "Zero items need your input yet, but please pick one: staging, prod",
    "It stays your call: approve the merge and I will ship it.",
    "This needs your approval, nothing else is open.",
    "No decision needs your input now, but I need your approval for the merge.",
    "Nothing needs your decision except the deploy: please confirm it.",
    "Turning it on stays your call, and I need your go-ahead before Friday.",
  ])
    expect(gateOwnerQuestion(t).kind).not.toBe("none");
});

// Owner 2026-12-23: "After you pick that option:" plus two ordered steps became a "which one?" menu.
describe("ordered steps after a time clause stay text", () => {
  test("the reported reply gets no menu", () => {
    const reply = [
      "When you have 5 free minutes, open the [Katamari retry menu](https://discord.com/channels/1/2/3) and pick **Send me the approval link now**.",
      "",
      "- 🗂️ **Card:** set to waiting, with the menu link and the exact retry command for the session that takes your answer.",
      "",
      "After you pick that option:",
      "1. Open the npm link that arrives in <#1450000001056964608>. It lasts about 5 minutes.",
      "2. Tick **Do not challenge for the next 5 minutes** and approve, so one tap should cover all 9.",
    ].join("\n");
    expect(gateOwnerQuestion(reply).kind).toBe("none");
  });
  test("other step leads get no menu", () => {
    for (const lead of ["Once you pick it:", "When you've chosen an option:", "**After you choose that option:**", "The link is live. After you pick that option:", "After you pick one:", "**After you pick one:**", "Once you've approved the prompt:"])
      expect(gateOwnerQuestion(`${lead}\n1. Open the page\n2. Tap Save`).kind).toBe("none");
  });
  test("real choices keep their menu", () => {
    for (const lead of ["You can pick one of:", "Once you are ready, pick one:", "When you pick one of these options:", "After you approve, choose either:", "When you're back — pick a theme:", "When you're ready - choose:", "When you have a minute pick a theme:", "Once you've approved - pick a theme:", "When you approve (pick one):"])
      expect(menuOf(`${lead}\n1. Ship today\n2. Wait until Monday`).g.options.slice(0, 2)).toEqual(["Ship today", "Wait until Monday"]);
    expect(menuOf("After you pick that option:\n1. Ship today, or\n2. Wait until Monday\n\nWhich do you prefer?").g.options).toContain("Ship today");
    expect(menuOf("After you pick that option:\n1. Ship today\n2. Wait until Monday\n\nWhich do you prefer?").g.options).toContain("Ship today");
  });
  test("a yes/no question after the steps gets Yes/No, not the steps", () => {
    const { g } = menuOf("After you pick that option:\n1. Open the page\n2. Tap Save\n\nShould I send the link now?");
    expect(g.options).toEqual([YES_OPTION, NO_OPTION, OTHER_OPTION]);
  });
  test("that yes/no question is kept when more text follows", () => {
    for (const q of ["Should I send the link now?", "Can I start?"]) {
      const { g } = menuOf(`After you pick that option:\n1. Open the page\n2. Tap Save\n\n${q}\n\nNotes:\n- a\n- b\n- c\n- d\n- e`);
      expect(g.question).toBe(q);
      expect(g.options).toEqual([YES_OPTION, NO_OPTION, OTHER_OPTION]);
    }
  });
});
