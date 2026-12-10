/**
 * Eval suite loader, YAML frontmatter parser (supporting single-line and multiline > / | scalars),
 * strict validator, canonical SHA-256 lockfile, and tag-scoped Tier-1 deterministic checks.
 */
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, posix, relative, resolve, sep } from "node:path";
import type {
  CalibrationFile,
  CaseDifficulty,
  CaseSplit,
  CheckVerdict,
  DeterministicCheckSpec,
  EvalCase,
  EvalSuite,
  EvalSuiteConfig,
  GraderSpec,
  SuiteLockManifest,
  SuiteValidationIssue,
  SuiteValidationResult,
} from "./types.ts";

const SCALE_LANGUAGE_RE =
  /\b(?:1\s*[-–to]+\s*(?:5|10)|scale\s+of\s+\d|rate\s+(?:from|on)\s+\d|score\s+(?:from|out\s+of)\s+\d|likert|out\s+of\s+(?:5|10))\b/i;
const VALID_CHECK_TYPES: Readonly<Record<string, true>> = {
  regex_match: true,
  regex_forbid: true,
  contains: true,
  not_contains: true,
  max_lines: true,
  min_lines: true,
};

export interface ParsedFrontmatter {
  fields: Record<string, string | string[]>;
  body: string;
}

/** Expand leading `~/` to the user's home directory. Rejects NUL bytes and `..` segments. */
export function resolveSkillPath(rawPath: string, home = homedir()): string {
  if (!rawPath || rawPath.includes("\0")) {
    throw new Error(`Invalid skillPath: "${rawPath}"`);
  }
  const normalized = rawPath.replaceAll("\\", "/");
  if (normalized.split("/").includes("..")) {
    throw new Error(`skillPath must not contain ".." segments: "${rawPath}"`);
  }
  if (normalized === "~") return home;
  if (normalized.startsWith("~/")) return join(home, normalized.slice(2));
  return resolve(rawPath);
}

/** Compute hex SHA-256 of UTF-8 text or bytes. */
export function sha256Hex(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

/** Normalize text for duplicate-input detection between `cases/` and `heldback/`. */
export function normalizeInputForHash(text: string): string {
  return text.replace(/\r\n/g, "\n").replace(/\s+/g, " ").trim().toLowerCase();
}

/**
 * Parse YAML frontmatter at the top of a Markdown file (`---\n...\n---`).
 * Supports single-line values, inline arrays `[a, b]`, block lists (`- item`),
 * and multiline folded/literal block scalars (`>` / `|`).
 */
export function parseFrontmatter(markdown: string): ParsedFrontmatter | null {
  const normalized = markdown.replace(/\r\n/g, "\n");
  const match = normalized.match(/^---\n([\s\S]*?)\n---(?:\n|$)/);
  if (!match) return null;
  const rawYaml = match[1] ?? "";
  const body = normalized.slice(match[0].length);
  const lines = rawYaml.split("\n");
  const fields: Record<string, string | string[]> = {};

  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (!line.trim() || /^\s*#/.test(line)) {
      i++;
      continue;
    }
    const kv = line.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
    if (!kv) {
      i++;
      continue;
    }
    const key = kv[1]!;
    const rawVal = (kv[2] ?? "").trim();

    if (rawVal === ">" || rawVal === "|" || rawVal === ">-" || rawVal === "|-") {
      const folded = rawVal.startsWith(">");
      const blockLines: string[] = [];
      i++;
      while (i < lines.length && (/^\s+/.test(lines[i]!) || lines[i]!.trim() === "")) {
        blockLines.push(lines[i]!.trim());
        i++;
      }
      const joined = folded
        ? blockLines.filter(Boolean).join(" ").trim()
        : blockLines.join("\n").trim();
      fields[key] = joined;
      continue;
    }

    if (rawVal.startsWith("[") && rawVal.endsWith("]")) {
      const inner = rawVal.slice(1, -1).trim();
      fields[key] = inner
        ? inner
            .split(",")
            .map((s) => stripQuotes(s.trim()))
            .filter(Boolean)
        : [];
      i++;
      continue;
    }

    if (rawVal === "") {
      const listItems: string[] = [];
      i++;
      while (i < lines.length && /^\s*-\s+/.test(lines[i]!)) {
        listItems.push(stripQuotes(lines[i]!.replace(/^\s*-\s+/, "").trim()));
        i++;
      }
      fields[key] = listItems.length > 0 ? listItems : "";
      continue;
    }

    fields[key] = stripQuotes(rawVal);
    i++;
  }

  return { fields, body };
}

function stripQuotes(s: string): string {
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1);
  }
  return s;
}

/** Validate `SKILL.md` YAML frontmatter has non-empty `name` and `description`. */
export function validateSkillFrontmatter(
  skillMarkdown: string,
  expectedName?: string,
): { ok: boolean; name?: string; description?: string; error?: string } {
  const fm = parseFrontmatter(skillMarkdown);
  if (!fm) return { ok: false, error: "SKILL.md is missing YAML frontmatter (--- ... ---)." };
  const name = typeof fm.fields.name === "string" ? fm.fields.name.trim() : "";
  const description = typeof fm.fields.description === "string" ? fm.fields.description.trim() : "";
  if (!name) return { ok: false, error: "SKILL.md frontmatter is missing non-empty `name`." };
  if (!description) return { ok: false, error: "SKILL.md frontmatter is missing non-empty `description`." };
  if (expectedName && name !== expectedName) {
    return {
      ok: false,
      name,
      description,
      error: `SKILL.md frontmatter name "${name}" does not match baseline "${expectedName}".`,
    };
  }
  return { ok: true, name, description };
}

function assertContainedNoSymlink(rootReal: string, targetPath: string): void {
  const st = lstatSync(targetPath);
  if (st.isSymbolicLink()) {
    throw new Error(`Symlink forbidden inside eval suite: ${targetPath}`);
  }
  const real = realpathSync(targetPath);
  if (real !== rootReal && !real.startsWith(rootReal + sep)) {
    throw new Error(`Path escapes eval suite root: ${targetPath}`);
  }
}

function loadCasesSplit(suiteDir: string, rootReal: string, split: CaseSplit): EvalCase[] {
  const splitDir = join(suiteDir, split);
  if (!existsSync(splitDir)) return [];
  assertContainedNoSymlink(rootReal, splitDir);
  const entries = readdirSync(splitDir, { withFileTypes: true })
    .filter((d) => !d.name.startsWith("."))
    .sort((a, b) => a.name.localeCompare(b.name));

  const out: EvalCase[] = [];
  for (const entry of entries) {
    const caseDir = join(splitDir, entry.name);
    assertContainedNoSymlink(rootReal, caseDir);
    if (!entry.isDirectory()) continue;

    const inputPath = join(caseDir, "input.md");
    const greatPath = join(caseDir, "great.md");
    const notesPath = join(caseDir, "notes.md");
    for (const p of [inputPath, greatPath, notesPath]) {
      if (!existsSync(p)) {
        throw new Error(`Missing required case file: ${relative(suiteDir, p)}`);
      }
      assertContainedNoSymlink(rootReal, p);
    }

    const input = readFileSync(inputPath, "utf8");
    const great = readFileSync(greatPath, "utf8");
    const notes = readFileSync(notesPath, "utf8");
    const fm = parseFrontmatter(notes);
    const rawDiff = typeof fm?.fields.difficulty === "string" ? fm.fields.difficulty.trim().toLowerCase() : "";
    const difficulty: CaseDifficulty = rawDiff === "hard" ? "hard" : "standard";
    const rawTags = fm?.fields.tags;
    const tags = Array.isArray(rawTags)
      ? rawTags.map((t) => t.trim()).filter(Boolean)
      : typeof rawTags === "string" && rawTags.trim()
        ? rawTags.split(",").map((t) => t.trim()).filter(Boolean)
        : [];
    const provenance = typeof fm?.fields.provenance === "string" ? fm.fields.provenance.trim() : "";

    out.push({ id: entry.name, split, difficulty, tags, provenance, input, great, notes });
  }
  return out;
}

/** Load an eval suite directory (`config.json`, `grader.json`, `cases/`, `heldback/`, optional `calibration.json`). */
export function loadEvalSuite(suiteDir: string): EvalSuite {
  const absDir = resolve(suiteDir);
  if (!existsSync(absDir)) {
    throw new Error(`Eval suite directory does not exist: ${absDir}`);
  }
  const rootReal = realpathSync(absDir);
  const configPath = join(absDir, "config.json");
  const graderPath = join(absDir, "grader.json");
  const calPath = join(absDir, "calibration.json");
  if (!existsSync(configPath)) throw new Error(`Missing config.json in ${absDir}`);
  if (!existsSync(graderPath)) throw new Error(`Missing grader.json in ${absDir}`);
  assertContainedNoSymlink(rootReal, configPath);
  assertContainedNoSymlink(rootReal, graderPath);

  const config = JSON.parse(readFileSync(configPath, "utf8")) as EvalSuiteConfig;
  const grader = JSON.parse(readFileSync(graderPath, "utf8")) as GraderSpec;
  let calibration: CalibrationFile | undefined;
  if (existsSync(calPath)) {
    assertContainedNoSymlink(rootReal, calPath);
    calibration = JSON.parse(readFileSync(calPath, "utf8")) as CalibrationFile;
  }
  const cases = loadCasesSplit(absDir, rootReal, "cases");
  const heldback = loadCasesSplit(absDir, rootReal, "heldback");

  return {
    name: config.skillName || basename(absDir),
    dir: absDir,
    config,
    grader,
    cases,
    heldback,
    ...(calibration ? { calibration } : {}),
  };
}

/** List all eval suite names under `evalsDir` (directories containing `config.json`). */
export function listEvalSuites(evalsDir: string): string[] {
  if (!existsSync(evalsDir)) return [];
  return readdirSync(evalsDir, { withFileTypes: true })
    .filter((d) => d.isDirectory() && !d.name.startsWith(".") && existsSync(join(evalsDir, d.name, "config.json")))
    .map((d) => d.name)
    .sort((a, b) => a.localeCompare(b));
}

/** Validate an eval suite against all schema, binary-rubric, hard-ratio, and held-back isolation invariants. */
export function validateEvalSuite(
  suite: EvalSuite,
  opts: { checkSkillPath?: boolean; home?: string } = {},
): SuiteValidationResult {
  const issues: SuiteValidationIssue[] = [];
  const err = (path: string, message: string) => issues.push({ level: "error", path, message });
  const warn = (path: string, message: string) => issues.push({ level: "warning", path, message });

  if (!suite.config.skillName?.trim()) err("config.json", "skillName must be non-empty.");
  if (!suite.config.skillPath?.trim()) {
    err("config.json", "skillPath must be non-empty.");
  } else {
    try {
      const resolved = resolveSkillPath(suite.config.skillPath, opts.home);
      if (basename(resolved) !== "SKILL.md") {
        err("config.json", `skillPath must point to a SKILL.md file, got "${suite.config.skillPath}".`);
      } else if (opts.checkSkillPath !== false) {
        if (!existsSync(resolved)) {
          err("config.json", `Target skillPath does not exist: ${resolved}`);
        } else {
          const fmCheck = validateSkillFrontmatter(readFileSync(resolved, "utf8"));
          if (!fmCheck.ok) err("config.json", `Target SKILL.md invalid: ${fmCheck.error}`);
        }
      }
    } catch (e) {
      err("config.json", (e as Error).message);
    }
  }
  if (!Number.isInteger(suite.config.trials) || suite.config.trials < 1 || suite.config.trials > 20) {
    err("config.json", `trials must be an integer between 1 and 20, got ${String(suite.config.trials)}.`);
  }
  if (suite.config.mode !== "capability" && suite.config.mode !== "regression") {
    err("config.json", `mode must be "capability" or "regression", got "${String(suite.config.mode)}".`);
  }
  if (!Number.isInteger(suite.config.maxSkillLines) || suite.config.maxSkillLines < 10) {
    err("config.json", `maxSkillLines must be an integer >= 10, got ${String(suite.config.maxSkillLines)}.`);
  }

  // Binary rubric checks: strictly 3–6 yes/no questions, no 1–5 scales.
  const rubric = suite.grader.rubric ?? [];
  if (rubric.length < 3 || rubric.length > 6) {
    err("grader.json", `rubric must contain 3 to 6 binary yes/no questions, got ${rubric.length}.`);
  }
  const seenRubricIds = new Set<string>();
  for (const q of rubric) {
    if (!q.id?.trim()) err("grader.json", "Rubric question missing non-empty id.");
    else if (seenRubricIds.has(q.id)) err("grader.json", `Duplicate rubric id: "${q.id}".`);
    else seenRubricIds.add(q.id);
    if (!q.question?.trim()) {
      err("grader.json", `Rubric "${q.id}" has empty question.`);
    } else if (SCALE_LANGUAGE_RE.test(q.question) || (q.notes && SCALE_LANGUAGE_RE.test(q.notes))) {
      err("grader.json", `Rubric "${q.id}" uses numeric scale language; only binary PASS/FAIL questions are allowed.`);
    }
  }

  // Deterministic checks
  const seenDetIds = new Set<string>();
  for (const dc of suite.grader.deterministicChecks ?? []) {
    if (!dc.id?.trim()) err("grader.json", "Deterministic check missing non-empty id.");
    else if (seenDetIds.has(dc.id) || seenRubricIds.has(dc.id)) {
      err("grader.json", `Duplicate check id: "${dc.id}".`);
    } else {
      seenDetIds.add(dc.id);
    }
    if (!Object.prototype.hasOwnProperty.call(VALID_CHECK_TYPES, dc.type)) {
      err("grader.json", `Unsupported deterministic check type "${String(dc.type)}" on "${dc.id}".`);
    }
    if (dc.type === "regex_match" || dc.type === "regex_forbid") {
      if (!dc.pattern) err("grader.json", `Deterministic check "${dc.id}" requires pattern.`);
      else {
        try {
          new RegExp(dc.pattern, dc.flags ?? "");
        } catch (e) {
          err("grader.json", `Invalid regex on "${dc.id}": ${(e as Error).message}`);
        }
      }
    } else if (dc.type === "contains" || dc.type === "not_contains") {
      if (!dc.pattern) err("grader.json", `Deterministic check "${dc.id}" requires pattern.`);
    } else if (dc.type === "max_lines" || dc.type === "min_lines") {
      if (typeof dc.value !== "number" || dc.value < 1) {
        err("grader.json", `Deterministic check "${dc.id}" requires numeric value >= 1.`);
      }
    }
  }

  // Dev cases & hard-case ratio (>= 1/3)
  if (suite.cases.length === 0) {
    err("cases/", "Suite must contain at least 1 dev case under cases/.");
  } else {
    const hardCount = suite.cases.filter((c) => c.difficulty === "hard").length;
    if (hardCount * 3 < suite.cases.length) {
      err(
        "cases/",
        `At least 1/3 of dev cases must have difficulty: hard (found ${hardCount}/${suite.cases.length}).`,
      );
    }
  }
  for (const c of [...suite.cases, ...suite.heldback]) {
    const fm = parseFrontmatter(c.notes);
    const rawDiff = typeof fm?.fields.difficulty === "string" ? fm.fields.difficulty.trim().toLowerCase() : "";
    if (rawDiff !== "hard" && rawDiff !== "standard") {
      err(`${c.split}/${c.id}/notes.md`, 'notes.md frontmatter must declare "difficulty: hard" or "difficulty: standard".');
    }
    if (!c.input.trim()) err(`${c.split}/${c.id}/input.md`, "input.md must be non-empty.");
    if (!c.great.trim()) err(`${c.split}/${c.id}/great.md`, "great.md must be non-empty.");
  }

  // Held-back split isolation (disjoint IDs & disjoint normalized input.md hashes)
  if (suite.heldback.length === 0) {
    err("heldback/", "Suite must contain at least 1 held-back validation case under heldback/.");
  } else if (suite.heldback.length < 5) {
    warn("heldback/", `Recommended >= 5 held-back cases, found ${suite.heldback.length}.`);
  }
  const devIds = new Set(suite.cases.map((c) => c.id));
  const devInputHashes = new Map<string, string>();
  for (const c of suite.cases) {
    devInputHashes.set(sha256Hex(normalizeInputForHash(c.input)), c.id);
  }
  for (const hb of suite.heldback) {
    if (devIds.has(hb.id)) {
      err(`heldback/${hb.id}`, `Held-back case id "${hb.id}" collides with dev case id.`);
    }
    const hbHash = sha256Hex(normalizeInputForHash(hb.input));
    const dupDev = devInputHashes.get(hbHash);
    if (dupDev) {
      err(`heldback/${hb.id}`, `Held-back input.md duplicates dev case "${dupDev}" (normalized hash collision).`);
    }
  }

  // Calibration file validation (when present)
  if (suite.calibration) {
    const ex = suite.calibration.examples ?? [];
    if (ex.length < 10) {
      err("calibration.json", `calibration.json requires >= 10 examples, got ${ex.length}.`);
    }
    const passCount = ex.filter((e) => e.expectedPass).length;
    const failCount = ex.length - passCount;
    if (passCount < 3 || failCount < 3) {
      err(
        "calibration.json",
        `calibration.json requires class balance (>= 3 pass and >= 3 fail), got ${passCount} pass / ${failCount} fail.`,
      );
    }
    for (const item of ex) {
      for (const q of rubric) {
        if (typeof item.expectedChecks?.[q.id] !== "boolean") {
          err("calibration.json", `Example "${item.id}" missing boolean expectedChecks["${q.id}"].`);
        }
      }
    }
  }

  return { ok: issues.every((i) => i.level !== "error"), issues };
}

function collectFilesRecursive(dir: string, rootReal: string, baseDir: string, out: string[]): void {
  const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue;
    const full = join(dir, entry.name);
    assertContainedNoSymlink(rootReal, full);
    if (entry.isDirectory()) {
      collectFilesRecursive(full, rootReal, baseDir, out);
    } else if (entry.isFile()) {
      out.push(relative(baseDir, full).split(sep).join(posix.sep));
    }
  }
}

/**
 * Compute canonical SHA-256 lock manifest over all locked suite files:
 * `config.json`, `grader.json`, `calibration.json` (if present), `cases/**`, `heldback/**`.
 * Rejects symlinks and frames root hash with `relPath + "\0" + fileSha256 + "\n"`.
 */
export function computeSuiteLock(suiteDir: string): SuiteLockManifest {
  const absDir = resolve(suiteDir);
  const rootReal = realpathSync(absDir);
  const relPaths: string[] = [];

  for (const topFile of ["config.json", "grader.json", "calibration.json"]) {
    const full = join(absDir, topFile);
    if (existsSync(full)) {
      assertContainedNoSymlink(rootReal, full);
      relPaths.push(topFile);
    }
  }
  for (const sub of ["cases", "heldback"]) {
    const full = join(absDir, sub);
    if (existsSync(full)) {
      assertContainedNoSymlink(rootReal, full);
      collectFilesRecursive(full, rootReal, absDir, relPaths);
    }
  }

  relPaths.sort((a, b) => a.localeCompare(b));
  const files: Record<string, string> = {};
  const chunks: string[] = [];
  for (const rel of relPaths) {
    const digest = sha256Hex(readFileSync(join(absDir, rel)));
    files[rel] = digest;
    chunks.push(`${rel}\0${digest}\n`);
  }
  return { rootSha256: sha256Hex(chunks.join("")), files };
}

/** Fail-closed verification that zero locked suite files were added, modified, or removed. */
export function verifySuiteLock(suiteDir: string, expected: SuiteLockManifest): void {
  const actual = computeSuiteLock(suiteDir);
  if (actual.rootSha256 === expected.rootSha256) return;

  const diffs: string[] = [];
  const allKeys = new Set([...Object.keys(expected.files), ...Object.keys(actual.files)]);
  for (const key of [...allKeys].sort()) {
    const exp = expected.files[key];
    const act = actual.files[key];
    if (!exp) diffs.push(`added ${key}`);
    else if (!act) diffs.push(`removed ${key}`);
    else if (exp !== act) diffs.push(`modified ${key}`);
  }
  throw new Error(`Locked eval suite tampered (${diffs.join(", ") || "root hash mismatch"}). Aborting.`);
}

/** Run Tier-1 deterministic code-based checks against candidate output, respecting tag filters. */
export function runDeterministicChecks(
  output: string,
  checks: DeterministicCheckSpec[],
  caseTags: string[],
): CheckVerdict[] {
  const tagSet = new Set(caseTags.map((t) => t.toLowerCase()));
  const verdicts: CheckVerdict[] = [];
  const nonEmptyLines = output
    .replace(/\r\n/g, "\n")
    .split("\n")
    .filter((l) => l.trim().length > 0);

  for (const check of checks) {
    if (check.applyToTags && check.applyToTags.length > 0) {
      const matched = check.applyToTags.some((t) => tagSet.has(t.toLowerCase()));
      if (!matched) continue;
    }
    if (check.excludeTags && check.excludeTags.length > 0) {
      const excluded = check.excludeTags.some((t) => tagSet.has(t.toLowerCase()));
      if (excluded) continue;
    }

    let pass = false;
    let reason = "";
    switch (check.type) {
      case "regex_match": {
        const re = new RegExp(check.pattern ?? "", check.flags ?? "");
        pass = re.test(output);
        reason = pass ? `Matched /${check.pattern}/${check.flags ?? ""}` : `Did not match required /${check.pattern}/${check.flags ?? ""}`;
        break;
      }
      case "regex_forbid": {
        const re = new RegExp(check.pattern ?? "", check.flags ?? "");
        const m = output.match(re);
        pass = !m;
        reason = pass ? "Forbidden pattern absent" : `Matched forbidden pattern: "${m![0].slice(0, 80)}"`;
        break;
      }
      case "contains": {
        const needle = check.pattern ?? "";
        pass = output.includes(needle);
        reason = pass ? `Contains "${needle}"` : `Missing required text "${needle}"`;
        break;
      }
      case "not_contains": {
        const needle = check.pattern ?? "";
        pass = !output.includes(needle);
        reason = pass ? `Does not contain "${needle}"` : `Contains forbidden text "${needle}"`;
        break;
      }
      case "max_lines": {
        const max = check.value ?? 1;
        pass = nonEmptyLines.length <= max;
        reason = `${nonEmptyLines.length} non-empty lines (max ${max})`;
        break;
      }
      case "min_lines": {
        const min = check.value ?? 1;
        pass = nonEmptyLines.length >= min;
        reason = `${nonEmptyLines.length} non-empty lines (min ${min})`;
        break;
      }
    }

    verdicts.push({ id: check.id, tier: "deterministic", pass, reason });
  }
  return verdicts;
}
