// mc-spawn (scripts/mc-spawn, Orca #7): worktree decision, tab start, card update, safe cleanup.
// Uses a scratch git repo under /tmp, a fake herdr and a fake mc, so no real tab or card changes.
import { withoutWaitLine } from "../../src/mirror/stackjobs.ts";
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, mkdirSync, symlinkSync, writeFileSync, readFileSync, existsSync, rmSync, chmodSync, realpathSync, utimesSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { DEFAULT_STACKS } from "../../src/router/router.ts";

const SCRIPT = join(import.meta.dir, "..", "..", "scripts", "mc-spawn");
// Time budget for this file only (setDefaultTimeout is per file in bun 1.4). Card bot-gate-flake (2026-11-03): each
// test runs 1-6 real mc-spawn starts (python3, git, fake herdr/mc: about 14 processes each). Alone they take
// 0.5-2.5 s; full-suite runs at host load 60-130 (other sessions' builds) took up to 11.2 s, so bun's 5 s default
// failed them. A hung mc-spawn still fails at 20 s.
setDefaultTimeout(20_000);
let dir: string, repo: string, env: Record<string, string>;

function sh(cmd: string[], cwd?: string) {
  const r = Bun.spawnSync(cmd, { cwd, env: { ...process.env, ...env } });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
}
const git = (...a: string[]) => sh(["git", "-C", repo, ...a]);
const setPanes = (cwds: string[]) =>
  writeFileSync(join(dir, "panes.json"), JSON.stringify(cwds.map((c, i) => ({ pane_id: `wT:p${i}`, workspace_id: "wT", cwd: c, foreground_cwd: c }))));
// refused.jsonl rows without the time (card autogrind-launch-refusal-unseen)
const refusals = () =>
  existsSync(join(dir, "state", "refused.jsonl"))
    ? readFileSync(join(dir, "state", "refused.jsonl"), "utf8").trim().split("\n").filter(Boolean)
        .map((l) => { const { tsMs, ...rest } = JSON.parse(l); expect(typeof tsMs).toBe("number"); return rest; })
    : [];
const calls = () => (existsSync(join(dir, "calls.log")) ? readFileSync(join(dir, "calls.log"), "utf8") : "");
const spawn = (...extra: string[]) =>
  sh(["python3", SCRIPT, "--label", "🧪 test job", "--cwd", repo, "--task", join(dir, "task.md"), ...extra]);
// An OMP session file (card fm-dead-pane-slots): `end` picks its last entries; `ageS` sets its mtime in the past.
const ERR429 = { role: "assistant", stopReason: "error", errorMessage: '429 {"type":"error","error":{"type":"rate_limit_error","message":"This request would exceed your account\'s rate limit."}}' };
const ERR429_54H = { role: "assistant", provider: "anthropic", model: "claude-fable-5-2", stopReason: "error", errorMessage: '429 {"type":"error","error":{"type":"rate_limit_error","message":"This request would exceed your account\'s rate limit."}} retry-after-ms=194657000' };
const SESSION_END = {
  error: [{ type: "message", message: { role: "user", content: "go" } }, { type: "message", message: ERR429 }],
  rl54: [{ type: "message", message: { role: "user", content: "go" } }, { type: "message", message: ERR429_54H }],
  wake: [{ type: "message", message: { role: "assistant", stopReason: "stop" } }, { type: "custom_message", customType: "async-result" }],
  ask: [{ type: "message", message: { role: "assistant", stopReason: "toolUse" } }, { type: "custom", customType: "x" }],
  final: [{ type: "message", message: { role: "assistant", stopReason: "stop" } }],
  advisor: [{ type: "message", message: { role: "assistant", stopReason: "stop" } }, { type: "custom_message", customType: "advisor" }],
  auth: [{ type: "message", message: { role: "assistant", stopReason: "error", errorMessage: '401 {"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"}}' } }],
} satisfies Record<string, object[]>;
function session(name: string, end: keyof typeof SESSION_END, ageS: number) {
  const f = join(dir, `${name}.jsonl`);
  writeFileSync(f, (SESSION_END[end] as object[]).map((e) => JSON.stringify(e)).join("\n") + "\n");
  const t = Date.now() / 1000 - ageS;
  utimesSync(f, t, t);
  return { agent: "omp", agent_session: { kind: "path", value: f } };
}
const HOURS3 = 3 * 3600;

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "mc-spawn-test-")));
  repo = join(dir, "scratch");
  env = {
    MC_SPAWN_HERDR: join(dir, "herdr"), MC_SPAWN_MC: join(dir, "mc"), MC_SPAWN_STATE: join(dir, "state"),
    MC_SPAWN_TABWATCH: join(dir, "mc-tabwatch"),
    MC_SPAWN_FAST: "1", MC_SPAWN_MAX_TABS: "30", MC_SPAWN_OMP_WAIT_S: "5", HERDR_PANE_ID: "",
    // never reach the real bot: no channel waiter unless a test turns it on with fake agents.json + /post
    MC_SPAWN_CHANNEL_WAIT_S: "0", MC_SPAWN_AGENTS: join(dir, "agents.json"), MC_SPAWN_POST_URL: "http://127.0.0.1:9/post",
    MC_SPAWN_ITEMS: join(dir, "items.json"),
    // sweep hand-off gates (card sweep-cap-handoff): no quiet hours; usage from a scratch file (missing = hold)
    MC_SPAWN_HANDOFF_QUIET: "", MC_SPAWN_USAGE: join(dir, "usage.json"),
    // mc-autogrind's config (usageMax): a scratch path, so the host's usageMax (null on the rig since 2026-11-20)
    // never turns the usage gate off in these tests (card fm-stuck-states-post-review)
    MC_AUTOGRIND_CONFIG: join(dir, "autogrind-config.json"),
    // the maintenance pause flag (card omp-pause-button): a scratch path, so a real pause never blocks these tests
    OMP_MAINT_PAUSED: join(dir, "paused.json"),
    // the dev freeze flag (card dev-freeze-gate): a scratch path, so a live freeze never blocks these tests
    MC_DEV_FREEZE: join(dir, "frozen.json"),
    // E2BIG context pre-flight defaults to 0 (card neon-first-e2big-root-fix); kept explicit here as defensive test isolation
    MC_SPAWN_E2BIG_CONTEXT_MAX_BYTES: "0",
    // the stack catalog (owner 2026-10-28): a scratch file, so auto-created stacks never reach the real catalog
    OMP_BOT_STACKS: join(dir, "stacks.json"),
    // stack fallback: 3 quick tries, then a fake omp-notify that logs (the default transport fails; ntfy works)
    MC_SPAWN_FALLBACK_DELAYS: "0,0", MC_SPAWN_NOTIFY: join(dir, "omp-notify"),
    GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t",
    // no user git config (e.g. remote.origin.followRemoteHEAD) may change what these tests see
    GIT_CONFIG_GLOBAL: "/dev/null",
    // Fable pick (card fable-429-spawn-fallback): scratch limitwatch + probe cache and a missing omp, so a vertex
    // spawn never sends a real Fable request (the probe then fails and the job gets Opus)
    MC_SPAWN_LIMITWATCH: join(dir, "limitwatch.json"), MC_SPAWN_FABLE_PROBE: join(dir, "fable-probe.json"),
    MC_SPAWN_OMP: join(dir, "no-omp"),
    // card boat-claude-login-bundle: no Boat route and no real boat-anthropic profile in these tests
    MC_BOAT_MODE: "off", MC_BOAT_CLAUDE_PROFILE: "mc-spawn-test-none",
    // card fm-spawn-rig-default-mac-overflow: no live SSH probe to omarchy-mac in isolated mc-spawn unit tests
    MC_MAC_OVERFLOW: "0",
    // card job-stall-sigbus-zombie-pane-audit: isolate existing tests from CI/host disk level (tested explicitly below)
    MC_DISK_GUARD: "0",
    // decide whether a job gets the no-OpenAI roles overlay)
    MC_SPAWN_OMP_CONFIG: join(dir, "omp-config.yml"), MC_SPAWN_ROLES_OVERLAY: join(dir, "no-openai-roles.yml"),
  };
  // No Neon / Boat Claude lane unless a test writes its own config: queued jobs then wait for the Claude lane only.
  writeFileSync(join(dir, "autogrind-config.json"), JSON.stringify({ neonModel: "", boatClaudeModel: "" }));
  writeFileSync(join(dir, "omp-config.yml"), "modelRoles:\n  advisor: anthropic/claude-opus-5-5:auto\n  default: anthropic/claude-opus-5-5\n");
  // fake herdr: pane list from panes.json; tab create returns ids; process-info says omp; logs every call.
  // Workspaces (card fm-spawn-workspace-overflow): `tab list --workspace W` reads tabs-W.json, else tabs.json;
  // `workspace list` reads workspaces.json (default: wT "Github"); `workspace create` makes wN with tab wN:t1.
  writeFileSync(join(dir, "herdr"), `#!/bin/bash
printf '%s\\n' "herdr $*" >> ${dir}/calls.log
case "$1 $2" in
  "pane list") printf '{"result":{"panes":%s}}' "$(cat ${dir}/panes.json)";;
  "tab list") f=${dir}/tabs.json; [ "$3" = --workspace ] && [ -f "${dir}/tabs-$4.json" ] && f="${dir}/tabs-$4.json"
    printf '{"result":{"tabs":%s}}' "$(cat $f 2>/dev/null || echo '[]')";;
  "workspace list") printf '{"result":{"workspaces":%s}}' "$(cat ${dir}/workspaces.json 2>/dev/null || echo '[{"workspace_id":"wT","label":"Github"}]')";;
  "workspace create") echo '{"result":{"workspace":{"workspace_id":"wN"},"tab":{"tab_id":"wN:t1"},"root_pane":{"pane_id":"wN:p1"}}}';;
  "tab create") echo '{"result":{"tab":{"tab_id":"wT:t9"},"root_pane":{"pane_id":"wT:p9"}}}';;
  "pane process-info") cat ${dir}/process-info.json 2>/dev/null || echo '{"result":{"process_info":{"foreground_processes":[{"name":"omp"}]}}}';;
  "pane get") m=$(cat ${dir}/agent-mode 2>/dev/null || echo ok); st=working
    if [ "$m" = never ]; then st=idle; fi
    if [ "$m" = enter ] && ! grep -q "send-keys" ${dir}/calls.log; then st=idle; fi
    printf '{"result":{"pane":{"pane_id":"%s","agent_status":"%s"}}}' "$3" "$st";;
  "pane read") cat ${dir}/screen.txt 2>/dev/null;;
  "agent get") echo '{"result":{"agent":{"agent":"omp"}}}';;
esac
`);
  // fake mc: logs every call; `mc get <id>` prints cards/<id>.json when present
  writeFileSync(join(dir, "mc"), `#!/bin/bash\nprintf '%s\\n' "mc $*" >> ${dir}/calls.log\n[ "$1" = get ] && cat ${dir}/cards/$2.json 2>/dev/null\nexit 0\n`);
  // fake mc-tabwatch: one finished mc-spawn tab and one that only looks finished
  writeFileSync(join(dir, "mc-tabwatch"), `#!/bin/bash\necho '{"tabs":31,"closable":[{"tab":"wT:t1","label":"🧪 done job","card":"c0","why":"receipt done"}],"look_finished":[{"tab":"wT:t2","label":"old tab","status":"done"}]}'\n`);
  chmodSync(join(dir, "mc-tabwatch"), 0o755);
  writeFileSync(join(dir, "omp-notify"), `#!/bin/bash\nprintf '%s\\n' "notify[\${OMP_NOTIFY_TRANSPORT:-default}] $*" >> ${dir}/calls.log\n[ "\${OMP_NOTIFY_TRANSPORT:-}" = ntfy ]\n`);
  chmodSync(join(dir, "omp-notify"), 0o755);
  chmodSync(join(dir, "herdr"), 0o755);
  chmodSync(join(dir, "mc"), 0o755);
  writeFileSync(join(dir, "task.md"), "# task\nFlow: short\n## Acceptance check\n");
  sh(["git", "init", "-q", "-b", "main", repo]);
  writeFileSync(join(repo, "a.txt"), "a\n");
  git("add", "a.txt");
  git("commit", "-qm", "init");
  setPanes([]);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("mc-spawn start", () => {
  test("maintenance pause: refuses with exit 5 and starts no tab; works again after resume", () => {
    setPanes(["/elsewhere"]);
    writeFileSync(join(dir, "paused.json"), JSON.stringify({ since: "2026-10-30T21:00:00-04:00", reason: "kernel update" }));
    const r = spawn();
    expect(r.code).toBe(5);
    expect(r.err).toContain("agent work is paused (kernel update)");
    expect(calls()).not.toContain("tab create");
    expect(refusals()).toEqual([]); // no --card: no refusal record
    expect(spawn("--card", "p1").code).toBe(5);
    expect(refusals()).toEqual([{ card: "p1", label: "🧪 test job", rc: 5, why: "mc-spawn: agent work is paused (kernel update)" }]);
    rmSync(join(dir, "paused.json"));
    expect(spawn().code).toBe(0);
  });

  test("no other pane in the repo: starts in the repo, no worktree", () => {
    setPanes(["/elsewhere"]);
    const r = spawn("--card", "c1");
    expect(r.code).toBe(0);
    const o = JSON.parse(r.out);
    expect(o.worktree).toBeNull();
    expect(o.cwd).toBe(repo);
    expect(o.pane).toBe("wT:p9");
    const c = calls();
    expect(c).toContain(`tab create --workspace wT --cwd ${repo} --label 🧪 test job --no-focus`);
    expect(c).toContain(`agent prompt wT:p9 Read ${dir}/task.md and do the task. Owner questions: ONLY as a fenced \`\`\`ask JSON block`);
    expect(c).toContain("Card: c1 (update it with mc set/mc field)");
    expect(c).toContain("Last step: write the worker-done receipt with mc receipt c1 done|failed|blocked");
    expect(c).not.toContain("WORKTREE");
    expect(c).toContain("mc field c1 job wT:p9");
    expect(c).toMatch(/mc set c1 running mc-spawn: tab/);
  });

  test("prompt check (card fm-spawn-prompt-verify): started first time -> one prompt, card running", () => {
    setPanes(["/elsewhere"]);
    expect(spawn("--card", "c1").code).toBe(0);
    const c = calls();
    expect(c.match(/agent prompt/g)!.length).toBe(1);
    expect(c).not.toContain("send-keys");
    expect(c).toMatch(/mc set c1 running/);
  });

  test("prompt check: text left in the editor -> one Enter retry, then running", () => {
    setPanes(["/elsewhere"]);
    writeFileSync(join(dir, "agent-mode"), "enter");
    writeFileSync(join(dir, "screen.txt"), `> Read ${dir}/task.md and do the task. Owner questions`);
    env.MC_SPAWN_PROMPT_WAIT_S = "0.3";
    expect(spawn("--card", "c1").code).toBe(0);
    const c = calls();
    expect(c).toContain("pane send-keys wT:p9 enter");
    expect(c.match(/agent prompt/g)!.length).toBe(1);
    expect(c).toMatch(/mc set c1 running/);
  });

  test("prompt check: the editor shows only the wrapped end of the prompt -> one Enter retry, then running", () => {
    setPanes(["/elsewhere"]);
    writeFileSync(join(dir, "agent-mode"), "enter");
    // real OMP screen of 2026-12-23: the start of the prompt had scrolled out of the editor
    writeFileSync(join(dir, "screen.txt"), "   it and lists similar open cards: add to those\n   instead of a new card).\n● ADHD ON\n");
    env.MC_SPAWN_PROMPT_WAIT_S = "0.3";
    expect(spawn("--card", "c1").code).toBe(0);
    const c = calls();
    expect(c).toContain("pane send-keys wT:p9 enter");
    expect(c.match(/agent prompt/g)!.length).toBe(1);
    expect(c).toMatch(/mc set c1 running/);
  });

  test("prompt check: long paste shown as an OMP placeholder -> Enter retry, no second prompt", () => {
    setPanes(["/elsewhere"]);
    writeFileSync(join(dir, "agent-mode"), "enter");
    writeFileSync(join(dir, "screen.txt"), "> [Paste #1, 2412 chars]");
    env.MC_SPAWN_PROMPT_WAIT_S = "0.3";
    expect(spawn("--card", "c1").code).toBe(0);
    const c = calls();
    expect(c).toContain("pane send-keys wT:p9 enter");
    expect(c.match(/agent prompt/g)!.length).toBe(1);
  });

  test("prompt check: empty editor -> the prompt is never sent again, card partial", () => {
    setPanes(["/elsewhere"]);
    writeFileSync(join(dir, "agent-mode"), "never");
    writeFileSync(join(dir, "screen.txt"), "> ");
    env.MC_SPAWN_PROMPT_WAIT_S = "0.3";
    expect(spawn("--card", "c1").code).not.toBe(0);
    const c = calls();
    expect(c.match(/agent prompt/g)!.length).toBe(1);
    expect(c).not.toContain("send-keys");
    expect(c).toContain("mc set c1 partial [prompt not submitted; needs check]");
  });

  test("prompt check: never started -> exit nonzero, card partial (not running), tab left open", () => {
    setPanes(["/elsewhere"]);
    writeFileSync(join(dir, "agent-mode"), "never");
    env.MC_SPAWN_PROMPT_WAIT_S = "0.3";
    const r = spawn("--card", "c1");
    expect(r.code).not.toBe(0);
    expect(r.err).toContain("did not start the prompt");
    const c = calls();
    expect(c).toContain("mc set c1 partial [prompt not submitted; needs check]");
    expect(c).not.toMatch(/mc set c1 running/);
    expect(c).not.toContain("tab close");
  });

  test("brief lint (pstack): a bare task file warns and asks the session for its own done check and verify step", () => {
    setPanes(["/elsewhere"]);
    const r = spawn("--card", "c1");
    expect(r.code).toBe(0);
    expect(r.err).toContain("warning: task file has no verify step (brief lint)");
    const c = calls();
    expect(c).toContain("The task file names no verify step: write your own before you start");
    expect(c).toContain("--verified live|tests --evidence <commit/file/URL>");
    expect(c).toContain("For engineering work follow ~/Documents/reports/web/chief/flow.md.");
    expect(c).toContain("Time budget: 4 h wall-clock max; if stuck, file mc receipt c1 blocked before hitting it.");
    // Card backlog-burndown-autodecide: the brief asks for fixes on the spot and names the mc add reason flag.
    expect(c).toContain("Fix bugs and gaps you find on the spot inside this job's scope");
    expect(c).toContain("--why-not-fixed");
  });

  test("brief lint: a task file with goal, acceptance and verify steps sends no gap note", () => {
    setPanes(["/elsewhere"]);
    writeFileSync(join(dir, "task.md"), "# Task: fix it\nFlow: full\n## Acceptance check\n- the bug is gone\n## Verify\n- run bun test\n");
    const r = spawn("--card", "c1");
    expect(r.code).toBe(0);
    expect(r.err).not.toContain("brief lint");
    expect(calls()).not.toContain("The task file names no");
  });

  test("standard flow (card sdlc-standard-flow): a task file without Acceptance check or Flow line is refused", () => {
    setPanes(["/elsewhere"]);
    writeFileSync(join(dir, "task.md"), "# Task: fix it\n## Acceptance\n- the bug is gone\n");
    const r = spawn("--card", "c1");
    expect(r.code).toBe(5);
    expect(r.err).toContain("refused");
    expect(r.err).toContain("Acceptance check");
    expect(r.err).toContain("Flow: full|short");
    expect(calls()).not.toContain("agent prompt");
    expect(refusals()).toEqual([]); // a task-file fault is no refusal record: mc-autogrind counts it as a failed try
  });

  test("a live pane works in the repo: creates <repo>-wt-<slug> on ws/<slug> and sends merge-back steps", () => {
    setPanes([join(repo, "sub")]);
    const r = spawn("--card", "c1");
    expect(r.code).toBe(0);
    const o = JSON.parse(r.out);
    expect(o.worktree).toBe(`${repo}-wt-test-job`);
    expect(o.branch).toBe("ws/test-job");
    expect(o.base).toBe("main");
    expect(existsSync(join(o.worktree, "a.txt"))).toBe(true);
    const c = calls();
    expect(c).toContain(`--cwd ${repo}-wt-test-job --label`);
    expect(c).toContain("WORKTREE:");
    expect(c).toContain(`git -C ${repo}-wt-test-job rebase main`);
    expect(c).toContain(`flock /tmp/scratch-integrate.lock git -C ${repo} merge --ff-only ws/test-job`);
    const reg = JSON.parse(readFileSync(join(dir, "state", "worktrees.json"), "utf8")).worktrees;
    expect(reg[0]).toMatchObject({ path: `${repo}-wt-test-job`, branch: "ws/test-job", base: "main", card: "c1", pane: "wT:p9" });
  });

  test("second spawn picks a free slug", () => {
    setPanes([repo]);
    expect(spawn().code).toBe(0);
    const o = JSON.parse(spawn().out);
    expect(o.worktree).toBe(`${repo}-wt-test-job-2`);
  });

  test("a pane in a sibling worktree does not count as working in the main repo", () => {
    git("worktree", "add", "-q", "-b", "other", `${repo}-wt-other`);
    setPanes([`${repo}-wt-other`]);
    expect(JSON.parse(spawn().out).worktree).toBeNull();
  });

  test("not a git repo, --no-worktree and --dry-run", () => {
    setPanes([dir]);
    const plain = sh(["python3", SCRIPT, "--label", "x", "--cwd", dir, "--task", join(dir, "task.md"), "--dry-run"]);
    expect(JSON.parse(plain.out)).toMatchObject({ dry_run: true, worktree: null, reason: "not a git repo" });
    setPanes([repo]);
    expect(JSON.parse(spawn("--no-worktree", "--dry-run").out).worktree).toBeNull();
    const dry = JSON.parse(spawn("--dry-run").out);
    expect(dry.worktree).toBe(`${repo}-wt-test-job`);
    expect(existsSync(dry.worktree)).toBe(false); // dry run changes nothing
    expect(calls()).not.toContain("tab create");
  });

  test("--model goes to the job's omp args (card autogrind-dual-model-throughput)", () => {
    setPanes([repo]);
    expect(JSON.parse(spawn("--dry-run").out).omp_args).toEqual([]);
    expect(JSON.parse(spawn("--model", "antigravity-cli/gemini-4-neon", "--dry-run").out).omp_args)
      .toEqual(["--model", "antigravity-cli/gemini-4-neon"]);
    // With unified-priority defaults (autogrind-config.json omits neonModel), default spawn uses Claude Opus 5.6 (config/model-priority.json).
    writeFileSync(env.MC_AUTOGRIND_CONFIG as string, JSON.stringify({}));
    expect(JSON.parse(spawn("--dry-run").out).omp_args).toEqual(["--model", "anthropic/claude-opus-5-6"]);
  });

  test("an OpenAI global default never reaches the job: roles overlay, explicit OpenAI --model dropped (card fm-spawn-no-openai-inherit)", () => {
    setPanes(["/elsewhere"]);
    writeFileSync(join(dir, "omp-config.yml"), "modelRoles:\n  judge: openrouter/~typesafe/jev-latest\n  advisor: openai-codex/gpt-6-luna:xhigh\n  default: openai-codex/gpt-6-luna:max\nretry:\n  maxRetries: 3\n");
    const ovl = join(dir, "no-openai-roles.yml");
    const r = spawn("--card", "c1", "--model", "openai-codex/gpt-6-luna");
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out).omp_args).toEqual(["--config", ovl]);
    expect(r.err).toContain("model openai-codex/gpt-6-luna dropped");
    const c = calls();
    expect(c).toContain(`tab create --workspace wT --cwd ${repo} --label 🧪 test job --no-focus --env OMP_AUTOSTART_ARGS=--config ${ovl}`);
    // "default" keeps the job in the rig Claude lane (the safe model id is the Boat Claude lane's model)
    expect(c).toContain("mc field c1 model default");
    expect(readFileSync(ovl, "utf8")).toContain("modelRoles:\n  judge: openrouter/~typesafe/jev-latest\n  advisor: anthropic/claude-opus-5-5\n  default: anthropic/claude-opus-5-5\n");
    // With unified-priority defaults, dropped OpenAI --model falls back to Claude Opus 5.6 alongside the role overlay.
    writeFileSync(env.MC_AUTOGRIND_CONFIG as string, JSON.stringify({}));
    const r2 = spawn("--card", "c2", "--model", "openai-codex/gpt-6-luna");
    expect(r2.code).toBe(0);
    expect(JSON.parse(r2.out).omp_args).toEqual(["--model", "anthropic/claude-opus-5-6", "--config", ovl]);
    expect(calls()).toContain("mc field c2 model anthropic/claude-opus-5-6");
  });

  test("every workspace of the family full (hard ceiling): refuses, lists closable tabs, one alert, card note (auth-loop-guard)", async () => {
    setPanes([repo]);
    env.MC_SPAWN_MAX_WORKSPACES = "2";
    writeFileSync(join(dir, "workspaces.json"), JSON.stringify([{ workspace_id: "wT", label: "Github" }, { workspace_id: "wO", label: "Github-2" }]));
    writeFileSync(join(dir, "tabs.json"), JSON.stringify(Array.from({ length: 31 }, (_, i) => ({ tab_id: `wT:t${i}` }))));
    mkdirSync(join(dir, "cards"));
    writeFileSync(join(dir, "cards", "c1.json"), JSON.stringify({ id: "c1", s: "planned" }));
    const posts: { channel?: string; text: string }[] = [];
    const srv = Bun.serve({ port: 0, fetch: async (req) => {
      posts.push((await req.json()) as { channel?: string; text: string });
      return Response.json({ ok: true, url: "https://discord/x/9" });
    } });
    env.MC_SPAWN_POST_URL = `http://127.0.0.1:${srv.port}/post`;
    const go = async (...extra: string[]) => {
      const p = Bun.spawn(["python3", SCRIPT, "--label", "🧪 test job", "--cwd", repo, "--task", join(dir, "task.md"), ...extra],
        { env: { ...process.env, ...env }, stdout: "pipe", stderr: "pipe" });
      const [code, err] = [await p.exited, await new Response(p.stderr).text()];
      return { code, err };
    };
    let r: { code: number; err: string };
    try {
      r = await go("--card", "c1");
      expect(await go("--card", "c1", "--dry-run").then((x) => x.code)).toBe(4);
      expect(await go().then((x) => x.code)).toBe(4);
    } finally {
      srv.stop(true);
    }
    expect(r.code).toBe(4);
    expect(r.err).toContain("already has 31 tabs (max 30) and no overflow workspace can take the job");
    expect(r.err).toContain("all 2 workspaces of Github (wT, wO) are full");
    expect(r.err).toContain("closes automatically (mc-tabwatch, finished + receipt): wT:t1 🧪 done job");
    expect(r.err).toContain("herdr tab close wT:t2");
    expect(calls()).not.toContain("tab create");
    expect(calls()).not.toContain("workspace create");
    expect(existsSync(`${repo}-wt-test-job`)).toBe(false);
    // owner 2026-11-20: never silent: one #omp-alerts line (the second refusal is inside the 6 h window) + card note
    const alerts = posts.filter((p) => p.channel === "omp-alerts");
    expect(alerts).toHaveLength(1);
    expect(alerts[0]!.text).toContain("⛔ mc-spawn refused `🧪 test job`: Herdr workspace wT already has 31 tabs");
    expect(alerts[0]!.text).toContain("⚓ item:c1");
    expect(calls()).toContain("mc set c1 planned ⛔ mc-spawn could not start the job: mc-spawn refused");
    // card autogrind-launch-refusal-unseen: one refusal record (first line only), so mc-autogrind sees the refusal
    expect(refusals()).toEqual([{ card: "c1", label: "🧪 test job", rc: 4,
      why: "mc-spawn: refused: Herdr workspace wT already has 31 tabs (max 30) and no overflow workspace can take the job (all 2 workspaces of Github (wT, wO) are full; max 2 workspaces). Nothing was created." }]);
    expect(refusals().length).toBe(1); // a dry run and a start without --card write no record
    writeFileSync(join(dir, "tabs.json"), JSON.stringify(Array.from({ length: 30 }, (_, i) => ({ tab_id: `wT:t${i}` }))));
    expect(spawn("--card", "c1").code).toBe(0); // exactly 30 is still allowed
    expect(refusals().length).toBe(1); // a start writes no record
  });

  test("--base after the tab guard closed the only live pane in the repo: worktree, never the main checkout (card fm-spawn-main-checkout-fallback)", () => {
    // 31 tabs. The only pane in the repo is a finished tab (wT:t1) that the tab guard's --close-finished closes;
    // the other 30 tabs work elsewhere and stay. Incident 2026-11-04: the job then started in the main checkout.
    const P = (id: string, tab: string, cwd: string, status: string) =>
      ({ pane_id: id, tab_id: tab, workspace_id: "wT", agent_status: status, terminal_title: "π > job", cwd, foreground_cwd: cwd });
    writeFileSync(join(dir, "tabs.json"), JSON.stringify([{ tab_id: "wT:t1", label: "done job", agent_status: "done" },
      ...Array.from({ length: 30 }, (_, i) => ({ tab_id: `wT:x${i}`, label: `x${i}` }))]));
    writeFileSync(join(dir, "panes.json"), JSON.stringify([P("wT:p1", "wT:t1", repo, "idle"),
      ...Array.from({ length: 30 }, (_, i) => P(`wT:q${i}`, `wT:x${i}`, "/elsewhere", "working"))]));
    writeFileSync(join(dir, "items.json"), JSON.stringify({ items: [] }));
    // fake herdr: `tab close <id>` removes that tab and its panes, then the normal fake answers
    sh(["mv", join(dir, "herdr"), join(dir, "herdr.real")]);
    writeFileSync(join(dir, "herdr"), `#!/bin/bash
if [ "$1 $2" = "tab close" ]; then python3 - "$3" <<'EOF'
import json, sys
for f, k in (("${dir}/tabs.json", "tab_id"), ("${dir}/panes.json", "tab_id")):
    json.dump([x for x in json.load(open(f)) if x.get(k) != sys.argv[1]], open(f + ".tmp", "w"))
    __import__("os").replace(f + ".tmp", f)
EOF
fi
exec ${dir}/herdr.real "$@"
`);
    chmodSync(join(dir, "herdr"), 0o755);
    const r = spawn("--card", "c1", "--base", "main");
    expect(r.err).toContain("closing finished tabs once");
    expect(calls()).toContain("tab close wT:t1");
    expect(r.code).toBe(0);
    const o = JSON.parse(r.out);
    expect(o.worktree).toBe(`${repo}-wt-test-job`);
    expect(o.cwd).not.toBe(repo);
    expect(o.base).toBe("main");
    expect(calls()).not.toContain(`tab create --workspace wT --cwd ${repo} --label`);
    expect(calls()).toContain(`tab create --workspace wT --cwd ${repo}-wt-test-job --label`);
  });

  test("--base with no live pane in the repo still makes a worktree; without --base the job starts in the repo", () => {
    setPanes(["/elsewhere"]);
    expect(JSON.parse(spawn("--dry-run").out)).toMatchObject({ worktree: null, cwd: repo });
    const o = JSON.parse(spawn("--dry-run", "--base", "main").out);
    expect(o).toMatchObject({ worktree: `${repo}-wt-test-job`, branch: "ws/test-job", base: "main" });
    expect(o.reason).toContain("--base main");
    expect(JSON.parse(spawn("--dry-run", "--base", "main", "--no-worktree").out).worktree).toBeNull();
  });

  test("every spawn is recorded in spawned.jsonl for mc-tabwatch", () => {
    setPanes(["/elsewhere"]);
    expect(spawn("--card", "c7").code).toBe(0);
    const rows = readFileSync(join(dir, "state", "spawned.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ label: "🧪 test job", tab: "wT:t9", pane: "wT:p9", card: "c7", workspace: "wT" });
    expect(typeof rows[0].tsMs).toBe("number");
  });

  test("stack: --stack wins; else the card's area mapped like the router; else meta-dev (owner 2026-10-24; card firstmate-stack-no-jobs)", () => {
    setPanes(["/elsewhere"]);
    sh(["mkdir", "-p", join(dir, "cards")]);
    writeFileSync(join(dir, "cards", "c1.json"), JSON.stringify({ id: "c1", area: "Discord" }));
    expect(JSON.parse(spawn("--card", "c1").out).stack).toBe("infra");
    expect(calls()).toContain("mc field c1 stack infra");
    expect(JSON.parse(spawn("--card", "c1", "--stack", "kb").out).stack).toBe("kb");
    expect(JSON.parse(spawn("--card", "nocard").out).stack).toBe("meta-dev");
    expect(JSON.parse(spawn().out).stack).toBe("meta-dev");
    writeFileSync(join(dir, "cards", "c2.json"), JSON.stringify({ id: "c2", area: "Example Org: postal address" }));
    expect(JSON.parse(spawn("--card", "c2", "--dry-run").out).stack).toBe("example-org");
    expect(spawn("--stack", "Not A Name!").code).not.toBe(0);
  }, 20_000); // runs mc-spawn several times; over 5 s under load (restart gate 2026-11-01)

  test("catalog (owner 2026-10-28): --stack accepts any name and adds an unknown one; a new area makes a new stack", () => {
    setPanes(["/elsewhere"]);
    const catalog = () => (existsSync(join(dir, "stacks.json")) ? (JSON.parse(readFileSync(join(dir, "stacks.json"), "utf8")).stacks as { name: string; areas?: string[]; addedBy?: string }[]) : []);
    // dry runs never write the catalog
    expect(JSON.parse(spawn("--stack", "boats", "--dry-run").out).stack).toBe("boats");
    expect(catalog()).toEqual([]);
    expect(JSON.parse(spawn("--stack", "boats").out).stack).toBe("boats");
    expect(catalog().map((s) => [s.name, s.addedBy])).toEqual([["boats", "mc-spawn auto"]]);
    sh(["mkdir", "-p", join(dir, "cards")]);
    writeFileSync(join(dir, "cards", "c3.json"), JSON.stringify({ id: "c3", area: "Boat Repair: hull" }));
    expect(JSON.parse(spawn("--card", "c3").out).stack).toBe("boat-repair");
    expect(catalog().find((s) => s.name === "boat-repair")!.areas).toEqual(["boat repair"]);
    // the same area again maps to that stack (no second entry)
    expect(JSON.parse(spawn("--card", "c3").out).stack).toBe("boat-repair");
    expect(catalog().filter((s) => s.name === "boat-repair")).toHaveLength(1);
  });

  test("catalog areas and keywords route cards to catalog stacks", () => {
    setPanes(["/elsewhere"]);
    writeFileSync(join(dir, "stacks.json"), JSON.stringify({ version: 1, stacks: [
      { name: "infra", areas: ["tools", "infra"] },
      { name: "discord", emoji: "💬", areas: ["discord", "discord bot"], keywords: ["queue message", "discord"] },
      { name: "home", keywords: ["doorbell"] },
    ] }));
    sh(["mkdir", "-p", join(dir, "cards")]);
    writeFileSync(join(dir, "cards", "c1.json"), JSON.stringify({ id: "c1", area: "Discord" }));
    writeFileSync(join(dir, "cards", "c4.json"), JSON.stringify({ id: "c4", t: "Charge the Ring doorbell" }));
    expect(JSON.parse(spawn("--card", "c1").out).stack).toBe("discord");
    expect(JSON.parse(spawn("--card", "c4").out).stack).toBe("home");
    expect(JSON.parse(spawn("--label", "fix the queue-message footer").out).stack).toBe("discord");
  });

  test("STACK_KEYWORDS matches the router's DEFAULT_STACKS keywords", () => {
    const r = sh(["python3", "-c", `import runpy,json;print(json.dumps(runpy.run_path(${JSON.stringify(SCRIPT)},run_name="x")["STACK_KEYWORDS"]))`]);
    expect(JSON.parse(r.out)).toEqual(Object.fromEntries(DEFAULT_STACKS.map((s) => [s.name, s.keywords])));
  });

  test("built-in keywords and the vertex rule beat an unknown area (no needless new stack)", () => {
    setPanes(["/elsewhere"]);
    sh(["mkdir", "-p", join(dir, "cards")]);
    writeFileSync(join(dir, "cards", "c5.json"), JSON.stringify({ id: "c5", area: "Crypto", t: "sell SPY puts before earnings" }));
    writeFileSync(join(dir, "cards", "c6.json"), JSON.stringify({ id: "c6", area: "Crypto", t: "vertex options page" }));
    expect(JSON.parse(spawn("--card", "c5").out).stack).toBe("trading");
    expect(JSON.parse(spawn("--card", "c6").out).stack).toBe("vertex");
    expect(existsSync(join(dir, "stacks.json"))).toBe(false);
  });

  test("chief takes no jobs: --stack chief, a chief card and no topic all spawn in meta-dev (card firstmate-stack-no-jobs)", () => {
    setPanes(["/elsewhere"]);
    sh(["mkdir", "-p", join(dir, "cards")]);
    writeFileSync(join(dir, "cards", "c7.json"), JSON.stringify({ id: "c7", stack: "chief", t: "fix the master queue rows" }));
    writeFileSync(join(dir, "cards", "c8.json"), JSON.stringify({ id: "c8", area: "questions", t: "zzz" }));
    expect(JSON.parse(spawn("--card", "c7").out).stack).toBe("meta-dev");
    expect(JSON.parse(spawn("--card", "c8").out).stack).toBe("meta-dev");
    expect(JSON.parse(spawn("--stack", "chief", "--label", "zzz").out).stack).toBe("meta-dev");
    expect(JSON.parse(spawn("--label", "autogrind skips planned cards").out).stack).toBe("meta-dev");
  });

  test("STACK_AREAS matches the router's DEFAULT_STACKS areas", () => {
    const r = sh(["python3", "-c", `import runpy,json;print(json.dumps(runpy.run_path(${JSON.stringify(SCRIPT)},run_name="x")["STACK_AREAS"]))`]);
    expect(JSON.parse(r.out)).toEqual(Object.fromEntries(DEFAULT_STACKS.map((s) => [s.name, s.areas])));
  });

  test("null router/areas in the bot config do not break mc-spawn at import", () => {
    const areas = () => {
      const r = sh(["python3", "-c", `import runpy,json;print(json.dumps(runpy.run_path(${JSON.stringify(SCRIPT)},run_name="x")["STACK_AREAS"]))`]);
      expect(r.code).toBe(0);
      return JSON.parse(r.out) as Record<string, string[]>;
    };
    const cfg = join(dir, "bot-config.json");
    env.OMP_BOT_CONFIG = cfg;
    writeFileSync(cfg, JSON.stringify({ router: null }));
    expect(areas().infra).toEqual(DEFAULT_STACKS.find((s) => s.name === "infra")!.areas);
    writeFileSync(cfg, JSON.stringify({ router: { stacks: [{ name: "infra", areas: null }, { name: "new", areas: ["Boats"] }] } }));
    const a = areas();
    expect(a.infra!.length).toBe(DEFAULT_STACKS.find((s) => s.name === "infra")!.areas.length);
    expect(a.new).toEqual(["boats"]);
  });
});

describe("mc-spawn per-stack cap + queue (owner 2026-11-01, card fm-job-cap-ci-wait)", () => {
  const queue = () => {
    const f = join(dir, "state", "queued.jsonl");
    return existsSync(f) ? readFileSync(f, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
  };
  const cards = (list: Record<string, unknown>[]) => writeFileSync(join(dir, "items.json"), JSON.stringify({ items: list }));
  const receipt = (card: string, result: string, tsMs: number, summary = "x") => {
    mkdirSync(join(dir, "receipts"), { recursive: true });
    writeFileSync(join(dir, "receipts", `${card}.json`), JSON.stringify({ card, result, tsMs, summary }));
  };
  const drain = (...extra: string[]) => sh(["python3", SCRIPT, "--drain-queue", ...extra]);
  const launches = () => calls().split("\n").filter((l) => l.startsWith("launch "));
  beforeEach(() => {
    // three live vertex jobs: wT:p0..p2 (wT:p3 is a pane elsewhere)
    setPanes(["/v0", "/v1", "/v2", "/elsewhere"]);
    cards([0, 1, 2].map((i) => ({ id: `v${i}`, s: "running", stack: "vertex", job: `wT:p${i}`, t: `vertex job ${i}` })));
    // the drained spawn runs through a fake launcher that only logs its argv
    writeFileSync(join(dir, "launcher"), `#!/bin/bash\nprintf '%s\\n' "launch $*" >> ${dir}/calls.log\n`);
    chmodSync(join(dir, "launcher"), 0o755);
    env.MC_SPAWN_LAUNCHER = join(dir, "launcher");
  });

  test("dry run: a 4th vertex job reports queued at position 1 and creates nothing; another stack is not affected", () => {
    const r = spawn("--stack", "vertex", "--card", "v4", "--dry-run");
    expect(r.code).toBe(6);
    expect(JSON.parse(r.out)).toMatchObject({ dry_run: true, queued: true, position: 1, stack: "vertex", cap: 3, live: ["v0", "v1", "v2"] });
    expect(r.err).toContain("Nothing was created");
    expect(queue()).toHaveLength(0);
    expect(calls()).not.toContain("tab create");
    expect(calls()).not.toContain("mc set");
    const k = spawn("--stack", "kb", "--card", "k1", "--dry-run");
    expect(k.code).toBe(0);
    expect(JSON.parse(k.out).queued).toBeUndefined();
  });

  test("Boat fairness cap has its own slots: a full rig cap does not queue a Boat job (owner 2026-12-01, card boat-unified-model-priority)", () => {
    const envMap = join(dir, "boat-envs.json");
    writeFileSync(envMap, JSON.stringify({ [repo.split("/").pop() as string]: "omp-public" }));
    env.MC_BOAT_MODE = "auto";
    env.MC_BOAT_ENV_MAP = envMap;
    env.MC_AUTOGRIND_CONFIG = join(dir, "ag.json");
    // boatMaxSandboxes=2, boatMinReserve=1 -> per-stack Boat fairness cap = 1
    writeFileSync(env.MC_AUTOGRIND_CONFIG, JSON.stringify({ neonModel: "n/neon", boatMaxSandboxes: 2, boatMinReserve: 1 }));
    // Rig stack is full (3/3): a rig-only job queues, while a Boat-routed job starts in Boat's fairness cap
    expect(spawn("--stack", "vertex", "--card", "v4", "--boat", "off", "--rig-need", "rig systemd unit", "--dry-run").code).toBe(6);
    const n = spawn("--stack", "vertex", "--card", "v5", "--dry-run");
    expect(n.code).toBe(0);
    expect(JSON.parse(n.out).queued).toBeUndefined();
    // One live Boat job (spawned.jsonl mode=boat) fills the Boat cap (1) and frees one rig slot (2/3)
    mkdirSync(join(dir, "state"), { recursive: true });
    writeFileSync(join(dir, "state", "spawned.jsonl"),
      JSON.stringify({ tsMs: 1000, pane: "wT:p0", card: "v0", stack: "vertex", mode: "boat" }) + "\n");
    cards([0, 1, 2].map((i) => ({ id: `v${i}`, s: "running", stack: "vertex", job: `wT:p${i}`, t: `vertex job ${i}` })));
    const n2 = spawn("--stack", "vertex", "--card", "v6", "--dry-run");
    expect(n2.code).toBe(6);
    expect(JSON.parse(n2.out)).toMatchObject({ queued: true, cap: 1, live: ["v0"] });
    const c = spawn("--stack", "vertex", "--card", "v7", "--boat", "off", "--rig-need", "rig systemd unit", "--dry-run");
    expect(c.code).toBe(0);
  });

  test("at the cap: queued (exit 6) in FIFO order, card planned with a note; under the cap it starts", () => {
    const r = spawn("--stack", "vertex", "--card", "v4");
    expect(r.code).toBe(6);
    expect(JSON.parse(r.out)).toMatchObject({ queued: true, position: 1 });
    expect(spawn("--stack", "vertex", "--card", "v5").code).toBe(6);
    expect(queue().map((q) => [q.card, q.stack, q.workspace])).toEqual([["v4", "vertex", "wT"], ["v5", "vertex", "wT"]]);
    expect(calls()).toContain("mc set v4 planned 📥 Queued by mc-spawn: stack vertex is at its cap of 3 live jobs; position 1.");
    expect(calls()).not.toContain("tab create");
    cards([0, 1].map((i) => ({ id: `v${i}`, s: "running", stack: "vertex", job: `wT:p${i}` })));
    // a free slot, but v4/v5 wait: a new spawn may not jump the queue
    expect(JSON.parse(spawn("--stack", "vertex", "--card", "v6").out).position).toBe(3);
    rmSync(join(dir, "state", "queued.jsonl"));
    expect(spawn("--stack", "vertex", "--card", "v6").code).toBe(0);
    expect(calls()).toContain("tab create");
    // the reservation ends with the spawned.jsonl record
    expect(JSON.parse(readFileSync(join(dir, "state", "reserved.json"), "utf8"))).toEqual([]);
    expect(readFileSync(join(dir, "state", "spawned.jsonl"), "utf8")).toContain('"stack": "vertex"');
  }, 20_000);

  const lowUsage = () => writeFileSync(join(dir, "usage.json"), JSON.stringify({ capacity: { anthropic: [{ accounts: 1, usedAccounts: 0.3 }] }, reports: [] }));
  test("--queue (card sweep-cap-handoff): the sweep hands a capped card to the queue; priority kept; next drain starts it", () => {
    cards([
      ...[0, 1, 2].map((i) => ({ id: `v${i}`, s: "running", stack: "vertex", job: `wT:p${i}` })),
      { id: "k1", s: "partial", stack: "infra" },
      { id: "v4", s: "partial", stack: "vertex" },
      { id: "v5", s: "partial", stack: "vertex", priority: "p1" },
      { id: "v6", s: "partial", stack: "vertex", priority: "p3" },
      { id: "v7", s: "partial", stack: "vertex" },
    ]);
    // An uncapped stack with free slots still queues: nothing starts now.
    const k = spawn("--stack", "infra", "--card", "k1", "--queue", "sweep cap");
    expect(k.code).toBe(6);
    expect(JSON.parse(k.out)).toMatchObject({ queued: true, handoff: "sweep cap", position: 1, stack: "infra" });
    expect(k.err).toContain("Nothing was created");
    expect(calls()).not.toContain("tab create");
    expect(calls()).toContain("mc set k1 planned 📥 Queued (sweep cap): mc-tick starts it when stack infra has a free slot; position 1");
    expect(readFileSync(join(dir, "state", "mc-spawn.log"), "utf8")).toContain("card k1 handed to the queue (sweep cap); stack infra position 1 priority p2");
    // Priority kept: p1 goes in front of an older p2 entry, p3 behind it, but never in front of the stack's head entry
    // (a CI-wait resume or a failed start sits there on purpose). A second hand-off keeps the place.
    expect(spawn("--stack", "vertex", "--card", "v4", "--queue", "sweep cap").code).toBe(6); // head
    expect(spawn("--stack", "vertex", "--card", "v7", "--queue", "sweep cap").code).toBe(6); // p2 behind the head
    expect(JSON.parse(spawn("--stack", "vertex", "--card", "v5", "--queue", "sweep cap").out).position).toBe(2);
    expect(JSON.parse(spawn("--stack", "vertex", "--card", "v6", "--queue").out)).toMatchObject({ position: 4, handoff: "handed off" });
    const again = spawn("--stack", "vertex", "--card", "v4", "--queue", "sweep cap");
    expect(JSON.parse(again.out)).toMatchObject({ already: true, position: 1 });
    expect(queue().map((q) => q.card)).toEqual(["k1", "v4", "v5", "v7", "v6"]);
    // --dry-run writes nothing.
    expect(spawn("--stack", "infra", "--card", "k9", "--queue", "--dry-run").code).toBe(6);
    expect(queue()).toHaveLength(5);
    // The next tick starts the infra entry (free slot); the vertex entries wait for a slot, highest priority first.
    lowUsage();
    expect(drain().code).toBe(0);
    expect(launches()).toHaveLength(1);
    expect(launches()[0]).toContain("--card k1");
    expect(queue().map((q) => q.card)).toEqual(["v4", "v5", "v7", "v6"]);
    cards([
      ...[0, 1].map((i) => ({ id: `v${i}`, s: "running", stack: "vertex", job: `wT:p${i}` })),
      { id: "v4", s: "planned", stack: "vertex" }, { id: "v5", s: "planned", stack: "vertex", priority: "p1" }, { id: "v6", s: "planned", stack: "vertex", priority: "p3" },
      { id: "v7", s: "planned", stack: "vertex" },
    ]);
    setPanes(["/v0", "/v1", "/elsewhere"]);
    expect(drain().code).toBe(0);
    expect(launches()[1]).toContain("--card v4"); // the head first
  }, 30_000);

  test("a CI-wait blocked receipt keeps the slot; a done receipt or a gone pane frees it; the drain starts the oldest", () => {
    // v1 wrote a blocked receipt: mc-autoclear made the card partial and unlinked the job; its pane still lives
    cards([
      { id: "v0", s: "running", stack: "vertex", job: "wT:p0" },
      { id: "v1", s: "partial", stack: "vertex" },
      { id: "v2", s: "running", stack: "vertex", job: "wT:p2" },
    ]);
    mkdirSync(join(dir, "state"), { recursive: true });
    writeFileSync(join(dir, "state", "spawned.jsonl"), JSON.stringify({ tsMs: 1000, pane: "wT:p1", card: "v1", stack: "vertex" }) + "\n");
    receipt("v1", "blocked", 2000, "waiting on CI: PR #12, run https://x/1, 40 jobs queued ahead since 14:05Z");
    expect(spawn("--stack", "vertex", "--card", "v4").code).toBe(6);
    expect(spawn("--stack", "vertex", "--card", "v5").code).toBe(6);
    expect(drain().code).toBe(0);
    expect(launches()).toHaveLength(0);
    expect(queue()).toHaveLength(2);
    receipt("v1", "done", 3000);
    expect(drain("--dry-run").out).toContain("DRY would start queued 🧪 test job (stack vertex, card v4)");
    expect(queue()).toHaveLength(2);
    expect(drain().code).toBe(0);
    expect(launches()).toHaveLength(1);
    expect(launches()[0]).toContain("--stack vertex --workspace wT --queue-id");
    expect(launches()[0]).toContain("--card v4");
    expect(queue().map((q) => q.card)).toEqual(["v5"]);
    // the pane of v2 is gone: one more slot
    setPanes(["/v0", "/v1"]);
    expect(drain().code).toBe(0);
    expect(queue()).toHaveLength(0);
    expect(launches().pop()).toContain("--card v5");
  }, 20_000);

  test("one job tab is one slot, also when several cards name it", () => {
    cards([
      { id: "v0", s: "running", stack: "vertex", job: "wT:p0" },
      { id: "v1", s: "running", stack: "vertex", job: "wT:p0" },
      { id: "v2", s: "running", stack: "vertex", job: "wT:p1" },
    ]);
    expect(spawn("--stack", "vertex", "--card", "v4", "--dry-run").code).toBe(0);
  });

  test("a blocked receipt that does not wait on CI frees the slot", () => {
    cards([
      { id: "v0", s: "running", stack: "vertex", job: "wT:p0" },
      { id: "v1", s: "partial", stack: "vertex" },
      { id: "v2", s: "running", stack: "vertex", job: "wT:p2" },
    ]);
    mkdirSync(join(dir, "state"), { recursive: true });
    writeFileSync(join(dir, "state", "spawned.jsonl"), JSON.stringify({ tsMs: 1000, pane: "wT:p1", card: "v1", stack: "vertex" }) + "\n");
    receipt("v1", "blocked", 2000, "needs the owner's pick");
    expect(spawn("--stack", "vertex", "--card", "v4", "--dry-run").code).toBe(0);
  });

  test("a blocked receipt does not free the slot while the spawned pane works on (card sweep-dup-live-job)", () => {
    cards([
      { id: "v0", s: "running", stack: "vertex", job: "wT:p0" },
      { id: "v1", s: "partial", stack: "vertex" },
      { id: "v2", s: "running", stack: "vertex", job: "wT:p2" },
    ]);
    writeFileSync(join(dir, "panes.json"), JSON.stringify(["/v0", "/v1", "/v2", "/elsewhere"].map((c, i) => ({
      pane_id: `wT:p${i}`, workspace_id: "wT", cwd: c, foreground_cwd: c, agent_status: i === 1 ? "working" : "idle" }))));
    mkdirSync(join(dir, "state"), { recursive: true });
    writeFileSync(join(dir, "state", "spawned.jsonl"), JSON.stringify({ tsMs: 1000, pane: "wT:p1", card: "v1", stack: "vertex" }) + "\n");
    receipt("v1", "blocked", 2000, "needs the owner's pick");
    expect(spawn("--stack", "vertex", "--card", "v4", "--dry-run").code).toBe(6);
  });

  test("finished spawned panes free the slot; working, blocked, CI-wait, new and running-card jobs hold it (card fm-spawn-dead-slots)", () => {
    // tab per pane; Herdr agent_status per pane
    const herdrPanes = (st: Record<string, { s?: string; title?: string }>) =>
      writeFileSync(join(dir, "panes.json"), JSON.stringify(Object.entries(st).map(([p, v]) => ({
        pane_id: `wT:${p}`, tab_id: `wT:t${p}`, workspace_id: "wT", cwd: `/${p}`, foreground_cwd: `/${p}`,
        agent_status: v.s, terminal_title: v.title ?? "omp" }))));
    cards([
      { id: "v0", s: "running", stack: "vertex", job: "wT:p0" }, // (d) running card with job: held even when its pane is done
      { id: "v1", s: "partial", stack: "vertex", n: "⏸️ Paused by owner" }, // (a) done pane, no receipt
      { id: "v2", s: "partial", stack: "vertex" }, // (b) done pane, CI-wait blocked receipt
      { id: "v3", s: "partial", stack: "vertex" }, // (c) working pane
    ]);
    mkdirSync(join(dir, "state"), { recursive: true });
    writeFileSync(join(dir, "state", "spawned.jsonl"), ["p1", "p2", "p3"].map((p, i) =>
      JSON.stringify({ tsMs: 1000, pane: `wT:${p}`, tab: `wT:t${p}`, card: `v${i + 1}`, stack: "vertex" })).join("\n") + "\n");
    receipt("v2", "blocked", 2000, "waiting on CI: PR #3, run https://x/2, 12 jobs queued ahead since 13:00Z");
    const live = () => {
      const r = spawn("--stack", "vertex", "--card", "v4", "--dry-run");
      return r.code === 6 ? JSON.parse(r.out).live : r.code === 0 ? "free" : `exit ${r.code}: ${r.err}`;
    };
    herdrPanes({ p0: { s: "done" }, p1: { s: "done" }, p2: { s: "done" }, p3: { s: "working" } });
    expect(live()).toEqual(["v0", "v2", "v3"]); // (a) v1 is free; (b) (c) (d) hold
    herdrPanes({ p0: { s: "done" }, p1: { s: "done" }, p2: { s: "done" }, p3: { s: "idle" } });
    expect(live()).toBe("free"); // (c) the working pane finished: its slot frees
    herdrPanes({ p0: { s: "done" }, p1: { s: "idle", title: "⠋ omp" }, p2: { s: "done" }, p3: { s: "blocked" } });
    expect(live()).toEqual(["v0", "v1", "v2", "v3"]); // spinner in the title = working; blocked = waits for input
    // a CI-wait receipt older than the spawn does not count
    receipt("v2", "blocked", 500, "waiting on CI: PR #3");
    herdrPanes({ p0: { s: "done" }, p1: { s: "done" }, p2: { s: "done" }, p3: { s: "done" } });
    expect(live()).toBe("free");
    // a CI-wait receipt without tsMs counts as written after the spawn (old behaviour kept); v3 works again
    writeFileSync(join(dir, "receipts", "v2.json"), JSON.stringify({ card: "v2", result: "blocked", summary: "waiting on CI: PR #3" }));
    herdrPanes({ p0: { s: "done" }, p1: { s: "done" }, p2: { s: "done" }, p3: { s: "working" } });
    expect(live()).toEqual(["v0", "v2", "v3"]);
    receipt("v2", "done", 3000);
    // spawns without a card, panes without tab_id: a done pane frees, a working pane holds (key = pane id)
    writeFileSync(join(dir, "state", "spawned.jsonl"), ["p5", "p6", "p7"].map((p) =>
      JSON.stringify({ tsMs: 1000, pane: `wT:${p}`, stack: "vertex" })).join("\n") + "\n");
    writeFileSync(join(dir, "panes.json"), JSON.stringify([
      { pane_id: "wT:p0", tab_id: "wT:tp0", workspace_id: "wT", agent_status: "done" },
      { pane_id: "wT:p5", workspace_id: "wT", agent_status: "done" },
      { pane_id: "wT:p6", workspace_id: "wT", agent_status: "working" },
      { pane_id: "wT:p7", workspace_id: "wT", agent_status: "blocked" },
    ]));
    expect(live()).toEqual(["v0", "wT:p6", "wT:p7"]);
    // a spawn younger than LAUNCH_HOLD_S holds its slot before the agent starts
    writeFileSync(join(dir, "state", "spawned.jsonl"), ["p1", "p2"].map((p, i) =>
      JSON.stringify({ tsMs: Date.now(), pane: `wT:${p}`, card: `v${i + 1}`, stack: "vertex" })).join("\n") + "\n");
    herdrPanes({ p0: { s: "done" }, p1: { s: "idle" }, p2: { s: "idle" } });
    expect(live()).toEqual(["v0", "v1", "v2"]);
  }, 20_000);

  test("dead OMP panes (429 retry given up, wake notice never answered) hold no slot and no live job (card fm-dead-pane-slots)", () => {
    const pane = (p: string, s: string, extra: object = {}) =>
      ({ pane_id: `wT:${p}`, tab_id: `wT:t${p}`, workspace_id: "wT", agent_status: s, terminal_title: "π > job", ...extra });
    writeFileSync(join(dir, "panes.json"), JSON.stringify([
      pane("p0", "blocked", session("s0", "error", HOURS3)), // dead: the turn ended in a 429 error 3 h ago
      pane("p1", "blocked", session("s1", "ask", HOURS3)), // an ask menu waits for the owner: alive
      pane("p2", "working", session("s2", "wake", HOURS3)), // dead: a wake notice after the last reply started no turn
      pane("p3", "blocked", session("s3", "error", 60)), // the error is 1 min old: not dead yet
      pane("p4", "working"), // no session file: alive
      pane("p5", "working", { ...session("s5", "error", HOURS3), terminal_title: "π ⠋ job" }), // spinner: alive
    ]));
    cards([
      { id: "v0", s: "running", stack: "vertex", job: "wT:p0" }, { id: "v1", s: "running", stack: "vertex", job: "wT:p1" },
      { id: "v2", s: "partial", stack: "vertex" }, { id: "v3", s: "partial", stack: "vertex" },
      { id: "v5", s: "running", stack: "vertex", job: "wT:p4" }, { id: "v6", s: "partial", stack: "vertex" },
    ]);
    mkdirSync(join(dir, "state"), { recursive: true });
    writeFileSync(join(dir, "state", "spawned.jsonl"), [["p2", "v2"], ["p3", "v3"], ["p5", "v6"]].map(([p, c]) =>
      JSON.stringify({ tsMs: 1000, pane: `wT:${p}`, tab: `wT:t${p}`, card: c, stack: "vertex" })).join("\n") + "\n");
    const r = spawn("--stack", "vertex", "--card", "v9", "--dry-run");
    expect(r.code).toBe(6);
    expect([...JSON.parse(r.out).live].sort()).toEqual(["v1", "v3", "v5", "v6"]);
    // a card whose only job pane is dead may start again (it queues here: the cap is full); a live job refuses
    expect(spawn("--stack", "vertex", "--card", "v0", "--dry-run").code).toBe(6);
    expect(spawn("--stack", "vertex", "--card", "v2", "--dry-run").code).toBe(6);
    expect(spawn("--stack", "vertex", "--card", "v1", "--dry-run").code).toBe(7);
  }, 20_000);

  test("a card already in the queue keeps its place; no second entry", () => {
    expect(spawn("--stack", "vertex", "--card", "v4").code).toBe(6);
    expect(spawn("--stack", "vertex", "--card", "v5").code).toBe(6);
    const again = spawn("--stack", "vertex", "--card", "v4");
    expect(again.code).toBe(6);
    expect(JSON.parse(again.out)).toMatchObject({ position: 1, already: true });
    expect(queue().map((q) => q.card)).toEqual(["v4", "v5"]);
    expect(calls().match(/mc set v4 planned/g)).toHaveLength(1);
  });

  test("unified model priority (owner 2026-12-01): rig-only queued cards never spill past stack_caps(); Boat-routable review cards are not provider-pinned", () => {
    // Active neonModel with Boat off: rig stack is full (3/3), so neither card may spill into the Boat lane
    writeFileSync(env.MC_AUTOGRIND_CONFIG as string, JSON.stringify({ neonModel: "n/neon", boatMaxSandboxes: 2, boatMinReserve: 1, boatClaudeModel: "" }));
    expect(spawn("--stack", "vertex", "--card", "v4").code).toBe(6);
    expect(spawn("--stack", "vertex", "--card", "v5").code).toBe(6);
    cards([
      ...[0, 1, 2].map((i) => ({ id: `v${i}`, s: "running", stack: "vertex", job: `wT:p${i}` })),
      { id: "v4", s: "planned", t: "Review the plan" }, { id: "v5", s: "planned", t: "Draw the chart" },
    ]);
    const rRig = drain();
    expect(rRig.code).toBe(0);
    expect(launches()).toHaveLength(0);
    expect(queue().map((q) => q.card)).toEqual(["v4", "v5"]);
    expect(queue().map((q) => q.model)).toEqual([undefined, undefined]);
    // Once Boat routing is available, "Review the plan" (v4) starts in Boat on n/neon (no provider pinning) while v5 waits at Boat cap 1
    const envMap = join(dir, "boat-envs.json");
    writeFileSync(envMap, JSON.stringify({ [repo.split("/").pop() as string]: "omp-public" }));
    env.MC_BOAT_MODE = "auto";
    env.MC_BOAT_ENV_MAP = envMap;
    const rBoat = drain();
    expect(rBoat.code).toBe(0);
    expect(launches()).toHaveLength(1);
    expect(launches()[0]).toContain("--card v4");
    expect(launches()[0]).toContain("--model n/neon");
    expect(queue().map((q) => q.card)).toEqual(["v5"]);
    expect(queue()[0].model).toBeUndefined();
  });

  test("unified model priority (owner 2026-12-01): full Boat fairness cap does not spill to removed boatclaude lane, and failed launch restores model=undefined", () => {
    const envMap = join(dir, "boat-envs.json");
    writeFileSync(envMap, JSON.stringify({ [repo.split("/").pop() as string]: "omp-public" }));
    env.HOME = dir;
    env.MC_BOAT_MODE = "auto";
    env.MC_BOAT_ENV_MAP = envMap;
    writeFileSync(env.MC_AUTOGRIND_CONFIG as string, JSON.stringify({
      neonModel: "antigravity-cli/gemini-4-neon", boatMaxSandboxes: 2, boatMinReserve: 1,
      boatClaudeModel: "anthropic/claude-opus-5-5", boatClaudeCaps: { vertex: 1 },
    }));
    // Boat fairness cap is full (1/1 live on v0 via spawned.jsonl mode=boat); stale boatClaudeModel in config must not spill
    mkdirSync(join(dir, "state"), { recursive: true });
    writeFileSync(join(dir, "state", "spawned.jsonl"),
      JSON.stringify({ tsMs: 1000, pane: "wT:p0", card: "v0", stack: "vertex", mode: "boat" }) + "\n");
    setPanes(["/v0"]);
    cards([
      { id: "v0", s: "running", stack: "vertex", job: "wT:p0", model: "antigravity-cli/gemini-4-neon" },
      { id: "v4", s: "planned", t: "Fix the chart" },
      { id: "v5", s: "planned", t: "Fix another chart" },
    ]);
    expect(spawn("--stack", "vertex", "--card", "v4").code).toBe(6);
    expect(queue()[0].model).toBeUndefined();
    const r = drain();
    expect(r.code).toBe(0);
    expect(launches()).toHaveLength(0);
    expect(queue().map((q) => q.card)).toEqual(["v4"]);
    expect(queue()[0].model).toBeUndefined();
    // Verify failed launch of a default-model Boat row does not permanently bake neonModel into the queue
    writeFileSync(env.MC_AUTOGRIND_CONFIG as string, JSON.stringify({
      neonModel: "antigravity-cli/gemini-4-neon", boatMaxSandboxes: 3, boatMinReserve: 1,
      boatClaudeModel: "",
    }));
    const failLauncher = join(dir, "fail-launcher");
    writeFileSync(failLauncher, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    env.MC_SPAWN_LAUNCHER = failLauncher;
    writeFileSync(join(dir, "state", "queued.jsonl"), JSON.stringify({
      id: "q-requeue-1", tsMs: Date.now(), stack: "vertex", label: "requeue-test",
      cwd: repo, task: join(dir, "task.md"), card: "v5", workspace: "wT", attempts: 0,
    }) + "\n");
    const r2 = drain();
    expect(r2.out).toContain("FAILED to start queued requeue-test");
    expect(queue()).toHaveLength(1);
    expect(queue()[0].model).toBeUndefined();
  });

  test("a closed Boat lane is no full stack: note, stderr, log and alert name the pause (card fm-spawn-queue-wait-reason)", () => {
    const envMap = join(dir, "boat-envs.json");
    writeFileSync(envMap, JSON.stringify({ [repo.split("/").pop() as string]: "omp-public" }));
    env.MC_BOAT_MODE = "auto";
    env.MC_BOAT_ENV_MAP = envMap;
    writeFileSync(env.MC_AUTOGRIND_CONFIG as string, JSON.stringify({ neonModel: "antigravity-cli/gemini-4-neon" }));
    mkdirSync(join(dir, "state"), { recursive: true });
    const until = Date.now() + 3 * 3600_000;
    writeFileSync(join(dir, "state", "neon-lane.json"), JSON.stringify({
      groups: { gemini: { pausedUntilMs: until, why: "Antigravity Gemini gemini-5h quota used up (agy /usage)", atMs: 1 } },
    }));
    const r = spawn("--stack", "vertex", "--card", "v4");
    expect(r.code).toBe(6);
    expect(JSON.parse(r.out)).toMatchObject({ queued: true, cap: 0, position: 1 });
    expect(r.err).toContain("mc-spawn: queued: the Boat lane is paused, planned opening ");
    expect(r.err).toContain("(gemini: Antigravity Gemini gemini-5h quota used up (agy /usage)). Position 1; mc-tick (spawnq) starts it when the lane opens and stack vertex has a free slot.");
    expect(calls()).toMatch(/mc set v4 planned 📥 Queued by mc-spawn: the Boat lane is closed: usage limit reached; planned opening \d\d-\d\d \d\d:\d\d \S+; position 1\. mc-tick starts it when the lane opens and stack vertex has a free slot \(queue /);
    expect(readFileSync(join(dir, "state", "mc-spawn.log"), "utf8")).toContain("gemini-5h quota used up");
    const again = spawn("--stack", "vertex", "--card", "v4");
    expect(JSON.parse(again.out)).toMatchObject({ already: true });
    expect(again.err).toContain("the Boat lane is paused");
    env.MC_SPAWN_QUEUE_ALERT_S = "0";
    const d = drain();
    expect(d.out).toContain("waits: the Boat lane is paused");
    expect(d.out).toMatch(/`v4` has waited [\d.]+ h: the Boat lane is paused.*mc-tick starts it when the lane opens/);
    for (const t of [r.err, calls(), again.err, d.out]) expect(t).not.toMatch(/at its cap|cap of 0|Close finished|Fix the Boat route/);
    expect(queue().map((q) => q.card)).toEqual(["v4"]);
    // a "forever" pause (review of this card: year > 9999 raised) never stops the drain for the rig lane
    writeFileSync(join(dir, "state", "neon-lane.json"), JSON.stringify({ groups: { gemini: { pausedUntilMs: 1e17, why: "x" } } }));
    writeFileSync(join(dir, "state", "queued.jsonl"), [["v4", "auto"], ["v5", "off"]].map(([card, boat]) => JSON.stringify({
      id: `q-${card}`, tsMs: Date.now(), stack: "vertex", label: card, cwd: repo, task: join(dir, "task.md"), card, boat,
      ...(boat === "off" ? { rigNeed: "rig systemd unit" } : {}), workspace: "wT", attempts: 0,
    })).join("\n") + "\n");
    cards([...[0, 1].map((i) => ({ id: `v${i}`, s: "running", stack: "vertex", job: `wT:p${i}` })), { id: "v4", s: "planned" }, { id: "v5", s: "planned" }]);
    const far = drain("--dry-run");
    expect(far.code).toBe(0);
    expect(far.out).toContain("v4 waits: the Boat lane is paused, planned opening more than a year away");
    expect(far.out).toContain("DRY would start queued v5");
  }, 20_000);

  test("the drain drops entries whose card is done, parked or running; a long wait gets one alert", async () => {
    expect(spawn("--stack", "vertex", "--card", "v4").code).toBe(6);
    expect(spawn("--stack", "vertex", "--card", "v5").code).toBe(6);
    expect(spawn("--stack", "vertex", "--card", "v6").code).toBe(6);
    cards([
      ...[0, 1, 2].map((i) => ({ id: `v${i}`, s: "running", stack: "vertex", job: `wT:p${i}` })),
      { id: "v4", s: "done" }, { id: "v5", s: "backlog" }, { id: "v6", s: "planned" },
    ]);
    env.MC_SPAWN_QUEUE_ALERT_S = "0";
    const r = drain();
    expect(r.out).toContain("dropped queued 🧪 test job (card v4: done)");
    expect(r.out).toContain("dropped queued 🧪 test job (card v5: backlog)");
    expect(r.out).toContain("📥 mc-spawn queue: `v6` has waited");
    expect(queue().map((q) => q.card)).toEqual(["v6"]);
    expect(queue()[0].alerted).toBeUndefined(); // the post failed (no bot): tried again next tick
    const posts: { channel?: string; text: string }[] = [];
    const srv = Bun.serve({ port: 0, fetch: async (req) => {
      posts.push((await req.json()) as { channel?: string; text: string });
      return Response.json({ ok: true, url: "https://discord/x/1" });
    } });
    env.MC_SPAWN_POST_URL = `http://127.0.0.1:${srv.port}/post`;
    try {
      const p = Bun.spawn(["python3", SCRIPT, "--drain-queue"], { env: { ...process.env, ...env }, stdout: "pipe" });
      await p.exited;
      expect(posts).toHaveLength(1);
      expect(posts[0]).toMatchObject({ channel: "omp-alerts" });
      expect(typeof queue()[0].alerted).toBe("number");
      const p2 = Bun.spawn(["python3", SCRIPT, "--drain-queue"], { env: { ...process.env, ...env }, stdout: "pipe" });
      await p2.exited;
      expect(posts).toHaveLength(1);
    } finally {
      srv.stop(true);
    }
    expect(launches()).toHaveLength(0);
  }, 20_000);

  test("a queued start that fails goes back to the head; after 3 failures it leaves the queue with a card note", () => {
    const run = (n: number) => sh(["python3", SCRIPT, "--label", "🧪 test job", "--cwd", repo, "--task", join(dir, "gone.md"),
      "--stack", "vertex", "--card", "v7", "--workspace", "wT", "--queue-id", "qF", "--queue-attempts", String(n)]);
    expect(run(0).code).toBe(1);
    expect(queue()).toMatchObject([{ id: "qF", attempts: 1, card: "v7" }]);
    expect(run(2).code).toBe(1);
    expect(queue()).toHaveLength(0);
    expect(calls()).toContain("mc set v7 partial 📥 mc-spawn queue: the queued start failed 3 times");
  });

  test("a queued start refused for a held claim waits at the head without using an attempt (card agent-coordination-protocol)", () => {
    writeFileSync(join(dir, "coord.json"), JSON.stringify({ claims: [{ resource: "pr:vertex#7", card: "v0", pane: "wT:p0", ts: Date.now(), renewed: Date.now() }], status: {}, waits: [] }));
    writeFileSync(join(dir, "task.md"), "# task\nFlow: short\nClaims: pr:vertex#7\n## Acceptance check\n");
    const r = sh(["python3", SCRIPT, "--label", "🧪 test job", "--cwd", repo, "--task", join(dir, "task.md"),
      "--stack", "vertex", "--card", "v7", "--workspace", "wT", "--queue-id", "qC", "--queue-attempts", "2"]);
    expect(r.code).toBe(8);
    expect(queue()).toMatchObject([{ id: "qC", attempts: 2, card: "v7" }]);
    expect(calls()).not.toContain("mc set v7");
    expect(refusals()).toEqual([]); // a queue drain start keeps its queue entry: no refusal record
  });

  test("--queue on an uncapped stack (card sweep-cap-handoff): the drain starts at most 2 hand-offs per tick, within the stack cap", () => {
    cards([...[1, 2, 3, 4, 5].map((i) => ({ id: `k${i}`, s: "partial", stack: "infra" })), { id: "kr", s: "running", stack: "infra", job: "wT:p3" },
      { id: "kr2", s: "running", stack: "infra", job: "wT:p4" }, { id: "kr3", s: "running", stack: "infra", job: "wT:p5" }]);
    for (const i of [1, 2, 3, 4, 5]) expect(spawn("--stack", "infra", "--card", `k${i}`, "--queue", "sweep cap").code).toBe(6);
    expect(queue().every((q) => q.handoff === "sweep cap")).toBe(true);
    // infra has three live jobs (kr, kr2, kr3 on wT:p3-p5): one hand-off slot of 4 is free (HANDOFF_CAP 4 since zero-idle)
    setPanes(["/v0", "/v1", "/v2", "/kr", "/kr2", "/kr3"]);
    // usage unreadable, above 90 % or quiet hours: hand-offs wait (mc-autogrind's limits for automatic starts)
    expect(drain().out).toContain("sweep hand-offs wait: usage unreadable");
    writeFileSync(join(dir, "usage.json"), JSON.stringify({ capacity: { anthropic: [{ accounts: 2, usedAccounts: 1.9 }] }, reports: [] }));
    expect(drain().out).toContain("sweep hand-offs wait: Claude usage 95%");
    lowUsage();
    env.MC_SPAWN_HANDOFF_QUIET = "00:00-24:00";
    expect(drain().out).toContain("sweep hand-offs wait: quiet hours");
    expect(launches()).toHaveLength(0);
    env.MC_SPAWN_HANDOFF_QUIET = "";
    expect(drain().code).toBe(0);
    expect(launches()).toHaveLength(1);
    expect(launches()[0]).toContain("--card k1");
    expect(launches()[0]).toContain("--queue-handoff sweep cap");
    // no live infra job: still at most 2 per tick (the first start's reservation counts as one)
    cards([...[2, 3, 4, 5].map((i) => ({ id: `k${i}`, s: "partial", stack: "infra" }))]);
    rmSync(join(dir, "state", "reserved.json"), { force: true });
    expect(drain().code).toBe(0);
    expect(launches()).toHaveLength(3);
    expect(queue().map((q) => q.card)).toEqual(["k4", "k5"]);
  }, 30_000);

  test("usageMax null in mc-autogrind's config turns the hand-off usage gate off; quiet hours still hold (owner 2026-11-20)", () => {
    cards([{ id: "k1", s: "partial", stack: "infra" }]);
    expect(spawn("--stack", "infra", "--card", "k1", "--queue", "sweep cap").code).toBe(6);
    setPanes(["/v0"]);
    // Claude usage 95 % with the default usageMax 0.9: the hand-off waits
    writeFileSync(join(dir, "usage.json"), JSON.stringify({ capacity: { anthropic: [{ accounts: 2, usedAccounts: 1.9 }] }, reports: [] }));
    expect(drain().out).toContain("sweep hand-offs wait: Claude usage 95%");
    // usageMax null (the rig's config since 2026-11-20): usage no longer holds it, quiet hours still do
    writeFileSync(join(dir, "autogrind-config.json"), JSON.stringify({ usageMax: null }));
    env.MC_SPAWN_HANDOFF_QUIET = "00:00-24:00";
    expect(drain().out).toContain("sweep hand-offs wait: quiet hours");
    expect(launches()).toHaveLength(0);
    env.MC_SPAWN_HANDOFF_QUIET = "";
    const out = drain().out;
    expect(out).not.toContain("sweep hand-offs wait");
    expect(launches()).toHaveLength(1);
    expect(launches()[0]).toContain("--card k1");
  });

  test("spawnq risk gate (card fm-spawnq-risk-gate): a credential or deletion hand-off never starts; a clean one does", () => {
    cards([
      { id: "s1", s: "partial", stack: "infra", risk: "secrets", t: "rotate the API key" },
      { id: "d1", s: "partial", stack: "infra", risk: "destructive", t: "purge old session DBs" },
      { id: "t1", s: "partial", stack: "infra", t: "Rotate the leaked API key, then delete the old backup repo" },
      { id: "ok", s: "partial", stack: "infra", risk: "code", t: "Add the payoff chart" },
    ]);
    for (const c of ["s1", "d1", "t1", "ok"]) expect(spawn("--stack", "infra", "--card", c, "--queue", "sweep cap").code).toBe(6);
    setPanes(["/v0"]);
    lowUsage();
    writeFileSync(join(dir, "autogrind-config.json"), JSON.stringify({ usageMax: null, handoffPerRun: 5 }));
    const dry = drain("--dry-run");
    expect(dry.out).toContain("DRY would drop queued 🧪 test job (card s1: risk gate: needs secrets/sign-in not on the rig)");
    expect(dry.out).toContain("(card d1: risk gate: destructive/irreversible work");
    expect(dry.out).toMatch(/card t1: risk gate: /);
    expect(queue()).toHaveLength(4); // a dry run changes nothing
    const out = drain().out;
    expect(out).not.toContain("gate check failed"); // the rule set loads (fail closed would hide a broken loader)
    expect(launches()).toHaveLength(1);
    expect(launches()[0]).toContain("--card ok");
    expect(queue()).toHaveLength(0);
    expect(calls()).toContain("mc set s1 partial 🛡️ mc-spawn queue did not start this sweep hand-off (sweep cap): autogrind's owner/risk rule holds it: needs secrets/sign-in not on the rig.");
    expect(calls()).toMatch(/mc set d1 partial 🛡️ .*--from planned,partial/);
    expect(readFileSync(join(dir, "state", "mc-spawn.log"), "utf8")).toContain("card s1: risk gate: needs secrets/sign-in not on the rig");
  }, 30_000);

  test("spawnq risk gate: a direct (non-hand-off) queued spawn is not gated; an unreadable rule set holds hand-offs", () => {
    cards([{ id: "s1", s: "partial", stack: "infra", risk: "secrets", t: "rotate the API key" }]);
    mkdirSync(join(dir, "state"), { recursive: true });
    writeFileSync(join(dir, "state", "queued.jsonl"), JSON.stringify({ id: "qD", tsMs: Date.now(), stack: "infra", label: "direct",
      cwd: repo, task: join(dir, "task.md"), card: "s1", workspace: "wT" }) + "\n");
    setPanes(["/v0"]);
    expect(drain().code).toBe(0);
    expect(launches()).toHaveLength(1); // Chief's own start: the owner asked for it
    writeFileSync(join(dir, "state", "queued.jsonl"), JSON.stringify({ id: "qH", tsMs: Date.now(), stack: "infra", label: "handed",
      cwd: repo, task: join(dir, "task.md"), card: "s1", workspace: "wT", handoff: "sweep cap" }) + "\n");
    lowUsage();
    env.MC_SPAWN_AUTOGRIND = join(dir, "missing-autogrind");
    try {
      expect(drain().out).toContain("handed waits: gate check failed");
      expect(launches()).toHaveLength(1);
      expect(queue()).toHaveLength(1);
    } finally {
      delete env.MC_SPAWN_AUTOGRIND;
    }
  }, 30_000);

  test("handoffPerRun in mc-autogrind's config sets the hand-off starts per tick (default 2)", () => {
    cards([1, 2, 3, 4].map((i) => ({ id: `k${i}`, s: "partial", stack: "infra" })));
    for (const i of [1, 2, 3, 4]) expect(spawn("--stack", "infra", "--card", `k${i}`, "--queue", "sweep cap").code).toBe(6);
    setPanes(["/v0"]);
    lowUsage();
    writeFileSync(join(dir, "autogrind-config.json"), JSON.stringify({ handoffPerRun: 1 }));
    expect(drain().code).toBe(0);
    expect(launches()).toHaveLength(1);
  }, 30_000);

  test("queue message (card fm-spawnq-risk-gate): a free slot behind older entries is no 'at its cap'", () => {
    expect(spawn("--stack", "vertex", "--card", "v4").code).toBe(6);
    cards([0, 1].map((i) => ({ id: `v${i}`, s: "running", stack: "vertex", job: `wT:p${i}` })));
    const r = spawn("--stack", "vertex", "--card", "v5");
    expect(r.code).toBe(6);
    expect(r.err).not.toContain("at its cap");
    expect(r.err).toContain("stack vertex has a free slot (2 live job tabs of 3: v0, v1), but 1 older queued job starts first");
    expect(calls()).toContain("mc set v5 planned 📥 Queued by mc-spawn: 1 older queued job of stack vertex starts first (2 of 3 slots used); position 2.");
  }, 20_000);

  test("--queue with a held claim still queues (card sweep-cap-handoff): the drain waits for the holder", () => {
    writeFileSync(join(dir, "coord.json"), JSON.stringify({ claims: [{ resource: "pr:vertex#7", card: "v0", pane: "wT:p0", ts: Date.now(), renewed: Date.now() }], status: {}, waits: [] }));
    writeFileSync(join(dir, "task.md"), "# task\nFlow: short\nClaims: pr:vertex#7\n## Acceptance check\n");
    const r = sh(["python3", SCRIPT, "--label", "🧪 test job", "--cwd", repo, "--task", join(dir, "task.md"),
      "--stack", "vertex", "--card", "v7", "--workspace", "wT", "--queue", "sweep cap"]);
    expect(r.code).toBe(6);
    expect(r.err).toContain("claim held (pr:vertex#7 is held by");
    expect(queue()).toMatchObject([{ card: "v7", stack: "vertex" }]);
    expect(refusals()).toEqual([]);
    // a live job of the same card still refuses (no second start of one card)
    cards([{ id: "v0", s: "running", stack: "vertex", job: "wT:p0" }]);
    writeFileSync(join(dir, "task.md"), "# task\nFlow: short\n## Acceptance check\n");
    expect(spawn("--stack", "vertex", "--card", "v0", "--queue", "sweep cap").code).toBe(7);
  });

  test("a drain between the new queue entry and `mc set planned` keeps the entry (card mc-drain-reads-cards-in-lock)", () => {
    // the fake mc runs a real drain just before the card v7 is set to planned: its state is still the old one
    writeFileSync(join(dir, "mc"), `#!/bin/bash\nprintf '%s\\n' "mc $*" >> ${dir}/calls.log\n[ "$1 $2 $3" = "set v7 planned" ] && python3 ${SCRIPT} --drain-queue >> ${dir}/drain.log 2>&1\nexit 0\n`);
    const claim = { resource: "pr:vertex#7", card: "v0", pane: "wT:p0", ts: Date.now(), renewed: Date.now() };
    for (const [what, claims, extra] of [["full stack", "", []], ["--queue", "", ["--queue", "sweep cap"]],
      ["--queue, claim held", "Claims: pr:vertex#7\n", ["--queue", "sweep cap"]]] as [string, string, string[]][])
      for (const s of ["running", "backlog"]) {
        rmSync(join(dir, "state", "queued.jsonl"), { force: true });
        rmSync(join(dir, "drain.log"), { force: true });
        writeFileSync(join(dir, "coord.json"), JSON.stringify({ claims: [claim], status: {}, waits: [] }));
        cards([...[0, 1, 2].map((i) => ({ id: `v${i}`, s: "running", stack: "vertex", job: `wT:p${i}` })), { id: "v7", s, stack: "vertex" }]);
        writeFileSync(join(dir, "task.md"), `# task\nFlow: short\n${claims}## Acceptance check\n`);
        const r = spawn("--stack", "vertex", "--card", "v7", "--workspace", "wT", ...extra);
        expect([what, s, r.code]).toEqual([what, s, 6]);
        expect(readFileSync(join(dir, "drain.log"), "utf8")).toContain("stays queued: its mc-spawn still sets the card");
        expect([what, s, queue().map((q) => q.card)]).toEqual([what, s, ["v7"]]);
        // that mc-spawn has ended: the reservation no longer counts, and the card state decides again
        expect(drain().out).toContain(`(card v7: ${s})`);
        expect(queue()).toEqual([]);
      }
  }, 60_000);

  test("drain: an entry whose Claims: are held waits in place and does not take the free slot (card agent-coordination-protocol)", () => {
    setPanes(["/v0", "/v1"]); // v2's pane is gone: one free vertex slot
    writeFileSync(join(dir, "coord.json"), JSON.stringify({ claims: [{ resource: "pr:vertex#7", card: "v0", pane: "wT:p0", ts: Date.now(), renewed: Date.now() }], status: {}, waits: [] }));
    writeFileSync(join(dir, "claims-task.md"), "# task\nFlow: short\nClaims: pr:vertex#7\n## Acceptance check\n");
    mkdirSync(join(dir, "state"), { recursive: true });
    const row = (id: string, card: string, task: string) => JSON.stringify({ id, tsMs: Date.now(), stack: "vertex", label: card, cwd: repo, task, card, workspace: "wT", attempts: 0 });
    writeFileSync(join(dir, "state", "queued.jsonl"), [row("qA", "v7", join(dir, "claims-task.md")), row("qB", "v8", join(dir, "task.md"))].join("\n") + "\n");
    const out = drain().out;
    expect(out).toContain("v7 waits: pr:vertex#7 held by card v0");
    expect(launches()).toHaveLength(1);
    expect(launches()[0]).toContain("--card v8");
    expect(queue().map((q) => q.id)).toEqual(["qA"]);
  });

  test("a drained spawn that lost the race goes back to the head without a second card note", () => {
    expect(spawn("--stack", "vertex", "--card", "v4").code).toBe(6);
    const r = spawn("--stack", "vertex", "--card", "v9", "--queue-id", "qX", "--workspace", "wT");
    expect(r.code).toBe(6);
    expect(JSON.parse(r.out).position).toBe(1);
    expect(queue().map((q) => q.card)).toEqual(["v9", "v4"]);
    expect(queue()[0].id).toBe("qX");
    expect(calls()).not.toContain("mc set v9");
  });

  test("pause and the 30-tab cap keep the queue; the cap config can lift or add caps", () => {
    expect(spawn("--stack", "vertex", "--card", "v4").code).toBe(6);
    setPanes(["/elsewhere"]);
    writeFileSync(join(dir, "paused.json"), JSON.stringify({ reason: "kernel update" }));
    expect(drain().out).toContain("paused (kernel update); queue kept");
    rmSync(join(dir, "paused.json"));
    // the home workspace and its only overflow workspace are full (hard ceiling 2): the queue waits
    env.MC_SPAWN_MAX_WORKSPACES = "2";
    writeFileSync(join(dir, "workspaces.json"), JSON.stringify([{ workspace_id: "wT", label: "Github" }, { workspace_id: "wO", label: "Github-2" }]));
    writeFileSync(join(dir, "tabs.json"), JSON.stringify(Array.from({ length: 31 }, (_, i) => ({ tab_id: `wT:t${i}` }))));
    mkdirSync(join(dir, "cards"), { recursive: true });
    writeFileSync(join(dir, "cards", "v4.json"), JSON.stringify({ id: "v4", s: "planned" }));
    expect(drain().out).toContain("workspace wT is over 30 tabs and no overflow workspace has room");
    expect(launches()).toHaveLength(0);
    expect(queue()).toHaveLength(1);
    expect(readFileSync(join(dir, "state", "mc-spawn.log"), "utf8")).toContain("wall alert cap:Github: FAILED"); // tried, not silent
    // the waiting card gets the reason in its note, once per window (a second drain writes no second note)
    expect(calls()).toContain("mc set v4 planned ⛔ mc-spawn could not start the job: mc-spawn queue: 1 queued job(s) wait");
    drain();
    expect(calls().match(/mc set v4 planned ⛔/g)).toHaveLength(1);
    rmSync(join(dir, "tabs.json"));
    delete env.MC_SPAWN_MAX_WORKSPACES;
    // a drained spawn refused by the pause goes back to the head
    writeFileSync(join(dir, "paused.json"), JSON.stringify({ reason: "p" }));
    expect(spawn("--stack", "vertex", "--card", "v8", "--queue-id", "qP", "--workspace", "wT").code).toBe(5);
    expect(queue()[0].id).toBe("qP");
    rmSync(join(dir, "paused.json"));
    // stack-caps.json: 0 lifts the vertex cap, a number caps another stack
    setPanes(["/v0", "/v1", "/v2", "/k0"]);
    rmSync(join(dir, "state", "queued.jsonl"));
    writeFileSync(join(dir, "stack-caps.json"), JSON.stringify({ vertex: 0, kb: 1 }));
    cards([...[0, 1, 2].map((i) => ({ id: `v${i}`, s: "running", stack: "vertex", job: `wT:p${i}` })), { id: "k0", s: "running", stack: "kb", job: "wT:p3" }]);
    expect(spawn("--stack", "vertex", "--card", "v4", "--dry-run").code).toBe(0);
    expect(spawn("--stack", "kb", "--card", "k1", "--dry-run").code).toBe(6);
  }, 20_000);

  test("dev freeze (card dev-freeze-gate): regular stacks wait in the queue; chief/infra start; the drain keeps them until the flag is gone", () => {
    setPanes(["/elsewhere"]);
    cards([]);
    const flag = join(dir, "frozen.json");
    writeFileSync(flag, JSON.stringify({ reason: "dev setup" }));
    const r = spawn("--stack", "kb", "--card", "k1");
    expect(r.code).toBe(6);
    expect(JSON.parse(r.out)).toMatchObject({ queued: true, frozen: "dev setup", stack: "kb" });
    expect(r.err).toContain("regular work is frozen (dev setup)");
    expect(calls()).toContain("mc set k1 planned ⏸️ Held by dev-freeze-gate");
    expect(calls()).not.toContain("tab create");
    expect(spawn("--stack", "kb", "--card", "k1").code).toBe(6);
    expect(queue().map((q) => q.card)).toEqual(["k1"]);
    expect(spawn("--stack", "infra", "--card", "i1").code).toBe(0);
    expect(calls()).toContain("tab create");
    drain();
    expect(launches()).toHaveLength(0);
    expect(queue().map((q) => q.card)).toEqual(["k1"]);
    // stop-sync: a card stopped while queued leaves the queue instead of starting
    expect(spawn("--stack", "kb", "--card", "k2").code).toBe(6);
    cards([{ id: "k2", s: "partial", n: "⏹️ Stopped: owner" }]);
    rmSync(flag);
    expect(drain().out).toContain("k2: card stopped");
    expect(launches()).toHaveLength(1);
    expect(queue()).toHaveLength(0);
  }, 20_000);

  describe("CI-wait resume (card fm-ci-wait-no-resume)", () => {
    const GREEN = { state: "OPEN", statusCheckRollup: [{ name: "lint", status: "COMPLETED", conclusion: "SUCCESS" }, { context: "cf", state: "SUCCESS" }] };
    const PENDING = { state: "OPEN", statusCheckRollup: [{ name: "lint", status: "COMPLETED", conclusion: "SUCCESS" }, { name: "core", status: "QUEUED", conclusion: "" }] };
    const FAILED = { state: "OPEN", statusCheckRollup: [{ name: "core", status: "COMPLETED", conclusion: "FAILURE" }] };
    const gh = (pr: number, d: unknown) => writeFileSync(join(dir, `gh-pr-${pr}.json`), JSON.stringify(d));
    const ledger = () => {
      const f = join(dir, "state", "ci-wait.json");
      return existsSync(f) ? JSON.parse(readFileSync(f, "utf8")) : {};
    };
    const enqueue = (card: string) => writeFileSync(join(dir, "state", "queued.jsonl"), [...queue(), { id: `q-${card}`, tsMs: Date.now(),
      stack: "vertex", label: `📈 ${card} resume`, cwd: repo, task: join(dir, "task.md"), card, workspace: "wT", no_worktree: false, attempts: 0 }]
      .map((q) => JSON.stringify(q)).join("\n") + "\n");
    let T = 0; // the receipt time: recent (receipts older than 7 days are not watched)
    const CI_SUMMARY = "waiting on CI: PR #12, run https://github.com/o/r/actions/runs/1, 40 jobs queued ahead since 14:05Z";
    beforeEach(() => {
      // fake gh: `gh pr view N --json ... [-R repo]` prints gh-pr-N.json; logs every call
      writeFileSync(join(dir, "gh"), `#!/bin/bash\nprintf '%s\\n' "gh $*" >> ${dir}/calls.log\ncat ${dir}/gh-pr-$3.json\n`);
      chmodSync(join(dir, "gh"), 0o755);
      env.MC_SPAWN_GH = join(dir, "gh");
      // v1 wrote a CI-wait receipt; mc-autoclear made it partial; its idle pane wT:p1 still lives (vertex at cap 3)
      cards([
        { id: "v0", s: "running", stack: "vertex", job: "wT:p0" },
        { id: "v1", s: "partial", stack: "vertex", t: "vertex job 1" },
        { id: "v2", s: "running", stack: "vertex", job: "wT:p2" },
      ]);
      mkdirSync(join(dir, "state"), { recursive: true });
      writeFileSync(join(dir, "task.md"), "# task\nFlow: full\n## Acceptance check\n- it works\n");
      writeFileSync(join(dir, "state", "spawned.jsonl"), JSON.stringify({ tsMs: 1000, pane: "wT:p1", tab: "wT:t1", card: "v1",
        stack: "vertex", cwd: repo, label: "📈 job one", workspace: "wT", task: join(dir, "task.md") }) + "\n");
      T = Date.now() - 60_000;
      receipt("v1", "blocked", T, CI_SUMMARY);
    });

    test("green CI: the wait ends, its slot frees and the resume starts in the same tick; other queued jobs keep waiting", () => {
      expect(spawn("--stack", "vertex", "--card", "v4").code).toBe(6);
      gh(12, PENDING);
      const p = drain();
      expect(p.code).toBe(0);
      expect(calls()).toContain("gh pr view 12 --json state,statusCheckRollup,url -R o/r");
      expect(launches()).toHaveLength(0);
      expect(queue().map((q) => q.card)).toEqual(["v4"]);
      expect(ledger()[`v1:${T}`]).toMatchObject({ pr: 12, repo: "o/r", ci: "pending" });
      // dry run on green: reports the resume and the start, writes nothing
      gh(12, GREEN);
      const d = drain("--dry-run");
      expect(d.out).toContain("DRY would have CI wait v1: PR #12 green (2 checks passed); queued its resume at the head of the vertex queue");
      expect(d.out).toContain("DRY would start queued 🔁 📈 job one (stack vertex, card v1)");
      expect(queue().map((q) => q.card)).toEqual(["v4"]);
      expect(ledger()[`v1:${T}`].ciDone).toBeUndefined();
      // one real tick
      const r = drain();
      expect(r.out).toContain("CI wait v1: PR #12 green (2 checks passed); queued its resume at the head of the vertex queue");
      expect(launches()).toHaveLength(1);
      const l = launches()[0]!;
      expect(l).toContain("--label 🔁 📈 job one");
      expect(l).toContain(`--cwd ${repo}`);
      expect(l).toContain("--card v1");
      expect(l).toContain("--no-worktree");
      expect(queue().map((q) => q.card)).toEqual(["v4"]);
      expect(typeof ledger()[`v1:${T}`].ciDone).toBe("number");
      expect(calls()).toContain("mc set v1 planned 🔁 CI wait ended: PR #12 green (2 checks passed).");
      const task = l.match(/--task (\S+)/)![1]!;
      const text = readFileSync(task, "utf8");
      expect(text).toContain("Flow: full");
      expect(text).toContain(`Original task file: \`${join(dir, "task.md")}\``);
      expect(text).toContain("## Acceptance check");
      expect(text).toContain(CI_SUMMARY);
      // the ended wait holds no slot: a second resume entry would not be needed; v4 needs a slot of its own
      const live = spawn("--stack", "vertex", "--card", "v9", "--dry-run");
      expect(JSON.parse(live.out).live).not.toContain("v1");
      // no second resume and no second gh call for the same receipt
      const n = calls().split("\n").filter((x) => x.startsWith("gh ")).length;
      drain();
      expect(launches()).toHaveLength(1);
      expect(calls().split("\n").filter((x) => x.startsWith("gh ")).length).toBe(n);
    }, 30_000);

    test("a resume task chain keeps the first task file; the resume task names the merge-back steps of its worktree", () => {
      const wt = join(dir, "scratch-wt-x");
      git("worktree", "add", "-q", "-b", "ws/x", wt);
      writeFileSync(join(dir, "state", "worktrees.json"), JSON.stringify({ worktrees: [{ repo, path: wt, branch: "ws/x", base: "origin/main", task: join(dir, "task.md"), card: "v1" }] }));
      mkdirSync(join(dir, "state", "resume"), { recursive: true });
      const older = join(dir, "state", "resume", "v1-1.md");
      writeFileSync(older, `# Resume\nFlow: full\nOriginal task file: \`${join(dir, "task.md")}\`\n## Acceptance check\n`);
      writeFileSync(join(dir, "state", "spawned.jsonl"), JSON.stringify({ tsMs: 1000, pane: "wT:p1", card: "v1", stack: "vertex",
        cwd: wt, worktree: wt, workspace: "wT", task: older }) + "\n");
      gh(12, FAILED);
      expect(drain().out).toContain("CI wait v1: PR #12 failed (1 of 1 checks failed: core)");
      const text = readFileSync(launches()[0]!.match(/--task (\S+)/)![1]!, "utf8");
      expect(text).toContain(`Original task file: \`${join(dir, "task.md")}\``);
      expect(text).toContain("CI did not pass");
      expect(text).toContain(`flock /tmp/scratch-integrate.lock git -C ${repo} merge --ff-only ws/x`);
      expect(launches()[0]).toContain(`--cwd ${wt}`);
    }, 30_000);

    test("the card's own queued resume takes over its CI-wait slot while CI still runs (does not wait behind it)", () => {
      expect(spawn("--stack", "vertex", "--card", "v4").code).toBe(6);
      enqueue("v1"); // Chief queued the resume while the old job still worked
      expect(queue().map((q) => q.card)).toEqual(["v4", "v1"]);
      gh(12, PENDING);
      drain();
      expect(launches()).toHaveLength(1);
      expect(launches()[0]).toContain("--card v1");
      expect(queue().map((q) => q.card)).toEqual(["v4"]);
      const res = JSON.parse(readFileSync(join(dir, "state", "reserved.json"), "utf8"));
      expect(res).toMatchObject([{ stack: "vertex", own: true }]);
      // the started spawn (drained, --queue-id) passes the cap check on the same slot
      const s = spawn("--stack", "vertex", "--card", "v1", "--queue-id", res[0].qid, "--workspace", "wT");
      expect(s.code).toBe(0);
      expect(calls()).toContain("tab create");
      // a fresh spawn of the card itself also starts on its own CI-wait slot (no queue)
      expect(spawn("--stack", "vertex", "--card", "v1", "--dry-run").code).toBe(0);
      // another card does not get that slot: still at the cap
      expect(spawn("--stack", "vertex", "--card", "v8", "--dry-run").code).toBe(6);
    }, 30_000);

    test("CI green and the job does not start again within 15 min: one #omp-alerts line", async () => {
      enqueue("v1"); // its queued entry ...
      writeFileSync(join(dir, "tabs.json"), JSON.stringify(Array.from({ length: 31 }, (_, i) => ({ tab_id: `wT:t${i}` }))));
      env.MC_SPAWN_MAX_WORKSPACES = "1"; // no overflow workspace: the start cannot happen
      gh(12, GREEN);
      env.MC_SPAWN_CI_ALERT_S = "0";
      const posts: { channel?: string; text: string }[] = [];
      const srv = Bun.serve({ port: 0, fetch: async (req) => {
        posts.push((await req.json()) as { channel?: string; text: string });
        return Response.json({ ok: true, url: "https://discord/x/2" });
      } });
      env.MC_SPAWN_POST_URL = `http://127.0.0.1:${srv.port}/post`;
      try {
        for (let i = 0; i < 2; i++) {
          const p = Bun.spawn(["python3", SCRIPT, "--drain-queue"], { env: { ...process.env, ...env }, stdout: "pipe" });
          await p.exited;
        }
      } finally {
        srv.stop(true);
      }
      // ... cannot start (workspace over 30 tabs, no overflow): moved to the head, one alert, no launch
      expect(launches()).toHaveLength(0);
      expect(queue()[0]).toMatchObject({ card: "v1", resume: "ci" });
      const alerts = posts.filter((p) => p.channel === "omp-alerts" && !p.text.startsWith("⛔"));
      expect(alerts).toHaveLength(1);
      expect(alerts[0]!.text).toContain("`v1`: CI for PR #12 went green and the job has not started again (queue position 1)");
      // the wall itself: one ⛔ line for both ticks (card fm-spawn-workspace-overflow)
      expect(posts.filter((p) => p.text.startsWith("⛔ mc-spawn queue: 1 queued job(s) wait"))).toHaveLength(1);
      expect(typeof ledger()[`v1:${T}`].alerted).toBe("number");
    }, 30_000);

    test("a running card is not resumed again; a receipt without a PR is not watched; old and done cards are skipped", () => {
      cards([
        { id: "v0", s: "running", stack: "vertex", job: "wT:p0" },
        { id: "v1", s: "running", stack: "vertex", job: "unit-x.service" },
        { id: "v2", s: "partial", stack: "vertex" },
        { id: "v3", s: "done", stack: "vertex" },
        { id: "v5", s: "partial", stack: "vertex" },
      ]);
      receipt("v2", "blocked", T, "waiting on CI: the pipeline");
      receipt("v3", "blocked", T, "waiting on CI: PR #13");
      receipt("v5", "blocked", Date.now() - 8 * 86400_000, "waiting on CI: PR #15");
      gh(12, GREEN);
      const r = drain();
      expect(r.out).toContain("CI wait v1: PR #12 green (2 checks passed); card already runs again");
      expect(r.out).toContain("CI wait v2: the receipt names no PR");
      expect(launches()).toHaveLength(0);
      expect(calls()).not.toContain("gh pr view 13");
      expect(calls()).not.toContain("gh pr view 15");
      expect(calls()).not.toContain("mc set v1");
      // the ended wait of the running card frees the idle pane's slot
      expect(JSON.parse(spawn("--stack", "vertex", "--card", "v9", "--dry-run").out).queued).toBeUndefined();
    }, 30_000);

    const rawReceipt = (card: string, r: Record<string, unknown>) =>
      writeFileSync(join(dir, "receipts", `${card}.json`), JSON.stringify({ card, result: "blocked", ...r }));

    test("PR from a /pull/N evidence link; merged PR ends the wait; no repo URL and no folder is not looked up", () => {
      rawReceipt("v1", { tsMs: T, summary: "waiting on CI: the deploy lane", evidence: ["https://github.com/o/r/pull/12"] });
      gh(12, { state: "MERGED", statusCheckRollup: [] });
      const r = drain();
      expect(calls()).toContain("gh pr view 12 --json state,statusCheckRollup,url -R o/r");
      expect(r.out).toContain("CI wait v1: PR #12 merged (PR merged); queued its resume");
      expect(launches()).toHaveLength(1);
      cards([{ id: "v0", s: "running", stack: "vertex", job: "wT:p0" }, { id: "v4", s: "partial", stack: "vertex" }]);
      // PR without a repo URL and no job folder: gh would read another repo's PR, so it is not looked up
      rawReceipt("v4", { tsMs: T, summary: "waiting on CI: PR #14" });
      const s2 = drain();
      expect(calls()).not.toContain("gh pr view 14");
      expect(s2.out).toContain("CI wait v4: the receipt names no PR (or no repo URL and no job folder); cannot watch it");
    }, 30_000);

    test("gh keeps failing: no slot change, one alert after the delay; a dry run writes nothing", async () => {
      // no gh-pr-12.json: the fake gh fails
      writeFileSync(join(dir, "gh"), `#!/bin/bash\nprintf '%s\\n' "gh $*" >> ${dir}/calls.log\necho 'HTTP 502' >&2\nexit 1\n`);
      env.MC_SPAWN_CI_ALERT_S = "0";
      const d = drain("--dry-run");
      expect(d.out).toContain("DRY CI wait v1: PR #12 unknown (HTTP 502)");
      expect(d.out).toContain("DRY 🔁 mc-spawn CI wait: `v1`: the CI state of PR #12 cannot be read");
      expect(existsSync(join(dir, "state", "ci-wait.json"))).toBe(false);
      const posts: { channel?: string; text: string }[] = [];
      const srv = Bun.serve({ port: 0, fetch: async (req) => {
        posts.push((await req.json()) as { channel?: string; text: string });
        return Response.json({ ok: true, url: "https://discord/x/3" });
      } });
      env.MC_SPAWN_POST_URL = `http://127.0.0.1:${srv.port}/post`;
      try {
        for (let i = 0; i < 2; i++) {
          const p = Bun.spawn(["python3", SCRIPT, "--drain-queue"], { env: { ...process.env, ...env }, stdout: "pipe" });
          await p.exited;
        }
      } finally {
        srv.stop(true);
      }
      expect(posts.filter((p) => p.channel === "omp-alerts")).toHaveLength(1);
      expect(ledger()[`v1:${T}`]).toMatchObject({ ci: "unknown" });
      expect(ledger()[`v1:${T}`].ciDone).toBeUndefined();
      expect(JSON.parse(spawn("--stack", "vertex", "--card", "v9", "--dry-run").out).live).toContain("v1");
    }, 30_000);

    test("own slot: a direct spawn of the card replaces its queued entry; a failed own launch goes back without the own mark", () => {
      enqueue("v1");
      gh(12, PENDING);
      expect(spawn("--stack", "vertex", "--card", "v1").code).toBe(0);
      expect(queue()).toHaveLength(0);
      // a drained own start whose launch fails returns to the head as a plain entry
      rmSync(join(dir, "state", "spawned.jsonl"));
      writeFileSync(join(dir, "state", "spawned.jsonl"), JSON.stringify({ tsMs: 1000, pane: "wT:p1", tab: "wT:t1", card: "v1",
        stack: "vertex", cwd: repo, workspace: "wT", task: join(dir, "task.md") }) + "\n");
      writeFileSync(join(dir, "state", "reserved.json"), "[]");
      enqueue("v1");
      writeFileSync(join(dir, "launcher"), `#!/bin/bash\nprintf '%s\\n' "launch $*" >> ${dir}/calls.log\nexit 1\n`);
      const r = drain();
      expect(r.out).toContain("FAILED to start queued 📈 v1 resume");
      expect(queue()).toHaveLength(1);
      expect(queue()[0].own).toBeUndefined();
      expect(queue()[0].card).toBe("v1");
    }, 30_000);

    test("a slow gh never stalls the drain: the CI watch stops at its time budget and the queue still starts", () => {
      writeFileSync(join(dir, "gh"), `#!/bin/bash\nprintf '%s\\n' "gh $*" >> ${dir}/calls.log\nsleep 2\ncat ${dir}/gh-pr-$3.json\n`);
      gh(12, PENDING);
      gh(15, PENDING);
      cards([
        { id: "v0", s: "running", stack: "vertex", job: "wT:p0" },
        { id: "v1", s: "partial", stack: "vertex" },
        { id: "v5", s: "partial", stack: "vertex" },
      ]);
      receipt("v5", "blocked", T, "waiting on CI: PR #15, run https://github.com/o/r/actions/runs/5");
      expect(spawn("--stack", "kb", "--card", "k1").code).toBe(0); // kb has no cap: starts at once
      writeFileSync(join(dir, "state", "queued.jsonl"), JSON.stringify({ id: "qK", tsMs: Date.now(), stack: "kb", label: "kb job",
        cwd: repo, task: join(dir, "task.md"), card: "k2", workspace: "wT", attempts: 0 }) + "\n");
      env.MC_SPAWN_CI_BUDGET_S = "1";
      const r = drain();
      expect(r.out).toContain("CI watch: time budget (1 s) used up; next tick checks v5");
      expect(calls().split("\n").filter((x) => x.startsWith("gh ")).length).toBe(1);
      expect(launches().pop()).toContain("--card k2");
    }, 30_000);

    const liveOf = () => {
      const r = spawn("--stack", "vertex", "--card", "v9", "--dry-run");
      return r.code === 6 ? JSON.parse(r.out).live : [];
    };

    test("an error while queueing the resume leaves the wait open; the next tick retries", () => {
      writeFileSync(join(dir, "state", "resume"), "not a folder"); // the resume task file cannot be written
      gh(12, GREEN);
      expect(drain().out).toContain("CI wait v1: watch failed");
      expect(launches()).toHaveLength(0);
      expect(ledger()[`v1:${T}`]).toBeUndefined();
      expect(liveOf()).toContain("v1");
      rmSync(join(dir, "state", "resume"));
      drain();
      expect(launches()).toHaveLength(1);
      expect(launches()[0]).toContain("--card v1");
    }, 30_000);

    test("a CI-wait receipt without tsMs is watched under a hash key: it holds the slot while pending, then resumes", () => {
      rawReceipt("v1", { summary: CI_SUMMARY });
      gh(12, PENDING);
      drain();
      expect(Object.keys(ledger())).toEqual([expect.stringMatching(/^v1:0:[0-9a-f]{10}$/)]);
      expect(liveOf()).toContain("v1");
      gh(12, GREEN);
      drain();
      expect(launches()).toHaveLength(1);
      expect(liveOf()).not.toContain("v1");
    }, 30_000);

    describe("a card with an open blocker (card ci-watch-respect-blockedby)", () => {
      const KEY = () => `v1:${T}`;
      const blocked = (blockerState: string, extra: Record<string, unknown> = {}, id = "b1") => cards([
        { id: "v0", s: "running", stack: "vertex", job: "wT:p0" },
        { id: "v1", s: "partial", stack: "vertex", blockedBy: "b1", ...extra },
        { id: "v2", s: "running", stack: "vertex", job: "wT:p2" },
        { id, s: blockerState, stack: "infra" },
      ]);
      const ghCalls = () => calls().split("\n").filter((x) => x.startsWith("gh ")).length;
      const editLedger = (d: Record<string, unknown>) => writeFileSync(join(dir, "state", "ci-wait.json"),
        JSON.stringify({ [KEY()]: { ...ledger()[KEY()], ...d } }));

      for (const [name, rollup] of [["green", GREEN], ["failed", FAILED]] as const) {
        test(`CI ${name}: no resume and no slot while the blocker is open; one resume with a fresh CI result when it is done`, () => {
          env.MC_SPAWN_CI_ALERT_S = "0"; // an alert would show in the output
          env.MC_SPAWN_POST_URL = "http://127.0.0.1:1/post";
          blocked("running");
          gh(12, rollup);
          const dry = drain("--dry-run");
          expect(dry.out).toContain(`DRY CI wait v1: PR #12 ${name}`);
          expect(dry.out).toContain("not resumed, waits for b1");
          expect(dry.out).not.toContain("DRY would start");
          expect(ledger()[KEY()]).toBeUndefined();
          const first = drain();
          expect(first.out).toContain("not resumed, waits for b1");
          const n = ghCalls();
          const second = drain();
          expect(ghCalls()).toBe(n); // no PR lookup while the blocker is open
          expect(first.out + second.out).not.toContain("omp-alerts");
          expect(first.out + second.out).not.toContain("has not started");
          expect(queue()).toHaveLength(0);
          expect(launches()).toHaveLength(0);
          expect(calls()).not.toContain("mc set v1");
          expect(ledger()[KEY()]).toMatchObject({ held: ["b1"] });
          expect(liveOf()).not.toContain("v1");
          // the blocker is done and the PR has a new, green CI run
          blocked("done");
          gh(12, GREEN);
          expect(drain().out).toContain("CI wait v1: PR #12 green (2 checks passed); queued its resume");
          expect(launches()).toHaveLength(1);
          expect(launches()[0]).toContain("--card v1");
          drain();
          expect(launches()).toHaveLength(1);
        }, 30_000);
      }

      test("the new CI still runs when the blocker is done: an ordinary CI wait, also for a receipt older than 7 days", () => {
        blocked("partial");
        gh(12, FAILED);
        drain();
        // 20 days later (the ledger key holds the receipt time, so the receipt gets old through the age limit)
        editLedger({ first: Date.now() - 20 * 86400_000 });
        env.MC_SPAWN_CI_MAX_AGE_S = "1";
        drain();
        expect(ledger()[KEY()]).toMatchObject({ held: ["b1"] });
        blocked("done");
        gh(12, PENDING);
        drain();
        expect(ledger()[KEY()]).toMatchObject({ ci: "pending" });
        expect(ledger()[KEY()].held).toBeUndefined();
        expect(launches()).toHaveLength(0);
        gh(12, GREEN);
        drain();
        expect(launches()).toHaveLength(1);
      }, 30_000);

      test("a blocker that comes after the resume was queued takes it out of the queue; a start by a person goes through", () => {
        const full = (b: string) => cards([
          ...[0, 2, 3].map((i) => ({ id: `v${i}`, s: "running", stack: "vertex", job: `wT:p${i}` })),
          { id: "v1", s: "planned", stack: "vertex", blockedBy: b }, { id: "b1", s: "planned", stack: "infra" },
        ]);
        env.MC_SPAWN_CI_ALERT_S = "60";
        env.MC_SPAWN_QUEUE_ALERT_S = "60";
        env.MC_SPAWN_POST_URL = "http://127.0.0.1:1/post";
        full("");
        gh(12, GREEN);
        drain();
        const [entry] = queue();
        expect(entry).toMatchObject({ card: "v1" });
        // five hours later the job still waits for a slot; its entry lost the `resume` mark in a failed start
        const { resume: _mark, ...back } = entry;
        const old = Date.now() - 5 * 3600_000;
        const late = () => {
          writeFileSync(join(dir, "state", "queued.jsonl"), JSON.stringify({ ...back, tsMs: old }) + "\n");
          writeFileSync(join(dir, "state", "ci-wait.json"), JSON.stringify({ [KEY()]: { card: "v1", first: old, pr: 12, ci: "green", ciDone: old } }));
        };
        late();
        full("b1");
        expect(drain("--dry-run").out).toContain("DRY CI wait v1: its resume leaves the queue, waits for b1");
        expect(queue()).toHaveLength(1);
        const held = drain().out;
        expect(held).toContain("CI wait v1: its resume leaves the queue, waits for b1");
        expect(queue()).toHaveLength(0); // no queue entry: no slot in mc-autogrind's count, and it does not swallow a new start
        expect(calls()).toContain("mc set v1 partial ⏳ CI wait: PR #12 green; the resume waits for b1.");
        expect(ledger()[KEY()]).toMatchObject({ held: ["b1"], heldAt: expect.any(Number) });
        blocked("planned");
        expect(spawn("--stack", "vertex", "--card", "v1", "--dry-run").code).toBe(0); // a person can start it now
        blocked("done");
        const free = drain().out; // the alert times start again: 5 hours of waiting for the blocker are no fault
        expect(launches()).toHaveLength(1);
        expect(held + free).not.toContain("has not started again");
        expect(held + free).not.toContain("has waited");
        // the rule cannot be read: the card stays held
        late();
        editLedger({ held: ["b1"], heldAt: old });
        writeFileSync(join(dir, "state", "queued.jsonl"), "");
        env.MC_SPAWN_AUTOGRIND = join(dir, "missing-autogrind");
        expect(drain().out).toContain("CI wait v1: watch failed");
        expect(ledger()[KEY()]).toMatchObject({ held: ["b1"] });
        expect(launches()).toHaveLength(1);
        delete env.MC_SPAWN_AUTOGRIND;
        // a person queued a start: it stays in the queue and starts with an open blocker
        late();
        rmSync(join(dir, "state", "reserved.json")); // the slot of the launch above
        writeFileSync(join(dir, "state", "queued.jsonl"), JSON.stringify({ ...entry, task: join(dir, "task.md") }) + "\n");
        blocked("planned");
        drain();
        expect(launches()).toHaveLength(2);
      }, 30_000);

      test("no alert counts the time of the hold; a card that moved is not held; without a queued resume the alert stays", () => {
        const old = Date.now() - 48 * 3600_000;
        const rec = (d: Record<string, unknown>) => writeFileSync(join(dir, "state", "ci-wait.json"),
          JSON.stringify({ [KEY()]: { card: "v1", first: old, pr: 12, repo: "o/r", ci: "green", ciDone: old, ...d } }));
        env.MC_SPAWN_CI_ALERT_S = "60";
        env.MC_SPAWN_POST_URL = "http://127.0.0.1:1/post";
        // released, and the PR has no checks yet: the old alert times and marks are gone
        rec({ held: ["b1"], heldAt: old, stuck: old, alerted: old, alertedStuck: old });
        blocked("done");
        gh(12, { state: "OPEN", statusCheckRollup: [] });
        expect(drain().out).not.toContain("cannot be read");
        expect(ledger()[KEY()]).toMatchObject({ heldAt: old });
        for (const k of ["held", "ciDone", "alerted", "alertedStuck"]) expect(ledger()[KEY()][k]).toBeUndefined();
        expect(ledger()[KEY()].stuck).toBeGreaterThan(old);
        // a blocker, but no queued resume (its start failed three times): the "not started" alert is sent as before
        rec({});
        blocked("planned");
        expect(drain().out).toContain("has not started again");
        expect(ledger()[KEY()].held).toBeUndefined();
        // the card moved while its resume was taken out (mc exit 3): nothing is held
        rec({});
        writeFileSync(join(dir, "state", "queued.jsonl"), JSON.stringify({ id: "q1", tsMs: Date.now(), stack: "vertex", label: "x", cwd: repo,
          task: join(dir, "state", "resume", `v1-${T}.md`), card: "v1", workspace: "wT", attempts: 0 }) + "\n");
        const mc = String(env.MC_SPAWN_MC);
        const real = readFileSync(mc, "utf8");
        writeFileSync(mc, real.replace("\n", '\n[ "$1 $3" = "set partial" ] && exit 3\n'));
        drain();
        writeFileSync(mc, real);
        expect(ledger()[KEY()].held).toBeUndefined();
      }, 30_000);

      test("a held card that a person started is not resumed again; a blockedBy ref that is no card holds nothing", () => {
        blocked("running");
        gh(12, GREEN);
        drain();
        expect(ledger()[KEY()].held).toEqual(["b1"]);
        const old = Date.now() - 48 * 3600_000;
        editLedger({ ciDone: old, heldAt: old });
        blocked("running", { s: "running", job: "wT:p1" });
        drain();
        expect(ledger()[KEY()].held).toBeUndefined();
        blocked("done");
        env.MC_SPAWN_POST_URL = "http://127.0.0.1:1/post";
        expect(drain().out).not.toContain("has not started again"); // the 48 hours of the hold do not count
        expect(launches()).toHaveLength(0);
        rmSync(join(dir, "state", "ci-wait.json"));
        blocked("running", { blockedBy: "ci:12, no-such-card" });
        drain();
        expect(launches()).toHaveLength(1);
      }, 30_000);

      test("a blocker that is done but still waits for its Boat merge request holds the card", () => {
        blocked("done", {}, "b1");
        cards([...JSON.parse(readFileSync(join(dir, "items.json"), "utf8")).items.map((c: { id: string }) =>
          c.id === "b1" ? { ...c, boatMrPending: Date.now() } : c)]);
        gh(12, GREEN);
        expect(drain().out).toContain("not resumed, waits for b1");
        expect(launches()).toHaveLength(0);
      }, 30_000);
    });

    describe("rig GitLab merge requests (card ciwait-gitlab-mr)", () => {
      const SHA = "a".repeat(40);
      const WEB = "https://omarchy-rig.example-tailnet.ts.net:8446/me/app/-";
      const LINKED = { tsMs: 0, summary: `waiting on CI: PR #342, run ${WEB}/pipelines/7, 0 jobs queued ahead`, evidence: [`${WEB}/merge_requests/342`] };
      type Pipe = { id: number; source: string; status: string; sha?: string };
      let mr: Record<string, unknown>;
      let pipes: Pipe[];
      let hits: string[];
      let srv: ReturnType<typeof Bun.serve>;
      beforeEach(() => {
        mr = { state: "opened", sha: SHA };
        pipes = [];
        hits = [];
        srv = Bun.serve({ port: 0, fetch: (req) => {
          const u = new URL(req.url);
          hits.push(u.pathname + u.search);
          if (req.headers.get("PRIVATE-TOKEN") !== "tok-1") return new Response("no", { status: 401 });
          if (u.pathname === "/api/v4/projects/me%2Fapp/merge_requests/342") return Response.json(mr);
          if (u.pathname === "/api/v4/projects/me%2Fapp/pipelines") return Response.json(pipes.map((p) => ({ sha: SHA, ...p })));
          return new Response("not found", { status: 404 });
        } });
        writeFileSync(join(dir, "gl-token"), "tok-1\n");
        env.OMP_GITLAB_TOKEN_FILE = join(dir, "gl-token");
        env.OMP_GITLAB_API = `http://127.0.0.1:${srv.port}/api/v4`;
        rawReceipt("v1", { ...LINKED, tsMs: T });
      });
      afterEach(() => void srv.stop(true));
      const tick = async (...args: string[]) => { // async: the fake GitLab runs in this process
        const p = Bun.spawn(["python3", SCRIPT, "--drain-queue", ...args], { env: { ...process.env, ...env }, stdout: "pipe", stderr: "pipe" });
        const out = await new Response(p.stdout).text();
        expect(await p.exited).toBe(0);
        return out;
      };
      const entry = () => ledger()[`v1:${T}`];

      test("the MR pipelines of the exact head decide; pending waits, green resumes once; gh is never asked", async () => {
        // a wait that the old code gave up on is watched again
        writeFileSync(join(dir, "state", "ci-wait.json"), JSON.stringify({ [`v1:${T}`]: { card: "v1", first: T, cannot: T, alertedStuck: T } }));
        pipes = [{ id: 9, source: "merge_request_event", status: "running" }, { id: 8, source: "push", status: "success" }];
        await tick();
        expect(entry()).toMatchObject({ pr: 342, repo: "gitlab:me/app", ci: "pending", detail: "MR pipeline 9 running" });
        for (const k of ["stuck", "cannot", "alertedStuck"]) expect(entry()[k]).toBeUndefined();
        expect(launches()).toHaveLength(0);
        expect(hits.some((h) => h.includes(`pipelines?sha=${SHA}&`))).toBe(true);
        pipes[0]!.status = "success";
        expect(await tick()).toContain("CI wait v1: PR #342 green (MR pipeline 9, branch pipeline 8 passed); queued its resume");
        expect(launches()).toHaveLength(1);
        const n = hits.length;
        await tick();
        expect(launches()).toHaveLength(1);
        expect(hits).toHaveLength(n);
        expect(calls()).not.toContain("gh pr view");
      }, 30_000);

      test("a failed MR pipeline resumes the job, and the resume task sends it to GitLab, not to gh", async () => {
        // live case 2026-12-27: MR !342 had a green branch pipeline and a failed MR pipeline
        pipes = [{ id: 9, source: "merge_request_event", status: "failed" }, { id: 8, source: "push", status: "success" }];
        expect(await tick()).toContain("CI wait v1: PR #342 failed (MR pipeline 9 failed); queued its resume");
        const text = readFileSync(launches()[0]!.match(/--task (\S+)/)![1]!, "utf8");
        expect(text).toContain("rig GitLab project me/app");
        expect(text).not.toContain("gh pr checks");
      }, 30_000);

      test("superseded runs do not count: newest MR pipeline, any green branch pipeline; another commit's pipeline never counts", async () => {
        pipes = [
          { id: 9, source: "push", status: "canceled" },
          { id: 8, source: "merge_request_event", status: "success" },
          { id: 7, source: "merge_request_event", status: "failed" },
          { id: 6, source: "push", status: "success" },
          { id: 5, source: "merge_request_event", status: "failed", sha: "b".repeat(40) },
        ];
        await tick();
        expect(entry()).toMatchObject({ ci: "green", detail: "MR pipeline 8, branch pipeline 6 passed" });
      }, 30_000);

      test("a canceled duplicate branch pipeline does not fail a passed MR pipeline; a failed one does", async () => {
        // live case 2026-12-28: MR !367 at 523fd90, MR pipeline 3524 passed and push pipeline 3522 was canceled
        const GREEN_3524 = "CI wait v1: PR #342 green (MR pipeline 3524 passed (branch pipeline 3522 canceled, not counted))";
        pipes = [
          { id: 3524, source: "merge_request_event", status: "running" },
          { id: 3523, source: "merge_request_event", status: "canceled" },
          { id: 3522, source: "push", status: "canceled" },
        ];
        await tick();
        expect(entry()).toMatchObject({ ci: "pending", detail: "MR pipeline 3524 running" });
        pipes[0]!.status = "success";
        expect(await tick("--dry-run")).toContain(GREEN_3524);
        pipes[2]!.status = "failed";
        expect(await tick("--dry-run")).toContain("CI wait v1: PR #342 failed (branch pipeline 3522 failed)");
        pipes[2]!.status = "canceled";
        expect(await tick()).toContain(`${GREEN_3524}; queued its resume`);
        expect(launches()).toHaveLength(1);
      }, 30_000);

      test("merged MR ends the wait; no pipeline and an unreadable GitLab keep it (no token in the output)", async () => {
        await tick();
        expect(entry()).toMatchObject({ ci: "pending", detail: "no checks yet" });
        expect(typeof entry().stuck).toBe("number");
        writeFileSync(join(dir, "gl-token"), "tok-expired\nsecond line\n"); // urllib puts such a header in its error
        const bad = await tick("--dry-run");
        expect(bad).toContain("is not readable: ValueError)");
        expect(bad).not.toContain("tok-expired");
        writeFileSync(join(dir, "gl-token"), "tok-expired\n");
        const out = await tick("--dry-run");
        expect(out).toContain("PR #342 unknown (GitLab MR !342 of me/app is not readable: HTTPError 401)");
        expect(out).not.toContain("tok-expired");
        writeFileSync(join(dir, "gl-token"), "tok-1\n");
        mr = { state: "merged", sha: SHA };
        expect(await tick()).toContain("CI wait v1: PR #342 merged (MR merged); queued its resume");
      }, 30_000);

      test("a receipt without a link takes the project from the job folder's origin; \"MR !N\" counts as a number", async () => {
        pipes = [{ id: 8, source: "push", status: "success" }];
        // an MR and a GitHub origin: not watchable, and never read as GitHub PR 342
        rawReceipt("v1", { tsMs: T, summary: "Waiting on CI: MR !342 at aaaaaaa, pipeline 8" });
        git("config", "remote.origin.url", "https://github.com/o/r.git");
        expect(await tick("--dry-run")).toContain("CI wait v1: the receipt names no PR");
        git("config", "remote.origin.url", "gitlab-rig:me/app.git");
        expect(await tick("--dry-run")).toContain("CI wait v1: PR #342 green (branch pipeline 8 passed)");
        rawReceipt("v1", { tsMs: T, summary: "waiting on CI: PR #342" });
        expect(await tick("--dry-run")).toContain("CI wait v1: PR #342 green (branch pipeline 8 passed)");
        expect(calls()).not.toContain("gh pr view");
      }, 30_000);
    });

    test("the stuck alert and the not-started alert of one wait are posted once each", async () => {
      writeFileSync(join(dir, "gh"), `#!/bin/bash\n[ -f ${dir}/gh-pr-$3.json ] || exit 1\ncat ${dir}/gh-pr-$3.json\n`);
      writeFileSync(join(dir, "tabs.json"), JSON.stringify(Array.from({ length: 31 }, (_, i) => ({ tab_id: `wT:t${i}` }))));
      env.MC_SPAWN_MAX_WORKSPACES = "1"; // no overflow workspace: the resume cannot start
      env.MC_SPAWN_CI_ALERT_S = "0";
      const posts: { channel?: string; text: string }[] = [];
      const srv = Bun.serve({ port: 0, fetch: async (req) => {
        posts.push((await req.json()) as { channel?: string; text: string });
        return Response.json({ ok: true, url: "https://discord/x/4" });
      } });
      env.MC_SPAWN_POST_URL = `http://127.0.0.1:${srv.port}/post`;
      const tick = async () => {
        const p = Bun.spawn(["python3", SCRIPT, "--drain-queue"], { env: { ...process.env, ...env }, stdout: "pipe" });
        await p.exited;
      };
      try {
        await tick();
        await tick();
        gh(12, GREEN);
        await tick();
        await tick();
      } finally {
        srv.stop(true);
      }
      const texts = posts.filter((p) => p.channel === "omp-alerts" && !p.text.startsWith("⛔")).map((p) => p.text);
      expect(texts).toHaveLength(2);
      expect(texts[0]).toContain("the CI state of PR #12 cannot be read");
      expect(texts[1]).toContain("CI for PR #12 went green and the job has not started again (queue position 1)");
    }, 30_000);
  });
});

describe("mc-spawn channel post and --adopt (owner 2026-10-24)", () => {
  /** Fake bot /post on a free port; returns the posted bodies. */
  function fakeBot(status = 200) {
    const posts: { channel?: string; text: string; stack?: string; pane?: string; alert?: string }[] = [];
    const paths: string[] = [];
    const srv = Bun.serve({ port: 0, fetch: async (req) => {
      const b = (await req.json()) as { channel?: string; text: string };
      posts.push(b);
      paths.push(new URL(req.url).pathname);
      return status === 200 && !b.text.includes("REFUSE") ? Response.json({ ok: true, url: `https://discord/x/${b.channel ?? "thread"}` }) : Response.json({ error: "no" }, { status: status === 200 ? 400 : status });
    } });
    env.MC_SPAWN_POST_URL = `http://127.0.0.1:${srv.port}/post`;
    return { posts, paths, stop: () => srv.stop(true) };
  }
  async function run(...args: string[]) {
    const p = Bun.spawn(["python3", SCRIPT, ...args], { env: { ...process.env, ...env }, stdout: "pipe", stderr: "pipe" });
    const code = await p.exited;
    return { code, out: await new Response(p.stdout).text() };
  }
  const adopted = () => (existsSync(join(dir, "state", "adopted.json")) ? Object.keys(JSON.parse(readFileSync(join(dir, "state", "adopted.json"), "utf8"))) : []);
  const agents = (rows: object[]) => writeFileSync(join(dir, "agents.json"), JSON.stringify(rows));

  test("the waiter posts the task text in the pane's mirrored channel; ask fences never become menus", async () => {
    const bot = fakeBot();
    env.MC_SPAWN_CHANNEL_WAIT_S = "2";
    writeFileSync(join(dir, "task.md"), "# Task: demo\nDo it.\n```ask\n{}\n```\n");
    agents([{ paneId: "wT:p9", tabId: "wT:t9", channelId: "C9", archived: false }]);
    const r = await run("--await-channel", "wT:p9", "--task", join(dir, "task.md"), "--label", "🧪 demo", "--stack", "infra", "--card", "c1");
    bot.stop();
    expect(r.code).toBe(0);
    expect(bot.posts).toHaveLength(1);
    expect(bot.posts[0]!.channel).toBe("C9");
    expect(bot.posts[0]!.text).toContain("📝 **Task** (mc-spawn): 🧪 demo");
    expect(bot.posts[0]!.text).toContain("stack: infra");
    expect(bot.posts[0]!.text).toContain("Do it.");
    expect(bot.posts[0]!.text).not.toContain("```ask");
  });

  test("no channel within the deadline: the job goes to its stack thread with Stop + Chief alert (owner 2026-10-28)", async () => {
    const bot = fakeBot();
    env.MC_SPAWN_CHANNEL_WAIT_S = "1";
    agents([{ paneId: "wT:p9", channelId: "OLD", archived: true }]); // an archived entry does not count
    const r = await run("--await-channel", "wT:p9", "--task", join(dir, "task.md"), "--label", "x", "--stack", "infra", "--card", "c1");
    bot.stop();
    expect(r.code).toBe(0);
    expect(bot.paths).toEqual(["/stack-job"]);
    expect(bot.posts[0]).toMatchObject({ stack: "infra", pane: "wT:p9" });
    expect(bot.posts[0]!.text).toContain("It has no Discord channel yet. The bot keeps trying and updates this message.");
    expect(bot.posts[0]!.text).not.toContain("rate limit"); // no cause that nobody checked
    // The bot must find the line that this script writes, or a finished notice still promises more tries.
    expect(withoutWaitLine(bot.posts[0]!.text!)).not.toMatch(/no Discord channel|keeps trying|Stop/);
    expect(withoutWaitLine(bot.posts[0]!.text!)).toContain("Task file:");
    expect(bot.posts[0]!.alert).toContain("x");
    expect(readFileSync(join(dir, "state", "mc-spawn.log"), "utf8")).toContain("posted in the infra stack thread with Stop");
  });

  for (const [what, status, fg, alerts] of [
    ["gave the card back and ended", "planned", "bash", 0],
    ["left the card running in a bare shell", "running", "bash", 1],
    ["has a planned card but still runs", "planned", "omp", 1],
  ] as const) {
    test(`no channel, job ${what}: ${alerts ? "alert" : "no alert"} (card fix-boat-refresh-wait-phantom-starts)`, async () => {
      const bot = fakeBot();
      env.MC_SPAWN_CHANNEL_WAIT_S = "1";
      agents([]);
      mkdirSync(join(dir, "cards"));
      writeFileSync(join(dir, "cards", "c1.json"), JSON.stringify({ id: "c1", s: status }));
      writeFileSync(join(dir, "process-info.json"), JSON.stringify({ result: { process_info: { foreground_processes: [{ name: fg }] } } }));
      const r = await run("--await-channel", "wT:p9", "--task", join(dir, "task.md"), "--label", "x", "--stack", "infra", "--card", "c1");
      bot.stop();
      expect(r.code).toBe(0);
      expect(bot.paths).toEqual(alerts ? ["/stack-job"] : []);
    });
  }

  test("a 4xx refusal is not retried: one post, then omp-notify", async () => {
    const bot = fakeBot(400);
    env.MC_SPAWN_CHANNEL_WAIT_S = "1";
    agents([]);
    const r = await run("--await-channel", "wT:p5", "--label", "x", "--stack", "kb");
    bot.stop();
    expect(r.code).toBe(3);
    expect(bot.posts).toHaveLength(1);
    expect(calls()).toContain("notify[ntfy] --kind error");
  });

  test("a tab id resolves to its OMP pane for the Stop button", async () => {
    const bot = fakeBot();
    env.MC_SPAWN_CHANNEL_WAIT_S = "1";
    agents([]);
    writeFileSync(join(dir, "panes.json"), JSON.stringify([{ pane_id: "wT:p8", tab_id: "wT:t9", agent: "shell" }, { pane_id: "wT:p9", tab_id: "wT:t9", agent: "omp" }]));
    const r = await run("--await-channel", "wT:t9", "--label", "x", "--stack", "kb");
    bot.stop();
    expect(r.code).toBe(0);
    expect(bot.posts[0]!.pane).toBe("wT:p9");
  });

  test("stack fallback refused on every retry: exit 3 and omp-notify (ntfy when the bot route fails); never silent", async () => {
    const bot = fakeBot(503);
    env.MC_SPAWN_CHANNEL_WAIT_S = "1";
    agents([]);
    const r = await run("--await-channel", "wT:p5", "--label", "x", "--stack", "kb");
    bot.stop();
    expect(r.code).toBe(3);
    expect(bot.posts).toHaveLength(3); // MC_SPAWN_FALLBACK_DELAYS "0,0": 3 tries
    expect(bot.posts[0]!.pane).toBe("wT:p5");
    expect(calls()).toContain("notify[default] --kind error --summary Terminal job x (stack kb, pane wT:p5)");
    expect(calls()).toContain("notify[ntfy] --kind error");
    expect(readFileSync(join(dir, "state", "mc-spawn.log"), "utf8")).toContain("stack fallback FAILED");
  });

  test("a refused full post falls back to the short form", async () => {
    const bot = fakeBot();
    env.MC_SPAWN_CHANNEL_WAIT_S = "1";
    writeFileSync(join(dir, "task.md"), "REFUSE this\n");
    agents([{ paneId: "wT:p9", channelId: "C9", archived: false }]);
    const r = await run("--await-channel", "wT:p9", "--task", join(dir, "task.md"), "--label", "x", "--stack", "kb");
    bot.stop();
    expect(r.code).toBe(0);
    expect(bot.posts).toHaveLength(2);
    expect(bot.posts[1]!.text).toContain("Task file:");
  });

  test("--adopt-all: open cards with a live pane get a missing stack and one channel note; repeatable", async () => {
    const bot = fakeBot();
    env.MC_SPAWN_CHANNEL_WAIT_S = "1";
    writeFileSync(join(dir, "panes.json"), JSON.stringify([{ pane_id: "wT:p1", tab_id: "wT:t1" }, { pane_id: "wT:p2", tab_id: "wT:t2" }, { pane_id: "wT:p3", tab_id: "wT:t3" }]));
    writeFileSync(join(dir, "items.json"), JSON.stringify([
      { id: "a", s: "running", job: "wT:p1", area: "discord" },
      { id: "b", s: "running", job: "wT:p2", stack: "kb", area: "tools" },
      { id: "c", s: "running", job: "wT:p7" }, // pane gone
      { id: "d", s: "done", job: "wT:p1" },
      { id: "e", s: "running", job: "kb-daily.timer" },
      { id: "f", s: "partial", job: ["wT:t1"], area: "Something new" }, // tab id; new area -> new stack (owner 2026-10-28)
      { id: "g", s: "running", job: "wT:p3", area: "Trading: options", t: "Sell 100 XYZ SECRET" }, // trading stack ("Trading: …" too): no title in Discord
      { id: "h", s: "running", job: "wT:p2", area: "tools" }, // same pane as b: one note per pane
    ]));
    agents([{ paneId: "wT:p1", tabId: "wT:t1", channelId: "C1", archived: false }, { paneId: "wT:p2", tabId: "wT:t2", channelId: "C2", archived: false }, { paneId: "wT:p3", tabId: "wT:t3", channelId: "C3", archived: false }]);
    const dry = await run("--adopt-all", "--dry-run");
    expect(dry.out).toContain("DRY adopt wT:p1 card a stack infra (set) channel C1");
    expect(dry.out).toContain("DRY adopt wT:p2 card b stack kb channel C2");
    expect(dry.out).toContain("DRY adopt wT:t1 card f stack something-new (set) channel C1 (already noted)");
    expect(dry.out).not.toContain("card c ");
    expect(dry.out).not.toContain("card d ");
    expect(dry.out).not.toContain("card e ");
    expect(calls()).not.toContain("mc field");
    await run("--adopt-all"); // waits in-process: every note is posted when it returns

    expect(calls()).toContain("mc field a stack infra");
    expect(calls()).toContain("mc field f stack something-new");
    expect(calls()).toContain("mc field g stack trading");
    expect(bot.posts.some((p) => p.text.includes("SECRET"))).toBe(false);
    expect(bot.posts.find((p) => p.channel === "C3")!.text).toContain("g");
    expect(bot.posts.some((p) => p.text.includes("100 XYZ"))).toBe(false);
    expect(calls()).not.toContain("mc field b stack");
    expect(bot.posts.map((p) => p.channel).sort()).toEqual(["C1", "C2", "C3"]);
    expect(bot.posts[0]!.text).toContain("📌 **Terminal job** (mc-spawn --adopt)");
    expect(adopted().sort()).toEqual(["wT:p1", "wT:p2", "wT:p3"]);
    // the real mc saved the stacks: a second pass changes nothing and posts nothing
    const items = JSON.parse(readFileSync(join(dir, "items.json"), "utf8")).map((c: { stack?: string }) => ({ stack: "infra", ...c }));
    writeFileSync(join(dir, "items.json"), JSON.stringify(items));
    const mcCalls = () => calls().split("\n").filter((l) => l.startsWith("mc ")).length;
    const before = mcCalls();
    const again = await run("--adopt-all");
    bot.stop();
    expect(again.out).toContain("(already noted)");
    expect(mcCalls()).toBe(before); // nothing set again
    expect(readFileSync(join(dir, "state", "mc-spawn.log"), "utf8").match(/channel: .* posted/g)).toHaveLength(3); // noted panes start no waiter
  });

  test("--adopt sets job + stack on the card and prints the channel", async () => {
    agents([{ paneId: "wT:p1", channelId: "C1", archived: false }]);
    const r = await run("--adopt", "wT:p1", "--card", "a", "--stack", "personal");
    expect(JSON.parse(r.out)).toMatchObject({ pane: "wT:p1", card: "a", stack: "personal", channel: "C1" });
    expect(calls()).toContain("mc field a job wT:p1");
    expect(calls()).toContain("mc field a stack personal");
  });
});

describe("mc-spawn --cleanup", () => {
  function made() {
    setPanes([repo]);
    const o = JSON.parse(spawn().out);
    return o.worktree as string;
  }

  test("keeps unmerged work, dirty trees and trees with a live pane; removes merged clean idle ones", () => {
    const wt = made();
    // 1) unmerged commit -> keep
    writeFileSync(join(wt, "b.txt"), "b\n");
    sh(["git", "-C", wt, "add", "b.txt"]);
    sh(["git", "-C", wt, "commit", "-qm", "b"]);
    setPanes([]);
    let r = sh(["python3", SCRIPT, "--cleanup"]);
    expect(r.out).toContain("keep:");
    expect(r.out).toContain("not merged into main (1 commit(s) ahead)");
    expect(existsSync(wt)).toBe(true);
    // 2) merged but an untracked file -> keep
    git("merge", "-q", "--ff-only", "ws/test-job");
    writeFileSync(join(wt, "scratch.tmp"), "x");
    r = sh(["python3", SCRIPT, "--cleanup"]);
    expect(r.out).toContain("uncommitted/untracked");
    expect(existsSync(wt)).toBe(true);
    rmSync(join(wt, "scratch.tmp"));
    // 3) merged, clean, but a live pane works in it -> keep
    setPanes([wt]);
    r = sh(["python3", SCRIPT, "--cleanup"]);
    expect(r.out).toContain("live pane(s)");
    // 4) dry run lists it, removes nothing
    setPanes([]);
    r = sh(["python3", SCRIPT, "--cleanup", "--dry-run"]);
    expect(r.out).toContain("DRY would remove");
    expect(existsSync(wt)).toBe(true);
    // 5) merged, clean, idle -> removed with its branch
    r = sh(["python3", SCRIPT, "--cleanup"]);
    expect(r.out).toContain("removed:");
    expect(existsSync(wt)).toBe(false);
    expect(git("branch", "--list", "ws/test-job").out.trim()).toBe("");
    expect(git("log", "--oneline").out).toContain(" b"); // the merged work is still on main
    expect(JSON.parse(readFileSync(join(dir, "state", "worktrees.json"), "utf8")).worktrees).toEqual([]);
  });

  test("--min-age-h (daily run) keeps every tree that may still be in use or hold unsaved data", () => {
    const wt = made();
    const reg = join(dir, "state", "worktrees.json");
    const cards = (s: string) => writeFileSync(join(dir, "items.json"), JSON.stringify({ items: [{ id: "daily-x", s }] }));
    const w = JSON.parse(readFileSync(reg, "utf8"));
    const card = (id: string | null) => {
      w.worktrees[0].card = id;
      writeFileSync(reg, JSON.stringify(w));
    };
    card("daily-x");
    const daily = (...a: string[]) => sh(["python3", SCRIPT, "--cleanup", "--min-age-h", "6", ...a]);
    const kept = (why: string, ...a: string[]) => {
      expect(daily(...a).out).toContain(why);
      expect(existsSync(wt)).toBe(true);
    };
    cards("done");
    setPanes([repo]);
    kept("newer than 6 h");
    expect(daily("--min-age-h", "nan").code).toBe(2);
    const old = new Date(Date.now() - 7 * 3600_000);
    utimesSync(join(wt, ".git"), old, old);

    setPanes([]); // an unreadable pane list is not "no live job"
    expect(daily().code).toBe(1);
    expect(existsSync(wt)).toBe(true);
    setPanes([repo]);

    cards("partial");
    kept("card daily-x is partial");
    cards("done");
    card(null); // no card: nothing says the job is done
    kept("no card says its job is done");
    card("daily-old");
    kept("card daily-old is not in the tracker");
    const archive = (s: string) =>
      writeFileSync(join(dir, "items-archive-2026-01.json"), JSON.stringify({ items: [{ id: "daily-old", s }, { id: "daily-x", s: "partial" }] }));
    archive("dropped");
    kept("card daily-old is dropped");
    archive("done");
    expect(daily("--dry-run").out).toContain("DRY would remove:");
    card("daily-x"); // items.json wins over the archive

    writeFileSync(join(repo, ".git", "info", "exclude"), ".photoreal/\nnode_modules/\n");
    mkdirSync(join(wt, ".photoreal"));
    writeFileSync(join(wt, ".photoreal", "model.bin"), "x");
    kept("git-ignored files that may not be rebuildable: .photoreal/");
    rmSync(join(wt, ".photoreal"), { recursive: true });

    // .wrangler: a tree with only the cache store and build files goes, a tree with a local database stays
    writeFileSync(join(repo, ".git", "info", "exclude"), ".wrangler/\n.open-next/\nnode_modules/\n");
    const wrangler = join(wt, "web", ".wrangler");
    for (const f of ["state/v3/cache/miniflare-CacheObject/metadata.sqlite", "tmp/build/x.js", "deploy/config.json"]) {
      mkdirSync(dirname(join(wrangler, f)), { recursive: true });
      writeFileSync(join(wrangler, f), "x");
    }
    mkdirSync(join(wt, "web", ".open-next"));
    writeFileSync(join(wt, "web", ".open-next", "worker.js"), "x");
    expect(daily("--dry-run").out).toContain("DRY would remove:");
    mkdirSync(join(wt, "web", ".open-next", ".wrangler", "state/v3/d1"), { recursive: true }); // wrangler ran in the build folder
    writeFileSync(join(wt, "web", ".open-next", ".wrangler", "state/v3/d1/db.sqlite"), "x");
    kept("git-ignored files that may not be rebuildable: web/.open-next/");
    rmSync(join(wt, "web", ".open-next"), { recursive: true });
    mkdirSync(join(wrangler, "state/v3/d1"));
    writeFileSync(join(wrangler, "state/v3/d1/db.sqlite"), "x");
    kept("git-ignored files that may not be rebuildable: web/.wrangler/");
    rmSync(join(wrangler, "state/v3/d1"), { recursive: true });
    symlinkSync(dir, join(wrangler, "state/v3/r2")); // a link can point at data
    kept("git-ignored files that may not be rebuildable: web/.wrangler/");
    rmSync(join(wt, "web"), { recursive: true });

    // a build folder is rebuildable only when a rule ignores the folder itself, not when a rule ignores a file in it
    writeFileSync(join(repo, ".git", "info", "exclude"), "node_modules/\nbuild/\n");
    mkdirSync(join(wt, "build"));
    writeFileSync(join(wt, "build", "out.js"), "x");
    expect(daily("--dry-run").out).toContain("DRY would remove:");
    writeFileSync(join(repo, ".git", "info", "exclude"), "node_modules/\nprod.env\n");
    rmSync(join(wt, "build", "out.js"));
    writeFileSync(join(wt, "build", "prod.env"), "x");
    kept("git-ignored files that may not be rebuildable: build/prod.env");
    writeFileSync(join(wt, "build", ".gitkeep"), "");
    sh(["git", "-C", wt, "add", "build/.gitkeep"]);
    sh(["git", "-C", wt, "commit", "-qm", "keep"]);
    sh(["git", "-C", repo, "merge", "-q", "--ff-only", "ws/test-job"]);
    kept("git-ignored files that may not be rebuildable: build/prod.env");
    rmSync(join(wt, "build", "prod.env"));

    // the second pane list (right before a removal) finds a new pane, or uses the budget
    const herdr = readFileSync(join(dir, "herdr"), "utf8");
    const second = (cmd: string) => {
      rmSync(join(dir, "listed"), { force: true });
      writeFileSync(join(dir, "herdr"), herdr.replace("\n", `\nif [ "$1 $2" = "pane list" ]; then if [ -e ${dir}/listed ]; then ${cmd}; fi; touch ${dir}/listed; fi\n`));
    };
    second(`echo '{"result":{"panes":[]}}'; exit 0`);
    kept("a live pane started in it, or the pane list is unreadable");
    second("sleep 3");
    kept("time budget used by its checks", "--budget-s", "2.5");
    writeFileSync(join(dir, "herdr"), herdr);

    writeFileSync(join(dir, "items.json"), JSON.stringify({ items: [] })); // an unreadable tracker removes nothing
    expect(daily().code).toBe(1);
    expect(existsSync(wt)).toBe(true);
    cards("done");

    const proc = Bun.spawn(["sleep", "60"], { cwd: wt });
    kept("works in it");
    proc.kill();
    while (existsSync(`/proc/${proc.pid}/cwd`)) Bun.sleepSync(20);

    sh(["git", "-C", wt, "checkout", "-q", "--detach"]);
    kept("not on the job branch");
    sh(["git", "-C", wt, "checkout", "-q", "ws/test-job"]);

    kept("time budget used", "--budget-s", "0.000001");
    mkdirSync(join(wt, "node_modules"), { recursive: true });
    writeFileSync(join(wt, "node_modules", "a.js"), "x");
    expect(daily("--budget-s", "600").out).toContain("removed:");
    expect(existsSync(wt)).toBe(false);
  });

  test("also checks hand-made ws/* worktrees of known repos, never other branches", () => {
    made();
    git("worktree", "add", "-q", "-b", "ws/manual", `${repo}-wt-manual`);
    git("worktree", "add", "-q", "-b", "orca/x", `${repo}-wt-orca`);
    setPanes([]);
    const r = sh(["python3", SCRIPT, "--cleanup", "--dry-run"]);
    expect(r.out).toContain(`${repo}-wt-manual [ws/manual]`);
    expect(r.out).not.toContain("orca/x");
  });
});

describe("mc-spawn shared dependencies (worktree-share, store-based)", () => {
  const setupDeps = () => {
    writeFileSync(join(repo, ".gitignore"), "node_modules/\n.venv/\n");
    writeFileSync(join(repo, "bun.lock"), "lock-v1\n");
    writeFileSync(join(repo, "uv.lock"), "uv-v1\n");
    git("add", ".gitignore", "bun.lock", "uv.lock");
    git("commit", "-qm", "deps");
    sh(["mkdir", "-p", join(repo, "node_modules/pkg")]);
    writeFileSync(join(repo, "node_modules/pkg/index.js"), "x\n");
    // fake bun/uv: record argv + UV_LINK_MODE, create an own folder
    for (const [bin, folder] of [["bun", "node_modules"], ["uv", ".venv"]] as const) {
      writeFileSync(join(dir, bin), `#!/bin/bash\necho "${bin} $* link=$UV_LINK_MODE cwd=$PWD" >> ${dir}/pm.log\nmkdir -p ${folder}\n`);
      chmodSync(join(dir, bin), 0o755);
    }
    env.PATH = `${dir}:${process.env.PATH}`;
  };
  const wt = () => join(dir, "scratch-wt-x");
  const pm = () => (existsSync(join(dir, "pm.log")) ? readFileSync(join(dir, "pm.log"), "utf8") : "");
  test("worktree gets its own folders from the shared stores; never a symlink to the main checkout", () => {
    setupDeps();
    setPanes([repo]);
    const o = JSON.parse(spawn("--base", "main").out);
    expect(pm()).toContain("bun install --frozen-lockfile --backend=hardlink");
    expect(pm()).toContain("uv sync --frozen link=hardlink");
    expect(sh(["test", "-L", join(o.worktree, "node_modules")]).code).not.toBe(0);
    expect(sh(["test", "-d", join(o.worktree, "node_modules")]).code).toBe(0);
    expect(sh(["git", "-C", o.worktree, "status", "--porcelain"]).out.trim()).toBe("");
  });
  test("--share replaces a legacy writable symlink with an own install; main folder untouched", () => {
    setupDeps();
    git("worktree", "add", "-qb", "ws/x", wt(), "main");
    sh(["ln", "-s", join(repo, "node_modules"), join(wt(), "node_modules")]);
    const r = sh(["python3", SCRIPT, "--share", wt()]);
    expect(r.out).toContain("removed writable shared link");
    expect(sh(["test", "-L", join(wt(), "node_modules")]).code).not.toBe(0);
    expect(existsSync(join(repo, "node_modules/pkg/index.js"))).toBe(true);
  });
  test("cleanup unlinks a legacy link first and keeps the main checkout's node_modules", () => {
    setupDeps();
    setPanes([repo]);
    const o = JSON.parse(spawn("--base", "main").out);
    rmSync(join(o.worktree, "node_modules"), { recursive: true });
    sh(["ln", "-s", join(repo, "node_modules"), join(o.worktree, "node_modules")]);
    setPanes([]);
    const r = sh(["python3", SCRIPT, "--cleanup"]);
    expect(r.out).toContain("removed");
    expect(existsSync(o.worktree)).toBe(false);
    expect(existsSync(join(repo, "node_modules/pkg/index.js"))).toBe(true);
  });
  test("a kept (unmerged) worktree keeps its legacy link after cleanup", () => {
    setupDeps();
    setPanes([repo]);
    const o = JSON.parse(spawn("--base", "main").out);
    rmSync(join(o.worktree, "node_modules"), { recursive: true });
    sh(["ln", "-s", join(repo, "node_modules"), join(o.worktree, "node_modules")]);
    writeFileSync(join(o.worktree, "b.txt"), "b\n");
    sh(["git", "-C", o.worktree, "add", "b.txt"]);
    sh(["git", "-C", o.worktree, "commit", "-qm", "b"]);
    setPanes([]);
    const r = sh(["python3", SCRIPT, "--cleanup"]);
    expect(r.out).toContain("not merged");
    expect(sh(["test", "-L", join(o.worktree, "node_modules")]).code).toBe(0);
  });
  // card vertex-main-hooks-path: the queue drain runs with PATH=~/.local/bin:/usr/local/bin:/usr/bin, so pnpm/bun
  // (mise) were not found, nothing was installed and husky's per-worktree .husky/_ never existed (hooks silently off).
  const hookRepo = (prepare: string) => {
    setupDeps();
    writeFileSync(join(repo, "package.json"), JSON.stringify({ scripts: { prepare: "husky" } }));
    git("add", "package.json");
    git("commit", "-qm", "pkg");
    git("config", "core.hooksPath", ".husky/_");
    writeFileSync(join(dir, "bun"), `#!/bin/bash\necho "bun $*" >> ${dir}/pm.log\n`
      + `if [ "$1" = run ]; then ${prepare}; else mkdir -p node_modules; fi\n`);
    git("worktree", "add", "-qb", "ws/h", wt(), "main");
  };
  test("a minimal PATH still finds the package manager in the user tool dirs", () => {
    setupDeps();
    git("worktree", "add", "-qb", "ws/p", wt(), "main");
    env.PATH = "/usr/bin:/bin";
    env.MC_SPAWN_TOOL_DIRS = dir;
    const r = sh(["python3", SCRIPT, "--share", wt()]);
    expect(r.out).toContain(".: bun install exit 0");
    expect(existsSync(join(wt(), "node_modules"))).toBe(true);
  });
  test("a missing relative core.hooksPath is restored by the prepare script", () => {
    hookRepo(`mkdir -p .husky/_ && echo '*' > .husky/_/.gitignore && touch .husky/_/pre-push`);
    const r = sh(["python3", SCRIPT, "--share", wt()]);
    expect(pm()).toContain("bun run prepare");
    expect(r.out).toContain("hooks: .husky/_ installed by bun run prepare");
    expect(existsSync(join(wt(), ".husky/_/pre-push"))).toBe(true);
    expect(sh(["git", "-C", wt(), "status", "--porcelain"]).out.trim()).toBe("");
  });
  test("prepare that leaves the hooks dir missing is reported as a warning; present hooks are not re-run", () => {
    hookRepo("true");
    let r = sh(["python3", SCRIPT, "--share", wt()]);
    expect(r.out).toContain("hooks: WARNING .husky/_ still missing after bun run prepare");
    sh(["mkdir", "-p", join(wt(), ".husky/_")]);
    writeFileSync(join(dir, "pm.log"), "");
    r = sh(["python3", SCRIPT, "--share", wt()]);
    expect(r.out).toContain("hooks: .husky/_ present");
    expect(pm()).not.toContain("run prepare");
  });
  test("a failed worktree install puts a SETUP WARNING in the job prompt; a clean one does not", () => {
    setupDeps();
    setPanes([repo]);
    spawn("--base", "main");
    expect(calls()).not.toContain("SETUP WARNING");
    writeFileSync(join(dir, "bun"), `#!/bin/bash\necho "lockfile mismatch" >&2\nexit 1\n`);
    writeFileSync(join(dir, "calls.log"), "");
    spawn("--base", "main", "--slug", "y");
    expect(calls()).toContain("SETUP WARNING: the worktree's dependency/hook setup failed (.: bun install exit 1");
  });
});

describe("mc-spawn --prune-caches (card worktree-shared-deps)", () => {
  const setup = () => {
    const wt = join(dir, "scratch-wt-c");
    git("worktree", "add", "-qb", "ws/c", wt, "main");
    for (const p of [join(repo, "node_modules/.vitest-cache"), join(wt, "node_modules/.vitest-cache"),
                     join(wt, "apps/web/node_modules/.vite/deps"), join(dir, "elsewhere/.vite")]) {
      mkdirSync(p, { recursive: true });
      writeFileSync(join(p, "blob"), "x".repeat(8192));
    }
    mkdirSync(join(wt, "packages/ui/node_modules"), { recursive: true });
    sh(["ln", "-s", join(dir, "elsewhere/.vite"), join(wt, "packages/ui/node_modules/.vite")]);
    for (const p of [join(repo, "node_modules/.vitest-cache"), join(wt, "node_modules/.vitest-cache"),
                     join(wt, "apps/web/node_modules/.vite")]) sh(["find", p, "-exec", "touch", "-h", "-d", "3 hours ago", "{}", "+"]);
    return wt;
  };
  test("idle worktree: caches removed; main checkout, symlinked cache and its target stay", () => {
    const wt = setup();
    setPanes([]);
    const dry = sh(["python3", SCRIPT, "--prune-caches", "--dry-run", "--root", dir]);
    expect(dry.out).toContain("DRY would remove");
    expect(existsSync(join(wt, "node_modules/.vitest-cache/blob"))).toBe(true);
    const r = sh(["python3", SCRIPT, "--prune-caches", "--root", dir]);
    expect(r.code).toBe(0);
    expect(existsSync(join(wt, "node_modules/.vitest-cache"))).toBe(false);
    expect(existsSync(join(wt, "apps/web/node_modules/.vite"))).toBe(false);
    expect(existsSync(join(repo, "node_modules/.vitest-cache/blob"))).toBe(true);
    expect(sh(["test", "-L", join(wt, "packages/ui/node_modules/.vite")]).code).toBe(0);
    expect(existsSync(join(dir, "elsewhere/.vite/blob"))).toBe(true);
    expect(r.out).toContain("freed");
  });
  test("a worktree with a live pane or a fresh cache keeps it", () => {
    const wt = setup();
    setPanes([wt]);
    let r = sh(["python3", SCRIPT, "--prune-caches", "--root", dir]);
    expect(r.out).toContain("KEEP (live pane)");
    expect(existsSync(join(wt, "node_modules/.vitest-cache/blob"))).toBe(true);
    setPanes([]);
    writeFileSync(join(wt, "node_modules/.vitest-cache/blob"), "fresh nested write\n"); // the folder mtime stays old
    r = sh(["python3", SCRIPT, "--prune-caches", "--root", dir]);
    expect(r.out).toContain("KEEP (written in the last");
    expect(existsSync(join(wt, "node_modules/.vitest-cache/blob"))).toBe(true);
    expect(existsSync(join(wt, "apps/web/node_modules/.vite"))).toBe(false);
  });
});

describe("mc-spawn --close-finished (card tabclose-safe)", () => {
  const P = (id: string, tab: string, status = "idle", extra: Record<string, unknown> = {}) =>
    ({ pane_id: id, tab_id: tab, workspace_id: "wT", agent_status: status, terminal_title: "π > job", ...extra });
  const setup = (tabs: object[], panes: object[], items: object[], spawned: object[] = []) => {
    writeFileSync(join(dir, "tabs.json"), JSON.stringify(tabs));
    writeFileSync(join(dir, "panes.json"), JSON.stringify(panes));
    writeFileSync(join(dir, "items.json"), JSON.stringify({ items }));
    sh(["mkdir", "-p", join(dir, "state")]);
    writeFileSync(join(dir, "state", "spawned.jsonl"), spawned.map((s) => JSON.stringify(s)).join("\n") + "\n");
  };
  const run = (...a: string[]) => sh(["python3", SCRIPT, "--close-finished", "--workspace", "wT", ...a]);
  const line = (out: string, tab: string) => out.split("\n").find((l) => l.includes(`: ${tab} `)) || "";

  test("(a) a busy pane keeps the tab; an idle tab without cards closes", () => {
    setup([{ tab_id: "wT:t1", label: "a", agent_status: "done" }, { tab_id: "wT:t2", label: "b" }, { tab_id: "wT:t3", label: "c" }],
      [P("wT:p1", "wT:t1"), P("wT:p2", "wT:t2", "working"), P("wT:p3", "wT:t3", "idle", { terminal_title: "⠋ busy" })], []);
    const r = run();
    expect(line(r.out, "wT:t1")).toStartWith("closed");
    expect(line(r.out, "wT:t2")).toContain("keep");
    expect(line(r.out, "wT:t3")).toContain("keep");
    expect(calls()).toContain("tab close wT:t1");
    expect(calls()).not.toContain("tab close wT:t2");
    expect(calls()).not.toContain("tab close wT:t3");
  });

  test("(b) a live card whose job is the pane, tab id or label keeps the tab; done/backlog cards do not", () => {
    setup([1, 2, 3, 4].map((i) => ({ tab_id: `wT:t${i}`, label: `L${i}`, agent_status: "done" })),
      [1, 2, 3, 4].map((i) => P(`wT:p${i}`, `wT:t${i}`)),
      [{ id: "k1", s: "running", job: "wT:p1" }, { id: "k2", s: "partial", job: "wT:t2" },
       { id: "k3", s: "waiting", job: "L3" }, { id: "d4", s: "done", job: "wT:p4" }, { id: "b4", s: "backlog", job: "wT:p4" }]);
    const r = run("--dry-run");
    for (const t of ["wT:t1", "wT:t2", "wT:t3"]) expect(line(r.out, t)).toContain("live card job");
    expect(line(r.out, "wT:t4")).toStartWith("DRY would close");
    expect(calls()).not.toContain("tab close");
  });

  test("(c) own mc-spawn card must be done", () => {
    setup([{ tab_id: "wT:t1", label: "x" }, { tab_id: "wT:t2", label: "y" }], [P("wT:p1", "wT:t1"), P("wT:p2", "wT:t2")],
      [{ id: "c1", s: "partial" }, { id: "c2", s: "done" }], [{ tab: "wT:t1", card: "c1" }, { tab: "wT:t2", card: "c2" }]);
    const r = run("--dry-run");
    expect(line(r.out, "wT:t1")).toContain("own card c1 is partial");
    expect(line(r.out, "wT:t2")).toStartWith("DRY would close");
  });

  test("dead OMP panes count as idle: a dead tab closes without the own-card test unless a live card names it (card fm-dead-pane-slots)", () => {
    const tabs = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11].map((i) => ({ tab_id: `wT:t${i}`, label: `L${i}` }));
    setup(tabs, [
      P("wT:p1", "wT:t1", "blocked", session("s1", "error", HOURS3)), // dead, own card partial without receipt: closes
      P("wT:p2", "wT:t2", "working", session("s2", "wake", HOURS3)), // dead, no mc-spawn card: may be the owner's tab
      P("wT:p3", "wT:t3", "blocked", session("s3", "ask", HOURS3)), // waits on an ask menu: busy
      P("wT:p4", "wT:t4", "blocked", session("s4", "error", 60)), // fresh error: busy
      P("wT:p5", "wT:t5", "blocked", session("s5", "error", HOURS3)), // dead, but a running card names it
      P("wT:p6", "wT:t6", "working", { ...session("s6", "error", HOURS3), terminal_title: "π ⠋ job" }), // spinner: busy
      P("wT:p7", "wT:t7", "working", session("s7", "final", HOURS3)), // final reply, no notice: may sleep on a timer
      P("wT:p8", "wT:t8", "blocked", session("s8", "error", HOURS3)), // dead OMP pane, but ...
      P("wT:p8b", "wT:t8", "unknown", { label: "Terminal" }), // ... a Terminal pane runs something (fake: omp, not its shell)
      P("wT:p9", "wT:t9", "blocked", session("s9", "error", HOURS3)), // one dead agent pane and ...
      P("wT:p9b", "wT:t9", "working", { agent: "claude" }), // ... one live agent pane: busy
      P("wT:p10", "wT:t10", "working", session("s10", "advisor", HOURS3)), // advisor note after a final reply: no wake
      P("wT:p11", "wT:t11", "blocked", session("s11", "auth", HOURS3)), // 401: waits for the owner's /login
    ], [{ id: "c1", s: "partial" }, { id: "k5", s: "running", job: "wT:p5" }, { id: "c7", s: "partial" }, { id: "c8", s: "done" }],
    [{ tab: "wT:t1", card: "c1" }, { tab: "wT:t5", card: "k5" }, { tab: "wT:t7", card: "c7" }, { tab: "wT:t8", card: "c8" }]);
    const r = run();
    expect(line(r.out, "wT:t1")).toStartWith("closed");
    expect(line(r.out, "wT:t1")).toContain("dead OMP pane (turn ended in an error: 429 This request would exceed");
    expect(line(r.out, "wT:t1")).toContain("own card c1 partial (job pane dead)");
    expect(line(r.out, "wT:t2")).toContain("(may be an owner tab); dead OMP pane (1 wake notice(s) after the last reply started no turn");
    const kept: [string, string][] = [["wT:t3", "wT:p3"], ["wT:t4", "wT:p4"], ["wT:t6", "wT:p6"], ["wT:t7", "wT:p7"],
      ["wT:t8", "wT:p8b"], ["wT:t9", "wT:p9b"], ["wT:t10", "wT:p10"], ["wT:t11", "wT:p11"]]; // tab, the pane that keeps it
    for (const [t, busy] of kept) expect(line(r.out, t)).toEndWith(`pane(s) not idle/done: ${busy}`);
    expect(line(r.out, "wT:t5")).toContain("live card job: k5; dead OMP pane");
    expect(calls()).toContain("tab close wT:t1");
    expect(calls().match(/tab close/g)).toHaveLength(1);
    expect(readFileSync(join(dir, "state", "mc-spawn.log"), "utf8")).toContain(`session ${join(dir, "s1.jsonl")}`);
  });

  test("idle tab with no mc-spawn card and no Herdr done status is kept (DYR incident)", () => {
    setup([{ tab_id: "wT:t1", label: "DYR narration", agent_status: "idle" }], [P("wT:p1", "wT:t1")], []);
    const r = run();
    expect(line(r.out, "wT:t1")).toContain("may be an owner tab");
    expect(calls()).not.toContain("tab close");
  });

  test("focused and Chief tabs are kept", () => {
    setup([{ tab_id: "wT:t1", label: "x", focused: true }, { tab_id: "wT:t2", label: "Chief" }],
      [P("wT:p1", "wT:t1"), P("wT:p2", "wT:t2")], []);
    const r = run();
    expect(r.out).not.toContain("closed: wT");
    expect(calls()).not.toContain("tab close");
  });

  test("restore duplicates: same label, one tab holds the card job -> the other closes, the job tab stays", () => {
    setup([{ tab_id: "wT:t1", label: "DYR narration" }, { tab_id: "wT:t2", label: "DYR narration" }],
      [P("wT:p1", "wT:t1"), P("wT:p2", "wT:t2")], [{ id: "dyr", s: "running", job: "wT:p2" }]);
    const r = run();
    expect(line(r.out, "wT:t1")).toContain("restore duplicate");
    expect(line(r.out, "wT:t2")).toContain("live card job: dyr");
    expect(calls()).toContain("tab close wT:t1");
    expect(calls()).not.toContain("tab close wT:t2");
  });

  test("duplicates where the card names only the label: both kept (cannot tell which is live)", () => {
    setup([{ tab_id: "wT:t1", label: "dup" }, { tab_id: "wT:t2", label: "dup" }],
      [P("wT:p1", "wT:t1"), P("wT:p2", "wT:t2")], [{ id: "c", s: "running", job: "dup" }]);
    const r = run("--dry-run");
    expect(r.out).not.toContain("DRY would close");
  });

  test("a tab the refusal marks [done] closes even with a backlog own card and a Terminal pane; owner tabs stay", () => {
    setup([{ tab_id: "wT:t1", label: "📈 DS tables vx", agent_status: "done" },
           { tab_id: "wT:t2", label: "💬 vertex assistant stop", agent_status: "done" },
           { tab_id: "wT:t3", label: "Chief", agent_status: "done" },
           { tab_id: "wT:t4", label: "owner notes", agent_status: "idle" }],
      [P("wT:p1", "wT:t1"), P("wT:p1b", "wT:t1", "unknown", { terminal_title: "bash" }), P("wT:p2", "wT:t2", "done"),
       P("wT:p3", "wT:t3"), P("wT:p4", "wT:t4")],
      [{ id: "ds", s: "backlog" }], [{ tab: "wT:t1", card: "ds" }]);
    const r = run();
    expect(line(r.out, "wT:t1")).toStartWith("closed");
    expect(line(r.out, "wT:t2")).toStartWith("closed");
    expect(calls()).toContain("tab close wT:t1");
    expect(calls()).toContain("tab close wT:t2");
    expect(calls()).not.toContain("tab close wT:t3");
    expect(calls()).not.toContain("tab close wT:t4");
  });

  test("own card with a done receipt closes; a working Terminal pane still keeps a done tab", () => {
    sh(["mkdir", "-p", join(dir, "receipts")]);
    writeFileSync(join(dir, "receipts", "r1.json"), JSON.stringify({ result: "done" }));
    setup([{ tab_id: "wT:t1", label: "x" }, { tab_id: "wT:t2", label: "y", agent_status: "done" }],
      [P("wT:p1", "wT:t1"), P("wT:p2", "wT:t2", "working")], [{ id: "r1", s: "partial" }], [{ tab: "wT:t1", card: "r1" }]);
    const r = sh(["env", `MC_SPAWN_RECEIPTS=${join(dir, "receipts")}`, "python3", SCRIPT, "--close-finished", "--workspace", "wT", "--dry-run"]);
    expect(line(r.out, "wT:t1")).toStartWith("DRY would close");
    expect(line(r.out, "wT:t2")).toContain("keep");
  });

  test("Herdr done + own card running/waiting keeps the tab", () => {
    setup([{ tab_id: "wT:t1", label: "💹 IWM hold", agent_status: "done" }, { tab_id: "wT:t2", label: "w", agent_status: "done" }],
      [P("wT:p1", "wT:t1", "done"), P("wT:p2", "wT:t2", "done")],
      [{ id: "iwm", s: "running" }, { id: "w", s: "waiting" }], [{ tab: "wT:t1", card: "iwm" }, { tab: "wT:t2", card: "w" }]);
    const r = run();
    expect(line(r.out, "wT:t1")).toContain("live job");
    expect(line(r.out, "wT:t2")).toContain("live job");
    expect(calls()).not.toContain("tab close");
  });

  test("cap hit: closes finished tabs once before the cap is checked again", () => {
    setPanes([repo]);
    const tabs = Array.from({ length: 31 }, (_, i) => ({ tab_id: `wT:t${i}`, label: `L${i}`, agent_status: i === 5 ? "done" : "idle" }));
    writeFileSync(join(dir, "tabs.json"), JSON.stringify(tabs));
    const pl = JSON.parse(readFileSync(join(dir, "panes.json"), "utf8"));
    pl.push({ pane_id: "wT:p5", tab_id: "wT:t5", workspace_id: "wT", agent_status: "done", terminal_title: "π > x" });
    writeFileSync(join(dir, "panes.json"), JSON.stringify(pl));
    writeFileSync(join(dir, "items.json"), JSON.stringify({ items: [] }));
    const r = spawn();
    expect(r.err).toContain("closing finished tabs once");
    expect(calls()).toContain("tab close wT:t5");
  });

  test("refusal message suggests --close-finished (overflow off)", () => {
    setPanes([repo]);
    env.MC_SPAWN_MAX_WORKSPACES = "1";
    writeFileSync(join(dir, "tabs.json"), JSON.stringify(Array.from({ length: 31 }, (_, i) => ({ tab_id: `wT:t${i}` }))));
    const err = spawn().err;
    expect(err).toContain("mc-spawn --close-finished --dry-run");
    expect(err).toContain("overflow is off: MC_SPAWN_MAX_WORKSPACES=1");
  });
});

describe("mc-spawn default base (card vertex-ws-branches-unrelated-history)", () => {
  const defaultBase = (clone: string) =>
    sh(["python3", "-c", `import runpy,sys;print(runpy.run_path(${JSON.stringify(SCRIPT)},run_name="x")["default_base"](sys.argv[1]))`, clone]);

  test("refreshes a stale cached origin/HEAD from the remote default branch", () => {
    // remote: default branch `live`; a stale `main` with unrelated history also exists
    const remote = join(dir, "remote.git");
    git("branch", "-m", "live");
    git("checkout", "-q", "--orphan", "main");
    git("commit", "-qm", "stale root");
    sh(["git", "clone", "-q", "--bare", repo, remote]);
    sh(["git", "-C", remote, "symbolic-ref", "HEAD", "refs/heads/live"]);
    const clone = join(dir, "clone");
    sh(["git", "clone", "-q", remote, clone]);
    // the clone cached `main` as origin/HEAD (default branch changed after the clone)
    sh(["git", "-C", clone, "remote", "set-head", "origin", "main"]);
    const r = defaultBase(clone);
    expect(r.err).toBe("");
    expect(r.out.trim()).toBe("origin/live");
  });

  test("keeps the cached origin/HEAD when the remote is unreachable", () => {
    // default branch `live`, so the main/master fallback cannot give the same answer
    const remote = join(dir, "remote.git");
    git("branch", "-m", "live");
    sh(["git", "clone", "-q", "--bare", repo, remote]);
    const clone = join(dir, "clone");
    sh(["git", "clone", "-q", remote, clone]);
    rmSync(remote, { recursive: true, force: true });
    expect(defaultBase(clone).out.trim()).toBe("origin/live");
  });
});

describe("ci_state rollup: superseded cancelled runs (card fm-ci-superseded-runs)", () => {
  const SCRIPT_P = join(import.meta.dir, "..", "..", "scripts", "mc-spawn");
  const state = (checks: unknown[]) => {
    const code = `import runpy,json,sys;g=runpy.run_path(${JSON.stringify(SCRIPT_P)},run_name="x");print(json.dumps(g["rollup_state"](json.load(sys.stdin))))`;
    const r = Bun.spawnSync(["python3", "-c", code], { stdin: Buffer.from(JSON.stringify(checks)) });
    return JSON.parse(r.stdout.toString());
  };
  const run = (wf: string, id: number, name: string, conclusion: string, status = "COMPLETED") =>
    ({ __typename: "CheckRun", workflowName: wf, name, status, conclusion, detailsUrl: `https://github.com/o/r/actions/runs/${id}/job/1` });
  test("PR #156 fixture: cancelled draft run + green newest run -> green", () => {
    const fx = JSON.parse(readFileSync(join(import.meta.dir, "..", "fixtures", "pr156-rollup.json"), "utf8"));
    expect(state(fx)).toEqual(["green", "18 checks passed"]); // all 18 newest-run checks kept, 5 draft-run checks dropped
  });
  test("superseded cancelled run + green newest -> green", () => {
    expect(state([run("CI", 1, "core", "CANCELLED"), run("CI", 1, "gate", "FAILURE"), run("CI", 2, "core", "SUCCESS")])[0]).toBe("green");
  });
  test("single cancelled run -> failed", () => {
    expect(state([run("CI", 1, "core", "CANCELLED")])[0]).toBe("failed");
  });
  test("newest run failing -> failed", () => {
    expect(state([run("CI", 1, "core", "CANCELLED"), run("CI", 2, "core", "FAILURE")])[0]).toBe("failed");
  });
  test("push + pull_request runs, older failed not cancelled -> counted", () => {
    expect(state([run("CI", 1, "core", "FAILURE"), run("CI", 2, "core", "SUCCESS")])[0]).toBe("failed");
  });
  test("newest run running -> pending", () => {
    expect(state([run("CI", 1, "core", "CANCELLED"), run("CI", 2, "core", "", "IN_PROGRESS")])[0]).toBe("pending");
  });
  test("StatusContext kept", () => {
    expect(state([run("CI", 2, "core", "SUCCESS"), { __typename: "StatusContext", context: "x", state: "FAILURE" }])[0]).toBe("failed");
  });
  // Card safo-review-sha-ci-mr: a PR body edit starts a new review-freshness run on the same head; the newest decides.
  test("review-freshness: older failed run + newer passing run -> green; newest failing -> failed", () => {
    expect(state([run("review-freshness", 5, "review-freshness", "FAILURE"), run("review-freshness", 6, "review-freshness", "SUCCESS"), run("CI", 4, "core", "SUCCESS")])).toEqual(["green", "2 checks passed"]);
    expect(state([run("review-freshness", 5, "review-freshness", "SUCCESS"), run("review-freshness", 6, "review-freshness", "FAILURE")])[0]).toBe("failed");
    // Other workflows keep the old rule: an older failed (not cancelled) run still counts.
    expect(state([run("CI", 1, "core", "FAILURE"), run("CI", 2, "core", "SUCCESS"), run("review-freshness", 3, "review-freshness", "SUCCESS")])[0]).toBe("failed");
  });
});

// Card agent-coordination-protocol (owner 2026-11-04): one live job per card, and Claims: resources held by
// another live job refuse the spawn (gaps/gaps2 and the vertex-phases clashes, 11-01..11-03).
describe("mc-spawn coordination guard", () => {
  const cards = (list: Record<string, unknown>[]) => writeFileSync(join(dir, "items.json"), JSON.stringify({ items: list }));
  const coordFile = () => JSON.parse(readFileSync(join(dir, "coord.json"), "utf8"));

  test("a card whose running job pane is live is refused with exit 7; nothing is created", () => {
    cards([{ id: "gaps", t: "daytrader gaps", s: "running", job: "wT:p0", stack: "chief" }]);
    setPanes(["/elsewhere"]);
    const r = spawn("--card", "gaps", "--no-worktree");
    expect(r.code).toBe(7);
    expect(r.err).toContain("card gaps already has a live job (wT:p0");
    expect(calls()).not.toContain("tab create");
  });

  test("a running card whose job pane is gone may start again", () => {
    cards([{ id: "gaps", t: "daytrader gaps", s: "running", job: "wT:p7", stack: "chief" }]);
    setPanes(["/elsewhere"]);
    expect(spawn("--card", "gaps", "--no-worktree").code).toBe(0);
  });

  test("two spawns of one card back to back: the second is refused (the first pane is still starting)", () => {
    cards([{ id: "gaps", t: "daytrader gaps", s: "partial", stack: "chief" }]);
    setPanes(["/elsewhere"]);
    expect(spawn("--card", "gaps", "--no-worktree").code).toBe(0);
    // the fake mc does not set the card running: the spawned.jsonl record (launch hold) must stop the second start
    writeFileSync(join(dir, "panes.json"), JSON.stringify([{ pane_id: "wT:p0", workspace_id: "wT", cwd: "/elsewhere" }, { pane_id: "wT:p9", tab_id: "wT:t9", workspace_id: "wT", cwd: repo }]));
    const r = spawn("--card", "gaps", "--no-worktree");
    expect(r.code).toBe(7);
    expect(r.err).toContain("already has a live job (wT:p9");
    expect(refusals().map((x) => [x.card, x.rc, String(x.why).includes("already has a live job (wT:p9")])).toEqual([["gaps", 7, true]]);
  });

  test("a parallel spawn of the card in flight (reservation of a live process) refuses the second", () => {
    cards([{ id: "gaps", t: "daytrader gaps", s: "partial", stack: "chief" }]);
    mkdirSync(join(dir, "state"), { recursive: true });
    writeFileSync(join(dir, "state", "reserved.json"), JSON.stringify([{ pid: process.pid, tsMs: Date.now(), label: "gaps2", card: "gaps", guard: true }]));
    const r = spawn("--card", "gaps", "--no-worktree");
    expect(r.code).toBe(7);
    expect(r.err).toContain("starting: gaps2");
  });

  test("Claims: resources held by another live job refuse the spawn (exit 8) and name the holder", () => {
    cards([{ id: "a", t: "A", s: "running", job: "wT:p0", stack: "vertex" }, { id: "b", t: "B", s: "partial", stack: "vertex" }]);
    setPanes(["/elsewhere"]);
    writeFileSync(join(dir, "coord.json"), JSON.stringify({ claims: [{ resource: "pr:vertex#7", card: "a", pane: "wT:p0", ts: Date.now(), renewed: Date.now() }], status: {}, waits: [] }));
    writeFileSync(join(dir, "task.md"), "# task\nFlow: short\nClaims: `pr:vertex#7`, branch:vertex:ws/b\n## Acceptance check\n");
    const r = spawn("--card", "b", "--no-worktree");
    expect(r.code).toBe(8);
    expect(r.err).toContain("pr:vertex#7 is held by card a (pane wT:p0");
    expect(calls()).not.toContain("tab create");
    expect(refusals().map((x) => [x.card, x.rc])).toEqual([["b", 8]]); // card autogrind-launch-refusal-unseen
    expect(coordFile().claims.map((c: { card: string }) => c.card)).toEqual(["a"]);
  });

  test("free Claims: are taken at once and name the new pane; a bad resource is refused", () => {
    cards([{ id: "b", t: "B", s: "partial", stack: "vertex" }]);
    setPanes(["/elsewhere"]);
    writeFileSync(join(dir, "task.md"), "# task\nFlow: short\n- **Claims:** pr:vertex#7 file:vertex:src/api/**\n## Acceptance check\n");
    expect(spawn("--card", "b", "--no-worktree").code).toBe(0);
    expect(coordFile().claims).toMatchObject([{ resource: "pr:vertex#7", card: "b", pane: "wT:p9" }, { resource: "file:vertex:src/api/**", card: "b", pane: "wT:p9" }]);
    writeFileSync(join(dir, "task.md"), "# task\nFlow: short\nClaims: repo-x\n## Acceptance check\n");
    const r = spawn("--card", "c", "--no-worktree");
    expect(r.code).toBe(5);
    expect(r.err).toContain("unknown resource(s) repo-x");
  });

  test("the prompt tells the job to read the board, post status and claim resources", () => {
    cards([{ id: "b", t: "B", s: "partial", stack: "vertex" }]);
    setPanes(["/elsewhere"]);
    expect(spawn("--card", "b", "--stack", "vertex", "--no-worktree").code).toBe(0);
    expect(calls()).toContain("mc board --stack vertex before each new step");
    expect(calls()).toContain("mc claim b <resource>");
  });

  // Card sweep-dup-live-job (2026-11-05): sweep 20261105T132954 respawned final-jev-order-gate while pane wB:p1H0
  // still worked on it and held deploy:vertex-web. The card job was a label that matched no tab, and a blocked
  // receipt newer than the spawn record freed the slot; the claim was never consulted.
  describe("a live claim of the card (card sweep-dup-live-job)", () => {
    const now = Date.now();
    const MIN = 60_000;
    const state1105 = (holder: Record<string, unknown> | null, claimPane = "wT:p4") => {
      cards([{ id: "gate", t: "Final JEV order gate", s: "running", job: "🛡️ JEV gate deploy", stack: "chief" }]);
      const ps: Record<string, unknown>[] = [{ pane_id: "wT:p0", workspace_id: "wT", cwd: "/elsewhere" }];
      if (holder) ps.push({ pane_id: "wT:p4", tab_id: "wT:t4", workspace_id: "wT", cwd: "/srv/vertex", ...holder });
      writeFileSync(join(dir, "panes.json"), JSON.stringify(ps));
      mkdirSync(join(dir, "state"), { recursive: true });
      writeFileSync(join(dir, "state", "spawned.jsonl"), JSON.stringify({ card: "gate", pane: "wT:p4", tsMs: now - 180 * MIN, stack: "chief", label: "🛡️ JEV gate deploy" }) + "\n");
      mkdirSync(join(dir, "receipts"), { recursive: true });
      writeFileSync(join(dir, "receipts", "gate.json"), JSON.stringify({ card: "gate", result: "blocked", tsMs: now - 90 * MIN, summary: "waits on the owner go-live answer", pane: "wT:p4" }));
      writeFileSync(join(dir, "coord.json"), JSON.stringify({ claims: [{ resource: "deploy:vertex-web", card: "gate", pane: claimPane, ts: now - 5 * MIN, renewed: now - 5 * MIN }], status: {}, waits: [] }));
    };

    test("the 11-05 state: claim holder pane is live and busy, job label matches no tab, blocked receipt newer than the spawn -> exit 7 naming the pane", () => {
      state1105({ agent_status: "working" });
      const r = spawn("--card", "gate", "--no-worktree");
      expect(r.code).toBe(7);
      expect(r.err).toContain("card gate already has a live job (wT:p4");
      expect(calls()).not.toContain("tab create");
      const d = spawn("--card", "gate", "--no-worktree", "--dry-run");
      expect(d.code).toBe(7);
      expect(d.err).toContain("(wT:p4");
    });

    test("an idle holder pane that still exists also keeps the card live (Herdr shows working OMP panes as idle)", () => {
      state1105({ agent_status: "idle" });
      const r = spawn("--card", "gate", "--no-worktree");
      expect(r.code).toBe(7);
      expect(r.err).toContain("(wT:p4");
    });

    test("a claim whose holder pane is gone does not make the card live", () => {
      state1105(null);
      expect(spawn("--card", "gate", "--no-worktree").code).toBe(0);
    });

    test("an expired claim (no beat for 30 min) or a receipt newer than the claim does not make the card live", () => {
      state1105({ agent_status: "idle" });
      writeFileSync(join(dir, "coord.json"), JSON.stringify({ claims: [{ resource: "deploy:vertex-web", card: "gate", pane: "wT:p4", ts: now - 40 * MIN, renewed: now - 40 * MIN }], status: {}, waits: [] }));
      expect(spawn("--card", "gate", "--no-worktree", "--dry-run").code).toBe(0);
      writeFileSync(join(dir, "coord.json"), JSON.stringify({ claims: [{ resource: "deploy:vertex-web", card: "gate", pane: "wT:p4", ts: now - 100 * MIN, renewed: now - MIN }], status: {}, waits: [] }));
      expect(spawn("--card", "gate", "--no-worktree", "--dry-run").code).toBe(0);
    });

    test("a claim of another card on a live pane does not make this card live", () => {
      state1105({ agent_status: "working" });
      writeFileSync(join(dir, "coord.json"), JSON.stringify({ claims: [{ resource: "deploy:vertex-web", card: "other", pane: "wT:p4", ts: now - 5 * MIN, renewed: now - 5 * MIN }], status: {}, waits: [] }));
      cards([{ id: "gate", t: "Final JEV order gate", s: "running", job: "🛡️ JEV gate deploy", stack: "chief" }, { id: "other", t: "Other", s: "running", stack: "chief" }]);
      writeFileSync(join(dir, "receipts", "gate.json"), JSON.stringify({ card: "gate", result: "done", tsMs: now - 90 * MIN, summary: "x" }));
      expect(spawn("--card", "gate", "--no-worktree", "--dry-run").code).toBe(0);
    });

    test("without a claim: a blocked receipt does not free the slot while the spawned pane is busy; an idle pane frees it", () => {
      state1105({ agent_status: "working" });
      writeFileSync(join(dir, "coord.json"), JSON.stringify({ claims: [], status: {}, waits: [] }));
      const r = spawn("--card", "gate", "--no-worktree", "--dry-run");
      expect(r.code).toBe(7);
      expect(r.err).toContain("(wT:p4");
      state1105({ agent_status: "idle" });
      writeFileSync(join(dir, "coord.json"), JSON.stringify({ claims: [], status: {}, waits: [] }));
      expect(spawn("--card", "gate", "--no-worktree", "--dry-run").code).toBe(0);
    });

    test("a claim that names the holder's tab counts; a claim on the caller's own pane does not; bad coord.json never breaks a spawn", () => {
      state1105({ agent_status: "idle" }, "wT:t4");
      const r = spawn("--card", "gate", "--no-worktree", "--dry-run");
      expect(r.code).toBe(7);
      expect(r.err).toContain("(wT:p4");
      state1105({ agent_status: "idle" });
      env.HERDR_PANE_ID = "wT:p4"; // Chief claimed for the card from its own pane, then spawns it
      expect(spawn("--card", "gate", "--no-worktree", "--dry-run").code).toBe(0);
      env.HERDR_PANE_ID = "";
      writeFileSync(join(dir, "coord.json"), JSON.stringify({ claims: [{ card: "gate", pane: "wT:p4", ts: "x" }, 7], status: {}, waits: [] }));
      expect(spawn("--card", "gate", "--no-worktree", "--dry-run").code).toBe(0);
      writeFileSync(join(dir, "coord.json"), JSON.stringify({ claims: [{ card: "gate", pane: "wT:p4", ts: "x" }, 7,
        { resource: "deploy:vertex-web", card: "gate", pane: "wT:p4", ts: now - 5 * MIN, renewed: now - 5 * MIN }], status: {}, waits: [] }));
      expect(spawn("--card", "gate", "--no-worktree", "--dry-run").code).toBe(7); // a bad entry does not hide a good one
      writeFileSync(join(dir, "coord.json"), "{not json");
      expect(spawn("--card", "gate", "--no-worktree", "--dry-run").code).toBe(0);
    });
  });
});

describe("mc-spawn workspace overflow (owner 2026-11-20, card fm-spawn-workspace-overflow)", () => {
  const full = (ws: string, n = 31) =>
    writeFileSync(join(dir, `tabs-${ws}.json`), JSON.stringify(Array.from({ length: n }, (_, i) => ({ tab_id: `${ws}:t${i}` }))));
  const wsList = (...w: [string, string][]) =>
    writeFileSync(join(dir, "workspaces.json"), JSON.stringify(w.map(([workspace_id, label]) => ({ workspace_id, label }))));

  test("full home workspace: creates the overflow workspace Github-2; its root tab is the job tab", () => {
    setPanes(["/elsewhere"]);
    full("wT");
    const dry = spawn("--card", "o1", "--no-worktree", "--dry-run");
    expect(dry.code).toBe(0);
    expect(JSON.parse(dry.out)).toMatchObject({ workspace: null, home_workspace: "wT", new_workspace: "Github-2" });
    expect(calls()).not.toContain("workspace create"); // a dry run creates nothing
    const r = spawn("--card", "o1", "--no-worktree");
    expect(r.code).toBe(0);
    expect(calls()).toContain(`herdr workspace create --cwd ${repo} --label Github-2 --no-focus`);
    expect(calls()).toContain("herdr tab rename wN:t1 🧪 test job");
    expect(calls()).not.toContain("herdr tab create");
    expect(JSON.parse(r.out)).toMatchObject({ workspace: "wN", home_workspace: "wT", tab: "wN:t1", pane: "wN:p1" });
    expect(JSON.parse(readFileSync(join(dir, "state", "spawned.jsonl"), "utf8").trim().split("\n").at(-1)!))
      .toMatchObject({ workspace: "wN", tab: "wN:t1", card: "o1" });
    expect(calls()).toContain("mc field o1 job wN:p1");
    expect(readFileSync(join(dir, "state", "mc-spawn.log"), "utf8")).toContain("overflow: 🧪 test job starts in workspace wN (new: Github-2)");
  });

  test("an overflow workspace with room is reused; a full one is skipped; numbers fill the first free label", () => {
    setPanes(["/elsewhere"]);
    wsList(["wT", "Github"], ["wA", "Github-2"], ["wB", "Github-3"], ["wX", "Other-2"]);
    full("wT");
    full("wA");
    full("wB", 3);
    let r = spawn("--card", "o2", "--no-worktree");
    expect(r.code).toBe(0);
    expect(calls()).toContain(`herdr tab create --workspace wB --cwd ${repo} --label 🧪 test job --no-focus`);
    expect(calls()).not.toContain("workspace create");
    expect(JSON.parse(r.out).home_workspace).toBe("wT");
    // all three full: the next label is Github-4 (Other-2 belongs to another family)
    full("wB");
    r = spawn("--card", "o3", "--no-worktree");
    expect(r.code).toBe(0);
    expect(calls()).toContain("workspace create --cwd");
    expect(calls()).toContain("--label Github-4 --no-focus");
  });

  test("a caller inside an overflow workspace counts its family: home has room again, so the job goes home", () => {
    setPanes(["/elsewhere"]);
    writeFileSync(join(dir, "panes.json"), JSON.stringify([{ pane_id: "wA:p1", workspace_id: "wA", cwd: "/elsewhere" }]));
    env.HERDR_PANE_ID = "wA:p1";
    wsList(["wT", "Github"], ["wA", "Github-2"]);
    full("wA");
    full("wT", 4);
    const r = spawn("--card", "o4", "--no-worktree");
    expect(r.code).toBe(0);
    expect(calls()).toContain("herdr tab create --workspace wT");
  });

  test("--close-finished covers the home and overflow workspaces, not other families", () => {
    wsList(["wT", "Github"], ["wO", "Github-2"], ["wX", "Other"]);
    for (const w of ["wT", "wO", "wX"]) writeFileSync(join(dir, `tabs-${w}.json`), JSON.stringify([{ tab_id: `${w}:t1`, label: `${w} done`, agent_status: "done" }]));
    writeFileSync(join(dir, "panes.json"), JSON.stringify(["wT", "wO", "wX"].map((w) =>
      ({ pane_id: `${w}:p1`, tab_id: `${w}:t1`, workspace_id: w, agent_status: "idle", terminal_title: "π > job" }))));
    writeFileSync(join(dir, "items.json"), JSON.stringify({ items: [] }));
    const r = sh(["python3", SCRIPT, "--close-finished", "--workspace", "wT"]);
    expect(r.code).toBe(0);
    expect(calls()).toContain("tab close wT:t1");
    expect(calls()).toContain("tab close wO:t1");
    expect(calls()).not.toContain("tab close wX:t1");
    expect(r.out).toContain("tabs: 2; closed: 2");
  });

  test("herdr workspace create fails (bad answer or non-zero exit): exit with the reason, an #omp-alerts try, no traceback", () => {
    setPanes(["/elsewhere"]);
    full("wT");
    sh(["mv", join(dir, "herdr"), join(dir, "herdr.real")]);
    for (const [mode, body] of [["answer", `echo '{"error":"boom"}'; exit 0`], ["exit", `echo "socket gone" >&2; exit 3`]]) {
      writeFileSync(join(dir, "herdr"), `#!/bin/bash\nif [ "$1 $2" = "workspace create" ]; then printf '%s\\n' "herdr $*" >> ${dir}/calls.log; ${body}; fi\nexec ${dir}/herdr.real "$@"\n`);
      chmodSync(join(dir, "herdr"), 0o755);
      rmSync(join(dir, "state", "wall-alerts.json"), { force: true });
      const r = spawn("--card", "o5", "--no-worktree");
      expect(r.code).toBe(1);
      expect(r.err).toContain("workspace create Github-2 returned no tab/pane id");
      expect(r.err).not.toContain("Traceback");
      const log = readFileSync(join(dir, "state", "mc-spawn.log"), "utf8");
      expect(log).toContain("wall alert create:Github: FAILED"); // the fake bot is down: tried, logged, retried next time
      if (mode === "exit") expect(log).toContain("socket gone");
    }
  });

  test("a workspace Herdr no longer lists (closed overflow) falls back to Herdr's first workspace; spawned.jsonl keeps the home id", () => {
    setPanes(["/elsewhere"]);
    const r = spawn("--card", "o6", "--no-worktree", "--workspace", "wGone");
    expect(r.code).toBe(0);
    expect(calls()).toContain("herdr tab create --workspace wT");
    const row = JSON.parse(readFileSync(join(dir, "state", "spawned.jsonl"), "utf8").trim().split("\n").at(-1)!);
    expect(row).toMatchObject({ workspace: "wT", home_workspace: "wGone" });
  });

  test("a full workspace without a label refuses (no family, so no ceiling could stop new workspaces)", () => {
    setPanes(["/elsewhere"]);
    wsList(["wT", ""]);
    full("wT");
    const r = spawn("--card", "o7", "--no-worktree");
    expect(r.code).toBe(4);
    expect(r.err).toContain("workspace wT has no label, so it has no overflow workspaces");
    expect(calls()).not.toContain("workspace create");
  });
});

describe("dead-pane-free tab cap and terminal-429 --close-finished (card fm-ratelimit-dead-panes)", () => {
  const MINS6 = 6 * 60;
  const wsList = (...w: [string, string][]) =>
    writeFileSync(join(dir, "workspaces.json"), JSON.stringify(w.map(([workspace_id, label]) => ({ workspace_id, label }))));

  test("31 tabs with 4 terminal-429 dead tabs (6 min old): passes tab cap with overflow off and stays in home workspace with overflow on", () => {
    wsList(["wT", "Github"]);
    const tabs = Array.from({ length: 31 }, (_, i) => ({ tab_id: `wT:t${i}`, label: `L${i}` }));
    writeFileSync(join(dir, "tabs-wT.json"), JSON.stringify(tabs));
    // 27 live working panes + 4 dead 54h-429 panes (6 min old, blocked) held by running cards so --close-finished keeps them
    const ps = Array.from({ length: 31 }, (_, i) =>
      i < 4
        ? { pane_id: `wT:p${i}`, tab_id: `wT:t${i}`, workspace_id: "wT", cwd: "/elsewhere", agent_status: "blocked", terminal_title: "π > job", ...session(`rl${i}`, "rl54", MINS6) }
        : { pane_id: `wT:p${i}`, tab_id: `wT:t${i}`, workspace_id: "wT", cwd: "/elsewhere", agent_status: "working", terminal_title: "π ⠋ job" });
    writeFileSync(join(dir, "panes.json"), JSON.stringify(ps));
    writeFileSync(join(dir, "items.json"), JSON.stringify({ items: [0, 1, 2, 3].map((i) => ({ id: `v${i}`, s: "running", job: `wT:p${i}` })) }));
    sh(["mkdir", "-p", join(dir, "state")]);
    writeFileSync(join(dir, "state", "spawned.jsonl"), [0, 1, 2, 3].map((i) => JSON.stringify({ tab: `wT:t${i}`, pane: `wT:p${i}`, card: `v${i}` })).join("\n") + "\n");

    const savedMaxWs = env.MC_SPAWN_MAX_WORKSPACES;
    try {
      // Overflow off (MC_SPAWN_MAX_WORKSPACES=1): must still allow starting in wT (27 live <= 30, 31 total <= 60)
      env.MC_SPAWN_MAX_WORKSPACES = "1";
      const dryOff = spawn("--card", "rl-cap-1", "--no-worktree", "--dry-run");
      expect(dryOff.code).toBe(0);
      expect(JSON.parse(dryOff.out)).toMatchObject({ workspace: "wT" });

      // Overflow on: must stay in home workspace wT without creating Github-2
      delete env.MC_SPAWN_MAX_WORKSPACES;
      const dryOn = spawn("--card", "rl-cap-2", "--no-worktree", "--dry-run");
      expect(dryOn.code).toBe(0);
      expect(JSON.parse(dryOn.out)).toMatchObject({ workspace: "wT" });
      expect(JSON.parse(dryOn.out).new_workspace).toBeUndefined();

      // Real spawn with overflow on stays in wT (even though raw_full runs --close-finished opportunistically, running cards keep dead tabs)
      const live = spawn("--card", "rl-cap-3", "--no-worktree");
      expect(live.code).toBe(0);
      expect(calls()).toContain("herdr tab create --workspace wT");
      expect(calls()).not.toContain("workspace create");
    } finally {
      if (savedMaxWs !== undefined) env.MC_SPAWN_MAX_WORKSPACES = savedMaxWs;
      else delete env.MC_SPAWN_MAX_WORKSPACES;
    }
  });

  test("physical ceiling MAX_TABS * 2 (61 dead tabs): refuses when overflow off with live/total/dead counts, overflows when on", () => {
    wsList(["wT", "Github"]);
    const tabs = Array.from({ length: 61 }, (_, i) => ({ tab_id: `wT:t${i}`, label: `D${i}` }));
    writeFileSync(join(dir, "tabs-wT.json"), JSON.stringify(tabs));
    const sess = session("rl-shared", "rl54", MINS6);
    const ps = Array.from({ length: 61 }, (_, i) =>
      ({ pane_id: `wT:p${i}`, tab_id: `wT:t${i}`, workspace_id: "wT", cwd: "/elsewhere", agent_status: "blocked", terminal_title: "π > job", ...sess }));
    writeFileSync(join(dir, "panes.json"), JSON.stringify(ps));
    writeFileSync(join(dir, "items.json"), JSON.stringify({ items: [] }));

    const savedMaxWs = env.MC_SPAWN_MAX_WORKSPACES;
    try {
      env.MC_SPAWN_MAX_WORKSPACES = "1";
      const ref = spawn("--card", "rl-phys-1", "--no-worktree", "--dry-run");
      expect(ref.code).toBe(4);
      expect(ref.err).toContain("already has 0 live tabs (61 total, 61 dead; max 30, physical ceiling 60)");

      delete env.MC_SPAWN_MAX_WORKSPACES;
      const ov = spawn("--card", "rl-phys-2", "--no-worktree", "--dry-run");
      expect(ov.code).toBe(0);
      expect(JSON.parse(ov.out)).toMatchObject({ workspace: null, home_workspace: "wT", new_workspace: "Github-2" });
    } finally {
      if (savedMaxWs !== undefined) env.MC_SPAWN_MAX_WORKSPACES = savedMaxWs;
      else delete env.MC_SPAWN_MAX_WORKSPACES;
    }
  });

  test("--close-finished closes a 6-min terminal-429 dead tab held by a planned card (normal and duplicate-label), keeps a running card's dead tab", () => {
    const P = (id: string, tab: string, sName: string) =>
      ({ pane_id: id, tab_id: tab, workspace_id: "wT", agent_status: "blocked", terminal_title: "π > job", ...session(sName, "rl54", MINS6) });
    const tabs = [
      { tab_id: "wT:t1", label: "🤖 planned-card" },
      { tab_id: "wT:t2", label: "🤖 dup-planned" },
      { tab_id: "wT:t3", label: "🤖 dup-planned" },
      { tab_id: "wT:t4", label: "🤖 running-card" },
      { tab_id: "wT:t5", label: "🤖 mixed-planned" },
      { tab_id: "wT:t6", label: "🤖 mixed-planned" },
    ];
    writeFileSync(join(dir, "tabs.json"), JSON.stringify(tabs));
    writeFileSync(join(dir, "panes.json"), JSON.stringify([
      P("wT:p1", "wT:t1", "s1"),
      P("wT:p2", "wT:t2", "s2"),
      P("wT:p3", "wT:t3", "s3"),
      P("wT:p4", "wT:t4", "s4"),
      P("wT:p5", "wT:t5", "s5"),
      // t6 shares t5's label but is a live/non-dead idle tab (no mc-spawn card, not done): must NOT be closed as restore duplicate!
      { pane_id: "wT:p6", tab_id: "wT:t6", workspace_id: "wT", agent_status: "idle", terminal_title: "π > job" },
    ]));
    writeFileSync(join(dir, "items.json"), JSON.stringify({
      items: [
        { id: "c-plan", s: "planned", job: "wT:p1" },
        { id: "c-dup", s: "planned", job: "wT:p2" },
        { id: "c-run", s: "running", job: "wT:p4" },
        { id: "c-mix", s: "planned", job: "wT:p5" },
      ],
    }));
    sh(["mkdir", "-p", join(dir, "state")]);
    writeFileSync(join(dir, "state", "spawned.jsonl"), [
      { tab: "wT:t1", pane: "wT:p1", card: "c-plan" },
      { tab: "wT:t2", pane: "wT:p2", card: "c-dup" },
      { tab: "wT:t3", pane: "wT:p3", card: "c-dup" },
      { tab: "wT:t4", pane: "wT:p4", card: "c-run" },
      { tab: "wT:t5", pane: "wT:p5", card: "c-mix" },
    ].map((x) => JSON.stringify(x)).join("\n") + "\n");

    const r = sh(["python3", SCRIPT, "--close-finished", "--workspace", "wT"]);
    expect(r.code).toBe(0);
    const lineOf = (tab: string) => r.out.split("\n").find((l) => l.includes(`: ${tab} `)) || "";
    expect(lineOf("wT:t1")).toStartWith("closed");
    expect(lineOf("wT:t1")).toContain("own card c-plan planned (job pane dead)");
    expect(lineOf("wT:t2")).toStartWith("closed");
    expect(lineOf("wT:t2")).not.toContain("job lives in wT:t2");
    expect(lineOf("wT:t3")).toStartWith("closed");
    expect(lineOf("wT:t3")).not.toContain("job lives in wT:t2");
    expect(lineOf("wT:t4")).toContain("live card job: c-run");
    expect(lineOf("wT:t5")).toStartWith("closed");
    expect(lineOf("wT:t6")).toStartWith("keep");
    expect(lineOf("wT:t6")).toContain("may be an owner tab");
    expect(calls()).toContain("tab close wT:t1");
    expect(calls()).toContain("tab close wT:t2");
    expect(calls()).toContain("tab close wT:t3");
    expect(calls()).toContain("tab close wT:t5");
    expect(calls()).not.toContain("tab close wT:t4");
    expect(calls()).not.toContain("tab close wT:t6");
  });
});

describe("CAS --from guards and done-card abort (card fm-spawn-cas-set)", () => {
  const REAL_MC = join(import.meta.dir, "..", "..", "kit", "bin", "mc");
  const cards = (list: Record<string, unknown>[]) =>
    writeFileSync(join(dir, "items.json"), JSON.stringify({ items: list }));
  const queue = () => {
    const f = join(dir, "state", "queued.jsonl");
    return existsSync(f) ? readFileSync(f, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
  };
  const spawned = () => {
    const f = join(dir, "state", "spawned.jsonl");
    return existsSync(f) ? readFileSync(f, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
  };
  const reserved = () => {
    const f = join(dir, "state", "reserved.json");
    return existsSync(f) ? JSON.parse(readFileSync(f, "utf8")) : [];
  };
  const setFakeMc = (body: string) => {
    writeFileSync(join(dir, "mc"), `#!/bin/bash\nprintf '%s\\n' "mc $*" >> ${dir}/calls.log\n${body}\n`);
    chmodSync(join(dir, "mc"), 0o755);
  };
  const writeDoneItems = (id: string, extra: Record<string, unknown> = {}) =>
    JSON.stringify({ items: [{ id, s: "done", ...extra }] });

  test("OPEN_STATES in scripts/mc-spawn matches kit/bin/mc STATUSES - {'done'}", () => {
    const r = sh([
      "python3",
      "-c",
      `import re, pathlib
mc = pathlib.Path(${JSON.stringify(REAL_MC)}).read_text()
sp = pathlib.Path(${JSON.stringify(SCRIPT)}).read_text()
statuses = set(re.findall(r'"([a-z]+)"', re.search(r'STATUSES\\s*=\\s*\\{([^}]+)\\}', mc).group(1)))
open_st = set(re.search(r'OPEN_STATES\\s*=\\s*"([^"]+)"', sp).group(1).split(","))
assert open_st == statuses - {"done"}, (open_st, statuses)`,
    ]);
    expect(r.code).toBe(0);
  });

  test("early done abort (rc=3) fires before close_finished/tab_cap/queue/worktree/tab for direct, --queue, capped, and --queue-id drain", () => {
    // 31 tabs (over MAX_TABS=30) + another pane in repo (would normally trigger close_finished + worktree)
    writeFileSync(
      join(dir, "tabs.json"),
      JSON.stringify(Array.from({ length: 31 }, (_, i) => ({ tab_id: `wT:t${i}`, label: `tab ${i}`, agent_status: "done" }))),
    );
    setPanes([repo]);
    cards([{ id: "c-done", s: "done", stack: "vertex" }]);

    // 1. Direct start on full workspace -> aborts rc=3 before close_finished / tab_cap / worktree / tab
    const r1 = spawn("--card", "c-done", "--stack", "vertex");
    expect(r1.code).toBe(3);
    expect(r1.out.trim()).toBe("");
    expect(r1.err).toContain("already done");
    expect(calls()).not.toContain("tab close");
    expect(calls()).not.toContain("tab create");
    expect(calls()).not.toContain("mc set");
    expect(existsSync(`${repo}-wt-test-job`)).toBe(false);
    expect(refusals()).toEqual([{ card: "c-done", label: "🧪 test job", rc: 3, why: expect.stringContaining("already done") }]);

    // 2. --queue handoff on done card -> aborts rc=3, writes no queued.jsonl
    const r2 = spawn("--card", "c-done", "--stack", "vertex", "--queue", "sweep cap");
    expect(r2.code).toBe(3);
    expect(r2.out.trim()).toBe("");
    expect(queue()).toHaveLength(0);

    // 3. Capped stack on done card -> aborts rc=3, writes no queued.jsonl
    env.MC_SPAWN_CAPS = join(dir, "caps.json");
    writeFileSync(join(dir, "caps.json"), JSON.stringify({ vertex: 1 }));
    cards([
      { id: "v0", s: "running", stack: "vertex", job: "wT:p0" },
      { id: "c-done", s: "done", stack: "vertex" },
    ]);
    const r3 = spawn("--card", "c-done", "--stack", "vertex");
    expect(r3.code).toBe(3);
    expect(queue()).toHaveLength(0);

    // 4. --queue-id drain on done card -> drops queue row + drain reservation, no requeue, no refusal record
    const beforeRef = refusals().length;
    mkdirSync(join(dir, "state"), { recursive: true });
    writeFileSync(join(dir, "state", "queued.jsonl"), JSON.stringify({ id: "q-done-1", card: "c-done", stack: "vertex", label: "🧪 test job", cwd: repo, task: join(dir, "task.md") }) + "\n");
    writeFileSync(join(dir, "state", "reserved.json"), JSON.stringify([{ stack: "vertex", qid: "q-done-1", tsMs: Date.now(), label: "🧪 test job", card: "c-done" }]));
    const r4 = spawn("--card", "c-done", "--stack", "vertex", "--queue-id", "q-done-1");
    expect(r4.code).toBe(3);
    expect(queue()).toHaveLength(0);
    expect(reserved()).toHaveLength(0);
    expect(refusals().length).toBe(beforeRef); // queue drains do not record refusals
  });

  test("concurrent close on all 3 report_queued paths (handoff, dev-freeze, cap/ahead): drops queued.jsonl row, suppresses stdout/stderr/log, exits 3", () => {
    setPanes(["/elsewhere"]);
    // Fake mc returns exit 3 on `mc set ... planned ... --from ...`
    setFakeMc(`if [ "$1" = set ] && [ "$3" = planned ]; then exit 3; fi\nexit 0`);

    // 1. --queue handoff
    cards([{ id: "qh1", s: "planned", stack: "infra" }]);
    const r1 = spawn("--card", "qh1", "--stack", "infra", "--queue", "sweep cap");
    expect(r1.code).toBe(3);
    expect(r1.out.trim()).toBe("");
    expect(r1.err).toContain("aborted");
    expect(r1.err).not.toContain("mc-spawn: queued");
    expect(queue()).toHaveLength(0);
    expect(calls()).toMatch(/mc set qh1 planned .*--from backlog,planned,partial,blocked,open,waiting,running/);
    expect(refusals().some((x) => x.card === "qh1" && x.rc === 3)).toBe(true);

    // 2. dev-freeze-gate hold
    writeFileSync(join(dir, "frozen.json"), JSON.stringify({ reason: "release freeze" }));
    cards([{ id: "qf1", s: "planned", stack: "vertex" }]);
    const r2 = spawn("--card", "qf1", "--stack", "vertex");
    expect(r2.code).toBe(3);
    expect(r2.out.trim()).toBe("");
    expect(r2.err).toContain("before queueing");
    expect(r2.err).not.toContain("mc-spawn: held");
    expect(calls()).toMatch(/mc set qf1 planned .*--from backlog,planned,partial,blocked,open,waiting,running/);
    expect(queue()).toHaveLength(0);
    expect(refusals().some((x) => x.card === "qf1" && x.rc === 3)).toBe(true);
    rmSync(join(dir, "frozen.json"), { force: true });

    // 3. cap/ahead queue
    env.MC_SPAWN_CAPS = join(dir, "caps.json");
    writeFileSync(join(dir, "caps.json"), JSON.stringify({ vertex: 1 }));
    cards([
      { id: "v0", s: "running", stack: "vertex", job: "wT:p0" },
      { id: "qc1", s: "planned", stack: "vertex" },
    ]);
    writeFileSync(join(dir, "panes.json"), JSON.stringify([{ pane_id: "wT:p0", workspace_id: "wT", agent_status: "working", cwd: "/elsewhere" }]));
    const r3 = spawn("--card", "qc1", "--stack", "vertex");
    expect(r3.code).toBe(3);
    expect(r3.out.trim()).toBe("");
    expect(r3.err).toContain("before queueing");
    expect(r3.err).not.toContain("mc-spawn: queued");
    expect(calls()).toMatch(/mc set qc1 planned .*--from backlog,planned,partial,blocked,open,waiting,running/);
    expect(queue()).toHaveLength(0);
    expect(refusals().some((x) => x.card === "qc1" && x.rc === 3)).toBe(true);
    const logTxt = readFileSync(join(dir, "state", "mc-spawn.log"), "utf8");
    expect(logTxt).not.toContain("QUEUED 🧪 test job");
    expect(logTxt).not.toContain("FROZEN-HELD 🧪 test job");
  });

  test("report_queued bypass branches (already-queued and --queue-id on frozen/cap) abort and clean queue + reservation when card closes mid-flight", () => {
    // Flip card to done on the second `herdr pane list` call (inside cap_check, after coord_guard passed)
    const installFlipHerdr = (flipCard: string, onCount: number) => {
      writeFileSync(join(dir, "pane-list-count"), "0");
      writeFileSync(
        join(dir, "herdr"),
        `#!/bin/bash
printf '%s\\n' "herdr $*" >> ${dir}/calls.log
case "$1 $2" in
  "pane list")
    n=$(($(cat ${dir}/pane-list-count) + 1)); echo "$n" > ${dir}/pane-list-count
    if [ "$n" -ge ${onCount} ]; then
      printf '%s' '${writeDoneItems(flipCard, { stack: "vertex" })}' > ${dir}/items.json
    fi
    printf '{"result":{"panes":%s}}' "$(cat ${dir}/panes.json)";;
  "tab list") printf '{"result":{"tabs":[]}}';;
  "workspace list") printf '{"result":{"workspaces":[{"workspace_id":"wT","label":"Github"}]}}';;
esac
`,
      );
      chmodSync(join(dir, "herdr"), 0o755);
    };

    env.MC_SPAWN_CAPS = join(dir, "caps.json");
    writeFileSync(join(dir, "caps.json"), JSON.stringify({ vertex: 1 }));
    writeFileSync(join(dir, "panes.json"), JSON.stringify([{ pane_id: "wT:p0", workspace_id: "wT", agent_status: "working", cwd: "/elsewhere" }]));
    mkdirSync(join(dir, "state"), { recursive: true });

    // 1. already-queued card flips to done between coord_guard and report_queued
    cards([
      { id: "v0", s: "running", stack: "vertex", job: "wT:p0" },
      { id: "qa1", s: "planned", stack: "vertex" },
    ]);
    writeFileSync(join(dir, "state", "queued.jsonl"), JSON.stringify({ id: "q-old", card: "qa1", stack: "vertex", label: "🧪 test job", cwd: repo, task: join(dir, "task.md") }) + "\n");
    installFlipHerdr("qa1", 2);
    const r1 = spawn("--card", "qa1", "--stack", "vertex");
    expect(r1.code).toBe(3);
    expect(r1.out.trim()).toBe("");
    expect(r1.err).toContain("before queueing");
    expect(queue()).toHaveLength(0);
    // 2. --queue-id on cap-full stack flips to done -> run_queued drops queue + reserved.json
    cards([
      { id: "v0", s: "running", stack: "vertex", job: "wT:p0" },
      { id: "qd1", s: "planned", stack: "vertex" },
    ]);
    writeFileSync(join(dir, "state", "reserved.json"), JSON.stringify([{ stack: "vertex", qid: "q-drain-cap", tsMs: Date.now(), label: "🧪 test job", card: "qd1" }]));
    installFlipHerdr("qd1", 2);
    const r2 = spawn("--card", "qd1", "--stack", "vertex", "--queue-id", "q-drain-cap");
    expect(r2.code).toBe(3);
    expect(r2.out.trim()).toBe("");
    expect(r2.err).toContain("before queueing");
    expect(queue()).toHaveLength(0);
    expect(reserved()).toHaveLength(0);

    // 3. --queue-id on frozen stack flips to done -> run_queued drops queue + reserved.json
    writeFileSync(join(dir, "frozen.json"), JSON.stringify({ reason: "freeze" }));
    cards([{ id: "qd2", s: "planned", stack: "vertex" }]);
    writeFileSync(join(dir, "state", "reserved.json"), JSON.stringify([{ stack: "vertex", qid: "q-drain-fz", tsMs: Date.now(), label: "🧪 test job", card: "qd2" }]));
    // Flip qd2 to done inside `mc get` (called by pick_stack after coord_guard, before cap_check/report_queued)
    setFakeMc(`if [ "$1" = get ] && [ "$2" = qd2 ]; then printf '%s' '${writeDoneItems("qd2", { stack: "vertex" })}' > ${dir}/items.json; echo '{"id":"qd2","s":"planned","area":"vertex"}'; exit 0; fi\nexit 0`);
    // Restore normal herdr without flip
    writeFileSync(
      join(dir, "herdr"),
      `#!/bin/bash
printf '%s\\n' "herdr $*" >> ${dir}/calls.log
case "$1 $2" in
  "pane list") printf '{"result":{"panes":%s}}' "$(cat ${dir}/panes.json)";;
  "tab list") printf '{"result":{"tabs":[]}}';;
  "workspace list") printf '{"result":{"workspaces":[{"workspace_id":"wT","label":"Github"}]}}';;
esac
`,
    );
    chmodSync(join(dir, "herdr"), 0o755);
    const r3 = spawn("--card", "qd2", "--queue-id", "q-drain-fz");
    expect(r3.code).toBe(3);
    expect(r3.out.trim()).toBe("");
    expect(r3.err).toContain("before queueing");
    expect(queue()).toHaveLength(0);
    expect(reserved()).toHaveLength(0);
    rmSync(join(dir, "frozen.json"), { force: true });
  });

  test("pre-tab done abort (during git worktree add) cleans up worktree, branch, registry, and OWN_START queue row", () => {
    setPanes([repo]); // forces worktree creation
    cards([{ id: "c-wt", s: "planned", stack: "infra" }]);
    mkdirSync(join(dir, "state"), { recursive: true });
    // Pre-existing queue entry for c-wt to verify _drop_queued removes it on pre-tab abort
    writeFileSync(join(dir, "state", "queued.jsonl"), JSON.stringify({ id: "q-own", card: "c-wt", stack: "infra", label: "🧪 test job", cwd: repo, task: join(dir, "task.md") }) + "\n");
    // Flip c-wt to done deterministically during `git worktree add` via post-checkout hook
    const hook = join(repo, ".git", "hooks", "post-checkout");
    writeFileSync(hook, `#!/bin/bash\nprintf '%s' '${writeDoneItems("c-wt", { stack: "infra" })}' > ${dir}/items.json\n`);
    chmodSync(hook, 0o755);

    const r = spawn("--card", "c-wt", "--stack", "infra");
    expect(r.code).toBe(3);
    expect(r.out.trim()).toBe("");
    expect(calls()).not.toContain("tab create");
    expect(existsSync(`${repo}-wt-test-job`)).toBe(false);
    expect(git("branch", "--list", "ws/test-job").out.trim()).toBe("");
    const reg = JSON.parse(readFileSync(join(dir, "state", "worktrees.json"), "utf8"));
    expect(reg.worktrees).toHaveLength(0);
    expect(queue()).toHaveLength(0);
    expect(refusals()).toEqual([{ card: "c-wt", label: "🧪 test job", rc: 3, why: expect.stringContaining("before tab creation") }]);
  });

  test("pre-prompt done abort closes tab, removes spawned.jsonl row, cleans up worktree, releases claims, skips agent prompt, exits 3", () => {
    setPanes([repo]); // forces worktree creation
    cards([{ id: "c-preprompt", s: "planned", stack: "infra" }]);
    writeFileSync(join(dir, "task.md"), "# task\nFlow: full\nClaims: file:scratch:src/a.ts\n## Acceptance check\n- ok\n## Verify\n- test\n");
    // Flip c-preprompt to done when `herdr pane process-info` runs (after tab create + spawned.jsonl, before agent prompt)
    writeFileSync(
      join(dir, "herdr"),
      `#!/bin/bash
printf '%s\\n' "herdr $*" >> ${dir}/calls.log
case "$1 $2" in
  "pane list") printf '{"result":{"panes":%s}}' "$(cat ${dir}/panes.json)";;
  "tab list") printf '{"result":{"tabs":[]}}';;
  "workspace list") printf '{"result":{"workspaces":[{"workspace_id":"wT","label":"Github"}]}}';;
  "tab create") echo '{"result":{"tab":{"tab_id":"wT:t9"},"root_pane":{"pane_id":"wT:p9"}}}';;
  "pane process-info")
    printf '%s' '${writeDoneItems("c-preprompt", { stack: "infra" })}' > ${dir}/items.json
    echo '{"result":{"process_info":{"foreground_processes":[{"name":"omp"}]}}}';;
  "agent get") echo '{"result":{"agent":{"agent":"omp"}}}';;
esac
`,
    );
    chmodSync(join(dir, "herdr"), 0o755);

    const r = spawn("--card", "c-preprompt", "--stack", "infra");
    expect(r.code).toBe(3);
    expect(r.out.trim()).toBe("");
    expect(calls()).toContain("herdr tab close wT:t9");
    expect(calls()).not.toContain("agent prompt");
    expect(calls()).not.toContain("mc set c-preprompt");
    expect(spawned()).toHaveLength(0);
    expect(existsSync(`${repo}-wt-test-job`)).toBe(false);
    expect(git("branch", "--list", "ws/test-job").out.trim()).toBe("");
    const coord = JSON.parse(readFileSync(join(dir, "coord.json"), "utf8"));
    expect(coord.claims).toHaveLength(0);
    expect(refusals()).toEqual([{ card: "c-preprompt", label: "🧪 test job", rc: 3, why: expect.stringContaining("tab wT:t9 closed") }]);
  });

  test("pre-Boat launch done abort closes tab, removes spawned.jsonl row, unlinks boat launcher, skips pane run bash, exits 3", () => {
    setPanes(["/elsewhere"]);
    cards([{ id: "c-boat", s: "planned", stack: "infra" }]);
    env.MC_BOAT_MODE = "base";
    env.MC_BOAT_OFF_FLAG = join(dir, "no-boat-off");
    writeFileSync(
      join(dir, "herdr"),
      `#!/bin/bash
printf '%s\\n' "herdr $*" >> ${dir}/calls.log
case "$1 $2" in
  "pane list") printf '{"result":{"panes":%s}}' "$(cat ${dir}/panes.json)";;
  "tab list") printf '{"result":{"tabs":[]}}';;
  "workspace list") printf '{"result":{"workspaces":[{"workspace_id":"wT","label":"Github"}]}}';;
  "tab create") echo '{"result":{"tab":{"tab_id":"wT:t9"},"root_pane":{"pane_id":"wT:p9"}}}';;
  "pane process-info") echo '{"result":{"process_info":{"foreground_processes":[{"name":"bash"}]}}}';;
  "pane wait-output")
    printf '%s' '${writeDoneItems("c-boat", { stack: "infra" })}' > ${dir}/items.json
    echo '{"result":{"matched":true}}';;
esac
`,
    );
    chmodSync(join(dir, "herdr"), 0o755);

    const r = spawn("--card", "c-boat", "--stack", "infra", "--boat", "base");
    expect(r.code).toBe(3);
    expect(r.out.trim()).toBe("");
    expect(calls()).toContain("herdr tab close wT:t9");
    expect(calls()).not.toContain("pane run wT:p9 bash");
    expect(spawned()).toHaveLength(0);
    const launchDir = join(dir, "state", "boat-launch");
    const leftover = existsSync(launchDir) ? sh(["ls", "-A", launchDir]).out.trim() : "";
    expect(leftover).toBe("");
    expect(refusals()).toEqual([{ card: "c-boat", label: "🧪 test job", rc: 3, why: expect.stringContaining("tab wT:t9 closed") }]);
  });

  test("concurrent close on mc field job --from or mc set running --from (exit 3): closes tab, removes spawned.jsonl, cleans worktree, releases claims, skips follow-up fields", () => {
    setPanes([repo]);
    writeFileSync(join(dir, "task.md"), "# task\nFlow: full\nClaims: file:scratch:src/b.ts\nRisk: code\nTags: cas\n## Acceptance check\n- ok\n## Verify\n- test\n");

    // Case A: mc field job returns exit 3
    cards([{ id: "c-job3", s: "planned", stack: "infra" }]);
    setFakeMc(`if [ "$1" = field ] && [ "$3" = job ]; then exit 3; fi\nexit 0`);
    const rA = spawn("--card", "c-job3", "--stack", "infra");
    expect(rA.code).toBe(3);
    expect(rA.out.trim()).toBe("");
    expect(calls()).toMatch(/mc field c-job3 job wT:p9 --from backlog,planned,partial,blocked,open,waiting,running/);
    expect(calls()).not.toContain("mc set c-job3 running");
    expect(calls()).not.toContain("mc field c-job3 stack");
    expect(calls()).not.toContain("mc field c-job3 model");
    expect(calls()).not.toContain("mc tag c-job3");
    expect(calls()).toContain("herdr tab close wT:t9");
    expect(spawned()).toHaveLength(0);
    expect(existsSync(`${repo}-wt-test-job`)).toBe(false);
    expect(JSON.parse(readFileSync(join(dir, "coord.json"), "utf8")).claims).toHaveLength(0);
    expect(refusals().some((x) => x.card === "c-job3" && x.rc === 3)).toBe(true);

    // Case B: mc field job returns 0, mc set running returns exit 3
    rmSync(join(dir, "calls.log"), { force: true });
    cards([{ id: "c-run3", s: "planned", stack: "infra" }]);
    setFakeMc(`if [ "$1" = set ] && [ "$3" = running ]; then exit 3; fi\nexit 0`);
    const rB = spawn("--card", "c-run3", "--stack", "infra");
    expect(rB.code).toBe(3);
    expect(rB.out.trim()).toBe("");
    expect(calls()).toMatch(/mc set c-run3 running .*--from backlog,planned,partial,blocked,open,waiting,running/);
    expect(calls()).not.toContain("mc field c-run3 stack");
    expect(calls()).not.toContain("mc field c-run3 model");
    expect(calls()).not.toContain("mc tag c-run3");
    expect(calls()).toContain("herdr tab close wT:t9");
    expect(spawned()).toHaveLength(0);
    expect(existsSync(`${repo}-wt-test-job`)).toBe(false);
    expect(JSON.parse(readFileSync(join(dir, "coord.json"), "utf8")).claims).toHaveLength(0);
    expect(refusals().some((x) => x.card === "c-run3" && x.rc === 3)).toBe(true);

    // Case C: --queue-id drain hitting exit 3 on mc set running drops reservation and does not requeue
    rmSync(join(dir, "calls.log"), { force: true });
    cards([{ id: "c-qrun3", s: "planned", stack: "infra" }]);
    mkdirSync(join(dir, "state"), { recursive: true });
    writeFileSync(join(dir, "state", "reserved.json"), JSON.stringify([{ stack: "infra", qid: "q-run-3", tsMs: Date.now(), label: "🧪 test job", card: "c-qrun3" }]));
    const rC = spawn("--card", "c-qrun3", "--stack", "infra", "--queue-id", "q-run-3");
    expect(rC.code).toBe(3);
    expect(queue()).toHaveLength(0);
    expect(reserved()).toHaveLength(0);
    expect(spawned()).toHaveLength(0);
  });

  test("concurrent close on prompt-not-submitted (mc set partial --from exits 3): closes tab, skips mc field job, does not log tab left open", () => {
    setPanes(["/elsewhere"]);
    writeFileSync(join(dir, "agent-mode"), "never");
    env.MC_SPAWN_PROMPT_WAIT_S = "0.2";
    cards([{ id: "c-part3", s: "planned", stack: "infra" }]);
    setFakeMc(`if [ "$1" = set ] && [ "$3" = partial ]; then exit 3; fi\nexit 0`);

    const r = spawn("--card", "c-part3", "--stack", "infra");
    expect(r.code).toBe(3);
    expect(r.out.trim()).toBe("");
    expect(calls()).toMatch(/mc set c-part3 partial \[prompt not submitted; needs check\].*--from backlog,planned,partial,blocked,open,waiting,running/);
    expect(calls()).not.toContain("mc field c-part3 job");
    expect(calls()).toContain("herdr tab close wT:t9");
    expect(spawned()).toHaveLength(0);
    expect(refusals()).toEqual([{ card: "c-part3", label: "🧪 test job", rc: 3, why: expect.stringContaining("tab wT:t9 closed") }]);
    const logTxt = readFileSync(join(dir, "state", "mc-spawn.log"), "utf8");
    expect(logTxt).not.toContain("tab wT:t9 left open");
  });

  test("ci_requeue concurrent close (mc set planned --from exits 3): drops stale queue row, updates ledger without qid, skips stdout, continues drain_queue", () => {
    writeFileSync(join(dir, "gh"), `#!/bin/bash\nprintf '%s\\n' "gh $*" >> ${dir}/calls.log\ncat ${dir}/gh-pr-$3.json\n`);
    chmodSync(join(dir, "gh"), 0o755);
    env.MC_SPAWN_GH = join(dir, "gh");
    writeFileSync(join(dir, "launcher"), `#!/bin/bash\nprintf '%s\\n' "launch $*" >> ${dir}/calls.log\n`);
    chmodSync(join(dir, "launcher"), 0o755);
    env.MC_SPAWN_LAUNCHER = join(dir, "launcher");
    env.MC_SPAWN_CAPS = join(dir, "caps.json");
    writeFileSync(join(dir, "caps.json"), JSON.stringify({ vertex: 2 }));
    const GREEN = JSON.stringify({ state: "OPEN", statusCheckRollup: [{ status: "COMPLETED", conclusion: "SUCCESS" }] });
    writeFileSync(join(dir, "gh-pr-12.json"), GREEN);
    writeFileSync(join(dir, "gh-pr-13.json"), GREEN);
    cards([
      { id: "v1", s: "partial", stack: "vertex", t: "closed card" },
      { id: "v2", s: "partial", stack: "vertex", t: "live card" },
    ]);
    mkdirSync(join(dir, "state"), { recursive: true });
    mkdirSync(join(dir, "receipts"), { recursive: true });
    writeFileSync(join(dir, "task.md"), "# task\nFlow: full\n## Acceptance check\n- ok\n");
    writeFileSync(
      join(dir, "state", "spawned.jsonl"),
      [
        { tsMs: 1000, pane: "wT:p1", tab: "wT:t1", card: "v1", stack: "vertex", cwd: repo, label: "📈 job one", workspace: "wT", task: join(dir, "task.md") },
        { tsMs: 1000, pane: "wT:p2", tab: "wT:t2", card: "v2", stack: "vertex", cwd: repo, label: "📈 job two", workspace: "wT", task: join(dir, "task.md") },
      ].map((x) => JSON.stringify(x)).join("\n") + "\n",
    );
    // Stale queue entry for v1 to prove ci_requeue drops it on EXIT_MOVED
    writeFileSync(join(dir, "state", "queued.jsonl"), JSON.stringify({ id: "q-stale-v1", card: "v1", stack: "vertex", label: "📈 job one", cwd: repo, task: join(dir, "task.md") }) + "\n");
    const T = Date.now() - 60_000;
    writeFileSync(join(dir, "receipts", "v1.json"), JSON.stringify({ card: "v1", result: "blocked", tsMs: T, summary: "waiting on CI: PR #12, run https://github.com/o/r/actions/runs/1" }));
    writeFileSync(join(dir, "receipts", "v2.json"), JSON.stringify({ card: "v2", result: "blocked", tsMs: T, summary: "waiting on CI: PR #13, run https://github.com/o/r/actions/runs/2" }));
    setPanes(["/elsewhere"]);
    // Fake mc returns exit 3 for v1 (closed concurrently) and 0 for v2
    setFakeMc(`if [ "$1" = set ] && [ "$2" = v1 ] && [ "$3" = planned ]; then exit 3; fi\nexit 0`);

    const r = sh(["python3", SCRIPT, "--drain-queue"]);
    expect(r.code).toBe(0);
    expect(r.out).not.toContain("CI wait v1:");
    expect(r.out).toContain("CI wait v2:");
    expect(calls()).toMatch(/mc set v1 planned .*--from backlog,planned,partial,blocked,open,waiting,running/);
    expect(calls()).toMatch(/mc set v2 planned .*--from backlog,planned,partial,blocked,open,waiting,running/);
    expect(queue().filter((q) => q.card === "v1")).toHaveLength(0);
    const led = JSON.parse(readFileSync(join(dir, "state", "ci-wait.json"), "utf8"));
    expect(led[`v1:${T}`].resumed).toBe("card moved (skipped)");
    expect(led[`v1:${T}`].qid).toBeUndefined();
    expect(led[`v2:${T}`].resumed).toBe("queued");
    expect(calls()).toContain("--card v2");
    expect(existsSync(join(dir, "state", "resume", `v1-${T}.md`))).toBe(false);
  });

  test("wall_alert passes --from <st> and leaves seen unset on exit 3", () => {
    // Full workspace without overflow (1 workspace, 31 working tabs -> cap refusal -> wall_alert)
    env.MC_SPAWN_MAX_WORKSPACES = "1";
    writeFileSync(
      join(dir, "tabs.json"),
      JSON.stringify(Array.from({ length: 31 }, (_, i) => ({ tab_id: `wT:t${i}`, label: `tab ${i}`, agent_status: "working" }))),
    );
    writeFileSync(
      join(dir, "panes.json"),
      JSON.stringify(Array.from({ length: 31 }, (_, i) => ({ pane_id: `wT:p${i}`, tab_id: `wT:t${i}`, workspace_id: "wT", agent_status: "working", cwd: "/elsewhere" }))),
    );
    cards([{ id: "c-wall", s: "planned", stack: "infra" }]);
    mkdirSync(join(dir, "cards"), { recursive: true });
    writeFileSync(join(dir, "cards", "c-wall.json"), JSON.stringify({ id: "c-wall", s: "planned" }));
    setFakeMc(`[ "$1" = get ] && { cat ${dir}/cards/$2.json 2>/dev/null; exit 0; }\nif [ "$1" = set ] && [ "$2" = c-wall ]; then exit 3; fi\nexit 0`);

    const r = spawn("--card", "c-wall", "--stack", "infra");
    expect(r.code).toBe(4);
    expect(calls()).toMatch(/mc set c-wall planned ⛔ mc-spawn could not start the job:.*--from planned/);
    const seen = JSON.parse(readFileSync(join(dir, "state", "wall-alerts.json"), "utf8"));
    expect(Object.keys(seen).some((k) => k.endsWith("|note|c-wall"))).toBe(false);
  });

  const useRealMc = () => {
    setPanes(["/elsewhere"]);
    env.MC_SPAWN_MC = REAL_MC;
    env.OMP_KIT_ENV = "/nonexistent";
    env.MC_DIR = dir;
    env.MC_ITEMS = join(dir, "items.json");
    env.MC_RUNNING = join(dir, "running.json");
  };

  // One test per state (card unit-omp-discord-bot-oss-sync-fix, 2026-12-24): each real-mc spawn takes about 1.2 s alone.
  // All 7 states plus the race in one test took 10 s alone and exceeded the 20 s budget in a loaded oss-sync run.
  const openStates = ["backlog", "planned", "partial", "blocked", "open", "waiting", "running"];
  test.each(openStates)("real kit/bin/mc integration: a %s card goes to running with the new pane as its job", (state) => {
    useRealMc();
    const before = openStates.map((s, i) => ({
      id: `c-${s}`,
      s,
      t: `card ${s}`,
      stack: "infra",
      ...(s === "open" || s === "waiting" ? { q: "https://discord.com/channels/1/2/3", action: "check" } : {}),
      ...(s === "running" ? { job: `wT:dead${i}` } : {}),
    }));
    cards(before);
    const r = spawn("--card", `c-${state}`, "--stack", "infra");
    expect(r.code).toBe(0);
    const after = JSON.parse(readFileSync(join(dir, "items.json"), "utf8")).items as { id: string; s: string; job?: string }[];
    const cur = after.find((x) => x.id === `c-${state}`)!;
    expect(cur.s).toBe("running");
    expect(cur.job).toBe("wT:p9");
    // the other cards on the board keep their state
    for (const o of before.filter((x) => x.s !== state)) expect(after.find((x) => x.id === o.id)!.s).toBe(o.s);
  });

  test("real kit/bin/mc integration: mid-flight close to done leaves s=done and original job untouched", () => {
    useRealMc();
    // (a) Mid-flight close to done during `herdr agent prompt` -> real kit/bin/mc exits 3 on `mc field job --from`
    cards([{ id: "c-race", s: "planned", t: "unit fix card", stack: "infra", job: "wT:p0" }]);
    writeFileSync(
      join(dir, "herdr"),
      `#!/bin/bash
printf '%s\\n' "herdr $*" >> ${dir}/calls.log
case "$1 $2" in
  "pane list") printf '{"result":{"panes":%s}}' "$(cat ${dir}/panes.json)";;
  "tab list") printf '{"result":{"tabs":[]}}';;
  "workspace list") printf '{"result":{"workspaces":[{"workspace_id":"wT","label":"Github"}]}}';;
  "tab create") echo '{"result":{"tab":{"tab_id":"wT:t9"},"root_pane":{"pane_id":"wT:p9"}}}';;
  "pane process-info") echo '{"result":{"process_info":{"foreground_processes":[{"name":"omp"}]}}}';;
  "agent get") echo '{"result":{"agent":{"agent":"omp"}}}';;
  "agent prompt")
    python3 ${REAL_MC} set c-race done "closed by unitheal" >/dev/null
    echo '{"result":{"ok":true}}';;
  "pane get") printf '{"result":{"pane":{"pane_id":"%s","agent_status":"working"}}}' "$3";;
esac
`,
    );
    chmodSync(join(dir, "herdr"), 0o755);

    const r = spawn("--card", "c-race", "--stack", "infra");
    expect(r.code).toBe(3);
    expect(r.out.trim()).toBe("");
    const after = JSON.parse(readFileSync(join(dir, "items.json"), "utf8")).items.find((x: { id: string }) => x.id === "c-race");
    expect(after.s).toBe("done");
    expect(after.job).toBe("wT:p0");
    expect(after.n).toContain("closed by unitheal");
    expect(calls()).toContain("herdr tab close wT:t9");
    expect(spawned()).toHaveLength(0);
    expect(refusals()).toEqual([{ card: "c-race", label: "🧪 test job", rc: 3, why: expect.stringContaining("tab wT:t9 closed") }]);
    // (b) Direct real kit/bin/mc tag --from CAS guard rejects done card (exit 3) without mutating tags
    const rTag = sh(["python3", REAL_MC, "tag", "c-race", "+cas", "--from", "backlog,planned,partial,blocked,open,waiting,running"]);
    expect(rTag.code).toBe(3);
    const afterTag = JSON.parse(readFileSync(join(dir, "items.json"), "utf8")).items.find((x: { id: string }) => x.id === "c-race");
    expect(afterTag.tags).toBeUndefined();
  });
});

describe("rig disk headroom guard and crashed-shell dead_pane (card job-stall-sigbus-zombie-pane-audit)", () => {
  const cards = (list: Record<string, unknown>[]) =>
    writeFileSync(join(dir, "items.json"), JSON.stringify({ items: list }));
  test("refuses local spawn with exit 12 when rig disk is below critical threshold, allows --allow-low-disk and rig-disk-*", () => {
    setPanes([]);
    cards([
      { id: "c-normal", s: "planned", stack: "infra" },
      { id: "rig-disk-rescue-1", s: "planned", stack: "infra" },
    ]);
    env.MC_DISK_GUARD = "1";
    env.MC_DISK_PATH = dir;
    env.MC_DISK_MIN_FREE_GIB = "999999";
    env.MC_DISK_WARN_FREE_GIB = "999999";
    env.MC_DISK_HARD_FLOOR_GIB = "0";
    env.MC_BTRFS_MIN_UNALLOC_GIB = "0";
    env.MC_BTRFS_WARN_UNALLOC_GIB = "0";
    env.MC_BTRFS_HARD_FLOOR_GIB = "0";

    const rBlocked = spawn("--card", "c-normal", "--stack", "infra", "--dry-run");
    expect(rBlocked.code).toBe(12);
    expect(rBlocked.err).toContain("rig root disk headroom is critical");
    expect(calls()).not.toContain("herdr tab create");

    const rFlag = spawn("--card", "c-normal", "--stack", "infra", "--allow-low-disk", "--dry-run");
    expect(rFlag.code).toBe(0);

    const rCleanup = spawn("--card", "rig-disk-rescue-1", "--stack", "infra", "--dry-run");
    expect(rCleanup.code).toBe(0);
  });

  test("Boat spawn passes critical disk guard but is blocked by hard_floor (exit 12)", () => {
    setPanes([]);
    cards([{ id: "c-boat-disk", s: "planned", stack: "infra" }]);
    env.MC_BOAT_MODE = "base";
    env.MC_BOAT_OFF_FLAG = join(dir, "no-boat-off");
    env.MC_DISK_GUARD = "1";
    env.MC_DISK_PATH = dir;
    env.MC_DISK_MIN_FREE_GIB = "999999";
    env.MC_DISK_WARN_FREE_GIB = "999999";
    env.MC_DISK_HARD_FLOOR_GIB = "0";
    env.MC_BTRFS_MIN_UNALLOC_GIB = "0";
    env.MC_BTRFS_WARN_UNALLOC_GIB = "0";
    env.MC_BTRFS_HARD_FLOOR_GIB = "0";

    const rCritBoat = spawn("--card", "c-boat-disk", "--stack", "infra", "--boat", "base", "--dry-run");
    expect(rCritBoat.code).toBe(0);

    env.MC_DISK_HARD_FLOOR_GIB = "999999";
    const rFloorBoat = spawn("--card", "c-boat-disk", "--stack", "infra", "--boat", "base", "--dry-run");
    expect(rFloorBoat.code).toBe(12);
    expect(rFloorBoat.err).toContain("hard_floor");
  });

  test("crashed-to-shell zombie OMP pane counts as dead and frees the stack slot", () => {
    const sess = join(dir, "zombie-sess.jsonl");
    writeFileSync(sess, JSON.stringify({ type: "session", timestamp: "2026-12-12T00:00:00Z" }) + "\n");
    const oldTime = new Date(Date.now() - 10 * 60 * 1000);
    const { utimesSync } = require("node:fs");
    utimesSync(sess, oldTime, oldTime);
    writeFileSync(
      join(dir, "panes.json"),
      JSON.stringify([{
        pane_id: "wT:pZOM", tab_id: "wT:tZOM", workspace_id: "wT",
        agent: "omp", agent_status: "working",
        agent_session: { kind: "path", value: sess },
        terminal_title: "π zombie", cwd: "/elsewhere",
      }]),
    );
    writeFileSync(
      join(dir, "herdr"),
      `#!/bin/bash
printf '%s\\n' "herdr $*" >> ${dir}/calls.log
case "$1 $2" in
  "pane list") printf '{"result":{"panes":%s}}' "$(cat ${dir}/panes.json)";;
  "tab list") printf '{"result":{"tabs":[]}}';;
  "workspace list") printf '{"result":{"workspaces":[{"workspace_id":"wT","label":"Github"}]}}';;
  "pane process-info") echo '{"result":{"process_info":{"shell_pid":777,"foreground_processes":[{"pid":777,"name":"bash","argv":["/usr/bin/bash"]}]}}}';;
esac
`,
    );
    chmodSync(join(dir, "herdr"), 0o755);
    cards([
      { id: "c-zombie", s: "running", stack: "infra", job: "wT:pZOM" },
      { id: "c-next", s: "planned", stack: "infra" },
    ]);
    writeFileSync(join(dir, "caps.json"), JSON.stringify({ infra: 1 }));
    env.MC_SPAWN_CAPS = join(dir, "caps.json");

    const r = spawn("--card", "c-next", "--stack", "infra", "--dry-run");
    expect(r.code).toBe(0);
    const out = JSON.parse(r.out);
    expect(out.dry_run).toBe(true);
    expect(out.queued).toBeUndefined();
  });

  test("--drain-queue holds local queued jobs when rig disk is critical without dropping them", () => {
    setPanes([]);
    cards([{ id: "c-q-disk", s: "planned", stack: "infra" }]);
    mkdirSync(join(dir, "state"), { recursive: true });
    writeFileSync(
      join(dir, "state", "queued.jsonl"),
      JSON.stringify({
        id: "q-disk-1", tsMs: Date.now() - 60_000, stack: "infra", label: "🧪 q disk",
        cwd: repo, task: join(dir, "task.md"), card: "c-q-disk", workspace: "wT", attempts: 0,
      }) + "\n",
    );
    env.MC_DISK_GUARD = "1";
    env.MC_DISK_PATH = dir;
    env.MC_DISK_MIN_FREE_GIB = "999999";
    env.MC_DISK_WARN_FREE_GIB = "999999";
    env.MC_DISK_HARD_FLOOR_GIB = "0";
    env.MC_BTRFS_MIN_UNALLOC_GIB = "0";
    env.MC_BTRFS_WARN_UNALLOC_GIB = "0";
    env.MC_BTRFS_HARD_FLOOR_GIB = "0";

    const r = sh(["python3", SCRIPT, "--drain-queue", "--dry-run"]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("waits: rig disk low");
    expect(calls()).not.toContain("herdr tab create");
  });

  test("unwritable STATE (simulated ENOSPC) still returns exit 12 and never aborts in log() or wall_alert()", () => {
    setPanes([]);
    cards([{ id: "c-enospc-refuse", s: "planned", stack: "infra" }]);
    const blocker = join(dir, "state-blocker-file");
    writeFileSync(blocker, "not a dir");
    const rtDir = join(dir, "rt-tmpfs");
    mkdirSync(rtDir, { recursive: true });
    env.MC_SPAWN_STATE = blocker;
    env.XDG_RUNTIME_DIR = rtDir;
    env.MC_DISK_GUARD = "1";
    env.MC_DISK_PATH = dir;
    env.MC_DISK_MIN_FREE_GIB = "999999";
    env.MC_DISK_WARN_FREE_GIB = "999999";
    env.MC_DISK_HARD_FLOOR_GIB = "999999";
    env.MC_BTRFS_MIN_UNALLOC_GIB = "0";
    env.MC_BTRFS_WARN_UNALLOC_GIB = "0";
    env.MC_BTRFS_HARD_FLOOR_GIB = "0";

    // Live refusal (not --dry-run) hits log(), record_refusal(), and wall_alert() under unwritable STATE
    const r = spawn("--card", "c-enospc-refuse", "--stack", "infra", "--boat", "off");
    expect(r.code).toBe(12);
    expect(r.err).toContain("hard_floor");
  });
});
