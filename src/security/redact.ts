/**
 * Outbound privacy and secret filter.
 * Delegates to the canonical redactor in `src/core/redact.ts` while preserving
 * the legacy `redact(input) -> { text, hits }` API for existing callers.
 * Positions, amounts and prices are intentionally allowed (user preference).
 */
import {
  containsSecret,
  redactPayload,
  redactPlainText,
  redactString,
  redactText,
  redactValue,
  refreshSecretValues,
  replaceJwts,
  type RedactTextResult,
  type RedactValueOptions,
  type RefreshSecretOptions,
} from "../core/redact.ts";

export {
  containsSecret,
  redactPayload,
  redactString,
  redactText,
  redactValue,
  refreshSecretValues,
  type RedactTextResult,
  type RedactValueOptions,
  type RefreshSecretOptions,
};

export interface RedactResult {
  text: string;
  hits: Record<string, number>;
}

const ID_VALUE = String.raw`((?=[A-Z0-9-]*\d)[A-Z0-9][A-Z0-9-]{4,19})`;

/** Per-rule match counters for legacy `hits[ruleName]` tallies when a rule fires. */
const RULE_COUNT_RE: Record<string, RegExp> = {
  "ibkr-account": /\b(?:DU|DF|U|F)\d{7,8}\b/g,
  ssn: /\b\d{3}([- ])\d{2}\1\d{4}\b/g,
  "ssn-labeled": /\b(?:SSN|TIN|ITIN|social security(?: number| no\.?| #)?)\s*[:#]?\s*\d{9}\b/gi,
  "id-document": new RegExp(
    String.raw`\b(?:driver'?s?\s+licen[cs]e(?:\s*(?:no\.?|number|num|#))?|DL(?:\s*(?:no\.?|number|#))?|passport(?:\s*(?:no\.?|number|num|#))?|licen[cs]e\s*(?:no\.?|number|num|#)|ID\s*(?:no\.?|number|#))\s*[:#]?\s*` +
      ID_VALUE +
      String.raw`\b`,
    "gi",
  ),
  "discord-token": /\b[MNO][A-Za-z\d_-]{23,27}\.[\w-]{6}\.[\w-]{27,}\b/g,
  "unrestricted-key": /\bunr_sk_[A-Za-z0-9_-]{16,}\b/g,
  "anthropic-key": /\bsk-ant-[A-Za-z0-9_-]{16,}\b/g,
  "openrouter-key": /\bsk-or-[A-Za-z0-9_-]{16,}\b/g,
  "api-key": /\b(?:sk|rk|pk)[-_][A-Za-z0-9_-]{20,}\b/g,
  "github-token": /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,})\b/g,
  "aws-access-key": /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g,
};

/** Linear, unlike a global regex for `eyJ…`. */
function countJwts(input: string): number {
  const mark = "\n[JWT]\n";
  return replaceJwts(input, mark).split(mark).length - input.split(mark).length;
}

/** `plain`: without the escaped-JSON rule, for a caller that runs more rules and then `redactEscapedText`. */
export function redact(input: string, opts: { plain?: boolean } = {}): RedactResult {
  const res = opts.plain ? redactPlainText(input) : redactText(input);
  const hits: Record<string, number> = {};
  for (const name of res.redacted) {
    const re = RULE_COUNT_RE[name];
    if (name === "jwt") {
      hits[name] = Math.max(1, countJwts(input));
    } else if (re) {
      re.lastIndex = 0;
      const matches = input.match(re);
      hits[name] = Math.max(1, matches ? matches.length : 1);
    } else {
      hits[name] = 1;
    }
  }
  return { text: res.text, hits };
}
