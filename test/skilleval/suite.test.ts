import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  computeSuiteLock,
  listEvalSuites,
  loadEvalSuite,
  normalizeInputForHash,
  parseFrontmatter,
  resolveSkillPath,
  runDeterministicChecks,
  validateEvalSuite,
  validateSkillFrontmatter,
  verifySuiteLock,
} from "../../src/skilleval/suite.ts";
import type { DeterministicCheckSpec } from "../../src/skilleval/types.ts";

const tempDirs: string[] = [];
function makeTempDir(prefix = "skilleval-suite-test-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function createMinimalSuite(root: string, overrides?: { scaleRubric?: boolean; dupHeldbackInput?: boolean; lowHard?: boolean }): string {
  const dir = join(root, "demo-skill");
  mkdirSync(join(dir, "cases", "01-a"), { recursive: true });
  mkdirSync(join(dir, "cases", "02-b"), { recursive: true });
  mkdirSync(join(dir, "cases", "03-c"), { recursive: true });
  mkdirSync(join(dir, "heldback", "hb-01"), { recursive: true });

  const skillFile = join(root, "SKILL.md");
  writeFileSync(skillFile, "---\nname: demo-skill\ndescription: >\n  Multi-line folded\n  description.\n---\n# Demo\nDo the work.\n");

  writeFileSync(
    join(dir, "config.json"),
    JSON.stringify({
      skillName: "demo-skill",
      skillPath: skillFile,
      defaultSubjectModel: "antigravity-cli/gemini-4-neon",
      defaultGraderModel: "anthropic/claude-opus-5-5",
      trials: 3,
      mode: "capability",
      maxSkillLines: 100,
    }),
  );

  writeFileSync(
    join(dir, "grader.json"),
    JSON.stringify({
      deterministicChecks: [
        { id: "must-match", description: "Match keyword", type: "regex_match", pattern: "RESULT:" },
      ],
      rubric: [
        { id: "q1", question: overrides?.scaleRubric ? "Rate quality on a 1-5 scale." : "Does it answer correctly?" },
        { id: "q2", question: "Is the output concise?" },
        { id: "q3", question: "Does it follow format rules?" },
      ],
    }),
  );

  writeFileSync(join(dir, "cases", "01-a", "input.md"), "Task alpha input");
  writeFileSync(join(dir, "cases", "01-a", "great.md"), "RESULT: alpha");
  writeFileSync(join(dir, "cases", "01-a", "notes.md"), `---\ndifficulty: ${overrides?.lowHard ? "standard" : "hard"}\ntags: [alpha]\nprovenance: test\n---\nNotes.\n`);

  writeFileSync(join(dir, "cases", "02-b", "input.md"), "Task beta input");
  writeFileSync(join(dir, "cases", "02-b", "great.md"), "RESULT: beta");
  writeFileSync(join(dir, "cases", "02-b", "notes.md"), "---\ndifficulty: standard\ntags: [beta]\nprovenance: test\n---\nNotes.\n");

  writeFileSync(join(dir, "cases", "03-c", "input.md"), "Task gamma input");
  writeFileSync(join(dir, "cases", "03-c", "great.md"), "RESULT: gamma");
  writeFileSync(join(dir, "cases", "03-c", "notes.md"), "---\ndifficulty: standard\ntags: [gamma]\nprovenance: test\n---\nNotes.\n");

  writeFileSync(join(dir, "heldback", "hb-01", "input.md"), overrides?.dupHeldbackInput ? "  task   alpha\ninput " : "Heldback unique delta input");
  writeFileSync(join(dir, "heldback", "hb-01", "great.md"), "RESULT: delta");
  writeFileSync(join(dir, "heldback", "hb-01", "notes.md"), "---\ndifficulty: hard\ntags: [hb]\nprovenance: test\n---\nNotes.\n");

  return dir;
}

describe("skilleval/suite", () => {
  test("resolveSkillPath expands ~ and blocks .. and NUL", () => {
    expect(resolveSkillPath("~/skills/a/SKILL.md", "/home/alice")).toBe("/home/alice/skills/a/SKILL.md");
    expect(resolveSkillPath("~", "/home/alice")).toBe("/home/alice");
    expect(() => resolveSkillPath("../escape/SKILL.md")).toThrow(/\.\./);
    expect(() => resolveSkillPath("bad\0path/SKILL.md")).toThrow(/Invalid skillPath/);
  });

  test("parseFrontmatter handles single-line, inline arrays, block lists, and folded/literal multiline scalars", () => {
    const md = `---\nname: caveman-review\ndescription: >\n  Ultra-compressed\n  code review comments.\nnotes: |\n  line one\n  line two\ntags: [a, "b", 'c']\nitems:\n  - one\n  - two\n# comment\n---\nBody text.`;
    const parsed = parseFrontmatter(md);
    expect(parsed).not.toBeNull();
    expect(parsed!.fields.name).toBe("caveman-review");
    expect(parsed!.fields.description).toBe("Ultra-compressed code review comments.");
    expect(parsed!.fields.notes).toBe("line one\nline two");
    expect(parsed!.fields.tags).toEqual(["a", "b", "c"]);
    expect(parsed!.fields.items).toEqual(["one", "two"]);
    expect(parsed!.body).toBe("Body text.");
    expect(parseFrontmatter("No frontmatter")).toBeNull();
  });

  test("validateSkillFrontmatter enforces name, description, and expectedName invariant", () => {
    const valid = "---\nname: demo\ndescription: >\n  Desc line.\n---\nBody";
    expect(validateSkillFrontmatter(valid, "demo").ok).toBe(true);
    expect(validateSkillFrontmatter(valid, "other").ok).toBe(false);
    expect(validateSkillFrontmatter("no header").ok).toBe(false);
    expect(validateSkillFrontmatter("---\nname: demo\n---\n").ok).toBe(false);
    expect(validateSkillFrontmatter("---\ndescription: only desc\n---\n").ok).toBe(false);
  });

  test("validateEvalSuite rejects numeric 1-5 scale rubrics, low hard ratio, and duplicate heldback inputs", () => {
    const t1 = makeTempDir();
    const okDir = createMinimalSuite(t1);
    const okSuite = loadEvalSuite(okDir);
    expect(validateEvalSuite(okSuite).ok).toBe(true);
    expect(listEvalSuites(t1)).toEqual(["demo-skill"]);
    expect(listEvalSuites(join(t1, "missing"))).toEqual([]);

    const t2 = makeTempDir();
    const scaleSuite = loadEvalSuite(createMinimalSuite(t2, { scaleRubric: true }));
    const scaleRes = validateEvalSuite(scaleSuite);
    expect(scaleRes.ok).toBe(false);
    expect(scaleRes.issues.some((i) => i.message.includes("numeric scale language"))).toBe(true);

    const t3 = makeTempDir();
    const dupSuite = loadEvalSuite(createMinimalSuite(t3, { dupHeldbackInput: true }));
    const dupRes = validateEvalSuite(dupSuite);
    expect(dupRes.ok).toBe(false);
    expect(dupRes.issues.some((i) => i.message.includes("duplicates dev case"))).toBe(true);

    const t4 = makeTempDir();
    const lowHard = loadEvalSuite(createMinimalSuite(t4, { lowHard: true }));
    const hardRes = validateEvalSuite(lowHard);
    expect(hardRes.ok).toBe(false);
    expect(hardRes.issues.some((i) => i.message.includes("1/3"))).toBe(true);
  });

  test("computeSuiteLock and verifySuiteLock detect modify, add, delete, and reject symlinks", () => {
    const tmp = makeTempDir();
    const dir = createMinimalSuite(tmp);
    const lock = computeSuiteLock(dir);
    expect(() => verifySuiteLock(dir, lock)).not.toThrow();

    // Modify grader.json -> must throw
    const graderPath = join(dir, "grader.json");
    const origText = readFileSync(graderPath, "utf8");
    writeFileSync(graderPath, `${JSON.stringify({ deterministicChecks: [], rubric: [] })}\n`);
    expect(() => verifySuiteLock(dir, lock)).toThrow(/modified grader\.json/);

    // Restore then add extra file in cases/ -> must throw
    writeFileSync(graderPath, origText);
    expect(() => verifySuiteLock(dir, lock)).not.toThrow();
    const extra = join(dir, "cases", "01-a", "extra.txt");
    writeFileSync(extra, "sneaky");
    expect(() => verifySuiteLock(dir, lock)).toThrow(/added cases\/01-a\/extra\.txt/);
    rmSync(extra);

    // Remove file -> must throw
    const removed = join(dir, "cases", "03-c", "notes.md");
    const removedContent = readFileSync(removed, "utf8");
    rmSync(removed);
    expect(() => verifySuiteLock(dir, lock)).toThrow(/removed cases\/03-c\/notes\.md/);
    writeFileSync(removed, removedContent);

    // Symlink inside suiteDir -> must throw
    const linkPath = join(dir, "cases", "01-a", "evil-link");
    symlinkSync("/etc/hosts", linkPath);
    expect(() => computeSuiteLock(dir)).toThrow(/Symlink forbidden/);
  });

  test("validateEvalSuite catches malformed config, grader checks, and unbalanced calibration", () => {
    const tmp = makeTempDir();
    const dir = createMinimalSuite(tmp);
    const suite = loadEvalSuite(dir);
    suite.config.skillName = "";
    suite.config.skillPath = "/tmp/not-a-skill.txt";
    suite.config.trials = 0;
    suite.config.maxSkillLines = 2;
    suite.grader.rubric = [{ id: "dup", question: "" }, { id: "dup", question: "q" }];
    suite.grader.deterministicChecks = [
      { id: "dup", description: "d", type: "regex_match", pattern: "[" },
      { id: "bad-type", description: "d", type: "bogus" as never },
      { id: "no-pat", description: "d", type: "contains" },
      { id: "bad-val", description: "d", type: "max_lines", value: 0 },
    ];
    suite.calibration = {
      version: 1,
      labelSource: "seed",
      examples: [{ id: "e1", input: "i", output: "o", expectedPass: true, expectedChecks: {} }],
    };
    const res = validateEvalSuite(suite);
    expect(res.ok).toBe(false);
    expect(res.issues.length).toBeGreaterThanOrEqual(8);
    expect(() => loadEvalSuite(join(tmp, "nonexistent"))).toThrow(/does not exist/);
  });
  test("runDeterministicChecks executes all 6 check types and honors applyToTags / excludeTags", () => {
    const checks: DeterministicCheckSpec[] = [
      { id: "c-match", description: "regex match", type: "regex_match", pattern: "^L\\d+:", flags: "m", excludeTags: ["auto-clarity"] },
      { id: "c-forbid", description: "regex forbid", type: "regex_forbid", pattern: "Great work!", flags: "i" },
      { id: "c-contains", description: "contains", type: "contains", pattern: "fix", applyToTags: ["terse"] },
      { id: "c-not-contains", description: "not contains", type: "not_contains", pattern: "TODO" },
      { id: "c-max", description: "max lines", type: "max_lines", value: 3 },
      { id: "c-min", description: "min lines", type: "min_lines", value: 1 },
    ];

    const v1 = runDeterministicChecks("L12: bug fix.", checks, ["terse"]);
    expect(v1.every((v) => v.pass)).toBe(true);
    expect(v1.map((v) => v.id)).toEqual(["c-match", "c-forbid", "c-contains", "c-not-contains", "c-max", "c-min"]);

    // Auto-clarity skips c-match and c-contains
    const v2 = runDeterministicChecks("Full security paragraph.\nSecond line.\nThird line.\nFourth line.", checks, ["auto-clarity"]);
    expect(v2.map((v) => v.id)).toEqual(["c-forbid", "c-not-contains", "c-max", "c-min"]);
    expect(v2.find((v) => v.id === "c-max")?.pass).toBe(false);

    // Trigger forbid & not_contains
    const v3 = runDeterministicChecks("Great work! TODO", checks, ["terse"]);
    expect(v3.find((v) => v.id === "c-forbid")?.pass).toBe(false);
    expect(v3.find((v) => v.id === "c-not-contains")?.pass).toBe(false);
    expect(normalizeInputForHash("  Hello\r\n  World ")).toBe("hello world");
  });

  test("all 3 repo-seeded eval suites pass offline CI schema validation", () => {
    const evalsDir = resolve(import.meta.dir, "..", "..", "evals");
    const suites = listEvalSuites(evalsDir);
    expect(suites).toEqual(["aar-loop", "caveman-review", "finish-gate-evidence"]);

    for (const name of suites) {
      const suite = loadEvalSuite(join(evalsDir, name));
      const res = validateEvalSuite(suite, { checkSkillPath: false });
      expect(res.ok).toBe(true);
      expect(suite.cases.length).toBeGreaterThanOrEqual(15);
      expect(suite.heldback.length).toBeGreaterThanOrEqual(5);
      expect(suite.calibration?.examples.length).toBeGreaterThanOrEqual(10);
      const hard = suite.cases.filter((c) => c.difficulty === "hard").length;
      expect(hard * 3).toBeGreaterThanOrEqual(suite.cases.length);
    }
  });
});
