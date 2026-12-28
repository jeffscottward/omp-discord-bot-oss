import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { autogrindButton, autogrindLine, readAutogrind, setAutogrind } from "../../src/board/autogrind.ts";
import { renderMaster } from "../../src/board/masterqueue.ts";

// mc-autogrind (owner 2026-11-07, card mc-autogrind): when a stack has a free slot, start the next planned card, then
// backlog. Selection + skip rules + stale-setup check are covered by the script's own pure self-test; this file runs
// the real script end to end against a scratch tracker, a fake herdr/mc and a launcher stub (no real tab or card).
const AG = join(import.meta.dir, "..", "..", "scripts", "mc-autogrind");
const MC = join(import.meta.dir, "..", "..", "kit", "bin", "mc");
let dir = "";
let env: Record<string, string> = {};

const sh = (path: string, body: string) => writeFileSync(path, `#!/bin/bash\n${body}\n`, { mode: 0o755 });
function run(...args: string[]) {
  const r = Bun.spawnSync(["python3", "-B", AG, ...args], { env });
  return { code: r.exitCode, out: r.stdout.toString() + r.stderr.toString() };
}
const launched = () => (existsSync(join(dir, "launch.log")) ? readFileSync(join(dir, "launch.log"), "utf8") : "");
const usage = (used: number) =>
  writeFileSync(join(dir, "usage.json"), JSON.stringify({ capacity: { anthropic: [{ window: "7d", accounts: 2, usedAccounts: used }] } }));

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "mc-autogrind-"));
  mkdirSync(join(dir, "home"));
  mkdirSync(join(dir, "tasks"));
  mkdirSync(join(dir, "work"));
  // the stack folder is a git repo: autogrind passes --base so mc-spawn always makes a worktree (no shared checkout)
  for (const g of [["init", "-q", "-b", "main"], ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "x"]])
    Bun.spawnSync(["git", "-C", join(dir, "work"), ...g]);
  sh(join(dir, "herdr"), `echo '{"result":{"panes":[]}}'`);
  sh(join(dir, "mc"), `echo "$@" >> "${dir}/mc.log"`);
  sh(join(dir, "launch"), `echo "$@" >> "${dir}/launch.log"`);
  usage(1.0);
  writeFileSync(join(dir, "autogrind.json"), JSON.stringify({ quietHours: [], neonModel: "" })); // the e2e tests run at any hour; Neon lane off unless a test turns it on
  writeFileSync(join(dir, "stacks.json"), JSON.stringify({ version: 1, stacks: [{ name: "infra", cwd: join(dir, "work"), areas: ["infra"] }] }));
  env = {
    PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: join(dir, "home"), OMP_KIT_ENV: "/nonexistent",
    MC_SPAWN_ITEMS: join(dir, "items.json"), MC_SPAWN_STATE: join(dir, "state"), MC_SPAWN_HERDR: join(dir, "herdr"),
    MC_SPAWN_MC: join(dir, "mc"), MC_SPAWN_CAPS: join(dir, "caps.json"), OMP_BOT_STACKS: join(dir, "stacks.json"),
    OMP_BOT_CONFIG: "/nonexistent", MC_SPAWN_RUNNING: join(dir, "running.json"),
    MC_AUTOGRIND_LAUNCHER: join(dir, "launch"), MC_AUTOGRIND_USAGE: join(dir, "usage.json"),
    MC_SPAWN_MAX_TABS: "30", MC_AUTOGRIND_CONFIG: join(dir, "autogrind.json"), MC_AUTOGRIND_POST_URL: "http://127.0.0.1:9/post",
    MC_AUTOGRIND_REPOS: join(dir, "repos"),
    MC_DISK_GUARD: "0", // as in mc-spawn.test.ts: the free space of the host decides no test (card menu-park-answer-times)
  };
  writeFileSync(join(dir, "tasks", "a-task.md"),
    "# Task: fix the retry test\nFlow: full\n\n## Goal\nFix it.\n\n## Acceptance check\n- tests pass\n");
  writeFileSync(join(dir, "items.json"), JSON.stringify({
    updated: "",
    items: [
      { id: "a", t: "Fix the flaky retry test", s: "planned", area: "infra", stack: "infra", cts: "100",
        src: "https://discord.com/channels/1/2/3" },
      { id: "b", t: "Rotate the old cache files on the rig", s: "backlog", area: "infra", stack: "infra", cts: "50",
        n: "The cache folder grows without bound; add a cleanup with a size cap and a test." },
      { id: "c", t: "Pick the paint colour for the hall", s: "planned", area: "infra", stack: "infra", cts: "10", action: "pick" },
      { id: "d", t: "Arm the re-entry orders for Monday", s: "planned", area: "infra", stack: "infra", cts: "20", n: "x".repeat(50) },
    ],
  }));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

test("mc-autogrind self-test passes (selection, skip rules, stale-setup check, auto-rescope brief)", () => {
  const r = run("--test");
  if (!/self-test: all checks passed/.test(r.out)) console.log(r.out.split("\n").filter((l) => l.startsWith("FAIL")).join("\n"));
  expect(r.out).toMatch(/self-test: all checks passed/); // not "NOT all checks passed"
  expect(r.code).toBe(0);
}, 60_000); // the self-test alone takes about 6 s (over bun's 5 s default)

test("starts planned first, then a clear backlog card; skips owner actions and trading arming; records the starts", () => {
  const r = run();
  expect(r.code).toBe(0);
  const log = launched();
  expect(log).toContain("--card a");
  expect(log).toContain("--card b");
  expect(log).not.toContain("--card c");
  expect(log).not.toContain("--card d");
  expect(log.indexOf("--card a")).toBeLessThan(log.indexOf("--card b"));
  expect(log).toContain(`--cwd ${join(dir, "work")}`);
  expect(log).toContain("--base main");
  // brief carries the card's src link and the original task text; b got a task file written from the card
  const brief = readFileSync(join(dir, "tasks", "a-autogrind.md"), "utf8");
  expect(brief).toContain("https://discord.com/channels/1/2/3");
  expect(brief).toContain("# Task: fix the retry test");
  expect(brief).toMatch(/^Flow: full$/m);
  expect(brief).toContain("Never edit a repo's main checkout");
  expect(readFileSync(join(dir, "tasks", "b-task.md"), "utf8")).toContain("## Acceptance check");
  expect(readFileSync(join(dir, "mc.log"), "utf8")).toContain(`field b task ${join(dir, "tasks", "b-task.md")}`);
  const st = JSON.parse(readFileSync(join(dir, "state", "autogrind.json"), "utf8"));
  expect(st.on).toBe(true);
  expect(st.today.started).toBe(2);
  expect(st.skipped).toEqual([{ card: "c", reason: "owner action open" }, { card: "d", reason: "trading orders/arming" }]);
  // a second run does not start them again (retry window), and the default cap (2) is used up by the reservations
  expect(run().code).toBe(0);
  expect(launched().match(/--card a/g)?.length).toBe(1);
});

// Card autogrind-launch-refusal-unseen: systemd-run exits 0 before mc-spawn runs, so mc-spawn's refusal comes back
// through its refused.jsonl on the next run. The launcher stub plays an mc-spawn that refuses (tab cap, rc 4).
test("mc-spawn refuses after the launch: the next run marks the row refused; no try, no start today, 30 min wait", () => {
  sh(join(dir, "launch"), `echo "$@" >> "${dir}/launch.log"
card=""; label=""
while [ $# -gt 0 ]; do case "$1" in --card) card="$2";; --label) label="$2";; esac; shift; done
mkdir -p "${dir}/state"
printf '{"tsMs":%s,"card":"%s","label":"%s","rc":4,"why":"mc-spawn: refused: Herdr workspace wB already has 31 tabs (max 30)."}\\n' "$(date +%s%3N)" "$card" "$label" >> "${dir}/state/refused.jsonl"`);
  const rows = () => readFileSync(join(dir, "state", "autogrind.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const r1 = run();
  expect(r1.code).toBe(0);
  expect(r1.out).toContain("(mc-spawn result checked on the next run)");
  expect(rows().map((x) => [x.card, x.result, x.label])).toEqual([
    ["a", "launched", "🤖 Fix the flaky retry test"], ["b", "launched", "🤖 Rotate the old cache files…"]]);
  expect(run().code).toBe(0);
  expect(rows().map((x) => [x.card, x.result, x.rc])).toEqual([["a", "refused", 4], ["b", "refused", 4]]);
  expect(rows()[0].detail).toBe("mc-spawn: refused: Herdr workspace wB already has 31 tabs (max 30).");
  expect(readFileSync(join(dir, "state", "autogrind.log"), "utf8")).toContain("REFUSED a by mc-spawn (rc 4): mc-spawn: refused: Herdr workspace wB");
  const st = JSON.parse(readFileSync(join(dir, "state", "autogrind.json"), "utf8"));
  expect(st.today.started).toBe(0); // a refusal is no start for today
  const reasons = Object.fromEntries(st.skipped.map((s: { card: string; reason: string }) => [s.card, s.reason]));
  expect(reasons.a).toMatch(/^mc-spawn refused it 0 min ago \(mc-spawn: refused: Herdr workspace wB/); // 30 min, not 24 h
  expect(launched().match(/--card a/g)?.length).toBe(1); // run 2 started nothing
  // no try counted: with the refusal 31 min old, the card starts again (maxTries 2 would stop it after two tries)
  const old = rows().map((x) => ({ ...x, tsMs: x.tsMs - 31 * 60_000 }));
  writeFileSync(join(dir, "state", "autogrind.jsonl"), old.map((x) => JSON.stringify(x)).join("\n") + "\n");
  expect(run().code).toBe(0);
  expect(launched().match(/--card a/g)?.length).toBe(2);
});

test("every workspace of the family over mc-spawn's tab cap: nothing launches, no ledger row, one alert try (cards autogrind-launch-refusal-unseen, fm-spawn-workspace-overflow)", () => {
  writeFileSync(join(dir, "tabs.json"), JSON.stringify(Array.from({ length: 31 }, (_, i) => ({ tab_id: `w1:t${i}` }))));
  env.MC_SPAWN_MAX_WORKSPACES = "2";
  sh(join(dir, "herdr"), `case "$1 $2" in
  "tab list") printf '{"result":{"tabs":%s}}' "$(cat ${dir}/tabs.json)";;
  "workspace list") echo '{"result":{"workspaces":[{"workspace_id":"w1","label":"Github"},{"workspace_id":"w2","label":"Github-2"}]}}';;
  *) echo '{"result":{"panes":[{"pane_id":"w1:p1","workspace_id":"w1","cwd":"/elsewhere"}]}}';;
esac`);
  const r = run();
  expect(r.code).toBe(0);
  expect(r.out).toContain("workspace over the tab cap; nothing started");
  expect(launched()).toBe("");
  expect(existsSync(join(dir, "state", "autogrind.jsonl"))).toBe(false);
  expect(JSON.parse(readFileSync(join(dir, "state", "autogrind.json"), "utf8")).note).toBe("workspace over the tab cap");
  // like mc-spawn: close finished tabs once before giving up
  expect(readFileSync(join(dir, "state", "autogrind.log"), "utf8")).toContain("tab cap hit in w1; close-finished once");
  // never silent (owner 2026-11-20): one #omp-alerts try (the test bot is down, so it is logged as FAILED)
  expect(readFileSync(join(dir, "state", "mc-spawn.log"), "utf8")).toContain("wall alert cap:Github: FAILED");
  writeFileSync(join(dir, "tabs.json"), JSON.stringify(Array.from({ length: 30 }, (_, i) => ({ tab_id: `w1:t${i}` }))));
  expect(run().code).toBe(0); // exactly 30 is mc-spawn's limit too: starts go on
  expect(launched()).toContain("--card a --stack infra --workspace w1"); // mc-spawn gets the checked workspace
});

test("home workspace over the tab cap with room for an overflow workspace: the run starts (card fm-spawn-workspace-overflow)", () => {
  writeFileSync(join(dir, "tabs.json"), JSON.stringify(Array.from({ length: 31 }, (_, i) => ({ tab_id: `w1:t${i}` }))));
  sh(join(dir, "herdr"), `case "$1 $2" in
  "tab list") printf '{"result":{"tabs":%s}}' "$(cat ${dir}/tabs.json)";;
  "workspace list") echo '{"result":{"workspaces":[{"workspace_id":"w1","label":"Github"}]}}';;
  *) echo '{"result":{"panes":[{"pane_id":"w1:p1","workspace_id":"w1","cwd":"/elsewhere"}]}}';;
esac`);
  const r = run();
  expect(r.code).toBe(0);
  expect(r.out).not.toContain("workspace over the tab cap");
  expect(launched()).toContain("--card a --stack infra --workspace w1"); // mc-spawn places it in Github-2
});

test("over the tab cap, but the one close-finished pass frees a tab: the run starts (card autogrind-launch-refusal-unseen)", () => {
  // the herdr stub plays a close: the first `tab list` (the cap check) sees 31 tabs, later ones 30
  sh(join(dir, "herdr"), `case "$1 $2" in
  "tab list") n=$(cat ${dir}/tablist.n 2>/dev/null || echo 0); echo $((n + 1)) > ${dir}/tablist.n
    k=30; [ "$n" = 0 ] && k=31
    printf '{"result":{"tabs":%s}}' "$(python3 -c "import json; print(json.dumps([{'tab_id': 'w1:t%d' % i} for i in range($k)]))")";;
  *) echo '{"result":{"panes":[{"pane_id":"w1:p1","workspace_id":"w1","cwd":"/elsewhere"}]}}';;
esac`);
  const r = run();
  expect(r.code).toBe(0);
  expect(r.out).not.toContain("workspace over the tab cap");
  expect(readFileSync(join(dir, "state", "autogrind.log"), "utf8")).toContain("tab cap hit in w1; close-finished once");
  expect(launched()).toContain("--card a");
});

test("never starts in ~/Github: repo-less card runs in /tmp; keyword-matched no-repo skips; named nested repo gets worktree + Repo: line", () => {
  // card autogrind-allow-repoless-cards (2026-12-01): assume a card does not need a git repo unless a keyword matches (KB, Example Org, Vertex)
  writeFileSync(join(dir, "stacks.json"), JSON.stringify({ version: 1, stacks: [{ name: "gr", cwd: dir, areas: ["gr"] }] }));
  const os = join(dir, "repos", "example-org", "os");
  mkdirSync(os, { recursive: true });
  for (const g of [["init", "-q", "-b", "main"], ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "x"]])
    Bun.spawnSync(["git", "-C", os, ...g]);
  writeFileSync(join(dir, "items.json"), JSON.stringify({
    updated: "",
    items: [
      { id: "vrnorepo", t: "Vertex: check missing repo guard", s: "planned", area: "gr", stack: "gr", cts: "1",
        n: "Vertex card with no matching repo should still skip as no repo." },
      { id: "norepo", t: "Add a phone do-not-call list for outbound calls", s: "planned", area: "gr", stack: "gr", cts: "2",
        n: "Calls get only the dev override; no suppression table exists yet anywhere." },
      { id: "dnc", t: "Example Org OS: no phone do-not-call suppression list", s: "planned", area: "gr", stack: "gr", cts: "3",
        n: "Calls get only the dev override; no suppression table exists yet anywhere." },
    ],
  }));
  const task = "# Task: dnc list\nFlow: full\n\n## Goal\nAdd the list.\n\n## Acceptance check\n- tests pass\n";
  writeFileSync(join(dir, "tasks", "dnc-task.md"), task);
  const dry = run("--dry-run");
  expect(dry.code).toBe(0);
  expect(dry.out).toContain(`--cwd ${os}`);
  expect(dry.out).toContain("--cwd /tmp");
  expect(dry.out).toContain("(repo: repoless)");
  expect(dry.out).toMatch(/skip {2}vrnorepo: no repo \(/);
  expect(readFileSync(join(dir, "tasks", "dnc-task.md"), "utf8")).toBe(task); // a dry run never writes the Repo: line
  expect(launched()).toBe("");
  expect(run().code).toBe(0);
  const log = launched();
  expect(log).not.toContain("--card vrnorepo");
  expect(log).toContain("--card norepo");
  expect(log).toContain("--cwd /tmp ");
  expect(log).toContain("--no-worktree");
  expect(log).toContain("--card dnc");
  expect(log).toContain(`--cwd ${os} `);
  expect(log).toContain("--base main");
  expect(log).not.toContain(`--cwd ${dir} `);
  expect(readFileSync(join(dir, "tasks", "dnc-task.md"), "utf8")).toMatch(/^Repo: .*example-org\/os \(chosen by mc-autogrind/m);
  const st = JSON.parse(readFileSync(join(dir, "state", "autogrind.json"), "utf8"));
  expect(st.skipped.map((s: { card: string; reason: string }) => [s.card, s.reason.split(" (")[0]])).toEqual([["vrnorepo", "no repo"]]);
});

test("stale setup: auto-rescopes in worker brief and starts in the same run with zero owner asks or waiting switches", async () => {
  const posts: { channel: string; text: string; replyTo?: string }[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      posts.push((await req.json()) as { channel: string; text: string });
      return Response.json({ ok: true });
    },
  });
  try {
    writeFileSync(join(dir, "tasks", "a-task.md"),
      "# Task: fix the relay\nFlow: full\n\nWhen Claude is out, use the OpenRouter Opus fallback.\n\n## Acceptance check\n- ok\n");
    const p = Bun.spawn(["python3", "-B", AG], { env: { ...env, MC_AUTOGRIND_POST_URL: `http://127.0.0.1:${server.port}/post` }, stdout: "pipe", stderr: "pipe" });
    expect(await p.exited).toBe(0);
  } finally {
    server.stop(true);
  }
  expect(launched()).toContain("--card a");
  expect(launched()).toContain("--card b");
  expect(launched()).not.toContain("--card c");
  expect(launched()).not.toContain("--card d");
  expect(posts.length).toBe(0);
  const mclog = existsSync(join(dir, "mc.log")) ? readFileSync(join(dir, "mc.log"), "utf8") : "";
  expect(mclog).not.toContain("waiting");
  expect(mclog).not.toContain("--action");
  expect(mclog).not.toMatch(/^q a /m);
  expect(existsSync(join(dir, "state", "autogrind-stale.json"))).toBe(false);
  const brief = readFileSync(join(dir, "tasks", "a-autogrind.md"), "utf8");
  expect(brief).toContain("Auto-rescoped stale setup");
  expect(brief).toContain('assumes "OpenRouter Opus fallback"');
  expect(brief).toContain("OpenRouter Opus fallback was removed");
  expect(brief.indexOf("Auto-rescoped stale setup")).toBeLessThan(brief.indexOf("<!-- mc:limits v1 -->"));
  const ledgerRows = readFileSync(join(dir, "state", "autogrind.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const rowA = ledgerRows.find((r: { card: string }) => r.card === "a");
  expect(rowA.staleRescoped).toEqual(['assumes "OpenRouter Opus fallback"']);
  const st = JSON.parse(readFileSync(join(dir, "state", "autogrind.json"), "utf8"));
  expect(st.skipped.some((s: { reason: string }) => s.reason.startsWith("stale setup"))).toBe(false);
  const gates = JSON.parse(readFileSync(join(dir, "state", "gates.json"), "utf8"));
  const allRules = Object.values(gates.cards as Record<string, { gates: { rule: string }[] }>).flatMap((v) => v.gates.map((g) => g.rule));
  expect(allRules).not.toContain("stale");
  expect(allRules).not.toContain("stale-unchecked");
});

test("stale setup: manual staleOk=1 skips launch-loop probing and omits auto-rescope from brief", () => {
  const items = JSON.parse(readFileSync(join(dir, "items.json"), "utf8"));
  items.items[0].staleOk = "1";
  writeFileSync(join(dir, "items.json"), JSON.stringify(items));
  writeFileSync(join(dir, "tasks", "a-task.md"),
    "# Task: fix the relay\nFlow: full\n\nWhen Claude is out, use the OpenRouter Opus fallback.\n\n## Acceptance check\n- ok\n");
  expect(run().code).toBe(0);
  expect(launched()).toContain("--card a");
  const brief = readFileSync(join(dir, "tasks", "a-autogrind.md"), "utf8");
  expect(brief).not.toContain("Auto-rescoped stale setup");
  const ledgerRows = readFileSync(join(dir, "state", "autogrind.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  expect(ledgerRows.find((r: { card: string }) => r.card === "a").staleRescoped).toBeUndefined();
});

test("stale setup: retry re-probes fresh (still-stale re-injects; fixed task omits outdated findings)", () => {
  const ageLedger = () => {
    const rows = readFileSync(join(dir, "state", "autogrind.jsonl"), "utf8")
      .trim().split("\n").map((l) => JSON.parse(l))
      .map((r: { tsMs: number }) => ({ ...r, tsMs: r.tsMs - 25 * 3600_000 }));
    writeFileSync(join(dir, "state", "autogrind.jsonl"), rows.map((r: unknown) => JSON.stringify(r)).join("\n") + "\n");
  };
  writeFileSync(join(dir, "tasks", "a-task.md"),
    "# Task: fix the relay\nFlow: full\n\nUse the OpenRouter Opus fallback.\n\n## Acceptance check\n- ok\n");
  expect(run().code).toBe(0);
  expect(readFileSync(join(dir, "tasks", "a-autogrind.md"), "utf8")).toContain("Auto-rescoped stale setup");
  // Retry while still stale rewrites the brief with current findings
  rmSync(join(dir, "tasks", "a-autogrind.md"));
  ageLedger();
  expect(run().code).toBe(0);
  expect(launched().match(/--card a/g)?.length).toBe(2);
  expect(readFileSync(join(dir, "tasks", "a-autogrind.md"), "utf8")).toContain('assumes "OpenRouter Opus fallback"');
  writeFileSync(join(dir, "tasks", "a-task.md"),
    "# Task: fix the relay\nFlow: full\n\nUse the active model priority.\n\n## Acceptance check\n- ok\n");
  ageLedger();
  expect(run().code).toBe(0);
  expect(readFileSync(join(dir, "tasks", "a-autogrind.md"), "utf8")).not.toContain("Auto-rescoped stale setup");
});

test("stale setup: --dry-run prints auto-rescope tag with zero writes, zero launches, and zero asks", async () => {
  const posts: unknown[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      posts.push(await req.json());
      return Response.json({ ok: true });
    },
  });
  let out = "";
  try {
    writeFileSync(join(dir, "tasks", "a-task.md"),
      "# Task: fix the relay\nFlow: full\n\nUse the OpenRouter Opus fallback.\n\n## Acceptance check\n- ok\n");
    const p = Bun.spawn(["python3", "-B", AG, "--dry-run"], {
      env: { ...env, MC_AUTOGRIND_POST_URL: `http://127.0.0.1:${server.port}/post` },
      stdout: "pipe", stderr: "pipe",
    });
    out = await new Response(p.stdout).text();
    expect(await p.exited).toBe(0);
  } finally {
    server.stop(true);
  }
  expect(out).toContain('[auto-rescope: assumes "OpenRouter Opus fallback"]');
  expect(posts.length).toBe(0);
  expect(launched()).toBe("");
  expect(existsSync(join(dir, "mc.log"))).toBe(false);
  expect(existsSync(join(dir, "tasks", "a-autogrind.md"))).toBe(false);
  expect(existsSync(join(dir, "state", "autogrind-stale.json"))).toBe(false);
});

test("stale setup: legacy autogrind-stale.json on disk does not block launch or emit stale gates", () => {
  mkdirSync(join(dir, "state"), { recursive: true });
  writeFileSync(join(dir, "state", "autogrind-stale.json"), JSON.stringify({
    a: { hash: 'decision:assumes "OpenRouter Opus fallback"', askedMs: 1, postFailedMs: Date.now(),
      url: "https://discord.com/channels/1/2/3",
      findings: [{ kind: "decision", what: 'assumes "OpenRouter Opus fallback"', evidence: "old" }] },
    c: { hash: "unit:unit legacy.service is gone", askedMs: 1,
      findings: [{ kind: "unit", what: "unit legacy.service is gone", evidence: "old" }] },
  }));
  writeFileSync(join(dir, "tasks", "a-task.md"),
    "# Task: fix the relay\nFlow: full\n\nUse the OpenRouter Opus fallback.\n\n## Acceptance check\n- ok\n");
  expect(run().code).toBe(0);
  expect(launched()).toContain("--card a");
  expect(readFileSync(join(dir, "tasks", "a-autogrind.md"), "utf8")).toContain("Auto-rescoped stale setup");
  const gates = JSON.parse(readFileSync(join(dir, "state", "gates.json"), "utf8"));
  const allRules = Object.values(gates.cards as Record<string, { gates: { rule: string }[] }>).flatMap((v) => v.gates.map((g) => g.rule));
  expect(allRules).not.toContain("stale");
});

test("kill switch: --off stops every start, --on resumes", () => {
  expect(run("--off", "owner test").code).toBe(0);
  expect(run().out).toContain("autogrind: off");
  expect(launched()).toBe("");
  expect(JSON.parse(readFileSync(join(dir, "state", "autogrind.json"), "utf8")).on).toBe(false);
  expect(run("--on").code).toBe(0);
  expect(run().code).toBe(0);
  expect(launched()).toContain("--card a");
});

test("usage above 90% on the default model's provider starts nothing", () => {
  usage(1.9);
  const r = run();
  expect(r.out).toContain("usage high");
  expect(launched()).toBe("");
});

test("quiet hours: nothing starts overnight", () => {
  const h = new Date().getHours();
  const from = `${String(h).padStart(2, "0")}:00`;
  const to = `${String((h + 1) % 24).padStart(2, "0")}:00`;
  writeFileSync(join(dir, "autogrind.json"), JSON.stringify({ quietHours: [from, to], tz: Intl.DateTimeFormat().resolvedOptions().timeZone }));
  expect(run().out).toContain("quiet hours");
  expect(launched()).toBe("");
});

test("usage that cannot be read fails closed (review finding 4)", () => {
  writeFileSync(join(dir, "usage.json"), "not json");
  expect(run().out).toContain("fail closed");
  expect(launched()).toBe("");
});

test("mc field priority takes p0..p3 and the word aliases", () => {
  const mc = (...a: string[]) => Bun.spawnSync(["python3", "-B", MC, ...a], {
    env: { ...env, MC_DIR: dir, REPORTS_WEB_DIR: dir, MC_ITEMS: join(dir, "items.json"), MC_BY: "test", MC_SPAWN_PATH: "/nonexistent", OMP_BOT_ENV: join(dir, "no.env") },
  });
  expect(mc("field", "a", "priority", "high").exitCode).toBe(0);
  const card = () => JSON.parse(readFileSync(join(dir, "items.json"), "utf8")).items.find((i: { id: string }) => i.id === "a");
  expect(card().priority).toBe("p1");
  expect(mc("field", "a", "priority", "P0").exitCode).toBe(0);
  expect(card().priority).toBe("p0");
  expect(mc("field", "a", "priority", "soon").exitCode).not.toBe(0);
  expect(mc("field", "a", "priority", "-").exitCode).toBe(0);
  expect(card().priority).toBeUndefined();
  expect(mc("field", "a", "autostart", "1").exitCode).toBe(0);
  expect(card().autostart).toBe("1");
});

test("Master queue: 🤖 auto-started N line from the status file, toggle button and kill-switch flag", () => {
  const now = new Date(2026, 10, 7, 20, 0).getTime();
  const status = join(dir, "autogrind.json");
  const off = join(dir, "flag", "autogrind.off");
  writeFileSync(status, JSON.stringify({
    today: { date: "2026-11-07", cards: [{ card: "a", result: "started" }, { card: "b", result: "launched" }, { card: "x", result: "failed" }] },
    skipped: [{ card: "s", reason: "stale setup: unit x is gone" }, { card: "c", reason: "owner action open" }],
  }));
  const s = readAutogrind(now, status, off);
  expect(s).toEqual({ on: true, started: 2, cards: ["a", "b"], staleAsked: 1 });
  expect(autogrindLine(s, "https://d/x")).toBe("🤖 **Autogrind:** 2 today → [list](<https://d/x?tab=all&by=autogrind>)"); // owner 2026-11-14: no card list
  // owner 2026-11-14 (later msg): the A-Z card list was dropped; one line only
  expect(autogrindLine({ on: true, started: 8, cards: ["zeta", "Beta"], staleAsked: 0 }, "")).not.toContain("\n");
  expect(readAutogrind(now + 86_400_000, status, off).started).toBe(0); // next day starts at 0
  expect(autogrindButton(true).customId).toBe("autogrind:off");
  expect(autogrindButton(true)).toMatchObject({ label: "Pause autogrind", emoji: "⏸️" }); // owner 2026-11-08: button = action
  expect(autogrindButton(false)).toMatchObject({ label: "Start autogrind", emoji: "▶️" });
  expect(setAutogrind(false, "owner", off)).toBe(false);
  expect(readFileSync(off, "utf8")).toContain("off by owner");
  const offState = readAutogrind(now, status, off);
  expect(autogrindLine(offState, "")).toBe("🤖 **Autogrind:** 2 today · ⏸️ off");
  expect(autogrindButton(offState.on).customId).toBe("autogrind:on");
  expect(setAutogrind(true, "owner", off)).toBe(true);
  expect(existsSync(off)).toBe(false);
  const board = renderMaster([], now, "", 1900, "⚙️", "", [], autogrindLine(s, ""));
  expect(board).not.toContain("Autogrind"); // empty board: no rows, no summary section
  const row = { key: "k", title: "T", state: "done" as const, at: now - 1000 };
  const full = renderMaster([row as never], now, "", 1900, "⚙️", "", [], autogrindLine(s, ""));
  expect(full.indexOf("🏁 **Finished")).toBeLessThan(full.indexOf("🤖 **Autogrind:**"));
});

test("Neon lane: a code card goes to the Neon lane with --model after a passed probe (card autogrind-dual-model-throughput)", () => {
  writeFileSync(join(dir, "autogrind.json"), JSON.stringify({ quietHours: [], neonModel: "n/neon", neonDefaultCap: 2 }));
  sh(join(dir, "omp"), 'echo ok');
  env.MC_SPAWN_OMP = join(dir, "omp");
  const r = run();
  expect(r.code).toBe(0);
  expect(launched()).toContain("--model n/neon");
  sh(join(dir, "omp"), 'echo "429 RESOURCE_EXHAUSTED" >&2; exit 1');
  delete env.MC_SPAWN_OMP;
});

test("card fmspawn-wrong-repo-gr-os-1214: Repo: ExampleOrgAltAI/example-org-os routes to GitHub example-org/os, not GitLab example-org/example-org-os", () => {
  const reposRoot = join(dir, "repos");
  const grGh = join(reposRoot, "example-org", "os");
  const grGl = join(reposRoot, "example-org", "example-org-os");
  mkdirSync(grGh, { recursive: true });
  mkdirSync(grGl, { recursive: true });
  for (const [repoDir, remoteUrl] of [
    [grGh, "https://github.com/ExampleOrgAltAI/example-org-os.git"],
    [grGl, "gitlab-rig:ExampleOrgAI/example-org-os.git"],
  ] as const) {
    for (const g of [
      ["init", "-q", "-b", "main"],
      ["remote", "add", "origin", remoteUrl],
      ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "init"],
    ]) {
      Bun.spawnSync(["git", "-C", repoDir, ...g]);
    }
  }
  writeFileSync(join(dir, "stacks.json"), JSON.stringify({
    version: 1,
    stacks: [{ name: "example-org", cwd: join(reposRoot, "example-org"), areas: ["example-org"] }],
  }));
  writeFileSync(join(dir, "items.json"), JSON.stringify({
    updated: "",
    items: [
      {
        id: "gr-os-wire-automatch-lock",
        t: "Example Org OS: prevent concurrent bank syncs from auto-matching two wires to the same deal",
        s: "planned",
        area: "example-org",
        stack: "example-org",
        cts: "100",
        n: "Follow-up to gr-os-close-gate-wires (PR #110, merged 3ff0f292). Repo: ExampleOrgAltAI/example-org-os. Add a database lock with a Postgres concurrency test.",
      },
      {
        id: "gr-gl-ci-fix",
        t: "Fix GitLab pipeline integration retry step in ExampleOrgAI repo",
        s: "planned",
        area: "example-org",
        stack: "example-org",
        cts: "200",
        n: "Repo: ExampleOrgAI/example-org-os. Update the pipeline test stage to retry transient DB startup failures and add a unit test.",
      },
      {
        id: "gr-unknown-org",
        t: "Example Org OS: fix unknown-org card must fail closed",
        s: "planned",
        area: "example-org",
        stack: "example-org",
        cts: "300",
        n: "Repo: UnknownOrg/example-org-os. This card targets an uncloned org and must never start in either example-org checkout.",
      },
    ],
  }));
  const r = run();
  expect(r.code).toBe(0);
  const log = launched();
  const lines = log.trim().split("\n");
  const ghLine = lines.find((l) => l.includes("--card gr-os-wire-automatch-lock")) ?? "";
  const glLine = lines.find((l) => l.includes("--card gr-gl-ci-fix")) ?? "";
  expect(ghLine).toContain(`--cwd ${grGh}`);
  expect(ghLine).not.toContain(`--cwd ${grGl}`);
  expect(glLine).toContain(`--cwd ${grGl}`);
  expect(log).not.toContain("--card gr-unknown-org");
}, 20_000);
