// Shared dark-mode report widgets (card report-page-static-charts-foldable-json, 2026-12-17):
// 1. Self-contained syntax-highlighted, foldable/unfoldable JSON viewer (zero external CDN).
// 2. Graph-only pan/zoom viewer reserved exclusively for state charts and directed node/edge graphs.
// 3. Balanced HTML post-processor for md2html / report-page.
// Keep this module a pure synchronous leaf (no imports from chartrender.ts or Bun.spawn).

export const MAX_JSON_DEPTH = 64;
export const DEFAULT_JSON_OPEN_DEPTH = 4;

export function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** Single-pass HTML entity decoder (safe against double-unescaping; handles marked@15 output). */
export function decodeHtmlEntities(s: string): string {
  return s.replace(/&(quot|apos|lt|gt|amp|#39|#x[0-9a-fA-F]+|#\d+);/g, (full, ent: string) => {
    switch (ent) {
      case "quot": return '"';
      case "apos":
      case "#39": return "'";
      case "lt": return "<";
      case "gt": return ">";
      case "amp": return "&";
      default: {
        const code = ent.startsWith("#x") ? parseInt(ent.slice(2), 16) : parseInt(ent.slice(1), 10);
        if (!Number.isFinite(code) || code < 0 || code > 0x10ffff) return full;
        try { return String.fromCodePoint(code); } catch { return full; }
      }
    }
  });
}

function safeJsonScriptPayload(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

function renderJsonNode(
  val: unknown,
  keyHtml: string,
  comma: boolean,
  depth: number,
  maxOpenDepth: number,
): string {
  const commaHtml = comma ? '<span class="jv-punc">,</span>' : "";
  if (val === null) {
    return `<div class="jv-row">${keyHtml}<span class="jv-null">null</span>${commaHtml}</div>`;
  }
  const t = typeof val;
  if (t === "boolean") {
    return `<div class="jv-row">${keyHtml}<span class="jv-bool">${val ? "true" : "false"}</span>${commaHtml}</div>`;
  }
  if (t === "number") {
    return `<div class="jv-row">${keyHtml}<span class="jv-num">${String(val)}</span>${commaHtml}</div>`;
  }
  if (t === "string") {
    return `<div class="jv-row">${keyHtml}<span class="jv-str">${escapeHtml(JSON.stringify(val))}</span>${commaHtml}</div>`;
  }
  if (depth >= MAX_JSON_DEPTH) {
    return `<div class="jv-row">${keyHtml}<span class="jv-punc">${escapeHtml(JSON.stringify(val))}</span>${commaHtml}</div>`;
  }
  if (Array.isArray(val)) {
    if (val.length === 0) {
      return `<div class="jv-row">${keyHtml}<span class="jv-punc">[]</span>${commaHtml}</div>`;
    }
    const openAttr = depth < maxOpenDepth ? " open" : "";
    const countLabel = `${val.length} ${val.length === 1 ? "item" : "items"}`;
    const children = val
      .map((item, idx) => renderJsonNode(item, "", idx < val.length - 1, depth + 1, maxOpenDepth))
      .join("");
    return `<details class="jv-node"${openAttr}><summary class="jv-summary">${keyHtml}<span class="jv-punc">[</span><span class="jv-preview"> … ${countLabel} ]${comma ? "," : ""}</span></summary><div class="jv-children">${children}</div><div class="jv-close"><span class="jv-punc">]</span>${commaHtml}</div></details>`;
  }
  const obj = val as Record<string, unknown>;
  const keys = Object.keys(obj);
  if (keys.length === 0) {
    return `<div class="jv-row">${keyHtml}<span class="jv-punc">{}</span>${commaHtml}</div>`;
  }
  const openAttr = depth < maxOpenDepth ? " open" : "";
  const countLabel = `${keys.length} ${keys.length === 1 ? "key" : "keys"}`;
  const children = keys
    .map((k, idx) => {
      const kh = `<span class="jv-key">${escapeHtml(JSON.stringify(k))}</span><span class="jv-punc">: </span>`;
      return renderJsonNode(obj[k], kh, idx < keys.length - 1, depth + 1, maxOpenDepth);
    })
    .join("");
  return `<details class="jv-node"${openAttr}><summary class="jv-summary">${keyHtml}<span class="jv-punc">{</span><span class="jv-preview"> … ${countLabel} }${comma ? "," : ""}</span></summary><div class="jv-children">${children}</div><div class="jv-close"><span class="jv-punc">}</span>${commaHtml}</div></details>`;
}

export interface FoldableJsonResult {
  html: string;
  valid: boolean;
}

/** Render a JSON string as a dark syntax-highlighted, foldable/unfoldable code-editor tree. */
export function renderFoldableJsonHtml(
  rawJson: string,
  opts: { maxOpenDepth?: number; label?: string } = {},
): FoldableJsonResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return {
      html: `<pre class="jv-fallback"><code>${escapeHtml(rawJson)}</code></pre>`,
      valid: false,
    };
  }
  const maxOpenDepth = opts.maxOpenDepth ?? DEFAULT_JSON_OPEN_DEPTH;
  const label = opts.label ?? "JSON";
  let meta = "value";
  if (Array.isArray(parsed)) {
    meta = `${parsed.length} ${parsed.length === 1 ? "item" : "items"}`;
  } else if (parsed !== null && typeof parsed === "object") {
    const n = Object.keys(parsed as Record<string, unknown>).length;
    meta = `${n} ${n === 1 ? "key" : "keys"}`;
  }
  const tree = renderJsonNode(parsed, "", false, 0, maxOpenDepth);
  const rawScript = `<script type="application/json" class="jv-raw">${safeJsonScriptPayload(parsed)}</script>`;
  const html = [
    '<div class="jv-wrap" data-jv="1">',
    '<div class="jv-bar">',
    `<span class="jv-label">${escapeHtml(label)}</span>`,
    `<span class="jv-meta">${escapeHtml(meta)}</span>`,
    '<span class="jv-actions">',
    '<button type="button" class="jv-btn" data-jv-action="expand">Expand all</button>',
    '<button type="button" class="jv-btn" data-jv-action="collapse">Collapse all</button>',
    '<button type="button" class="jv-btn" data-jv-action="copy">Copy</button>',
    "</span>",
    "</div>",
    `<div class="jv-body" role="tree">${tree}</div>`,
    rawScript,
    "</div>",
  ].join("");
  return { html, valid: true };
}

export const JSON_VIEW_CSS = [
  ".jv-wrap{margin:10px 0 14px;border:1px solid #3f4147;border-radius:8px;background:#161b22;overflow:hidden;overflow-wrap:normal}",
  ".jv-bar{display:flex;flex-wrap:wrap;align-items:center;gap:6px;padding:7px 10px;background:#2b2d31;border-bottom:1px solid #3f4147;font-family:-apple-system,system-ui,sans-serif}",
  ".jv-label{font:700 12px/1.2 ui-monospace,SFMono-Regular,Menlo,monospace;color:#79c0ff}",
  ".jv-meta{font-size:12px;color:#949ba4}",
  ".jv-actions{margin-left:auto;display:flex;flex-wrap:wrap;gap:6px}",
  ".jv-btn{font:600 12px/1.2 -apple-system,system-ui,sans-serif;padding:4px 9px;min-height:26px;border-radius:6px;border:1px solid #4f545c;background:#1e1f22;color:#dbdee1;cursor:pointer}",
  ".jv-btn:hover{border-color:#00a8fc;color:#fff}",
  ".jv-body{padding:10px 12px;overflow-x:auto;font:13px/1.55 'DejaVu Sans Mono',ui-monospace,SFMono-Regular,Menlo,monospace;color:#dbdee1}",
  ".jv-wrap details{margin:0}",
  ".jv-wrap summary{color:inherit;cursor:pointer;list-style:none;display:flex;align-items:baseline;white-space:pre}",
  ".jv-wrap summary::-webkit-details-marker{display:none}",
  ".jv-summary::before{content:'▸';display:inline-block;width:14px;flex:0 0 14px;color:#8b949e;font-size:11px;user-select:none}",
  ".jv-node[open]>.jv-summary::before{content:'▾'}",
  ".jv-node[open]>.jv-summary>.jv-preview{display:none}",
  ".jv-preview{color:#949ba4;font-style:italic;padding-left:2px}",
  ".jv-children{margin-left:6px;padding-left:14px;border-left:1px solid #30363d}",
  ".jv-row{padding-left:14px;white-space:nowrap}",
  ".jv-close{padding-left:14px;white-space:nowrap}",
  ".jv-key{color:#79c0ff}",
  ".jv-str{color:#7ee787}",
  ".jv-num{color:#f2cc60}",
  ".jv-bool{color:#ff7b72}",
  ".jv-null{color:#d2a8ff}",
  ".jv-punc{color:#8b949e}",
  ".jv-fallback{background:#2b2d31;padding:12px;border-radius:8px;overflow:auto}",
  "@media (max-width:600px){.jv-children{margin-left:4px;padding-left:10px}.jv-row,.jv-close{padding-left:10px}.jv-body{font-size:12px;padding:8px 9px}}",
  "@media print{.jv-bar{display:none!important}.jv-wrap,.jv-body{overflow:visible!important;white-space:pre-wrap;overflow-wrap:anywhere}.jv-row,.jv-close,.jv-wrap summary{white-space:pre-wrap}}",
].join("\n");

export const JSON_VIEW_SCRIPT = `(function(){
if(window.__jvBound)return;
window.__jvBound=true;
function copyText(text,btn){
  var done=function(){var prev=btn.textContent;btn.textContent="Copied";setTimeout(function(){btn.textContent=prev;},1400);};
  if(navigator.clipboard&&navigator.clipboard.writeText){
    navigator.clipboard.writeText(text).then(done,function(){fallbackCopy(text,done);});
  }else{fallbackCopy(text,done);}
}
function fallbackCopy(text,done){
  var ta=document.createElement("textarea");
  ta.value=text;ta.setAttribute("readonly","");ta.style.position="fixed";ta.style.opacity="0";
  document.body.appendChild(ta);ta.select();
  try{document.execCommand("copy");done();}catch(_){}
  document.body.removeChild(ta);
}
document.addEventListener("click",function(e){
  var btn=e.target&&e.target.closest?e.target.closest("[data-jv-action]"):null;
  if(!btn)return;
  var wrap=btn.closest(".jv-wrap");
  if(!wrap)return;
  var act=btn.getAttribute("data-jv-action");
  if(act==="expand"){
    wrap.querySelectorAll("details.jv-node").forEach(function(d){d.open=true;});
  }else if(act==="collapse"){
    wrap.querySelectorAll("details.jv-node").forEach(function(d){d.open=false;});
  }else if(act==="copy"){
    var raw=wrap.querySelector("script.jv-raw");
    if(!raw)return;
    try{copyText(JSON.stringify(JSON.parse(raw.textContent||""),null,2),btn);}catch(_){}
  }
});
var closedForPrint=[];
window.addEventListener("beforeprint",function(){
  closedForPrint=[];
  document.querySelectorAll(".jv-wrap details.jv-node").forEach(function(d){
    if(!d.open){closedForPrint.push(d);d.open=true;}
  });
});
window.addEventListener("afterprint",function(){
  closedForPrint.forEach(function(d){d.open=false;});
  closedForPrint=[];
});
})();`;

export const STATIC_CHART_CSS = [
  ".chart-static{margin:12px 0;break-inside:avoid}",
  ".chart-static img{display:block;max-width:100%;height:auto;border-radius:8px;border:1px solid #3f4147}",
].join("\n");

export const PAN_ZOOM_CSS = [
  ".pz-wrap{margin:10px 0 14px}",
  ".pz-bar{display:flex;flex-wrap:wrap;align-items:center;gap:6px;background:#2b2d31;border:1px solid #40444b;border-radius:10px;padding:7px 9px;margin:8px 0 6px;box-sizing:border-box;max-width:100%}",
  ".pz-btn{font:600 13px/1.2 -apple-system,system-ui,sans-serif;padding:5px 10px;min-height:30px;border-radius:8px;border:1px solid #4f545c;background:#1e1f22;color:#dbdee1;cursor:pointer}",
  ".pz-pct{font:700 12px ui-monospace,SFMono-Regular,Menlo,monospace;padding:4px 8px;border-radius:8px;background:#1e1f22;border:1px solid #40444b;color:#9a9a9f;min-width:46px;text-align:center}",
  ".pz-hint{font-size:11.5px;color:#9a9a9f;margin-left:auto}",
  ".pz-canvas{position:relative;width:100%;max-width:100%;box-sizing:border-box;height:clamp(300px,62vh,620px);overflow:hidden;border-radius:12px;border:1px solid #40444b;background:#0d1117;background-image:radial-gradient(#30363d 1px,transparent 1px);background-size:18px 18px;touch-action:none;cursor:grab;user-select:none;-webkit-user-select:none}",
  ".pz-canvas.drag{cursor:grabbing}",
  ".pz-stage{position:absolute;top:0;left:0;transform-origin:0 0;will-change:transform}",
  ".pz-stage img,.pz-stage svg{display:block;max-width:none!important;height:auto;border-radius:8px}",
  "@media print{.pz-bar{display:none!important}.pz-canvas{height:auto!important;overflow:visible!important;border:0!important;background:none!important;break-inside:avoid}.pz-stage{position:static!important;transform:none!important}.pz-stage img,.pz-stage svg{max-width:100%!important;height:auto!important}}",
].join("\n");

/** Wrap a state chart or directed node/edge graph in standalone pan/zoom controls. */
export function renderPanZoomHtml(innerHtml: string, opts: { index?: number } = {}): string {
  const first = (opts.index ?? 0) === 0;
  const idAttr = (name: string) => (first ? ` id="${name}"` : "");
  return [
    '<div class="pz-wrap">',
    `<div class="pz-bar"${idAttr("pz-bar")}>`,
    `<button type="button" class="pz-btn"${idAttr("pz-in")} data-pz-role="in" aria-label="Zoom in">＋</button>`,
    `<button type="button" class="pz-btn"${idAttr("pz-out")} data-pz-role="out" aria-label="Zoom out">－</button>`,
    `<span class="pz-pct"${idAttr("pz-pct")} data-pz-role="pct">100%</span>`,
    `<button type="button" class="pz-btn"${idAttr("pz-fit")} data-pz-role="fit">⊡ Fit</button>`,
    `<button type="button" class="pz-btn"${idAttr("pz-100")} data-pz-role="100">1:1</button>`,
    '<span class="pz-hint">Pinch or scroll to zoom · drag to pan · double-tap to fit</span>',
    "</div>",
    `<div class="pz-canvas"${idAttr("pz-canvas")} data-pz-bound="1" data-pz-role="canvas" tabindex="0">`,
    `<div class="pz-stage"${idAttr("pz-stage")} data-pz-role="stage">${innerHtml}</div>`,
    "</div>",
    "</div>",
  ].join("");
}

export const PAN_ZOOM_SCRIPT = `(function(){
function measure(el){
  if(!el)return {w:640,h:360};
  var tag=(el.tagName||"").toLowerCase();
  if(tag==="img"){
    return {w:el.naturalWidth||el.clientWidth||640,h:el.naturalHeight||el.clientHeight||360};
  }
  if(tag==="svg"){
    var vb=el.viewBox&&el.viewBox.baseVal;
    if(vb&&vb.width>0&&vb.height>0){
      el.style.width=vb.width+"px";el.style.height=vb.height+"px";
      return {w:vb.width,h:vb.height};
    }
    var aw=parseFloat(el.getAttribute("width")||""),ah=parseFloat(el.getAttribute("height")||"");
    if(isFinite(aw)&&aw>0&&isFinite(ah)&&ah>0)return {w:aw,h:ah};
    try{var bb=el.getBBox();if(bb&&bb.width>0&&bb.height>0)return {w:bb.width,h:bb.height};}catch(_){}
  }
  var r=el.getBoundingClientRect();
  return {w:el.scrollWidth||r.width||640,h:el.scrollHeight||r.height||360};
}
function bindWrap(wrap){
  if(wrap.dataset.pzInit==="1")return;
  wrap.dataset.pzInit="1";
  var c=wrap.querySelector('[data-pz-role="canvas"]'),st=wrap.querySelector('[data-pz-role="stage"]'),pct=wrap.querySelector('[data-pz-role="pct"]');
  if(!c||!st)return;
  var target=st.querySelector("img,svg")||st.firstElementChild;
  if(target&&(target.tagName||"").toLowerCase()==="img")target.setAttribute("draggable","false");
  var s={tx:0,ty:0,scale:1},MIN=0.25,MAX=6,pts=new Map(),drag=null,pinch=null,tp=null,gs=null,lt=null,fitted=false;
  function clamp(v){return Math.max(MIN,Math.min(MAX,v));}
  function apply(){st.style.transform="translate("+s.tx.toFixed(1)+"px,"+s.ty.toFixed(1)+"px) scale("+s.scale.toFixed(3)+")";if(pct)pct.textContent=Math.round(s.scale*100)+"%";}
  function zoomAt(ns,px,py){ns=clamp(ns);var r=ns/s.scale;s.tx=px-(px-s.tx)*r;s.ty=py-(py-s.ty)*r;s.scale=ns;apply();}
  function fit(){
    var cw=c.clientWidth,ch=c.clientHeight;
    if(!cw||!ch)return;
    var m=measure(target);
    s.scale=clamp(Math.min(1,Math.min((cw-20)/m.w,(ch-20)/m.h)));
    s.tx=Math.max(8,(cw-m.w*s.scale)/2);
    s.ty=Math.max(8,(ch-m.h*s.scale)/2);
    fitted=true;
    apply();
  }
  function loc(x,y){var r=c.getBoundingClientRect();return {x:x-r.left,y:y-r.top};}
  function stepPinch(base,p1s,p2s,p1n,p2n){var d0=Math.max(1,Math.hypot(p2s.x-p1s.x,p2s.y-p1s.y)),d1=Math.max(1,Math.hypot(p2n.x-p1n.x,p2n.y-p1n.y));var m0x=(p1s.x+p2s.x)/2,m0y=(p1s.y+p2s.y)/2,m1x=(p1n.x+p2n.x)/2,m1y=(p1n.y+p2n.y)/2;var ns=clamp(base.scale*(d1/d0)),r=ns/base.scale;s.tx=m1x-(m0x-base.tx)*r;s.ty=m1y-(m0y-base.ty)*r;s.scale=ns;apply();}
  c.addEventListener("pointerdown",function(e){if(e.pointerType==="mouse"&&e.button!==0)return;pts.set(e.pointerId,{x:e.clientX,y:e.clientY});if(pts.size===1){drag={id:e.pointerId,x:e.clientX,y:e.clientY,tx:s.tx,ty:s.ty,moved:false};}else if(pts.size===2){var a=Array.from(pts.entries());pinch={base:{tx:s.tx,ty:s.ty,scale:s.scale},ids:[a[0][0],a[1][0]],p1:loc(a[0][1].x,a[0][1].y),p2:loc(a[1][1].x,a[1][1].y)};drag=null;tp=null;c.classList.remove("drag");}});
  c.addEventListener("pointermove",function(e){if(!pts.has(e.pointerId))return;if(e.pointerType==="mouse"&&e.buttons===0){endP(e);return;}pts.set(e.pointerId,{x:e.clientX,y:e.clientY});if(pinch&&pts.size>=2){var a=pts.get(pinch.ids[0]),b=pts.get(pinch.ids[1]);if(a&&b)stepPinch(pinch.base,pinch.p1,pinch.p2,loc(a.x,a.y),loc(b.x,b.y));return;}if(drag&&e.pointerId===drag.id){var dx=e.clientX-drag.x,dy=e.clientY-drag.y;if(!drag.moved&&Math.hypot(dx,dy)>5){drag.moved=true;c.classList.add("drag");try{c.setPointerCapture(e.pointerId);}catch(_){}}if(drag.moved){s.tx=drag.tx+dx;s.ty=drag.ty+dy;apply();}}});
  function endP(e){if(!pts.has(e.pointerId))return;pts.delete(e.pointerId);if(pinch){if(pts.size<2){pinch=null;if(pts.size===1){var rem=Array.from(pts.entries())[0];drag={id:rem[0],x:rem[1].x,y:rem[1].y,tx:s.tx,ty:s.ty,moved:true};try{c.setPointerCapture(rem[0]);}catch(_){}}else{c.classList.remove("drag");}}return;}if(drag&&e.pointerId===drag.id){var mv=drag.moved;c.classList.remove("drag");drag=null;if(!mv&&e.pointerType==="touch"){var now=Date.now();if(lt&&now-lt.t<=320&&Math.hypot(e.clientX-lt.x,e.clientY-lt.y)<=28){lt=null;fit();}else lt={t:now,x:e.clientX,y:e.clientY};}}}
  c.addEventListener("pointerup",endP);c.addEventListener("pointercancel",endP);c.addEventListener("lostpointercapture",endP);window.addEventListener("pointerup",endP);window.addEventListener("pointercancel",endP);
  c.addEventListener("touchstart",function(e){if(e.touches.length>=2){e.preventDefault();if(pts.size<2){tp={base:{tx:s.tx,ty:s.ty,scale:s.scale},p1:loc(e.touches[0].clientX,e.touches[0].clientY),p2:loc(e.touches[1].clientX,e.touches[1].clientY)};drag=null;}}},{passive:false});
  c.addEventListener("touchmove",function(e){if(e.touches.length>=2){e.preventDefault();if(tp&&pts.size<2)stepPinch(tp.base,tp.p1,tp.p2,loc(e.touches[0].clientX,e.touches[0].clientY),loc(e.touches[1].clientX,e.touches[1].clientY));}},{passive:false});
  function endT(e){if(!e.touches||e.touches.length<2)tp=null;}
  c.addEventListener("touchend",endT);c.addEventListener("touchcancel",endT);
  c.addEventListener("gesturestart",function(e){e.preventDefault();if(pts.size<2&&!tp){var p=loc(e.clientX||0,e.clientY||0);gs={base:{tx:s.tx,ty:s.ty,scale:s.scale},px:p.x,py:p.y};}},{passive:false});
  c.addEventListener("gesturechange",function(e){e.preventDefault();if(gs&&pts.size<2&&!tp&&isFinite(e.scale)&&e.scale>0){var ns=clamp(gs.base.scale*e.scale),r=ns/gs.base.scale;s.tx=gs.px-(gs.px-gs.base.tx)*r;s.ty=gs.py-(gs.py-gs.base.ty)*r;s.scale=ns;apply();}},{passive:false});
  c.addEventListener("gestureend",function(e){e.preventDefault();gs=null;},{passive:false});
  c.addEventListener("wheel",function(e){e.preventDefault();var p=loc(e.clientX,e.clientY),f=e.ctrlKey?Math.max(0.7,Math.min(1.4,Math.exp(-e.deltaY*0.01))):(e.deltaY<0?1.12:1/1.12);zoomAt(s.scale*f,p.x,p.y);},{passive:false});
  c.addEventListener("dblclick",function(){fit();});
  var bIn=wrap.querySelector('[data-pz-role="in"]'),bOut=wrap.querySelector('[data-pz-role="out"]'),bFit=wrap.querySelector('[data-pz-role="fit"]'),b100=wrap.querySelector('[data-pz-role="100"]');
  if(bIn)bIn.onclick=function(){zoomAt(s.scale*1.25,(c.clientWidth||360)/2,(c.clientHeight||320)/2);};
  if(bOut)bOut.onclick=function(){zoomAt(s.scale/1.25,(c.clientWidth||360)/2,(c.clientHeight||320)/2);};
  if(bFit)bFit.onclick=fit;
  if(b100)b100.onclick=function(){zoomAt(1,(c.clientWidth||360)/2,(c.clientHeight||320)/2);};
  if(target&&(target.tagName||"").toLowerCase()==="img"){
    if(target.complete&&target.naturalWidth>0)fit();else target.addEventListener("load",fit,{once:true});
  }else{fit();}
  if(typeof ResizeObserver!=="undefined"){
    var ro=new ResizeObserver(function(){if(!fitted&&c.clientWidth>0&&c.clientHeight>0)fit();});
    ro.observe(c);
  }
  var det=wrap.closest&&wrap.closest("details");
  if(det)det.addEventListener("toggle",function(){if(det.open&&!fitted)requestAnimationFrame(fit);});
}
document.querySelectorAll(".pz-wrap").forEach(bindWrap);
})();`;

// ---------- Balanced HTML scanner for md2html / report-page ----------

const VOID_TAGS: Record<string, true> = {
  area: true, base: true, br: true, col: true, embed: true, hr: true, img: true,
  input: true, link: true, meta: true, param: true, source: true, track: true, wbr: true,
};

interface ParsedOpenTag {
  tagName: string;
  attrsText: string;
  end: number;
  selfClosing: boolean;
}

/** Parse an HTML open tag starting at `pos` (where html[pos] === '<'). Returns null if not an open tag. */
function readOpenTag(html: string, pos: number): ParsedOpenTag | null {
  const n = html.length;
  if (pos + 2 >= n || html[pos] !== "<") return null;
  const first = html[pos + 1]!;
  if (!/[A-Za-z]/.test(first)) return null;
  let i = pos + 1;
  while (i < n && /[A-Za-z0-9:-]/.test(html[i]!)) i++;
  const tagName = html.slice(pos + 1, i).toLowerCase();
  const attrStart = i;
  let quote: string | null = null;
  while (i < n) {
    const ch = html[i]!;
    if (quote) {
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === ">") {
      const attrsText = html.slice(attrStart, i);
      const selfClosing = /\/\s*$/.test(attrsText) || VOID_TAGS[tagName] === true;
      return { tagName, attrsText, end: i + 1, selfClosing };
    }
    i++;
  }
  return null;
}

/** Find the end index (exclusive) of a raw-text tag like <script> or <style>. */
function findRawTagEnd(html: string, from: number, tagName: string): number {
  const re = new RegExp(`</${tagName}\\s*>`, "gi");
  re.lastIndex = from;
  const m = re.exec(html);
  return m ? m.index + m[0].length : html.length;
}

/** Find the end index (exclusive) of a balanced element starting right after its open tag. */
function findBalancedEnd(html: string, afterOpen: number, tagName: string): number {
  let depth = 1;
  let i = afterOpen;
  const n = html.length;
  while (i < n) {
    const lt = html.indexOf("<", i);
    if (lt === -1) return n;
    if (html.startsWith("<!--", lt)) {
      const ce = html.indexOf("-->", lt + 4);
      i = ce === -1 ? n : ce + 3;
      continue;
    }
    if (html[lt + 1] === "/") {
      let j = lt + 2;
      while (j < n && /[A-Za-z0-9:-]/.test(html[j]!)) j++;
      const closeName = html.slice(lt + 2, j).toLowerCase();
      const gt = html.indexOf(">", j);
      const end = gt === -1 ? n : gt + 1;
      if (closeName === tagName) {
        depth--;
        if (depth === 0) return end;
      }
      i = end;
      continue;
    }
    const open = readOpenTag(html, lt);
    if (!open) {
      i = lt + 1;
      continue;
    }
    if (open.tagName === "script" || open.tagName === "style") {
      i = findRawTagEnd(html, open.end, open.tagName);
      continue;
    }
    if (open.tagName === tagName && !open.selfClosing) {
      depth++;
    }
    i = open.end;
  }
  return n;
}

/** Quote-aware HTML attribute tokenizer; never matches attribute names inside quoted values or unquoted URLs. */
function getAttr(attrsText: string, name: string): string | null {
  const target = name.toLowerCase();
  const src = attrsText.replace(/\/\s*$/, "");
  const len = src.length;
  let i = 0;
  while (i < len) {
    while (i < len && /[\s/>]/.test(src[i]!)) i++;
    if (i >= len) break;
    const nameStart = i;
    while (i < len && !/[\s=/>]/.test(src[i]!)) i++;
    if (i === nameStart) {
      i++;
      continue;
    }
    const attrName = src.slice(nameStart, i).toLowerCase();
    while (i < len && /\s/.test(src[i]!)) i++;
    let val = "";
    if (i < len && src[i] === "=") {
      i++;
      while (i < len && /\s/.test(src[i]!)) i++;
      if (i < len && (src[i] === '"' || src[i] === "'")) {
        const quote = src[i]!;
        i++;
        const valStart = i;
        while (i < len && src[i] !== quote) i++;
        val = src.slice(valStart, i);
        if (i < len) i++;
      } else {
        const valStart = i;
        while (i < len && !/[\s>]/.test(src[i]!)) i++;
        val = src.slice(valStart, i);
      }
    }
    if (attrName === target) return val;
  }
  return null;
}

function hasClassToken(attrsText: string, tokens: readonly string[]): boolean {
  const cls = getAttr(attrsText, "class");
  if (!cls) return false;
  const parts = cls.trim().split(/\s+/);
  return tokens.some((t) => parts.includes(t));
}

function isOptedInGraph(attrsText: string): boolean {
  const dz = getAttr(attrsText, "data-graph-zoom");
  if (dz !== null && !/^(0|false|off|no)$/i.test(dz.trim())) return true;
  return hasClassToken(attrsText, ["node-edge-graph", "statechart"]);
}

function isAlreadyWrapped(attrsText: string): boolean {
  if (getAttr(attrsText, "data-pz-bound") !== null) return true;
  if (getAttr(attrsText, "data-jv") !== null) return true;
  return hasClassToken(attrsText, ["pz-wrap", "pz-canvas", "jv-wrap"]);
}

function sanitizeInlineSvg(svg: string): string | null {
  const start = svg.search(/<svg\b/i);
  if (start === -1) return null;
  const end = svg.toLowerCase().lastIndexOf("</svg>");
  if (end === -1 || end < start) return null;
  return svg
    .slice(start, end + 6)
    .replace(/<script\b[\s\S]*?<\/script>/gi, "");
}

export interface EnhanceReportOptions {
  /** Optional callback to render a mermaid/flow block into an SVG string (e.g. via Graphviz dot). */
  renderFlowSvg?: (source: string) => string | null;
}

export interface EnhancedReportHtml {
  html: string;
  hasJson: boolean;
  hasPanZoom: boolean;
}

/**
 * Post-process rendered report HTML (from marked / md2html):
 * - Replaces ```json (and valid strict ```jsonc) code blocks with foldable, syntax-highlighted JSON trees.
 * - Wraps ONLY opted-in directed node/edge graphs and state charts ([data-graph-zoom], .node-edge-graph,
 *   .statechart, or mermaid/flow blocks when renderFlowSvg returns SVG) in pan/zoom controls.
 * - Leaves all regular images, figures, and non-opted-in SVG charts/plots completely static.
 */
export function enhanceReportHtml(
  bodyHtml: string,
  opts: EnhanceReportOptions = {},
): EnhancedReportHtml {
  let out = "";
  let i = 0;
  const n = bodyHtml.length;
  let hasJson = false;
  let pzCount = 0;

  while (i < n) {
    const lt = bodyHtml.indexOf("<", i);
    if (lt === -1) {
      out += bodyHtml.slice(i);
      break;
    }
    out += bodyHtml.slice(i, lt);

    if (bodyHtml.startsWith("<!--", lt)) {
      const ce = bodyHtml.indexOf("-->", lt + 4);
      const end = ce === -1 ? n : ce + 3;
      out += bodyHtml.slice(lt, end);
      i = end;
      continue;
    }

    const open = readOpenTag(bodyHtml, lt);
    if (!open) {
      out += bodyHtml[lt];
      i = lt + 1;
      continue;
    }

    if (open.tagName === "script" || open.tagName === "style") {
      const end = findRawTagEnd(bodyHtml, open.end, open.tagName);
      out += bodyHtml.slice(lt, end);
      i = end;
      continue;
    }

    // Never double-wrap already-enhanced widgets or pan/zoom frames.
    if (isAlreadyWrapped(open.attrsText)) {
      const end = open.selfClosing ? open.end : findBalancedEnd(bodyHtml, open.end, open.tagName);
      if (getAttr(open.attrsText, "data-jv") !== null || hasClassToken(open.attrsText, ["jv-wrap"])) hasJson = true;
      if (getAttr(open.attrsText, "data-pz-bound") !== null || hasClassToken(open.attrsText, ["pz-wrap", "pz-canvas"])) pzCount++;
      out += bodyHtml.slice(lt, end);
      i = end;
      continue;
    }

    // Inspect <pre> blocks: enhance language-json, strict language-jsonc, or opted-in mermaid/flow via callback;
    // leave all other <pre> blocks verbatim so literal HTML inside docs/code examples is never rewritten.
    if (open.tagName === "pre" && !open.selfClosing) {
      const end = findBalancedEnd(bodyHtml, open.end, "pre");
      const fullPre = bodyHtml.slice(lt, end);
      const inner = bodyHtml.slice(open.end, end - "</pre>".length).trim();
      const codeMatch = inner.match(/^<code\b([^>]*)>([\s\S]*)<\/code>$/i);
      if (codeMatch) {
        const codeAttrs = codeMatch[1] ?? "";
        const codeBody = codeMatch[2] ?? "";
        if (hasClassToken(codeAttrs, ["language-json"])) {
          const decoded = decodeHtmlEntities(codeBody);
          const rendered = renderFoldableJsonHtml(decoded);
          if (rendered.valid) hasJson = true;
          out += rendered.html;
          i = end;
          continue;
        }
        if (hasClassToken(codeAttrs, ["language-jsonc"])) {
          const decoded = decodeHtmlEntities(codeBody);
          const rendered = renderFoldableJsonHtml(decoded);
          if (rendered.valid) {
            hasJson = true;
            out += rendered.html;
            i = end;
            continue;
          }
          out += fullPre;
          i = end;
          continue;
        }
        if (opts.renderFlowSvg && hasClassToken(codeAttrs, ["language-mermaid", "language-flow"])) {
          const decoded = decodeHtmlEntities(codeBody);
          const rawSvg = opts.renderFlowSvg(decoded);
          const cleanSvg = rawSvg ? sanitizeInlineSvg(rawSvg) : null;
          if (cleanSvg) {
            out += renderPanZoomHtml(cleanSvg, { index: pzCount++ });
            out += `<details class="pz-source"><summary>Source (flow chart)</summary><pre>${escapeHtml(decoded)}</pre></details>`;
            i = end;
            continue;
          }
        }
      }
      out += fullPre;
      i = end;
      continue;
    }

    // Inline <code> outside <pre>: skip verbatim.
    if (open.tagName === "code" && !open.selfClosing) {
      const end = findBalancedEnd(bodyHtml, open.end, "code");
      out += bodyHtml.slice(lt, end);
      i = end;
      continue;
    }

    // Opted-in directed node/edge graphs and state charts ONLY.
    if (isOptedInGraph(open.attrsText)) {
      const end = open.selfClosing ? open.end : findBalancedEnd(bodyHtml, open.end, open.tagName);
      const elementHtml = bodyHtml.slice(lt, end);
      out += renderPanZoomHtml(elementHtml, { index: pzCount++ });
      i = end;
      continue;
    }

    // Everything else (including regular <img>, <figure>, and ordinary <svg> charts): keep untouched.
    out += bodyHtml.slice(lt, open.end);
    i = open.end;
  }

  let scripts = "";
  if (hasJson) scripts += `\n<script>${JSON_VIEW_SCRIPT}</script>`;
  if (pzCount > 0) scripts += `\n<script>${PAN_ZOOM_SCRIPT}</script>`;

  return {
    html: out + scripts,
    hasJson,
    hasPanZoom: pzCount > 0,
  };
}
