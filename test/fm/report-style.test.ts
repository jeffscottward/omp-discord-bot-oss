// Card unslop-fix-report-pages: shared report stylesheet, report-page generator, table page link, prompt rule.
import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, readlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildPrompt, REPORT_PAGE_RULE } from "../../src/providers/preamble.ts";
import { pageHtml, REPORT_CSS_HREF } from "../../src/format/tablerender.ts";

const ROOT = join(import.meta.dir, "..", "..");
const CSS = join(ROOT, "kit/reports/report.css");

describe("shared report stylesheet", () => {
  const css = readFileSync(CSS, "utf8");
  test("dark by default with no light scheme", () => {
    expect(css).toMatch(/color-scheme:dark/);
    expect(css).toMatch(/--bg:#1e1f22/);
    expect(css).not.toMatch(/prefers-color-scheme:\s*light|color-scheme:light/);
  });
  test("wide tables scroll inside themselves; headings are never upper-cased", () => {
    expect(css).toMatch(/table\{display:block;overflow-x:auto;max-width:100%/);
    expect(css).toMatch(/text-transform:none/);
    expect(css).not.toMatch(/text-transform:uppercase/);
  });
});

describe("report-page", () => {
  test("writes <topic>/index.html that links the shared stylesheet by a relative href", () => {
    const root = mkdtempSync(join(tmpdir(), "report-page-"));
    const md = join(root, "in.md");
    writeFileSync(md, "# Result\n\nAnswer first.\n\n| a | b |\n|---|---|\n| 1 | 2 |\n");
    const r = Bun.spawnSync([join(ROOT, "kit/bin/report-page"), md, "demo/sub", root]);
    expect(r.exitCode).toBe(0);
    const html = readFileSync(join(root, "demo/sub/index.html"), "utf8");
    expect(html).toContain('<link rel="stylesheet" href="../../assets/report.css">');
    expect(html).toContain('name="viewport"');
    expect(html).toContain("<title>Result</title>");
    expect(html).toContain("<table>");
    expect(readlinkSync(join(root, "assets/report.css"))).toBe(CSS);
  }, 60_000);
  test("normalizes ./ and // in the topic so the href depth matches the folder", () => {
    const root = mkdtempSync(join(tmpdir(), "report-page-"));
    const md = join(root, "in.md");
    writeFileSync(md, "# T\n");
    expect(Bun.spawnSync([join(ROOT, "kit/bin/report-page"), md, "./a//b/", root]).exitCode).toBe(0);
    expect(readFileSync(join(root, "a/b/index.html"), "utf8")).toContain('href="../../assets/report.css"');
  }, 60_000);
  test("refuses a topic that leaves the web root", () => {
    const r = Bun.spawnSync([join(ROOT, "kit/bin/report-page"), "/dev/null", "../x", mkdtempSync(join(tmpdir(), "rp-"))]);
    expect(r.exitCode).toBe(2);
  });
  test("md2html inline copies the stylesheet into the page (md2pdf path)", () => {
    const d = mkdtempSync(join(tmpdir(), "md2html-"));
    const md = join(d, "in.md");
    writeFileSync(md, "# T\n\nx\n");
    const r = Bun.spawnSync([join(ROOT, "kit/bin/md2html"), md, "inline"]);
    expect(r.exitCode).toBe(0);
    const html = r.stdout.toString();
    expect(html).toContain("--bg:#1e1f22");
    expect(html).not.toContain("<link rel=\"stylesheet\"");
    expect(existsSync(join(ROOT, "kit/bin/md2pdf"))).toBe(true);
    expect(readFileSync(join(ROOT, "kit/bin/md2pdf"), "utf8")).toContain("md2html");
  }, 60_000);
});

describe("table pages", () => {
  test("link the shared stylesheet two levels up and default to dark", () => {
    const html = pageHtml({ header: ["a", "b"], align: [null, null], rows: [["1", "2"]] } as never, new Date(0));
    expect(REPORT_CSS_HREF).toBe("../../assets/report.css");
    expect(html).toContain(`<link rel="stylesheet" href="${REPORT_CSS_HREF}">`);
    expect(html).toMatch(/color-scheme:dark;--bg:#1e1f22/);
    expect(html).not.toMatch(/--bg:#fff/);
  });
});

describe("prompt rule", () => {
  test("every run gets the report-page writing rule", () => {
    const p = buildPrompt({ source: { kind: "owner", authorId: "1" }, content: "x", threadUrl: "u", where: "#w", followUp: false } as never, false);
    expect(p).toContain(REPORT_PAGE_RULE);
    expect(REPORT_PAGE_RULE).toMatch(/Answer first/);
    expect(REPORT_PAGE_RULE).toMatch(/ALL-CAPS/);
  });
});
