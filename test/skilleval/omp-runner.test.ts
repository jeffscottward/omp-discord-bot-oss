import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildIsolatedOmpCommand,
  OmpModelRunner,
  parseOmpJsonEvents,
} from "../../src/skilleval/omp-runner.ts";

const tempDirs: string[] = [];
function makeTempDir(): string {
  const d = mkdtempSync(join(tmpdir(), "skilleval-omp-test-"));
  tempDirs.push(d);
  return d;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("skilleval/omp-runner", () => {
  test("parseOmpJsonEvents extracts text, runtime provider/model, and usage across schema variants", () => {
    const stdout = [
      "non-json startup noise",
      JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "Hel" } }),
      JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "lo" } }),
      JSON.stringify({
        type: "message_end",
        message: {
          role: "assistant",
          provider: "antigravity-cli",
          model: "gemini-4-neon",
          content: [{ type: "text", text: "Hello world" }],
          usage: { input: 100, output: 25, totalTokens: 125 },
          stopReason: "stop",
        },
      }),
    ].join("\n");
    const parsed = parseOmpJsonEvents(stdout);
    expect(parsed.ok).toBe(true);
    expect(parsed.text).toBe("Hello world");
    expect(parsed.model).toBe("antigravity-cli/gemini-4-neon");
    expect(parsed.inputTokens).toBe(100);
    expect(parsed.outputTokens).toBe(25);
    expect(parsed.totalTokens).toBe(125);

    // Alternative snake_case token fields + cache tokens
    const alt = parseOmpJsonEvents(
      JSON.stringify({
        type: "turn_end",
        message: {
          role: "assistant",
          model: "claude-opus-5-5",
          content: [{ type: "text", text: "Alt ok" }],
          usage: { input_tokens: 40, output_tokens: 10, cache_read_input_tokens: 5 },
        },
      }),
    );
    expect(alt.ok).toBe(true);
    expect(alt.totalTokens).toBe(55);
    expect(alt.model).toBe("claude-opus-5-5");
  });

  test("parseOmpJsonEvents fails closed on tool_execution_start, ToS banner, error stopReason, and empty output", () => {
    const toolEv = parseOmpJsonEvents(JSON.stringify({ type: "tool_execution_start", toolName: "bash" }));
    expect(toolEv.ok).toBe(false);
    expect(toolEv.error).toMatch(/tool call blocked/);

    const tos = parseOmpJsonEvents("Please accept the Terms of Service for Antigravity before continuing.");
    expect(tos.ok).toBe(false);
    expect(tos.error).toMatch(/ToS banner/);

    const stopErr = parseOmpJsonEvents(
      JSON.stringify({
        type: "message_end",
        message: { role: "assistant", stopReason: "error", errorMessage: "rate limit 429" },
      }),
    );
    expect(stopErr.ok).toBe(false);
    expect(stopErr.error).toMatch(/rate limit 429/);

    const empty = parseOmpJsonEvents("just noise\n");
    expect(empty.ok).toBe(false);
    expect(empty.error).toMatch(/no assistant message/);
  });

  test("buildIsolatedOmpCommand includes full isolation flags and wraps with bwrap when mcp.json exists", () => {
    const withBwrap = buildIsolatedOmpCommand({
      ompBin: "/usr/bin/omp",
      model: "antigravity-cli/gemini-4-neon",
      systemPrompt: "sys",
      thinking: "off",
      overlayPath: "/tmp/overlay.yml",
      emptyMcpPath: "/tmp/empty-mcp.json",
      home: "/home/test",
      hasBwrap: true,
      exists: () => true,
    });
    expect(withBwrap[0]).toBe("bwrap");
    expect(withBwrap).toContain("--no-skills");
    expect(withBwrap).toContain("--no-rules");
    expect(withBwrap).toContain("--no-context-files");
    expect(withBwrap).toContain("--no-extensions");
    expect(withBwrap).toContain("--no-lsp");
    expect(withBwrap).toContain("--no-title");
    expect(withBwrap).toContain("--no-tools");

    // Missing bwrap when mcp.json exists fails closed
    expect(() =>
      buildIsolatedOmpCommand({
        ompBin: "/usr/bin/omp",
        model: "antigravity-cli/gemini-4-neon",
        systemPrompt: "sys",
        thinking: "off",
        overlayPath: "/tmp/overlay.yml",
        emptyMcpPath: "/tmp/empty-mcp.json",
        hasBwrap: false,
        exists: () => true,
      }),
    ).toThrow(/bwrap is required/);

    // No mcp.json -> direct omp invocation
    const direct = buildIsolatedOmpCommand({
      ompBin: "/usr/bin/omp",
      model: "antigravity-cli/gemini-4-neon",
      systemPrompt: "sys",
      thinking: "low",
      overlayPath: "/tmp/overlay.yml",
      emptyMcpPath: "/tmp/empty-mcp.json",
      exists: () => false,
    });
    expect(direct[0]).toBe("/usr/bin/omp");
  });

  test("OmpModelRunner executes fake omp script, handles timeout kill, non-zero exit, abort, and spawn error", async () => {
    const dir = makeTempDir();
    const fakeOk = join(dir, "fake-omp-ok.sh");
    writeFileSync(
      fakeOk,
      `#!/usr/bin/env bash
IN="$(cat)"
printf '{"type":"message_end","message":{"role":"assistant","provider":"antigravity-cli","model":"gemini-4-neon","content":[{"type":"text","text":"echo:%s"}],"usage":{"input":12,"output":8,"totalTokens":20},"stopReason":"stop"}}\n' "$IN"
`,
    );
    chmodSync(fakeOk, 0o755);

    const runner = new OmpModelRunner({ ompBin: fakeOk, disableBwrap: true });
    const res = await runner.call({
      model: "antigravity-cli/gemini-4-neon",
      systemPrompt: "sys",
      prompt: "hello-stdin",
    });
    expect(res.ok).toBe(true);
    expect(res.text).toBe("echo:hello-stdin");
    expect(res.totalTokens).toBe(20);
    expect(res.model).toBe("antigravity-cli/gemini-4-neon");
    runner.dispose();

    // Non-zero exit even with message_end
    const fakeFail = join(dir, "fake-omp-fail.sh");
    writeFileSync(
      fakeFail,
      `#!/usr/bin/env bash
echo '{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"partial"}]}}'
echo "fatal boom" >&2
exit 2
`,
    );
    chmodSync(fakeFail, 0o755);
    const failRunner = new OmpModelRunner({ ompBin: fakeFail, disableBwrap: true });
    const failRes = await failRunner.call({ model: "antigravity-cli/gemini-4-neon", systemPrompt: "s", prompt: "p" });
    expect(failRes.ok).toBe(false);
    expect(failRes.error).toMatch(/omp exited 2/);
    failRunner.dispose();

    // Timeout kills slow child
    const fakeSlow = join(dir, "fake-omp-slow.sh");
    writeFileSync(fakeSlow, "#!/usr/bin/env bash\nsleep 10\n");
    chmodSync(fakeSlow, 0o755);
    const slowRunner = new OmpModelRunner({ ompBin: fakeSlow, disableBwrap: true });
    const toRes = await slowRunner.call({
      model: "antigravity-cli/gemini-4-neon",
      systemPrompt: "s",
      prompt: "p",
      timeoutMs: 120,
    });
    expect(toRes.ok).toBe(false);
    expect(toRes.error).toMatch(/timed out/);

    // AbortSignal cancels immediately
    const ac = new AbortController();
    ac.abort();
    const abRes = await slowRunner.call({
      model: "antigravity-cli/gemini-4-neon",
      systemPrompt: "s",
      prompt: "p",
      signal: ac.signal,
    });
    expect(abRes.ok).toBe(false);
    expect(abRes.error).toBe("aborted");
    slowRunner.dispose();

    // Missing binary -> spawn error
    const missingRunner = new OmpModelRunner({ ompBin: join(dir, "does-not-exist"), disableBwrap: true });
    const missRes = await missingRunner.call({ model: "antigravity-cli/gemini-4-neon", systemPrompt: "s", prompt: "p" });
    expect(missRes.ok).toBe(false);
    expect(missRes.error).toMatch(/spawn failed/);
    missingRunner.dispose();
  });
});
