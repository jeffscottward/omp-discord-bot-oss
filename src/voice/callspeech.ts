// Card jev-fast-router (owner 2026-11-10 20:50): real-time speech in a live voice call. A light answer is spoken sentence
// by sentence while the model still writes; other turns get one short spoken sentence. Kept apart from main.ts so the
// call behaviour can be tested with a fake voice.
import { REFUSAL_RE, SentenceChunker } from "../router/fastroute.ts";
import { speakable } from "./speech.ts";
import type { SpeakResult } from "./voicechat.ts";

/** What CallSpeaker needs from the speech server and the call (VoiceChat in the bot, a fake in tests). */
export interface CallVoice {
  /** Text -> an .ogg file in its own temp dir (null = the speech server failed). */
  synthesize(text: string): Promise<string | null>;
  /** Re-encode for the call into the queue's own temp dir (null = failed). */
  prepare(file: string): Promise<string | null>;
  /** Queue a prepared file now (in call order); resolves when it was played, interrupted, failed or missed. */
  queue(ready: string, opts: { keep: boolean }): Promise<SpeakResult>;
  /** Delete a file's temp dir. */
  remove(file: string): void;
  /** Barge-ins so far (the owner talked over the bot); grows by one each time. */
  bargeIns(): number;
  log(line: string): void;
}

export interface CallSpeech {
  /** The sentences the call played. */
  said: string[];
  /** "failed": some of it could not be played (or synthesized); "missed": the owner left and it is kept for the rejoin. */
  notice: "failed" | "missed" | null;
}

/**
 * Speaks sentence by sentence in the live call. Each sentence is synthesized at once (in parallel) and queued in order
 * as soon as it and every sentence before it are ready, so the first plays while the model still writes and nothing
 * else can slip in between queued sentences.
 * - The owner talks over it: every queued sentence is dropped (VoiceChat) and the rest is never queued.
 * - The owner left: the unspoken sentences are said again on the rejoin as ONE answer (not 3 loose sentences).
 * - `ack` (one "I'm on it" sentence): never kept for the rejoin, no notes.
 * - A sentence that says the light model cannot do it ("I can't check that") is never spoken: the run hands back.
 */
export class CallSpeaker {
  #chain: Promise<void> = Promise.resolve();
  #plays: Promise<void>[] = [];
  #queued: string[] = [];
  #said: string[] = [];
  /** Sentences never queued because the owner had left (they come after every queued one). */
  #missed: string[] = [];
  /** Indexes into #queued that came back missed: VoiceChat reports them out of order (the queued ones when the owner
   * leaves, the playing one after), so the kept answer is rebuilt in queue order (review). */
  #missedQueued = new Set<number>();
  #failed = false;
  #halted: "interrupted" | "missed" | "stopped" | null = null;
  #firstAt: number | undefined;
  /** bargeIns() when the first sentence was queued: any barge-in after that stops this answer. */
  #bargeBase: number | undefined;
  constructor(
    private readonly voice: CallVoice,
    private readonly opts: { t0?: number; ack?: boolean } = {},
  ) {}

  /** Something of this answer went to the call (queued or kept): the turn is not silent. */
  get started(): boolean {
    return this.#queued.length > 0 || this.#missed.length > 0;
  }

  /** Speak nothing more (the run handed back); what is already queued still plays, nothing is kept for a rejoin. */
  stop(): void {
    this.#halted = "stopped";
    this.#missed.length = 0;
    this.#missedQueued.clear();
  }

  /** The owner talked over the bot since this answer's first sentence was queued (review: the playing sentence that
   * a barge-in cuts off resolves "said", so the result alone does not show it). */
  #bargedIn(): boolean {
    if (this.#bargeBase === undefined || this.voice.bargeIns() <= this.#bargeBase) return false;
    if (this.#halted !== "stopped") this.#halted = "interrupted";
    return true;
  }

  /** false = dropped at once (nothing speakable, a refusal, stopped or talked over); true = it goes to the call (or
   * is kept for the rejoin). */
  say(sentence: string): boolean {
    const s = speakable(sentence).trim();
    if (!s || this.#bargedIn() || this.#halted === "interrupted" || this.#halted === "stopped") return false;
    // The raw sentence, as runLight tests the raw output (review: markdown must not change the decision).
    if (!this.opts.ack && REFUSAL_RE.test(sentence)) {
      this.stop();
      return false;
    }
    if (this.#halted === "missed") {
      this.#missed.push(s);
      return true;
    }
    const audio = this.voice.synthesize(s).catch(() => null);
    this.#chain = this.#chain.then(async () => {
      const file = await audio;
      if (!file) {
        this.#failed = true;
        return;
      }
      try {
        const ready = this.#halted ? null : await this.voice.prepare(file);
        if (this.#halted === "missed") this.#missed.push(s);
        if (!ready) {
          if (!this.#halted) this.#failed = true;
          return;
        }
        if (this.#bargedIn() || this.#halted) return void this.voice.remove(ready);
        if (this.#firstAt === undefined) {
          this.#firstAt = Date.now() - (this.opts.t0 ?? Date.now());
          this.voice.log(`fast: call speech starts ${this.#firstAt}ms after the transcript`);
        }
        const i = this.#queued.push(s) - 1;
        this.#bargeBase ??= this.voice.bargeIns();
        this.#plays.push(this.voice.queue(ready, { keep: false }).then((r) => this.#result(i, r), () => this.#result(i, "failed")));
      } finally {
        this.voice.remove(file);
      }
    });
    return true;
  }

  #result(i: number, r: SpeakResult): void {
    const s = this.#queued[i]!;
    this.#bargedIn();
    if (r === "said") this.#said.push(s);
    else if (r === "interrupted") this.#halted = this.#halted === "stopped" ? "stopped" : "interrupted";
    else if (r === "missed") {
      this.#halted ??= "missed";
      if (this.#halted === "missed") this.#missedQueued.add(i);
    } else this.#failed = true;
  }

  /** Every sentence said so far is queued in the call (or dropped): later speech of other turns comes after it. */
  async queued(): Promise<void> {
    await this.#chain;
  }

  /** After the last sentence was played (or dropped): what the call heard; missed sentences kept as one answer. */
  async done(): Promise<CallSpeech> {
    await this.#chain;
    await Promise.all(this.#plays);
    let notice: CallSpeech["notice"] = this.#failed ? "failed" : null;
    const missed = [...[...this.#missedQueued].sort((a, b) => a - b).map((i) => this.#queued[i]!), ...this.#missed.splice(0)];
    this.#missedQueued.clear();
    if (missed.length && !this.opts.ack) {
      // The owner left mid-answer: the unspoken part is kept as one answer for the rejoin (or played now if back).
      const r = await this.#speakWhole(missed.join(" "));
      if (r === "said") this.#said.push(...missed);
      else notice = r === "missed" ? "missed" : "failed";
    }
    if (this.opts.ack) notice = null;
    return { said: this.#said, notice };
  }

  async #speakWhole(text: string): Promise<SpeakResult> {
    const file = await this.voice.synthesize(text).catch(() => null);
    if (!file) return "failed";
    try {
      const ready = await this.voice.prepare(file);
      return ready ? await this.voice.queue(ready, { keep: true }) : "failed";
    } finally {
      this.voice.remove(file);
    }
  }
}

/**
 * Today's start of a call turn ("One moment." + hold music), at most once per turn. `handled` = the fast step speaks
 * for this turn (light answer or "I'm on it"), or it is part of an utterance that another turn answers.
 */
export class CallTurn {
  handled = false;
  /** Handed to a copy of the message (stack thread, job): that copy's run ends the turn, not the original. */
  forwarded = false;
  #started = false;
  constructor(
    private readonly onStart: () => void,
    readonly t0 = Date.now(),
  ) {}
  /** Today's start, once. */
  fallback(): void {
    if (this.#started) return;
    this.#started = true;
    this.onStart();
  }
  #cleanups: (() => void)[] = [];
  #ended = false;
  /** The turn already ended (a later forward, e.g. after a job menu click, must not speak for it again). */
  get ended(): boolean {
    return this.#ended;
  }
  /** Run once when the turn ends (e.g. stop a voice front nobody used). */
  onEnd(fn: () => void): void {
    this.#cleanups.push(fn);
  }
  /** The turn went through: today's start when nothing spoke for it, so the call is never silent. */
  end(): void {
    this.#ended = true;
    if (!this.handled) this.fallback();
    for (const fn of this.#cleanups.splice(0)) fn();
  }
  get started(): boolean {
    return this.#started;
  }
}

/**
 * After the fast step, today's path runs for this call turn ("heavy", or the joined parts of a held prompt): it gets
 * today's start unless the fast step already spoke for it. A joined prompt never spoke (the hold says nothing).
 */
export function callNeedsStart(fast: "done" | "heavy" | { joined: unknown[] }, handled: boolean): boolean {
  if (fast === "done") return false;
  return fast !== "heavy" || !handled;
}

/**
 * The call plan after the router: "start" = today's start + today's path (the router failed or was slow, or no voice
 * front could start); "light" = the voice front's answer is spoken; "ack" = one spoken sentence, today's path behind it.
 */
export function callPlan(o: { routerFailed: boolean; front: boolean; light: boolean }): "start" | "light" | "ack" {
  if (o.routerFailed || !o.front) return "start";
  return o.light ? "light" : "ack";
}

/** Said after a partly spoken light answer that then went to the agent (no contextual sentence from the voice front). */
export const BRIDGE_ACK = "Let me have the agent look into that properly. I'll tell you when I know.";

/**
 * Card jev-voice-warm-front (owner 2026-11-11): a call's voice front speaks its first complete sentence before the
 * router answers (the router as a veto). push() the front's text as it streams (kept until allowed); allow() once
 * fastTurn's checks passed and speakEarlyBlock said nothing: the first sentence is spoken at once, later ones are held.
 * Then either
 * - the router says light: take() hands the held sentences, the speaker and the chunker to the light reply, or
 * - anything else: veto() drops the held sentences and stops the speaker (a first sentence already queued still plays;
 *   `onVeto` gets the speaker when something was said, for the transcript line).
 */
export class EarlySpeech {
  readonly speaker: CallSpeaker;
  readonly chunker = new SentenceChunker();
  #held: string[] = [];
  #latest = "";
  #ended = false;
  #allowed = false;
  #said = false;
  #state: "early" | "taken" | "vetoed" = "early";
  constructor(
    voice: CallVoice,
    private readonly t0: number,
    private readonly hooks: { log: (line: string) => void; onVeto?: (speaker: CallSpeaker) => void },
  ) {
    this.speaker = new CallSpeaker(voice, { t0 });
  }

  /** The first sentence was spoken before the router answered. */
  get said(): boolean {
    return this.#said;
  }

  /** veto() ran: its `onVeto` already wrote what was said (review: never a second transcript line). */
  get vetoed(): boolean {
    return this.#state === "vetoed";
  }

  /** May speak now: the text pushed so far is spoken at once. */
  allow(): void {
    if (this.#allowed || this.#state !== "early") return;
    this.#allowed = true;
    this.#speak();
  }

  /** `text` = the whole visible text so far; `end` = the run ended (its last sentence has no space after it). */
  push(text: string, end = false): void {
    if (this.#state !== "early") return;
    this.#latest = text;
    this.#ended ||= end;
    if (this.#allowed) this.#speak();
  }

  #speak(): void {
    const sentences = this.chunker.push(this.#latest);
    const rest = this.#ended ? this.chunker.flush(this.#latest) : "";
    if (rest) sentences.push(rest);
    for (const s of sentences) {
      if (this.#said) {
        this.#held.push(s);
        continue;
      }
      // Review: a sentence the speaker drops (nothing speakable, a refusal) is no first sentence.
      if (!this.speaker.say(s)) continue;
      this.#said = true;
      this.hooks.log(`fast: call front says its first sentence before the router answers (${Date.now() - this.t0}ms after the transcript)`);
    }
  }

  /** The router said light: the held sentences, in order, for the light reply (it goes on with speaker and chunker). */
  take(): string[] {
    if (this.#state !== "early") return [];
    this.#state = "taken";
    // Text that came while not allowed yet: the light reply's handler pushes it into the same chunker.
    return this.#held.splice(0);
  }

  /** Any other outcome: nothing more of the front's answer is said. No-op after take(). */
  veto(): void {
    if (this.#state !== "early") return;
    this.#state = "vetoed";
    this.#held.length = 0;
    this.speaker.stop();
    if (this.#said) this.hooks.onVeto?.(this.speaker);
  }
}
