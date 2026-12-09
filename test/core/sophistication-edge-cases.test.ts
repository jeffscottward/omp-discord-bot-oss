import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ButtonInteraction } from "discord.js";
import {
  buildBaselineFromSummary,
  computeCoverageSummary,
  parseLcov,
  validateCoverageBaseline,
  verifyAgainstBaseline,
  type CoverageBaseline,
} from "../../scripts/check-coverage.ts";
import {
  buildGraphFiles,
  checkGraphFiles,
  extractRelativeImports,
} from "../../scripts/graph.ts";
import {
  blankEqualDataContractRatios,
  contextTradingGateInText,
} from "../../src/ask/decider-gates.ts";
import { toActionRows } from "../../src/main/board-helpers.ts";
import {
  CARD_DESTROY_NO_PREFIX,
  CARD_DESTROY_OK_PREFIX,
  CARD_DESTROY_PREFIX,
  handleCardDestroyButton,
  handleStopButton,
  runFmDestroy,
} from "../../src/main/card-actions.ts";
import {
  createBoatStopper,
  type BoatStopperDeps,
} from "../../src/main/pane-inspect.ts";
import {
  createPickupEditQueue,
  formatPostResult,
} from "../../src/main/pickup-messages.ts";
import {
  botCounts,
  downUnits,
  readCards,
  readReceipts,
} from "../../src/board/masterqueue-store.ts";

const tempDirs: string[] = [];
function makeTmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("scripts/graph.ts edge cases", () => {
  test("captures type-only re-exports and inline type specifiers without false cross-statement matches", () => {
    const src = [
      `export type Alias = string;`,
      `const help = "copy from './phantom.ts'";`,
      `export type * from "./star-types.ts";`,
      `export type * as Ns from "./ns-types.ts";`,
      `export { type Foo, type Bar } from "./inline-reexport.ts";`,
      `import { type Baz } from "./inline-import.ts";`,
      `import { type Qux, runtimeVal } from "./mixed.ts";`,
      `// import type { Ignored } from "./commented.ts";`,
      `/* export type * from "./block-comment.ts"; */`,
      `export const x = runtimeVal + help;`,
    ].join("\n");

    const imports = extractRelativeImports(src);
    expect(imports).toEqual([
      { spec: "./inline-import.ts", typeOnly: true },
      { spec: "./inline-reexport.ts", typeOnly: true },
      { spec: "./mixed.ts", typeOnly: false },
      { spec: "./ns-types.ts", typeOnly: true },
      { spec: "./star-types.ts", typeOnly: true },
    ]);
  });

  test("checkGraphFiles handles malformed JSON and structurally broken module-graph.json without throwing", () => {
    const root = makeTmp("graph-edge-");
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(join(root, "src", "a.ts"), "export const a = 1;\n");
    buildGraphFiles(root);

    // Invalid JSON syntax
    writeFileSync(join(root, "docs", "architecture", "module-graph.json"), "{not json");
    const badSyntax = checkGraphFiles(root);
    expect(badSyntax.ok).toBe(false);
    expect(badSyntax.errors.some((e) => e.includes("invalid JSON"))).toBe(true);

    // Valid JSON missing required graph shape (null / empty object)
    writeFileSync(join(root, "docs", "architecture", "module-graph.json"), "null");
    const nullShape = checkGraphFiles(root);
    expect(nullShape.ok).toBe(false);

    writeFileSync(join(root, "docs", "architecture", "module-graph.json"), "{}");
    const emptyShape = checkGraphFiles(root);
    expect(emptyShape.ok).toBe(false);
  });
});

describe("scripts/check-coverage.ts edge cases", () => {
  test("rejects malformed or incomplete coverage baselines instead of silently passing", () => {
    const root = makeTmp("cov-edge-");
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(join(root, "src", "a.ts"), "export const a = 1;\n");
    const lcov = "SF:src/a.ts\nLF:10\nLH:1\nFNF:2\nFNH:0\nend_of_record\n";
    const summary = computeCoverageSummary(root, lcov);

    expect(validateCoverageBaseline(null).length).toBeGreaterThan(0);
    expect(validateCoverageBaseline([]).length).toBeGreaterThan(0);

    // Missing numeric fields must NOT silently evaluate `< undefined` as false
    const emptyBaseline = {} as CoverageBaseline;
    const resEmpty = verifyAgainstBaseline(summary, emptyBaseline);
    expect(resEmpty.ok).toBe(false);
    expect(resEmpty.violations.length).toBeGreaterThan(0);

    // NaN floor must NOT silently bypass the gate
    const valid = buildBaselineFromSummary(summary);
    const nanBaseline: CoverageBaseline = {
      ...valid,
      minAggregateLinePct: Number.NaN,
      perFileMinLinePct: { "src/a.ts": Number.NaN },
    };
    const resNan = verifyAgainstBaseline(summary, nanBaseline);
    expect(resNan.ok).toBe(false);
    expect(resNan.violations.some((v) => v.includes("minAggregateLinePct"))).toBe(true);
    expect(resNan.violations.some((v) => v.includes('perFileMinLinePct["src/a.ts"]'))).toBe(true);
  });

  test("distinguishes pure type-only modules from runtime re-export barrels and parses malformed lcov safely", () => {
    const root = makeTmp("cov-typeonly-");
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(join(root, "src", "types.ts"), "export type Foo = { id: string };\nexport interface Bar { n: number }\n");
    writeFileSync(join(root, "src", "barrel.ts"), 'export { x } from "./impl.ts";\n');
    writeFileSync(join(root, "src", "impl.ts"), "export const x = 42;\n");

    const parsed = parseLcov("SF:src/impl.ts\nLF:bad\nLH:1\nFNF:0\nFNH:0\nend_of_record\n");
    expect(parsed.get("src/impl.ts")).toEqual({ lf: 0, lh: 1, fnf: 0, fnh: 0 });

    const summary = computeCoverageSummary(root, "SF:src/impl.ts\nLF:1\nLH:1\nFNF:0\nFNH:0\nend_of_record\n");
    expect(summary.unimportedFiles).toEqual(["src/barrel.ts"]);
    const typesEntry = summary.files.find((f) => f.file === "src/types.ts");
    expect(typesEntry?.inLcov).toBe(false);
    expect(typesEntry?.linePct).toBe(100);
  });
});

describe("src/masterqueue-store.ts edge cases", () => {
  test("future-mtime clock skew stays racily-clean so same-length overwrites never serve stale cache", () => {
    const dir = makeTmp("mq-skew-");
    const file = join(dir, "items.json");
    const future = new Date(Date.now() + 60_000);

    const payloadA = JSON.stringify({ items: [{ id: "card-a", title: "AAAA" }] });
    const payloadB = JSON.stringify({ items: [{ id: "card-b", title: "BBBB" }] });
    expect(payloadA.length).toBe(payloadB.length);

    writeFileSync(file, payloadA);
    utimesSync(file, future, future);
    expect(readCards(file)?.map((c) => c.id)).toEqual(["card-a"]);

    // Same-byte-length overwrite with identical future mtime must NOT serve stale cache
    writeFileSync(file, payloadB);
    utimesSync(file, future, future);
    expect(readCards(file)?.map((c) => c.id)).toEqual(["card-b"]);

    // Past mtime caches and returns defensive copy
    const past = new Date(Date.now() - 60_000);
    utimesSync(file, past, past);
    const first = readCards(file);
    expect(first?.map((c) => c.id)).toEqual(["card-b"]);
    first!.push({ id: "mutated" } as never);
    expect(readCards(file)?.map((c) => c.id)).toEqual(["card-b"]);
  });

  test("racy read never poisons cache once file ages past RACILY_CLEAN_NS (readCards & readReceipts)", () => {
    const dir = makeTmp("mq-racy-age-");
    const file = join(dir, "items.json");
    const payloadA = JSON.stringify({ items: [{ id: "card-a", title: "AAAA" }] });
    const payloadB = JSON.stringify({ items: [{ id: "card-b", title: "BBBB" }] });
    expect(payloadA.length).toBe(payloadB.length);

    const realNow = Date.now();
    const nowSpy = spyOn(Date, "now");
    try {
      nowSpy.mockReturnValue(realNow);
      writeFileSync(file, payloadA);
      expect(readCards(file)?.map((c) => c.id)).toEqual(["card-a"]);
      writeFileSync(file, payloadB);
      nowSpy.mockReturnValue(realNow + 5_000);
      expect(readCards(file)?.map((c) => c.id)).toEqual(["card-b"]);
      expect(readCards(file)?.map((c) => c.id)).toEqual(["card-b"]);

      const rdir = join(dir, "receipts");
      mkdirSync(rdir, { recursive: true });
      const rf = join(rdir, "c1.json");
      const recA = JSON.stringify({ card: "c1", status: "done", summary: "AAA", tsMs: 100 });
      const recB = JSON.stringify({ card: "c1", status: "done", summary: "BBB", tsMs: 200 });
      expect(recA.length).toBe(recB.length);

      nowSpy.mockReturnValue(realNow);
      writeFileSync(rf, recA);
      expect(readReceipts(rdir).get("c1")?.summary).toBe("AAA");
      writeFileSync(rf, recB);
      nowSpy.mockReturnValue(realNow + 5_000);
      expect(readReceipts(rdir).get("c1")?.summary).toBe("BBB");
      expect(readReceipts(rdir).get("c1")?.summary).toBe("BBB");
    } finally {
      nowSpy.mockRestore();
    }
  });

  test("botCounts, downUnits, and readReceipts reject non-object JSON and sanitize empty/non-string keys", () => {
    const dir = makeTmp("mq-json-");
    const countsFile = join(dir, "counts.json");
    for (const bad of ["null", "[]", '"hello"', "42", "{broken"]) {
      writeFileSync(countsFile, bad);
      expect(botCounts(countsFile)).toBeNull();
    }
    writeFileSync(countsFile, "{}");
    expect(botCounts(countsFile)).toEqual({ running: 0, scheduled: 0, down: 0 });

    const downFile = join(dir, "down.json");
    const now = Date.now();
    writeFileSync(downFile, JSON.stringify({ at: "not-a-date", units: [] }));
    expect(downUnits(now, downFile)).toBeNull();
    writeFileSync(
      downFile,
      JSON.stringify({ at: new Date(now - 1000).toISOString(), units: [{ card: "c1", state: "needs a check" }] }),
    );
    expect(downUnits(now, downFile)).toEqual([{ card: "c1", state: "check" }]);

    const receiptsDir = join(dir, "receipts");
    mkdirSync(receiptsDir, { recursive: true });
    writeFileSync(join(receiptsDir, "bad-str.json"), '"hello"');
    writeFileSync(join(receiptsDir, "bad-arr.json"), "[1, 2, 3]");
    writeFileSync(join(receiptsDir, "bad-num.json"), "99");
    writeFileSync(join(receiptsDir, "fallback.json"), JSON.stringify({ card: "", tsMs: 100 }));
    writeFileSync(join(receiptsDir, "numcard.json"), JSON.stringify({ card: 123, tsMs: 200 }));

    const recs = readReceipts(receiptsDir);
    expect([...recs.keys()].sort()).toEqual(["fallback", "numcard"]);
    expect(recs.get("fallback")?.file).toBe("fallback.json");
    expect(recs.get("numcard")?.file).toBe("numcard.json");
  });
});

describe("src/main/pane-inspect.ts BoatStopper edge cases", () => {
  const emptyMirror: BoatStopperDeps["mirror"] = {
    entries: [],
    byChannel: () => undefined,
    byJob: () => undefined,
    markStopped: () => {},
  };

  function makeDeps(overrides: Partial<BoatStopperDeps> = {}): BoatStopperDeps {
    return {
      mirror: emptyMirror,
      fmDir: "/tmp/nonexistent-fm",
      boatBin: "boat",
      readBoatLedgerText: () => "",
      execFileAsync: async () => ({ stdout: "stopped", stderr: "" }),
      loadFeedFn: () => ({ cards: {} }),
      psOutput: () => "",
      killPid: () => true,
      ...overrides,
    };
  }

  test("survives malformed/null runfeed entries and falls through invalid sandboxId to valid fallback", () => {
    const stopper = createBoatStopper(
      makeDeps({
        mirror: {
          ...emptyMirror,
          entries: [
            {
              archived: false,
              machine: "rig",
              paneId: "p1",
              tab: "my-card",
              name: "boat-my-card",
              boat: true,
              sandboxId: "../escape",
            } as never,
          ],
        },
        loadFeedFn: () =>
          ({
            cards: {
              broken: null,
              "my-card": { host: "boat", pane: "p1", sandbox: "bx_good123", event: "Start" },
            },
          }) as never,
      }),
    );

    const res = stopper.resolve({ machine: "boat", paneId: "p1", cardId: "my-card" });
    expect(res).toEqual({
      isBoat: true,
      sandboxId: "bx_good123",
      workerPid: null,
      cardId: "my-card",
    });
  });

  test("handles missing cards map, empty paneId on boat, and rejects traversal sandbox ids in stopSandbox", async () => {
    let execCalled = false;
    const stopper = createBoatStopper(
      makeDeps({
        mirror: {
          ...emptyMirror,
          entries: [
            {
              archived: false,
              machine: "rig",
              paneId: "p-empty",
              tab: "",
              name: "rig-",
              boat: true,
              sandboxId: "bx_shouldnotmatch",
            } as never,
          ],
        },
        loadFeedFn: () => ({}) as never,
        execFileAsync: async () => {
          execCalled = true;
          throw Object.assign(new Error("boom"), { stderr: "no such sandbox" });
        },
      }),
    );

    const resolvedEmpty = stopper.resolve({ machine: "boat", paneId: "" });
    expect(resolvedEmpty?.sandboxId).toBeNull();

    const rejected = await stopper.stopSandbox("../bad");
    expect(rejected).toEqual({ ok: false, notFound: false, out: "invalid sandbox id" });
    expect(execCalled).toBe(false);

    const notFound = await stopper.stopSandbox("bx_missing1");
    expect(execCalled).toBe(true);
    expect(notFound.ok).toBe(false);
    expect(notFound.notFound).toBe(true);
  });
});

describe("src/main/card-actions.ts edge cases", () => {
  function fakeButtonInteraction(customId: string, userId = "owner", authorId = "bot") {
    const calls: { op: string; arg: unknown }[] = [];
    const interaction = {
      customId,
      user: { id: userId },
      message: { author: { id: authorId }, components: [], content: "hello" },
      reply: async (arg: unknown) => {
        calls.push({ op: "reply", arg });
      },
      update: async (arg: unknown) => {
        calls.push({ op: "update", arg });
      },
      deferUpdate: async () => {
        calls.push({ op: "deferUpdate", arg: null });
      },
      editReply: async (arg: unknown) => {
        calls.push({ op: "editReply", arg });
      },
      followUp: async (arg: unknown) => {
        calls.push({ op: "followUp", arg });
      },
    } as unknown as ButtonInteraction;
    return { interaction, calls };
  }

  test("runFmDestroy rejects invalid card ids and handles malformed/null stdout", async () => {
    let spawned = false;
    const bad = await runFmDestroy("../evil", "test", {
      spawnCmd: async () => {
        spawned = true;
        return { exitCode: 0, out: "{}", err: "" };
      },
    });
    expect(bad.ok).toBe(false);
    expect(spawned).toBe(false);

    const nullJson = await runFmDestroy("card-1", "test", {
      spawnCmd: async () => ({ exitCode: 1, out: "null\n", err: "failed hard" }),
    });
    expect(nullJson.ok).toBe(false);
    expect(nullJson.message).toContain("failed hard");
  });

  test("handleCardDestroyButton refuses unknown prefixes, missing colon, and undefined botUserId without destroying", async () => {
    let destroyed = false;
    const deps = {
      ownerId: "owner",
      botUserId: "bot",
      destroyCard: async (card: string) => {
        destroyed = true;
        return { ok: true, card, message: `Destroyed ${card}` };
      },
    };

    for (const badId of ["other:card-1", "card-1", `${CARD_DESTROY_OK_PREFIX}${"a".repeat(87)}`]) {
      const { interaction, calls } = fakeButtonInteraction(badId);
      await handleCardDestroyButton(interaction, deps);
      expect(destroyed).toBe(false);
      expect(calls[0]?.op).toBe("reply");
    }

    // Undefined botUserId fails closed
    const { interaction: iUndef, calls: cUndef } = fakeButtonInteraction(`${CARD_DESTROY_OK_PREFIX}card-1`);
    await handleCardDestroyButton(iUndef, { ...deps, botUserId: undefined });
    expect(destroyed).toBe(false);
    expect(cUndef[0]?.op).toBe("reply");

    // Confirm and cancel paths do not destroy; explicit OK prefix destroys
    const { interaction: iAsk, calls: cAsk } = fakeButtonInteraction(`${CARD_DESTROY_PREFIX}card-1`);
    await handleCardDestroyButton(iAsk, deps);
    expect(destroyed).toBe(false);
    expect(cAsk[0]?.op).toBe("update");

    const { interaction: iNo, calls: cNo } = fakeButtonInteraction(`${CARD_DESTROY_NO_PREFIX}card-1`);
    await handleCardDestroyButton(iNo, deps);
    expect(destroyed).toBe(false);
    expect(cNo[0]?.op).toBe("update");

    const { interaction: iOk } = fakeButtonInteraction(`${CARD_DESTROY_OK_PREFIX}card-1`);
    await handleCardDestroyButton(iOk, deps);
    expect(destroyed).toBe(true);
  });

  test("handleStopButton does not coerce empty or non-numeric suffix to job id 0", async () => {
    const cancelled: number[] = [];
    for (const customId of ["stop:", "stop:abc", "stop:-1"]) {
      const { interaction } = fakeButtonInteraction(customId);
      await handleStopButton(interaction, {
        ownerId: "owner",
        botUserId: "bot",
        stopPrefix: "stop:",
        cancelQueued: (id) => {
          cancelled.push(id);
          return id === 0;
        },
        jobKeys: new Map([[0, "k0"]]),
        stopRun: () => false,
      });
    }
    expect(cancelled).toEqual([]);
  });
});

describe("src/main/pickup-messages.ts edge cases", () => {
  test("createPickupEditQueue isolates rejecting tasks without unhandled rejections and cleans up map", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      const q = createPickupEditQueue();
      const order: string[] = [];

      const p1 = q.enqueue("same", async () => {
        order.push("t1-start");
        throw new Error("edit boom");
      });
      const p2 = q.enqueue("same", async () => {
        order.push("t2-ran");
      });
      const pOther = q.enqueue("other", async () => {
        order.push("other-ran");
      });

      await expect(p1).rejects.toThrow("edit boom");
      await p2;
      await pOther;
      // Flush microtask queue so cleanup handlers settle
      await Promise.resolve();

      expect(order).toContain("t1-start");
      expect(order).toContain("t2-ran");
      expect(order.indexOf("t1-start")).toBeLessThan(order.indexOf("t2-ran"));
      expect(order).toContain("other-ran");
      expect(q.pendingCount()).toBe(0);
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  test("formatPostResult handles stillOpen-only response and throws when nothing was posted", () => {
    expect(() => formatPostResult({ messages: [], asks: [] }, "hint")).toThrow("nothing was posted");
    const res = formatPostResult(
      {
        messages: [],
        asks: [],
        stillOpen: [{ question: "Proceed?", url: "https://example.test/1" }],
      },
      "use /answer",
    );
    expect(res.id).toBe("");
    expect(res.stillOpenHint).toBe("use /answer");
    expect(res.stillOpen?.length).toBe(1);
  });
});

describe("src/decider-gates.ts and src/main/board-helpers.ts edge cases", () => {
  test("decider-gates handles empty text and non-trading hyphen compounds cleanly", () => {
    expect(contextTradingGateInText("")).toBeNull();
    expect(contextTradingGateInText("We reviewed the open-source read-only docs.")).toBeNull();
    expect(blankEqualDataContractRatios("")).toBe("");
  });

  test("toActionRows handles empty input and splits >5 buttons into rows of 5", () => {
    expect(toActionRows([])).toEqual([]);
    const defs = Array.from({ length: 6 }, (_, idx) => ({
      kind: "custom" as const,
      customId: `btn-${idx}`,
      label: `B${idx}`,
      emoji: "🔹",
      style: "secondary" as const,
    }));
    const rows = toActionRows(defs);
    expect(rows.length).toBe(2);
    expect(rows[0]!.components.length).toBe(5);
    expect(rows[1]!.components.length).toBe(1);
  });
});
