#!/usr/bin/env bun
/**
 * Reusable CLI for skill-level evaluation suites and the Karpathy-style autonomous SKILL.md loop.
 *
 * Subcommands:
 *   list      List available eval suites under --evals-dir
 *   validate  Validate one or all suites (binary rubric, hard ratio, held-back isolation, optional skillPath)
 *   run       Run multi-trial cross-model evals (passRate, pass@k, pass^k, spread, latency, dark HTML + JSON)
 *   compare   Blind A/B pairwise comparison between two SKILL.md files or saved run JSONs
 *   calibrate Measure binary grader agreement & Cohen's kappa against calibration.json
 *   ablate    Leave-one-##-section-out ablation to identify dead-weight rules
 *   loop      Locked-grader autonomous SKILL.md improvement loop with final held-back check
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { comparePairedOutputs, runCalibration } from "../src/skilleval/grader.ts";
import { runSkillLoop } from "../src/skilleval/loop.ts";
import { OmpModelRunner } from "../src/skilleval/omp-runner.ts";
import { renderLoopHtmlReport, renderSuiteHtmlReport } from "../src/skilleval/report.ts";
import { runAblation, runSuite } from "../src/skilleval/runner.ts";
import { listEvalSuites, loadEvalSuite, resolveSkillPath, validateEvalSuite } from "../src/skilleval/suite.ts";
import type { CaseSplit, ModelRunner, SuiteRunResult, SuiteValidationIssue, ThinkingMode } from "../src/skilleval/types.ts";

interface ParsedArgs {
  command: string;
  positionals: string[];
  flags: Record<string, string | boolean>;
  multi: Record<string, string[]>;
}

const VALUE_FLAGS: Readonly<Record<string, true>> = {
  "evals-dir": true,
  out: true,
  "timeout-ms": true,
  concurrency: true,
  "subject-model": true,
  "grader-model": true,
  "proposer-model": true,
  skill: true,
  trials: true,
  split: true,
  case: true,
  baseline: true,
  candidate: true,
  seed: true,
  "min-agreement": true,
  "min-kappa": true,
  section: true,
  "max-iters": true,
  patience: true,
  "target-pass-rate": true,
  "min-improvement": true,
  "max-error-rate": true,
  "max-skill-lines": true,
  "max-calls": true,
  "max-wall-ms": true,
  "work-dir": true,
  thinking: true,
};

function parseArgv(argv: string[]): ParsedArgs {
  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = {};
  const multi: Record<string, string[]> = {};

  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i]!;
    if (tok === "--") {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (tok === "-h" || tok === "--help") {
      flags.help = true;
      continue;
    }
    if (tok.startsWith("--")) {
      const eq = tok.indexOf("=");
      const key = (eq >= 0 ? tok.slice(2, eq) : tok.slice(2)).trim();
      if (eq >= 0) {
        const val = tok.slice(eq + 1);
        flags[key] = val;
        (multi[key] ??= []).push(val);
      } else if (Object.prototype.hasOwnProperty.call(VALUE_FLAGS, key)) {
        const next = argv[i + 1];
        if (next === undefined || next.startsWith("--")) {
          throw new Error(`Flag --${key} requires a value.`);
        }
        i++;
        flags[key] = next;
        (multi[key] ??= []).push(next);
      } else {
        flags[key] = true;
      }
      continue;
    }
    positionals.push(tok);
  }

  return {
    command: positionals[0] ?? "help",
    positionals: positionals.slice(1),
    flags,
    multi,
  };
}

function strFlag(flags: Record<string, string | boolean>, key: string): string | undefined {
  const v = flags[key];
  return typeof v === "string" ? v : undefined;
}

function numFlag(flags: Record<string, string | boolean>, key: string): number | undefined {
  const s = strFlag(flags, key);
  if (s === undefined) return undefined;
  const n = Number(s);
  if (!Number.isFinite(n)) throw new Error(`Flag --${key} must be a valid number, got "${s}".`);
  return n;
}

function intFlag(flags: Record<string, string | boolean>, key: string, min = 1): number | undefined {
  const n = numFlag(flags, key);
  if (n === undefined) return undefined;
  if (!Number.isInteger(n) || n < min) {
    throw new Error(`Flag --${key} must be an integer >= ${min}, got "${String(flags[key])}".`);
  }
  return n;
}
function boolFlag(flags: Record<string, string | boolean>, key: string): boolean {
  return flags[key] === true || flags[key] === "true" || flags[key] === "1";
}

function defaultOutDir(suiteName: string): string {
  const ts = new Date().toISOString().replace(/[:.]/g, "-");
  return join(tmpdir(), "skill-eval-runs", `${suiteName}-${ts}`);
}

function printHelp(): void {
  console.log(`skill-eval — skill-level evaluation suites & autonomous SKILL.md loop

Usage:
  skill-eval list [--evals-dir <dir>] [--json]
  skill-eval validate [suite] [--evals-dir <dir>] [--skip-skill-path] [--json]
  skill-eval run <suite> [--subject-model <m>] [--grader-model <m>] [--skill <path>] [--trials <k>]
                         [--split cases|heldback|all] [--case <id>] [--out <dir>] [--no-html] [--json]
  skill-eval compare <suite> --baseline <skill-or-run.json> --candidate <skill-or-run.json>
                             [--subject-model <m>] [--grader-model <m>] [--split cases|heldback] [--seed <int>] [--dual-order] [--json]
  skill-eval calibrate <suite> [--grader-model <m>] [--min-agreement <0..1>] [--min-kappa <float>] [--json]
  skill-eval ablate <suite> [--skill <path>] [--subject-model <m>] [--grader-model <m>] [--trials <k>] [--section <name>] [--json]
  skill-eval loop <suite> [--skill <path>] [--subject-model <m>] [--grader-model <m>] [--proposer-model <m>]
                          [--max-iters <n>] [--trials <k>] [--patience <n>] [--target-pass-rate <0..1>]
                          [--min-improvement <0..1>] [--max-error-rate <0..1>] [--max-skill-lines <n>]
                          [--max-calls <n>] [--max-wall-ms <ms>] [--work-dir <dir>] [--prefer-shorter]
                          [--allow-regress-pow-k] [--blind-heldback] [--dry-run] [--write-back]
                          [--out <dir>] [--no-html] [--json]

Shared flags:
  --evals-dir <dir>        Root directory of eval suites (default: <repo>/evals)
  --out <dir>              Output directory for JSON/HTML reports (default: /tmp/skill-eval-runs/...)
  --timeout-ms <ms>        Per-model-call timeout in ms (default: 120000)
  --concurrency <n>        Parallel trial concurrency (default: 3)
  --thinking off|low|auto  Thinking level for isolated omp calls (default: off)
  --allow-same-family      Permit same-family subject & grader (flagged in report)
  --allow-paid-provider    Permit non-subscription providers
  --json                   Print machine-readable JSON to stdout`);
}

function pct(v: number | null): string {
  return v === null ? "n/a" : `${(v * 100).toFixed(1)}%`;
}

export async function runCli(argv: string[], runnerOverride?: ModelRunner): Promise<number> {
  let parsed: ParsedArgs;
  try {
    parsed = parseArgv(argv);
  } catch (e) {
    console.error(`Usage error: ${(e as Error).message}`);
    return 2;
  }

  if (parsed.flags.help || parsed.command === "help") {
    printHelp();
    return 0;
  }

  const repoRoot = resolve(dirname(import.meta.path), "..");
  const evalsDir = resolve(strFlag(parsed.flags, "evals-dir") ?? join(repoRoot, "evals"));
  const asJson = boolFlag(parsed.flags, "json");
  const allowSameFamily = boolFlag(parsed.flags, "allow-same-family");
  const allowPaidProvider = boolFlag(parsed.flags, "allow-paid-provider");
  const timeoutMs = numFlag(parsed.flags, "timeout-ms");
  const concurrency = numFlag(parsed.flags, "concurrency");
  const thinkingRaw = strFlag(parsed.flags, "thinking");
  const thinking: ThinkingMode | undefined =
    thinkingRaw === "off" || thinkingRaw === "low" || thinkingRaw === "auto" ? thinkingRaw : undefined;

  if (parsed.command === "list") {
    const names = listEvalSuites(evalsDir);
    const rows = names.map((name) => {
      const s = loadEvalSuite(join(evalsDir, name));
      const hard = s.cases.filter((c) => c.difficulty === "hard").length;
      const skillResolved = resolveSkillPath(s.config.skillPath);
      return {
        name: s.name,
        dir: s.dir,
        devCases: s.cases.length,
        hardCases: hard,
        heldbackCases: s.heldback.length,
        calibrationExamples: s.calibration?.examples.length ?? 0,
        rubricChecks: s.grader.rubric.length,
        deterministicChecks: s.grader.deterministicChecks.length,
        skillPath: s.config.skillPath,
        skillExists: existsSync(skillResolved),
      };
    });
    if (asJson) console.log(JSON.stringify(rows, null, 2));
    else if (rows.length === 0) console.log(`No eval suites found in ${evalsDir}`);
    else {
      for (const r of rows) {
        console.log(
          `${r.name}: dev=${r.devCases} (hard=${r.hardCases}) heldback=${r.heldbackCases} cal=${r.calibrationExamples} rubric=${r.rubricChecks} skill=${r.skillExists ? "ok" : "missing"} (${r.skillPath})`,
        );
      }
    }
    return 0;
  }

  if (parsed.command === "validate") {
    const target = parsed.positionals[0];
    const names = target ? [target] : listEvalSuites(evalsDir);
    if (names.length === 0) {
      console.error(`No eval suites found in ${evalsDir}`);
      return 1;
    }
    const skipSkillPath = boolFlag(parsed.flags, "skip-skill-path");
    const report: Array<{ suite: string; ok: boolean; issues: SuiteValidationIssue[] }> = [];
    let allOk = true;
    for (const name of names) {
      const suite = loadEvalSuite(join(evalsDir, name));
      const res = validateEvalSuite(suite, { checkSkillPath: !skipSkillPath });
      if (!res.ok) allOk = false;
      report.push({ suite: name, ok: res.ok, issues: res.issues });
    }
    if (asJson) console.log(JSON.stringify({ ok: allOk, suites: report }, null, 2));
    else {
      for (const r of report) {
        console.log(`${r.ok ? "OK  " : "FAIL"} ${r.suite} (${r.issues.length} issue(s))`);
        for (const iss of r.issues) console.log(`  [${iss.level}] ${iss.path}: ${iss.message}`);
      }
    }
    return allOk ? 0 : 1;
  }

  const suiteName = parsed.positionals[0];
  if (!suiteName) {
    console.error(`Usage error: "${parsed.command}" requires a <suite> name.`);
    return 2;
  }

  const suite = loadEvalSuite(join(evalsDir, suiteName));
  const ownedRunner = runnerOverride ? null : new OmpModelRunner({ ...(timeoutMs ? { defaultTimeoutMs: timeoutMs } : {}) });
  const runner: ModelRunner = runnerOverride ?? ownedRunner!;

  try {
    if (parsed.command === "run") {
      const skillPath = resolveSkillPath(strFlag(parsed.flags, "skill") ?? suite.config.skillPath);
      if (!existsSync(skillPath)) throw new Error(`Skill file not found: ${skillPath}`);
      const skillMarkdown = readFileSync(skillPath, "utf8");
      const splitRaw = strFlag(parsed.flags, "split") ?? "cases";
      if (splitRaw !== "cases" && splitRaw !== "heldback" && splitRaw !== "all") {
        console.error(`Usage error: --split must be cases, heldback, or all (got "${splitRaw}").`);
        return 2;
      }
      const caseIds = parsed.multi.case;
      const result = await runSuite(suite, {
        skillMarkdown,
        skillPath,
        runner,
        split: splitRaw,
        ...(caseIds && caseIds.length > 0 ? { caseIds } : {}),
        ...(intFlag(parsed.flags, "trials", 1) !== undefined ? { trials: intFlag(parsed.flags, "trials", 1) } : {}),
        ...(strFlag(parsed.flags, "subject-model") ? { subjectModel: strFlag(parsed.flags, "subject-model") } : {}),
        ...(strFlag(parsed.flags, "grader-model") ? { graderModel: strFlag(parsed.flags, "grader-model") } : {}),
        ...(thinking ? { thinking } : {}),
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        ...(concurrency !== undefined ? { concurrency } : {}),
        allowSameFamily,
        allowPaidProvider,
      });

      const outDir = resolve(strFlag(parsed.flags, "out") ?? defaultOutDir(suite.name));
      if (outDir === suite.dir || outDir.startsWith(suite.dir + sep)) {
        throw new Error(`Refusing --out inside locked eval suite directory: "${outDir}".`);
      }
      mkdirSync(outDir, { recursive: true });
      const jsonPath = join(outDir, "run.json");
      writeFileSync(jsonPath, `${JSON.stringify(result, null, 2)}\n`, "utf8");
      const htmlPath = join(outDir, "index.html");
      if (!boolFlag(parsed.flags, "no-html")) {
        writeFileSync(htmlPath, renderSuiteHtmlReport(result), "utf8");
      }

      if (asJson) {
        console.log(JSON.stringify({ ...result, artifacts: { jsonPath, htmlPath } }, null, 2));
      } else {
        const s = result.stats;
        console.log(
          `${result.suite} (${result.split}): pass=${pct(s.passRate)} pass@k=${pct(s.passAtKRate)} pass^k=${pct(s.passPowKRate)} hard=${pct(s.hardPassRate)} spread=[${pct(s.trialSpread.min)}..${pct(s.trialSpread.max)}] tokens=${s.totalTokens} p50=${Math.round(s.p50LatencyMs)}ms`,
        );
        console.log(`Artifacts: ${jsonPath}${boolFlag(parsed.flags, "no-html") ? "" : ` | ${htmlPath}`}`);
      }
      return sFailed(result) ? 1 : 0;
    }

    if (parsed.command === "compare") {
      const baseArg = strFlag(parsed.flags, "baseline");
      const candArg = strFlag(parsed.flags, "candidate");
      if (!baseArg || !candArg) {
        console.error("Usage error: compare requires --baseline <path> and --candidate <path>.");
        return 2;
      }
      const splitRaw = strFlag(parsed.flags, "split") ?? "cases";
      if (splitRaw !== "cases" && splitRaw !== "heldback") {
        console.error(`Usage error: compare --split must be cases or heldback (got "${splitRaw}").`);
        return 2;
      }
      const split: CaseSplit = splitRaw;
      const subjectModel = strFlag(parsed.flags, "subject-model") ?? suite.config.defaultSubjectModel;
      const graderModel = strFlag(parsed.flags, "grader-model") ?? suite.config.defaultGraderModel;

      const loadOrRun = async (argPath: string): Promise<SuiteRunResult> => {
        const p = resolveSkillPath(argPath);
        if (p.endsWith(".json")) {
          return JSON.parse(readFileSync(p, "utf8")) as SuiteRunResult;
        }
        return runSuite(suite, {
          skillMarkdown: readFileSync(p, "utf8"),
          skillPath: p,
          runner,
          split,
          trials: 1,
          subjectModel,
          graderModel,
          ...(thinking ? { thinking } : {}),
          ...(timeoutMs !== undefined ? { timeoutMs } : {}),
          ...(concurrency !== undefined ? { concurrency } : {}),
          allowSameFamily,
          allowPaidProvider,
        });
      };

      const baseRun = await loadOrRun(baseArg);
      const candRun = await loadOrRun(candArg);
      for (const [label, r] of [["baseline", baseRun], ["candidate", candRun]] as const) {
        if (r.suite && r.suite !== suite.name) {
          throw new Error(`Mismatched ${label} run suite "${r.suite}" (expected "${suite.name}").`);
        }
        if (r.split && r.split !== "all" && r.split !== split) {
          throw new Error(`Mismatched ${label} run split "${r.split}" (expected "${split}").`);
        }
        if (!r.subjectModel?.trim()) {
          throw new Error(`Missing required subjectModel in ${label} run JSON; failing closed on cross-model check.`);
        }
      }
      const casePool = split === "heldback" ? suite.heldback : suite.cases;
      const caseById = new Map(casePool.map((c) => [c.id, c]));
      const pairs: Array<{ evalCase: (typeof casePool)[number]; trialIndex: number; baselineOutput: string; candidateOutput: string }> = [];
      const subjectModelSet = new Set<string>([baseRun.subjectModel, candRun.subjectModel]);

      for (const bc of baseRun.cases) {
        const cc = candRun.cases.find((x) => x.caseId === bc.caseId);
        const evalCase = caseById.get(bc.caseId);
        if (!cc || !evalCase) continue;
        const count = Math.min(bc.trials.length, cc.trials.length);
        for (let t = 0; t < count; t++) {
          const bt = bc.trials[t];
          const ct = cc.trials[t];
          if (bt?.subjectModel) subjectModelSet.add(bt.subjectModel);
          if (ct?.subjectModel) subjectModelSet.add(ct.subjectModel);
          pairs.push({
            evalCase,
            trialIndex: t,
            baselineOutput: bt?.output ?? "",
            candidateOutput: ct?.output ?? "",
          });
        }
      }

      const cmp = await comparePairedOutputs({
        suite,
        split,
        pairs,
        graderModel,
        subjectModels: [...subjectModelSet],
        runner,
        seed: intFlag(parsed.flags, "seed", 0) ?? 42,
        dualOrder: boolFlag(parsed.flags, "dual-order"),
        ...(thinking ? { thinking } : {}),
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        allowSameFamily,
        allowPaidProvider,
      });
      if (asJson) console.log(JSON.stringify(cmp, null, 2));
      else {
        console.log(
          `Compare ${cmp.suite} (${cmp.split}, seed=${cmp.seed}): candidate wins=${cmp.wins} losses=${cmp.losses} ties=${cmp.ties} errors=${cmp.errors} nonTieWinRate=${pct(cmp.nonTieWinRate)}`,
        );
      }
      return cmp.errors > 0 ? 1 : 0;
    }

    if (parsed.command === "calibrate") {
      const cal = await runCalibration(suite, {
        ...(strFlag(parsed.flags, "grader-model") ? { graderModel: strFlag(parsed.flags, "grader-model") } : {}),
        runner,
        ...(numFlag(parsed.flags, "min-agreement") !== undefined ? { minAgreement: numFlag(parsed.flags, "min-agreement") } : {}),
        ...(numFlag(parsed.flags, "min-kappa") !== undefined ? { minKappa: numFlag(parsed.flags, "min-kappa") } : {}),
        ...(thinking ? { thinking } : {}),
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        allowPaidProvider,
      });
      if (asJson) console.log(JSON.stringify(cal, null, 2));
      else {
        console.log(
          `Calibrate ${cal.suite} [${cal.labelSource}]: agreement=${pct(cal.rawAgreement)} (min ${pct(cal.minAgreement)}) kappa=${cal.kappa.toFixed(3)} (min ${cal.minKappa}) FP=${cal.falsePositives} FN=${cal.falseNegatives} gate=${cal.passedGate ? "pass" : "fail"}`,
        );
      }
      return cal.passedGate ? 0 : 1;
    }

    if (parsed.command === "ablate") {
      const skillPath = resolveSkillPath(strFlag(parsed.flags, "skill") ?? suite.config.skillPath);
      if (!existsSync(skillPath)) throw new Error(`Skill file not found: ${skillPath}`);
      const res = await runAblation(suite, {
        skillMarkdown: readFileSync(skillPath, "utf8"),
        skillPath,
        runner,
        ...(intFlag(parsed.flags, "trials", 1) !== undefined ? { trials: intFlag(parsed.flags, "trials", 1) } : { trials: 1 }),
        ...(strFlag(parsed.flags, "grader-model") ? { graderModel: strFlag(parsed.flags, "grader-model") } : {}),
        ...(strFlag(parsed.flags, "section") ? { sectionFilter: strFlag(parsed.flags, "section") } : {}),
        ...(thinking ? { thinking } : {}),
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        ...(concurrency !== undefined ? { concurrency } : {}),
        allowSameFamily,
        allowPaidProvider,
      });
      if (asJson) console.log(JSON.stringify(res, null, 2));
      else {
        console.log(`Ablation ${res.suite}: baseline=${pct(res.baselinePassRate)} (${res.baselineLines} lines)`);
        for (const sec of res.sections) {
          console.log(
            `  [${sec.classification}] -${sec.linesRemoved}L "${sec.sectionTitle}": pass=${pct(sec.passRate)} (delta ${(sec.deltaPassRate * 100).toFixed(1)}pp)`,
          );
        }
      }
      return 0;
    }

    if (parsed.command === "loop") {
      const skillPath = resolveSkillPath(strFlag(parsed.flags, "skill") ?? suite.config.skillPath);
      if (!existsSync(skillPath)) throw new Error(`Skill file not found: ${skillPath}`);
      const skillMarkdown = readFileSync(skillPath, "utf8");
      const loopRes = await runSkillLoop(suite, {
        skillPath,
        skillMarkdown,
        runner,
        ...(strFlag(parsed.flags, "subject-model") ? { subjectModel: strFlag(parsed.flags, "subject-model") } : {}),
        ...(strFlag(parsed.flags, "grader-model") ? { graderModel: strFlag(parsed.flags, "grader-model") } : {}),
        ...(strFlag(parsed.flags, "proposer-model") ? { proposerModel: strFlag(parsed.flags, "proposer-model") } : {}),
        ...(intFlag(parsed.flags, "trials", 1) !== undefined ? { trials: intFlag(parsed.flags, "trials", 1) } : {}),
        ...(intFlag(parsed.flags, "max-iters", 1) !== undefined ? { maxIters: intFlag(parsed.flags, "max-iters", 1) } : {}),
        ...(intFlag(parsed.flags, "patience", 1) !== undefined ? { patience: intFlag(parsed.flags, "patience", 1) } : {}),
        ...(numFlag(parsed.flags, "target-pass-rate") !== undefined ? { targetPassRate: numFlag(parsed.flags, "target-pass-rate") } : {}),
        ...(numFlag(parsed.flags, "min-improvement") !== undefined ? { minImprovement: numFlag(parsed.flags, "min-improvement") } : {}),
        ...(numFlag(parsed.flags, "max-error-rate") !== undefined ? { maxErrorRate: numFlag(parsed.flags, "max-error-rate") } : {}),
        ...(intFlag(parsed.flags, "max-skill-lines", 10) !== undefined ? { maxSkillLines: intFlag(parsed.flags, "max-skill-lines", 10) } : {}),
        ...(intFlag(parsed.flags, "max-calls", 1) !== undefined ? { maxCalls: intFlag(parsed.flags, "max-calls", 1) } : {}),
        ...(intFlag(parsed.flags, "max-wall-ms", 1000) !== undefined ? { maxWallMs: intFlag(parsed.flags, "max-wall-ms", 1000) } : {}),
        ...(strFlag(parsed.flags, "work-dir") ? { workDir: strFlag(parsed.flags, "work-dir") } : {}),
        ...(thinking ? { thinking } : {}),
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        ...(concurrency !== undefined ? { concurrency } : {}),
        preferShorter: boolFlag(parsed.flags, "prefer-shorter"),
        noRegressPowK: boolFlag(parsed.flags, "allow-regress-pow-k")
          ? false
          : parsed.flags["no-regress-pow-k"] === undefined
            ? true
            : boolFlag(parsed.flags, "no-regress-pow-k"),
        blindHeldback: boolFlag(parsed.flags, "blind-heldback"),
        dryRun: boolFlag(parsed.flags, "dry-run"),
        writeBack: boolFlag(parsed.flags, "write-back"),
        allowSameFamily,
        allowPaidProvider,
      });

      const outDir = resolve(strFlag(parsed.flags, "out") ?? defaultOutDir(`${suite.name}-loop`));
      if (outDir === suite.dir || outDir.startsWith(suite.dir + sep)) {
        throw new Error(`Refusing --out inside locked eval suite directory: "${outDir}".`);
      }
      mkdirSync(outDir, { recursive: true });
      const jsonPath = join(outDir, "loop.json");
      const htmlPath = join(outDir, "index.html");
      writeFileSync(jsonPath, `${JSON.stringify(loopRes, null, 2)}\n`, "utf8");
      if (!boolFlag(parsed.flags, "no-html")) {
        writeFileSync(htmlPath, renderLoopHtmlReport(loopRes), "utf8");
      }

      if (asJson) {
        console.log(JSON.stringify({ ...loopRes, artifacts: { jsonPath, htmlPath } }, null, 2));
      } else {
        console.log(
          `Loop ${loopRes.suite} (${loopRes.dryRun ? "dry-run" : "live"}): dev ${pct(loopRes.baselineDev.stats.passRate)} -> ${pct(loopRes.bestDev.stats.passRate)} (delta ${(loopRes.devDelta * 100).toFixed(1)}pp) | heldback delta=${loopRes.heldbackDelta === null ? "n/a" : `${(loopRes.heldbackDelta * 100).toFixed(1)}pp`} | overfit=${loopRes.overfitDetected} | stop="${loopRes.stopReason}"`,
        );
        console.log(`Artifacts: ${jsonPath}${boolFlag(parsed.flags, "no-html") ? "" : ` | ${htmlPath}`} | workDir: ${loopRes.workDir}`);
      }
      return 0;
    }

    console.error(`Usage error: unknown subcommand "${parsed.command}".`);
    return 2;
  } catch (e) {
    console.error(`Error: ${(e as Error).message}`);
    return 1;
  } finally {
    ownedRunner?.dispose();
  }
}

function sFailed(result: SuiteRunResult): boolean {
  return result.stats.infraErrorRate > 0.5;
}

if (import.meta.main) {
  const code = await runCli(process.argv.slice(2));
  process.exit(code);
}
