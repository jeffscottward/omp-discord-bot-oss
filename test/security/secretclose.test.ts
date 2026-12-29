// Card secret-rows-close-on-success (owner 2026-12-28): the "Copy a secret" / "Enter a secret" rows leave Needs you when
// the job that posted them says its sign-in is done, and that call never gives a value back.
import { describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ownerStepRows } from "../../src/board/ownersteps.ts";
import { startHttp } from "../../src/http.ts";
import { closeSecret, createPickupEditQueue, finishDropMessage, recallSecretForms, finishPickupMessage, type PickupMessageDeps, updatePickupCopiedMessage } from "../../src/main/pickup-messages.ts";
import { closeCommand, parseCloseArg, runClose } from "../../src/security/secretclose.ts";
import { addSecretForm, readSecretForms } from "../../src/security/secretforms.ts";
import { SecretDrops, SecretPickups, startSecretDropServer } from "../../src/security/secretdrop.ts";

const SECRET = "NEVER-SHOWN-ANYWHERE";
const must = <T extends object>(x: T | { error: string }): T => {
  if ("error" in x) throw new Error(String(x.error));
  return x as T;
};

function world() {
  const home = mkdtempSync(join(tmpdir(), "secret-close-"));
  const drops = new SecretDrops(home);
  const pickups = new SecretPickups();
  const seen = { edits: [] as { id: string; content: string; components: unknown[] }[], removed: [] as string[], cards: [] as string[], done: [] as string[], menus: [] as string[], logs: [] as string[], changed: 0 };
  const edit = async (id: string, b: { content: string; components: unknown[] }) => void seen.edits.push({ id, content: b.content, components: b.components });
  const deps: PickupMessageDeps = {
    secretFormsFile: join(home, "forms.json"), secretDropOrigin: "https://rig.ts.net", log: (m) => seen.logs.push(m),
    removeSecretFormFn: (_f, id) => void seen.removed.push(id),
    privateChannel: async () => ({ messages: { edit, delete: async () => {}, fetch: async (id: string) => ({ edit: (b: { content: string; components: unknown[] }) => edit(id, b) }) } }),
  };
  const queue = createPickupEditQueue();
  const loop = startHttp({
    post: async () => {},
    health: () => ({}),
    secretDropStatus: (id) => drops.status(id),
    secretPickupStatus: (id) => pickups.status(id),
    secretClose: (kind, id) => closeSecret(kind, id, {
      drops, pickups,
      changed: () => void seen.changed++,
      stepDone: (id) => void seen.done.push(id!),
      clearCards: async (d) => void seen.cards.push(d.messageId!),
      formDone: async (name) => (seen.menus.push(name), [`menu-${name}`]),
      finishDrop: (d) => finishDropMessage(d, "closed", deps),
      finishPickup: (p) => void queue.enqueue(p.id, () => finishPickupMessage(p, "closed", deps)),
      log: (m) => seen.logs.push(m),
    }),
  }, 0);
  const rows = () => ownerStepRows({ guildId: "9", hidden: () => false, approvals: [], secrets: drops.waiting(), pickups: pickups.waiting(), panes: [], signins: [] }).map((r) => r.label);
  const bodies: string[] = [];
  const call = async (method: string, path: string, headers: Record<string, string> = { "content-type": "application/json" }) => {
    const r = await globalThis.fetch(`http://127.0.0.1:${loop.port}${path}`, { method, headers, ...(method === "POST" ? { body: "{}" } : {}) });
    const text = await r.text();
    bodies.push(text);
    return { status: r.status, json: JSON.parse(text) as Record<string, unknown> };
  };
  const pickup = (ttlMs?: number, now?: number) => {
    const p = must(pickups.create({ name: "GitHub device code", value: SECRET, channelId: "300", ttlMs }, now));
    pickups.setMessage(p.id, "41");
    return p;
  };
  const drop = (now?: number) => {
    const d = must(drops.create({ name: "GitHub token", dest: join(home, ".config/gh-test/token"), channelId: "300" }, now));
    drops.setMessage(d.id, "42");
    return d;
  };
  return { home, drops, pickups, seen, deps, queue, rows, bodies, call, pickup, drop, loop, [Symbol.dispose]() { loop.stop(true); rmSync(home, { recursive: true, force: true }); } };
}

describe("loopback close by id", () => {
  test("a pickup and a drop leave the owner's rows, the value is wiped and no answer holds it", async () => {
    using w = world();
    const p = w.pickup(), d = w.drop();
    expect(w.rows()).toEqual(["Enter a secret: GitHub token", "Copy a secret: GitHub device code"]);

    expect(await w.call("POST", `/secret-pickup/${p.id}/close`)).toEqual({ status: 200, json: { ok: true, id: p.id, state: "cleared", already: false } });
    expect(w.rows()).toEqual(["Enter a secret: GitHub token"]);
    expect(p.value).toBeNull();
    expect(w.pickups.consume(p.id)).toMatchObject({ status: 410 });

    expect(await w.call("POST", `/secret-drop/${d.id}/close`)).toEqual({ status: 200, json: { ok: true, id: d.id, state: "closed", already: false } });
    expect(w.rows()).toEqual([]);
    expect(w.drops.waiting()).toEqual([]);
    expect(w.drops.receive(d.id, SECRET)).toMatchObject({ status: 410 }); // a late paste is not saved
    expect(existsSync(d.dest)).toBe(false);

    await Bun.sleep(1);
    expect(w.seen.edits.map((e) => [e.id, e.components])).toEqual([["41", []], ["42", []]]);
    for (const e of w.seen.edits) expect(e.content).toContain("the sign-in is done");
    expect(w.seen.removed).toEqual(["41", "42"]);
    expect(w.seen.cards).toEqual(["41", "42"]);
    expect(w.seen.done).toEqual(["41", "42"]);
    expect(w.seen.changed).toBe(2);

    // Again: nothing more happens.
    expect((await w.call("POST", `/secret-pickup/${p.id}/close`)).json).toMatchObject({ ok: true, already: true });
    expect((await w.call("POST", `/secret-drop/${d.id}/close`)).json).toMatchObject({ ok: true, already: true });
    expect(w.seen.changed).toBe(2);
    await w.call("GET", `/secret-pickup/${p.id}`);
    await w.call("GET", `/secret-drop/${d.id}`);
    expect(JSON.stringify([w.bodies, w.seen])).not.toContain(SECRET);
  });

  test("a saved value stays saved; an expired form closes its question; other ids and callers change nothing", async () => {
    using w = world();
    const d = w.drop();
    expect(w.drops.receive(d.id, "kept")).toMatchObject({ chars: 4 });
    expect((await w.call("POST", `/secret-drop/${d.id}/close`)).json).toMatchObject({ state: "received", already: true });
    expect(existsSync(d.dest)).toBe(true);
    expect(w.seen.menus).toEqual([]);

    const old = must(w.drops.create({ name: "Old form", dest: join(w.home, ".config/gh-test/old"), channelId: "300" }, Date.now() - 2 * 3600_000));
    w.drops.sweep();
    expect((await w.call("POST", `/secret-drop/${old.id}/close`)).json).toMatchObject({ state: "expired", already: true });
    expect(w.seen.menus).toEqual(["Old form"]);
    expect(w.seen.cards).toEqual(["menu-Old form"]); // the card that links the closed menu goes on

    const p = w.pickup();
    expect((await w.call("POST", `/secret-drop/${p.id}/close`)).status).toBe(404); // a pickup id is no drop id
    expect((await w.call("POST", `/secret-pickup/${"y".repeat(32)}/close`)).status).toBe(404);
    expect((await w.call("GET", `/secret-pickup/${p.id}/close`)).status).toBe(404);
    expect((await w.call("POST", `/secret-pickup/${p.id}/close`, { "content-type": "application/json", origin: "https://evil.example" })).status).toBe(403);
    expect((await w.call("POST", `/secret-pickup/${p.id}/close`, { "content-type": "text/plain" })).status).toBe(415);
    expect(w.rows()).toEqual(["Copy a secret: GitHub device code"]);
  });

  test("an expired form: the question on its way is closed after it is there; a later form of the same name keeps its own", async () => {
    using w = world();
    const past = Date.now() - 2 * 3600_000;
    const make = (name: string, file: string) => must(w.drops.create({ name, dest: join(w.home, ".config/gh-test", file) }, past));
    const posted = Promise.withResolvers<void>();
    w.drops.onExpired = (d) => { d.asked = posted.promise; };
    const a = make("Same", "a"), b = make("Same", "b"), c = make("Own", "c");
    must(w.drops.create({ name: "Own", dest: join(w.home, ".config/gh-test/open") })); // still open: asks nothing yet
    w.drops.sweep();
    for (const d of [a, c]) expect((await w.call("POST", `/secret-drop/${d.id}/close`)).json).toMatchObject({ state: "expired", already: true });
    expect(w.seen.menus).toEqual([]);
    posted.resolve();
    await Bun.sleep(1);
    expect(w.seen.menus).toEqual(["Own"]); // "Same" belongs to form b
    await w.call("POST", `/secret-drop/${b.id}/close`);
    expect(w.seen.menus).toEqual(["Own", "Same"]);
  });

  test("a form that ended before or by a bot restart is asked about once and can still be closed by id, also after two restarts", async () => {
    const files = mkdtempSync(join(tmpdir(), "secret-recall-"));
    const formsFile = join(files, "forms.json"), expiredFile = join(files, "expired.json");
    const [lost, gone] = ["r".repeat(32), "e".repeat(32)];
    addSecretForm(formsFile, { id: lost, name: "Lost", channelId: "300", messageId: "77", card: "card-a" });
    addSecretForm(formsFile, { channelId: "300", messageId: "78" }); // a copy page
    addSecretForm(expiredFile, { id: gone, name: "Gone", channelId: "300", messageId: "79" });
    const asked: (string | undefined)[][] = [];
    for (const restart of [1, 2]) {
      using w = world();
      recallSecretForms({ drops: w.drops, formsFile, expiredFile, ask: async (f) => asked.push([f.name, f.card]), log: () => {} });
      expect(asked).toEqual([["Lost", "card-a"]]);
      expect(w.rows()).toEqual([]);
      expect(w.drops.receive(lost, SECRET)).toMatchObject({ status: 410 });
      for (const id of [lost, gone]) expect((await w.call("POST", `/secret-drop/${id}/close`)).json).toMatchObject({ ok: true, state: "expired", already: true });
      await Bun.sleep(1);
      expect([restart, ...w.seen.menus]).toEqual([restart, "Lost", "Gone"]);
    }
    expect(readSecretForms(formsFile)).toEqual([{ channelId: "300", messageId: "77" }, { channelId: "300", messageId: "78" }]); // for the message cleanup
    rmSync(files, { recursive: true, force: true });
  });

  test("a close whose message edit fails leaves no name behind, so a restart does not ask again", async () => {
    using w = world();
    const d = w.drop();
    addSecretForm(w.deps.secretFormsFile, { channelId: "300", messageId: "42", name: d.name, id: d.id });
    w.deps.privateChannel = async () => null;
    await w.call("POST", `/secret-drop/${d.id}/close`);
    await Bun.sleep(1);
    expect(readSecretForms(w.deps.secretFormsFile)).toEqual([{ channelId: "300", messageId: "42" }]);
  });

  test("a copy page: a queued copied edit does not bring the link back; an expired one still frees its card", async () => {
    using w = world();
    const p = w.pickup();
    w.pickups.consume(p.id);
    void w.queue.enqueue(p.id, async () => { await Bun.sleep(5); await updatePickupCopiedMessage(p, w.deps); });
    await w.call("POST", `/secret-pickup/${p.id}/close`);
    await Bun.sleep(20);
    expect(w.seen.edits.map((e) => e.components)).toEqual([[]]);

    const old = w.pickup(60_000, Date.now() - 3600_000);
    w.pickups.sweep();
    w.seen.cards.length = 0;
    expect((await w.call("POST", `/secret-pickup/${old.id}/close`)).json).toMatchObject({ state: "expired", already: true });
    expect(w.seen.cards).toEqual(["41"]);
  });

  test("a bot that is still starting answers 503, not unknown", async () => {
    const srv = startHttp({ post: async () => {}, health: () => ({}), secretClose: () => { throw new Error("the bot is starting; try again in a minute"); } }, 0);
    try {
      const r = await globalThis.fetch(`http://127.0.0.1:${srv.port}/secret-drop/${"a".repeat(32)}/close`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
      expect([r.status, await r.json()]).toEqual([503, { error: "not closed: the bot is starting; try again in a minute" }]);
    } finally {
      srv.stop(true);
    }
  });

  test("the question belongs to the form that expired last, and its id still works days later", () => {
    const home = mkdtempSync(join(tmpdir(), "secret-late-"));
    const drops = new SecretDrops(home);
    const t = Date.now() - 100 * 3600_000;
    const make = (file: string, channelId: string, ttlMs: number) => must(drops.create({ name: "Key", dest: join(home, ".config/x", file), channelId, ttlMs }, t));
    const x = make("x", "300", 3600_000), b = make("b", "301", 3600_000), c = make("c", "301", 3600_000);
    drops.supersede("Key", "301", c.id);
    drops.close(c.id);
    drops.sweep(); // x expires after b was replaced
    drops.sweep();
    expect([drops.close(x.id)?.drop.state, drops.isLatestExpired(x), drops.isLatestExpired(b)]).toEqual(["expired", true, false]);
    rmSync(home, { recursive: true, force: true });
  });

  test("a form just past its time closes without the expired question", () => {
    const drops = new SecretDrops(tmpdir());
    const asked: string[] = [];
    drops.onExpired = (d) => asked.push(d.name);
    const d = must(drops.create({ name: "Late", dest: join(tmpdir(), ".config/x/y") }, Date.now() - 61 * 60_000));
    expect(drops.close(d.id)).toMatchObject({ already: false, drop: { state: "closed" } });
    drops.sweep();
    expect(asked).toEqual([]);
  });

  test("the owner's page of a closed form says so, and the rig itself is still refused", async () => {
    using w = world();
    const d = w.drop();
    w.drops.close(d.id);
    const loginFile = join(w.home, "login");
    writeFileSync(loginFile, "owner@example.com\n");
    const web = startSecretDropServer({ drops: w.drops, pickups: w.pickups, log: () => {} }, 0, loginFile, () => ["100.64.0.10"]);
    try {
      const get = (from: string) => globalThis.fetch(`http://127.0.0.1:${web.port}/secret-drop/${d.id}`, { headers: { "Tailscale-User-Login": "owner@example.com", "X-Forwarded-For": from } });
      const page = await get("100.64.0.9");
      expect(page.status).toBe(410);
      expect(await page.text()).toContain("the sign-in is already done");
      expect((await get("100.64.0.10")).status).toBe(403);
      // The web server has no close route: it stays loopback only.
      const p = w.pickup();
      const r = await globalThis.fetch(`http://127.0.0.1:${web.port}/secret-pickup/${p.id}/close`, { method: "POST", headers: { "Tailscale-User-Login": "owner@example.com", "X-Forwarded-For": "100.64.0.9" } });
      expect(r.status).toBe(404);
      expect(p.state).toBe("waiting");
    } finally {
      web.stop(true);
    }
  });
});

describe("--close of the scripts", () => {
  test("parses only an id on its own", () => {
    const id = "-".repeat(2) + "a".repeat(30);
    expect(parseCloseArg(["--name", "x"])).toBeNull();
    expect(parseCloseArg(["--close", id])).toBe(id); // ids may start with a dash
    expect(() => parseCloseArg(["--close"])).toThrow(/needs the id/);
    expect(() => parseCloseArg(["--close", "../../drain"])).toThrow(/needs the id/);
    expect(() => parseCloseArg(["--close", id, "--stdin"])).toThrow(/no other option/);
  });

  test("runClose prints the state only and gives the exit code", async () => {
    using w = world();
    const p = w.pickup();
    const out = spyOn(console, "log").mockImplementation(() => {}), err = spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(await runClose("pickup", p.id, w.loop.port!)).toBe(0);
      expect(await runClose("pickup", p.id, w.loop.port!)).toBe(0);
      expect(await runClose("drop", "z".repeat(32), w.loop.port!)).toBe(1);
      expect(await runClose("drop", "z".repeat(32), 1)).toBe(1); // no bot there
      const said = [...out.mock.calls, ...err.mock.calls].flat().join("\n");
      expect(said).toContain("Already closed (cleared)");
      expect(said).toContain("does not know this id");
      expect(said).toContain("loopback unreachable");
      expect(said).not.toContain(SECRET);
    } finally {
      out.mockRestore();
      err.mockRestore();
    }
    expect(closeCommand("/x/secret-drop.ts", "abc")).toBe("bun /x/secret-drop.ts --close abc");
  });

  test("both scripts close what they posted", async () => {
    using w = world();
    const run = async (script: string, args: string[]) => {
      const proc = Bun.spawn(["bun", join(import.meta.dir, "../../scripts", script), ...args], { env: { ...process.env, OMP_BOT_HTTP_PORT: String(w.loop.port) }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
      const [code, out, err] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
      expect(out + err).not.toContain(SECRET);
      return { code, out, err };
    };
    const p = w.pickup(), d = w.drop();
    expect(await run("secret-pickup.ts", ["--close", p.id])).toMatchObject({ code: 0, err: "" });
    expect(await run("secret-drop.ts", ["--close", d.id])).toMatchObject({ code: 0, err: "" });
    expect(w.rows()).toEqual([]);
    expect((await run("secret-drop.ts", ["--close", d.id])).out).toContain("Already closed (closed)");
    expect(await run("secret-pickup.ts", ["--close", "z".repeat(32)])).toMatchObject({ code: 1, out: "" });
    expect((await run("secret-pickup.ts", ["--close"])).code).toBe(2);
  });
});
