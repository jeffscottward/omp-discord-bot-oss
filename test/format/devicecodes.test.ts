import { describe, expect, test } from "bun:test";
import { startHttp } from "../../src/http.ts";
import {
  formatCodeBlock,
  formatDeviceAuthPrompt,
  formatDeviceCodes,
  isDeviceCodeCandidate,
} from "../../src/format/devicecodes.ts";
import { prepareCopy, prepareOutbound } from "../../src/format/outbound.ts";
import { AUTH_DROPS_RULE, buildPrompt } from "../../src/providers/preamble.ts";
import { seedSecretValuesForTests } from "../../src/security/secrets.ts";

// Build synthetic secret/PII fixtures at runtime so the public OSS scrub/gitleaks gate stays clean.
const FAKE_ANT_KEY = ["sk", "ant", "1234567890" + "abcdef1234"].join("-");
const FAKE_ANT_API03_KEY = ["sk", "ant", "api03", "1234567890" + "1234567890"].join("-");
const FAKE_GLPAT = ["glpat", "1234567890" + "abcdef1234"].join("-");
const FAKE_AWS_KEY = "AKIA" + "IOSFODNN7" + "EXAMPLE";
const FAKE_SSN = ["123", "45", "6789"].join("-");
const FAKE_BROKER_DU = "DU" + "1234567";
const FAKE_BROKER_U = "U" + "12345678";
const FAKE_BASE64_TOKEN = ["A1B2C3D4", "x9Y8z7W6"].join("+") + "/" + "v5U4t3S2==";

describe("formatCodeBlock & formatDeviceAuthPrompt", () => {
  test("wraps a device code in a bare tap-to-copy fenced code block", () => {
    expect(formatCodeBlock("CZVN-CNSK")).toBe("```\nCZVN-CNSK\n```");
    expect(formatCodeBlock("  482910  ")).toBe("```\n482910\n```");
    expect(formatCodeBlock("   ")).toBe("");
  });

  test("never wraps redacted placeholders, raw secrets, or single URLs in a copy block", () => {
    expect(formatCodeBlock("[REDACTED-SECRET]")).toBe("[REDACTED-SECRET]");
    expect(formatCodeBlock("[REDACTED-TOKEN]")).toBe("[REDACTED-TOKEN]");
    expect(formatCodeBlock("[SENSITIVE-REDACTED]")).toBe("[SENSITIVE-REDACTED]");

    const ghTok = "ghp_" + "a".repeat(36);
    expect(formatCodeBlock(ghTok)).toBe("[REDACTED-SECRET]");
    expect(formatCodeBlock(FAKE_ANT_KEY)).toBe("[REDACTED-SECRET]");
    expect(formatCodeBlock("https://github.com/login/device")).toBe("https://github.com/login/device");
  });

  test("uses a longer fence if input contains triple backticks", () => {
    expect(formatCodeBlock("```abc")).toBe("````\n```abc\n````");
  });

  test("formatDeviceAuthPrompt keeps verification URL clickable and code in fenced block", () => {
    const prompt = formatDeviceAuthPrompt({
      label: "GitHub device login",
      url: "https://github.com/login/device",
      code: "CZVN-CNSK",
      note: "Expires in 15 min.",
    });
    expect(prompt).toBe(
      "🔐 **GitHub device login**\nOpen https://github.com/login/device and enter code:\n```\nCZVN-CNSK\n```\nExpires in 15 min.",
    );

    const out = prepareOutbound(prompt);
    expect(out.messages).toHaveLength(1);
    expect(out.messages[0]!.paste).toBeUndefined();
    expect(out.messages[0]!.content).toBe(
      "🔐 **GitHub device login**\nOpen [github.com/device ↗](<https://github.com/login/device>) and enter code:\n```\nCZVN-CNSK\n```\nExpires in 15 min.",
    );
  });

  test("formatDeviceAuthPrompt never produces a fenced [REDACTED-SECRET] through prepareOutbound", () => {
    const ghTok = "ghp_" + "a".repeat(36);
    const prompt = formatDeviceAuthPrompt({
      label: "GitHub login",
      url: "https://github.com/login/device",
      code: ghTok,
    });
    expect(prompt).not.toContain("```");
    expect(prompt).not.toContain(ghTok);

    const out = prepareOutbound(prompt);
    expect(out.messages[0]!.content).toBe(
      "🔐 **GitHub login**\nOpen [github.com/device ↗](<https://github.com/login/device>) and enter code:\n[REDACTED-SECRET]",
    );
    expect(out.messages[0]!.content).not.toContain("```");
  });

  test("formatDeviceAuthPrompt unwraps backticked and angle-bracketed URLs and omits dangling Code: on blank code", () => {
    const prompt = formatDeviceAuthPrompt({
      url: "`https://github.com/login/device`",
      code: "WDJB-MJHT",
    });
    expect(prompt).toBe("Open https://github.com/login/device and enter code:\n```\nWDJB-MJHT\n```");

    const angleBacktick = formatDeviceAuthPrompt({
      url: "`<https://github.com/login/device>`",
      code: "CZVN-CNSK",
    });
    expect(angleBacktick).toBe("Open https://github.com/login/device and enter code:\n```\nCZVN-CNSK\n```");
    expect(prepareOutbound(angleBacktick).messages[0]!.content).toBe(
      "Open [github.com/device ↗](<https://github.com/login/device>) and enter code:\n```\nCZVN-CNSK\n```",
    );

    expect(formatDeviceAuthPrompt({ code: "482910" })).toBe("Code:\n```\n482910\n```");
    expect(formatDeviceAuthPrompt({ code: "   " })).toBe("");
    expect(formatDeviceAuthPrompt({ url: "https://github.com/login/device", code: "   " })).toBe(
      "Open https://github.com/login/device",
    );
  });
});

describe("isDeviceCodeCandidate", () => {
  test("accepts standard device, verification, Google, and pairing code shapes", () => {
    for (const code of [
      "CZVN-CNSK",
      "WDJB-MJHT",
      "ABCD-1234",
      "A1B2-C3D4",
      "BCDF-GHJK-LMNP",
      "ABC-123",
      "123-456",
      "1234-5678",
      "A1B2C-D3E4F",
      "G-482910",
      "482910",
      "12345678",
      "9X7K2M4P",
      "A1B2C3D4",
      "K9P2M4",
    ]) {
      expect(isDeviceCodeCandidate(code)).toBe(true);
    }
    expect(isDeviceCodeCandidate("482 910", { allowSpaceGroup: true })).toBe(true);
    expect(isDeviceCodeCandidate("482\u00A0910", { allowSpaceGroup: true })).toBe(true);
    expect(isDeviceCodeCandidate("1234 5678", { allowSpaceGroup: true })).toBe(true);
    expect(isDeviceCodeCandidate("482 910")).toBe(false);
  });

  test("rejects URLs, secrets, placeholders, cards, CVEs, error codes, dates, and status phrases", () => {
    for (const bad of [
      "",
      "0",
      "1",
      "127",
      "200",
      "404",
      "500",
      "10008",
      "50083",
      "1450000001589641216",
      "2026-12-22",
      "2026-12",
      "12-22-2026",
      FAKE_SSN,
      "555-123-4567",
      "4111-1111-1111-1111",
      "XXXX-XXXX",
      "0000-0000",
      FAKE_BROKER_DU,
      FAKE_BROKER_U,
      "[REDACTED-SECRET]",
      "[REDACTED-TOKEN]",
      "ghp_" + "a".repeat(36),
      FAKE_ANT_KEY,
      FAKE_GLPAT,
      FAKE_AWS_KEY,
      "UTF-16",
      "SHA-256",
      "ISO-8601",
      "RFC-8628",
      "HTTP-404",
      "ERR-50083",
      "CVE-2026-12345",
      "READ-ONLY",
      "STOP-LOSS",
      "FULL-FLOW",
      "SELF-TEST",
      "HARD-GATE",
      "NOT-SET",
      "NOT-FOUND",
      "RATE-LIMIT",
      "LOW-RISK",
      "NON-PROD",
      "EXPIRED",
      "PENDING",
      "APPROVED",
      "REQUIRED",
      "INVALID",
      "COMPLETE",
      "czvn-cnsk",
      "bot-copyable-device-codes",
      "93427f9a",
      "https://github.com/login/device",
      "/tmp/foo",
      "wB:p4JB",
    ]) {
      expect(isDeviceCodeCandidate(bad)).toBe(false);
    }
  });
});

describe("formatDeviceCodes (auto-formatting bare/bold/inline/quoted codes)", () => {
  test("promotes bold, inline-backticked, nested, quoted, underline, and plain labelled codes", () => {
    expect(formatDeviceCodes("Code: **CZVN-CNSK**")).toBe("Code:\n```\nCZVN-CNSK\n```");
    expect(formatDeviceCodes("Code: CZVN-CNSK")).toBe("Code:\n```\nCZVN-CNSK\n```");
    expect(formatDeviceCodes("Code: `CZVN-CNSK`")).toBe("Code:\n```\nCZVN-CNSK\n```");
    expect(formatDeviceCodes("Device code: **`CZVN-CNSK`**")).toBe("Device code:\n```\nCZVN-CNSK\n```");
    expect(formatDeviceCodes("**Code:** **`482910`**")).toBe("**Code:**\n```\n482910\n```");
    expect(formatDeviceCodes("Code: ***CZVN-CNSK***")).toBe("Code:\n```\nCZVN-CNSK\n```");
    expect(formatDeviceCodes('Enter code "CZVN-CNSK"')).toBe("Enter code\n```\nCZVN-CNSK\n```");
    expect(formatDeviceCodes("Enter code 'WDJB-MJHT'")).toBe("Enter code\n```\nWDJB-MJHT\n```");
    expect(formatDeviceCodes("__Device code: CZVN-CNSK__")).toBe("__Device code:__\n```\nCZVN-CNSK\n```");
    expect(formatDeviceCodes("__Code:__ __CZVN-CNSK__")).toBe("__Code:__\n```\nCZVN-CNSK\n```");
    expect(formatDeviceCodes("**Code:** **CZVN-CNSK**")).toBe("**Code:**\n```\nCZVN-CNSK\n```");
    expect(formatDeviceCodes("**Code**: `ABCD-1234`")).toBe("**Code**:\n```\nABCD-1234\n```");
    expect(formatDeviceCodes("Device code: **WDJB-MJHT**")).toBe("Device code:\n```\nWDJB-MJHT\n```");
    expect(formatDeviceCodes("Verification code: `482910`")).toBe("Verification code:\n```\n482910\n```");
    expect(formatDeviceCodes("Google verification code: G-482910")).toBe("Google verification code:\n```\nG-482910\n```");
    expect(formatDeviceCodes("2FA: 482910")).toBe("2FA:\n```\n482910\n```");
    expect(formatDeviceCodes("PIN: **482910**")).toBe("PIN:\n```\n482910\n```");
    expect(formatDeviceCodes("User code (expires in 15 min): **CZVN-CNSK**")).toBe(
      "User code (expires in 15 min):\n```\nCZVN-CNSK\n```",
    );
    expect(formatDeviceCodes("Code:\u00A0CZVN-CNSK")).toBe("Code:\n```\nCZVN-CNSK\n```");
    expect(formatDeviceCodes("Pairing code: **482-910**")).toBe("Pairing code:\n```\n482-910\n```");
    expect(formatDeviceCodes("One-time code: **9X7K2M4P**")).toBe("One-time code:\n```\n9X7K2M4P\n```");
    expect(formatDeviceCodes("Login code → **ABCD-1234**")).toBe("Login code:\n```\nABCD-1234\n```");
    expect(formatDeviceCodes("Auth code = **CZVN-CNSK**")).toBe("Auth code:\n```\nCZVN-CNSK\n```");
    expect(formatDeviceCodes("device-code: **CZVN-CNSK**")).toBe("device-code:\n```\nCZVN-CNSK\n```");
    expect(formatDeviceCodes("Your verification code is **482 910**")).toBe(
      "Your verification code is\n```\n482 910\n```",
    );
    expect(formatDeviceCodes("Verification code: 482 910")).toBe("Verification code:\n```\n482 910\n```");
  });

  test("balances spanning emphasis cleanly without stray markers, and ignores code/intraword markers and spoilers", () => {
    expect(formatDeviceCodes("**Device code: CZVN-CNSK**")).toBe("**Device code:**\n```\nCZVN-CNSK\n```");
    expect(formatDeviceCodes("**Device code: `CZVN-CNSK`**")).toBe("**Device code:**\n```\nCZVN-CNSK\n```");
    expect(formatDeviceCodes("**Device code: `CZVN-CNSK`** (expires in 15 min)")).toBe(
      "**Device code:**\n```\nCZVN-CNSK\n```\n(expires in 15 min)",
    );
    expect(formatDeviceCodes("**Device code: CZVN-CNSK.**")).toBe("**Device code:**\n```\nCZVN-CNSK\n```");
    expect(formatDeviceCodes("***Device code: CZVN-CNSK***")).toBe("***Device code:***\n```\nCZVN-CNSK\n```");
    expect(formatDeviceCodes("**Code: CZVN-CNSK** (expires in 15 min)")).toBe(
      "**Code:**\n```\nCZVN-CNSK\n```\n(expires in 15 min)",
    );
    expect(formatDeviceCodes("**Enter code: CZVN-CNSK and tap Authorize**")).toBe(
      "**Enter code:**\n```\nCZVN-CNSK\n```\n**and tap Authorize**",
    );
    expect(formatDeviceCodes("Use `a ** b` — Device code: CZVN-CNSK (expires in 15 min)")).toBe(
      "Use `a ** b` — Device code:\n```\nCZVN-CNSK\n```\n(expires in 15 min)",
    );
    expect(formatDeviceCodes("In foo__bar — Device code: CZVN-CNSK (expires in 15 min)")).toBe(
      "In foo__bar — Device code:\n```\nCZVN-CNSK\n```\n(expires in 15 min)",
    );
    // Discord spoilers stay intact (never split/exposed)
    expect(formatDeviceCodes("||Device code: CZVN-CNSK||")).toBe("||Device code: CZVN-CNSK||");
  });

  test("never splits inside inline code spans or mismatches backtick run lengths", () => {
    const intact = [
      "The log printed `Verification code: 482910` and exited.",
      "Run `gh auth login --device-code ABCD-1234` in your terminal.",
      "Set `otp=482910` in the config.",
      "Code: ``CZVN-CNSK```",
    ];
    for (const s of intact) {
      expect(formatDeviceCodes(s)).toBe(s);
    }
  });

  test("handles bullets, numbered steps, blockquotes, CRLF, and trailing punctuation cleanly", () => {
    const input = [
      "1. Open https://github.com/login/device",
      "2. Enter code: **CZVN-CNSK** (expires in 15 min)",
      "3. Tap Authorize",
    ].join("\r\n");
    expect(formatDeviceCodes(input)).toBe(
      [
        "1. Open https://github.com/login/device",
        "2. Enter code:",
        "```",
        "CZVN-CNSK",
        "```",
        "(expires in 15 min)",
        "3. Tap Authorize",
      ].join("\n"),
    );

    expect(formatDeviceCodes("- Pairing code: **482910**")).toBe("- Pairing code:\n```\n482910\n```");
    expect(formatDeviceCodes("> Device code: **CZVN-CNSK**")).toBe("> Device code:\n```\nCZVN-CNSK\n```");
    expect(formatDeviceCodes("Did you get code: **CZVN-CNSK**?")).toBe("Did you get code:\n```\nCZVN-CNSK\n```");
  });

  test("drops orphan sentence-ending period and keeps URLs outside code blocks", () => {
    expect(formatDeviceCodes("Open https://github.com/login/device and enter code **CZVN-CNSK**.")).toBe(
      "Open https://github.com/login/device and enter code\n```\nCZVN-CNSK\n```",
    );
    expect(formatDeviceCodes("Open https://github.com/login/device and enter **CZVN-CNSK**.")).toBe(
      "Open https://github.com/login/device and enter\n```\nCZVN-CNSK\n```",
    );
    expect(formatDeviceCodes("Code: **CZVN-CNSK** · Open https://github.com/login/device")).toBe(
      "Code:\n```\nCZVN-CNSK\n```\nOpen https://github.com/login/device",
    );
  });

  test("promotes standalone code on the line following a code prompt", () => {
    expect(formatDeviceCodes("Device code:\n**CZVN-CNSK**")).toBe("Device code:\n```\nCZVN-CNSK\n```");
    expect(formatDeviceCodes("Enter verification code:\n`482910`")).toBe(
      "Enter verification code:\n```\n482910\n```",
    );
    expect(formatDeviceCodes("Enter the code below:\nCZVN-CNSK")).toBe(
      "Enter the code below:\n```\nCZVN-CNSK\n```",
    );
    expect(formatDeviceCodes("Code:\n\nCZVN-CNSK")).toBe("Code:\n\n```\nCZVN-CNSK\n```");
    expect(formatDeviceCodes("Device code:\n**CZVN-CNSK** (expires in 15 min).")).toBe(
      "Device code:\n```\nCZVN-CNSK\n```\n(expires in 15 min).",
    );
    expect(formatDeviceCodes("Open https://github.com/login/device and enter:\n**CZVN-CNSK** (expires in 15 min)")).toBe(
      "Open https://github.com/login/device and enter:\n```\nCZVN-CNSK\n```\n(expires in 15 min)",
    );
  });

  test("formats multiple codes on one line", () => {
    expect(formatDeviceCodes("Rig code: **ABCD-1234**, Mac code: **WXYZ-5678**")).toBe(
      "Rig code:\n```\nABCD-1234\n```\nMac code:\n```\nWXYZ-5678\n```",
    );
  });

  test("is strictly idempotent and leaves existing fenced code blocks untouched", () => {
    const samples = [
      "Device code:\n```\nCZVN-CNSK\n```",
      "```sh\nCode: CZVN-CNSK\n```",
      "~~~\nDevice code: **ABCD-1234**\n~~~",
      "Open https://github.com/login/device and enter code: **CZVN-CNSK**",
      "**Device code: CZVN-CNSK** (expires in 15 min)",
      "**Device code: `CZVN-CNSK`**",
      "__Device code: CZVN-CNSK__",
      "Device code:\n**CZVN-CNSK**",
    ];
    for (const s of samples) {
      const once = formatDeviceCodes(s);
      expect(formatDeviceCodes(once)).toBe(once);
    }
    expect(formatDeviceCodes("```sh\nCode: CZVN-CNSK\n```")).toBe("```sh\nCode: CZVN-CNSK\n```");
  });

  test("never breaks URLs or wraps URLs in backticks", () => {
    const cases = [
      "https://github.com/login/device?user_code=CZVN-CNSK",
      "Open https://example.com/verify?code=ABCD-1234 to continue",
      "Code: https://github.com/login/device",
      "Device code URL: `https://github.com/login/device`",
      "Tap [Verify code: CZVN-CNSK](<https://github.com/login/device>)",
    ];
    for (const c of cases) {
      expect(formatDeviceCodes(c)).toBe(c);
    }
  });

  test("never wraps non-auth codes, CVEs, err.code, placeholders, status words, dates, or secrets", () => {
    const unchanged = [
      "Exit code: 1",
      "Process failed with exit code: 127",
      "The process exited with code: 123456",
      "**Error** code:\n123456",
      "err.code: 123456",
      "error.code = ERR-50083",
      "Fixed auth code CVE-2026-12345 in login flow.",
      "During OAuth debug, paste `9A3F2B1C` into the issue.",
      "Device code: XXXX-XXXX",
      "Device code: **NOT-SET**",
      "Auth code: **NOT-FOUND**",
      "Device code: **RATE-LIMIT**",
      "This code is **LOW-RISK**",
      "HTTP status code: 404",
      "Discord error code: 50083",
      "API error code: 10008",
      "ZIP code: 94105",
      "Postal code: 941051",
      "Color code: #123456",
      "Source code: A1B2C3D4",
      "source-code: A1B2C3D4",
      "error_code: 482910",
      "exit-code: 123456",
      "Promo code: SAVE-2026",
      "Device code: **EXPIRED**",
      "Verification code: **PENDING**",
      "Auth code: **REQUIRED**",
      "Code: **APPROVED**",
      "Mode: **READ-ONLY**",
      "Code: **READ-ONLY**",
      "Gate: **STOP-LOSS**",
      "Date: 2026-12-22",
      "Code: 2026-12-22",
      "Device code: [REDACTED-SECRET]",
      "Auth code: [REDACTED-TOKEN]",
      "Code: [SENSITIVE-REDACTED]",
      "API key: ghp_" + "a".repeat(36),
      `Token: ${FAKE_ANT_KEY}`,
      `Account: ${FAKE_BROKER_DU}`,
      "Whenever posting a device code (e.g. XXXX-XXXX), use a code block.",
      "Type **READ-ONLY** in the form",
      "Code: 123 456 items remaining",
    ];
    for (const s of unchanged) {
      expect(formatDeviceCodes(s)).toBe(s);
    }
  });

  test("handles prototype property names safely and stays strictly O(N) on worst-case adversarial lines", () => {
    expect(formatDeviceCodes("constructor code: **CZVN-CNSK**")).toBe(
      "constructor code:\n```\nCZVN-CNSK\n```",
    );

    const adversarial = [
      "code: x ".repeat(8000) + "Device code: **CZVN-CNSK**",
      "[a](<".repeat(6000) + " Device code: **CZVN-CNSK**",
      "code: `unclosed ".repeat(4000) + "Device code: **CZVN-CNSK**",
      "code: **unclosed ".repeat(4000) + "Device code: **CZVN-CNSK**",
      "* ".repeat(8000) + "Device code: **CZVN-CNSK**",
    ];
    for (const input of adversarial) {
      const t0 = performance.now();
      const res = formatDeviceCodes(input);
      expect(performance.now() - t0).toBeLessThan(200);
      expect(res.endsWith("Device code:\n```\nCZVN-CNSK\n```")).toBe(true);
    }
  });
});

describe("outbound pipeline, /post, and preamble integration", () => {
  test("prepareOutbound wraps device codes in tap-to-copy fences while keeping URLs clickable", () => {
    const input =
      "🔐 GitHub sign-in needed:\nOpen `https://github.com/login/device` and enter code: **CZVN-CNSK**";
    const out = prepareOutbound(input);
    expect(out.messages).toHaveLength(1);
    expect(out.messages[0]!.paste).toBeUndefined();
    expect(out.messages[0]!.content).toBe(
      "🔐 GitHub sign-in needed:\nOpen [github.com/device ↗](<https://github.com/login/device>) and enter code:\n```\nCZVN-CNSK\n```",
    );
  });

  test("prepareOutbound integrates cleanly with tablesToCode, splitPasteBlocks, and 2000-char splitMessage", () => {
    const withTableAndPaste = [
      "| Service | Status |",
      "| --- | --- |",
      "| GitHub | Needs auth |",
      "",
      "Open https://github.com/login/device and enter code: **CZVN-CNSK**",
      "",
      "```text",
      "Follow-up command for FIRSTMATE",
      "```",
    ].join("\n");
    const out = prepareOutbound(withTableAndPaste);
    expect(out.messages).toHaveLength(2);
    expect(out.messages[0]!.paste).toBeUndefined();
    expect(out.messages[0]!.content).toContain("Open [github.com/device ↗](<https://github.com/login/device>) and enter code:\n```\nCZVN-CNSK\n```");
    expect(out.messages[1]!.paste).toBe(true);
    expect(out.messages[1]!.content).toBe("```text\nFollow-up command for FIRSTMATE\n```");

    // Near 2000-char Discord limit: every chunk stays <= 2000 chars and fenced block stays balanced.
    const longMsg = "Status note. ".repeat(160) + "\nDevice code: **CZVN-CNSK**";
    const splitOut = prepareOutbound(longMsg);
    expect(splitOut.messages.length).toBeGreaterThanOrEqual(2);
    for (const m of splitOut.messages) {
      expect(m.content.length).toBeLessThanOrEqual(2000);
    }
    const joined = splitOut.messages.map((m) => m.content).join("\n");
    expect(joined).toContain("```\nCZVN-CNSK\n```");
  });

  test("prepareOutbound redacts secrets BEFORE device-code formatting (never wraps redacted secrets)", () => {
    const out = prepareOutbound("Device code: ghp_" + "a".repeat(36));
    expect(out.messages).toHaveLength(1);
    expect(out.messages[0]!.content).toBe("Device code: [REDACTED-SECRET]");
    expect(out.messages[0]!.content).not.toContain("```");
    expect(Object.keys(out.hits).length).toBeGreaterThan(0);
  });

  test("prepareCopy preserves standalone copy: true device code verbatim", () => {
    expect(prepareCopy("CZVN-CNSK")).toEqual({ content: "CZVN-CNSK", hits: {} });
  });

  test("/post auto-formats device codes in normal posts while preserving copy: true and clickable URLs", async () => {
    const delivered: { content: string; copy: boolean }[] = [];
    const srv = startHttp(
      {
        post: async (_id, text, _files, opts) => {
          if (opts?.copy) {
            const out = prepareCopy(text);
            if ("error" in out) throw new Error(out.error);
            delivered.push({ content: out.content, copy: true });
            return;
          }
          const out = prepareOutbound(text);
          delivered.push({ content: out.messages.map((m) => m.content).join("\n"), copy: false });
        },
        health: () => ({ ok: true }),
        resolveExtra: (ref) => (ref === "auth-drops" ? { id: "900000000000000088", name: "auth-drops" } : null),
      },
      0,
    );
    const post = (body: object) =>
      globalThis.fetch(`http://127.0.0.1:${srv.port}/post`, {
        method: "POST",
        headers: { host: `127.0.0.1:${srv.port}`, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    try {
      const r1 = await post({
        channel: "auth-drops",
        text: "Open https://github.com/login/device and enter code: **CZVN-CNSK**",
      });
      expect(r1.status).toBe(200);

      const r2 = await post({
        channel: "auth-drops",
        text: "CZVN-CNSK",
        copy: true,
      });
      expect(r2.status).toBe(200);

      expect(delivered).toEqual([
        {
          content: "Open [github.com/device ↗](<https://github.com/login/device>) and enter code:\n```\nCZVN-CNSK\n```",
          copy: false,
        },
        {
          content: "CZVN-CNSK",
          copy: true,
        },
      ]);
    } finally {
      srv.stop(true);
    }
  });

  test("preamble AUTH_DROPS_RULE instructs agents to wrap device codes and keep URLs clickable", () => {
    expect(AUTH_DROPS_RULE).toContain("fenced code block");
    expect(AUTH_DROPS_RULE).toContain('"copy": true');
    const prompt = buildPrompt(
      {
        source: { kind: "owner", authorId: "1" },
        content: "hi",
        threadUrl: "https://discord.com/channels/1/2",
        where: "#auth-drops",
        followUp: false,
      },
      true,
    );
    expect(prompt).toContain(AUTH_DROPS_RULE);
  });
});

describe("Round 2 hardening regressions (H1, H2, M1-M4, L1-L3)", () => {
  test("H1 & M1: zero ReDoS / O(N^2) on trailing emphasis, spaces, underscores, and angle links", () => {
    const cases = [
      "*".repeat(50) + "!",
      "_".repeat(20000) + "!",
      "a" + " ".repeat(20000) + "x:",
      "a" + " ".repeat(20000) + "Device code: CZVN-CNSK",
      "a_".repeat(10000) + "x:",
      "[a](<".repeat(15000) + ">x Device code: **CZVN-CNSK**",
    ];
    for (const input of cases) {
      const t0 = performance.now();
      formatDeviceCodes(input);
      expect(performance.now() - t0).toBeLessThan(150);
    }
  });

  test("H2: formatCodeBlock always runs known + pattern redaction before returning, and isDeviceCodeCandidate rejects known secrets", () => {
    expect(formatCodeBlock(`[REDACTED-SECRET] ${FAKE_ANT_API03_KEY}`)).toBe(
      "[REDACTED-SECRET] [REDACTED-SECRET]",
    );
    expect(formatCodeBlock(`https://example.com/?key=${FAKE_ANT_API03_KEY}`)).toBe(
      "https://example.com/?key=[REDACTED-SECRET]",
    );

    seedSecretValuesForTests(["MY_REAL_KNOWN_SECRET_12345", "AB12-CD34"]);
    try {
      expect(formatCodeBlock(`MY_REAL_KNOWN_SECRET_12345 ${FAKE_ANT_API03_KEY}`)).toBe(
        "[REDACTED-SECRET] [REDACTED-SECRET]",
      );
      expect(isDeviceCodeCandidate("AB12-CD34")).toBe(false);
      expect(formatDeviceCodes("Device code: AB12-CD34")).toBe("Device code: AB12-CD34");
    } finally {
      seedSecretValuesForTests([]);
    }
  });

  test("M2: never splits base64, OAuth tokens, query params, or fragments mid-token", () => {
    const unchanged = [
      `Auth code: ${FAKE_BASE64_TOKEN}`,
      "Auth code: A1B2C3D4==",
      "Code: A1B2C3D4&state=1",
      "Code: A1B2C3D4#frag",
      "Code: A1B2C3D4%20rest",
      "Code: A1B2C3D4$var",
    ];
    for (const c of unchanged) {
      expect(formatDeviceCodes(c)).toBe(c);
    }
  });

  test("M3 & L1: balances punctuation before closing bold, ignores non-flanking *, and balances _..._ italics", () => {
    expect(formatDeviceCodes("**Device code: CZVN-CNSK,** expires in 15 min")).toBe(
      "**Device code:**\n```\nCZVN-CNSK\n```\nexpires in 15 min",
    );
    expect(formatDeviceCodes("**Device code: CZVN-CNSK —** expires in 15 min")).toBe(
      "**Device code:**\n```\nCZVN-CNSK\n```\nexpires in 15 min",
    );
    expect(formatDeviceCodes("Step 1* — Device code: CZVN-CNSK")).toBe(
      "Step 1* — Device code:\n```\nCZVN-CNSK\n```",
    );
    expect(formatDeviceCodes("2*3=6; Device code: CZVN-CNSK")).toBe(
      "2*3=6; Device code:\n```\nCZVN-CNSK\n```",
    );
    expect(formatDeviceCodes("_Please enter device code: CZVN-CNSK (expires in 15 min)_")).toBe(
      "_Please enter device code:_\n```\nCZVN-CNSK\n```\n_(expires in 15 min)_",
    );
  });

  test("M4: isNextLineCodePrompt rejects exited-with-code and snake_case labels", () => {
    const unchanged = [
      "Process exited with code:\n123456",
      "exit_code:\n123456",
      "error_code:\nABCD-1234",
      "err.code:\n123456",
    ];
    for (const c of unchanged) {
      expect(formatDeviceCodes(c)).toBe(c);
    }
  });

  test("L2 & L3: skips inline code inside markdown link labels and formats bold standalone code with note", () => {
    const linkWithCodeBracket = "[foo `]` Device code: CZVN-CNSK](https://github.com/login/device)";
    expect(formatDeviceCodes(linkWithCodeBracket)).toBe(linkWithCodeBracket);

    expect(formatDeviceCodes("Device code:\n**CZVN-CNSK (expires in 15 min)**")).toBe(
      "Device code:\n```\nCZVN-CNSK\n```\n**(expires in 15 min)**",
    );
  });
});

describe("Round 3 hardening regressions (star-run O(N), tracker checkpoint, delimiter matching, path /code:)", () => {
  test("R3-1: strictly O(N) on long asterisk runs (no quadratic scan)", () => {
    for (const input of ["*".repeat(40000) + " code: CZVN-CNSK", "*code" + "*".repeat(40000) + ": CZVN-CNSK"]) {
      const t0 = performance.now();
      formatDeviceCodes(input);
      expect(performance.now() - t0).toBeLessThan(150);
    }
  });

  test("R3-2: tracker checkpoint/restore prevents spoiler bypass and unbalanced markdown on nested parenthetical labels", () => {
    expect(formatDeviceCodes("Device code (||code: CZVN-CNSK||): foo")).toBe(
      "Device code (||code: CZVN-CNSK||): foo",
    );
    expect(formatDeviceCodes("Device code (**code: CZVN-CNSK**): foo")).toBe(
      "Device code (**code:**\n```\nCZVN-CNSK\n```\n): foo",
    );
  });

  test("R3-3: exact delimiter run check in consumeClosingOpenMarkers prevents spurious ***", () => {
    const out = formatDeviceCodes("*Device code**: CZVN-CNSK");
    expect(out).not.toContain("***");
  });

  test("R3-4: rejects URL/path /code: and \\code: false positives", () => {
    const unchanged = [
      "See https://example.com/device/code:\n482910",
      "Check /var/app/code:\n482910",
      "Updated src/code: ABCD-1234",
      "Path C:\\app\\code: ABCD-1234",
    ];
    for (const c of unchanged) {
      expect(formatDeviceCodes(c)).toBe(c);
    }
  });

  test("R3-5 & R3-6: protects links with titles/nested brackets, handles *482 910*, __foo__ boundary, and redacts prompt fields", () => {
    const withTitle = '[Enter code: CZVN-CNSK](https://example.com "Login page")';
    expect(formatDeviceCodes(withTitle)).toBe(withTitle);
    const withNested = "[see [1] code: CZVN-CNSK](https://example.com)";
    expect(formatDeviceCodes(withNested)).toBe(withNested);

    expect(formatDeviceCodes("*Verification code: 482 910*")).toBe(
      "*Verification code:*\n```\n482 910\n```",
    );
    expect(formatDeviceCodes("__Device code: ABCD-1234__foo__")).toBe("__Device code: ABCD-1234__foo__");
    expect(formatCodeBlock("<https://github.com/login/device>")).toBe("https://github.com/login/device");
    expect(formatCodeBlock("`https://github.com/login/device`")).toBe("https://github.com/login/device");

    const prompt = formatDeviceAuthPrompt({
      label: `Token ${FAKE_ANT_API03_KEY}`,
      url: `https://example.com/?key=${FAKE_ANT_API03_KEY}`,
      code: "CZVN-CNSK",
      note: "Do not share ghp_" + "a".repeat(36),
    });
    expect(prompt).not.toContain("sk-ant-api03");
    expect(prompt).not.toContain("ghp_");
    expect(prompt).toContain("```\nCZVN-CNSK\n```");
  });

  test("R3-final: escaped brackets and long interior backtick runs stay strictly O(N)", () => {
    for (const input of ["\\[".repeat(20000) + "[".repeat(33), "\\[".repeat(20000) + "]"]) {
      const t0 = performance.now();
      formatDeviceCodes(input);
      expect(performance.now() - t0).toBeLessThan(100);
    }
    expect(formatDeviceCodes("\\[code: CZVN-CNSK](https://example.com)")).toContain("```\nCZVN-CNSK\n```");

    const backticks = "a" + "`".repeat(40000) + "b";
    const t1 = performance.now();
    formatCodeBlock(backticks);
    formatDeviceAuthPrompt({ url: "`" + backticks + "`", code: "CZVN-CNSK" });
    expect(performance.now() - t1).toBeLessThan(100);
  });
});
