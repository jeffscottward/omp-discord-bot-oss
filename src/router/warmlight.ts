// Card jev-voice-warm-front (owner 2026-11-11: voice calls faster, local and free). One resident light omp process in
// RPC mode (`omp --mode rpc`, same flags as the light run: Claude subscription, no tools, no MCP), so a light reply
// does not start a new omp each time. Measured on omarchy-rig: first text 0.43-0.50 s warm vs 1.26-1.32 s for a new
// `omp -p` per turn. Turns run one at a time; `new_session` between turns, so no turn sees another turn's text.
// A busy, starting or dead process returns null from run(): the caller uses today's cold run.
//
//   off ──start()──> starting ──"ready" frame──> idle ──run()──> busy ──prompt_result + new_session──> idle
//    ^                                                            │ abort / timeout / tool call / marker: the caller
//    └──── process exit or watchdog kill (restart with backoff) ──┘ gets its result at once; "abort" is sent and the
//                                                                   process is idle again after prompt_result + reset
import { spawn, type ChildProcess } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { FAST_ROUTER_DEFAULTS, LightReader, type LightResult } from "./fastroute.ts";

export type RpcSpawner = (cmd: string[], cwd: string) => ChildProcess;
const defaultSpawner: RpcSpawner = (cmd, cwd) => spawn(cmd[0]!, cmd.slice(1), { cwd, stdio: ["pipe", "pipe", "pipe"], detached: true });

export type WarmState = "off" | "starting" | "idle" | "busy" | "closed";

export interface WarmRunOptions {
  prompt: string;
  onText?: (text: string) => void;
  timeoutMs?: number;
  /** Stop the run (a voice front whose answer is no longer needed). */
  signal?: AbortSignal;
  /** Voice front: after the marker, keep reading; the rest is the spoken acknowledgement (`ack`). */
  keepAfterMarker?: boolean;
}

export interface WarmLightOptions {
  /** For log lines ("call", "text"). */
  name: string;
  /** The system prompt the process was started with (undefined = LIGHT_SYSTEM): a cold run of this lane uses it too. */
  system?: string;
  /** The full command (bwrap + omp + warmLightArgs), built at each start. */
  cmd: () => string[];
  cwd: string;
  log: (line: string) => void;
  spawnFn?: RpcSpawner;
  /** A first prompt after each start, so the first real turn finds the connection open (first prompt 0.73-0.92 s
   * vs 0.43-0.50 s after it). Its answer is dropped. Empty = none. */
  warmup?: string;
  /** Start until the "ready" frame. */
  readyTimeoutMs?: number;
  /** An aborted turn's prompt_result, or new_session's answer, must come within this; else the process is killed. */
  resetTimeoutMs?: number;
  /** Restart delay after the n-th death in a row (n >= 1); null = stay off. */
  backoffMs?: (n: number) => number | null;
}

/**
 * 1 s, 2 s, 4 s ... 60 s; after 8 deaths in a row without one completed turn (bwrap or omp cannot start, a stale
 * login), every 10 min (review: never off for good; the cause may be fixed, e.g. a new login).
 */
export function warmBackoff(n: number): number | null {
  return n > 8 ? 600_000 : Math.min(60_000, 1_000 * 2 ** (n - 1));
}

interface Turn {
  id: string;
  /** The warm-up prompt: its success says nothing about real turns (review round 3: no backoff reset). */
  warmup: boolean;
  reader: LightReader;
  /** Resolve the caller (once). */
  end: (failed?: string) => void;
  /** The caller has its result: later events of this turn (an abort still streaming) are dropped (review). */
  finished: boolean;
  /** prompt_result seen: the agent loop is over. */
  settled: boolean;
}

export class WarmLight {
  #state: WarmState = "off";
  #child: ChildProcess | null = null;
  #turn: Turn | null = null;
  #replies = new Map<string, (frame: Record<string, unknown>) => void>();
  #n = 0;
  #deaths = 0;
  #restartTimer: NodeJS.Timeout | null = null;
  #watchdog: NodeJS.Timeout | null = null;
  #stderr = "";
  /** Turns served warm since the start (log and tests). */
  served = 0;

  constructor(private readonly o: WarmLightOptions) {}

  get system(): string | undefined {
    return this.o.system;
  }

  get state(): WarmState {
    return this.#state;
  }

  /** Spawn the process (no-op unless off). */
  start(): void {
    if (this.#state !== "off") return;
    clearTimeout(this.#restartTimer ?? undefined);
    this.#restartTimer = null;
    this.#state = "starting";
    this.#stderr = "";
    const t0 = Date.now();
    let child: ChildProcess;
    try {
      child = (this.o.spawnFn ?? defaultSpawner)(this.o.cmd(), this.o.cwd);
    } catch (e) {
      this.#state = "off";
      this.#died(null, `spawn failed: ${(e as Error).message}`);
      return;
    }
    this.#child = child;
    const dec = new StringDecoder("utf8");
    let buf = "";
    child.stdout?.on("data", (d: Buffer | string) => {
      buf += typeof d === "string" ? d : dec.write(d);
      for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (!line) continue;
        let frame: unknown;
        try {
          frame = JSON.parse(line);
        } catch {
          continue;
        }
        if (frame && typeof frame === "object" && child === this.#child) this.#frame(frame as Record<string, unknown>, t0);
      }
    });
    child.stderr?.on("data", (d: Buffer | string) => (this.#stderr = (this.#stderr + String(d)).slice(-600)));
    child.stdin?.on("error", () => {}); // EPIPE after the process died: 'exit' reports it
    child.on("error", (e) => this.#died(child, `spawn failed: ${e.message}`));
    child.on("exit", (code, signal) => this.#died(child, `exited ${code ?? signal}${this.#stderr.trim() ? `: ${this.#stderr.trim().split("\n").pop()!.slice(0, 200)}` : ""}`));
    this.#watch(this.o.readyTimeoutMs ?? 20_000, "not ready in time");
  }

  /**
   * Run one light reply in the warm process; null when it cannot take one now (starting, busy, dead): run cold then.
   * Same result rules as runLight (LightReader).
   */
  run(r: WarmRunOptions, warmup = false): Promise<LightResult> | null {
    if (this.#state !== "idle" || !this.#child) return null;
    // Review: an already aborted run never takes the process.
    if (r.signal?.aborted) return Promise.resolve({ ok: false, text: "", escalate: false, error: "aborted", durationMs: 0, warm: true });
    const id = `w${this.#n++}`;
    const t0 = Date.now();
    const done = Promise.withResolvers<LightResult>();
    let aborted = false;
    let timedOut = false;
    const stopEarly = () => {
      turn.end();
      this.#abortTurn(turn);
    };
    const reader = new LightReader({ t0, stop: stopEarly, ...(r.onText ? { onText: r.onText } : {}), ...(r.keepAfterMarker ? { keepAfterMarker: true } : {}) });
    const onAbort = () => ((aborted = true), stopEarly());
    const timer = setTimeout(() => ((timedOut = true), stopEarly()), r.timeoutMs ?? FAST_ROUTER_DEFAULTS.lightTimeoutMs);
    const turn: Turn = {
      id,
      warmup,
      reader,
      settled: false,
      finished: false,
      end: (failed) => {
        if (turn.finished) return;
        turn.finished = true;
        clearTimeout(timer);
        r.signal?.removeEventListener("abort", onAbort);
        done.resolve({ ...reader.result({ aborted, timedOut, ...(failed ? { failed } : {}) }), warm: true });
      },
    };
    this.#turn = turn;
    this.#state = "busy";
    this.#send({ id, type: "prompt", message: r.prompt });
    if (r.signal?.aborted) onAbort();
    else r.signal?.addEventListener("abort", onAbort, { once: true });
    return done.promise;
  }

  /**
   * Send the warm-up prompt now if idle (after the start, and when a voice call starts: an idle connection cools down;
   * after 150 s idle the first text took 0.53-0.75 s instead of 0.43-0.50 s). Its answer is dropped.
   */
  warmUp(): void {
    if (!this.o.warmup) return;
    const w = this.run({ prompt: this.o.warmup, timeoutMs: 20_000 }, true);
    void w?.then((r) => this.o.log(`warm light ${this.o.name}: warm-up ${r.ok ? "ok" : `failed (${r.error ?? "?"})`} first text ${r.firstTextMs ?? "-"}ms`));
  }

  /**
   * A turn failed before any text (login expired, provider error): replace the process, so the next start reads the
   * login fresh (the cold run reads it on every turn). Restarts after the usual backoff.
   */
  recycle(why: string): void {
    if (this.#state === "closed" || this.#state === "off") return;
    this.#kill(this.#child, why);
  }

  /** Stop for good (bot shutdown). A running turn ends as failed. */
  close(): void {
    const child = this.#child;
    this.#state = "closed";
    clearTimeout(this.#restartTimer ?? undefined);
    this.#clearWatch();
    this.#turn?.end("warm light closed");
    this.#turn = null;
    this.#child = null;
    if (child) this.#kill(child);
  }

  #frame(f: Record<string, unknown>, t0: number): void {
    const turn = this.#turn;
    if (f.type === "ready" && this.#state === "starting") {
      this.#clearWatch();
      this.#state = "idle";
      this.o.log(`warm light ${this.o.name}: ready ${Date.now() - t0}ms after the start`);
      this.warmUp();
      return;
    }
    if (f.type === "response" && typeof f.id === "string") {
      if (turn && f.id === turn.id) {
        // The prompt was refused, or it ran no agent turn: no prompt_result follows.
        const data = f.data as Record<string, unknown> | undefined;
        if (f.success === false || data?.agentInvoked === false) {
          turn.end(`warm light: ${String(f.error ?? "prompt ran no agent turn")}`.slice(0, 300));
          turn.settled = true;
          this.#reset();
        }
        return;
      }
      const reply = this.#replies.get(f.id);
      this.#replies.delete(f.id);
      reply?.(f);
      return;
    }
    if (!turn) return;
    if (f.type === "prompt_result" && f.id === turn.id) {
      // Review: an abort the bot did not ask for (the bot's own ones ended the turn already) is no answer either.
      const err = f.error as Record<string, unknown> | undefined;
      turn.end(f.status === "completed" ? undefined : `warm light: ${f.status === "error" ? String(err?.message ?? "error") : `turn ${String(f.status)}`}`.slice(0, 300));
      turn.settled = true;
      if (f.status === "completed" && !turn.warmup) this.#deaths = 0;
      this.#reset();
      return;
    }
    if (turn.finished) return;
    try {
      turn.reader.event(f);
    } catch (e) {
      turn.end(`warm light: ${(e as Error).message}`.slice(0, 300)); // onText threw
      this.#abortTurn(turn);
    }
  }

  /** The caller already has its result; stop the agent loop. The process is idle again after prompt_result + reset. */
  #abortTurn(turn: Turn): void {
    if (turn.settled || this.#turn !== turn) return;
    this.#send({ id: `a${this.#n++}`, type: "abort" });
    this.#watch(this.o.resetTimeoutMs ?? 5_000, "abort not finished in time");
  }

  /** A fresh empty session for the next turn. */
  #reset(): void {
    const id = `r${this.#n++}`;
    this.#replies.set(id, (f) => {
      // Review: a cancelled new_session keeps the old session (and its text): never reuse that process.
      const data = f.data as Record<string, unknown> | undefined;
      if (f.success !== true || data?.cancelled === true) return this.#kill(this.#child, `new_session failed: ${String(f.error ?? "cancelled")}`);
      this.#clearWatch();
      this.#turn = null;
      this.served++;
      if (this.#state === "busy") this.#state = "idle";
    });
    this.#send({ id, type: "new_session" });
    this.#watch(this.o.resetTimeoutMs ?? 5_000, "new_session not answered in time");
  }

  #send(cmd: Record<string, unknown>): void {
    try {
      this.#child?.stdin?.write(`${JSON.stringify(cmd)}\n`);
    } catch {
      // the process died; its 'exit' cleans up
    }
  }

  #watch(ms: number, why: string): void {
    this.#clearWatch();
    const child = this.#child;
    this.#watchdog = setTimeout(() => this.#kill(child, why), ms);
  }

  #clearWatch(): void {
    clearTimeout(this.#watchdog ?? undefined);
    this.#watchdog = null;
  }

  #kill(child: ChildProcess | null, why?: string): void {
    if (!child) return;
    if (why && child === this.#child) this.o.log(`warm light ${this.o.name}: killed (${why})`);
    try {
      if (child.pid) process.kill(-child.pid, "SIGKILL");
    } catch {
      child.kill("SIGKILL");
    }
    // A spawn that never started emits no 'exit': clean up now.
    if (why && child === this.#child) this.#died(child, why);
  }

  #died(child: ChildProcess | null, why: string): void {
    if (child !== this.#child) return; // an old process, already handled
    this.#child = null;
    this.#clearWatch();
    for (const reply of this.#replies.values()) reply({ success: false, error: why });
    this.#replies.clear();
    this.#turn?.end(`warm light: ${why}`.slice(0, 300));
    this.#turn = null;
    if (this.#state === "closed") return;
    this.#state = "off";
    const delay = (this.o.backoffMs ?? warmBackoff)(++this.#deaths);
    this.o.log(`warm light ${this.o.name}: ${why}; ${delay === null ? "off (cold runs only)" : `restart in ${delay}ms`}`);
    if (delay !== null) this.#restartTimer = setTimeout(() => this.start(), delay);
  }
}
