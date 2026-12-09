import { describe, expect, test } from "bun:test";
import { appendFileSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { formatHeartbeat, RunHeartbeat, type HeartbeatView, type TreeSample } from "../../src/jobs/heartbeat.ts";
import { formatMachineLine, HOST_EMOJI, resolveMachine } from "../../src/mirror/hostlabel.ts";
import { LocalOmpChat, renderStatus } from "../../src/jobs/localomp.ts";
import { HOST_EMOJI as MQ_HOST_EMOJI } from "../../src/board/masterqueue.ts";
import { Mirror, renderProgress, type MirrorEntry, type Progress } from "../../src/mirror/mirror.ts";
import { isStatusCard, isWorkingCard } from "../../src/mirror/statuskeeper.ts";

const T0 = Date.parse("2026-11-23T21:00:00Z");
const tree = (): TreeSample => ({ alive: true, procs: 3, ticks: new Map(), ioBytes: 0 });
const hbView = (o: Partial<HeartbeatView> = {}): HeartbeatView => ({
  now: T0 + 91_000,
  startedAt: T0,
  tree: tree(),
  cpuPct: 42,
  ioBps: 2048,
  lastWrite: T0 + 80_000,
  toolCalls: 4,
  pending: [],
  lastKind: "model",
  subagents: [],
  model: "antigravity-cli/gemini-4-neon",
  thinking: "low (auto)",
  ...o,
});

describe("hostlabel: canonical host classification and formatting", () => {
  test("exports the same canonical HOST_EMOJI map re-exported by masterqueue", () => {
    expect(MQ_HOST_EMOJI).toBe(HOST_EMOJI);
    expect(HOST_EMOJI).toEqual({ rig: "🖥️", boat: "⛵", mac: "💻", vps: "☁️" });
  });

  test("classifies rig host variants", () => {
    for (const raw of ["rig", "omarchy-rig", "omarchy-rig.example-tailnet.ts.net", "rig-dev", "RIG"]) {
      expect(resolveMachine(raw)).toEqual({ kind: "rig", emoji: "🖥️", name: "rig" });
      expect(formatMachineLine(raw)).toBe("🖥️ Machine: rig");
    }
  });

  test("classifies Mac host variants including markdown-wrapped and underscore-delimited input", () => {
    for (const raw of ["mac", "omarchy-mac", "mac-dev", "mac_dev", "mac_studio", "macbook-pro", "`Mac`", "_mac_", "**omarchy-mac**"]) {
      expect(resolveMachine(raw)).toEqual({ kind: "mac", emoji: "💻", name: "Mac" });
      expect(formatMachineLine(raw)).toBe("💻 Machine: Mac");
    }
  });

  test("classifies Boat host variants before Mac (boat-mac resolves to boat)", () => {
    for (const raw of ["boat", "boat-mac", "boat-sandbox", "boat_sandbox", "fm-boat-worker", "boat.dev"]) {
      expect(resolveMachine(raw)).toEqual({ kind: "boat", emoji: "⛵", name: "boat" });
      expect(formatMachineLine(raw)).toBe("⛵ Machine: boat");
    }
  });

  test("classifies RemoteVPS and underscore rig host variants", () => {
    expect(resolveMachine("rig_dev")).toEqual({ kind: "rig", emoji: "🖥️", name: "rig" });
    for (const raw of ["vps", "vps_prod", "remote-vps", "quant-vps", "remote-vps:vertex-web"]) {
      expect(resolveMachine(raw)).toEqual({ kind: "vps", emoji: "☁️", name: "RemoteVPS" });
      expect(formatMachineLine(raw)).toBe("☁️ Machine: RemoteVPS");
    }
  });

  test("falls back cleanly for custom unrecognized hostnames without misclassifying windows-rig", () => {
    expect(resolveMachine("windows-rig")).toEqual({ kind: "custom", emoji: "🖥️", name: "windows-rig" });
    expect(formatMachineLine("windows-rig")).toBe("🖥️ Machine: windows-rig");
    expect(resolveMachine("dev-box")).toEqual({ kind: "custom", emoji: "🖥️", name: "dev-box" });
    expect(resolveMachine("this machine")).toEqual({ kind: "custom", emoji: "🖥️", name: "this machine" });
  });

  test("sanitizes markdown, control/bidi chars, trims after 40-char cap, and redacts plain, wrapped, and split secrets", () => {
    expect(formatMachineLine("dev * box [x](https://example.com)\u202e\nnext")).toBe("🖥️ Machine: dev box xhttps://example.com next");
    const longHost = `${"a".repeat(39)} trailing-words`;
    expect(resolveMachine(longHost)).toEqual({ kind: "custom", emoji: "🖥️", name: "a".repeat(39) });
    const discordTok = ["MTU2MTgzMjU5MzQ0NjUzNTI2OQ", "GEaXVp", "Fley82ip5lJyWbruH_Q5mNqcsO-nXW4ek9TfWM"].join(".");
    // Plain and markdown-wrapped pure secrets fall back to unknown instead of advertising a redaction placeholder.
    for (const wrapped of [discordTok, `\`${discordTok}\``, `**${discordTok}**`]) {
      expect(resolveMachine(wrapped)).toEqual({ kind: "unknown", emoji: "❓", name: "unknown" });
      expect(formatMachineLine(wrapped)).toBe("❓ Machine: unknown");
    }
    // A secret split by stripped markdown characters is caught by the second redaction pass and never leaked.
    const splitSecret = `sk-ant-*${"a".repeat(28)}`;
    const splitRes = resolveMachine(splitSecret);
    expect(splitRes.name).not.toContain("sk-ant-");
    expect(splitRes).toEqual({ kind: "unknown", emoji: "❓", name: "unknown" });
    // Host containing an embedded secret redacts the secret before truncation.
    const mixed = formatMachineLine(`box-${discordTok}`);
    expect(mixed).not.toContain("MTU2MTgz");
  });

  test("falls back to unknown on missing, empty, or unknown input", () => {
    for (const raw of [undefined, "", "   ", "unknown", "UNKNOWN", "*UNKNOWN*", "_unknown_", "\n\t"]) {
      expect(resolveMachine(raw)).toEqual({ kind: "unknown", emoji: "❓", name: "unknown" });
      expect(formatMachineLine(raw)).toBe("❓ Machine: unknown");
    }
  });
});

describe("formatHeartbeat and RunHeartbeat machine line", () => {
  test("renders machine line between Alive verdict and Model line for rig, Mac, boat, RemoteVPS, custom, and empty host", () => {
    const cases: [string, string][] = [
      ["omarchy-rig", "🖥️ Machine: rig"],
      ["omarchy-mac", "💻 Machine: Mac"],
      ["boat-mac", "⛵ Machine: boat"],
      ["remote-vps", "☁️ Machine: RemoteVPS"],
      ["dev-box", "🖥️ Machine: dev-box"],
      ["", "❓ Machine: unknown"],
    ];
    for (const [host, expected] of cases) {
      const text = formatHeartbeat(hbView({ host }));
      const lines = text.split("\n");
      expect(lines[0]).toContain("Working… 1m 31s");
      expect(lines[1]).toContain("🟢 **Alive** · checked <t:");
      expect(lines[2]).toBe(expected);
      expect(lines[3]).toBe("🤖 Model: `antigravity-cli/gemini-4-neon`");
      expect(lines[4]).toBe("🧠 Reasoning: low (auto)");
      expect(lines.at(-1)).toBe("🛠️ **Last tool:** none yet");
    }
  });

  test("omits machine line when host is undefined", () => {
    const text = formatHeartbeat(hbView({ host: undefined }));
    expect(text).not.toContain("Machine:");
    expect(text.split("\n")[2]).toBe("🤖 Model: `antigravity-cli/gemini-4-neon`");
  });

  test("enforces Discord 2000-character limit while preserving header, verdict, machine line, and final Last tool line", () => {
    // 35 running subagents with 40-char names make `waitText` (~1520 chars) + 5 verbose subagent lines (~950 chars)
    // exceed 2000 chars (~2900 chars unclipped), genuinely exercising the truncation guard.
    const subs = Array.from({ length: 35 }, (_, i) => ({
      name: `Subagent_${String(i).padStart(2, "0")}_${"n".repeat(28)}`,
      lastWrite: T0 + 85_000,
      toolCalls: 12,
      pending: [{ id: `p${i}`, name: `long_tool_name_${i}`, intent: "x".repeat(80), since: T0 }],
      lastTool: null,
      done: false,
      model: `provider/very-long-subagent-model-name-${i}-${"m".repeat(20)}`,
    }));
    const big = formatHeartbeat(
      hbView({
        host: "omarchy-rig",
        now: T0 + 15 * 60_000,
        lastWrite: T0,
        cpuPct: 0,
        childCpuPct: 0,
        ioBps: 0,
        model: `provider/${"m".repeat(70)}`,
        thinking: "xhigh (auto)",
        pending: [{ id: "m1", name: "wait", intent: "wait for subagents", since: T0 }],
        subagents: subs,
        lastTool: { id: "r1", name: "read", intent: "inspect config", since: T0 + 60_000 },
        lastToolRunning: false,
      }),
    );
    expect(big.length).toBeLessThanOrEqual(2000);
    const lines = big.split("\n");
    expect(lines[0]).toContain("Working…");
    expect(lines[1]).toContain("🟠 **The running tool may be hung:**");
    expect(lines[2]).toBe("🖥️ Machine: rig");
    // Middle lines were genuinely trimmed so the total fit within 2000 chars.
    expect(big).not.toContain("+30 more subagents");
    expect(lines.at(-1)).toBe("🛠️ **Last tool:** `read`: inspect config · done · called 14m");
  });

  test("RunHeartbeat passes explicit host into sample() and tick() and omits when not provided", () => {
    const dir = mkdtempSync(join(tmpdir(), "hb-host-"));
    const withHost = new RunHeartbeat(T0, dir, undefined, "anthropic/claude-opus-5-5", "high", undefined, "omarchy-rig");
    const out = withHost.tick(T0 + 5_000);
    expect(out).toContain("🖥️ Machine: rig");
    expect(withHost.lastView?.host).toBe("omarchy-rig");

    const withoutHost = new RunHeartbeat(T0, dir, undefined, "anthropic/claude-opus-5-5", "high", undefined);
    expect(withoutHost.tick(T0 + 5_000)).not.toContain("Machine:");
    expect(withoutHost.lastView?.host).toBeUndefined();
  });
});

describe("mirror renderProgress and Mirror.tail machine line", () => {
  const working: Progress = {
    startTs: T0,
    lastTs: T0 + 10_000,
    count: 2,
    steps: [{ ts: T0 + 5_000, label: "read · config" }],
    state: "working",
    model: "anthropic/claude-opus-5-5",
    thinking: "low (auto)",
  };

  test("renders machine line while working for rig, Mac, boat, and unknown host, and keeps line 1 status-card detectors intact", () => {
    for (const [host, expected] of [
      ["rig", "🖥️ Machine: rig"],
      ["mac", "💻 Machine: Mac"],
      ["boat", "⛵ Machine: boat"],
      ["", "❓ Machine: unknown"],
    ] as const) {
      const text = renderProgress("my-tab", working, host);
      const lines = text.split("\n");
      expect(isStatusCard(text)).toBe(true);
      expect(isWorkingCard(text)).toBe(true);
      expect(lines[1]).toBe(expected);
      expect(lines[2]).toBe("🤖 Model: `anthropic/claude-opus-5-5`");
      expect(lines[3]).toBe("🧠 Reasoning: low (auto)");
    }
  });

  test("omits machine line when host is undefined or progress is done/stopped", () => {
    expect(renderProgress("my-tab", working)).not.toContain("Machine:");
    expect(renderProgress("my-tab", { ...working, state: "done" }, "rig")).not.toContain("Machine:");
    expect(renderProgress("my-tab", { ...working, state: "stopped", reason: "aborted" }, "mac")).not.toContain("Machine:");
  });

  test("Mirror.tail passes e.machine (both rig and mac) through #flush to renderProgress", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mirror-host-"));
    const rigSession = join(dir, "rig.jsonl");
    writeFileSync(rigSession, "");
    const m = new Mirror(null, join(dir, "agents.json"));
    const rigEntry: MirrorEntry = {
      machine: "rig",
      paneId: "wB:p1",
      tabId: "wB:t1",
      workspace: "wB",
      tab: "rig-tab",
      name: "rig-tab",
      channelId: "C1",
      archived: false,
      sessionFile: rigSession,
    };
    const macEntry: MirrorEntry = {
      machine: "mac",
      paneId: "wM:p1",
      tabId: "wM:t1",
      workspace: "wM",
      tab: "mac-tab",
      name: "mac-tab",
      channelId: "C2",
      archived: false,
      sessionFile: "/remote/mac.jsonl",
      progress: {
        startTs: T0,
        lastTs: T0 + 5_000,
        count: 1,
        steps: [{ ts: T0 + 5_000, label: "read · notes" }],
        state: "working",
      },
    };
    m.entries = [rigEntry, macEntry];
    m.hostOk.set("mac", false); // skip SSH read while still exercising #flush for macEntry
    m.setStatusMsg("C2", "M2");
    const posted = new Map<string, string>();
    const status = async (ch: string, text: string, msgId?: string) => {
      posted.set(ch, text);
      return msgId ?? `M-${ch}`;
    };
    await m.tail(async () => {}, status);
    const ts = new Date(T0).toISOString();
    appendFileSync(
      rigSession,
      `${JSON.stringify({ type: "message", timestamp: ts, message: { role: "user", content: [{ type: "text", text: "go" }] } })}\n` +
        `${JSON.stringify({ type: "message", timestamp: ts, message: { role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id: "t1", name: "read", arguments: { path: "a" } }] } })}\n`,
    );
    await m.tail(async () => {}, status);
    expect(posted.get("C1")?.split("\n")[1]).toBe("🖥️ Machine: rig");
    expect(posted.get("C2")?.split("\n")[1]).toBe("💻 Machine: Mac");
  });
});

describe("localomp renderStatus and LocalOmpChat machine line", () => {
  test("renders machine line while working when host is provided and omits when done or undefined", () => {
    expect(renderStatus({ label: "🧠 local-omp", elapsedMs: 5_000, tools: ["read"], done: false, host: "omarchy-rig" })).toBe(
      "🧠 local-omp · ⚙️ Working… 5s · 1 tool\n🖥️ Machine: rig\n🔧 read",
    );
    expect(renderStatus({ label: "🧠 local-omp", elapsedMs: 5_000, tools: [], done: false, host: "omarchy-mac" })).toContain("\n💻 Machine: Mac");
    expect(renderStatus({ label: "🧠 local-omp", elapsedMs: 5_000, tools: [], done: false, host: "boat" })).toContain("\n⛵ Machine: boat");
    expect(renderStatus({ label: "🧠 local-omp", elapsedMs: 5_000, tools: [], done: false, host: "" })).toContain("\n❓ Machine: unknown");
    expect(renderStatus({ label: "🧠 local-omp", elapsedMs: 5_000, tools: [], done: false })).not.toContain("Machine:");
    expect(renderStatus({ label: "🧠 local-omp", elapsedMs: 5_000, tools: ["read"], done: true, host: "omarchy-rig" })).not.toContain("Machine:");
  });

  test("LocalOmpChat harness forwards Deps.host while working and omits it on final Done edit", async () => {
    const dir = mkdtempSync(join(tmpdir(), "localomp-host-"));
    const sent: string[] = [];
    const edits: { text: string; final?: boolean }[] = [];
    const delivered: string[] = [];
    const events = [
      { type: "session", id: "s1" },
      { type: "message_end", message: { role: "assistant", provider: "local-coder", model: "local-coder", content: [{ type: "text", text: "done" }] } },
    ];
    const chat = new LocalOmpChat({
      stateDir: dir,
      workDir: join(dir, "work"),
      ompBin: process.execPath,
      editEveryMs: 0,
      host: "omarchy-rig",
      fetch: (async () => new Response("ok", { status: 200 })) as unknown as typeof fetch,
      send: async (text) => {
        sent.push(text);
        return { edit: async (t, final) => void edits.push({ text: t, final }) };
      },
      deliver: async (answer) => void delivered.push(answer),
      spawn: () => ({
        stdout: Readable.from([`${events.map((e) => JSON.stringify(e)).join("\n")}\n`]),
        stderr: null,
        kill: () => {},
        exited: Promise.resolve(0),
      }),
    });
    await chat.handle("hello");
    expect(sent[0]).toContain("⚙️ Working…");
    expect(sent[0]).toContain("🖥️ Machine: rig");
    expect(edits.at(-1)?.final).toBe(true);
    expect(edits.at(-1)?.text).toContain("✅ Done in");
    expect(edits.at(-1)?.text).not.toContain("Machine:");
    expect(delivered).toEqual(["done"]);
  });
});
