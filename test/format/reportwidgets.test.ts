import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  decodeHtmlEntities,
  enhanceReportHtml,
  escapeHtml,
  MAX_JSON_DEPTH,
  renderFoldableJsonHtml,
  renderPanZoomHtml,
} from "../../src/format/reportwidgets.ts";

const REPO_ROOT = resolve(import.meta.dir, "../..");

describe("decodeHtmlEntities & escapeHtml", () => {
  test("decodes named and numeric entities in a single pass without double-unescaping", () => {
    expect(decodeHtmlEntities("&quot;a&quot; &amp; &#39;b&#39; &apos;c&apos; &lt;d&gt;")).toBe(`"a" & 'b' 'c' <d>`);
    expect(decodeHtmlEntities("&#65;&#x42;&#x2028;")).toBe("AB\u2028");
    expect(decodeHtmlEntities("&amp;lt;script&amp;gt;")).toBe("&lt;script&gt;");
    expect(decodeHtmlEntities("&#99999999;")).toBe("&#99999999;");
  });
  test("escapes all HTML special chars", () => {
    expect(escapeHtml(`<a href="x" title='y'>&</a>`)).toBe("&lt;a href=&quot;x&quot; title=&#39;y&#39;&gt;&amp;&lt;/a&gt;");
  });
});

describe("renderFoldableJsonHtml", () => {
  test("renders syntax-highlighted tokens, foldable details, counts, and toolbar", () => {
    const raw = JSON.stringify({
      type: "bar",
      count: 42,
      active: true,
      disabled: false,
      note: null,
      emptyObj: {},
      emptyArr: [],
      single: ["only"],
      nested: { onlyKey: 1 },
    });
    const res = renderFoldableJsonHtml(raw);
    expect(res.valid).toBe(true);
    expect(res.html).toContain('data-jv="1"');
    expect(res.html).toContain('<span class="jv-meta">9 keys</span>');
    expect(res.html).toContain('<span class="jv-key">&quot;type&quot;</span>');
    expect(res.html).toContain('<span class="jv-str">&quot;bar&quot;</span>');
    expect(res.html).toContain('<span class="jv-num">42</span>');
    expect(res.html).toContain('<span class="jv-bool">true</span>');
    expect(res.html).toContain('<span class="jv-bool">false</span>');
    expect(res.html).toContain('<span class="jv-null">null</span>');
    expect(res.html).toContain('<span class="jv-punc">{}</span>');
    expect(res.html).toContain('<span class="jv-punc">[]</span>');
    expect(res.html).toContain("… 1 item ]");
    expect(res.html).toContain("… 1 key }");
    expect(res.html).toContain('data-jv-action="expand"');
    expect(res.html).toContain('data-jv-action="collapse"');
    expect(res.html).toContain('data-jv-action="copy"');
  });

  test("handles primitive and array roots cleanly", () => {
    for (const raw of ["42", '"hello"', "true", "null", "[1, 2]"]) {
      const res = renderFoldableJsonHtml(raw);
      expect(res.valid).toBe(true);
      expect(res.html).toContain('data-jv="1"');
    }
    expect(renderFoldableJsonHtml("[1]").html).toContain('<span class="jv-meta">1 item</span>');
    expect(renderFoldableJsonHtml("[1,2]").html).toContain('<span class="jv-meta">2 items</span>');
  });

  test("prevents script breakout and XSS while preserving exact Copy round-trip", () => {
    const payload = { "</script><img src=x onerror=alert(1)>": "</script><!-- & > \u2028\u2029" };
    const res = renderFoldableJsonHtml(JSON.stringify(payload));
    expect(res.valid).toBe(true);
    expect(res.html).not.toContain("</script><img");
    expect(res.html).not.toContain("<!--");
    const m = res.html.match(/<script type="application\/json" class="jv-raw">([\s\S]*?)<\/script>/);
    expect(m).not.toBeNull();
    expect(JSON.parse(m![1]!)).toEqual(payload);
  });

  test("respects maxOpenDepth, MAX_JSON_DEPTH guard, and __proto__ keys", () => {
    const deep = { a: { b: { c: [1] } } };
    const shallow = renderFoldableJsonHtml(JSON.stringify(deep), { maxOpenDepth: 1 });
    expect(shallow.html).toContain('<details class="jv-node" open>');
    expect(shallow.html).toContain('<details class="jv-node"><summary');

    // Nest past MAX_JSON_DEPTH without stack overflow.
    let nested: unknown = { leaf: true };
    for (let i = 0; i < MAX_JSON_DEPTH + 4; i++) nested = [nested];
    const deepRes = renderFoldableJsonHtml(JSON.stringify(nested));
    expect(deepRes.valid).toBe(true);

    // __proto__ as an own JSON key renders safely.
    const protoRes = renderFoldableJsonHtml('{"__proto__":{"x":1},"ok":true}');
    expect(protoRes.valid).toBe(true);
    expect(protoRes.html).toContain("&quot;__proto__&quot;");
  });

  test("invalid JSON falls back to escaped pre/code", () => {
    const res = renderFoldableJsonHtml("{bad <script>}");
    expect(res.valid).toBe(false);
    expect(res.html).toBe('<pre class="jv-fallback"><code>{bad &lt;script&gt;}</code></pre>');
  });
});

describe("enhanceReportHtml", () => {
  test("keeps regular images, figures, and non-opted-in SVG charts strictly static (no pan/zoom)", () => {
    const body = [
      "<h1>Sales Report</h1>",
      '<p><img src="bar-chart.png" alt="Quarterly sales"></p>',
      '<figure><img src="line-chart.png" alt="Trend"></figure>',
      '<svg viewBox="0 0 400 200"><rect width="40" height="100"/></svg>',
      '<div class="my-statechart-note"><p>Mentioning statechart in a class name must not trigger zoom.</p></div>',
      '<div data-graph-zoom="false"><svg viewBox="0 0 100 100"></svg></div>',
    ].join("\n");
    const res = enhanceReportHtml(body);
    expect(res.hasPanZoom).toBe(false);
    expect(res.hasJson).toBe(false);
    expect(res.html).not.toContain('data-pz-bound="1"');
    expect(res.html).not.toContain('class="pz-bar"');
    expect(res.html).not.toContain("<script>");
    expect(res.html).toContain('<img src="bar-chart.png" alt="Quarterly sales">');
  });

  test("ignores attribute names mentioned inside quoted alt/title values and supports adjacent attributes without spaces", () => {
    const body = [
      '<img src="bar.png" alt="Never add data-graph-zoom or class=&quot;statechart&quot; to bar charts">',
      '<div alt="data-graph-zoom" data-graph-zoom="false"><img src="line.png"></div>',
      '<section title="Uses data-pz-bound only on graphs"><pre><code class="language-json">{&quot;ok&quot;:true}</code></pre></section>',
      '<img class="a"data-graph-zoom src="flow.png" alt="Adjacent attr">',
    ].join("\n");
    const res = enhanceReportHtml(body);
    // Only the real adjacent-attr data-graph-zoom image gets wrapped; quoted mentions never trigger zoom or skip JSON.
    expect(res.hasPanZoom).toBe(true);
    expect(res.hasJson).toBe(true);
    expect(res.html.match(/class="pz-canvas"/g)?.length).toBe(1);
    expect(res.html).toContain('data-jv="1"');
    expect(res.html).toContain('<img src="bar.png" alt="Never add data-graph-zoom');
  });

  test("handles malformed > inside tag attributes without hanging and preserves unquoted URLs containing /data-graph-zoom", () => {
    const body = [
      '<div "a>b">malformed quote</div>',
      '<div a=x"y>z">malformed unquoted</div>',
      '<a href=https://example.com/data-graph-zoom>link</a>',
      '<a href=https://example.com/data-pz-bound><pre><code class="language-json">{&quot;ok&quot;:1}</code></pre></a>',
    ].join("\n");
    const res = enhanceReportHtml(body);
    expect(res.hasPanZoom).toBe(false);
    expect(res.hasJson).toBe(true);
    expect(res.html).not.toContain('data-pz-bound="1"');
    expect(res.html).toContain('data-jv="1"');
  });

  test("wraps opted-in state charts and directed node/edge graphs with multi-instance pan/zoom", () => {
    const body = [
      '<div class="node-edge-graph"><div class="inner"><svg viewBox="0 0 300 200"><circle cx="50" cy="50" r="20"/></svg></div></div>',
      '<img data-graph-zoom src="state-machine.png" alt="State machine">',
      '<svg class="statechart" viewBox="0 0 200 100"><path d="M0 0 L100 50"/></svg>',
    ].join("\n");
    const res = enhanceReportHtml(body);
    expect(res.hasPanZoom).toBe(true);
    expect(res.html.match(/data-pz-bound="1"/g)?.length).toBe(3);
    // First instance preserves legacy #pz-* IDs; subsequent instances omit duplicate IDs.
    expect(res.html.match(/id="pz-canvas"/g)?.length).toBe(1);
    expect(res.html.match(/id="pz-bar"/g)?.length).toBe(1);
    expect(res.html.match(/class="pz-canvas"/g)?.length).toBe(3);
    expect(res.html).toContain('<div class="inner"><svg viewBox="0 0 300 200">');
    expect(res.html).toContain('<img data-graph-zoom src="state-machine.png" alt="State machine">');
    expect(res.html).toContain("ResizeObserver");
  });

  test("transforms marked-escaped language-json blocks and strict language-jsonc while keeping commented jsonc intact", () => {
    const body = [
      '<pre><code class="language-json">{&quot;title&quot;:&quot;A &amp; B &lt;1&gt;&quot;,&quot;vals&quot;:[1,2,3]}</code></pre>',
      '<pre><code class="language-json">{broken json</code></pre>',
      '<pre><code class="language-jsonc">{&quot;strict&quot;:true}</code></pre>',
      '<pre><code class="language-jsonc">// comment https://example.test\n{&quot;a&quot;:1}</code></pre>',
    ].join("\n");
    const res = enhanceReportHtml(body);
    expect(res.hasJson).toBe(true);
    expect(res.html.match(/data-jv="1"/g)?.length).toBe(2);
    expect(res.html).toContain("&quot;A &amp; B &lt;1&gt;&quot;");
    expect(res.html).toContain('class="jv-fallback"');
    expect(res.html).toContain('<pre><code class="language-jsonc">// comment https://example.test');
    expect(res.html).toContain("window.__jvBound");
  });

  test("skips literal HTML inside <pre><code>, inline <code>, <script>, <style>, comments, and already-wrapped widgets", () => {
    const already = renderPanZoomHtml('<svg viewBox="0 0 10 10"></svg>', { index: 0 });
    const body = [
      '<!-- <div data-graph-zoom>commented out</div> -->',
      '<pre><code class="language-html">&lt;div data-graph-zoom&gt;example&lt;/div&gt;</code></pre>',
      '<p>Use <code><div data-graph-zoom></code> only for graphs.</p>',
      '<style>.node-edge-graph{color:red}</style>',
      '<script>var s = "<div data-graph-zoom></div>";</script>',
      already,
    ].join("\n");
    const res = enhanceReportHtml(body);
    // Only the pre-existing wrapped widget counts; nothing inside comments/code/script/style is wrapped.
    expect(res.html.match(/data-pz-bound="1"/g)?.length).toBe(1);
    expect(res.html).toContain("<!-- <div data-graph-zoom>commented out</div> -->");
    expect(res.html).toContain('<pre><code class="language-html">&lt;div data-graph-zoom&gt;example&lt;/div&gt;</code></pre>');
  });

  test("renders mermaid/flow blocks via renderFlowSvg callback (stripping XML/DOCTYPE/script) and falls back cleanly without dot", () => {
    const body = '<pre><code class="language-mermaid">graph TD\n  A --&gt; B\n</code></pre>';
    const noDot = enhanceReportHtml(body);
    expect(noDot.hasPanZoom).toBe(false);
    expect(noDot.html).toBe(body);

    const withDot = enhanceReportHtml(body, {
      renderFlowSvg: (src) => {
        expect(src).toContain("A --> B");
        return '<?xml version="1.0"?><!DOCTYPE svg><svg viewBox="0 0 120 80"><script>alert(1)</script><g><rect width="10" height="10"/></g></svg>';
      },
    });
    expect(withDot.hasPanZoom).toBe(true);
    expect(withDot.html).toContain('data-pz-bound="1"');
    expect(withDot.html).not.toContain("<?xml");
    expect(withDot.html).not.toContain("<!DOCTYPE");
    expect(withDot.html).not.toContain("alert(1)");
    expect(withDot.html).toContain('<details class="pz-source"><summary>Source (flow chart)</summary>');
  });
});

describe("kit/bin/report-page and kit/bin/md2html end-to-end", () => {
  test("report-page outputs static chart image, opted-in graph zoom, and foldable highlighted JSON", () => {
    const tmp = mkdtempSync(join(tmpdir(), "omp-rp-test-"));
    try {
      const md = join(tmp, "sample.md");
      writeFileSync(
        md,
        [
          "# Demo Report",
          "",
          "![Bar Chart](chart.png)",
          "",
          '<svg class="statechart" viewBox="0 0 200 100"><rect width="60" height="30"/></svg>',
          "",
          "```json",
          '{"verdict":"watch","scores":[0,2,4],"ready":false,"note":null}',
          "```",
          "",
        ].join("\n"),
      );
      const outDir = join(tmp, "web");
      const proc = Bun.spawnSync(["bash", join(REPO_ROOT, "kit/bin/report-page"), md, "demo-topic", outDir], {
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(proc.exitCode).toBe(0);
      const outFile = join(outDir, "demo-topic/index.html");
      expect(existsSync(outFile)).toBe(true);
      const html = readFileSync(outFile, "utf8");
      expect(html).toContain('href="../assets/report.css"');
      // Regular image stays plain static img outside any pz-wrap
      expect(html).toContain('<p><img src="chart.png" alt="Bar Chart"></p>');
      // Opted-in statechart gets pan/zoom (and only 1 pz-canvas on the page)
      expect(html.match(/data-pz-bound="1"/g)?.length).toBe(1);
      // JSON block gets syntax-highlighted foldable viewer
      expect(html).toContain('data-jv="1"');
      expect(html).toContain('<span class="jv-key">&quot;verdict&quot;</span>');
      expect(html).toContain('<span class="jv-str">&quot;watch&quot;</span>');
      expect(html).toContain('<span class="jv-bool">false</span>');
      expect(html).toContain('<span class="jv-null">null</span>');

      // md2html inline mode (used by md2pdf) embeds report.css including .jv-wrap and @media print rules.
      const inlineProc = Bun.spawnSync(["bash", join(REPO_ROOT, "kit/bin/md2html"), md, "inline"], {
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(inlineProc.exitCode).toBe(0);
      const inlineHtml = inlineProc.stdout.toString();
      expect(inlineHtml).toContain(".jv-wrap{");
      expect(inlineHtml).toContain(".pz-stage img,.pz-stage svg{display:block;max-width:none!important");
      expect(inlineHtml).toContain(".jv-bar,.pz-bar{display:none!important}");
      expect(inlineHtml).toContain('data-jv="1"');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 30_000);
});
