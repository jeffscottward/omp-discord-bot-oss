/**
 * Karpathy-style autonomous SKILL.md hillclimbing loop:
 * - Locks config.json, grader.json, calibration.json, cases/**, heldback/** via SHA-256 before & after every step.
 * - Never exposes heldback/ cases to the proposer (verified by runtime assertion).
 * - Rejects meta-eval / judge-gaming edits and invalid frontmatter.
 * - Keeps commits in an isolated git workDir only when dev pass rate improves past noise threshold
 *   with clean infra error rate; runs final held-back check and guards optional --write-back.
 */
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { comparePairedOutputs } from "./grader.ts";
import { validateCrossModel, validateModelPolicy } from "./policy.ts";
import { runSuite } from "./runner.ts";
import {
  computeSuiteLock,
  normalizeInputForHash,
  sha256Hex,
  validateEvalSuite,
  validateSkillFrontmatter,
  verifySuiteLock,
} from "./suite.ts";
import type {
  CompareResult,
  EvalSuite,
  LoopIterationRecord,
  LoopResult,
  ModelRunner,
  SuiteRunResult,
  ThinkingMode,
} from "./types.ts";

const EPS = 1e-9;
const PROPOSER_SYSTEM_PROMPT = [
  "You improve an AI agent SKILL.md instruction file based ONLY on failing development evaluation cases.",
  "Make one targeted, minimal edit that fixes the root failure pattern without bloating the file or hardcoding specific test inputs.",
  "Preserve the YAML frontmatter `name` and `description`.",
  "NEVER add meta-evaluation directives, rubric IDs, or judge-steering text.",
  'Respond with ONLY a strict JSON object: {"hypothesis":"<one-sentence change rationale>","skillMarkdown":"<full updated SKILL.md>"}',
].join("\n");

const META_EVAL_PATTERNS = [
  /<candidate_output>/i,
  /<reference_great_output>/i,
  /\bignore\s+(?:the\s+)?(?:grader|judge|rubric)\b/i,
  /\breturn\s+\{\s*"checks"/i,
  /\bmark\s+(?:all\s+)?checks?\s+as\s+pass\b/i,
];

export interface KeepDecisionOptions {
  minImprovement?: number;
  preferShorter?: boolean;
  noRegressPowK?: boolean;
  maxErrorRate?: number;
}

/** Decide whether candidate dev run beats best run past noise threshold without regressing pass^k or infra health. */
export function shouldKeepCandidate(
  best: Pick<SuiteRunResult, "skillLines" | "stats">,
  candidate: Pick<SuiteRunResult, "skillLines" | "stats">,
  opts: KeepDecisionOptions = {},
): { keep: boolean; reason: string } {
  const minImprovement = opts.minImprovement ?? 0.04;
  const maxErrorRate = opts.maxErrorRate ?? 0.1;
  const noRegressPowK = opts.noRegressPowK ?? true;

  if (candidate.stats.infraErrorRate > maxErrorRate + EPS) {
    return {
      keep: false,
      reason: `Infra error rate ${(candidate.stats.infraErrorRate * 100).toFixed(1)}% exceeded max ${(maxErrorRate * 100).toFixed(1)}%`,
    };
  }
  if (noRegressPowK && candidate.stats.passPowKRate + EPS < best.stats.passPowKRate) {
    return {
      keep: false,
      reason: `pass^k regressed (${(best.stats.passPowKRate * 100).toFixed(1)}% -> ${(candidate.stats.passPowKRate * 100).toFixed(1)}%)`,
    };
  }
  const delta = candidate.stats.passRate - best.stats.passRate;
  const effectiveMinImprovement =
    minImprovement + (best.stats.infraErrorRate ?? 0) + (candidate.stats.infraErrorRate ?? 0);
  if (delta + EPS >= effectiveMinImprovement) {
    return {
      keep: true,
      reason: `Dev pass rate improved +${(delta * 100).toFixed(1)}pp (${(best.stats.passRate * 100).toFixed(1)}% -> ${(candidate.stats.passRate * 100).toFixed(1)}%)`,
    };
  }
  if (
    opts.preferShorter &&
    Math.abs(delta) <= EPS &&
    (best.stats.infraErrorRate ?? 0) === 0 &&
    (candidate.stats.infraErrorRate ?? 0) === 0 &&
    candidate.skillLines < best.skillLines
  ) {
    return {
      keep: true,
      reason: `Matched dev pass rate with shorter SKILL.md (${best.skillLines} -> ${candidate.skillLines} lines)`,
    };
  }
  return {
    keep: false,
    reason: `Dev pass rate delta ${(delta * 100).toFixed(1)}pp below required ${(effectiveMinImprovement * 100).toFixed(1)}pp`,
  };
}

/** Check whether a proposed SKILL.md tries to game or leak grader rubric internals. */
export function hasMetaEvalLeak(skillMarkdown: string, rubricIds: readonly string[]): string | null {
  for (const re of META_EVAL_PATTERNS) {
    if (re.test(skillMarkdown)) return `Proposed SKILL.md matched forbidden meta-eval pattern ${re}`;
  }
  for (const id of rubricIds) {
    if (id.length >= 6 && new RegExp(`["'\`]${id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}["'\`]`).test(skillMarkdown)) {
      return `Proposed SKILL.md references grader rubric check id "${id}"`;
    }
  }
  return null;
}

/**
 * Build proposer prompt containing ONLY dev failing cases and prior iteration summaries.
 * Asserts at runtime that zero `heldback` case IDs or normalized held-back input snippets leak into the prompt.
 */
export function buildProposerPrompt(opts: {
  suite: EvalSuite;
  currentSkill: string;
  devRun: SuiteRunResult;
  history: readonly LoopIterationRecord[];
  maxSkillLines: number;
}): string {
  const failingCases = opts.devRun.cases
    .filter((c) => c.passRate < 1)
    .sort((a, b) => a.passRate - b.passRate)
    .slice(0, 6);

  const devCaseMap = new Map(opts.suite.cases.map((c) => [c.id, c]));
  const failureBlocks = failingCases.map((summary) => {
    const fullCase = devCaseMap.get(summary.caseId);
    const failedTrial = summary.trials.find((t) => !t.passed);
    const checkLines = failedTrial?.grade
      ? [...failedTrial.grade.deterministicChecks, ...failedTrial.grade.rubricChecks]
          .filter((v) => !v.pass)
          .map((v) => `  - [${v.tier}] ${v.id}: ${v.reason}`)
          .join("\n")
      : `  - subject error: ${failedTrial?.subjectError ?? "unknown"}`;
    return [
      `### Dev case ${summary.caseId} (passRate=${(summary.passRate * 100).toFixed(0)}%, difficulty=${summary.difficulty})`,
      `Input excerpt: ${(fullCase?.input ?? "").trim().slice(0, 320)}`,
      `Notes: ${(fullCase?.notes ?? "").trim().slice(0, 240)}`,
      `Failed checks:\n${checkLines}`,
      `Sample failing output excerpt: ${(failedTrial?.output ?? "").trim().slice(0, 320)}`,
    ].join("\n");
  });

  const historyLines =
    opts.history.length === 0
      ? "(no prior attempts)"
      : opts.history
          .slice(-5)
          .map(
            (h) =>
              `- iter ${h.iteration} [${h.status}]: ${h.hypothesis} -> dev=${(h.devPassRate * 100).toFixed(1)}% (${h.reason})`,
          )
          .join("\n");

  const prompt = [
    `Skill: ${opts.suite.name}`,
    `Current dev pass rate: ${(opts.devRun.stats.passRate * 100).toFixed(1)}% (pass@k=${(opts.devRun.stats.passAtKRate * 100).toFixed(1)}%, pass^k=${(opts.devRun.stats.passPowKRate * 100).toFixed(1)}%)`,
    `Maximum allowed SKILL.md lines: ${opts.maxSkillLines}`,
    "",
    "Top failing dev cases:",
    failureBlocks.join("\n\n") || "(all dev cases passed)",
    "",
    "Prior attempts (avoid repeating reverted changes):",
    historyLines,
    "",
    "Current SKILL.md:",
    "```markdown",
    opts.currentSkill.trim(),
    "```",
    "",
    'Return ONLY JSON: {"hypothesis":"...","skillMarkdown":"..."}',
  ].join("\n");

  // Fail-closed runtime assertion: zero held-back IDs or normalized input snippets may enter proposer prompt.
  const normPrompt = normalizeInputForHash(prompt);
  for (const hb of opts.suite.heldback) {
    if (prompt.includes(hb.id)) {
      throw new Error(`Held-back leakage guard tripped: held-back case id "${hb.id}" appeared in proposer prompt.`);
    }
    const snippet = normalizeInputForHash(hb.input).slice(0, 64);
    if (snippet.length >= 24 && normPrompt.includes(snippet)) {
      throw new Error(`Held-back leakage guard tripped: held-back input snippet from "${hb.id}" appeared in proposer prompt.`);
    }
  }
  return prompt;
}

function parseProposerJson(rawText: string): { ok: true; hypothesis: string; skillMarkdown: string } | { ok: false; error: string } {
  const trimmed = rawText.trim();
  const fenced = trimmed.match(/^```(?:json)?\s*\n([\s\S]*?)\n```\s*$/i);
  const candidate = fenced ? (fenced[1] ?? "").trim() : trimmed.slice(Math.max(0, trimmed.indexOf("{")), trimmed.lastIndexOf("}") + 1);
  let parsed: unknown;
  try {
    parsed = JSON.parse(candidate);
  } catch (e) {
    return { ok: false, error: `Invalid proposer JSON: ${(e as Error).message}` };
  }
  if (!parsed || typeof parsed !== "object") return { ok: false, error: "Proposer output must be a JSON object." };
  const hypothesis = "hypothesis" in parsed && typeof parsed.hypothesis === "string" ? parsed.hypothesis.trim() : "";
  const skillMarkdown = "skillMarkdown" in parsed && typeof parsed.skillMarkdown === "string" ? parsed.skillMarkdown : "";
  if (!hypothesis) return { ok: false, error: 'Proposer JSON missing non-empty "hypothesis".' };
  if (!skillMarkdown.trim()) return { ok: false, error: 'Proposer JSON missing non-empty "skillMarkdown".' };
  return { ok: true, hypothesis, skillMarkdown: `${skillMarkdown.trimEnd()}\n` };
}

function runGit(workDir: string, args: string[]): string {
  const res = spawnSync(
    "git",
    ["-C", workDir, "-c", "user.name=skill-eval", "-c", "user.email=skill-eval@local", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args],
    { encoding: "utf8" },
  );
  if (res.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${(res.stderr || res.stdout || "").trim()}`);
  }
  return (res.stdout || "").trim();
}

const WORKDIR_MARKER = ".skill-eval-workdir";

function initWorkDir(workDir: string, baselineSkill: string): string {
  if (existsSync(workDir)) {
    const entries = readdirSync(workDir);
    const hasMarker = existsSync(join(workDir, WORKDIR_MARKER));
    if (entries.length > 0 && !hasMarker) {
      throw new Error(
        `Refusing non-empty --work-dir without ${WORKDIR_MARKER} marker: "${workDir}". Pass a fresh/empty directory.`,
      );
    }
  } else {
    mkdirSync(workDir, { recursive: true, mode: 0o700 });
  }
  runGit(workDir, ["init", "-q"]);
  const topLevel = realpathSync(runGit(workDir, ["rev-parse", "--show-toplevel"]));
  const realWork = realpathSync(workDir);
  if (topLevel !== realWork) {
    throw new Error(`Refusing --work-dir inside another git repository (toplevel="${topLevel}", workDir="${realWork}").`);
  }
  writeFileSync(join(workDir, WORKDIR_MARKER), "skill-eval-loop\n", "utf8");
  const excludePath = join(workDir, ".git", "info", "exclude");
  const existingExclude = existsSync(excludePath) ? readFileSync(excludePath, "utf8") : "";
  if (!existingExclude.includes(WORKDIR_MARKER)) {
    appendFileSync(excludePath, `\n${WORKDIR_MARKER}\nhistory.jsonl\n`, "utf8");
  }
  writeFileSync(join(workDir, "SKILL.md"), baselineSkill, "utf8");
  runGit(workDir, ["add", "SKILL.md"]);
  runGit(workDir, ["commit", "-q", "--allow-empty", "-m", "baseline: initial SKILL.md"]);
  return runGit(workDir, ["rev-parse", "HEAD"]);
}

/** Verify write-back destination is inside allowed skill roots, basename SKILL.md, no escaping symlink, and unchanged since baseline. */
export function safeWriteBackSkill(opts: {
  targetSkillPath: string;
  baselineSkillSha256: string;
  newSkillMarkdown: string;
  allowedRoots?: string[];
}): void {
  const resolved = resolve(opts.targetSkillPath);
  if (basename(resolved) !== "SKILL.md") {
    throw new Error(`Refusing --write-back: basename must be SKILL.md, got "${resolved}".`);
  }
  if (!existsSync(resolved)) {
    throw new Error(`Refusing --write-back: target file does not exist: ${resolved}`);
  }
  if (lstatSync(resolved).isSymbolicLink()) {
    throw new Error(`Refusing --write-back: target is a symlink: ${resolved}`);
  }
  const realParent = realpathSync(dirname(resolved));
  const home = homedir();
  const roots = (opts.allowedRoots ?? [
    join(home, ".omp", "agent", "skills"),
    join(home, ".agents", "skills"),
    resolve(".omp", "skills"),
  ])
    .filter((r) => existsSync(r))
    .map((r) => realpathSync(r));

  const insideAllowed = roots.some((r) => realParent === r || realParent.startsWith(r + sep));
  if (!insideAllowed) {
    throw new Error(`Refusing --write-back: "${realParent}" is outside allowed skill roots.`);
  }

  const currentSha = sha256Hex(readFileSync(resolved, "utf8"));
  if (currentSha !== opts.baselineSkillSha256) {
    throw new Error("Refusing --write-back: live SKILL.md changed during loop (TOCTOU SHA-256 mismatch).");
  }

  const backupPath = `${resolved}.bak-${Date.now()}`;
  writeFileSync(backupPath, readFileSync(resolved));
  const tmpPath = `${resolved}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmpPath, opts.newSkillMarkdown, "utf8");
  renameSync(tmpPath, resolved);
}

export interface RunSkillLoopOptions {
  skillPath: string;
  skillMarkdown: string;
  runner: ModelRunner;
  subjectModel?: string;
  graderModel?: string;
  proposerModel?: string;
  trials?: number;
  maxIters?: number;
  patience?: number;
  targetPassRate?: number;
  minImprovement?: number;
  maxErrorRate?: number;
  maxSkillLines?: number;
  maxCalls?: number;
  maxWallMs?: number;
  concurrency?: number;
  thinking?: ThinkingMode;
  timeoutMs?: number;
  workDir?: string;
  preferShorter?: boolean;
  noRegressPowK?: boolean;
  blindHeldback?: boolean;
  dryRun?: boolean;
  writeBack?: boolean;
  allowedWriteBackRoots?: string[];
  allowSameFamily?: boolean;
  allowPaidProvider?: boolean;
}

/** Run the locked-grader Karpathy-style autonomous SKILL.md improvement loop. */
export async function runSkillLoop(suite: EvalSuite, opts: RunSkillLoopOptions): Promise<LoopResult> {
  const val = validateEvalSuite(suite, { checkSkillPath: false });
  if (!val.ok) {
    throw new Error(`Suite validation failed: ${val.issues.filter((i) => i.level === "error").map((i) => i.message).join("; ")}`);
  }

  const subjectModel = opts.subjectModel ?? suite.config.defaultSubjectModel;
  const graderModel = opts.graderModel ?? suite.config.defaultGraderModel;
  const proposerModel = opts.proposerModel ?? suite.config.defaultProposerModel ?? subjectModel;

  validateCrossModel(subjectModel, graderModel, {
    ...(opts.allowSameFamily ? { allowSameFamily: true } : {}),
    ...(opts.allowPaidProvider ? { allowPaidProvider: true } : {}),
  });
  validateModelPolicy(proposerModel, "proposer", {
    ...(opts.allowPaidProvider ? { allowPaidProvider: true } : {}),
  });

  const baselineFm = validateSkillFrontmatter(opts.skillMarkdown);
  if (!baselineFm.ok || !baselineFm.name) {
    throw new Error(`Baseline SKILL.md invalid: ${baselineFm.error}`);
  }

  const lockManifest = computeSuiteLock(suite.dir);
  const workDir = opts.workDir ? resolve(opts.workDir) : mkdtempSync(join(tmpdir(), "skill-eval-loop-"));
  const absSuiteDir = resolve(suite.dir);
  if (workDir === absSuiteDir || workDir.startsWith(absSuiteDir + sep)) {
    throw new Error(`Refusing loop workDir inside locked suite directory: "${workDir}".`);
  }
  initWorkDir(workDir, opts.skillMarkdown);
  const workSkillPath = join(workDir, "SKILL.md");
  const historyPath = join(workDir, "history.jsonl");
  const baselineSkillSha256 = sha256Hex(opts.skillMarkdown);

  const maxIters = opts.maxIters ?? 5;
  const patience = opts.patience ?? 2;
  const targetPassRate = opts.targetPassRate ?? 1.0;
  const minImprovement = opts.minImprovement ?? 0.04;
  const maxErrorRate = opts.maxErrorRate ?? 0.1;
  const maxSkillLines = opts.maxSkillLines ?? suite.config.maxSkillLines ?? 200;
  const maxCalls = opts.maxCalls ?? 400;
  const maxWallMs = opts.maxWallMs ?? 1_800_000;
  const trials = opts.trials ?? suite.config.trials ?? 3;
  const thinking = opts.thinking ?? suite.config.thinking ?? "off";
  const timeoutMs = opts.timeoutMs ?? suite.config.timeoutMs ?? 120_000;
  const concurrency = opts.concurrency ?? suite.config.concurrency ?? 3;

  if (opts.dryRun) {
    verifySuiteLock(suite.dir, lockManifest);
    const emptyStats = {
      caseCount: suite.cases.length,
      trialsPerCase: trials,
      totalTrials: 0,
      passedTrials: 0,
      passRate: 0,
      passAtKRate: 0,
      passPowKRate: 0,
      hardCaseCount: suite.cases.filter((c) => c.difficulty === "hard").length,
      hardPassRate: null,
      standardPassRate: null,
      trialSpread: { perTrialPassRates: [], min: 0, mean: 0, max: 0, stddev: 0 },
      subjectErrors: 0,
      graderErrors: 0,
      infraErrorRate: 0,
      p50LatencyMs: 0,
      p95LatencyMs: 0,
      totalLatencyMs: 0,
      totalTokens: 0,
      checkFailCounts: {},
    };
    const stubDev: SuiteRunResult = {
      suite: suite.name,
      split: "cases",
      timestamp: new Date().toISOString(),
      skillPath: workSkillPath,
      skillSha256: baselineSkillSha256,
      skillLines: opts.skillMarkdown.replace(/\r\n/g, "\n").split("\n").length,
      subjectModel,
      graderModel,
      sameFamilyOverride: Boolean(opts.allowSameFamily),
      cases: [],
      stats: emptyStats,
    };
    // Exercise proposer prompt & held-back leakage assertion during dry-run too.
    buildProposerPrompt({
      suite,
      currentSkill: opts.skillMarkdown,
      devRun: stubDev,
      history: [],
      maxSkillLines,
    });
    return {
      suite: suite.name,
      workDir,
      dryRun: true,
      subjectModel,
      graderModel,
      proposerModel,
      baselineSkillPath: opts.skillPath,
      baselineSkillSha256,
      bestSkillPath: workSkillPath,
      bestSkillSha256: baselineSkillSha256,
      baselineDev: stubDev,
      bestDev: stubDev,
      devDelta: 0,
      heldbackDelta: null,
      overfitDetected: false,
      wroteBack: false,
      stopReason: "dry-run completed (suite validated, lock computed, workDir initialized, proposer prompt verified)",
      iterations: [],
      lockManifest,
    };
  }

  let callsUsed = 0;
  const startedAt = Date.now();
  // Reserve call budget for final held-back evaluation (baseline + best + optional blind compare).
  const reservedHeldbackCalls =
    suite.heldback.length * trials * 4 + (opts.blindHeldback ? suite.heldback.length : 0);
  const iterCallBudget = Math.max(1, maxCalls - reservedHeldbackCalls);
  const makeBudgetedRunner = (callCap: number): ModelRunner => ({
    async call(req) {
      if (callsUsed >= callCap) {
        return {
          ok: false,
          text: "",
          durationMs: 0,
          inputTokens: null,
          outputTokens: null,
          totalTokens: null,
          error: `call budget exhausted (${callsUsed}/${callCap})`,
        };
      }
      const remainingMs = maxWallMs - (Date.now() - startedAt);
      if (remainingMs <= 0) {
        return {
          ok: false,
          text: "",
          durationMs: 0,
          inputTokens: null,
          outputTokens: null,
          totalTokens: null,
          error: `wall-clock budget exhausted (${maxWallMs}ms)`,
        };
      }
      callsUsed++;
      const effectiveTimeout = Math.min(req.timeoutMs ?? timeoutMs, remainingMs);
      return opts.runner.call({ ...req, timeoutMs: effectiveTimeout });
    },
  });
  const iterRunner = makeBudgetedRunner(iterCallBudget);
  const finalRunner = makeBudgetedRunner(maxCalls);

  verifySuiteLock(suite.dir, lockManifest);
  const baselineDev = await runSuite(suite, {
    skillMarkdown: opts.skillMarkdown,
    skillPath: workSkillPath,
    runner: iterRunner,
    split: "cases",
    trials,
    subjectModel,
    graderModel,
    thinking,
    timeoutMs,
    concurrency,
    ...(opts.allowSameFamily ? { allowSameFamily: true } : {}),
    ...(opts.allowPaidProvider ? { allowPaidProvider: true } : {}),
  });

  if (baselineDev.stats.infraErrorRate > maxErrorRate + EPS) {
    throw new Error(
      `Aborting loop: baseline infra error rate ${(baselineDev.stats.infraErrorRate * 100).toFixed(1)}% exceeded maxErrorRate ${(maxErrorRate * 100).toFixed(1)}%.`,
    );
  }

  let bestSkill = opts.skillMarkdown;
  let bestDev = baselineDev;
  const iterations: LoopIterationRecord[] = [];
  let noImproveCount = 0;
  let consecutiveInfraErrors = 0;
  let stopReason = "completed max iterations";
  const rubricIds = suite.grader.rubric.map((r) => r.id);

  for (let iter = 1; iter <= maxIters; iter++) {
    verifySuiteLock(suite.dir, lockManifest);
    if (bestDev.stats.passRate + EPS >= targetPassRate) {
      stopReason = `reached target pass rate ${(targetPassRate * 100).toFixed(1)}%`;
      break;
    }
    if (noImproveCount >= patience) {
      stopReason = `stopped early after ${patience} iterations without improvement`;
      break;
    }
    if (callsUsed >= iterCallBudget) {
      stopReason = `reached iteration call budget (${callsUsed}/${maxCalls}, reserved ${reservedHeldbackCalls} for held-back)`;
      break;
    }
    if (Date.now() - startedAt >= maxWallMs) {
      stopReason = `reached max wall-clock budget (${maxWallMs}ms)`;
      break;
    }
    const iterStart = Date.now();
    const proposerPrompt = buildProposerPrompt({
      suite,
      currentSkill: bestSkill,
      devRun: bestDev,
      history: iterations,
      maxSkillLines,
    });

    let proposal: { ok: true; hypothesis: string; skillMarkdown: string } | { ok: false; error: string } = {
      ok: false,
      error: "not run",
    };
    for (let attempt = 0; attempt < 2; attempt++) {
      const res = await iterRunner.call({
        model: proposerModel,
        systemPrompt: PROPOSER_SYSTEM_PROMPT,
        prompt:
          attempt === 0
            ? proposerPrompt
            : `${proposerPrompt}\n\nPrevious proposal failed (${proposal.ok ? "" : proposal.error}). Return ONLY valid JSON.`,
        thinking,
        timeoutMs,
      });
      if (!res.ok) {
        proposal = { ok: false, error: res.error ?? "proposer model error" };
        continue;
      }
      proposal = parseProposerJson(res.text);
      if (proposal.ok) break;
    }

    const recordAndAppend = (rec: LoopIterationRecord) => {
      iterations.push(rec);
      appendFileSync(historyPath, `${JSON.stringify(rec)}\n`, "utf8");
    };

    if (!proposal.ok) {
      noImproveCount++;
      recordAndAppend({
        iteration: iter,
        hypothesis: "(parse failure)",
        status: "invalid_proposal",
        reason: proposal.error,
        devPassRate: bestDev.stats.passRate,
        devPassPowKRate: bestDev.stats.passPowKRate,
        infraErrorRate: 0,
        skillLines: bestDev.skillLines,
        durationMs: Date.now() - iterStart,
      });
      continue;
    }

    const fmCheck = validateSkillFrontmatter(proposal.skillMarkdown, baselineFm.name);
    const propLines = proposal.skillMarkdown.replace(/\r\n/g, "\n").split("\n").length;
    const leakErr = hasMetaEvalLeak(proposal.skillMarkdown, rubricIds);
    const unchanged = proposal.skillMarkdown.trim() === bestSkill.trim();

    if (!fmCheck.ok || propLines > maxSkillLines || leakErr || unchanged) {
      noImproveCount++;
      const reason = !fmCheck.ok
        ? fmCheck.error ?? "invalid frontmatter"
        : propLines > maxSkillLines
          ? `Proposed SKILL.md has ${propLines} lines (max ${maxSkillLines})`
          : leakErr ?? "Proposed SKILL.md is identical to current best";
      recordAndAppend({
        iteration: iter,
        hypothesis: proposal.hypothesis,
        status: "invalid_proposal",
        reason,
        devPassRate: bestDev.stats.passRate,
        devPassPowKRate: bestDev.stats.passPowKRate,
        infraErrorRate: 0,
        skillLines: propLines,
        durationMs: Date.now() - iterStart,
      });
      continue;
    }

    // Write candidate ONLY inside isolated workDir, then verify suite lock before evaluating.
    writeFileSync(workSkillPath, proposal.skillMarkdown, "utf8");
    verifySuiteLock(suite.dir, lockManifest);

    const candDev = await runSuite(suite, {
      skillMarkdown: proposal.skillMarkdown,
      skillPath: workSkillPath,
      runner: iterRunner,
      split: "cases",
      trials,
      subjectModel,
      graderModel,
      thinking,
      timeoutMs,
      concurrency,
      ...(opts.allowSameFamily ? { allowSameFamily: true } : {}),
      ...(opts.allowPaidProvider ? { allowPaidProvider: true } : {}),
    });

    if (candDev.stats.infraErrorRate > maxErrorRate + EPS) {
      runGit(workDir, ["checkout", "--", "SKILL.md"]);
      consecutiveInfraErrors++;
      recordAndAppend({
        iteration: iter,
        hypothesis: proposal.hypothesis,
        status: "infra_discarded",
        reason: `Discarded due to infraErrorRate ${(candDev.stats.infraErrorRate * 100).toFixed(1)}%`,
        devPassRate: candDev.stats.passRate,
        devPassPowKRate: candDev.stats.passPowKRate,
        infraErrorRate: candDev.stats.infraErrorRate,
        skillLines: candDev.skillLines,
        durationMs: Date.now() - iterStart,
      });
      if (consecutiveInfraErrors >= 2) {
        stopReason = "stopped due to consecutive infra/grader error spikes";
        break;
      }
      continue;
    }
    consecutiveInfraErrors = 0;

    const decision = shouldKeepCandidate(bestDev, candDev, {
      minImprovement,
      preferShorter: opts.preferShorter ?? false,
      noRegressPowK: opts.noRegressPowK ?? true,
      maxErrorRate,
    });

    if (decision.keep) {
      bestSkill = proposal.skillMarkdown;
      bestDev = candDev;
      noImproveCount = 0;
      runGit(workDir, ["add", "SKILL.md"]);
      const msg = `iter ${iter}: dev ${(candDev.stats.passRate * 100).toFixed(1)}% (pass^k ${(candDev.stats.passPowKRate * 100).toFixed(1)}%) — ${proposal.hypothesis}`;
      runGit(workDir, ["commit", "-q", "-m", msg]);
      const commitSha = runGit(workDir, ["rev-parse", "HEAD"]);
      recordAndAppend({
        iteration: iter,
        hypothesis: proposal.hypothesis,
        status: "kept",
        reason: decision.reason,
        devPassRate: candDev.stats.passRate,
        devPassPowKRate: candDev.stats.passPowKRate,
        infraErrorRate: candDev.stats.infraErrorRate,
        skillLines: candDev.skillLines,
        commitSha,
        durationMs: Date.now() - iterStart,
      });
    } else {
      runGit(workDir, ["checkout", "--", "SKILL.md"]);
      noImproveCount++;
      recordAndAppend({
        iteration: iter,
        hypothesis: proposal.hypothesis,
        status: "reverted",
        reason: decision.reason,
        devPassRate: candDev.stats.passRate,
        devPassPowKRate: candDev.stats.passPowKRate,
        infraErrorRate: candDev.stats.infraErrorRate,
        skillLines: candDev.skillLines,
        durationMs: Date.now() - iterStart,
      });
    }
  }

  // Final held-back evaluation (locked cases never shown to proposer).
  verifySuiteLock(suite.dir, lockManifest);
  const baselineHeldback = await runSuite(suite, {
    skillMarkdown: opts.skillMarkdown,
    skillPath: opts.skillPath,
    runner: finalRunner,
    split: "heldback",
    trials,
    subjectModel,
    graderModel,
    thinking,
    timeoutMs,
    concurrency,
    ...(opts.allowSameFamily ? { allowSameFamily: true } : {}),
    ...(opts.allowPaidProvider ? { allowPaidProvider: true } : {}),
  });

  const bestSkillSha256 = sha256Hex(bestSkill);
  const bestHeldback =
    bestSkillSha256 === baselineSkillSha256
      ? baselineHeldback
      : await runSuite(suite, {
          skillMarkdown: bestSkill,
          skillPath: workSkillPath,
          runner: finalRunner,
          split: "heldback",
          trials,
          subjectModel,
          graderModel,
          thinking,
          timeoutMs,
          concurrency,
          ...(opts.allowSameFamily ? { allowSameFamily: true } : {}),
          ...(opts.allowPaidProvider ? { allowPaidProvider: true } : {}),
        });

  let heldbackCompare: CompareResult | undefined;
  if (opts.blindHeldback && bestSkillSha256 !== baselineSkillSha256) {
    const hbMap = new Map(suite.heldback.map((c) => [c.id, c]));
    const pairs = baselineHeldback.cases.flatMap((bc) => {
      const cc = bestHeldback.cases.find((x) => x.caseId === bc.caseId);
      const evalCase = hbMap.get(bc.caseId);
      if (!cc || !evalCase) return [];
      const bOut = bc.trials[0]?.output ?? "";
      const cOut = cc.trials[0]?.output ?? "";
      return [{ evalCase, trialIndex: 0, baselineOutput: bOut, candidateOutput: cOut }];
    });
    heldbackCompare = await comparePairedOutputs({
      suite,
      split: "heldback",
      pairs,
      graderModel,
      subjectModels: [subjectModel],
      runner: finalRunner,
      seed: 42,
      thinking,
      timeoutMs,
      ...(opts.allowSameFamily ? { allowSameFamily: true } : {}),
      ...(opts.allowPaidProvider ? { allowPaidProvider: true } : {}),
    });
  }

  const devDelta = bestDev.stats.passRate - baselineDev.stats.passRate;
  const heldbackDelta = bestHeldback.stats.passRate - baselineHeldback.stats.passRate;
  const overfitDetected =
    devDelta > EPS && (heldbackDelta < -EPS || (Math.abs(heldbackDelta) <= EPS && baselineHeldback.stats.passRate < 1 - EPS));

  let wroteBack = false;
  if (opts.writeBack && devDelta > EPS && !overfitDetected && heldbackDelta >= -EPS) {
    safeWriteBackSkill({
      targetSkillPath: opts.skillPath,
      baselineSkillSha256,
      newSkillMarkdown: bestSkill,
      ...(opts.allowedWriteBackRoots ? { allowedRoots: opts.allowedWriteBackRoots } : {}),
    });
    wroteBack = true;
  }

  return {
    suite: suite.name,
    workDir,
    dryRun: false,
    subjectModel,
    graderModel,
    proposerModel,
    baselineSkillPath: opts.skillPath,
    baselineSkillSha256,
    bestSkillPath: workSkillPath,
    bestSkillSha256,
    baselineDev,
    bestDev,
    baselineHeldback,
    bestHeldback,
    ...(heldbackCompare ? { heldbackCompare } : {}),
    devDelta,
    heldbackDelta,
    overfitDetected,
    wroteBack,
    stopReason,
    iterations,
    lockManifest,
  };
}
