import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { reportImageFiles, reportImagePath } from "../../src/format/reportimages.ts";

const H = "https://omarchy-rig.example-tailnet.ts.net";
function setup() {
  const base = mkdtempSync(join(tmpdir(), "rimg-"));
  const root = join(base, "web");
  mkdirSync(join(root, "a", "b"), { recursive: true });
  writeFileSync(join(root, "a", "b", "after.png"), "x");
  writeFileSync(join(root, "a", "big.png"), Buffer.alloc(50));
  writeFileSync(join(root, "a", "doc.pdf"), "x");
  writeFileSync(join(base, "outside.png"), "x");
  symlinkSync(join(base, "outside.png"), join(root, "a", "link.png"));
  return { base, root };
}

describe("reportImagePath", () => {
  test("maps tailnet and loopback image links to files under the root", () => {
    const { root } = setup();
    expect(reportImagePath(`${H}/reports/a/b/after.png`, root)).toEndWith("/web/a/b/after.png");
    expect(reportImagePath(`http://127.0.0.1:8791/reports/a/b/after.png`, root)).toEndWith("/a/b/after.png");
    expect(reportImagePath(`${H}/reports/a/b/after.png).`, root)).toEndWith("/a/b/after.png");
  });
  test("refuses non-images, other hosts, traversal, symlinks out and missing files", () => {
    const { root } = setup();
    expect(reportImagePath(`${H}/reports/a/doc.pdf`, root)).toBeNull();
    expect(reportImagePath(`https://example.com/reports/a/b/after.png`, root)).toBeNull();
    expect(reportImagePath(`${H}/reports/%2e%2e/outside.png`, root)).toBeNull();
    expect(reportImagePath(`${H}/reports/a/link.png`, root)).toBeNull();
    expect(reportImagePath(`${H}/reports/a/nope.png`, root)).toBeNull();
  });
});

describe("reportImageFiles", () => {
  test("dedupes, caps size and count", () => {
    const { root } = setup();
    const u = `${H}/reports/a/b/after.png`;
    const text = `📄 Report: ${u}\nagain ${u}\nbig ${H}/reports/a/big.png`;
    expect(reportImageFiles(text, { root }).map((f) => f.name)).toEqual(["after.png", "big.png"]);
    expect(reportImageFiles(text, { root, limit: 10 }).map((f) => f.name)).toEqual(["after.png"]);
    expect(reportImageFiles(text, { root, max: 1 })).toHaveLength(1);
    expect(reportImageFiles("no links", { root })).toEqual([]);
  });
});
