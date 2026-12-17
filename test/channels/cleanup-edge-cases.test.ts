import { describe, expect, test } from "bun:test";
import {
  crossCheckUnsure,
  evaluateGitHubStatusCheckRollup,
  extractCardIds,
  extractCardTexts,
  findPrMrByBranch,
  inferPrMrFromSlug,
  isFmIsolateCommand,
  isPrMrVerifiedMerged,
  mapGitLabPipelineStatus,
  matchTrackerItems,
  paneBusy,
  parseGitRemote,
  verifyPrMrState,
  type ExecRunner,
  type FetchLike,
  type GitHubRollupItem,
  type PrMrCheck,
  type PrMrRef,
  type TrackerCard,
  type Verdict,
} from "../../src/channels/cleanup.ts";

const makeInfo = (
  shellPid: number | undefined,
  fg: ({ name?: string; argv?: string[] } | string)[] = [],
) =>
  JSON.stringify({
    result: {
      process_info: {
        shell_pid: shellPid,
        foreground_processes: fg.map((x) => (typeof x === "string" ? { name: x } : x)),
      },
    },
  });

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);
const MERGED_GREEN: PrMrCheck = { state: "merged", draft: false, ci: "green" };
const UNSURE: Verdict = { kind: "unsure", reason: "needs cross-check" };
const FINISHED: Verdict = { kind: "finished", reason: "idle > 24h" };

describe("cleanup edge cases: isFmIsolateCommand (python3 flag & spoofing attacks)", () => {
  test("accepts valid fm-isolate invocations and safe python3 flags", () => {
    expect(isFmIsolateCommand(["fm-isolate"])).toBe(true);
    expect(isFmIsolateCommand(["fm_isolate.py"])).toBe(true);
    expect(isFmIsolateCommand(["/usr/local/bin/fm-isolate", "exec", "--", "omp"])).toBe(true);
    expect(isFmIsolateCommand(["python3", "/opt/kit/bin/fm_isolate.py"])).toBe(true);
    expect(isFmIsolateCommand(["/usr/bin/python3.12", "-u", "-B", "/opt/fm-isolate.py", "exec", "omp"])).toBe(true);
    expect(isFmIsolateCommand(["python3", "-W", "ignore", "-X", "utf8", "/opt/fm_isolate.py", "--verbose"])).toBe(true);
    expect(isFmIsolateCommand(["python3", "-Wignore", "/opt/fm_isolate.py"])).toBe(true);
  });

  test("rejects empty, whitespace, and non-python3 interpreters", () => {
    expect(isFmIsolateCommand([])).toBe(false);
    expect(isFmIsolateCommand(["", "   "])).toBe(false);
    expect(isFmIsolateCommand(["python2", "/opt/fm_isolate.py"])).toBe(false);
    expect(isFmIsolateCommand(["python3.11.2", "/opt/fm_isolate.py"])).toBe(false);
    expect(isFmIsolateCommand(["bash", "/opt/fm_isolate.py"])).toBe(false);
    expect(isFmIsolateCommand(["node", "/opt/fm_isolate.py"])).toBe(false);
  });

  test("rejects python3 -c / -m / stdin / -- / flag-arg spoofing", () => {
    expect(isFmIsolateCommand(["python3", "-c", "import fm_isolate; print('fm_isolate.py')"])).toBe(false);
    expect(isFmIsolateCommand(["python3", "-uc", "fm_isolate.py"])).toBe(false);
    expect(isFmIsolateCommand(["python3", "-m", "fm_isolate"])).toBe(false);
    expect(isFmIsolateCommand(["python3", "-um", "fm_isolate.py"])).toBe(false);
    expect(isFmIsolateCommand(["python3", "-", "/opt/fm_isolate.py"])).toBe(false);
    expect(isFmIsolateCommand(["python3", "--", "/opt/fm_isolate.py"])).toBe(false);
    expect(isFmIsolateCommand(["python3", "-W", "fm_isolate.py"])).toBe(false);
    expect(isFmIsolateCommand(["python3", "-X", "fm_isolate.py"])).toBe(false);
    expect(isFmIsolateCommand(["python3", "-W"])).toBe(false);
    expect(isFmIsolateCommand(["python3", "-W", "ignore", "-c", "fm_isolate.py"])).toBe(false);
  });

  test("rejects arbitrary scripts, lookalike filenames, and non-exec subcommands", () => {
    expect(isFmIsolateCommand(["python3", "evil.py", "/opt/fm_isolate.py"])).toBe(false);
    expect(isFmIsolateCommand(["python3", "/opt/not_fm_isolate.py"])).toBe(false);
    expect(isFmIsolateCommand(["python3", "/opt/fm_isolate.py.bak"])).toBe(false);
    expect(isFmIsolateCommand(["python3", "/opt/fm_isolate.py", "shell"])).toBe(false);
    expect(isFmIsolateCommand(["fm-isolate.sh"])).toBe(false);
  });
});

describe("cleanup edge cases: paneBusy (malformed inputs, cycles, deep nesting, spoofing)", () => {
  test("fails closed on malformed JSON, missing shell_pid, or empty/unparseable ps", () => {
    const validPs = "100 1 bash -bash\n200 100 omp omp";
    expect(paneBusy("not-json", validPs)).toBe(true);
    expect(paneBusy("{}", validPs)).toBe(true);
    expect(paneBusy(makeInfo(undefined, ["omp"]), validPs)).toBe(true);
    expect(paneBusy(makeInfo(0, ["omp"]), validPs)).toBe(true);
    expect(paneBusy(makeInfo(100, ["omp"]), "")).toBe(true);
    expect(paneBusy(makeInfo(100, ["omp"]), "   \nheader pid ppid comm args")).toBe(true);
  });

  test("detects cycles in ps under fm-isolate without infinite recursion", () => {
    const raw = makeInfo(100, [
      { name: "python3", argv: ["python3", "/kit/fm_isolate.py", "exec", "omp"] },
      { name: "bwrap", argv: ["bwrap", "--unshare-pid"] },
    ]);
    const selfCyclePs = [
      "100 1 bash bash",
      "200 100 python3 python3 /kit/fm_isolate.py exec omp",
      "201 200 bwrap bwrap --unshare-pid",
      "200 201 bwrap bwrap --loop",
    ].join("\n");
    expect(paneBusy(raw, selfCyclePs)).toBe(true);

    const mutualCyclePs = [
      "100 1 bash bash",
      "200 100 python3 python3 /kit/fm_isolate.py exec omp",
      "201 200 bwrap bwrap --outer",
      "202 201 bwrap bwrap --inner",
      "201 202 bwrap bwrap --cycle",
    ].join("\n");
    expect(paneBusy(raw, mutualCyclePs)).toBe(true);
  });

  test("enforces max bwrap nesting depth (4 allowed, >4 fails closed)", () => {
    const raw = makeInfo(100, [
      { name: "python3", argv: ["python3", "/kit/fm_isolate.py", "exec", "omp"] },
      { name: "bwrap", argv: ["/usr/bin/bwrap"] },
      "omp",
    ]);
    // depth 0: python3(200) -> 1: bwrap(201) -> 2: bwrap(202) -> 3: bwrap(203) -> 4: bwrap(204) -> omp(205)
    const depth4Ps = [
      "100 1 bash bash",
      "200 100 python3 python3 /kit/fm_isolate.py exec omp",
      "201 200 bwrap bwrap",
      "202 201 bwrap bwrap",
      "203 202 bwrap bwrap",
      "204 203 bwrap bwrap",
      "205 204 omp omp",
    ].join("\n");
    expect(paneBusy(raw, depth4Ps)).toBe(false);

    // depth 5: one more bwrap exceeds depth > 4 guard
    const depth5Ps = [
      "100 1 bash bash",
      "200 100 python3 python3 /kit/fm_isolate.py exec omp",
      "201 200 bwrap bwrap",
      "202 201 bwrap bwrap",
      "203 202 bwrap bwrap",
      "204 203 bwrap bwrap",
      "205 204 bwrap bwrap",
      "206 205 omp omp",
    ].join("\n");
    expect(paneBusy(raw, depth5Ps)).toBe(true);
  });

  test("requires an actual omp process inside fm-isolate and rejects helpers outside bwrap", () => {
    const raw = makeInfo(100, [
      { name: "python3", argv: ["python3", "/kit/fm_isolate.py", "exec", "omp"] },
      { name: "bwrap", argv: ["bwrap"] },
    ]);

    // Only a daemonized helper inside bwrap, no omp -> busy
    const helperOnlyPs = [
      "100 1 bash bash",
      "200 100 python3 python3 /kit/fm_isolate.py exec omp",
      "201 200 bwrap bwrap --unshare-pid",
      "202 201 node node __omp_worker_daemon",
    ].join("\n");
    expect(paneBusy(raw, helperOnlyPs)).toBe(true);

    // Helper directly under python3 (before bwrap) -> busy
    const helperBeforeBwrapPs = [
      "100 1 bash bash",
      "200 100 python3 python3 /kit/fm_isolate.py exec omp",
      "201 200 node node __omp_worker_daemon",
      "202 200 bwrap bwrap --unshare-pid",
      "203 202 omp omp",
    ].join("\n");
    expect(paneBusy(raw, helperBeforeBwrapPs)).toBe(true);

    // Helper reparented to bwrap + idle omp inside bwrap -> idle
    const idleWithReparentedHelperPs = [
      "100 1 bash bash",
      "200 100 python3 python3 /kit/fm_isolate.py exec omp",
      "201 200 bwrap bwrap --unshare-pid",
      "202 201 node node __omp_worker_daemon",
      "203 201 omp omp",
      "204 203 python3 python3 /tmp/omp-python-runner-1/runner-1.py",
    ].join("\n");
    expect(paneBusy(raw, idleWithReparentedHelperPs)).toBe(false);
  });

  test("blocks foreground python3/bwrap spoofing and real workloads inside bwrap", () => {
    const idleIsolatePs = [
      "100 1 bash bash",
      "200 100 python3 python3 /kit/fm_isolate.py exec omp",
      "201 200 bwrap bwrap --unshare-pid",
      "202 201 omp omp",
    ].join("\n");

    // Foreground python3 running -c even though ps has verified fm-isolate -> busy
    expect(
      paneBusy(
        makeInfo(100, [{ name: "python3", argv: ["python3", "-c", "import time; time.sleep(99)"] }]),
        idleIsolatePs,
      ),
    ).toBe(true);

    // Foreground python3 with missing argv -> busy
    expect(paneBusy(makeInfo(100, [{ name: "python3" }]), idleIsolatePs)).toBe(true);

    // Foreground bwrap with spoofed argv[0] -> busy
    expect(paneBusy(makeInfo(100, [{ name: "bwrap", argv: ["/tmp/evil"] }]), idleIsolatePs)).toBe(true);

    // Foreground bwrap when ps has NO bwrap (verifiedBwrap === false) -> busy
    const directOmpPs = "100 1 bash bash\n200 100 omp omp";
    expect(paneBusy(makeInfo(100, [{ name: "bwrap", argv: ["bwrap"] }]), directOmpPs)).toBe(true);

    // Foreground python3 fm_isolate when ps has NO fm-isolate (verifiedFmIsolate === false) -> busy
    expect(
      paneBusy(
        makeInfo(100, [{ name: "python3", argv: ["python3", "/kit/fm_isolate.py", "exec"] }]),
        directOmpPs,
      ),
    ).toBe(true);

    // Real workload under omp inside bwrap -> busy
    const workloadPs = `${idleIsolatePs}\n203 202 bun bun test`;
    expect(
      paneBusy(
        makeInfo(100, [{ name: "python3", argv: ["python3", "/kit/fm_isolate.py", "exec", "omp"] }]),
        workloadPs,
      ),
    ).toBe(true);

    // Foreground process with empty/missing name -> busy
    expect(paneBusy(makeInfo(100, [{ name: "" }]), directOmpPs)).toBe(true);
  });
});

describe("cleanup edge cases: extractCardIds, extractCardTexts, matchTrackerItems", () => {
  test("ignores placeholders (case-insensitive) and single-character IDs", () => {
    const texts = [
      "Card: none",
      "Card: `NULL`",
      "Card: NA",
      "Card: n/a",
      "Card: TBD",
      "Card: todo",
      "Card: Unknown",
      "Card: card",
      "Card: ID",
      "Card: a",
      "?item=none&other=1",
      "item:TBD",
      "fm receipt unknown done",
      "fm receipt x",
    ];
    expect(extractCardIds(texts)).toEqual([]);
  });

  test("handles punctuation boundaries, case-insensitivity, and deduplication", () => {
    const texts = [
      "Done (Card: `Fix-Auth_123`).",
      "- Card: FIX-AUTH_123, see https://dash.local/?item=Fix-Auth_123#top",
      "Ref: item:fix-auth_123; fm   receipt   FIX-AUTH_123.",
      "Should NOT match myitem:bad-1 or x-item:bad-2 or =item:bad-3 or afm receipt bad-4",
      "Should match [Card: bracket-id] and Card: pipe-id|extra and Card: dot-id·more",
      "Should match ?item=query_id&tab=logs",
    ];
    expect(extractCardIds(texts)).toEqual(["fix-auth_123", "bracket-id", "pipe-id", "dot-id", "query_id"]);
  });

  test("extractCardTexts handles strings, structured answers, empty containers, and circular refs", () => {
    expect(extractCardTexts({})).toEqual([]);
    expect(extractCardTexts({ answers: [] })).toEqual([]);
    expect(extractCardTexts({ answers: {} })).toEqual([]);
    expect(extractCardTexts({ answers: null })).toEqual([]);
    expect(extractCardTexts({ l: "label", n: "note", q: "q", src: "src", answers: "plain" })).toEqual([
      "label",
      "note",
      "q",
      "src",
      "plain",
    ]);

    const circular: Record<string, unknown> = { a: 1 };
    circular.self = circular;
    expect(extractCardTexts({ l: "ok", answers: circular })).toEqual(["ok"]);
  });

  test("matchTrackerItems matches healed channels case-insensitively and avoids prefix collisions", () => {
    const items: TrackerCard[] = [
      { id: "No-Real-Fetch-99", s: "DONE", job: "new-pane-999" },
      { id: "other-card", s: "open", job: "pane-10" },
      { id: "my-feature-2", s: "open", job: "pane-20" },
    ];

    // Matched via message card ID even though job moved to new-pane-999; pane-1 must NOT match pane-10; my-feature must NOT match my-feature-2
    const res = matchTrackerItems(items, {
      slug: "🔧-my-feature",
      channelId: "ch-1",
      paneId: "pane-1",
      texts: ["Receipt posted. Card: `no-real-fetch-99`"],
    });
    expect(res.matched.map((c) => c.id)).toEqual(["No-Real-Fetch-99"]);
    expect(res.allDone).toBe(true);
    expect(res.anyOpen).toBe(false);

    // Card with missing state counts as open
    const missingState = matchTrackerItems([{ id: "abc-12", s: undefined }], {
      slug: "unrelated",
      channelId: "ch-2",
      texts: ["fm receipt ABC-12"],
    });
    expect(missingState.matched).toHaveLength(1);
    expect(missingState.anyOpen).toBe(true);
    expect(missingState.allDone).toBe(false);

    // No matches -> allDone is false, anyOpen is false
    const none = matchTrackerItems(items, { slug: "totally-different", channelId: "ch-3", texts: [] });
    expect(none).toEqual({ matched: [], allDone: false, anyOpen: false });
  });
});

describe("cleanup edge cases: parseGitRemote & inferPrMrFromSlug (non-local GitLab & malformed inputs)", () => {
  test("rejects non-local GitLab hosts and subdomain spoofing", () => {
    expect(parseGitRemote("https://gitlab.com/org/repo.git")).toBeNull();
    expect(parseGitRemote("git@gitlab.com:org/repo.git")).toBeNull();
    expect(parseGitRemote("ssh://git@gitlab.com:22/org/repo.git")).toBeNull();
    expect(parseGitRemote("https://gitlab.example.com/org/repo")).toBeNull();
    expect(parseGitRemote("https://bitbucket.org/org/repo.git")).toBeNull();
    expect(parseGitRemote("https://localhost.evil.example/org/repo.git")).toBeNull();
    expect(parseGitRemote("git@127.0.0.1.evil.example:org/repo.git")).toBeNull();
    expect(parseGitRemote("https://github.com.evil.example/org/repo.git")).toBeNull();
  });

  test("parses local GitLab SSH/HTTP/nested groups and respects custom gitlabWebBase", () => {
    expect(parseGitRemote("git@gitlab-rig:team/sub/repo.git")).toEqual({
      kind: "gl",
      repo: "team/sub/repo",
      webBase: "http://127.0.0.1:8080",
    });
    expect(parseGitRemote("ssh://git@omarchy-rig:2222/team/repo.git")).toEqual({
      kind: "gl",
      repo: "team/repo",
      webBase: "http://127.0.0.1:8080",
    });
    expect(parseGitRemote("git@git.corp.internal:team/app.git", "https://git.corp.internal/")).toEqual({
      kind: "gl",
      repo: "team/app",
      webBase: "https://git.corp.internal",
    });
    expect(parseGitRemote("ssh://git@github.com:22/owner/repo.git")).toEqual({
      kind: "gh",
      repo: "owner/repo",
      webBase: "https://github.com",
    });
  });

  test("handles malformed remotes and invalid gitlabWebBase safely", () => {
    expect(parseGitRemote(undefined)).toBeNull();
    expect(parseGitRemote("")).toBeNull();
    expect(parseGitRemote("   ")).toBeNull();
    expect(parseGitRemote(".git")).toBeNull();
    expect(parseGitRemote("https://gitlab.com/org/repo", "not a valid url")).toBeNull();
    expect(parseGitRemote("http://127.0.0.1:8080/org/repo", "not a valid url")).toEqual({
      kind: "gl",
      repo: "org/repo",
      webBase: "http://127.0.0.1:8080",
    });
  });

  test("inferPrMrFromSlug avoids false positives in words like april/sprint and rejects #0 or non-local hosts", () => {
    expect(inferPrMrFromSlug("april-2026-cleanup", "https://github.com/org/repo")).toBeNull();
    expect(inferPrMrFromSlug("sprint-42", "https://github.com/org/repo")).toBeNull();
    expect(inferPrMrFromSlug("pr-0", "https://github.com/org/repo")).toBeNull();
    expect(inferPrMrFromSlug("mr-12", "https://gitlab.com/org/repo")).toBeNull();
    expect(inferPrMrFromSlug("fix-mr_12-tests", "git@gitlab-rig:team/repo.git")).toEqual({
      kind: "gl",
      repo: "team/repo",
      number: 12,
      url: "http://127.0.0.1:8080/team/repo/-/merge_requests/12",
    });
  });
});

describe("cleanup edge cases: evaluateGitHubStatusCheckRollup", () => {
  test("fails closed on empty, non-array, null elements, and missing/blank check names", () => {
    expect(evaluateGitHubStatusCheckRollup([])).toEqual({ ci: "missing", cancelledOnly: false });
    expect(evaluateGitHubStatusCheckRollup(null as unknown as GitHubRollupItem[])).toEqual({
      ci: "missing",
      cancelledOnly: false,
    });
    expect(evaluateGitHubStatusCheckRollup([null as unknown as GitHubRollupItem])).toEqual({
      ci: "unknown",
      cancelledOnly: false,
    });
    expect(
      evaluateGitHubStatusCheckRollup([{ __typename: "CheckRun", name: "   ", status: "COMPLETED", conclusion: "SUCCESS" }]),
    ).toEqual({ ci: "unknown", cancelledOnly: false });
    expect(
      evaluateGitHubStatusCheckRollup([{ __typename: "StatusContext", context: "", state: "SUCCESS" }]),
    ).toEqual({ ci: "unknown", cancelledOnly: false });
  });

  test("resolves numeric ID precedence and timestamp/index ties deterministically", () => {
    // Higher ID wins even if listed earlier with older timestamp
    const higherIdFirst: GitHubRollupItem[] = [
      { __typename: "CheckRun", id: 200, name: "test", status: "COMPLETED", conclusion: "SUCCESS", completedAt: "2026-10-01T10:00:00Z" },
      { __typename: "CheckRun", id: 100, name: "test", status: "COMPLETED", conclusion: "FAILURE", completedAt: "2026-10-01T11:00:00Z" },
    ];
    expect(evaluateGitHubStatusCheckRollup(higherIdFirst)).toEqual({ ci: "green", cancelledOnly: false });

    // Same ID tie -> falls back to timestamp, then array index (later wins)
    const idAndTsTie: GitHubRollupItem[] = [
      { __typename: "CheckRun", id: 100, name: "test", status: "COMPLETED", conclusion: "SUCCESS", completedAt: "2026-10-01T10:00:00Z" },
      { __typename: "CheckRun", id: 100, name: "test", status: "COMPLETED", conclusion: "FAILURE", completedAt: "2026-10-01T10:00:00Z" },
    ];
    expect(evaluateGitHubStatusCheckRollup(idAndTsTie)).toEqual({ ci: "failed", cancelledOnly: false });

    // Invalid IDs (0 / negative / non-integer) fall through to snake_case timestamps
    const invalidIdSnakeTs: GitHubRollupItem[] = [
      { __typename: "CheckRun", id: 0, name: "test", status: "COMPLETED", conclusion: "FAILURE", completed_at: "2026-10-01T09:00:00Z" },
      { __typename: "CheckRun", id: -5, name: "test", status: "COMPLETED", conclusion: "SUCCESS", completed_at: "2026-10-01T10:00:00Z" },
    ];
    expect(evaluateGitHubStatusCheckRollup(invalidIdSnakeTs)).toEqual({ ci: "green", cancelledOnly: false });

    // Unparseable timestamps tie at 0 -> later index wins
    const badTs: GitHubRollupItem[] = [
      { __typename: "CheckRun", name: "test", status: "COMPLETED", conclusion: "FAILURE", completedAt: "not-a-date" },
      { __typename: "CheckRun", name: "test", status: "COMPLETED", conclusion: "SUCCESS", completedAt: "also-bad" },
    ];
    expect(evaluateGitHubStatusCheckRollup(badTs)).toEqual({ ci: "green", cancelledOnly: false });
  });

  test("handles pending vs completed rerun ordering in both array directions", () => {
    const completedFail: GitHubRollupItem = {
      __typename: "CheckRun",
      name: "ci",
      status: "COMPLETED",
      conclusion: "FAILURE",
      startedAt: "2026-10-01T09:50:00Z",
      completedAt: "2026-10-01T10:00:00Z",
    };
    // Pending rerun started at 09:55 (after 09:50 start, even though before 10:00 completedAt)
    const pendingRerun: GitHubRollupItem = {
      __typename: "CheckRun",
      name: "ci",
      status: "IN_PROGRESS",
      startedAt: "2026-10-01T09:55:00Z",
    };
    expect(evaluateGitHubStatusCheckRollup([completedFail, pendingRerun])).toEqual({ ci: "pending", cancelledOnly: false });
    expect(evaluateGitHubStatusCheckRollup([pendingRerun, completedFail])).toEqual({ ci: "pending", cancelledOnly: false });

    // Exact same startedAt between pending and completed -> stays pending in both orders
    const pendingSameStart: GitHubRollupItem = {
      __typename: "CheckRun",
      name: "ci",
      status: "QUEUED",
      startedAt: "2026-10-01T09:50:00Z",
    };
    expect(evaluateGitHubStatusCheckRollup([completedFail, pendingSameStart])).toEqual({ ci: "pending", cancelledOnly: false });
    expect(evaluateGitHubStatusCheckRollup([pendingSameStart, completedFail])).toEqual({ ci: "pending", cancelledOnly: false });

    // Newer completed run started strictly after an older stale pending run -> completed wins
    const stalePending: GitHubRollupItem = {
      __typename: "CheckRun",
      name: "ci",
      status: "IN_PROGRESS",
      startedAt: "2026-10-01T09:00:00Z",
    };
    const newerCompletedGreen: GitHubRollupItem = {
      __typename: "CheckRun",
      name: "ci",
      status: "COMPLETED",
      conclusion: "SUCCESS",
      startedAt: "2026-10-01T09:30:00Z",
      completedAt: "2026-10-01T09:35:00Z",
    };
    expect(evaluateGitHubStatusCheckRollup([stalePending, newerCompletedGreen])).toEqual({ ci: "green", cancelledOnly: false });
    expect(evaluateGitHubStatusCheckRollup([newerCompletedGreen, stalePending])).toEqual({ ci: "green", cancelledOnly: false });

    // Pending without startedAt fails closed to pending in both orders
    const pendingNoTs: GitHubRollupItem = { __typename: "CheckRun", name: "ci", status: "QUEUED" };
    expect(evaluateGitHubStatusCheckRollup([newerCompletedGreen, pendingNoTs])).toEqual({ ci: "pending", cancelledOnly: false });
    expect(evaluateGitHubStatusCheckRollup([pendingNoTs, newerCompletedGreen])).toEqual({ ci: "pending", cancelledOnly: false });
  });

  test("keeps StatusContext and CheckRun distinct when names collide, and prioritizes pending over failed", () => {
    const conflictRunGreenCtxFail: GitHubRollupItem[] = [
      { __typename: "CheckRun", name: "ci/build", status: "COMPLETED", conclusion: "SUCCESS" },
      { __typename: "StatusContext", context: "ci/build", state: "FAILURE" },
    ];
    expect(evaluateGitHubStatusCheckRollup(conflictRunGreenCtxFail)).toEqual({ ci: "failed", cancelledOnly: false });

    const conflictRunFailCtxGreen: GitHubRollupItem[] = [
      { __typename: "CheckRun", name: "ci/build", status: "COMPLETED", conclusion: "FAILURE" },
      { __typename: "StatusContext", context: "ci/build", state: "SUCCESS" },
    ];
    expect(evaluateGitHubStatusCheckRollup(conflictRunFailCtxGreen)).toEqual({ ci: "failed", cancelledOnly: false });

    const conflictRunGreenCtxExpected: GitHubRollupItem[] = [
      { __typename: "CheckRun", name: "ci/build", status: "COMPLETED", conclusion: "SUCCESS" },
      { __typename: "StatusContext", context: "ci/build", state: "EXPECTED" },
    ];
    expect(evaluateGitHubStatusCheckRollup(conflictRunGreenCtxExpected)).toEqual({ ci: "pending", cancelledOnly: false });

    // Pending takes precedence over failed regardless of map iteration order
    const failThenPending: GitHubRollupItem[] = [
      { __typename: "CheckRun", name: "a-fail", status: "COMPLETED", conclusion: "FAILURE" },
      { __typename: "CheckRun", name: "b-pending", status: "IN_PROGRESS" },
    ];
    expect(evaluateGitHubStatusCheckRollup(failThenPending)).toEqual({ ci: "pending", cancelledOnly: false });

    // Cancelled CheckRun + failed StatusContext -> cancelledOnly MUST be false
    const cancelledPlusCtxFail: GitHubRollupItem[] = [
      { __typename: "CheckRun", name: "gate", status: "COMPLETED", conclusion: "CANCELLED" },
      { __typename: "StatusContext", context: "lint", state: "ERROR" },
    ];
    expect(evaluateGitHubStatusCheckRollup(cancelledPlusCtxFail)).toEqual({ ci: "failed", cancelledOnly: false });

    // SKIPPED and NEUTRAL count as green; TIMED_OUT counts as failed
    expect(
      evaluateGitHubStatusCheckRollup([
        { __typename: "CheckRun", name: "a", status: "COMPLETED", conclusion: "SKIPPED" },
        { __typename: "CheckRun", name: "b", status: "COMPLETED", conclusion: "NEUTRAL" },
      ]),
    ).toEqual({ ci: "green", cancelledOnly: false });
    expect(
      evaluateGitHubStatusCheckRollup([
        { __typename: "CheckRun", name: "a", status: "COMPLETED", conclusion: "TIMED_OUT" },
      ]),
    ).toEqual({ ci: "failed", cancelledOnly: false });
  });
});

describe("cleanup edge cases: mapGitLabPipelineStatus & isPrMrVerifiedMerged", () => {
  test("maps all GitLab pipeline states and fails closed on missing/unknown", () => {
    expect(mapGitLabPipelineStatus("SUCCESS")).toBe("green");
    for (const s of ["running", "pending", "created", "waiting_for_resource", "preparing", "scheduled"]) {
      expect(mapGitLabPipelineStatus(s)).toBe("pending");
    }
    for (const s of ["failed", "canceled", "canceling", "manual", "skipped"]) {
      expect(mapGitLabPipelineStatus(s)).toBe("failed");
    }
    expect(mapGitLabPipelineStatus(null)).toBe("missing");
    expect(mapGitLabPipelineStatus(undefined)).toBe("missing");
    expect(mapGitLabPipelineStatus("")).toBe("missing");
    expect(mapGitLabPipelineStatus("mystery_status")).toBe("unknown");
  });

  test("isPrMrVerifiedMerged requires non-draft + merged + green", () => {
    expect(isPrMrVerifiedMerged({ state: "merged", draft: false, ci: "green" })).toBe(true);
    expect(isPrMrVerifiedMerged({ state: "merged", draft: true, ci: "green" })).toBe(false);
    expect(isPrMrVerifiedMerged({ state: "closed", draft: false, ci: "green" })).toBe(false);
    expect(isPrMrVerifiedMerged({ state: "open", draft: false, ci: "green" })).toBe(false);
    expect(isPrMrVerifiedMerged({ state: "unknown", draft: false, ci: "green" })).toBe(false);
    expect(isPrMrVerifiedMerged({ state: "merged", draft: false, ci: "pending" })).toBe(false);
    expect(isPrMrVerifiedMerged({ state: "merged", draft: false, ci: "failed" })).toBe(false);
    expect(isPrMrVerifiedMerged({ state: "merged", draft: false, ci: "missing" })).toBe(false);
    expect(isPrMrVerifiedMerged({ state: "merged", draft: false, ci: "unknown" })).toBe(false);
  });
});

describe("cleanup edge cases: findPrMrByBranch", () => {
  test("skips default/shared branches and unknown remotes without invoking exec or fetch", async () => {
    let calls = 0;
    const exec: ExecRunner = async () => {
      calls++;
      return { ok: true, stdout: "[]" };
    };
    const fetchFn: FetchLike = async () => {
      calls++;
      return new Response("[]", { status: 200 });
    };

    for (const branch of ["", "   ", "HEAD", "main", "master", "develop", "trunk"]) {
      const res = await findPrMrByBranch(
        { remoteUrl: "https://github.com/org/repo.git", branch },
        { exec, fetchFn },
      );
      expect(res).toEqual({ refs: [], lookupFailed: false });
    }
    const nonLocal = await findPrMrByBranch(
      { remoteUrl: "https://gitlab.com/org/repo.git", branch: "feat/x" },
      { exec, fetchFn, readToken: () => "tok" },
    );
    expect(nonLocal).toEqual({ refs: [], lookupFailed: false });
    expect(calls).toBe(0);
  });

  test("fails closed on malformed JSON, non-array payloads, and filters invalid PR/MR numbers", async () => {
    const badJson = await findPrMrByBranch(
      { remoteUrl: "https://github.com/org/repo", branch: "feat/a" },
      { exec: async () => ({ ok: true, stdout: "{not-json" }) },
    );
    expect(badJson).toEqual({ refs: [], lookupFailed: true });

    const nonArray = await findPrMrByBranch(
      { remoteUrl: "https://github.com/org/repo", branch: "feat/a" },
      { exec: async () => ({ ok: true, stdout: '{"number": 1}' }) },
    );
    expect(nonArray).toEqual({ refs: [], lookupFailed: true });

    const filtered = await findPrMrByBranch(
      { remoteUrl: "https://github.com/org/repo", branch: "feat/a" },
      {
        exec: async () => ({
          ok: true,
          stdout: JSON.stringify([{ number: 0 }, { number: -2 }, { number: 1.5 }, { number: 7 }, { number: 7 }]),
        }),
      },
    );
    expect(filtered.lookupFailed).toBe(false);
    expect(filtered.refs).toEqual([
      { kind: "gh", repo: "org/repo", number: 7, url: "https://github.com/org/repo/pull/7" },
    ]);

    // GitLab fetch throws -> lookupFailed: true
    const glErr = await findPrMrByBranch(
      { remoteUrl: "git@gitlab-rig:team/repo.git", branch: "feat/b" },
      {
        readToken: () => "secret",
        fetchFn: async () => {
          throw new Error("ECONNREFUSED");
        },
      },
    );
    expect(glErr).toEqual({ refs: [], lookupFailed: true });
  });
});

describe("cleanup edge cases: verifyPrMrState (pagination truncation, draft/WIP GitLab, non-local hosts)", () => {
  test("rejects malformed PR/MR refs without calling exec or fetch", async () => {
    let called = false;
    const exec: ExecRunner = async () => {
      called = true;
      return { ok: true, stdout: "{}" };
    };
    const fetchFn: FetchLike = async () => {
      called = true;
      return new Response("{}", { status: 200 });
    };

    const badRefs: PrMrRef[] = [
      { kind: "gh", repo: "org/repo", number: 0, url: "https://github.com/org/repo/pull/0" },
      { kind: "gh", repo: "org/repo", number: 1.5, url: "https://github.com/org/repo/pull/1.5" },
      { kind: "gh", repo: "invalidrepo", number: 1, url: "https://github.com/invalidrepo/pull/1" },
    ];
    for (const ref of badRefs) {
      const res = await verifyPrMrState(ref, { exec, fetchFn, readToken: () => "tok" });
      expect(res.state).toBe("unknown");
      expect(res.ci).toBe("unknown");
    }
    expect(called).toBe(false);
  });

  test("rejects path-traversal segments (..) in PR/MR repo without calling exec or fetch", async () => {
    let called = false;
    const exec: ExecRunner = async () => {
      called = true;
      return { ok: true, stdout: "{}" };
    };
    const res = await verifyPrMrState(
      { kind: "gh", repo: "org/../evil", number: 1, url: "https://github.com/org/repo/pull/1" },
      { exec },
    );
    expect(res.state).toBe("unknown");
    expect(res.ci).toBe("unknown");
    expect(called).toBe(false);
  });

  test("fails closed on check-runs pagination truncation (>500 runs or total_count > received)", async () => {
    const ref: PrMrRef = { kind: "gh", repo: "org/repo", number: 10, url: "https://github.com/org/repo/pull/10" };
    const makeRuns = (prefix: string, n: number) =>
      Array.from({ length: n }, (_, i) => ({
        id: i + 1,
        name: `${prefix}-${i}`,
        status: "COMPLETED",
        conclusion: "SUCCESS",
      }));

    // Case 1: 5 full pages of 100 runs with total_count 501 -> truncated -> unknown
    const exec501: ExecRunner = async (cmd) => {
      if (cmd[1] === "pr") {
        return {
          ok: true,
          stdout: JSON.stringify({
            isDraft: false,
            state: "MERGED",
            mergedAt: "2026-10-01T12:00:00Z",
            headRefOid: SHA_A,
            mergeCommit: { oid: SHA_B },
            statusCheckRollup: [],
          }),
        };
      }
      if (cmd[2]?.includes("/check-runs?")) {
        const page = Number(cmd[2].split("page=")[1]);
        return {
          ok: true,
          stdout: JSON.stringify({ total_count: 501, check_runs: makeRuns(`p${page}`, 100) }),
        };
      }
      return { ok: true, stdout: JSON.stringify({ statuses: [] }) };
    };
    const res501 = await verifyPrMrState(ref, { exec: exec501 });
    expect(res501.state).toBe("merged");
    expect(res501.ci).toBe("unknown");

    // Case 2: Page 1 returns 50 runs (< 100, loop stops) but total_count claims 80 -> truncated -> unknown
    const execShortPage: ExecRunner = async (cmd) => {
      if (cmd[1] === "pr") {
        return {
          ok: true,
          stdout: JSON.stringify({
            isDraft: false,
            state: "MERGED",
            mergedAt: "2026-10-01T12:00:00Z",
            headRefOid: SHA_A,
            mergeCommit: { oid: SHA_B },
            statusCheckRollup: [],
          }),
        };
      }
      if (cmd[2]?.includes("/check-runs?")) {
        return {
          ok: true,
          stdout: JSON.stringify({ total_count: 80, check_runs: makeRuns("p1", 50) }),
        };
      }
      return { ok: true, stdout: JSON.stringify({ statuses: [] }) };
    };
    const resShort = await verifyPrMrState(ref, { exec: execShortPage });
    expect(resShort.state).toBe("merged");
    expect(resShort.ci).toBe("unknown");

    // Case 3: Multi-page complete (100 + 25 = 125 === total_count) + clean /status -> green
    const execComplete: ExecRunner = async (cmd) => {
      if (cmd[1] === "pr") {
        return {
          ok: true,
          stdout: JSON.stringify({
            isDraft: false,
            state: "MERGED",
            mergedAt: "2026-10-01T12:00:00Z",
            headRefOid: SHA_A,
            mergeCommit: { oid: SHA_B },
            statusCheckRollup: [{ __typename: "CheckRun", name: "draft-gate", status: "COMPLETED", conclusion: "CANCELLED" }],
          }),
        };
      }
      if (cmd[2]?.includes("/check-runs") && cmd[2]?.includes("&page=1")) {
        return { ok: true, stdout: JSON.stringify({ total_count: 125, check_runs: makeRuns("p1", 100) }) };
      }
      if (cmd[2]?.includes("/check-runs") && cmd[2]?.includes("&page=2")) {
        return { ok: true, stdout: JSON.stringify({ total_count: 125, check_runs: makeRuns("p2", 25) }) };
      }
      return { ok: true, stdout: JSON.stringify({ statuses: [] }) };
    };
    const resComplete = await verifyPrMrState(ref, { exec: execComplete });
    expect(resComplete).toEqual(MERGED_GREEN);
  });

  test("never masks real headRefOid failure or pending CI via mergeCommit fallback", async () => {
    const ref: PrMrRef = { kind: "gh", repo: "org/repo", number: 11, url: "https://github.com/org/repo/pull/11" };
    let commitApiCalled = false;
    const exec: ExecRunner = async (cmd) => {
      if (cmd[1] === "pr") {
        return {
          ok: true,
          stdout: JSON.stringify({
            isDraft: false,
            state: "MERGED",
            mergedAt: "2026-10-01T12:00:00Z",
            headRefOid: SHA_A,
            mergeCommit: { oid: SHA_B },
            statusCheckRollup: [{ __typename: "CheckRun", name: "unit", status: "COMPLETED", conclusion: "FAILURE" }],
          }),
        };
      }
      commitApiCalled = true;
      return { ok: true, stdout: JSON.stringify({ total_count: 1, check_runs: [{ name: "unit", status: "COMPLETED", conclusion: "SUCCESS" }] }) };
    };
    const res = await verifyPrMrState(ref, { exec });
    expect(res).toEqual({ state: "merged", draft: false, ci: "failed" });
    expect(commitApiCalled).toBe(false);
  });

  test("rejects draft and legacy work_in_progress GitLab MRs even if merged with green pipeline", async () => {
    const ref: PrMrRef = {
      kind: "gl",
      repo: "team/repo",
      number: 5,
      url: "http://127.0.0.1:8080/team/repo/-/merge_requests/5",
    };

    const draftRes = await verifyPrMrState(ref, {
      readToken: () => "tok",
      fetchFn: async () =>
        new Response(
          JSON.stringify({ state: "merged", draft: true, work_in_progress: false, head_pipeline: { status: "success" } }),
          { status: 200 },
        ),
    });
    expect(draftRes.draft).toBe(true);
    expect(isPrMrVerifiedMerged(draftRes)).toBe(false);

    const wipRes = await verifyPrMrState(ref, {
      readToken: () => "tok",
      fetchFn: async () =>
        new Response(
          JSON.stringify({ state: "merged", draft: false, work_in_progress: true, head_pipeline: { status: "success" } }),
          { status: 200 },
        ),
    });
    expect(wipRes.draft).toBe(true);
    expect(isPrMrVerifiedMerged(wipRes)).toBe(false);
  });

  test("refuses non-local GitLab hosts and empty/throwing tokens without sending requests", async () => {
    let fetchCalls = 0;
    const fetchFn: FetchLike = async () => {
      fetchCalls++;
      return new Response(JSON.stringify({ state: "merged", draft: false, head_pipeline: { status: "success" } }), {
        status: 200,
      });
    };

    const remoteGl = await verifyPrMrState(
      { kind: "gl", repo: "org/repo", number: 9, url: "https://gitlab.com/org/repo/-/merge_requests/9" },
      { fetchFn, readToken: () => "secret-local-token" },
    );
    expect(remoteGl.state).toBe("unknown");
    expect(remoteGl.ci).toBe("unknown");

    const badUrlGl = await verifyPrMrState(
      { kind: "gl", repo: "org/repo", number: 9, url: "not-a-valid-url" },
      { fetchFn, readToken: () => "secret-local-token" },
    );
    expect(badUrlGl.state).toBe("unknown");

    const emptyTokGl = await verifyPrMrState(
      { kind: "gl", repo: "org/repo", number: 9, url: "http://127.0.0.1:8080/org/repo/-/merge_requests/9" },
      { fetchFn, readToken: () => "   " },
    );
    expect(emptyTokGl.state).toBe("unknown");

    const throwTokGl = await verifyPrMrState(
      { kind: "gl", repo: "org/repo", number: 9, url: "http://127.0.0.1:8080/org/repo/-/merge_requests/9" },
      {
        fetchFn,
        readToken: () => {
          throw new Error("ENOENT");
        },
      },
    );
    expect(throwTokGl.state).toBe("unknown");
    expect(fetchCalls).toBe(0);
  });
});

describe("cleanup edge cases: crossCheckUnsure", () => {
  const baseArgs = {
    verdict: UNSURE,
    name: "rig-github-feature",
    channelId: "ch-100",
    agentStatus: "idle" as string | null,
    busy: false,
    hasOpenAsk: false,
    trackerItems: [] as TrackerCard[],
    texts: [] as string[],
  };

  test("catches verifier exceptions and fails closed to unsure (including downgrading finished)", async () => {
    const throwingVerifier = async () => {
      throw new Error("boom: network timeout");
    };
    const prText = ["Opened https://github.com/org/repo/pull/42"];

    const fromUnsure = await crossCheckUnsure({
      ...baseArgs,
      verdict: UNSURE,
      texts: prText,
      verifyPrMr: throwingVerifier,
    });
    expect(fromUnsure.kind).toBe("unsure");
    expect(fromUnsure.reason).toContain("verifier error");

    const fromFinished = await crossCheckUnsure({
      ...baseArgs,
      verdict: FINISHED,
      texts: prText,
      verifyPrMr: throwingVerifier,
    });
    expect(fromFinished.kind).toBe("unsure");
    expect(fromFinished.reason).toContain("verifier error");
  });

  test("requires ALL mixed GitHub PR + GitLab MR refs to be verified merged + green", async () => {
    const ghRefUrl = "https://github.com/org/repo/pull/101";
    const glRefUrl = "http://127.0.0.1:8080/team/repo/-/merge_requests/202";
    const doneCard: TrackerCard = {
      id: "card-mix",
      s: "done",
      answers: [{ summary: `Mirrored to ${glRefUrl}` }],
    };

    // Both green -> finished
    const bothGreen = await crossCheckUnsure({
      ...baseArgs,
      texts: [`Card: \`card-mix\` PR ${ghRefUrl}`],
      trackerItems: [doneCard],
      verifyPrMr: async () => MERGED_GREEN,
    });
    expect(bothGreen.kind).toBe("finished");

    // GitHub green, GitLab MR failing CI -> unsure (overrides done card!)
    const glFailed = await crossCheckUnsure({
      ...baseArgs,
      texts: [`Card: \`card-mix\` PR ${ghRefUrl}`],
      trackerItems: [doneCard],
      verifyPrMr: async (ref) =>
        ref.kind === "gh" ? MERGED_GREEN : { state: "merged", draft: false, ci: "failed" },
    });
    expect(glFailed.kind).toBe("unsure");
    expect(glFailed.reason).toContain("MR #202");

    // GitLab green, GitHub PR closed-unmerged -> unsure
    const ghClosed = await crossCheckUnsure({
      ...baseArgs,
      texts: [`Card: \`card-mix\` PR ${ghRefUrl}`],
      trackerItems: [doneCard],
      verifyPrMr: async (ref) =>
        ref.kind === "gl" ? MERGED_GREEN : { state: "closed", draft: false, ci: "green" },
    });
    expect(ghClosed.kind).toBe("unsure");
    expect(ghClosed.reason).toContain("PR #101");
  });

  test("deduplicates identical PR refs across text, card answers, slug, and branchPrMrRefs", async () => {
    let verifierCalls = 0;
    const url = "https://github.com/org/repo/pull/77";
    const res = await crossCheckUnsure({
      ...baseArgs,
      name: "finish-pr-77",
      remoteUrl: "git@github.com:org/repo.git",
      texts: [`Card: \`c-77\` ${url}`],
      trackerItems: [{ id: "c-77", s: "done", answers: { pr: url } }],
      branchPrMrRefs: [{ kind: "gh", repo: "ORG/REPO", number: 77, url }],
      verifyPrMr: async () => {
        verifierCalls++;
        return MERGED_GREEN;
      },
    });
    expect(res.kind).toBe("finished");
    expect(verifierCalls).toBe(1);
  });

  test("finished verdict passes through when safe/verified and downgrades on any hold", async () => {
    // Pass-through with no refs
    const passNoRefs = await crossCheckUnsure({ ...baseArgs, verdict: FINISHED });
    expect(passNoRefs).toEqual(FINISHED);

    // Pass-through with verified merged+green PR
    const passVerified = await crossCheckUnsure({
      ...baseArgs,
      verdict: FINISHED,
      texts: ["https://github.com/org/repo/pull/88"],
      verifyPrMr: async () => MERGED_GREEN,
    });
    expect(passVerified).toEqual(FINISHED);

    // Downgrade on busy: true
    expect((await crossCheckUnsure({ ...baseArgs, verdict: FINISHED, busy: true })).kind).toBe("unsure");

    // Downgrade on hasOpenAsk: true
    expect((await crossCheckUnsure({ ...baseArgs, verdict: FINISHED, hasOpenAsk: true })).kind).toBe("unsure");

    // Downgrade on agentStatus working / blocked
    expect((await crossCheckUnsure({ ...baseArgs, verdict: FINISHED, agentStatus: "working" })).kind).toBe("unsure");
    expect((await crossCheckUnsure({ ...baseArgs, verdict: FINISHED, agentStatus: "blocked" })).kind).toBe("unsure");

    // Downgrade on open tracker card matched via message card ID
    const openCardDowngrade = await crossCheckUnsure({
      ...baseArgs,
      verdict: FINISHED,
      texts: ["Card: `live-card-1`"],
      trackerItems: [{ id: "live-card-1", s: "in_progress", job: "other-pane" }],
    });
    expect(openCardDowngrade.kind).toBe("unsure");

    // Downgrade on branchLookupFailed
    expect((await crossCheckUnsure({ ...baseArgs, verdict: FINISHED, branchLookupFailed: true })).kind).toBe("unsure");

    // Downgrade on draft / open / closed-unmerged / pending / missing / failed CI
    const badChecks: PrMrCheck[] = [
      { state: "merged", draft: true, ci: "green" },
      { state: "open", draft: false, ci: "green" },
      { state: "closed", draft: false, ci: "green" },
      { state: "merged", draft: false, ci: "pending" },
      { state: "merged", draft: false, ci: "missing" },
      { state: "merged", draft: false, ci: "failed" },
    ];
    for (const check of badChecks) {
      const r = await crossCheckUnsure({
        ...baseArgs,
        verdict: FINISHED,
        texts: ["https://github.com/org/repo/pull/89"],
        verifyPrMr: async () => check,
      });
      expect(r.kind).toBe("unsure");
    }

    // Protected name upgrades finished -> protected
    const prot = await crossCheckUnsure({ ...baseArgs, verdict: FINISHED, name: "rig-github-firstmate" });
    expect(prot.kind).toBe("protected");

    // Active / protected verdicts short-circuit without calling verifier
    let called = false;
    const act = await crossCheckUnsure({
      ...baseArgs,
      verdict: { kind: "active", reason: "recent" },
      texts: ["https://github.com/org/repo/pull/90"],
      verifyPrMr: async () => {
        called = true;
        return MERGED_GREEN;
      },
    });
    expect(act.kind).toBe("active");
    expect(called).toBe(false);
  });
});
