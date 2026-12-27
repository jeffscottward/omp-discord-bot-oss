/**
 * Mail redaction for the personal feed (card personal-email-feed). Runs before the model call and again on
 * every field rendered to Discord. Pattern-based and fixture-tested (test/pfeed-units.test.ts): it is a
 * best-effort rule, not a proof for every format.
 */
import { redactEscapedText } from "../core/redact.ts";
import { redact } from "../security/redact";

export interface MailRedaction {
  text: string;
  hits: Record<string, number>;
}

const KEYWORD_LINE = /\b(?:password|passcode|pin|one[- ]time|verification code|security code|otp|login code|sign[- ]?in code|auth(?:entication)? code|recovery code)\b/i;

const RULES: { name: string; re: RegExp; to: string }[] = [
  { name: "url", re: /\b(?:https?:\/\/|www\.)[^\s<>()"']+/gi, to: "‹URL›" },
  { name: "email", re: /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, to: "‹EMAIL›" },
  { name: "ssn", re: /\b\d{3}[-\s.]\d{2}[-\s.]\d{4}\b/g, to: "‹NUM›" },
  { name: "card", re: /\b\d(?:[ -]?\d){12,18}\b/g, to: "‹NUM›" },
  { name: "iban", re: /\b[A-Z]{2}\d{2}(?:\s?[A-Z0-9]{4}){3,7}\b/g, to: "‹NUM›" },
];

/** Digit runs of 4+ (also with letters mixed in, e.g. codes like 4F7K92), unless they are a currency amount. */
const NUMBERISH = /(?<![$€£\d.,])\b(?=[A-Z0-9-]*\d[A-Z0-9-]*\d[A-Z0-9-]*\d[A-Z0-9-]*\d)[A-Z0-9][A-Z0-9-]{3,}\b/gi;

function bump(h: Record<string, number>, k: string, n = 1): void {
  h[k] = (h[k] ?? 0) + n;
}

export function redactMail(input: string): MailRedaction {
  const base = redact(input, { plain: true });
  const hits: Record<string, number> = { ...base.hits };
  let text = base.text;
  for (const r of RULES) {
    text = text.replace(r.re, () => {
      bump(hits, r.name);
      return r.to;
    });
  }
  text = text
    .split("\n")
    .map((line) => {
      if (!KEYWORD_LINE.test(line)) return line;
      bump(hits, "keyword-line");
      return "‹REDACTED›";
    })
    .join("\n");
  text = text.replace(NUMBERISH, (m) => {
    if (/^\d{4}$/.test(m) && +m >= 1900 && +m <= 2099) return m; // years stay readable
    bump(hits, "number");
    return "‹NUM›";
  });
  const safe = redactEscapedText(text);
  if (safe !== text) hits["kv-secret"] ??= 1;
  return { text: safe, hits };
}

export interface MailParts {
  fromName: string;
  fromDomain: string;
  labels: string[];
  subject: string;
  body: string;
}

/** The only text a model ever sees for one mail. */
export function buildEnvelope(m: MailParts, bodyMax = 1500): string {
  const lines = [
    `From: ${m.fromName || "(no name)"} (${m.fromDomain})`,
    `Labels: ${m.labels.join(", ")}`,
    `Subject: ${m.subject}`,
    "",
    m.body.replace(/\s+\n/g, "\n").replace(/\n{3,}/g, "\n\n").slice(0, bodyMax),
  ];
  return redactMail(lines.join("\n")).text;
}

/** Text for a Discord field: redacted again, no links, no mentions, no code ticks, cut to `max`. */
export function safeField(text: string, max: number): string {
  let t = redactMail(text).text;
  t = t.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/[`]/g, "'").replace(/@(everyone|here)/gi, "@\u200b$1").replace(/<[@#&!][^>]*>/g, "");
  t = t.replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

const SECRET_SUBJECT =
  /\b(?:verification code|security code|your code|one[- ]time (?:code|pass(?:code|word))|sign[- ]?in code|login code|confirmation code|reset your password|password reset|confirm your (?:email|account)|verify your (?:email|account|identity)|magic link)\b/i;

/** Login-code and account-security mail: dropped before the model, only counted. */
export function isSecretMail(subject: string, snippet: string, fromDomain: string, secretSenders: string[]): boolean {
  const d = fromDomain.toLowerCase();
  if (secretSenders.some((s) => d === s || d.endsWith(`.${s}`))) return true;
  return SECRET_SUBJECT.test(subject) || SECRET_SUBJECT.test(snippet.slice(0, 300)) || /\b(?:your|the) code is\b/i.test(`${subject} ${snippet.slice(0, 300)}`);
}
