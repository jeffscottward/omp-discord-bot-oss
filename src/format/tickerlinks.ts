/**
 * Ticker links in trading alerts (owner 2026-10-22): each stock symbol in a market alert links to
 * its Vertex Research chart page, `<vertexAppUrl>/charts?symbol=<TICKER>` (contract shared with the
 * Vertex card vertex-symbol-deeplink).
 *
 * A token is a ticker only when the same message shows it as "<TICKER> $<price>" at the start of a
 * line, or in the comma list after "Check stops/sizing for". Other uppercase words (Portfolio,
 * ALERT, Next, RSP in prose) stay plain. Code blocks and existing links are never changed.
 */

const TICKER = "[A-Z]{1,5}(?:\\.[A-Z])?";
const PRICE_LINE = new RegExp(`^(\\s*)(${TICKER})(?=(?: [A-F][+-]?)? \\$\\d)`, "gm");
const STOPS_LIST = new RegExp(`(Check stops/sizing for )((?:${TICKER})(?:, ${TICKER})*)`, "g");

export function tickerUrl(base: string, t: string): string {
  return `${base.replace(/\/+$/, "")}/charts?symbol=${encodeURIComponent(t)}`;
}

function linkProse(text: string, base: string): string {
  const link = (t: string) => `[${t}](<${tickerUrl(base, t)}>)`;
  return text
    .replace(PRICE_LINE, (_m, ws: string, t: string) => ws + link(t))
    .replace(STOPS_LIST, (_m, lead: string, list: string) => lead + list.split(", ").map(link).join(", "));
}

/** Link tickers outside fenced/inline code. Empty `base`: text unchanged. */
export function linkTickers(text: string, base: string): string {
  if (!base) return text;
  // Split on fenced blocks and inline code; only even parts are prose.
  const parts = text.split(/(```[\s\S]*?```|`[^`\n]*`)/);
  return parts.map((p, i) => (i % 2 ? p : linkProse(p, base))).join("");
}
