// Card rig-disk-headroom-1228: the daily balance goes past 50% chunk usage only while unallocated space is low.
import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SCRIPT = join(import.meta.dir, "../../scripts/btrfs-root-balance.sh");
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** Fake btrfs: `chunks` maps a usage limit to the chunks that match it; each moved chunk frees 1 GiB. */
function run(o: {
  free: number | "";
  chunks?: Record<number, number>;
  statusRc?: number;
  dedupeRc?: number;
  /** Shell run at each `balance start`; $* holds the arguments. */
  onStart?: string;
  env?: Record<string, string>;
}) {
  const dir = mkdtempSync(join(tmpdir(), "btrfs-balance-"));
  dirs.push(dir);
  writeFileSync(join(dir, "free"), String(o.free));
  writeFileSync(join(dir, "calls"), "");
  for (const [usage, n] of Object.entries(o.chunks ?? {})) writeFileSync(join(dir, `c${usage}`), String(n));
  const bin = join(dir, "btrfs");
  writeFileSync(
    bin,
    `#!/bin/bash
D=${dir}
case "$1 $2" in
  "balance status") exit ${o.statusRc ?? 0};;
  "filesystem usage") f=$(cat $D/free); [ -z "$f" ] || printf '    Device unallocated:\\t\\t %s\\n' $((f * 1073741824)); exit 0;;
esac
echo "$*" >> $D/calls; echo "$*" >> $D/order
${o.onStart ?? ""}
u=$(sed -nE 's/^-dusage=([0-9]+),limit=.*/\\1/p' <<<"$3"); l=\${3##*limit=}; n=0
if [ -n "$u" ]; then
  n=$(cat $D/c$u 2>/dev/null || echo 0); left=0
  if [ "$n" -gt "$l" ]; then left=$((n - l)); n=$l; fi
  echo $left > $D/c$u; echo $(( $(cat $D/free) + n )) > $D/free
fi
echo "Done, had to relocate $n out of 585 chunks"
`,
  );
  chmodSync(bin, 0o755);
  // Always a fake: the default is the installed tool, and CI runs on the rig.
  const dedupe = join(dir, "dedupe");
  writeFileSync(dedupe, `#!/bin/bash\necho "dedupe $*" >> ${dir}/order\nexit ${o.dedupeRc ?? 0}\n`);
  chmodSync(dedupe, 0o755);
  const p = Bun.spawnSync(["bash", SCRIPT], {
    env: { PATH: process.env.PATH ?? "", BTRFS_BIN: bin, BALANCE_DEDUPE: dedupe, BALANCE_LOCK: join(dir, "lock"), ...o.env },
  });
  const calls = readFileSync(join(dir, "calls"), "utf8").trim().split("\n").filter(Boolean);
  const order = existsSync(join(dir, "order")) ? readFileSync(join(dir, "order"), "utf8").trim().split("\n") : [];
  return { order, code: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString(), ladder: calls.filter((c) => c.includes(",limit=")), calls };
}

const FIXED = [
  "balance start -dusage=0 -musage=0 /",
  "balance start -dusage=50 -dlimit=20 /",
  "balance start -musage=35 -mlimit=15 /",
];
const step = (usage: number) => `balance start -dusage=${usage},limit=4 /`;

test("enough unallocated space: only the fixed pass runs", () => {
  const r = run({ free: 15, chunks: { 60: 9 } });
  expect(r.code).toBe(0);
  expect(r.calls).toEqual(FIXED);
  expect(r.err).toBe("");
});

test("low space: the ladder climbs until the target and then stops", () => {
  const r = run({ free: 4, chunks: { 60: 3, 70: 6, 75: 5, 80: 9 } });
  expect(r.code).toBe(0);
  expect(r.ladder).toEqual([60, 70, 70, 75].map(step));
  expect(r.out).toContain("done: 17 GiB unallocated");
});

test("nothing to pack: each limit is tried once, then a warning says that the target is missed", () => {
  const r = run({ free: 4 });
  expect(r.code).toBe(0);
  expect(r.ladder).toEqual([60, 70, 75, 80, 85].map(step));
  expect(r.out).toContain("done: 4 GiB unallocated, target 15 GiB");
  expect(r.err).toContain("WARNING: target missed");
});

test("the time budget stops a ladder that has started", () => {
  const r = run({ free: 1, chunks: { 60: 99 }, onStart: "[[ $* != *,limit=* ]] || sleep 1.1", env: { BALANCE_BUDGET_S: "1" } });
  expect(r.code).toBe(0);
  expect(r.ladder).toEqual([step(60)]);
  expect(r.out).toContain("time budget of 1s reached: 5 GiB");
  expect(r.err).toContain("WARNING: target missed");
});

test("a canceled balance (exit 0, no Done line) stops the run", () => {
  for (const at of ["-dusage=50 ", "-dusage=60,"]) {
    const r = run({ free: 4, chunks: { 60: 9 }, onStart: `[[ $* != *${at.trim()}* ]] || exit 0` });
    expect(r.code).toBe(0);
    expect(r.calls.at(-1)).toContain(at);
    expect(r.err).toContain("canceled or paused");
  }
});

test("dedupe runs once, after empty chunks are given back and before files are packed", () => {
  const r = run({ free: 20, env: { BALANCE_DEDUPE_ROOTS: "/a /b" } });
  expect(r.order).toEqual([FIXED[0]!, "dedupe --budget-s 1800 /a /b", ...FIXED.slice(1)]);
});

test("the low-space run does nothing at the limit and a full run below it", () => {
  const env = { BALANCE_ONLY_BELOW_GIB: "6" };
  const ok = run({ free: 6, env });
  expect(ok.code).toBe(0);
  expect(ok.order).toEqual([]);
  expect(ok.out).toContain("6 GiB unallocated, not below 6 GiB");
  const low = run({ free: 5, chunks: { 60: 4, 70: 9 }, env });
  expect(low.calls.slice(0, 3)).toEqual(FIXED);
  expect(low.out).toContain("done: 17 GiB unallocated");
});

test("a failed or missing dedupe does not stop the balance", () => {
  for (const o of [{ dedupeRc: 1 }, { env: { BALANCE_DEDUPE: "/nonexistent" } }]) {
    const r = run({ free: 20, ...o });
    expect(r.code).toBe(0);
    expect(r.calls).toEqual(FIXED);
    expect(r.err).toContain("WARNING: ");
  }
});

test("a running balance is left alone", () => {
  const r = run({ free: 4, statusRc: 1 });
  expect(r.code).toBe(0);
  expect(r.order).toEqual([]);
});

test("a second run at the same time does nothing", () => {
  const dir = mkdtempSync(join(tmpdir(), "btrfs-lock-"));
  dirs.push(dir);
  const lock = join(dir, "lock");
  // The holder runs the script itself, so no wait for a background process is necessary.
  const r = run({ free: 4, onStart: `[ -e ${dir}/inner ] || { touch ${dir}/inner; BALANCE_LOCK=${lock} bash ${SCRIPT} > ${dir}/inner; }`, env: { BALANCE_LOCK: lock } });
  expect(r.code).toBe(0);
  expect(readFileSync(join(dir, "inner"), "utf8")).toContain("another run of this script is active");
});

test("status, balance and usage errors fail the unit", () => {
  expect(run({ free: 4, statusRc: 2 }).code).toBe(2);
  expect(run({ free: 20, onStart: "exit 1" }).code).toBe(1);
  expect(run({ free: 4, onStart: "[[ $* != *,limit=* ]] || exit 1" }).code).toBe(1);
  const unreadable = run({ free: "" });
  expect(unreadable.code).toBe(1);
  expect(unreadable.calls).toEqual(FIXED);
});
