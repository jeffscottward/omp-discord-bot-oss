import { describe, expect, test } from "bun:test";
import {
  boatWorkerPidForPane,
  cardIdFromLedger,
  parsePaneStopId,
  paneStopId,
  sandboxIdFromLedger,
  stopPane,
  type BoatStopper,
} from "../../src/mirror/panestop.ts";

describe("panestop Boat vs rig parity", () => {
  test("parsePaneStopId accepts rig, mac, optional #cardId disambiguator, and explicit boat targets", () => {
    expect(parsePaneStopId(paneStopId({ machine: "rig", paneId: "wB:p3QH" }))).toEqual({ machine: "rig", paneId: "wB:p3QH" });
    expect(parsePaneStopId(paneStopId({ machine: "rig", paneId: "wB:p3QH", cardId: "my-card" }))).toEqual({
      machine: "rig",
      paneId: "wB:p3QH",
      cardId: "my-card",
    });
    expect(parsePaneStopId(paneStopId({ machine: "mac", paneId: "w1:pA" }))).toEqual({ machine: "mac", paneId: "w1:pA" });
    expect(parsePaneStopId("ps:boat:job-live-status")).toEqual({ machine: "boat", paneId: "job-live-status" });
    expect(parsePaneStopId("ps:boat:wB:p3QH")).toEqual({ machine: "boat", paneId: "wB:p3QH" });
    expect(parsePaneStopId("ps:boat:../bad")).toBeNull();
    expect(parsePaneStopId("ps:rig:wB:p1#../bad")).toBeNull();
    expect(parsePaneStopId("other:rig:wB:p1")).toBeNull();
  });

  test("boatWorkerPidForPane extracts exact worker PID from ps output without pgrep -f", () => {
    const ps = [
      " 1234 python3 /home/user/scripts/fm-boat-worker --env base --pane wB:p3QH --card my-card",
      " 5678 bash -lc echo fm-boat-worker --pane wB:pOTHER",
      " 6789 grep fm-boat-worker --pane wB:pGREP",
      " 7890 python3 -c print('fm-boat-worker --pane wB:pPYC')",
      " 8901 ssh rig fm-boat-worker --pane wB:pSSH",
      " 9012 /usr/bin/env python3 /home/user/scripts/fm-boat-worker --env base --pane=wB:p99 --card other",
      " 9123 /usr/bin/python3 /home/user/scripts/fm-mac-worker --host omarchy-mac --pane wB:p48W --card mac-card",
    ].join("\n");
    expect(boatWorkerPidForPane(ps, "wB:p3QH")).toBe(1234);
    expect(boatWorkerPidForPane(ps, "wB:p99")).toBe(9012);
    expect(boatWorkerPidForPane(ps, "wB:p48W")).toBe(9123);
    expect(boatWorkerPidForPane(ps, "mac-card")).toBe(9123);
    expect(boatWorkerPidForPane(ps, "wB:pOTHER")).toBeNull();
    expect(boatWorkerPidForPane(ps, "wB:pGREP")).toBeNull();
    expect(boatWorkerPidForPane(ps, "wB:pPYC")).toBeNull();
    expect(boatWorkerPidForPane(ps, "wB:pSSH")).toBeNull();
    expect(boatWorkerPidForPane(ps, "wB:pMISSING")).toBeNull();
  });

  test("sandboxIdFromLedger and cardIdFromLedger resolve unstopped sandbox by card or pane", () => {
    const ledger = [
      JSON.stringify({ event: "started", sandbox: "bx_old", card: "card-a", pane: "wB:pOLD" }),
      JSON.stringify({ event: "stopped", sandbox: "bx_old" }),
      JSON.stringify({ event: "started", sandbox: "bx_live", card: "card-a", pane: "wB:pLIVE" }),
      JSON.stringify({ event: "started", sandbox: "bx_other", card: "card-b", pane: "wB:pB" }),
    ].join("\n");
    expect(sandboxIdFromLedger(ledger, "card-a")).toBe("bx_live");
    expect(sandboxIdFromLedger(ledger, "wB:pLIVE")).toBe("bx_live");
    expect(sandboxIdFromLedger(ledger, "card-b")).toBe("bx_other");
    expect(sandboxIdFromLedger(ledger, "card-none")).toBeNull();
    expect(cardIdFromLedger(ledger, "bx_live")).toBe("card-a");
    expect(cardIdFromLedger(ledger, "wB:pB")).toBe("card-b");
  });

  test("stopPane signals worker PID FIRST then stops Boat sandbox cleanly when rig pane wraps a Boat job", async () => {
    const events: string[] = [];
    const herdr = async () => ({ code: 0, out: JSON.stringify({ result: { panes: [{ pane_id: "wB:p3QH", agent: null }] } }) });
    const boat: BoatStopper = {
      resolve: () => ({ isBoat: true, sandboxId: "bx_abc123", workerPid: 4242, cardId: "card-1" }),
      stopSandbox: async (id) => {
        events.push(`boat-stop:${id}`);
        return { ok: true, out: "stopped" };
      },
      signalWorker: (pid) => {
        events.push(`sigterm:${pid}`);
        return true;
      },
    };
    const r = await stopPane({ machine: "rig", paneId: "wB:p3QH" }, herdr, () => {}, boat);
    expect(r.ok).toBe(true);
    expect(r.isBoat).toBe(true);
    expect(r.cardId).toBe("card-1");
    expect(r.text).toContain("bx_abc123");
    // Finding #4: SIGTERM worker first so _on_signal exits cleanly without spurious failed receipt / auto-boat-off.
    expect(events).toEqual(["sigterm:4242", "boat-stop:bx_abc123"]);
  });

  test("stopPane handles already-stopped or missing Boat sandbox cleanly without error crash", async () => {
    const herdr = async () => ({ code: 0, out: JSON.stringify({ result: { panes: [] } }) });
    const boat: BoatStopper = {
      resolve: () => ({ isBoat: true, sandboxId: "bx_gone", workerPid: null, cardId: "card-1" }),
      stopSandbox: async () => ({ ok: false, notFound: true, out: "sandbox not found" }),
      signalWorker: () => false,
    };
    const r = await stopPane({ machine: "rig", paneId: "wB:p3QH" }, herdr, () => {}, boat);
    expect(r.ok).toBe(false);
    expect(r.alreadyStopped).toBe(true);
    expect(r.isBoat).toBe(true);
    expect(r.cardId).toBe("card-1");
    expect(r.text).toMatch(/already stopped|not running/i);
  });

  test("P1 review guard: stopPane does NOT return alreadyStopped when stopSandbox fails with notFound=false", async () => {
    const herdr = async () => ({ code: 0, out: JSON.stringify({ result: { panes: [] } }) });
    const boat: BoatStopper = {
      resolve: () => ({ isBoat: true, sandboxId: "bx_alive", workerPid: null, cardId: "card-alive" }),
      stopSandbox: async () => ({ ok: false, notFound: false, out: "request timed out" }),
      signalWorker: () => false,
    };
    const r = await stopPane({ machine: "boat", paneId: "card-alive" }, herdr, () => {}, boat);
    expect(r.ok).toBe(false);
    expect(r.isBoat).toBe(true);
    expect(r.alreadyStopped).toBe(false);
    expect(r.cardId).toBe("card-alive");
    expect(r.text).toContain("failed");
    expect(r.text).toContain("Card left running");
  });

  test("stopPane on rig Herdr OMP pane keeps sending Esc and never touches Boat stopper", async () => {
    const sent: string[][] = [];
    const herdr = async (_t: unknown, args: string[]) => {
      sent.push(args);
      if (args[0] === "pane") return { code: 0, out: JSON.stringify({ result: { panes: [{ pane_id: "wB:pRIG", agent: "omp" }] } }) };
      return { code: 0, out: "" };
    };
    const boat: BoatStopper = {
      resolve: () => null,
      stopSandbox: async () => {
        throw new Error("should not call Boat stop for rig pane");
      },
      signalWorker: () => {
        throw new Error("should not signal Boat worker for rig pane");
      },
    };
    const r = await stopPane({ machine: "rig", paneId: "wB:pRIG" }, herdr, () => {}, boat);
    expect(r.ok).toBe(true);
    expect(r.isBoat).toBeFalsy();
    expect(sent).toEqual([["pane", "list"], ["agent", "send-keys", "wB:pRIG", "esc"]]);
  });
});
