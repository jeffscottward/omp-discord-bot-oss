import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Card card-links-old-tailnet-host (2026-11-13): the tailnet was renamed (card tailnet-rename-links); 57 cards still
// linked omarchy-rig.tail752186.ts.net, which no longer answers. `fm rehost` moves them to the current tailnet.
const FM = join(import.meta.dir, "..", "..", "kit", "bin", "fm");
const OLD = "https://omarchy-rig.tail752186.ts.net";
const NEW = "https://omarchy-rig.example-tailnet.ts.net";
let dir = "";
let env: Record<string, string> = {};
const items = () => JSON.parse(readFileSync(join(dir, "items.json"), "utf8")).items as Record<string, unknown>[];
const card = (id: string) => items().find((i) => i.id === id)!;
const fm = (...args: string[]) => {
  const r = Bun.spawnSync(["python3", "-B", FM, ...args], { env });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
};
const CARDS = [
  { id: "report", s: "done", t: "a", l: `${OLD}/reports/alpha/`, cts: 100, changed: "2026-10-30 10:00", n: `done: ${OLD}/reports/alpha/a.md.` },
  { id: "anchor", s: "backlog", t: "b", l: `${OLD}/reports/alpha/#part2`, cts: 200 },
  { id: "gitlab", s: "done", t: "c", l: `https://github.com/x/y/pull/7 ${OLD}:8446/me/repo/-/merge_requests/5`, cts: 300 },
  { id: "other-host", s: "done", t: "d", l: "https://remote-vps-vertex.tail752186.ts.net:3451/charts?symbol=AAPL", cts: 400 },
  { id: "missing", s: "done", t: "e", l: `${OLD}/reports/gone/`, n: `see (${OLD}/reports/gon)`, cts: 500 },
  { id: "current", s: "done", t: "f", l: "/reports/alpha/", n: `title mentions tail752186 only; ${NEW}/reports/alpha/`, cts: 600 },
  { id: "vps-reports", s: "done", t: "h", l: "https://remote-vps-vertex.tail752186.ts.net/reports/x/", cts: 800 },
  { id: "lookalike", s: "done", t: "g", l: "https://omarchy-rig.tail752186.ts.network/reports/alpha/", n: "https://omarchy-rig.tail752186.ts.net.evil.com/x", cts: 700 },
  { id: "multi-report", s: "done", t: "i", l: `${OLD}/reports/alpha/ https://github.com/x/y/pull/8`, cts: 900 },
];
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "fm-rehost-"));
  mkdirSync(join(dir, "home"));
  mkdirSync(join(dir, "alpha"));
  writeFileSync(join(dir, "alpha", "a.md"), "# a\n");
  env = {
    PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: join(dir, "home"), OMP_KIT_ENV: "/nonexistent", FM_DIR: dir,
    REPORTS_WEB_DIR: dir, FM_ITEMS: join(dir, "items.json"), FM_BY: "test", FM_NO_HERDR: "1",
    TAILNET_SUFFIX: "example-tailnet.ts.net",
  };
  writeFileSync(join(dir, "items.json"), JSON.stringify({ updated: "", items: CARDS }));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

test("fm rehost: report links in `l` go host-free, other links and notes get the current tailnet", () => {
  const r = fm("rehost");
  expect(r.err).toBe("");
  expect(r.code).toBe(0);
  expect(card("report")).toMatchObject({ l: "/reports/alpha/", n: `done: ${NEW}/reports/alpha/a.md.` });
  expect(card("anchor").l).toBe("/reports/alpha/#part2");
  expect(card("gitlab").l).toBe(`https://github.com/x/y/pull/7 ${NEW}:8446/me/repo/-/merge_requests/5`);
  expect(card("other-host").l).toBe("https://remote-vps-vertex.example-tailnet.ts.net:3451/charts?symbol=AAPL");
  // A report missing under the reports dir stays as it is and is listed.
  expect(card("missing")).toMatchObject({ l: CARDS[4]!.l, n: CARDS[4]!.n });
  expect(r.out).toContain(`missing l: report missing under ${dir}, left as is: ${OLD}/reports/gone/`);
  expect(r.out).toContain(`missing n: report missing under ${dir}, left as is: ${OLD}/reports/gon`);
  expect(card("current")).toEqual(CARDS[5]!);
  expect(card("lookalike")).toEqual(CARDS[7]!);
  // Only the rig serves /reports/ from the reports dir: another machine's report path keeps its host.
  // A report link that is not the whole `l` keeps a host (app.js would read the whole `l` as one path).
  expect(card("multi-report").l).toBe(`${NEW}/reports/alpha/ https://github.com/x/y/pull/8`);
  expect(card("vps-reports").l).toBe("https://remote-vps-vertex.example-tailnet.ts.net/reports/x/");
  // A link repair is no card change: Done order (cts) and the status time stay; no `by`.
  expect(items().map((i) => [i.id, i.cts, i.changed, i.by])).toEqual(CARDS.map((c) => [c.id, c.cts, c.changed, undefined]));
  expect(r.out.trim().split("\n")).toHaveLength(7 + 2); // report l + n, anchor, gitlab, other-host, vps-reports, multi-report; 2 missing
});

test("fm rehost is idempotent; --dry-run writes nothing; an unknown current suffix is refused", () => {
  const before = readFileSync(join(dir, "items.json"), "utf8");
  const dry = fm("rehost", "--dry-run");
  expect(dry.code).toBe(0);
  expect(dry.out).toContain("(dry run) report l -> /reports/alpha/");
  expect(readFileSync(join(dir, "items.json"), "utf8")).toBe(before);
  expect(fm("rehost").code).toBe(0);
  const once = readFileSync(join(dir, "items.json"), "utf8");
  const again = fm("rehost");
  expect(again.out).not.toContain(" -> ");
  expect(readFileSync(join(dir, "items.json"), "utf8")).toBe(once);
  expect(fm("rehost", "not a suffix").code).not.toBe(0);
  env.TAILNET_SUFFIX = "tail752186.ts.net"; // still the old tailnet: nothing to move to
  expect(fm("rehost").code).not.toBe(0);
});
