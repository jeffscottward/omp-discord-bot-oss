import { describe, expect, test } from "bun:test";
import { createRequire } from "node:module";

interface ZoomState {
  tx: number;
  ty: number;
  scale: number;
}

interface FakeTarget {
  closest: (sel: string) => object | null;
}

interface FakeEvent {
  defaultPrevented: boolean;
  propagationStopped: boolean;
  preventDefault(): void;
  stopPropagation(): void;
  target: FakeTarget;
  [k: string]: unknown;
}

interface PinchZoomModule {
  clampScale(scale: number, minScale: number, maxScale: number): number;
  zoomAtPoint(state: ZoomState, nextScale: number, px: number, py: number, minScale: number, maxScale: number): ZoomState;
  pinchStep(
    startState: ZoomState,
    p1Start: { x: number; y: number },
    p2Start: { x: number; y: number },
    p1Now: { x: number; y: number },
    p2Now: { x: number; y: number },
    minScale: number,
    maxScale: number,
  ): ZoomState;
  fitBounds(
    cw: number,
    ch: number,
    gw: number,
    gh: number,
    opts?: { pad?: number; minScale?: number; maxFitScale?: number; minMargin?: number },
  ): ZoomState;
  wheelFactor(deltaY: number, ctrlKey: boolean): number;
  formatPercent(scale: number): string;
  attach(
    container: FakeElement,
    opts: {
      minScale?: number;
      maxScale?: number;
      getState?: () => ZoomState;
      setState?: (s: ZoomState) => void;
      apply?: (s: ZoomState) => void;
      onFit?: () => void;
    },
  ): {
    zoomIn(): ZoomState;
    zoomOut(): ZoomState;
    setActualSize(): ZoomState;
    reset(): ZoomState;
    destroy(): void;
  };
  enhanceArchify(
    container: FakeElement,
    archifyView: {
      state(): { scale: number; x: number; y: number; mode: string };
      zoomIn(): void;
      zoomOut(): void;
      reset(): void;
    },
  ): { destroy(): void };
}

const require = createRequire(import.meta.url);
const pz = require("../../kit/dashboard/web/pinchzoom.js") as PinchZoomModule;

class FakeClassList {
  set = new Set<string>();
  add(...names: string[]) { for (const n of names) this.set.add(n); }
  remove(...names: string[]) { for (const n of names) this.set.delete(n); }
  contains(name: string) { return this.set.has(name); }
}

class FakeElement {
  style: Record<string, string> = {};
  attrs = new Map<string, string>();
  classList = new FakeClassList();
  listeners = new Map<string, Array<{ fn: (e: FakeEvent) => void; capture: boolean }>>();
  clientWidth = 400;
  clientHeight = 300;
  rect = { left: 20, top: 40, width: 400, height: 300 };
  captured: number[] = [];

  setAttribute(k: string, v: string) { this.attrs.set(k, String(v)); }
  getAttribute(k: string) { return this.attrs.get(k) ?? null; }
  removeAttribute(k: string) { this.attrs.delete(k); }
  getBoundingClientRect() { return this.rect; }
  setPointerCapture(id: number) { this.captured.push(id); }

  addEventListener(type: string, fn: (e: FakeEvent) => void, opts?: boolean | { capture?: boolean; passive?: boolean }) {
    const capture = typeof opts === "boolean" ? opts : !!opts?.capture;
    const list = this.listeners.get(type) ?? [];
    list.push({ fn, capture });
    this.listeners.set(type, list);
  }
  removeEventListener(type: string, fn: (e: FakeEvent) => void, opts?: boolean | { capture?: boolean }) {
    const capture = typeof opts === "boolean" ? opts : !!opts?.capture;
    const list = this.listeners.get(type) ?? [];
    this.listeners.set(type, list.filter((x) => !(x.fn === fn && x.capture === capture)));
  }
  dispatch(type: string, ev: Record<string, unknown> = {}): FakeEvent {
    const event: FakeEvent = {
      defaultPrevented: false,
      propagationStopped: false,
      preventDefault() { this.defaultPrevented = true; },
      stopPropagation() { this.propagationStopped = true; },
      target: { closest: () => null },
      ...ev,
    };
    for (const item of [...(this.listeners.get(type) ?? [])]) {
      item.fn(event);
    }
    return event;
  }
}

describe("FMPinchZoom pure math", () => {
  test("clampScale enforces bounds and handles invalid input", () => {
    expect(pz.clampScale(0.05, 0.25, 4)).toBe(0.25);
    expect(pz.clampScale(9, 0.25, 4)).toBe(4);
    expect(pz.clampScale(1.5, 0.25, 4)).toBe(1.5);
    expect(pz.clampScale(Number.NaN, 0.25, 4)).toBe(0.25);
    expect(pz.clampScale(-2, 0.25, 4)).toBe(0.25);
  });

  test("zoomAtPoint keeps the world point under cursor invariant", () => {
    const start: ZoomState = { tx: 40, ty: -20, scale: 1.2 };
    const px = 200;
    const py = 150;
    const worldX = (px - start.tx) / start.scale;
    const worldY = (py - start.ty) / start.scale;

    const zoomed = pz.zoomAtPoint(start, 2.4, px, py, 0.25, 4);
    expect(zoomed.scale).toBeCloseTo(2.4, 5);
    expect((px - zoomed.tx) / zoomed.scale).toBeCloseTo(worldX, 5);
    expect((py - zoomed.ty) / zoomed.scale).toBeCloseTo(worldY, 5);
  });

  test("pinchStep scales around pinch midpoint and tracks two-finger pan", () => {
    const start: ZoomState = { tx: 10, ty: 20, scale: 1.0 };
    const p1Start = { x: 100, y: 100 };
    const p2Start = { x: 200, y: 100 };
    const p1Now = { x: 80, y: 115 };
    const p2Now = { x: 280, y: 115 };

    const next = pz.pinchStep(start, p1Start, p2Start, p1Now, p2Now, 0.25, 4);
    expect(next.scale).toBeCloseTo(2.0, 5);
    expect(next.tx + 140 * next.scale).toBeCloseTo(180, 5);
    expect(next.ty + 80 * next.scale).toBeCloseTo(115, 5);
  });

  test("fitBounds centers small content and fits large content cleanly", () => {
    const fitted = pz.fitBounds(400, 300, 800, 400, { pad: 20, minScale: 0.2, maxFitScale: 1.0, minMargin: 10 });
    expect(fitted.scale).toBeCloseTo(380 / 800, 5);
    expect(fitted.tx).toBeGreaterThanOrEqual(10);
    expect(fitted.ty).toBeGreaterThanOrEqual(10);
  });

  test("wheelFactor distinguishes normal wheel from ctrlKey trackpad pinch", () => {
    expect(pz.wheelFactor(-100, false)).toBeGreaterThan(1);
    expect(pz.wheelFactor(100, false)).toBeLessThan(1);
    expect(pz.wheelFactor(-20, true)).toBeGreaterThan(1);
    expect(pz.wheelFactor(20, true)).toBeLessThan(1);
    expect(pz.wheelFactor(0, false)).toBe(1);
  });

  test("formatPercent rounds cleanly", () => {
    expect(pz.formatPercent(1)).toBe("100%");
    expect(pz.formatPercent(0.625)).toBe("63%");
    expect(pz.formatPercent(2.5)).toBe("250%");
  });
});

describe("FMPinchZoom DOM controller", () => {
  test("two-finger pointer pinch zooms, pans smoothly, and suppresses stray click", () => {
    const el = new FakeElement();
    let state: ZoomState = { tx: 0, ty: 0, scale: 1 };
    let fitCalls = 0;
    const ctrl = pz.attach(el, {
      minScale: 0.25,
      maxScale: 4,
      getState: () => state,
      setState: (s) => { state = { ...s }; },
      apply: () => {},
      onFit: () => { fitCalls++; state = { tx: 10, ty: 10, scale: 0.8 }; },
    });

    expect(el.style.touchAction).toBe("none");
    expect(el.getAttribute("data-pz-bound")).toBe("1");

    el.dispatch("pointerdown", { pointerId: 1, pointerType: "touch", button: 0, clientX: 120, clientY: 140 });
    el.dispatch("pointerdown", { pointerId: 2, pointerType: "touch", button: 0, clientX: 220, clientY: 140 });
    expect(el.classList.contains("pz-pinch")).toBe(true);

    el.dispatch("pointermove", { pointerId: 1, pointerType: "touch", clientX: 70, clientY: 140 });
    el.dispatch("pointermove", { pointerId: 2, pointerType: "touch", clientX: 270, clientY: 140 });
    expect(state.scale).toBeCloseTo(2.0, 4);

    const txBeforeLift = state.tx;
    el.dispatch("pointerup", { pointerId: 2, pointerType: "touch", clientX: 270, clientY: 140 });
    expect(state.scale).toBeCloseTo(2.0, 4);
    expect(state.tx).toBeCloseTo(txBeforeLift, 4);

    el.dispatch("pointermove", { pointerId: 1, pointerType: "touch", clientX: 95, clientY: 140 });
    expect(state.tx).toBeCloseTo(txBeforeLift + 25, 4);

    el.dispatch("pointerup", { pointerId: 1, pointerType: "touch", clientX: 95, clientY: 140 });

    const clickEv = el.dispatch("click");
    expect(clickEv.defaultPrevented).toBe(true);
    expect(clickEv.propagationStopped).toBe(true);

    ctrl.zoomIn();
    expect(state.scale).toBeCloseTo(2.5, 4);
    ctrl.zoomOut();
    expect(state.scale).toBeCloseTo(2.0, 4);
    ctrl.setActualSize();
    expect(state.scale).toBeCloseTo(1.0, 4);
    ctrl.reset();
    expect(fitCalls).toBe(1);
    expect(state.scale).toBeCloseTo(0.8, 4);

    ctrl.destroy();
    expect(el.getAttribute("data-pz-bound")).toBeNull();
  });

  test("single-pointer drag ignores tiny jitter and pans past threshold", () => {
    const el = new FakeElement();
    let state: ZoomState = { tx: 10, ty: 20, scale: 1 };
    const ctrl = pz.attach(el, {
      getState: () => state,
      setState: (s) => { state = { ...s }; },
    });

    el.dispatch("pointerdown", { pointerId: 1, pointerType: "mouse", button: 0, clientX: 100, clientY: 100 });
    el.dispatch("pointermove", { pointerId: 1, pointerType: "mouse", clientX: 102, clientY: 101 });
    expect(state.tx).toBe(10);
    el.dispatch("pointermove", { pointerId: 1, pointerType: "mouse", clientX: 140, clientY: 130 });
    expect(state.tx).toBe(50);
    expect(state.ty).toBe(50);
    expect(el.classList.contains("drag")).toBe(true);
    el.dispatch("pointerup", { pointerId: 1, pointerType: "mouse", clientX: 140, clientY: 130 });
    expect(el.classList.contains("drag")).toBe(false);

    ctrl.destroy();
  });

  test("touchstart/touchmove fallback and Safari gesture events preventDefault and zoom", () => {
    const el = new FakeElement();
    let state: ZoomState = { tx: 0, ty: 0, scale: 1 };
    const ctrl = pz.attach(el, {
      getState: () => state,
      setState: (s) => { state = { ...s }; },
    });

    const ts = el.dispatch("touchstart", { touches: [{ clientX: 100, clientY: 100 }, { clientX: 200, clientY: 100 }] });
    expect(ts.defaultPrevented).toBe(true);
    const tm = el.dispatch("touchmove", { touches: [{ clientX: 50, clientY: 100 }, { clientX: 250, clientY: 100 }] });
    expect(tm.defaultPrevented).toBe(true);
    expect(state.scale).toBeCloseTo(2.0, 4);
    el.dispatch("touchend", { touches: [] });

    const gs = el.dispatch("gesturestart", { clientX: 150, clientY: 150, scale: 1 });
    expect(gs.defaultPrevented).toBe(true);
    const gc = el.dispatch("gesturechange", { clientX: 150, clientY: 150, scale: 0.5 });
    expect(gc.defaultPrevented).toBe(true);
    expect(state.scale).toBeCloseTo(1.0, 4);
    el.dispatch("gestureend");

    ctrl.destroy();
  });

  test("wheel, dblclick, and keyboard shortcuts update zoom and reset cleanly", () => {
    const el = new FakeElement();
    let state: ZoomState = { tx: 0, ty: 0, scale: 1 };
    let fitCount = 0;
    const ctrl = pz.attach(el, {
      getState: () => state,
      setState: (s) => { state = { ...s }; },
      onFit: () => { fitCount++; state = { tx: 0, ty: 0, scale: 0.75 }; },
    });

    const w = el.dispatch("wheel", { deltaY: -120, ctrlKey: false, clientX: 220, clientY: 190 });
    expect(w.defaultPrevented).toBe(true);
    expect(state.scale).toBeGreaterThan(1);

    el.dispatch("keydown", { key: "+" });
    const afterPlus = state.scale;
    expect(afterPlus).toBeGreaterThan(1.2);

    el.dispatch("keydown", { key: "-" });
    expect(state.scale).toBeLessThan(afterPlus);

    el.dispatch("dblclick", { target: { closest: () => null } });
    expect(fitCount).toBe(1);
    expect(state.scale).toBe(0.75);

    el.dispatch("dblclick", { target: { closest: (sel: string) => (sel.includes("button") ? {} : null) } });
    expect(fitCount).toBe(1);

    el.dispatch("keydown", { key: "0" });
    expect(fitCount).toBe(2);

    ctrl.destroy();
  });

  test("enhanceArchify bridges two-finger pinch and ctrl+wheel to Archify.view", () => {
    const el = new FakeElement();
    let scale = 1;
    let resets = 0;
    const mockArchifyView = {
      state: () => ({ scale, x: 0, y: 0, mode: "overview" }),
      zoomIn: () => { scale = Math.min(3, scale + 0.25); },
      zoomOut: () => { scale = Math.max(0.25, scale - 0.25); },
      reset: () => { scale = 1; resets++; },
    };

    const bridge = pz.enhanceArchify(el, mockArchifyView);
    expect(el.getAttribute("data-pz-archify")).toBe("1");

    el.dispatch("pointerdown", { pointerId: 1, pointerType: "touch", clientX: 100, clientY: 100 });
    el.dispatch("pointerdown", { pointerId: 2, pointerType: "touch", clientX: 200, clientY: 100 });
    el.dispatch("pointermove", { pointerId: 1, pointerType: "touch", clientX: 50, clientY: 100 });
    el.dispatch("pointermove", { pointerId: 2, pointerType: "touch", clientX: 250, clientY: 100 });
    expect(scale).toBeCloseTo(2.0, 4);
    el.dispatch("pointerup", { pointerId: 2, pointerType: "touch", clientX: 250, clientY: 100 });
    el.dispatch("pointerup", { pointerId: 1, pointerType: "touch", clientX: 50, clientY: 100 });

    const w = el.dispatch("wheel", { deltaY: 100, ctrlKey: true });
    expect(w.defaultPrevented).toBe(true);
    expect(scale).toBeCloseTo(1.75, 4);

    el.dispatch("pointerdown", { pointerId: 3, pointerType: "touch", clientX: 120, clientY: 120 });
    el.dispatch("pointerup", { pointerId: 3, pointerType: "touch", clientX: 120, clientY: 120 });
    el.dispatch("pointerdown", { pointerId: 4, pointerType: "touch", clientX: 122, clientY: 122 });
    el.dispatch("pointerup", { pointerId: 4, pointerType: "touch", clientX: 122, clientY: 122 });
    expect(resets).toBe(1);
    expect(scale).toBe(1);

    bridge.destroy();
    expect(el.getAttribute("data-pz-archify")).toBeNull();
  });

  test("stale pointer recovery via lostpointercapture, mouse buttons===0, and double-tap reset", () => {
    const el = new FakeElement();
    let state: ZoomState = { tx: 0, ty: 0, scale: 1 };
    let fits = 0;
    const ctrl = pz.attach(el, {
      getState: () => state,
      setState: (s) => { state = { ...s }; },
      onFit: () => { fits++; state = { tx: 5, ty: 5, scale: 0.9 }; },
    });

    // Mouse down -> move with buttons===0 (released outside) recovers cleanly
    el.dispatch("pointerdown", { pointerId: 10, pointerType: "mouse", button: 0, buttons: 1, clientX: 100, clientY: 100 });
    el.dispatch("pointermove", { pointerId: 10, pointerType: "mouse", buttons: 0, clientX: 180, clientY: 180 });
    expect(state.tx).toBe(0);
    expect(el.classList.contains("drag")).toBe(false);

    // lostpointercapture clears active pinch without leaving stuck class
    el.dispatch("pointerdown", { pointerId: 11, pointerType: "touch", clientX: 100, clientY: 100 });
    el.dispatch("pointerdown", { pointerId: 12, pointerType: "touch", clientX: 200, clientY: 100 });
    expect(el.classList.contains("pz-pinch")).toBe(true);
    el.dispatch("lostpointercapture", { pointerId: 11, pointerType: "touch" });
    el.dispatch("lostpointercapture", { pointerId: 12, pointerType: "touch" });
    expect(el.classList.contains("pz-pinch")).toBe(false);
    expect(el.classList.contains("drag")).toBe(false);

    // Touch double-tap on background triggers onFit
    el.dispatch("pointerdown", { pointerId: 21, pointerType: "touch", clientX: 150, clientY: 150 });
    el.dispatch("pointerup", { pointerId: 21, pointerType: "touch", clientX: 150, clientY: 150 });
    el.dispatch("pointerdown", { pointerId: 22, pointerType: "touch", clientX: 152, clientY: 152 });
    el.dispatch("pointerup", { pointerId: 22, pointerType: "touch", clientX: 152, clientY: 152 });
    expect(fits).toBe(1);

    // Touch double-tap on interactive link does not trigger onFit
    const linkTarget = { closest: (sel: string) => (sel.includes("a") ? {} : null) };
    el.dispatch("pointerdown", { pointerId: 23, pointerType: "touch", clientX: 150, clientY: 150, target: linkTarget });
    el.dispatch("pointerup", { pointerId: 23, pointerType: "touch", clientX: 150, clientY: 150, target: linkTarget });
    el.dispatch("pointerdown", { pointerId: 24, pointerType: "touch", clientX: 151, clientY: 151, target: linkTarget });
    el.dispatch("pointerup", { pointerId: 24, pointerType: "touch", clientX: 151, clientY: 151, target: linkTarget });
    expect(fits).toBe(1);

    ctrl.destroy();
  });

  test("enhanceArchify sets/restores touchAction and ignores Safari gesturechange during active pointer pinch", () => {
    const el = new FakeElement();
    el.style.touchAction = "pan-y";
    let scale = 1;
    const mockView = {
      state: () => ({ scale, x: 0, y: 0, mode: "overview" }),
      zoomIn: () => { scale = Math.min(3, scale + 0.25); },
      zoomOut: () => { scale = Math.max(0.25, scale - 0.25); },
      reset: () => { scale = 1; },
    };

    const bridge = pz.enhanceArchify(el, mockView);
    expect(el.style.touchAction).toBe("none");

    // Start 2-finger pointer pinch at scale 1.0 -> spread to 1.5
    el.dispatch("pointerdown", { pointerId: 1, pointerType: "touch", clientX: 100, clientY: 100 });
    el.dispatch("pointerdown", { pointerId: 2, pointerType: "touch", clientX: 200, clientY: 100 });
    el.dispatch("pointermove", { pointerId: 2, pointerType: "touch", clientX: 250, clientY: 100 });
    expect(scale).toBeCloseTo(1.5, 4);

    // Concurrent Safari gesturestart/gesturechange must NOT double-scale while pointers.size >= 2
    const gs = el.dispatch("gesturestart", { scale: 1 });
    const gc = el.dispatch("gesturechange", { scale: 2.0 });
    expect(gs.defaultPrevented).toBe(true);
    expect(gc.defaultPrevented).toBe(true);
    expect(scale).toBeCloseTo(1.5, 4);

    el.dispatch("pointerup", { pointerId: 2, pointerType: "touch" });
    el.dispatch("pointerup", { pointerId: 1, pointerType: "touch" });
    bridge.destroy();
    expect(el.style.touchAction).toBe("pan-y");
  });
});
