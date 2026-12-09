// Owner 2026-11-09: secret form messages are listed in a state file; the leftovers are deleted after a restart.
// These tests run without Discord: the state file path and the "delete one message" function are passed in.
// All channel and message ids here are made up.
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addSecretForm, deleteLeftoverSecretForms, readSecretForms, removeSecretForm, saveSecretForms, SECRET_FORMS_CAP, type SecretForm } from "../../src/security/secretforms.ts";

const dir = mkdtempSync(join(tmpdir(), "sforms-"));
let seq = 0;
/** A fresh state-file path per test (the file itself does not exist yet). */
const fresh = (): string => join(dir, `forms-${seq++}.json`);
const form = (n: number): SecretForm => ({ channelId: `chan-${n}`, messageId: `msg-${n}` });
const onDisk = (file: string): unknown => JSON.parse(readFileSync(file, "utf8"));

describe("readSecretForms", () => {
  test("missing file gives an empty list", () => {
    expect(readSecretForms(fresh())).toEqual([]);
  });
  test("broken JSON gives an empty list", () => {
    const f = fresh();
    writeFileSync(f, "[{\"channelId\":");
    expect(readSecretForms(f)).toEqual([]);
  });
  test("a non-array value gives an empty list", () => {
    for (const v of ["{\"channelId\":\"c\",\"messageId\":\"m\"}", "null", "\"text\"", "7"]) {
      const f = fresh();
      writeFileSync(f, v);
      expect(readSecretForms(f)).toEqual([]);
    }
  });
  test("entries without channelId or messageId are dropped", () => {
    const f = fresh();
    writeFileSync(f, JSON.stringify([form(1), { channelId: "chan-2" }, { messageId: "msg-3" }, null, "text", 5, {}, form(4)]));
    expect(readSecretForms(f)).toEqual([form(1), form(4)]);
  });
});

describe("saveSecretForms", () => {
  test("writes the list and leaves no tmp file", () => {
    const f = fresh();
    saveSecretForms(f, [form(1), form(2)]);
    expect(onDisk(f)).toEqual([form(1), form(2)]);
    expect(existsSync(`${f}.tmp`)).toBe(false);
  });
  test("is atomic: the new file is renamed over the old one", () => {
    const f = fresh();
    saveSecretForms(f, [form(1)]);
    const before = statSync(f).ino;
    saveSecretForms(f, [form(2)]);
    expect(statSync(f).ino).not.toBe(before);
    expect(onDisk(f)).toEqual([form(2)]);
    expect(readdirSync(dir).filter((n) => n.endsWith(".tmp"))).toEqual([]);
  });
  test("a failed write keeps the old file and logs, without throwing", () => {
    const f = fresh();
    saveSecretForms(f, [form(1)]);
    mkdirSync(`${f}.tmp`); // the tmp path is a directory, so the write fails before the rename
    const logs: string[] = [];
    expect(() => saveSecretForms(f, [form(2)], (m) => logs.push(m))).not.toThrow();
    expect(onDisk(f)).toEqual([form(1)]);
    expect(logs.length).toBe(1);
    expect(logs[0]).toStartWith("secret-forms state: ");
  });
  test("keeps only the last 200 entries", () => {
    expect(SECRET_FORMS_CAP).toBe(200);
    const f = fresh();
    saveSecretForms(f, Array.from({ length: 250 }, (_, i) => form(i)));
    const got = readSecretForms(f);
    expect(got.length).toBe(200);
    expect(got[0]).toEqual(form(50));
    expect(got[199]).toEqual(form(249));
  });
});

describe("deleteLeftoverSecretForms (startup)", () => {
  test("deletes every listed message and reports the count", async () => {
    const f = fresh();
    saveSecretForms(f, [form(1), form(2), form(3)]);
    const seen: SecretForm[] = [];
    const logs: string[] = [];
    const r = await deleteLeftoverSecretForms(f, async (x) => { seen.push(x); return true; }, (m) => logs.push(m));
    expect(seen).toEqual([form(1), form(2), form(3)]);
    expect(r).toEqual({ deleted: 3, total: 3, failed: [] });
    expect(logs).toEqual(["secret-drop: deleted 3 of 3 form message(s) left from before the restart"]);
    expect(onDisk(f)).toEqual([]);
  });
  test("empties the state file before the first delete runs", async () => {
    const f = fresh();
    saveSecretForms(f, [form(1), form(2)]);
    const diskAtDelete: unknown[] = [];
    await deleteLeftoverSecretForms(f, async () => { diskAtDelete.push(onDisk(f)); return true; });
    expect(diskAtDelete).toEqual([[], []]);
  });
  test("the file is already empty when the call returns its promise (before any await)", () => {
    const f = fresh();
    saveSecretForms(f, [form(1)]);
    let called = 0;
    const p = deleteLeftoverSecretForms(f, () => { called++; return new Promise<boolean>(() => {}); }); // never settles
    expect(onDisk(f)).toEqual([]);
    expect(called).toBe(1);
    void p;
  });
  test("a crash mid-way does not delete twice on the next start", async () => {
    const f = fresh();
    saveSecretForms(f, [form(1), form(2)]);
    void deleteLeftoverSecretForms(f, () => new Promise<boolean>(() => {})); // first start hangs in a delete, then "crashes"
    let second = 0;
    const r = await deleteLeftoverSecretForms(f, async () => { second++; return true; });
    expect(second).toBe(0);
    expect(r).toBeNull();
  });
  test("counts only successful deletes and keeps going after a failed delete or channel lookup", async () => {
    const f = fresh();
    saveSecretForms(f, [form(1), form(2), form(3), form(4)]);
    const seen: string[] = [];
    const logs: string[] = [];
    const r = await deleteLeftoverSecretForms(f, async (x) => {
      seen.push(x.messageId);
      if (x.messageId === "msg-1") throw new Error("Unknown Message"); // delete rejected
      if (x.messageId === "msg-3") return false; // channel lookup gave nothing
      return true;
    }, (m) => logs.push(m));
    expect(seen).toEqual(["msg-1", "msg-2", "msg-3", "msg-4"]);
    expect(r).toEqual({ deleted: 2, total: 4, failed: [form(1), form(3)] });
    expect(logs).toEqual(["secret-drop: deleted 2 of 4 form message(s) left from before the restart"]);
    // Card ux-button-janitor: the failed forms stay listed, so the hourly button janitor still sees them.
    expect(readSecretForms(f)).toEqual([form(1), form(3)]);
  });
  test("failed forms are listed again before forms posted during the run", async () => {
    const f = fresh();
    saveSecretForms(f, [form(1), form(2)]);
    const r = await deleteLeftoverSecretForms(f, async (x) => {
      if (x.messageId === "msg-1") {
        addSecretForm(f, form(9)); // a new form posted while the startup delete runs
        return false;
      }
      return true;
    });
    expect(r?.failed).toEqual([form(1)]);
    expect(readSecretForms(f)).toEqual([form(1), form(9)]);
  });
  test("when the state file cannot be emptied, the failure is logged and the deletes still run", async () => {
    const f = fresh();
    saveSecretForms(f, [form(1), form(2)]);
    mkdirSync(`${f}.tmp`); // every later save fails
    let calls = 0;
    const logs: string[] = [];
    const r = await deleteLeftoverSecretForms(f, async () => { calls++; return true; }, (m) => logs.push(m));
    expect(calls).toBe(2);
    expect(r).toEqual({ deleted: 2, total: 2, failed: [] });
    expect(logs.length).toBe(2);
    expect(logs[0]).toStartWith("secret-forms state: ");
    expect(logs[1]).toBe("secret-drop: deleted 2 of 2 form message(s) left from before the restart");
  });
  test("a delete function that throws synchronously does not stop the run", async () => {
    const f = fresh();
    saveSecretForms(f, [form(1), form(2)]);
    const r = await deleteLeftoverSecretForms(f, (x) => {
      if (x.messageId === "msg-1") throw new Error("boom");
      return Promise.resolve(true);
    });
    expect(r).toEqual({ deleted: 1, total: 2, failed: [form(1)] });
  });
  test("empty list: no delete call, no file write, no log line", async () => {
    const missing = fresh();
    let calls = 0;
    const logs: string[] = [];
    expect(await deleteLeftoverSecretForms(missing, async () => { calls++; return true; }, (m) => logs.push(m))).toBeNull();
    expect(existsSync(missing)).toBe(false);

    const empty = fresh();
    writeFileSync(empty, "[]");
    const before = statSync(empty).ino;
    expect(await deleteLeftoverSecretForms(empty, async () => { calls++; return true; }, (m) => logs.push(m))).toBeNull();
    expect(statSync(empty).ino).toBe(before); // a save would rename a new file in
    expect(readFileSync(empty, "utf8")).toBe("[]");

    expect(calls).toBe(0);
    expect(logs).toEqual([]);
    expect(readdirSync(dir).filter((n) => n.endsWith(".tmp") && !statSync(join(dir, n)).isDirectory())).toEqual([]);
  });
});

describe("add on post, remove on finish", () => {
  test("posting a form adds it at the end of the list", () => {
    const f = fresh();
    addSecretForm(f, form(1));
    addSecretForm(f, form(2));
    expect(readSecretForms(f)).toEqual([form(1), form(2)]);
  });
  test("a received form and an expired form are both removed; the open one stays", () => {
    const f = fresh();
    for (const n of [1, 2, 3]) addSecretForm(f, form(n));
    removeSecretForm(f, "msg-1"); // received: the message became the receipt
    expect(readSecretForms(f)).toEqual([form(2), form(3)]);
    removeSecretForm(f, "msg-3"); // expired: the message was deleted
    expect(readSecretForms(f)).toEqual([form(2)]);
  });
  test("add and remove log a failed save (the log function is passed on)", () => {
    const f = fresh();
    addSecretForm(f, form(1));
    mkdirSync(`${f}.tmp`); // every later save fails
    const logs: string[] = [];
    addSecretForm(f, form(2), (m) => logs.push(m));
    removeSecretForm(f, "msg-1", (m) => logs.push(m));
    expect(logs.length).toBe(2);
    for (const l of logs) expect(l).toStartWith("secret-forms state: ");
    expect(readSecretForms(f)).toEqual([form(1)]);
  });
  test("removing an unknown message id leaves the list as it was", () => {
    const f = fresh();
    addSecretForm(f, form(1));
    removeSecretForm(f, "msg-9");
    expect(readSecretForms(f)).toEqual([form(1)]);
  });
  test("after post + finish for every form, a restart finds nothing to delete", async () => {
    const f = fresh();
    addSecretForm(f, form(1));
    addSecretForm(f, form(2));
    removeSecretForm(f, "msg-1");
    removeSecretForm(f, "msg-2");
    let calls = 0;
    expect(await deleteLeftoverSecretForms(f, async () => { calls++; return true; })).toBeNull();
    expect(calls).toBe(0);
  });
  test("add keeps the 200-entry cap (oldest dropped)", () => {
    const f = fresh();
    saveSecretForms(f, Array.from({ length: 200 }, (_, i) => form(i)));
    addSecretForm(f, form(200));
    const got = readSecretForms(f);
    expect(got.length).toBe(200);
    expect(got[0]).toEqual(form(1));
    expect(got[199]).toEqual(form(200));
  });
});
