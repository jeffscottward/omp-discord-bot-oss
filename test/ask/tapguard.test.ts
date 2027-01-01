import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ActionRowBuilder, ButtonInteraction, ChatInputCommandInteraction, Client, MessageFlags, ModalBuilder, TextInputBuilder, TextInputStyle } from "discord.js";
import { ackFirst, clearStaleButtonTap, LoopHold, MODAL_LATE_TEXT, PRIVATE_LOST_TEXT, TAP_LIMIT_MS, type TapDeps, WORKING_TEXT } from "../../src/ask/taps.ts";

const OWNER = "100000000000000001";
const CHANNEL = "200000000000000001";
const MENU = "300000000000000001";
const DISCORD_EPOCH = 1420070400000n;

interface Call {
  route: string;
  /** Interaction callback type (1 text, 5 thinking, 6 nothing visible, 7 menu text, 9 text box), or the message body. */
  type?: number;
  body: Record<string, unknown>;
  at: number;
}
type Answer = (call: Call, n: number) => unknown;
const message = (id: string, content = "") => ({ id, channel_id: CHANNEL, author: { id: "9", username: "bot", bot: true, discriminator: "0" }, content, type: 0, timestamp: new Date().toISOString(), edited_timestamp: null, attachments: [], embeds: [], mentions: [], mention_roles: [], components: [], pinned: false, tts: false });

/** A tap of the real discord.js classes; only the REST layer is fake. */
function tap(o: { id?: string; command?: string; ageMs?: number; user?: string; ack?: Answer; deps?: Partial<TapDeps> } = {}) {
  const client = new Client({ intents: [] });
  const calls: Call[] = [];
  let acks = 0;
  let sent = 0;
  const request = async (path: string, opts: { body?: Record<string, unknown> } = {}) => {
    const route = decodeURIComponent(path);
    const body = opts.body ?? {};
    const isAck = route.endsWith("/callback");
    const call: Call = { route, body: (isAck ? (body.data as Record<string, unknown>) : body) ?? {}, ...(isAck ? { type: body.type as number } : {}), at: Date.now() };
    calls.push(call);
    if (isAck) return o.ack?.(call, ++acks);
    const target = route.split("/messages/")[1];
    return message(target === "@original" ? MENU : (target ?? `40000000000000000${++sent}`), String(body.content ?? ""));
  };
  Object.assign(client.rest, { post: request, patch: request, get: request, delete: request });
  const created = Date.now() - (o.ageMs ?? 0);
  const base = { id: String((BigInt(created) - DISCORD_EPOCH) << 22n), application_id: "9", token: "t", version: 1, channel_id: CHANNEL, channel: { id: CHANNEL, type: 1 }, user: { id: o.user ?? OWNER, username: "o", discriminator: "0" }, locale: "en-US", entitlements: [], authorizing_integration_owners: {}, attachment_size_limit: 1 };
  const raw = o.command
    ? { ...base, type: 2, data: { id: "5", name: o.command, type: 1, options: [] } }
    : { ...base, type: 3, data: { custom_id: o.id ?? "check:1", component_type: 2 }, message: message(MENU, "menu") };
  const i = Reflect.construct(o.command ? ChatInputCommandInteraction : ButtonInteraction, [client, raw]) as ButtonInteraction;
  const logs: string[] = [];
  const deps: TapDeps = { log: (s) => logs.push(s), ownerId: OWNER, opensModal: (id) => id.endsWith(":other"), loopHold: () => 7, handlerMs: 60, retryMs: 40, ...o.deps };
  // The bot's own login, for a tap that Discord dropped.
  const own: { edit: unknown[]; reply: unknown[] } = { edit: [], reply: [] };
  if (i.message) Object.assign(i.message, { edit: async (b: unknown) => void own.edit.push(b), reply: async (b: unknown) => void own.reply.push(b) });
  return {
    i, calls, logs, own,
    acks: () => calls.filter((c) => c.type !== undefined),
    rest: () => calls.filter((c) => c.type === undefined).map((c) => `${c.route.split("/").slice(-1)[0] === "t" ? "new" : c.route.split("/").slice(-1)[0]}:${c.body.content}`),
    /** Run the handler through the guard and wait for its end. */
    run: async (handler: (i: ButtonInteraction) => unknown) => {
      const { promise, resolve, reject } = Promise.withResolvers<void>();
      ackFirst(i, (x) => void Promise.resolve().then(() => handler(x)).then(() => resolve(), reject), deps);
      await promise;
    },
    deps,
  };
}
const unknownInteraction = () => { throw Object.assign(new Error("Unknown interaction"), { code: 10062 }); };
const block = (ms: number) => { const end = Date.now() + ms; while (Date.now() < end); };
const textBox = () => new ModalBuilder().setCustomId("m").setTitle("t").addComponents(new ActionRowBuilder<TextInputBuilder>().addComponents(new TextInputBuilder().setCustomId("x").setLabel("x").setStyle(TextInputStyle.Short)));

describe("ackFirst: the acknowledgement does not wait for the handler", () => {
  test("it has left before a handler that blocks the event loop for longer than Discord's limit", async () => {
    const t = tap();
    let started = 0;
    await t.run(() => {
      started = Date.now();
      expect(t.acks().map((c) => c.type)).toEqual([6]);
      block(TAP_LIMIT_MS + 100);
    });
    expect(t.acks()).toHaveLength(1);
    expect(t.acks()[0]!.at).toBeLessThanOrEqual(started);
    expect(t.acks()[0]!.at - t.i.createdTimestamp).toBeLessThan(200);
  });

  test("a handler that never answers, and one that throws, still have an acknowledged tap", async () => {
    const t = tap();
    ackFirst(t.i, () => {}, t.deps);
    const thrown = tap();
    ackFirst(thrown.i, () => { throw new Error("boom"); }, thrown.deps);
    await Bun.sleep(20);
    expect(t.acks().map((c) => c.type)).toEqual([6]);
    expect(t.logs).toEqual([expect.stringMatching(/^tap-ack ok id=check:1 age=\d+ms received=\d+ms tries=1 loop-hold=7ms$/)]);
    expect(thrown.acks().map((c) => c.type)).toEqual([6]);
    expect(thrown.rest()).toEqual(["new:⚠️ This tap failed: boom"]);
    expect(thrown.logs).toContain("tap handler error id=check:1: boom");
  });

  test("a slow command and a slow text box button are acknowledged by the guard", async () => {
    const cmd = tap({ command: "stats" });
    await cmd.run(async (i) => {
      await Bun.sleep(100);
      await i.reply("numbers");
    });
    expect(cmd.acks().map((c) => [c.type, c.body.flags])).toEqual([[5, MessageFlags.Ephemeral]]);
    expect(cmd.rest()).toEqual(["@original:numbers"]); // fills the "thinking…" line

    const box = tap({ id: "ask:a:0:other" });
    await box.run(async (i) => {
      await Bun.sleep(100);
      await i.showModal(textBox());
    });
    expect(box.acks().map((c) => c.type)).toEqual([6]);
    expect(box.rest()).toEqual([`new:${MODAL_LATE_TEXT}`]);
    expect(box.logs.some((l) => l.startsWith("tap text box too late id=ask:a:0:other"))).toBe(true);
  });
});

describe("ackFirst: the handler's own calls reach the right message", () => {
  const button = async (handler: (i: ButtonInteraction) => unknown) => {
    const t = tap();
    await t.run(handler);
    expect(t.acks().map((c) => c.type)).toEqual([6]); // one acknowledgement, always the guard's
    return t;
  };
  test("update edits the menu", async () => {
    expect((await button((i) => i.update({ content: "new text", components: [] }))).rest()).toEqual(["@original:new text"]);
  });
  test("reply posts a message; fetchReply and editReply then use that message, not the menu", async () => {
    const t = await button(async (i) => {
      await i.reply({ content: "a", flags: MessageFlags.Ephemeral });
      expect((await i.fetchReply()).id).toBe("400000000000000001");
      await i.editReply("b");
      await i.followUp("c");
    });
    expect(t.rest()).toEqual(["new:a", "400000000000000001:undefined", "400000000000000001:b", "new:c"]);
    expect(t.calls[1]!.body.flags).toBe(MessageFlags.Ephemeral);
  });
  test("deferReply shows a private line at once; editReply fills it", async () => {
    const t = await button(async (i) => {
      await i.deferReply({ flags: MessageFlags.Ephemeral });
      expect([i.deferred, i.replied]).toEqual([true, false]);
      await i.editReply("working");
      await i.editReply({ content: "done" });
    });
    expect(t.rest()).toEqual([`new:${WORKING_TEXT}`, "400000000000000001:working", "400000000000000001:done"]);
    expect(t.calls[1]!.body.flags).toBe(MessageFlags.Ephemeral);
  });
  test("a picture without text takes the working line away; later edits keep the text", async () => {
    const t = await button(async (i) => {
      await i.deferReply();
      await i.editReply({ embeds: [{ title: "chart" }] });
      await i.editReply({ components: [] });
    });
    expect(t.calls.slice(2).map((c) => "content" in c.body && c.body.content !== undefined)).toEqual([true, false]);
  });
  test("deferUpdate or update, then editReply, edits the menu", async () => {
    expect((await button(async (i) => { await i.deferUpdate(); await i.editReply("x"); })).rest()).toEqual(["@original:x"]);
    expect((await button(async (i) => { await i.update("1"); await i.editReply("2"); })).rest()).toEqual(["@original:1", "@original:2"]);
  });
  test("deferred and replied show what the handler did, not what the guard did", async () => {
    await button(async (i) => {
      expect([i.deferred, i.replied]).toEqual([false, false]);
      await i.reply("x");
      expect([i.deferred, i.replied]).toEqual([false, true]);
    });
  });
  test("a command and a text box button give their own first answer", async () => {
    const cmd = tap({ command: "stats" });
    await cmd.run(async (i) => {
      await i.deferReply();
      await i.editReply("n");
    });
    await Bun.sleep(80); // after the guard's time
    expect(cmd.acks().map((c) => c.type)).toEqual([5]);
    expect(cmd.rest()).toEqual(["@original:n"]);
    const box = tap({ id: "ask:a:0:other" });
    await box.run((i) => i.showModal(textBox()));
    await Bun.sleep(80);
    expect(box.acks().map((c) => c.type)).toEqual([9]);
    expect(box.rest()).toEqual([]);
  });
});

describe("ackFirst: after review", () => {
  test("a dead command does not start its work: it could not show the result", async () => {
    const t = tap({ command: "remind", ageMs: 5_000, ack: unknownInteraction });
    let worked = false;
    await t.run(async (i) => {
      await i.deferReply();
      worked = true;
    }).catch(() => {});
    expect(worked).toBe(false);
  });
  test("the working line fails once: the result is still shown, and not in the menu", async () => {
    const t = tap();
    const post = t.i.client.rest.post.bind(t.i.client.rest);
    let n = 0;
    Object.assign(t.i.client.rest, { post: (r: `/${string}`, o: object) => (r.endsWith("/callback") || ++n > 1 ? post(r, o) : Promise.reject(new Error("socket closed"))) });
    await t.run(async (i) => {
      await i.deferReply({ flags: MessageFlags.Ephemeral }).catch(() => {});
      await i.editReply("paused");
    });
    expect(t.rest()).toEqual(["new:paused"]);
    expect(t.calls.at(-1)!.body.flags).toBe(MessageFlags.Ephemeral);
  });
  test("an error after deferReply takes the place of the working line", async () => {
    const t = tap();
    await t.run(async (i) => {
      await i.deferReply();
      await i.followUp("⚠️ failed");
      await i.followUp("more");
    });
    expect(t.rest()).toEqual([`new:${WORKING_TEXT}`, "400000000000000001:⚠️ failed", "new:more"]);
  });
  test("an error of our own in a command's first answer is not sent again, and the error text arrives", async () => {
    const t = tap({ command: "export", ack: (_c, n) => { if (n === 1) throw Object.assign(new Error("no such file"), { code: "ENOENT" }); } });
    await t.run((i) => i.reply("x").catch((e: Error) => i.reply(`⚠️ ${e.message}`)));
    expect(t.acks().map((c) => c.body.content)).toEqual(["x", "⚠️ no such file"]);
  });
  test("Discord took the tap but its answer never came: the tap is tried before the other way", async () => {
    const t = tap({ ageMs: TAP_LIMIT_MS - 50, ack: () => new Promise(() => {}), deps: { retryMs: 20 } });
    await t.run((i) => i.reply({ content: "private", flags: MessageFlags.Ephemeral }));
    expect(t.logs[0]).toContain("tap-ack failed id=check:1");
    expect(t.rest()).toEqual(["new:private"]);
    expect(t.own.reply).toEqual([]);
    // That tap works: a refused text goes back to the handler, not the other way.
    const refused = tap({ ageMs: TAP_LIMIT_MS - 50, ack: () => new Promise(() => {}), deps: { retryMs: 20 } });
    const post = refused.i.client.rest.post.bind(refused.i.client.rest);
    Object.assign(refused.i.client.rest, { post: (r: `/${string}`, o: object) => (r.endsWith("/callback") ? post(r, o) : Promise.reject(Object.assign(new Error("Invalid Form Body"), { code: 50035 }))) });
    await expect(refused.run((i) => i.reply("x"))).rejects.toThrow("Invalid Form Body");
    expect(refused.own.reply).toEqual([]);
    // The connection is dead for that request too (Bun's AbortError has the number 20): the bot's own login shows it.
    const stalled = tap({ ageMs: TAP_LIMIT_MS - 50, ack: () => new Promise(() => {}), deps: { retryMs: 20 } });
    Object.assign(stalled.i.client.rest, { patch: () => Promise.reject(new DOMException("aborted", "AbortError")) });
    await stalled.run((i) => i.update("result"));
    expect(stalled.own.edit).toEqual([{ content: "result" }]);
  }, 10_000);
  test("the notice for a lost private answer is tried again when it failed", async () => {
    const t = tap({ ack: unknownInteraction });
    let n = 0;
    Object.assign(t.i.message, { reply: async (b: unknown) => (++n === 1 ? Promise.reject(new Error("503")) : void t.own.reply.push(b)) });
    await t.run(async (i) => {
      await i.reply({ content: "a", flags: MessageFlags.Ephemeral }).catch(() => {});
      await i.followUp({ content: "b", flags: MessageFlags.Ephemeral });
    });
    expect(t.own.reply).toMatchObject([{ content: PRIVATE_LOST_TEXT }]);
  });
  test("a command whose acknowledgement by the guard failed does not start its work later", async () => {
    const t = tap({ command: "fork", ack: unknownInteraction });
    await expect(t.run(async (i) => {
      await Bun.sleep(100);
      await i.deferReply();
    })).rejects.toThrow("Unknown interaction");
  });
});

describe("ackFirst: Discord refuses an answer, not the tap", () => {
  const badForm = (_c: Call, n: number) => { if (n === 1) throw Object.assign(new Error("Invalid Form Body"), { code: 50035 }); };
  const handler = async (i: ButtonInteraction) => {
    try {
      await i.reply("too long");
    } catch (e) {
      // The error path of src/jobs/sessioncmds.ts.
      if (i.deferred || i.replied) await i.editReply({ content: "wrong", components: [] });
      else await i.reply(`⚠️ ${(e as Error).message}`);
    }
  };
  test("a command can still answer with its error", async () => {
    const t = tap({ command: "stats", ack: badForm });
    await t.run(handler);
    expect(t.acks().map((c) => c.body.content)).toEqual(["too long", "⚠️ Invalid Form Body"]);
    expect(t.logs.map((l) => l.slice(0, 14))).toEqual(["tap-ack failed", "tap reply fail", "tap-ack ok id="]);
  });
  test("a button's error is a new message, never a change of the menu", async () => {
    const t = tap();
    const post = t.i.client.rest.post;
    let n = 0;
    Object.assign(t.i.client.rest, { post: (r: string, o: object) => (r.endsWith("/callback") || ++n > 1 ? post.call(t.i.client.rest, r as `/${string}`, o) : Promise.reject(new Error("Invalid Form Body"))) });
    await t.run(handler);
    expect(t.rest()).toEqual(["new:⚠️ Invalid Form Body"]);
  });
  test("a handler that ignores the refusal: the guard acknowledges", async () => {
    const t = tap({ command: "stats", ack: badForm });
    await t.run((i) => i.reply("too long").catch(() => {}));
    await Bun.sleep(130);
    expect(t.acks().map((c) => c.type)).toEqual([4, 5]);
  });
});

test("over a real connection: the acknowledgement arrives while the handler blocks the bot for 4 s, and its answer still counts", async () => {
  const server = Bun.spawn(["bun", "-e", `
    const s = Bun.serve({ port: 0, hostname: "127.0.0.1", async fetch(r) {
      const path = new URL(r.url).pathname;
      console.log(JSON.stringify({ at: Date.now(), path, body: await r.json().catch(() => null) }));
      return path.endsWith("/callback") ? new Response(null, { status: 204 }) : Response.json(${JSON.stringify(message("400000000000000001", "x"))});
    } });
    console.log(s.port);`], { stdout: "pipe" });
  try {
    const lines = server.stdout.pipeThrough(new TextDecoderStream()).getReader();
    const port = (await lines.read()).value!.trim();
    const t = tap({ deps: { retryMs: 700 } });
    const real = new Client({ intents: [], rest: { api: `http://127.0.0.1:${port}/api` } });
    Object.assign(t.i.client.rest, { post: real.rest.post.bind(real.rest), patch: real.rest.patch.bind(real.rest) });
    let freed = 0;
    await t.run(async (i) => {
      block(TAP_LIMIT_MS + 1_000);
      freed = Date.now();
      await i.reply({ content: "private", flags: MessageFlags.Ephemeral });
    });
    const seen: { at: number; path: string }[] = [];
    while (seen.length < 2) seen.push(...(await lines.read()).value!.trim().split("\n").map((l) => JSON.parse(l)));
    expect(seen.map((s) => s.path.split("/").at(-1))).toEqual(["callback", "t"]);
    expect(seen[0]!.at - t.i.createdTimestamp).toBeLessThan(1_500);
    expect(seen[0]!.at).toBeLessThan(freed);
    expect(t.logs).toEqual([expect.stringMatching(/^tap-ack ok .* tries=1 /)]);
    expect(t.own.reply).toEqual([]);
  } finally {
    server.kill();
  }
}, 20_000);

describe("ackFirst: a failed acknowledgement", () => {
  test("no answer on the first request: the second one counts", async () => {
    const t = tap({ ack: (_c, n) => (n === 1 ? new Promise(() => {}) : undefined) });
    await t.run((i) => i.update("x"));
    expect(t.acks()).toHaveLength(2);
    expect(t.rest()).toEqual(["@original:x"]);
    expect(t.logs[0]).toMatch(/^tap-ack ok .* tries=2 /);
  });
  test("a lost answer: Discord says the tap is already acknowledged", async () => {
    const t = tap({ ack: (_c, n) => (n === 1 ? new Promise(() => {}) : Promise.reject(Object.assign(new Error("already"), { code: 40060 }))) });
    await t.run((i) => i.reply("x"));
    expect(t.rest()).toEqual(["new:x"]);
    expect(t.logs[0]).toMatch(/^tap-ack ok /);
  });
  test("a connection error is tried again, a Discord error is not", async () => {
    const net = tap({ ack: (_c, n) => { if (n === 1) throw Object.assign(new Error("socket closed"), { code: "ECONNRESET" }); } });
    await net.run((i) => i.update("x"));
    expect(net.acks()).toHaveLength(2);
    const dead = tap({ ack: unknownInteraction });
    await dead.run((i) => i.update("x"));
    expect(dead.acks()).toHaveLength(1);
  });
  test("it is logged with id, age and hold although the handler ignores it; the menu is edited with the bot's login", async () => {
    const t = tap({ id: "jobroute:1:job", ageMs: 5_000, ack: unknownInteraction });
    await t.run(async (i) => {
      await clearStaleButtonTap(Object.assign(i, {}), { notice: "gone" });
      await i.update({ content: "closed", components: [] }).catch(() => {});
    });
    expect(t.logs[0]).toMatch(/^tap-ack failed id=jobroute:1:job age=50\d\dms received=50\d\dms tries=1 loop-hold=7ms: Unknown interaction$/);
    expect(t.rest()).toEqual([]);
    expect(t.own.edit).toEqual([{ content: "closed", components: [] }]);
  });
  test("private text never goes public; a public reply does, silently", async () => {
    const t = tap({ ack: unknownInteraction });
    await t.run(async (i) => {
      await i.reply({ content: "secret", flags: MessageFlags.Ephemeral });
      await i.followUp({ content: "secret 2", flags: MessageFlags.Ephemeral }); // said once
      await i.followUp({ content: "report" });
    });
    expect(t.own.reply).toMatchObject([{ content: PRIVATE_LOST_TEXT }, { content: "report", flags: MessageFlags.SuppressNotifications, allowedMentions: { parse: [] } }]);
    expect(JSON.stringify(t.own)).not.toContain("secret");
  });
  test("another person's dead tap posts nothing in the channel", async () => {
    const t = tap({ user: "555", ack: unknownInteraction });
    await t.run((i) => i.reply("Only the owner can answer.").catch(() => {}));
    expect(t.own.reply).toEqual([]);
    expect(t.logs.some((l) => l.startsWith("tap reply failed id=check:1"))).toBe(true);
  });
  test("a failed later answer is logged, and one that nobody waits for does not stop the bot", async () => {
    const t = tap();
    Object.assign(t.i.client.rest, { patch: () => Promise.reject(new Error("50013 Missing Permissions")) });
    await t.run((i) => void i.update("x"));
    await Bun.sleep(10);
    expect(t.logs.some((l) => /^tap update failed id=check:1 age=\d+ms: 50013 Missing Permissions$/.test(l))).toBe(true);
  });
});

test("LoopHold reports a hold, also while its timer could not run yet", async () => {
  const h = new LoopHold(20, 300);
  await Bun.sleep(40);
  expect(h.longest()).toBeLessThan(150);
  block(200);
  expect(h.longest()).toBeGreaterThanOrEqual(150);
  await Bun.sleep(40);
  expect(h.longest()).toBeGreaterThanOrEqual(150);
  await Bun.sleep(400);
  expect(h.longest()).toBeLessThan(150);
  h.stop();
});

describe("the wiring in src/", () => {
  const SRC = join(import.meta.dir, "../../src");
  const files = readdirSync(SRC, { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".ts"));
  const main = readFileSync(join(SRC, "main.ts"), "utf8");
  test("taps have one entrance, and it is the guard", () => {
    const listeners = files.filter((f) => readFileSync(join(SRC, f), "utf8").includes("Events.InteractionCreate"));
    expect(listeners).toEqual(["main.ts"]);
    expect(main.match(/Events\.InteractionCreate/g)).toHaveLength(1);
    expect(main).toMatch(/client\.on\(Events\.InteractionCreate, \(i\) => \{\n {2}if \(i\.isRepliable\(\)\) ackFirst\(i, onTap, /);
  });
  test("a voice note behind a job route menu stays the owner's after a restart", () => {
    // Its message is the bot's own transcript; only `relayAuthors`, which is in memory, says who spoke.
    expect(main).toContain("jobRoutes.ask({ msg, author: speakerId(msg.id, msg.author.id, relayAuthors),");
    expect(main).toContain("relayAuthors.set(p.msg.id, p.author);");
  });
  test("the automatic retry and the Retry button take the same entry, so only one of them runs it", () => {
    expect(main.match(/retryJobs\.take\(/g)).toHaveLength(2);
    expect(main).not.toContain("retryJobs.get(String(id));");
  });
  test("each button that opens a text box is known to the guard", () => {
    // A new text box: add its button to `opensModal` in src/main.ts, and here.
    const sites = files.flatMap((f) => (readFileSync(join(SRC, f), "utf8").match(/\bi\.showModal\(/g) ?? []).map(() => f)).sort();
    expect(sites).toEqual(["jobs/sessioncmds.ts", "main.ts", "main.ts", "main.ts", "ops/personalfeed.ts"]);
    const source = /const opensModal = \(id: string\) => \/(.+)\/\.test\(id\);/.exec(main)?.[1];
    const opens = new RegExp(source ?? "$.");
    for (const id of ["ask:ab12:0:other", "qr:abc:r", "oc:rename", "pf1:reply:m:1a2d"]) expect(opens.test(id)).toBe(true);
    for (const id of ["ask:ab12:0:1", "ask:ab12:0:done", "askagain:x", "askmodal:ask:ab12:0", "qr:abc:1", "qrmodal:abc", "oc:m-rename", "oc:new", "pf1:send:x", "pf1:done:x", "jobroute:1:job", "approve:x"]) expect(opens.test(id)).toBe(false);
  });
});
