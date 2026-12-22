import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { CONFIG, DEFAULT_AUTH_DROPS_CHANNEL_ID, resolveAuthDropsChannelId } from "../../src/config.ts";
import { buildPrompt } from "../../src/providers/preamble.ts";
import { buildSecretDropBody, parseWaitFlag } from "../../scripts/secret-drop.ts";

describe("auth-drops default channel (standing rule 2026-11-24)", () => {
  test("DEFAULT_AUTH_DROPS_CHANNEL_ID is 🔐-auth-drops (1450000001056964608)", () => {
    expect(DEFAULT_AUTH_DROPS_CHANNEL_ID).toBe("1450000001056964608");
  });

  test("resolveAuthDropsChannelId falls back to default and honors config/env overrides", () => {
    expect(resolveAuthDropsChannelId({}, { authDropsChannelId: "" })).toBe("1450000001056964608");
    expect(resolveAuthDropsChannelId({}, { authDropsChannelId: "999999999999999999" })).toBe("999999999999999999");
    expect(
      resolveAuthDropsChannelId({ OMP_AUTH_DROPS_CHANNEL_ID: "888888888888888888" }, { authDropsChannelId: "999999999999999999" }),
    ).toBe("888888888888888888");
  });

  test("CONFIG.keepChannelIds always protects 🔐-auth-drops from channel-cleanup", () => {
    expect(CONFIG.keepChannelIds).toContain("1450000001056964608");
  });

  test("scripts/secret-drop.ts defaults channel to 1450000001056964608 and allows overrides", () => {
    const def = buildSecretDropBody(["--name", "API key", "--dest", "~/.config/app/key"], {}, "/home/u");
    expect(def).toEqual({
      name: "API key",
      dest: "/home/u/.config/app/key",
      overwrite: false,
      channel: "1450000001056964608",
    });

    const envOverride = buildSecretDropBody(
      ["--name", "API key", "--dest", "~/.config/app/key"],
      { OMP_AUTH_DROPS_CHANNEL_ID: "123456789012345678" },
      "/home/u",
    );
    expect(envOverride?.channel).toBe("123456789012345678");

    const cliOverride = buildSecretDropBody(
      ["--name", "API key", "--dest", "~/.config/app/key", "--channel", "custom-ch", "--overwrite", "--ttl-min", "20"],
      {},
      "/home/u",
    );
    expect(cliOverride).toEqual({
      name: "API key",
      dest: "/home/u/.config/app/key",
      overwrite: true,
      channel: "custom-ch",
      ttlMin: 20,
    });
  });

  test("bridge prompt instructs agents to post secret-drop forms and auth prompts in 🔐-auth-drops in both trusted and untrusted modes", () => {
    const input = {
      content: "hello",
      source: { kind: "owner" as const, authorId: "123" },
      followUp: false,
      threadUrl: "https://discord.com/channels/1/2/3",
      where: "#test",
    };
    for (const trustedMode of [true, false]) {
      const prompt = buildPrompt(input, trustedMode);
      expect(prompt).toContain("<#1450000001056964608>");
      expect(prompt).toContain("🔐-auth-drops");
    }
  });

  test("scripts/purge-archive.py protects 1450000001056964608 in its keep set", () => {
    const src = readFileSync(join(import.meta.dir, "..", "..", "scripts", "purge-archive.py"), "utf8");
    expect(src).toContain('DEFAULT_AUTH_DROPS_CHANNEL_ID = "1450000001056964608"');
    expect(src).toContain('keep = set(cfg.get("keepChannelIds", [])) | {DEFAULT_AUTH_DROPS_CHANNEL_ID}');
  });

  test("parseWaitFlag defaults non-blocking, allows --no-wait no-op, opts in with --wait, rejects both", () => {
    expect(parseWaitFlag(["--name", "K", "--dest", "~/.config/k"])).toBe(false);
    expect(parseWaitFlag(["--name", "K", "--dest", "~/.config/k", "--no-wait"])).toBe(false);
    expect(parseWaitFlag(["--name", "K", "--dest", "~/.config/k", "--wait"])).toBe(true);
    expect(parseWaitFlag(["--wait", "--no-wait"])).toEqual({ error: "use --wait or --no-wait, not both" });
  });

  test("scripts/secret-drop.ts exits 0 immediately by default without polling GET /secret-drop/<id>", async () => {
    const script = join(import.meta.dir, "..", "..", "scripts", "secret-drop.ts");
    const calls: string[] = [];
    const srv = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        calls.push(`${req.method} ${url.pathname}`);
        if (req.method === "POST" && url.pathname === "/secret-drop") {
          return Response.json({
            ok: true,
            id: "drop-test-12345678901234567890",
            expiresAt: Date.now() + 60 * 60_000,
            message: "https://discord.com/channels/1/2/3",
          });
        }
        return Response.json({ state: "waiting" });
      },
    });
    const runCli = async (cliArgs: string[]) => {
      const p = Bun.spawn([process.execPath, script, ...cliArgs], {
        env: { ...process.env, OMP_BOT_HTTP_PORT: String(srv.port) },
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(p.stdout).text(),
        new Response(p.stderr).text(),
        p.exited,
      ]);
      return { stdout, stderr, exitCode };
    };
    try {
      const def = await runCli(["--name", "Test Key", "--dest", "~/.config/app/key"]);
      expect(def.exitCode).toBe(0);
      expect(def.stdout).toContain('🔐 Button posted for "Test Key"');
      expect(def.stdout).toContain(`Check later: GET 127.0.0.1:${srv.port}/secret-drop/drop-test-12345678901234567890`);
      expect(calls).toEqual(["POST /secret-drop"]);

      const noWait = await runCli(["--name", "Test Key", "--dest", "~/.config/app/key", "--no-wait"]);
      expect(noWait.exitCode).toBe(0);
      expect(calls).toEqual(["POST /secret-drop", "POST /secret-drop"]);

      const conflict = await runCli(["--wait", "--no-wait"]);
      expect(conflict.exitCode).toBe(2);
      expect(conflict.stderr).toContain("use --wait or --no-wait, not both");

      const help = await runCli(["--help"]);
      expect(help.exitCode).toBe(0);
      expect(help.stdout).toContain("[--ttl-min 60] [--wait] [--no-wait]");
    } finally {
      srv.stop(true);
    }
  });

  test("preamble and task-template document 60-min default TTL, immediate return, and no --wait in Discord turns", () => {
    const prompt = buildPrompt(
      {
        content: "hello",
        source: { kind: "owner", authorId: "123" },
        followUp: false,
        threadUrl: "https://discord.com/channels/1/2/3",
        where: "#test",
      },
      true,
    );
    expect(prompt).toContain("60 min TTL");
    expect(prompt).toContain("returns immediately");
    expect(prompt).toContain("never pass `--wait` inside a Discord turn");

    const tpl = readFileSync(join(import.meta.dir, "..", "..", "kit", "dashboard", "docs", "task-template.md"), "utf8");
    expect(tpl).toContain("60 min default TTL");
    expect(tpl).toContain("returns immediately");
    expect(tpl).toContain("never pass `--wait` inside a Discord turn");
  });
});
