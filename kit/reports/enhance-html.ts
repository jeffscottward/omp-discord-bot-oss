#!/usr/bin/env bun
// Post-processor for kit/bin/md2html (card report-page-static-charts-foldable-json, 2026-12-17):
// Transforms ```json blocks into dark syntax-highlighted foldable trees and wraps ONLY opted-in
// state charts / directed node-edge graphs ([data-graph-zoom], .node-edge-graph, .statechart,
// or ```mermaid/```flow blocks when Graphviz dot is available) in pan/zoom controls.
// Regular charts, plots, and images stay plain static responsive elements.

import { readFileSync, writeFileSync } from "node:fs";
import { flowDot, parseFlow } from "../../src/format/chartrender.ts";
import { enhanceReportHtml } from "../../src/format/reportwidgets.ts";

function renderFlowSvgWithDot(source: string): string | null {
  const dotBin = process.env.OMP_DOT ?? "dot";
  if (!Bun.which(dotBin)) return null;
  const graph = parseFlow(source);
  if (!graph) return null;
  const dot = flowDot(graph);
  const res = Bun.spawnSync([dotBin, "-Tsvg"], {
    stdin: new Blob([dot]),
    stdout: "pipe",
    stderr: "ignore",
    timeout: 15_000,
  });
  if (res.exitCode !== 0) return null;
  const out = res.stdout.toString();
  return out.includes("<svg") ? out : null;
}

if (import.meta.main) {
  const target = process.argv[2];
  if (!target) {
    console.error("usage: enhance-html.ts <body.html>");
    process.exit(2);
  }
  const body = readFileSync(target, "utf8");
  const { html } = enhanceReportHtml(body, { renderFlowSvg: renderFlowSvgWithDot });
  writeFileSync(target, html, "utf8");
}
