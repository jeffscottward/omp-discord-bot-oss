import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Card channel-purge-stuck (owner 2026-11-07): the daily idle purge deleted nothing (428 held). The 40-channel gate of
// 2026-11-01 was still in the code although the 2026-11-05 rule (msg 1450000000499122176) superseded it, and every
// channel whose session daily-skill-bot's cost cap left unsampled waited forever for a marker. Empty stack categories
// were not deleted either. These tests pin the new rule.

const dirs: string[] = [];
const tempDir = (prefix: string): string => {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
};
afterAll(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const script = join(import.meta.dir, "..", "..", "scripts", "purge-archive.py");
/** Runs python with the script loaded as `pa` and HOME set to `home`; returns stdout (asserts a clean stderr). */
function runPy(home: string, body: string, argv: string[] = []): string {
  const py = `
import importlib.util, io, json, os, sys, time, types, urllib.error, urllib.request
sys.argv = ["purge-archive.py", *${JSON.stringify(argv)}]
spec = importlib.util.spec_from_file_location("pa", ${JSON.stringify(script)})
pa = importlib.util.module_from_spec(spec); spec.loader.exec_module(pa)
NOW = time.time() * 1000
DAY = 86400000
def sf(ms): return str(int(ms - 1420070400000) << 22)
${body}
`;
  const r = Bun.spawnSync(["python3", "-B", "-c", py], { env: { ...process.env, HOME: home } });
  expect(r.stderr.toString()).toBe("");
  return r.stdout.toString();
}

test("decide: idle rule, learned markers, cost-cap unsampled logs, no-log channels, live panes, Mac unreachable", () => {
  const home = tempDir("idle-decide-");
  const out = runPy(home, `
assert pa.IDLE_DAYS == 7 and not hasattr(pa, "ARCHIVE_AT") and not hasattr(pa, "pick_to_archive")
log = os.path.join(os.environ["HOME"], "s_01a1b036-d510-74a9-8889-b4f30d0f67ed.jsonl")
open(log, "w").write("{}\\n")
os.utime(log, (NOW / 1000 - 10 * 86400, NOW / 1000 - 10 * 86400))
old = sf(NOW - 10 * DAY)
c = {"id": old, "last_message_id": old}
W = [(NOW - 11 * DAY, NOW - 9 * DAY)]      # a completed daily run over the log's last write (10 days ago)
GAP = [(NOW - 20 * DAY, NOW - 15 * DAY), (NOW - 9 * DAY, NOW - 8 * DAY)]  # runs before and after, none over it
closed = {"archived": True, "machine": "rig", "sessionFile": log}
# unsampled (no marker), a completed daily run read its last write: deleted, logs kept
ok, why = pa.decide(c, closed, {}, "", windows=W)
assert ok and "cost cap left 1 of 1 unsampled for the model" in why and "logs kept on disk" in why, why
# a marker older than the last activity counts as unsampled, same result
assert pa.decide(c, closed, {log: NOW - 20 * DAY}, "", windows=W)[0] is True
# the log's last write fell in a learner gap (no completed run over it): held
ok, why = pa.decide(c, closed, {}, "", windows=GAP)
assert not ok and why.startswith("no completed daily-skill-bot run covers its last log write"), why
# a marker newer than the last activity (by path or by session id): learned
assert pa.decide(c, closed, {log: NOW - DAY}, "", windows=[]) == (True, "learned (daily-skill-bot marker for 1 log(s)); logs kept")
assert pa.decide(c, closed, {"01a1b036-d510-74a9-8889-b4f30d0f67ed": NOW - DAY}, "", windows=[])[0] is True
# a live pane (legacy archive category) without markers: held
ok, why = pa.decide(c, {**closed, "archived": False}, {}, "", windows=W)
assert not ok and why.startswith("pane is live"), why
# a message 2 days ago: held by the idle rule, whatever the learners did
c2 = {**c, "last_message_id": sf(NOW - 2 * DAY)}
ok, why = pa.decide(c2, closed, {log: NOW}, "", windows=W)
assert not ok and why.startswith("active 2.0 days ago") and why.endswith("deleted after 7 idle days"), why
# a log write 1 day ago counts as activity too
os.utime(log, (NOW / 1000 - 86400, NOW / 1000 - 86400))
ok, why = pa.decide(c, closed, {}, "", windows=W)
assert not ok and why.startswith("active 1.0 days ago"), why
# the owner override still waits for the idle days
pa.IGNORE_LEARNED = True
assert pa.decide(c, closed, {}, "", windows=[])[0] is False
os.utime(log, (NOW / 1000 - 10 * 86400, NOW / 1000 - 10 * 86400))
assert pa.decide(c, closed, {}, "", windows=[])[0] is True
pa.IGNORE_LEARNED = False
# no OMP log on disk: nothing for the learners, so idle + closed is enough (no entry = legacy archive channel)
gone = {**closed, "sessionFile": "/nonexistent/x.jsonl"}
ok, why = pa.decide(c, gone, {}, "", windows=[])
assert ok and why == "idle 10.0 days, no OMP session log on disk (nothing for the learners)", why
assert pa.decide(c, None, {}, "", windows=[])[0] is True
assert pa.decide(c, {**gone, "archived": False}, {}, "", windows=[]) == (False, "no OMP session log on disk (pane is live)")
ok, why = pa.decide(c2, gone, {}, "", windows=[])
assert not ok and why.startswith("no OMP session log on disk; active 2.0 days ago"), why
# protected holds always win
assert pa.decide(c, closed, {}, "open ask menu", windows=W) == (False, "open ask menu")
# Mac: ssh failed = unknown, never "no log"; an explicit "No such file" = no log
mac = {"archived": True, "machine": "mac", "sessionFile": "/Users/x/s.jsonl"}
answer = {}
pa.subprocess.run = lambda *a, **k: types.SimpleNamespace(**answer)
answer.update(returncode=255, stdout="", stderr="ssh: connect to host omarchy-mac: No route to host")
assert pa.decide(c, mac, {}, "", windows=W) == (False, "Mac unreachable: cannot check its OMP session log")
answer.update(returncode=1, stdout="", stderr="stat: cannot statx '/Users/x/s.jsonl': No such file or directory")
assert pa.decide(c, mac, {}, "", windows=W)[0] is True
answer.update(returncode=0, stdout=str(int(NOW / 1000 - 10 * 86400)) + "\\n", stderr="")
assert "unsampled" in pa.decide(c, mac, {}, "", windows=W)[1]
# ssh's own "No such file" (a missing identity file) or an odd stat answer is not "no log"
answer.update(returncode=255, stdout="", stderr="Warning: Identity file /x/id not accessible: No such file or directory.")
assert pa.decide(c, mac, {}, "", windows=W)[0] is False
answer.update(returncode=0, stdout="", stderr="")
assert pa.decide(c, mac, {}, "", windows=W)[0] is False
print("OK")
`);
  expect(out).toContain("OK");
});

test("learner_windows: only completed daily runs count (no dry run, no backfill, no unfinished run)", () => {
  const home = tempDir("idle-runs-");
  const run = (name: string, window: string, report = true) => {
    const d = join(home, ".local/state/daily-skill-bot/runs", name);
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, "aggregate-input.json"), JSON.stringify({ window }));
    if (report) writeFileSync(join(d, "report.md"), "ok\n");
  };
  run("2026-11-05", "2026-11-05 04:00 to 2026-11-06 04:00");
  run("2026-11-06-dry", "2026-11-06 04:00 to 2026-11-07 04:00");
  run("2026-11-06-channel-cleanup-week", "2026-11-06 04:00 to 2026-11-07 05:00");
  run("2026-11-07", "2026-11-07 04:00 to 2026-11-08 04:00", false);
  const out = runPy(home, `
t = lambda x: time.mktime(time.strptime(x, "%Y-%m-%d %H:%M")) * 1000
assert pa.learner_windows() == [(t("2026-11-05 04:00"), t("2026-11-06 04:00"))], pa.learner_windows()
assert pa.covered(t("2026-11-05 13:00"), pa.learner_windows()) and not pa.covered(t("2026-11-06 13:00"), pa.learner_windows())
print("OK")
`);
  expect(out).toContain("OK");
});

test("empty_stack_cats: 0 channels for an hour on two runs, created over an hour ago; drop_stack_ids rewrites config 0600", () => {
  const home = tempDir("idle-cats-");
  const out = runPy(home, `
H = 3600_000
old, young = sf(NOW - 30 * DAY), sf(NOW - 10 * 60_000)
used, fresh, unknown = sf(NOW - 29 * DAY), sf(NOW - 28 * DAY), sf(NOW - 27 * DAY)
chans = [{"id": i, "type": 4} for i in (old, young, used, fresh)] + [{"id": "c1", "type": 0, "parent_id": used}]
drop, seen = pa.empty_stack_cats(chans, [old, young, used, fresh, unknown], {old: NOW - 2 * H, young: NOW - 2 * H}, NOW)
assert drop == [old], drop                        # young: created 10 min ago; fresh: first seen empty now
assert seen == {old: NOW - 2 * H, young: NOW - 2 * H, fresh: NOW}, seen  # used (has a channel) and unknown (gone) drop out
cfg = os.path.join(os.environ["HOME"], "config.json")
open(cfg, "w").write(json.dumps({"guildId": "G", "mirror": {"categories": {"local": "R"}, "stackCategories": {"lookup": ["L"], "vertex": ["V1", "V2"]}}}))
assert pa.drop_stack_ids(cfg, {"L", "V2"}) is True
got = json.load(open(cfg))
assert got == {"guildId": "G", "mirror": {"categories": {"local": "R"}, "stackCategories": {"vertex": ["V1"]}}}, got
assert oct(os.stat(cfg).st_mode & 0o777) == "0o600"
backups = [f for f in os.listdir(os.environ["HOME"]) if f.startswith("config.json.before-stackcat-drop-")]
assert len(backups) == 1 and "lookup" in open(os.path.join(os.environ["HOME"], backups[0])).read()
assert pa.drop_stack_ids(cfg, {"nope"}) is False
print("OK")
`);
  expect(out).toContain("OK");
});

/**
 * main() against a fake HOME and a fake Discord: one small stack category (3 channels, so the old 40-channel gate
 * would have held everything) and one empty stack category. Returns the parsed --json summary and the DELETE paths.
 */
function runMain(home: string, argv: string[]): { summary: Record<string, unknown>; deleted: string[] } {
  const out = runPy(home, `
G = "900000000000000000"
cats = json.load(open(os.path.join(os.environ["HOME"], "cats.json")))
pa.DROP_MAX = cats.get("max", pa.DROP_MAX)
idle_unsampled, recent, thread_busy, live, carded, item = sf(NOW - 10 * DAY), sf(NOW - DAY), sf(NOW - 9 * DAY), sf(NOW - 12 * DAY), sf(NOW - 10 * DAY + 5000), sf(NOW - 10 * DAY + 9000)
second = sf(NOW - (0.5 if cats.get("dupe") else 11) * DAY + 3600_000) if cats.get("second") else None  # a second deletable channel, older than idle_unsampled
thread, thread_msg = sf(NOW - 9 * DAY + 1000), sf(NOW - DAY)
card_thread = sf(NOW - 10 * DAY + 6000)  # an old thread of "carded" that an open Chief card links
chans = [{"id": cats["bot"], "type": 4, "name": "bot"}, {"id": cats["lookup"], "type": 4, "name": "lookup"}]
chans += [{"id": i, "type": 0, "name": "ch-" + i[-5:], "parent_id": cats["bot"], "last_message_id": None if cats.get("dupe") and i == second else i} for i in (idle_unsampled, recent, thread_busy, live, carded, item, *([second] if second else []))]
deleted = []
class R:
    def __init__(self, b): self.b = b
    def read(self): return self.b
def urlopen(req, timeout=30):
    p, m = req.full_url.split("/api/v10", 1)[1], req.get_method()
    if m == "DELETE":
        cid = p.split("/")[2]; deleted.append(cid)
        global chans; chans = [c for c in chans if c["id"] != cid]
        return R(b"")
    if p == f"/guilds/{G}/channels": return R(json.dumps(chans).encode())
    if p == f"/guilds/{G}/threads/active": return R(json.dumps({"threads": [{"id": thread, "parent_id": thread_busy}, {"id": card_thread, "parent_id": carded}]}).encode())
    if "/threads/archived/" in p: return R(b'{"threads": [], "has_more": false}')
    if "/messages" in p:
        cid = p.split("/")[2]
        mid = thread_msg if cid == thread else cid
        return R(json.dumps([] if "before=" in p or (cats.get("dupe") and cid == second) else [{"id": mid, "timestamp": "2026-10-01T00:00:00Z", "author": {"username": "u"}, "content": "Card: \`msg-card\`" if cid == item else "hi", "attachments": []}]).encode())
    raise SystemExit("unexpected " + m + " " + p)
w = lambda p, v: (os.makedirs(os.path.dirname(os.path.join(os.environ["HOME"], p)), exist_ok=True), open(os.path.join(os.environ["HOME"], p), "w").write(v if isinstance(v, str) else json.dumps(v)))
if not os.path.exists(os.path.join(os.environ["HOME"], ".config/omp-discord/config.json")):
    w(".config/omp-discord/bot.env", "DISCORD_TOKEN=x\\n")
    w(".config/omp-discord/config.json", {"guildId": G, "mirror": {"categories": {"local": "RIG"}, "stackCategories": {"bot": [cats["bot"]], "lookup": [cats["lookup"]]}}})
    # Card ux-stable-threads-links: done cards that link the channel deleted below, and a live channel that has an old
    # JSON copy (a copy is written before the delete; the channel can be held after it): only the first gets relinked.
    w("Documents/reports/web/chief/items.json", {"items": [{"id": "msg-card", "s": "planned"}, {"id": "c", "s": "running", "q": f"https://discord.com/channels/{G}/{card_thread}"},
        {"id": "d-gone", "s": "done", "cts": 5, "src": f"https://discord.com/channels/{G}/{idle_unsampled}/{idle_unsampled}"},
        {"id": "d-live", "s": "done", "cts": 6, "src": f"https://discord.com/channels/{G}/{live}/{live}"}]})
    w(f".local/state/omp-discord/deleted-archive/20261101T000000/{live}-held.json", {"id": live, "channel": "held", "messages": [], "threads": []})
    w(".local/share/omp-discord-bot/asks.json", {"sets": []})
    w(".local/share/omp-discord-bot/queue.json", {"jobs": []})
    w(".local/share/omp-discord-bot/agents.json", [{"channelId": i, "archived": True, "machine": "rig"} for i in (idle_unsampled, recent, thread_busy, carded, item, *([second] if second else []))] + [{"channelId": live, "archived": False, "machine": "rig"}])
    # each closed channel has an OMP log in the bot's side session folder, 10 days old and never sampled by the learner
    for i in (idle_unsampled, recent, thread_busy, carded, item, *([second] if second else [])):
        f = f".local/share/omp-discord-bot/sessions/{i}/s.jsonl"; w(f, "{}\\n")
        os.utime(os.path.join(os.environ["HOME"], f), (NOW / 1000 - 10 * 86400,) * 2)
    if cats.get("dupe"): os.unlink(os.path.join(os.environ["HOME"], f".local/share/omp-discord-bot/sessions/{second}/s.jsonl"))
    w(".local/state/daily-skill-bot/runs/2026-11-06/aggregate-input.json", {"window": time.strftime("%Y-%m-%d %H:%M", time.localtime(NOW / 1000 - 11 * 86400)) + " to " + time.strftime("%Y-%m-%d %H:%M", time.localtime(NOW / 1000 - 9 * 86400))})
    w(".local/state/daily-skill-bot/runs/2026-11-06/report.md", "ok")
pa.urllib.request.urlopen = urlopen
buf = io.StringIO(); real = sys.stdout; sys.stdout = buf
pa.main()
sys.stdout = real
s = buf.getvalue()
print(json.dumps({"summary": json.loads(s[s.index("{"):]), "deleted": deleted, "ids": {"idle": idle_unsampled, "recent": recent, "thread": thread_busy, "live": live, "carded": carded, "item": item, "second": second}}))
`, argv);
  return JSON.parse(out) as { summary: Record<string, unknown>; deleted: string[] };
}

test("main: deletes an idle unsampled channel in a 5-channel category (no 40 gate); holds recent, thread-active, thread-carded and live; empty stack category goes after an hour", () => {
  const home = tempDir("idle-main-");
  const sf = (ms: number) => String(BigInt(Math.round(ms - 1420070400000)) << 22n);
  const cats = { bot: sf(Date.now() - 40 * 86_400_000), lookup: sf(Date.now() - 39 * 86_400_000) };
  writeFileSync(join(home, "cats.json"), JSON.stringify(cats));
  const first = runMain(home, ["--json", "--drop-categories"]) as unknown as {
    summary: { results: { id: string; delete: boolean; reason: string }[]; droppedCategories: string[]; relinked: string[] };
    deleted: string[];
    ids: Record<string, string>;
  };
  const why = Object.fromEntries(first.summary.results.map((r) => [r.id, r.reason]));
  expect(first.deleted).toEqual([first.ids.idle!]);
  expect(why[first.ids.idle!]).toContain("cost cap left 1 of 1 unsampled for the model");
  // Card ux-stable-threads-links: the done card of the deleted channel points at its HTML copy, at the linked message;
  // src stays, cts stays (Done order). The live channel with an old copy is not touched.
  const items = () => JSON.parse(readFileSync(join(home, "Documents/reports/web/chief/items.json"), "utf8")).items as Record<string, unknown>[];
  const page = `/reports/discord-archive/${first.ids.idle}.html#m${first.ids.idle}`;
  expect(items().find((i) => i.id === "d-gone")).toMatchObject({ l: page, cts: 5, src: `https://discord.com/channels/900000000000000000/${first.ids.idle}/${first.ids.idle}` });
  expect(items().find((i) => i.id === "d-live")).toEqual({ id: "d-live", s: "done", cts: 6, src: `https://discord.com/channels/900000000000000000/${first.ids.live}/${first.ids.live}` });
  expect(first.summary.relinked).toEqual([`d-gone l -> ${page}`]);
  expect(readFileSync(join(home, `Documents/reports/web/discord-archive/${first.ids.idle}.html`), "utf8")).toContain("Saved copy of a deleted Discord channel");
  expect(why[first.ids.recent!]).toStartWith("active 1.0 days ago");
  expect(why[first.ids.thread!]).toStartWith("channel or thread active 1.0 days ago");
  expect(why[first.ids.carded!]).toBe("a thread of it has open work (card, ask menu, queued job, keep list or --hold)");
  // Card idle-ask-skip-open-items: an open card named only in the channel's messages holds it at delete time.
  expect(why[first.ids.item!]).toBe("kept: open item `msg-card` (planned)");
  expect(why[first.ids.live!]).toBeUndefined(); // a live pane outside a legacy archive is not even a candidate
  // The empty stack category was seen empty for the first time: kept, remembered.
  expect(first.summary.droppedCategories).toEqual([]);
  const state = join(home, ".local/state/omp-discord/empty-stack-cats.json");
  expect(Object.keys(JSON.parse(readFileSync(state, "utf8")))).toEqual([cats.lookup]);
  expect(statSync(state).mode & 0o777).toBe(0o600);
  // A dry run an hour later names it and changes nothing.
  writeFileSync(state, JSON.stringify({ [cats.lookup]: Date.now() - 2 * 3_600_000 }));
  const dry = runMain(home, ["--json", "--drop-categories", "--dry-run"]) as unknown as { summary: { wouldDropCategories: string[] }; deleted: string[] };
  expect(dry.deleted).toEqual([]);
  expect(dry.summary.wouldDropCategories).toEqual([cats.lookup]);
  // The real run an hour later deletes it and drops its id from mirror.stackCategories (the bot's own category stays).
  const second = runMain(home, ["--json", "--drop-categories"]) as unknown as { summary: { droppedCategories: string[]; relinked: string[] }; deleted: string[] };
  expect(second.deleted).toContain(cats.lookup);
  expect(second.deleted).not.toContain(cats.bot);
  expect(second.summary.droppedCategories).toEqual([cats.lookup]);
  const cfg = JSON.parse(readFileSync(join(home, ".config/omp-discord/config.json"), "utf8")) as { mirror: { stackCategories: Record<string, string[]> } };
  expect(cfg.mirror.stackCategories).toEqual({ bot: [cats.bot] });
  expect(JSON.parse(readFileSync(state, "utf8"))).toEqual({});
  // Idempotent: d-gone names its copy already. (Each run makes new fake channel ids, so d-live's old id is gone now.)
  expect(second.summary.relinked.filter((x) => x.startsWith("d-gone"))).toEqual([]);
}, 30_000);

// Card idle-ask-skip-open-items: a dry run reads the messages, so it takes the same holds; --drop-oldest skips a held one.
test("main: dry runs show the open-item hold and delete nothing", () => {
  for (const extra of [[], ["--drop-oldest", "2"]]) {
    const home = tempDir("idle-dry-");
    writeFileSync(join(home, "cats.json"), JSON.stringify({ bot: "1", lookup: "2" }));
    const dry = runMain(home, ["--json", "--dry-run", ...extra]) as unknown as { summary: { deletedIds: string[]; results: { id: string; reason: string }[] }; deleted: string[]; ids: Record<string, string> };
    expect(dry.deleted).toEqual([]);
    expect(dry.summary.deletedIds).toContain(dry.ids.idle!);
    expect(dry.summary.deletedIds).not.toContain(dry.ids.item!);
    expect(dry.summary.results.find((r) => r.id === dry.ids.item)?.reason).toBe("kept: open item `msg-card` (planned)");
  }
}, 30_000);

// Card discord-categories-merge-1230: "never more than 10 deletes per sweep" holds for the hourly and daily runs too.
test("main: a run stops at DROP_MAX deletes, takes the oldest first and leaves the rest for the next run", () => {
  expect(runPy(tempDir("idle-cap-"), "print(pa.DROP_MAX)").trim()).toBe("10");
  for (const extra of [[], ["--dry-run"]]) {
    const home = tempDir("idle-cap-");
    writeFileSync(join(home, "cats.json"), JSON.stringify({ bot: "1", lookup: "2", max: 1, second: true }));
    const run = runMain(home, ["--json", ...extra]) as unknown as { summary: { deletedIds: string[]; results: { id: string; delete: boolean; reason: string }[] }; deleted: string[]; ids: Record<string, string> };
    expect(run.summary.deletedIds).toEqual([run.ids.second!]); // idle 11 days, the other one 10 days
    expect(run.deleted).toEqual(extra.length ? [] : [run.ids.second!]);
    expect(run.summary.results.find((r) => r.id === run.ids.idle)).toMatchObject({ delete: false, reason: "next run: this one already took 1 channels (never more per sweep)" });
  }
}, 30_000);

test("main: an empty duplicate channel of a closed pane goes before an older idle channel", () => {
  const home = tempDir("idle-dupe-");
  writeFileSync(join(home, "cats.json"), JSON.stringify({ bot: "1", lookup: "2", max: 1, second: true, dupe: true }));
  const run = runMain(home, ["--json", "--empty-dupes"]) as unknown as { deleted: string[]; ids: Record<string, string> };
  expect(run.deleted).toEqual([run.ids.second!]);
}, 30_000);

// Card ux-stable-threads-links: --relink-saved repairs cards of channels deleted earlier (the live backfill of 38 cards):
// one channel-list read, no delete; --dry-run writes nothing; a copy of a channel that still exists is skipped; a thread
// of a deleted channel counts; a copy that does not render is skipped (never a private file path on a card).
test("--relink-saved: cards of earlier deleted channels get the saved copy; live channels, broken copies and dry runs change nothing", () => {
  const home = tempDir("relink-saved-");
  const py = (argv: string[]) => runPy(home, `
G, GONE, LIVE, BROKEN, THREAD = "900000000000000000", "1450000000071303168", "1450000000083886080", "1450000000075497472", "1450000000079691776"
calls = []
class R:
    def __init__(self, b): self.b = b
    def read(self): return self.b
def urlopen(req, timeout=30):
    calls.append(req.get_method() + " " + req.full_url.split("/api/v10", 1)[1])
    return R(json.dumps([{"id": LIVE, "type": 0, "name": "live"}]).encode())
w = lambda p, v: (os.makedirs(os.path.dirname(os.path.join(os.environ["HOME"], p)), exist_ok=True), open(os.path.join(os.environ["HOME"], p), "w").write(v if isinstance(v, str) else json.dumps(v)))
link = lambda ch, m: f"https://discord.com/channels/{G}/{ch}/{m}"
if not os.path.exists(os.path.join(os.environ["HOME"], ".config/omp-discord/config.json")):
    w(".config/omp-discord/bot.env", "DISCORD_TOKEN=x")
    w(".config/omp-discord/config.json", {"guildId": G, "dashboardUrl": "https://rig.example.ts.net/reports/chief/"})
    w("Documents/reports/web/chief/items.json", {"items": [
        {"id": "a", "s": "done", "cts": 1, "src": link(GONE, "1450000000088080384")},
        {"id": "b", "s": "done", "cts": 2, "l": "https://github.com/x/y/pull/3", "n": "shipped", "src": link(GONE, "1450000000092274688")},
        {"id": "c", "s": "done", "cts": 3, "src": link(LIVE, "1450000000096468992")},
        {"id": "d", "s": "done", "cts": 4, "q": link(THREAD, "1450000000100663296")},
        {"id": "e", "s": "done", "cts": 5, "src": link(BROKEN, "1450000000104857600")},
        {"id": "f", "s": "done", "cts": 6, "l": f"https://old-host.example.ts.net/reports/discord-archive/{GONE}.html#m1450000000109051904"}]})
    for cid in (GONE, LIVE):
        w(f".local/state/omp-discord/deleted-archive/20261101T000000/{cid}-x.json", {"id": cid, "channel": "x", "messages": [{"id": "1450000000088080384", "content": "hi"}], "threads": [{"id": THREAD, "name": "t", "messages": []}] if cid == GONE else []})
    w(f".local/state/omp-discord/deleted-archive/20261101T000000/{BROKEN}-x.json", "not json")
pa.urllib.request.urlopen = urlopen
buf = io.StringIO(); real = sys.stdout; sys.stdout = buf
code = pa.main()
sys.stdout = real
print(json.dumps({"code": code, "out": buf.getvalue(), "calls": calls}))
`, argv);
  type Run = { code: number; out: string; calls: string[] };
  const items = () => JSON.parse(readFileSync(join(home, "Documents/reports/web/chief/items.json"), "utf8")).items as Record<string, unknown>[];
  const page = "https://rig.example.ts.net/reports/discord-archive/1450000000071303168.html";
  const dry = JSON.parse(py(["--relink-saved", "--dry-run"])) as Run;
  expect(dry.out).toContain(`(dry run) a l -> ${page}#m1450000000088080384`);
  expect(items().map((i) => [i.l, i.n])).toEqual([[undefined, undefined], ["https://github.com/x/y/pull/3", "shipped"], [undefined, undefined], [undefined, undefined], [undefined, undefined], ["https://old-host.example.ts.net/reports/discord-archive/1450000000071303168.html#m1450000000109051904", undefined]]); // the dry run wrote nothing
  const run = JSON.parse(py(["--relink-saved"])) as Run;
  expect(run.calls).toEqual(["GET /guilds/900000000000000000/channels"]); // no delete, no message read
  const [a, b, c, d, e, f] = items();
  expect(a).toMatchObject({ l: `${page}#m1450000000088080384`, cts: 1 });
  expect(b).toMatchObject({ l: "https://github.com/x/y/pull/3", n: `shipped\n📦 Discord channel deleted; saved copy: ${page}#m1450000000092274688`, cts: 2 });
  expect(c!.l).toBeUndefined(); // its channel still exists: the old copy is no reason to relink
  expect(d).toMatchObject({ l: `${page}#m1450000000100663296` }); // a thread of the deleted channel
  expect(e!.l).toBeUndefined(); // its copy did not render: skipped, retried next run, exit 1
  expect(f).toMatchObject({ l: `${page}#m1450000000109051904`, cts: 6 }); // an old-host copy link (renamed tailnet) moves to the current host
  expect(run.out).toContain("relink 1450000000075497472 failed: HTML copy did not render");
  expect(run.code).toBe(1);
  const again = JSON.parse(py(["--relink-saved"])) as Run;
  expect(again.out.trim()).toBe("relink 1450000000075497472 failed: HTML copy did not render (the next run tries again)");
  const asJson = JSON.parse(py(["--relink-saved", "--json"])) as Run;
  expect(JSON.parse(asJson.out)).toEqual({ relinked: ["relink 1450000000075497472 failed: HTML copy did not render (the next run tries again)"] });
  // An empty guild channel list (wrong guild, no permission) would make every copy look deleted: nothing is relinked.
  expect(runPy(home, `print(json.dumps(pa.relink_pass([{"id": "x", "src": "https://discord.com/channels/1/1450000000083886080/2"}], "", set())))`)).toContain("the guild channel list is empty");
}, 30_000);

// Card vertex-discord-consolidate (owner 2026-11-15, msg 1450000000880803840): finished Vertex channels go after 2 idle
// days so the stack fits in one category; other stacks keep 7 days.
test("stack idle days: config mirror.stackIdleDays shortens the idle rule for that stack's categories only", () => {
  const home = tempDir("idle-stack-");
  const out = runPy(home, `
m = {"stackCategories": {"vertex": ["111", "112"], "chief": ["211"]}, "stackIdleDays": {"vertex": 2, "chief": 0, "gone": 1, "bad": "x"}}
assert pa.stack_idle_days(m) == {"111": 2.0, "112": 2.0}, pa.stack_idle_days(m)
assert pa.stack_idle_days({}) == {} and pa.stack_idle_days({"stackIdleDays": {"vertex": True}, "stackCategories": {"vertex": ["111"]}}) == {}
assert pa.stack_idle_days({"stackCategories": {"a": ["1"], "b": ["1"]}, "stackIdleDays": {"a": 2, "b": 5, "c": 10**400}}) == {"1": 2.0}
pa.CAT_IDLE_DAYS.update(pa.stack_idle_days(m))
log = os.path.join(os.environ["HOME"], "s_01a1b036-d510-74a9-8889-b4f30d0f67ed.jsonl")
open(log, "w").write("{}\\n")
os.utime(log, (NOW / 1000 - 3 * 86400, NOW / 1000 - 3 * 86400))
closed = {"archived": True, "machine": "rig", "sessionFile": log}
three = sf(NOW - 3 * DAY)
v = {"id": three, "last_message_id": three, "parent_id": "112"}
# 3 idle days in a Vertex category: deleted (learned)
assert pa.decide(v, closed, {log: NOW - DAY}, "", windows=[])[0] is True
# the same channel in another stack's category or without a category: held for 7 days
for cat in ("211", None):
    ok, why = pa.decide({**v, "parent_id": cat}, closed, {log: NOW - DAY}, "", windows=[])
    assert not ok and why.endswith("deleted after 7 idle days"), why
# 1 idle day in a Vertex category: held, and the reason names the 2-day rule
one = sf(NOW - DAY)
ok, why = pa.decide({"id": one, "last_message_id": one, "parent_id": "111"}, {"archived": True}, {}, "", windows=[])
assert not ok and why.endswith("deleted after 2 idle days"), why
# holds and the learner gap still apply in a Vertex category
assert pa.decide(v, closed, {}, "linked by an open Chief card") == (False, "linked by an open Chief card")
ok, why = pa.decide(v, closed, {}, "", windows=[])
assert not ok and why.startswith("no completed daily-skill-bot run covers"), why
# --idle-days below the stack rule wins (the shorter one)
pa.IDLE_DAYS = 1.0
assert pa.idle_days_for("111") == 1.0 and pa.idle_days_for("211") == 1.0
print("ok")
`);
  expect(out.trim()).toBe("ok");
});

// Card vertex-discord-consolidate (2026-11-15): a 403 on one category delete stopped the whole --drop-categories step.
test("drop_category: deleted, already gone (404) and refused (403) are told apart; other errors raise", () => {
  const out = runPy(tempDir("drop-cat-"), `
def api_for(code):
    def api(path, method="GET", body=None):
        assert (path, method) == ("/channels/9", "DELETE")
        if code: raise urllib.error.HTTPError(path, code, "x", {}, io.BytesIO(b""))
        return {}
    return api
err = io.StringIO(); real = sys.stderr; sys.stderr = err
try:
    assert pa.drop_category(api_for(0), "9") is True
    assert pa.drop_category(api_for(404), "9") is False
    assert pa.drop_category(api_for(403), "9") is None
finally: sys.stderr = real
assert "skip category 9" in err.getvalue() and "403" in err.getvalue()
try: pa.drop_category(api_for(500), "9"); raise SystemExit("500 must raise")
except urllib.error.HTTPError: pass
print("ok")
`);
  expect(out.replace(/^skip .*\n/gm, "").trim()).toBe("ok");
});

// Card unit-omp-discord-cleanup-fix (2027-01-02): DNS on the rig failed for under a minute and the hourly run crashed.
test("main: a short DNS failure is retried; a long one still fails the run", () => {
  const home = tempDir("dns-");
  const out = runPy(home, `
import socket
w = lambda p, v: (os.makedirs(os.path.dirname(os.path.join(os.environ["HOME"], p)), exist_ok=True), open(os.path.join(os.environ["HOME"], p), "w").write(v if isinstance(v, str) else json.dumps(v)))
w(".config/omp-discord/bot.env", "DISCORD_TOKEN=x")
w(".config/omp-discord/config.json", {"guildId": "900000000000000000"})
w("Documents/reports/web/chief/items.json", {"items": []})
class R:
    def read(self): return json.dumps([{"id": "1", "type": 0, "name": "live"}]).encode()
def run(faults):
    tries, waits = [], []
    def urlopen(req, timeout=30):
        tries.append(1)
        if len(tries) <= faults: raise urllib.error.URLError(socket.gaierror(-2, "Name or service not known"))
        return R()
    pa.urllib.request.urlopen = urlopen
    retry = pa.NetRetry
    pa.NetRetry = lambda: retry(sleep=waits.append)
    so, se = sys.stdout, sys.stderr; sys.stdout, sys.stderr = io.StringIO(), io.StringIO()
    try: code = pa.main(); text = sys.stdout.getvalue()
    finally: sys.stdout, sys.stderr = so, se
    pa.NetRetry = retry
    return code, text, waits
code, text, waits = run(1)
assert code == 0 and "failed" not in text and waits == [5], (code, text, waits)
code, text, waits = run(99)
assert code == 1 and "Name or service not known" in text and waits == [5, 10, 20, 40, 60], (code, text, waits)
print("ok")
`, ["--relink-saved"]);
  expect(out.trim()).toBe("ok");
});

test("main: a channel DELETE that meets a network fault is not repeated; a fault during the safety copy holds the channel", () => {
  const home = tempDir("dns-delete-");
  const out = runPy(home, `
import socket
w = lambda p, v: (os.makedirs(os.path.dirname(os.path.join(os.environ["HOME"], p)), exist_ok=True), open(os.path.join(os.environ["HOME"], p), "w").write(v if isinstance(v, str) else json.dumps(v)))
cid = sf(NOW - 30 * DAY)
w(".config/omp-discord/bot.env", "DISCORD_TOKEN=x")
w(".config/omp-discord/config.json", {"guildId": "900000000000000000", "mirror": {"categories": {"archive": "700"}}})
w("Documents/reports/web/chief/items.json", {"items": []})
pa.decide = lambda *a, **k: (True, "test")
for name, v in (("asks.json", {"sets": []}), ("queue.json", {"jobs": []}), ("agents.json", [{"channelId": cid, "archived": True}])):
    os.makedirs(pa.BOT, exist_ok=True); json.dump(v, open(os.path.join(pa.BOT, name), "w"))
calls, waits, copy_faults = [], [], []
class R:
    def __init__(self, v): self.v = v
    def read(self): return json.dumps(self.v).encode()
def urlopen(req, timeout=30):
    path = req.full_url.split("/api/v10", 1)[1]; calls.append(req.get_method() + " " + path)
    if req.get_method() == "DELETE": raise urllib.error.URLError(socket.gaierror(-2, "Name or service not known"))
    if path.endswith("/threads/active"): return R({"threads": []})
    if "/threads/archived/" in path and copy_faults: raise copy_faults.pop()
    if "/threads/archived/" in path: return R({"threads": [], "has_more": False})
    if "/messages" in path: return R([])
    return R([{"id": cid, "type": 0, "name": "old", "parent_id": "700", "last_message_id": cid}])
pa.urllib.request.urlopen = urlopen
retry = pa.NetRetry
pa.NetRetry = lambda: retry(sleep=waits.append)
so, se = sys.stdout, sys.stderr; sys.stdout, sys.stderr = io.StringIO(), io.StringIO()
try: pa.main()
except urllib.error.URLError: pass
finally: sys.stdout, sys.stderr = so, se
deletes = [c for c in calls if c.startswith("DELETE")]
assert deletes == ["DELETE /channels/" + cid] and waits == [], (calls, waits)
calls.clear(); copy_faults.append(ConnectionResetError(104, "reset"))
sys.stdout, sys.stderr = io.StringIO(), io.StringIO()
try: pa.main()
finally: sys.stdout, sys.stderr = so, se
assert waits == [5] and not [c for c in calls if c.startswith("DELETE")], (calls, waits)
print("ok")
`);
  expect(out.trim()).toBe("ok");
});
