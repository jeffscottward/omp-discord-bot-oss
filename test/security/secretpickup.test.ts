import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_AUTH_DROPS_CHANNEL_ID } from "../../src/config.ts";
import { PICKUP_DEFAULT_TTL_MS, PICKUP_MAX_TTL_MS, SecretDrops, SecretPickups, startSecretDropServer } from "../../src/security/secretdrop.ts";
import { buildSecretPickupBody } from "../../scripts/secret-pickup.ts";
import { buildPrompt, TRUSTED_RULES } from "../../src/providers/preamble.ts";

describe("SecretPickups store", () => {
  test("creates token, hides value in status, stays reusable on consume, wipes on clear and TTL expiry", () => {
    const pickups = new SecretPickups();
    const t0 = 1_700_000_000_000;
    const p = pickups.create({ name: "Vertex passkey", value: "SUPER-SECRET-1234", email: "owner@example.com", ttlMs: 120_000 }, t0);
    expect("error" in p).toBe(false);
    if ("error" in p) return;

    const st = pickups.status(p.id, t0);
    expect(st?.state).toBe("waiting");
    expect(st?.email).toBe("owner@example.com");
    expect(st?.chars).toBe(17);
    expect(st?.copies).toBe(0);
    expect("value" in (st as object)).toBe(false);

    const c1 = pickups.consume(p.id, t0 + 1000);
    expect("error" in c1).toBe(false);
    if ("error" in c1) return;
    expect(c1.value).toBe("SUPER-SECRET-1234");
    expect(c1.copies).toBe(1);
    expect(p.value).toBe("SUPER-SECRET-1234");
    expect(p.state).toBe("waiting");
    expect(p.lastCopiedAt).toBe(t0 + 1000);

    const c2 = pickups.consume(p.id, t0 + 2000);
    expect("error" in c2).toBe(false);
    if ("error" in c2) return;
    expect(c2.value).toBe("SUPER-SECRET-1234");
    expect(c2.copies).toBe(2);
    expect(p.state).toBe("waiting");

    const cleared = pickups.clear(p.id, t0 + 3000);
    expect("error" in cleared).toBe(false);
    expect(p.value).toBeNull();
    expect(p.state).toBe("cleared");
    expect(p.clearedAt).toBe(t0 + 3000);

    const c3 = pickups.consume(p.id, t0 + 4000);
    expect("error" in c3 && c3.status).toBe(410);

    const p2 = pickups.create({ name: "Expiring code", value: "EXP-9999", ttlMs: 60_000 }, t0);
    expect("error" in p2).toBe(false);
    if ("error" in p2) return;
    const cExp = pickups.consume(p2.id, t0 + 61_000);
    expect("error" in cExp && cExp.status).toBe(410);
    expect(p2.value).toBeNull();
    expect(p2.state).toBe("expired");
  });

  test("keeps tighter 15-min default TTL and 60-min cap for live in-RAM secrets", () => {
    const pickups = new SecretPickups();
    const t0 = 1_700_000_000_000;
    const def = pickups.create({ name: "Default pickup", value: "RAM-SECRET-1" }, t0);
    expect("error" in def).toBe(false);
    if ("error" in def) return;
    expect(PICKUP_DEFAULT_TTL_MS).toBe(15 * 60_000);
    expect(def.expiresAt - t0).toBe(PICKUP_DEFAULT_TTL_MS);
    expect(pickups.status(def.id, t0 + PICKUP_DEFAULT_TTL_MS)?.state).toBe("waiting");
    const after = pickups.consume(def.id, t0 + PICKUP_DEFAULT_TTL_MS + 1);
    expect("error" in after && after.status).toBe(410);
    expect(def.value).toBeNull();

    const capped = pickups.create({ name: "Long pickup", value: "RAM-SECRET-2", ttlMs: PICKUP_MAX_TTL_MS * 3 }, t0);
    expect("error" in capped).toBe(false);
    if ("error" in capped) return;
    expect(capped.expiresAt - t0).toBe(PICKUP_MAX_TTL_MS);
  });
});

describe("Secret pickup HTTP routes", () => {
  test("serves dark copy page without embedding secret, allows repeat POST /claim, wipes on POST /clear, enforces no-store and tailnet auth", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pickup-test-"));
    const loginFile = join(dir, "login");
    writeFileSync(loginFile, "owner@example.com\n");
    const logs: string[] = [];
    const drops = new SecretDrops(dir);
    const pickups = new SecretPickups();
    const p = pickups.create({ name: "Vertex passkey enrollment code", value: "ENROLL-XYZ-789", email: "owner@example.com", note: "Expires soon" });
    if ("error" in p) throw new Error(p.error);

    let copiedEvents = 0;
    let clearedEvents = 0;
    const srv = startSecretDropServer(
      {
        drops,
        pickups,
        log: (m) => logs.push(m),
        onCopied: () => { copiedEvents += 1; },
        onCleared: () => { clearedEvents += 1; },
      },
      0,
      loginFile,
      () => ["100.64.0.10"],
    );
    const base = `http://127.0.0.1:${srv.port}`;
    const authHeaders = {
      "Tailscale-User-Login": "owner@example.com",
      "X-Forwarded-For": "100.64.0.9",
      Host: "omarchy-rig.example-tailnet.ts.net",
    };

    try {
      // Unauthenticated caller is refused
      const unauth = await fetch(`${base}/secret-drop/pickup/${p.id}`);
      expect(unauth.status).toBe(403);
      expect(unauth.headers.get("cache-control")).toBe("no-store");

      // GET pickup page returns dark UI, email, Copy/Reveal buttons, no-store, and NEVER embeds the secret
      const page = await fetch(`${base}/secret-drop/pickup/${p.id}`, { headers: authHeaders });
      expect(page.status).toBe(200);
      expect(page.headers.get("cache-control")).toBe("no-store");
      const html = await page.text();
      expect(html).toContain("Vertex passkey enrollment code");
      expect(html).toContain("owner@example.com");
      expect(html).toContain("Copy secret");
      expect(html).toContain("Reveal secret");
      expect(html).toContain("Clear now");
      expect(html).not.toContain("ENROLL-XYZ-789");

      // Cross-site POST /claim is refused
      const csrf = await fetch(`${base}/secret-drop/pickup/${p.id}/claim`, {
        method: "POST",
        headers: { ...authHeaders, Origin: "https://evil.example", "Sec-Fetch-Site": "cross-site" },
      });
      expect(csrf.status).toBe(403);

      // Same-origin POST /claim returns secret with no-store and stays reusable
      const claimHeaders = { ...authHeaders, Origin: "https://omarchy-rig.example-tailnet.ts.net", "Sec-Fetch-Site": "same-origin" };
      const claim1 = await fetch(`${base}/secret-drop/pickup/${p.id}/claim`, { method: "POST", headers: claimHeaders });
      expect(claim1.status).toBe(200);
      expect(claim1.headers.get("cache-control")).toBe("no-store");
      const j1 = (await claim1.json()) as { ok: boolean; value: string; chars: number; copies: number };
      expect(j1.ok).toBe(true);
      expect(j1.value).toBe("ENROLL-XYZ-789");
      expect(j1.chars).toBe(14);
      expect(j1.copies).toBe(1);
      expect(copiedEvents).toBe(1);
      expect(clearedEvents).toBe(0);
      expect(logs.join("\n")).not.toContain("ENROLL-XYZ-789");

      // Second POST /claim also succeeds and increments copies
      const claim2 = await fetch(`${base}/secret-drop/pickup/${p.id}/claim`, { method: "POST", headers: claimHeaders });
      expect(claim2.status).toBe(200);
      expect(claim2.headers.get("cache-control")).toBe("no-store");
      const j2 = (await claim2.json()) as { ok: boolean; value: string; chars: number; copies: number };
      expect(j2.ok).toBe(true);
      expect(j2.value).toBe("ENROLL-XYZ-789");
      expect(j2.copies).toBe(2);
      expect(copiedEvents).toBe(2);

      // Subsequent GET still returns 200 Copy page
      const pageAgain = await fetch(`${base}/secret-drop/pickup/${p.id}`, { headers: authHeaders });
      expect(pageAgain.status).toBe(200);
      expect(pageAgain.headers.get("cache-control")).toBe("no-store");

      // POST /clear wipes the secret immediately
      const clr = await fetch(`${base}/secret-drop/pickup/${p.id}/clear`, { method: "POST", headers: claimHeaders });
      expect(clr.status).toBe(200);
      expect(clr.headers.get("cache-control")).toBe("no-store");
      expect(clearedEvents).toBe(1);

      // Post-clear POST /claim and GET return 410
      const claim3 = await fetch(`${base}/secret-drop/pickup/${p.id}/claim`, { method: "POST", headers: claimHeaders });
      expect(claim3.status).toBe(410);
      const pageCleared = await fetch(`${base}/secret-drop/pickup/${p.id}`, { headers: authHeaders });
      expect(pageCleared.status).toBe(410);
      expect(await pageCleared.text()).toContain("Cleared");
    } finally {
      srv.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("scripts/secret-pickup.ts CLI builder", () => {
  test("reads file, defaults to auth-drops channel, rejects missing/empty files", () => {
    const dir = mkdtempSync(join(tmpdir(), "pickup-cli-"));
    const f = join(dir, "code.txt");
    const empty = join(dir, "empty.txt");
    writeFileSync(f, "  ABC-123-CODE\n");
    writeFileSync(empty, "   \n");
    try {
      const b = buildSecretPickupBody(["--file", f, "--name", "Vertex code", "--email", "owner@example.com", "--ttl-min", "10"], {});
      expect(b?.name).toBe("Vertex code");
      expect(b?.value).toBe("ABC-123-CODE");
      expect(b?.email).toBe("owner@example.com");
      expect(b?.ttlMin).toBe(10);
      expect(b?.channel).toBe(DEFAULT_AUTH_DROPS_CHANNEL_ID);

      expect(() => buildSecretPickupBody(["--file", join(dir, "missing.txt"), "--name", "X"], {})).toThrow(/not found/);
      expect(() => buildSecretPickupBody(["--file", empty, "--name", "X"], {})).toThrow(/empty/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("supports --stdin alongside --file, rejects conflicts/empty/invalid args before reading stdin", () => {
    let called = 0;
    const b = buildSecretPickupBody(
      ["--stdin", "--name", "Piped token", "--email", "owner@example.com", "--note", "from script", "--ttl-min", "12", "--card", "secret-pickup-stdin-preamble"],
      { HERDR_PANE_ID: "w1:p2" },
      "/home/u",
      () => {
        called++;
        return "  LINE-ONE\nLINE-TWO  \n";
      },
    );
    expect(called).toBe(1);
    expect(b).toEqual({
      name: "Piped token",
      value: "LINE-ONE\nLINE-TWO",
      email: "owner@example.com",
      note: "from script",
      ttlMin: 12,
      channel: DEFAULT_AUTH_DROPS_CHANNEL_ID,
      pane: "w1:p2",
      card: "secret-pickup-stdin-preamble",
    });

    expect(() => buildSecretPickupBody(["--stdin", "--name", "Empty"], {}, "/home/u", () => "   \n\t ")).toThrow(/stdin is empty/);
    expect(() =>
      buildSecretPickupBody(["--stdin", "--name", "ReadErr"], {}, "/home/u", () => {
        throw new Error("SUPER-SECRET-SHOULD-NOT-LEAK");
      }),
    ).toThrow(/^failed to read stdin$/);

    let shouldNotRun = false;
    const failIfCalled = () => {
      shouldNotRun = true;
      return "secret";
    };
    expect(() => buildSecretPickupBody(["--file", "/tmp/a", "--stdin", "--name", "Both"], {}, "/home/u", failIfCalled)).toThrow(/not both/);
    expect(() => buildSecretPickupBody(["--file", "--stdin", "--name", "Both2"], {}, "/home/u", failIfCalled)).toThrow(/not both/);
    expect(buildSecretPickupBody(["--stdin"], {}, "/home/u", failIfCalled)).toBeNull();
    expect(buildSecretPickupBody(["--name", "MissingSource"], {}, "/home/u", failIfCalled)).toBeNull();
    expect(buildSecretPickupBody(["--stdin", "--name", "HelpMe", "--help"], {}, "/home/u", failIfCalled)).toBeNull();
    expect(buildSecretPickupBody(["--stdin", "--name", "HelpMe", "-h"], {}, "/home/u", failIfCalled)).toBeNull();
    expect(() => buildSecretPickupBody(["--stdin", "--name", "BadTtl", "--ttl-min", "0"], {}, "/home/u", failIfCalled)).toThrow(/positive number/);
    expect(() => buildSecretPickupBody(["--stdin", "--name", "Key", "--ttl-min"], {}, "/home/u", failIfCalled)).toThrow(/missing value for --ttl-min/);
    expect(() => buildSecretPickupBody(["--file", "/tmp/a", "--name", "Key", "--email", "--stdin"], {}, "/home/u", failIfCalled)).toThrow(/missing value for --email/);
    expect(() => buildSecretPickupBody(["--stdin", "--name", "--email", "a@b.com"], {}, "/home/u", failIfCalled)).toThrow(/missing value for --name/);
    expect(() => buildSecretPickupBody(["--stdin", "--name", "Key", "--ttl", "5"], {}, "/home/u", failIfCalled)).toThrow(/unknown option: --ttl/);
    expect(() => buildSecretPickupBody(["--file=/tmp/a", "--stdin", "--name", "Key"], {}, "/home/u", failIfCalled)).toThrow(/space-separated syntax: --file/);
    expect(() => buildSecretPickupBody(["--value=SECRET-SHOULD-NOT-LEAK", "--stdin", "--name", "Key"], {}, "/home/u", failIfCalled)).toThrow(/^unknown option: --value$/);
    expect(() => buildSecretPickupBody(["--stdin", "--name", "Key", "SECRET-POSITIONAL-VALUE"], {}, "/home/u", failIfCalled)).toThrow(/^unexpected positional argument$/);
    expect(shouldNotRun).toBe(false);
  });

  test("CLI subprocess pipes --stdin to loopback POST /secret-pickup without leaking secret to stdout/stderr", async () => {
    const script = join(import.meta.dir, "..", "..", "scripts", "secret-pickup.ts");
    const received: unknown[] = [];
    let failNext = false;
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        if (req.method === "POST" && url.pathname === "/secret-pickup") {
          received.push(await req.json());
          if (failNext) return Response.json({ ok: false, error: "simulated reject" }, { status: 400 });
          return Response.json({
            ok: true,
            id: "pickup-test-id",
            url: "https://omarchy-rig.example-tailnet.ts.net/secret-drop/pickup/pickup-test-id",
            expiresAt: 1_700_000_900_000,
            message: "https://discord.com/channels/1/2/3",
          });
        }
        return new Response("not found", { status: 404 });
      },
    });
    const secret = "TOP-SECRET-PIPED-VALUE-987654";
    const runCli = async (cliArgs: string[], stdinText: string) => {
      const env = { ...process.env, HERDR_PANE_ID: "", OMP_AUTH_DROPS_CHANNEL_ID: "", OMP_BOT_HTTP_PORT: String(server.port) };
      const proc = Bun.spawn(["bun", script, ...cliArgs], {
        env,
        stdin: new Blob([stdinText]),
        stdout: "pipe",
        stderr: "pipe",
      });
      const [exitCode, stdout, stderr] = await Promise.all([
        proc.exited,
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
      ]);
      return { exitCode, stdout, stderr };
    };
    try {
      const ok = await runCli(["--stdin", "--name", "Piped code", "--note", "from pipe"], `  ${secret}\n`);
      expect(ok.exitCode).toBe(0);
      expect(ok.stderr).toBe("");
      expect(ok.stdout).not.toContain(secret);
      expect(JSON.parse(ok.stdout)).toEqual({
        id: "pickup-test-id",
        url: "https://omarchy-rig.example-tailnet.ts.net/secret-drop/pickup/pickup-test-id",
        expiresAt: 1_700_000_900_000,
        message: "https://discord.com/channels/1/2/3",
        close: `bun ${script} --close pickup-test-id`,
      });
      expect(received).toHaveLength(1);
      expect(received[0]).toEqual({
        name: "Piped code",
        value: secret,
        note: "from pipe",
        channel: DEFAULT_AUTH_DROPS_CHANNEL_ID,
      });

      failNext = true;
      const rejected = await runCli(["--stdin", "--name", "Piped code"], `${secret}\n`);
      expect(rejected.exitCode).toBe(1);
      expect(rejected.stdout).not.toContain(secret);
      expect(rejected.stderr).not.toContain(secret);
      expect(rejected.stderr).toContain("simulated reject");

      const empty = await runCli(["--stdin", "--name", "Empty"], "   \n");
      expect(empty.exitCode).toBe(2);
      expect(empty.stderr).toContain("stdin is empty");

      const both = await runCli(["--file", "/tmp/unused", "--stdin", "--name", "Both"], "");
      expect(both.exitCode).toBe(2);
      expect(both.stderr).toContain("use --file or --stdin, not both");

      const help = await runCli(["--stdin", "--name", "Key", "--help"], "");
      expect(help.exitCode).toBe(0);
      expect(help.stdout).toContain("Usage: secret-pickup");
      expect(help.stderr).toBe("");

      const pos = await runCli(["--stdin", "--name", "Key", secret], "");
      expect(pos.exitCode).toBe(2);
      expect(pos.stderr).toContain("unexpected positional argument");
      expect(pos.stderr).not.toContain(secret);
      expect(pos.stdout).not.toContain(secret);
    } finally {
      server.stop(true);
    }
  });
});

describe("preamble secret-pickup bridge rule", () => {
  test("places secret-pickup.ts right beside secret-drop.ts with full live path, --stdin, TTL/Clear note, and 🔐-auth-drops link", () => {
    const dropIdx = TRUSTED_RULES.findIndex((r) => r.includes("~/.local/share/omp-discord-bot-live/current/scripts/secret-drop.ts"));
    const pickupIdx = TRUSTED_RULES.findIndex((r) => r.includes("~/.local/share/omp-discord-bot-live/current/scripts/secret-pickup.ts"));
    expect(dropIdx).toBeGreaterThanOrEqual(0);
    expect(pickupIdx).toBe(dropIdx + 1);

    const prompt = buildPrompt(
      {
        source: { kind: "owner", authorId: "123" },
        content: "hi",
        threadUrl: "https://discord.com/channels/1/2",
        where: "#test",
        followUp: false,
        ownerInVoice: false,
      },
      true,
    );
    expect(prompt).toContain("bun ~/.local/share/omp-discord-bot-live/current/scripts/secret-pickup.ts");
    expect(prompt).toContain("--stdin");
    expect(prompt).toContain("TTL expiry or explicit Clear");
    expect(prompt).toContain("<#1450000001090519040>");
    expect(prompt).toContain("🔐-auth-drops");
  });
});
