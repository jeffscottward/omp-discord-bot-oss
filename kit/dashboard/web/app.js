"use strict";
// Chief dashboard v3. Data: items.json (agents edit), changes.json + reports.json (build-index.py), running.json (build-running.py).
// States (owner 2026-10-18, final): waiting = owner action (hoisted everywhere), open = ONLY unanswered owner questions,
// partial = in progress (answered/accepted, queued), running = a live job works on it now (field `job`).
// Deep links (deeplink-contract.md): ?item= ?tab= ?since= ?q= ?report= ?svc= ?why= ?receipt=, kept in sync with the address bar.
const E = {waiting:"✍️ Needs you", open:"⚠️ Open", running:"⚙️ Running", partial:"🔧 In progress", blocked:"🔐 Blocked", planned:"🗺️ Planned", backlog:"🗃️ Backlog", done:"✅ Done"};
const TAB2F = {needs:"waiting", open:"open", progress:"partial", scheduled:"scheduled", done:"done", all:"all", blocked:"blocked", planned:"planned", backlog:"backlog"};
const F2TAB = Object.fromEntries(Object.entries(TAB2F).map(([k, v]) => [v, k]));
const KIND = {html:"🌐 Page", pdf:"📕 PDF", audio:"🎧 Audio", video:"🎬 Video", md:"📝 Notes"};
const $ = id => document.getElementById(id);
const m0 = location.pathname.match(/^(.*)\/(?:firstmate|chief)\//);
const BASE = m0 ? m0[1] : "";               // "/reports" through tailscale serve, "" on 127.0.0.1:8790
const ROOT = location.origin + BASE + "/";
let STARTN = 0, FORCEN = 0, D = null, R = [], C = {}, RUN = null, PRS = {}, AUD = {flow: {}, owner: {}}, raw = "", tab = "items", f = "all", rk = "all", rf = "all", openDone = false, openIdle = false;
// PR state (pstack watch-pr tiers, 2026-10-25): prstate.json from mc-prwatch, keyed by card id. Read-only badge; it never changes a card.
const PRT = {conflicts: "🟥 PR has merge conflicts", "ci-failing": "🟥 PR checks failing", "changes-requested": "🟧 PR changes requested", "review-required": "🟨 PR waits for review", draft: "📝 PR is a draft", "ci-pending": "⏳ PR checks running", "no-ci": "⚪ PR has no GitHub checks (CI may run on GitLab)", ready: "🟩 PR ready to merge"};
function prText(p) { return (PRT[p.state] || ("PR " + p.state)) + (p.detail ? " (" + p.detail + ")" : ""); }
let tagF = []; // theme tag filter (cards fm-card-tags, tag-filter-optin, owner 2026-11-06): ?tag=a,b, cards must have ALL chosen tags; works with every state filter and search
const TAG_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
const tagsOf = i => Array.isArray(i.tags) ? i.tags.filter(t => typeof t === "string") : [];
let lastJump = null, curItem = null, curView = null, since = null, byRun = null;
// Card mq-header-deeplinks: ?kind=bot|timer narrows Services to long-running units or timer units;
// ?by=autogrind narrows the card list to the cards autogrind started today (running.json autogrind.cards).
let svcKind = null, agOnly = false;
let svcOpenX = new Set(), svcClosedX = new Set(); // Background-service groups the user opened/closed against the default (failed = open)

const get = (u, type) => window.fetch(u, {cache: "no-cache"}).then(r => { if (!r.ok) throw new Error(r.status + " " + u); return type === "text" ? r.text() : r.json(); }); // no-cache = revalidate (304), card dashboard-perf

// Same id rules as build-index.py (slug of title, -2 suffix on duplicates).
function slug(t) { const s = String(t || "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48).replace(/-+$/g, ""); return s || "item"; }
function itemIds(items) { const seen = new Set(); return items.map(i => { const base = i.id || slug(i.t); let k = base, n = 2; while (seen.has(k)) k = base + "-" + n++; seen.add(k); return k; }); }

// Map "/reports/x" links and reports.json paths to this host's URL.
function hrefOf(p) {
  if (!p) return null;
  if (/^\/reports\//.test(p)) return BASE + p.slice(8);
  if (/^[a-z][a-z0-9+.-]*:/i.test(p) || p.startsWith("/")) return p;
  return BASE + "/" + p;
}
function internal(p) { const h = hrefOf(p); if (!h) return false; try { const u = new URL(h, location.href); return u.origin === location.origin && (u.pathname + "/").startsWith(BASE + "/") && !/\/(?:firstmate|chief)\/(index\.html)?$/.test(u.pathname); } catch (e) { return false; } }
function kindOf(p) { const x = (p.split(/[?#]/)[0].match(/\.([a-z0-9]+)$/i) || [])[1]; return x ? ({pdf:"pdf", mp3:"audio", m4a:"audio", wav:"audio", ogg:"audio", mp4:"video", webm:"video", md:"md", txt:"md", html:"html", png:"img", jpg:"img", jpeg:"img", gif:"img", webp:"img", svg:"img"}[x.toLowerCase()] || "html") : "html"; }
function relKey(p) { const h = hrefOf(p); try { return new URL(h, location.href).pathname.slice(BASE.length + 1).replace(/index\.html$/, ""); } catch (e) { return p; } }

function ago(iso) {
  const t = Date.parse(iso); if (!t) return ""; const s = (Date.now() - t) / 1000;
  // Owner 2026-11-14: one-letter units ("5m", "3h", "2d"), no "ago"; under 90 s "now"; a plain date after 7 days.
  if (s < 90) return "now"; if (s < 3600) return Math.round(s / 60) + "m"; if (s < 86400) return Math.round(s / 3600) + "h";
  if (s < 7 * 86400) return Math.round(s / 86400) + "d"; return new Date(t).toLocaleDateString([], {month: "short", day: "numeric"});
}
function until(iso) {
  const t = Date.parse(iso); if (!t) return ""; let s = Math.round((t - Date.now()) / 60000);
  if (s <= 0) return "⏰ Gate passed " + ago(iso);
  const d = Math.floor(s / 1440), h = Math.floor(s % 1440 / 60), m = s % 60;
  return "⏰ Opens in " + (d ? d + " d " : "") + (d || h ? h + " h " : "") + m + " min · " + new Date(t).toLocaleString([], {weekday: "short", hour: "2-digit", minute: "2-digit", timeZoneName: "short"});
}
const cleared = i => i.s === "done" || (!!i.until && Date.parse(i.until) <= Date.now());
// Card mainblocker-backlog (owner 2026-11-05): a backlog card is parked and blocks nothing, unless it is a gate card
// (field gate true/1/yes or title "Gate: …"; card fm-gate-prefix-id-collision dropped bare id "gate-…"). Same rule as omp-discord-bot src/blockers.ts parked/isGate.
const isGate = i => i.gate === true || i.gate === 1 || (typeof i.gate === "string" && /^(1|true|yes)$/i.test(i.gate.trim())) || /^\s*gate\s*:/i.test(String(i.t || ""));
const parked = i => i.s === "backlog" && !isGate(i);
// 📨 Queued (owner 2026-10-18): the owner responded to a Needs-you / Open card; the Discord bot set `queued` (epoch ms)
// and partial (mc records `queuedFrom`). mc removes both when the agent sets running/done or asks again.
const isQueued = i => i.s === "partial" && +i.queued > 0;
// Owner 2026-10-25 (card needs-you-action-gate): Needs you / Open list a card ONLY when it names a concrete owner
// action (`action`) and is not answered/queued (📨). Same rule as omp-discord-bot src/needsyou.ts hasOwnerAction.
const hasAction = i => String(i.action || "").trim() !== "" && !(+i.queued > 0);
const needsOwnerOld = i => (i.s === "waiting" || i.s === "open" || (i.s === "blocked" && /^https:\/\/discord\.com\/channels\/\d+\/\d+\/\d+$/.test(i.q || i.src || ""))) && hasAction(i); // blocked-question-surfacing: owner-blocked cards too
// Owner 2026-11-08 (card needs-you-state-e2e): ONE needs-you truth. With the bot's live owner-step ids (needsteps.json:
// open ask menus, unexpired Approve requests, secret drops) a card needs the owner only when its q is one of them (or a
// worker's blocked receipt question) — the same gate as the board (src/needsyou.ts) and mc needs/ntfy (kit/bin/mc_steps.py).
// Without the file (old fixture, bot never wrote it) the older rule applies.
let NS = null; // Set of live owner-step message ids, or null = unknown
const MSGQ = /^https:\/\/discord\.com\/channels\/\d+\/\d+\/(\d+)$/;
const liveQ = i => { const m = MSGQ.exec(i.q || ""); return !!m && !!NS && (NS.has(m[1]) || Date.now() - changedMs(i) < 180e3); }; // 3 min: a new menu reaches the list on the bot's next refresh
// Card needsyou-stale-answered (2026-11-26): the receipt src must be a live owner step (like liveQ), and a receipt whose
// step is for Chief/agents or whose owner answer is already recorded is an agent step, never "Needs you".
const AGENT_STEP = /🧾 Receipt blocked(?: \([^)\n]*\))?:\s*(?:Needs|For) (?:FIRSTMATE\b|Chief(?=\s*(?:[:.,;(\[]|to\b|$)|[^\S\n]*\n|\s+[-–—]\s|\s+review\b))(?![\s\S]*🧾 Receipt blocked)/i;
const receiptSrc = i => { const b = [].concat(i.blockedBy || []), m = MSGQ.exec(i.src || ""); return !!m && !!NS && NS.has(m[1]) && String(i.n || "").includes("🧾 Receipt blocked") && !AGENT_STEP.test(String(i.n || "")) && !i.ext && !b.some(x => /^(ext|time):/i.test(String(x))); };
// kit/dashboard/tests/state-semantics-e2e.cjs keeps a copy of the live-menu rule below (needsOwner with NS): change both.
// Card needsyou-catch-all-questions (owner 2026-12-23): NR = the list the bot shows on Needs you (needsteps.json rows). It wins
// over the rule below, and it stays valid while the bot is down, so no question disappears. Rows without a card (menus,
// Approve buttons, secret forms, sign-ins, pane questions) are drawn by stepStrip.
let NR = null, NRC = new Set(), NRAT = 0;
const stepRows = () => (NR || []).filter(r => r.kind !== "card" && (!r.link || /^https:\/\//.test(r.link)));
const needsOwner = i => NR ? (NRC.has(i.id) || changedMs(i) > NRAT && hasAction(i)) && (i.s === "waiting" || i.s === "open" || i.s === "blocked") && !(+i.queued > 0) : !NS ? needsOwnerOld(i) : i.s === "blocked" ? !(+i.queued > 0) && (liveQ(i) || receiptSrc(i)) : (i.s === "waiting" || i.s === "open") && hasAction(i) && liveQ(i);
// A waiting/open card that fails the gate claims the owner with a dead link: shown as 🔧 needs a check, never "Needs you".
const deadAsk = i => !!NS && (i.s === "waiting" || i.s === "open") && !needsOwner(i);
const actionSteps = a => String(a || "").split(/\r?\n/).flatMap(line => { // same rules as omp-discord-bot actionSteps
  let parts = [];
  if (/^\s*1[.)]\s/.test(line)) { let rest = line.replace(/^\s*1[.)]\s*/, ""); for (let n = 2; ; n++) { const m = new RegExp("\\s" + n + "[.)]\\s").exec(rest); if (!m) break; parts.push(rest.slice(0, m.index)); rest = rest.slice(m.index + m[0].length); } parts.push(rest); }
  else { let cur = "", tick = false; for (let k = 0; k < line.length; k++) { const c = line[k]; if (c === "`") tick = !tick; if (!tick && c === ";" && /\s/.test(line[k + 1] || "")) { parts.push(cur); cur = ""; continue; } cur += c; } parts.push(cur); }
  return parts.map(x => x.replace(/^\s*[-*•]\s+/, "").trim()).filter(Boolean);
}).slice(0, 6);
// Owner 2026-10-25 (answered-clears-needs, supersedes 10-18): an answered card leaves Needs you / Open / Blocked at once; it lists under In progress with the 📨 badge.
// 🗓️ Scheduled (owner 2026-10-24): the card's job is a timer/unit that is not running and has a future fire time
// (e.g. a long-dated one-off re-check). Own tab, out of the Queued/In-progress counts.
const isScheduled = i => i.s !== "done" && i.s !== "waiting" && i.s !== "open" && !jobsFor(i).some(j => j.status === "working") && (() => { const us = unitsFor(i); return us.length > 0 && !us.some(u => u.state === "running" || u.state === "failed") && us.some(sched); })();
const nextFire = i => Math.min(...unitsFor(i).map(u => Date.parse(u.next)).filter(t => t > Date.now()));
// Owner 2026-10-24: finished cards older than 12 h are not listed (search and ?item= still find them).
const staleDone = i => i.s === "done" && Date.now() - changedMs(i) > 12 * 3600e3;
function parseIsoGateMs(raw) {
  const s = String(raw || "").trim();
  if (!s) return NaN;
  const validYmd = (y, mo, d) => {
    if (mo < 1 || mo > 12 || d < 1 || d > 31) return false;
    const dt = new Date(Date.UTC(y, mo - 1, d));
    return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
  };
  const dm = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (dm) {
    const y = +dm[1], mo = +dm[2], d = +dm[3];
    return validYmd(y, mo, d) ? Date.UTC(y, mo - 1, d) : NaN;
  }
  const m = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{1,2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(?:[ \t]*(Z|UTC|GMT|ET|EST|EDT|CT|CST|CDT|PT|PST|PDT|[+-]\d{2}:?\d{2}))?$/i.exec(s);
  if (!m) return NaN;
  const y = +m[1], mo = +m[2], d = +m[3], hh = +m[4], mm = +m[5], ss = +(m[6] || 0), tz = (m[7] || "").toUpperCase();
  if (!validYmd(y, mo, d) || hh > 23 || mm > 59 || ss > 59) return NaN;
  const base = Date.UTC(y, mo - 1, d, hh, mm, ss);
  if (!tz) return Date.parse(m[1] + "-" + m[2] + "-" + m[3] + "T" + m[4].padStart(2, "0") + ":" + m[5] + ":" + (m[6] || "00").padStart(2, "0"));
  if (tz === "Z" || tz === "UTC" || tz === "GMT") return base;
  const fixed = {EST: -5, EDT: -4, CST: -6, CDT: -5, PST: -8, PDT: -7};
  if (tz in fixed) return base - fixed[tz] * 36e5;
  const iana = {ET: "America/New_York", CT: "America/Chicago", PT: "America/Los_Angeles"}[tz];
  if (iana) {
    const fmt = new Intl.DateTimeFormat("en-US", {timeZone: iana, year: "numeric", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false});
    const wall = ms => { const p = {}; fmt.formatToParts(new Date(ms)).forEach(x => { if (x.type !== "literal") p[x.type] = +x.value; }); return Date.UTC(p.year, p.month - 1, p.day, p.hour % 24, p.minute, p.second); };
    const est1 = base - (wall(base) - base);
    const res = base - (wall(est1) - est1);
    return wall(res) < base ? est1 : res;
  }
  const om = /^([+-])(\d{2}):?(\d{2})$/.exec(tz);
  if (!om || +om[2] > 23 || +om[3] > 59) return NaN;
  return base - (om[1] === "+" ? 1 : -1) * (+om[2] * 60 + +om[3]) * 6e4;
}
function hasFutureUntil(i) {
  const now = Date.now(), rawUntil = String(i.until || "").trim();
  if (rawUntil) return parseIsoGateMs(rawUntil) > now;
  const n = String(i.n || "");
  for (const m of n.matchAll(/\[waits until ([^\]]+)\]/gi)) {
    if (parseIsoGateMs(m[1].replace(/\s*\([^)]*window\)\s*$/i, "").trim()) > now) return true;
  }
  return false;
}
// Align with Master Queue (card fix-masterqueue-dashboard-count-mismatch): partial cards held by an open blocker,
// active future time gate, or active blocked receipt (with no live job or newer owner answer) belong under 🔐 Blocked,
// not 🔧 In progress.
function isBlockedPartial(i, sch) {
  if (i.s !== "partial" || sch || i.job) return false;
  if (jobsFor(i).some(j => j.status === "working")) return false;
  const n = String(i.n || "").trim();
  if (/^⏹️ Paused:/.test(n)) return false;
  if (i._roots && i._roots.length > 0) return true;
  if (isQueued(i)) return false;
  if (hasFutureUntil(i)) return true;
  const recs = [...n.matchAll(/🧾 Receipt (blocked|done|failed)\b/gi)];
  if (!recs.length || recs[recs.length - 1][1].toLowerCase() !== "blocked") return false;
  if (/^📨 answered\b/i.test(n)) return false;
  if (i._by && i._by.size > 0 && [...i._by].every(cleared)) return false;
  return true;
}
// Effective mutually-exclusive group for pill counts, filters, and state folds:
// owner-blocked cards appear once in ✍️ Needs you (not duplicated in 🔐 Blocked), scheduled units in 🗓️ Scheduled,
// and blocked/time-gated partial cards in 🔐 Blocked.
function effState(i, sch) {
  if (i.s === "blocked" && needsOwner(i)) return "waiting";
  if (i.s !== "done" && sch) return "scheduled";
  if (isBlockedPartial(i, sch)) return "blocked";
  return i.s;
}
const inFilter = (i, k) => !staleDone(i) && inFilterAll(i, k);
function inFilterAll(i, k, sch) {
  if (k === "all") return true;
  if (k === "byyou") return i._track === "owner";
  if (k === "bybot") return i._track === "bot";
  const s = sch === undefined ? isScheduled(i) : sch;
  if (k === "scheduled") return s;
  const es = effState(i, s);
  if (es !== k) return false;
  if ((k === "waiting" || k === "open") && !needsOwner(i)) return false;
  return true;
}
function queuedText(i) { return "📨 Answered " + new Date(+i.queued).toLocaleTimeString([], {hour: "2-digit", minute: "2-digit"}) + "; working"; }
function fmtUpdated(u) { const t = Date.parse(u); return t ? new Date(t).toLocaleString([], {month: "short", day: "numeric", hour: "2-digit", minute: "2-digit"}) : (u || "?"); }
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
// ---------- structured text (owner 2026-11-03, card dash-structured-text): one shared list renderer ----------
// node = string | {t, sub: [nodes]} | null. Each node is its own line; sub-nodes indent under it. leaf(text) may return DOM nodes (links).
function tree(nodes, cls, leaf) {
  const ul = el("div", "stree" + (cls ? " " + cls : ""));
  (nodes || []).filter(Boolean).forEach(n => { const o = typeof n === "string" ? {t: n} : n, li = el("div", "sl"), tx = el("span", "slt");
    if (leaf) tx.append(...leaf(String(o.t))); else tx.textContent = o.t; li.append(tx);
    const sub = (o.sub || []).filter(Boolean); if (sub.length) li.append(tree(sub, null, leaf)); ul.append(li); });
  return ul;
}
// Free text (card notes, receipt summaries) has no array form: split runs on "; ", " · ", " | " and new lines;
// "head: a, b, c" (3+ items) becomes a head line with one sub-line per item. Short 1-2 part text stays one line.
// Split at separators outside (), [] and quotes only, so "(a; b)" stays one piece.
function splitTop(str, re) {
  const out = []; let d = 0, q = false, cur = "";
  for (let k = 0; k < str.length; k++) { const ch = str[k];
    if (ch === '"') q = !q; else if (!q && "([".includes(ch)) d++; else if (!q && ")]".includes(ch)) d = Math.max(0, d - 1);
    let m = null; if (!q && d === 0) { re.lastIndex = k; m = re.exec(str); } if (m && m[0].length) { out.push(cur); cur = ""; k += m[0].length - 1; continue; }
    cur += ch; }
  out.push(cur); return out;
}
function textNodes(s) {
  const str = String(s || "").trim(); if (!str) return [];
  const parts = splitTop(str, /\r?\n|;\s+|\s[·|]\s/y).map(x => x.trim()).filter(Boolean);
  if (parts.length <= 2 && str.length <= 90 && !/\n/.test(str)) return [str];
  return parts.map(x => { const m = x.match(/^([^:,]{1,48}):\s+(.+)$/); const it = m ? splitTop(m[2], /,\s+/y).map(y => y.trim()).filter(Boolean) : [];
    return m && it.length >= 3 && !/^https?$/.test(m[1]) ? {t: m[1] + ":", sub: it} : x; });
}
const textTree = (s, cls, leaf) => tree(textNodes(s), cls, leaf);
// Unslop audit (card unslop-fix-firstmate-dashboard, 2026-11-16): a card shows its note without pane IDs, home paths and the
// mc-spawn line that repeats the title; the full note stays behind "🔎 Details" (data-more). Returns "" when nothing is left.
const PANE_ID = "w[A-Z0-9]{1,3}:[pt][0-9A-Z]{1,5}(?:/(?:w[A-Z0-9]{1,3}:)?[pt][0-9A-Z]{1,5})*"; // Herdr pane/tab IDs ("wB:p2BY", "wT:p9", "wB:tCY/tDR")
const PANE_LBL = "(?:(?:pane|job|tab)[ =])?"; // "pane wB:p2BY", "pane=wB:p2BY"
const PANE_RES = [ // each removes an ID together with its label and brackets
  new RegExp("\\s*[(\\[]" + PANE_LBL + PANE_ID + "[)\\]]", "g"), new RegExp("([(\\[])" + PANE_LBL + PANE_ID + ",\\s*", "g"),
  new RegExp(",\\s*" + PANE_LBL + PANE_ID + "\\b", "g"), new RegExp("(^|\\s)" + PANE_LBL + PANE_ID + "(?=$|[\\s,;:)\\]]|\\.(?:\\s|$))", "g")];
// Home folder paths -> last name ("/home/u/Github/x/report.md" -> "report.md"); a bare home folder -> "~".
const HOME_PATH = /(^|[\s(\["'`:=])(?:~|\/home\/[^/\s]+)\/(?:[^\s)\]"'`]*\/)?([^\s)\]"'`/]+)\/?(?=$|[\s)\]"'`,;:])/g;
const HOME_BARE = /(^|[\s(\["'`:=])(?:~|\/home\/[^/\s]+)\/?(?=$|[\s)\]"'`,;:])/g;
const SPAWN_RE = new RegExp("^(?:fm|mc)-spawn: tab .*? \\(" + PANE_ID + "\\) in (?:worktree )?\\S+(?: \\((?:ws|wt)/[^)\\s]*\\))?(.*)$");
function shortNote(n) {
  let s = String(n || "").trim(); const nl = s.indexOf("\n"), first = nl < 0 ? s : s.slice(0, nl), rest = nl < 0 ? "" : s.slice(nl);
  const sp = first.match(SPAWN_RE);
  if (sp) s = (sp[1].replace(/🧹 tab closed \([^)]*\)/g, "🧹 tab closed").replace(/^\s*[·;|,]\s*/, "").trim() + rest).trim();
  for (let k = 0; k < 5; k++) { const was = s; s = s.replace(PANE_RES[0], "").replace(PANE_RES[1], "$1").replace(PANE_RES[0], "").replace(PANE_RES[2], ""); if (s === was) break; }
  s = s.replace(PANE_RES[3], "$1"); // bare IDs last, so a "(pane X, job Y)" list is removed whole first
  return s.replace(HOME_PATH, "$1$2").replace(HOME_BARE, "$1~").replace(/[ \t]{2,}/g, " ").replace(/ ([.,;:)])/g, "$1").trim();
}
const MORE_N = new Set(); // cards whose full note is open ("🔎 Details")

// ---------- folds (owner 2026-11-02, card dashboard-perf): every grouped list and every counted section folds ----------
// Fold state per view ("<view>|<group>") and the Group-by choice per tab live in localStorage. Only the user's own
// toggles are saved; the default is open, except on a phone a group longer than FOLD_LONG starts folded.
// Search, or a tag filter in Items, shows every group open (not saved). Jumps to a card or row open the folds around it
// (reveal(), saved like a tap).
const LS = (() => { try { const s = window.localStorage, k = "mc.t"; s.setItem(k, "1"); s.removeItem(k); return s; } catch (e) { return null; } })();
const lsGet = (k, d) => { try { const v = LS && (LS.getItem(k) ?? LS.getItem(k.replace(/^mc\./, "fm."))); /* old-name-ok: settings saved before the rename */ return v == null ? d : JSON.parse(v) || d; } catch (e) { return d; } };
const lsSet = (k, v) => { try { if (LS) LS.setItem(k, JSON.stringify(v)); } catch (e) { /* private mode / quota: state stays in memory */ } };
// Unslop audit (card unslop-fix-firstmate-dashboard, 2026-11-16): new Items fold defaults. Folds are saved under a new key;
// on the first load the old "mc.folds" moves over without its Items-view entries, so the new defaults show once everywhere.
const FOLD_K = "mc.folds2";
const FOLD = (() => { let f = lsGet(FOLD_K, null); if (f) return f;
  f = Object.fromEntries(Object.entries(lsGet("mc.folds", {})).filter(([k]) => !k.startsWith("items/"))); lsSet(FOLD_K, f);
  try { if (LS) LS.removeItem("mc.folds"); } catch (e) { /* private mode */ } return f; })(), GBY = lsGet("mc.groupby", {});
// ---------- cached first paint (card dash-mobile-hang, 2026-11-05) ----------
// When the page is hidden or left (and once after the first full load) the drawn view is saved in localStorage. The
// next load of the SAME address paints it at once, before any data arrives, with "cached view" in the status line;
// the first live draw replaces it. The copy is display-only (no handlers): card links work, buttons wait for live data.
const SNAP_K = "mc.snap1", SNAP_MAX = 1.5e6, SNAP_AGE = 3 * 864e5;
let snapOn = false;
(function paintSnap() {
  if (window.mcSnap) { snapOn = true; return; } // v4 painted it already, inline right after the markup (pages/index/snap-paint.js)
  const s = lsGet(SNAP_K, null);
  if (!s || s.v !== 1 || s.path !== location.pathname || s.search !== location.search || location.hash || !(Date.now() - s.at < SNAP_AGE)) return;
  try {
    $("l").innerHTML = s.l; $("s").innerHTML = s.s;
    Object.entries(s.tabs || {}).forEach(([id, t]) => { const x = $(id); if (x) { x.textContent = t; x.classList.toggle("on", id === s.on); } });
    $("u").textContent = "Cached view from " + fmtUpdated(new Date(s.at).toISOString()) + " · updating…";
    snapOn = true; document.documentElement.classList.add("snap");
  } catch (e) { $("l").replaceChildren(); $("s").replaceChildren(); }
})();
function saveSnap() {
  if (!LS || !D || D.partial || snapOn || curView || tab === "logs" || tab === "machines") return;
  const l = $("l").innerHTML; if (l.length > SNAP_MAX) { try { LS.removeItem(SNAP_K); } catch (e) {} return; }
  const tabs = {}; ["t-items", "t-running", "t-reports", "t-map"].forEach(id => { const x = $(id); if (x) tabs[id] = x.textContent; });
  try { LS.setItem(SNAP_K, JSON.stringify({v: 1, at: Date.now(), path: location.pathname, search: location.search, l, s: $("s").innerHTML, tabs, on: "t-" + tab})); }
  catch (e) { try { LS.removeItem(SNAP_K); } catch (e2) { /* private mode */ } } // quota: no stale copy left behind
}
const FOLD_LONG = 6;
const narrow = () => !!(window.matchMedia && matchMedia("(max-width: 700px)").matches);
let foldForce = false; // set while a search or a tag filter is active: all groups open, nothing saved
// pin: true = default open, false = default folded, undefined = by length (phones only).
const foldDefault = (n, pin) => pin === true || (pin !== false && (!narrow() || n <= FOLD_LONG));
const foldOpen = (key, n, pin) => foldForce || (key in FOLD ? FOLD[key] : foldDefault(n, pin));
function setFold(key, open) { FOLD[key] = open; lsSet(FOLD_K, FOLD); }
// A foldable section: <details class="fold"><summary><h2 class="sec">label (n)</h2></summary>…rows</details>.
// rows: array of nodes, or a function returning them (built only when first opened: long lists stay cheap).
function fold(key, label, n, rows, o) {
  o = o || {};
  const d = el("details", "fold" + (o.cls ? " " + o.cls : "")); d.dataset.fold = key;
  const sm = el("summary"); sm.append(el(o.h || "h2", (o.h || "h2") === "h2" ? "sec" : "sgh", label + (n != null ? " (" + n + ")" : ""))); d.append(sm);
  let built = false; const build = () => { if (built) return; built = true; (typeof rows === "function" ? rows() : rows).forEach(x => d.append(x)); };
  d.open = foldOpen(key, n, o.pin); if (d.open || typeof rows !== "function") build();
  d.ontoggle = () => { if (d.open) build(); if (foldForce || !d.isConnected || d.open === foldOpen(key, n, o.pin)) return; setFold(key, d.open); };
  return d;
}
// Group-by select + Collapse all / Expand all for one view. opts: [[value, label], ...] or null (no Group-by).
function foldBar(view, opts, cur, onPick) {
  const b = el("div", "fbar");
  if (opts && opts.length > 1) {
    const lb = el("label", null, "Group by"); const s = el("select"); s.setAttribute("aria-label", "Group by");
    opts.forEach(([v, t]) => { const x = el("option", null, t); x.value = v; if (v === cur) x.selected = true; s.append(x); });
    s.onchange = () => { onPick(s.value); draw(); }; lb.htmlFor = s.id = "gby-" + view.replace(/[^a-z0-9]+/gi, "-"); b.append(lb, s);
  }
  const all = open => () => {
    if (foldForce) return draw(); // search / tag filter: every group is open and nothing is saved
    if (!open) pinId = null; // Collapse all also closes the open card's fold
    $("l").querySelectorAll("details.fold").forEach(d => { if (d.dataset.fold.startsWith(view + "|")) FOLD[d.dataset.fold] = open; });
    $("l").querySelectorAll("details.svg[data-grp]").forEach(d => setSvcOpen(d.dataset.grp, open)); // Running › service accordion (?svc=)
    lsSet(FOLD_K, FOLD); draw();
  };
  const c = el("button", null, "⊟ Collapse all"), e = el("button", null, "⊞ Expand all"); c.type = e.type = "button"; c.onclick = all(false); e.onclick = all(true);
  c.dataset.fbar = "collapse"; e.dataset.fbar = "expand"; c.hidden = e.hidden = foldForce; b.append(c, e);
  return b;
}
const groupBy = (tab, def) => GBY[tab] || def;
function setGroupBy(tab, v) { GBY[tab] = v; lsSet("mc.groupby", GBY); }
// Open every closed fold (and accordion) around a node; user-visible state, so it is saved like a tap.
function reveal(c) { let d; while (c && (d = c.parentElement && c.parentElement.closest("details:not([open])"))) { if (d.dataset.fold) setFold(d.dataset.fold, true); d.open = true; } }

// ---------- model ----------
function index() {
  const items = D.items, ids = itemIds(items), byId = {}, byTitle = {};
  items.forEach((i, n) => { i._id = ids[n]; byId[ids[n]] = i; byTitle[String(i.t).toLowerCase()] = i; i._by = new Set(); i._un = new Set(); });
  // A short first list (D.partial) lacks old done cards: no title-substring guess then (it could pick a wrong card).
  const find = ref => { if (!ref) return null; const r = String(ref); const lo = r.toLowerCase(); return byId[r] || byTitle[lo] || (D.partial ? null : items.find(x => String(x.t).toLowerCase().includes(lo))) || null; };
  items.forEach(i => {
    (Array.isArray(i.blockedBy) ? i.blockedBy : i.blockedBy ? [i.blockedBy] : []).forEach(ref => { const b = find(ref); if (b && b !== i) { i._by.add(b); b._un.add(i); } });
    (Array.isArray(i.blocks) ? i.blocks : i.blocks ? [i.blocks] : []).forEach(ref => { const d = find(ref); if (d && d !== i) { d._by.add(i); i._un.add(d); } });
  });
  D._byId = byId;
  // Dependency tracks (owner 2026-10-23, card blocker-tracks): follow open blockers (cycle-safe) to the root leaves.
  // Leaf class: owner (waiting/open, or blocked with q/src) | bot (running or a job; unit/ci refs) | external (ext:/time:) | unknown.
  const refCls = r => /^(ext|time):/i.test(r) ? "external" : /^(ci|job|unit|agent|pane):/i.test(r) || /\.(timer|service)$/.test(r) ? "bot" : "unknown";
  const leafCls = i => hasAction(i) && (i.s === "waiting" || i.s === "open" || (i.s === "blocked" && (i.q || i.src))) ? "owner" : +i.queued > 0 && i.s !== "done" ? "bot" : i.ext || (i.until && Date.parse(i.until) > Date.now()) ? "external" : i.s === "running" || i.job ? "bot" : "unknown";
  items.forEach(i => {
    i._roots = []; if (i.s === "done") return;
    // Same edges as the chips: blockedBy by id or title, plus reverse `blocks`; unresolved refs stay as non-card leaves.
    const refsOf = x => [...[...x._by].filter(b => !cleared(b) && !parked(b)), ...(Array.isArray(x.blockedBy) ? x.blockedBy : x.blockedBy ? [x.blockedBy] : []).map(String).filter(r => !find(r))];
    const seen = new Set(), walk = (x, chain, path) => refsOf(x).forEach(r => {
      const b = typeof r === "string" ? null : r; r = b ? b._id : r; if (b === i || (b && path.has(b))) { if (!seen.has(r)) { seen.add(r); i._roots.push({cls: "unknown", name: (b ? b.t : r) + " (loop)", chain: [...chain, b ? b.t : r]}); } return; }
      if (!b) { if (!seen.has(r)) { seen.add(r); i._roots.push({cls: refCls(r), name: r, chain: [...chain, r]}); } return; }
      const own = leafCls(b);
      if (refsOf(b).length && own !== "owner" && own !== "external") return walk(b, [...chain, b.t], new Set([...path, b]));
      if (!seen.has(b._id)) { seen.add(b._id); const c = leafCls(b); i._roots.push({cls: c, item: b, name: c === "bot" && b.job ? b.job : b.t, chain: [...chain, c === "owner" ? "your question" : b.t]}); }
    });
    walk(i, [i.t], new Set([i]));
    i._track = !i._roots.length ? "" : i._roots.some(r => r.cls === "owner") ? "owner" : i._roots.some(r => r.cls === "bot") ? "bot" : i._roots[0].cls;
  });
  // Transitive unfinished downstream count over open (unparked, uncleared) blocker edges.
  const rev = new Map();
  items.forEach(b => {
    if (cleared(b) || parked(b)) return;
    const deps = [];
    b._un.forEach(d => { if (d.s !== "done" && !parked(d)) deps.push(d); });
    if (deps.length) rev.set(b, deps);
  });
  items.forEach(c => {
    if (cleared(c) || parked(c)) { c._blocksCount = 0; return; }
    const visited = new Set(), queue = [c];
    while (queue.length) {
      const u = queue.shift(), deps = rev.get(u);
      if (!deps) continue;
      for (const d of deps) if (d !== c && !visited.has(d)) { visited.add(d); queue.push(d); }
    }
    c._blocksCount = visited.size;
  });
}

// ---------- items view ----------
function changedMs(i) {
  if (i.cts) return +i.cts;
  const ch = C[i._id]; if (ch && ch.at && !ch.approx) { const t = Date.parse(ch.at); if (t) return t; }
  const t = Date.parse(String(i.changed || "").replace(" ", "T")); return t || 0;
}
// Card fix-dashboard-false-no-live-job-warning: 30-min active heartbeat window (matches mc-autoclear SILENT_S and mc_coord TTL).
const HEARTBEAT_MS = 30 * 60e3, HEARTBEAT_SKEW_MS = 5 * 60e3;
function nonAutoChangedMs(i) {
  if (Array.isArray(i.hist) && i.hist.length) {
    let best = 0;
    for (const w of i.hist) {
      if (w && w.by !== "autoclear") {
        const t = +w.cts;
        if (Number.isFinite(t) && t > best) best = t;
      }
    }
    return best;
  }
  if (i.by === "autoclear") return 0;
  return changedMs(i);
}
function runningHeartbeat(i, js, now) {
  const ref = now == null ? Date.now() : now;
  // Card dead-channel-e2big-error-guard: a crashed pane with no live working pane never shows "Background active".
  if ((js || []).some(isCrashedJob) && !(js || []).some(j => j.status === "working" && !isCrashedJob(j))) {
    return {ts: 0, live: false, note: ""};
  }
  const valid = v => { const t = Number(v); return Number.isFinite(t) && t > 0 && t <= ref + HEARTBEAT_SKEW_MS ? t : 0; };
  const beatTs = valid(i.beat);
  const st = CO && CO.status && CO.status[i._id];
  const stTs = st ? valid(st.ts) : 0;
  const rhb = RUN && RUN.itemHeartbeats && RUN.itemHeartbeats[i._id];
  const rhbTs = rhb ? valid(rhb.ts) : 0;
  const exited = (js || []).some(j => j.turn === "exited");
  const chTs = exited ? 0 : valid(nonAutoChangedMs(i));
  const ts = Math.max(beatTs, stTs, rhbTs, chTs);
  const live = ts > 0 && ref - ts < HEARTBEAT_MS;
  const noteSrcs = [
    {ts: stTs, note: st && typeof st.line === "string" ? st.line.trim() : ""},
    {ts: beatTs, note: typeof i.beatNote === "string" ? i.beatNote.trim() : ""},
    {ts: rhbTs, note: rhb && typeof rhb.note === "string" ? rhb.note.trim() : ""},
  ].filter(s => s.ts > 0 && ref - s.ts < HEARTBEAT_MS && s.note).sort((a, b) => b.ts - a.ts);
  return {ts, live, note: noteSrcs.length ? noteSrcs[0].note : ""};
}
// ?since= (+ ?by=run:<id>): cards this reply's run changed. Without by, mc-autoclear edits (by: autoclear) are left out.
function writes(i) { const h = Array.isArray(i.hist) && i.hist.length ? i.hist : [{by: i.by, cts: changedMs(i)}]; return h.filter(w => w && +w.cts > since); }
const isNew = i => since != null && writes(i).some(w => byRun ? w.by === byRun : w.by !== "autoclear");
const CODE_MAPS = {vertex: "vertex", "vertex-ui": "vertex", "example-org": "example-org-os", discord: "omp-discord-bot", chief: "omp-discord-bot", dashboard: "omp-discord-bot", infra: "omp-discord-bot"}; // stack -> folder under /reports/code-maps/ (written by scripts/code-maps/refresh.mjs)
// Card parked-card-trace-autostart (owner 2026-11-26): every parked (backlog), blocked or planned card shows a trace:
// why it is parked, what starts it (autogrind / a job / the owner) and where it came from. The hold list comes from
// mc-autogrind's gates.json (running.json autogrind.gates); an owner gate gets a real button to its menu.
const isMsgUrl = u => typeof u === "string" && /^https:\/\/discord\.com\/channels\/(?:\d+|@me)\/\d+\/\d+/.test(u);
const IDLE_RE = "needs check|⏹️ Stopped|Paused|no receipt|Receipt blocked|Turn crashed";
const ISO_OFF_RE = /\[waits for host run outside sandbox\]|--isolate(?:=|\s+)off(?![\w-])|\b(?:needs?|requires?|must\s+run|start(?:ed)?|run(?:ning)?)\s+(?:an?\s+)?(?:unsandboxed|unisolated)\b|\boutside\s+(?:the\s+)?(?:job\s+sandbox|(?:fm|mc)-isolate)\b/i;
const idleWhy = n => { const m = String(n || "").match(new RegExp("\\[([^\\]]*(?:" + IDLE_RE + ")[^\\]]*)\\]", "i")) || String(n || "").match(new RegExp("([^.\\[]*(?:" + IDLE_RE + ")[^.\\]]*)", "i")); return m ? m[1].trim() : "job ended"; };
function parkTrace(i) {
  const noteStr = String(i.n || "");
  const isoOff = ISO_OFF_RE.test(noteStr.replace(/(?<!\w)'[^'\n]{4,}'(?!\w)/g, " "));
  const idleNote = new RegExp(IDLE_RE, "i").test(noteStr);
  const g = RUN && RUN.autogrind && RUN.autogrind.gates ? RUN.autogrind.gates[i.id || i._id] : null;
  const gates = g && Array.isArray(g.gates) ? g.gates : [];
  const hasGate = !!(gates.length || (g && (g.wait || g.start)));
  const idle = i.s === "partial" && (idleNote || isoOff || hasGate) &&
    !(RUN && RUN.itemJobs && RUN.itemJobs[i.id || i._id]); // a partial card with no live job is parked too
  if (!["backlog", "blocked", "planned"].includes(i.s) && !idle) return null;
  const nf = noteStr.match(/Not fixed on the spot \(([a-z-]+)\): ([^\n]{0,140})/);
  const by = [].concat(i.blockedBy || []).map(String).filter(Boolean);
  const why = gates.length ? gates[0][0] : nf ? nf[1] + ": " + nf[2] : by.length ? "blocked by " + by.join(", ") : isoOff ? "waits for host run outside sandbox" : idleNote ? idleWhy(noteStr) : (g && g.wait) ? g.wait : i.s === "backlog" ? "parked; no reason recorded" : "";
  const owner = gates.find(x => x[1] === "owner"), agent = gates.find(x => x[1] === "agent");
  let start;
  if (g && g.start) start = "🤖 autogrind starts it on its next run";
  else if (owner) start = "✍️ owner gate: " + owner[0];
  else if (agent) start = "🔧 a job clears it: " + agent[0];
  else if (gates.length) start = "🤖 autogrind starts it when this clears";
  else if (g && g.wait) start = "🤖 autogrind, waiting: " + g.wait;
  else if (g && g.candidate !== false) start = "🤖 autogrind starts it when a slot is free";
  else if (by.length) start = "▶️ starts when " + by.join(", ") + " is done";
  else if (isGate(i)) start = "⏸️ gate card: cards wait behind it";
  else if (isoOff) start = "Chief starts it outside the sandbox: mc-spawn --isolate service-deploy|off";
  else if (idle) start = "🔧 no live job: mc set " + (i.id || i._id) + " planned lets autogrind restart it";
  else start = "❔ not an autogrind candidate";
  return {why, start, owner: !!owner, errand: !isMsgUrl(i.q) ? String(i.action || "").trim() : "", q: isMsgUrl(i.q) ? i.q : null, place: [i.repo ? "📁 " + String(i.repo).replace(/^\/home\/[^/]+/, "~") : "", i.host ? "🖥️ " + i.host : ""].filter(Boolean).join(" · ")};
}
function traceBox(i) {
  const t = parkTrace(i); if (!t) return null;
  const b = el("div", "m trace"); b.dataset.trace = "1";
  b.append(el("div", null, "🧭 Parked: " + (t.why || "—")), el("div", null, "▶️ Starts: " + t.start));
  if (t.place) b.append(el("div", null, t.place));
  const row = el("div", "chips");
  if (t.owner && t.q) { const x = el("button", "chip needc", "👉 Open the owner menu"); x.type = "button"; x.dataset.open = t.q; row.append(x); }
  // Card owner-gate-false-positives-1127: an owner errand (the owner's own step, no decision) shows that step.
  else if (t.owner && t.errand) row.append(el("span", "chip", "👤 your errand: " + t.errand));
  else if (t.owner) row.append(el("span", "chip", "⚠️ owner step has no menu yet"));
  if (i.foundBy && !String(i.foundBy).includes(":")) { const x = el("button", "chip", "🔗 Found by " + i.foundBy); x.type = "button"; x.dataset.jump = i.foundBy; row.append(x); }
  else if (isMsgUrl(i.src) || isMsgUrl(i.q)) row.append(el("span", "chip", "🔗 Source: tap the card"));
  if (row.childNodes.length) b.append(row);
  return b;
}
function normAnsUrl(u) {
  return String(u || "").trim().replace(/[.,;:)]+$/, "").replace(/tail000000\.ts\.net/g, "example-tailnet.ts.net");
}
function ansLinkLabel(u) {
  if (/\/reports\//.test(u)) return "📄 Open report ↗";
  if (/github\.com\/.*\/pull\/\d+/.test(u)) return "🔗 Open PR ↗";
  if (/gitlab.*\/-\/merge_requests\/\d+/.test(u)) return "🔗 Open MR ↗";
  if (/github\.com\//.test(u)) return "🔗 GitHub ↗";
  if (/discord\.com\/channels\//.test(u)) return "💬 Discord ↗";
  return "🔗 Open link ↗";
}
function cardAnswers(i) {
  if (Array.isArray(i.answers) && i.answers.length) return i.answers.filter(x => x && typeof x === "object");
  const n = String(i.n || "");
  if (i.s !== "done" && !n.includes("🧾 Receipt done")) return [];
  const evM = n.match(/\bEvidence:\s*([\s\S]*?)(?:\.\s*(?:Verified:|🧹)|$)/i);
  if (!evM) return [];
  const evText = evM[1].trim();
  const links = [], artifacts = [];
  const seenL = new Set(), seenA = new Set();
  for (const m of evText.match(/https?:\/\/[^\s<>"')\]]+/g) || []) {
    const u = normAnsUrl(m);
    if (u && !seenL.has(u)) { seenL.add(u); links.push(u); }
  }
  for (const part of evText.split(/[;,]\s*/)) {
    const s = part.trim().replace(/[.,;:)]+$/, "");
    if (!s || /^https?:\/\//i.test(s)) continue;
    if ((s.startsWith("/") || s.startsWith("~/")) && !s.startsWith("//") && !seenA.has(s)) {
      seenA.add(s); artifacts.push(s);
    }
  }
  if (!links.length && !artifacts.length) return [];
  let summary = "";
  const sm = n.match(/🧾 Receipt done(?:\s*\([^)]*\))?:\s*([\s\S]*?)(?:\.\s*Evidence:|\s*Evidence:|$)/i);
  if (sm) summary = sm[1].trim().replace(/\.+$/, "");
  return [{ summary, links, artifacts, _fromNote: true }];
}
function answerBox(i) {
  const raw = cardAnswers(i);
  if (!raw.length) return null;
  const rows = [];
  raw.forEach(a => {
    const summary = typeof a.summary === "string" ? a.summary.trim() : "";
    const links = Array.isArray(a.links) ? a.links.map(normAnsUrl).filter(u => internal(u) || /^https?:\/\//i.test(u)) : [];
    const arts = Array.isArray(a.artifacts) ? a.artifacts.filter(p => typeof p === "string" && p.trim()) : [];
    if (!summary && !links.length && !arts.length) return;
    rows.push({ summary, links, arts });
  });
  if (!rows.length) return null;
  const ab = el("div", "ansblk");
  ab.append(el("div", "anshead", rows.length > 1 ? "✅ ANSWERS & DELIVERABLES (" + rows.length + ")" : "✅ ANSWER & DELIVERABLES"));
  rows.forEach((a, idx) => {
    const row = el("div", "ansitem");
    if (a.summary) {
      const pre = rows.length > 1 ? (idx + 1) + ". " : "";
      row.append(el("div", "anstxt", pre + a.summary));
    }
    if (a.links.length || a.arts.length) {
      const bar = el("div", "anslinks");
      a.links.forEach(u => {
        if (internal(u)) {
          const b = el("button", "ansbtn", "📄 Open report");
          b.type = "button"; b.dataset.view = u; b.dataset.title = i.t; bar.append(b);
        } else {
          const lk = el("a", "ansbtn", ansLinkLabel(u));
          lk.href = u; lk.target = "_blank"; lk.rel = "noopener noreferrer"; lk.dataset.stop = "1"; bar.append(lk);
        }
      });
      a.arts.forEach(p => {
        const base = String(p).split("/").pop() || p;
        const ch = el("span", "anspath", "📎 " + base);
        ch.title = p; bar.append(ch);
      });
      row.append(bar);
    }
    ab.append(row);
  });
  return ab;
}
function card(i) {
  // Owner contract 2026-10-19: a card click ALWAYS opens the Discord message. Other targets (GitHub PR, report) go in `l` as a separate button.
  const isDiscord = u => typeof u === "string" && /^https:\/\/discord\.com\/channels\//.test(u);
  // Contract C1: the card opens a MESSAGE. pstack audit 2026-10-25: message links win over channel-only links (148
  // cards had one in src); a channel-only link is the last resort and the card says so.
  const isMessage = u => typeof u === "string" && /^https:\/\/discord\.com\/channels\/(?:\d+|@me)\/\d+\/\d+/.test(u);
  const msgLink = [i.q, i.src].find(isMessage) || (String(i.n || "").match(/https:\/\/discord\.com\/channels\/\d+\/\d+\/\d+/) || [])[0] /* owner 2026-10-22: fall back to a Discord message named in the note */;
  const link = msgLink || [i.q, i.src].find(isDiscord), chanOnly = !msgLink && !!link; const c = el(link ? "a" : "div", "c" + (i.owner ? " owner" : "") + (i.s === "waiting" && !deadAsk(i) ? " need" : "") + (isQueued(i) ? " queued" : "") + (isNew(i) ? " new" : "")); c.id = "card-" + i._id;
  if (link) c.href = link;
  c.dataset.item = i._id;
  if (chanOnly) c.dataset.chanOnly = "1";
  const es = effState(i, isScheduled(i));
  c.append(el("b", null, i.t), el("div", "m", (deadAsk(i) ? "🔧 Needs a check (no open menu)" : E[es] || E[i.s] || i.s) + " · " + i.area));
  { const ans = answerBox(i); if (ans) c.append(ans); }
  let moreBtn = null;
  if (i.n) { const sn = shortNote(i.n), full = MORE_N.has(i._id);
    if (sn === String(i.n).trim().replace(/[ \t]{2,}/g, " ").replace(/ ([.,;:)])/g, "$1")) c.append(textTree(i.n, "m"));
    else { if (sn) c.append(textTree(sn, "m short")); c.append(textTree(i.n, "m full"));
      moreBtn = el("button", "more-n", full ? "🔎 Less" : "🔎 Details"); moreBtn.type = "button"; moreBtn.dataset.more = "1"; moreBtn.setAttribute("aria-expanded", full ? "true" : "false");
      moreBtn.title = full ? "Hide the full note" : "Show the full note (pane ID, folder path)"; if (full) c.classList.add("full"); } }
  { const tb = traceBox(i); if (tb) c.append(tb); }
  if (needsOwner(i)) { // owner 2026-10-25: a blocked-out action section with dividers and emojis
    const ab = el("div", "actblk"); ab.append(el("div", "actrule", "━━━━━━━━━━━━━━━━━━━━"), el("div", "acthead", "✍️ YOUR ACTION"));
    actionSteps(i.action).forEach((x, n) => ab.append(el("div", "actstep", "👉 " + (n + 1) + ". " + x)));
    if (link) ab.append(el("div", "actlink", "🔗 Tap the card to open the " + (i.s === "open" ? "question menu" : "menu / Approve button")));
    ab.append(el("div", "actrule", "━━━━━━━━━━━━━━━━━━━━")); c.append(ab);
  }
  const meta = el("div", "meta2");
  if (i._blocksCount > 0) meta.append(el("span", "blocks-tag", "⛓️ Blocks " + i._blocksCount));
  if (isQueued(i)) meta.append(el("span", "qtag", queuedText(i)));
  if (isNew(i)) meta.append(el("span", "newtag", "🆕 changed in this reply"));
  if (i.owner) meta.append(el("span", null, "👤 Owner step"));
  if (i.until) meta.append(el("span", null, until(i.until)));
  const pr = PRS[i.id]; if (pr && pr.state) { const t = el("span", "prtag", prText(pr)); if (pr.pr) t.title = pr.pr; meta.append(t); }
  const ch = i.ch ? {at: i.ch} : C[i._id];
  if (ch && ch.at) { const pre = "🕒 " + (ch.new ? "added " : "changed ") + (ch.approx ? "~" : ""), t = el("span", null, pre + ago(ch.at)); t.dataset.ago = ch.at; t.dataset.pre = pre; meta.append(t); } // draw() keeps the text fresh ([data-ago])
  else if (ch && ch.before) meta.append(el("span", null, "🕒 unchanged since before " + fmtUpdated(ch.before)));
  if (AUD.flow[i._id]) { const a = el("span", "audtag", "🧭 Auditor: " + AUD.flow[i._id].why + " → sent to the sweep"); meta.append(a); }
  if (i.auto) { const a = el("span", "auto", "🤖 auto-updated"); a.title = "Changed by mc-autoclear: " + i.auto; meta.append(a); }
  if (moreBtn) meta.append(moreBtn);
  if (meta.childNodes.length) c.append(meta);
  if (tagsOf(i).length) { const tg = el("div", "chips tags"); tagsOf(i).forEach(t => { const x = el("button", "chip tag", "#" + t); x.type = "button"; x.dataset.tag = t; const on = tagF.includes(t); if (on) x.className += " on"; x.setAttribute("aria-pressed", on ? "true" : "false"); x.title = on ? "Remove #" + t + " from the tag filter" : "Add #" + t + " to the tag filter"; tg.append(x); }); c.append(tg); }
  if (i._by.size || i._un.size) {
    const chips = el("div", "chips");
    i._by.forEach(b => { const live = b.s === "waiting" && b.q && !isQueued(b) && (!NS || liveQ(b)); const pk = !cleared(b) && parked(b); const x = el("button", "chip" + (cleared(b) ? " ok" : pk ? " un" : live ? " needc" : ""), (cleared(b) ? "✅ Was blocked by → " : pk ? "🗃️ parked: " : live ? "✍️ Blocked by your step → " : b.s === "waiting" ? "⛔ Owner gate later → " : "⛔ Blocked by → ") + (pk ? b._id : b.t)); x.dataset.jump = b._id; x.type = "button"; chips.append(x); });
    i._un.forEach(d => { const x = el("button", "chip un", "🔓 Unblocks → " + d.t); x.dataset.jump = d._id; x.type = "button"; chips.append(x); });
    c.append(chips);
  }
  if (i._roots && i._roots.length) {
    const tr = el("div", "chips track"); const T = {owner: "⛔ Blocked by you", bot: "⏳ Blocked by bot work", external: "🌐 Waiting on outside", unknown: "❔ Blocker unclear"};
    // Owner 2026-10-31 (card dashboard-autoflow): an "unclear" root says what mc-audit does about it.
    const lbl = r => r.cls !== "unknown" ? T[r.cls] : r.item && AUD.flow[r.item._id] ? "▶️ Blocker restarted by the auditor" : r.item && r.item.s === "backlog" && isGate(r.item) ? "⏸️ Held by a gate card" : r.item && (r.item.s === "planned" || r.item.s === "backlog") ? "🗃️ Waits on a parked card" : AUD.owner[i._id] ? "❔ Blocker unclear (question for you in Chief)" : T.unknown;
    i._roots.forEach(r => { const x = el(r.item ? "button" : "span", "chip" + (r.cls === "owner" ? " needc" : r.cls === "bot" || (r.item && AUD.flow[r.item._id]) ? " job" : ""), lbl(r) + ": " + r.chain.join(" ← ")); if (r.item) { x.type = "button"; x.dataset.jump = r.item._id; } x.title = "Root: " + r.name; tr.append(x); });
    c.append(tr);
  }
  const js = jobsFor(i), us = unitsFor(i);
  if (js.length || us.length || i.s === "running") {
    const chips = el("div", "chips");
    // Card unitheal-watch-chip (owner 2026-11-25) & dead-channel-e2big-error-guard (2026-12-13): compute liveness
    // before rendering job chips so a crashed pane renders red ❌ Crashed (never green ✅ Finished) and a running
    // card never shows contradictory "✅ Finished" alongside "⚠️ No live job found right now".
    const healWatch = i.by === "unitheal" && (i.tags || []).includes("unit-down");
    const hasWorkingJob = js.some(j => j.status === "working" && !isCrashedJob(j));
    const hasCrashedJob = js.some(isCrashedJob);
    const hb = i.s === "running" ? runningHeartbeat(i, js) : null;
    const showNoLiveWarn = i.s === "running" && !healWatch && !hasWorkingJob && !us.some(u => u.state === "running") && !hasCrashedJob && !(hb && hb.live);
    js.forEach(j => {
      const cr = isCrashedJob(j);
      const w = j.status === "working" && !jobIdle(j) && !cr;
      if (cr) {
        const errPart = j.error ? " — " + (j.error.length > 60 ? j.error.slice(0, 59) + "…" : j.error) : "";
        const x = el("button", "chip err", "❌ Crashed: " + jobName(j) + errPart + " →");
        x.type = "button"; x.dataset.job = j.id;
        x.title = "Show this crashed job in ⚙️ Running" + (j.error ? " · " + j.error : "");
        chips.append(x);
      } else {
        const cls = "chip " + (w || jobIdle(j) ? "job" : showNoLiveWarn ? "warn" : "ok");
        const lbl = jobIdle(j) ? "⚠️ Idle " + jobIdle(j) + ": " : w ? "🔄 Working: " : showNoLiveWarn ? "⏹️ Ended: " : "✅ Finished: ";
        const x = el("button", cls, lbl + jobName(j) + " →");
        x.type = "button"; x.dataset.job = j.id; x.title = "Show this job in ⚙️ Running";
        chips.append(x);
      }
    });
    us.forEach(u => { const w = u.state === "running"; const x = el("button", "chip " + (w ? "job" : u.state === "failed" ? "" : "un"), (w ? "🔄 Working: " : u.state === "failed" ? "❌ Failed: " : sched(u) ? "🗓️ Scheduled: " : "⏱️ Queued: ") + u.unit.replace(/\.service$/, "") + (!w && u.next ? (sched(u) ? " · " + whenAbs(u.next) : " · next " + untilShort(u.next)) : "") + " →"); x.type = "button"; x.dataset.svc = svcKey(u); x.title = "Show this " + (u.host === "remotevps" ? "RemoteVPS " : "") + "unit in ⚙️ Running"; chips.append(x); });
    if (i.model) { const neon = /gemini|neon|antigravity/i.test(i.model); chips.append(el("span", "chip", (neon ? "♊ Model: " : "🧠 Model: ") + (i.model === "default" ? "Claude (default)" : i.model.replace(/^.*\//, "")))); } // card autogrind-dual-model-throughput
    if (i.s === "running" && healWatch && !hasWorkingJob) chips.append(el("span", "chip un", "🩹 Self-heal is on it: a network fault is retried at once; a code fault gets a triage run and a fix job at once (trading units: you are asked)"));
    else if (i.s === "running" && !hasWorkingJob && !us.some(u => u.state === "running") && !hasCrashedJob) {
      if (hb && hb.live) {
        const iso = new Date(hb.ts).toISOString(), pre = "💓 Background active · heartbeat ";
        const x = el("span", "chip ok", pre + ago(iso));
        x.dataset.ago = iso; x.dataset.pre = pre;
        x.title = hb.note || "Recent heartbeat or status update within the last 30 min";
        chips.append(x);
      } else {
        chips.append(el("span", "chip", "⚠️ No live job found right now (the auto-check moves it back to 🔧 In progress)"));
      }
    }
    c.append(chips);
  }
  if (link) { const ask = i.q && !isQueued(i) && (!NS || liveQ(i)); c.append(el("span", "go", ask ? "✍️" : "↗"), el("span", "act", chanOnly ? "💬 Open the Discord channel (no message link) →" : ask ? "💬 Answer in Discord →" : isQueued(i) ? "💬 Show your answer in Discord →" : "💬 Show message in Discord →")); }
  else if (i.nosrc) c.append(el("span", "act", "🗂️ No Discord message (from old session)"));
  if (i.l) {
    if (internal(i.l)) { const r = el("button", "rep", "📄 Open report"); r.type = "button"; r.dataset.view = i.l; r.dataset.title = i.t; c.append(r); }
    else { const gh = /^https:\/\/github\.com\//.test(i.l); const r = el("a", "rep", gh ? (/\/pull\/\d+/.test(i.l) ? "🔗 Open the PR on GitHub ↗" : "🔗 Open on GitHub ↗") : "📄 Report ↗"); r.href = i.l; r.dataset.stop = "1"; c.append(r); }
  }
  for (const u of [i.q, i.src]) if (u && !isDiscord(u) && u !== i.l) { const r = el("a", "rep", /github\.com/.test(u) ? "🔗 Open on GitHub ↗" : "🔗 Open link ↗"); r.href = u; r.dataset.stop = "1"; c.append(r); }
  // Card archify-code-maps: a card of a stack that has code maps gets a button to that repo's map index (tailnet only, /reports/code-maps/).
  const cm = Object.prototype.hasOwnProperty.call(CODE_MAPS, i.stack) && CODE_MAPS[i.stack], cmPath = cm && "/reports/code-maps/" + cm + "/index.html";
  if (cmPath && internal(cmPath) && !String(i.l || "").replace(/[?#].*$/, "").endsWith(cmPath)) { const r = el("button", "rep", "🗺️ Code map"); r.type = "button"; r.dataset.view = cmPath; r.dataset.title = "Code map: " + cm; c.append(r); }
  if (i.id) {
    const dw = el("div", "destroy-wrap");
    const db = el("button", "btn-destroy", "🗑️ Destroy");
    db.type = "button";
    db.dataset.destroy = i.id;
    db.dataset.title = i.t || i.id;
    db.title = "Permanently destroy this card";
    dw.append(db);
    c.append(dw);
  }
  return c;
}
// ---------- keyed rendering (card dash-mobile-hang, 2026-11-05) ----------
// The owner's phone froze ("the dashboard isn't even loading"): every 10 s poll rebuilt the whole list (~2100 nodes,
// 0.3-1 s of phone CPU each time). The items view now keeps its nodes: a card node is rebuilt only when its signature
// (its data object plus everything else card() shows) changed, folds are re-used by key, and setKids() inserts, moves
// or removes only the nodes that differ. An unchanged poll touches no DOM; one changed card replaces one node.
// Closed folds hold no rows (built when opened); an open fold shows the first ROWS_MAX rows and a "Show N more" button.
const KEEP = {cards: new Map(), folds: new Map(), misc: new Map()}; // id -> {sig, node}; fold key -> fold; slot -> node
const ROWS_MAX = 30;
const MORE = new Set(); // fold keys the user expanded past ROWS_MAX (this page view only)
let pinId = null; // a card that a jump or deep link must show: its fold opens and renders in full
// Only while that card is the open one (?item=): leaving it (filter, search, tab, Back) or closing its fold releases it.
const pinnedIn = items => !!pinId && pinId === curItem && items.some(i => i._id === pinId);
function setKids(p, kids, from) {
  const want = new Set(kids); // first drop what goes (else every later node would be moved once)
  for (let n = p.childNodes[from || 0]; n;) { const nx = n.nextSibling; if (!want.has(n)) p.removeChild(n); n = nx; }
  let k = from || 0;
  for (const n of kids) { const cur = p.childNodes[k]; if (cur !== n) p.insertBefore(n, cur || null); k++; }
  while (p.childNodes.length > k) p.removeChild(p.lastChild);
}
// Small fresh nodes (strips, the Group-by bar, empty notes): keep the node already shown when it is equal.
function keepEq(slot, fresh) { const old = KEEP.misc.get(slot); if (old && old.isEqualNode(fresh)) return old; KEEP.misc.set(slot, fresh); return fresh; }
let objN = 0; const objV = new WeakMap(); // card object -> version number (the adapter re-uses unchanged card objects)
const verOf = o => { let v = objV.get(o); if (!v) { v = ++objN; objV.set(o, v); } return v; };
// Everything card(i) reads besides the card object itself, as text (time labels included: they change once a minute).
function cardSig(i) {
  const ch = i.ch ? {at: i.ch} : C[i._id], pr = PRS[i.id], fl = AUD.flow[i._id];
  return [verOf(i), isNew(i), ch ? (ch.new ? "n" : "") + (ch.approx ? "~" : "") + (ch.at ? ch.at : "b" + ch.before) : "", i.until ? until(i.until) : "",
    pr ? [pr.state, pr.detail, pr.pr].join("|") : "", fl ? fl.why : "", AUD.owner[i._id] ? 1 : 0, i._blocksCount || 0,
    [...i._by].map(b => [b._id, b.t, cleared(b), b.s].join(":")).join(","), [...i._un].map(d => d._id + ":" + d.t).join(","),
    (i._roots || []).map(r => [r.cls, r.name, r.chain.join("<"), r.item ? r.item._id + ":" + r.item.s + ":" + !!AUD.flow[r.item._id] : ""].join(":")).join(","),
    jobsFor(i).map(j => [j.id, j.status, j.turn || "", j.error || "", j.crashedToShell ? 1 : 0, jobIdle(j), jobName(j)].join(":")).join(","),
    unitsFor(i).map(u => [svcKey(u), u.state, sched(u), u.next ? whenAbs(u.next) + "|" + untilShort(u.next) : ""].join(":")).join(","),
    i.s === "running" ? (() => { const hb = runningHeartbeat(i, jobsFor(i)); return hb.live ? "1:" + hb.ts + ":" + hb.note : "0"; })() : "",
    needsOwner(i) + ":" + deadAsk(i) + ":" + liveQ(i) + ":" + effState(i, isScheduled(i))].join("\u0001"); // Needs-you gate (card needs-you-state-e2e) & effective state (fix-masterqueue-dashboard-count-mismatch)
}
function cardKeep(i) {
  const sig = cardSig(i); let k = KEEP.cards.get(i._id);
  if (!k || k.sig !== sig) { k = {sig, node: card(i)}; KEEP.cards.set(i._id, k); }
  return k.node;
}
// Items-view fold, re-used by key. items: the cards (built into rows only while the fold is open).
function foldKeep(key, label, items, o) {
  let F = KEEP.folds.get(key);
  if (!F) {
    const d = el("details", "fold"); d.dataset.fold = key;
    const sm = el("summary"), h = el("h2", "sec"); sm.append(h); d.append(sm);
    F = {key, d, h, items: [], pin: undefined, more: null, filled: false}; KEEP.folds.set(key, F);
    // The toggle event also fires (later) for an open/close set by foldKeep: fill only a fold that is still empty.
    d.ontoggle = () => {
      if (d.open) { if (!F.filled) { fillFold(F); drawWhy(); } }
      else { emptyFold(F); if (pinnedIn(F.items)) pinId = null; } // closing the open card's fold releases it
      if (foldForce || !d.isConnected || d.open === foldOpen(key, F.items.length, F.pin)) return; setFold(key, d.open);
    };
  }
  const text = label + " (" + items.length + ")"; if (F.h.textContent !== text) F.h.textContent = text;
  F.items = items; F.pin = o.pin;
  const pinned = pinnedIn(items);
  if (pinned && !foldForce && !foldOpen(key, items.length, o.pin)) setFold(key, true); // like reveal(): a jump opens the fold for good (the why panel and Back rely on it)
  const open = pinned || foldOpen(key, items.length, o.pin);
  if (F.d.open !== open) F.d.open = open;
  if (open) fillFold(F); else emptyFold(F);
  return F.d;
}
function fillFold(F) {
  const all = MORE.has(F.key) || pinnedIn(F.items), shown = all ? F.items : F.items.slice(0, ROWS_MAX);
  const kids = shown.map(cardKeep);
  if (shown.length < F.items.length) {
    if (!F.more) { F.more = el("button", "more"); F.more.type = "button"; F.more.onclick = () => { MORE.add(F.key); fillFold(F); drawWhy(); }; }
    const t = "⬇️ Show " + (F.items.length - shown.length) + " more"; if (F.more.textContent !== t) F.more.textContent = t;
    kids.push(F.more);
  }
  setKids(F.d, kids, 1); F.filled = true;
}
function emptyFold(F) { setKids(F.d, [], 1); F.filled = false; }
// Hoisted at the very top of every view (owner rule): the owner's own actions, then cards changed in this reply.
// needsFold: true when drawItems hoists the ✍️ Needs you fold (passed in waitFold) instead of drawing the strip.
// out: an array to collect the nodes in (items view); without it they are appended to #l.
const STEPE = {menu: "❓", approve: "🔐", secret: "🔑", copy: "📋", signin: "🔐", pane: "🖥️"};
function topStrips(needsFold, out, waitFold) {
  const l = $("l"), need = D ? D.items.filter(needsOwner) : [];
  const put = (slot, n) => { if (out) out.push(keepEq(slot, n)); else l.append(n); };
  if (waitFold) { if (out) out.push(waitFold); else l.append(waitFold); }
  else if (need.length && !needsFold) {
    const b = el("div", "strip needs"); b.append(el("b", null, "✍️ Needs you (" + need.length + ")"));
    const chips = el("div", "chips"); need.forEach(i => { const x = el("button", "chip needc", "✍️ " + i.t); x.type = "button"; x.dataset.jump = i._id; chips.append(x); }); b.append(chips); put("needs", b);
  }
  const sr = stepRows(), old = !!NR && Date.now() - NRAT > 600e3;
  if (sr.length || old) { // open questions without a card row, each opens its Discord message
    const b = el("div", "strip needs"); b.id = "stepq";
    b.append(el("b", null, "❓ Open questions (" + sr.length + ")" + (old ? " · list from " + new Date(NRAT).toLocaleTimeString([], {hour: "2-digit", minute: "2-digit"}) + ", the bot is down" : "")));
    const chips = el("div", "chips"); sr.forEach(r => { const x = el(r.link ? "a" : "span", "chip needc", (STEPE[r.kind] || "❓") + " " + r.label); if (r.link) { x.href = r.link; x.target = "_blank"; x.rel = "noopener"; } chips.append(x); }); b.append(chips); put("stepq", b);
  }
  if (STARTN > 0 || FORCEN > 0) { // card start-queue-page + fm-start-split-force-start: right below ✍️ Needs you, still hoisted above the Group-by bar
    const b = el("div", STARTN > 0 ? "strip needs" : "strip since");
    if (STARTN > 0) { const a = el("a", null, "▶️ Ready for you to start (" + STARTN + ")"); a.href = "unblock/start.html"; b.append(a); }
    if (FORCEN > 0) { if (STARTN > 0) b.append(" · "); const fa = el("a", null, "⚠️ Force start (" + FORCEN + ")"); fa.href = "unblock/start.html#force-start"; b.append(fa); }
    put("startq", b);
  }
  if (agOnly && tab === "items") { // card mq-header-deeplinks: say the list is narrowed to today's autogrind starts
    const n = ((RUN && RUN.autogrind && RUN.autogrind.cards) || []).length;
    const b = el("div", "strip since"), h = el("b", null, "🤖 Started by autogrind today (" + n + ")");
    const x = el("button", "rep", "✕ Clear"); x.type = "button"; x.id = "ag-x"; x.onclick = () => { agOnly = false; syncURL(); draw(); }; h.append(x); b.append(h); put("autogrind", b);
  }
  if (false && since != null && D) { // owner 2026-10-19: "Changed in this reply" panel removed
    const ch = D.items.filter(isNew).sort((a, b) => changedMs(b) - changedMs(a));
    const b = el("div", "strip since"); const h = el("b", null, "🆕 Changed in this reply (" + ch.length + ")");
    const x = el("button", "rep", "✕ Clear"); x.type = "button"; x.id = "since-x"; x.onclick = () => { since = null; byRun = null; draw(); }; h.append(x); b.append(h);
    if (!ch.length) b.append(el("div", "m", "No card changed since " + new Date(since).toLocaleString([], {month: "short", day: "numeric", hour: "2-digit", minute: "2-digit"}) + "."));
    const chips = el("div", "chips"); ch.forEach(i => { const y = el("button", "chip un", (E[i.s] || i.s).split(" ")[0] + " " + i.t); y.type = "button"; y.dataset.jump = i._id; chips.append(y); }); b.append(chips); put("since", b);
  }
}
function drawItems(q) {
  const s = $("s"), l = $("l"), sk = [];
  const sc = new Map(), isSch = i => { let v = sc.get(i); if (v === undefined) sc.set(i, v = isScheduled(i)); return v; }; // once per card per draw
  const SCH = "🗓️ Scheduled", order = ["all", ...Object.keys(E)].flatMap(k => k === "partial" ? [k, "scheduled"] : [k]); // "all" first (restored 2026-10-24)
  const live = D.items.filter(i => !staleDone(i));
  order.forEach(k => {
    if (k === "scheduled") { const n = D.items.filter(isSch).length; if (!n) return; const b = el("button", "st" + (f === k ? " on" : ""), SCH + " " + n); b.type = "button"; b.id = "f-scheduled"; b.title = "Timer jobs that wait for a future fire time"; b.onclick = () => { f = k; curItem = null; draw(); }; sk.push(b); return; }
    const n = k === "all" ? live.length : live.filter(i => inFilterAll(i, k, isSch(i))).length, qn = 0; // owner 2026-10-25 + fix-masterqueue-dashboard-count-mismatch: same set as inFilterAll with per-draw isSch cache
    if (!n && !qn && k !== "open" && k !== "waiting") return;
    const b = el("button", "st" + (f === k && k !== "running" ? " on" : ""), (k === "all" ? "All" : E[k]) + " " + n + (qn ? " +" + qn + " 📨" : "")); b.type = "button";
    if (qn) b.title = qn + " queued: you responded; the agent works on it";
    b.onclick = k === "running" ? () => { tab = "running"; rf = "all"; curItem = null; draw(); window.scrollTo(0, 0); } : () => { f = k; curItem = null; draw(); };
    if (k === "running") b.title = "Cards a live job works on now (⚙️ Running tab)";
    sk.push(b);
  });
  // Blocker tracks: separate "blocked by you" (the chain ends at your question) from "blocked by bot work".
  [["byyou", "⛔ Blocked by you", "Cards whose blocker chain ends at your question"], ["bybot", "⏳ Blocked by bot work", "Cards waiting on a running job, CI or timer; no action from you"]].forEach(([k, label, tip]) => {
    const n = D.items.filter(i => inFilter(i, k)).length; if (!n) return;
    const b = el("button", "st" + (f === k ? " on" : ""), label + " " + n); b.type = "button"; b.title = tip; b.id = "f-" + k;
    b.onclick = () => { f = k; curItem = null; draw(); }; sk.push(b);
  });
  // Filter row: replaced only when a button differs (equal buttons have equal handlers: label and id name the filter).
  if (sk.length !== s.children.length || sk.some((b, n) => !b.isEqualNode(s.children[n]))) s.replaceChildren(...sk);
  const ord = Object.keys(E);
  const gm = new Map(), grp = i => { let g = gm.get(i); if (g === undefined) gm.set(i, g = effState(i, isSch(i))); return g; };
  const gi = g => g === "scheduled" ? ord.indexOf("partial") + 0.5 : ord.indexOf(g);
  // The open card (?item= or a jump) is listed even when it is a done card older than 12 h (card dash-mobile-hang).
  const opened = i => i._id === pinId && pinId === curItem && !q && (f === "all" || f === grp(i) || f === i.s);
  // Tag filter bar (card tag-filter-optin, owner 2026-11-06): hidden until a card #tag is tapped; sits at the bottom of the
  // top section. Each tag removes alone; the ✕ on the left clears all and hides the bar. Kept when equal.
  const otb = $("tagbar");
  if (tagF.length) { const tb = el("div", "tagbar"); tb.id = "tagbar"; tb.setAttribute("role", "group"); tb.setAttribute("aria-label", "Tag filter: " + tagF.map(t => "#" + t).join(" and "));
    const cx = el("button", "tbx", "✕"); cx.type = "button"; cx.dataset.tagclear = "1"; cx.title = "Clear all tags"; cx.setAttribute("aria-label", "Clear all tags and hide the tag filter"); tb.append(cx);
    tb.append(el("span", "tbl", tagF.length > 1 ? "Cards with all of:" : "Cards with:"));
    tagF.forEach(t => { const x = el("button", "tbt", "#" + t + " ✕"); x.type = "button"; x.dataset.tagrm = t; x.title = "Remove #" + t; x.setAttribute("aria-label", "Remove tag " + t); tb.append(x); });
    const kt = keepEq("tagbar", tb); if (otb !== kt) { if (otb) otb.remove(); $("q").after(kt); } }
  else if (otb) otb.remove();
  const ag = agOnly ? new Set((RUN && RUN.autogrind && RUN.autogrind.cards) || []) : null;
  const list = D.items.filter(i => (!ag || ag.has(i.id || i._id)) && tagF.every(t => tagsOf(i).includes(t)) && ((q || ag ? inFilterAll(i, f) : inFilter(i, f)) || opened(i)) && (!q || JSON.stringify(i, (k, v) => k[0] === "_" ? undefined : v).toLowerCase().includes(q)))
    .sort((a, b) => gi(grp(a)) - gi(grp(b)) || (grp(a) === "scheduled" && grp(b) === "scheduled" ? nextFire(a) - nextFire(b) : 0) || (b.owner ? 1 : 0) - (a.owner ? 1 : 0));
  const kids = [], needsFold = (f === "all" && !q) || f === "waiting";
  if (!list.length) { topStrips(needsFold, kids, null); kids.push(keepEq("empty", el("div", "empty", tagF.length ? "No cards tagged " + tagF.map(t => "#" + t).join(" + ") + " here." : q ? "No items match." : agOnly && RUN && ag && ag.size === 0 ? "No cards started by autogrind today." : f === "done" && !agOnly ? "No cards finished in the last 12 h." : f === "open" ? "No unanswered questions. ✅" : f === "waiting" ? "Nothing needs you right now. ✅" : f === "scheduled" ? "No scheduled timer jobs. ✅" : "No items match."))); setKids(l, kids); return; }
  // Owner 2026-11-02 (card dashboard-perf): every view is grouped and every group folds; Group by state or stack.
  const gb = groupBy("items", "state"), view = "items/" + f + "/" + gb;
  const bar = keepEq("bar", foldBar(view, [["state", "State"], ["stack", "Stack"]], gb, v => setGroupBy("items", v)));
  const key = gb === "stack" ? (i => i.stack || i.area || "other") : grp;
  const groups = []; const byG = {};
  list.forEach(i => { const g = key(i); if (!byG[g]) { byG[g] = []; groups.push(g); } byG[g].push(i); });
  const cmpBlocked = (a, b) => (b._blocksCount || 0) - (a._blocksCount || 0) || (changedMs(a) || Number.MAX_SAFE_INTEGER) - (changedMs(b) || Number.MAX_SAFE_INTEGER) || String(a.t || a._id).localeCompare(String(b.t || b._id)) || String(a._id).localeCompare(String(b._id));
  groups.forEach(g => { if (f === "byyou" || f === "bybot" || g === "blocked" || (gb === "stack" && f === "blocked")) byG[g].sort(cmpBlocked); });
  if (gb === "stack") groups.sort((a, b) => a.localeCompare(b));
  // Hoist the ✍️ Needs you fold into topStrips so ✍️ Needs you -> ▶️ Ready for you to start stays in one order.
  const waitFold = needsFold && gb === "state" && byG.waiting ? foldKeep(view + "|waiting", E.waiting, byG.waiting, {pin: true}) : null;
  topStrips(needsFold, kids, waitFold);
  const one = groups.length === 1;
  let barIn = false;
  groups.forEach(g => {
    if (waitFold && g === "waiting") return;
    const rows = byG[g], label = gb === "stack" ? "🧱 " + g : g === "scheduled" ? SCH : E[g] || g;
    // Pinned open: what needs you or works now, and a view with one group. Unslop audit (card unslop-fix-firstmate-dashboard,
    // 2026-11-16): every other state group starts folded (was: only Done), so the first load shows the urgent cards only;
    // a group with a card that needs the owner stays open (a tag filter opens every group through foldForce).
    const pin = one || (gb === "state" && (g === "waiting" || g === "open" || g === "running")) || rows.some(needsOwner) ? true : gb === "state" ? false : undefined;
    // Owner rule: the owner's own actions stay hoisted at the very top; the Group-by bar follows them.
    if (!barIn && !(gb === "state" && g === "waiting")) { kids.push(bar); barIn = true; }
    kids.push(foldKeep(view + "|" + g, label, rows, {pin}));
  });
  if (!barIn) kids.push(bar);
  setKids(l, kids);
}

// ---------- reports view ----------
function drawReports(q) {
  const s = $("s"), l = $("l"); s.innerHTML = ""; l.innerHTML = ""; topStrips(false);
  ["all", ...Object.keys(KIND)].forEach(k => {
    const n = k === "all" ? R.length : R.filter(r => r.kind === k).length; if (!n) return;
    const b = el("button", "st" + (rk === k ? " on" : ""), (k === "all" ? "All" : KIND[k]) + " " + n); b.type = "button"; b.onclick = () => { rk = k; draw(); }; s.append(b);
  });
  const users = {}; (D ? D.items : []).forEach(i => { if (i.l && internal(i.l)) (users[relKey(i.l)] = users[relKey(i.l)] || []).push(i); });
  const list = R.filter(r => (rk === "all" || r.kind === rk) && (!q || (r.title + " " + r.path).toLowerCase().includes(q)));
  if (!R.length) { l.append(el("div", "empty", "No report list yet (reports.json missing).")); return; }
  if (!list.length) { l.append(el("div", "empty", "No reports match.")); return; }
  const row = r => {
    const w = el("div", "rw"), b = el("button", "r"); b.type = "button"; b.dataset.view = r.path; b.dataset.title = r.title; w.append(b);
    b.append(el("b", null, (KIND[r.kind] || "📄").split(" ")[0] + " " + r.title),
      tree(["📁 " + r.group, (KIND[r.kind] || r.kind) + " · " + ago(r.mtime) + " · " + (r.size > 1e6 ? (r.size / 1e6).toFixed(1) + " MB" : Math.max(1, Math.round(r.size / 1e3)) + " KB")], "m"));
    const us = users[r.path];
    if (us) { const chips = el("div", "chips rc"); us.forEach(i => { const x = el("button", "chip un", "📋 Item → " + i.t); x.type = "button"; x.dataset.jump = i._id; chips.append(x); }); w.append(chips); }
    return w;
  };
  // Owner 2026-11-02 (card dashboard-perf): Reports fold by file type (PDF / page / notes / media), folder or date.
  const gb = groupBy("reports", "type"), view = "reports/" + gb;
  l.append(foldBar(view, [["type", "File type"], ["folder", "Folder"], ["date", "Date"]], gb, v => setGroupBy("reports", v)));
  const age = r => (Date.now() - Date.parse(r.mtime)) / 864e5;
  const DATES = [["today", "🕒 Today", 1], ["week", "📅 Last 7 days", 7], ["month", "🗓️ Last 30 days", 30], ["older", "🗄️ Older", Infinity]];
  const KORD = ["pdf", "html", "md", "video", "audio"];
  const key = gb === "folder" ? (r => r.group || "other") : gb === "date" ? (r => (DATES.find(([, , d]) => age(r) < d) || DATES[3])[0]) : (r => r.kind || "other");
  const groups = [], byG = {};
  list.forEach(r => { const g = key(r); if (!byG[g]) { byG[g] = []; groups.push(g); } byG[g].push(r); });
  const newest = g => Math.max(...byG[g].map(r => Date.parse(r.mtime) || 0));
  groups.sort(gb === "type" ? (a, b) => (KORD.indexOf(a) + 1 || 99) - (KORD.indexOf(b) + 1 || 99) : gb === "date" ? (a, b) => DATES.findIndex(x => x[0] === a) - DATES.findIndex(x => x[0] === b) : (a, b) => newest(b) - newest(a));
  const label = g => gb === "type" ? KIND[g] || "📄 " + g : gb === "date" ? DATES.find(x => x[0] === g)[1] : "📁 " + g;
  const one = groups.length === 1;
  groups.forEach(g => l.append(fold(view + "|" + g, label(g), byG[g].length, () => byG[g].map(row), {pin: one ? true : undefined})));
}

// ---------- running view (running.json from build-running.py) ----------
const JS = {working: "🔄 Working", crashed: "❌ Crashed", done: "✅ Finished", idle: "💤 Idle", unknown: "❔ Unknown"};
const SS = {running: "🟢 Running", active: "🟢 Active", waiting: "⏱️ Waiting", failed: "❌ Failed", stopped: "⚪ Stopped", off: "🚫 Off", missing: "❔ Missing", unknown: "❔ Unknown"};
// Card dead-channel-e2big-error-guard: crashed panes include stopReason=="error" (status/turn "crashed") and crashedToShell (turn "crashed").
const isCrashedJob = j => !!j && (j.status === "crashed" || j.turn === "crashed");
// Card fm-stalled-job-autoresume: Herdr keeps "working" after OMP's "Stopped waiting · N background jobs still running";
// build-running.py marks that pane turn "stopped". Show how long it sits idle instead of "Working".
const jobIdle = j => { if (j.turn !== "stopped") return ""; const s = (Date.now() - Date.parse(j.active || "")) / 1000; return s > 0 ? (s >= 3600 ? Math.floor(s / 3600) + "h" : Math.floor(s / 60) + "m") : "?"; };
const jobName = j => (j.title || j.tabLabel || j.id);
const jobKey = id => "job-" + String(id).replace(/[^A-Za-z0-9_-]/g, "_");
const recent = (iso, h) => iso && Date.now() - Date.parse(iso) < h * 3600e3;
// Owner 2026-10-24: finished jobs older than 12 h are not listed anywhere (same cutoff as the Discord master queue).
const FIN_H = 12;
// Lookup maps per running.json object (card dash-mobile-hang, 2026-11-05): jobsFor/unitsFor ran for every card on every
// draw (also inside the sort) and rebuilt a map of all jobs/units each time: ~0.6 s of a phone's CPU per redraw.
const runMaps = new WeakMap();
function runMap() {
  let m = runMaps.get(RUN);
  if (!m) { m = {jobs: new Map((RUN.jobs || []).map(j => [j.id, j])), units: new Map((RUN.services || []).map(u => [u.host + ":" + u.unit, u]))}; runMaps.set(RUN, m); }
  return m;
}
function jobsFor(i) {
  if (!RUN || !RUN.itemJobs) return [];
  const byId = runMap().jobs, ids = RUN.itemJobs[i._id]; if (!ids) return [];
  const rank = j => (j.status === "working" && !isCrashedJob(j)) ? 0 : isCrashedJob(j) ? 1 : 2;
  return ids.map(id => byId.get(id)).filter(j => j && (j.status === "working" || isCrashedJob(j) || ((j.status === "done" || j.status === "idle") && recent(j.active, FIN_H))))
    .sort((a, b) => rank(a) - rank(b))
    .filter((j, n, arr) => j.status === "working" || isCrashedJob(j) || arr.findIndex(x => x.status !== "working" && !isCrashedJob(x)) === n);
}
const svcKey = u => "svc-" + u.host + "-" + String(u.unit).replace(/[^A-Za-z0-9_-]/g, "_");
// ---------- service groups (accordion; ?svc=RemoteVPS,Trading,!Maintenance = opened / !closed against the default) ----------
const svcGroup = u => u.host === "remotevps" ? "RemoteVPS" : (u.group || "Other");
const svcGroupLabel = g => g === "RemoteVPS" ? "RemoteVPS (read-only over ssh)" : g;
const svcGroupFailed = g => ((RUN && RUN.services) || []).some(u => svcGroup(u) === g && u.state === "failed");
const svcIsOpen = g => svcOpenX.has(g) || (svcGroupFailed(g) && !svcClosedX.has(g));
function setSvcOpen(g, open) {
  if (open === svcIsOpen(g)) return; // redraws re-fire toggle with the same state: keep the URL order stable
  svcOpenX.delete(g); svcClosedX.delete(g);
  if (open !== svcGroupFailed(g)) (open ? svcOpenX : svcClosedX).add(g);
  syncURL();
}
const svcParam = () => [...svcOpenX].concat([...svcClosedX].map(g => "!" + g)).join(",");
function applySvc(v) {
  svcOpenX = new Set(); svcClosedX = new Set(); if (!v) return;
  const known = [...new Set(((RUN && RUN.services) || []).map(svcGroup))];
  v.split(",").map(s => s.trim()).filter(Boolean).forEach(s => {
    const neg = s[0] === "!", n = (neg ? s.slice(1) : s).trim(); if (!n) return;
    const g = known.find(k => k.toLowerCase() === n.toLowerCase()) || n;
    (neg ? svcClosedX : svcOpenX).add(g);
  });
}
function unitsFor(i) {
  if (!RUN || !RUN.itemUnits) return [];
  const by = runMap().units, ks = RUN.itemUnits[i._id]; if (!ks) return [];
  return ks.map(k => by.get(k)).filter(Boolean);
}
// A unit waiting for a future fire time (not running, not failed).
// Only one-off (transient) timers count; recurring timers like mc-tabwatch stay ⏱️ Queued.
const sched = u => u.state !== "running" && u.state !== "failed" && (u.timerEnabled === "transient" || u.enabled === "transient" || u.oneShot) && Date.parse(u.next) > Date.now();
// Absolute date + time when > 24 h away ("Wed, Nov 11, 10:30 AM"), else "in N h/min".
function whenAbs(iso) { const t = Date.parse(iso); if (!t) return ""; return t - Date.now() > 864e5 ? new Date(t).toLocaleString([], {weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit"}) : untilShort(iso); }
function untilShort(iso) { const t = Date.parse(iso); if (!t) return ""; const m = Math.round((t - Date.now()) / 60000); if (m < 1) return "now"; if (m < 90) return "in " + m + " min"; if (m < 36 * 60) return "in " + Math.round(m / 60) + " h"; return new Date(t).toLocaleString([], {weekday: "short", hour: "2-digit", minute: "2-digit"}); }
function jobCard(j) {
  const cr = isCrashedJob(j);
  const wk = j.status === "working" && !jobIdle(j) && !cr;
  const c = el("div", "c jb" + (cr ? " jerr" : wk ? " jwk" : "")); c.id = jobKey(j.id);
  const t = el("b", null, jobName(j)); if (wk) t.prepend(el("span", "spin")); c.append(t);
  const stateLine = cr
    ? ("❌ Crashed" + (j.error ? " — " + j.error : ""))
    : (jobIdle(j) ? "⚠️ Idle " + jobIdle(j) + " (OMP stopped waiting; nothing will wake it)" : JS[j.status] || j.status);
  c.append(tree([stateLine + (j.tabLabel ? " · tab " + j.tabLabel + (j.tabNumber ? " (#" + j.tabNumber + ")" : "") : ""), j.cwd ? "📁 " + j.cwd : null], "m"));
  if (wk) c.append(el("div", "dni", "⛔ Do not interrupt: the agent is working. Do not type in its pane."));
  const meta = el("div", "meta2");
  if (j.started) meta.append(el("span", null, "🚀 started " + ago(j.started)));
  if (j.active) meta.append(el("span", null, "🕒 last activity " + ago(j.active)));
  meta.append(el("span", null, "🧷 pane " + j.id)); c.append(meta);
  if ((j.tasks || []).length || (j.items || []).length) {
    const chips = el("div", "chips");
    (j.tasks || []).forEach(tk => { if (tk.web && tk.exists) { const x = el("button", "chip un", "📝 Task → " + tk.web); x.type = "button"; x.dataset.view = tk.web; x.dataset.title = tk.web; chips.append(x); } else chips.append(el("span", "chip", "📝 " + tk.path)); });
    (j.items || []).forEach(id => { const it = D && D._byId[id]; if (it) { const x = el("button", "chip un", "📋 Item → " + it.t); x.type = "button"; x.dataset.jump = id; chips.append(x); } });
    c.append(chips);
  }
  return c;
}
function svcRow(s) {
  const c = el("div", "c sv " + s.state); c.id = svcKey(s);
  c.append(el("b", null, (s.badge === "Down" ? "🔴 Down" : (SS[s.state] || s.state) + (s.badge ? " · " + s.badge : "")) + " · " + s.unit.replace(/\.service$/, "")), textTree(s.desc || "", "m"));
  const meta = el("div", "meta2");
  meta.append(el("span", null, s.host === "remotevps" ? "🖥️ RemoteVPS" : "🖥️ rig"));
  if (s.state === "running" && s.since) meta.append(el("span", null, "▶️ up " + (/^\d+[mhd]$/.test(ago(s.since)) ? ago(s.since) : "since " + ago(s.since))));
  else if (s.lastStart) meta.append(el("span", null, "🕒 last run " + ago(s.lastStart) + (s.result && s.result !== "success" ? " (" + s.result + (s.exitStatus && s.exitStatus !== "0" ? ", exit " + s.exitStatus : "") + ")" : "")));
  if (s.next) meta.append(el("span", null, "⏭️ next " + untilShort(s.next)));
  if (s.note) c.append(textTree("ℹ️ " + s.note, "m"));
  c.append(meta);
  if (s.logs) { const lg = el("div", "logs"); lg.append(el("span", null, "📜 Logs: "), el("code", null, s.logs)); c.append(lg); }
  if (s.link) { if (internal(s.link)) { const r = el("button", "rep", "📄 Open report"); r.type = "button"; r.dataset.view = s.link; r.dataset.title = s.unit; c.append(r); } else { const r = el("a", "rep", "↗ Open"); r.href = s.link; r.target = "_blank"; c.append(r); } }
  if ((s.items || []).length) { const chips = el("div", "chips"); s.items.forEach(id => { const it = D && D._byId[id]; if (it) { const x = el("button", "chip un", "📋 Item → " + it.t); x.type = "button"; x.dataset.jump = id; chips.append(x); } }); c.append(chips); }
  return c;
}
// 🤝 Live board: every running job by stack: last status (mc status / mc beat note) and its age, claims with age,
// and the coordinator's split/merge proposal (card field coord). Read-only. A claim with no beat, status or claim
// renewal for 30 min is shown as expired (mc drops it on the next write).
function liveBoard(q, view) {
  const now = Date.now(), st = (CO && CO.status) || {};
  // Same liveness as mc_coord.dead_reason (as far as the page can see): no done/unknown cards; pane activity from
  // running.json counts like a beat.
  const act = {}; ((RUN && RUN.jobsOk && RUN.jobs) || []).forEach(j => (j.items || []).forEach(id => { const t = Date.parse(j.active) || 0; if (t > (act[id] || 0)) act[id] = t; }));
  const claims = ((CO && CO.claims) || []).filter(c => D._byId[c.card] && D._byId[c.card].s !== "done");
  const mins = ts => ts ? Math.max(0, Math.round((now - ts) / 60000)) : null, fmt = m => m == null ? "–" : m < 90 ? m + "m" : m < 2880 ? Math.round(m / 60) + "h" : Math.round(m / 1440) + "d";
  const rows0 = D.items.filter(i => i.s === "running" || claims.some(c => c.card === i._id))
    .filter(i => !q || (i._id + " " + i.t + " " + ((st[i._id] || {}).line || "") + " " + claims.filter(c => c.card === i._id).map(c => c.resource).join(" ")).toLowerCase().includes(q));
  const byStack = {};
  rows0.forEach(i => (byStack[i.stack || "chief"] = byStack[i.stack || "chief"] || []).push(i));
  const rows = [];
  const run = COR && COR.at ? mins(COR.at) : null;
  const incs = COR && COR.stacks ? Object.values(COR.stacks).reduce((n, x) => n + (x.incidents || []).length, 0) : 0;
  rows.push(el("div", "note", "🤝 Coordinator " + (run == null ? "has not run yet" : "ran " + (run < 1 ? "now" : fmt(run)) + (run > 15 ? " ⚠️" : "")) +
    " · " + incs + " open incident" + (incs === 1 ? "" : "s") + ". Jobs: mc board --stack <s> before each step, mc status every 10–15 min, mc claim before shared work."));
  if (!rows0.length) rows.push(el("div", "empty", "No running job on the board."));
  Object.keys(byStack).sort().forEach(sk => {
    const cs = byStack[sk].map(i => {
      const s = st[i._id] || {}, sAge = mins(s.ts || i.beat), mine = claims.filter(c => c.card === i._id);
      const c = el("div", "c jb"); c.id = "board-" + i._id;
      c.append(el("b", null, i.t));
      const lines = ["💬 " + (s.line || i.beatNote || "(no status yet)") + " · " + fmt(sAge) + (sAge != null && sAge > 15 ? " ⚠️ old" : "")];
      const rf = RF && RF.cards && RF.cards[i._id];
      if (rf) lines.push((rf.tool ? "🔧 " + rf.tool : rf.event === "Stop" ? "⏹️ stopped" : "💤 idle") + " · " + fmt(mins(rf.ts)) + (rf.files && rf.files.length ? " · 📝 " + rf.files.slice(0, 3).map(f => f.split("/").pop()).join(", ") + (rf.files.length > 3 ? " +" + (rf.files.length - 3) : "") : ""));
      // auto file claims (card agenttrail-file-claims): every path the job wrote; mc-coord puts a collision on i.coord
      const fw = FW && FW.cards && FW.cards[i._id] && FW.cards[i._id].files ? Object.keys(FW.cards[i._id].files) : [];
      if (fw.length) lines.push("🖊️ wrote " + fw.length + " file" + (fw.length === 1 ? "" : "s") + " (auto claims): " + [...new Set(fw.map(r => r.split(":")[1]))].join(", "));
      mine.forEach(x => { const seen = Math.max(x.renewed || 0, x.ts || 0, i.beat || 0, s.ts || 0, act[i._id] || 0); lines.push("🔒 " + x.resource + " · held " + fmt(mins(x.ts)) + (now - seen > 30 * 60000 ? " · expired" : "")); });
      if (!mine.length) lines.push("🔓 no claims");
      if (i.coord) lines.push(i.coord);
      c.append(tree(lines, "m"));
      const chips = el("div", "chips"), x = el("button", "chip un", "📋 Item → " + i._id); x.type = "button"; x.dataset.jump = i._id; chips.append(x);
      if (i.job) chips.append(el("span", "chip", "🧷 " + i.job));
      c.append(chips);
      return c;
    });
    rows.push(fold(view + "|board:" + sk, "🧱 " + sk, cs.length, cs, {h: "h3", cls: "sub2", pin: true}));
  });
  return fold(view + "|board", "🤝 Live board", rows0.length, rows, {pin: true});
}
function drawRunning(q) {
  const s = $("s"), l = $("l"); s.innerHTML = ""; l.innerHTML = ""; topStrips(false);
  if (!RUN) { l.append(el("div", "empty", "No running.json yet.")); return; }
  const jobs = (RUN.jobs || []).filter(j => !q || (jobName(j) + " " + j.tabLabel + " " + j.cwd + " " + j.status + " " + (j.error || "")).toLowerCase().includes(q));
  const svcs = (RUN.services || []).filter(x => !q || (x.unit + " " + x.desc + " " + x.group + " " + x.host + " " + x.state).toLowerCase().includes(q));
  const wk = (RUN.jobs || []).filter(j => j.status === "working").length, fl = (RUN.services || []).filter(x => x.state === "failed").length;
  // Card jobs-chip-counts-stale-1202: the chip counts only jobs that are live, using the same rule as the Agent-jobs
  // list below (not done, or done but active within FIN_H). Counting all RUN.jobs showed "Jobs 4" while nothing ran
  // (7-day-old done panes). Zero live jobs -> "Jobs 0" and no stale badge.
  const liveJobs = (RUN.jobs || []).filter(j => j.status !== "idle" && (j.status !== "done" || recent(j.active, FIN_H)));
  [["all", "All"], ["jobs", "🤖 Jobs " + liveJobs.length + (wk ? " · " + wk + " working" : "")], ["services", "🛠️ Services " + (RUN.services || []).length], ["failed", "❌ Failed " + fl]].forEach(([k, txt]) => {
    if (k === "failed" && !fl) return; const b = el("button", "st" + (rf === k ? " on" : ""), txt); b.type = "button"; b.onclick = () => { rf = k; draw(); }; s.append(b);
  });
  const age = (Date.now() - Date.parse(RUN.generated)) / 1000;
  const info = el("div", "note", "⚙️ Read-only view from the rig (every 30 s), last update " + ago(RUN.generated) + ". Nothing here starts or stops anything.");
  if (age > 180) info.textContent = "⚠️ running.json last written " + ago(RUN.generated) + ": the generator may be stopped (mc-running.timer).";
  l.append(info);
  // Owner 2026-11-02 (card dashboard-perf): every counted section folds (state per view); services Group by.
  const view = "running/" + rf, sgb = groupBy("running", "group");
  l.append(foldBar(view, rf === "jobs" ? null : [["group", "Service group"], ["state", "State"], ["host", "Host"]], sgb, v => setGroupBy("running", v)));
  if ((rf === "all" || rf === "jobs") && D) {
    const rc = D.items.filter(i => i.s === "running" && (!q || JSON.stringify(i, (k, v) => k[0] === "_" ? undefined : v).toLowerCase().includes(q)));
    l.append(fold(view + "|cards", "⚙️ Cards being worked on now", rc.length, rc.length ? rc.map(card) : [el("div", "empty", "No card has a live job right now.")], {pin: true}));
  }
  if ((rf === "all" || rf === "jobs") && D) l.append(liveBoard(q, view));
  if (rf === "all" || rf === "jobs") {
    const live = jobs.filter(j => j.status !== "idle" && (j.status !== "done" || recent(j.active, FIN_H))), idle = jobs.filter(j => j.status === "idle");
    const rows = [];
    if (!RUN.jobsOk) rows.push(el("div", "note", "⚠️ herdr pane list failed on the last run."));
    if (!live.length) rows.push(el("div", "empty", "No job is working or newly finished."));
    live.forEach(j => rows.push(jobCard(j)));
    if (idle.length) rows.push(fold(view + "|idle", "💤 Idle", idle.length, idle.map(jobCard), {h: "h3", pin: false, cls: "sub2"}));
    l.append(fold(view + "|jobs", "🤖 Agent jobs", live.length, rows));
  }
  if (rf === "all" || rf === "services" || rf === "failed") {
    const rows = [];
    const qv = RUN.remotevps || {};
    if (qv.ok === false) rows.push(el("div", "note", "⚠️ RemoteVPS did not answer; its rows are from its last answer (" + (qv.lastOk ? ago(qv.lastOk) : "never") + ")."));
    const force = !!q || rf === "failed"; // search or the ❌ filter shows every matching group open (not saved)
    const shown = svcs.filter(x => (rf !== "failed" || x.state === "failed") && (!svcKind || rf !== "services" || (svcKind === "timer") === !!x.timer));
    const gkey = sgb === "state" ? (x => x.state || "unknown") : sgb === "host" ? (x => x.host === "remotevps" ? "RemoteVPS" : "rig") : svcGroup;
    const groups = [], byG = {};
    shown.forEach(x => { const g = gkey(x); if (!byG[g]) { byG[g] = []; groups.push(g); } byG[g].push(x); });
    if (sgb === "state") groups.sort((a, b) => (a === "failed" ? -1 : 0) - (b === "failed" ? -1 : 0) || a.localeCompare(b));
    if (!groups.length) rows.push(el("div", "empty", q ? "No service matches the search." : "No background services."));
    groups.forEach(g => {
      const gr = byG[g], nf = gr.filter(x => x.state === "failed").length, nr = gr.filter(x => x.state === "running").length;
      if (sgb !== "group") { // State / Host: plain folds (the ?svc= accordion below keeps the service-group contract)
        rows.push(fold(view + "|" + sgb + ":" + g, (sgb === "state" ? SS[g] || g : "🖥️ " + g) + (nf && sgb !== "state" ? " · ❌ " + nf : ""), gr.length, gr.map(svcRow), {h: "h3", cls: "sub2", pin: force || nf ? true : undefined}));
        return;
      }
      const d = el("details", "svg" + (nf ? " bad" : "")); d.dataset.grp = g; d.open = force || svcIsOpen(g);
      const sm = el("summary"); sm.append(el("span", "gn", svcGroupLabel(g)), el("span", "gc", gr.length + (nr ? " · " + nr + " up" : "")));
      if (nf) sm.append(el("span", "gf", "❌ " + nf));
      sm.title = svcGroupLabel(g) + ": " + gr.length + " units" + (nf ? ", " + nf + " failed" : "");
      d.append(sm); gr.forEach(x => d.append(svcRow(x)));
      d.ontoggle = () => { if (!force && d.isConnected) setSvcOpen(g, d.open); };
      rows.push(d);
    });
    l.append(fold(view + "|services", "🛠️ Background services" + (svcKind === "bot" ? " · 🤖 bots" : svcKind === "timer" ? " · ⏰ scheduled jobs" : ""), shown.length, rows, {pin: true}));
  }
}
// The highlight flash (.hl, 2.4 s). Kept card nodes must not flash again: the class goes after the animation, also when
// the animation was cancelled (card removed by a filter or fold); a newer flash restarts the timer.
function hlOn(c) { c.classList.remove("hl"); void c.offsetWidth; c.classList.add("hl"); clearTimeout(c._hlT); c._hlT = setTimeout(() => c.classList.remove("hl"), 2600); }
function flash(c) { reveal(c); c.scrollIntoView({block: "center"}); hlOn(c); }
function backFrom(fromId) { lastJump = fromId || null; $("back").style.display = lastJump ? "block" : "none"; }
function jumpJob(id, fromId) {
  tab = "running"; if (rf !== "all" && rf !== "jobs") rf = "all";
  // An idle job sits in the folded 💤 Idle group: flash() opens the folds around it (reveal).
  draw(); let c = $(jobKey(id)); if (!c) { $("q").value = ""; rf = "all"; draw(); c = $(jobKey(id)); }
  if (!c) { toast("Job not found (it may have ended)"); return; }
  backFrom(fromId); flash(c);
}
function jumpSvc(key, fromId) {
  tab = "running"; if (rf !== "all" && rf !== "services") rf = "all";
  const u = RUN && (RUN.services || []).find(x => svcKey(x) === key); if (u && !svcIsOpen(svcGroup(u))) setSvcOpen(svcGroup(u), true);
  draw(); let c = $(key); if (!c) { $("q").value = ""; rf = "all"; draw(); c = $(key); }
  if (!c) { toast("Unit not found"); return; }
  backFrom(fromId); flash(c);
}
let toastT = null;
function toast(msg) { const t = $("toast"); if (!t) return; t.textContent = msg; t.classList.add("on"); clearTimeout(toastT); toastT = setTimeout(() => t.classList.remove("on"), 3500); }

// Text and attribute writes only when the value changed: an unchanged redraw then marks nothing for layout.
const setText = (e, t) => { if (e.textContent !== t) e.textContent = t; };
let badgeN = -1;
function draw() {
  if (snapOn && D) { snapOn = false; $("s").replaceChildren(); $("l").replaceChildren(); document.documentElement.classList.remove("snap"); } // the cached first paint has no handlers; kept until live data exists
  if (snapOn) { syncURL(); return; } // no card data yet: keep the cached copy (and its offline note) for every tab
  const q = $("q").value.trim().toLowerCase();
  $("t-items").classList.toggle("on", tab === "items"); $("t-reports").classList.toggle("on", tab === "reports"); $("t-running").classList.toggle("on", tab === "running"); if ($("t-map")) $("t-map").classList.toggle("on", tab === "map"); if ($("t-logs")) $("t-logs").classList.toggle("on", tab === "logs"); if ($("t-machines")) $("t-machines").classList.toggle("on", tab === "machines");
  const wk = RUN ? (RUN.jobs || []).filter(j => j.status === "working").length : 0, fl = RUN ? (RUN.services || []).filter(x => x.state === "failed").length : 0;
  setText($("t-running"), "⚙️ Running" + (wk ? " " + wk : "") + (fl ? " ·❌" + fl : "")); const rt = wk + " working jobs, " + fl + " failed services"; if ($("t-running").title !== rt) $("t-running").title = rt;
  setText($("t-items"), "📋 Items" + (D ? " " + D.items.length : "")); setText($("t-reports"), "📚 Reports " + R.length);
  if (D) {
    const need = D.items.filter(needsOwner).length + stepRows().length, nb = $("need");
    nb.hidden = !need; setText(nb, "✍️ " + need + " need you"); const dt = (need ? "(" + need + ") " : "") + "Chief"; if (document.title !== dt) document.title = dt;
    if (need !== badgeN) { badgeN = need; try { const p = navigator.setAppBadge ? (need ? navigator.setAppBadge(need) : navigator.clearAppBadge()) : null; if (p && p.catch) p.catch(() => {}); } catch (e) { /* badge needs permission */ } }
  }
  foldForce = !!q || (tab === "items" && tagF.length > 0); if (tab !== "items") { const otb = $("tagbar"); if (otb) otb.remove(); }
  if (tab !== "logs") stopLogsStream();
  if (tab !== "machines") stopMachinesPoll();
  if (tab !== "map" && MAP_PZ.ctrl) { MAP_PZ.ctrl.destroy(); MAP_PZ.ctrl = null; }
  if (tab === "reports") drawReports(q); else if (tab === "running") drawRunning(q); else if (tab === "map") { if (D) drawMap(q); } else if (tab === "logs") drawLogs(q); else if (tab === "machines") drawMachines(q); else if (D) drawItems(q);
  $("l").querySelectorAll("[data-ago]").forEach(t => setText(t, t.dataset.pre + ago(t.dataset.ago))); // "5m"-style age labels of kept cards
  drawWhy();
  syncURL();
  if (tab !== lastTab) { lastTab = tab; const t = $("t-" + tab); if (t && t.parentElement.scrollWidth > t.parentElement.clientWidth) t.parentElement.scrollTo({left: Math.max(0, t.offsetLeft - 16 - (t.parentElement.clientWidth - t.offsetWidth) / 2)}); }
  document.querySelectorAll(".hs").forEach(hint);
}
// Sideways rows (tabs, filters): fade the edge that has more to scroll to (owner 2026-11-02, card dashboard-perf).
let lastTab = null;
function hint(r) {
  const max = r.scrollWidth - r.clientWidth;
  r.classList.toggle("fl", max > 2 && r.scrollLeft > 2); r.classList.toggle("fr", max > 2 && r.scrollLeft < max - 2);
  if (!r.dataset.hint) { r.dataset.hint = "1"; r.addEventListener("scroll", () => hint(r), {passive: true}); }
}
addEventListener("resize", () => document.querySelectorAll(".hs").forEach(hint));

// ---------- deep links (deeplink-contract.md): ?item= ?tab= ?since= ?q= ?report= ----------
function tabParam() { return tab === "logs" ? "logs" : tab === "machines" ? "machines" : tab === "map" ? "map" : tab === "reports" ? "reports" : tab === "running" ? (rf === "services" ? "services" : rf === "failed" ? "failed" : "running") : (F2TAB[f] || "all"); }
function urlFor(extra) {
  const p = new URLSearchParams(), st = Object.assign({tab: tabParam(), item: curItem, since: since, by: agOnly && tab === "items" ? "autogrind" : since != null ? byRun : null, kind: tab === "running" && rf === "services" ? svcKind : null, q: $("q").value.trim(), tag: tab === "items" && tagF.length ? tagF.join(",") : null, report: curView, svc: tab === "running" ? svcParam() : null, botApi: hasBotApiParam() ? "1" : null}, whyParams(), extra || {});
  ["item", "tab", "since", "by", "kind", "q", "tag", "report", "svc", "why", "receipt", "botApi"].forEach(k => { const v = st[k]; if (v != null && v !== "" && !(k === "tab" && v === "all")) p.set(k, String(v)); });
  const s = p.toString(); return location.pathname + (s ? "?" + s : "");
}
function syncURL() { if (!urlReady) return; const u = urlFor(); if (u !== location.pathname + location.search || location.hash) history.replaceState(history.state, "", u); }
function parseSince(v) {
  if (v == null || v === "") return null; if (/^\d+$/.test(v)) { const n = +v; return n < 1e12 ? n * 1000 : n; }
  const t = Date.parse(v); return t || null;
}
function applyTab(t) {
  if (t == null || t === "") return true;
  if (t === "reports" || t === "running" || t === "map" || t === "logs" || t === "machines") { tab = t; return true; }
  if (t === "statecharts") { tab = "machines"; return true; }
  // Owner 2026-10-24: ?tab=services opens the bots and scheduled jobs list (Running › Services); ?tab=failed its failures.
  if (t === "services" || t === "failed") { tab = "running"; rf = t; return true; }
  if (t === "items") { tab = "items"; return true; }
  if (TAB2F[t]) { tab = "items"; f = TAB2F[t]; return true; }
  tab = "items"; f = "all"; toast("Unknown tab \"" + t + "\": showing All"); return false;
}
// The address is read once at startup (INIT) and only synced after that, so an early draw cannot wipe the params.
const INIT = {search: location.search, hash: location.hash};
let urlReady = false;
function applyParams(first) {
  const p = new URLSearchParams(INIT.search), h = decodeURIComponent(INIT.hash.slice(1));
  urlReady = true;
  if (p.has("q")) $("q").value = p.get("q");
  const tg = String(p.get("tag") || "").toLowerCase().replace(/^#/, ""); tagF = [...new Set(tg.split(",").map(t => t.trim().replace(/^#/, "")).filter(t => TAG_RE.test(t)))].slice(0, 8);
  since = null; // owner 2026-10-19: ?since= ignored (panel and tags removed)
  const b = p.get("by"); byRun = b && b !== "autogrind" && /^[A-Za-z0-9:_.-]{1,80}$/.test(b) ? b : null;
  agOnly = b === "autogrind"; const k = p.get("kind"); svcKind = k === "bot" || k === "timer" ? k : null;
  applySvc(p.get("svc"));
  if (p.has("svc") && !p.get("tab")) tab = "running"; else applyTab(p.get("tab"));
  draw();
  const rep = p.get("report") || (h.startsWith("view=") ? h.slice(5) : null);
  const item = p.get("item") || (h && !h.startsWith("view=") ? h : null);
  if (item) {
    if (D && D._byId[item]) { if (p.get("why") === "1") { curItem = item; openWhy(item, p.get("receipt")); } setTimeout(() => jump(item), first ? 50 : 0); }
    else { curItem = null; tab = "items"; f = "all"; draw(); toast("Card not found: " + item + " · showing All"); }
  }
  if (rep) view(rep, null, false);
}

// ---------- jump between linked cards ----------
function jump(id, fromEl) {
  const it = D && D._byId[id]; if (!it) { toast("Card not found: " + id); return; }
  pinId = id; // its fold opens and shows every row (keyed rendering: closed folds hold no cards)
  const prevItem = curItem; curItem = id; // set before the draws below: drawItems also lists an old done card when it is the open one
  let c = $("card-" + id);
  if (!c || (!c.offsetParent && !c.closest("details:not([open])"))) { // a card inside a closed fold is opened in place (reveal)
    tab = "items"; if (f !== "all" && effState(it, isScheduled(it)) !== f && it.s !== f) f = "all";
    draw(); c = $("card-" + id);
    if (!c) { $("q").value = ""; f = "all"; draw(); c = $("card-" + id); }
  }
  if (!c) { curItem = prevItem; syncURL(); toast("Card not found: " + id); return; }
  reveal(c);
  backFrom(fromEl && fromEl !== "card-" + id ? fromEl : null);
  curItem = id; syncURL();
  const tgt = () => (WHY && WHY.id === id && $("why")) || c; // with an open why panel, show the receipt (it sits under the card)
  const w0 = () => !!(WHY && WHY.id === id && $("why"));
  tgt().scrollIntoView(w0() ? {block: "start"} : {block: "center", behavior: "smooth"});
  // Smooth scroll can be skipped, and a late layout change can move the why panel under the sticky header: check again.
  setTimeout(() => { const t = tgt(), r = t.getBoundingClientRect(); if (t !== c ? r.top < 120 || r.top > innerHeight * 0.6 : r.bottom < 0 || r.top > innerHeight) t.scrollIntoView({block: t === c ? "center" : "start"}); }, 700);
  hlOn(c);
}

// ---------- why panel (card why-link-dashboard, owner 2026-11-03): ?item=<id>&why=1[&receipt=<file>] ----------
// The master-queue "why" link opens the card with its latest receipt (receipts/<file>.json, the file mc receipt wrote)
// in a readable panel right under the card. ?receipt= is untrusted: a plain file name only (no folders), else <id>.json.
let WHY = null; // {id, file, r: receipt object | null, err: text | null}
const RFILE = /^[^/\\.][^/\\]{0,150}\.json$/;
const RES = {done: "✅ Done", failed: "❌ Failed", blocked: "⛔ Blocked"};
function whyParams() { return WHY && WHY.id === curItem ? {why: "1", receipt: WHY.file !== WHY.id + ".json" ? WHY.file : null} : {}; }
function openWhy(id, file) {
  if (file && !RFILE.test(file)) { toast("Receipt name refused: showing " + id + ".json"); file = null; }
  file = file || id + ".json";
  if (WHY && WHY.id === id && WHY.file === file) { drawWhy(); return; }
  const w = WHY = {id, file, r: null, err: null};
  get("receipts/" + encodeURIComponent(file)).then(r => { w.r = r && typeof r === "object" ? r : {}; }, e => { w.err = /^404/.test(e.message) ? "No receipt file " + file + " for this card." : "Could not load the receipt: " + e.message; })
    .then(() => { if (WHY !== w) return; drawWhy(); const x = $("why"); if (x && curItem === id) x.scrollIntoView({block: "start"}); });
}
function closeWhy() { WHY = null; const x = $("why"); if (x) x.remove(); syncURL(); }
// Report paths in receipts are rig file paths; the ones under ~/Documents/reports/web/ open in the dashboard viewer.
const RPATH = /^(?:~|\/home\/[^/\s]+)\/Documents\/reports\/web\/(\S+)$/;
// Text with links: URLs open in a new tab, report paths open in the viewer. DOM nodes only (no innerHTML from receipts).
function richText(s) {
  const out = [], re = /(https?:\/\/[^\s<>"'`]+|(?:~|\/home\/[^/\s]+)\/Documents\/reports\/web\/[^\s<>"'`]+)/g; s = String(s == null ? "" : s); let at = 0, m;
  while ((m = re.exec(s))) {
    let u = m[1]; const tail = (u.match(/[.,;:!?)\]]+$/) || [""])[0]; if (tail) u = u.slice(0, -tail.length);
    if (m.index > at) out.push(document.createTextNode(s.slice(at, m.index)));
    out.push(linkNode(u, u)); at = m.index + u.length;
  }
  if (at < s.length) out.push(document.createTextNode(s.slice(at)));
  return out;
}
function linkNode(u, label) {
  const rp = u.match(RPATH);
  if (rp && internal("/reports/" + rp[1])) { const b = el("button", "wlink", "📄 " + label); b.type = "button"; b.dataset.view = "/reports/" + rp[1]; b.dataset.title = rp[1]; b.title = "Open in the dashboard viewer"; return b; }
  if (/^https?:\/\//.test(u)) { const a = el("a", "wlink", label); a.href = u; a.target = "_blank"; a.rel = "noopener"; return a; }
  return el("code", null, label);
}
function cardChip(ref, cls) {
  const b = D && D._byId[ref];
  if (!b) return el("span", "chip", "❔ " + ref);
  const x = el("button", "chip" + (cls ? " " + cls : b.s === "done" ? " ok" : ""), (E[b.s] || b.s).split(" ")[0] + " " + b.t); x.type = "button"; x.dataset.jump = b._id; x.title = (E[b.s] || b.s) + " · tap to open the card"; return x;
}
// Blocker chains: each receipt blocker, then that card's own open blockers (cycle-safe, at most 12 rows of 6 cards).
function whyChains(refs) {
  const rows = [], walk = (ref, path) => {
    if (rows.length >= 12) return;
    const b = D && D._byId[ref], next = b && path.length < 6 ? [...b._by].filter(x => x.s !== "done" && !path.includes(x._id)).map(x => x._id) : [];
    if (!next.length) { rows.push([...path, ref]); return; }
    next.forEach(n => walk(n, [...path, ref]));
  };
  refs.forEach(r => walk(String(r), []));
  return rows.map(chain => { const d = el("div", "wchain"); chain.forEach((r, n) => { const row = el("div", "wstep"); row.style.paddingLeft = Math.min(n, 5) * 14 + "px"; if (n) row.append(el("span", "warr", "↳ blocked by ")); row.append(cardChip(r)); d.append(row); }); return d; });
}
function whyPanel(w) {
  const it = D._byId[w.id], p = el("section", "why"); p.id = "why"; p.setAttribute("aria-label", "Latest receipt for " + it.t);
  const hd = el("div", "whead"); hd.append(el("b", null, "🧾 Why: latest receipt"));
  const x = el("button", "wx", "✕ Close"); x.type = "button"; x.onclick = closeWhy; x.setAttribute("aria-label", "Close the receipt"); hd.append(x); p.append(hd, el("div", "wcard", "Card: " + it.t));
  if (w.err) { p.append(el("div", "note", "⚠️ " + w.err)); return p; }
  if (!w.r) { p.append(el("div", "note", "Loading the receipt…")); return p; }
  const r = w.r, line = (k, nodes) => { const d = el("div", "wrow"); d.append(el("span", "wk", k)); const v = el("span", "wv"); v.append(...nodes); d.append(v); return d; };
  const t = +r.tsMs || Date.parse(String(r.ts || "").replace(/([+-]\d\d)(\d\d)$/, "$1:$2"));
  p.append(line("Result", [document.createTextNode(RES[r.result] || ("❔ " + (r.result || "unknown")))]));
  if (r.verified) p.append(line("Verified", [document.createTextNode("🧪 " + r.verified)]));
  const d = new Date(t), okT = !!t && !isNaN(d); // a bad tsMs (out of range) must not throw inside draw()
  const tAgo = okT ? ago(d.toISOString()) : ""; // ago() gives a plain date after 7 days: no repeat of the date then
  if (okT) p.append(line("Time", [document.createTextNode("🕒 " + d.toLocaleString([], {month: "short", day: "numeric", hour: "2-digit", minute: "2-digit"}) + (/^(now|\d+[mhd])$/.test(tAgo) ? " (" + tAgo + ")" : ""))]));
  p.append(line("Card now", [document.createTextNode(E[it.s] || it.s)]));
  if (r.card && r.card !== w.id) p.append(el("div", "note", "⚠️ This receipt names card " + r.card + "."));
  p.append(textTree(r.summary || "(no summary)", "wsum", richText));
  const bl = Array.isArray(r.blockedBy) ? r.blockedBy : r.blockedBy ? [r.blockedBy] : [];
  if (bl.length) p.append(fold("why|blocked", "⛔ Blocked by", bl.length, () => whyChains(bl), {h: "h3", pin: true}));
  const ev = (Array.isArray(r.evidence) ? r.evidence : r.evidence ? [r.evidence] : []).map(String);
  if (ev.length) p.append(fold("why|evidence", "📎 Evidence", ev.length, () => { const ul = el("ul", "wev"); ev.forEach(e => { const li = el("li"); li.append(...richText(e)); ul.append(li); }); return [ul]; }, {h: "h3", pin: true}));
  const links = el("div", "chips");
  [[r.q, "💬 Question in Discord ↗"], [r.src, "💬 Source message in Discord ↗"]].forEach(([u, lb]) => { if (typeof u === "string" && /^https?:\/\//.test(u)) links.append(linkNode(u, lb)); });
  if (links.childNodes.length) p.append(links);
  if (r.by || r.pane) p.append(el("div", "note", "Written by " + (r.by || "pane:" + r.pane) + " · file receipts/" + w.file));
  p.append(fold("why|raw", "🔧 Raw receipt", null, () => [el("pre", "wraw", JSON.stringify(r, null, 1))], {h: "h3", pin: false}));
  return p;
}
// Re-attached after every draw (the 10 s refresh rebuilds the list); only where the card itself is shown.
// The panel belongs to its card: leaving the card (search, filter, tab; curItem cleared) closes it, so the address
// (which carries why only with its item) matches the screen. Exception: a jump to a blocker keeps the panel under its
// own card while the address names the blocker (↩ Back returns to the card and its why link).
function drawWhy() {
  const old = $("why"); if (old) old.remove();
  if (WHY && curItem == null) WHY = null;
  if (!WHY || tab !== "items" || !D || !D._byId[WHY.id]) return;
  const c = $("card-" + WHY.id); if (!c || !c.isConnected) return;
  try { c.after(whyPanel(WHY)); } catch (e) { console.warn("why panel:", e); } // never break draw() on an odd receipt
}

// ---------- in-page viewer ----------
function esc(s) { return s.replace(/[&<>"]/g, ch => ({"&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;"}[ch])); }
function inline(s, baseUrl) {
  const codes = [], hold = html => "\u0000" + (codes.push(html) - 1) + "\u0000";
  s = s.replace(/\u0000/g, "");
  s = s.replace(/`([^`]+)`/g, (_, x) => hold("<code>" + esc(x) + "</code>"));
  s = esc(s);
  s = s.replace(/!\[([^\]]*)\]\(([^)\s\u0000]+)\)/g, (_, alt, u) => { const plainAlt = alt.replace(/\u0000(\d+)\u0000/g, (_, n) => (codes[n] || "").replace(/<\/?code>/g, "")); let h; try { h = new URL(u.replace(/&amp;/g, "&"), baseUrl).href; } catch (e) { return plainAlt; } if (!/^https?:/i.test(h)) return plainAlt; return hold('<img src="' + esc(h) + '" alt="' + plainAlt + '" loading="lazy">'); });
  s = s.replace(/\[([^\]]+)\]\(([^)\s\u0000]+)\)/g, (_, t, u) => { let h; try { h = new URL(u.replace(/&amp;/g, "&"), baseUrl).href; } catch (e) { return t; } if (!/^(https?:|mailto:)/i.test(h)) return t; return hold('<a href="' + esc(h) + '" target="_blank" rel="noopener">' + t + "</a>"); });
  s = s.replace(/(^|[\s(])(https?:\/\/[^\s<)\u0000]+)/g, (_, p, u) => p + hold('<a href="' + u + '" target="_blank" rel="noopener">' + u + "</a>"));
  s = s.replace(/\*\*([^*]+)\*\*/g, "<b>$1</b>").replace(/(^|[^*\w])\*([^*\s][^*]*)\*/g, "$1<i>$2</i>");
  for (let k = 0; k < 4 && /\u0000\d+\u0000/.test(s); k++) s = s.replace(/\u0000(\d+)\u0000/g, (_, n) => codes[n] ?? "");
  return s;
}
function md(text, baseUrl) {
  const L = text.replace(/\r/g, "").split("\n"), out = []; let i = 0;
  const cells = r => r.trim().replace(/^\||\|$/g, "").split("|").map(x => x.trim());
  while (i < L.length) {
    const line = L[i];
    if (/^```/.test(line)) { const buf = []; i++; while (i < L.length && !/^```/.test(L[i])) buf.push(L[i++]); i++; out.push("<pre><code>" + esc(buf.join("\n")) + "</code></pre>"); continue; }
    let h = line.match(/^(#{1,6})\s+(.*)$/); if (h) { out.push("<h" + h[1].length + ">" + inline(h[2], baseUrl) + "</h" + h[1].length + ">"); i++; continue; }
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) { out.push("<hr>"); i++; continue; }
    if (/^\s*\|/.test(line) && i + 1 < L.length && /^\s*\|?\s*:?-{2,}/.test(L[i + 1])) {
      const head = cells(line); i += 2; let t = "<table><tr>" + head.map(c => "<th>" + inline(c, baseUrl) + "</th>").join("") + "</tr>";
      while (i < L.length && /^\s*\|/.test(L[i])) t += "<tr>" + cells(L[i++]).map(c => "<td>" + inline(c, baseUrl) + "</td>").join("") + "</tr>";
      out.push(t + "</table>"); continue;
    }
    if (/^\s*>/.test(line)) { const buf = []; while (i < L.length && /^\s*>/.test(L[i])) buf.push(L[i++].replace(/^\s*>\s?/, "")); out.push("<blockquote>" + inline(buf.join(" "), baseUrl) + "</blockquote>"); continue; }
    if (/^\s*([-*+]|\d+[.)])\s+/.test(line)) {
      const ol = /^\s*\d/.test(line), buf = [];
      while (i < L.length && (/^\s*([-*+]|\d+[.)])\s+/.test(L[i]) || (/^\s{2,}\S/.test(L[i]) && buf.length))) {
        if (/^\s*([-*+]|\d+[.)])\s+/.test(L[i])) buf.push(L[i].replace(/^\s*([-*+]|\d+[.)])\s+/, "")); else buf[buf.length - 1] += " " + L[i].trim(); i++;
      }
      out.push((ol ? "<ol>" : "<ul>") + buf.map(x => "<li>" + inline(x, baseUrl) + "</li>").join("") + (ol ? "</ol>" : "</ul>")); continue;
    }
    if (!line.trim()) { i++; continue; }
    const buf = []; while (i < L.length && L[i].trim() && !/^(#{1,6}\s|```|\s*>|\s*\||\s*([-*+]|\d+[.)])\s+)/.test(L[i])) buf.push(L[i++]);
    if (!buf.length) buf.push(L[i++]);
    out.push("<p>" + inline(buf.join(" "), baseUrl) + "</p>");
  }
  return out.join("\n");
}
// Owner 2026-11-09 (card dash-report-dark-bg, msg 1450000000612368384): nothing white behind a report page, e.g. on the
// iOS pull-down. Dark dashboard: only the canvas around the report goes dark (viewer container, iframe, the report's
// <html>); the report body keeps its own colours. A report with no background of its own keeps white on its body.
function reportBg(fr, d) {
  const top = document.documentElement, t = top.dataset.theme;
  if (t === "light" || (t !== "dark" && !matchMedia("(prefers-color-scheme: dark)").matches) || !d.body) return; // dark dashboard only
  const w = fr.contentWindow, cs = e => w.getComputedStyle(e), h = cs(d.documentElement), bd = cs(d.body);
  const has = c => c.backgroundImage !== "none" || !/^(transparent|rgba\(\d+, \d+, \d+, 0\))$/.test(c.backgroundColor);
  // The report's own <html> background moves onto its body (the dark canvas replaces it); no background at all: the
  // body takes the page's own Canvas colour (white, or dark for a color-scheme:dark page), so text stays readable.
  const own = has(bd) ? "" : has(h) ? `body{background-color:${h.backgroundColor};background-image:${h.backgroundImage};background-repeat:${h.backgroundRepeat};background-size:${h.backgroundSize};background-position:${h.backgroundPosition}}` : "body{background-color:Canvas}";
  const s = d.createElement("style"); s.dataset.mc = "darkbg";
  s.textContent = own + "html{background:" + (getComputedStyle(top).getPropertyValue("--bg").trim() || "#111") + "!important;overscroll-behavior-y:none}";
  d.head.append(s);
}

let VIEW_PZ = [];
function clearViewPz() { VIEW_PZ.forEach(c => { try { c && c.destroy && c.destroy(); } catch (_) {} }); VIEW_PZ = []; }
// Owner 2026-12-04 (card dashboard-report-images-plain-not-pinchzoom): pinch-and-zoom stays only on interactive charts
// (Statecharts, Map, Archify code maps, and self-bound chartrender pages); static report images and SVGs stay plain responsive elements.
function enhanceIframeDiagrams(fr, d) {
  if (typeof FMPinchZoom === "undefined" || !d || !d.body) return;
  const w = fr.contentWindow;
  const archWrap = d.querySelector(".diagram-container");
  if (archWrap && w && w.Archify && w.Archify.view) {
    const c = FMPinchZoom.enhanceArchify(archWrap, w.Archify.view);
    if (c) VIEW_PZ.push(c);
  }
}

function view(p, title, push) {
  if (!p || !internal(p)) { toast("Report not found: only dashboard reports can open here"); if (push === false) { curView = null; syncURL(); } return; } // ?report= is untrusted input
  clearViewPz();
  const h = hrefOf(p), url = new URL(h, location.href).href, k = kindOf(new URL(h, location.href).pathname), vb = $("vb");
  $("vt").textContent = title || p; $("vo").href = url; vb.innerHTML = "";
  $("v").classList.add("on"); document.body.style.overflow = "hidden";
  if (k === "audio" || k === "video") { const w = el("div", "pad"); w.append(el("b", null, title || p)); const a = el(k); a.controls = true; a.preload = "metadata"; a.src = url; w.append(a); vb.append(w); }
  else if (k === "img") {
    const wrap = el("div", "pad img-v");
    const img = el("img"); img.src = url; img.alt = title || p;
    wrap.append(img); vb.append(wrap);
  }
  else if (k === "md") {
    const w = el("div", "pad md", "Loading…"); vb.append(w);
    get(url, "text").then(t => {
      if (!w.isConnected) return;
      w.innerHTML = md(t, url);
    }).catch(e => { w.textContent = "Could not load: " + e.message; });
  }
  else {
    if (k === "pdf") { const n = el("div", "note", "📕 If only the first page shows, tap ↗ Open."); n.style.padding = "0 12px"; vb.append(n); }
    const fr = el("iframe"); fr.src = url; fr.title = title || p; vb.append(fr);
    // Same-origin report pages: keep static images/SVGs responsive inside phone width (owner 2026-11-02 & 2026-12-04),
    // while keeping Archify code maps and self-bound [data-pz-bound] interactive charts pinch-and-zoomable.
    if (k !== "pdf") fr.addEventListener("load", () => { try {
      if (!fr.isConnected) return;
      clearViewPz();
      const d = fr.contentDocument; if (!d || !d.head) return;
      const isArchify = !!(d.querySelector(".diagram-container") && fr.contentWindow && fr.contentWindow.Archify && fr.contentWindow.Archify.view);
      if (!isArchify) {
        const s = d.createElement("style"); s.dataset.mc = "fit";
        s.textContent = "html,body{max-width:100%!important;overflow-x:hidden!important;box-sizing:border-box}body{overflow-wrap:anywhere}img:where(:not([data-pz-bound],[data-pz-bound] img)),video,canvas:where(:not([data-pz-bound],[data-pz-bound] canvas)),svg:where(:not([data-pz-bound],[data-pz-bound] svg)),iframe{max-width:100%;height:auto}pre{white-space:pre-wrap}table{display:block;max-width:100%;overflow-x:auto}";
        d.head.append(s);
      }
      try { reportBg(fr, d); } catch (e) { console.warn("reportBg", e); }
      try { enhanceIframeDiagrams(fr, d); } catch (e) { console.warn("enhanceIframeDiagrams", e); }
    } catch (e) { /* cross-origin: leave it */ } });
  }
  curView = p;
  if (push !== false) history.pushState({view: p}, "", urlFor({report: p})); else syncURL();
}
function closeView(fromPop) {
  if (!$("v").classList.contains("on")) return; clearViewPz(); $("v").classList.remove("on"); $("vb").innerHTML = ""; document.body.style.overflow = ""; curView = null; setTimeout(drawIfWanted, 0);
  if (fromPop) return; if (history.state && history.state.view) history.back(); else syncURL();
}

// ---------- events ----------
document.addEventListener("click", e => {
  if (snapOn && e.target.closest("[data-jump],[data-job],[data-svc],[data-view],.fbar,button.more")) { e.preventDefault(); e.stopPropagation(); toast("Loading live data…"); return; } // the cached copy has no data behind it
  const tg = e.target.closest("[data-tag]"); if (tg) { e.preventDefault(); e.stopPropagation(); const t = tg.dataset.tag; if (!TAG_RE.test(t)) return; const add = !tagF.includes(t); if (add && tagF.length >= 8) { toast("Up to 8 tags"); return; }
    tagF = add ? [...tagF, t] : tagF.filter(x => x !== t); tab = "items"; curItem = null; draw(); window.scrollTo(0, 0);
    const bar = $("tagbar"); const fb = bar && (bar.querySelector(`[data-tagrm="${t}"]`) || bar.querySelector("button")); if (fb) fb.focus(); return; }
  const tr = e.target.closest("[data-tagrm]"); if (tr) { e.preventDefault(); const k = tagF.indexOf(tr.dataset.tagrm); tagF = tagF.filter(x => x !== tr.dataset.tagrm); draw();
    const rm = [...document.querySelectorAll("#tagbar [data-tagrm]")]; (rm[Math.min(k, rm.length - 1)] || $("q")).focus(); return; }
  if (e.target.closest("[data-tagclear]")) { e.preventDefault(); tagF = []; draw(); $("q").focus(); return; }
  const op = e.target.closest("[data-open]"); if (op) { e.preventDefault(); e.stopPropagation(); if (isMsgUrl(op.dataset.open)) window.open(op.dataset.open, "_blank", "noopener"); return; }
  const mo = e.target.closest("[data-more]"); if (mo) { e.preventDefault(); e.stopPropagation(); const c = mo.closest(".c"); if (!c) return; const on = c.classList.toggle("full");
    const id = c.dataset.item; if (on) MORE_N.add(id); else MORE_N.delete(id); mo.textContent = on ? "🔎 Less" : "🔎 Details"; mo.setAttribute("aria-expanded", on ? "true" : "false"); mo.title = on ? "Hide the full note" : "Show the full note (pane ID, folder path)"; return; }
  const j = e.target.closest("[data-jump]"); if (j) { e.preventDefault(); e.stopPropagation(); const from = j.closest(".why") ? $("card-" + WHY.id) : j.closest(".c,.strip"); jump(j.dataset.jump, from && from.id ? from.id : null); return; }
  const jb = e.target.closest("[data-job]"); if (jb) { e.preventDefault(); e.stopPropagation(); const from = jb.closest(".c"); jumpJob(jb.dataset.job, from ? from.id : null); return; }
  const sv = e.target.closest("[data-svc]"); if (sv) { e.preventDefault(); e.stopPropagation(); const from = sv.closest(".c"); jumpSvc(sv.dataset.svc, from ? from.id : null); return; }
  const v = e.target.closest("[data-view]"); if (v) { e.preventDefault(); e.stopPropagation(); view(v.dataset.view, v.dataset.title); return; }
  const dst = e.target.closest("[data-destroy]");
  if (dst) {
    e.preventDefault(); e.stopPropagation();
    const wrap = dst.closest(".destroy-wrap");
    const id = dst.dataset.destroy, title = dst.dataset.title || id;
    if (!wrap || !id) return;
    wrap.textContent = "";
    const ok = el("button", "btn-destroy btn-destroy-confirm", "Confirm destroy?");
    ok.type = "button"; ok.dataset.destroyOk = id; ok.dataset.title = title;
    const no = el("button", "btn-destroy btn-destroy-cancel", "Cancel");
    no.type = "button"; no.dataset.destroyNo = id; no.dataset.title = title;
    wrap.append(ok, no);
    return;
  }
  const dstNo = e.target.closest("[data-destroy-no]");
  if (dstNo) {
    e.preventDefault(); e.stopPropagation();
    const wrap = dstNo.closest(".destroy-wrap");
    const id = dstNo.dataset.destroyNo, title = dstNo.dataset.title || id;
    if (!wrap || !id) return;
    wrap.textContent = "";
    const db = el("button", "btn-destroy", "🗑️ Destroy");
    db.type = "button"; db.dataset.destroy = id; db.dataset.title = title;
    wrap.append(db);
    return;
  }
  const dstOk = e.target.closest("[data-destroy-ok]");
  if (dstOk) {
    e.preventDefault(); e.stopPropagation();
    const wrap = dstOk.closest(".destroy-wrap");
    const id = dstOk.dataset.destroyOk, title = dstOk.dataset.title || id;
    if (!wrap || !id) return;
    dstOk.disabled = true; dstOk.textContent = "Destroying…";
    fetch("/chief/card-destroy", {
      method: "POST", credentials: "same-origin",
      headers: { "Content-Type": "application/json", "X-MC-Action": "card-destroy" },
      body: JSON.stringify({ card: id, reason: "Destroyed from dashboard" })
    }).then(r => r.json().catch(() => ({ ok: false, message: "HTTP " + r.status }))).then(j => {
      if (j && j.ok) {
        if (D && Array.isArray(D.items)) {
          D.items = D.items.filter(x => x.id !== id);
          if (D._byId) delete D._byId[id];
        }
        KEEP.cards.delete(id);
        const cardEl = dstOk.closest(".c");
        if (cardEl) cardEl.remove();
        if (typeof index === "function") index();
        draw();
        toast("🗑️ Destroyed: " + title);
      } else {
        dstOk.disabled = false; dstOk.textContent = "Confirm destroy?";
        toast("❌ Destroy failed: " + ((j && j.message) || "unknown error"));
      }
    }).catch(err => {
      dstOk.disabled = false; dstOk.textContent = "Confirm destroy?";
      toast("❌ Destroy failed: " + err);
    });
    return;
  }
  if (e.target.closest("[data-stop]")) e.stopPropagation();
}, true);
$("q").oninput = () => { curItem = null; draw(); };
const hideBack = () => { $("back").style.display = "none"; lastJump = null; curItem = null; };
$("t-items").onclick = () => { tab = "items"; hideBack(); draw(); };
$("t-reports").onclick = () => { tab = "reports"; hideBack(); draw(); };
$("t-running").onclick = () => { tab = "running"; hideBack(); draw(); };
if ($("t-map")) $("t-map").onclick = () => { tab = "map"; hideBack(); draw(); window.scrollTo(0, 0); };
if ($("t-logs")) $("t-logs").onclick = () => { tab = "logs"; hideBack(); draw(); window.scrollTo(0, 0); };
if ($("t-machines")) $("t-machines").onclick = () => { tab = "machines"; hideBack(); draw(); window.scrollTo(0, 0); };
$("need").onclick = () => { tab = "items"; f = "waiting"; $("q").value = ""; hideBack(); draw(); window.scrollTo(0, 0); };
$("back").onclick = () => {
  const id = lastJump; $("back").style.display = "none"; lastJump = null; if (!id) return;
  if (id.startsWith("card-")) { jump(id.slice(5)); return; }
  tab = "running"; draw(); const c = $(id); if (c) flash(c);
};
$("vx").onclick = () => closeView();
// ℹ️ status modal (owner 2026-11-02, card dashboard-perf): the "Updated … live" line and Claude limits moved off the header.
const INFO = $("info");
$("ib").onclick = () => { if (INFO.showModal) { if (!INFO.open) INFO.showModal(); } else INFO.setAttribute("open", ""); };
$("ix").onclick = () => { if (INFO.close) INFO.close(); else INFO.removeAttribute("open"); };
INFO.addEventListener("click", e => { if (e.target === INFO) $("ix").click(); }); // tap on the backdrop
addEventListener("keydown", e => { if (e.key === "Escape") { if (INFO.open) { $("ix").click(); return; } closeView(); } });
addEventListener("popstate", () => { const p = new URLSearchParams(location.search); const r = p.get("report"); if (r) view(r, null, false); else closeView(true); });

// ---------- data loading + 10 s live refresh ----------
// Spoken label of the (i) button follows both dots: red = offline, amber = Claude limit high (review 2026-11-03).
function ibLabel() {
  const ib = $("ib"), why = [ib.classList.contains("stale") && "offline", ib.classList.contains("warn") && "Claude limit high"].filter(Boolean);
  ib.setAttribute("aria-label", "Dashboard status" + (why.length ? " (" + why.join(", ") + ")" : ""));
}
function setSub(live) {
  const ib = $("ib"); ib.classList.toggle("stale", !live); ibLabel();
  if (D) setText($("u"), "Updated " + fmtUpdated(D.updated) + (live ? " · live ✓" : " · offline, retrying") + (D.partial ? " · loading older cards…" : ""));
}
// Card dash-mobile-hang (2026-11-05): with the TrailBase adapter (v4) an unchanged items list comes back as the SAME
// object (304 by ETag; nothing parsed), so a poll compares objects; no JSON text is built or parsed again. The static
// v3 page (plain fetch) still compares the text. The first v4 answer can be the short list (unfinished cards + done in
// the last 12 h, D.partial); the full list follows right after the first draw.
const V4 = !!window.mcGet;
function loadItems(first) {
  const p = V4 ? get("items.json") : get("items.json", "text").then(t => { if (t === raw) return D; raw = t; return JSON.parse(t); });
  // A new list is indexed in its own task (after the parse task), so a phone never runs parse + index + draw as one long task.
  return p.then(v => v === D ? v : new Promise(r => setTimeout(r, 0, v))).then(v => {
    const changed = v !== D;
    if (changed) { D = v; index(); for (const id of KEEP.cards.keys()) if (!D._byId[id]) KEEP.cards.delete(id); }
    setSub(true); return changed;
  }).catch(e => {
    setSub(false);
    if (first && snapOn) { const n = el("div", "note", "⚠️ Could not load live data (" + e.message + "): this is the saved view; retrying every 10 s"); n.id = "snap-err"; $("l").prepend(n); }
    else if (first) { $("u").textContent = "Could not load items.json: " + e.message; $("l").replaceChildren(el("div", "empty", "⚠️ Could not load items.json: " + e.message + " (retrying every 10 s)")); }
    return false;
  });
}
// Same object as last time (v4: unchanged ETag) = nothing to compare.
const LASTDOC = {}; const same = (k, v) => { if (LASTDOC[k] === v) return true; LASTDOC[k] = v; return false; };
const loadChanges = () => get("changes.json").then(c => { if (same("changes", c)) return false; const s = JSON.stringify(c.items); if (s === JSON.stringify(C)) return false; C = c.items || {}; return true; }).catch(() => false);
// reports.json is ~290 KB: the lists only show its count, so a new copy redraws only for a new count or on the Reports tab.
const loadReports = () => get("reports.json").then(r => { if (same("reports", r)) return false; const n = R.length; R = r.reports || []; return tab === "reports" || R.length !== n; }).catch(() => false);
// running.json is rewritten every 30 s (new `generated`): the lists only redraw when its content changed; the Running
// tab also shows its age, so there it redraws on every new file.
let runSig = "";
const loadRunning = () => get("running.json").then(r => {
  if (RUN && r.generated === RUN.generated) return false;
  const s = JSON.stringify(Object.assign({}, r, {generated: 0})), ch = s !== runSig || tab === "running"; RUN = r; runSig = s; return ch;
}).catch(() => false);
// mc-audit (owner 2026-10-31, card dashboard-autoflow): audit.json lists stuck cards it sent to the sweep (flow) or asked about (owner).
const loadAudit = () => get("audit.json").then(r => { if (same("audit", r)) return false; const a = {flow: Object.fromEntries((r.flow || []).map(x => [x.id, x])), owner: Object.fromEntries((r.owner || []).map(x => [x.id, x]))}; if (JSON.stringify(a) === JSON.stringify(AUD)) return false; AUD = a; return true; }).catch(() => false);
// 🤝 Live board (owner 2026-11-04, card agent-coordination-protocol): coord.json (mc claim/status/beat notes) and
// coord-run.json (mc-coord, the per-stack coordinator, every 5 min). Only the Running tab shows them.
// runfeed.json (card agenttrail-run-feed): the bot's /hook record of each job's current tool and last files written.
// filewrites.json (card agenttrail-file-claims): every path each job wrote (auto claims), cumulative per card.
let CO = null, COR = null, RF = null, FW = null, coSig = "";
const loadCoord = () => Promise.all([
  get("coord.json").then(v => ({ok: true, v}), () => ({ok: false})),
  get("coord-run.json").catch(() => null),
  get("runfeed.json").catch(() => null),
  get("filewrites.json").catch(() => null),
]).then(([c, r, f, w]) => {
  const nextCoSig = c.ok ? JSON.stringify([c.v && c.v.updated, c.v && c.v.status]) : coSig;
  const coCh = c.ok && nextCoSig !== coSig;
  if (c.ok) { CO = c.v; coSig = nextCoSig; }
  const ch = coCh || (r && r.at) !== (COR && COR.at) || (f && f.updated) !== (RF && RF.updated) || (w && w.updated) !== (FW && FW.updated);
  COR = r; RF = f; FW = w;
  return (ch && tab === "running") || (coCh && tab === "items" && (!D || D.items.some(i => i.s === "running")));
});
const loadStart = () => get("unblock/index.json").then(r => { const n = Array.isArray(r && r.startable) ? r.startable.length : 0, fn = Array.isArray(r && r.forceStartable) ? r.forceStartable.length : 0; if (n === STARTN && fn === FORCEN) return false; STARTN = n; FORCEN = fn; return true; }).catch(() => { if (!STARTN && !FORCEN) return false; STARTN = 0; FORCEN = 0; return true; }); // a missing list hides the strip (review) // card start-queue-page + fm-start-split-force-start
const loadPR = () => get("prstate.json").then(r => { if (same("prstate", r)) return false; const s = JSON.stringify(r.cards || {}); if (s === JSON.stringify(PRS)) return false; PRS = r.cards || {}; return true; }).catch(() => false);
// The first draw needs the full list only for a deep link to one card or a search; else the short list draws first.
// Reports and the live board load beside it and redraw when they arrive, unless the address opens their tab.
const needFull = () => { const p = new URLSearchParams(INIT.search); return p.has("item") || p.has("q") || p.get("by") === "autogrind" || (INIT.hash.length > 1 && !INIT.hash.startsWith("#view=")); };
{
  const p = new URLSearchParams(INIT.search), t = p.get("tab");
  const rep = loadReports(), co = loadCoord();
  const firstSet = [loadItems(true), loadChanges(), loadRunning(), loadPR(), loadAudit(), loadStart()];
  if (t === "reports" || p.has("report")) firstSet.push(rep);
  if (t === "running" || t === "services" || t === "failed" || p.has("svc")) firstSet.push(co);
  Promise.all(firstSet)
    .then(() => D && D.partial && needFull() ? loadItems(false) : null)
    .then(() => {
      applyParams(true);
      Promise.all([rep, co]).then(r => { if (r.some(Boolean)) requestDraw(); });
      const full = D && D.partial ? new Promise(r => setTimeout(r, 50)).then(() => loadItems(false)).then(ch => { if (ch) requestDraw(); }) : Promise.resolve();
      full.then(() => setTimeout(saveSnap, 8000)); // a first copy for the next load, even if this page is never hidden
    });
}
addEventListener("hashchange", () => { const h = decodeURIComponent(location.hash.slice(1)); if (h && !h.startsWith("view=") && D && D._byId[h]) jump(h); }); // old #id links
// ---------- redraw only when it helps (card dash-mobile-hang) ----------
// No poll while the page is hidden (a phone app switch); one poll as soon as it is visible again. A data change while
// the page is hidden, scrolling, or shows a modal (ℹ️ status, report viewer) waits until that ends, so a redraw never
// moves the list under the user's finger. Taps and other user actions still call draw() directly.
let tick = 0, drawWanted = false, lastScroll = 0, scrollT = 0;
const busy = () => document.hidden || Date.now() - lastScroll < 700 || !!INFO.open || $("v").classList.contains("on");
function requestDraw() {
  if (!busy()) { drawWanted = false; draw(); return; }
  drawWanted = true;
}
const drawIfWanted = () => { if (drawWanted) requestDraw(); };
addEventListener("scroll", () => { lastScroll = Date.now(); clearTimeout(scrollT); scrollT = setTimeout(drawIfWanted, 750); }, {passive: true});
INFO.addEventListener("close", drawIfWanted);
function poll() {
  tick++;
  Promise.all([loadItems(false), loadChanges(), tick % 6 === 0 ? loadReports() : false, loadRunning(), tick % 3 === 0 ? loadPR() : false, tick % 3 === 1 ? loadAudit() : false, loadCoord(), tick % 3 === 2 ? loadStart() : false])
    .then(r => { if (r.some(Boolean) || tick % 6 === 0) setTimeout(requestDraw, 0); }); // own task; every 60 s anyway ("5m" age labels)
}
setInterval(() => { if (!document.hidden) poll(); }, 10000);
document.addEventListener("visibilitychange", () => { if (document.hidden) { saveSnap(); stopLogsStream(); stopMachinesPoll(); return; } poll(); drawIfWanted(); if (tab === "logs") ensureLogsLive(); if (tab === "machines") ensureMachinesLive(); });
addEventListener("pagehide", () => { saveSnap(); stopLogsStream(); stopMachinesPoll(); });

// ---------- Claude plan limits (Orca #5, owner 2026-10-19): limits.json from the Discord bot's limit watch ----------
let LIM = null;
function drawLimits() {
  const el = $("lim");
  const ib = $("ib"); // amber dot on the (i) button when a Claude window is at >= 95 % or not ok (the line itself is in the modal)
  const left = ms => { const m = Math.max(0, Math.round(ms / 60000)); if (m < 60) return m + "m"; const h = Math.floor(m / 60); return h < 48 ? h + "h " + (m % 60) + "m" : Math.floor(h / 24) + "d " + (h % 24) + "h"; };
  if (!LIM || !LIM.windows || !LIM.windows.length) { ib.classList.remove("warn"); ibLabel(); if (!drawProviders(el, left)) el.hidden = true; return; }
  ib.classList.toggle("warn", LIM.windows.some(w => w.status !== "ok" || w.pct >= 95)); ibLabel(); // Claude only: other providers being full is normal
  const dot = w => w.status !== "ok" || w.pct >= 95 ? "🔴" : w.pct >= 80 ? "🟠" : w.pct >= 60 ? "🟡" : "🟢";
  const parts = LIM.windows.filter(w => w.pct > 0 || !/\(/.test(w.label)).map(w => dot(w) + " " + w.label.replace(/^#(\d+)\s*/, "Account #$1 · ") + " " + w.pct + "%" + (w.resetsAt && w.resetsAt > Date.now() ? " · resets in " + left(w.resetsAt - Date.now()) : ""));
  if (LIM.banked) parts.push("✦ " + LIM.banked + " banked reset" + (LIM.banked === 1 ? "" : "s") + (LIM.autoRedeem === "yes" ? " (auto)" : ""));
  const stale = Date.now() - LIM.updatedAt > 20 * 60000 ? " · ⚠️ " + left(Date.now() - LIM.updatedAt) + " old" : "";
  if (drawProviders(el, left)) return;
  el.replaceChildren(tree([{t: "🧠 Claude" + stale, sub: parts}]));
  el.hidden = false;
}
// 📊 Every provider's quota (owner 2026-11-25, card dash-status-provider-quotas): providers.json from
// mc-providers-json.timer (5 min; same data as Discord /usage, shortened account names). One collapsed
// <details> per provider; its <summary> = name, worst % used, next reset, state; open it for per-account rows.
let PROV = null;
function drawProviders(box, left) {
  if (!PROV || !(PROV.providers || []).length) return false;
  const now = Date.now(), open = new Set([...box.querySelectorAll("details.prov[open]")].map(d => d.dataset.id)); // keep open ones open on redraw
  const icon = {ok: "🟢", warn: "🟡", full: "🔴", unknown: "⚪"};
  const rdot = r => r.status !== "ok" && r.status !== "warning" || r.pct >= 100 ? "🔴" : r.pct >= 80 || r.status === "warning" ? "🟡" : "🟢";
  const reset = t => t && t > now ? "resets in " + left(t - now) : "";
  const age = now - PROV.generatedAt;
  const head = el("div", "sl", "📊 Providers · " + PROV.providers.length + (age > 20 * 60000 ? " · ⚠️ " + left(age) + " old" : ""));
  const list = PROV.providers.map(p => {
    const d = el("details", "prov"); d.dataset.id = p.id; if (open.has(p.id)) d.open = true;
    const s = el("summary");
    s.append(el("span", "pn", p.dot + " " + p.name), el("span", "pp", p.worstPct == null ? "n/a" : p.worstPct + "%"), el("span", "ps", icon[p.state] || "⚪"));
    const r = reset(p.nextReset); if (r) s.append(el("span", "pr", r));
    d.append(s);
    const body = el("div", "pb");
    body.append(el("div", "pm", p.accounts + " account" + (p.accounts === 1 ? "" : "s") + (p.note ? " · " + p.note : "")));
    if (p.id === "anthropic" && LIM && LIM.banked) body.append(el("div", "pm", "✦ " + LIM.banked + " banked reset" + (LIM.banked === 1 ? "" : "s") + (LIM.autoRedeem === "yes" ? " (auto)" : "")));
    let acct = null;
    for (const w of p.rows) {
      if (w.account !== acct) { acct = w.account; body.append(el("div", "pa", "👤 " + acct)); }
      body.append(el("div", "pw", [rdot(w), w.pct + "%", w.name, w.window, reset(w.resetsAt)].filter(Boolean).join(" · ")));
    }
    d.append(body);
    return d;
  });
  box.replaceChildren(head, ...list);
  box.hidden = false;
  return true;
}
const loadLimits = () => Promise.all([get("limits.json").catch(() => null), get("providers.json").catch(() => null)]).then(([l, p]) => { LIM = l || LIM; PROV = p || PROV; drawLimits(); }); // a failed poll keeps the last good data
loadLimits();
setInterval(() => { if (!document.hidden) loadLimits(); }, 60000);
setInterval(() => { if (!document.hidden) drawLimits(); }, 30000);

// ---------- 🧭 Overseer (owner 2026-11-02, card job-overseer): overseer.json from mc-overseer (mc-tick, 1 min) ----------
function drawOverseer(o) {
  const el = $("ovs");
  if (!el) return;
  if (!o || !o.generated) { el.hidden = true; return; }
  const age = Math.round((Date.now() - o.generated) / 60000);
  const live = (o.flags || []).filter(f => !f.observe);
  const names = {a: "PR done", b: "CI queued", c: "wait loop", d: "pane idle", e: "4 h"};
  el.replaceChildren(tree([{t: "🧭 Overseer · last run " + (age < 1 ? "now" : age < 90 ? age + "m" : Math.round(age / 60) + "h") + (age > 5 ? " ⚠️" : "") + " · " + (o.cards || []).length + " running",
    sub: [live.length ? {t: live.length + " flag" + (live.length === 1 ? "" : "s") + " open:", sub: live.map(f => "• " + (names[f.flag] || f.flag) + ": " + f.card)} : "no flags open"]}]));
  el.hidden = false;
}
const loadOverseer = () => get("overseer.json").then(drawOverseer).catch(() => drawOverseer(null));
loadOverseer();
setInterval(() => { if (!document.hidden) loadOverseer(); }, 60000);

let nsText = "";
const loadNeedSteps = () => get("needsteps.json").then(m => m, () => null).then(m => {
  const ids = m && Array.isArray(m.ids) ? m.ids.map(String) : null, t = JSON.stringify([ids, m && m.rows, !!m && Date.now() - (+m.at || 0) > 600e3]);
  if (m && Array.isArray(m.rows)) { NR = m.rows; NRC = new Set(NR.map(r => r.kind === "card" && r.card).filter(Boolean)); NRAT = +m.at || 0; } // a failed load keeps the last list
  NS = ids && Date.now() - (+m.at || 0) < 600e3 ? new Set(ids) : null; // older than 10 min: the bot is down, unknown (mc_steps FRESH_S)
  if (t !== nsText) { nsText = t; if (D) requestDraw(); }
});
loadNeedSteps();
setInterval(() => { if (!document.hidden) loadNeedSteps(); }, 30000);

// ---------- 🧭 Map (owner 2026-10-30, card live-state-chart): bird's-eye dependency graph of unfinished cards ----------
// Lanes = stack (else area), columns = blocker depth (a card sits right of everything that blocks it).
// Owner 2026-10-31 (card dashboard-autoflow): box colour = stack; the emoji in the top-right corner = status (MAPS legend).
// ⛔N = this card blocks N unfinished cards downstream (bottleneck when N >= 2). Red edges = the longest blocker chain.
// Same blocker edges as the card chips (index(): blockedBy + reverse blocks). Redrawn on the normal 10 s refresh.
const MAPC = {waiting: "#d9822b", open: "#c9a227", blocked: "#c0392b", running: "#2f9e44", partial: "#3b6fc4", planned: "#7b5cc4", backlog: "#666", done: "#444"};
let mapStack = "all", mapState = "all", mapChain = false;
const MAP_PZ = { scale: 1, tx: 0, ty: 0, fitNeeded: true, key: "", sw: 0, sh: 0, ctrl: null };
function applyMapTransform() {
  const vp = $("map-viewport");
  if (vp) vp.setAttribute("transform", "translate(" + MAP_PZ.tx.toFixed(1) + "," + MAP_PZ.ty.toFixed(1) + ") scale(" + MAP_PZ.scale.toFixed(3) + ")");
  const pct = $("map-zoom-pct");
  if (pct && typeof FMPinchZoom !== "undefined") pct.textContent = FMPinchZoom.formatPercent(MAP_PZ.scale);
}
function fitMapCanvas() {
  const box = $("map-canvas-wrap");
  if (!box || typeof FMPinchZoom === "undefined") return;
  const cw = box.clientWidth || 640, ch = box.clientHeight || 380;
  const next = FMPinchZoom.fitBounds(cw, ch, MAP_PZ.sw || 640, MAP_PZ.sh || 340, { pad: 20, minScale: 0.2, maxFitScale: 1.0, minMargin: 10 });
  MAP_PZ.tx = next.tx; MAP_PZ.ty = next.ty; MAP_PZ.scale = next.scale; MAP_PZ.fitNeeded = false;
  applyMapTransform();
}
const STACKC = ["#3b6fc4", "#2f9e44", "#8e44ad", "#16808a", "#d35400", "#b7950b", "#5d6d7e", "#1f618d", "#6c7a1e", "#7d5a3c", "#4b4fa8", "#2e7d6b"]; // no red: red outlines mark bottlenecks and the longest chain
let laneIdx = {}; // stack -> colour slot, by sorted position among all unfinished stacks (neighbour lanes never share a colour)
const stackColor = k => STACKC[(laneIdx[k] || 0) % STACKC.length];
// Status in the box corner, first match wins: on you > running > restarted by the auditor > scheduled > backlog > blocked > planned > in progress.
const MAPS = [["owner", "✍️", "Waiting on you"], ["running", "⚙️", "Running"], ["flow", "▶️", "The auditor sent it to a sweep"], ["scheduled", "🗓️", "Scheduled (waits for a timer)"],
  ["backlog", "🗃️", "Backlog (parked)"], ["blocked", "🔒", "Blocked by another card or job"], ["planned", "🗺️", "Planned"], ["progress", "🔧", "In progress (queued, no live job yet)"], ["check", "❔", "Unclear; the auditor checks it"]];
const MAPE = Object.fromEntries(MAPS.map(([k, e]) => [k, e]));
function mapStatus(i, G) {
  if (needsOwner(i) || i._track === "owner") return "owner";
  if (i.s === "running") return "running";
  if (AUD.flow[i._id]) return "flow";
  if (isScheduled(i)) return "scheduled";
  if (i.s === "backlog") return "backlog";
  if (i.s === "blocked" || G.by(i).length || (i._roots && i._roots.length)) return "blocked";
  if (i.s === "planned") return "planned";
  if (i.s === "partial") return "progress";
  return "check";
}
function mapGraph() {
  const act = D.items.filter(i => i.s !== "done"), A = new Set(act);
  const by = i => [...i._by].filter(b => A.has(b)), un = i => [...i._un].filter(d => A.has(d));
  const dep = new Map(), down = new Map(), stack = new Set();
  const depth = i => { if (dep.has(i)) return dep.get(i); if (stack.has(i)) return 0; stack.add(i); const v = by(i).reduce((m, b) => Math.max(m, depth(b) + 1), 0); stack.delete(i); dep.set(i, v); return v; };
  const reach = i => { if (down.has(i)) return down.get(i); const seen = new Set(), st = [i]; while (st.length) un(st.pop()).forEach(d => { if (!seen.has(d) && d !== i) { seen.add(d); st.push(d); } }); down.set(i, seen.size); return seen.size; };
  act.forEach(i => { depth(i); reach(i); });
  // Longest chain: deepest card, then walk back through the deepest blocker.
  // Cycle-safe (review 2026-10-30): a visited set ends the walk inside a blocker loop; hotE keeps only the chain's own edges.
  let tip = act.reduce((m, i) => !m || dep.get(i) > dep.get(m) ? i : m, null); const chain = new Set(), hotE = new Set();
  if (tip && dep.get(tip) > 0) while (tip && !chain.has(tip)) { chain.add(tip); if (!(dep.get(tip) > 0)) break; const nx = by(tip).filter(x => !chain.has(x)).reduce((m, x) => !m || dep.get(x) > dep.get(m) ? x : m, null); if (nx) hotE.add(nx._id + ">" + tip._id); tip = nx; }
  return {act, by, un, dep, down, chain, hotE};
}
const laneOf = i => i.stack || i.area || "other";
const CODE_MAP_LINKS = [
  {id: "omp-discord-bot", label: "🤖 OMP Discord Bot", path: "/reports/code-maps/omp-discord-bot/index.html"},
  {id: "vertex", label: "📈 Vertex", path: "/reports/code-maps/vertex/index.html"},
  {id: "example-org-os", label: "🏛️ Example Org OS", path: "/reports/code-maps/example-org-os/index.html"},
];
function buildCodeMapsStrip() {
  const bar = el("div", "cm-strip"); bar.id = "code-maps-strip";
  const lbl = el("span", "cm-lbl", "🗺️ Code maps:"); bar.append(lbl);
  for (const m of CODE_MAP_LINKS) {
    const b = el("button", "cm-btn", m.label); b.type = "button";
    b.dataset.view = m.path; b.dataset.title = "Code map: " + m.id;
    bar.append(b);
  }
  const all = el("a", "cm-btn cm-all", "📚 All maps ↗");
  all.href = "/reports/code-maps/"; all.target = "_blank"; all.rel = "noopener";
  bar.append(all);
  return bar;
}
function drawMap(q) {
  const s = $("s"), l = $("l");
  if (MAP_PZ.ctrl) { MAP_PZ.ctrl.destroy(); MAP_PZ.ctrl = null; }
  s.innerHTML = ""; l.innerHTML = ""; topStrips(false);
  l.append(buildCodeMapsStrip());
  const G = mapGraph(), linked = i => G.by(i).length || G.un(i).length;
  const lanesAll = [...new Set(G.act.map(laneOf))].sort(); laneIdx = Object.fromEntries(lanesAll.map((k, n) => [k, n]));
  if (mapStack !== "all" && !lanesAll.includes(mapStack)) mapStack = "all";
  if (mapState !== "all" && !G.act.some(i => i.s === mapState)) mapState = "all";
  const sel = (opts, cur, set, lbl) => { const x = el("select", "st"); x.setAttribute("aria-label", lbl); opts.forEach(([v, t]) => { const o = el("option", "", t); o.value = v; if (v === cur) o.selected = true; x.append(o); }); x.onchange = () => { set(x.value); draw(); }; return x; };
  s.append(sel([["all", "All stacks"], ...lanesAll.map(k => [k, k + " " + G.act.filter(i => laneOf(i) === k).length])], mapStack, v => mapStack = v, "Stack filter"));
  s.append(sel([["all", "All states"], ...Object.keys(MAPC).filter(k => k !== "done" && G.act.some(i => i.s === k)).map(k => [k, E[k] + " " + G.act.filter(i => i.s === k).length])], mapState, v => mapState = v, "State filter"));
  const cb = el("button", "st" + (mapChain ? " on" : ""), "🔗 Only blocked chains"); cb.type = "button"; cb.onclick = () => { mapChain = !mapChain; draw(); }; s.append(cb);
  const nodes = G.act.filter(i => (mapStack === "all" || laneOf(i) === mapStack) && (mapState === "all" || i.s === mapState) && (!mapChain || linked(i)) && (!q || (i.t + " " + i._id + " " + (i.n || "")).toLowerCase().includes(q)));
  const bott = G.act.filter(i => G.down.get(i) >= 2).sort((a, b) => G.down.get(b) - G.down.get(a));
  const sum = el("div", "sub"); sum.append(tree([nodes.length + " shown of " + G.act.length + " unfinished cards", G.act.filter(i => G.by(i).length).length + " blocked by another card", "longest chain " + G.chain.size, bott.length ? {t: "bottlenecks:", sub: bott.slice(0, 5).map(i => "• " + i._id + " ⛔" + G.down.get(i))} : "bottlenecks: none"]));
  l.append(sum);
  if (!nodes.length) { l.append(el("div", "empty", "No cards match these filters.")); return; }
  const W = 190, H = 34, GX = 46, GY = 10, LH = 22, N = new Set(nodes), pos = new Map(), lanes = [...new Set(nodes.map(laneOf))].sort();
  const maxD = Math.max(...nodes.map(i => linked(i) ? G.dep.get(i) : 0)), GC = Math.max(maxD + 1, Math.floor((l.clientWidth - 20) / (W + GX)) || 1);
  let y = 8; const laneY = [];
  lanes.forEach(k => {
    // Linked cards use depth columns; cards with no blocker edge fill a grid below them (keeps the map compact).
    const cols = {}, iso = [], mine = nodes.filter(i => laneOf(i) === k).sort((a, b) => G.down.get(b) - G.down.get(a) || a.s.localeCompare(b.s));
    mine.forEach(i => (linked(i) ? (cols[G.dep.get(i)] = cols[G.dep.get(i)] || []) : iso).push(i));
    const lr = Object.values(cols).reduce((m, c) => Math.max(m, c.length), 0), ir = Math.ceil(iso.length / GC), rows = lr + ir; laneY.push([k, y, rows]);
    Object.entries(cols).forEach(([d, c]) => c.forEach((i, r) => pos.set(i, [10 + d * (W + GX), y + LH + r * (H + GY)])));
    iso.forEach((i, n) => pos.set(i, [10 + (n % GC) * (W + GX), y + LH + (lr + Math.floor(n / GC)) * (H + GY)]));
    y += LH + rows * (H + GY) + 14;
  });
  const SW = 20 + GC * (W + GX) - GX, NS = "http://www.w3.org/2000/svg";
  const mk = (t, a, txt) => { const e = document.createElementNS(NS, t); Object.entries(a).forEach(([k, v]) => e.setAttribute(k, v)); if (txt != null) e.textContent = txt; return e; };
  const svg = mk("svg", {id: "map-svg", class: "pz-svg", role: "group", "aria-label": "Card dependency map", style: "font:12px system-ui,sans-serif;display:block"});
  const defs = mk("defs", {}); const mkr = mk("marker", {id: "arr", viewBox: "0 0 10 10", refX: 9, refY: 5, markerWidth: 6, markerHeight: 6, orient: "auto"}); mkr.append(mk("path", {d: "M0,0 L10,5 L0,10 z", fill: "#8899aa"})); defs.append(mkr); svg.append(defs);
  const vp = mk("g", {id: "map-viewport"});
  laneY.forEach(([k, ly, rows], n) => { vp.append(mk("rect", {x: 0, y: ly, width: SW, height: LH + rows * (H + GY) + 4, fill: n % 2 ? "rgba(255,255,255,.04)" : "rgba(255,255,255,.08)", rx: 6})); vp.append(mk("rect", {x: 8, y: ly + 5, width: 12, height: 12, rx: 3, fill: stackColor(k)})); vp.append(mk("text", {x: 26, y: ly + 15, fill: "#e6edf3", "font-weight": 700}, k)); });
  nodes.forEach(i => G.by(i).forEach(b => {
    if (!N.has(b)) return; const [x1, y1] = pos.get(b), [x2, y2] = pos.get(i), hot = G.hotE.has(b._id + ">" + i._id);
    const ax = x1 + W, ay = y1 + H / 2, bx = x2, by2 = y2 + H / 2, mx = (ax + bx) / 2;
    vp.append(mk("path", {d: "M" + ax + "," + ay + " C" + mx + "," + ay + " " + mx + "," + by2 + " " + bx + "," + by2, fill: "none", stroke: hot ? "#e5484d" : "#8899aa", "stroke-width": hot ? 3 : 1.5, "marker-end": "url(#arr)", opacity: .9}));
  }));
  nodes.forEach(i => {
    const [x, y0] = pos.get(i), dn = G.down.get(i), st = mapStatus(i, G), a = mk("a", {href: "?item=" + encodeURIComponent(i._id), "data-map": i._id, "data-status": st});
    const t = mk("title", {}, i.t + "\n" + MAPE[st] + " " + MAPS.find(m => m[0] === st)[2] + (st === "flow" ? " (" + AUD.flow[i._id].kind + ": " + AUD.flow[i._id].why + ")" : "") + "\n" + E[i.s] + " · " + laneOf(i) + (dn ? "\nblocks " + dn + " downstream" : "") + (G.by(i).length ? "\nblocked by:\n  • " + G.by(i).map(b => b._id).join("\n  • ") : ""));
    a.append(t, mk("rect", {x, y: y0, width: W, height: H, rx: 7, fill: stackColor(laneOf(i)), stroke: dn >= 2 ? "#ff4d4f" : G.chain.has(i) ? "#e5484d" : "rgba(0,0,0,.3)", "stroke-width": dn >= 2 ? 3 : G.chain.has(i) ? 2 : 1}));
    const lbl = String(i.t); a.append(mk("text", {x: x + 7, y: y0 + 14, fill: "#fff", "font-weight": 600}, lbl.length > 24 ? lbl.slice(0, 23) + "…" : lbl));
    a.append(mk("circle", {cx: x + W - 12, cy: y0 + 12, r: 10, fill: "rgba(0,0,0,.35)"}), mk("text", {x: x + W - 12, y: y0 + 16.5, "text-anchor": "middle", "font-size": 13, class: "mapst"}, MAPE[st]));
    a.append(mk("text", {x: x + 7, y: y0 + 28, fill: "rgba(255,255,255,.8)", "font-size": 10}, (i._id.length > 24 ? i._id.slice(0, 23) + "…" : i._id) + (dn ? "  ⛔" + dn : "")));
    a.addEventListener("click", e => { if (e.ctrlKey || e.metaKey || e.button) return; e.preventDefault(); jump(i._id); });
    vp.append(a);
  });
  svg.append(vp);
  const leg = el("div", "sub maplegend"); leg.append(el("div", null, "Box colour = stack (the lane name). Corner emoji = status:"));
  const lc = el("div", "chips"); MAPS.forEach(([k, e, txt]) => { const n = nodes.filter(i => mapStatus(i, G) === k).length; if (n) lc.append(el("span", "chip", e + " " + txt + " · " + n)); }); leg.append(lc);
  leg.append(el("div", null, "Arrows: blocker → blocked card. Red outline ⛔N: blocks N cards (bottleneck). Red path: longest chain. Pinch/scroll to zoom, drag to pan, double-tap to fit, tap a card to open it."));
  const zbar = el("div", "pz-bar"); zbar.id = "map-zoom-bar";
  const mzin = el("button", "pz-btn", "＋"); mzin.type = "button"; mzin.id = "map-zoom-in"; mzin.title = "Zoom in"; mzin.setAttribute("aria-label", "Zoom in map");
  const mzout = el("button", "pz-btn", "－"); mzout.type = "button"; mzout.id = "map-zoom-out"; mzout.title = "Zoom out"; mzout.setAttribute("aria-label", "Zoom out map");
  const mpct = el("span", "pz-pct", "100%"); mpct.id = "map-zoom-pct";
  const mzfit = el("button", "pz-btn", "⊡ Fit"); mzfit.type = "button"; mzfit.id = "map-zoom-fit"; mzfit.title = "Fit map to viewport";
  const mz100 = el("button", "pz-btn", "1:1"); mz100.type = "button"; mz100.id = "map-zoom-100"; mz100.title = "Reset map zoom to 100%";
  const mhint = el("span", "pz-hint", "Pinch or scroll to zoom · drag to pan · double-tap to fit");
  zbar.append(mzin, mzout, mpct, mzfit, mz100, mhint);
  const box = el("div", "mapbox pz-canvas"); box.id = "map-canvas-wrap"; box.tabIndex = 0; box.append(svg);
  l.append(leg, zbar, box);
  const mapKey = [mapStack, mapState, mapChain ? "1" : "0", q || "", SW, y].join("|");
  MAP_PZ.sw = SW; MAP_PZ.sh = y;
  if (MAP_PZ.key !== mapKey) { MAP_PZ.key = mapKey; MAP_PZ.fitNeeded = true; }
  if (typeof FMPinchZoom !== "undefined") {
    MAP_PZ.ctrl = FMPinchZoom.attach(box, {
      minScale: 0.2,
      maxScale: 4.0,
      getState: () => ({ tx: MAP_PZ.tx, ty: MAP_PZ.ty, scale: MAP_PZ.scale }),
      setState: st => { MAP_PZ.tx = st.tx; MAP_PZ.ty = st.ty; MAP_PZ.scale = st.scale; },
      apply: applyMapTransform,
      onFit: fitMapCanvas,
    });
    mzin.onclick = () => MAP_PZ.ctrl && MAP_PZ.ctrl.zoomIn();
    mzout.onclick = () => MAP_PZ.ctrl && MAP_PZ.ctrl.zoomOut();
    mzfit.onclick = () => fitMapCanvas();
    mz100.onclick = () => MAP_PZ.ctrl && MAP_PZ.ctrl.setActualSize();
  }
  if (MAP_PZ.fitNeeded) fitMapCanvas(); else applyMapTransform();
}

// ---------- Bot observability API gate (zero 404 console errors in static fixture mode) ----------
const hasBotApiParam = () => new URLSearchParams(location.search).get("botApi") === "1" || new URLSearchParams(INIT.search).get("botApi") === "1";
function botApiEnabled() {
  return location.pathname.match(/^\/reports\/(?:firstmate|chief)(?:\/|$)/) || hasBotApiParam() || window.__MC_BOT_API === true;
}
function fmtStateVal(v) {
  if (v == null) return "";
  if (typeof v === "string") return v;
  if (typeof v === "object") {
    const parts = [];
    for (const [k, val] of Object.entries(v)) parts.push(typeof val === "object" && val !== null ? k + "." + fmtStateVal(val) : k + "." + String(val));
    return parts.join(" + ");
  }
  return String(v);
}
function fmtClockMs(ts, epochMs) {
  const ms = typeof epochMs === "number" && isFinite(epochMs) ? epochMs : (typeof ts === "number" ? ts : Date.parse(String(ts || "")));
  if (!ms || isNaN(ms)) return "--:--:--.---";
  const d = new Date(ms), pad = (n, w) => String(n).padStart(w || 2, "0");
  return pad(d.getHours()) + ":" + pad(d.getMinutes()) + ":" + pad(d.getSeconds()) + "." + pad(d.getMilliseconds(), 3);
}
function fmtElapsed(ms) {
  if (!ms || !isFinite(ms)) return "–";
  const s = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (s < 60) return s + "s";
  if (s < 3600) return Math.floor(s / 60) + "m " + (s % 60) + "s";
  return Math.floor(s / 3600) + "h " + Math.floor((s % 3600) / 60) + "m";
}
function safeJson(v, maxLen) {
  if (v === undefined) return "";
  if (typeof v === "string") return maxLen && v.length > maxLen ? v.slice(0, maxLen - 1) + "…" : v;
  try {
    const s = JSON.stringify(v);
    return maxLen && s.length > maxLen ? s.slice(0, maxLen - 1) + "…" : s;
  } catch (e) { return String(v); }
}
function safePrettyJson(v) {
  if (v === undefined) return "undefined";
  if (typeof v === "string") return v;
  try { return JSON.stringify(v, null, 2); } catch (e) { return String(v); }
}

// ---------- 🪵 Bot Logs (#t-logs, ?tab=logs, #p-logs) ----------
const LOG_LEVELS = ["ALL", "STATE", "ERROR", "WARN", "INFO", "DEBUG", "TRACE"];
const LOG_MAX_BUF = 2000, LOG_MAX_DOM = 400;
const LOGS = {
  entries: [],
  bySeq: new Set(),
  lastSeq: 0,
  startedAt: null,
  stats: null,
  level: "ALL",
  machine: "all",
  search: "",
  globalQ: "",
  paused: false,
  autoScroll: true,
  newestFirst: true,
  status: "idle", // idle | connecting | live | paused | offline
  statusNote: "",
  expanded: new Set(),
  es: null,
  reconnectT: null,
  renderT: null,
  renderScrollPending: false,
  backoffMs: 3000,
  loading: false,
  loadedOnce: false,
  panel: null,
};
function resetLogsForRestart(newStartedAt) {
  LOGS.entries = [];
  LOGS.bySeq.clear();
  LOGS.expanded.clear();
  LOGS.lastSeq = 0;
  if (newStartedAt !== undefined) LOGS.startedAt = newStartedAt;
}
function handleBotStats(stats, fromSse) {
  if (!stats || typeof stats !== "object") return false;
  LOGS.stats = stats;
  const nextStartedAt = stats.startedAt != null ? String(stats.startedAt) : null;
  const restarted = (nextStartedAt !== null && LOGS.startedAt !== null && nextStartedAt !== LOGS.startedAt)
    || (typeof stats.totalEmitted === "number" && stats.totalEmitted < LOGS.lastSeq);
  if (restarted) {
    resetLogsForRestart(nextStartedAt);
    updateLogsUI();
    if (fromSse && tab === "logs" && !LOGS.paused && !document.hidden) {
      openLogsStream();
      return true;
    }
  } else if (nextStartedAt !== null) {
    LOGS.startedAt = nextStartedAt;
  }
  return false;
}
function scheduleLogsRender(withScroll) {
  if (withScroll) LOGS.renderScrollPending = true;
  if (LOGS.renderT) return;
  LOGS.renderT = setTimeout(() => {
    LOGS.renderT = null;
    const doScroll = LOGS.renderScrollPending;
    LOGS.renderScrollPending = false;
    updateLogsUI();
    if (doScroll && LOGS.autoScroll && LOGS.panel) {
      const list = LOGS.panel.querySelector(".log-list");
      if (list) { if (LOGS.newestFirst) list.scrollTop = 0; else list.scrollTop = list.scrollHeight; }
    }
  }, 80);
}
function normalizeLogEntry(raw) {
  if (!raw || typeof raw !== "object") return null;
  const seq = Number(raw.seq);
  const lvl = String(raw.level || "INFO").toUpperCase();
  const level = lvl !== "ALL" && LOG_LEVELS.includes(lvl) ? lvl : "INFO";
  const epochMs = typeof raw.epochMs === "number" ? raw.epochMs : (typeof raw.ts === "number" ? raw.ts : Date.parse(String(raw.ts || "")) || Date.now());
  const ts = typeof raw.ts === "string" && raw.ts ? raw.ts : new Date(epochMs).toISOString();
  const corr = raw.correlation || raw.corr || {};
  return {
    seq: isFinite(seq) && seq > 0 ? seq : (LOGS.lastSeq + 1),
    ts,
    epochMs,
    level,
    file: String(raw.file || ""),
    line: raw.line != null ? raw.line : "",
    fn: String(raw.fn || ""),
    varName: String(raw.varName || ""),
    label: String(raw.label || ""),
    value: raw.value,
    formatted: String(raw.formatted || ""),
    privacy: raw.privacy || "standard",
    machineId: raw.machineId || "",
    actorId: raw.actorId || "",
    prevState: raw.prevState != null ? fmtStateVal(raw.prevState) : "",
    nextState: raw.nextState != null ? fmtStateVal(raw.nextState) : "",
    eventType: raw.eventType || "",
    stateContext: raw.stateContext,
    jobId: raw.jobId || corr.jobId || "",
    channelId: raw.channelId || corr.channelId || "",
    runId: raw.runId || corr.runId || "",
    cardId: raw.cardId || corr.cardId || "",
    stack: raw.stack || "",
  };
}
function ingestLogEntry(raw) {
  const e = normalizeLogEntry(raw);
  if (!e) return false;
  if (LOGS.bySeq.has(e.seq)) return false;
  LOGS.bySeq.add(e.seq);
  LOGS.entries.push(e);
  if (e.seq > LOGS.lastSeq) LOGS.lastSeq = e.seq;
  if (LOGS.entries.length > LOG_MAX_BUF) {
    const drop = LOGS.entries.splice(0, LOGS.entries.length - LOG_MAX_BUF);
    drop.forEach(d => { LOGS.bySeq.delete(d.seq); LOGS.expanded.delete(d.seq); });
  }
  return true;
}
function stopLogsStream() {
  clearTimeout(LOGS.reconnectT); LOGS.reconnectT = null;
  if (LOGS.es) { try { LOGS.es.close(); } catch (e) {} LOGS.es = null; }
  if (LOGS.status === "live" || LOGS.status === "connecting") LOGS.status = LOGS.paused ? "paused" : "idle";
}
function openLogsStream() {
  stopLogsStream();
  if (!botApiEnabled() || tab !== "logs" || LOGS.paused || document.hidden || typeof EventSource !== "function") return;
  let es;
  try {
    es = new EventSource("api/bot/logs/stream?afterSeq=" + encodeURIComponent(String(LOGS.lastSeq || 0)));
  } catch (e) {
    LOGS.status = "offline"; LOGS.statusNote = "Live log stream unavailable"; updateLogsUI(); return;
  }
  LOGS.es = es;
  LOGS.status = "connecting";
  updateLogsHeader();
  const onLogMsg = ev => {
    if (LOGS.es !== es) return;
    LOGS.status = "live"; LOGS.statusNote = ""; LOGS.backoffMs = 3000;
    let parsed = null;
    try { parsed = JSON.parse(ev.data); } catch (e) { return; }
    if (parsed && typeof parsed === "object" && parsed.type === "hello") {
      if (parsed.stats && handleBotStats(parsed.stats, true)) return;
      updateLogsHeader();
      return;
    }
    const entry = parsed && parsed.entry ? parsed.entry : parsed;
    if (ingestLogEntry(entry)) {
      scheduleLogsRender(true);
    } else {
      updateLogsHeader();
    }
  };
  es.onopen = () => { if (LOGS.es !== es) return; LOGS.status = "live"; LOGS.statusNote = ""; LOGS.backoffMs = 3000; updateLogsHeader(); };
  es.addEventListener("log", onLogMsg);
  es.onmessage = onLogMsg;
  es.onerror = () => {
    if (LOGS.es !== es) return;
    try { es.close(); } catch (e) {}
    LOGS.es = null;
    if (tab !== "logs" || LOGS.paused) return;
    LOGS.status = "offline";
    LOGS.statusNote = "Bot log stream disconnected — retrying…";
    updateLogsHeader();
    clearTimeout(LOGS.reconnectT);
    const wait = LOGS.backoffMs;
    LOGS.backoffMs = Math.min(12000, LOGS.backoffMs * 2);
    LOGS.reconnectT = setTimeout(() => { if (tab === "logs" && !LOGS.paused && !document.hidden) openLogsStream(); }, wait);
  };
}
function fetchInitialLogs(force) {
  if (!botApiEnabled()) {
    stopLogsStream();
    LOGS.status = "offline";
    LOGS.statusNote = "Bot observability stream offline / fixture mode";
    updateLogsUI();
    return;
  }
  if (LOGS.loading && !force) return;
  LOGS.loading = true;
  LOGS.status = LOGS.paused ? "paused" : "connecting";
  LOGS.statusNote = "";
  updateLogsHeader();
  window.fetch("api/bot/logs?limit=250", {cache: "no-store"}).then(r => {
    if (!r.ok) return {__err: "Bot observability API offline (HTTP " + r.status + ")"};
    return r.json().catch(() => ({__err: "Invalid JSON from bot logs API"}));
  }).then(data => {
    LOGS.loading = false;
    if (!data || data.__err) {
      stopLogsStream();
      LOGS.status = "offline";
      LOGS.statusNote = (data && data.__err) || "Bot observability stream offline";
      updateLogsUI();
      return;
    }
    if (data.stats) handleBotStats(data.stats, false);
    const list = Array.isArray(data.entries) ? data.entries : [];
    list.forEach(ingestLogEntry);
    LOGS.entries.sort((a, b) => a.seq - b.seq);
    LOGS.loadedOnce = true;
    LOGS.backoffMs = 3000;
    if (LOGS.paused) { LOGS.status = "paused"; LOGS.statusNote = ""; }
    else if (tab === "logs" && !document.hidden) { LOGS.status = "live"; LOGS.statusNote = ""; openLogsStream(); }
    else { LOGS.status = "idle"; }
    updateLogsUI();
  }).catch(() => {
    LOGS.loading = false;
    stopLogsStream();
    LOGS.status = "offline";
    LOGS.statusNote = "Bot observability stream offline / unreachable";
    updateLogsUI();
  });
}
function ensureLogsLive() {
  if (!botApiEnabled()) { LOGS.status = "offline"; LOGS.statusNote = "Bot observability stream offline / fixture mode"; updateLogsUI(); return; }
  if (!LOGS.loadedOnce) { fetchInitialLogs(false); return; }
  if (!LOGS.paused && !LOGS.es && tab === "logs" && !document.hidden) openLogsStream();
  updateLogsUI();
}
function filterLogEntries() {
  const q = (LOGS.search + " " + LOGS.globalQ).trim().toLowerCase();
  const terms = q ? q.split(/\s+/).filter(Boolean) : [];
  return LOGS.entries.filter(e => {
    if (LOGS.level !== "ALL" && e.level !== LOGS.level) return false;
    if (LOGS.machine !== "all" && e.machineId !== LOGS.machine) return false;
    if (terms.length) {
      const hay = (e.file + ":" + e.line + " " + e.fn + " " + e.varName + " " + e.label + " " + e.formatted + " " +
        safeJson(e.value, 600) + " " + e.jobId + " " + e.channelId + " " + e.runId + " " + e.cardId + " " +
        e.machineId + " " + e.actorId + " " + e.prevState + " " + e.nextState + " " + e.eventType).toLowerCase();
      if (!terms.every(t => hay.includes(t))) return false;
    }
    return true;
  });
}
function exportLogsNdjson() {
  const rows = filterLogEntries();
  const text = rows.map(e => JSON.stringify(e)).join("\n") + (rows.length ? "\n" : "");
  const blob = new Blob([text], {type: "application/x-ndjson;charset=utf-8"});
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url; a.download = "bot-logs-" + new Date().toISOString().replace(/[:.]/g, "-") + ".ndjson";
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  toast("Exported " + rows.length + " log entries (NDJSON)");
}
function buildLogsPanel() {
  const sec = el("section", "logs-view"); sec.id = "p-logs"; sec.setAttribute("aria-label", "Live Discord bot logs");
  const bar = el("div", "log-bar");
  const st = el("span", "log-pill offline", "⚪ Offline"); st.id = "log-status";
  const pauseBtn = el("button", "log-btn", "⏸️ Pause"); pauseBtn.type = "button"; pauseBtn.id = "log-pause";
  pauseBtn.onclick = () => {
    LOGS.paused = !LOGS.paused;
    if (LOGS.paused) { stopLogsStream(); LOGS.status = "paused"; LOGS.statusNote = ""; }
    else { if (LOGS.loadedOnce) openLogsStream(); else fetchInitialLogs(true); }
    updateLogsUI();
  };
  const clearBtn = el("button", "log-btn", "🧹 Clear"); clearBtn.type = "button"; clearBtn.id = "log-clear";
  clearBtn.onclick = () => {
    LOGS.entries = []; LOGS.bySeq.clear(); LOGS.expanded.clear();
    if (LOGS.stats && typeof LOGS.stats.totalEmitted === "number" && LOGS.stats.totalEmitted < LOGS.lastSeq) LOGS.lastSeq = LOGS.stats.totalEmitted;
    updateLogsUI();
  };
  const autoBtn = el("button", "log-btn on", "⬇️ Auto-scroll"); autoBtn.type = "button"; autoBtn.id = "log-autoscroll"; autoBtn.setAttribute("aria-pressed", "true");
  autoBtn.onclick = () => { LOGS.autoScroll = !LOGS.autoScroll; updateLogsHeader(); };
  const ordBtn = el("button", "log-btn", "⇅ Newest first"); ordBtn.type = "button"; ordBtn.id = "log-order";
  ordBtn.onclick = () => { LOGS.newestFirst = !LOGS.newestFirst; updateLogsUI(); };
  const refBtn = el("button", "log-btn", "🔄 Refresh"); refBtn.type = "button"; refBtn.id = "log-refresh";
  refBtn.onclick = () => fetchInitialLogs(true);
  const expBtn = el("button", "log-btn", "⬇️ Export NDJSON"); expBtn.type = "button"; expBtn.id = "log-export";
  expBtn.onclick = exportLogsNdjson;
  const stats = el("span", "log-stats", ""); stats.id = "log-stats";
  bar.append(st, pauseBtn, clearBtn, autoBtn, ordBtn, refBtn, expBtn, stats);

  const lvls = el("div", "log-levels"); lvls.id = "log-levels";
  LOG_LEVELS.forEach(lv => {
    const b = el("button", "log-lvl" + (lv === LOGS.level ? " on" : "")); b.type = "button"; b.dataset.level = lv;
    b.append(document.createTextNode(lv + " "), el("span", "cnt", "0"));
    b.onclick = () => { LOGS.level = lv; updateLogsUI(); };
    lvls.append(b);
  });

  const flt = el("div", "log-filters");
  const msel = el("select"); msel.id = "log-machine"; msel.setAttribute("aria-label", "Filter by state machine");
  msel.append(new Option("All machines", "all"));
  msel.onchange = () => { LOGS.machine = msel.value; updateLogsUI(); };
  const inp = el("input"); inp.id = "log-search"; inp.type = "search";
  inp.placeholder = "Filter file, line, fn, var, state, event, job, channel, run, card…";
  inp.setAttribute("aria-label", "Filter bot logs");
  inp.oninput = () => { LOGS.search = inp.value; renderLogsList(); updateLogsHeader(); };
  flt.append(msel, inp);

  const banner = el("div", "log-banner"); banner.id = "log-banner"; banner.hidden = true;
  const list = el("div", "log-list"); list.id = "log-list";
  sec.append(bar, lvls, flt, banner, list);
  return sec;
}
function updateLogsHeader() {
  if (!LOGS.panel) return;
  const st = LOGS.panel.querySelector("#log-status");
  if (st) {
    const map = {live: ["live", "🟢 Live"], paused: ["paused", "⏸️ Paused"], connecting: ["paused", "🟡 Connecting…"], offline: ["offline", "⚪ Offline"], idle: ["offline", "⚪ Idle"]};
    const [cls, txt] = map[LOGS.status] || map.offline;
    st.className = "log-pill " + cls;
    setText(st, txt);
  }
  const pb = LOGS.panel.querySelector("#log-pause");
  if (pb) { setText(pb, LOGS.paused ? "▶️ Resume" : "⏸️ Pause"); pb.classList.toggle("on", LOGS.paused); }
  const ab = LOGS.panel.querySelector("#log-autoscroll");
  if (ab) { ab.classList.toggle("on", LOGS.autoScroll); ab.setAttribute("aria-pressed", String(LOGS.autoScroll)); }
  const ob = LOGS.panel.querySelector("#log-order");
  if (ob) setText(ob, LOGS.newestFirst ? "⇅ Newest first" : "⇅ Oldest first");
  const bn = LOGS.panel.querySelector("#log-banner");
  if (bn) {
    if (LOGS.status === "offline" && LOGS.statusNote) {
      bn.hidden = false;
      bn.replaceChildren(el("span", null, "⚪ " + LOGS.statusNote));
      if (botApiEnabled()) {
        const rb = el("button", "log-btn", "🔄 Retry"); rb.type = "button"; rb.onclick = () => fetchInitialLogs(true);
        bn.append(rb);
      }
    } else bn.hidden = true;
  }
  // Level counts from buffered entries
  const counts = {ALL: LOGS.entries.length, STATE: 0, ERROR: 0, WARN: 0, INFO: 0, DEBUG: 0, TRACE: 0};
  LOGS.entries.forEach(e => { if (counts[e.level] != null) counts[e.level]++; });
  LOGS.panel.querySelectorAll(".log-lvl").forEach(b => {
    const lv = b.dataset.level;
    b.classList.toggle("on", lv === LOGS.level);
    const c = b.querySelector(".cnt"); if (c) setText(c, String(counts[lv] || 0));
  });
  // Machine dropdown options
  const msel = LOGS.panel.querySelector("#log-machine");
  if (msel) {
    const machines = [...new Set(LOGS.entries.map(e => e.machineId).filter(Boolean))].sort();
    const want = ["all", ...machines];
    const cur = [...msel.options].map(o => o.value);
    if (want.join("|") !== cur.join("|")) {
      msel.replaceChildren(new Option("All machines (" + machines.length + ")", "all"), ...machines.map(m => new Option(m, m)));
      if (want.includes(LOGS.machine)) msel.value = LOGS.machine;
      else { LOGS.machine = "all"; msel.value = "all"; }
    }
  }
}
function buildLogRow(e) {
  const row = el("article", "log-row"); row.dataset.seq = String(e.seq); row.dataset.level = e.level;
  const exp = LOGS.expanded.has(e.seq);
  const head = el("div", "log-head");
  head.append(el("span", "log-ts", fmtClockMs(e.ts, e.epochMs)), el("span", "log-badge lv-" + e.level, e.level));
  if (e.file) head.append(el("span", "log-loc", e.file + (e.line !== "" ? ":" + e.line : "")));
  if (e.fn) head.append(el("span", "log-fn", e.fn + "()"));
  if (e.jobId) head.append(el("span", "log-corr", "job:" + e.jobId));
  if (e.channelId) head.append(el("span", "log-corr", "ch:" + e.channelId));
  if (e.runId) head.append(el("span", "log-corr", "run:" + e.runId));
  if (e.cardId) head.append(el("span", "log-corr", "card:" + e.cardId));
  const eb = el("button", "log-exp", exp ? "▾ Hide JSON" : "▸ Details"); eb.type = "button";
  head.append(eb);
  const toggle = () => {
    if (LOGS.expanded.has(e.seq)) LOGS.expanded.delete(e.seq); else LOGS.expanded.add(e.seq);
    renderLogsList();
  };
  head.onclick = toggle;
  row.append(head);

  if (e.prevState || e.nextState || e.eventType) {
    const tr = el("div", "log-trans");
    if (e.machineId || e.actorId) tr.append(el("span", "log-corr", [e.machineId, e.actorId].filter(Boolean).join("/")));
    if (e.prevState) tr.append(el("span", "log-st", e.prevState));
    if (e.prevState && (e.eventType || e.nextState)) tr.append(el("span", "log-arr", "➜"));
    if (e.eventType) tr.append(el("span", "log-ev", e.eventType));
    if (e.eventType && e.nextState) tr.append(el("span", "log-arr", "➜"));
    if (e.nextState) tr.append(el("span", "log-st", e.nextState));
    row.append(tr);
  }

  if (e.varName || e.label || e.value !== undefined) {
    const vl = el("div", "log-varline");
    if (e.varName) vl.append(el("span", "log-var", "➜ " + e.varName));
    if (e.label) vl.append(el("span", "log-lbl", e.label));
    if (e.value !== undefined) vl.append(el("span", "log-val", safeJson(e.value, 180)));
    row.append(vl);
  } else if (e.formatted) {
    row.append(el("div", "log-varline", e.formatted));
  }

  if (exp) {
    const det = el("div", "log-detail");
    if (e.formatted) det.append(el("pre", "log-pre", e.formatted));
    if (e.value !== undefined) det.append(el("pre", "log-pre", "value: " + safePrettyJson(e.value)));
    if (e.stateContext !== undefined) det.append(el("pre", "log-pre", "stateContext: " + safePrettyJson(e.stateContext)));
    row.append(det);
  }
  return row;
}
function renderLogsList() {
  if (!LOGS.panel) return;
  const list = LOGS.panel.querySelector("#log-list");
  const stats = LOGS.panel.querySelector("#log-stats");
  const filtered = filterLogEntries();
  const ordered = LOGS.newestFirst ? filtered.slice(-LOG_MAX_DOM).reverse() : filtered.slice(-LOG_MAX_DOM);
  if (stats) {
    const extra = LOGS.stats && typeof LOGS.stats.totalEmitted === "number" ? " · total " + LOGS.stats.totalEmitted : "";
    setText(stats, ordered.length + " / " + filtered.length + " shown (" + LOGS.entries.length + " buf" + extra + ")");
  }
  if (!ordered.length) {
    const msg = LOGS.status === "offline" && !LOGS.entries.length
      ? "Connect via the live bot proxy (/reports/chief/ or ?botApi=1) to stream real-time Turbo Console Logs."
      : LOGS.entries.length ? "No log entries match the current level/machine/search filter." : "Waiting for bot log entries…";
    list.replaceChildren(el("div", "empty", msg));
    return;
  }
  const frag = document.createDocumentFragment();
  ordered.forEach(e => frag.append(buildLogRow(e)));
  list.replaceChildren(frag);
}
function updateLogsUI() {
  if (!LOGS.panel) return;
  updateLogsHeader();
  renderLogsList();
}
function drawLogs(q) {
  LOGS.globalQ = q || "";
  $("s").replaceChildren();
  if (!LOGS.panel) LOGS.panel = buildLogsPanel();
  const l = $("l");
  if (l.firstElementChild !== LOGS.panel || l.childElementCount !== 1) l.replaceChildren(LOGS.panel);
  ensureLogsLive();
}

// ---------- 🔀 Statecharts (#t-machines, ?tab=machines, #p-machines) ----------
const SC_ORDER = ["router", "queueOrchestrator", "runTurn", "mirrorPane", "askApproval", "cardLifecycle", "outboundDelivery"];
const SC = {
  data: null,
  selectedMachine: null,
  selectedNode: null,
  selectedEdge: null,
  showAllActors: false,
  showCompleted: false,
  status: "idle", // idle | loading | live | offline
  statusNote: "",
  loading: false,
  lastSvgSig: "",
  pollT: null,
  tx: 20, ty: 20, scale: 1,
  fitNeeded: true,
  graphBounds: {w: 800, h: 420},
  panel: null,
  pz: null,
};
function stopMachinesPoll() {
  if (SC.pollT) { clearInterval(SC.pollT); SC.pollT = null; }
}
function startMachinesPoll() {
  stopMachinesPoll();
  if (!botApiEnabled() || tab !== "machines" || document.hidden) return;
  SC.pollT = setInterval(() => {
    if (tab === "machines" && !document.hidden && botApiEnabled()) fetchStatecharts(true);
  }, 4000);
}
function fetchStatecharts(quiet) {
  if (!botApiEnabled()) {
    stopMachinesPoll();
    SC.status = "offline";
    SC.statusNote = "Bot observability stream offline / fixture mode";
    updateStatechartsUI();
    return;
  }
  if (SC.loading) return;
  SC.loading = true;
  if (!quiet) { SC.status = "loading"; SC.statusNote = ""; updateStatechartsHeader(); }
  window.fetch("api/bot/statecharts", {cache: "no-store"}).then(r => {
    if (!r.ok) return {__err: "Bot statecharts API offline (HTTP " + r.status + ")"};
    return r.json().catch(() => ({__err: "Invalid JSON from statecharts API"}));
  }).then(data => {
    SC.loading = false;
    if (!data || data.__err) {
      SC.status = "offline";
      SC.statusNote = (data && data.__err) || "Bot observability stream offline";
      updateStatechartsUI();
      return;
    }
    SC.data = data;
    SC.status = "live";
    SC.statusNote = "";
    const machines = sortedMachines(data.machines || []);
    if (!SC.selectedMachine || !machines.some(m => m.id === SC.selectedMachine)) {
      const actByM = activeCountByMachine(data);
      const hot = machines.find(m => (actByM[m.id] || 0) > 0);
      SC.selectedMachine = (hot || machines[0] || {}).id || null;
      SC.selectedNode = null; SC.selectedEdge = null; SC.fitNeeded = true;
    }
    updateStatechartsUI();
  }).catch(() => {
    SC.loading = false;
    SC.status = "offline";
    SC.statusNote = "Bot observability stream offline / unreachable";
    updateStatechartsUI();
  });
}
function ensureMachinesLive() {
  if (!botApiEnabled()) { SC.status = "offline"; SC.statusNote = "Bot observability stream offline / fixture mode"; updateStatechartsUI(); return; }
  if (!SC.data) fetchStatecharts(false);
  startMachinesPoll();
  updateStatechartsUI();
}
function sortedMachines(list) {
  return [...(list || [])].sort((a, b) => {
    const ia = SC_ORDER.indexOf(a.id), ib = SC_ORDER.indexOf(b.id);
    if (ia >= 0 && ib >= 0) return ia - ib;
    if (ia >= 0) return -1;
    if (ib >= 0) return 1;
    return String(a.id).localeCompare(String(b.id));
  });
}
function activeCountByMachine(data) {
  const out = {};
  ((data && data.activeActors) || []).forEach(a => { out[a.machineId] = (out[a.machineId] || 0) + 1; });
  return out;
}
function finalTone(state) {
  const s = (String(state.key || "") + " " + String(state.id || "") + " " + (state.tags || []).join(" ")).toLowerCase();
  if (/fail|err|reject|drop|dead|crash|deny/.test(s)) return "#ef4444";
  if (/cancel|timeout|abort|expir|skip|stop|pause/.test(s)) return "#f59e0b";
  return "#22c55e";
}
function layoutMachineGraph(machine) {
  const rawStates = Array.isArray(machine.states) ? machine.states : [];
  const states = rawStates.filter(s => s && s.id && s.id !== machine.id && (!Array.isArray(s.path) || s.path.length > 0));
  const byId = new Map(states.map(s => [s.id, s]));
  const children = new Map();
  states.forEach(s => {
    const pid = s.parentId && byId.has(s.parentId) ? s.parentId : null;
    if (!children.has(pid)) children.set(pid, []);
    children.get(pid).push(s);
  });
  const isContainer = s => (children.get(s.id) || []).length > 0;
  const leaves = states.filter(s => !isContainer(s));
  const leafSet = new Set(leaves.map(s => s.id));
  const firstLeafOf = id => {
    const s = byId.get(id); if (!s) return null;
    if (leafSet.has(s.id)) return s.id;
    const ch = children.get(s.id) || [];
    const init = ch.find(c => c.isInitial || (s.initial && c.key === s.initial)) || ch[0];
    return init ? firstLeafOf(init.id) : null;
  };
  const transitions = (machine.transitions || []).filter(t => t && byId.has(t.source) && byId.has(t.target));

  // Group into parallel bands if top-level is parallel, otherwise one band
  const roots = children.get(null) || [];
  const bands = (machine.parallel && roots.length > 1) ? roots.map(r => [r]) : [roots];
  const collectLeaves = (list, out = []) => {
    list.forEach(s => { const ch = children.get(s.id) || []; if (ch.length) collectLeaves(ch, out); else out.push(s); });
    return out;
  };

  const NW = 172, NH = 54, GX = 92, GY = 30, PADX = 18, PADTOP = 30, PADBOT = 14;
  const box = new Map(); // id -> {x, y, w, h, container}
  let curBandY = 26;

  bands.forEach(bandRoots => {
    const bLeaves = collectLeaves(bandRoots, []);
    const bSet = new Set(bLeaves.map(s => s.id));
    // Topological BFS columns inside band
    const adj = new Map(bLeaves.map(s => [s.id, []]));
    transitions.forEach(t => {
      const src = firstLeafOf(t.source), dst = firstLeafOf(t.target);
      if (src && dst && src !== dst && bSet.has(src) && bSet.has(dst)) adj.get(src).push(dst);
    });
    const col = new Map(), q = [];
    bLeaves.forEach(s => { if (s.isInitial || s.key === machine.initial) { col.set(s.id, 0); q.push(s.id); } });
    if (!q.length && bLeaves.length) { col.set(bLeaves[0].id, 0); q.push(bLeaves[0].id); }
    while (q.length) {
      const u = q.shift(), d = col.get(u);
      (adj.get(u) || []).forEach(v => { if (!col.has(v)) { col.set(v, d + 1); q.push(v); } });
    }
    bLeaves.forEach(s => { if (!col.has(s.id)) col.set(s.id, 0); });
    const cols = new Map();
    bLeaves.forEach(s => { const c = col.get(s.id); if (!cols.has(c)) cols.set(c, []); cols.get(c).push(s); });
    const sortedCols = [...cols.keys()].sort((a, b) => a - b);
    let maxRows = 1;
    sortedCols.forEach((c, ci) => {
      const list = cols.get(c);
      list.sort((a, b) => String(a.parentId || "").localeCompare(String(b.parentId || "")) || (a.isFinal ? 1 : 0) - (b.isFinal ? 1 : 0) || a.key.localeCompare(b.key));
      if (list.length > maxRows) maxRows = list.length;
      list.forEach((s, ri) => {
        box.set(s.id, {x: 40 + ci * (NW + GX), y: curBandY + PADTOP + ri * (NH + GY), w: NW, h: NH, container: false});
      });
    });
    // Wrap container bounding boxes bottom-up inside this band
    const computeBox = s => {
      const ch = children.get(s.id) || [];
      if (!ch.length) return box.get(s.id);
      const cbs = ch.map(computeBox).filter(Boolean);
      if (!cbs.length) return null;
      const x1 = Math.min(...cbs.map(b => b.x)) - PADX;
      const y1 = Math.min(...cbs.map(b => b.y)) - PADTOP;
      const x2 = Math.max(...cbs.map(b => b.x + b.w)) + PADX;
      const y2 = Math.max(...cbs.map(b => b.y + b.h)) + PADBOT;
      const b = {x: x1, y: y1, w: x2 - x1, h: y2 - y1, container: true};
      box.set(s.id, b);
      return b;
    };
    bandRoots.forEach(computeBox);
    const bandBoxes = [...bLeaves.map(s => box.get(s.id)), ...bandRoots.map(r => box.get(r.id))].filter(Boolean);
    const bandMaxY = bandBoxes.length ? Math.max(...bandBoxes.map(b => b.y + b.h)) : curBandY + NH;
    curBandY = bandMaxY + 34;
  });

  // Normalize coordinates so minX >= 36, minY >= 32
  const allBoxes = [...box.values()];
  if (allBoxes.length) {
    const minX = Math.min(...allBoxes.map(b => b.x)), minY = Math.min(...allBoxes.map(b => b.y));
    const dx = minX < 36 ? 36 - minX : 0, dy = minY < 32 ? 32 - minY : 0;
    if (dx || dy) allBoxes.forEach(b => { b.x += dx; b.y += dy; });
  }
  const w = allBoxes.length ? Math.max(...allBoxes.map(b => b.x + b.w)) + 48 : 640;
  const h = allBoxes.length ? Math.max(...allBoxes.map(b => b.y + b.h)) + 48 : 340;
  return {states, byId, children, box, transitions, w, h};
}
function applyViewportTransform() {
  if (!SC.panel) return;
  const vp = SC.panel.querySelector("#sc-viewport");
  if (vp) vp.setAttribute("transform", "translate(" + SC.tx.toFixed(1) + "," + SC.ty.toFixed(1) + ") scale(" + SC.scale.toFixed(3) + ")");
  const pct = SC.panel.querySelector("#sc-zoom-pct");
  if (pct && typeof FMPinchZoom !== "undefined") pct.textContent = FMPinchZoom.formatPercent(SC.scale);
}
function fitStatechartCanvas() {
  if (!SC.panel) return;
  const wrap = SC.panel.querySelector(".sc-canvas-wrap");
  if (!wrap) return;
  const cw = wrap.clientWidth || 640, ch = wrap.clientHeight || 380;
  const gw = SC.graphBounds.w || 640, gh = SC.graphBounds.h || 340;
  if (typeof FMPinchZoom !== "undefined") {
    const next = FMPinchZoom.fitBounds(cw, ch, gw, gh, { pad: 24, minScale: 0.35, maxFitScale: 1.1, minMargin: 10 });
    SC.scale = next.scale; SC.tx = next.tx; SC.ty = next.ty;
  } else {
    SC.scale = Math.max(0.35, Math.min(1.1, Math.min((cw - 24) / gw, (ch - 24) / gh)));
    SC.tx = Math.max(10, (cw - gw * SC.scale) / 2);
    SC.ty = Math.max(10, (ch - gh * SC.scale) / 2);
  }
  SC.fitNeeded = false;
  applyViewportTransform();
}
function buildStatechartsPanel() {
  const sec = el("section", "sc-view"); sec.id = "p-machines"; sec.setAttribute("aria-label", "Interactive XState statecharts");
  const bar = el("div", "sc-bar");
  const st = el("span", "sc-pill offline", "⚪ Offline"); st.id = "sc-status";
  const botMap = el("a", "sc-btn sc-link", "🗺️ Bot Code Map ↗"); botMap.id = "sc-bot-codemap"; botMap.href = "/reports/code-maps/omp-discord-bot/"; botMap.target = "_blank"; botMap.rel = "noopener";
  const allMaps = el("a", "sc-btn sc-link", "🗺️ All Code Maps ↗"); allMaps.id = "sc-all-codemaps"; allMaps.href = "/reports/code-maps/"; allMaps.target = "_blank"; allMaps.rel = "noopener";
  const zin = el("button", "sc-btn", "＋"); zin.type = "button"; zin.id = "sc-zoom-in"; zin.title = "Zoom in"; zin.setAttribute("aria-label", "Zoom in");
  zin.onclick = () => { if (SC.pz) SC.pz.zoomIn(); else { SC.scale = Math.min(4.0, SC.scale * 1.25); applyViewportTransform(); } };
  const zout = el("button", "sc-btn", "－"); zout.type = "button"; zout.id = "sc-zoom-out"; zout.title = "Zoom out"; zout.setAttribute("aria-label", "Zoom out");
  zout.onclick = () => { if (SC.pz) SC.pz.zoomOut(); else { SC.scale = Math.max(0.25, SC.scale / 1.25); applyViewportTransform(); } };
  const zpct = el("span", "sc-pct", "100%"); zpct.id = "sc-zoom-pct";
  const zfit = el("button", "sc-btn", "⊡ Fit"); zfit.type = "button"; zfit.id = "sc-zoom-fit";
  zfit.onclick = () => fitStatechartCanvas();
  const z100 = el("button", "sc-btn", "1:1"); z100.type = "button"; z100.id = "sc-zoom-100"; z100.title = "Reset zoom to 100%";
  z100.onclick = () => { if (SC.pz) SC.pz.setActualSize(); else { SC.scale = 1; applyViewportTransform(); } };
  const ref = el("button", "sc-btn", "🔄 Refresh"); ref.type = "button"; ref.id = "sc-refresh";
  ref.onclick = () => fetchStatecharts(false);
  bar.append(st, botMap, allMaps, zin, zout, zpct, zfit, z100, ref);

  const mrow = el("div", "sc-machines"); mrow.id = "sc-machines";
  const banner = el("div", "sc-banner"); banner.id = "sc-banner"; banner.hidden = true;

  const main = el("div", "sc-main");
  const left = el("div"); left.style.cssText = "min-width:0;max-width:100%";
  const cwrap = el("div", "sc-canvas-wrap"); cwrap.id = "sc-canvas-wrap"; cwrap.tabIndex = 0;
  const leg = el("div", "sc-legend");
  [["#38bdf8", "Initial"], ["#22c55e", "Active live / Success final"], ["#ef4444", "Error final"], ["#f59e0b", "Cancelled/Timeout final"], ["#bc8cff", "Compound / Parallel"]].forEach(([c, t]) => {
    const sp = el("span"); const d = el("span", "sc-dot"); d.style.background = c; sp.append(d, document.createTextNode(t)); leg.append(sp);
  });
  leg.append(el("span", null, "· Pinch or scroll to zoom · drag to pan · double-tap to fit"));
  left.append(cwrap, leg);

  const insp = el("aside", "sc-inspector"); insp.id = "sc-inspector"; insp.setAttribute("aria-label", "Statechart inspector");
  main.append(left, insp);

  const drawer = el("div", "sc-drawer"); drawer.id = "sc-drawer";
  const actorsP = el("section", "sc-panel"); actorsP.id = "sc-actors-panel";
  const transP = el("section", "sc-panel"); transP.id = "sc-transitions-panel";
  drawer.append(actorsP, transP);

  // Multi-pointer pinch-and-zoom + pan + wheel + double-tap reset (with click preservation)
  if (typeof FMPinchZoom !== "undefined") {
    SC.pz = FMPinchZoom.attach(cwrap, {
      minScale: 0.25,
      maxScale: 4.0,
      getState: () => ({ tx: SC.tx, ty: SC.ty, scale: SC.scale }),
      setState: st => { SC.tx = st.tx; SC.ty = st.ty; SC.scale = st.scale; },
      apply: applyViewportTransform,
      onFit: fitStatechartCanvas,
      isInteractive: t => !!(t && typeof t.closest === "function" && t.closest("button, a, input, select, [data-pz-ignore], [data-sc-node], [data-sc-edge]")),
    });
  }

  sec.append(bar, mrow, banner, main, drawer);
  return sec;
}
function updateStatechartsHeader() {
  if (!SC.panel) return;
  const st = SC.panel.querySelector("#sc-status");
  if (st) {
    const tot = SC.data && SC.data.totals;
    const map = {
      live: ["live", "🟢 Live" + (tot ? " · " + tot.activeActors + " active" : "")],
      loading: ["offline", "🟡 Loading…"],
      offline: ["offline", "⚪ Offline"],
      idle: ["offline", "⚪ Idle"],
    };
    const [cls, txt] = map[SC.status] || map.offline;
    st.className = "sc-pill " + cls;
    setText(st, txt);
  }
  const bn = SC.panel.querySelector("#sc-banner");
  if (bn) {
    if (SC.status === "offline" && SC.statusNote) {
      bn.hidden = false;
      bn.replaceChildren(el("span", null, "⚪ " + SC.statusNote));
      if (botApiEnabled()) {
        const rb = el("button", "sc-btn", "🔄 Retry"); rb.type = "button"; rb.onclick = () => fetchStatecharts(false);
        bn.append(rb);
      }
    } else bn.hidden = true;
  }
}
function renderStatechartSVG(machine, activeByState) {
  const cwrap = SC.panel.querySelector("#sc-canvas-wrap");
  if (!machine) {
    SC.lastSvgSig = "";
    cwrap.replaceChildren(el("div", "empty", SC.status === "offline" ? "Statechart canvas is available when connected to the live bot API." : "No statecharts loaded yet."));
    return;
  }
  const activeSig = [...activeByState.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([k, v]) => k + ":" + v.map(x => x.actorId).join(",")).join("|");
  const svgSig = [machine.id, SC.selectedNode || "", SC.selectedEdge || "", (machine.states || []).length, (machine.transitions || []).length, activeSig].join("#");
  if (svgSig === SC.lastSvgSig && cwrap.querySelector("#sc-svg")) return;
  SC.lastSvgSig = svgSig;
  const G = layoutMachineGraph(machine);
  SC.graphBounds = {w: G.w, h: G.h};
  const NS = "http://www.w3.org/2000/svg";
  const mk = (t, a, txt) => { const e = document.createElementNS(NS, t); Object.entries(a || {}).forEach(([k, v]) => e.setAttribute(k, String(v))); if (txt != null) e.textContent = txt; return e; };
  const svg = mk("svg", {id: "sc-svg", class: "sc-svg", role: "img", "aria-label": "Statechart " + machine.id});
  const defs = mk("defs");
  [["sc-arr", "#6e7681"], ["sc-arr-hi", "#38bdf8"], ["sc-arr-live", "#22c55e"]].forEach(([id, fill]) => {
    const m = mk("marker", {id, viewBox: "0 0 10 10", refX: 9, refY: 5, markerWidth: 7, markerHeight: 7, orient: "auto"});
    m.append(mk("path", {d: "M0,1 L9,5 L0,9 z", fill}));
    defs.append(m);
  });
  svg.append(defs);
  const vp = mk("g", {id: "sc-viewport"});

  // 1. Compound / parallel containers first
  G.states.filter(s => G.box.get(s.id) && G.box.get(s.id).container).forEach(s => {
    const b = G.box.get(s.id), isSel = SC.selectedNode === s.id, actN = (activeByState.get(s.id) || []).length;
    const g = mk("g", {class: "sc-node sc-container", "data-sc-node": s.id, style: "cursor:pointer"});
    g.append(mk("rect", {
      x: b.x, y: b.y, width: b.w, height: b.h, rx: 12,
      fill: s.type === "parallel" ? "rgba(188,140,255,0.07)" : "rgba(88,166,255,0.06)",
      stroke: isSel ? "#60a5fa" : actN ? "#22c55e" : s.type === "parallel" ? "#bc8cff" : "#58a6ff",
      "stroke-width": isSel ? 2.5 : 1.5,
      "stroke-dasharray": "6 4",
    }));
    g.append(mk("text", {x: b.x + 10, y: b.y + 19, fill: s.type === "parallel" ? "#d2a8ff" : "#79c0ff", "font-size": 12, "font-weight": 700, "font-family": "ui-monospace,SFMono-Regular,Menlo,monospace"}, (s.type === "parallel" ? "⚡ " : "▣ ") + s.key));
    g.addEventListener("click", ev => { ev.stopPropagation(); SC.selectedNode = s.id; SC.selectedEdge = null; renderStatechartSVG(machine, activeByState); renderStatechartInspector(machine, activeByState); });
    vp.append(g);
  });

  // 2. Directed Bezier edges
  const pairCounts = new Map();
  G.transitions.forEach(t => {
    const k = t.source + ">" + t.target;
    pairCounts.set(k, (pairCounts.get(k) || 0) + 1);
  });
  const pairSeen = new Map();
  const hasSel = !!(SC.selectedNode || SC.selectedEdge);

  G.transitions.forEach(t => {
    const sb = G.box.get(t.source), tb = G.box.get(t.target);
    if (!sb || !tb) return;
    const k = t.source + ">" + t.target, idx = pairSeen.get(k) || 0; pairSeen.set(k, idx + 1);
    const total = pairCounts.get(k) || 1;
    const offset = (idx - (total - 1) / 2) * 26;
    const isSel = SC.selectedEdge === t.id;
    const connected = SC.selectedNode && (t.source === SC.selectedNode || t.target === SC.selectedNode);
    const activeEdge = (activeByState.get(t.source) || []).length > 0;
    const hi = isSel || connected;
    const stroke = isSel ? "#facc15" : connected ? "#38bdf8" : activeEdge ? "#22c55e" : "#6e7681";
    const marker = isSel || connected ? "url(#sc-arr-hi)" : activeEdge ? "url(#sc-arr-live)" : "url(#sc-arr)";
    const op = hasSel && !hi ? 0.28 : 0.95;

    let d, lx, ly;
    if (t.source === t.target) {
      const x1 = sb.x + sb.w * 0.3, x2 = sb.x + sb.w * 0.7, y0 = sb.y;
      const loopH = 34 + idx * 18;
      d = `M${x1},${y0} C${x1 - 12},${y0 - loopH} ${x2 + 12},${y0 - loopH} ${x2},${y0}`;
      lx = sb.x + sb.w / 2; ly = y0 - loopH + 6;
    } else if (tb.x >= sb.x + sb.w - 10) {
      const x1 = sb.x + sb.w, y1 = sb.y + sb.h / 2 + offset * 0.25;
      const x2 = tb.x, y2 = tb.y + tb.h / 2 + offset * 0.25;
      const mx = (x1 + x2) / 2;
      d = `M${x1},${y1} C${mx},${y1 + offset * 0.45} ${mx},${y2 + offset * 0.45} ${x2},${y2}`;
      lx = mx; ly = (y1 + y2) / 2 + offset * 0.35 - 7;
    } else {
      const x1 = sb.x + sb.w / 2, y1 = sb.y + sb.h;
      const x2 = tb.x + tb.w / 2, y2 = tb.y + tb.h;
      const arcY = Math.max(y1, y2) + 34 + Math.abs(offset);
      d = `M${x1},${y1} C${x1},${arcY} ${x2},${arcY} ${x2},${y2}`;
      lx = (x1 + x2) / 2; ly = arcY - 6;
    }

    const eg = mk("g", {class: "sc-edge", "data-sc-edge": t.id, style: "cursor:pointer", opacity: op});
    eg.append(mk("path", {d, fill: "none", stroke: "transparent", "stroke-width": 14}));
    eg.append(mk("path", {d, fill: "none", stroke, "stroke-width": hi ? 2.6 : 1.7, "marker-end": marker, "stroke-dasharray": t.isInternal ? "4 3" : ""}));
    const rawLbl = (t.event || "always") + (t.guard ? " [" + t.guard + "]" : "");
    const lbl = rawLbl.length > 26 ? rawLbl.slice(0, 25) + "…" : rawLbl;
    const lw = Math.max(38, lbl.length * 6.5 + 12);
    eg.append(mk("rect", {x: lx - lw / 2, y: ly - 10, width: lw, height: 18, rx: 5, fill: "#161b22", stroke: hi ? stroke : "#30363d", "stroke-width": 1}));
    eg.append(mk("text", {x: lx, y: ly + 2.5, "text-anchor": "middle", fill: hi ? "#fff" : "#c9d1d9", "font-size": 10.5, "font-family": "ui-monospace,SFMono-Regular,Menlo,monospace"}, lbl));
    eg.addEventListener("click", ev => { ev.stopPropagation(); SC.selectedEdge = t.id; SC.selectedNode = null; renderStatechartSVG(machine, activeByState); renderStatechartInspector(machine, activeByState); });
    vp.append(eg);
  });

  // 3. Leaf state nodes
  G.states.filter(s => G.box.get(s.id) && !G.box.get(s.id).container).forEach(s => {
    const b = G.box.get(s.id), actors = activeByState.get(s.id) || [], isLive = actors.length > 0;
    const isSel = SC.selectedNode === s.id, isFin = !!(s.isFinal || s.type === "final"), isInit = !!s.isInitial;
    const finC = finalTone(s);
    const stroke = isSel ? "#facc15" : isLive ? "#22c55e" : isFin ? finC : isInit ? "#38bdf8" : "#484f58";
    const fill = isLive ? "#112a1c" : isFin ? "#1a1721" : "#161b22";
    const g = mk("g", {
      class: "sc-node" + (isLive ? " sc-node-active" : ""),
      "data-sc-node": s.id,
      "data-active": isLive ? "1" : "0",
      role: "button",
      tabindex: "0",
      style: "cursor:pointer",
    });
    if (isInit) {
      g.append(mk("circle", {cx: b.x - 18, cy: b.y + b.h / 2, r: 4.5, fill: "#38bdf8"}));
      g.append(mk("path", {d: `M${b.x - 13},${b.y + b.h / 2} L${b.x - 2},${b.y + b.h / 2}`, stroke: "#38bdf8", "stroke-width": 2, "marker-end": "url(#sc-arr-hi)"}));
    }
    g.append(mk("rect", {x: b.x, y: b.y, width: b.w, height: b.h, rx: 10, fill, stroke, "stroke-width": isSel || isLive ? 2.6 : 1.7}));
    if (isFin) g.append(mk("rect", {x: b.x + 4, y: b.y + 4, width: b.w - 8, height: b.h - 8, rx: 7, fill: "none", stroke: finC, "stroke-width": 1.2, opacity: 0.85}));
    const title = s.key.length > 20 ? s.key.slice(0, 19) + "…" : s.key;
    g.append(mk("text", {x: b.x + 12, y: b.y + 23, fill: "#f0f6fc", "font-size": 12.5, "font-weight": 700, "font-family": "ui-monospace,SFMono-Regular,Menlo,monospace"}, title));
    const sub = isFin ? "final" : isInit ? "initial" : (s.tags && s.tags[0]) || s.type;
    g.append(mk("text", {x: b.x + 12, y: b.y + 40, fill: "#8b949e", "font-size": 10.5, "font-family": "-apple-system,system-ui,sans-serif"}, String(sub || "")));
    if (isLive) {
      const bw = 34;
      g.append(mk("rect", {x: b.x + b.w - bw - 6, y: b.y + 6, width: bw, height: 18, rx: 9, fill: "#16a34a"}));
      g.append(mk("text", {x: b.x + b.w - bw / 2 - 6, y: b.y + 18.5, "text-anchor": "middle", fill: "#fff", "font-size": 10.5, "font-weight": 700, "font-family": "ui-monospace,SFMono-Regular,Menlo,monospace"}, "● " + actors.length));
    }
    const pick = ev => { ev.stopPropagation(); SC.selectedNode = s.id; SC.selectedEdge = null; renderStatechartSVG(machine, activeByState); renderStatechartInspector(machine, activeByState); };
    g.addEventListener("click", pick);
    g.addEventListener("keydown", ev => { if (ev.key === "Enter" || ev.key === " ") { ev.preventDefault(); pick(ev); } });
    vp.append(g);
  });

  svg.append(vp);
  svg.addEventListener("click", () => {
    if (SC.selectedNode || SC.selectedEdge) { SC.selectedNode = null; SC.selectedEdge = null; renderStatechartSVG(machine, activeByState); renderStatechartInspector(machine, activeByState); }
  });
  cwrap.replaceChildren(svg);
  if (SC.fitNeeded) fitStatechartCanvas(); else applyViewportTransform();
}
function renderStatechartInspector(machine, activeByState) {
  const insp = SC.panel.querySelector("#sc-inspector");
  if (!machine) {
    insp.replaceChildren(el("h3", null, "Inspector"), el("div", "sub", "Select a statechart to inspect states, guards, actions, and live actors."));
    return;
  }
  const transitions = machine.transitions || [];
  const recentT = ((SC.data && SC.data.recentTransitions) || []).filter(t => t.machineId === machine.id);

  if (SC.selectedEdge) {
    const t = transitions.find(x => x.id === SC.selectedEdge);
    if (t) {
      const frag = document.createDocumentFragment();
      frag.append(el("h3", null, "Transition: " + (t.event || "always")));
      const kv = el("div", "sc-kv");
      kv.append(el("span", "sc-tag", t.source), el("span", "log-arr", "➜"), el("span", "sc-tag", t.target));
      if (t.guard) kv.append(el("span", "sc-tag grd", "guard: " + t.guard));
      if (t.isInternal) kv.append(el("span", "sc-tag", "internal"));
      frag.append(kv);
      if (t.description) frag.append(el("div", "sub", t.description));
      const actSec = el("div", "sc-sec"); actSec.append(el("div", "sc-sec-t", "Actions (" + (t.actions || []).length + ")"));
      if ((t.actions || []).length) {
        const wrap = el("div", "sc-kv"); t.actions.forEach(a => wrap.append(el("span", "sc-tag", a))); actSec.append(wrap);
      } else actSec.append(el("div", "sub", "No side-effect actions."));
      frag.append(actSec);
      const hit = recentT.filter(r => r.event === t.event).slice(-6).reverse();
      const rSec = el("div", "sc-sec"); rSec.append(el("div", "sc-sec-t", "Recent hits (" + hit.length + ")"));
      if (hit.length) hit.forEach(r => rSec.append(el("div", "sc-card", fmtClockMs(r.ts, r.ts) + " · " + r.actorId + " · " + fmtStateVal(r.fromState) + " ➜ " + fmtStateVal(r.toState))));
      else rSec.append(el("div", "sub", "No recent transitions for this event."));
      frag.append(rSec);
      insp.replaceChildren(frag);
      return;
    }
  }

  if (SC.selectedNode) {
    const s = (machine.states || []).find(x => x.id === SC.selectedNode);
    if (s) {
      const frag = document.createDocumentFragment();
      frag.append(el("h3", null, "State: " + s.key));
      const kv = el("div", "sc-kv");
      kv.append(el("span", "sc-tag", s.id), el("span", "sc-tag", s.type));
      if (s.isInitial) kv.append(el("span", "sc-tag init", "initial"));
      if (s.isFinal || s.type === "final") kv.append(el("span", "sc-tag fin", "final"));
      (s.tags || []).forEach(tg => kv.append(el("span", "sc-tag", "#" + tg)));
      frag.append(kv);
      if (s.description) frag.append(el("div", "sub", s.description));

      const actors = activeByState.get(s.id) || [];
      const aSec = el("div", "sc-sec"); aSec.append(el("div", "sc-sec-t", "Live Active Actors (" + actors.length + ")"));
      if (actors.length) {
        actors.forEach(a => {
          const card = el("div", "sc-card live");
          card.append(el("div", "sc-card-row", a.actorId + " · " + fmtElapsed(a.startedAt) + (a.lastEvent ? " · last: " + a.lastEvent : "")));
          if (a.contextSummary && Object.keys(a.contextSummary).length) card.append(el("pre", "log-pre", safePrettyJson(a.contextSummary)));
          aSec.append(card);
        });
      } else aSec.append(el("div", "sub", "No active actors currently in this state."));
      frag.append(aSec);

      const outT = transitions.filter(t => t.source === s.id);
      const oSec = el("div", "sc-sec"); oSec.append(el("div", "sc-sec-t", "Outgoing Transitions (" + outT.length + ")"));
      if (outT.length) {
        outT.forEach(t => {
          const b = el("button", "sc-edge-btn"); b.type = "button";
          b.append(el("span", "log-ev", t.event || "always"));
          if (t.guard) b.append(el("span", "sc-tag grd", "[" + t.guard + "]"));
          b.append(el("span", "log-arr", "➜"), el("span", null, t.target.split(".").pop()));
          if (t.actions && t.actions.length) b.append(el("span", "sc-tag", "do:" + t.actions.join(",")));
          b.onclick = () => { SC.selectedEdge = t.id; SC.selectedNode = null; renderStatechartSVG(machine, activeByState); renderStatechartInspector(machine, activeByState); };
          oSec.append(b);
        });
      } else oSec.append(el("div", "sub", "Terminal / no outgoing transitions."));
      frag.append(oSec);

      const inT = transitions.filter(t => t.target === s.id);
      const iSec = el("div", "sc-sec"); iSec.append(el("div", "sc-sec-t", "Incoming Transitions (" + inT.length + ")"));
      if (inT.length) {
        inT.forEach(t => {
          const b = el("button", "sc-edge-btn"); b.type = "button";
          b.append(el("span", null, t.source.split(".").pop()), el("span", "log-arr", "➜"), el("span", "log-ev", t.event || "always"));
          if (t.guard) b.append(el("span", "sc-tag grd", "[" + t.guard + "]"));
          b.onclick = () => { SC.selectedEdge = t.id; SC.selectedNode = null; renderStatechartSVG(machine, activeByState); renderStatechartInspector(machine, activeByState); };
          iSec.append(b);
        });
      } else iSec.append(el("div", "sub", "No incoming transitions."));
      frag.append(iSec);

      const touch = recentT.filter(r => (r.toStateIds || []).includes(s.id) || fmtStateVal(r.fromState).includes(s.key) || fmtStateVal(r.toState).includes(s.key)).slice(-5).reverse();
      const rSec = el("div", "sc-sec"); rSec.append(el("div", "sc-sec-t", "Recent Transitions (" + touch.length + ")"));
      if (touch.length) touch.forEach(r => rSec.append(el("div", "sc-card", fmtClockMs(r.ts, r.ts) + " · " + r.event + " → " + fmtStateVal(r.toState) + " (" + r.actorId + ")")));
      else rSec.append(el("div", "sub", "No recent transitions touching this state."));
      frag.append(rSec);

      insp.replaceChildren(frag);
      return;
    }
  }

  const frag = document.createDocumentFragment();
  frag.append(el("h3", null, machine.title || machine.id));
  if (machine.description) frag.append(el("div", "sub", machine.description));
  const kv = el("div", "sc-kv");
  kv.append(el("span", "sc-tag", "id: " + machine.id), el("span", "sc-tag", machine.type || "compound"));
  if (machine.category) kv.append(el("span", "sc-tag", machine.category));
  kv.append(el("span", "sc-tag", (machine.stateCount || (machine.states || []).length) + " states"), el("span", "sc-tag", (machine.edgeCount || transitions.length) + " edges"));
  frag.append(kv);
  frag.append(el("div", "note", "Click any state node or transition edge on the canvas to inspect guards, actions, and live actors."));
  insp.replaceChildren(frag);
}
function renderStatechartsDrawer(machine) {
  const actorsP = SC.panel.querySelector("#sc-actors-panel");
  const transP = SC.panel.querySelector("#sc-transitions-panel");
  const active = (SC.data && SC.data.activeActors) || [];
  const completed = (SC.data && SC.data.recentCompleted) || [];
  const list = (SC.showCompleted ? [...active, ...completed] : active).filter(a => SC.showAllActors || !machine || a.machineId === machine.id);

  const ah = el("h3");
  ah.append(el("span", null, "⚡ Live Active Actors (" + active.length + ")"));
  const abtns = el("span", "sc-kv");
  const scopeB = el("button", "sc-btn" + (SC.showAllActors ? " on" : ""), SC.showAllActors ? "All machines" : "This machine"); scopeB.type = "button";
  scopeB.onclick = () => { SC.showAllActors = !SC.showAllActors; renderStatechartsDrawer(machine); };
  const compB = el("button", "sc-btn" + (SC.showCompleted ? " on" : ""), "+ Completed (" + completed.length + ")"); compB.type = "button";
  compB.onclick = () => { SC.showCompleted = !SC.showCompleted; renderStatechartsDrawer(machine); };
  abtns.append(scopeB, compB); ah.append(abtns);
  const aFrag = document.createDocumentFragment(); aFrag.append(ah);
  if (!list.length) {
    aFrag.append(el("div", "empty", "No active actors" + (SC.showAllActors ? "." : " in this machine.")));
  } else {
    list.slice(0, 40).forEach(a => {
      const card = el("div", "sc-card" + (a.status === "active" ? " live" : ""));
      const r1 = el("div", "sc-card-row");
      r1.append(el("span", "sc-tag act", a.machineId), el("b", null, a.actorId), el("span", "sc-tag", fmtStateVal(a.currentStateValue)), el("span", "sub", fmtElapsed(a.startedAt) + " · " + (a.transitionCount || 0) + " transitions"));
      card.append(r1);
      if (a.lastEvent) card.append(el("div", "sub", "Last event: " + a.lastEvent));
      if (a.contextSummary && Object.keys(a.contextSummary).length) card.append(el("pre", "log-pre", safePrettyJson(a.contextSummary)));
      card.onclick = () => {
        if (SC.selectedMachine !== a.machineId) { SC.selectedMachine = a.machineId; SC.fitNeeded = true; }
        SC.selectedNode = (a.activeStateIds && a.activeStateIds[0]) || null; SC.selectedEdge = null;
        updateStatechartsUI();
      };
      aFrag.append(card);
    });
  }
  actorsP.replaceChildren(aFrag);

  const trs = ((SC.data && SC.data.recentTransitions) || []).slice(-40).reverse();
  const tFrag = document.createDocumentFragment();
  tFrag.append(el("h3", null, "📜 Recent Transitions (" + trs.length + ")"));
  if (!trs.length) {
    tFrag.append(el("div", "empty", "No statechart transitions recorded yet."));
  } else {
    trs.forEach(r => {
      const row = el("div", "sc-tr-row");
      row.append(
        el("span", "log-ts", fmtClockMs(r.ts, r.ts)),
        el("span", "sc-tag", r.machineId),
        el("span", "log-st", fmtStateVal(r.fromState) || "∅"),
        el("span", "log-arr", "➜"),
        el("span", "log-ev", r.event || "init"),
        el("span", "log-arr", "➜"),
        el("span", "log-st", fmtStateVal(r.toState)),
        el("span", "log-corr", r.actorId)
      );
      row.onclick = () => {
        if (SC.selectedMachine !== r.machineId) { SC.selectedMachine = r.machineId; SC.fitNeeded = true; }
        SC.selectedNode = (r.toStateIds && r.toStateIds[0]) || null; SC.selectedEdge = null;
        updateStatechartsUI();
      };
      tFrag.append(row);
    });
  }
  transP.replaceChildren(tFrag);
}
function updateStatechartsUI() {
  if (!SC.panel) return;
  updateStatechartsHeader();
  const mrow = SC.panel.querySelector("#sc-machines");
  const machines = sortedMachines((SC.data && SC.data.machines) || []);
  const actByM = activeCountByMachine(SC.data);
  mrow.replaceChildren(...machines.map(m => {
    const n = actByM[m.id] || 0;
    const b = el("button", "sc-mpill" + (m.id === SC.selectedMachine ? " on" : "")); b.type = "button"; b.dataset.machine = m.id;
    b.append(document.createTextNode(m.title || m.id), el("span", "sc-mbadge" + (n ? " live" : ""), String(n)));
    b.onclick = () => { SC.selectedMachine = m.id; SC.selectedNode = null; SC.selectedEdge = null; SC.fitNeeded = true; updateStatechartsUI(); };
    return b;
  }));
  const machine = machines.find(m => m.id === SC.selectedMachine) || null;
  const activeByState = new Map();
  if (machine) {
    ((SC.data && SC.data.activeActors) || []).filter(a => a.machineId === machine.id).forEach(a => {
      (a.activeStateIds || []).forEach(sid => {
        if (!activeByState.has(sid)) activeByState.set(sid, []);
        activeByState.get(sid).push(a);
      });
    });
  }
  renderStatechartSVG(machine, activeByState);
  renderStatechartInspector(machine, activeByState);
  renderStatechartsDrawer(machine);
}
function drawMachines() {
  $("s").replaceChildren();
  if (!SC.panel) SC.panel = buildStatechartsPanel();
  const l = $("l");
  if (l.firstElementChild !== SC.panel || l.childElementCount !== 1) l.replaceChildren(SC.panel);
  ensureMachinesLive();
}
