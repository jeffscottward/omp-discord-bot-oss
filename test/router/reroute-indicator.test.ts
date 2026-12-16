import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FmCleaner, Ledger, reconcileStaleRouteNotes, staleRouteNotes, type ReconcileNoteMessage } from "../../src/channels/fmclean.ts";
import { routeNote, routerConfig } from "../../src/router/router.ts";
import { findRouteNote, messageLink, StackRouter, type NoteMessage } from "../../src/router/stackroute.ts";

const makeCleaner = (dir: string) => {
  const ledger = new Ledger(join(dir, "ledger.jsonl"));
  const cleaner = new FmCleaner({
    ledger,
    enabled: () => false,
    world: () => ({ voice: false, menuOpen: () => false, jobActive: () => false }),
    cardsLinking: () => [],
    setCard: async () => true,
    deleteMessage: async () => "ok",
    archive: async () => null,
    alert: () => {},
    log: () => {},
  });
  return { ledger, cleaner };
};

const makeHarness = () => {
  const dir = mkdtempSync(join(tmpdir(), "reroute-ind-"));
  const cfg = routerConfig(undefined);
  const stateFile = join(dir, "state.json");
  const statusFile = join(dir, "stacks.json");
  const itemsFile = join(dir, "items.json");
  const router = new StackRouter(cfg, { stateFile, statusFile, itemsFile, guildId: "G", log: () => {} });
  const { ledger, cleaner } = makeCleaner(dir);
  router.resolveDeleted = (id) => cleaner.resolve(id);

  let seq = 0;
  const threads = new Map<string, { id: string; archived: boolean; sent: string[]; send: (o: { content: string }) => Promise<{ id: string; content: string }>; setArchived: (v: boolean) => Promise<void> }>();
  const parent = {
    threads: {
      fetch: async (id: string) => threads.get(id) ?? null,
      create: async (_o: { name: string }) => {
        const t = {
          id: `T${++seq}`,
          archived: false,
          sent: [] as string[],
          send: async (m: { content: string }) => (t.sent.push(m.content), { id: `C${++seq}`, content: m.content }),
          setArchived: async (v: boolean) => void (t.archived = v),
        };
        threads.set(t.id, t);
        return t;
      },
    },
  };

  const fmMessages = new Map<string, { id: string; content: string; edits: string[]; edit: (o: { content: string }) => Promise<void> }>();
  const ownerMsg = (id: string) => ({
    id,
    url: messageLink("G", "FM", id),
    reply: async (o: { content: string }) => {
      const noteId = `N${id}`;
      const rec = {
        id: noteId,
        content: o.content,
        edits: [o.content],
        edit: async (e: { content: string }) => {
          rec.content = e.content;
          rec.edits.push(e.content);
        },
      };
      fmMessages.set(noteId, rec);
      return rec;
    },
  });

  return { dir, cfg, stateFile, statusFile, itemsFile, router, ledger, cleaner, parent, fmMessages, ownerMsg };
};

describe("routeNote moved formatting", () => {
  const cfg = routerConfig(undefined);
  const infra = cfg.stacks.find((s) => s.name === "infra")!;

  test("renders moved detail for rerouted forced decisions and keeps plain forced otherwise", () => {
    const movedFrom = routeNote(infra, { stack: "infra", by: "forced", confidence: 1, detail: "moved from trading" }, "queued", "https://discord.com/channels/G/T2/C9");
    expect(movedFrom).toBe(`🧭 → stack: ${infra.emoji} **infra** (moved from trading)\n⏳ queued\n[open the routed message](<https://discord.com/channels/G/T2/C9>)`);

    const movedPlain = routeNote(infra, { stack: "infra", by: "forced", confidence: 1, detail: "moved" }, "running", "https://discord.com/channels/G/T2/C9");
    expect(movedPlain).toContain(`🧭 → stack: ${infra.emoji} **infra** (moved)\n⚙️ running`);

    const prefixForced = routeNote(infra, { stack: "infra", by: "forced", confidence: 1, detail: "prefix infra" }, "queued", "https://discord.com/channels/G/T2/C9");
    expect(prefixForced).toContain(`🧭 → stack: ${infra.emoji} **infra** (forced)\n⏳ queued`);
  });
});

describe("stack reroute indicator & reply-inherit", () => {
  test("incident flow: stopped trading job moved to infra updates indicator, clears stopped, re-binds live updates, and fixes reply-inherit", async () => {
    const h = makeHarness();
    const trading = h.router.stack("trading")!;
    const infra = h.router.stack("infra")!;
    const initialDecision = { stack: "trading", by: "judge" as const, confidence: 0.6, detail: "judge" };

    // 1. Initial route to trading
    const copy1 = await h.router.forward(h.ownerMsg("o1") as never, h.parent as never, trading, initialDecision, "fix server nginx");
    const tTrading = h.router.tracker.threads.trading!;
    const oldCopyUrl = messageLink("G", tTrading, copy1.id);
    const noteId = h.router.routedFor(copy1.id)!.note!.id;

    h.cleaner.track({ id: "o1", kind: "owner-routed", channelId: "FM", stack: "trading", copyId: copy1.id, copyUrl: oldCopyUrl, copyOk: true, noteId });
    h.cleaner.track({ id: noteId, kind: "route-note", channelId: "FM", stack: "trading", copyId: copy1.id, copyUrl: oldCopyUrl });

    // 2. Trading job runs, then owner stops it (evicting StackRouter.routed entry)
    h.cleaner.setJob(copy1.id, 10);
    h.router.track(10, trading, "fix server nginx", oldCopyUrl, copy1.id, true);
    await Promise.resolve();
    h.router.ended(10, "stopped");
    h.cleaner.jobSettled(10, "stopped");
    await Promise.resolve();

    const noteRec = h.fmMessages.get(noteId)!;
    expect(noteRec.content).toContain("💹 **trading** (judge 60%)");
    expect(noteRec.content).toContain("🛑 stopped");
    expect(noteRec.content).toContain(oldCopyUrl);
    expect(h.router.routedFor(copy1.id)).toBeUndefined();

    // 3. Owner moves o1 from trading -> infra
    const tInfra = await h.router.thread(h.parent as never, infra);
    const copy2 = await tInfra.send({ content: "📨 **From FIRSTMATE** · ↩️ moved from trading\nfix server nginx" });
    const newCopyUrl = messageLink("G", tInfra.id, copy2.id);

    const routeNoteEntry = h.cleaner.routeNoteFor("o1", copy1.id);
    expect(routeNoteEntry?.id).toBe(noteId);

    const found = await findRouteNote({
      inMemory: h.router.routedFor(copy1.id)?.note,
      noteId: routeNoteEntry?.id,
      ownerId: "o1",
      fetchMessage: async (id) => h.fmMessages.get(id) ?? null,
    });
    expect(found.noteId).toBe(noteId);

    const edited = await h.router.reroute({
      ownerId: "o1",
      oldCopyId: copy1.id,
      newCopyId: copy2.id,
      target: infra,
      fromStack: "trading",
      sourceUrl: messageLink("G", "FM", "o1"),
      copyUrl: newCopyUrl,
      note: found.note,
      noteId: found.noteId,
    });
    expect(edited).toBe(true);

    h.cleaner.rerouteEntry("o1", {
      state: "tracked",
      stack: "infra",
      copyId: copy2.id,
      copyUrl: newCopyUrl,
      copyOk: true,
      noteId: found.noteId,
      oldCopyId: copy1.id,
    });

    // (a) Indicator updated to infra + new copy URL, (b) stale stopped is gone
    expect(noteRec.content).toContain(`${infra.emoji} **infra** (moved from trading)`);
    expect(noteRec.content).toContain("⏳ queued");
    expect(noteRec.content).not.toContain("🛑 stopped");
    expect(noteRec.content).not.toContain("trading**");
    expect(noteRec.content).toContain(`[open the routed message](<${newCopyUrl}>)`);
    expect(noteRec.content).not.toContain(oldCopyUrl);

    // (c) Replying to the indicator message (noteId before ownerId, matching routeFirstmate) inherits infra
    expect(h.router.inherited(["reply-1", noteId, noteId, "o1"])).toBe("infra");
    expect(h.router.inherited(["o1"])).toBe("infra");
    expect(h.router.inherited([copy1.id])).toBe("infra");
    expect(h.router.inherited([copy2.id])).toBe("infra");
    expect(h.cleaner.resolve(noteId)).toMatchObject({ stack: "infra", copyId: copy2.id, copyUrl: newCopyUrl });
    expect(h.cleaner.resolve("o1")).toMatchObject({ stack: "infra", copyId: copy2.id, copyUrl: newCopyUrl });

    // (d) New job in infra drives live updates on the same indicator message
    expect(h.router.routedFor(copy2.id)?.sourceUrl).toBe(messageLink("G", "FM", "o1"));
    h.cleaner.setJob(copy2.id, 20);
    h.router.track(20, infra, "fix server nginx", newCopyUrl, copy2.id, true);
    await Promise.resolve();
    expect(noteRec.content).toContain("⚙️ running");
    expect(noteRec.content).toContain(`[open the routed message](<${newCopyUrl}>)`);

    h.router.ended(20, "done");
    h.cleaner.jobSettled(20, "done");
    await Promise.resolve();
    expect(noteRec.content).toContain("✅ done");
    expect(noteRec.content).toContain(`${infra.emoji} **infra** (moved from trading)`);
    expect(h.ledger.get(noteId)?.jobId).toBe(20);
    expect(h.ledger.get(noteId)?.jobState).toBe("done");
    expect(h.ledger.get("o1")?.jobId).toBe(20);
    expect(h.ledger.get("o1")?.jobState).toBe("done");
  });

  test("queued job reroute suppresses cancel's stopped edit so no stale stopped ever flashes or overwrites", async () => {
    const h = makeHarness();
    const trading = h.router.stack("trading")!;
    const infra = h.router.stack("infra")!;
    const copy1 = await h.router.forward(
      h.ownerMsg("o2") as never,
      h.parent as never,
      trading,
      { stack: "trading", by: "judge", confidence: 0.65, detail: "judge" },
      "queued task",
    );
    const noteId = h.router.routedFor(copy1.id)!.note!.id;
    const noteRec = h.fmMessages.get(noteId)!;
    h.router.track(30, trading, "queued task", "u", copy1.id, false);

    // Simulate fmReroute cancelling queued job 30 under suppressNote
    const unsuppress = h.router.suppressNote(copy1.id);
    h.router.sync([], []); // triggers ended(30, "stopped") synchronously
    const tInfra = await h.router.thread(h.parent as never, infra);
    const copy2 = await tInfra.send({ content: "moved copy" });
    const newCopyUrl = messageLink("G", tInfra.id, copy2.id);

    try {
      await h.router.reroute({
        ownerId: "o2",
        oldCopyId: copy1.id,
        newCopyId: copy2.id,
        target: infra,
        fromStack: "trading",
        sourceUrl: messageLink("G", "FM", "o2"),
        copyUrl: newCopyUrl,
        note: h.router.routedFor(copy1.id)?.note,
        noteId,
      });
    } finally {
      unsuppress();
    }

    // No edit ever wrote "🛑 stopped"
    expect(noteRec.edits.some((t) => t.includes("🛑 stopped"))).toBe(false);
    expect(noteRec.content).toContain(`${infra.emoji} **infra** (moved from trading)`);
    expect(noteRec.content).toContain("⏳ queued");
    expect(noteRec.content).toContain(newCopyUrl);
    expect(h.router.inherited([noteId])).toBe("infra");
  });

  test("aborted reroute (job started running meanwhile) restores note edits for the original stack", async () => {
    const h = makeHarness();
    const trading = h.router.stack("trading")!;
    const copy1 = await h.router.forward(
      h.ownerMsg("o3") as never,
      h.parent as never,
      trading,
      { stack: "trading", by: "keyword", confidence: 0.9, detail: "keyword" },
      "trade check",
    );
    const noteId = h.router.routedFor(copy1.id)!.note!.id;
    const noteRec = h.fmMessages.get(noteId)!;
    h.router.track(40, trading, "trade check", "u", copy1.id, true);
    await Promise.resolve();

    const unsuppress = h.router.suppressNote(copy1.id);
    // Reroute aborts because job 40 is already running
    unsuppress();

    h.router.ended(40, "done");
    await Promise.resolve();
    expect(noteRec.content).toContain("✅ done");
    expect(noteRec.content).toContain("💹 **trading**");
    expect(h.router.inherited([noteId])).toBe("trading");
  });

  test("post-restart reroute with legacy ledger (no noteId on owner-routed) persists remapped reply-inherit across restarts", async () => {
    const h = makeHarness();
    const trading = h.router.stack("trading")!;
    const infra = h.router.stack("infra")!;
    const copy1 = await h.router.forward(
      h.ownerMsg("o4") as never,
      h.parent as never,
      trading,
      { stack: "trading", by: "judge", confidence: 0.6, detail: "judge" },
      "legacy item",
    );
    const tTrading = h.router.tracker.threads.trading!;
    const oldCopyUrl = messageLink("G", tTrading, copy1.id);
    const noteId = h.router.routedFor(copy1.id)!.note!.id;

    // Legacy ledger: owner-routed has NO noteId, only route-note shares copyId
    h.cleaner.track({ id: "o4", kind: "owner-routed", channelId: "FM", stack: "trading", copyId: copy1.id, copyUrl: oldCopyUrl, copyOk: true });
    h.cleaner.track({ id: noteId, kind: "route-note", channelId: "FM", stack: "trading", copyId: copy1.id, copyUrl: oldCopyUrl });

    // Simulate restart #1: brand-new StackRouter and FmCleaner loaded from disk
    const r2 = new StackRouter(h.cfg, { stateFile: h.stateFile, statusFile: h.statusFile, itemsFile: h.itemsFile, guildId: "G", log: () => {} });
    const { cleaner: c2 } = makeCleaner(h.dir);
    r2.resolveDeleted = (id) => c2.resolve(id);

    expect(r2.routedFor(copy1.id)).toBeUndefined();
    expect(r2.inherited([noteId])).toBe("trading");

    const noteEntry = c2.routeNoteFor("o4", copy1.id);
    expect(noteEntry?.id).toBe(noteId);

    const found = await findRouteNote({
      inMemory: r2.routedFor(copy1.id)?.note,
      noteId: noteEntry?.id,
      ownerId: "o4",
      fetchMessage: async (id) => h.fmMessages.get(id) ?? null,
    });
    const tInfra = await r2.thread(h.parent as never, infra);
    const copy2 = await tInfra.send({ content: "moved after restart" });
    const newCopyUrl = messageLink("G", tInfra.id, copy2.id);

    await r2.reroute({
      ownerId: "o4",
      oldCopyId: copy1.id,
      newCopyId: copy2.id,
      target: infra,
      fromStack: "trading",
      sourceUrl: messageLink("G", "FM", "o4"),
      copyUrl: newCopyUrl,
      note: found.note,
      noteId: found.noteId,
    });
    c2.rerouteEntry("o4", { state: "tracked", stack: "infra", copyId: copy2.id, copyUrl: newCopyUrl, copyOk: true, noteId: found.noteId, oldCopyId: copy1.id });

    expect(h.fmMessages.get(noteId)!.content).toContain(`${infra.emoji} **infra** (moved from trading)`);
    expect(h.fmMessages.get(noteId)!.content).toContain(newCopyUrl);

    // Simulate restart #2: reload from disk and verify reply-inherit persists
    const r3 = new StackRouter(h.cfg, { stateFile: h.stateFile, statusFile: h.statusFile, itemsFile: h.itemsFile, guildId: "G", log: () => {} });
    const { cleaner: c3 } = makeCleaner(h.dir);
    r3.resolveDeleted = (id) => c3.resolve(id);

    expect(r3.inherited(["reply-after-restart", noteId, "o4"])).toBe("infra");
    expect(r3.inherited(["o4"])).toBe("infra");
    expect(c3.resolve(noteId)?.stack).toBe("infra");
    expect(c3.resolve("o4")?.stack).toBe("infra");
  });

  test("double reroute (trading -> infra -> meta-dev) keeps indicator and reply-inherit synced across both moves", async () => {
    const h = makeHarness();
    const trading = h.router.stack("trading")!;
    const infra = h.router.stack("infra")!;
    const meta = h.router.stack("meta-dev")!;

    const copy1 = await h.router.forward(
      h.ownerMsg("o5") as never,
      h.parent as never,
      trading,
      { stack: "trading", by: "judge", confidence: 0.6, detail: "judge" },
      "double move",
    );
    const noteId = h.router.routedFor(copy1.id)!.note!.id;
    const oldUrl1 = messageLink("G", h.router.tracker.threads.trading!, copy1.id);
    h.cleaner.track({ id: "o5", kind: "owner-routed", channelId: "FM", stack: "trading", copyId: copy1.id, copyUrl: oldUrl1, copyOk: true, noteId });
    h.cleaner.track({ id: noteId, kind: "route-note", channelId: "FM", stack: "trading", copyId: copy1.id, copyUrl: oldUrl1 });

    // Move 1: trading -> infra
    const tInfra = await h.router.thread(h.parent as never, infra);
    const copy2 = await tInfra.send({ content: "move 1" });
    const url2 = messageLink("G", tInfra.id, copy2.id);
    await h.router.reroute({ ownerId: "o5", oldCopyId: copy1.id, newCopyId: copy2.id, target: infra, fromStack: "trading", sourceUrl: messageLink("G", "FM", "o5"), copyUrl: url2, note: h.fmMessages.get(noteId), noteId });
    h.cleaner.rerouteEntry("o5", { state: "tracked", stack: "infra", copyId: copy2.id, copyUrl: url2, copyOk: true, noteId, oldCopyId: copy1.id });
    expect(h.fmMessages.get(noteId)!.content).toContain(`${infra.emoji} **infra** (moved from trading)`);
    expect(h.router.inherited([noteId])).toBe("infra");

    // Move 2: infra -> meta-dev
    const tMeta = await h.router.thread(h.parent as never, meta);
    const copy3 = await tMeta.send({ content: "move 2" });
    const url3 = messageLink("G", tMeta.id, copy3.id);
    const entry2 = h.cleaner.routeNoteFor("o5", copy2.id);
    expect(entry2?.id).toBe(noteId);
    await h.router.reroute({ ownerId: "o5", oldCopyId: copy2.id, newCopyId: copy3.id, target: meta, fromStack: "infra", sourceUrl: messageLink("G", "FM", "o5"), copyUrl: url3, note: h.fmMessages.get(noteId), noteId });
    h.cleaner.rerouteEntry("o5", { state: "tracked", stack: "meta-dev", copyId: copy3.id, copyUrl: url3, copyOk: true, noteId, oldCopyId: copy2.id });

    expect(h.fmMessages.get(noteId)!.content).toContain(`${meta.emoji} **meta-dev** (moved from infra)`);
    expect(h.fmMessages.get(noteId)!.content).toContain(`[open the routed message](<${url3}>)`);
    expect(h.router.inherited([noteId])).toBe("meta-dev");
    expect(h.router.inherited(["o5"])).toBe("meta-dev");
    expect(h.cleaner.resolve(noteId)?.copyUrl).toBe(url3);
  });

  test("findRouteNote fallback scans FIRSTMATE messages when ledger lacks route-note and enforces botUserId strictly", async () => {
    const edits: string[] = [];
    const makeCand = (id: string, content: string, authorId: string | undefined, replyTo?: string) => ({
      id,
      content,
      authorId,
      replyTo,
      edit: async (o: { content: string }) => void edits.push(`${id}:${o.content}`),
    });

    const foundRoute = await findRouteNote({
      ownerId: "o9",
      botUserId: "BOT",
      fetchMessage: async () => null,
      fetchAfter: async () => [
        makeCand("m0", "🧭 → stack: 💹 **trading** (judge 60%)", undefined, "o9"),
        makeCand("m1", "🧭 → stack: 💹 **trading** (judge 60%)", "OTHER_USER", "o9"),
        makeCand("m2", "🧭 → stack: 💹 **trading** (judge 60%)", "BOT", "other-owner"),
        makeCand("m3", "Just a normal reply", "BOT", "o9"),
        makeCand("m4", "🧭 → stack: 💹 **trading** (judge 60%)\n🛑 stopped", "BOT", "o9"),
      ],
    });
    expect(foundRoute.noteId).toBe("m4");

    const missingAuthorOnly = await findRouteNote({
      ownerId: "o9b",
      botUserId: "BOT",
      fetchMessage: async () => null,
      fetchAfter: async () => [
        makeCand("m0b", "🧭 → stack: 💹 **trading** (judge 60%)", undefined, "o9b"),
      ],
    });
    expect(missingAuthorOnly).toEqual({});

    const foundJobPick = await findRouteNote({
      ownerId: "o10",
      botUserId: "BOT",
      fetchMessage: async () => null,
      fetchAfter: async () => [
        makeCand("m5", "→ 💹 trading · existing job `card-1` (card id): <#123>", "BOT", "o10"),
      ],
    });
    expect(foundJobPick.noteId).toBe("m5");
  });

  test("FmCleaner.rerouteEntry handles deleted notes, system-note promotion, ownerId guard, and fresh fallback tracking", () => {
    const dir = mkdtempSync(join(tmpdir(), "reroute-ledger-"));
    const { ledger, cleaner } = makeCleaner(dir);

    // 1. Deleted route-note is never resurrected
    cleaner.track({ id: "o-del", kind: "owner-routed", channelId: "FM", stack: "trading", copyId: "c1", copyUrl: "https://discord.com/channels/G/T1/c1", copyOk: true, noteId: "n-del" });
    cleaner.track({ id: "n-del", kind: "route-note", channelId: "FM", stack: "trading", copyId: "c1", copyUrl: "https://discord.com/channels/G/T1/c1" });
    cleaner.update("n-del", { state: "deleted", deletedAt: Date.now() });
    cleaner.rerouteEntry("o-del", { state: "tracked", stack: "infra", copyId: "c2", copyUrl: "https://discord.com/channels/G/T2/c2", copyOk: true, noteId: "n-del", oldCopyId: "c1" });
    expect(ledger.get("n-del")?.state).toBe("deleted");
    expect(ledger.get("n-del")?.stack).toBe("trading");

    // 2. Existing system-note (e.g. job-pick) is promoted to route-note and cleared of system-note dueAt/pairId
    cleaner.track({ id: "o-sys", kind: "owner-routed", channelId: "FM", stack: "trading", copyId: "c3", copyUrl: "https://discord.com/channels/G/T1/c3", copyOk: true });
    cleaner.track({ id: "n-sys", kind: "system-note", channelId: "FM", pairId: "n-sys", dueAt: 12345 });
    cleaner.rerouteEntry("o-sys", { state: "tracked", stack: "infra", copyId: "c4", copyUrl: "https://discord.com/channels/G/T2/c4", copyOk: true, noteId: "n-sys", oldCopyId: "c3" });
    expect(ledger.get("n-sys")).toMatchObject({ kind: "route-note", stack: "infra", copyId: "c4", copyUrl: "https://discord.com/channels/G/T2/c4" });
    expect(ledger.get("n-sys")?.dueAt).toBeUndefined();
    expect(ledger.get("n-sys")?.pairId).toBeUndefined();
    expect(cleaner.routeNoteFor("o-sys", "c4")?.id).toBe("n-sys");

    // 3. noteId === ownerId is ignored (never overwrites owner-routed kind)
    cleaner.track({ id: "o-self", kind: "owner-routed", channelId: "FM", stack: "trading", copyId: "c5", copyUrl: "https://discord.com/channels/G/T1/c5", copyOk: true });
    const selfRes = cleaner.rerouteEntry("o-self", { state: "tracked", stack: "infra", copyId: "c6", copyUrl: "https://discord.com/channels/G/T2/c6", copyOk: true, noteId: "o-self", oldCopyId: "c5" });
    expect(selfRes.noteId).toBeUndefined();
    expect(ledger.get("o-self")?.kind).toBe("owner-routed");

    // 4. Absent route-note found via fallback is freshly tracked and bound by setJob / jobSettled
    cleaner.track({ id: "o-fb", kind: "owner-routed", channelId: "FM", stack: "trading", copyId: "c7", copyUrl: "https://discord.com/channels/G/T1/c7", copyOk: true });
    cleaner.rerouteEntry("o-fb", { state: "tracked", stack: "infra", copyId: "c8", copyUrl: "https://discord.com/channels/G/T2/c8", copyOk: true, noteId: "n-fb", oldCopyId: "c7", copyPartIds: ["c8", "c8b"] });
    expect(ledger.get("n-fb")).toMatchObject({ kind: "route-note", stack: "infra", copyId: "c8" });
    expect(ledger.get("o-fb")?.copyPartIds).toEqual(["c8", "c8b"]);
    cleaner.setJob("c8", 99);
    expect(ledger.get("n-fb")).toMatchObject({ jobId: 99, jobState: "queued" });
    cleaner.jobSettled(99, "done");
    expect(ledger.get("n-fb")?.jobState).toBe("done");
  });

  test("forwardToJob reroute rewrites job-pick indicator, clears received jobStates, and remaps old multi-part copies", async () => {
    const h = makeHarness();
    const infra = h.router.stack("infra")!;
    const oldCopyUrl = messageLink("G", "T-trade", "c-canon");
    const jobPickNote = {
      id: "Njob",
      content: "→ 💹 trading · existing job `card-1` (card id): <#999>",
      edits: ["→ 💹 trading · existing job `card-1` (card id): <#999>"],
      edit: async (o: { content: string }) => {
        jobPickNote.content = o.content;
        jobPickNote.edits.push(o.content);
      },
    };
    h.fmMessages.set("Njob", jobPickNote);
    h.router.remember(["o-job", "Njob", "c-canon", "c-part2"], "trading");
    h.cleaner.track({ id: "o-job", kind: "owner-routed", channelId: "FM", stack: "trading", copyId: "c-canon", copyUrl: oldCopyUrl, copyOk: true, noteId: "Njob", copyPartIds: ["c-canon", "c-part2"], jobState: "running" });
    h.cleaner.track({ id: "Njob", kind: "route-note", channelId: "FM", stack: "trading", copyId: "c-canon", copyUrl: oldCopyUrl, jobState: "done" });

    const newCopyUrl = messageLink("G", "T-infra", "c-new");
    const edited = await h.router.reroute({
      ownerId: "o-job",
      oldCopyId: "c-canon",
      newCopyId: "c-new",
      target: infra,
      fromStack: "trading",
      sourceUrl: messageLink("G", "FM", "o-job"),
      copyUrl: newCopyUrl,
      note: jobPickNote,
      noteId: "Njob",
      extraIds: ["c-new", "c-canon", "c-part2"],
    });
    h.cleaner.rerouteEntry("o-job", { state: "tracked", stack: "infra", copyId: "c-new", copyUrl: newCopyUrl, copyOk: true, noteId: "Njob", oldCopyId: "c-canon", copyPartIds: ["c-new"] });

    expect(edited).toBe(true);
    expect(jobPickNote.content).toContain(`🧭 → stack: ${infra.emoji} **infra** (moved from trading)`);
    expect(jobPickNote.content).toContain("⏳ queued");
    expect(jobPickNote.content).toContain(`[open the routed message](<${newCopyUrl}>)`);
    expect(h.router.inherited(["Njob"])).toBe("infra");
    expect(h.router.inherited(["c-part2"])).toBe("infra");
    expect(h.ledger.get("o-job")?.jobState).toBeUndefined();
    expect(h.ledger.get("Njob")?.jobState).toBeUndefined();
  });

  test("reroute with missing/deleted Discord indicator still updates reply-inherit and routed state safely", async () => {
    const h = makeHarness();
    const infra = h.router.stack("infra")!;
    h.router.remember(["o-miss", "Nmiss", "c-old"], "trading");
    const newCopyUrl = messageLink("G", "T-infra", "c-new");

    const edited = await h.router.reroute({
      ownerId: "o-miss",
      oldCopyId: "c-old",
      newCopyId: "c-new",
      target: infra,
      fromStack: "trading",
      sourceUrl: messageLink("G", "FM", "o-miss"),
      copyUrl: newCopyUrl,
      note: undefined,
      noteId: "Nmiss",
    });

    expect(edited).toBe(false);
    expect(h.router.inherited(["Nmiss"])).toBe("infra");
    expect(h.router.inherited(["o-miss"])).toBe("infra");
    expect(h.router.routedFor("c-new")?.copyUrl).toBe(newCopyUrl);
    // Subsequent noteState without a live note is a safe no-op
    await expect(h.router.noteState("c-new", "running")).resolves.toBeUndefined();
    await expect(h.router.noteState("c-new", "done")).resolves.toBeUndefined();
  });

  test("editNote cleans up and recovers after rejected or synchronously throwing note.edit", async () => {
    const h = makeHarness();
    const infra = h.router.stack("infra")!;
    let mode: "sync-throw" | "reject" | "ok" = "sync-throw";
    const delivered: string[] = [];
    const flakyNote: NoteMessage = {
      id: "Nflaky",
      edit: ({ content }) => {
        if (mode === "sync-throw") throw new Error("sync boom");
        if (mode === "reject") return Promise.reject(new Error("async boom"));
        delivered.push(content);
        return Promise.resolve();
      },
    };

    const r1 = await h.router.reroute({
      ownerId: "o-flaky",
      oldCopyId: "c0",
      newCopyId: "c1",
      target: infra,
      fromStack: "trading",
      sourceUrl: messageLink("G", "FM", "o-flaky"),
      copyUrl: messageLink("G", "T2", "c1"),
      note: flakyNote,
    });
    expect(r1).toBe(false);

    mode = "reject";
    await h.router.noteState("c1", "running");
    expect(delivered).toEqual([]);

    mode = "ok";
    await h.router.noteState("c1", "done");
    expect(delivered.length).toBe(1);
    expect(delivered[0]).toContain("✅ done");
  });

  test("serialized latest-wins note edits prevent a slow earlier edit from overwriting a newer state", async () => {
    const h = makeHarness();
    const infra = h.router.stack("infra")!;
    const { promise: firstGate, resolve: releaseFirst } = Promise.withResolvers<void>();
    const delivered: string[] = [];
    const slowNote: NoteMessage = {
      id: "Nslow",
      edit: async ({ content }) => {
        if (delivered.length === 0) await firstGate;
        delivered.push(content);
      },
    };

    const pQueued = h.router.reroute({
      ownerId: "o6",
      oldCopyId: "c-old",
      newCopyId: "c-new",
      target: infra,
      fromStack: "trading",
      sourceUrl: messageLink("G", "FM", "o6"),
      copyUrl: messageLink("G", "T2", "c-new"),
      note: slowNote,
    });
    // While queued edit is still awaiting Discord, job runs and finishes quickly
    const pRunning = h.router.noteState("c-new", "running");
    const pDone = h.router.noteState("c-new", "done");

    releaseFirst();
    await Promise.all([pQueued, pRunning, pDone]);

    // Queued landed first, intermediate running was superseded, final done landed last
    expect(delivered.length).toBe(2);
    expect(delivered[0]).toContain("⏳ queued");
    expect(delivered[1]).toContain("✅ done");
  });
});

describe("reconcileStaleRouteNotes startup reconciliation", () => {
  test("repairs historical rerouted indicator, remaps reply-inherit, updates ledger, and is idempotent", async () => {
    const h = makeHarness();
    const trading = h.router.stack("trading")!;
    const infra = h.router.stack("infra")!;
    const oldCopyUrl = messageLink("G", "T1", "copy-old");
    const newCopyUrl = messageLink("G", "T2", "copy-new");

    // Pre-fix historical state: owner-routed was updated to infra/copy-new/done, route-note stayed on trading/copy-old/stopped.
    h.cleaner.track({
      id: "note-1",
      kind: "route-note",
      channelId: "FM",
      stack: trading.name,
      copyId: "copy-old",
      copyUrl: oldCopyUrl,
      jobId: 101,
      jobState: "stopped",
      at: 1000,
    });
    h.cleaner.track({
      id: "owner-1",
      kind: "owner-routed",
      channelId: "FM",
      stack: infra.name,
      copyId: "copy-new",
      copyUrl: newCopyUrl,
      copyOk: true,
      copyPartIds: ["copy-new", "copy-new-p2"],
      jobId: 102,
      jobState: "done",
      at: 1001,
    });

    expect(staleRouteNotes(h.cleaner.d.ledger.all()).map((e) => e.id)).toEqual(["note-1"]);

    const edits: string[] = [];
    const msg: ReconcileNoteMessage = {
      id: "note-1",
      authorId: "BOT",
      replyTo: "owner-1",
      edit: async ({ content }) => {
        edits.push(content);
      },
    };

    const res1 = await reconcileStaleRouteNotes({
      cleaner: h.cleaner,
      stackRouter: h.router,
      botUserId: "BOT",
      fetchMessage: async (ch, id) => (ch === "FM" && id === "note-1" ? msg : null),
    });

    expect(res1).toEqual({ checked: 1, repaired: 1, skipped: 0, failed: 0 });
    expect(edits).toEqual([
      `🧭 → stack: ${infra.emoji} **infra** (moved from trading)\n✅ done\n[open the routed message](<${newCopyUrl}>)`,
    ]);

    // Reply-inherit remapped to infra across owner, note, old copy, new copy, and copy parts
    for (const id of ["owner-1", "note-1", "copy-old", "copy-new", "copy-new-p2"]) {
      expect(h.router.inherited([id])).toBe("infra");
    }
    const reloadedRouter = new StackRouter(h.cfg, { stateFile: h.stateFile, statusFile: h.statusFile, itemsFile: h.itemsFile, guildId: "G", log: () => {} });
    expect(reloadedRouter.inherited(["note-1"])).toBe("infra");
    expect(reloadedRouter.inherited(["owner-1"])).toBe("infra");

    // Ledger updated cleanly
    const ownerEntry = h.cleaner.d.ledger.get("owner-1")!;
    const noteEntry = h.cleaner.d.ledger.get("note-1")!;
    expect(ownerEntry.noteId).toBe("note-1");
    expect(noteEntry.stack).toBe("infra");
    expect(noteEntry.copyId).toBe("copy-new");
    expect(noteEntry.copyUrl).toBe(newCopyUrl);
    expect(noteEntry.jobId).toBe(102);
    expect(noteEntry.jobState).toBe("done");

    // Second startup sees zero stale notes and performs zero edits
    const res2 = await reconcileStaleRouteNotes({
      cleaner: h.cleaner,
      stackRouter: h.router,
      botUserId: "BOT",
      fetchMessage: async () => {
        throw new Error("should not fetch when no stale notes remain");
      },
    });
    expect(res2).toEqual({ checked: 0, repaired: 0, skipped: 0, failed: 0 });
    expect(edits.length).toBe(1);
  });

  test("skips deleted owner, missing Discord message, non-bot message, unknown stack, and reroute-pending", async () => {
    const h = makeHarness();
    const trading = h.router.stack("trading")!;

    // 1. Deleted owner (like historical 1450000001019215872)
    h.cleaner.track({ id: "note-del", kind: "route-note", channelId: "FM", stack: trading.name, copyId: "c-del", copyUrl: messageLink("G", "T1", "c-del"), at: 100 });
    h.cleaner.track({ id: "owner-del", kind: "owner-routed", channelId: "FM", stack: "infra", copyId: "c-del-2", copyUrl: messageLink("G", "T2", "c-del-2"), state: "deleted", at: 101 });

    // 2. Missing Discord message
    h.cleaner.track({ id: "note-missing", kind: "route-note", channelId: "FM", stack: trading.name, copyId: "c-miss", copyUrl: messageLink("G", "T1", "c-miss"), at: 200 });

    // 3. Non-bot message & missing authorId when botUserId is set
    h.cleaner.track({ id: "note-nonbot", kind: "route-note", channelId: "FM", stack: trading.name, copyId: "c-nb", copyUrl: messageLink("G", "T1", "c-nb"), at: 300 });
    h.cleaner.track({ id: "owner-nb", kind: "owner-routed", channelId: "FM", stack: "infra", copyId: "c-nb-2", copyUrl: messageLink("G", "T2", "c-nb-2"), at: 301 });
    h.cleaner.track({ id: "note-noauth", kind: "route-note", channelId: "FM", stack: trading.name, copyId: "c-na", copyUrl: messageLink("G", "T1", "c-na"), at: 305 });
    h.cleaner.track({ id: "owner-na", kind: "owner-routed", channelId: "FM", stack: "infra", copyId: "c-na-2", copyUrl: messageLink("G", "T2", "c-na-2"), at: 306 });

    // 4. Unknown target stack
    h.cleaner.track({ id: "note-unk", kind: "route-note", channelId: "FM", stack: trading.name, copyId: "c-unk", copyUrl: messageLink("G", "T1", "c-unk"), at: 400 });
    h.cleaner.track({ id: "owner-unk", kind: "owner-routed", channelId: "FM", stack: "does-not-exist", copyId: "c-unk-2", copyUrl: messageLink("G", "T2", "c-unk-2"), at: 401 });

    // 5. reroute-pending owner
    h.cleaner.track({ id: "note-pend", kind: "route-note", channelId: "FM", stack: trading.name, copyId: "c-p1", copyUrl: messageLink("G", "T1", "c-p1"), at: 500 });
    h.cleaner.track({ id: "owner-pend", kind: "owner-routed", channelId: "FM", stack: "infra", copyId: "c-p2", copyUrl: messageLink("G", "T2", "c-p2"), state: "reroute-pending", at: 501 });

    // 6. Owner already has a valid synced noteId pointing elsewhere
    h.cleaner.track({ id: "note-orphan", kind: "route-note", channelId: "FM", stack: trading.name, copyId: "c-orph", copyUrl: messageLink("G", "T1", "c-orph"), at: 600 });
    h.cleaner.track({ id: "note-current", kind: "route-note", channelId: "FM", stack: "infra", copyId: "c-cur", copyUrl: messageLink("G", "T2", "c-cur"), at: 601 });
    h.cleaner.track({ id: "owner-cur", kind: "owner-routed", channelId: "FM", stack: "infra", copyId: "c-cur", copyUrl: messageLink("G", "T2", "c-cur"), noteId: "note-current", at: 602 });

    let editCalls = 0;
    const msgs: Record<string, ReconcileNoteMessage> = {
      "note-del": { id: "note-del", authorId: "BOT", replyTo: "owner-del", edit: async () => void editCalls++ },
      "note-nonbot": { id: "note-nonbot", authorId: "HUMAN", replyTo: "owner-nb", edit: async () => void editCalls++ },
      "note-noauth": { id: "note-noauth", replyTo: "owner-na", edit: async () => void editCalls++ },
      "note-unk": { id: "note-unk", authorId: "BOT", replyTo: "owner-unk", edit: async () => void editCalls++ },
      "note-pend": { id: "note-pend", authorId: "BOT", replyTo: "owner-pend", edit: async () => void editCalls++ },
      "note-orphan": { id: "note-orphan", authorId: "BOT", replyTo: "owner-cur", edit: async () => void editCalls++ },
    };

    const res = await reconcileStaleRouteNotes({
      cleaner: h.cleaner,
      stackRouter: h.router,
      botUserId: "BOT",
      fetchMessage: async (_ch, id) => {
        if (id === "note-missing") throw new Error("10008 Unknown Message");
        return msgs[id] ?? null;
      },
    });

    expect(res).toEqual({ checked: 7, repaired: 0, skipped: 7, failed: 0 });
    expect(editCalls).toBe(0);
    expect(h.cleaner.d.ledger.get("owner-cur")?.noteId).toBe("note-current");
  });

  test("preserves ledger on edit failure so next startup retries, defaults missing jobState to done, and handles same-stack move", async () => {
    const h = makeHarness();
    const infra = h.router.stack("infra")!;
    const newCopyUrl = messageLink("G", "T2", "copy-v2");

    h.cleaner.track({ id: "note-r", kind: "route-note", channelId: "FM", stack: infra.name, copyId: "copy-v1", copyUrl: messageLink("G", "T2", "copy-v1"), jobState: "stopped", at: 100 });
    h.cleaner.track({ id: "owner-r", kind: "owner-routed", channelId: "FM", stack: infra.name, copyId: "copy-v2", copyUrl: newCopyUrl, copyOk: true, at: 101 });

    let shouldFail = true;
    const edits: string[] = [];
    const msg: ReconcileNoteMessage = {
      id: "note-r",
      authorId: "BOT",
      replyTo: "owner-r",
      edit: async ({ content }) => {
        if (shouldFail) throw new Error("503 Discord unavailable");
        edits.push(content);
      },
    };

    const failRes = await reconcileStaleRouteNotes({
      cleaner: h.cleaner,
      stackRouter: h.router,
      botUserId: "BOT",
      fetchMessage: async () => msg,
    });
    expect(failRes).toEqual({ checked: 1, repaired: 0, skipped: 0, failed: 1 });
    expect(h.cleaner.d.ledger.get("note-r")?.copyId).toBe("copy-v1");
    expect(h.cleaner.d.ledger.get("owner-r")?.noteId).toBeUndefined();

    // Retry on next startup succeeds
    shouldFail = false;
    const okRes = await reconcileStaleRouteNotes({
      cleaner: h.cleaner,
      stackRouter: h.router,
      botUserId: "BOT",
      fetchMessage: async () => msg,
    });
    expect(okRes).toEqual({ checked: 1, repaired: 1, skipped: 0, failed: 0 });
    expect(edits).toEqual([
      `🧭 → stack: ${infra.emoji} **infra** (moved)\n✅ done\n[open the routed message](<${newCopyUrl}>)`,
    ]);
    expect(h.cleaner.d.ledger.get("note-r")?.copyId).toBe("copy-v2");
    expect(h.cleaner.d.ledger.get("owner-r")?.noteId).toBe("note-r");
  });

  test("respects newest-first limit and does not clobber a concurrent live reroute", async () => {
    const h = makeHarness();
    const infra = h.router.stack("infra")!;
    const trading = h.router.stack("trading")!;
    const fun = h.router.stack("fun")!;

    // Older stale note
    h.cleaner.track({ id: "note-old", kind: "route-note", channelId: "FM", stack: trading.name, copyId: "c-old-1", copyUrl: messageLink("G", "T1", "c-old-1"), at: 100 });
    h.cleaner.track({ id: "owner-old", kind: "owner-routed", channelId: "FM", stack: infra.name, copyId: "c-old-2", copyUrl: messageLink("G", "T2", "c-old-2"), jobState: "done", at: 101 });

    // Newer stale note whose owner is concurrently rerouted to fun while editNote is in flight
    h.cleaner.track({ id: "note-new", kind: "route-note", channelId: "FM", stack: trading.name, copyId: "c-new-1", copyUrl: messageLink("G", "T1", "c-new-1"), at: 200 });
    h.cleaner.track({ id: "owner-new", kind: "owner-routed", channelId: "FM", stack: infra.name, copyId: "c-new-2", copyUrl: messageLink("G", "T2", "c-new-2"), jobState: "failed", at: 201 });

    const fetched: string[] = [];
    const res = await reconcileStaleRouteNotes({
      cleaner: h.cleaner,
      stackRouter: h.router,
      limit: 1,
      fetchMessage: async (_ch, id) => {
        fetched.push(id);
        return {
          id,
          replyTo: "owner-new",
          edit: async () => {
            // Simulate a concurrent live reroute moving owner-new from infra -> fun while Discord edit is in flight
            h.cleaner.update("owner-new", { stack: fun.name, copyId: "c-new-3", copyUrl: messageLink("G", "T3", "c-new-3") });
          },
        };
      },
    });

    expect(fetched).toEqual(["note-new"]);
    expect(res).toEqual({ checked: 1, repaired: 0, skipped: 1, failed: 0 });
    // Note ledger was NOT overwritten with stale infra/c-new-2
    expect(h.cleaner.d.ledger.get("note-new")?.copyId).toBe("c-new-1");
    expect(h.cleaner.d.ledger.get("owner-new")?.copyId).toBe("c-new-3");
  });

  test("preserves concurrent setJob/jobSettled updates during editNote and refreshes Discord content", async () => {
    const h = makeHarness();
    const infra = h.router.stack("infra")!;
    const trading = h.router.stack("trading")!;
    const newCopyUrl = messageLink("G", "T2", "c-restore-2");

    h.cleaner.track({ id: "note-res", kind: "route-note", channelId: "FM", stack: trading.name, copyId: "c-restore-1", copyUrl: messageLink("G", "T1", "c-restore-1"), jobId: 50, jobState: "stopped", at: 100 });
    h.cleaner.track({ id: "owner-res", kind: "owner-routed", channelId: "FM", stack: infra.name, copyId: "c-restore-2", copyUrl: newCopyUrl, copyOk: true, jobId: 51, jobState: "done", at: 101 });

    const edits: string[] = [];
    let firstEdit = true;
    const res = await reconcileStaleRouteNotes({
      cleaner: h.cleaner,
      stackRouter: h.router,
      botUserId: "BOT",
      fetchMessage: async () => ({
        id: "note-res",
        authorId: "BOT",
        replyTo: "owner-res",
        edit: async ({ content }) => {
          edits.push(content);
          if (firstEdit) {
            firstEdit = false;
            // Simulate restoreQueue calling setJob on owner-res while editNote is awaiting Discord
            h.cleaner.setJob("c-restore-2", 99);
          }
        },
      }),
    });

    expect(res).toEqual({ checked: 1, repaired: 1, skipped: 0, failed: 0 });
    expect(edits.length).toBe(2);
    expect(edits[0]).toContain("✅ done");
    expect(edits[1]).toContain("⏳ queued");
    const noteEntry = h.cleaner.d.ledger.get("note-res")!;
    expect(noteEntry.jobId).toBe(99);
    expect(noteEntry.jobState).toBe("queued");
    expect(noteEntry.copyId).toBe("c-restore-2");
  });

  test("excludes non-rerouted route-notes whose copyId matches a deleted owner-routed entry", async () => {
    const h = makeHarness();
    const trading = h.router.stack("trading")!;
    const copyUrl = messageLink("G", "T1", "c-same");

    h.cleaner.track({ id: "note-same", kind: "route-note", channelId: "FM", stack: trading.name, copyId: "c-same", copyUrl, jobState: "done", at: 100 });
    h.cleaner.track({ id: "owner-same", kind: "owner-routed", channelId: "FM", stack: trading.name, copyId: "c-same", copyUrl, state: "deleted", at: 101 });

    expect(staleRouteNotes(h.cleaner.d.ledger.all())).toEqual([]);

    let fetches = 0;
    const res = await reconcileStaleRouteNotes({
      cleaner: h.cleaner,
      stackRouter: h.router,
      fetchMessage: async () => {
        fetches++;
        return null;
      },
    });
    expect(res).toEqual({ checked: 0, repaired: 0, skipped: 0, failed: 0 });
    expect(fetches).toBe(0);
  });
});
