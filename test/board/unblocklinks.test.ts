import { describe, expect, test } from "bun:test";
import { mkdtempSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { blockerRow } from "../../src/board/mainblocker.ts";
import { rowLine, withTraces, type Row } from "../../src/board/masterqueue.ts";
import { cardIdOf, readUnblockIndex, traceTag } from "../../src/board/unblocklinks.ts";

// Card flow-unblock-engine (owner addendum 2026-11-26): trace links in the Master queue sections.
const dir = mkdtempSync(join(tmpdir(), "unblock-"));
const file = join(dir, "index.json");
const url = (id: string) => `https://dash/firstmate/unblock/${id}.html`;
writeFileSync(file, JSON.stringify({ cards: {
  a: { url: url("a"), verdict: "owner", judge: "ok", blocks: [] },
  r: { url: url("r"), verdict: "running", judge: null, blocks: ["a", "b"] },
  q: { url: url("q"), verdict: "running", blocks: [] },
  bad: { url: "javascript:alert(1)", verdict: "owner" },
} }));
const dash = "https://dash/firstmate/";

describe("unblock trace links", () => {
  test("index: fresh file is read, links must be http(s), stale or missing = no links", () => {
    const now = Date.now();
    const m = readUnblockIndex(file, now);
    expect([...m.keys()].sort()).toEqual(["a", "q", "r"]);
    expect(readUnblockIndex(join(dir, "nope.json"), now).size).toBe(0);
    const old = join(dir, "old.json");
    writeFileSync(old, JSON.stringify({ cards: { a: { url: url("a"), verdict: "owner" } } }));
    utimesSync(old, new Date(now - 11 * 60_000), new Date(now - 11 * 60_000));
    expect(readUnblockIndex(old, now).size).toBe(0);
  });
  test("tag: link, bottom-line emoji, judge emoji", () => {
    expect(traceTag({ url: url("a"), verdict: "owner", judge: "ok" })).toBe(`🔎 [trace](<${url("a")}>) ✍️`);
    expect(traceTag({ url: url("a"), verdict: "agent", judge: "ok" })).toBe(`🔎 [trace](<${url("a")}>)`);
    expect(traceTag({ url: url("a"), verdict: "starts" })).toBe(`🔎 [trace](<${url("a")}>)`);
    expect(traceTag({ url: url("a"), verdict: "stuck", judge: "ok" })).toBe(`🔎 [trace](<${url("a")}>) 🩹`);
    expect(traceTag({ url: url("a"), verdict: "stuck", judge: "false-positive" })).toBe(`🔎 [trace](<${url("a")}>) ⚠️`);
    expect(traceTag({ url: url("a"), verdict: "stuck", judge: "stuck" })).toBe(`🔎 [trace](<${url("a")}>) 🩹`);
    expect(traceTag(undefined)).toBe("");
    expect(cardIdOf(`${dash}?item=x%2Dy`)).toBe("x-y");
  });
  test("rows: Blocked gets the trace, Running only when it blocks others", () => {
    const traces = readUnblockIndex(file);
    const base = { title: "T", where: "w", at: Date.now() - 60_000 };
    const rows: Row[] = [
      { ...base, key: "card:a", state: "blocked", card: `${dash}?item=a`, chip: "⏳ [waits](<x>)" },
      { ...base, key: "card:r", state: "running", card: `${dash}?item=r` },
      { ...base, key: "card:q", state: "running", card: `${dash}?item=q` },
      { ...base, key: "bot:1", state: "running" },
    ];
    const out = withTraces(rows, traces);
    expect(out[0]!.trace).toBe(`🔎 [trace](<${url("a")}>) ✍️`);
    expect(out[1]!.trace).toBe(`⛓️ 2 🔎 [trace](<${url("r")}>)`);
    expect(out[2]!.trace).toBeUndefined();
    expect(out[3]!.trace).toBeUndefined();
    expect(rowLine(out[0]!, Date.now())).toContain(`⏳ [waits](<x>)\n\u2003\u2003↳ 🔎 [trace](<${url("a")}>)`);
    expect(rowLine(out[1]!, Date.now())).toContain(`⛓️ 2 🔎 [trace](<${url("r")}>)`);
    // owner 2026-11-26: a needs-check row links its trace after the check text
    const chk = withTraces([{ ...base, key: "card:a", state: "check", where: "clears 09:00", card: `${dash}?item=a` }], traces)[0]!;
    expect(rowLine(chk, Date.now())).toContain(`📝 clears 09:00\n\u2003\u2003↳ 🔎 [trace](<${url("a")}>) ✍️`);
    expect(withTraces(rows, new Map())).toBe(rows);
  });
  test("Blockers row: the trace is its own bullet under the item line", () => {
    const now = Date.now();
    const line = blockerRow({ key: "card:r", kind: "card", name: "R", held: 2, heldIds: ["a", "b"], since: now - 3600_000 }, now,
      { cards: [{ id: "r", t: "R card", s: "running" }, { id: "a", t: "A" }, { id: "b", t: "B" }], dash, trace: (id) => traceTag(readUnblockIndex(file).get(id)) });
    expect(line.split("\n")).toHaveLength(3);
    expect(line.split("\n")[1]).not.toContain(" · ");
    expect(line.split("\n")[2]).toContain(`🔎 [trace](<${url("r")}>)`);
    // a CI blocker links the trace of the first card it holds
    const ci = blockerRow({ key: "ci:repo", kind: "ci", name: "CI repo", held: 1, heldIds: ["a"], since: now - 3600_000 }, now,
      { cards: [{ id: "a", t: "A" }], dash, trace: (id) => traceTag(readUnblockIndex(file).get(id)) });
    expect(ci.split("\n")[2]).toContain(`🔎 [trace](<${url("a")}>)`);
  });
});
