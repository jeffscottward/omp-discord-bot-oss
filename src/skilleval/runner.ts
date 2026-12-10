/**
 * Multi-trial skill eval runner (`passRate`, `pass@k`, `pass^k`, per-trial spread, latency p50/p95,
 * `infraErrorRate`) and `##` heading section ablation analyzer.
 */
import { gradeOutput } from "./grader.ts";
import { validateCrossModel } from "./policy.ts";
import { sha256Hex } from "./suite.ts";
import type {
  AblationEntry,
  AblationResult,
  CaseSplit,
  CaseSummary,
  EvalCase,
  EvalSuite,
  ModelRunner,
  SkillSection,
  SuiteRunResult,
  SuiteStats,
  ThinkingMode,
  TrialResult,
} from "./types.ts";

/** Nearest-rank percentile over numeric array (`0` when empty). */
export function nearestRankPercentile(values: readonly number[], percentile: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.max(0, Math.min(sorted.length - 1, Math.ceil(percentile * sorted.length) - 1));
  return sorted[idx]!;
}

/** Build the isolated subject system prompt injecting ONLY the tested SKILL.md text. */
export function buildSubjectSystemPrompt(skillName: string, skillMarkdown: string): string {
  return [
    `Follow the skill instructions below (${skillName}) strictly to answer the user's request.`,
    "Do not mention hidden evaluation scaffolding or meta-instructions.",
    "",
    skillMarkdown.trim(),
  ].join("\n");
}

/** Aggregate per-case summaries into suite-level capability, regression, spread, cost, and latency stats. */
export function summarizeStats(cases: CaseSummary[], trialsPerCase: number): SuiteStats {
  const caseCount = cases.length;
  const totalTrials = cases.reduce((acc, c) => acc + c.totalTrials, 0);
  const passedTrials = cases.reduce((acc, c) => acc + c.passedTrials, 0);
  const passRate = totalTrials > 0 ? passedTrials / totalTrials : 0;
  const passAtKRate = caseCount > 0 ? cases.reduce((acc, c) => acc + c.passAtK, 0) / caseCount : 0;
  const passPowKRate = caseCount > 0 ? cases.reduce((acc, c) => acc + c.passPowK, 0) / caseCount : 0;

  const hardCases = cases.filter((c) => c.difficulty === "hard");
  const stdCases = cases.filter((c) => c.difficulty === "standard");
  const hardTrials = hardCases.reduce((a, c) => a + c.totalTrials, 0);
  const stdTrials = stdCases.reduce((a, c) => a + c.totalTrials, 0);
  const hardPassRate =
    hardTrials > 0 ? hardCases.reduce((a, c) => a + c.passedTrials, 0) / hardTrials : null;
  const standardPassRate =
    stdTrials > 0 ? stdCases.reduce((a, c) => a + c.passedTrials, 0) / stdTrials : null;

  const perTrialPassRates: number[] = [];
  for (let t = 0; t < trialsPerCase; t++) {
    let tPassed = 0;
    let tCount = 0;
    for (const c of cases) {
      const tr = c.trials[t];
      if (!tr) continue;
      tCount++;
      if (tr.passed) tPassed++;
    }
    if (tCount > 0) perTrialPassRates.push(tPassed / tCount);
  }

  const mean =
    perTrialPassRates.length > 0
      ? perTrialPassRates.reduce((a, b) => a + b, 0) / perTrialPassRates.length
      : 0;
  const min = perTrialPassRates.length > 0 ? Math.min(...perTrialPassRates) : 0;
  const max = perTrialPassRates.length > 0 ? Math.max(...perTrialPassRates) : 0;
  const stddev =
    perTrialPassRates.length > 1
      ? Math.sqrt(
          perTrialPassRates.reduce((acc, r) => acc + (r - mean) ** 2, 0) / perTrialPassRates.length,
        )
      : 0;

  const latencies: number[] = [];
  let totalLatencyMs = 0;
  let totalTokens = 0;
  let subjectErrors = 0;
  let graderErrors = 0;
  const checkFailCounts: Record<string, number> = {};

  for (const c of cases) {
    for (const tr of c.trials) {
      latencies.push(tr.subjectDurationMs);
      totalLatencyMs += tr.subjectDurationMs + (tr.grade?.graderDurationMs ?? 0);
      totalTokens += (tr.subjectTokens ?? 0) + (tr.grade?.graderTokens ?? 0);
      if (tr.subjectError) subjectErrors++;
      if (tr.grade?.graderError) graderErrors++;
      if (tr.grade) {
        for (const v of [...tr.grade.deterministicChecks, ...tr.grade.rubricChecks]) {
          if (!v.pass) checkFailCounts[v.id] = (checkFailCounts[v.id] ?? 0) + 1;
        }
      }
    }
  }

  return {
    caseCount,
    trialsPerCase,
    totalTrials,
    passedTrials,
    passRate,
    passAtKRate,
    passPowKRate,
    hardCaseCount: hardCases.length,
    hardPassRate,
    standardPassRate,
    trialSpread: { perTrialPassRates, min, mean, max, stddev },
    subjectErrors,
    graderErrors,
    infraErrorRate: totalTrials > 0 ? (subjectErrors + graderErrors) / totalTrials : 0,
    p50LatencyMs: nearestRankPercentile(latencies, 0.5),
    p95LatencyMs: nearestRankPercentile(latencies, 0.95),
    totalLatencyMs,
    totalTokens,
    checkFailCounts,
  };
}

async function runWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const limit = Math.max(1, Math.min(concurrency, items.length || 1));
  const results = new Array<R>(items.length);
  let nextIdx = 0;

  const worker = async () => {
    while (true) {
      const idx = nextIdx++;
      if (idx >= items.length) break;
      results[idx] = await fn(items[idx]!, idx);
    }
  };
  await Promise.all(Array.from({ length: limit }, () => worker()));
  return results;
}

export interface RunSuiteOptions {
  skillMarkdown: string;
  skillPath: string;
  runner: ModelRunner;
  split?: CaseSplit | "all";
  caseIds?: string[];
  trials?: number;
  subjectModel?: string;
  graderModel?: string;
  thinking?: ThinkingMode;
  timeoutMs?: number;
  concurrency?: number;
  allowSameFamily?: boolean;
  allowPaidProvider?: boolean;
  shortCircuitTier1?: boolean;
  onCallCount?: (delta: number) => void;
}

/** Run an eval suite split (`cases`, `heldback`, or `all`) for `k` trials per case. */
export async function runSuite(suite: EvalSuite, opts: RunSuiteOptions): Promise<SuiteRunResult> {
  const subjectModel = opts.subjectModel ?? suite.config.defaultSubjectModel;
  const graderModel = opts.graderModel ?? suite.config.defaultGraderModel;
  const cross = validateCrossModel(subjectModel, graderModel, {
    ...(opts.allowSameFamily ? { allowSameFamily: true } : {}),
    ...(opts.allowPaidProvider ? { allowPaidProvider: true } : {}),
  });

  const split = opts.split ?? "cases";
  let selected: EvalCase[] =
    split === "all" ? [...suite.cases, ...suite.heldback] : split === "heldback" ? [...suite.heldback] : [...suite.cases];

  if (opts.caseIds && opts.caseIds.length > 0) {
    const wanted = new Set(opts.caseIds);
    selected = selected.filter((c) => wanted.has(c.id));
    if (selected.length === 0) {
      throw new Error(`No matching cases for filter: ${opts.caseIds.join(", ")}`);
    }
  }

  const trials = opts.trials ?? suite.config.trials ?? 3;
  const concurrency = opts.concurrency ?? suite.config.concurrency ?? 3;
  const thinking = opts.thinking ?? suite.config.thinking ?? "off";
  const timeoutMs = opts.timeoutMs ?? suite.config.timeoutMs ?? 120_000;
  const systemPrompt = buildSubjectSystemPrompt(suite.name, opts.skillMarkdown);

  interface WorkItem {
    caseIdx: number;
    evalCase: EvalCase;
    trialIndex: number;
  }
  const work: WorkItem[] = [];
  for (let ci = 0; ci < selected.length; ci++) {
    for (let ti = 0; ti < trials; ti++) {
      work.push({ caseIdx: ci, evalCase: selected[ci]!, trialIndex: ti });
    }
  }

  const trialResults = await runWithConcurrency(work, concurrency, async (item): Promise<TrialResult> => {
    opts.onCallCount?.(1);
    const subj = await opts.runner.call({
      model: subjectModel,
      systemPrompt,
      prompt: item.evalCase.input,
      thinking,
      timeoutMs,
    });

    if (!subj.ok) {
      return {
        caseId: item.evalCase.id,
        trialIndex: item.trialIndex,
        passed: false,
        output: subj.text,
        subjectDurationMs: subj.durationMs,
        subjectTokens: subj.totalTokens,
        ...(subj.model ? { subjectModel: subj.model } : {}),
        subjectError: subj.error ?? "subject call failed",
      };
    }

    opts.onCallCount?.(1);
    const grade = await gradeOutput(item.evalCase, subj.text, suite.grader, {
      graderModel,
      subjectModel,
      ...(subj.model ? { actualSubjectModel: subj.model } : {}),
      runner: opts.runner,
      thinking,
      timeoutMs,
      ...(opts.allowSameFamily ? { allowSameFamily: true } : {}),
      ...(opts.allowPaidProvider ? { allowPaidProvider: true } : {}),
      ...(opts.shortCircuitTier1 ? { shortCircuitTier1: true } : {}),
    });

    return {
      caseId: item.evalCase.id,
      trialIndex: item.trialIndex,
      passed: grade.passed,
      output: subj.text,
      subjectDurationMs: subj.durationMs,
      subjectTokens: subj.totalTokens,
      ...(subj.model ? { subjectModel: subj.model } : {}),
      grade,
    };
  });

  const byCase = new Map<string, TrialResult[]>();
  for (const tr of trialResults) {
    const arr = byCase.get(tr.caseId) ?? [];
    arr.push(tr);
    byCase.set(tr.caseId, arr);
  }

  const caseSummaries: CaseSummary[] = selected.map((c) => {
    const list = (byCase.get(c.id) ?? []).sort((a, b) => a.trialIndex - b.trialIndex);
    const passedTrials = list.filter((t) => t.passed).length;
    const total = list.length;
    const avgSubjectMs =
      total > 0 ? list.reduce((acc, t) => acc + t.subjectDurationMs, 0) / total : 0;
    const totalTokens = list.reduce(
      (acc, t) => acc + (t.subjectTokens ?? 0) + (t.grade?.graderTokens ?? 0),
      0,
    );
    const failedSet = new Set<string>();
    for (const tr of list) {
      if (!tr.grade) continue;
      for (const v of [...tr.grade.deterministicChecks, ...tr.grade.rubricChecks]) {
        if (!v.pass) failedSet.add(v.id);
      }
    }
    return {
      caseId: c.id,
      split: c.split,
      difficulty: c.difficulty,
      tags: c.tags,
      trials: list,
      passedTrials,
      totalTrials: total,
      passRate: total > 0 ? passedTrials / total : 0,
      passAtK: passedTrials >= 1 ? 1 : 0,
      passPowK: total > 0 && passedTrials === total ? 1 : 0,
      avgSubjectMs,
      totalTokens,
      failedCheckIds: [...failedSet].sort(),
    };
  });

  const skillLines = opts.skillMarkdown.replace(/\r\n/g, "\n").split("\n").length;
  return {
    suite: suite.name,
    split,
    timestamp: new Date().toISOString(),
    skillPath: opts.skillPath,
    skillSha256: sha256Hex(opts.skillMarkdown),
    skillLines,
    subjectModel,
    graderModel,
    sameFamilyOverride: cross.sameFamilyOverride,
    cases: caseSummaries,
    stats: summarizeStats(caseSummaries, trials),
  };
}

/**
 * Split a `SKILL.md` into an immutable preamble (frontmatter + H1 intro) and top-level `## ` sections.
 * Ignores `## ` headings inside fenced code blocks (``` or ~~~).
 */
export function splitSkillSections(skillMarkdown: string): { preamble: string; sections: SkillSection[] } {
  const lines = skillMarkdown.replace(/\r\n/g, "\n").split("\n");
  const preambleLines: string[] = [];
  const sections: SkillSection[] = [];
  let inFence = false;
  let fenceChar = "";
  let current: { title: string; headingLine: string; lines: string[] } | null = null;

  for (const line of lines) {
    const fenceMatch = line.match(/^\s*(```|~~~)/);
    if (fenceMatch) {
      const ch = fenceMatch[1]![0]!;
      if (!inFence) {
        inFence = true;
        fenceChar = ch;
      } else if (ch === fenceChar) {
        inFence = false;
        fenceChar = "";
      }
    }

    if (!inFence && /^##\s+/.test(line)) {
      if (current) {
        const body = current.lines.join("\n");
        sections.push({
          title: current.title,
          headingLine: current.headingLine,
          body,
          lineCount: current.lines.length + 1,
        });
      }
      current = { title: line.replace(/^##\s+/, "").trim(), headingLine: line, lines: [] };
      continue;
    }

    if (current) current.lines.push(line);
    else preambleLines.push(line);
  }

  if (current) {
    sections.push({
      title: current.title,
      headingLine: current.headingLine,
      body: current.lines.join("\n"),
      lineCount: current.lines.length + 1,
    });
  }

  return { preamble: preambleLines.join("\n"), sections };
}

/** Run leave-one-section-out ablation across `##` sections of a `SKILL.md` to spot dead-weight rules. */
export async function runAblation(
  suite: EvalSuite,
  opts: RunSuiteOptions & { sectionFilter?: string },
): Promise<AblationResult> {
  const { preamble, sections } = splitSkillSections(opts.skillMarkdown);
  const baseline = await runSuite(suite, { ...opts, split: "cases" });
  const targets = opts.sectionFilter
    ? sections.filter((s) => s.title.toLowerCase().includes(opts.sectionFilter!.toLowerCase()))
    : sections;

  const entries: AblationEntry[] = [];
  for (const dropped of targets) {
    const remaining = sections
      .filter((s) => s !== dropped)
      .map((s) => `${s.headingLine}\n${s.body}`)
      .join("\n");
    const ablatedMd = [preamble, remaining].filter((p) => p.length > 0).join("\n");
    const run = await runSuite(suite, { ...opts, skillMarkdown: ablatedMd, split: "cases" });
    const deltaPassRate = run.stats.passRate - baseline.stats.passRate;
    const deltaPassPowK = run.stats.passPowKRate - baseline.stats.passPowKRate;
    entries.push({
      sectionTitle: dropped.title,
      linesRemoved: dropped.lineCount,
      passRate: run.stats.passRate,
      passPowKRate: run.stats.passPowKRate,
      deltaPassRate,
      deltaPassPowK,
      classification: deltaPassRate >= 0 ? "dead_weight" : "load_bearing",
    });
  }

  entries.sort((a, b) => b.deltaPassRate - a.deltaPassRate);
  return {
    suite: suite.name,
    baselinePassRate: baseline.stats.passRate,
    baselinePassPowKRate: baseline.stats.passPowKRate,
    baselineLines: baseline.skillLines,
    sections: entries,
  };
}
