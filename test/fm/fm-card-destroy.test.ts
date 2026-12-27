import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { cardDestroyRefusal, startShortcutServer } from "../../src/security/shortcut.ts";
import { buildPrompt } from "../../src/providers/preamble.ts";

const FM_BIN = join(import.meta.dir, "..", "..", "kit", "bin", "fm");

describe("fm destroy CLI", () => {
  test("tests never use the live fm-spawn state (its slots.lock can be held for minutes)", () => {
    const state = process.env.FM_SPAWN_STATE ?? "";
    expect(state.startsWith(tmpdir())).toBe(true);
    expect(state).not.toBe(join(homedir(), ".local", "state", "fm-spawn"));
  });
  test("refuses without --yes, supports --dry-run, and completely destroys card + artifacts + links", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fm-destroy-test-"));
    try {
      const itemsPath = join(dir, "items.json");
      mkdirSync(join(dir, "tasks"), { recursive: true });
      mkdirSync(join(dir, "receipts"), { recursive: true });
      mkdirSync(join(dir, "unblock"), { recursive: true });
      writeFileSync(join(dir, "tasks", "target-card.md"), "# Task\n");
      writeFileSync(join(dir, "tasks", "target-card-sibling.md"), "# Sibling card task\n");
      writeFileSync(join(dir, "receipts", "target-card.json"), '{"result":"blocked"}\n');
      writeFileSync(join(dir, "unblock", "target-card.html"), "<html></html>\n");

      writeFileSync(
        itemsPath,
        JSON.stringify({
          updated: "2026-12-05 10:00 EST",
          items: [
            { id: "target-card", s: "planned", area: "general", t: "Target to destroy", stack: "meta-dev" },
            {
              id: "dependent-card",
              s: "blocked",
              area: "general",
              t: "Waits on target",
              blockedBy: ["target-card"],
              blocks: ["target-card"],
              n: "Waiting [blocked by target-card]",
            },
          ],
        }),
      );

      const env = {
        ...process.env,
        FM_ITEMS: itemsPath,
        FM_NO_BOT: "1",
        FM_NO_JOB_STOP: "1",
        FM_NO_WORKTREE_CLEAN: "1",
        FM_NO_REFRESH: "1",
      };

      // 1. Refuses without --yes
      const pNoYes = Bun.spawnSync([FM_BIN, "destroy", "target-card"], { env });
      expect(pNoYes.exitCode).toBe(2);

      // 2. Dry-run previews without mutating
      const pDry = Bun.spawnSync([FM_BIN, "destroy", "target-card", "--dry-run", "--json"], { env });
      expect(pDry.exitCode).toBe(0);
      const dryJson = JSON.parse(pDry.stdout.toString());
      expect(dryJson.ok).toBe(true);
      expect(dryJson.dryRun).toBe(true);
      expect(dryJson.cleaned.unlinked).toEqual(["dependent-card"]);
      expect(dryJson.cleaned.artifacts.length).toBe(3);
      expect(JSON.parse(readFileSync(itemsPath, "utf8")).items.length).toBe(2);

      // 3. Real destroy with --yes
      const pYes = Bun.spawnSync([FM_BIN, "destroy", "target-card", "--yes", "--json", "--reason", "No longer needed"], { env });
      expect(pYes.exitCode).toBe(0);
      const yesJson = JSON.parse(pYes.stdout.toString());
      expect(yesJson.ok).toBe(true);
      expect(yesJson.card).toBe("target-card");
      expect(yesJson.cleaned.unlinked).toEqual(["dependent-card"]);
      expect(yesJson.cleaned.artifacts.length).toBe(3);

      // Verify items.json updated and dependent unlinked
      const after = JSON.parse(readFileSync(itemsPath, "utf8"));
      expect(after.items.length).toBe(1);
      expect(after.items[0].id).toBe("dependent-card");
      expect(after.items[0].blockedBy).toBeUndefined();
      expect(after.items[0].blocks).toBeUndefined();
      expect(after.items[0].n).toBe("Waiting");
      expect(existsSync(join(dir, "tasks", "target-card-sibling.md"))).toBe(true);

      // Verify artifacts removed
      expect(existsSync(join(dir, "tasks", "target-card.md"))).toBe(false);
      expect(existsSync(join(dir, "receipts", "target-card.json"))).toBe(false);
      expect(existsSync(join(dir, "unblock", "target-card.html"))).toBe(false);

      // Verify destroyed.jsonl audit record
      const logLines = readFileSync(join(dir, "destroyed.jsonl"), "utf8").trim().split("\n");
      expect(logLines.length).toBe(1);
      const rec = JSON.parse(logLines[0]!);
      expect(rec.id).toBe("target-card");
      expect(rec.reason).toBe("No longer needed");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("POST /firstmate/card-destroy security & handler", () => {
  test("cardDestroyRefusal validates action header, JSON content-type, and origin", () => {
    const okReq = new Request("https://omarchy-rig.ts.net/firstmate/card-destroy", {
      method: "POST",
      headers: {
        "x-fm-action": "card-destroy",
        "content-type": "application/json",
        origin: "https://omarchy-rig.ts.net",
        host: "omarchy-rig.ts.net",
      },
    });
    expect(cardDestroyRefusal(okReq)).toBeNull();

    const noAction = new Request("https://omarchy-rig.ts.net/firstmate/card-destroy", {
      method: "POST",
      headers: { "content-type": "application/json", host: "omarchy-rig.ts.net" },
    });
    expect(cardDestroyRefusal(noAction)).toBe("Missing action header.");

    const wrongOrigin = new Request("https://omarchy-rig.ts.net/firstmate/card-destroy", {
      method: "POST",
      headers: {
        "x-fm-action": "card-destroy",
        "content-type": "application/json",
        origin: "https://evil.example",
        host: "omarchy-rig.ts.net",
      },
    });
    expect(cardDestroyRefusal(wrongOrigin)).toBe("Wrong origin.");
  });

  test("server enforces owner login, validates card ID, and calls cardDestroy", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sc-destroy-"));
    const loginFile = join(dir, "login");
    writeFileSync(loginFile, "owner@example.com\n");
    const calls: Array<{ card: string; reason?: string }> = [];
    const srv = startShortcutServer(
      {
        submit: async () => ({ position: 1 }),
        log: () => {},
        cardDestroy: async (card, reason) => {
          calls.push({ card, reason });
          return { ok: true, card, title: "Test card", message: `Destroyed ${card}` };
        },
      },
      0,
      join(dir, "key"),
      join(dir, "setup"),
      loginFile,
      () => ["100.64.0.1"],
    );
    try {
      const base = `http://127.0.0.1:${srv.port}`;
      // Missing action header -> 403
      const r403 = await fetch(`${base}/firstmate/card-destroy`, {
        method: "POST",
        headers: {
          "Tailscale-User-Login": "owner@example.com",
          "X-Forwarded-For": "100.64.0.2",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ card: "valid-card" }),
      });
      expect(r403.status).toBe(403);

      // Invalid card ID -> 400
      const r400 = await fetch(`${base}/firstmate/card-destroy`, {
        method: "POST",
        headers: {
          "Tailscale-User-Login": "owner@example.com",
          "X-Forwarded-For": "100.64.0.2",
          "Content-Type": "application/json",
          "X-FM-Action": "card-destroy",
        },
        body: JSON.stringify({ card: "../bad;rm -rf" }),
      });
      expect(r400.status).toBe(400);

      // Valid request -> 200
      const r200 = await fetch(`${base}/firstmate/card-destroy`, {
        method: "POST",
        headers: {
          "Tailscale-User-Login": "owner@example.com",
          "X-Forwarded-For": "100.64.0.2",
          "Content-Type": "application/json",
          "X-FM-Action": "card-destroy",
        },
        body: JSON.stringify({ card: "e2e-destroy-probe", reason: "test" }),
      });
      expect(r200.status).toBe(200);
      const body = (await r200.json()) as { ok: boolean; card: string };
      expect(body.ok).toBe(true);
      expect(body.card).toBe("e2e-destroy-probe");
      expect(calls).toEqual([{ card: "e2e-destroy-probe", reason: "test" }]);
    } finally {
      srv.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("voice and chat auto-destroy preamble rule", () => {
  test("buildPrompt includes automatic fm destroy rule", () => {
    const prompt = buildPrompt({
      content: "destroy that card",
      where: "#rig-github-firstmate",
      threadUrl: "https://discord.com/channels/1/2",
      followUp: false,
      source: { kind: "owner", authorId: "123" },
      ownerInVoice: true,
    });
    expect(prompt).toContain("fm destroy <id> --yes");
  });
});
