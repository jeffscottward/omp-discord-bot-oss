/** Pure type-only contracts for skill-level evaluation suites and autonomous SKILL.md hillclimbing. */

export type EvalMode = "capability" | "regression";
export type ThinkingMode = "off" | "low" | "auto";
export type CaseDifficulty = "standard" | "hard";
export type CaseSplit = "cases" | "heldback";
export type DeterministicCheckType =
  | "regex_match"
  | "regex_forbid"
  | "contains"
  | "not_contains"
  | "max_lines"
  | "min_lines";

export interface EvalSuiteConfig {
  skillName: string;
  skillPath: string;
  defaultSubjectModel: string;
  defaultGraderModel: string;
  defaultProposerModel?: string;
  trials: number;
  mode: EvalMode;
  thinking?: ThinkingMode;
  maxSkillLines: number;
  timeoutMs?: number;
  concurrency?: number;
}

export interface DeterministicCheckSpec {
  id: string;
  description: string;
  type: DeterministicCheckType;
  pattern?: string;
  flags?: string;
  value?: number;
  applyToTags?: string[];
  excludeTags?: string[];
}

export interface BinaryRubricQuestion {
  id: string;
  question: string;
  notes?: string;
}

export interface GraderSpec {
  deterministicChecks: DeterministicCheckSpec[];
  rubric: BinaryRubricQuestion[];
}

export interface EvalCase {
  id: string;
  split: CaseSplit;
  difficulty: CaseDifficulty;
  tags: string[];
  provenance: string;
  input: string;
  great: string;
  notes: string;
}

export interface CalibrationExample {
  id: string;
  caseId?: string;
  input: string;
  great?: string;
  output: string;
  expectedPass: boolean;
  expectedChecks: Record<string, boolean>;
  notes?: string;
}

export interface CalibrationFile {
  version: number;
  labelSource: string;
  minAgreement?: number;
  minKappa?: number;
  examples: CalibrationExample[];
}

export interface EvalSuite {
  name: string;
  dir: string;
  config: EvalSuiteConfig;
  grader: GraderSpec;
  cases: EvalCase[];
  heldback: EvalCase[];
  calibration?: CalibrationFile;
}

export interface SuiteLockManifest {
  rootSha256: string;
  files: Record<string, string>;
}

export interface SuiteValidationIssue {
  level: "error" | "warning";
  path: string;
  message: string;
}

export interface SuiteValidationResult {
  ok: boolean;
  issues: SuiteValidationIssue[];
}

export interface ModelCallRequest {
  model: string;
  systemPrompt: string;
  prompt: string;
  thinking?: ThinkingMode;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface ModelCallResult {
  ok: boolean;
  text: string;
  durationMs: number;
  inputTokens: number | null;
  outputTokens: number | null;
  totalTokens: number | null;
  model?: string;
  error?: string;
}

export interface ModelRunner {
  call(req: ModelCallRequest): Promise<ModelCallResult>;
}

export interface CheckVerdict {
  id: string;
  tier: "deterministic" | "rubric";
  pass: boolean;
  reason: string;
}

export interface GradeResult {
  passed: boolean;
  deterministicChecks: CheckVerdict[];
  rubricChecks: CheckVerdict[];
  checkPassRate: number;
  graderDurationMs: number;
  graderTokens: number | null;
  graderModel?: string;
  graderError?: string;
}

export interface TrialResult {
  caseId: string;
  trialIndex: number;
  passed: boolean;
  output: string;
  subjectDurationMs: number;
  subjectTokens: number | null;
  subjectModel?: string;
  subjectError?: string;
  grade?: GradeResult;
}

export interface CaseSummary {
  caseId: string;
  split: CaseSplit;
  difficulty: CaseDifficulty;
  tags: string[];
  trials: TrialResult[];
  passedTrials: number;
  totalTrials: number;
  passRate: number;
  passAtK: number;
  passPowK: number;
  avgSubjectMs: number;
  totalTokens: number;
  failedCheckIds: string[];
}

export interface TrialSpread {
  perTrialPassRates: number[];
  min: number;
  mean: number;
  max: number;
  stddev: number;
}

export interface SuiteStats {
  caseCount: number;
  trialsPerCase: number;
  totalTrials: number;
  passedTrials: number;
  passRate: number;
  passAtKRate: number;
  passPowKRate: number;
  hardCaseCount: number;
  hardPassRate: number | null;
  standardPassRate: number | null;
  trialSpread: TrialSpread;
  subjectErrors: number;
  graderErrors: number;
  infraErrorRate: number;
  p50LatencyMs: number;
  p95LatencyMs: number;
  totalLatencyMs: number;
  totalTokens: number;
  checkFailCounts: Record<string, number>;
}

export interface SuiteRunResult {
  suite: string;
  split: CaseSplit | "all";
  timestamp: string;
  skillPath: string;
  skillSha256: string;
  skillLines: number;
  subjectModel: string;
  graderModel: string;
  sameFamilyOverride: boolean;
  cases: CaseSummary[];
  stats: SuiteStats;
}

export interface PairwiseCaseResult {
  caseId: string;
  trialIndex: number;
  swapped: boolean;
  winner: "baseline" | "candidate" | "tie";
  reason: string;
  exactMatchAutoTie: boolean;
  dualOrderConsistent?: boolean;
  error?: string;
}

export interface CompareResult {
  suite: string;
  split: CaseSplit;
  seed: number;
  dualOrder: boolean;
  graderModel: string;
  cases: PairwiseCaseResult[];
  wins: number;
  losses: number;
  ties: number;
  errors: number;
  nonTieWinRate: number | null;
  overallWinRate: number;
}

export interface CalibrationCaseResult {
  id: string;
  expectedPass: boolean;
  predictedPass: boolean;
  agreed: boolean;
  checkMismatches: Array<{ checkId: string; expected: boolean; predicted: boolean; reason: string }>;
  graderError?: string;
}

export interface CalibrationResult {
  suite: string;
  labelSource: string;
  graderModel: string;
  totalExamples: number;
  expectedPassCount: number;
  expectedFailCount: number;
  agreedCount: number;
  rawAgreement: number;
  kappa: number;
  falsePositives: number;
  falseNegatives: number;
  minAgreement: number;
  minKappa: number;
  passedGate: boolean;
  examples: CalibrationCaseResult[];
}

export interface SkillSection {
  title: string;
  headingLine: string;
  body: string;
  lineCount: number;
}

export interface AblationEntry {
  sectionTitle: string;
  linesRemoved: number;
  passRate: number;
  passPowKRate: number;
  deltaPassRate: number;
  deltaPassPowK: number;
  classification: "dead_weight" | "load_bearing";
}

export interface AblationResult {
  suite: string;
  baselinePassRate: number;
  baselinePassPowKRate: number;
  baselineLines: number;
  sections: AblationEntry[];
}

export interface LoopIterationRecord {
  iteration: number;
  hypothesis: string;
  status: "kept" | "reverted" | "invalid_proposal" | "infra_discarded";
  reason: string;
  devPassRate: number;
  devPassPowKRate: number;
  infraErrorRate: number;
  skillLines: number;
  commitSha?: string;
  durationMs: number;
}

export interface LoopResult {
  suite: string;
  workDir: string;
  dryRun: boolean;
  subjectModel: string;
  graderModel: string;
  proposerModel: string;
  baselineSkillPath: string;
  baselineSkillSha256: string;
  bestSkillPath: string;
  bestSkillSha256: string;
  baselineDev: SuiteRunResult;
  bestDev: SuiteRunResult;
  baselineHeldback?: SuiteRunResult;
  bestHeldback?: SuiteRunResult;
  heldbackCompare?: CompareResult;
  devDelta: number;
  heldbackDelta: number | null;
  overfitDetected: boolean;
  wroteBack: boolean;
  stopReason: string;
  iterations: LoopIterationRecord[];
  lockManifest: SuiteLockManifest;
}
