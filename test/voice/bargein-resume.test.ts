// Card ux-audit-n (2026-12-07): pause-then-confirm voice barge-in so noise/echo resumes speech instead of cutting off mid-sentence.
import { afterEach, expect, setSystemTime, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { CallSpeaker } from "../../src/voice/callspeech.ts";
import { VoiceChat, type SpeakResult } from "../../src/voice/voicechat.ts";

const VOICE_PACKET = Buffer.alloc(40, 0xaa); // >= 20 bytes (non-silence Opus frame)

class BargeFakeCall extends VoiceChat {
  ready = true;
  canPause = true;
  paused = false;
  pauses = 0;
  unpauses = 0;
  stops = 0;
  holdStarts = 0;
  logs: string[] = [];
  transcripts: string[] = [];
  played: string[] = [];
  failNext = 0;

  private activePlay: {
    file: string;
    resolve: () => void;
    reject: (e: Error) => void;
  } | null = null;

  private pendingTranscriptions: {
    resolve: (text: string) => void;
    reject: (e: Error) => void;
  }[] = [];

  private nextTranscribeReplies: (string | Error | "defer")[] = [];

  constructor() {
    const transcripts: string[] = [];
    const logs: string[] = [];
    super({
      guildId: "1",
      channelId: "2",
      ownerId: "3",
      onTranscript: async (text) => {
        transcripts.push(text);
      },
      log: (...args) => {
        logs.push(args.map(String).join(" "));
      },
    });
    this.transcripts = transcripts;
    this.logs = logs;
  }

  queueTranscriptReply(...replies: (string | Error | "defer")[]): void {
    this.nextTranscribeReplies.push(...replies);
  }

  resolvePendingTranscription(index: number, value: string | Error): void {
    const p = this.pendingTranscriptions[index];
    if (!p) throw new Error(`no pending transcription at index ${index}`);
    if (value instanceof Error) p.reject(value);
    else p.resolve(value);
  }

  get pendingTranscriptionCount(): number {
    return this.pendingTranscriptions.length;
  }

  get isPlaying(): boolean {
    return this.activePlay !== null;
  }

  finishActivePlay(): void {
    if (!this.activePlay) throw new Error("no active play");
    const cur = this.activePlay;
    this.activePlay = null;
    this.paused = false;
    this.played.push(existsSync(cur.file) ? readFileSync(cur.file, "utf8") : cur.file);
    cur.resolve();
  }

  failActivePlay(message = "player dropped mid-play"): void {
    if (!this.activePlay) throw new Error("no active play");
    const cur = this.activePlay;
    this.activePlay = null;
    this.paused = false;
    cur.reject(new Error(message));
  }

  feed(packet: Buffer): void {
    this.onPacket(packet);
  }

  pollNow(): void {
    this.poll();
  }

  cue(): Promise<void> {
    return this.holdCue();
  }

  protected override connectedReady(): boolean {
    return this.ready;
  }

  protected override async waitReady(_ms: number): Promise<boolean> {
    return this.ready;
  }

  protected override hasConnection(): boolean {
    return true;
  }

  protected override playHold(_filter: string): void {
    this.holdStarts++;
  }

  protected override async fadeOutHold(): Promise<void> {}

  protected override async synth(text: string): Promise<string | null> {
    const dir = mkdtempSync(join(tmpdir(), "vc-barge-synth-"));
    const out = join(dir, "t.ogg");
    writeFileSync(out, text);
    return out;
  }

  protected override async toDiscordOpus(src: string): Promise<string | null> {
    const dir = mkdtempSync(join(tmpdir(), "vc-barge-opus-"));
    const out = join(dir, "say.ogg");
    writeFileSync(out, existsSync(src) ? readFileSync(src) : src);
    return out;
  }

  protected override pausePlayback(): boolean {
    if (!this.canPause || !this.activePlay || this.paused) return false;
    this.paused = true;
    this.pauses++;
    return true;
  }

  protected override unpausePlayback(): boolean {
    if (!this.activePlay || !this.paused) return false;
    this.paused = false;
    this.unpauses++;
    return true;
  }

  protected override stopPlayback(): void {
    this.stops++;
    if (this.activePlay) {
      const cur = this.activePlay;
      this.activePlay = null;
      this.paused = false;
      // Mirror @discordjs/voice AudioPlayer.stop(true): entersState(Idle) resolves cleanly.
      cur.resolve();
    }
  }

  protected override async playOne(file: string): Promise<void> {
    if (this.failNext > 0) {
      this.failNext--;
      throw new Error("simulated play failure");
    }
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    this.activePlay = { file, resolve, reject };
    this.paused = false;
    return promise;
  }

  protected override async transcribeAudio(_file: string): Promise<string> {
    const next = this.nextTranscribeReplies.shift();
    if (next === "defer") {
      const { promise, resolve, reject } = Promise.withResolvers<string>();
      this.pendingTranscriptions.push({ resolve, reject });
      return promise;
    }
    if (next instanceof Error) throw next;
    return next ?? "";
  }
}

const flush = async (n = 6) => {
  for (let i = 0; i < n; i++) await Promise.resolve();
};

/** Feed 20 non-silence packets (400 ms) at 20 ms intervals to trigger tentative barge-in. */
function triggerBargePackets(vc: BargeFakeCall, startMs: number): number {
  let t = startMs;
  for (let i = 0; i < 20; i++) {
    setSystemTime(new Date(t));
    vc.feed(VOICE_PACKET);
    t += 20;
  }
  return t;
}

let active: BargeFakeCall | undefined;
afterEach(() => {
  setSystemTime();
  active?.ownerLeft();
  active = undefined;
});

test("false barge-in (empty transcript): pauses immediately, keeps queue and bargeIns, resumes seamlessly as said", async () => {
  const base = 1_700_000_000_000;
  setSystemTime(new Date(base));
  const vc = (active = new BargeFakeCall());
  vc.ownerJoined();
  vc.queueTranscriptReply("");

  const r1 = vc.speakFile("first explanation");
  const r2 = vc.speakFile("second part");
  await flush();
  expect(vc.isPlaying).toBe(true);

  const afterBurst = triggerBargePackets(vc, base + 500);
  expect(vc.pauses).toBe(1);
  expect(vc.paused).toBe(true);
  expect(vc.stops).toBe(0);
  expect(vc.bargeIns).toBe(0);

  // Silence closes utterance after 1000 ms -> Whisper returns "" -> playback unpauses.
  setSystemTime(new Date(afterBurst + 1_100));
  vc.pollNow();
  await flush();

  expect(vc.unpauses).toBe(1);
  expect(vc.paused).toBe(false);
  expect(vc.stops).toBe(0);
  expect(vc.bargeIns).toBe(0);
  expect(vc.transcripts).toEqual([]);

  vc.finishActivePlay();
  await flush();
  expect(await r1).toBe("said");
  expect(vc.isPlaying).toBe(true);

  vc.finishActivePlay();
  await flush();
  expect(await r2).toBe("said");
  expect(vc.played).toEqual(["first explanation", "second part"]);
});

test("false barge-in (whitespace-only transcript and transcription error): resumes playback cleanly", async () => {
  const base = 1_700_000_100_000;
  setSystemTime(new Date(base));
  const vc = (active = new BargeFakeCall());
  vc.ownerJoined();
  vc.queueTranscriptReply("   \n\t  ", new Error("whisper socket timeout"));

  const r1 = vc.speakFile("long answer");
  await flush();

  // Trigger #1: whitespace-only transcript
  let t = triggerBargePackets(vc, base + 500);
  expect(vc.paused).toBe(true);
  setSystemTime(new Date(t + 1_100));
  vc.pollNow();
  await flush();
  expect(vc.paused).toBe(false);
  expect(vc.unpauses).toBe(1);
  expect(vc.bargeIns).toBe(0);

  // Trigger #2: transcription throws
  t = triggerBargePackets(vc, t + 2_000);
  expect(vc.paused).toBe(true);
  setSystemTime(new Date(t + 1_100));
  vc.pollNow();
  await flush();
  expect(vc.paused).toBe(false);
  expect(vc.unpauses).toBe(2);
  expect(vc.bargeIns).toBe(0);
  expect(vc.transcripts).toEqual([]);

  vc.finishActivePlay();
  await flush();
  expect(await r1).toBe("said");
});

test("real barge-in: pauses at once, confirms on speech, drops queue, returns interrupted, skips hold resume", async () => {
  const base = 1_700_000_200_000;
  setSystemTime(new Date(base));
  const vc = (active = new BargeFakeCall());
  vc.ownerJoined();
  vc.queueTranscriptReply("  Stop and check the logs  ");

  // Start hold music and trigger a hold progress cue ("Still working on it." with resumeHold) plus a queued answer.
  vc.startHold(["track.ogg"]);
  expect(vc.holdStarts).toBe(1);
  const cueP = vc.cue();
  await flush();
  const rQueued = vc.speakFile("queued follow-up");
  await flush();
  expect(vc.isPlaying).toBe(true);

  const t = triggerBargePackets(vc, base + 500);
  expect(vc.paused).toBe(true);
  expect(vc.stops).toBe(0);
  expect(vc.bargeIns).toBe(0);

  setSystemTime(new Date(t + 1_100));
  vc.pollNow();
  await flush();

  expect(vc.bargeIns).toBe(1);
  expect(vc.stops).toBe(1);
  expect(vc.unpauses).toBe(0);
  expect(vc.transcripts).toEqual(["Stop and check the logs"]);
  expect(await rQueued).toBe("interrupted");
  await cueP;
  // Interrupted hold cue must NOT restart hold music over the owner's turn.
  expect(vc.holdStarts).toBe(1);
});

test("real barge-in on regular speakFile resolves SpeakResult as interrupted (not said)", async () => {
  const base = 1_700_000_250_000;
  setSystemTime(new Date(base));
  const vc = (active = new BargeFakeCall());
  vc.ownerJoined();
  vc.queueTranscriptReply("Wait a second");

  const r1 = vc.speakFile("main explanation");
  await flush();
  const t = triggerBargePackets(vc, base + 300);
  setSystemTime(new Date(t + 1_100));
  vc.pollNow();
  await flush();

  expect(await r1).toBe("interrupted");
  expect(vc.bargeIns).toBe(1);
  expect(vc.transcripts).toEqual(["Wait a second"]);
});

test("concurrent Utterance #2 during empty Utterance #1: stays paused until #2 resolves (confirm, empty, and <120ms discard)", async () => {
  // Case A: Utterance #1 empty, Utterance #2 is real speech -> confirms barge-in
  {
    const base = 1_700_000_300_000;
    setSystemTime(new Date(base));
    const vc = (active = new BargeFakeCall());
    vc.ownerJoined();
    vc.queueTranscriptReply("defer", "defer");

    const r1 = vc.speakFile("answer A");
    await flush();
    let t = triggerBargePackets(vc, base + 200);
    setSystemTime(new Date(t + 1_100));
    vc.pollNow(); // starts Utterance #1 transcription (deferred)
    expect(vc.pendingTranscriptionCount).toBe(1);

    // Owner starts speaking Utterance #2 while Utterance #1 is still transcribing.
    t += 1_200;
    for (let i = 0; i < 8; i++) {
      setSystemTime(new Date(t + i * 20));
      vc.feed(VOICE_PACKET);
    }

    // Utterance #1 finishes empty: must stay paused because seg.isOpen is true!
    vc.resolvePendingTranscription(0, "");
    await flush();
    expect(vc.paused).toBe(true);
    expect(vc.unpauses).toBe(0);

    // Utterance #2 ends and transcribes real speech -> confirms barge-in.
    setSystemTime(new Date(t + 1_300));
    vc.pollNow();
    expect(vc.pendingTranscriptionCount).toBe(2);
    vc.resolvePendingTranscription(1, "Actually stop");
    await flush();

    expect(await r1).toBe("interrupted");
    expect(vc.bargeIns).toBe(1);
    expect(vc.unpauses).toBe(0);
    expect(vc.transcripts).toEqual(["Actually stop"]);
    vc.ownerLeft();
  }

  // Case B: Utterance #1 empty, Utterance #2 also empty -> resumes once #2 finishes
  {
    const base = 1_700_000_400_000;
    setSystemTime(new Date(base));
    const vc = (active = new BargeFakeCall());
    vc.ownerJoined();
    vc.queueTranscriptReply("defer", "defer");

    const r1 = vc.speakFile("answer B");
    await flush();
    let t = triggerBargePackets(vc, base + 200);
    setSystemTime(new Date(t + 1_100));
    vc.pollNow();

    t += 1_200;
    for (let i = 0; i < 8; i++) {
      setSystemTime(new Date(t + i * 20));
      vc.feed(VOICE_PACKET);
    }
    vc.resolvePendingTranscription(0, "");
    await flush();
    expect(vc.paused).toBe(true);
    expect(vc.unpauses).toBe(0);

    setSystemTime(new Date(t + 1_300));
    vc.pollNow();
    vc.resolvePendingTranscription(1, "");
    await flush();

    expect(vc.paused).toBe(false);
    expect(vc.unpauses).toBe(1);
    vc.finishActivePlay();
    await flush();
    expect(await r1).toBe("said");
    vc.ownerLeft();
  }

  // Case C: Utterance #1 empty, Utterance #2 is a short <120 ms click ("discard") -> resumes on discard
  {
    const base = 1_700_000_500_000;
    setSystemTime(new Date(base));
    const vc = (active = new BargeFakeCall());
    vc.ownerJoined();
    vc.queueTranscriptReply("defer");

    const r1 = vc.speakFile("answer C");
    await flush();
    let t = triggerBargePackets(vc, base + 200);
    setSystemTime(new Date(t + 1_100));
    vc.pollNow();

    // Feed only 3 packets (60 ms < minVoicedMs 120 ms) while Utterance #1 is transcribing.
    t += 1_200;
    for (let i = 0; i < 3; i++) {
      setSystemTime(new Date(t + i * 20));
      vc.feed(VOICE_PACKET);
    }
    vc.resolvePendingTranscription(0, "");
    await flush();
    expect(vc.paused).toBe(true);
    expect(vc.unpauses).toBe(0);

    // 1000 ms later, poll() discards the 60 ms click and resumes playback.
    setSystemTime(new Date(t + 1_200));
    vc.pollNow();
    await flush();
    expect(vc.paused).toBe(false);
    expect(vc.unpauses).toBe(1);
    expect(vc.bargeIns).toBe(0);

    vc.finishActivePlay();
    await flush();
    expect(await r1).toBe("said");
  }
});

test("ownerLeft while paused yields missed (not said) and stale epoch-1 transcription never blocks or confirms epoch-3", async () => {
  const base = 1_700_000_600_000;
  setSystemTime(new Date(base));
  const vc = (active = new BargeFakeCall());
  vc.ownerJoined();
  vc.queueTranscriptReply("defer", "");

  const r1 = vc.speakFile("answer before leave");
  await flush();
  let t = triggerBargePackets(vc, base + 200);
  setSystemTime(new Date(t + 1_100));
  vc.pollNow(); // epoch-1 transcription in flight (index 0)
  expect(vc.pendingTranscriptionCount).toBe(1);

  // Owner leaves while paused: stopPlayback fires, r1 must be "missed" (NOT "said").
  vc.ownerLeft();
  await flush();
  expect(await r1).toBe("missed");

  // Owner rejoins and starts a fresh answer; finish lead + replayed missed answer first.
  vc.ownerJoined();
  await flush();
  if (vc.isPlaying) {
    vc.finishActivePlay();
    await flush();
  }
  const r2 = vc.speakFile("answer after rejoin");
  await flush();
  if (vc.isPlaying && vc.played.length === 1) {
    vc.finishActivePlay();
    await flush();
  }

  t = triggerBargePackets(vc, base + 10_000);
  expect(vc.paused).toBe(true);

  // Stale epoch-1 resolves with real text while epoch-3 is paused: MUST NOT confirm epoch-3!
  vc.resolvePendingTranscription(0, "stale speech from before leave");
  await flush();
  expect(vc.paused).toBe(true);
  expect(vc.bargeIns).toBe(0);

  // Epoch-3 finishes empty: MUST resume playback (epoch-1 did not leak bargeTranscribing!).
  setSystemTime(new Date(t + 1_100));
  vc.pollNow();
  await flush();
  expect(vc.paused).toBe(false);
  expect(vc.unpauses).toBe(1);
  expect(vc.bargeIns).toBe(0);

  vc.finishActivePlay();
  await flush();
  expect(await r2).toBe("said");
});

test("mid-pause playOne error retries attempt 2 with restored echo suppression and ignores stale attempt-1 empty transcript", async () => {
  const base = 1_700_000_700_000;
  setSystemTime(new Date(base));
  const vc = (active = new BargeFakeCall());
  vc.ownerJoined();
  vc.queueTranscriptReply("defer");

  const r1 = vc.speakFile("retry after pause drop");
  await flush();
  const t = triggerBargePackets(vc, base + 200);
  setSystemTime(new Date(t + 1_100));
  vc.pollNow(); // attempt-1 transcription in flight

  // Player fails mid-pause -> pump retries attempt 2 cleanly.
  vc.failActivePlay("mid-pause socket drop");
  await flush();
  expect(vc.isPlaying).toBe(true);
  expect(vc.paused).toBe(false);

  // Stale attempt-1 transcription resolves empty -> must not interfere with attempt 2.
  vc.resolvePendingTranscription(0, "");
  await flush();
  expect(vc.unpauses).toBe(0);

  // Echo suppression must be restored on attempt 2: 8 packets (160 ms >= minVoicedMs 120 ms,
  // < BARGE_PACKETS 20) would transcribe if speakingUntil were 0, so count must stay 1.
  for (let i = 0; i < 8; i++) {
    setSystemTime(new Date(t + 2_000 + i * 20));
    vc.feed(VOICE_PACKET);
  }
  setSystemTime(new Date(t + 3_300));
  vc.pollNow();
  await flush();
  expect(vc.pendingTranscriptionCount).toBe(1); // no new transcription started

  vc.finishActivePlay();
  await flush();
  expect(await r1).toBe("said");
});

test("mid-pause playOne error while seg.isOpen resets stale partial utterance on retry attempt 2", async () => {
  const base = 1_700_000_750_000;
  setSystemTime(new Date(base));
  const vc = (active = new BargeFakeCall());
  vc.ownerJoined();
  vc.queueTranscriptReply("stale partial text");

  const r1 = vc.speakFile("retry while seg open");
  await flush();
  // Trigger pause (seg is now open with 400 ms voiced packets, not yet polled).
  const t = triggerBargePackets(vc, base + 200);
  expect(vc.paused).toBe(true);

  // Player errors while bargePending && seg.isOpen -> attempt 2 must discard the stale open utterance.
  vc.failActivePlay("mid-pause drop before poll");
  await flush();
  expect(vc.isPlaying).toBe(true);
  expect(vc.paused).toBe(false);

  // Advance past silenceMs and poll: stale open utterance was cleared, so nothing transcribes.
  setSystemTime(new Date(t + 1_200));
  vc.pollNow();
  await flush();
  expect(vc.transcripts).toEqual([]);

  vc.finishActivePlay();
  await flush();
  expect(await r1).toBe("said");
});

test("confirmed barge-in clears holdAfterSpeech so hold music does not start over the owner's turn", async () => {
  const base = 1_700_000_780_000;
  setSystemTime(new Date(base));
  const vc = (active = new BargeFakeCall());
  vc.ownerJoined();
  vc.queueTranscriptReply("Cancel that");

  const r1 = vc.speakFile("One moment.");
  await flush();
  // Calling startHold while pumping queues holdAfterSpeech.
  vc.startHold(["track.ogg"]);
  expect(vc.holdStarts).toBe(0);

  const t = triggerBargePackets(vc, base + 200);
  setSystemTime(new Date(t + 1_100));
  vc.pollNow();
  await flush();

  expect(await r1).toBe("interrupted");
  expect(vc.holdStarts).toBe(0);
  expect(vc.transcripts).toEqual(["Cancel that"]);
});

test("fallback when pausePlayback returns false stops immediately without hanging", async () => {
  const base = 1_700_000_800_000;
  setSystemTime(new Date(base));
  const vc = (active = new BargeFakeCall());
  vc.canPause = false;
  vc.ownerJoined();
  vc.queueTranscriptReply("Immediate stop");

  const r1 = vc.speakFile("buffering item");
  const r2 = vc.speakFile("queued item");
  await flush();

  const t = triggerBargePackets(vc, base + 200);
  await flush();
  expect(vc.pauses).toBe(0);
  expect(vc.stops).toBe(1);
  expect(vc.bargeIns).toBe(1);
  expect(await r1).toBe("interrupted");
  expect(await r2).toBe("interrupted");

  setSystemTime(new Date(t + 1_100));
  vc.pollNow();
  await flush();
  expect(vc.transcripts).toEqual(["Immediate stop"]);
});

test("CallSpeaker integration: false barge-in preserves remaining sentences; confirmed barge-in halts them", async () => {
  const makeVoice = (vc: BargeFakeCall) => ({
    synthesize: async (text: string) => {
      const dir = mkdtempSync(join(tmpdir(), "cs-synth-"));
      const out = join(dir, "s.ogg");
      writeFileSync(out, text);
      return out;
    },
    prepare: async (src: string) => {
      const dir = mkdtempSync(join(tmpdir(), "cs-prep-"));
      const out = join(dir, "p.ogg");
      writeFileSync(out, readFileSync(src, "utf8"));
      return out;
    },
    queue: (ready: string, opts: { keep: boolean }): Promise<SpeakResult> => vc.queueReady(ready, opts),
    remove: (file: string) => rmSync(dirname(file), { recursive: true, force: true }),
    bargeIns: () => vc.bargeIns,
    log: () => {},
  });

  // False barge-in: both sentences complete cleanly
  {
    const base = 1_700_000_900_000;
    setSystemTime(new Date(base));
    const vc = (active = new BargeFakeCall());
    vc.ownerJoined();
    vc.queueTranscriptReply("");

    const speaker = new CallSpeaker(makeVoice(vc));
    expect(speaker.say("First sentence.")).toBe(true);
    expect(speaker.say("Second sentence.")).toBe(true);
    await speaker.queued();
    await flush(6);
    expect(vc.isPlaying).toBe(true);

    // False barge-in during Sentence 1 -> resumes Sentence 1, Sentence 2 still plays!
    const t = triggerBargePackets(vc, base + 200);
    expect(vc.paused).toBe(true);
    setSystemTime(new Date(t + 1_100));
    vc.pollNow();
    await flush(6);
    expect(vc.paused).toBe(false);
    expect(vc.bargeIns).toBe(0);

    vc.finishActivePlay();
    await flush(6);
    vc.finishActivePlay();
    await flush(6);
    const done = await speaker.done();
    expect(done.said).toEqual(["First sentence.", "Second sentence."]);
    expect(done.notice).toBeNull();
    vc.ownerLeft();
  }

  // Confirmed barge-in: halts Sentence 1 & Sentence 2, does not report cut-off Sentence 1 as said
  {
    const base = 1_700_001_000_000;
    setSystemTime(new Date(base));
    const vc = (active = new BargeFakeCall());
    vc.ownerJoined();
    vc.queueTranscriptReply("Hold on");

    const speaker = new CallSpeaker(makeVoice(vc));
    expect(speaker.say("First sentence.")).toBe(true);
    expect(speaker.say("Second sentence.")).toBe(true);
    await speaker.queued();
    await flush(6);
    expect(vc.isPlaying).toBe(true);

    const t = triggerBargePackets(vc, base + 200);
    setSystemTime(new Date(t + 1_100));
    vc.pollNow();
    await flush(6);

    const done = await speaker.done();
    expect(done.said).toEqual([]);
    expect(done.notice).toBeNull();
    expect(vc.bargeIns).toBe(1);
    expect(vc.transcripts).toEqual(["Hold on"]);
    expect(speaker.say("Third sentence.")).toBe(false);
  }
});
