import { afterEach, describe, expect, test } from "bun:test";
import {
  asksOwner,
  buildIdleArchiveAskBlock,
  classify,
  crossCheckUnsure,
  describePrMrHold,
  dueForAsk,
  evaluateGitHubStatusCheckRollup,
  extractCardIds,
  extractCardTexts,
  extractPrMrRefs,
  findPrMrByBranch,
  hasCaveat,
  idleArchiveMenuSurfaced,
  inferPrMrFromSlug,
  isFmIsolateCommand,
  isPrMrVerifiedMerged,
  mapGitLabPipelineStatus,
  matchTrackerItems,
  MAX_IDLE_ARCHIVE_CHANNELS,
  paneBusy,
  parseGitRemote,
  percentile,
  sessionEnded,
  trackerOpen,
  verifyPrMrState,
  type PrMrCheck,
} from "../../src/channels/cleanup.ts";
import { dropRepeatedQuestions } from "../../src/ask/ask-repeat.ts";
import { findAnswered, saysNew } from "../../src/ask/reask.ts";
import { answersText, AskStore, extractAsk, recoverLine } from "../../src/ask/ask.ts";
import { askRows, formatAskQuestion } from "../../src/ask/askrows.ts";
import { plainPick } from "../../src/ask/textanswer.ts";
import { setMentionCheck } from "../../src/format/mention.ts";
import { prepareOutbound } from "../../src/format/outbound.ts";
import { validateOutboundLinks } from "../../src/format/linkvalidate.ts";

const H = 3_600_000;
const base = { name: "rig-github-x", idleMs: 30 * H, thresholdMs: 24 * H, lastFromOwner: false, lastText: "Done. Report posted.", agentStatus: "idle", busy: false, ended: true };
const info = (fg: (string | { name: string; argv?: string[] })[]) =>
  JSON.stringify({
    result: {
      process_info: {
        shell_pid: 100,
        foreground_processes: fg.map((x) => (typeof x === "string" ? { name: x } : x)),
      },
    },
  });

const MERGED_GREEN: PrMrCheck = { state: "merged", draft: false, ci: "green" };

describe("cleanup", () => {
  test("percentile", () => {
    expect(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 90)).toBe(9);
    expect(percentile([], 50)).toBe(0);
  });

  test("classify", () => {
    expect(classify(base).kind).toBe("finished");
    expect(classify({ ...base, name: "rig-github-firstmate" }).kind).toBe("protected");
    expect(classify({ ...base, name: "rig-github-vertex-p2b" }).kind).toBe("protected");
    expect(classify({ ...base, name: "rig-github-ibkr-auth-check" }).kind).toBe("protected");
    expect(classify({ ...base, idleMs: H }).kind).toBe("active");
    expect(classify({ ...base, lastText: "Should I push it?" }).kind).toBe("unsure");
    expect(classify({ ...base, lastFromOwner: true }).kind).toBe("unsure");
    expect(classify({ ...base, busy: true }).kind).toBe("unsure");
    expect(classify({ ...base, agentStatus: "working" }).kind).toBe("unsure");
    expect(classify({ ...base, agentStatus: null }).kind).toBe("unsure");
    expect(classify({ ...base, ended: false }).kind).toBe("unsure");
  });

  test("asksOwner", () => {
    expect(asksOwner("All done.")).toBe(false);
    expect(asksOwner("Which one do you want?")).toBe(true);
    expect(asksOwner("Still waiting: P2b start")).toBe(true);
  });

  test("unsure triggers: caveats, empty text, open tracker items", () => {
    expect(classify({ ...base, lastText: "I could not confirm 50144's status because the account read was failing." }).kind).toBe("unsure");
    expect(classify({ ...base, lastText: "They will need a rebase onto that sync before they can be pushed." }).kind).toBe("unsure");
    expect(classify({ ...base, lastText: "   " }).kind).toBe("unsure");
    expect(classify({ ...base, openTrackerItem: true }).kind).toBe("unsure");
    expect(hasCaveat("All tests pass. Report posted.")).toBe(false);
    const items = [{ s: "waiting", n: "Cleanup on hold (#rig-github-example-org-os)" }, { s: "done", n: "#rig-github-debates" }];
    expect(trackerOpen(items, "rig-github-example-org-os", "1")).toBe(true);
    expect(trackerOpen(items, "rig-github-debates", "2")).toBe(false);
  });

  test("paneBusy: standard omp and fm-isolate wrapper trees", () => {
    const ps = [
      "100 1 bash /usr/bin/bash",
      "200 100 omp omp",
      "300 200 python3 /usr/bin/python3 ~/.local/share/omp-integrations/jev-browser/bridge.py mcp",
      "301 200 node-MainThread node /x/context-mode/server.bundle.mjs",
    ].join("\n");
    expect(paneBusy(info(["bash", "omp"]), ps)).toBe(false);
    expect(paneBusy(info(["bash", "omp"]), `${ps}\n400 200 bash bash -c yt-dlp foo`)).toBe(true);
    expect(paneBusy(info(["bash", "longjob"]), ps)).toBe(true);
    expect(paneBusy(info(["bash"]), "100 1 bash bash\n500 100 sleep sleep 100")).toBe(true);
    expect(paneBusy("not json", ps)).toBe(true);

    // Real fm-isolate tree: bash -> python3 fm_isolate.py -> bwrap -> bwrap -> {omp, omp __omp_worker_daemon}
    const isoFg = info([
      { name: "bash", argv: ["/usr/bin/bash"] },
      { name: "python3", argv: ["/usr/bin/python3", "-sE", "/home/u/.local/share/harness-tick/current/bot/scripts/fm_isolate.py", "exec", "--profile"] },
      { name: "bwrap", argv: ["bwrap", "--unshare-pid", "--unshare-net"] },
      { name: "bwrap", argv: ["bwrap", "--unshare-pid", "--unshare-net"] },
      { name: "omp", argv: ["/home/u/.local/share/omp-integrations/shift-selection-19.6.0/packages/coding-agent/dist/omp", "--resume", "s.jsonl"] },
    ]);
    const isoPs = [
      "100 1 bash /usr/bin/bash",
      "200 100 python3 /usr/bin/python3 -sE /home/u/.local/share/harness-tick/current/bot/scripts/fm_isolate.py exec --profile autogrind",
      "201 200 bwrap bwrap --unshare-pid --unshare-net -- /home/u/dist/omp --resume s.jsonl",
      "202 201 bwrap bwrap --unshare-pid --unshare-net -- /home/u/dist/omp --resume s.jsonl",
      "203 202 omp /home/u/dist/omp --resume s.jsonl",
      "204 202 omp daemon /home/u/dist/omp __omp_worker_daemon",
      "205 203 node node /x/context-mode/server.bundle.mjs",
    ].join("\n");
    expect(paneBusy(isoFg, isoPs)).toBe(false);

    // Active workload inside bwrap (under omp or directly under bwrap) -> busy
    expect(paneBusy(isoFg, `${isoPs}\n206 203 bun bun test`)).toBe(true);
    expect(paneBusy(isoFg, `${isoPs}\n207 202 bash /usr/bin/bash -c cargo build`)).toBe(true);

    // fm-isolate without any omp inside yet -> busy
    const noOmpPs = [
      "100 1 bash /usr/bin/bash",
      "200 100 python3 /usr/bin/python3 -sE /x/fm_isolate.py exec",
      "201 200 bwrap bwrap --unshare-pid",
    ].join("\n");
    expect(paneBusy(isoFg, noOmpPs)).toBe(true);

    // Spoofed python3 -c / -m, attached -c, combined -sW, or direct non-exec subcommand -> busy
    expect(isFmIsolateCommand(["/usr/bin/python3", "-sE", "/x/fm_isolate.py", "exec"])).toBe(true);
    expect(isFmIsolateCommand(["python3", "-c", "import os # fm_isolate.py"])).toBe(false);
    expect(isFmIsolateCommand(["python3", "-cprint(1)#/fm_isolate.py"])).toBe(false);
    expect(isFmIsolateCommand(["python3", "-sW", "/opt/fm_isolate.py", "-c", "import time"])).toBe(false);
    expect(isFmIsolateCommand(["python3", "-m", "pytest", "fm_isolate.py"])).toBe(false);
    expect(isFmIsolateCommand(["python3", "train.py", "fm_isolate.py"])).toBe(false);
    expect(isFmIsolateCommand(["fm-isolate", "exec", "--profile", "autogrind"])).toBe(true);
    expect(isFmIsolateCommand(["fm-isolate", "shell"])).toBe(false);
    const spoofFg = info([
      { name: "bash", argv: ["/usr/bin/bash"] },
      { name: "python3", argv: ["python3", "-c", "import time; # fm_isolate.py"] },
    ]);
    expect(paneBusy(spoofFg, isoPs)).toBe(true);
  });

  test("sessionEnded", () => {
    const a = (stop: string) => JSON.stringify({ type: "message", message: { role: "assistant", stopReason: stop } });
    expect(sessionEnded(a("stop"))).toBe(true);
    expect(sessionEnded(a("toolUse"))).toBe(false);
    expect(sessionEnded(`${a("stop")}\n${JSON.stringify({ type: "message", message: { role: "user" } })}`)).toBe(false);
    expect(sessionEnded("")).toBe(null);
  });

  test("dueForAsk once per week", () => {
    expect(dueForAsk(undefined, 0)).toBe(true);
    expect(dueForAsk(0, 6 * 24 * H)).toBe(false);
    expect(dueForAsk(0, 7 * 24 * H)).toBe(true);
  });

  test("extractCardIds and matchTrackerItems for healed channels", () => {
    const ids = extractCardIds([
      "- Card: `no-real-fetch-in-jsdom-tests` · Repo: `vertex`",
      "Dashboard: https://omarchy-rig.example-tailnet.ts.net/reports/firstmate/?tab=all&item=durable-postgres",
      "**Card:** `bold-card-id`",
      "⚓ item:k-keyboard-map-animated",
      "Run: fm receipt audio-to-decision-e2e-suite done \"merged\"",
      "Card: none · Card: `TBD` · fm receipt --help",
    ]);
    expect(ids).toEqual([
      "no-real-fetch-in-jsdom-tests",
      "durable-postgres",
      "bold-card-id",
      "k-keyboard-map-animated",
      "audio-to-decision-e2e-suite",
    ]);

    // Retried/healed channel: card.job moved to a newer pane, card.id does not match channel slug
    const items = [
      { id: "jsdom-fetch-card", s: "done", job: "wB:p999", answers: [{ link: "https://github.com/org/repo/pull/77" }] },
      { id: "c-done", s: "done", job: "wB:p10", n: "https://github.com/org/repo/pull/42" },
      { id: "c-destroyed", s: "destroyed", q: "https://discord.com/channels/1/999/1" },
      { id: "c-open", s: "running", job: "wB:p20" },
    ];
    const healed = matchTrackerItems(items, {
      slug: "🤖-no-real-fetch-in-jsdom-tests",
      channelId: "5555",
      paneId: "wB:p100",
      texts: ["Task started for Card: `jsdom-fetch-card`"],
    });
    expect(healed.matched).toHaveLength(1);
    expect(healed.matched[0]?.id).toBe("jsdom-fetch-card");
    expect(healed.allDone).toBe(true);
    expect(extractCardTexts(healed.matched[0]!)).toContain('[{"link":"https://github.com/org/repo/pull/77"}]');

    expect(matchTrackerItems(items, { slug: "rig-github-x", channelId: "111", paneId: "wB:p10" }).allDone).toBe(true);
    expect(matchTrackerItems(items, { slug: "rig-github-y", channelId: "999" }).allDone).toBe(true);
    expect(matchTrackerItems(items, { slug: "rig-github-z", channelId: "222", paneId: "wB:p20" }).anyOpen).toBe(true);

    // Numeric pane prefix and slug prefix must not collide
    expect(matchTrackerItems([{ id: "fix-a", s: "done", job: "wB:p10" }], { slug: "rig-github-other", channelId: "9999", paneId: "wB:p1" }).matched).toHaveLength(0);
    expect(matchTrackerItems([{ id: "rig-github-fix-a", s: "done" }], { slug: "rig-github-fix", channelId: "9999" }).matched).toHaveLength(0);
  });

  test("parseGitRemote, extractPrMrRefs, inferPrMrFromSlug, and findPrMrByBranch", async () => {
    expect(parseGitRemote("git@github.com:org/repo.git")).toEqual({ kind: "gh", repo: "org/repo", webBase: "https://github.com" });
    expect(parseGitRemote("https://x-access-token:tok@github.com/org/repo.git")).toEqual({ kind: "gh", repo: "org/repo", webBase: "https://github.com" });
    expect(parseGitRemote("https://user@github.com/org/repo.git")).toEqual({ kind: "gh", repo: "org/repo", webBase: "https://github.com" });
    expect(parseGitRemote("https://github.com/-evil/repo.git")).toBeNull();
    expect(parseGitRemote("gitlab-rig:owner/omp-discord-bot.git")).toEqual({ kind: "gl", repo: "owner/omp-discord-bot", webBase: "http://127.0.0.1:8080" });
    expect(parseGitRemote("ssh://git@gitlab-rig:2222/team/sub/repo.git")).toEqual({ kind: "gl", repo: "team/sub/repo", webBase: "http://127.0.0.1:8080" });
    expect(parseGitRemote("https://bitbucket.org/org/repo.git")).toBeNull();

    // Cross-host GitLab refs must not collide on dedup key
    const crossHostGl = extractPrMrRefs([
      "http://127.0.0.1:8080/org/repo/-/merge_requests/5",
      "https://gitlab.com/org/repo/-/merge_requests/5",
    ]);
    expect(crossHostGl).toHaveLength(2);

    const refs = extractPrMrRefs([
      "Opened https://github.com/org/repo/pull/42 and duplicate https://github.com/org/repo/pull/42",
      "GitLab MR: http://127.0.0.1:8080/root/omp-discord-bot/-/merge_requests/17",
    ]);
    expect(refs).toHaveLength(2);
    expect(refs[0]).toMatchObject({ kind: "gh", repo: "org/repo", number: 42 });
    expect(refs[1]).toMatchObject({ kind: "gl", repo: "root/omp-discord-bot", number: 17 });

    expect(inferPrMrFromSlug("🤖-finish-pr-420", "git@github.com:owner/vertex-research-public.git")).toMatchObject({
      kind: "gh",
      repo: "owner/vertex-research-public",
      number: 420,
    });
    expect(inferPrMrFromSlug("🤖-mr-292-check", "gitlab-rig:owner/omp-discord-bot.git")).toMatchObject({
      kind: "gl",
      repo: "owner/omp-discord-bot",
      number: 292,
    });
    expect(inferPrMrFromSlug("🤖-openbb-iv-caveat", "git@github.com:org/repo.git")).toBeNull();

    // Branch lookup skips main/HEAD
    expect(await findPrMrByBranch({ remoteUrl: "git@github.com:org/repo.git", branch: "main" })).toEqual({ refs: [], lookupFailed: false });
    expect(await findPrMrByBranch({ remoteUrl: "git@github.com:org/repo.git", branch: "HEAD" })).toEqual({ refs: [], lookupFailed: false });

    // GitHub branch lookup succeeds
    const ghBranch = await findPrMrByBranch(
      { remoteUrl: "git@github.com:org/repo.git", branch: "ws/fix-ci" },
      { exec: async () => ({ ok: true, stdout: JSON.stringify([{ number: 88, url: "https://github.com/org/repo/pull/88" }]) }) },
    );
    expect(ghBranch).toEqual({
      refs: [{ kind: "gh", repo: "org/repo", number: 88, url: "https://github.com/org/repo/pull/88" }],
      lookupFailed: false,
    });

    // GitHub branch lookup failure sets lookupFailed = true
    const ghFail = await findPrMrByBranch(
      { remoteUrl: "git@github.com:org/repo.git", branch: "ws/fix-ci" },
      { exec: async () => ({ ok: false, stdout: "" }) },
    );
    expect(ghFail).toEqual({ refs: [], lookupFailed: true });

    // GitLab branch lookup maps `iid` (not global `id`)
    const glBranch = await findPrMrByBranch(
      { remoteUrl: "gitlab-rig:owner/omp-discord-bot.git", branch: "ws/cleanup-pr-ci-check" },
      {
        readToken: () => "tok",
        fetchFn: async () => new Response(JSON.stringify([{ id: 9999, iid: 301, web_url: "http://127.0.0.1:8080/owner/omp-discord-bot/-/merge_requests/301" }]), { status: 200 }),
      },
    );
    expect(glBranch).toEqual({
      refs: [{ kind: "gl", repo: "owner/omp-discord-bot", number: 301, url: "http://127.0.0.1:8080/owner/omp-discord-bot/-/merge_requests/301" }],
      lookupFailed: false,
    });
  });

  test("evaluateGitHubStatusCheckRollup, mapGitLabPipelineStatus, verifyPrMrState, and isPrMrVerifiedMerged", async () => {
    expect(evaluateGitHubStatusCheckRollup([])).toEqual({ ci: "missing", cancelledOnly: false });

    // Superseded cancelled run replaced by newer passing run with same name -> green
    expect(
      evaluateGitHubStatusCheckRollup([
        { __typename: "CheckRun", name: "Changes", status: "COMPLETED", conclusion: "CANCELLED", startedAt: "2026-12-17T14:48:07Z", completedAt: "2026-12-17T14:48:13Z" },
        { __typename: "CheckRun", name: "Changes", status: "COMPLETED", conclusion: "SUCCESS", startedAt: "2026-12-17T14:48:20Z", completedAt: "2026-12-17T14:48:41Z" },
        { __typename: "CheckRun", name: "Lint", status: "COMPLETED", conclusion: "SKIPPED", startedAt: "2026-12-17T14:48:20Z", completedAt: "2026-12-17T14:48:30Z" },
        { __typename: "StatusContext", context: "vercel", state: "SUCCESS", createdAt: "2026-12-17T14:49:00Z" },
      ]),
    ).toEqual({ ci: "green", cancelledOnly: false });

    // Two workflows sharing the same job name must NOT overwrite each other
    expect(
      evaluateGitHubStatusCheckRollup([
        { __typename: "CheckRun", workflowName: "CI", name: "test", status: "COMPLETED", conclusion: "FAILURE", completedAt: "2026-12-17T14:48:00Z" },
        { __typename: "CheckRun", workflowName: "Docs", name: "test", status: "COMPLETED", conclusion: "SUCCESS", completedAt: "2026-12-17T14:49:00Z" },
      ]),
    ).toEqual({ ci: "failed", cancelledOnly: false });

    // Failing Commit Status fails even when CheckRuns are green
    expect(
      evaluateGitHubStatusCheckRollup([
        { __typename: "CheckRun", name: "CI", status: "COMPLETED", conclusion: "SUCCESS" },
        { __typename: "StatusContext", context: "vercel", state: "FAILURE" },
      ]),
    ).toEqual({ ci: "failed", cancelledOnly: false });

    // Cancelled-only draft check reports cancelledOnly: true
    expect(
      evaluateGitHubStatusCheckRollup([
        { __typename: "CheckRun", name: "ci-gate (draft)", status: "COMPLETED", conclusion: "CANCELLED" },
        { __typename: "CheckRun", name: "ci-gate", status: "COMPLETED", conclusion: "SUCCESS" },
      ]),
    ).toEqual({ ci: "failed", cancelledOnly: true });

    // In-progress check -> pending
    expect(
      evaluateGitHubStatusCheckRollup([
        { __typename: "CheckRun", name: "CI", status: "IN_PROGRESS", conclusion: null },
      ]),
    ).toEqual({ ci: "pending", cancelledOnly: false });

    // Unnamed check -> fail closed unknown
    expect(evaluateGitHubStatusCheckRollup([{ __typename: "CheckRun", name: " ", status: "COMPLETED", conclusion: "SUCCESS" }])).toEqual({
      ci: "unknown",
      cancelledOnly: false,
    });

    // GitLab pipeline mapping
    expect(mapGitLabPipelineStatus("success")).toBe("green");
    expect(mapGitLabPipelineStatus("running")).toBe("pending");
    expect(mapGitLabPipelineStatus("failed")).toBe("failed");
    expect(mapGitLabPipelineStatus(null)).toBe("missing");
    expect(mapGitLabPipelineStatus("weird-state")).toBe("unknown");

    // verifyPrMrState GitHub: cancelled draft check on headRefOid + green mergeCommit -> verified green
    const sha = "a".repeat(40);
    const mergeSha = "b".repeat(40);
    const prRef = { kind: "gh" as const, repo: "org/repo", number: 500, url: "https://github.com/org/repo/pull/500" };
    const cancelledDraftFallback = await verifyPrMrState(prRef, {
      exec: async (cmd) => {
        if (cmd[1] === "pr") {
          return {
            ok: true,
            stdout: JSON.stringify({
              isDraft: false,
              state: "MERGED",
              mergedAt: "2026-12-17T10:00:00Z",
              headRefOid: sha,
              mergeCommit: { oid: mergeSha },
              statusCheckRollup: [
                { __typename: "CheckRun", name: "ci-gate (draft)", status: "COMPLETED", conclusion: "CANCELLED" },
                { __typename: "CheckRun", name: "ci-gate", status: "COMPLETED", conclusion: "SUCCESS" },
              ],
            }),
          };
        }
        if (cmd[2]?.includes("/check-runs")) {
          return {
            ok: true,
            stdout: JSON.stringify({ total_count: 1, check_runs: [{ id: 10, name: "CI", status: "completed", conclusion: "success" }] }),
          };
        }
        return { ok: true, stdout: JSON.stringify({ statuses: [] }) };
      },
    });
    expect(isPrMrVerifiedMerged(cancelledDraftFallback)).toBe(true);

    // verifyPrMrState GitHub: real FAILURE on headRefOid is NEVER masked by green mergeCommit
    const realFailure = await verifyPrMrState(prRef, {
      exec: async (cmd) => {
        if (cmd[1] === "pr") {
          return {
            ok: true,
            stdout: JSON.stringify({
              isDraft: false,
              state: "MERGED",
              mergedAt: "2026-12-17T10:00:00Z",
              headRefOid: sha,
              mergeCommit: { oid: mergeSha },
              statusCheckRollup: [{ __typename: "CheckRun", name: "Tests", status: "COMPLETED", conclusion: "FAILURE" }],
            }),
          };
        }
        return { ok: true, stdout: JSON.stringify({ total_count: 1, check_runs: [{ id: 10, name: "CI", status: "completed", conclusion: "success" }] }) };
      },
    });
    expect(isPrMrVerifiedMerged(realFailure)).toBe(false);
    expect(realFailure.ci).toBe("failed");

    // verifyPrMrState GitHub: draft PR, closed-unmerged PR, and API failure
    const draftRes = await verifyPrMrState(prRef, {
      exec: async () => ({ ok: true, stdout: JSON.stringify({ isDraft: true, state: "OPEN", mergedAt: null, statusCheckRollup: [] }) }),
    });
    expect(draftRes.draft).toBe(true);
    expect(isPrMrVerifiedMerged(draftRes)).toBe(false);

    const closedUnmerged = await verifyPrMrState(prRef, {
      exec: async () => ({ ok: true, stdout: JSON.stringify({ isDraft: false, state: "CLOSED", mergedAt: null, statusCheckRollup: [] }) }),
    });
    expect(closedUnmerged.state).toBe("closed");
    expect(isPrMrVerifiedMerged(closedUnmerged)).toBe(false);

    const apiFail = await verifyPrMrState(prRef, { exec: async () => ({ ok: false, stdout: "" }) });
    expect(apiFail.state).toBe("unknown");
    expect(isPrMrVerifiedMerged(apiFail)).toBe(false);

    // Null JSON payload from gh pr view fails closed without throwing
    const nullPayload = await verifyPrMrState(prRef, { exec: async () => ({ ok: true, stdout: "null" }) });
    expect(nullPayload.state).toBe("unknown");
    expect(isPrMrVerifiedMerged(nullPayload)).toBe(false);

    // Truncated /commits/{sha}/status fails closed
    const truncStatus = await verifyPrMrState(prRef, {
      exec: async (cmd) => {
        if (cmd[1] === "pr") {
          return {
            ok: true,
            stdout: JSON.stringify({ isDraft: false, state: "MERGED", mergedAt: "2026-12-17T10:00:00Z", mergeCommit: { oid: mergeSha }, statusCheckRollup: [] }),
          };
        }
        if (cmd[2]?.includes("/check-runs")) {
          return { ok: true, stdout: JSON.stringify({ total_count: 1, check_runs: [{ id: 1, name: "CI", status: "completed", conclusion: "success" }] }) };
        }
        return { ok: true, stdout: JSON.stringify({ total_count: 2, statuses: [{ context: "a", state: "success" }] }) };
      },
    });
    expect(isPrMrVerifiedMerged(truncStatus)).toBe(false);
    expect(truncStatus.ci).toBe("unknown");

    // verifyPrMrState GitLab: merged + head_pipeline success vs failed/missing, redirect error, empty ref.url fail-closed
    const mrRef = { kind: "gl" as const, repo: "owner/omp-discord-bot", number: 292, url: "http://127.0.0.1:8080/owner/omp-discord-bot/-/merge_requests/292" };
    let seenRedirect: string | undefined;
    const glGreen = await verifyPrMrState(mrRef, {
      readToken: () => "tok",
      fetchFn: async (_u, init) => {
        seenRedirect = init?.redirect;
        return new Response(JSON.stringify({ state: "merged", draft: false, head_pipeline: { status: "success" } }), { status: 200 });
      },
    });
    expect(isPrMrVerifiedMerged(glGreen)).toBe(true);
    expect(seenRedirect).toBe("error");

    const glEmptyUrl = await verifyPrMrState({ ...mrRef, url: "" }, {
      readToken: () => "tok",
      fetchFn: async () => { throw new Error("must not fetch empty url"); },
    });
    expect(isPrMrVerifiedMerged(glEmptyUrl)).toBe(false);
    expect(glEmptyUrl.state).toBe("unknown");

    const glFailed = await verifyPrMrState(mrRef, {
      readToken: () => "tok",
      fetchFn: async () => new Response(JSON.stringify({ state: "merged", draft: false, head_pipeline: { status: "failed" } }), { status: 200 }),
    });
    expect(isPrMrVerifiedMerged(glFailed)).toBe(false);
    expect(describePrMrHold(mrRef, glFailed)).toContain("CI checks failed");
  });

  test("crossCheckUnsure: requires submitted + CI-green + merged on PR/MRs (even for done cards and finished verdicts)", async () => {
    const unsure = { kind: "unsure" as const, reason: "no readable final message" };

    // Done card with no PR/MR -> finished
    const doneCard = await crossCheckUnsure({
      verdict: unsure,
      name: "rig-github-fix-a",
      channelId: "1001",
      paneId: "wB:p1",
      agentStatus: "idle",
      hasOpenAsk: false,
      trackerItems: [{ id: "fix-a", s: "done", job: "wB:p1" }],
      texts: [],
    });
    expect(doneCard.kind).toBe("finished");
    expect(doneCard.reason).toContain("cross-check:");

    // Merged + CI green PR -> finished
    const mergedPr = await crossCheckUnsure({
      verdict: unsure,
      name: "rig-github-fix-b",
      channelId: "1002",
      agentStatus: "idle",
      hasOpenAsk: false,
      trackerItems: [],
      texts: ["Merged https://github.com/org/repo/pull/99"],
      verifyPrMr: async () => MERGED_GREEN,
    });
    expect(mergedPr.kind).toBe("finished");
    expect(mergedPr.reason).toStartWith("cross-check:");

    // Done card whose linked PR is still open -> stays unsure (never auto-closed!)
    const doneCardOpenPr = await crossCheckUnsure({
      verdict: unsure,
      name: "rig-github-fix-done-open",
      channelId: "1002b",
      paneId: "wB:p2",
      agentStatus: "idle",
      hasOpenAsk: false,
      trackerItems: [{ id: "fix-done-open", s: "done", job: "wB:p2", l: "https://github.com/org/repo/pull/199" }],
      texts: [],
      verifyPrMr: async () => ({ state: "open", draft: false, ci: "green" }),
    });
    expect(doneCardOpenPr.kind).toBe("unsure");
    expect(doneCardOpenPr.reason).toContain("still open");

    // Finished verdict downgraded to unsure if branch PR is closed-unmerged or failing CI
    const finishedClosedUnmerged = await crossCheckUnsure({
      verdict: { kind: "finished", reason: "final report, no open question, agent idle, nothing running" },
      name: "rig-github-fix-fin",
      channelId: "1002c",
      agentStatus: "idle",
      hasOpenAsk: false,
      trackerItems: [],
      texts: [],
      branchPrMrRefs: [{ kind: "gh", repo: "org/repo", number: 201, url: "https://github.com/org/repo/pull/201" }],
      verifyPrMr: async () => ({ state: "closed", draft: false, ci: "green" }),
    });
    expect(finishedClosedUnmerged.kind).toBe("unsure");
    expect(finishedClosedUnmerged.reason).toContain("closed without merging");

    // Closed-unmerged PR -> stays unsure
    const closedUnmerged = await crossCheckUnsure({
      verdict: unsure,
      name: "rig-github-fix-closed",
      channelId: "1003a",
      agentStatus: "idle",
      hasOpenAsk: false,
      trackerItems: [],
      texts: ["Closed https://github.com/org/repo/pull/100"],
      verifyPrMr: async () => ({ state: "closed", draft: false, ci: "green" }),
    });
    expect(closedUnmerged.kind).toBe("unsure");

    // Draft PR -> stays unsure
    const draftPr = await crossCheckUnsure({
      verdict: unsure,
      name: "rig-github-fix-draft",
      channelId: "1003b",
      agentStatus: "idle",
      hasOpenAsk: false,
      trackerItems: [],
      texts: ["Draft https://github.com/org/repo/pull/100"],
      verifyPrMr: async () => ({ state: "open", draft: true, ci: "green" }),
    });
    expect(draftPr.kind).toBe("unsure");

    // Merged PR with failing or pending CI -> stays unsure
    const failingCi = await crossCheckUnsure({
      verdict: unsure,
      name: "rig-github-fix-failci",
      channelId: "1003c",
      agentStatus: "idle",
      hasOpenAsk: false,
      trackerItems: [],
      texts: ["Merged https://github.com/org/repo/pull/100"],
      verifyPrMr: async () => ({ state: "merged", draft: false, ci: "failed" }),
    });
    expect(failingCi.kind).toBe("unsure");

    const pendingCi = await crossCheckUnsure({
      verdict: unsure,
      name: "rig-github-fix-pendci",
      channelId: "1003d",
      agentStatus: "idle",
      hasOpenAsk: false,
      trackerItems: [],
      texts: ["Merged https://github.com/org/repo/pull/100"],
      verifyPrMr: async () => ({ state: "merged", draft: false, ci: "pending" }),
    });
    expect(pendingCi.kind).toBe("unsure");

    // Branch lookup failure fails closed even when card is done
    const branchFail = await crossCheckUnsure({
      verdict: unsure,
      name: "rig-github-fix-bfail",
      channelId: "1003e",
      paneId: "wB:p3",
      agentStatus: "idle",
      hasOpenAsk: false,
      trackerItems: [{ id: "fix-bfail", s: "done", job: "wB:p3" }],
      texts: [],
      branchLookupFailed: true,
    });
    expect(branchFail.kind).toBe("unsure");

    // Busy pane safety hold prevents promotion even when PR is merged + green
    const busyHold = await crossCheckUnsure({
      verdict: unsure,
      name: "rig-github-fix-busy",
      channelId: "1003f",
      agentStatus: "idle",
      busy: true,
      hasOpenAsk: false,
      trackerItems: [],
      texts: ["Merged https://github.com/org/repo/pull/99"],
      verifyPrMr: async () => MERGED_GREEN,
    });
    expect(busyHold.kind).toBe("unsure");

    // Open card, open ask, protected channel, working agent safety holds preserved
    const activeCard = await crossCheckUnsure({
      verdict: unsure,
      name: "rig-github-fix-d",
      channelId: "1004",
      paneId: "wB:p4",
      agentStatus: "idle",
      hasOpenAsk: false,
      trackerItems: [
        { id: "fix-d-1", s: "done", job: "wB:p4" },
        { id: "fix-d-2", s: "running", job: "wB:p4" },
      ],
      texts: ["Merged https://github.com/org/repo/pull/101"],
      verifyPrMr: async () => MERGED_GREEN,
    });
    expect(activeCard.kind).toBe("unsure");

    const openAsk = await crossCheckUnsure({
      verdict: unsure,
      name: "rig-github-fix-e",
      channelId: "1005",
      paneId: "wB:p5",
      agentStatus: "idle",
      hasOpenAsk: true,
      trackerItems: [{ id: "fix-e", s: "done", job: "wB:p5" }],
      texts: [],
    });
    expect(openAsk.kind).toBe("unsure");
    expect(openAsk.reason).toContain("ask");

    const protectedChan = await crossCheckUnsure({
      verdict: unsure,
      name: "rig-github-firstmate",
      channelId: "1006",
      agentStatus: "idle",
      hasOpenAsk: false,
      trackerItems: [{ id: "fm", s: "done", q: "https://discord.com/channels/1/1006/1" }],
      texts: [],
    });
    expect(protectedChan.kind).toBe("protected");

    const workingHold = await crossCheckUnsure({
      verdict: { kind: "unsure", reason: "agent is working" },
      name: "rig-github-fix-w",
      channelId: "1007",
      paneId: "wB:p7",
      agentStatus: "working",
      hasOpenAsk: false,
      trackerItems: [{ id: "fix-w", s: "done", job: "wB:p7" }],
      texts: ["Merged https://github.com/org/repo/pull/107"],
      verifyPrMr: async () => MERGED_GREEN,
    });
    expect(workingHold.kind).toBe("unsure");

    // Fail closed on unknown or mixed PR states
    const unknownPr = await crossCheckUnsure({
      verdict: unsure,
      name: "rig-github-fix-u",
      channelId: "1008",
      agentStatus: "idle",
      hasOpenAsk: false,
      trackerItems: [],
      texts: ["https://github.com/org/repo/pull/108"],
      verifyPrMr: async () => ({ state: "unknown", draft: false, ci: "unknown" }),
    });
    expect(unknownPr.kind).toBe("unsure");

    const mixedPr = await crossCheckUnsure({
      verdict: unsure,
      name: "rig-github-fix-m",
      channelId: "1009",
      agentStatus: "idle",
      hasOpenAsk: false,
      trackerItems: [],
      texts: ["https://github.com/org/repo/pull/109 and https://github.com/org/repo/pull/110"],
      verifyPrMr: async (ref) => (ref.number === 109 ? MERGED_GREEN : { state: "open", draft: false, ci: "green" }),
    });
    expect(mixedPr.kind).toBe("unsure");
  });

  afterEach(() => setMentionCheck(null));

  test("buildIdleArchiveAskBlock scopes daily batches, sets deletion gate, caps at 23, includes clickable <#channelId> links, and avoids answered drops while deduping identical open batches", () => {
    const now = Date.UTC(2026, 11, 14, 15, 5, 0);
    const idA = "1450000001547698176";
    const idB = "1450000001551892480";
    const idC = "1450000001556086784";
    const idD = "1450000001560281088";
    const many = Array.from({ length: 30 }, (_, i) => ({
      channelId: String(1450000001564475392n + BigInt(i)),
      name: `rig-github-ch-${i}`,
      detail: `Long card title for channel ${i} explaining why cleanup is unsure · rig, 72h: no final report yet`,
    }));
    const capped = buildIdleArchiveAskBlock(many, now);
    const q = capped.questions[0];
    expect(q.id.length).toBeLessThanOrEqual(40);
    expect(q.id).toMatch(/^idle-archive-20261214-[0-9a-f]{6}$/);
    expect(q.gate).toBe("deletion");
    expect(q.multi).toBe(true);
    expect(q.options).toHaveLength(MAX_IDLE_ARCHIVE_CHANNELS + 1);
    expect(q.options.at(-1)).toBe("None, keep all");
    expect(saysNew(q.question)).toBe(true);
    for (let i = 0; i < MAX_IDLE_ARCHIVE_CHANNELS; i++) {
      expect(q.options[i]).toContain(`<#${many[i]!.channelId}>`);
    }

    const b1 = buildIdleArchiveAskBlock(
      [
        { channelId: idB, name: "ch-b" },
        { channelId: ` ${idA} `, name: "ch-a" },
      ],
      now,
    ).questions[0];
    const b2 = buildIdleArchiveAskBlock(
      [
        { channelId: idA, name: "ch-a" },
        { channelId: idB, name: "ch-b" },
      ],
      now,
    ).questions[0];
    expect(b1.id).toBe(b2.id);
    expect(b1.question).toBe(b2.question);
    expect(b1.options).toEqual([`<#${idB}>`, `<#${idA}>`, "None, keep all"]);

    const b3 = buildIdleArchiveAskBlock(
      [
        { channelId: idC, name: "ch-c" },
        { channelId: idD, name: "ch-d" },
      ],
      now,
    ).questions[0];
    expect(b3.id).not.toBe(b1.id);
    expect(b3.question).not.toBe(b1.question);

    const store = new AskStore();
    const prev = store.create(
      "1450000000029360128",
      [{ id: "idle-archive", question: "Which of these idle channels may I archive (and close their Herdr tabs when idle)?", options: ["old-ch", "None, keep all"], multi: true }],
      now - 86_400_000,
    );
    store.recordMessage(prev.setId, 0, "m-prev");
    store.answer(AskStore.customId(prev.setId, 0), ["1"], now - 86_000_000);
    expect(findAnswered(b1, store.answeredQuestions(7 * 86_400_000, now), now)).toBeNull();
    expect(dropRepeatedQuestions([b1], store.openSets(undefined, now), store.answeredSets()).keep).toHaveLength(1);

    const open = store.create("1450000000029360128", [b1], now);
    store.recordMessage(open.setId, 0, "m-open");
    const dup = dropRepeatedQuestions([b2], store.openSets(undefined, now), store.answeredSets());
    expect(dup.keep).toHaveLength(0);
    expect(dup.repeated).toHaveLength(1);
    expect(dup.repeated[0]?.messageId).toBe("m-open");

    const distinct = dropRepeatedQuestions([b3], store.openSets(undefined, now), store.answeredSets());
    expect(distinct.keep).toHaveLength(1);
    expect(distinct.repeated).toHaveLength(0);
  });

  test("buildIdleArchiveAskBlock renders clickable <#channelId> links end-to-end with clean button labels, single-message budget, and working answer matching", () => {
    const now = Date.UTC(2026, 11, 21, 15, 0, 0);
    const id1 = "1450000001568669696";
    const id2 = "1450000001572864000";
    const block = buildIdleArchiveAskBlock(
      [
        { channelId: id1, name: "🤖-3", detail: "rig, 52h: agent idle" },
        // Same display name with a distinct snowflake must both survive extractAsk.
        { channelId: id2, name: "🤖-3", detail: "Auth fix · rig, 64h: unsure" },
      ],
      now,
    );
    const payload = `🧹 Idle channel cleanup: 2 channel(s)\n\n\`\`\`ask\n${JSON.stringify(block)}\n\`\`\``;
    expect(validateOutboundLinks(payload)).toEqual({ ok: true, broken: [] });

    const extracted = extractAsk(payload);
    expect(extracted.error).toBeUndefined();
    expect(extracted.questions).toHaveLength(1);
    const q = extracted.questions![0]!;
    expect(q.recommended).toBeUndefined();
    expect(q.options).toHaveLength(4); // 2 channels + None, keep all + auto-appended Other

    const rendered = formatAskQuestion(q, 0, 1);
    const outbound = prepareOutbound(rendered);
    expect(outbound.messages).toHaveLength(1);
    const body = outbound.messages[0]!.content;
    expect(body).toContain(`1️⃣ <#${id1}> — rig, 52h: agent idle`);
    expect(body).toContain(`2️⃣ <#${id2}> — Auth fix · rig, 64h: unsure`);
    expect(body).toContain("3️⃣ None, keep all");
    expect(body).toContain("4️⃣ ✏️ Other (type or dictate a reply)");

    // Button labels stay purely numeric / emoji (zero raw <#channelId>).
    const rows = askRows("set1", 0, q);
    const buttonLabel = (b: { toJSON(): object }): string => {
      const json = b.toJSON();
      return "label" in json && typeof json.label === "string" ? json.label : "";
    };
    const labels = rows.flatMap((r) => r.components.map(buttonLabel));
    expect(labels).toEqual(["1", "2", "3", "4 ✏️", "✅ Done", "Cancel question"]);
    for (const label of labels) {
      expect(label).not.toContain("<#");
      expect(label).not.toContain(id1);
      expect(label).not.toContain(id2);
    }

    // Answer selection, answersText, recoverLine, and numeric plainPick all keep working.
    const store = new AskStore();
    const set = store.create("1450000000029360128", [q], now);
    const answered = store.answer(AskStore.customId(set.setId, 0), ["0"], now + 1000);
    expect(typeof answered).toBe("object");
    if (typeof answered === "object") {
      expect(answersText(answered)).toContain(`<#${id1}>`);
    }
    expect(recoverLine(body, 0)).toContain(`1. <#${id1}> — rig, 52h: agent idle`);
    expect(plainPick("1", q.options)).toBe(0);
    expect(plainPick("3", q.options)).toBe(2);

    // Max 23-channel batch with long details still fits inside ONE Discord message (<= 2000 chars).
    const maxBatch = Array.from({ length: MAX_IDLE_ARCHIVE_CHANNELS }, (_, i) => ({
      channelId: String(1450000001598029824n + BigInt(i)),
      name: `🤖-ch-${i}`,
      detail: `Very long card title number ${i} about idle channel review · omarchy-rig, 120h: no final report yet`,
    }));
    const maxExtracted = extractAsk(`\`\`\`ask\n${JSON.stringify(buildIdleArchiveAskBlock(maxBatch, now))}\n\`\`\``);
    expect(maxExtracted.error).toBeUndefined();
    const maxQ = maxExtracted.questions![0]!;
    expect(maxQ.options).toHaveLength(MAX_IDLE_ARCHIVE_CHANNELS + 2); // 23 + None + Other
    const maxOutbound = prepareOutbound(formatAskQuestion(maxQ, 0, 1));
    expect(maxOutbound.messages).toHaveLength(1);
    expect(maxOutbound.messages[0]!.content.length).toBeLessThanOrEqual(2000);
    for (const ch of maxBatch) {
      expect(maxOutbound.messages[0]!.content).toContain(`<#${ch.channelId}>`);
    }
    const maxRows = askRows("setmax", 0, maxQ);
    const maxLabels = maxRows.flatMap((r) => r.components.map(buttonLabel));
    expect(maxRows.length).toBeLessThanOrEqual(5);
    expect(maxLabels.every((l) => !l.includes("<#"))).toBe(true);
  });

  test("buildIdleArchiveAskBlock falls back safely on invalid/dead IDs, disambiguates duplicate fallbacks, and sanitizes untrusted detail", () => {
    const now = Date.UTC(2026, 11, 21, 15, 0, 0);
    const liveId = "1450000001577058304";
    const deadId = "1450000001581252608";
    setMentionCheck((id) => id === liveId);

    const block = buildIdleArchiveAskBlock(
      [
        {
          channelId: liveId,
          name: "live-ch",
          detail: "Fix `code` *bold* <#1450000001602224128> https://discord.com/channels/1/2/3 (rec(recommended)ommended) (recommended)",
        },
        { channelId: deadId, name: "##  🤖-3\nnext", detail: "   (recommended)  " },
        { channelId: "200", name: "🤖-3", detail: "https://omarchy-rig.example-tailnet.ts.net/reports/x" },
        { channelId: "not-a-snowflake", name: "🤖-3" },
        { channelId: "bad-3", name: "🤖-3 (#2)" },
        { channelId: "bad-emoji", name: `🤖-${"a".repeat(88)}🔥` },
      ],
      now,
    );
    const payload = `\`\`\`ask\n${JSON.stringify(block)}\n\`\`\``;
    expect(validateOutboundLinks(payload)).toEqual({ ok: true, broken: [] });
    const extracted = extractAsk(payload);
    expect(extracted.error).toBeUndefined();
    const q = extracted.questions![0]!;
    expect(q.recommended).toBeUndefined();
    // All 6 channel options + None, keep all + Other survive without duplicate collision drops.
    expect(q.options).toHaveLength(8);
    expect(q.options[0]).toBe(`<#${liveId}> — Fix code bold`);
    expect(q.options[0]).not.toMatch(/[`*_~|]|https?:\/\/|\(recommended\)/i);
    expect(q.options[1]).toBe("#🤖-3 next");
    expect(q.options[2]).toBe("#🤖-3");
    expect(q.options[3]).toBe("#🤖-3 (#2)");
    expect(q.options[4]).toBe("#🤖-3 (#2) (#2)");
    // Emoji fallback truncation preserves valid UTF-16 (no lone surrogate) and ends with ellipsis.
    expect(q.options[5]).toEndWith("…");
    expect(q.options[5]!.isWellFormed()).toBe(true);
    expect(q.options.join("\n")).not.toContain(`<#${deadId}>`);
    expect(q.options.join("\n")).not.toContain("<#200>");
    expect(q.options.join("\n")).not.toContain("<#not-a-snowflake>");
  });

  test("idleArchiveMenuSurfaced accepts asks/stillOpen and rejects alreadyAnswered/decided/empty", () => {
    expect(idleArchiveMenuSurfaced({ ok: true, asks: [{ setId: "s1", questions: [{ id: "q", url: "https://discord.com/channels/1/2/3" }] }] })).toBe(true);
    expect(idleArchiveMenuSurfaced({ ok: true, stillOpen: [{ question: "x", url: "https://discord.com/channels/1/2/3" }] })).toBe(true);
    expect(idleArchiveMenuSurfaced({ ok: true, alreadyAnswered: [{ question: "x", answer: ["None"], url: "https://discord.com/channels/1/2/3" }] })).toBe(false);
    expect(idleArchiveMenuSurfaced({ ok: true, decided: [{ setId: "s1", id: "q", question: "x", choice: "delegate", kind: "delegate", url: "https://discord.com/channels/1/2/3" }] })).toBe(false);
    expect(idleArchiveMenuSurfaced({ ok: true, asks: [] })).toBe(false);
    expect(idleArchiveMenuSurfaced({ ok: false, asks: [{ setId: "s1", questions: [{ id: "q", url: "https://discord.com/channels/1/2/3" }] }] })).toBe(false);
    expect(idleArchiveMenuSurfaced(null)).toBe(false);
  });
});
