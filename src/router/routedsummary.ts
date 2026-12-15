/**
 * Card routed-rows-short (owner 2026-11-14, msg 1450000000775946240): the Master queue "📨 Routed:" rows show a
 * 3-6 word summary of the owner's message, made by Claude Haiku on OMP's subscription credential (the same route as
 * src/claudejudge.ts; never OpenRouter). The summary is cached per owner message id in the fm-clean ledger.
 * Card mq-routed-title-half (owner 2026-11-23, msg 1450000001056964608): cut link text length in half (max 30 chars;
 * fallback prefix ≤20 chars) so Routed rows fit on one line on mobile screens. A URL is never a masked-link label.
 */
import { CLAUDE_ENDPOINT, CLAUDE_MODEL } from "./claudejudge.ts";
/** Max length of a Master queue Routed link label (half of the original 60-char cap). */
export const ROUTED_LABEL_MAX = 30;
/** Max length of a model-free fallback Routed link label (half of the original 40-char cap). */
export const ROUTED_FALLBACK_MAX = 20;
const URL_RE = /<?https?:\/\/[^\s>]+>?/gi;
const OAUTH_SYSTEM = "You are Claude Code, Anthropic's official CLI for Claude.";

/** Owner text without a "from <user>:" prefix or a routing header. */
export function routedSource(text: string): string {
  return text.replace(/^\s*from\s+[^\s:]{1,40}:\s*/i, "").trim();
}

/** "Instagram" for https://www.instagram.com/reel/…; "" when no URL. */
export function siteName(url: string): string {
  const host = /https?:\/\/([^/\s>]+)/i.exec(url)?.[1]?.toLowerCase().replace(/^(www|m|mobile)\./, "") ?? "";
  if (!host) return "";
  const known: Record<string, string> = { "youtu.be": "YouTube", "x.com": "X", "twitter.com": "X", "github.com": "GitHub", "gitlab.com": "GitLab", "tiktok.com": "TikTok", "instagram.com": "Instagram", "youtube.com": "YouTube", "discord.com": "Discord", "reddit.com": "Reddit" };
  if (known[host]) return known[host];
  const base = host.split(".").slice(-2, -1)[0] ?? host;
  return base.charAt(0).toUpperCase() + base.slice(1);
}

/** What kind of page a link is ("reel", "video", "post"), from its path. */
function linkKind(url: string): string {
  const p = /https?:\/\/[^/\s]+(\/[^\s>?#]*)?/i.exec(url)?.[1] ?? "";
  if (/\/reels?\//i.test(p)) return "reel";
  if (/\/shorts\/|\/watch|youtu\.be/i.test(url)) return "video";
  if (/\/status\//i.test(p)) return "post";
  if (/\/(pull|merge_requests)\//i.test(p)) return "PR";
  if (/\/issues\//i.test(p)) return "issue";
  if (/\/p\//i.test(p)) return "post";
  return "link";
}

/** Safe masked-link label: no URL (Discord refuses it), no markdown that breaks the link, [ ] escaped. */
export function safeLabel(s: string, max = ROUTED_LABEL_MAX): string {
  let one = (s.split("\n").find((l) => l.trim()) ?? "")
    .replace(URL_RE, (u) => `${siteName(u)} ${linkKind(u)}`.trim())
    .replace(/[()<>*_`~|\\]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^[\p{Extended_Pictographic}\p{Emoji_Modifier}\uFE0F\u200D\u20E3\s]+/u, "");
  if (one.length > max) one = `${one.slice(0, max - 1).trimEnd()}…`;
  return one.replace(/([[\]])/g, "\\$1");
}

/** Model-free row text: "<Site> link: <kind>" for a link-only message, else a cleaned ≤20-char prefix. */
export function routedFallbackTitle(text: string): string {
  const src = routedSource(text);
  const urls = src.match(URL_RE) ?? [];
  const u = urls[0];
  if (u && !src.replace(URL_RE, "").trim()) return safeLabel(`${siteName(u) || "Web"} link: ${linkKind(u)}`, ROUTED_LABEL_MAX);
  return safeLabel(src, ROUTED_FALLBACK_MAX);
}

export type SummarizeOpts = { keyFn: () => Promise<string>; fetchFn?: typeof fetch; timeoutMs?: number; model?: string };

/** 3-6 word summary from Claude Haiku, or null on any failure (caller falls back). */
export async function summarizeRouted(text: string, o: SummarizeOpts): Promise<string | null> {
  const src = routedSource(text).slice(0, 2000);
  if (!src) return null;
  try {
    const k = await o.keyFn();
    if (!k) return null;
    const oauth = !k.startsWith("sk-ant-api");
    const system = "Summarize the user's message as a 2-4 word title (max 30 chars) for a task list. Plain words only: no URL, no quotes, no markdown, no emoji, no trailing period. For a message that is only a link, write '<Site> link: <what it is>', for example 'Instagram link: reel'. Reply with the title only.";
    const res = await (o.fetchFn ?? fetch)(CLAUDE_ENDPOINT, {
      method: "POST",
      signal: AbortSignal.timeout(o.timeoutMs ?? 8_000),
      headers: {
        "Content-Type": "application/json",
        "anthropic-version": "2023-06-01",
        ...(oauth ? { Authorization: `Bearer ${k}`, "anthropic-beta": "oauth-2025-04-20" } : { "x-api-key": k }),
      },
      body: JSON.stringify({
        model: o.model ?? CLAUDE_MODEL,
        max_tokens: 30,
        temperature: 0,
        system: oauth ? [{ type: "text", text: OAUTH_SYSTEM }, { type: "text", text: system }] : system,
        messages: [{ role: "user", content: src }],
      }),
    });
    if (!res.ok) return null;
    const j = (await res.json()) as { content?: { type?: string; text?: string }[] };
    const out = (j.content ?? []).filter((c) => c.type === "text").map((c) => c.text ?? "").join(" ").replace(/["'`.]+$/g, "").trim();
    const words = out.split(/\s+/).filter(Boolean);
    if (!words.length || words.length > 10) return null;
    const label = safeLabel(out, ROUTED_LABEL_MAX);
    return label || null;
  } catch {
    return null;
  }
}
