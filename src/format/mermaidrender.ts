// Card discord-mermaid-always-image (owner 2026-12-30): Mermaid that the Graphviz subset cannot draw (sequenceDiagram,
// gantt, class, ER, pie, ...) is drawn by the pinned npm package @mermaid-js/tiny in local headless Chrome. No network:
// the page has a CSP without any remote source and Chrome resolves no host name. Two passes: Mermaid makes the SVG,
// then a page without scripts holds that SVG and is photographed at its own size.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { chrome, shoot } from "./tablerender.ts";

/** First word of each diagram type (lower case) -> title used when the source has none. */
const TYPES: Record<string, string> = {
  graph: "Flow chart", flowchart: "Flow chart", "flowchart-elk": "Flow chart",
  statediagram: "State diagram", "statediagram-v2": "State diagram",
  sequencediagram: "Sequence diagram", classdiagram: "Class diagram", "classdiagram-v2": "Class diagram",
  erdiagram: "Entity diagram", gantt: "Gantt chart", pie: "Pie chart", journey: "Journey", timeline: "Timeline",
  gitgraph: "Git graph", quadrantchart: "Quadrant chart", requirementdiagram: "Requirement diagram", mindmap: "Mind map",
  c4context: "C4 diagram", c4container: "C4 diagram", c4component: "C4 diagram", c4dynamic: "C4 diagram", c4deployment: "C4 diagram",
  sankey: "Sankey diagram", "sankey-beta": "Sankey diagram", xychart: "XY chart", "xychart-beta": "XY chart",
  block: "Block diagram", "block-beta": "Block diagram", packet: "Packet diagram", "packet-beta": "Packet diagram",
  kanban: "Kanban board", architecture: "Architecture diagram", "architecture-beta": "Architecture diagram",
  radar: "Radar chart", "radar-beta": "Radar chart", treemap: "Tree map", "treemap-beta": "Tree map",
};

/** Source split into its YAML front matter (between `---` lines at the top) and the diagram text. */
export function splitFrontMatter(src: string): { front: string; body: string } {
  const m = src.match(/^\s*---[ \t]*\r?\n([\s\S]*?)\r?\n[ \t]*---[ \t]*(?:\r?\n|$)/);
  return m ? { front: m[1]!, body: src.slice(m[0].length) } : { front: "", body: src };
}

/** The diagram type in the first line that is no comment, directive or front matter; null when it names no known type. */
export function mermaidType(src: string): { key: string; label: string } | null {
  const { body } = splitFrontMatter(src);
  let first = "";
  let directive = false; // inside a %%{ ... }%% that goes over several lines
  for (const raw of body.split("\n")) {
    let l = raw.trim();
    if (directive || l.startsWith("%%{")) {
      const close = l.lastIndexOf("}%%");
      directive = close < 0;
      l = directive ? "" : l.slice(close + 3).trim(); // the type can follow on the same line
    }
    if (l && !l.startsWith("%%")) {
      first = l;
      break;
    }
  }
  const key = first.match(/^[A-Za-z][\w-]*/)?.[0].toLowerCase() ?? "";
  return Object.hasOwn(TYPES, key) ? { key, label: TYPES[key]! } : null;
}

/** False for the known types that the tiny package leaves out: they always end in the notice line. */
export const canDraw = (src: string): boolean => !/^(mindmap|architecture)/.test(mermaidType(src)?.key ?? "");

/** True when an untagged code block is surely Mermaid: its first line holds only the type (and a direction). */
export function looksLikeMermaid(src: string): boolean {
  const first = splitFrontMatter(src).body.trimStart().split("\n")[0]!.trim();
  return /^(?:(?:graph|flowchart)\s+(?:TB|TD|LR|RL|BT)\s*;?|sequenceDiagram|stateDiagram(?:-v2)?|classDiagram(?:-v2)?|erDiagram|gitGraph:?|quadrantChart|requirementDiagram|xychart-beta|C4(?:Context|Container|Component|Dynamic|Deployment))$/.test(first);
}

/** Title from the front matter or a `title` line, else the type name. */
export function mermaidTitle(src: string): string {
  const { front, body } = splitFrontMatter(src);
  let t = front.match(/^title[ \t]*:(.+)$/m)?.[1];
  for (const l of t ? [] : body.split("\n")) if ((t = l.trim().match(/^(?:pie(?: showData)? )?title:? (.+)$/)?.[1])) break;
  return t?.trim().replace(/^(["'])(.*)\1$/, "$2") || mermaidType(src)?.label || "Diagram";
}

/** The browser file of the pinned package. */
export const mermaidLib = (): string => Bun.resolveSync("@mermaid-js/tiny/dist/mermaid.tiny.js", import.meta.dir);

const THEME = {
  darkMode: true, background: "#1e1f22", fontFamily: "sans-serif", fontSize: "15px",
  primaryColor: "#2b2d31", primaryTextColor: "#f2f3f5", primaryBorderColor: "#5865f2", lineColor: "#949ba4", textColor: "#dbdee1",
  secondaryColor: "#1f3a5f", tertiaryColor: "#2b2d31", noteBkgColor: "#4a3b12", noteTextColor: "#f2f3f5", noteBorderColor: "#f0b232",
  gridColor: "#3f4147", useGradient: false, dropShadow: "none", pieStrokeColor: "#1e1f22", pieOuterStrokeColor: "#1e1f22",
  ...Object.fromEntries(["#3b46a8", "#1f7a4d", "#8a6d1a", "#8f2f63", "#92302f", "#2f6f8f", "#a35d10", "#5b4a9c"].map((c, i) => [`pie${i + 1}`, c])),
  xyChart: { plotColorPalette: "#5865f2,#57f287,#fee75c,#eb459e,#ed4245" },
};
const MAX_W = 2400;
const MAX_H = 6000;
const PAD = 16;

const csp = (scripts: string) => `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src ${scripts}; style-src 'unsafe-inline'; img-src data:; font-src data:">`;

/** Page of pass 1. It leaves {ok, w, h} or {error} in the title and the SVG in #out. */
export function mermaidPage(src: string, libUrl: string): string {
  const js = (v: unknown) => JSON.stringify(v).replace(/</g, "\\u003c");
  return `<!doctype html><html><head><meta charset="utf-8">${csp("file: 'unsafe-inline'")}<title></title><script src="${libUrl}"></script></head>
<body style="margin:0;background:#1e1f22"><div id="out"></div><script>
(async () => {
  try {
    mermaid.initialize({ startOnLoad: false, securityLevel: "strict", suppressErrorRendering: true, theme: "base", themeVariables: ${js(THEME)}, gantt: { useWidth: 1100 } });
    const { svg } = await mermaid.render("d", ${js(src)});
    const out = document.getElementById("out");
    out.innerHTML = svg;
    const el = out.querySelector("svg");
    const vb = el.viewBox.baseVal, box = el.getBoundingClientRect();
    const w = (vb && vb.width) || box.width, h = (vb && vb.height) || box.height;
    if (!(w > 0 && h > 0)) throw new Error("the drawing is empty");
    const f = Math.min(1, ${MAX_W - 2 * PAD} / w, ${MAX_H - 2 * PAD} / h);
    if (!el.getAttribute("viewBox")) el.setAttribute("viewBox", "0 0 " + w + " " + h);
    el.setAttribute("width", w * f); el.setAttribute("height", h * f);
    el.style.maxWidth = "none"; el.style.width = w * f + "px"; el.style.height = h * f + "px";
    document.title = JSON.stringify({ ok: true, w: Math.ceil(w * f), h: Math.ceil(h * f) });
  } catch (e) {
    document.title = JSON.stringify({ error: String((e && e.message) || e).slice(0, 400) });
  }
})();
</script></body></html>`;
}

const unescape = (s: string) => s.replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");

/** Draw Mermaid source to a PNG. Throws with Mermaid's own message when the source does not parse. */
export async function renderMermaidPng(src: string, pngPath: string): Promise<void> {
  const tmp = mkdtempSync(join(tmpdir(), "omp-mermaid-"));
  try {
    const prof = `--user-data-dir=${join(tmp, "chrome")}`;
    const offline = "--host-resolver-rules=MAP * ~NOTFOUND";
    const draw = join(tmp, "draw.html");
    writeFileSync(draw, mermaidPage(src, pathToFileURL(mermaidLib()).href));
    const r = await chrome([prof, offline, "--window-size=1200,900", "--virtual-time-budget=10000", "--dump-dom", `file://${draw}`], tmp);
    const title = r.out.match(/<title>([^<]*)<\/title>/)?.[1];
    if (r.code !== 0 || !title) throw new Error(`chrome could not draw it (exit ${r.code})`);
    const res = JSON.parse(unescape(title)) as { ok?: boolean; w?: number; h?: number; error?: string };
    if (!res.ok) throw new Error(res.error || "unknown Mermaid error");
    const svg = r.out.match(/<div id="out">([\s\S]*)<\/div><script>/)?.[1];
    if (!svg) throw new Error("no drawing in the page");
    const page = join(tmp, "page.html");
    writeFileSync(page, `<!doctype html><html><head><meta charset="utf-8">${csp("'none'")}</head><body style="margin:0;padding:${PAD}px;background:#1e1f22;display:flex;justify-content:center;box-sizing:border-box">${svg}</body></html>`);
    await shoot(tmp, page, prof, { w: res.w! + 2 * PAD, h: res.h! + 2 * PAD }, pngPath, 2);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}
