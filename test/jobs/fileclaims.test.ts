import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { absPath, applyWrites, gitRepoOf, loadWrites, MAX_PATHS, onHook, recordWrites, resourceFor } from "../../src/board/fileclaims.ts";

// Card agenttrail-file-claims: files each job wrote, keyed by repo + repo path (worktrees share the repo name).
function fakeRepos(base = tmpdir()) {
  const d = mkdtempSync(join(base, "fc-"));
  const main = join(d, "Github", "MyRepo"), wt = join(d, "Github", "MyRepo-wt-x");
  mkdirSync(join(main, ".git", "worktrees", "MyRepo-wt-x"), { recursive: true });
  mkdirSync(join(main, "src"), { recursive: true });
  mkdirSync(join(wt, "src", "deep"), { recursive: true });
  writeFileSync(join(wt, ".git"), `gitdir: ${join(main, ".git", "worktrees", "MyRepo-wt-x")}\n`);
  mkdirSync(join(d, "notes"), { recursive: true });
  return { d, main, wt };
}

test("a worktree path and the main checkout path of one file get the same resource", () => {
  const { d, main, wt } = fakeRepos();
  expect(gitRepoOf(join(wt, "src", "deep"))).toEqual({ root: wt, repo: "MyRepo" });
  expect(resourceFor(join(main, "src", "a.ts"), d)).toBe("file:myrepo:src/a.ts");
  expect(resourceFor(join(wt, "src", "deep", "a.ts"), d)).toBe("file:myrepo:src/deep/a.ts");
  expect(resourceFor(join(d, "notes", "n.md"), d)).toBe("file:home:notes/n.md");
  expect(resourceFor("/etc/hosts", "/nonexistent-home", () => null)).toBe("file:root:etc/hosts");
  // a worktree of a bare repo (<repo>.git/worktrees/<name>) gets the bare repo's name
  const bwt = join(d, "bare-wt");
  mkdirSync(join(d, "Bare.git", "worktrees", "bare-wt"), { recursive: true });
  mkdirSync(bwt);
  writeFileSync(join(bwt, ".git"), `gitdir: ${join(d, "Bare.git", "worktrees", "bare-wt")}\n`);
  expect(gitRepoOf(bwt)).toEqual({ root: bwt, repo: "Bare" });
  // "not a repo" is not cached: a folder git-inited later is seen at once
  expect(gitRepoOf(join(d, "notes"))?.root).not.toBe(join(d, "notes"));
  mkdirSync(join(d, "notes", ".git"));
  expect(gitRepoOf(join(d, "notes"))).toEqual({ root: join(d, "notes"), repo: "notes" });
});

test("absPath resolves relative and ~ paths and skips scratch and internal URLs", () => {
  expect(absPath("src/a.ts", "/srv/repo")).toBe("/srv/repo/src/a.ts");
  expect(absPath("../b.ts", "/srv/repo/src")).toBe("/srv/repo/b.ts");
  expect(absPath("~/x/y.md", undefined, "/home/u")).toBe("/home/u/x/y.md");
  expect(absPath("/abs/z.ts")).toBe("/abs/z.ts");
  expect(absPath("src/a.ts")).toBeNull(); // relative with no cwd: unknown base
  expect(absPath("local://notes.md", "/srv")).toBeNull();
  expect(absPath("/tmp/scratch.txt")).toBeNull();
  expect(absPath(join(tmpdir(), "t.txt"))).toBeNull();
});

test("applyWrites keeps every path cumulatively per card, newest MAX_PATHS", () => {
  const toRes = (p: string) => `file:r:${p}`;
  let w = applyWrites({ updated: 0, cards: {} }, "c", "wB:p1", ["a", "b"], 1, toRes);
  w = applyWrites(w, "c", undefined, ["a"], 5, toRes);
  expect(w.cards.c).toEqual({ pane: "wB:p1", ts: 5, files: { "file:r:a": { path: "a", first: 1, ts: 5, n: 2 }, "file:r:b": { path: "b", first: 1, ts: 1, n: 1 } } });
  for (let i = 0; i < MAX_PATHS + 5; i++) w = applyWrites(w, "c", undefined, [`f${i}`], 10 + i, toRes);
  expect(Object.keys(w.cards.c!.files).length).toBe(MAX_PATHS);
  expect(w.cards.c!.files["file:r:a"]).toBeUndefined(); // oldest dropped
  // a card idle for more than 14 days is dropped on the next write of any card
  w = applyWrites(w, "other", "", ["z"], 10 + 15 * 24 * 3600_000, toRes);
  expect(Object.keys(w.cards)).toEqual(["other"]);
});

test("recordWrites stores resolved paths in filewrites.json and survives a bad file", () => {
  // not under /tmp: scratch paths are skipped on purpose
  const { d, wt } = fakeRepos(import.meta.dir);
  try {
    const f = join(d, "filewrites.json");
    writeFileSync(f, "{not json");
    expect(loadWrites(f).cards).toEqual({});
    const r = recordWrites(f, "card-1", { pane: "wB:p9", cwd: wt, files_written: ["src/deep/a.ts", "local://x.md", "src/deep/a.ts"] }, 100);
    expect(r).toEqual(["file:myrepo:src/deep/a.ts"]);
    expect(recordWrites(f, "card-1", { files_written: ["rel-without-cwd.ts"] }, 101)).toEqual([]);
    const saved = JSON.parse(readFileSync(f, "utf8"));
    expect(saved.cards["card-1"]).toEqual({ pane: "wB:p9", ts: 100, files: { "file:myrepo:src/deep/a.ts": { path: join(wt, "src/deep/a.ts"), first: 100, ts: 100, n: 1 } } });
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

test("onHook: a pane event lands in runfeed.json and, on PostToolUse, in filewrites.json under the pane's card", () => {
  const { d, wt } = fakeRepos(import.meta.dir);
  try {
    const items = join(d, "items.json");
    writeFileSync(items, JSON.stringify({ items: [{ id: "live", job: "wB:p1", s: "running" }] }));
    expect(onHook(d, items, { event: "PostToolUse", pane: "wB:zz", files_written: ["/x/a.ts"] }, 1)).toBeNull();
    expect(onHook(d, items, { event: "PreToolUse", pane: "wB:p1", tool: "edit" }, 2)).toMatchObject({ tool: "edit" });
    expect(onHook(d, items, { event: "PostToolUse", pane: "wB:p1", cwd: wt, files_written: ["src/a.ts"] }, 3)).toMatchObject({ tool: null, files: ["src/a.ts"] });
    expect(Object.keys(loadWrites(join(d, "filewrites.json")).cards.live!.files)).toEqual(["file:myrepo:src/a.ts"]);
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

test("onHook: a card whose job is a tab label is found through the pane's job in running.json", () => {
  const { d, wt } = fakeRepos(import.meta.dir);
  try {
    const items = join(d, "items.json");
    writeFileSync(items, JSON.stringify({ items: [{ id: "old", s: "done" }, { id: "lbl", job: "🗂️ file claims", s: "running" }] }));
    writeFileSync(join(d, "running.json"), JSON.stringify({ generated: new Date().toISOString(), jobsOk: true, jobs: [{ id: "wB:p7", items: ["old", "lbl"] }] }));
    expect(onHook(d, items, { event: "PostToolUse", pane: "wB:p7", cwd: wt, files_written: ["src/b.ts"] }, 5)).toMatchObject({ files: ["src/b.ts"] });
    expect(Object.keys(loadWrites(join(d, "filewrites.json")).cards)).toEqual(["lbl"]);
    expect(onHook(d, items, { event: "Stop", pane: "wB:p8" }, 6)).toBeNull();
    // a running.json older than 10 min (Herdr scan stopped) maps no pane
    writeFileSync(join(d, "running.json"), JSON.stringify({ generated: new Date(Date.now() - 11 * 60_000).toISOString(), jobsOk: true, stale: 1, jobs: [{ id: "wB:p7", items: ["lbl"] }] }));
    expect(onHook(d, items, { event: "Stop", pane: "wB:p7" }, 7)).toBeNull();
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});
