/**
 * Card ask-no-developer-detail (owner 2026-12-29,
 * https://discord.com/channels/1450000000033554432/1450000000297795584/1450000001749024768): the owner answers questions about
 * business workflows and end results, not about developer details. This file finds the one kind of question that the hard-gate
 * words (decider.ts GATE_WORDS: "delete") keep with him by mistake: the cleanup of test leftovers (files, containers,
 * processes of a test) and test runs. Everything else stays an owner menu.
 *
 * It reads no free text. Each sentence must have one of the fixed forms in dev-detail.json, and one sentence of another form
 * keeps the menu. Two reviews showed that a list of known words is not enough ("delete the listings except tests").
 *
 * scripts/mc_dev_detail.py reads the same dev-detail.json and does the same steps; test/fixtures/dev-detail.json holds the
 * cases that both must agree on.
 */
import forms from "./dev-detail.json";

/** Every rig access menu of our own code starts with this: scripts/mc_releasable.py decides those with more facts. */
export const DEV_OWN_MENU = /🔓 May this job go ahead\?/;

const parts: Record<string, string> = forms.parts;
const expand = (s: string): string => (/\{[a-z]+\}/.test(s) ? expand(s.replace(/\{([a-z]+)\}/g, (_, n: string) => `(?:${parts[n]!})`)) : s);
const oneOf = (list: string[]) => new RegExp(`^(?:${list.map((x) => `(?:${expand(x)})`).join("|")})$`);
const WORK = oneOf(forms.work);
const NAMED = oneOf(forms.named);
const CONTEXT = oneOf(forms.context);
const PROJECT = new RegExp(`\\b(?:${forms.projects.join("|")})\\b`, "g");
const REAL = new RegExp(forms.real);

const PATH = /(?<![\w\/~.}$-])(?:~|\$home|\$\{home\}|\/[a-z][\w.-]*)(?:\/[\w.@+*$-]+)+\/?/g;
const FILE = /(?<![\w\/.-])[\w-]+\.(?:env|pw|json|log|txt|py|ts|js|sh|png)\b/g;
const NAME = /(?<![\w\/.-])[a-z0-9]+(?:[-_][a-z0-9]+)+(?![\w\/-])/g;
const isTest = (s: string) => s.split(/[-_.]/).some((x) => /^(?:e2e|tests?)$/.test(x));
/** Where the leftovers of a test can be: /tmp and the folders of our projects. The state of the Discord bot and the dashboard is live. */
const PLACE = new RegExp(`^(?:/tmp/|~/\\.(?:config|cache|local/share|local/state)/(?:${forms.projects.map((p) => p.replace(/ /g, "-")).join("|")})/)`);
const GUARDED = /^~\/\.(?:config|local\/(?:share|state))\/(?:omp-|mc-)/;
/** "🚫 Delete ...": the opposite. */
const NOT_THIS = /[❌🚫⛔🛑✋]/u;
const REPORT = /^~\/documents\/reports\/([\w.-]+)\/(?:(clean-?up\.sh)|[a-z]+\.md)$/;

const home = (p: string) => p.replace(/^(?:\$home|\$\{home\}|\/home\/[\w.-]+)(?=\/|$)/, "~").replace(/\/+$/, "").replace(/(?<![./])\.$/, "");
const testPath = (p: string): boolean => PLACE.test(p) && !GUARDED.test(p) && !/(?:^|\/)\.\.?(?:\/|$)|[$*]/.test(p) && p.split("/").slice(1).some(isTest);

/**
 * True when `text` asks only for the cleanup of test leftovers or a test run. `gate`: does this text name a hard gate
 * other than a deletion (decider.ts)? The caller gives it, so this file needs no import from there.
 */
export function isDevDetail(text: string, gate: (part: string) => boolean): boolean {
  if (NOT_THIS.test(text)) return false;
  const plain = text.normalize("NFKC").toLowerCase().replace(/[\p{Cf}\p{So}\p{Mn}]/gu, "").replace(/[`"“”«»]|\*\*/g, "");
  const tests = [...plain.matchAll(PATH)].map((m) => home(m[0])).filter(testPath);
  const kind = (raw: string): string => {
    const p = home(raw);
    const end = raw.endsWith(".") && !p.endsWith(".") ? "." : "";
    const report = p.match(REPORT);
    if (testPath(p)) return (/\.[a-z0-9]{1,5}$/.test(p) ? "testfile" : "testdir") + end;
    if (report && isTest(report[1]!)) return (report[2] ? "testscript" : "testreport") + end;
    return (tests.some((t) => t.startsWith(`${p}/`)) ? "parentdir" : "otherpath") + end;
  };
  let found = false;
  for (const raw of plain.split(/(?<=[.!?;])\s+|\n+/)) {
    const s = raw
      .replace(PATH, kind)
      .replace(/\bsudo(?: -n)?(?: for)? docker\b|\bdocker needs sudo\b/g, "docker")
      .replace(/\bdocker rm\b/g, "rm")
      .replace(PROJECT, "project")
      .replace(FILE, (m) => (m.endsWith(".json") ? "jsonfile" : "filename"))
      .replace(NAME, (m) => (isTest(m) && !/^(?:non|un)[-_]/.test(m) ? "testid" : m))
      .replace(/\s+/g, " ")
      .trim()
      .replace(/[.!?;]$/, "");
    if (!s || CONTEXT.test(s)) continue;
    const work = WORK.test(s);
    // Names and paths must hold no gate word and no real data ("arm-e2e", "customer-test").
    const said = raw.replace(/\bsudo(?: -n)? docker\b|\bdocker needs sudo\b/g, "docker");
    if (!(work || NAMED.test(s)) || [said, said.replace(/[-_./]+/g, " ")].some((x) => gate(x) || REAL.test(x))) return false;
    found ||= work;
  }
  return found;
}
