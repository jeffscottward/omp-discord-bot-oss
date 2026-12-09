import { fixMaskedLinks } from "./maskedlinks.ts";
const FENCE_RE = /^\s*(```+|~~~+)/;

/**
 * Split text into Discord-sized messages (default 2000 chars).
 * Prefers line boundaries; when a chunk boundary falls inside a fenced code block,
 * the block is closed at the end of the chunk and reopened (same info string) in the next.
 */
export function splitMessage(text: string, max = 2000): string[] {
  text = fixMaskedLinks(text);
  if (max < 40) throw new Error("max too small");
  const out: string[] = [];
  const closeReserve = 4; // "\n```"
  const pieceSize = Math.floor(max / 2);
  let cur = "";
  let fence: string | null = null; // opener line, e.g. "```ts"
  let fenceMarker = "```";

  const flush = () => {
    if (cur === "" || cur === fence) return;
    out.push(fence ? `${cur}\n${fenceMarker}` : cur);
    cur = fence ?? "";
  };

  for (const rawLine of text.replace(/\r\n/g, "\n").split("\n")) {
    const pieces = splitLongLine(rawLine, pieceSize, fence !== null);
    if (pieces.length === 0) pieces.push("");
    for (const piece of pieces) {
      const sep = cur === "" ? "" : "\n";
      if (cur.length + sep.length + piece.length + closeReserve > max) flush();
      cur += (cur === "" ? "" : "\n") + piece;
    }
    const m = rawLine.match(FENCE_RE);
    if (m) {
      if (fence) {
        fence = null;
      } else {
        fence = rawLine.trim().slice(0, 40);
        fenceMarker = m[1]!;
      }
    }
  }
  if (cur !== "" && cur !== fence) out.push(fence ? `${cur}\n${fenceMarker}` : cur);
  return out.filter((c) => c.trim() !== "");
}

// Same shape as maskedlinks.ts MASKED: label without brackets (linear scan), URL `<…>` or bare.
const LINK_RE = /\[[^[\]\n]*\]\((?:<[^>\n]+>|[^)\s]+)\)/g;

/**
 * Card ticker-links-raw (owner 2026-11-10): a long line (e.g. "Check stops/sizing for" with 30 linked
 * tickers) was cut every `size` chars, splitting a `[T](<url>)` link across two messages so both halves
 * showed raw markdown. Prose: cut at the last space outside a masked link (never leaving an indent-only
 * piece); else before the link; else hard. Inside a code fence: exact slices, content unchanged.
 */
export function splitLongLine(line: string, size: number, code = false): string[] {
  const out: string[] = [];
  let rest = line;
  while (rest.length > size) {
    let cut = size;
    if (!code) {
      const spans: [number, number][] = [];
      // Window only: a link reaching past the cut is at most a few KB long.
      for (const m of rest.slice(0, size + 4096).matchAll(LINK_RE)) {
        if (m.index! >= size) break;
        spans.push([m.index!, m.index! + m[0].length]);
      }
      // Never cut at the first space after the indent: no indent-only or "-"/">"-only piece.
      const lead = rest.indexOf(" ", Math.max(0, rest.search(/\S/)));
      let space = -1;
      for (let i = size; i > 0; i--) {
        if (i > lead && rest[i] === " " && !spans.some(([a, b]) => i > a && i < b)) { space = i; break; }
      }
      const hit = spans.find(([a, b]) => a < size && b > size);
      cut = space > 0 ? space : hit && hit[0] > 0 ? hit[0] : size;
    }
    out.push(code ? rest.slice(0, cut) : rest.slice(0, cut).trimEnd());
    rest = code ? rest.slice(cut) : rest.slice(cut).replace(/^ +/, "");
  }
  out.push(rest);
  return out;
}
