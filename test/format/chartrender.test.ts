import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chartSvg, findCharts, flowDot, orderImages, pageHtml, parseStyle, parseChartSpec, parseFlow, renderChartPng, renderCharts } from "../../src/format/chartrender.ts";

const BAR = '```chart\n{"type":"bar","title":"Sales","labels":["Q1","Q2"],"series":[{"name":"2026","values":[3,5]}],"unit":"k"}\n```';
const FLOW = "```mermaid\ngraph TD\n  A[Start] --> B{Check}\n  B -->|yes| C(Done)\n  B -- no --> A\n```";

describe("parser", () => {
  test("chart spec ok and bad", () => {
    expect(parseChartSpec('{"type":"pie","title":"x","labels":["a"],"series":[{"values":[1]}]}')?.type).toBe("pie");
    expect(parseChartSpec("{not json")).toBeNull();
    expect(parseChartSpec('{"type":"bar","labels":["a","b"],"series":[{"values":[1]}]}')).toBeNull();
    expect(parseChartSpec('{"type":"radar","labels":["a"],"series":[{"values":[1]}]}')).toBeNull();
  });
  test("mermaid flowchart", () => {
    const g = parseFlow("graph LR\nA[Start] --> B{Check}\nB -->|yes| C(Done)\nB -- no --> A\nC -.-> D")!;
    expect(g.dir).toBe("LR");
    expect(g.nodes.find((n) => n.id === "B")).toMatchObject({ label: "Check", shape: "diamond" });
    expect(g.edges).toContainEqual({ from: "B", to: "C", label: "yes", dashed: false });
    expect(g.edges).toContainEqual({ from: "B", to: "A", label: "no", dashed: false });
    expect(g.edges).toContainEqual({ from: "C", to: "D", label: "", dashed: true });
  });
  test("state diagram and chains", () => {
    const g = parseFlow("stateDiagram-v2\n[*] --> Idle\nIdle --> Run : start\nRun --> [*]")!;
    expect(g.edges.length).toBe(3);
    expect(g.edges[1]!.label).toBe("start");
    expect(parseFlow("A --> B --> C")!.edges.length).toBe(2);
    expect(parseFlow("just text")).toBeNull();
  });
  test("dot output quotes everything", () => {
    const dot = flowDot(parseFlow('graph TD\nA["x\\" image=/etc/passwd"] --> B')!);
    expect(dot).not.toMatch(/[^\\]" image=/);
  });
  test("ortho edges and role colours (card mermaid-style)", () => {
    const dot = flowDot(parseFlow("graph TD\nA[Start] --> B{Check}\nB -->|no| C[Error]\nB -->|yes| D[Build]\nD --> E[Done]")!);
    expect(dot).toContain("splines=ortho");
    expect(dot).toContain('xlabel=" no "');
    expect(dot).toMatch(/"B" \[shape=diamond[^\n]*fillcolor="#4a3b12"/);
    expect(dot).toMatch(/"C" \[[^\n]*fillcolor="#4d1f22"/);
    expect(dot).toMatch(/"E" \[[^\n]*fillcolor="#1d3d2a"/);
    expect(dot).toMatch(/"A" \[[^\n]*fillcolor="#1f3a5f"/);
  });
  test("model classDef / ::: / style win over role colours; unsafe values dropped", () => {
    const g = parseFlow("graph LR\nA:::hot --> B --> C\nclassDef hot fill:#ff0000,stroke:#00ff00\nclassDef x fill:url(evil)\nclass B x\nstyle C fill:#123456")!;
    const dot = flowDot(g);
    expect(dot).toMatch(/"A" \[[^\n]*fillcolor="#ff0000",color="#00ff00"/);
    expect(dot).toMatch(/"C" \[[^\n]*fillcolor="#123456"/);
    expect(dot).not.toContain("evil");
    expect(g.nodes.find((n) => n.id === "B")!.cls).toBe("x");
  });
  test("3-digit hex expands; 4/5/7-digit hex dropped", () => {
    expect(parseStyle("fill:#f96,stroke:#12345678,color:#abcd")).toEqual({ fill: "#ff9966", stroke: "#12345678" });
    expect(parseStyle("fill:#12345")).toEqual({});
  });
  test("findCharts: good blocks only", () => {
    const t = `hi\n${BAR}\n${FLOW}\n\`\`\`chart\n{bad\n\`\`\`\n`;
    expect(findCharts(t).map((b) => b.kind)).toEqual(["chart", "flow"]);
    expect(findCharts("````markdown\n" + FLOW + "\n````")).toEqual([]);
    expect(findCharts(BAR.replace(/\n/g, "\r\n")).length).toBe(1);
  });
  test("svg for each type", () => {
    for (const type of ["bar", "line", "pie", "donut"] as const) expect(chartSvg({ type, title: "T<", labels: ["a", "b"], series: [{ name: "s", values: [1, 2] }] })).toContain("T&lt;");
  });
});

describe("renderCharts", () => {
  test("replaces blocks, limit, bad JSON stays", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omp-ct-"));
    try {
      const bad = "```chart\n{nope\n```";
      const text = [BAR, FLOW, BAR, FLOW, BAR, bad].join("\n\n");
      const r = await renderCharts(text, { dir, baseUrl: "https://x/t", render: async (_b, p) => Bun.write(p, "png").then(() => {}) });
      expect(r.files.length).toBe(4);
      expect(r.text.match(/^📈 Chart: /gm)!.length).toBe(4);
      expect(r.text).toContain('"title":"Sales"'); // fifth chart stays text
      expect(r.text).toContain("{nope");
      expect(r.text).not.toContain("```mermaid");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  test("render failure keeps the text", async () => {
    const r = await renderCharts(BAR, { dir: mkdtempSync(join(tmpdir(), "omp-ct-")), render: async () => { throw new Error("x"); } });
    expect(r.text).toBe(BAR);
    expect(r.files).toEqual([]);
  });
  test("pageHtml embeds standalone pinch-and-zoom controls for flow/state charts", () => {
    const blocks = findCharts(FLOW);
    expect(blocks.length).toBe(1);
    const html = pageHtml(blocks[0]!, new Date("2026-12-01T20:00:00Z"));
    expect(html).toContain('<html lang="en">');
    expect(html).toContain('<meta name="robots" content="noindex">');
    expect(html).toContain('data-pz-bound="1"');
    expect(html).toContain("touch-action:none");
    expect(html).toContain('id="pz-in"');
    expect(html).toContain('id="pz-out"');
    expect(html).toContain('id="pz-fit"');
    expect(html).toContain('id="pz-100"');
    expect(html).toContain("pointerdown");
    expect(html).toContain("touchmove");
    expect(html).toContain("gesturechange");
    expect(html).toContain("wheel");
    expect(html).toContain('<img id="pz-img" src="chart.png"');
    expect(html).toContain("<h3>Source (flow chart)</h3>");
  });
  test("pageHtml renders regular chart as static responsive image with syntax-highlighted foldable JSON (no zoom/pan)", () => {
    const blocks = findCharts(BAR);
    expect(blocks.length).toBe(1);
    const html = pageHtml(blocks[0]!, new Date("2026-12-17T21:12:35.597Z"));
    expect(html).toContain('<html lang="en">');
    expect(html).toContain('<meta name="robots" content="noindex">');
    expect(html).toContain('<figure class="chart-static"><img src="chart.png" width="760" height="460" alt="Sales"></figure>');
    // Regular data charts must never have pan/zoom controls.
    expect(html).not.toContain('data-pz-bound="1"');
    expect(html).not.toContain('class="pz-bar"');
    expect(html).not.toContain('class="pz-canvas"');
    expect(html).not.toContain('id="pz-in"');
    expect(html).not.toContain("touch-action:none");
    // Chart JSON is syntax-highlighted and foldable like a code editor.
    expect(html).toContain("<h3>Source (chart JSON)</h3>");
    expect(html).toContain('data-jv="1"');
    expect(html).toContain('class="jv-node"');
    expect(html).toContain('class="jv-key"');
    expect(html).toContain('class="jv-str"');
    expect(html).toContain('class="jv-num"');
    expect(html).toContain('data-jv-action="expand"');
    expect(html).toContain('data-jv-action="collapse"');
    expect(html).toContain('data-jv-action="copy"');
    expect(html).toContain("beforeprint");
    expect(html).toContain("2026-12-17T21:12:35.597Z");
  });
  test("pageHtml chart with malformed source falls back cleanly without JSON script", () => {
    const blocks = findCharts(BAR);
    const broken = { ...blocks[0]!, source: "{not valid json" };
    const html = pageHtml(broken, new Date("2026-12-17T21:12:35.597Z"));
    expect(html).toContain('class="jv-fallback"');
    expect(html).not.toContain('data-jv="1"');
    expect(html).not.toContain('data-pz-bound="1"');
  });
  test("orderImages follows lines", () => {
    expect(orderImages("📈 Chart: a\n📊 Table: b\n📈 Chart: c", ["T"], ["C1", "C2"])).toEqual(["C1", "T", "C2"]);
  });
});

describe("real render", () => {
  test("bar chart via Chrome and flow via dot", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omp-ct-"));
    try {
      // The CI runner has no Graphviz; the rig (where the bot runs) does.
      for (const [i, b] of findCharts(`${BAR}\n${FLOW}`).entries()) {
        if (b.kind === "flow" && !Bun.which("dot")) continue;
        const p = join(dir, `${i}.png`);
        await renderChartPng(b, p);
        expect(existsSync(p) && statSync(p).size > 1000).toBe(true);
      }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 60_000);
});
