/** Gmail API message → plain fields (card personal-email-feed). Pure. */

export interface GmailPart {
  mimeType?: string;
  filename?: string;
  headers?: { name: string; value: string }[];
  body?: { data?: string; size?: number };
  parts?: GmailPart[];
}

export interface GmailMessage {
  id: string;
  threadId: string;
  labelIds?: string[];
  snippet?: string;
  internalDate?: string;
  payload?: GmailPart;
}

export interface ParsedMail {
  id: string;
  threadId: string;
  labels: string[];
  fromName: string;
  fromAddr: string;
  fromDomain: string;
  replyTo: string;
  subject: string;
  messageId: string | null;
  body: string;
  snippet: string;
  hasUnsubscribe: boolean;
  hasCalendarPart: boolean;
  internalDate: number;
}

function header(p: GmailPart | undefined, name: string): string {
  const h = p?.headers?.find((x) => x.name.toLowerCase() === name.toLowerCase());
  return h?.value ?? "";
}

/** "Name <a@b.c>" | "a@b.c" → name and address (first address only). */
export function parseAddress(v: string): { name: string; addr: string } {
  const m = /^\s*"?([^"<]*?)"?\s*<([^>]+)>/.exec(v);
  if (m) return { name: m[1]!.trim(), addr: m[2]!.trim().toLowerCase() };
  const a = /[^\s,<>"]+@[^\s,<>"]+/.exec(v);
  return { name: "", addr: (a?.[0] ?? "").toLowerCase() };
}

export function decodeB64Url(data: string): string {
  return Buffer.from(data.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");
}

export function htmlToText(html: string): string {
  return html
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, " ")
    .replace(/<br\s*\/?>|<\/p>|<\/div>|<\/tr>|<\/li>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/[ \t]+/g, " ")
    .replace(/\n\s*\n+/g, "\n\n")
    .trim();
}

function walk(p: GmailPart | undefined, out: { plain: string[]; html: string[]; calendar: boolean }): void {
  if (!p) return;
  const t = (p.mimeType ?? "").toLowerCase();
  if (t === "text/calendar" || /\.ics$/i.test(p.filename ?? "")) out.calendar = true;
  if (p.body?.data && !p.filename) {
    if (t === "text/plain") out.plain.push(decodeB64Url(p.body.data));
    else if (t === "text/html") out.html.push(decodeB64Url(p.body.data));
  }
  for (const c of p.parts ?? []) walk(c, out);
}

export function parseMessage(m: GmailMessage): ParsedMail {
  const out = { plain: [] as string[], html: [] as string[], calendar: false };
  walk(m.payload, out);
  const from = parseAddress(header(m.payload, "From"));
  const rt = parseAddress(header(m.payload, "Reply-To"));
  const mid = header(m.payload, "Message-ID") || header(m.payload, "Message-Id");
  return {
    id: m.id,
    threadId: m.threadId,
    labels: m.labelIds ?? [],
    fromName: from.name,
    fromAddr: from.addr,
    fromDomain: from.addr.split("@")[1] ?? "",
    replyTo: rt.addr || from.addr,
    subject: header(m.payload, "Subject"),
    messageId: mid.trim() || null,
    body: out.plain.length ? out.plain.join("\n") : htmlToText(out.html.join("\n")),
    snippet: m.snippet ?? "",
    hasUnsubscribe: !!header(m.payload, "List-Unsubscribe"),
    hasCalendarPart: out.calendar,
    internalDate: Number(m.internalDate ?? 0),
  };
}
