// Card vertex-overlay-redeem-keys (2026-11-13): OMP 18.18 split claudeResets.autoRedeem into per-kind keys.
// The Vertex overlay must set every claudeResets.autoRedeem* key to "yes", or Vertex jobs stall on the
// "Spend a saved Claude rate-limit reset?" prompt. This checks a pinned key list and, when an OMP binary is
// installed, every autoRedeem* key that binary knows.
import { describe, expect, test } from "bun:test";
import { readFileSync, statSync } from "node:fs";
import { VERTEX_OVERLAY } from "../../src/providers/models";

const KNOWN_KEYS = ["autoRedeem", "autoRedeem5h", "autoRedeemWeekly", "autoRedeemFable"];

const overlay = () => Bun.YAML.parse(readFileSync(VERTEX_OVERLAY, "utf8")) as { claudeResets?: Record<string, unknown> };

/** Real OMP binary path, through a mise shim when needed; null when none is installed (CI). */
const ompBinary = (): string | null => {
  let path = Bun.which("omp");
  if (path && statSync(path).size < 1_000_000) {
    const r = Bun.spawnSync(["mise", "which", "omp"], { stderr: "ignore" });
    path = r.exitCode === 0 ? r.stdout.toString().trim() || null : null;
  }
  return path && statSync(path).size >= 1_000_000 ? path : null;
};

describe("vertex overlay saved-reset keys", () => {
  test("sets every pinned claudeResets.autoRedeem* key to yes", () => {
    const resets = overlay().claudeResets ?? {};
    for (const key of KNOWN_KEYS) expect([key, resets[key]]).toEqual([key, "yes"]);
  });

  test("covers every claudeResets.autoRedeem* key the installed OMP knows", () => {
    const bin = ompBinary();
    if (!bin) return; // no OMP in CI; the pinned list above still runs
    const text = readFileSync(bin).toString("latin1");
    const keys = new Set([...text.matchAll(/claudeResets\.(autoRedeem[A-Za-z0-9]*)/g)].map((m) => m[1] ?? ""));
    expect(keys.size).toBeGreaterThan(0);
    const resets = overlay().claudeResets ?? {};
    for (const key of keys) expect([key, resets[key]]).toEqual([key, "yes"]);
  });
});
