// Card egm-visuals-gate: shared cases (same file as scripts/test_fm_flow.py) + /post route.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startHttp } from "../../src/http.ts";
import { pictureNote, pictureNotice } from "../../src/ask/askgate.ts";
import { findEgmDoc, hasPicture, isPictureFile, loadPictureRules, pictureCheck, pictureStats, resetPictureRules } from "../../src/format/picturegate.ts";

const BYTES: Record<string, Buffer> = {
  png: Buffer.from("89504e470d0a1a0a0000000000000000", "hex"),
  jpeg: Buffer.from("ffd8ffe00000000000000000", "hex"),
  gif: Buffer.from("474946383961000000000000", "hex"),
  webp: Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("WEBPVP8 ")]),
  riff: Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("WAVEfmt ")]),
  svg: Buffer.from("<svg xmlns='x'/>"),
  text: Buffer.from("just text, not an image"),
  empty: Buffer.alloc(0),
};
type Case = { name: string; text: string; files: { path: string; kind: string }[]; expect: { doc: string | null; picture: boolean; filePicture: boolean } };
const cases = JSON.parse(readFileSync(join(import.meta.dir, "..", "fixtures", "egm-picture-cases.json"), "utf8")) as Case[];
const dir = mkdtempSync(join(tmpdir(), "egm-pic-"));
const OFF = join(dir, "gate.off");
const write = (name: string, kind: string) => {
  const p = join(dir, name);
  if (kind !== "missing") writeFileSync(p, BYTES[kind]!);
  return p;
};
beforeAll(() => {
  process.env.OMP_EGM_PICTURE_OFF_FILE = OFF;
  resetPictureRules();
});
afterAll(() => {
  delete process.env.OMP_EGM_PICTURE_OFF_FILE;
  resetPictureRules();
  rmSync(dir, { recursive: true, force: true });
});

describe("shared cases (test/fixtures/egm-picture-cases.json)", () => {
  const rules = loadPictureRules();
  cases.forEach((c, ci) => {
    test(c.name, () => {
      const files = c.files.map((f, i) => write(`${ci}-${i}-${f.path}`, f.kind));
      expect(findEgmDoc(c.text, rules)).toBe(c.expect.doc);
      expect(files.some((f) => isPictureFile(f, rules))).toBe(c.expect.filePicture);
      expect(hasPicture(c.text, files, rules)).toBe(c.expect.picture);
    });
  });
});

test("pictureCheck: counts checks and misses; null without an EGM document", () => {
  const before = { ...pictureStats };
  const lines: string[] = [];
  expect(pictureCheck({ route: "post", text: "merged MR !3", files: [] }, (s) => lines.push(s))).toBeNull();
  expect(pictureCheck({ route: "post", text: "see docs/designs/x.md", files: [], card: "c1" }, (s) => lines.push(s))).toEqual({ doc: "docs/designs/x.md", picture: false });
  expect(pictureCheck({ route: "mirror", text: "see docs/designs/x.md", files: [write("ok.png", "png")] }, (s) => lines.push(s))).toEqual({ doc: "docs/designs/x.md", picture: true });
  expect(pictureStats.checks - before.checks).toBe(2);
  expect(pictureStats.misses - before.misses).toBe(1);
  expect(pictureStats.rulesLoaded).toBe(true);
  expect(JSON.parse(lines[0]!).egmPicture).toMatchObject({ route: "post", card: "c1", doc: "docs/designs/x.md", pictures: 0, result: "miss" });
  expect(JSON.parse(lines[1]!).egmPicture).toMatchObject({ route: "mirror", pictures: 1, result: "pass" });
});

test("pictureCheck: kill switch turns it off", () => {
  writeFileSync(OFF, "");
  try {
    expect(pictureCheck({ route: "post", text: "docs/designs/x.md", files: [] })).toBeNull();
  } finally {
    rmSync(OFF);
  }
});

test("pictureCheck: a bad rule file fails open and is counted", () => {
  const bad = join(dir, "bad.json");
  writeFileSync(bad, "{ not json");
  resetPictureRules(bad);
  const errs = pictureStats.checkerErrors;
  try {
    expect(pictureCheck({ route: "post", text: "docs/designs/x.md", files: [] })).toBeNull();
    expect(pictureStats.rulesLoaded).toBe(false);
    expect(pictureStats.checkerErrors).toBe(errs + 1);
  } finally {
    resetPictureRules();
  }
});

test("bounce texts name the document", () => {
  expect(pictureNote("docs/designs/x.md")).toBe("🖼️ Picture missing for `docs/designs/x.md`; the job was asked to post it.");
  const b = pictureNotice("docs/designs/x.md", { pane: "wB:p1" });
  expect(b).toContain("names EGM document docs/designs/x.md but carried no picture");
  expect(b).toContain('"pane": "wB:p1"');
  expect(b).toContain("```mermaid");
});

describe("POST /post picture gate", () => {
  const sent: { text: string; files: number }[] = [];
  const srv = startHttp(
    {
      post: async (_id, text, files = []) => void sent.push({ text, files: files.length }),
      health: () => ({}),
      resolveExtra: (ref) => (ref === "job-x" ? { id: "900000000000000001", name: "job-x" } : null),
      pictureCheck: (o) => pictureCheck({ route: "post", ...o }),
    },
    0,
  );
  afterAll(() => srv.stop(true));
  const post = async (body: object) => {
    const r = await globalThis.fetch(`http://127.0.0.1:${srv.port}/post`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ channel: "job-x", ...body }) });
    return { status: r.status, json: (await r.json()) as Record<string, string> };
  };
  test("job post naming an EGM document without a picture: 400 with the fix", async () => {
    const n = sent.length;
    const r = await post({ card: "egm-x", text: "Final design: docs/designs/egm-x.md" });
    expect(r.status).toBe(400);
    expect(r.json).toMatchObject({ error: "egm-picture-missing", doc: "docs/designs/egm-x.md" });
    expect(r.json.fix).toContain("`files` field");
    expect(sent.length).toBe(n);
  });
  test("with a PNG in files: posted", async () => {
    const r = await post({ pane: "wB:p1", text: "Final design: docs/designs/egm-x.md", files: [write("post.png", "png")] });
    expect(r.status).toBe(200);
    expect(sent.at(-1)!.files).toBe(1);
  });
  test("with a mermaid block: posted", async () => {
    const r = await post({ pane: "wB:p1", text: "Final design: docs/designs/egm-x.md\n\n```mermaid\ngraph TD\n  A --> B\n```" });
    expect(r.status).toBe(200);
  });
  test("SVG only: refused", async () => {
    const r = await post({ pane: "wB:p1", text: "docs/designs/egm-x.md", files: [write("post.svg", "svg")] });
    expect(r.status).toBe(400);
  });
  test("copy message, toJob notice, or no pane/card: not checked", async () => {
    expect((await post({ pane: "wB:p1", copy: true, text: "docs/designs/egm-x.md" })).status).toBe(200);
    expect((await post({ pane: "wB:p1", toJob: true, text: "merged docs/designs/egm-x.md" })).status).toBe(200);
    expect((await post({ text: "docs/designs/egm-x.md" })).status).toBe(200);
  });
  test("gate off: posted", async () => {
    writeFileSync(OFF, "");
    try {
      expect((await post({ pane: "wB:p1", text: "docs/designs/egm-x.md" })).status).toBe(200);
    } finally {
      rmSync(OFF);
    }
  });
});

test("mirror route: bounce once per 30 min per channel; none without a miss, a sent reply or a pane", async () => {
  const { PICTURE_COOLDOWN_MS, pictureBounceRoute } = await import("../../src/ask/askgate.ts");
  const now = 10 * PICTURE_COOLDOWN_MS;
  expect(pictureBounceRoute({ miss: true, sent: true, pane: true, now })).toBe("bounce");
  expect(pictureBounceRoute({ miss: true, sent: true, pane: true, lastAt: now - 60_000, now })).toBe("cooling");
  expect(pictureBounceRoute({ miss: true, sent: true, pane: true, lastAt: now - PICTURE_COOLDOWN_MS, now })).toBe("bounce");
  expect(pictureBounceRoute({ miss: false, sent: true, pane: true, now })).toBe("none");
  expect(pictureBounceRoute({ miss: true, sent: false, pane: true, now })).toBe("none");
  expect(pictureBounceRoute({ miss: true, sent: true, pane: false, now })).toBe("none");
});
