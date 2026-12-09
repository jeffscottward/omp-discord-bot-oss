import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { copyCheck, copyParts, postCopy, UPLOAD_LIMIT } from "../../src/format/copypost.ts";

const H = "📨 **From FIRSTMATE**";

describe("copyParts / copyCheck", () => {
  test("long text is split, never cut", () => {
    const body = Array.from({ length: 400 }, (_, i) => `line ${i} ${"x".repeat(20)}`).join("\n");
    const parts = copyParts(H, body);
    expect(parts.length).toBeGreaterThan(4);
    for (const p of parts) expect(p.length).toBeLessThanOrEqual(1900);
    const posted = parts.map((content) => ({ content, sizes: [] }));
    expect(copyCheck({ header: H, body, files: [], posted, localOnly: 0 })).toEqual({ ok: true });
  });
  test("a cut copy fails", () => {
    const body = "a".repeat(3000);
    const posted = [{ content: `${H}\n${"a".repeat(1800)}…`, sizes: [] }];
    expect(copyCheck({ header: H, body, files: [], posted, localOnly: 0 }).ok).toBe(false);
  });
  test("missing or different file fails; matching sizes pass", () => {
    const files = [{ url: "u", name: "a.png", size: 10 }];
    const posted = [{ content: `${H}\nhi`, sizes: [] as number[] }];
    expect(copyCheck({ header: H, body: "hi", files, posted, localOnly: 0 }).ok).toBe(false);
    expect(copyCheck({ header: H, body: "hi", files, posted: [{ ...posted[0]!, sizes: [10] }], localOnly: 0 }).ok).toBe(true);
  });
  test("a file over the upload limit passes only when stored locally", () => {
    const files = [{ url: "u", name: "big.mov", size: UPLOAD_LIMIT + 1 }];
    const posted = [{ content: `${H}\nhi`, sizes: [] }];
    expect(copyCheck({ header: H, body: "hi", files, posted, localOnly: 0 }).ok).toBe(false);
    expect(copyCheck({ header: H, body: "hi", files, posted, localOnly: 1 }).ok).toBe(true);
  });
  test("forwarded message, sticker or poll: incomplete", () => {
    const posted = [{ content: `${H}`, sizes: [] }];
    for (const extras of [{ snapshots: true }, { stickers: true }, { poll: true }]) expect(copyCheck({ header: H, body: "", files: [], extras, posted, localOnly: 0 }).ok).toBe(false);
  });
});

describe("postCopy", () => {
  const fakeTarget = () => {
    const sent: { content: string; files: unknown[]; components?: unknown }[] = [];
    let n = 0;
    const target = {
      send: async (o: { content: string; files?: { attachment: string }[]; components?: unknown }) => {
        sent.push({ content: o.content, files: o.files ?? [], components: o.components });
        const atts = new Map((o.files ?? []).map((f, i) => [String(i), { size: statSync(f.attachment).size }]));
        return { id: String(++n), content: o.content, attachments: atts } as never;
      },
    };
    return { target: target as never, sent };
  };
  const fetcher = (bytes: Record<string, number>) => (async (url: string) => (url in bytes ? new Response(new Uint8Array(bytes[url]!)) : new Response("", { status: 404 }))) as unknown as typeof fetch;

  test("re-uploads files, stores text and files locally (0600), check passes", async () => {
    const { target, sent } = fakeTarget();
    const storeDir = join(mkdtempSync(join(tmpdir(), "cp-")), "store", "1");
    const r = await postCopy(target, { header: H, body: "hello", files: [{ url: "u1", name: "a.png", size: 5 }], storeDir, fetcher: fetcher({ u1: 5 }), components: ["row"] });
    expect(r.check).toEqual({ ok: true });
    expect(sent.length).toBe(1);
    expect(sent[0]!.files.length).toBe(1);
    expect(sent[0]!.components).toEqual(["row"]);
    expect(readFileSync(join(storeDir, "body.txt"), "utf8")).toBe("hello");
    expect(statSync(join(storeDir, "0-a.png")).mode & 0o777).toBe(0o600);
    expect(statSync(storeDir).mode & 0o777).toBe(0o700);
  });
  test("a file that cannot be fetched fails the check (original stays)", async () => {
    const { target } = fakeTarget();
    const storeDir = join(mkdtempSync(join(tmpdir(), "cp-")), "s");
    const r = await postCopy(target, { header: H, body: "x", files: [{ url: "gone", name: "a.png", size: 5 }], storeDir, fetcher: fetcher({}) });
    expect(r.check.ok).toBe(false);
  });
  test("12 files go out 10 + 2", async () => {
    const { target, sent } = fakeTarget();
    const storeDir = join(mkdtempSync(join(tmpdir(), "cp-")), "s");
    const files = Array.from({ length: 12 }, (_, i) => ({ url: `u${i}`, name: `f${i}.txt`, size: 3 }));
    const r = await postCopy(target, { header: H, body: "x", files, storeDir, fetcher: fetcher(Object.fromEntries(files.map((f) => [f.url, 3]))) });
    expect(sent.map((s) => s.files.length)).toEqual([10, 2]);
    expect(r.check).toEqual({ ok: true });
  });
});
