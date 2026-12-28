// Card approve-button-ack-in-time (owner 2026-12-27): he tapped Approve twice, the command ran once, and Discord showed only
// "did not respond in time". The acknowledgement goes first, and the status also shows when the tap expired.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MessageFlags } from "discord.js";
import { Approvals, DENIED_LINE } from "../../src/ask/approvals.ts";
import { type ApproveDeps, handleApprovePress, handleDenyPress } from "../../src/ask/denybutton.ts";
import { cancelEntry, createEntry, hashEntry, readReceipt, writePosted, writeReceipt } from "../../gate/queue.ts";
import { fakePress } from "./approval-press.ts";

const quiet: ApproveDeps["quiet"] = { flags: MessageFlags.SuppressNotifications, allowedMentions: { parse: [] } };
const RUNNING = (id: string) => `▶️ \`${id}\` approved — running. The result follows here.`;

let dir: string;
let ran: string;
let logs: string[];
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "approve-press-"));
  ran = join(dir, "ran.txt");
  logs = [];
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** A posted request with a real command, as after a bot start; the command adds one line to `ran`. */
function request(after = "") {
  const e = createEntry(dir, { command: `echo x >> ${ran}${after}`, cwd: dir, reason: "r", channelId: "c", sessionKey: "s", runId: "r" });
  writePosted(dir, { id: e.id, hash: hashEntry(e) });
  return e.id;
}
function manager() {
  return new Approvals({ queueDir: dir, trusted: () => true, log: () => {}, send: async () => {}, privateChannel: async () => null, herdr: () => ({ code: 1, out: "" }) });
}
const deps = (mgr: Approvals, calls: { kind: string }[], over: Partial<ApproveDeps> = {}): ApproveDeps => ({
  allowed: true,
  quiet,
  log: (s) => void logs.push(s),
  approve: (id) => { calls.push({ kind: "approve" }); return mgr.approveButton(id, "the owner"); },
  outcome: (id) => mgr.outcome(id),
  changed: () => void calls.push({ kind: "changed" }),
  ...over,
});
const lines = () => (existsSync(ran) ? readFileSync(ran, "utf8").trim().split("\n").length : 0);
async function finished(id: string) {
  for (let n = 0; n < 500 && !readReceipt(dir, id); n++) await Bun.sleep(10);
  return readReceipt(dir, id);
}
/** What the owner sees: the status texts and the last edit. */
const seen = (calls: { kind: string; arg?: unknown }[]) => ({
  texts: calls.filter((c) => c.kind === "message.reply" || c.kind === "followUp").map((c) => (c.arg as { content: string }).content),
  edits: calls.filter((c) => c.kind === "message.edit").map((c) => c.arg),
});

describe("Approve tap", () => {
  test("in time: acknowledge first, then the command, the status, the buttons, and the boards last", async () => {
    const id = request();
    const { i, calls } = fakePress(`approve:${id}`);
    expect(await handleApprovePress(i, deps(manager(), calls))).toBe("started");
    expect(calls.map((c) => c.kind)).toEqual(["deferUpdate", "approve", "message.edit", "message.reply", "changed"]);
    expect(calls[2]!.arg).toEqual({ components: [] });
    expect(calls[3]!.arg).toEqual({ content: RUNNING(id), ...quiet, failIfNotExists: false });
    expect((await finished(id))?.exitCode).toBe(0);
    expect(lines()).toBe(1);
    expect(logs).toEqual([expect.stringMatching(new RegExp(`^approve-button: ${id} -> started \\(tap \\d+ ms old\\)$`))]);
  });

  test("expired: the status shows, the buttons go, the command runs once; a second tap says it already ran", async () => {
    const id = request();
    const mgr = manager();
    const first = fakePress(`approve:${id}`, { expired: true });
    expect(await handleApprovePress(first.i, deps(mgr, first.calls))).toBe("started");
    expect(seen(first.calls)).toEqual({ texts: [RUNNING(id)], edits: [{ components: [] }] });
    await finished(id);
    const ranText = `\`${id}\` already ran one time (exit 0; approved by the owner with the Discord button). Nothing new was started.`;
    const second = fakePress(`approve:${id}`, { expired: true });
    expect(await handleApprovePress(second.i, deps(mgr, second.calls))).toBe("gone");
    expect(seen(second.calls)).toEqual({ texts: [ranText], edits: [{ components: [] }] });
    // After the result is posted the manager no longer knows the request.
    await mgr.tick();
    const third = fakePress(`approve:${id}`);
    expect(await handleApprovePress(third.i, deps(mgr, third.calls))).toBe("unknown");
    expect(seen(third.calls).texts).toEqual([ranText]);
    expect(lines()).toBe(1);
  });

  test("a second tap while the command runs says it was already approved; a failed command is not called exit 0", async () => {
    const id = request("; sleep 0.3; exit 3");
    const mgr = manager();
    const taps = [fakePress(`approve:${id}`, { expired: true }), fakePress(`approve:${id}`, { expired: true })];
    expect(await Promise.all(taps.map((t) => handleApprovePress(t.i, deps(mgr, t.calls))))).toEqual(["started", "gone"]);
    expect(seen(taps[1]!.calls).texts).toEqual([`\`${id}\` was already approved. It runs only one time, so nothing new was started. No result yet: it still runs, or a bot restart stopped it.`]);
    await finished(id);
    for (const posted of [false, true]) {
      if (posted) await mgr.tick();
      const later = fakePress(`approve:${id}`);
      expect(await handleApprovePress(later.i, deps(mgr, later.calls))).toBe(posted ? "unknown" : "gone");
      expect(seen(later.calls).texts[0]).toContain("already ran one time (exit 3;");
    }
    expect(lines()).toBe(1);
  });

  test("an acknowledgement that never ends holds back nothing", async () => {
    const id = request();
    const { i, calls } = fakePress(`approve:${id}`, { hang: true });
    expect(await handleApprovePress(i, deps(manager(), calls))).toBe("started");
    expect(seen(calls)).toEqual({ texts: [RUNNING(id)], edits: [{ components: [] }] });
    expect((await finished(id))?.exitCode).toBe(0);
    expect(lines()).toBe(1);
  });

  test("a refused reply: the status goes through the acknowledged tap", async () => {
    const id = request();
    const { i, calls } = fakePress(`approve:${id}`, { noReply: true });
    await handleApprovePress(i, deps(manager(), calls));
    expect(calls.map((c) => c.kind)).toEqual(["deferUpdate", "approve", "message.edit", "followUp", "changed"]);
    expect(seen(calls).texts).toEqual([RUNNING(id)]);
    await finished(id);
  });

  test("archived thread: the reply opens it, then the buttons go; the thread is not archived again", async () => {
    const id = request();
    const { i, calls } = fakePress(`approve:${id}`, { expired: true, archived: true });
    await handleApprovePress(i, deps(manager(), calls));
    expect(calls.map((c) => c.kind)).toEqual(["deferUpdate", "approve", "message.edit", "message.reply", "message.edit", "changed"]);
    await finished(id);
  });

  test("Discord refuses everything: the command still runs, and the log names each step", async () => {
    const id = request();
    const { i, calls } = fakePress(`approve:${id}`, { expired: true, noReply: true, editFails: true });
    expect(await handleApprovePress(i, deps(manager(), calls))).toBe("started");
    expect(calls.at(-1)!.kind).toBe("changed");
    const log = logs.join("\n");
    for (const part of ["acknowledgement failed", "edit failed: Service Unavailable", "status reply failed: Missing Permissions", "status follow-up failed: The reply to this"])
      expect(log).toContain(`approve-button ${id} ${part}`);
    expect((await finished(id))?.exitCode).toBe(0);
    expect(lines()).toBe(1);
  });

  test("the approve step throws: the owner gets the error and the buttons stay", async () => {
    const { i, calls } = fakePress("approve:abcd2345", { expired: true });
    const approve = () => { throw new Error("disk full"); };
    expect(await handleApprovePress(i, deps(manager(), calls, { approve }))).toBe("failed");
    expect(seen(calls)).toEqual({ texts: ["⚠️ `abcd2345` approve-button failed: disk full"], edits: [] });
    expect(calls.some((c) => c.kind === "changed")).toBe(false);
  });

  test("the board update throws: logged only", async () => {
    const id = request();
    const { i, calls } = fakePress(`approve:${id}`);
    expect(await handleApprovePress(i, deps(manager(), calls, { changed: () => { throw new Error("boom"); } }))).toBe("started");
    expect(seen(calls)).toEqual({ texts: [RUNNING(id)], edits: [{ components: [] }] });
    expect(logs.at(-1)).toBe(`approve-button ${id} board update failed: boom`);
    await finished(id);
  });

  test("not the owner: nothing runs", async () => {
    const id = request();
    const mgr = manager();
    const { i, calls } = fakePress(`approve:${id}`);
    expect(await handleApprovePress(i, deps(mgr, calls, { allowed: false }))).toBe("not-owner");
    expect(calls).toEqual([{ kind: "reply", arg: { content: "Only the owner can approve.", flags: MessageFlags.Ephemeral } }]);
    expect(mgr.isPending(id)).toBe(true);
  });

  test("a denied message keeps its line and its disabled buttons; without the line (its edit failed) the live buttons go", async () => {
    const id = request();
    const mgr = manager();
    cancelEntry(dir, id, "denied", "by the owner");
    for (const result of ["gone", "unknown"] as const) {
      for (const [content, edits] of [["🔐 Approval needed", [{ components: [] }]], [`🔐 Approval needed\n\n${DENIED_LINE}`, []]] as const) {
        const { i, calls } = fakePress(`approve:${id}`, { content });
        expect(await handleApprovePress(i, deps(mgr, calls))).toBe(result);
        expect(seen(calls)).toEqual({ texts: [`\`${id}\` is closed (denied). Nothing new was started.`], edits: [...edits] });
      }
      await mgr.tick();
    }
    expect(lines()).toBe(0);
  });

  test("other results keep their texts; a request without files is unknown", async () => {
    const mgr = manager();
    const text = async (approve: ApproveDeps["approve"]) => {
      const { i, calls } = fakePress("approve:abcd2345");
      await handleApprovePress(i, deps(mgr, calls, { approve }));
      return seen(calls).texts[0];
    };
    expect(await text((id) => mgr.approveButton(id, "the owner"))).toBe("`abcd2345` is not a pending approval I posted.");
    expect(await text(() => "gone")).toBe("`abcd2345` is no longer pending (already ran, denied or expired).");
    // An expired or changed request writes a receipt too; its own text is clearer.
    writeReceipt(dir, { id: "abcd2345", status: "expired", detail: "not approved", at: 1 });
    expect(await text(() => "expired")).toBe("`abcd2345` expired. Nothing ran.");
    expect(await text(() => "changed")).toBe("`abcd2345` changed after it was posted. Nothing ran.");
    expect(await text(() => "off")).toStartWith("Trusted mode is off");
  });
});

describe("Deny tap", () => {
  const denyDeps = (mgr: Approvals, calls: { kind: string }[]) => ({
    allowed: true, quiet, log: (s: string) => void logs.push(s), changed: () => void calls.push({ kind: "changed" }),
    deny: (id: string, by: string) => mgr.deny(id, by, "denied"),
    row: (id: string, rec: boolean, disabled: boolean) => ({ id, rec, disabled }),
  });
  test("expired: the message still gets the Denied line and disabled buttons, also in an archived thread", async () => {
    const id = request();
    const { i, calls } = fakePress(`deny:${id}`, { expired: true, archived: true });
    expect(await handleDenyPress(i, denyDeps(manager(), calls))).toBe("cancelled");
    expect(calls.map((c) => c.kind)).toEqual(["deferUpdate", "message.edit", "setArchived", "message.edit", "setArchived", "changed"]);
    expect(seen(calls).edits.at(-1)).toEqual({ content: `🔐 Approval needed\n\n${DENIED_LINE}`, components: [{ id, rec: false, disabled: true }] });
    expect(readReceipt(dir, id)?.status).toBe("denied");
  });
  test("expired, on a running request: the owner gets the reason", async () => {
    const id = request("; sleep 0.2");
    const mgr = manager();
    mgr.approveButton(id, "the owner");
    const { i, calls } = fakePress(`deny:${id}`, { expired: true });
    expect(await handleDenyPress(i, denyDeps(mgr, calls))).toBe("running");
    expect(seen(calls)).toEqual({ texts: [`\`${id}\` is already running; it cannot be denied now.`], edits: [] });
    expect((await finished(id))?.status).toBe("ran");
  });
  test("the deny step throws: the owner gets the error", async () => {
    const { i, calls } = fakePress("deny:abcd2345", { expired: true });
    expect(await handleDenyPress(i, { ...denyDeps(manager(), calls), deny: () => { throw new Error("disk full"); } })).toBe("failed");
    expect(seen(calls)).toEqual({ texts: ["⚠️ `abcd2345` deny-button failed: disk full"], edits: [] });
  });
});
