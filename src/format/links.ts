import { channelMention } from "./mention.ts";
// Owner rule 2026-10-13: never show a long raw URL. Bare URLs in prose become short masked links
// ("[x.com ↗](<url>)"), and markdown links whose label is itself a URL get a short label.
// Angle brackets also stop Discord's big link previews.
// Owner rule 2026-12-04 (card discord-clickable-links-no-backticks): inline code spans and fenced
// code blocks whose entire trimmed content is a single http(s):// URL are formatted directly into
// clickable links. Real code, shell commands, and multi-line code blocks remain untouched.

const BARE = /(?<![(<\[])\bhttps?:\/\/[^\s<>()`\\]+[^\s<>()`\\.,;:!?'"*_)\]]/g;
const SINGLE_URL = /^https?:\/\/[^\s\x00-\x1f\x7f<>`"'\\{}]+$/i;
const TRAILING_ARROW = /^ ?↗/;
const DUPLICATE_TRAILING_ARROW = /(\[[^[\]\n]*↗\]\(<[^<>\s]+>\)) ?↗/g;

/** Short human label: host (no www, no brackets) plus the last path part when short. */
export function linkLabel(url: string): string {
  try {
    const u = new URL(url);
    const host = u.hostname.replace(/^www\./, "").replace(/[\x00-\x1f\x7f[\]]/g, "");
    const last = decodeURIComponent(u.pathname.split("/").filter(Boolean).pop() ?? "").replace(/[\x00-\x1f\x7f[\]]/g, "");
    const tail = last && last.length <= 24 && !/^[0-9a-f-]{16,}$/i.test(last) && !/^\d{8,}$/.test(last) ? `/${last}` : "";
    return `${host}${tail}`.replace(/[\x00-\x1f\x7f[\]]/g, "") + " ↗";
  } catch {
    return "link ↗";
  }
}

const DISCORD = /^https?:\/\/(?:\w+\.)?discord(?:app)?\.com\/channels\/(\d+|@me)\/(\d+)(?:\/(\d+))?\/?$/;

/**
 * Owner 2026-11-03 (card channel-link-labels): a Discord channel or message link must show the channel name,
 * never "discord.com ↗". A channel link becomes a channel mention (<#id>); a message link becomes the mention
 * plus a short "message ↗" jump link. Returns null for any other URL.
 */
export function discordLinkText(url: string): string | null {
  const m = DISCORD.exec(url);
  if (!m || m[1] === "@me") return null;
  const ch = channelMention(m[2], "");
  if (!ch) return `[${m[3] ? "message in a closed channel" : "closed channel"} ↗](<${url}>)`;
  return m[3] ? `${ch} ([message ↗](<${url}>))` : ch;
}

/** Return the trimmed http(s) URL when `raw` contains nothing else (no whitespace, code, or placeholders). */
export function singleHttpUrl(raw: string): string | null {
  const s = raw.trim();
  if (!SINGLE_URL.test(s) || /\[REDACTED/i.test(s)) return null;
  try {
    const u = new URL(s);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    // Reject placeholder hostnames like `https://...` (no alphanumeric chars).
    if (!/[a-z0-9]/i.test(u.hostname)) return null;
    // Reject unencoded brackets outside an IPv6 host literal.
    if (/[[\]]/.test(u.pathname + u.search + u.hash + u.username + u.password)) return null;
    return s.replace(/^https?/i, (p) => p.toLowerCase());
  } catch {
    return null;
  }
}

function formatLink(url: string): string {
  return discordLinkText(url) ?? `[${linkLabel(url)}](<${url}>)`;
}

function isEscaped(line: string, idx: number): boolean {
  let bs = 0;
  for (let k = idx - 1; k >= 0 && line[k] === "\\"; k--) bs++;
  return bs % 2 === 1;
}

function isWhitespace(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return code <= 32
    ? (code === 32 || code === 9 || code === 10 || code === 11 || code === 12 || code === 13)
    : code >= 160 && /\s/.test(ch);
}

interface TickIndex {
  nextSameLen: Map<number, number>;
  runsByLen: Map<number, number[]>;
}

/** Per-line O(n) memoization for backtick, paren, and angle-bracket target scans. */
interface LineScanCtx {
  /** Maps tick run length -> earliest start index proven to have no matching closing run. */
  failedTicks: Map<number, number>;
  tickIndex?: TickIndex;
  parenMatch?: Map<number, number>;
  angleMatch?: Map<number, number>;
}

function createLineScanCtx(): LineScanCtx {
  return { failedTicks: new Map() };
}

function getTickIndex(line: string, ctx: LineScanCtx): TickIndex {
  if (ctx.tickIndex) return ctx.tickIndex;
  const nextSameLen = new Map<number, number>();
  const runsByLen = new Map<number, number[]>();
  const lastByLen = new Map<number, number>();
  let pos = line.indexOf("`");
  while (pos !== -1) {
    let run = 1;
    while (pos + run < line.length && line[pos + run] === "`") run++;
    const prev = lastByLen.get(run);
    if (prev !== undefined) nextSameLen.set(prev, pos);
    lastByLen.set(run, pos);
    let list = runsByLen.get(run);
    if (!list) {
      list = [];
      runsByLen.set(run, list);
    }
    list.push(pos);
    pos = line.indexOf("`", pos + run);
  }
  ctx.tickIndex = { nextSameLen, runsByLen };
  return ctx.tickIndex;
}

function getParenMatch(line: string, ctx: LineScanCtx): Map<number, number> {
  if (ctx.parenMatch) return ctx.parenMatch;
  const match = new Map<number, number>();
  const stack: number[] = [];
  for (let k = 0; k < line.length; k++) {
    const ch = line[k]!;
    if (ch === "(") {
      stack.push(k);
    } else if (ch === ")") {
      if (stack.length > 0) match.set(stack.pop()!, k);
    } else if (ch === "<" || ch === ">" || isWhitespace(ch)) {
      stack.length = 0;
    }
  }
  ctx.parenMatch = match;
  return match;
}

function getAngleMatch(line: string, ctx: LineScanCtx): Map<number, number> {
  if (ctx.angleMatch) return ctx.angleMatch;
  const match = new Map<number, number>();
  let open = -1;
  for (let k = 0; k < line.length; k++) {
    const ch = line[k]!;
    if (ch === "<") {
      open = k;
    } else if (ch === ">") {
      if (open !== -1) {
        match.set(open, k);
        open = -1;
      }
    } else if (isWhitespace(ch)) {
      open = -1;
    }
  }
  ctx.angleMatch = match;
  return match;
}

/** CommonMark fenced-code opener: 0-3 leading spaces, 3+ backticks (no backticks in info) or 3+ tildes. */
function matchFenceOpen(line: string): { char: "`" | "~"; len: number; info: string } | null {
  const m = /^ {0,3}(`{3,}|~{3,})([^\r]*)\r?$/.exec(line);
  if (!m) return null;
  const marker = m[1]!;
  const info = m[2]!;
  if (marker[0] === "`" && info.includes("`")) return null;
  return { char: marker[0] as "`" | "~", len: marker.length, info: info.trim() };
}

function isFenceClose(line: string, fence: { char: "`" | "~"; len: number }): boolean {
  let i = 0;
  while (i < 3 && line[i] === " ") i++;
  let run = 0;
  while (line[i + run] === fence.char) run++;
  if (run < fence.len) return false;
  i += run;
  while (i < line.length && (line[i] === " " || line[i] === "\t")) i++;
  if (i < line.length && line[i] === "\r") i++;
  return i === line.length;
}

/** Match a CommonMark inline code span starting at `start` (unescaped opening backtick run). */
function matchInlineCodeSpan(
  line: string,
  start: number,
  ctx?: LineScanCtx,
): { end: number; raw: string; inner: string } | null {
  if (line[start] !== "`" || isEscaped(line, start)) return null;
  let ticks = 0;
  while (start + ticks < line.length && line[start + ticks] === "`") ticks++;
  const failedFrom = ctx?.failedTicks.get(ticks);
  if (failedFrom !== undefined && start >= failedFrom) return null;
  const openEnd = start + ticks;

  if (ctx) {
    const index = getTickIndex(line, ctx);
    let closePos: number | undefined;
    if (start === 0 || line[start - 1] !== "`") {
      closePos = index.nextSameLen.get(start);
    } else {
      // `start` is immediately after a backslash-escaped leading backtick in the same run.
      const list = index.runsByLen.get(ticks);
      if (list && list.length > 0 && list[list.length - 1]! >= openEnd) {
        let lo = 0;
        let hi = list.length - 1;
        while (lo < hi) {
          const mid = (lo + hi) >>> 1;
          if (list[mid]! < openEnd) lo = mid + 1;
          else hi = mid;
        }
        closePos = list[lo];
      }
    }
    if (closePos !== undefined) {
      const end = closePos + ticks;
      return { end, raw: line.slice(start, end), inner: line.slice(openEnd, closePos) };
    }
    if (failedFrom === undefined || start < failedFrom) {
      ctx.failedTicks.set(ticks, start);
    }
    return null;
  }

  let j = openEnd;
  while (j < line.length) {
    if (line[j] !== "`") { j++; continue; }
    let run = 0;
    while (j + run < line.length && line[j + run] === "`") run++;
    if (run === ticks) {
      const end = j + ticks;
      return { end, raw: line.slice(start, end), inner: line.slice(openEnd, j) };
    }
    j += run;
  }
  return null;
}

/** Return true when a markdown link label is itself a raw, backticked, or angle-bracketed URL (with optional ↗). */
function isUrlLabel(label: string): boolean {
  const trimmed = label.trim();
  let end = trimmed.length;
  while (end > 0 && trimmed[end - 1] === "↗") {
    end--;
    while (end > 0 && isWhitespace(trimmed[end - 1]!)) end--;
  }
  const core = trimmed.slice(0, end);
  if (!core) return false;
  if (/^https?:\/\//i.test(core) && !/\s/.test(core)) return true;
  if (core.startsWith("<") && core.endsWith(">")) {
    const inner = core.slice(1, -1);
    if (/^https?:\/\//i.test(inner) && !/[\s<>]/.test(inner)) return true;
    if (inner.startsWith("`")) {
      const span = matchInlineCodeSpan(inner, 0);
      if (span && span.end === inner.length && singleHttpUrl(span.inner) !== null) return true;
    }
    return false;
  }
  if (core.startsWith("`")) {
    const span = matchInlineCodeSpan(core, 0);
    if (span && span.end === core.length) {
      const inner = span.inner.trim();
      const cand = inner.startsWith("<") && inner.endsWith(">")
        ? singleHttpUrl(inner.slice(1, -1))
        : singleHttpUrl(inner);
      if (cand !== null) return true;
    }
  }
  return false;
}

/**
 * Match a markdown link `[label](target)` starting at an unescaped `[`, where `target` is an
 * http(s):// URL (plain with balanced parens, `<url>`, `<`url`>`, or a single-URL inline code span).
 */
function matchMarkdownLink(
  line: string,
  start: number,
  ctx: LineScanCtx,
): { end: number; label: string; url: string; labelIsUrl: boolean; unwrappedTarget: string } | null {
  if (line[start] !== "[" || isEscaped(line, start)) return null;
  let i = start + 1;
  let closeBracket = -1;
  while (i < line.length) {
    const ch = line[i]!;
    if (ch === "\\" && i + 1 < line.length) {
      i += 2;
      continue;
    }
    if (ch === "`") {
      const span = matchInlineCodeSpan(line, i, ctx);
      if (span) { i = span.end; continue; }
      while (i < line.length && line[i] === "`") i++;
      continue;
    }
    if (ch === "[") return null;
    if (ch === "]") { closeBracket = i; break; }
    i++;
  }
  if (closeBracket === -1 || closeBracket === start + 1 || line[closeBracket + 1] !== "(") return null;

  const label = line.slice(start + 1, closeBracket);
  const tStart = closeBracket + 2;
  let url: string | null = null;
  let end = -1;
  let unwrappedTarget = "";

  if (line[tStart] === "<") {
    if (line[tStart + 1] === "`") {
      const span = matchInlineCodeSpan(line, tStart + 1, ctx);
      if (span && line[span.end] === ">" && line[span.end + 1] === ")") {
        const cand = singleHttpUrl(span.inner);
        if (cand) {
          url = cand;
          end = span.end + 2;
          unwrappedTarget = `<${cand}>`;
        }
      }
    } else if (/^https?:\/\//i.test(line.slice(tStart + 1, tStart + 9))) {
      const closeAngle = getAngleMatch(line, ctx).get(tStart);
      if (closeAngle !== undefined && line[closeAngle + 1] === ")") {
        const cand = line.slice(tStart + 1, closeAngle);
        if (/^https?:\/\/[^\s<>]+$/i.test(cand)) {
          url = cand.replace(/^https?/i, (p) => p.toLowerCase());
          end = closeAngle + 2;
          unwrappedTarget = line.slice(tStart, closeAngle + 1);
        }
      }
    }
  } else if (line[tStart] === "`") {
    const span = matchInlineCodeSpan(line, tStart, ctx);
    if (span && line[span.end] === ")") {
      const trimmed = span.inner.trim();
      const angleWrapped = trimmed.startsWith("<") && trimmed.endsWith(">");
      const cand = angleWrapped ? singleHttpUrl(trimmed.slice(1, -1)) : singleHttpUrl(trimmed);
      if (cand) {
        url = cand;
        end = span.end + 1;
        unwrappedTarget = angleWrapped || /[()]/.test(cand) ? `<${cand}>` : cand;
      }
    }
  } else if (/^https?:\/\//i.test(line.slice(tStart, tStart + 8))) {
    const closeParen = getParenMatch(line, ctx).get(closeBracket + 1);
    if (closeParen !== undefined) {
      const cand = line.slice(tStart, closeParen);
      if (/^https?:\/\/[^\s<>]+$/i.test(cand)) {
        url = cand.replace(/^https?/i, (p) => p.toLowerCase());
        end = closeParen + 1;
        unwrappedTarget = cand;
      }
    }
  }

  if (!url || end === -1) return null;

  return { end, label, url, labelIsUrl: isUrlLabel(label), unwrappedTarget };
}

function unwrapLine(line: string): string {
  if (!line.includes("`")) return line;
  const ctx = createLineScanCtx();
  let out = "";
  let i = 0;
  while (i < line.length) {
    if (line[i] === "[") {
      const link = matchMarkdownLink(line, i, ctx);
      if (link) {
        out += `[${link.label}](${link.unwrappedTarget})`;
        i = link.end;
        continue;
      }
    }
    if (line[i] === "`" && !isEscaped(line, i)) {
      const span = matchInlineCodeSpan(line, i, ctx);
      if (span) {
        out += singleHttpUrl(span.inner) ?? span.raw;
        i = span.end;
        continue;
      }
      while (i < line.length && line[i] === "`") out += line[i++];
      continue;
    }
    out += line[i++];
  }
  return out;
}

/**
 * Owner rule 2026-12-04 (card discord-clickable-links-no-backticks): unwrap inline code spans and
 * fenced code blocks whose entire trimmed content is a single http(s):// URL so Discord renders
 * them as clickable links. Multi-line code blocks, markdown link labels, and commands containing a
 * URL stay untouched.
 */
export function unwrapBacktickedUrls(text: string): string {
  if (!text.includes("`") && !text.includes("~")) return text;
  const lines = text.split("\n");
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const open = matchFenceOpen(line);
    if (open) {
      let j = i + 1;
      while (j < lines.length && !isFenceClose(lines[j]!, open)) j++;
      if (j >= lines.length) {
        out.push(...lines.slice(i));
        break;
      }
      const body = lines.slice(i + 1, j).join("\n");
      const url = singleHttpUrl(body) ?? (body.trim() === "" ? singleHttpUrl(open.info) : null);
      if (url !== null) out.push(url);
      else out.push(...lines.slice(i, j + 1));
      i = j;
      continue;
    }
    out.push(unwrapLine(line));
  }
  return out.join("\n");
}

function shortenBareProse(segment: string): string {
  return segment
    .replace(BARE, (url) => formatLink(url))
    // Owner 2026-10-22: a link label that already ends in ↗ followed by a hand-written ↗ showed two arrows.
    .replace(DUPLICATE_TRAILING_ARROW, "$1");
}

function shortenLine(line: string): string {
  const ctx = createLineScanCtx();
  let out = "";
  let prose = "";
  const flushProse = () => {
    if (prose) {
      out += shortenBareProse(prose);
      prose = "";
    }
  };
  let i = 0;
  while (i < line.length) {
    if (line[i] === "[") {
      const link = matchMarkdownLink(line, i, ctx);
      if (link) {
        flushProse();
        const formatted = link.labelIsUrl ? formatLink(link.url) : `[${link.label}](<${link.url}>)`;
        out += formatted;
        i = link.end;
        if (formatted.endsWith(`↗](<${link.url}>)`)) {
          const arrow = TRAILING_ARROW.exec(line.slice(i, i + 2));
          if (arrow) i += arrow[0].length;
        }
        continue;
      }
    }
    if (line[i] === "<" && line[i + 1] === "`" && !isEscaped(line, i)) {
      const span = matchInlineCodeSpan(line, i + 1, ctx);
      if (span && line[span.end] === ">") {
        const url = singleHttpUrl(span.inner);
        if (url !== null) {
          flushProse();
          const formatted = formatLink(url);
          out += formatted;
          i = span.end + 1;
          if (formatted.endsWith(`↗](<${url}>)`)) {
            const arrow = TRAILING_ARROW.exec(line.slice(i, i + 2));
            if (arrow) i += arrow[0].length;
          }
          continue;
        }
      }
    }
    if (line[i] === "`" && !isEscaped(line, i)) {
      const span = matchInlineCodeSpan(line, i, ctx);
      if (span) {
        flushProse();
        const url = singleHttpUrl(span.inner);
        if (url !== null) {
          const formatted = formatLink(url);
          out += formatted;
          i = span.end;
          if (formatted.endsWith(`↗](<${url}>)`)) {
            const arrow = TRAILING_ARROW.exec(line.slice(i, i + 2));
            if (arrow) i += arrow[0].length;
          }
        } else {
          out += span.raw;
          i = span.end;
        }
        continue;
      }
      while (i < line.length && line[i] === "`") prose += line[i++];
      continue;
    }
    prose += line[i++];
  }
  flushProse();
  return out;
}

/** Apply to prose; single-URL code spans/fences format directly to clickable links, real code stays untouched. */
export function shortenLinks(text: string): string {
  const lines = text.split("\n");
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const open = matchFenceOpen(line);
    if (open) {
      let j = i + 1;
      while (j < lines.length && !isFenceClose(lines[j]!, open)) j++;
      if (j >= lines.length) {
        out.push(...lines.slice(i));
        break;
      }
      const body = lines.slice(i + 1, j).join("\n");
      const url = singleHttpUrl(body) ?? (body.trim() === "" ? singleHttpUrl(open.info) : null);
      if (url !== null) out.push(formatLink(url));
      else out.push(...lines.slice(i, j + 1));
      i = j;
      continue;
    }
    out.push(shortenLine(line));
  }
  return out.join("\n");
}

/**
 * Text for a masked link's label (owner 2026-10-15): Discord does not mask a link whose label contains a URL, so a
 * queue row starting with the owner's pasted URL opened that URL instead of the jump link. URLs become short host labels.
 */
/** Site name without a dot ("instagram.com" -> "Instagram"); "link" when the URL cannot be parsed. */
function siteName(url: string): string {
  try {
    const parts = new URL(url).hostname.replace(/^www\./, "").split(".");
    const name = parts.length > 1 ? parts[parts.length - 2] : parts[0];
    return name ? name.charAt(0).toUpperCase() + name.slice(1) : "link";
  } catch {
    return "link";
  }
}

/**
 * Text for a masked link label (queue-board rows). Discord does not render a masked link whose label
 * contains a URL or a domain-like word ("instagram.com/x", "go.fixnotes"): it shows the raw markdown and
 * links the domain instead of the jump link. So URLs become "🌐 Instagram link" and remaining a.b words
 * get a middle dot (go·fixnotes).
 */
export function maskedLabelText(text: string): string {
  return text
    .replace(/[[\]]/g, "")
    .replace(/\bhttps?:\/\/\S*/g, (u) => `🌐 ${siteName(u.replace(/…$/, ""))} link`)
    .replace(/\b([\w-]+)\.(?=[\w-])/g, "$1·");
}
