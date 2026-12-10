import { describe, expect, test } from "bun:test";
import { asksOwner, classify, crossCheckUnsure, dueForAsk, extractPrMrRefs, hasCaveat, inferPrMrFromSlug, matchTrackerItems, paneBusy, percentile, sessionEnded, trackerOpen } from "../../src/channels/cleanup.ts";

const H = 3_600_000;
const base = { name: "rig-github-x", idleMs: 30 * H, thresholdMs: 24 * H, lastFromOwner: false, lastText: "Done. Report posted.", agentStatus: "idle", busy: false, ended: true };
const info = (fg: string[]) => JSON.stringify({ result: { process_info: { shell_pid: 100, foreground_processes: fg.map((name) => ({ name })) } } });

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
  test("paneBusy", () => {
    const ps = ["100 1 bash /usr/bin/bash", "200 100 omp omp", "300 200 python3 /usr/bin/python3 ~/.local/share/omp-integrations/jev-browser/bridge.py mcp", "301 200 node-MainThread node /x/context-mode/server.bundle.mjs"].join("\n");
    expect(paneBusy(info(["bash", "omp"]), ps)).toBe(false);
    expect(paneBusy(info(["bash", "omp"]), `${ps}\n400 200 bash bash -c yt-dlp foo`)).toBe(true);
    expect(paneBusy(info(["bash", "longjob"]), ps)).toBe(true);
    expect(paneBusy(info(["bash"]), "100 1 bash bash\n500 100 sleep sleep 100")).toBe(true);
    expect(paneBusy("not json", ps)).toBe(true);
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
  test("matchTrackerItems and extractPrMrRefs", () => {
    const items = [
      { id: "c-done", s: "done", job: "wB:p10", n: "https://github.com/org/repo/pull/42" },
      { id: "c-destroyed", s: "destroyed", q: "https://discord.com/channels/1/999/1" },
      { id: "c-open", s: "running", job: "wB:p20" },
    ];
    expect(matchTrackerItems(items, { slug: "rig-github-x", channelId: "111", paneId: "wB:p10" }).allDone).toBe(true);
    expect(matchTrackerItems(items, { slug: "rig-github-y", channelId: "999" }).allDone).toBe(true);
    expect(matchTrackerItems(items, { slug: "rig-github-z", channelId: "222", paneId: "wB:p20" }).anyOpen).toBe(true);
    const refs = extractPrMrRefs([
      "Opened https://github.com/org/repo/pull/42 and duplicate https://github.com/org/repo/pull/42",
      "GitLab MR: http://127.0.0.1:8080/root/omp-discord-bot/-/merge_requests/17",
    ]);
    expect(refs).toHaveLength(2);
    expect(refs[0]).toMatchObject({ kind: "gh", repo: "org/repo", number: 42 });
    expect(refs[1]).toMatchObject({ kind: "gl", repo: "root/omp-discord-bot", number: 17 });
  });
  test("crossCheckUnsure: done card -> finished, merged PR/MR -> finished, open card/ask/protected -> kept", async () => {
    const unsure = { kind: "unsure" as const, reason: "no readable final message" };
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
    expect(doneCard.reason).toContain("cross-check");

    const mergedPr = await crossCheckUnsure({
      verdict: { kind: "unsure", reason: "a process still runs in the tab" },
      name: "rig-github-fix-b",
      channelId: "1002",
      agentStatus: "idle",
      hasOpenAsk: false,
      trackerItems: [],
      texts: ["Merged https://github.com/org/repo/pull/99"],
      fetchPrMr: async () => "merged",
    });
    expect(mergedPr.kind).toBe("finished");
    expect(mergedPr.reason).toContain("merged");

    const openPr = await crossCheckUnsure({
      verdict: unsure,
      name: "rig-github-fix-c",
      channelId: "1003",
      agentStatus: "idle",
      hasOpenAsk: false,
      trackerItems: [],
      texts: ["Opened https://github.com/org/repo/pull/100"],
      fetchPrMr: async () => "open",
    });
    expect(openPr.kind).toBe("unsure");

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
      fetchPrMr: async () => "merged",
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

    // P1 regression: numeric pane prefix and slug prefix must not collide
    expect(matchTrackerItems([{ id: "fix-a", s: "done", job: "wB:p10" }], { slug: "rig-github-other", channelId: "9999", paneId: "wB:p1" }).matched).toHaveLength(0);
    expect(matchTrackerItems([{ id: "rig-github-fix-a", s: "done" }], { slug: "rig-github-fix", channelId: "9999" }).matched).toHaveLength(0);

    // P3: working/blocked agent safety hold
    const workingHold = await crossCheckUnsure({
      verdict: { kind: "unsure", reason: "agent is working" },
      name: "rig-github-fix-w",
      channelId: "1007",
      paneId: "wB:p7",
      agentStatus: "working",
      hasOpenAsk: false,
      trackerItems: [{ id: "fix-w", s: "done", job: "wB:p7" }],
      texts: ["Merged https://github.com/org/repo/pull/107"],
      fetchPrMr: async () => "merged",
    });
    expect(workingHold.kind).toBe("unsure");

    // P3: fail closed on unknown or mixed PR states
    const unknownPr = await crossCheckUnsure({
      verdict: unsure,
      name: "rig-github-fix-u",
      channelId: "1008",
      agentStatus: "idle",
      hasOpenAsk: false,
      trackerItems: [],
      texts: ["https://github.com/org/repo/pull/108"],
      fetchPrMr: async () => "unknown",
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
      fetchPrMr: async (ref) => (ref.number === 109 ? "merged" : "open"),
    });
    expect(mixedPr.kind).toBe("unsure");

    expect(inferPrMrFromSlug("🤖-finish-pr-420", "git@github.com:owner/vertex-research-public.git")).toMatchObject({
      kind: "gh",
      repo: "owner/vertex-research-public",
      number: 420,
    });
    expect(inferPrMrFromSlug("🤖-pr411-finish", "http://127.0.0.1:8080/root/omp-discord-bot.git")).toMatchObject({
      kind: "gl",
      repo: "root/omp-discord-bot",
      number: 411,
    });
    expect(inferPrMrFromSlug("🤖-openbb-iv-caveat", "git@github.com:org/repo.git")).toBeNull();
  });
});
