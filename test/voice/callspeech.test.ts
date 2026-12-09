// Card jev-fast-router: live voice-call turns (owner 2026-11-10 20:50) and today's "One moment." start.
import { describe, expect, test } from "bun:test";
import { BRIDGE_ACK, CallSpeaker, CallTurn, callNeedsStart, callPlan, EarlySpeech, type CallVoice } from "../../src/voice/callspeech.ts";
import { speakEarlyBlock, type ContextLine } from "../../src/router/fastroute.ts";
import type { SpeakResult } from "../../src/voice/voicechat.ts";

/** Let queued promise callbacks run (no wall-clock wait). */
async function ticks(n = 20): Promise<void> {
  for (let i = 0; i < n; i++) await Promise.resolve();
}

/** A fake call: synthesis resolves when the test says so; `results` decides each queued file's outcome. */
class FakeVoice implements CallVoice {
  queued: { text: string; keep: boolean }[] = [];
  removed: string[] = [];
  logs: string[] = [];
  synthFails = new Set<string>();
  /** Resolve order of synthesis (null = at once). */
  pending = new Map<string, () => void>();
  delaySynth = false;
  results: (text: string, keep: boolean) => SpeakResult | Promise<SpeakResult> = () => "said";
  async synthesize(text: string): Promise<string | null> {
    if (this.delaySynth) {
      const { promise, resolve } = Promise.withResolvers<void>();
      this.pending.set(text, resolve);
      await promise;
    }
    return this.synthFails.has(text) ? null : `tts:${text}`;
  }
  async prepare(file: string): Promise<string | null> {
    return `ready:${file.slice(4)}`;
  }
  queue(ready: string, opts: { keep: boolean }): Promise<SpeakResult> {
    const text = ready.slice(6);
    this.queued.push({ text, keep: opts.keep });
    return Promise.resolve(this.results(text, opts.keep));
  }
  remove(file: string): void {
    this.removed.push(file);
  }
  barges = 0;
  bargeIns(): number {
    return this.barges;
  }
  log(line: string): void {
    this.logs.push(line);
  }
}

describe("voice-call turn: a light answer spoken sentence by sentence", () => {
  test("sentences are queued in order even when later ones synthesize first, and all count as said", async () => {
    const v = new FakeVoice();
    v.delaySynth = true;
    const s = new CallSpeaker(v, { t0: Date.now() });
    s.say("First one.");
    s.say("Second one.");
    s.say("Third one.");
    await ticks();
    v.pending.get("Third one.")!();
    v.pending.get("Second one.")!();
    await ticks();
    expect(v.queued).toEqual([]); // the first is not ready: nothing may overtake it
    v.pending.get("First one.")!();
    await s.queued();
    expect(v.queued.map((q) => q.text)).toEqual(["First one.", "Second one.", "Third one."]);
    expect(v.queued.every((q) => !q.keep)).toBe(true);
    expect(s.started).toBe(true);
    const r = await s.done();
    expect(r).toEqual({ said: ["First one.", "Second one.", "Third one."], notice: null });
    expect(v.removed).toEqual(["tts:First one.", "tts:Second one.", "tts:Third one."]);
    expect(v.logs.some((l) => l.includes("call speech starts"))).toBe(true);
  });

  test("the owner talking over it drops the rest of the answer", async () => {
    const v = new FakeVoice();
    v.results = (t) => (t === "One." ? "interrupted" : "said");
    const s = new CallSpeaker(v);
    s.say("One.");
    await s.queued();
    await ticks();
    s.say("Two.");
    s.say("Three.");
    const r = await s.done();
    expect(v.queued.map((q) => q.text)).toEqual(["One."]);
    expect(r.said).toEqual([]);
    expect(r.notice).toBeNull();
  });

  test("a barge-in during the playing sentence (VoiceChat resolves it 'said') stops the sentences not queued yet", async () => {
    const v = new FakeVoice();
    v.delaySynth = true;
    v.results = (t) => {
      if (t === "One.") v.barges++; // Jeff talks over sentence one; the cut-off sentence still resolves "said"
      return "said";
    };
    const s = new CallSpeaker(v);
    s.say("One.");
    s.say("Two.");
    v.pending.get("One.")!();
    await ticks();
    expect(v.queued.map((q) => q.text)).toEqual(["One."]);
    v.pending.get("Two.")!(); // synthesized after the barge-in: never queued
    s.say("Three.");
    await s.done();
    expect(v.queued.map((q) => q.text)).toEqual(["One."]);
  });

  test("a barge-in before this answer started does not stop it", async () => {
    const v = new FakeVoice();
    v.barges = 3;
    const s = new CallSpeaker(v);
    s.say("One.");
    s.say("Two.");
    const r = await s.done();
    expect(r.said).toEqual(["One.", "Two."]);
  });

  test("a handed-back partial answer is not kept for the rejoin, even when the owner left", async () => {
    const v = new FakeVoice();
    v.results = () => "missed";
    const s = new CallSpeaker(v);
    s.say("Part one.");
    await s.queued();
    await ticks();
    s.stop();
    s.say("Part two.");
    const r = await s.done();
    expect(v.queued.map((q) => q.keep)).toEqual([false]);
    expect(r.notice).toBeNull();
  });

  test("the owner left mid-answer: the unspoken part is kept as ONE answer for the rejoin, with the 🔇 note", async () => {
    const v = new FakeVoice();
    let left = false;
    v.results = (t) => {
      if (t === "Two.") left = true;
      return left ? "missed" : "said";
    };
    const s = new CallSpeaker(v);
    s.say("One.");
    s.say("Two.");
    await s.queued();
    await ticks();
    s.say("Three.");
    const r = await s.done();
    expect(v.queued).toEqual([
      { text: "One.", keep: false },
      { text: "Two.", keep: false },
      { text: "Two. Three.", keep: true },
    ]);
    expect(r).toEqual({ said: ["One."], notice: "missed" });
  });

  test("the owner left during sentence 2 of 4: the kept answer is in the spoken order, even though VoiceChat reports 3 and 4 first", async () => {
    const v = new FakeVoice();
    const done = new Map<string, (r: SpeakResult) => void>();
    v.results = (t) => {
      const { promise, resolve } = Promise.withResolvers<SpeakResult>();
      done.set(t, resolve);
      return t.includes("whole") || t.startsWith("Two. Three") ? "missed" : promise;
    };
    const s = new CallSpeaker(v);
    for (const t of ["One.", "Two.", "Three.", "Four."]) s.say(t);
    await s.queued();
    done.get("One.")!("said");
    await ticks();
    // ownerLeft(): the waiting sentences resolve first, the playing one after
    done.get("Three.")!("missed");
    done.get("Four.")!("missed");
    await ticks();
    done.get("Two.")!("missed");
    const r = await s.done();
    expect(v.queued.at(-1)).toEqual({ text: "Two. Three. Four.", keep: true });
    expect(r).toEqual({ said: ["One."], notice: "missed" });
  });

  test("an acknowledgement is never kept for the rejoin and posts no note", async () => {
    const v = new FakeVoice();
    v.results = () => "missed";
    const s = new CallSpeaker(v, { ack: true });
    s.say("Okay, I can't check that myself, so I'll have the agent check it.");
    const r = await s.done();
    expect(v.queued.map((q) => q.keep)).toEqual([false]); // spoken despite the "can't check" words: it is the ack
    expect(r.notice).toBeNull();
  });

  test("a speech server failure is reported (🔇 note), not logged as said", async () => {
    const v = new FakeVoice();
    v.synthFails.add("Hello there.");
    const s = new CallSpeaker(v);
    s.say("Hello there.");
    const r = await s.done();
    expect(v.queued).toEqual([]);
    expect(r).toEqual({ said: [], notice: "failed" });
  });

  test("the refusal check sees the raw sentence, like runLight's check of the raw output", async () => {
    const v = new FakeVoice();
    const s = new CallSpeaker(v);
    s.say("I can't **check** emphasis here.");
    await s.done();
    expect(v.queued.length).toBe(1);
  });

  test("a sentence saying the light model cannot do it is never spoken, nor anything after it", async () => {
    const v = new FakeVoice();
    const s = new CallSpeaker(v);
    s.say("I can't check that from here.");
    s.say("Sorry.");
    await s.done();
    expect(v.queued).toEqual([]);
    expect(s.started).toBe(false);
  });

  test("stop(): what is queued plays, nothing more is said (a partial answer that went to the agent)", async () => {
    const v = new FakeVoice();
    const s = new CallSpeaker(v);
    s.say("The capital is Paris.");
    await s.queued();
    s.stop();
    s.say("Also, more.");
    const r = await s.done();
    expect(v.queued.map((q) => q.text)).toEqual(["The capital is Paris."]);
    expect(r.said).toEqual(["The capital is Paris."]);
    expect(s.started).toBe(true);
    expect(BRIDGE_ACK.length).toBeGreaterThan(10);
  });

  test("markdown is spoken as plain words; an empty sentence says nothing", async () => {
    const v = new FakeVoice();
    const s = new CallSpeaker(v);
    s.say("**Yes**, see [the docs](https://example.com).");
    s.say("```\n```");
    await s.done();
    expect(v.queued.map((q) => q.text)).toEqual(["Yes, see the docs."]);
  });
});

describe("no speech -> today's 'One moment' start", () => {
  test("a call turn nothing spoke for gets today's start exactly once", () => {
    let starts = 0;
    const turn = new CallTurn(() => starts++);
    turn.end();
    turn.end();
    turn.fallback();
    expect(starts).toBe(1);
    expect(turn.started).toBe(true);
  });

  test("the turn's end stops what it started (a voice front nobody used), once", () => {
    let starts = 0;
    let stopped = 0;
    const turn = new CallTurn(() => starts++);
    turn.onEnd(() => stopped++);
    turn.handled = true;
    turn.end();
    turn.end();
    expect([starts, stopped]).toEqual([0, 1]);
    expect(turn.ended).toBe(true);
  });

  test("a turn the fast step spoke for (or a joined utterance) stays silent", () => {
    let starts = 0;
    const turn = new CallTurn(() => starts++);
    turn.handled = true;
    turn.end();
    expect(starts).toBe(0);
  });

  test("today's path after the fast step: start unless the fast step already spoke; a joined prompt always starts", () => {
    expect(callNeedsStart("done", false)).toBe(false);
    expect(callNeedsStart("done", true)).toBe(false);
    expect(callNeedsStart("heavy", false)).toBe(true); // router skipped or failed: nothing spoke
    expect(callNeedsStart("heavy", true)).toBe(false); // "I'm on it" was said
    expect(callNeedsStart({ joined: [1] }, true)).toBe(true); // the held utterance: the hold said nothing
  });

  test("the call plan: a failed router or no voice front = today's start; light = spoken answer; else one sentence", () => {
    expect(callPlan({ routerFailed: true, front: true, light: true })).toBe("start");
    expect(callPlan({ routerFailed: false, front: false, light: true })).toBe("start");
    expect(callPlan({ routerFailed: false, front: true, light: true })).toBe("light");
    expect(callPlan({ routerFailed: false, front: true, light: false })).toBe("ack");
  });
});

describe("speaking before the router answers (card jev-voice-warm-front)", () => {
  const early = (v: FakeVoice, vetoes: unknown[] = []) => new EarlySpeech(v, Date.now(), { log: (l) => v.log(l), onVeto: (s) => vetoes.push(s) });

  test("the first sentence is spoken at once; later ones wait for the router", async () => {
    const v = new FakeVoice();
    const e = early(v);
    e.allow();
    e.push("Lisbon is the capital");
    await ticks();
    expect(v.queued).toEqual([]); // no sentence end yet
    e.push("Lisbon is the capital. It sits on the Tagus. ");
    await ticks();
    expect(v.queued.map((q) => q.text)).toEqual(["Lisbon is the capital."]);
    expect(e.said).toBe(true);
    expect(v.logs.some((l) => l.includes("before the router answers"))).toBe(true);
  });

  test("router says light: the held sentences go to the light reply in order, nothing twice", async () => {
    const v = new FakeVoice();
    const e = early(v);
    e.allow();
    e.push("Hi Jeff. All good here. And you? ");
    expect(e.take()).toEqual(["All good here.", "And you?"]);
    e.push("Hi Jeff. All good here. And you? More."); // after take(): the light reply owns the speech
    e.veto(); // the turn's end: a no-op now
    for (const s of ["All good here.", "And you?"]) e.speaker.say(s);
    await ticks();
    expect(v.queued.map((q) => q.text)).toEqual(["Hi Jeff.", "All good here.", "And you?"]);
  });

  test("router veto: nothing more is said; a first sentence already queued still plays", async () => {
    const v = new FakeVoice();
    const vetoes: unknown[] = [];
    const e = early(v, vetoes);
    e.allow();
    e.push("Sure thing. Here is more. ");
    await ticks();
    e.veto();
    e.push("Sure thing. Here is more. And more. ");
    expect(e.take()).toEqual([]);
    await ticks();
    expect(v.queued.map((q) => q.text)).toEqual(["Sure thing."]);
    expect(e.speaker.started).toBe(true); // the caller bridges ("Let me have the agent look into that ...")
    expect(vetoes).toHaveLength(1);
    expect(e.vetoed).toBe(true); // lightReply then writes no second transcript line
  });

  test("a veto before the first sentence is synthesized drops it", async () => {
    const v = new FakeVoice();
    v.delaySynth = true;
    const e = early(v);
    e.allow();
    e.push("Okay then. ");
    await ticks();
    e.veto();
    v.pending.get("Okay then.")!();
    await ticks();
    expect(v.queued).toEqual([]);
    expect(e.speaker.started).toBe(false);
  });

  test("a run that ended before the router: its only sentence (no space after it) is spoken", async () => {
    const v = new FakeVoice();
    const e = early(v);
    e.allow();
    e.push("2 plus 2 is 4.");
    e.push("2 plus 2 is 4.", true);
    await ticks();
    expect(v.queued.map((q) => q.text)).toEqual(["2 plus 2 is 4."]);
  });

  test("text before allow() waits; allow() speaks the first sentence of what came so far", async () => {
    const v = new FakeVoice();
    const e = early(v);
    e.push("Sure. Doing it now. ");
    await ticks();
    expect(v.queued).toEqual([]);
    e.allow();
    await ticks();
    expect(v.queued.map((q) => q.text)).toEqual(["Sure."]);
    expect(e.take()).toEqual(["Doing it now."]);
  });

  test("never allowed: silent; the light reply gets the whole text through the same chunker", async () => {
    const v = new FakeVoice();
    const e = early(v);
    e.push("Sure. Doing it now. ", true);
    expect(e.take()).toEqual([]);
    expect(e.chunker.push("Sure. Doing it now. ")).toEqual(["Sure.", "Doing it now."]);
    await ticks();
    expect(v.queued).toEqual([]);
    expect(e.said).toBe(false);
  });

  test("a front that handed back before allow(): vetoed, its text before the marker is never said", async () => {
    const v = new FakeVoice();
    const e = early(v);
    e.push("Let me see. ");
    e.veto();
    e.allow();
    await ticks();
    expect(v.queued).toEqual([]);
  });

  test("review: a first sentence the speaker drops (nothing speakable) does not count; the next one is the first", async () => {
    const v = new FakeVoice();
    const vetoes: unknown[] = [];
    const e = early(v, vetoes);
    e.allow();
    e.push("👍\nGood to hear. More later. ");
    await ticks();
    expect(v.queued.map((q) => q.text)).toEqual(["Good to hear."]);
    expect(e.take()).toEqual(["More later."]);
  });

  test("review: nothing said = no transcript line on veto", () => {
    const v = new FakeVoice();
    const vetoes: unknown[] = [];
    const e = early(v, vetoes);
    e.allow();
    e.push("```x``` ");
    e.veto();
    expect(e.said).toBe(false);
    expect(vetoes).toEqual([]);
  });

  test("say() reports whether the sentence went to the call", () => {
    const s = new CallSpeaker(new FakeVoice(), { t0: Date.now() });
    expect(s.say("Hello there.")).toBe(true);
    expect(s.say("🙂")).toBe(false);
    expect(s.say("I can't check that.")).toBe(false);
    expect(s.say("After a refusal.")).toBe(false);
  });

  test("a refusal is never spoken early", async () => {
    const v = new FakeVoice();
    const e = early(v);
    e.allow();
    e.push("I can't check that from here. ");
    await ticks();
    expect(v.queued).toEqual([]);
  });

  test("gate: a finished transcript, and not an answer to the bot's question", () => {
    const none: ContextLine[] = [];
    expect(speakEarlyBlock("Hey, how's it going?", none)).toBeNull();
    expect(speakEarlyBlock("What's the capital of Portugal?", none)).toBeNull();
    expect(speakEarlyBlock("So I was thinking about the.", none)).toBe("transcript looks unfinished");
    expect(speakEarlyBlock("Can you check the build and", none)).toBe("transcript looks unfinished");
    expect(speakEarlyBlock("Well, so...", none)).toBe("transcript looks unfinished");
    expect(speakEarlyBlock("Wait,", none)).toBe("transcript looks unfinished");
    for (const done of ["Thanks for that.", "I think so.", "See you then.", "Oh my."]) expect(speakEarlyBlock(done, none)).toBeNull();
    const asked: ContextLine[] = [{ who: "OMP", text: "Should I merge the PR?" }];
    expect(speakEarlyBlock("Tell me a joke.", asked)).toBe("the bot asked a question");
  });
});
