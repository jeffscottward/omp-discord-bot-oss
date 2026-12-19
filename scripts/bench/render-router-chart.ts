#!/usr/bin/env bun
/**
 * Render the FIRSTMATE router diagrams (card fm-router) with Graphviz `dot`:
 *   docs/router/router-chart.svg      state chart, generated from the live XState routerMachine (src/machines/router.machine.ts via docs/router/router.machine.ts)
 *   docs/router/stack-chart.svg       one stack's serial queue
 *   docs/router/router-hierarchy.svg  FIRSTMATE → router → stacks → jobs → reports up
 * `--video <out.mp4>` also renders a short walkthrough: hierarchy frames that follow 3 sample messages, joined by ffmpeg.
 * `--out <dir>` copies the SVGs (and the video) to a report folder as well.
 */
import { copyFileSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { routerMachine, stackMachine } from "../../docs/router/router.machine.ts";
import { DEFAULT_STACKS } from "../../src/router/router.ts";

const ROOT = join(import.meta.dir, "..", "..");
const DOCS = join(ROOT, "docs", "router");
const C = { bg: "#0d1117", node: "#161b22", line: "#30363d", text: "#e6edf3", dim: "#8b949e", accent: "#58a6ff", ok: "#3fb950", warn: "#d29922", bad: "#f85149", hot: "#f0883e" };
const FONT = 'fontname="DejaVu Sans"';

type Cfg = { initial?: string; states?: Record<string, Cfg>; on?: Record<string, unknown>; always?: unknown; after?: Record<string, unknown>; invoke?: { src?: string; onDone?: unknown; onError?: unknown }; type?: string };
type Edge = { from: string; to: string; label: string };

const q = (s: string) => `"${s.replace(/"/g, '\\"')}"`;
const list = (t: unknown): { target?: string; guard?: unknown }[] => (Array.isArray(t) ? t : t === undefined ? [] : [typeof t === "string" ? { target: t } : (t as { target?: string })]);

/** DOT for an XState config: compound states become clusters; `#id.a.b` and sibling targets resolve to paths. */
function chartDot(id: string, root: Cfg, title: string): string {
  const out: string[] = [];
  const edges: Edge[] = [];
  const resolve = (t: string, parent: string[]) => (t.startsWith("#") ? t.split(".").slice(1).join(".") : [...parent, t].join("."));
  const leafOf = (path: string, cfg: Cfg): string => (cfg.states && cfg.initial ? leafOf(`${path}.${cfg.initial}`, cfg.states[cfg.initial]!) : path);
  const lookup = (path: string): Cfg => path.split(".").reduce<Cfg>((c, k) => c.states![k]!, root);
  const walk = (cfg: Cfg, path: string[], depth: number) => {
    for (const [name, s] of Object.entries(cfg.states ?? {})) {
      const p = [...path, name];
      const key = p.join(".");
      const pad = "  ".repeat(depth + 1);
      if (s.states) {
        out.push(`${pad}subgraph ${q(`cluster_${key}`)} { label=${q(name)}; color=${q(C.accent)}; fontcolor=${q(C.accent)}; style="rounded,dashed";`);
        walk(s, p, depth + 1);
        out.push(`${pad}}`);
      } else {
        const final = s.type === "final";
        out.push(`${pad}${q(key)} [label=${q(name)}, shape=${final ? "doublecircle" : "box"}, style="rounded,filled", fillcolor=${q(C.node)}, color=${q(final ? C.ok : C.line)}, fontcolor=${q(C.text)}];`);
      }
      const add = (label: string, t: unknown) => {
        for (const x of list(t)) if (x.target) edges.push({ from: key, to: resolve(x.target, path), label: x.guard ? `${label} [${String(x.guard)}]` : label });
      };
      for (const [ev, t] of Object.entries(s.on ?? {})) add(ev, t);
      add("always", s.always);
      for (const [d, t] of Object.entries(s.after ?? {})) add(`after ${d}`, t);
      if (s.invoke) {
        add(`done(${s.invoke.src})`, s.invoke.onDone);
        add("error", s.invoke.onError);
      }
    }
  };
  walk(root, [], 0);
  const initial = leafOf(root.initial!, root.states![root.initial!]!);
  const edgeLines = edges.map((e) => {
    const from = lookup(e.from).states ? leafOf(e.from, lookup(e.from)) : e.from;
    const to = lookup(e.to).states ? leafOf(e.to, lookup(e.to)) : e.to;
    return `  ${q(from)} -> ${q(to)} [label=${q(e.label)}, color=${q(C.dim)}, fontcolor=${q(C.dim)}, fontsize=10];`;
  });
  return [
    `digraph ${q(id)} {`,
    `  graph [bgcolor=${q(C.bg)}, rankdir=LR, ${FONT}, fontcolor=${q(C.text)}, label=${q(title)}, labelloc=t, fontsize=18, pad=0.4, nodesep=0.35, ranksep=0.55];`,
    `  node [${FONT}, fontsize=12]; edge [${FONT}];`,
    `  __start [shape=point, width=0.15, color=${q(C.text)}];`,
    `  __start -> ${q(initial)} [color=${q(C.text)}];`,
    ...out,
    ...edgeLines,
    "}",
  ].join("\n");
}

type Hl = { stacks?: Record<string, { color: string; label: string }>; step?: number; caption: string };

/** Hierarchy: owner → FIRSTMATE → router (rules → judge → fallback) → stacks (thread + queue + session) → reports up. */
function hierarchyDot(h: Hl): string {
  const on = (step: number) => (h.step === undefined || h.step >= step ? C.accent : C.line);
  const hot = (step: number) => (h.step === step ? C.hot : on(step));
  const box = (id: string, label: string, color: string, fill = C.node) => `  ${q(id)} [label=${q(label)}, shape=box, style="rounded,filled", fillcolor=${q(fill)}, color=${q(color)}, fontcolor=${q(C.text)}, penwidth=2];`;
  const lines = [
    `digraph hierarchy {`,
    `  graph [bgcolor=${q(C.bg)}, rankdir=TB, ${FONT}, fontcolor=${q(C.text)}, label=${q(h.caption)}, labelloc=b, fontsize=20, pad=0.5, nodesep=0.25, ranksep=0.6, size="12.8,7.2!", ratio=fill];`,
    `  node [${FONT}, fontsize=13]; edge [${FONT}, fontsize=11, fontcolor=${q(C.dim)}];`,
    box("owner", "👤 Owner\n(one place to talk)", hot(1)),
    box("fm", "👷 FIRSTMATE channel\n📋 Master queue board", hot(1)),
    `  subgraph cluster_router { label="🧭 Router (route filter)"; color=${q(hot(2))}; fontcolor=${q(C.text)}; style="rounded,dashed";`,
    box("rules", "rules\nprefix · reply · channel · card · keywords", hot(2)),
    box("judge", "JEV judge\n(ambiguous only, ≥ 0.6)", hot(2)),
    box("fallback", "fallback\n→ FIRSTMATE general", hot(2)),
    "  }",
    `  owner -> fm [color=${q(hot(1))}, label="message"];`,
    `  fm -> rules [color=${q(hot(2))}, label="demux"];`,
    `  rules -> judge [color=${q(hot(2))}, style=dashed, label="no rule"];`,
    `  judge -> fallback [color=${q(hot(2))}, style=dashed, label="low / error"];`,
  ];
  const stacks = DEFAULT_STACKS;
  lines.push(`  subgraph cluster_stacks { label="Stacks (serial queue each · parallel ≤ 4)"; color=${q(on(3))}; fontcolor=${q(C.text)}; style="rounded"; rank=same;`);
  for (const s of stacks) {
    const hl = h.stacks?.[s.name];
    lines.push(box(`s_${s.name}`, `${s.emoji} ${s.name}${hl ? `\n${hl.label}` : ""}`, hl?.color ?? on(3), hl ? "#1f2a37" : C.node));
  }
  lines.push("  }");
  for (const s of stacks) {
    const hl = h.stacks?.[s.name];
    const from = s.name === "firstmate" ? "fallback" : "rules";
    lines.push(`  ${from} -> ${q(`s_${s.name}`)} [color=${q(hl?.color ?? C.line)}, penwidth=${hl ? 2.5 : 1}];`);
  }
  lines.push(box("report", "📈 Report up (mux)\nrouter note ✅/❌ · board · stacks.json · /health", hot(5)));
  for (const s of stacks) lines.push(`  ${q(`s_${s.name}`)} -> report [color=${q(h.stacks?.[s.name] && (h.step ?? 0) >= 5 ? C.ok : C.line)}, style=dashed, arrowsize=0.6];`);
  lines.push(`  report -> fm [color=${q(hot(5))}, style=dashed, constraint=false, label="fan-in"];`, "}");
  return lines.join("\n");
}

function dot(src: string, file: string, fmt: "svg" | "png"): void {
  const dir = mkdtempSync(join(tmpdir(), "fmr-"));
  const dotFile = join(dir, "g.dot");
  writeFileSync(dotFile, src);
  const p = Bun.spawnSync(["dot", `-T${fmt}`, ...(fmt === "png" ? ["-Gdpi=100"] : []), dotFile, "-o", file]);
  if (p.exitCode !== 0) throw new Error(`dot failed: ${p.stderr.toString()}`);
}

const args = process.argv.slice(2);
const outDir = args.includes("--out") ? args[args.indexOf("--out") + 1] : undefined;
const video = args.includes("--video") ? args[args.indexOf("--video") + 1] : undefined;
mkdirSync(DOCS, { recursive: true });
const files = {
  chart: join(DOCS, "router-chart.svg"),
  stack: join(DOCS, "stack-chart.svg"),
  hierarchy: join(DOCS, "router-hierarchy.svg"),
};
dot(chartDot("router", routerMachine.config as Cfg, "FIRSTMATE Message Router (live XState v5: src/machines/router.machine.ts)"), files.chart, "svg");
dot(chartDot("stack", stackMachine.config as Cfg, "One stack: serial queue"), files.stack, "svg");
dot(hierarchyDot({ caption: "FIRSTMATE → router → stacks → jobs → reports up" }), files.hierarchy, "svg");

if (video) {
  const frames = mkdtempSync(join(tmpdir(), "fmr-frames-"));
  const A = { color: C.hot, label: "⏳ queued" };
  const steps: Hl[] = [
    { step: 1, caption: "1. The owner sends 3 messages to FIRSTMATE (the one place he talks)" },
    { step: 2, caption: "2. The router checks rules first; only unclear messages go to the JEV judge" },
    { step: 3, caption: "3. Fan-out: copy trading check → trading, chart bug → vertex, podcast → kb", stacks: { trading: A, vertex: A, kb: A } },
    { step: 4, caption: "4. Three stacks run in parallel; each stack stays serial (one job at a time)", stacks: { trading: { color: C.accent, label: "⚙️ running" }, vertex: { color: C.accent, label: "⚙️ running" }, kb: { color: C.accent, label: "⚙️ running" } } },
    { step: 5, caption: "5. Fan-in: each stack reports up; router notes turn ✅ and the master queue board updates", stacks: { trading: { color: C.ok, label: "✅ done" }, vertex: { color: C.ok, label: "✅ done" }, kb: { color: C.bad, label: "❌ failed (isolated)" } } },
    { step: 6, caption: "6. A failure stays in its stack: the other stacks and FIRSTMATE keep working", stacks: { trading: { color: C.ok, label: "✅ done" }, vertex: { color: C.ok, label: "✅ done" }, kb: { color: C.warn, label: "🔁 next job runs" } } },
  ];
  steps.forEach((h, i) => dot(hierarchyDot(h), join(frames, `f${i}.png`), "png"));
  // Same size for every frame (dot output can differ by a few pixels), then 2.2 s per frame with 0.5 s crossfades.
  for (let i = 0; i < steps.length; i++) Bun.spawnSync(["magick", join(frames, `f${i}.png`), "-background", C.bg, "-gravity", "center", "-resize", "1280x720", "-extent", "1280x720", join(frames, `n${i}.png`)]);
  const per = 2.7;
  const fade = 0.5;
  const inputs = steps.flatMap((_, i) => ["-loop", "1", "-t", String(per), "-i", join(frames, `n${i}.png`)]);
  let chain = "";
  let last = "[0:v]";
  for (let i = 1; i < steps.length; i++) {
    const outLabel = `[v${i}]`;
    chain += `${last}[${i}:v]xfade=transition=fade:duration=${fade}:offset=${(i * (per - fade)).toFixed(2)}${outLabel};`;
    last = outLabel;
  }
  const p = Bun.spawnSync(["ffmpeg", "-y", "-loglevel", "error", ...inputs, "-filter_complex", `${chain}${last}format=yuv420p[out]`, "-map", "[out]", "-r", "30", "-c:v", "libx264", "-movflags", "+faststart", video]);
  if (p.exitCode !== 0) throw new Error(`ffmpeg failed: ${p.stderr.toString()}`);
  console.log(`video: ${video}`);
}

if (outDir) {
  mkdirSync(outDir, { recursive: true });
  for (const f of Object.values(files)) copyFileSync(f, join(outDir, f.split("/").pop()!));
}
console.log(Object.values(files).join("\n"));
