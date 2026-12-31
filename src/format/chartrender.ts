// Owner 2026-11-03 (card discord-charts): bot answers may carry chart and flow-chart blocks.
// ```chart  JSON {type: bar|line|pie|donut, title, labels[], series[{name, values[]}], unit?}
//           -> SVG written here, screenshot to PNG with local headless Chrome (no network).
// ```mermaid / ```flow  a flowchart/stateDiagram subset -> Graphviz DOT -> `dot -Tpng` (local); every other Mermaid
//           type, and flow charts with syntax the subset does not know -> src/format/mermaidrender.ts (local Chrome).
// Each rendered block is replaced by one line `📈 Chart: <title>` (+ page link) and the PNG is attached.
// Limits: MAX_CHARTS chart images, MAX_DIAGRAMS images in all, CHARTS_DEADLINE_MS total. A failed ```chart keeps its
// text. Card discord-mermaid-always-image: a failed diagram keeps its text with one notice line, so Mermaid never
// arrives as text without a picture or a reason.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync, existsSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canDraw, mermaidTitle, mermaidType, looksLikeMermaid, renderMermaidPng, splitFrontMatter } from "./mermaidrender.ts";
import { ACCOUNT_RE, chrome, TABLE_LINE_PREFIX, TABLES_BASE_URL, TABLES_DIR } from "./tablerender.ts";
import { JSON_VIEW_CSS, JSON_VIEW_SCRIPT, PAN_ZOOM_CSS, PAN_ZOOM_SCRIPT, renderFoldableJsonHtml, renderPanZoomHtml, STATIC_CHART_CSS } from "./reportwidgets.ts";
import { redact } from "../security/redact.ts";
import { redactKnownSecrets } from "../security/secrets.ts";

export const CHART_LINE_PREFIX = "📈 Chart";
export const MAX_CHARTS = 4;
/** Images of one answer. More than fit on one message continue in a follow-up message (splitImages). */
export const MAX_DIAGRAMS = 10;
export const DIAGRAM_FAIL_PREFIX = "⚠️ Diagram picture failed";
export const CHARTS_DEADLINE_MS = 45_000;

export type ChartKind = "chart" | "flow";
export interface ChartBlock {
  kind: ChartKind;
  /** Character range of the whole fenced block in the text. */
  start: number;
  end: number;
  source: string;
  title: string;
  spec?: ChartSpec;
  graph?: Graph;
  /** The first line names a Mermaid diagram type. */
  typed?: boolean;
}
export interface ChartSpec {
  type: "bar" | "line" | "pie" | "donut";
  title: string;
  labels: string[];
  series: { name: string; values: number[] }[];
  unit?: string;
}

/** Validate a chart JSON spec; null when it is not usable (the block then stays text). */
export function parseChartSpec(src: string): ChartSpec | null {
  let parsed: unknown;
  try { parsed = JSON.parse(src); } catch { return null; }
  if (!parsed || typeof parsed !== "object") return null;
  const j = parsed as { type?: unknown; title?: unknown; labels?: unknown; series?: unknown; unit?: unknown };
  if (typeof j.type !== "string" || !["bar", "line", "pie", "donut"].includes(j.type)) return null;
  if (!Array.isArray(j.labels) || !j.labels.length || j.labels.length > 60) return null;
  if (!Array.isArray(j.series) || !j.series.length || j.series.length > 8) return null;
  const labels = j.labels.map((l: unknown) => String(l));
  const series: ChartSpec["series"] = [];
  for (const s of j.series as unknown[]) {
    if (!s || typeof s !== "object") return null;
    const { name, values } = s as { name?: unknown; values?: unknown };
    if (!Array.isArray(values) || values.length !== labels.length) return null;
    if (!values.every((v: unknown) => typeof v === "number" && Number.isFinite(v))) return null;
    series.push({ name: String(name ?? ""), values: values as number[] });
  }
  if ((j.type === "pie" || j.type === "donut") && series[0]!.values.some((v) => v < 0)) return null;
  return { type: j.type as ChartSpec["type"], title: String(j.title ?? "Chart"), labels, series, unit: j.unit == null ? undefined : String(j.unit) };
}

// ---------- flow charts (mermaid subset) ----------
export interface GNode { id: string; label: string; shape: "box" | "round" | "diamond" | "circle" | "start" | "end"; cls?: string; style?: NodeStyle }
export interface NodeStyle { fill?: string; stroke?: string; color?: string }
export interface Graph { dir: "TB" | "LR" | "BT" | "RL"; nodes: GNode[]; edges: { from: string; to: string; label: string; dashed: boolean }[]; title: string; classDefs?: Record<string, NodeStyle>; partial?: boolean }

/** Mermaid style text "fill:#123,stroke:#abc,color:#fff" -> safe colors only (hex or plain names). */
export function parseStyle(s: string): NodeStyle {
  const out: NodeStyle = {};
  for (const part of s.split(/[,;]/)) {
    const m = part.trim().match(/^(fill|stroke|color)\s*:\s*(#[0-9a-fA-F]{3}|#[0-9a-fA-F]{6}|#[0-9a-fA-F]{8}|[a-zA-Z]{3,20})$/);
    // Graphviz reads only #rrggbb / #rrggbbaa; mermaid docs use #f96, so expand it.
    if (m) out[m[1] as keyof NodeStyle] = /^#[0-9a-fA-F]{3}$/.test(m[2]!) ? "#" + [...m[2]!.slice(1)].map((c) => c + c).join("") : m[2]!;
  }
  return out;
}

const NODE_RE = /^\s*((?:[A-Za-z0-9_\u00C0-\uFFFF]|-(?![-.>]))+|\[\*\])\s*(\(\(([^)]*)\)\)|\(\[([^\]]*)\]\)|\[\[([^\]]*)\]\]|\[([^\]]*)\]|\(([^)]*)\)|\{([^}]*)\})?/u;
const EDGE_RE = /^\s*(?:--\s*([^->|]+?)\s*-->|(-\.->|==>|-->|---|->)(?:\s*\|([^|]*)\|)?)/;

/**
 * Parse a mermaid flowchart / stateDiagram subset. Null when no edge or node parses, or when the source is another
 * diagram type. `partial` = some text was not understood (the picture would miss a part).
 */
export function parseFlow(src: string): Graph | null {
  const type = mermaidType(src);
  if (type && !/^(graph|flowchart|statediagram)/.test(type.key)) return null;
  const { front, body } = splitFrontMatter(src);
  const lines = body.split("\n").map((l) => l.replace(/%%.*$/, "").trim()).filter(Boolean);
  if (!lines.length) return null;
  let dir: Graph["dir"] = "TB";
  let title = front.match(/^title\s*:\s*(.+)$/m)?.[1]?.trim() ?? "";
  let partial = false;
  let state = false;
  const head = lines[0]!.match(/^(graph|flowchart(?:-elk)?|stateDiagram(?:-v2)?)\b\s*(?:(TD|TB|LR|RL|BT)\b)?/i);
  if (head) {
    // "graph TD; A --> B" on one line: this parser drops the statements after the header, Mermaid draws them.
    if (lines.shift()!.slice(head[0].length).replace(/^\s*;/, "").trim()) partial = true;
    state = head[1]!.toLowerCase().startsWith("state");
    const d = (head[2] ?? "").toUpperCase();
    dir = d === "LR" || d === "RL" || d === "BT" ? (d as Graph["dir"]) : "TB";
  }
  const nodes = new Map<string, GNode>();
  const edges: Graph["edges"] = [];
  const classDefs: Record<string, NodeStyle> = {};
  const classOf = new Map<string, string>();
  const styleOf = new Map<string, NodeStyle>();
  let starts = 0;
  for (const raw of lines) {
    // Statements only: a node can be named Title, End, Click or Note.
    const tm = raw.match(/^title(?:\s*:\s*|\s+(?![-=.<&]))(.+)$/i);
    if (tm) { title = tm[1]!.trim(); continue; }
    const cd = raw.match(/^classDef\s+([\w-]+)\s+(.+)$/i);
    if (cd) { classDefs[cd[1]!] = parseStyle(cd[2]!); continue; }
    const cl = raw.match(/^class\s+([\w-]+(?:\s*,\s*[\w-]+)*)\s+([\w-]+)\s*;?$/i);
    if (cl) { for (const id of cl[1]!.split(",")) classOf.set(id.trim(), cl[2]!); continue; }
    const st = raw.match(/^style\s+([\w-]+)\s+(.+)$/i);
    if (st) { styleOf.set(st[1]!, parseStyle(st[2]!)); continue; }
    // Groups, notes and a direction change are not in the Graphviz picture: Mermaid draws those.
    if (/^(?:subgraph(?:$|\s+[^-=.<&\s])|direction\s+(?:TB|TD|LR|RL|BT)\b|note\s+(?:left|right|over|for|")\b)/.test(raw)) { partial = true; continue; }
    if (/^(?:end\s*;?$|click\s+[\w-]+\s|linkStyle\s+(?:\d|default))/.test(raw)) continue;
    let rest = raw;
    let stateLabel = "";
    if (state) { const c = rest.match(/^(.*?)\s*:\s*(.+)$/); if (c && /--?>/.test(c[1]!)) { rest = c[1]!; stateLabel = c[2]!; } }
    let prev: string | null = null;
    let pending: { label: string; dashed: boolean } | null = null;
    let side = 0;
    while (rest.trim()) {
      const n = rest.match(NODE_RE);
      if (!n || !n[1]) break;
      let id = n[1];
      const text = n[3] ?? n[4] ?? n[5] ?? n[6] ?? n[7] ?? n[8];
      let shape: GNode["shape"] = n[3] != null ? "circle" : n[4] != null || n[7] != null ? "round" : n[8] != null ? "diamond" : "box";
      if (id === "[*]") { id = side === 0 ? `__start${starts++}` : "__end"; shape = side === 0 ? "start" : "end"; }
      else if (state) shape = "round";
      const old = nodes.get(id);
      if (!old) nodes.set(id, { id, label: (text ?? id).replace(/^"|"$/g, ""), shape });
      else if (text != null) { old.label = text.replace(/^"|"$/g, ""); old.shape = shape; }
      if (prev && pending) edges.push({ from: prev, to: id, ...pending });
      prev = id;
      side++;
      rest = rest.slice(n[0].length);
      const cm = rest.match(/^:::([\w-]+)/);
      if (cm) { classOf.set(id, cm[1]!); rest = rest.slice(cm[0].length); }
      const e = rest.match(EDGE_RE);
      if (!e) break;
      pending = { label: (e[1] ?? e[3] ?? "").trim(), dashed: e[2] === "-.->" };
      rest = rest.slice(e[0].length);
    }
    if (rest.replace(/;\s*$/, "").trim()) partial = true;
    if (stateLabel && edges.length) edges[edges.length - 1]!.label = stateLabel;
  }
  if (!edges.length) return null;
  for (const [id, c] of classOf) { const n = nodes.get(id); if (n) n.cls = c; }
  for (const [id, s] of styleOf) { const n = nodes.get(id); if (n) n.style = s; }
  return { dir, nodes: [...nodes.values()], edges, title: title || "Flow chart", classDefs, ...(partial ? { partial } : {}) };
}

// Owner 2026-11-03 (card mermaid-style): colour by role when the model set no colour.
export const ROLE_STYLE: Record<string, Required<NodeStyle>> = {
  start: { fill: "#1f3a5f", stroke: "#4c9aff", color: "#f2f3f5" },
  decision: { fill: "#4a3b12", stroke: "#f0b232", color: "#f2f3f5" },
  action: { fill: "#2b2d31", stroke: "#5865f2", color: "#f2f3f5" },
  error: { fill: "#4d1f22", stroke: "#ed4245", color: "#f2f3f5" },
  done: { fill: "#1d3d2a", stroke: "#3ba55d", color: "#f2f3f5" },
};

const ERR_RE = /\b(error|errors|fail|failed|failure|blocked|block|reject|rejected|denied|abort|stop|timeout|crash|alert)\b/i;
const DONE_RE = /\b(done|success|succeeded|ok|complete|completed|pass|passed|merged|deployed|end|finish|finished)\b/i;

/** Role of a node: error/done by label words, decision by shape, start/done by graph position, else action. */
export function nodeRole(g: Graph, n: GNode): keyof typeof ROLE_STYLE {
  if (n.shape === "start") return "start";
  if (n.shape === "end") return "done";
  if (ERR_RE.test(n.label)) return "error";
  if (n.shape === "diamond") return "decision";
  if (DONE_RE.test(n.label)) return "done";
  if (!g.edges.some((e) => e.to === n.id)) return "start";
  if (!g.edges.some((e) => e.from === n.id)) return "done";
  return "action";
}

const dq = (s: string) => `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, " ").replace(/<br\s*\/?>/gi, "\\n")}"`;

/** DOT source in the dark style: orthogonal (straight, right-angled) edges, role colours. Only quoted IDs/labels: no file paths or images can enter. */
export function flowDot(g: Graph): string {
  const shape = (s: GNode["shape"]) => ({ box: "shape=box,style=\"rounded,filled\"", round: "shape=box,style=\"rounded,filled\"", diamond: "shape=diamond,style=filled", circle: "shape=circle,style=filled", start: "shape=circle,style=filled,label=\"\",width=0.25", end: "shape=doublecircle,style=filled,label=\"\",width=0.2" }[s]);
  const out = [
    "digraph G {",
    `  graph [bgcolor="#1e1f22",rankdir=${g.dir},splines=ortho,pad=0.3,nodesep=0.6,ranksep=0.6,fontname="sans-serif",fontcolor="#dbdee1",labelloc=t,fontsize=18,label=${dq(g.title)}];`,
    '  node [fontname="sans-serif",fontsize=13,color="#5865f2",fillcolor="#2b2d31",fontcolor="#f2f3f5",penwidth=1.5,margin="0.2,0.1"];',
    '  edge [fontname="sans-serif",fontsize=11,color="#949ba4",fontcolor="#b5bac1",arrowsize=0.8,penwidth=1.3];',
  ];
  for (const n of g.nodes) {
    const own = { ...(n.cls ? g.classDefs?.[n.cls] : undefined), ...n.style };
    const st = { ...ROLE_STYLE[nodeRole(g, n)], ...own } as Required<NodeStyle>;
    const col = `,fillcolor=${dq(st.fill)},color=${dq(st.stroke)},fontcolor=${dq(st.color)}`;
    out.push(`  ${dq(n.id)} [${shape(n.shape)}${col}${n.shape === "start" || n.shape === "end" ? "" : `,label=${dq(n.label)}`}];`);
  }
  // ortho splines cannot place `label`; `xlabel` sits next to the edge instead.
  for (const e of g.edges) out.push(`  ${dq(e.from)} -> ${dq(e.to)} [${e.label ? `xlabel=${dq(" " + e.label + " ")}` : ""}${e.dashed ? `${e.label ? "," : ""}style=dashed` : ""}];`);
  out.push("}");
  return out.join("\n");
}

// ---------- block finder ----------
interface Fence { start: number; end: number; tag: string; body: string }

const DIAGRAM_TAGS = new Set(["mermaid", "mmd", "flow"]);

/** Indent, block quote and list marker that can stand before a fence. */
const LEAD_RE = /^[ \t]*(?:>[ \t]?)*(?:(?:[-*+]|\d+[.)])[ \t]+)?$/;

/**
 * The fence a line opens (null when none): `lead` = text before the fence, `mark` = the fence, `tag` = first word after
 * it. Discord opens a block after other text on the line too; then at most one word may follow (more is prose about
 * fences). Inline code (```ls```) before it is skipped. `~~~` counts only at the line start.
 */
function opener(line: string): { lead: string; mark: string; tag: string } | null {
  const runs = [...line.matchAll(/`{3,}|~{3,}/g)];
  let k = 0;
  while (k + 1 < runs.length && runs[k]![0] === runs[k + 1]![0]) k += 2;
  const m = runs[k];
  if (!m) return null;
  const mark = m[0];
  const lead = line.slice(0, m.index);
  const rest = line.slice(m.index + mark.length).trim();
  const atStart = LEAD_RE.test(lead);
  if (mark[0] === "`" ? rest.includes("`") : !atStart) return null;
  if (!atStart && /\s/.test(rest)) return null;
  return { lead, mark, tag: rest.split(/\s/)[0]!.toLowerCase() };
}

/** Length of the fence that ends this line (0 = none): `mark` alone, or glued to the last code line. */
function closerAt(line: string, mark: string): number {
  const t = line.trimEnd();
  let n = 0;
  while (n < t.length && t[t.length - 1 - n] === mark[0]) n++;
  return n >= mark.length && (mark[0] === "`" || n === t.trimStart().length) ? n : 0;
}

/**
 * Fenced code blocks outside other fences. A diagram that never closes (the text ends, or another block opens first)
 * ends at its first empty line, so it never takes the text after it; another block that never closes ends where a
 * diagram opens. "``` more words" or "```)." closes a diagram and "```." any block; the words stay in the text. With `openToEnd` (text still streaming) it ends
 * at the end of the text. The range starts at the line start, or after the text that stands before the fence.
 */
function fences(text: string, openToEnd = false): Fence[] {
  const out: Fence[] = [];
  const lines: { at: number; s: string }[] = [];
  let at = 0;
  for (const l of text.split("\n")) {
    lines.push({ at, s: l.replace(/\r$/, "") });
    at += l.length + 1;
  }
  /** Per fence character (and quote): no fence of this length or longer closes in the rest of the text (keeps the scan linear). */
  const neverCloses: Record<string, number> = {};
  /** Line where the last scan with the same settings stopped: the lines before it need no second look. */
  const scanned = new Map<string, number>();
  for (let i = 0; i < lines.length; i++) {
    const o = opener(lines[i]!.s);
    if (!o) continue;
    const { mark, tag } = o;
    const quoted = /^[ \t]*>/.test(o.lead);
    const midLine = !LEAD_RE.test(o.lead);
    const plain = (s: string) => (quoted ? s.replace(/^[ \t]*(?:>[ \t]?)+/, "") : s);
    const diagram = DIAGRAM_TAGS.has(tag) || (!tag && i + 1 < lines.length && looksLikeMermaid(plain(lines[i + 1]!.s)));
    let j = lines.length;
    let end = 0; // length of the closing fence
    let cut = false; // another block opens before this one closes
    let after = 0; // characters after the closing fence that stay in the text
    const kind = `${mark[0]}${quoted}`;
    if (mark.length < (neverCloses[kind] ?? Infinity)) {
      const key = `${mark}${quoted}${diagram}${midLine}`;
      for (j = Math.max(i + 1, scanned.get(key) ?? 0); j < lines.length; j++) {
        const s = plain(lines[j]!.s);
        if ((end = closerAt(s, mark))) break;
        const t = s.trimStart();
        if (!t.startsWith(mark)) continue;
        const rest = t.replace(/^(?:`+|~+)/, "");
        // After a diagram anything but a tag closes it; after other code only punctuation does ("``` js" can open a block).
        if ((diagram ? /^[^a-z{]/i : /^[.,;:!?)\]*_]+(?:\s|$)/).test(rest)) {
          end = t.length - rest.length;
          after = rest.length;
          break;
        }
        const next = rest.toLowerCase().trim();
        // A fence at the end of a prose line is often no block at all: a chart after it is drawn too.
        if (diagram || DIAGRAM_TAGS.has(next) || (midLine && next === "chart")) { cut = true; break; }
      }
      scanned.set(key, j);
      if (!end && !cut) neverCloses[kind] = mark.length;
    }
    if (!end && diagram && (cut || !openToEnd)) {
      const stop = j;
      j = i + 1;
      while (j < stop && plain(lines[j]!.s).trim()) j++;
    }
    const body = lines.slice(i + 1, j).map((l) => plain(l.s));
    if (end && !after) {
      const glued = plain(lines[j]!.s).trimEnd().slice(0, -end);
      if (glued.trim()) body.push(glued);
    }
    const last = end ? j : j - 1;
    const start = lines[i]!.at + (midLine ? o.lead.length : 0);
    out.push({ start, end: lines[last]!.at + lines[last]!.s.length - after, tag, body: body.join("\n") });
    i = last;
  }
  return out;
}

const isDiagram = (f: Fence): boolean => DIAGRAM_TAGS.has(f.tag) || (!f.tag && looksLikeMermaid(f.body));

/** Diagram source as a fenced block (the fence is longer than any in the source). */
export function mermaidBlock(source: string): string {
  const mark = "`".repeat(Math.max(3, ...(source.match(/`+/g) ?? []).map((r) => r.length + 1)));
  return `${mark}mermaid\n${source}\n${mark}`;
}

/**
 * Find chart JSON blocks that parse and every Mermaid block (also one that does not parse: renderCharts then adds the
 * notice line). A block inside another open fence (an example the bot shows as code) stays text.
 */
export function findCharts(text: string): ChartBlock[] {
  const out: ChartBlock[] = [];
  for (const f of fences(text)) {
    const at = { start: f.start, end: f.end, source: f.body };
    if (f.tag === "chart") {
      const spec = parseChartSpec(f.body);
      if (spec) out.push({ kind: "chart", ...at, title: spec.title, spec });
    } else if (isDiagram(f) && f.body.trim()) {
      const graph = parseFlow(f.body) ?? undefined;
      const typed = !!mermaidType(f.body);
      out.push({ kind: "flow", ...at, title: graph && graph.title !== "Flow chart" ? graph.title : typed ? mermaidTitle(f.body) : "Flow chart", graph, typed });
    }
  }
  return out;
}

/** Blocks that can become a picture (the EGM picture gate counts these; text that is no diagram does not count). */
export const drawable = (b: ChartBlock): boolean => !!(b.spec || b.graph || (b.typed && canDraw(b.source)));

/** Text shown while an answer still streams: diagram source is replaced by one short line. */
export function hideDiagrams(text: string): string {
  let out = "";
  let at = 0; // one pass: a new copy of the text for each block was quadratic
  for (const f of fences(text, true).filter(isDiagram)) {
    out += `${text.slice(at, f.start)}📈 _drawing the diagram…_`;
    at = f.end;
  }
  return out + text.slice(at);
}

/**
 * Menu text cannot carry pictures: Mermaid inside a question moves to the answer text before the menu. The result is
 * the same for the same question, so the repeat checks still match.
 */
export function hoistDiagrams<Q extends { question: string }>(questions: Q[]): { questions: Q[]; text: string } {
  const moved: string[] = [];
  const out = questions.map((q) => {
    const found = findCharts(q.question).filter((b) => b.kind === "flow");
    if (!found.length) return q;
    let question = q.question;
    for (const b of [...found].reverse()) question = `${question.slice(0, b.start).trimEnd()}\n${question.slice(b.end).trimStart()}`;
    moved.push(...found.map((b) => mermaidBlock(b.source)));
    return { ...q, question: question.trim() || "📈 See the diagram above." };
  });
  return { questions: out, text: moved.join("\n\n") };
}

// ---------- SVG charts ----------
const PALETTE = ["#5865f2", "#57f287", "#fee75c", "#eb459e", "#ed4245", "#3ba55d", "#faa61a", "#00b0f4"];
const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const fmt = (v: number) => (Math.abs(v) >= 1e6 ? `${+(v / 1e6).toFixed(2)}M` : Math.abs(v) >= 1e4 ? `${+(v / 1e3).toFixed(1)}k` : `${+v.toFixed(2)}`);

export const CHART_W = 760;
export const CHART_H = 460;

/** Self-written SVG for a chart spec (dark style). */
export function chartSvg(c: ChartSpec): string {
  const W = CHART_W, H = CHART_H;
  const parts: string[] = [];
  const unit = c.unit ? ` ${esc(c.unit)}` : "";
  parts.push(`<rect width="${W}" height="${H}" fill="#1e1f22"/>`);
  parts.push(`<text x="${W / 2}" y="30" text-anchor="middle" font-size="20" font-weight="600" fill="#f2f3f5">${esc(c.title)}</text>`);
  const legend = (names: string[], y: number) => {
    let x = 20;
    for (const [i, n] of names.entries()) {
      parts.push(`<rect x="${x}" y="${y - 10}" width="12" height="12" rx="2" fill="${PALETTE[i % PALETTE.length]}"/><text x="${x + 18}" y="${y}" font-size="13" fill="#dbdee1">${esc(n)}</text>`);
      x += 30 + n.length * 7.5;
    }
  };
  if (c.type === "pie" || c.type === "donut") {
    const vals = c.series[0]!.values;
    const total = vals.reduce((a, b) => a + b, 0) || 1;
    const cx = 230, cy = 250, r = 170, ir = c.type === "donut" ? 95 : 0;
    let a0 = -Math.PI / 2;
    for (const [i, v] of vals.entries()) {
      const a1 = a0 + (v / total) * Math.PI * 2;
      const large = a1 - a0 > Math.PI ? 1 : 0;
      const p = (rad: number, a: number) => `${cx + rad * Math.cos(a)},${cy + rad * Math.sin(a)}`;
      const col = PALETTE[i % PALETTE.length];
      if (vals.filter((x) => x > 0).length === 1 && v > 0) parts.push(`<circle cx="${cx}" cy="${cy}" r="${r}" fill="${col}"/>`);
      else if (v > 0) parts.push(`<path d="M${p(r, a0)} A${r},${r} 0 ${large} 1 ${p(r, a1)} L${ir ? p(ir, a1) + ` A${ir},${ir} 0 ${large} 0 ${p(ir, a0)}` : `${cx},${cy}`} Z" fill="${col}" stroke="#1e1f22" stroke-width="2"/>`);
      a0 = a1;
    }
    if (ir) parts.push(`<circle cx="${cx}" cy="${cy}" r="${ir}" fill="#1e1f22"/><text x="${cx}" y="${cy + 7}" text-anchor="middle" font-size="20" fill="#f2f3f5">${fmt(total)}${unit}</text>`);
    for (const [i, l] of c.labels.slice(0, 16).entries()) {
      const y = 90 + i * 22;
      parts.push(`<rect x="440" y="${y - 11}" width="13" height="13" rx="2" fill="${PALETTE[i % PALETTE.length]}"/><text x="460" y="${y}" font-size="14" fill="#dbdee1">${esc(l)}: ${fmt(vals[i]!)}${unit} (${((vals[i]! / total) * 100).toFixed(1)}%)</text>`);
    }
  } else {
    const L = 70, R = W - 20, T = 70, B = H - 60;
    const all = c.series.flatMap((s) => s.values);
    let lo = Math.min(0, ...all), hi = Math.max(0, ...all);
    if (hi === lo) hi = lo + 1;
    const span = hi - lo;
    const step = 10 ** Math.floor(Math.log10(span / 5));
    const tick = [1, 2, 5, 10].map((k) => k * step).find((t) => span / t <= 6) ?? step * 10;
    lo = Math.floor(lo / tick) * tick; hi = Math.ceil(hi / tick) * tick;
    const y = (v: number) => B - ((v - lo) / (hi - lo)) * (B - T);
    for (let v = lo; v <= hi + tick / 2; v += tick) parts.push(`<line x1="${L}" x2="${R}" y1="${y(v)}" y2="${y(v)}" stroke="#3f4147"/><text x="${L - 8}" y="${y(v) + 4}" text-anchor="end" font-size="12" fill="#b5bac1">${fmt(v)}</text>`);
    if (c.unit) parts.push(`<text x="16" y="${T - 14}" font-size="12" fill="#b5bac1">${esc(c.unit)}</text>`);
    const n = c.labels.length;
    const band = (R - L) / n;
    const every = Math.ceil(n / 12);
    for (const [i, l] of c.labels.entries()) if (i % every === 0) parts.push(`<text x="${L + band * (i + 0.5)}" y="${B + 20}" text-anchor="middle" font-size="12" fill="#b5bac1">${esc(l.length > 14 ? l.slice(0, 13) + "…" : l)}</text>`);
    if (c.type === "bar") {
      const k = c.series.length;
      const bw = (band * 0.75) / k;
      for (const [si, s] of c.series.entries()) for (const [i, v] of s.values.entries()) {
        const x = L + band * i + band * 0.125 + bw * si;
        const y0 = y(Math.max(0, v)), h = Math.abs(y(v) - y(0));
        parts.push(`<rect x="${x}" y="${y0}" width="${Math.max(bw - 2, 1)}" height="${Math.max(h, 1)}" rx="2" fill="${PALETTE[si % PALETTE.length]}"/>`);
        if (n * k <= 16) parts.push(`<text x="${x + bw / 2}" y="${v >= 0 ? y0 - 5 : y0 + h + 14}" text-anchor="middle" font-size="11" fill="#dbdee1">${fmt(v)}</text>`);
      }
    } else {
      for (const [si, s] of c.series.entries()) {
        const pts = s.values.map((v, i) => `${L + band * (i + 0.5)},${y(v)}`);
        const col = PALETTE[si % PALETTE.length];
        parts.push(`<polyline points="${pts.join(" ")}" fill="none" stroke="${col}" stroke-width="3" stroke-linejoin="round"/>`);
        if (n <= 30) for (const p of pts) { const [px, py] = p.split(","); parts.push(`<circle cx="${px}" cy="${py}" r="4" fill="${col}"/>`); }
      }
    }
    parts.push(`<line x1="${L}" x2="${R}" y1="${y(0)}" y2="${y(0)}" stroke="#80848e"/>`);
    if (c.series.length > 1 || c.series[0]!.name) legend(c.series.map((s) => s.name), H - 14);
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" font-family="sans-serif">${parts.join("")}</svg>`;
}

// ---------- renderers ----------
async function run(cmd: string[], input: string, timeoutMs = 20_000): Promise<number> {
  const p = Bun.spawn(cmd, { stdin: new Blob([input]), stdout: "ignore", stderr: "ignore" });
  const t = setTimeout(() => p.kill("SIGKILL"), timeoutMs);
  try { return await p.exited; } finally { clearTimeout(t); }
}

async function dotPng(g: Graph, pngPath: string): Promise<void> {
  const code = await run([process.env.OMP_DOT ?? "dot", "-Tpng", "-Gdpi=144", `-o${pngPath}`], flowDot(g));
  if (code !== 0 || !existsSync(pngPath) || statSync(pngPath).size < 100) throw new Error(`dot failed (exit ${code})`);
}

/**
 * Graphviz when it knows the whole source (Mermaid is its fallback), else Mermaid alone: a Graphviz picture without the
 * part it does not know would look complete.
 */
async function renderFlowPng(b: ChartBlock, pngPath: string): Promise<void> {
  const { graph } = b;
  const mermaid = () => renderMermaidPng(b.typed || !graph ? b.source : `flowchart ${graph.dir}\n${b.source}`, pngPath);
  if (!graph || graph.partial) return mermaid();
  await dotPng(graph, pngPath).catch((e) => mermaid().catch(() => { throw e; }));
}

export async function renderChartPng(b: ChartBlock, pngPath: string): Promise<void> {
  if (b.kind === "flow") return renderFlowPng(b, pngPath);
  const tmp = mkdtempSync(join(tmpdir(), "omp-chart-"));
  try {
    const src = join(tmp, "c.html");
    writeFileSync(src, `<!doctype html><html><body style="margin:0;background:#1e1f22">${chartSvg(b.spec!)}</body></html>`);
    const s = await chrome([`--user-data-dir=${join(tmp, "chrome")}`, "--force-device-scale-factor=2", `--window-size=${CHART_W},${CHART_H}`, `--screenshot=${pngPath}`, `file://${src}`], tmp);
    if (s.code !== 0 || !existsSync(pngPath) || statSync(pngPath).size < 100) throw new Error(`chrome screenshot failed (exit ${s.code})`);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

export function pageHtml(b: ChartBlock, created: Date): string {
  const baseCss = "body{background:#1e1f22;color:#dbdee1;font-family:-apple-system,system-ui,sans-serif;max-width:860px;margin:0 auto;padding:16px;box-sizing:border-box}pre{background:#2b2d31;padding:12px;border-radius:8px;overflow:auto}";
  if (b.kind === "chart") {
    const jsonView = renderFoldableJsonHtml(b.source, { label: "chart JSON" });
    return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${esc(b.title)}</title>
<style>
${baseCss}
${STATIC_CHART_CSS}
${JSON_VIEW_CSS}
</style></head>
<body><h2>${esc(b.title)}</h2>
<figure class="chart-static"><img src="chart.png" width="${CHART_W}" height="${CHART_H}" alt="${esc(b.title)}"></figure>
<h3>Source (chart JSON)</h3>${jsonView.html}<p><small>Created ${created.toISOString()}</small></p>
${jsonView.valid ? `<script>${JSON_VIEW_SCRIPT}</script>` : ""}</body></html>`;
  }
  const pz = renderPanZoomHtml(`<img id="pz-img" src="chart.png" alt="${esc(b.title)}" draggable="false">`, { index: 0 });
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${esc(b.title)}</title>
<style>
${baseCss}
${PAN_ZOOM_CSS}
</style></head>
<body><h2>${esc(b.title)}</h2>
${pz}
<h3>Source (${b.graph ? "flow chart" : "Mermaid"})</h3><pre>${esc(b.source)}</pre><p><small>Created ${created.toISOString()}</small></p>
<script>${PAN_ZOOM_SCRIPT}</script></body></html>`;
}

export interface RenderedCharts { text: string; files: { path: string; name: string }[]; tmpDirs: string[] }
export interface ChartOptions {
  dir?: string;
  baseUrl?: string;
  now?: Date;
  log?: (s: string) => void;
  render?: (b: ChartBlock, pngPath: string) => Promise<void>;
  deadlineMs?: number;
  /** ```chart blocks are drawn only while fewer than this many images exist. */
  max?: number;
  /** false: no public source page and no link (the channel's text stays private). */
  page?: boolean;
}

const filter = (s: string) => redactKnownSecrets(redact(s).text).text;
/** Mermaid (`#49;`) and Graphviz (`&#49;`) draw number codes as characters. */
const decodeCodes = (s: string) =>
  s.replace(/&?#(\d{1,40}|x[0-9a-f]{1,40});/gi, (m, c: string) => {
    const n = Number(/^x/i.test(c) ? `0${c}` : c);
    return n >= 32 && n < 0x110000 ? String.fromCodePoint(n) : m;
  });
/** Privacy filter for drawn text. Text that hides a private value in number codes is decoded, then filtered. */
const clean = (s: string) => {
  const d = decodeCodes(s);
  const f = filter(d);
  return f === d ? filter(s) : f;
};
/** clean() for Mermaid source: `[REDACTED-X]` would be read as a node shape. */
const cleanSource = (s: string) => clean(s).replace(/\[(REDACTED[\w-]*)\]/g, "$1");

/** The one line beside a diagram that stayed text. */
export function diagramNotice(why: string): string {
  const line = clean(why).split("\n")[0]!.replace(/[`*_|<>[\]]/g, "").replace(/\s+/g, " ").replace(/[:.\s]+$/, "").trim();
  return `${DIAGRAM_FAIL_PREFIX} (${line.slice(0, 120) || "unknown error"}); source:`;
}

/** Render chart and diagram blocks in `text`. A chart that fails keeps its text; a diagram also gets diagramNotice. */
export async function renderCharts(text: string, opts: ChartOptions = {}): Promise<RenderedCharts> {
  if (process.env.OMP_CHARTS_RENDER === "0") return { text, files: [], tmpDirs: [] };
  const max = opts.max ?? MAX_CHARTS;
  const blocks = findCharts(text).filter((b, i) => b.kind === "flow" || i < max);
  if (!blocks.length) return { text, files: [], tmpDirs: [] };
  const dir = opts.dir ?? TABLES_DIR;
  const base = (opts.baseUrl ?? TABLES_BASE_URL).replace(/\/+$/, "");
  const now = opts.now ?? new Date();
  const log = opts.log ?? (() => {});
  const render = opts.render ?? renderChartPng;
  const page = opts.page !== false && !ACCOUNT_RE.test(decodeCodes(text));
  const end = Date.now() + (opts.deadlineMs ?? CHARTS_DEADLINE_MS);
  const files: RenderedCharts["files"] = [];
  const tmpDirs: string[] = [];
  const repl: (string | null)[] = [];
  for (const [k, raw] of blocks.entries()) {
    const b: ChartBlock = { ...raw, source: raw.kind === "flow" ? cleanSource(raw.source) : clean(raw.source), title: clean(raw.title) };
    if (b.spec) b.spec = { ...b.spec, title: clean(b.spec.title), labels: b.spec.labels.map(clean), series: b.spec.series.map((s) => ({ ...s, name: clean(s.name) })) };
    if (b.graph) b.graph = { ...b.graph, title: clean(b.graph.title), nodes: b.graph.nodes.map((n) => ({ ...n, label: clean(n.label) })), edges: b.graph.edges.map((e) => ({ ...e, label: clean(e.label) })) };
    const id = `${now.toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15)}-${Math.random().toString(36).slice(2, 8)}`;
    let folder = "";
    try {
      folder = page ? join(dir, id) : mkdtempSync(join(tmpdir(), "omp-chart-"));
      if (files.length >= MAX_DIAGRAMS) throw new Error(`only ${MAX_DIAGRAMS} pictures per answer`);
      if (page) mkdirSync(folder, { recursive: true });
      else tmpDirs.push(folder);
      const png = join(folder, "chart.png");
      const left = end - Date.now();
      if (left <= 0) throw new Error("render deadline passed");
      const late = Promise.withResolvers<never>();
      const timer = setTimeout(() => late.reject(new Error("render deadline passed")), left);
      try { await Promise.race([render(b, png), late.promise]); } finally { clearTimeout(timer); }
      const t = b.title.replace(/[\n\[\]]/g, " ").slice(0, 120);
      if (page) {
        writeFileSync(join(folder, "index.html"), pageHtml(b, now));
        repl.push(`${CHART_LINE_PREFIX}: ${t} ([source ↗](<${base}/${id}/>))`);
      } else repl.push(`${CHART_LINE_PREFIX}: ${t}`);
      files.push({ path: png, name: blocks.length > 1 ? `chart-${k + 1}.png` : "chart.png" });
    } catch (e) {
      log(`chart render failed (block ${k + 1}, kept as text): ${clean((e as Error).message)}`);
      try { if (folder) rmSync(folder, { recursive: true, force: true }); } catch {}
      repl.push(b.kind === "flow" ? `${diagramNotice((e as Error).message)}\n${text.slice(b.start, b.end)}` : null);
    }
  }
  let out = text;
  for (let i = blocks.length - 1; i >= 0; i--) if (repl[i] != null) out = out.slice(0, blocks[i]!.start) + (blocks[i]!.start && out[blocks[i]!.start - 1] !== "\n" ? "\n" : "") + repl[i] + out.slice(blocks[i]!.end);
  return { text: out, files, tmpDirs };
}

export function chartLineCount(content: string): number {
  return content.split("\n").filter((l) => l.startsWith(`${CHART_LINE_PREFIX}:`)).length;
}

/** Table and chart PNGs in the order of their 📊/📈 lines, so each rides on the message holding its line. */
export function orderImages<T>(text: string, tables: T[], charts: T[]): T[] {
  const t = [...tables], c = [...charts], out: T[] = [];
  for (const l of text.split("\n")) {
    if (l.startsWith(`${TABLE_LINE_PREFIX}:`) && t.length) out.push(t.shift()!);
    else if (l.startsWith(`${CHART_LINE_PREFIX}:`) && c.length) out.push(c.shift()!);
  }
  return [...out, ...t, ...c];
}

