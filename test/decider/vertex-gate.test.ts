import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { isArmingCard, type QueueCardLike } from "../../src/board/queuestatus.ts";
import { hasSensitiveToken, vertexGateHit } from "../../src/ask/vertex-gate.ts";

const CORPUS_PATH = join(import.meta.dir, "..", "..", "config", "vertex-arm-gate-corpus.json");

type CorpusCase = {
  id: string;
  cardId?: string;
  stack?: string;
  area?: string;
  risk?: string;
  t?: string;
  action?: string;
  n?: string;
  expectBlocked: boolean;
};

describe("shared Vertex arming gate corpus (Py/TS parity + ReDoS)", () => {
  const corpus = JSON.parse(readFileSync(CORPUS_PATH, "utf8")) as { cases: CorpusCase[] };

  test("matches every case in config/vertex-arm-gate-corpus.json", () => {
    expect(corpus.cases.length).toBeGreaterThanOrEqual(70);
    for (const c of corpus.cases) {
      const card: QueueCardLike = {
        id: c.cardId ?? c.id,
        stack: c.stack,
        area: c.area,
        risk: c.risk,
        t: c.t,
        action: c.action,
        n: c.n,
      };
      const got = isArmingCard(card);
      if (got !== c.expectBlocked) {
        throw new Error(`case ${c.id} (${JSON.stringify(c.t)}): got ${got}, expected ${c.expectBlocked}`);
      }
    }
  });

  test("200 KB adversarial whitespace payload finishes in < 50 ms (no ReDoS)", () => {
    const payload = (" ".repeat(200) + "\n").repeat(1000) + "Vertex UI: show armed status pill on strategy header";
    const t0 = performance.now();
    const hit = vertexGateHit(payload);
    const elapsedMs = performance.now() - t0;
    expect(hit).toBeNull();
    expect(elapsedMs).toBeLessThan(50);
  });

  test("200 KB single-line space/token adversarial payloads stay linear (no ReDoS)", () => {
    const cases: Array<[string, boolean]> = [
      ["take " + " ".repeat(200_000) + "live", true],
      ["a".repeat(200_000), false],
      ["arm ".repeat(20_000), true],
      [" ".repeat(200_000) + "Vertex UI: show armed status pill", false],
      ["execution delay ".repeat(10_000), false],
      ["trade concentration ".repeat(10_000), false],
      ["Update " + "trade concentration ".repeat(10_000), false],
    ];
    for (const [payload, wantHit] of cases) {
      const t0 = performance.now();
      const hit = vertexGateHit(payload);
      const elapsedMs = performance.now() - t0;
      expect(hit !== null).toBe(wantHit);
      expect(elapsedMs).toBeLessThan(250);
    }
  });

  test("raw hasSensitiveToken stays linear on 200 KB uncollapsed whitespace", () => {
    const cases: Array<[string, boolean]> = [
      ["Update trade" + " ".repeat(200_000) + "concentration" + " ".repeat(200_000) + "audit", false],
      ["Update trade concentration" + " ".repeat(200_000) + "x", false],
      ["Update trade concentration" + " ".repeat(200_000) + "cap", true],
      ["Update trade concentration to" + " ".repeat(200_000) + "x", false],
      ["Update trade concentration -" + " ".repeat(200_000) + "x", false],
    ];
    for (const [payload, wantHit] of cases) {
      const t0 = performance.now();
      const got = hasSensitiveToken(payload);
      const elapsedMs = performance.now() - t0;
      expect(got).toBe(wantHit);
      expect(elapsedMs).toBeLessThan(250);
    }
  });
});
