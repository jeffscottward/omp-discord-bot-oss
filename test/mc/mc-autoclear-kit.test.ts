import { expect, test } from "bun:test";
import { join } from "node:path";

// kit/bin/mc-autoclear: the tracker rules (R1-R14) are checked by the script's own pure self-test.
// Card fm-boot-gate (2026-11-02) added R14 (bootGate: a card that waits for the next reboot is not idle; receipts apply).
// Card autoclear-r20-park-during-run: its race cases run main with the real mc, so the self-test takes about 2 s alone.
test("kit mc-autoclear self-test passes", () => {
  const r = Bun.spawnSync(["python3", "-B", join(import.meta.dir, "..", "..", "kit", "bin", "mc-autoclear"), "--test"], {
    env: { ...process.env, OMP_KIT_ENV: "/nonexistent" },
  });
  const out = r.stdout.toString() + r.stderr.toString();
  expect(out).toContain("all tests passed");
  expect(r.exitCode).toBe(0);
}, 60_000); // ~2 s alone, mostly real mc calls; a loaded CI runner is about 6 times slower (card autoclear-late-receipt-unparks)
