// Shared pinch-and-zoom + pan controller for FIRSTMATE dashboard flowcharts, maps, statecharts, and report diagrams.
// UMD: exports window.FMPinchZoom in browsers and module.exports in Node/Bun tests.
(function (root, factory) {
  const api = factory();
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  if (root) root.FMPinchZoom = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const DEFAULT_MIN_SCALE = 0.25;
  const DEFAULT_MAX_SCALE = 4.0;
  const DRAG_THRESHOLD_PX = 5;
  const DOUBLE_TAP_MS = 320;
  const DOUBLE_TAP_DIST_PX = 28;

  function clampScale(scale, minScale, maxScale) {
    const lo = Number.isFinite(minScale) && minScale > 0 ? minScale : DEFAULT_MIN_SCALE;
    const hi = Number.isFinite(maxScale) && maxScale >= lo ? maxScale : DEFAULT_MAX_SCALE;
    if (!Number.isFinite(scale) || scale <= 0) return lo;
    return Math.max(lo, Math.min(hi, scale));
  }

  function zoomAtPoint(state, nextScale, px, py, minScale, maxScale) {
    const curScale = Number.isFinite(state.scale) && state.scale > 0 ? state.scale : 1;
    const tx = Number.isFinite(state.tx) ? state.tx : 0;
    const ty = Number.isFinite(state.ty) ? state.ty : 0;
    const ns = clampScale(nextScale, minScale, maxScale);
    const ratio = ns / curScale;
    const ax = Number.isFinite(px) ? px : 0;
    const ay = Number.isFinite(py) ? py : 0;
    return {
      tx: ax - (ax - tx) * ratio,
      ty: ay - (ay - ty) * ratio,
      scale: ns,
    };
  }

  function pinchStep(startState, p1Start, p2Start, p1Now, p2Now, minScale, maxScale) {
    const d0 = Math.max(1, Math.hypot(p2Start.x - p1Start.x, p2Start.y - p1Start.y));
    const d1 = Math.max(1, Math.hypot(p2Now.x - p1Now.x, p2Now.y - p1Now.y));
    const m0x = (p1Start.x + p2Start.x) / 2;
    const m0y = (p1Start.y + p2Start.y) / 2;
    const m1x = (p1Now.x + p2Now.x) / 2;
    const m1y = (p1Now.y + p2Now.y) / 2;
    const curScale = Number.isFinite(startState.scale) && startState.scale > 0 ? startState.scale : 1;
    const ns = clampScale(curScale * (d1 / d0), minScale, maxScale);
    const ratio = ns / curScale;
    return {
      tx: m1x - (m0x - startState.tx) * ratio,
      ty: m1y - (m0y - startState.ty) * ratio,
      scale: ns,
    };
  }

  function fitBounds(containerW, containerH, contentW, contentH, opts) {
    const o = opts || {};
    const cw = Math.max(1, Number(containerW) || 640);
    const ch = Math.max(1, Number(containerH) || 380);
    const gw = Math.max(1, Number(contentW) || 640);
    const gh = Math.max(1, Number(contentH) || 340);
    const pad = Number.isFinite(o.pad) ? o.pad : 24;
    const minScale = Number.isFinite(o.minScale) ? o.minScale : DEFAULT_MIN_SCALE;
    const maxFitScale = Number.isFinite(o.maxFitScale) ? o.maxFitScale : 1.1;
    const minMargin = Number.isFinite(o.minMargin) ? o.minMargin : 10;
    const rawScale = Math.min((cw - pad) / gw, (ch - pad) / gh);
    const scale = clampScale(rawScale, minScale, maxFitScale);
    const tx = Math.max(minMargin, (cw - gw * scale) / 2);
    const ty = Math.max(minMargin, (ch - gh * scale) / 2);
    return { tx, ty, scale };
  }

  function formatPercent(scale) {
    const s = Number.isFinite(scale) && scale > 0 ? scale : 1;
    return Math.round(s * 100) + "%";
  }

  function wheelFactor(deltaY, ctrlKey) {
    if (!Number.isFinite(deltaY) || deltaY === 0) return 1;
    if (ctrlKey) {
      return Math.max(0.7, Math.min(1.4, Math.exp(-deltaY * 0.01)));
    }
    return deltaY < 0 ? 1.12 : 1 / 1.12;
  }

  function defaultIsInteractive(target) {
    if (!target || typeof target.closest !== "function") return false;
    return !!target.closest("button, a, input, select, textarea, [data-pz-ignore]");
  }

  function attach(container, opts) {
    if (!container) return null;
    const o = opts || {};
    const minScale = Number.isFinite(o.minScale) ? o.minScale : DEFAULT_MIN_SCALE;
    const maxScale = Number.isFinite(o.maxScale) ? o.maxScale : DEFAULT_MAX_SCALE;
    const wheelZoom = o.wheelZoom !== false;
    const isInteractive = typeof o.isInteractive === "function" ? o.isInteractive : defaultIsInteractive;
    const internal = { tx: 0, ty: 0, scale: 1 };

    const readState = () => {
      const s = typeof o.getState === "function" ? o.getState() : internal;
      return {
        tx: Number.isFinite(s.tx) ? s.tx : 0,
        ty: Number.isFinite(s.ty) ? s.ty : 0,
        scale: Number.isFinite(s.scale) && s.scale > 0 ? s.scale : 1,
      };
    };

    const writeState = (next) => {
      const clamped = {
        tx: Number.isFinite(next.tx) ? next.tx : 0,
        ty: Number.isFinite(next.ty) ? next.ty : 0,
        scale: clampScale(next.scale, minScale, maxScale),
      };
      if (typeof o.setState === "function") o.setState(clamped);
      else {
        internal.tx = clamped.tx;
        internal.ty = clamped.ty;
        internal.scale = clamped.scale;
      }
      if (typeof o.apply === "function") o.apply(clamped);
      return clamped;
    };

    const getLocal = (clientX, clientY) => {
      const r = container.getBoundingClientRect();
      return { x: clientX - r.left, y: clientY - r.top, rect: r };
    };

    const prevTouchAction = container.style.touchAction;
    container.style.touchAction = "none";
    container.setAttribute("data-pz-bound", "1");
    const win = container.ownerDocument && container.ownerDocument.defaultView;

    const pointers = new Map();
    let drag = null;
    let pinchStart = null;
    let touchPinch = null;
    let gestureStart = null;
    let suppressClickUntil = 0;
    let lastTap = null;

    const startPointerPinch = () => {
      const entries = Array.from(pointers.entries());
      if (entries.length < 2) return;
      const [id1, c1] = entries[0];
      const [id2, c2] = entries[1];
      const p1 = getLocal(c1.x, c1.y);
      const p2 = getLocal(c2.x, c2.y);
      pinchStart = {
        state: readState(),
        ids: [id1, id2],
        p1: { x: p1.x, y: p1.y },
        p2: { x: p2.x, y: p2.y },
      };
      drag = null;
      lastTap = null;
      container.classList.remove("drag");
      container.classList.add("pz-pinch");
      try { container.setPointerCapture(id1); } catch (_) {}
      try { container.setPointerCapture(id2); } catch (_) {}
    };

    const onPointerDown = (e) => {
      if (e.target && typeof e.target.closest === "function" && e.target.closest("[data-pz-ignore]")) return;
      if (e.pointerType === "mouse" && e.button !== 0) return;
      pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

      if (pointers.size === 1) {
        const s = readState();
        drag = {
          id: e.pointerId,
          x: e.clientX,
          y: e.clientY,
          tx: s.tx,
          ty: s.ty,
          moved: false,
        };
      } else if (pointers.size === 2) {
        touchPinch = null;
        startPointerPinch();
      }
    };

    const onPointerMove = (e) => {
      if (!pointers.has(e.pointerId)) return;
      if (e.pointerType === "mouse" && e.buttons === 0) {
        onPointerEnd(e);
        return;
      }
      pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

      if (pinchStart && pointers.size >= 2) {
        const c1 = pointers.get(pinchStart.ids[0]);
        const c2 = pointers.get(pinchStart.ids[1]);
        if (!c1 || !c2) {
          startPointerPinch();
          return;
        }
        const p1Now = getLocal(c1.x, c1.y);
        const p2Now = getLocal(c2.x, c2.y);
        const next = pinchStep(pinchStart.state, pinchStart.p1, pinchStart.p2, p1Now, p2Now, minScale, maxScale);
        writeState(next);
        return;
      }

      if (drag && e.pointerId === drag.id) {
        const dx = e.clientX - drag.x;
        const dy = e.clientY - drag.y;
        if (!drag.moved && Math.hypot(dx, dy) > DRAG_THRESHOLD_PX) {
          drag.moved = true;
          container.classList.add("drag");
          try { container.setPointerCapture(e.pointerId); } catch (_) {}
        }
        if (drag.moved) {
          const cur = readState();
          writeState({ tx: drag.tx + dx, ty: drag.ty + dy, scale: cur.scale });
        }
      }
    };

    const onPointerEnd = (e) => {
      if (!pointers.has(e.pointerId)) return;
      pointers.delete(e.pointerId);

      if (pinchStart) {
        suppressClickUntil = Date.now() + 320;
        if (pointers.size >= 2) {
          startPointerPinch();
        } else {
          pinchStart = null;
          container.classList.remove("pz-pinch");
          if (pointers.size === 1) {
            const [remId, remPos] = Array.from(pointers.entries())[0];
            const cur = readState();
            drag = { id: remId, x: remPos.x, y: remPos.y, tx: cur.tx, ty: cur.ty, moved: true };
            container.classList.add("drag");
            try { container.setPointerCapture(remId); } catch (_) {}
          } else {
            drag = null;
            container.classList.remove("drag");
          }
        }
        return;
      }

      if (drag && e.pointerId === drag.id) {
        const wasMoved = drag.moved;
        container.classList.remove("drag");
        drag = null;
        if (wasMoved) {
          suppressClickUntil = Date.now() + 260;
          lastTap = null;
          return;
        }
        if (e.pointerType === "touch" && !isInteractive(e.target)) {
          const now = Date.now();
          if (lastTap && now - lastTap.t <= DOUBLE_TAP_MS && Math.hypot(e.clientX - lastTap.x, e.clientY - lastTap.y) <= DOUBLE_TAP_DIST_PX) {
            lastTap = null;
            suppressClickUntil = now + 260;
            reset();
          } else {
            lastTap = { t: now, x: e.clientX, y: e.clientY };
          }
        }
      }
    };

    const onTouchStart = (e) => {
      if (e.touches && e.touches.length >= 2) {
        e.preventDefault();
        if (pointers.size < 2) {
          const p1 = getLocal(e.touches[0].clientX, e.touches[0].clientY);
          const p2 = getLocal(e.touches[1].clientX, e.touches[1].clientY);
          touchPinch = {
            state: readState(),
            p1: { x: p1.x, y: p1.y },
            p2: { x: p2.x, y: p2.y },
          };
          drag = null;
          lastTap = null;
          container.classList.remove("drag");
          container.classList.add("pz-pinch");
        }
      }
    };

    const onTouchMove = (e) => {
      if (e.touches && e.touches.length >= 2) {
        e.preventDefault();
        if (touchPinch && pointers.size < 2) {
          const p1Now = getLocal(e.touches[0].clientX, e.touches[0].clientY);
          const p2Now = getLocal(e.touches[1].clientX, e.touches[1].clientY);
          const next = pinchStep(touchPinch.state, touchPinch.p1, touchPinch.p2, p1Now, p2Now, minScale, maxScale);
          writeState(next);
        }
      }
    };

    const onTouchEnd = (e) => {
      if (touchPinch && (!e.touches || e.touches.length < 2)) {
        touchPinch = null;
        container.classList.remove("pz-pinch");
        suppressClickUntil = Date.now() + 320;
      }
    };

    const onGestureStart = (e) => {
      e.preventDefault();
      if (pointers.size < 2 && !touchPinch) {
        const pt = getLocal(e.clientX || 0, e.clientY || 0);
        gestureStart = { state: readState(), px: pt.x, py: pt.y };
      }
    };

    const onGestureChange = (e) => {
      e.preventDefault();
      if (gestureStart && pointers.size < 2 && !touchPinch && Number.isFinite(e.scale) && e.scale > 0) {
        const next = zoomAtPoint(gestureStart.state, gestureStart.state.scale * e.scale, gestureStart.px, gestureStart.py, minScale, maxScale);
        writeState(next);
      }
    };

    const onGestureEnd = (e) => {
      e.preventDefault();
      gestureStart = null;
    };

    const onWheel = (e) => {
      if (!wheelZoom) return;
      e.preventDefault();
      const pt = getLocal(e.clientX, e.clientY);
      const cur = readState();
      const f = wheelFactor(e.deltaY, e.ctrlKey);
      const next = zoomAtPoint(cur, cur.scale * f, pt.x, pt.y, minScale, maxScale);
      writeState(next);
    };

    const onDblClick = (e) => {
      if (isInteractive(e.target)) return;
      e.preventDefault();
      reset();
    };

    const onClickCapture = (e) => {
      if (Date.now() < suppressClickUntil) {
        e.preventDefault();
        e.stopPropagation();
      }
    };

    const onKeyDown = (e) => {
      if (e.target && (e.target.tagName === "INPUT" || e.target.tagName === "TEXTAREA" || e.target.tagName === "SELECT")) return;
      if (e.key === "+" || e.key === "=") { e.preventDefault(); zoomIn(); }
      else if (e.key === "-" || e.key === "_") { e.preventDefault(); zoomOut(); }
      else if (e.key === "0") { e.preventDefault(); reset(); }
    };

    function zoomBy(factor) {
      const cur = readState();
      const cw = container.clientWidth || container.getBoundingClientRect().width || 640;
      const ch = container.clientHeight || container.getBoundingClientRect().height || 380;
      const next = zoomAtPoint(cur, cur.scale * factor, cw / 2, ch / 2, minScale, maxScale);
      return writeState(next);
    }

    function zoomIn() { return zoomBy(1.25); }
    function zoomOut() { return zoomBy(1 / 1.25); }

    function setActualSize() {
      const cur = readState();
      const cw = container.clientWidth || container.getBoundingClientRect().width || 640;
      const ch = container.clientHeight || container.getBoundingClientRect().height || 380;
      return writeState(zoomAtPoint(cur, 1, cw / 2, ch / 2, minScale, maxScale));
    }

    function reset() {
      if (typeof o.onFit === "function") {
        o.onFit();
        return readState();
      }
      return writeState({ tx: 0, ty: 0, scale: 1 });
    }

    container.addEventListener("pointerdown", onPointerDown);
    container.addEventListener("pointermove", onPointerMove);
    container.addEventListener("pointerup", onPointerEnd);
    container.addEventListener("pointercancel", onPointerEnd);
    container.addEventListener("lostpointercapture", onPointerEnd);
    if (win) {
      win.addEventListener("pointerup", onPointerEnd);
      win.addEventListener("pointercancel", onPointerEnd);
    }
    container.addEventListener("touchstart", onTouchStart, { passive: false });
    container.addEventListener("touchmove", onTouchMove, { passive: false });
    container.addEventListener("touchend", onTouchEnd);
    container.addEventListener("touchcancel", onTouchEnd);
    container.addEventListener("gesturestart", onGestureStart, { passive: false });
    container.addEventListener("gesturechange", onGestureChange, { passive: false });
    container.addEventListener("gestureend", onGestureEnd, { passive: false });
    container.addEventListener("wheel", onWheel, { passive: false });
    container.addEventListener("dblclick", onDblClick);
    container.addEventListener("click", onClickCapture, true);
    container.addEventListener("keydown", onKeyDown);

    return {
      zoomBy,
      zoomIn,
      zoomOut,
      setActualSize,
      reset,
      getState: readState,
      setState: writeState,
      destroy() {
        container.removeEventListener("pointerdown", onPointerDown);
        container.removeEventListener("pointermove", onPointerMove);
        container.removeEventListener("pointerup", onPointerEnd);
        container.removeEventListener("pointercancel", onPointerEnd);
        container.removeEventListener("lostpointercapture", onPointerEnd);
        if (win) {
          win.removeEventListener("pointerup", onPointerEnd);
          win.removeEventListener("pointercancel", onPointerEnd);
        }
        container.removeEventListener("touchstart", onTouchStart);
        container.removeEventListener("touchmove", onTouchMove);
        container.removeEventListener("touchend", onTouchEnd);
        container.removeEventListener("touchcancel", onTouchEnd);
        container.removeEventListener("gesturestart", onGestureStart);
        container.removeEventListener("gesturechange", onGestureChange);
        container.removeEventListener("gestureend", onGestureEnd);
        container.removeEventListener("wheel", onWheel);
        container.removeEventListener("dblclick", onDblClick);
        container.removeEventListener("click", onClickCapture, true);
        container.removeEventListener("keydown", onKeyDown);
        container.classList.remove("drag", "pz-pinch");
        container.style.touchAction = prevTouchAction;
        container.removeAttribute("data-pz-bound");
      },
    };
  }

  // Enhance same-origin Archify code-map diagrams with two-finger pinch-zoom, wheel zoom, and double-tap reset
  // while delegating zoom steps to Archify.view so its toolbar, radar, and focus chips stay in sync.
  function enhanceArchify(container, archifyView) {
    if (!container || !archifyView || container.getAttribute("data-pz-archify") === "1") return null;
    const prevTouchAction = container.style.touchAction;
    container.style.touchAction = "none";
    container.setAttribute("data-pz-archify", "1");
    const win = container.ownerDocument && container.ownerDocument.defaultView;

    const pointers = new Map();
    let pinch = null;
    let touchPinch = null;
    let gestureBase = null;
    let lastTap = null;

    const getScale = () => {
      try {
        const s = typeof archifyView.state === "function" ? archifyView.state() : null;
        return s && Number.isFinite(s.scale) && s.scale > 0 ? s.scale : 1;
      } catch (_) { return 1; }
    };

    const stepToScale = (targetScale) => {
      const clamped = Math.max(0.25, Math.min(3, Math.round(targetScale * 4) / 4));
      let cur = getScale();
      let guard = 0;
      while (cur + 0.125 < clamped && guard++ < 16) {
        if (typeof archifyView.zoomIn === "function") archifyView.zoomIn();
        const after = getScale();
        if (after === cur) break;
        cur = after;
      }
      while (cur - 0.125 > clamped && guard++ < 16) {
        if (typeof archifyView.zoomOut === "function") archifyView.zoomOut();
        const after = getScale();
        if (after === cur) break;
        cur = after;
      }
    };

    const onPointerDown = (e) => {
      if (e.pointerType === "mouse") return;
      pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (pointers.size === 2) {
        const pts = Array.from(pointers.values());
        pinch = { d0: Math.max(1, Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y)), scale0: getScale() };
        touchPinch = null;
        lastTap = null;
      }
    };

    const onPointerMove = (e) => {
      if (!pointers.has(e.pointerId)) return;
      pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (pinch && pointers.size >= 2) {
        const pts = Array.from(pointers.values());
        const d1 = Math.max(1, Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y));
        stepToScale(pinch.scale0 * (d1 / pinch.d0));
      }
    };

    const onPointerEnd = (e) => {
      if (!pointers.has(e.pointerId)) return;
      pointers.delete(e.pointerId);
      if (pinch) {
        if (pointers.size < 2) pinch = null;
        return;
      }
      if (e.pointerType === "touch" && !defaultIsInteractive(e.target) && !(e.target && e.target.closest && e.target.closest("[data-node-id], .diagram-nav"))) {
        const now = Date.now();
        if (lastTap && now - lastTap.t <= DOUBLE_TAP_MS && Math.hypot(e.clientX - lastTap.x, e.clientY - lastTap.y) <= DOUBLE_TAP_DIST_PX) {
          lastTap = null;
          if (typeof archifyView.reset === "function") archifyView.reset();
        } else {
          lastTap = { t: now, x: e.clientX, y: e.clientY };
        }
      }
    };

    const onTouchStart = (e) => {
      if (e.touches && e.touches.length >= 2) {
        e.preventDefault();
        if (pointers.size < 2) {
          const d0 = Math.max(1, Math.hypot(e.touches[1].clientX - e.touches[0].clientX, e.touches[1].clientY - e.touches[0].clientY));
          touchPinch = { d0, scale0: getScale() };
        }
      }
    };

    const onTouchMove = (e) => {
      if (e.touches && e.touches.length >= 2) {
        e.preventDefault();
        if (touchPinch && pointers.size < 2) {
          const d1 = Math.max(1, Math.hypot(e.touches[1].clientX - e.touches[0].clientX, e.touches[1].clientY - e.touches[0].clientY));
          stepToScale(touchPinch.scale0 * (d1 / touchPinch.d0));
        }
      }
    };

    const onTouchEnd = (e) => {
      if (!e.touches || e.touches.length < 2) touchPinch = null;
    };

    const onGestureStart = (e) => {
      e.preventDefault();
      if (pointers.size < 2 && !touchPinch) gestureBase = getScale();
    };
    const onGestureChange = (e) => {
      e.preventDefault();
      if (gestureBase && pointers.size < 2 && !touchPinch && Number.isFinite(e.scale) && e.scale > 0) stepToScale(gestureBase * e.scale);
    };
    const onGestureEnd = (e) => { e.preventDefault(); gestureBase = null; };

    const onWheel = (e) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      if (e.deltaY < 0 && typeof archifyView.zoomIn === "function") archifyView.zoomIn();
      else if (e.deltaY > 0 && typeof archifyView.zoomOut === "function") archifyView.zoomOut();
    };

    container.addEventListener("pointerdown", onPointerDown);
    container.addEventListener("pointermove", onPointerMove);
    container.addEventListener("pointerup", onPointerEnd);
    container.addEventListener("pointercancel", onPointerEnd);
    container.addEventListener("lostpointercapture", onPointerEnd);
    if (win) {
      win.addEventListener("pointerup", onPointerEnd);
      win.addEventListener("pointercancel", onPointerEnd);
    }
    container.addEventListener("touchstart", onTouchStart, { passive: false });
    container.addEventListener("touchmove", onTouchMove, { passive: false });
    container.addEventListener("touchend", onTouchEnd);
    container.addEventListener("touchcancel", onTouchEnd);
    container.addEventListener("gesturestart", onGestureStart, { passive: false });
    container.addEventListener("gesturechange", onGestureChange, { passive: false });
    container.addEventListener("gestureend", onGestureEnd, { passive: false });
    container.addEventListener("wheel", onWheel, { passive: false });

    return {
      destroy() {
        container.removeEventListener("pointerdown", onPointerDown);
        container.removeEventListener("pointermove", onPointerMove);
        container.removeEventListener("pointerup", onPointerEnd);
        container.removeEventListener("pointercancel", onPointerEnd);
        container.removeEventListener("lostpointercapture", onPointerEnd);
        if (win) {
          win.removeEventListener("pointerup", onPointerEnd);
          win.removeEventListener("pointercancel", onPointerEnd);
        }
        container.removeEventListener("touchstart", onTouchStart);
        container.removeEventListener("touchmove", onTouchMove);
        container.removeEventListener("touchend", onTouchEnd);
        container.removeEventListener("touchcancel", onTouchEnd);
        container.removeEventListener("gesturestart", onGestureStart);
        container.removeEventListener("gesturechange", onGestureChange);
        container.removeEventListener("gestureend", onGestureEnd);
        container.removeEventListener("wheel", onWheel);
        container.style.touchAction = prevTouchAction;
        container.removeAttribute("data-pz-archify");
      },
    };
  }

  // Wrap an inline <img> or <svg> diagram inside a dark pinch-and-zoom frame (works in both main doc and same-origin iframes).
  function wrapDiagram(targetEl, opts) {
    if (!targetEl || !targetEl.parentNode) return null;
    if (targetEl.closest && targetEl.closest("[data-pz-bound]")) return null;
    const doc = targetEl.ownerDocument;
    const o = opts || {};
    const maxScale = Number.isFinite(o.maxScale) ? o.maxScale : 6.0;
    const minScale = Number.isFinite(o.minScale) ? o.minScale : 0.25;

    const frame = doc.createElement("div");
    frame.className = "fm-pz-box";
    if (o.fullHeight) frame.classList.add("fm-pz-full");

    const bar = doc.createElement("div");
    bar.className = "fm-pz-bar";
    const mkBtn = (label, title, cls) => {
      const b = doc.createElement("button");
      b.type = "button";
      b.className = "fm-pz-btn" + (cls ? " " + cls : "");
      b.textContent = label;
      if (title) { b.title = title; b.setAttribute("aria-label", title); }
      return b;
    };
    const zin = mkBtn("＋", "Zoom in");
    const zout = mkBtn("－", "Zoom out");
    const pct = doc.createElement("span");
    pct.className = "fm-pz-pct";
    pct.textContent = "100%";
    const zfit = mkBtn("⊡ Fit", "Fit diagram to viewport");
    const z100 = mkBtn("1:1", "Reset to 100%");
    const hint = doc.createElement("span");
    hint.className = "fm-pz-hint";
    hint.textContent = "Pinch or scroll to zoom · drag to pan · double-tap to fit";
    bar.append(zin, zout, pct, zfit, z100, hint);

    const canvas = doc.createElement("div");
    canvas.className = "fm-pz-canvas";
    canvas.tabIndex = 0;
    const stage = doc.createElement("div");
    stage.className = "fm-pz-stage";

    targetEl.parentNode.insertBefore(frame, targetEl);
    stage.appendChild(targetEl);
    canvas.appendChild(stage);
    frame.append(bar, canvas);

    const state = { tx: 0, ty: 0, scale: 1 };
    const apply = (s) => {
      stage.style.transform = "translate(" + s.tx.toFixed(1) + "px," + s.ty.toFixed(1) + "px) scale(" + s.scale.toFixed(3) + ")";
      pct.textContent = formatPercent(s.scale);
    };

    const measure = () => {
      const tag = (targetEl.tagName || "").toLowerCase();
      if (tag === "img") {
        const w = targetEl.naturalWidth || targetEl.clientWidth || 640;
        const h = targetEl.naturalHeight || targetEl.clientHeight || 360;
        return { w, h };
      }
      if (tag === "svg") {
        const vb = targetEl.viewBox && targetEl.viewBox.baseVal;
        const w = (vb && vb.width) || parseFloat(targetEl.getAttribute("width")) || targetEl.clientWidth || 640;
        const h = (vb && vb.height) || parseFloat(targetEl.getAttribute("height")) || targetEl.clientHeight || 360;
        if (w > 0 && h > 0) {
          targetEl.style.width = w + "px";
          targetEl.style.height = h + "px";
          targetEl.style.maxWidth = "none";
        }
        return { w, h };
      }
      return { w: targetEl.scrollWidth || targetEl.clientWidth || 640, h: targetEl.scrollHeight || targetEl.clientHeight || 360 };
    };

    const fit = () => {
      const { w, h } = measure();
      const cw = canvas.clientWidth || 360;
      const ch = canvas.clientHeight || 320;
      const next = fitBounds(cw, ch, w, h, { pad: 20, minScale, maxFitScale: 1.0, minMargin: 8 });
      state.tx = next.tx;
      state.ty = next.ty;
      state.scale = next.scale;
      apply(state);
    };

    const ctrl = attach(canvas, {
      minScale,
      maxScale,
      getState: () => state,
      setState: (s) => { state.tx = s.tx; state.ty = s.ty; state.scale = s.scale; },
      apply,
      onFit: fit,
    });

    zin.onclick = () => ctrl.zoomIn();
    zout.onclick = () => ctrl.zoomOut();
    zfit.onclick = () => ctrl.reset();
    z100.onclick = () => ctrl.setActualSize();

    if ((targetEl.tagName || "").toLowerCase() === "img") {
      targetEl.style.maxWidth = "none";
      targetEl.style.height = "auto";
      targetEl.draggable = false;
      if (targetEl.complete && targetEl.naturalWidth > 0) fit();
      else targetEl.addEventListener("load", fit, { once: true });
    } else {
      fit();
    }

    return { frame, canvas, stage, ctrl, fit };
  }

  return {
    DEFAULT_MIN_SCALE,
    DEFAULT_MAX_SCALE,
    clampScale,
    zoomAtPoint,
    pinchStep,
    fitBounds,
    formatPercent,
    wheelFactor,
    attach,
    enhanceArchify,
    wrapDiagram,
  };
});
