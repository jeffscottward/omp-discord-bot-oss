/** Card bot-board-redraw-minute-stall: the boards read Herdr's answer from the mirror (rigHerdr), so it must stay fresh. */
import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CATEGORY_IDS, HOSTS, Mirror, sh } from "../../src/mirror/mirror.ts";

const rig = HOSTS.find((h) => h.machine === "rig")!;
const saved = { herdr: rig.herdr, psCmd: rig.psCmd };
const categories: { rig?: string } = CATEGORY_IDS;
const savedCategory = categories.rig;
const dirs: string[] = [];
afterEach(() => {
  Object.assign(rig, saved);
  categories.rig = savedCategory;
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** Fake herdr whose `pane list` prints `pane`; `ps` runs one worker. Gives back a function that changes the pane. */
function fakeHerdr(): (pane: string) => void {
  const dir = mkdtempSync(join(tmpdir(), "rig-herdr-"));
  dirs.push(dir);
  const bin = join(dir, "herdr");
  writeFileSync(bin, `#!/bin/sh\ncase "$1" in pane) cat ${dir}/pane;; tab) echo TABS;; agent) echo '{"result":{"agents":[]}}';; *) echo '{}';; esac\n`);
  chmodSync(bin, 0o755);
  rig.herdr = bin;
  rig.psCmd = "echo WORKERS";
  const set = (pane: string): void => writeFileSync(join(dir, "pane"), `${pane}\n`);
  set("PANES-1");
  return set;
}
const mapFile = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "rig-herdr-map-"));
  dirs.push(dir);
  return join(dir, "agents.json");
};

function mirrorWithDiscord(): Mirror {
  categories.rig = "cat-1";
  const guild = { channels: { fetch: async () => {}, cache: new Map() } };
  return new Mirror({ guilds: { fetch: async () => guild } } as unknown as ConstructorParameters<typeof Mirror>[0], mapFile());
}
/** A sync pass that has the rig's answer and now waits for Discord (so it never asks the next host). */
async function waitingPass(m: Mirror): Promise<{ pass: Promise<void>; stop: () => void }> {
  const { promise: discord, reject } = Promise.withResolvers<void>();
  const { promise: applying, resolve } = Promise.withResolvers<void>();
  m.apply = () => { resolve(); return discord; };
  const pass = m.sync();
  await applying;
  return { pass, stop: () => reject(new Error("test over")) };
}

test("without mirroring, sync still gets the Herdr answer; a failed command means unknown", async () => {
  fakeHerdr();
  const m = new Mirror(null, mapFile());
  await m.sync();
  expect(m.rigHerdr).toMatchObject({ panes: "PANES-1\n", tabs: "TABS\n", ps: "WORKERS\n" });
  rig.psCmd = "exit 1";
  await m.sync();
  expect(m.rigHerdr).toBeNull();
});

test("a sync pass keeps its Herdr answer, and a pass that waits for Discord does not stop new answers", async () => {
  const setPane = fakeHerdr();
  const m = mirrorWithDiscord();
  const { pass, stop } = await waitingPass(m);
  expect(m.rigHerdr).toMatchObject({ panes: "PANES-1\n", tabs: "TABS\n", ps: "WORKERS\n" });
  setPane("PANES-2");
  await m.sync();
  expect(m.rigHerdr?.panes).toBe("PANES-2\n");
  stop();
  await pass;
});

test("a slow question never replaces the answer of a later one", async () => {
  const setPane = fakeHerdr();
  const m = mirrorWithDiscord();
  rig.psCmd = "sleep 0.4; echo SLOW";
  const slow = m.askRigHerdr();
  await Bun.sleep(100); // the slow question has read PANES-1 now
  setPane("PANES-2");
  rig.psCmd = "echo WORKERS";
  const { pass, stop } = await waitingPass(m);
  expect(m.rigHerdr?.panes).toBe("PANES-2\n");
  await slow;
  expect(m.rigHerdr?.panes).toBe("PANES-2\n");
  stop();
  await pass;
});

test("sh: a program that hangs ends at the time limit, also when it keeps the output open", async () => {
  const started = performance.now();
  const r = await sh(null, "sleep 20 & echo out; sleep 20", 200);
  expect(r.code).not.toBe(0);
  expect(performance.now() - started).toBeLessThan(10_000);
});
