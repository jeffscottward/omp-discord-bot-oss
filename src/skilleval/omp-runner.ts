/**
 * Isolated headless `omp -p --mode json --no-session` execution for skill eval trials and graders.
 * Mirrors `src/router/fastroute.ts` isolation: disables skills, rules, context files, extensions,
 * LSP, title, tools, and advisor, masks `~/.omp/agent/mcp.json` via `bwrap` when present,
 * runs in an empty `0o700` scratch cwd, and kills the process group on timeout.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { ModelCallRequest, ModelCallResult, ModelRunner, ThinkingMode } from "./types.ts";

export type ProcessSpawner = (cmd: string[], cwd: string) => ChildProcess;

export interface IsolatedPaths {
  dir: string;
  emptyMcp: string;
  overlayByThinking: Record<string, string>;
  workCwd: string;
}

export interface ParsedOmpEvents {
  ok: boolean;
  text: string;
  inputTokens: number | null;
  outputTokens: number | null;
  totalTokens: number | null;
  model?: string;
  error?: string;
}

const TOS_BANNER_RE = /(?:terms of service|accept the terms|antigravity.*agreement)/i;

/** Parse JSONL events emitted by `omp -p --mode json`. Ignores non-JSON noise lines. */
export function parseOmpJsonEvents(rawStdout: string): ParsedOmpEvents {
  let deltaText = "";
  let finalText = "";
  let inputTokens: number | null = null;
  let outputTokens: number | null = null;
  let totalTokens: number | null = null;
  let model: string | undefined;
  let error: string | undefined;
  let sawAssistantEvent = false;
  let toolBlocked = false;

  for (const rawLine of rawStdout.split("\n")) {
    const line = rawLine.trim();
    if (!line) continue;
    let ev: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(line);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
      ev = parsed as Record<string, unknown>;
    } catch {
      continue;
    }

    const type = ev.type;
    if (type === "tool_execution_start") {
      toolBlocked = true;
      error = "tool call blocked in isolated eval run";
      break;
    }

    if (type === "message_update") {
      const ame = ev.assistantMessageEvent as Record<string, unknown> | undefined;
      if (ame?.type === "text_delta" && typeof ame.delta === "string") {
        sawAssistantEvent = true;
        deltaText += ame.delta;
      }
      continue;
    }

    if (type === "message_end" || type === "turn_end") {
      const msg = ev.message as Record<string, unknown> | undefined;
      if (!msg || msg.role !== "assistant") continue;
      sawAssistantEvent = true;

      if (typeof msg.provider === "string" && typeof msg.model === "string") {
        model = `${msg.provider}/${msg.model}`;
      } else if (typeof msg.model === "string") {
        model = msg.model;
      }

      if (msg.stopReason === "error" || typeof msg.errorMessage === "string") {
        error = typeof msg.errorMessage === "string" ? msg.errorMessage : "assistant stopReason=error";
      }

      if (Array.isArray(msg.content)) {
        const joined = msg.content
          .filter((b): b is { type: string; text: string } => {
            if (!b || typeof b !== "object") return false;
            return "type" in b && b.type === "text" && "text" in b && typeof b.text === "string";
          })
          .map((b) => b.text)
          .join("");
        if (joined) finalText = joined;
      }

      const usage = msg.usage as Record<string, unknown> | undefined;
      if (usage && typeof usage === "object") {
        const inp = readNum(usage.input) ?? readNum(usage.input_tokens);
        const out = readNum(usage.output) ?? readNum(usage.output_tokens);
        const cacheRead = readNum(usage.cacheRead) ?? readNum(usage.cache_read_input_tokens) ?? 0;
        const cacheWrite = readNum(usage.cacheWrite) ?? readNum(usage.cache_creation_input_tokens) ?? 0;
        const tot = readNum(usage.totalTokens) ?? readNum(usage.total_tokens);
        if (inp !== null) inputTokens = inp;
        if (out !== null) outputTokens = out;
        if (tot !== null) totalTokens = tot;
        else if (inp !== null || out !== null) totalTokens = (inp ?? 0) + (out ?? 0) + cacheRead + cacheWrite;
      }
    }
  }

  if (toolBlocked) {
    return {
      ok: false,
      text: "",
      inputTokens,
      outputTokens,
      totalTokens,
      ...(model ? { model } : {}),
      error: error ?? "tool call blocked in isolated eval run",
    };
  }

  const text = (finalText || deltaText).trim();
  if (!sawAssistantEvent && TOS_BANNER_RE.test(rawStdout)) {
    return {
      ok: false,
      text: "",
      inputTokens: null,
      outputTokens: null,
      totalTokens: null,
      error: "antigravity ToS banner intercepted output",
    };
  }

  if (error) {
    return {
      ok: false,
      text,
      inputTokens,
      outputTokens,
      totalTokens,
      ...(model ? { model } : {}),
      error,
    };
  }

  if (!sawAssistantEvent && !text) {
    return {
      ok: false,
      text: "",
      inputTokens,
      outputTokens,
      totalTokens,
      ...(model ? { model } : {}),
      error: "no assistant message emitted by omp",
    };
  }

  return {
    ok: true,
    text,
    inputTokens,
    outputTokens,
    totalTokens,
    ...(model ? { model } : {}),
  };
}

function readNum(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null;
}

/** Build isolated `omp` argv (prompt is delivered over stdin to avoid 128KB MAX_ARG_STRLEN and `ps` exposure). */
export function buildIsolatedOmpCommand(opts: {
  ompBin: string;
  model: string;
  systemPrompt: string;
  thinking: ThinkingMode;
  overlayPath: string;
  emptyMcpPath: string;
  home?: string;
  hasBwrap?: boolean;
  exists?: (p: string) => boolean;
  disableBwrap?: boolean;
}): string[] {
  const ompArgs = [
    "-p",
    "--mode",
    "json",
    "--no-session",
    "--model",
    opts.model,
    "--thinking",
    opts.thinking,
    "--no-tools",
    "--no-skills",
    "--no-rules",
    "--no-context-files",
    "--no-extensions",
    "--no-lsp",
    "--no-title",
    "--config",
    opts.overlayPath,
    "--system-prompt",
    opts.systemPrompt,
  ];
  const mcpPath = join(opts.home ?? homedir(), ".omp", "agent", "mcp.json");
  const mcpExists = (opts.exists ?? existsSync)(mcpPath);
  if (mcpExists && !opts.disableBwrap) {
    if (opts.hasBwrap === false) {
      throw new Error(
        `bwrap is required to mask ${mcpPath} during isolated skill evals (set SKILL_EVAL_NO_BWRAP=1 to opt out).`,
      );
    }
    return [
      "bwrap",
      "--dev-bind",
      "/",
      "/",
      "--ro-bind",
      opts.emptyMcpPath,
      mcpPath,
      "--die-with-parent",
      "--",
      opts.ompBin,
      ...ompArgs,
    ];
  }

  return [opts.ompBin, ...ompArgs];
}

function defaultSpawner(cmd: string[], cwd: string): ChildProcess {
  return spawn(cmd[0]!, cmd.slice(1), {
    cwd,
    detached: true,
    stdio: ["pipe", "pipe", "pipe"],
  });
}

export interface OmpModelRunnerOptions {
  ompBin?: string;
  defaultTimeoutMs?: number;
  spawnFn?: ProcessSpawner;
  hasBwrap?: boolean;
  disableBwrap?: boolean;
  home?: string;
  exists?: (p: string) => boolean;
}

/** Real `ModelRunner` backed by isolated headless `omp -p --mode json --no-session`. */
export class OmpModelRunner implements ModelRunner {
  #ompBin: string;
  #defaultTimeoutMs: number;
  #spawnFn: ProcessSpawner;
  #hasBwrap: boolean;
  #disableBwrap: boolean;
  #home: string;
  #exists: (p: string) => boolean;
  #paths: IsolatedPaths | null = null;

  constructor(opts: OmpModelRunnerOptions = {}) {
    this.#ompBin = opts.ompBin ?? (Bun.which("omp") || "omp");
    this.#defaultTimeoutMs = opts.defaultTimeoutMs ?? 120_000;
    this.#spawnFn = opts.spawnFn ?? defaultSpawner;
    this.#hasBwrap = opts.hasBwrap ?? Boolean(Bun.which("bwrap"));
    this.#disableBwrap = opts.disableBwrap ?? process.env.SKILL_EVAL_NO_BWRAP === "1";
    this.#home = opts.home ?? homedir();
    this.#exists = opts.exists ?? existsSync;
  }

  #ensurePaths(thinking: ThinkingMode): { emptyMcp: string; overlayPath: string; workCwd: string } {
    if (!this.#paths) {
      const dir = mkdtempSync(join(tmpdir(), "skill-eval-omp-"));
      const emptyMcp = join(dir, "empty-mcp.json");
      const workCwd = join(dir, "work");
      mkdirSync(workCwd, { recursive: true, mode: 0o700 });
      writeFileSync(emptyMcp, '{"mcpServers":{}}\n', { mode: 0o600 });
      this.#paths = { dir, emptyMcp, overlayByThinking: {}, workCwd };
    }
    let overlayPath = this.#paths.overlayByThinking[thinking];
    if (!overlayPath) {
      overlayPath = join(this.#paths.dir, `overlay-${thinking}.yml`);
      writeFileSync(
        overlayPath,
        `defaultThinkingLevel: "${thinking}"\nadvisor:\n  enabled: false\n`,
        { mode: 0o600 },
      );
      this.#paths.overlayByThinking[thinking] = overlayPath;
    }
    return { emptyMcp: this.#paths.emptyMcp, overlayPath, workCwd: this.#paths.workCwd };
  }

  dispose(): void {
    if (this.#paths) {
      rmSync(this.#paths.dir, { recursive: true, force: true });
      this.#paths = null;
    }
  }

  async call(req: ModelCallRequest): Promise<ModelCallResult> {
    const t0 = Date.now();
    const thinking: ThinkingMode = req.thinking ?? "off";
    const { emptyMcp, overlayPath, workCwd } = this.#ensurePaths(thinking);
    let cmd: string[];
    try {
      cmd = buildIsolatedOmpCommand({
        ompBin: this.#ompBin,
        model: req.model,
        systemPrompt: req.systemPrompt,
        thinking,
        overlayPath,
        emptyMcpPath: emptyMcp,
        home: this.#home,
        hasBwrap: this.#hasBwrap,
        exists: this.#exists,
        disableBwrap: this.#disableBwrap,
      });
    } catch (e) {
      return {
        ok: false,
        text: "",
        durationMs: Date.now() - t0,
        inputTokens: null,
        outputTokens: null,
        totalTokens: null,
        error: (e as Error).message,
      };
    }

    const child = this.#spawnFn(cmd, workCwd);
    let timedOut = false;
    let aborted = false;
    let spawnError = "";
    let stdout = "";
    let stderr = "";

    const killGroup = () => {
      try {
        if (child.pid) process.kill(-child.pid, "SIGKILL");
      } catch {
        try {
          child.kill("SIGKILL");
        } catch {
          // Process already exited.
        }
      }
      setTimeout(() => {
        child.stdout?.destroy();
        child.stderr?.destroy();
      }, 500).unref();
    };

    const timeoutMs = req.timeoutMs ?? this.#defaultTimeoutMs;
    const timer = setTimeout(() => {
      timedOut = true;
      killGroup();
    }, timeoutMs);

    const onAbort = () => {
      aborted = true;
      killGroup();
    };
    if (req.signal?.aborted) onAbort();
    else req.signal?.addEventListener("abort", onAbort, { once: true });

    child.stdin?.on("error", () => {
      // Ignore EPIPE if child exits before consuming stdin.
    });
    child.stdin?.end(req.prompt, "utf8");

    const MAX_STDOUT_BYTES = 16 * 1024 * 1024;
    child.stdout?.on("data", (chunk: Buffer | string) => {
      if (stdout.length >= MAX_STDOUT_BYTES) return;
      stdout += String(chunk);
    });
    child.stderr?.on("data", (chunk: Buffer | string) => {
      stderr = (stderr + String(chunk)).slice(-1200);
    });

    const exited = Promise.withResolvers<number | null>();
    let settled = false;
    const done = (code: number | null) => {
      if (settled) return;
      settled = true;
      exited.resolve(code);
    };
    child.on("error", (err) => {
      spawnError = `spawn failed: ${err.message}`;
      done(null);
    });
    child.on("close", (code) => done(code));
    child.on("exit", (code) => setTimeout(() => done(code), 1_000).unref());
    const exitCode = await exited.promise;

    clearTimeout(timer);
    req.signal?.removeEventListener("abort", onAbort);
    const durationMs = Date.now() - t0;

    if (aborted) {
      return {
        ok: false,
        text: "",
        durationMs,
        inputTokens: null,
        outputTokens: null,
        totalTokens: null,
        error: "aborted",
      };
    }
    if (timedOut) {
      return {
        ok: false,
        text: "",
        durationMs,
        inputTokens: null,
        outputTokens: null,
        totalTokens: null,
        error: `timed out after ${timeoutMs}ms`,
      };
    }
    if (spawnError) {
      return {
        ok: false,
        text: "",
        durationMs,
        inputTokens: null,
        outputTokens: null,
        totalTokens: null,
        error: spawnError,
      };
    }

    const parsed = parseOmpJsonEvents(stdout);
    if (!parsed.ok) {
      const suffix = stderr.trim() ? ` | stderr: ${stderr.trim().slice(-200)}` : "";
      return {
        ok: false,
        text: parsed.text,
        durationMs,
        inputTokens: parsed.inputTokens,
        outputTokens: parsed.outputTokens,
        totalTokens: parsed.totalTokens,
        ...(parsed.model ? { model: parsed.model } : {}),
        error: `${parsed.error ?? `omp exited ${String(exitCode)}`}${suffix}`,
      };
    }

    if (exitCode !== 0) {
      return {
        ok: false,
        text: parsed.text,
        durationMs,
        inputTokens: parsed.inputTokens,
        outputTokens: parsed.outputTokens,
        totalTokens: parsed.totalTokens,
        ...(parsed.model ? { model: parsed.model } : {}),
        error: `omp exited ${String(exitCode)}: ${stderr.trim().slice(-200)}`,
      };
    }

    return {
      ok: true,
      text: parsed.text,
      durationMs,
      inputTokens: parsed.inputTokens,
      outputTokens: parsed.outputTokens,
      totalTokens: parsed.totalTokens,
      ...(parsed.model ? { model: parsed.model } : {}),
    };
  }
}
