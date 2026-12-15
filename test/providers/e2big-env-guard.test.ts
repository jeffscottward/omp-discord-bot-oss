import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";

// Static import would execute top-level `runGuard()` before `OMP_E2BIG_ENV_GUARD_DISABLE = "1"` is set,
// mutating the test runner's live `process.env`; dynamic import is required to control module-load order.
process.env.OMP_E2BIG_ENV_GUARD_DISABLE = "1";

const guardMod = await import("../../kit/omp-extensions/e2big-env-guard.ts");
const {
  MAX_ENV_ENTRY_BYTES,
  MAX_ENV_TOTAL_BYTES,
  PROTECTED_ENV_EXACT,
  PROTECTED_ENV_PREFIXES,
  scrubOversizedEnv,
} = guardMod;

describe("e2big-env-guard", () => {
  it("removes single entries at or above MAX_ENV_ENTRY_BYTES while keeping normal vars", () => {
    const env: Record<string, string | undefined> = {
      PATH: "/usr/bin:/bin",
      NORMAL_VAR: "hello",
      EXAMPLE_ORG_SIGNATURE_BASE64: "A".repeat(380_714),
      EXAMPLE_ORG_INITIALS_BASE64: "B".repeat(168_618),
      UNDEF_VAR: undefined,
    };

    const res = scrubOversizedEnv(env, { syncNativeEnviron: false });
    expect(res.removed.map((r) => r.key).sort()).toEqual([
      "EXAMPLE_ORG_INITIALS_BASE64",
      "EXAMPLE_ORG_SIGNATURE_BASE64",
    ]);
    expect(res.removed.every((r) => r.reason === "entry_limit")).toBe(true);
    expect(env.EXAMPLE_ORG_SIGNATURE_BASE64).toBeUndefined();
    expect(env.EXAMPLE_ORG_INITIALS_BASE64).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin:/bin");
    expect(env.NORMAL_VAR).toBe("hello");
    expect(res.totalBytesAfter).toBeLessThan(res.totalBytesBefore);
  });

  it("counts UTF-8 multibyte byte length (not JS string .length) for MAX_ENV_ENTRY_BYTES", () => {
    // 4-byte emoji: 35,000 chars = 140,000 UTF-8 bytes >= 122,880 B even though .length < 122,880
    const env: Record<string, string | undefined> = {
      EMOJI_BLOB: "🚀".repeat(35_000),
      SMALL_ASCII: "x".repeat(100),
    };
    const res = scrubOversizedEnv(env, { syncNativeEnviron: false });
    expect(res.removed).toHaveLength(1);
    expect(res.removed[0]?.key).toBe("EMOJI_BLOB");
    expect(res.removed[0]?.bytes).toBe(Buffer.byteLength("EMOJI_BLOB", "utf8") + 1 + 140_000 + 1);
    expect(env.EMOJI_BLOB).toBeUndefined();
    expect(env.SMALL_ASCII).toBe("x".repeat(100));
  });

  it("enforces MAX_ENV_TOTAL_BYTES deterministically (bytes DESC, key ASC) and protects sandbox/core vars", () => {
    const env: Record<string, string | undefined> = {
      PATH: "/usr/bin",
      PI_PROXY: "http://127.0.0.1:9999",
      HTTP_PROXY: "http://127.0.0.1:9999",
      GIT_SSH_COMMAND: "false",
      RSYNC_RSH: "false",
      OMP_TEST_KEEP: "k".repeat(4_000),
      Z_BIG: "z".repeat(4_000),
      A_BIG: "a".repeat(4_000),
      M_MED: "m".repeat(2_000),
      TINY: "1",
    };

    // Pass 1 keeps all (< 10 KiB); Pass 2 budget forces pruning A_BIG then Z_BIG while protecting OMP_*/proxy/git vars
    const res = scrubOversizedEnv(env, {
      maxEntryBytes: 10_000,
      maxTotalBytes: 6_500,
      syncNativeEnviron: false,
    });
    expect(res.removed.map((r) => r.key)).toEqual(["A_BIG", "Z_BIG"]);
    expect(res.removed.every((r) => r.reason === "total_limit")).toBe(true);
    expect(env.PATH).toBe("/usr/bin");
    expect(env.PI_PROXY).toBe("http://127.0.0.1:9999");
    expect(env.HTTP_PROXY).toBe("http://127.0.0.1:9999");
    expect(env.GIT_SSH_COMMAND).toBe("false");
    expect(env.RSYNC_RSH).toBe("false");
    expect(env.OMP_TEST_KEEP).toBe("k".repeat(4_000));
    expect(env.M_MED).toBe("m".repeat(2_000));
    expect(env.TINY).toBe("1");
    expect(res.totalBytesAfter).toBeLessThanOrEqual(6_500);
  });

  it("terminates cleanly when protected keys alone exceed maxTotalBytes", () => {
    const env: Record<string, string | undefined> = {
      PATH: "p".repeat(2_000),
      PI_CONFIG_FILES: "c".repeat(2_000),
    };
    const res = scrubOversizedEnv(env, {
      maxEntryBytes: 10_000,
      maxTotalBytes: 1_000,
      syncNativeEnviron: false,
    });
    expect(res.removed).toEqual([]);
    expect(env.PATH).toBe("p".repeat(2_000));
    expect(env.PI_CONFIG_FILES).toBe("c".repeat(2_000));
  });

  it("is idempotent on repeated calls and exports expected defaults", () => {
    expect(MAX_ENV_ENTRY_BYTES).toBe(122_880);
    expect(MAX_ENV_TOTAL_BYTES).toBe(524_288);
    expect(PROTECTED_ENV_EXACT.has("GIT_SSH_COMMAND")).toBe(true);
    expect(PROTECTED_ENV_EXACT.has("HTTP_PROXY")).toBe(true);
    expect(PROTECTED_ENV_PREFIXES).toContain("PI_");

    const env: Record<string, string | undefined> = { BIG: "x".repeat(MAX_ENV_ENTRY_BYTES) };
    const first = scrubOversizedEnv(env, { syncNativeEnviron: false });
    const second = scrubOversizedEnv(env, { syncNativeEnviron: false });
    expect(first.removed).toHaveLength(1);
    expect(second.removed).toHaveLength(0);
  });

  it("registers an eager-pin message renderer and session_start hook in default export", () => {
    const renderers: string[] = [];
    const events: string[] = [];
    guardMod.default({
      registerMessageRenderer: (type: string) => {
        renderers.push(type);
      },
      on: (event: string) => {
        events.push(event);
      },
    });
    expect(renderers).toEqual(["e2big-env-guard-eager-pin"]);
    expect(events).toEqual(["session_start"]);
  });

  it("scrubs oversized JS-loaded process.env on module load in a real Bun subprocess and stays silent", () => {
    const extPath = resolve(import.meta.dir, "../../kit/omp-extensions/e2big-env-guard.ts");
    const script = `
      process.env.FAKE_DOTENV_HUGE = "X".repeat(200000);
      await import(${JSON.stringify(extPath)});
      const ok = process.env.FAKE_DOTENV_HUGE === undefined;
      const spawned = Bun.spawnSync(["/bin/true"], { env: { ...Bun.env } });
      process.stdout.write(JSON.stringify({ ok, exitCode: spawned.exitCode }));
    `;
    const r = spawnSync("bun", ["-e", script], {
      encoding: "utf8",
      env: { ...process.env, OMP_E2BIG_ENV_GUARD_DISABLE: undefined },
    });
    expect(r.status).toBe(0);
    expect(r.stderr).toBe("");
    expect(JSON.parse(r.stdout)).toEqual({ ok: true, exitCode: 0 });
  });
});
