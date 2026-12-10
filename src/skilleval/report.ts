/**
 * Self-contained dark HTML report renderer aligned with `kit/reports/report.css` and `docs/report-writing.md`:
 * - Answer first at the top
 * - Method details inside `<details><summary>Method</summary>...</details>`
 * - Zero ALL-CAPS prose labels or card-per-item borders
 * - 390px horizontal-scroll-safe tables
 * - Strict HTML/SVG escaping for untrusted model outputs and errors
 * - Inline dark SVG charts
 */
import type { LoopResult, SuiteRunResult } from "./types.ts";

const REPORT_CSS = `:root{color-scheme:dark;--bg:#1e1f22;--fg:#dbdee1;--mut:#949ba4;--acc:#00a8fc;--line:#3f4147;--head:#2b2d31;--alt:#26272b;--code:#383a40;--ok:#3fb950;--warn:#d29922;--bad:#f85149;--font:"Noto Sans","DejaVu Sans",system-ui,sans-serif;--mono:"DejaVu Sans Mono",ui-monospace,monospace}
*{box-sizing:border-box}
html{background:var(--bg)}
body{margin:0 auto;max-width:860px;padding:16px;background:var(--bg);color:var(--fg);font:16px/1.5 var(--font);overflow-wrap:break-word}
h1{font-size:1.5em;margin:.2em 0 .6em}
h2{font-size:1.2em;margin:1.4em 0 .5em}
p,ul,ol{margin:.5em 0}
a{color:var(--acc)}
small,.muted{color:var(--mut)}
code{font-family:var(--mono);font-size:.88em;background:var(--code);padding:0 4px;border-radius:3px}
svg{max-width:100%;height:auto;display:block;margin:.8em 0}
details{margin:1em 0}
summary{cursor:pointer;color:var(--mut)}
table{display:block;overflow-x:auto;max-width:100%;border-collapse:collapse;margin:.6em 0;font-size:.92em}
th,td{border:1px solid var(--line);padding:6px 9px;text-align:left;vertical-align:top}
th{background:var(--head);font-weight:700}
tbody tr:nth-child(even) td{background:var(--alt)}`;

/** Escape all HTML/XML metacharacters so raw model text never injects markup. */
export function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function pct(v: number | null): string {
  return v === null ? "n/a" : `${(v * 100).toFixed(1)}%`;
}

function renderCaseBarSvg(run: SuiteRunResult): string {
  const rows = run.cases;
  if (rows.length === 0) return "";
  const barH = 22;
  const gap = 8;
  const padTop = 28;
  const labelW = 190;
  const chartW = 540;
  const totalW = labelW + chartW + 70;
  const totalH = padTop + rows.length * (barH + gap) + 16;

  const bars = rows
    .map((c, idx) => {
      const y = padTop + idx * (barH + gap);
      const w = Math.max(2, Math.round(c.passRate * chartW));
      const fill = c.passRate >= 0.99 ? "#3fb950" : c.passRate >= 0.5 ? "#d29922" : "#f85149";
      const label = escapeHtml(c.caseId.length > 26 ? `${c.caseId.slice(0, 25)}…` : c.caseId);
      return [
        `<text x="${labelW - 8}" y="${y + 15}" fill="#dbdee1" font-size="12" text-anchor="end">${label}</text>`,
        `<rect x="${labelW}" y="${y + 2}" width="${chartW}" height="${barH - 4}" rx="4" fill="#2b2d31"/>`,
        `<rect x="${labelW}" y="${y + 2}" width="${w}" height="${barH - 4}" rx="4" fill="${fill}"/>`,
        `<text x="${labelW + chartW + 8}" y="${y + 15}" fill="#949ba4" font-size="12">${pct(c.passRate)}</text>`,
      ].join("");
    })
    .join("\n");

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${totalW} ${totalH}" width="${totalW}" height="${totalH}" role="img" aria-label="Per-case pass rate">
<rect width="${totalW}" height="${totalH}" rx="8" fill="#18191c"/>
<text x="14" y="19" fill="#949ba4" font-size="12">Per-case pass rate (${escapeHtml(run.split)}, ${run.stats.trialsPerCase}x trials)</text>
${bars}
</svg>`;
}

function renderLoopCurveSvg(result: LoopResult): string {
  const points = [
    { label: "base", rate: result.baselineDev.stats.passRate, status: "baseline" },
    ...result.iterations.map((it) => ({ label: `i${it.iteration}`, rate: it.devPassRate, status: it.status })),
  ];
  const w = 780;
  const h = 230;
  const padL = 52;
  const padR = 24;
  const padT = 30;
  const padB = 34;
  const plotW = w - padL - padR;
  const plotH = h - padT - padB;
  const stepX = points.length > 1 ? plotW / (points.length - 1) : 0;

  const coords = points.map((p, i) => ({
    ...p,
    x: padL + i * stepX,
    y: padT + (1 - Math.max(0, Math.min(1, p.rate))) * plotH,
  }));

  const polyline = coords.map((c) => `${c.x.toFixed(1)},${c.y.toFixed(1)}`).join(" ");
  const dots = coords
    .map((c) => {
      const color =
        c.status === "kept"
          ? "#3fb950"
          : c.status === "baseline"
            ? "#00a8fc"
            : c.status === "reverted"
              ? "#d29922"
              : "#f85149";
      return `<circle cx="${c.x.toFixed(1)}" cy="${c.y.toFixed(1)}" r="5" fill="${color}"/>
<text x="${c.x.toFixed(1)}" y="${(h - 12).toFixed(1)}" fill="#949ba4" font-size="11" text-anchor="middle">${escapeHtml(c.label)}</text>`;
    })
    .join("\n");

  const grid = [0, 0.5, 1]
    .map((g) => {
      const y = padT + (1 - g) * plotH;
      return `<line x1="${padL}" y1="${y.toFixed(1)}" x2="${w - padR}" y2="${y.toFixed(1)}" stroke="#3f4147" stroke-dasharray="3,3"/>
<text x="${padL - 8}" y="${(y + 4).toFixed(1)}" fill="#949ba4" font-size="11" text-anchor="end">${Math.round(g * 100)}%</text>`;
    })
    .join("\n");

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}" role="img" aria-label="Loop dev pass rate by iteration">
<rect width="${w}" height="${h}" rx="8" fill="#18191c"/>
<text x="14" y="19" fill="#949ba4" font-size="12">Dev pass rate across loop iterations (blue baseline, green kept, amber reverted)</text>
${grid}
<polyline fill="none" stroke="#00a8fc" stroke-width="2" points="${polyline}"/>
${dots}
</svg>`;
}

/** Render a standalone dark HTML report for a `skill-eval run` result. */
export function renderSuiteHtmlReport(run: SuiteRunResult): string {
  const s = run.stats;
  const topFails = Object.entries(s.checkFailCounts)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 6);

  const caseRows = run.cases
    .map(
      (c) =>
        `<tr><td><code>${escapeHtml(c.caseId)}</code></td><td>${escapeHtml(c.difficulty)}</td><td>${c.passedTrials}/${c.totalTrials} (${pct(c.passRate)})</td><td>${pct(c.passAtK)}</td><td>${pct(c.passPowK)}</td><td>${Math.round(c.avgSubjectMs)} ms</td><td>${escapeHtml(c.failedCheckIds.join(", ") || "none")}</td></tr>`,
    )
    .join("\n");

  const failList =
    topFails.length === 0
      ? "<p>No failing checks recorded.</p>"
      : `<ul>${topFails.map(([id, n]) => `<li><code>${escapeHtml(id)}</code>: ${n} failed trial(s)</li>`).join("")}</ul>`;

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Skill eval: ${escapeHtml(run.suite)}</title>
<style>${REPORT_CSS}</style>
</head>
<body>
<h1>Skill eval: ${escapeHtml(run.suite)}</h1>
<p>Pass rate is <strong>${pct(s.passRate)}</strong> across ${s.caseCount} case(s) and ${s.trialsPerCase}x trials (pass@k ${pct(s.passAtKRate)}, pass^k ${pct(s.passPowKRate)}, hard cases ${pct(s.hardPassRate)}).</p>
<ul>
<li>Trial spread: min ${pct(s.trialSpread.min)}, mean ${pct(s.trialSpread.mean)}, max ${pct(s.trialSpread.max)}, stddev ${pct(s.trialSpread.stddev)}</li>
<li>Latency and tokens: p50 ${Math.round(s.p50LatencyMs)} ms, p95 ${Math.round(s.p95LatencyMs)} ms, total tokens ${s.totalTokens}</li>
<li>Infra error rate: ${pct(s.infraErrorRate)} (${s.subjectErrors} subject, ${s.graderErrors} grader)</li>
</ul>
${renderCaseBarSvg(run)}
<h2>Top failing checks</h2>
${failList}
<h2>Case breakdown</h2>
<table>
<thead><tr><th>Case</th><th>Difficulty</th><th>Pass rate</th><th>pass@k</th><th>pass^k</th><th>Avg subject</th><th>Failed checks</th></tr></thead>
<tbody>
${caseRows}
</tbody>
</table>
<details><summary>Method</summary>
<ul>
<li>Split: <code>${escapeHtml(run.split)}</code></li>
<li>Subject model: <code>${escapeHtml(run.subjectModel)}</code></li>
<li>Grader model: <code>${escapeHtml(run.graderModel)}</code>${run.sameFamilyOverride ? " (same-family override active)" : ""}</li>
<li>Skill file: <code>${escapeHtml(run.skillPath)}</code> (${run.skillLines} lines, sha256 <code>${escapeHtml(run.skillSha256.slice(0, 12))}</code>)</li>
<li>Generated: ${escapeHtml(run.timestamp)}</li>
</ul>
</details>
</body>
</html>
`;
}

function renderHeldbackBarsSvg(result: LoopResult): string {
  if (!result.baselineHeldback || !result.bestHeldback) return "";
  const rows = [
    { label: "Held-back baseline", rate: result.baselineHeldback.stats.passRate, fill: "#00a8fc" },
    { label: "Held-back best", rate: result.bestHeldback.stats.passRate, fill: result.overfitDetected ? "#f85149" : "#3fb950" },
  ];
  const labelW = 160;
  const chartW = 540;
  const totalW = labelW + chartW + 70;
  const totalH = 92;
  const bars = rows
    .map((r, idx) => {
      const y = 30 + idx * 28;
      const w = Math.max(2, Math.round(r.rate * chartW));
      return [
        `<text x="${labelW - 8}" y="${y + 15}" fill="#dbdee1" font-size="12" text-anchor="end">${escapeHtml(r.label)}</text>`,
        `<rect x="${labelW}" y="${y + 2}" width="${chartW}" height="18" rx="4" fill="#2b2d31"/>`,
        `<rect x="${labelW}" y="${y + 2}" width="${w}" height="18" rx="4" fill="${r.fill}"/>`,
        `<text x="${labelW + chartW + 8}" y="${y + 15}" fill="#949ba4" font-size="12">${pct(r.rate)}</text>`,
      ].join("");
    })
    .join("\n");
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${totalW} ${totalH}" width="${totalW}" height="${totalH}" role="img" aria-label="Held-back baseline vs best pass rate">
<rect width="${totalW}" height="${totalH}" rx="8" fill="#18191c"/>
<text x="14" y="19" fill="#949ba4" font-size="12">Held-back validation comparison (${result.bestHeldback.stats.caseCount} locked cases)</text>
${bars}
</svg>`;
}

/** Render a standalone dark HTML report for a `skill-eval loop` result. */
export function renderLoopHtmlReport(result: LoopResult): string {
  const hbBase = result.baselineHeldback?.stats.passRate ?? null;
  const hbBest = result.bestHeldback?.stats.passRate ?? null;
  const keptCount = result.iterations.filter((i) => i.status === "kept").length;

  const iterRows = result.iterations
    .map(
      (it) =>
        `<tr><td>${it.iteration}</td><td>${escapeHtml(it.status)}</td><td>${pct(it.devPassRate)}</td><td>${pct(it.devPassPowKRate)}</td><td>${it.skillLines}</td><td>${escapeHtml(it.hypothesis)}</td><td>${escapeHtml(it.reason)}</td></tr>`,
    )
    .join("\n");

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Skill loop: ${escapeHtml(result.suite)}</title>
<style>${REPORT_CSS}</style>
</head>
<body>
<h1>Skill improvement loop: ${escapeHtml(result.suite)}</h1>
<p>Dev pass rate moved from <strong>${pct(result.baselineDev.stats.passRate)}</strong> to <strong>${pct(result.bestDev.stats.passRate)}</strong> (delta ${(result.devDelta * 100).toFixed(1)}pp, ${keptCount} kept commit(s)). Held-back validation moved from <strong>${pct(hbBase)}</strong> to <strong>${pct(hbBest)}</strong>${result.overfitDetected ? " (overfit warning triggered)" : ""}.</p>
<ul>
<li>Stop reason: ${escapeHtml(result.stopReason)}</li>
<li>Write-back applied: ${result.wroteBack ? "yes" : "no (isolated workspace only)"}</li>
<li>Best skill snapshot: <code>${escapeHtml(result.bestSkillPath)}</code></li>
</ul>
${renderLoopCurveSvg(result)}
${renderHeldbackBarsSvg(result)}
<h2>Iterations</h2>
<table>
<thead><tr><th>Iter</th><th>Outcome</th><th>Dev pass rate</th><th>Dev pass^k</th><th>Lines</th><th>Hypothesis</th><th>Reason</th></tr></thead>
<tbody>
${iterRows || '<tr><td colspan="7">No iterations executed.</td></tr>'}
</tbody>
</table>
<details><summary>Method</summary>
<ul>
<li>Subject model: <code>${escapeHtml(result.subjectModel)}</code></li>
<li>Grader model: <code>${escapeHtml(result.graderModel)}</code></li>
<li>Proposer model: <code>${escapeHtml(result.proposerModel)}</code></li>
<li>Locked suite root sha256: <code>${escapeHtml(result.lockManifest.rootSha256)}</code></li>
<li>Isolated git workspace: <code>${escapeHtml(result.workDir)}</code></li>
</ul>
</details>
</body>
</html>
`;
}
