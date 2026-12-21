#!/usr/bin/env bun
/**
 * Deterministic static TypeScript dependency graph builder & architecture gate.
 *
 * Commands:
 *   bun run graph:build  — regenerate docs/architecture/module-graph.json and docs/architecture/GRAPH.md
 *   bun run graph:check  — fail on circular imports (SCC > 1) or structural drift vs docs/architecture/module-graph.json
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, normalize, relative, resolve } from "node:path";

/** CI ratchet capping src/main.ts fan-out (exact) and line count (+50 bugfix buffer) so new domains cannot land in main.ts (P0-2). */
export const MAIN_TS_RATCHET = {
  maxLines: 9300,
  maxFanOut: 149,
} as const;

export interface PythonGraphReport {
  roots: string[];
  moduleCount: number;
  totalLines: number;
  edgeCount: number;
  topLevelEdgeCount: number;
  lazyEdgeCount: number;
  topLevelCycles: string[][];
  lazyCycles: string[][];
  parseErrors: Array<{ path: string; error: string }>;
  monolithsOver500: Array<{ path: string; lines: number }>;
}

export interface ModuleEdge {
  from: string;
  to: string;
  typeOnly: boolean;
}

export interface ModuleNode {
  path: string;
  cluster: string;
  lines: number;
  imports: string[];
  importedBy: string[];
}

export interface GraphReport {
  root: string;
  moduleCount: number;
  edgeCount: number;
  cycles: string[][];
  monolithsOver500: Array<{ path: string; lines: number }>;
  clusters: Record<string, { modules: number; lines: number }>;
  topFanIn: Array<{ path: string; fanIn: number; fanOut: number; lines: number }>;
  topFanOut: Array<{ path: string; fanOut: number; fanIn: number; lines: number }>;
  nodes: ModuleNode[];
  edges: ModuleEdge[];
  python?: PythonGraphReport;
}

const TS_TRANSPILER = new Bun.Transpiler({ loader: "ts" });
const TYPE_IMPORT_RE =
  /(?:^|\n)\s*(?:import|export)\s+type\s+(?:\*(?:\s+as\s+[A-Za-z_$][\w$]*)?|\{[^;=]*?\}|[A-Za-z_$][\w$]*(?:\s*,\s*(?:\{[^;=]*?\}|\*\s+as\s+[A-Za-z_$][\w$]*))?)\s+from\s+["'](\.[^"']+)["']/g;
const INLINE_TYPE_IMPORT_RE =
  /(?:^|\n)\s*(?:import|export)\s+\{[^;=]*?\btype\s+[A-Za-z_$][\w$]*[^;=]*?\}\s+from\s+["'](\.[^"']+)["']/g;

/** Strip line and block comments while keeping newlines for statement-anchored type-import matching. */
export function stripComments(source: string): string {
  let out = "";
  let i = 0;
  let inSingle = false;
  let inDouble = false;
  let inTemplate = false;
  while (i < source.length) {
    const ch = source[i]!;
    const next = source[i + 1];
    if (inSingle || inDouble || inTemplate) {
      out += ch;
      if (ch === "\\" && i + 1 < source.length) {
        out += source[i + 1]!;
        i += 2;
        continue;
      }
      if (inSingle && ch === "'") inSingle = false;
      else if (inDouble && ch === '"') inDouble = false;
      else if (inTemplate && ch === "`") inTemplate = false;
      i++;
      continue;
    }
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < source.length && source[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < source.length && !(source[i] === "*" && source[i + 1] === "/")) {
        if (source[i] === "\n") out += "\n";
        i++;
      }
      i += 2;
      continue;
    }
    if (ch === "'") inSingle = true;
    else if (ch === '"') inDouble = true;
    else if (ch === "`") inTemplate = true;
    out += ch;
    i++;
  }
  return out;
}

/**
 * Extract relative imports using Bun's native TS lexer (`Transpiler.scanImports`) for runtime imports
 * (immune to regex literals/comments/strings) plus statement-anchored `import type`/`export type` matching.
 */
export function extractRelativeImports(source: string): Array<{ spec: string; typeOnly: boolean }> {
  const bySpec = new Map<string, boolean>();
  for (const imp of TS_TRANSPILER.scanImports(source)) {
    if (imp.path.startsWith(".")) {
      bySpec.set(imp.path, false);
    }
  }
  const cleaned = stripComments(source);
  for (const re of [TYPE_IMPORT_RE, INLINE_TYPE_IMPORT_RE]) {
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(cleaned)) !== null) {
      const spec = m[1];
      if (spec && !bySpec.has(spec)) {
        bySpec.set(spec, true);
      }
    }
  }
  return [...bySpec.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([spec, typeOnly]) => ({ spec, typeOnly }));
}

export function resolveImportTarget(fromRel: string, spec: string, knownFiles: ReadonlySet<string>): string | null {
  const base = normalize(join(dirname(fromRel), spec)).replaceAll("\\", "/");
  const candidates = [
    base,
    `${base}.ts`,
    `${base}.tsx`,
    `${base}/index.ts`,
    ...(base.endsWith(".js") ? [`${base.slice(0, -3)}.ts`] : []),
  ];
  for (const cand of candidates) {
    if (knownFiles.has(cand)) return cand;
  }
  return null;
}

export function clusterForPath(relPath: string): string {
  const norm = relPath.replaceAll("\\", "/");
  const parts = norm.split("/");
  if (parts.length >= 3 && parts[0] === "src") return `src/${parts[1]}`;
  return "src";
}

/** Tarjan strongly connected components; returns sorted cycles (SCCs of size >= 2). */
export function findCycles(adjacency: ReadonlyMap<string, readonly string[]>): string[][] {
  let nextIdx = 0;
  const index = new Map<string, number>();
  const lowlink = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const cycles: string[][] = [];

  const nodes = [...adjacency.keys()].sort();

  function strongConnect(v: string): void {
    index.set(v, nextIdx);
    lowlink.set(v, nextIdx);
    nextIdx++;
    stack.push(v);
    onStack.add(v);

    for (const w of [...(adjacency.get(v) ?? [])].sort()) {
      if (!index.has(w)) {
        strongConnect(w);
        lowlink.set(v, Math.min(lowlink.get(v)!, lowlink.get(w)!));
      } else if (onStack.has(w)) {
        lowlink.set(v, Math.min(lowlink.get(v)!, index.get(w)!));
      }
    }

    if (lowlink.get(v) === index.get(v)) {
      const scc: string[] = [];
      while (true) {
        const w = stack.pop()!;
        onStack.delete(w);
        scc.push(w);
        if (w === v) break;
      }
      if (scc.length > 1) {
        cycles.push(scc.sort());
      }
    }
  }

  for (const v of nodes) {
    if (!index.has(v)) strongConnect(v);
  }
  return cycles.sort((a, b) => a[0]!.localeCompare(b[0]!));
}

function walkSourceTs(rootDir: string, dir: string, out: string[]): void {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir).sort()) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      walkSourceTs(rootDir, full, out);
    } else if (st.isFile() && entry.endsWith(".ts") && !entry.endsWith(".test.ts") && !entry.endsWith(".d.ts")) {
      out.push(relative(rootDir, full).replaceAll("\\", "/"));
    }
  }
}

export function analyzeSourceGraph(rootDir: string, srcSubdir = "src"): GraphReport {
  const absRoot = resolve(rootDir);
  const files: string[] = [];
  walkSourceTs(absRoot, join(absRoot, srcSubdir), files);
  files.sort();
  const known = new Set(files);

  const lineCounts = new Map<string, number>();
  const adjacency = new Map<string, string[]>();
  const reverse = new Map<string, string[]>();
  const edgeMap = new Map<string, ModuleEdge>();

  for (const f of files) {
    adjacency.set(f, []);
    reverse.set(f, []);
  }

  for (const f of files) {
    const text = readFileSync(join(absRoot, f), "utf8");
    const lines = text.length === 0 ? 0 : text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
    lineCounts.set(f, lines);
    for (const imp of extractRelativeImports(text)) {
      const target = resolveImportTarget(f, imp.spec, known);
      if (!target || target === f) continue;
      const key = `${f}->${target}`;
      const prev = edgeMap.get(key);
      if (!prev) {
        edgeMap.set(key, { from: f, to: target, typeOnly: imp.typeOnly });
      } else if (!imp.typeOnly) {
        prev.typeOnly = false;
      }
    }
  }

  const edges = [...edgeMap.values()].sort((a, b) => a.from.localeCompare(b.from) || a.to.localeCompare(b.to));
  for (const e of edges) {
    adjacency.get(e.from)!.push(e.to);
    reverse.get(e.to)!.push(e.from);
  }

  const cycles = findCycles(adjacency);
  const clusters: Record<string, { modules: number; lines: number }> = {};
  const nodes: ModuleNode[] = files.map((f) => {
    const cluster = clusterForPath(f);
    const lines = lineCounts.get(f) ?? 0;
    const entry = (clusters[cluster] ??= { modules: 0, lines: 0 });
    entry.modules++;
    entry.lines += lines;
    return {
      path: f,
      cluster,
      lines,
      imports: adjacency.get(f)!.sort(),
      importedBy: reverse.get(f)!.sort(),
    };
  });

  const sortedClusters: Record<string, { modules: number; lines: number }> = {};
  for (const k of Object.keys(clusters).sort()) {
    sortedClusters[k] = clusters[k]!;
  }

  const monolithsOver500 = nodes
    .filter((n) => n.lines > 500)
    .map((n) => ({ path: n.path, lines: n.lines }))
    .sort((a, b) => b.lines - a.lines || a.path.localeCompare(b.path));

  const topFanIn = [...nodes]
    .sort((a, b) => b.importedBy.length - a.importedBy.length || a.path.localeCompare(b.path))
    .slice(0, 15)
    .map((n) => ({ path: n.path, fanIn: n.importedBy.length, fanOut: n.imports.length, lines: n.lines }));

  const topFanOut = [...nodes]
    .sort((a, b) => b.imports.length - a.imports.length || a.path.localeCompare(b.path))
    .slice(0, 15)
    .map((n) => ({ path: n.path, fanOut: n.imports.length, fanIn: n.importedBy.length, lines: n.lines }));

  const python = analyzePythonGraph(absRoot);
  return {
    root: srcSubdir,
    moduleCount: nodes.length,
    edgeCount: edges.length,
    cycles,
    monolithsOver500,
    clusters: sortedClusters,
    topFanIn,
    topFanOut,
    nodes,
    edges,
    ...(python ? { python } : {}),
  };
}

/** Run scripts/graph_py.py when scripts/ or kit/bin/ exists under rootDir; returns undefined for synthetic TS-only test repos. */
export function analyzePythonGraph(rootDir: string): PythonGraphReport | undefined {
  const absRoot = resolve(rootDir);
  if (!existsSync(join(absRoot, "scripts")) && !existsSync(join(absRoot, "kit", "bin"))) {
    return undefined;
  }
  const pyScript = resolve(import.meta.dir, "graph_py.py");
  if (!existsSync(pyScript)) return undefined;
  const r = spawnSync("python3", [pyScript, "--root", absRoot, "--json"], {
    encoding: "utf8",
    timeout: 30_000,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (r.status !== 0 || !r.stdout.trim()) {
    return {
      roots: ["scripts", "kit/bin"],
      moduleCount: 0,
      totalLines: 0,
      edgeCount: 0,
      topLevelEdgeCount: 0,
      lazyEdgeCount: 0,
      topLevelCycles: [],
      lazyCycles: [],
      parseErrors: [{ path: "scripts/graph_py.py", error: (r.stderr || r.error?.message || `exit ${String(r.status)}`).trim() }],
      monolithsOver500: [],
    };
  }
  try {
    const parsed = JSON.parse(r.stdout) as PythonGraphReport;
    return parsed.moduleCount > 0 || parsed.parseErrors.length > 0 ? parsed : undefined;
  } catch (e) {
    return {
      roots: ["scripts", "kit/bin"],
      moduleCount: 0,
      totalLines: 0,
      edgeCount: 0,
      topLevelEdgeCount: 0,
      lazyEdgeCount: 0,
      topLevelCycles: [],
      lazyCycles: [],
      parseErrors: [{ path: "scripts/graph_py.py", error: `invalid JSON from graph_py.py: ${e instanceof Error ? e.message : String(e)}` }],
      monolithsOver500: [],
    };
  }
}

export function renderGraphMarkdown(report: GraphReport): string {
  const lines: string[] = [
    "# Module Dependency Architecture (`src/`)",
    "",
    "> Generated deterministically by `bun run graph:build` (`scripts/graph.ts`). Verified by `bun run graph:check`.",
    "",
    "## Summary",
    "",
    `- **Source modules:** ${report.moduleCount}`,
    `- **Internal dependency edges:** ${report.edgeCount}`,
    `- **Circular dependency SCCs:** ${report.cycles.length}`,
    `- **Files > 500 lines:** ${report.monolithsOver500.length}`,
    "",
    "## Domain Clusters",
    "",
    "| Cluster | Modules | Total Lines |",
    "|---|---:|---:|",
  ];
  for (const [cluster, stats] of Object.entries(report.clusters)) {
    lines.push(`| \`${cluster}\` | ${stats.modules} | ${stats.lines} |`);
  }

  lines.push("", "## Circular Dependencies", "");
  if (report.cycles.length === 0) {
    lines.push("None (0 strongly connected components of size > 1).");
  } else {
    for (const cyc of report.cycles) {
      lines.push(`- ${cyc.map((c) => `\`${c}\``).join(" ↔ ")}`);
    }
  }

  lines.push("", "## Top Core Hubs (Fan-In)", "", "| Module | Fan-In | Fan-Out | Lines |", "|---|---:|---:|---:|");
  for (const h of report.topFanIn) {
    lines.push(`| \`${h.path}\` | ${h.fanIn} | ${h.fanOut} | ${h.lines} |`);
  }

  lines.push("", "## Top Orchestrators (Fan-Out)", "", "| Module | Fan-Out | Fan-In | Lines |", "|---|---:|---:|---:|");
  for (const h of report.topFanOut) {
    lines.push(`| \`${h.path}\` | ${h.fanOut} | ${h.fanIn} | ${h.lines} |`);
  }

  lines.push("", "## Largest Modules (> 500 Lines)", "", "| Module | Lines |", "|---|---:|");
  for (const m of report.monolithsOver500) {
    lines.push(`| \`${m.path}\` | ${m.lines} |`);
  }
  if (report.python) {
    const py = report.python;
    lines.push(
      "",
      "## Python Control Plane (`scripts/` + `kit/bin/`)",
      "",
      `- **Python modules (deduped):** ${py.moduleCount} (${py.totalLines} lines)`,
      `- **Internal import edges:** ${py.edgeCount} (${py.topLevelEdgeCount} top-level, ${py.lazyEdgeCount} lazy)`,
      `- **Top-level circular dependency SCCs:** ${py.topLevelCycles.length}`,
      `- **Function-local lazy cycle SCCs:** ${py.lazyCycles.length}`,
      `- **Python files > 500 lines:** ${py.monolithsOver500.length}`,
    );
    if (py.lazyCycles.length > 0) {
      lines.push("", "### Python Lazy Cycles (Reported, Not Blocking)", "");
      for (const cyc of py.lazyCycles) {
        lines.push(`- ${cyc.map((c) => `\`${c}\``).join(" ↔ ")}`);
      }
    }
    if (py.monolithsOver500.length > 0) {
      lines.push("", "### Largest Python Modules (> 500 Lines)", "", "| Script | Lines |", "|---|---:|");
      for (const m of py.monolithsOver500.slice(0, 15)) {
        lines.push(`| \`${m.path}\` | ${m.lines} |`);
      }
    }
  }
  lines.push("");
  return lines.join("\n");
}

/** Structural signature (module paths + directed edges + cycles), invariant to routine line-count edits. */
export function structuralSignature(report: Pick<GraphReport, "nodes" | "edges" | "cycles">): string {
  return JSON.stringify({
    modules: report.nodes.map((n) => n.path).sort(),
    edges: report.edges
      .map((e) => `${e.from}->${e.to}${e.typeOnly ? ":type" : ""}`)
      .sort(),
    cycles: report.cycles,
  });
}

export function buildGraphFiles(rootDir: string, outDir = "docs/architecture"): GraphReport {
  const report = analyzeSourceGraph(rootDir);
  const absOut = resolve(rootDir, outDir);
  mkdirSync(absOut, { recursive: true });
  writeFileSync(join(absOut, "module-graph.json"), `${JSON.stringify(report, null, 2)}\n`);
  writeFileSync(join(absOut, "GRAPH.md"), renderGraphMarkdown(report));
  return report;
}

export function checkGraphFiles(
  rootDir: string,
  outDir = "docs/architecture",
  ratchet: { maxLines: number; maxFanOut: number } = MAIN_TS_RATCHET,
): { ok: boolean; errors: string[]; report: GraphReport } {
  const report = analyzeSourceGraph(rootDir);
  const errors: string[] = [];
  if (report.cycles.length > 0) {
    for (const cyc of report.cycles) {
      errors.push(`Circular dependency detected: ${cyc.join(" <-> ")}`);
    }
  }
  const mainNode = report.nodes.find((n) => n.path === "src/main.ts");
  if (mainNode) {
    if (mainNode.lines > ratchet.maxLines) {
      errors.push(`src/main.ts ratchet exceeded: ${mainNode.lines} lines > maxLines ${ratchet.maxLines} (extract a module under src/main/ instead of growing main.ts)`);
    }
    if (mainNode.imports.length > ratchet.maxFanOut) {
      errors.push(`src/main.ts ratchet exceeded: ${mainNode.imports.length} internal imports > maxFanOut ${ratchet.maxFanOut} (extract a module under src/main/ instead of adding imports to main.ts)`);
    }
  }
  if (report.python) {
    for (const cyc of report.python.topLevelCycles) {
      errors.push(`Python top-level circular dependency detected: ${cyc.join(" <-> ")}`);
    }
    for (const pe of report.python.parseErrors) {
      errors.push(`Python parse error in ${pe.path}: ${pe.error}`);
    }
  }
  const absOut = resolve(rootDir, outDir);
  const jsonPath = join(absOut, "module-graph.json");
  const mdPath = join(absOut, "GRAPH.md");
  if (!existsSync(jsonPath)) {
    errors.push(`${outDir}/module-graph.json is missing; run \`bun run graph:build\`.`);
  } else {
    try {
      const saved = JSON.parse(readFileSync(jsonPath, "utf8")) as GraphReport;
      if (structuralSignature(saved) !== structuralSignature(report)) {
        errors.push(`${outDir}/module-graph.json is structurally stale (modules/edges changed); run \`bun run graph:build\`.`);
      }
    } catch {
      errors.push(`${outDir}/module-graph.json is invalid JSON; run \`bun run graph:build\`.`);
    }
  }
  if (!existsSync(mdPath) || readFileSync(mdPath, "utf8").trim().length === 0) {
    errors.push(`${outDir}/GRAPH.md is missing or empty; run \`bun run graph:build\`.`);
  }
  return { ok: errors.length === 0, errors, report };
}

if (import.meta.main) {
  const mode = process.argv[2] ?? "check";
  const root = resolve(import.meta.dir, "..");
  if (mode === "build") {
    const r = buildGraphFiles(root);
    console.log(
      `graph:build OK (${r.moduleCount} modules, ${r.edgeCount} edges, ${r.cycles.length} cycles, ${r.monolithsOver500.length} >500L)`,
    );
  } else if (mode === "check") {
    const res = checkGraphFiles(root);
    if (!res.ok) {
      for (const e of res.errors) console.error(`graph:check FAIL: ${e}`);
      process.exit(1);
    }
    console.log(
      `graph:check OK (${res.report.moduleCount} modules, ${res.report.edgeCount} edges, 0 cycles)`,
    );
  } else {
    console.error(`Unknown mode: ${mode}. Use "build" or "check".`);
    process.exit(2);
  }
}
