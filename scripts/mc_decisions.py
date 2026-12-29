"""mc_decisions: find open owner-decision sections in worker receipts (card decisions-to-firstmate, owner 2026-10-28).

Owner decisions go to Chief as an ask menu; never only in a report. `mc receipt ... done` refuses a receipt whose
summary or .md/.html evidence file has an open-decision section, and mc-autoclear turns such a section (when a receipt
still has one) into ONE ask menu in Chief. Pure helpers only; no Discord calls here.
"""
import hashlib, html, json, os, re

HEAD_WORDS = r"(?:decisions?\s+for\s+(?:you|the\s+owner)|needs?\s+you|owner\s+decisions?|open\s+(?:owner\s+)?(?:questions?|decisions?)|decisions?\s+needed|questions?\s+for\s+(?:you|the\s+owner))"
# A heading: markdown "## X", bold "**X**", or an html <hN>X</hN>; also "X:" at the start of a line.
MD_HEAD = re.compile(r"^\s{0,3}(?:#{1,6}\s*|\*\*\s*)" + HEAD_WORDS + r"\b.*$", re.I | re.M)
LINE_HEAD = re.compile(r"^\s{0,3}" + HEAD_WORDS + r"\s*:", re.I | re.M)
INLINE = re.compile(r"\b" + HEAD_WORDS + r"\s*:\s*(.+)", re.I | re.S)
ANY_HEAD = re.compile(r"^\s{0,3}(?:#{1,6}\s|\*\*[^*]+\*\*\s*$)", re.M)
NONE_TXT = re.compile(r"^\s*(?:[-*]\s*)?(?:none|n/?a|no(?:thing| open)?(?: decisions?| questions?)?(?: open| needed| left)?)\s*\.?\s*$", re.I)
BULLET = re.compile(r"^\s{0,3}(?:[-*+]|\d+[.)])\s+(.*\S)")
OTHER = "✏️ Other (type or dictate a reply)"
# Card fm-menu-real-options (owner 2026-11-29, msg 1450000001241513984): the old default "Accept as written" did not say
# what was written or what a tap does. A menu shows the choices the card or receipt names (options_for); only when it
# names none, the default labels say what happens, with a description line under each.
GO_AHEAD = {"label": "Yes: go ahead as the question text says",
            "description": "The job does what the text above proposes, with no change."}
LATER = {"label": "Decide later", "description": "Nothing is done now; the item waits for a later answer."}
DEFAULT_OPTS = [GO_AHEAD, LATER, OTHER]
MAX_Q = 5


def _strip_md(s):
    s = re.sub(r"`([^`]*)`", r"\1", s)
    s = re.sub(r"\*\*([^*]+)\*\*", r"\1", s)
    s = re.sub(r"\[([^\]]+)\]\([^)]+\)", r"\1", s)
    return re.sub(r"\s+", " ", s).strip()


def html_to_md(text):
    t = re.sub(r"(?is)<(script|style)\b.*?</\1>", " ", text)
    t = re.sub(r"(?i)<h([1-6])[^>]*>", lambda m: "\n" + "#" * int(m.group(1)) + " ", t)
    t = re.sub(r"(?i)</h[1-6]>", "\n", t)
    t = re.sub(r"(?i)<li[^>]*>", "\n- ", t)
    t = re.sub(r"(?i)<(?:br|/p|/li|/ul|/ol|p)[^>]*>", "\n", t)
    return html.unescape(re.sub(r"<[^>]+>", "", t))


def sections(text):
    """Bullets (or the paragraph) under every open-decision heading in markdown text. [] = no open section."""
    out = []
    heads = [m for m in MD_HEAD.finditer(text)] + [m for m in LINE_HEAD.finditer(text)]
    for m in sorted(heads, key=lambda m: m.start()):
        rest = text[m.end():]
        if LINE_HEAD.match(m.group(0)):  # "Decisions for you: x" keeps the text after the colon on the same line
            rest = m.group(0).split(":", 1)[1] + rest
        nxt = ANY_HEAD.search(rest)
        body = rest[:nxt.start()] if nxt else rest
        lines = [l for l in body.splitlines() if l.strip()]
        if not lines or all(NONE_TXT.match(l) for l in lines):
            continue
        bullets = [_strip_md(b.group(1)) for b in map(BULLET.match, lines) if b]
        bullets = [b for b in bullets if b and not NONE_TXT.match(b)]
        if not bullets:
            para = _strip_md(" ".join(lines))
            bullets = [para] if para and not NONE_TXT.match(para) else []
        out += [b for b in bullets if b not in out]
    return out


def summary_decisions(summary):
    """An inline 'Decisions for you: ...' in a receipt summary (one line, so it is one question)."""
    s = str(summary or "")
    found = sections(s)
    if found:
        return found
    m = INLINE.search(s)
    if m and not NONE_TXT.match(m.group(1).strip()):
        return [_strip_md(m.group(1))[:600]]
    return []


def evidence_paths(evidence, home=None):
    """Local .md/.html files named in --evidence values (~ expanded; words around the path are ignored)."""
    home = home or os.path.expanduser("~")
    out = []
    for ev in evidence or []:
        for tok in re.findall(r"(?<![\w.~/-])(?:~/|/)[^\s,;()'\"]+\.(?:md|html?)\b", str(ev)):
            p = os.path.join(home, tok[2:]) if tok.startswith("~/") else tok
            if p not in out:
                out.append(p)
    return out


def receipt_decisions(rec, read=None):
    """Open decision bullets in a receipt: its summary plus every readable .md/.html evidence file."""
    def _read(p):
        try:
            with open(p, encoding="utf-8", errors="replace") as f:
                return f.read(2_000_000)
        except OSError:
            return None
    read = read or _read
    found = summary_decisions(rec.get("summary"))
    for p in evidence_paths(rec.get("evidence")):
        t = read(p)
        if t is None:
            continue
        if re.search(r"\.html?$", p, re.I):
            t = html_to_md(t)
        found += [b for b in sections(t) if b not in found]
    return found


# "Owner decision: approve it for the chat service or keep it local." names the choices after a lead word and a colon.
# "owner pick: X" / "owner choice: X" record a choice already made, so they are no lead.
_CHOICE_LEAD = re.compile(r"\b(?:owner\s+decisions?|decisions?\s+(?:for\s+(?:you|the\s+owner)|needed)|decide|choose)\s*:\s*",
                          re.I)
# "decide whether to approve it or keep it local", "choose between R2 and Pages".
_CHOICE_VERB = re.compile(r"\b(?:decide|choose)\s+(whether\s+(?:to\s+)?|between\s+)", re.I)
_OR = re.compile(r"\s*(?:;|,\s*or\s+|\s+or\s+)\s*", re.I)
# A part that asks ("which form of … is allowed") is the question, not a choice.
_ASKS = re.compile(r"^(?:which|what|how|who|when|where|why|should|is|are|do|does|can|will)\b", re.I)
MAX_CHOICE = 160


def _sentence(text, start):
    """Text from `start` to the end of its sentence (no end punctuation), without a trailing ", so/but/because …"
    clause ("retry or skip the test, so it stopped" -> "retry or skip the test")."""
    m = _SENT_END.search(text, start)
    s = text[start:m.start() if m else len(text)]
    return re.split(r",\s+(?:so|but|because|which|since)\b", s, 1, flags=re.I)[0]


def _choice(s):
    s = re.sub(r"^\s*(?:to\s+|whether\s+(?:to\s+)?)", "", s.strip(" .,;:!?\"'"), flags=re.I).strip()
    # Capitalise a plain lower-case word only ("approve" -> "Approve"; "iOS", "npm-ci", "a/b.py" stay as they are).
    return s[:1].upper() + s[1:] if re.match(r"[a-z]+(?:\s|$)", s) else s


def _choices(parts):
    """Clean choice labels; [] when a part is empty, prose-long, a question or has unbalanced brackets (then the text
    names no list of choices)."""
    out = [_choice(p) for p in parts]
    if any(len(o) < 2 or len(o) > MAX_CHOICE or _ASKS.match(o) or o.count("(") != o.count(")") for o in out):
        return []
    return list(dict.fromkeys(out))[:4]


def choices_in(text):
    """The choices a card note or decision bullet names, in order; [] when it names none.
    1) 'Options: A; B' 2) 'Owner decision: A or B.' 3) 'decide whether to A or B' / 'choose between A and B'
    4) 'A or B?'. One named action ('Owner decision: approve the deploy.') is one choice."""
    t = re.sub(r"\s+", " ", str(text or ""))
    # One sentence only, and "/" splits only with spaces around it (paths like a/b.py stay whole).
    m = re.search(r"\boptions?\s*:\s*", t, re.I)
    if m:
        got = _choices([o for o in re.split(r"\s*(?:;|\||\s/\s|,\s*or\s+|\s+or\s+)\s*", _sentence(t, m.end())) if o.strip(" .")])
        if len(got) >= 2:
            return got
    for m in _CHOICE_LEAD.finditer(t):
        got = _choices(_OR.split(_sentence(t, m.end())))
        if got:
            return got
    m = _CHOICE_VERB.search(t)
    if m:
        s = _sentence(t, m.end())
        between = m.group(1).lower().startswith("between")
        got = _choices(re.split(r"\s*,\s*(?:and\s+)?|\s+and\s+", s) if between else _OR.split(s))
        if len(got) >= 2:
            return got
    q = re.search(r"([^.:?]{2,80})\s+or\s+([^.:?]{2,80})\?", t)
    if q:
        # "Should we use R2 or Pages?" -> "Use R2" / "Pages": drop the question opener of the first part.
        g1 = re.sub(r"^\s*(?:(?:should|shall|do|does|can|will|would)\s+(?:we|i|you|it|they)|(?:is|are)\s+(?:it|this|that|they))\s+",
                    "", q.group(1), flags=re.I)
        got = _choices([g1, q.group(2)])
        if len(got) >= 2:
            return got
    return []


def options_for(bullet):
    """The real choices the text names (choices_in) plus "Decide later", else DEFAULT_OPTS (labels that say what a tap
    does). Always ends with ✏️ Other. Options are plain strings or {label, description} objects (the bot shows both)."""
    opts = choices_in(bullet)
    if not opts:
        return list(DEFAULT_OPTS)
    return opts + [LATER, OTHER]


def bullets_hash(card, bullets):
    return hashlib.sha256(json.dumps([card, bullets], ensure_ascii=False).encode()).hexdigest()[:16]


CARD_URL = "https://omarchy-rig.example-tailnet.ts.net/reports/chief/?item="
_SENT_END = re.compile(r"(?<!\be\.g)(?<!\bi\.e)(?<!\betc)(?<!\bvs)[.!?…](?:[)\"'»”’]*)(?=\s|$)")


def whole_note(text, card="", cap=1500, stored_cut=True, version=False):
    """Card ask-question-truncation (owner 2026-11-27): card-note text for an owner question that never ends
    mid-sentence. A note longer than `cap`, or one already stored cut (it does not end in sentence punctuation),
    goes back to its last full sentence and gets "(note shortened; full card: <link>)". Never cuts mid-word.
    `version` (card gate-menu-shortened-note-same-text): also name a hash of the stored note. An approval covers the
    question text, so two notes that differ only in the part left out must not give the same text."""
    s = re.sub(r"\s+", " ", str(text or "")).strip()
    if not s:
        return s
    cut = len(s) > cap
    t = s[:cap] if cut else s
    # stored_cut=False (receipt bullets: often a complete question without "?"): only the length cap applies.
    ends = [m.end() for m in _SENT_END.finditer(t)]
    # A note counts as stored cut only when it ends on a plain word (letters/digits, no path, URL or id chars):
    # notes that end in "]", ")", a path or a URL are complete (mc and mc-audit append "[...]" markers).
    last = t.rsplit(" ", 1)[-1]
    looks_cut = bool(re.fullmatch(r"[^\W_]+", last)) and not (ends and ends[-1] == len(t))
    if cut or (stored_cut and looks_cut):
        if ends and ends[-1] >= min(40, len(t) // 2):
            t = t[:ends[-1]]
        elif cut:
            sp = t.rfind(" ")
            t = (t[:sp] if sp > 0 else t).rstrip(" ,;:-") + "…"
        else:
            return s  # no full sentence to fall back to and nothing cut here: keep it whole
        link = f"{CARD_URL}{card}" if card else "the card"
        ver = f", version {hashlib.sha256(s.encode()).hexdigest()[:8]}" if version else ""
        return f"{t} (note shortened{ver}; full card: {link})"
    return s


_URL_SPAN = re.compile(r"https?://\S+")


def fit(text, cap=560):
    """Card ask-question-truncation: a card-note writer cap that never cuts mid-word or mid-URL. Text over `cap`
    ends at the last full sentence (else the last whole word before any URL crossing the cap) plus "…", so a
    stored note never ends like "…has no" or "https://omarch"."""
    s = str(text or "")
    if len(s) <= cap:
        return s
    limit = cap - 1
    for m in _URL_SPAN.finditer(s):
        if m.start() < limit < m.end():
            limit = m.start()
            break
    t = s[:limit]
    ends = [m.end() for m in _SENT_END.finditer(t) if m.end() < len(s) and s[m.end()].isspace()]
    if ends and ends[-1] >= cap // 2:
        return t[:ends[-1]] + " …"
    sp = t.rfind(" ")
    if sp > 0:
        return t[:sp].rstrip(" ,;:-") + "…"
    return t.rstrip(" ,;:-") + "…"

CARD_GATE_QUESTION = "This card names an owner gate. How should it go on?"  # src/ask/card-gate.ts has the same text
_PARK_CHOICE = re.compile(r"(?i)^(?:(?:keep|leave)\s+(?:(?:it|(?:the|this)\s+card)\s+)?parked|(?:park|hold)(?:\s+(?:it|(?:the|this)\s+card))?"
                          r"|wait|later|decide\s+later|not(?:\s+(?:now|yet))?)$")
_NOT_GO_AHEAD = re.compile(r"(?i)^(?:no|not|don['’]t|do\s+not|never|keep|leave|stop|cancel|drop|close|reject|deny|decline|skip|wait|hold|park|later)\b")


def no_real_choice(text):
    """Card gate-menu-auto-approve (owner 2026-12-23): True when the menu for this note (gate_options) would offer only
    "go ahead" or one named action, "keep it parked" and Other. Two named choices, or one that is no go-ahead ("Drop
    it"), are a real choice. Alternatives that choices_in cannot read would not be in the menu either: the job asks
    about them, with the real options."""
    left = [o for o in choices_in(text) if not _PARK_CHOICE.match(o)]
    return not left or (len(left) == 1 and not _NOT_GO_AHEAD.match(left[0]))


# Every way to say no, not now or stop, anywhere in the answer ("please don't", "I'd rather wait").
_REFUSAL = re.compile(
    r"(?i)\b(?:no|nope|nah|not|nothing|never\w*|none|cannot|donot|(?:do|does|did|is|are|was|wo|ca|should|would|could|must|need)n['’‘ʼ`´]?t"
    r"|cancel\w*|stop\w*|skip\w*|clos(?:e|ed|ing)|hold(?:ing)?|later|wait\w*|park(?:ed|ing)?|drop\w*|den(?:y|ied)|reject\w*"
    r"|declin\w*|refus\w*|postpon\w*|defer\w*|delay\w*|paus\w*|abort\w*|abandon\w*|scrap\w*|discard\w*|dismiss\w*|forget"
    r"|n|no\W?go|wont\w*|avoid\w*|myself|nvm|backlog|on\s+ice|unnecessary|i['’]?ll|(?:remove|delete|archive)\s+(?:the|this)\s+card|kill\w*|ignor\w*|disagree\w*|halt\w*|undo|revert\w*|negative|against|shelv\w*|veto\w*|pass|maybe|until|tomorrow|next\s+(?:week|month|quarter|year)|too\s+(?:expensive|risky|much|early|soon)"
    r"|turn(?:s|ed|ing)?\s+(?:(?:it|this|that|them|him)\s+)?down|withdr[ae]w\w*|revers(?:ed|al)|retract\w*|another\s+time|let\s+me|i\s+will|free\s+(?:plan|tier)"
    r"|leav(?:e|es|ing)|keep\s+(?:it|this|that|them|things|everything|(?:(?:the|this|that)\s+)?card|as[-\s]+(?:it\s+)?is))\b|[❌👎🛑⛔🚫✖]")


# Card gate-answer-stops-misread: the button "A session outside the sandbox stops the 5 old processes" is a go-ahead: "stops"
# and "old" tell the job's step. This is one closed sentence form that must be the whole answer, with or without "Yes" before
# it. The things that stop must be old, left over or of a test; one more word, a "?" or "..." keeps the text as it is.
_STOP_STEP = re.compile(
    r"(?i)[\s:(\"“'‘]*(?:yes[\s,:]+)?"
    r"(?:an?|one|the)\s+(?:(?:normal\s+|separate\s+)?(?:rig\s+)?(?:session|job)\s+outside\s+the\s+(?:job\s+)?sandbox|unsandboxed\s+session|normal\s+rig\s+session)"
    r"\s+(?:stops|kills|closes)\s+(?:(?:the|all|these|those)\s+)?(?:\d+\s+)?(?:(?:old|stale|orphan(?:ed)?|left-?over|unused|test)\s+){1,3}(?:(?:hyprland|chrome)\s+)?(?:test\s+)?"
    r"(?:process(?:es)?|windows?|servers?|services?|units?|timers?|daemons?|containers?)(?:\s+on\s+(?:the\s+rig|omarchy-rig))?\.?[\s:)\"”'’]*")


def plain_step(answer):
    """The answer, or "a session outside the sandbox does the work" when it says that such a session stops old processes.
    asks.json stores picks as a list: each pick is read alone, and the rest of the list keeps its text."""
    if isinstance(answer, list):
        return [plain_step(a) for a in answer]
    s = str(answer or "")
    return "a session outside the sandbox does the work" if _STOP_STEP.fullmatch(s) else s


def refusal_words(text):
    """The first refusal word in `text`, else None: for notes that agents write, where the next sentence can take an answer back."""
    return _REFUSAL.search(str(text or "").replace("_", " "))


def is_refusal(answer):
    """True when an owner answer to a menu keeps the card parked, drops it or says no. "Keep AWS" is a choice. Broad on
    purpose: a wrong match costs one menu, never an approval. plain_step is the one exception."""
    return bool(refusal_words(plain_step(answer)))


_GO_AHEAD = re.compile(r"(?i)^\W*(?:other\s*:\s*)?(?:y|yes|yep|yeah|ok|okay|sure|go|do|approve\w*|start|proceed|buy|use|take|pick|choose|build|keep)\b")


# "Keep the current plan", "Go back to the old plan", "OK, after Christmas": a go word that changes nothing now.
_NOT_NOW = re.compile(r"(?i)\b(?:current|old|older|existing|present|previous|same|today|after|before|later|when|once|if|but|unless|first|back|off|out|away"
                      r"|jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?"
                      r"|\w+days?|weeks?|months?|quarters?|years?|holidays?|christmas|easter|\d{1,2}[-/]\d{1,2})\b")


def adds_condition(words):
    """True when the words that he typed beside a picked option refuse it, put it off or limit it ("the first, but not today",
    "start it when I am home"). "The first" names the option. For readers that act on [<option>, "Other: <words>"] of asks.json."""
    s = re.sub(r"(?i)\bthe\s+first\b", " ", str(words or "").replace("_", " "))
    return is_refusal(s) or bool(_NOT_NOW.search(s)) or bool(re.search(r"(?i)\b(?:only|provided|assuming|except|as\s+(?:long|soon)\s+as)\b", s))


def is_go_ahead(answer):
    """True when a stored owner answer clearly says go: it starts with a go-ahead word, and tells no refusal, no later time
    and no old state. Every other answer ("After Christmas") counts as a no: that costs one menu, never an approval."""
    s = str(answer or "").replace("_", " ")
    return bool(_GO_AHEAD.match(s)) and not is_refusal(s) and not _NOT_NOW.search(s)


def approve_options(gate_label=""):
    """The options of a gate question with no real choice. The bot picks the first (src/ask/card-gate.ts)."""
    gate = f" (owner gate: {gate_label})" if gate_label else ""
    return [{"label": f"Approve: go ahead{gate}",
             "description": "The job does the work the card names and asks again, with the cost or target, before a gated step."},
            {"label": "Keep it parked", "description": "Nothing runs now; Chief leaves the card parked."},
            OTHER]


def gate_options(text, gate_label=""):
    """R20 owner-gate menu (card fm-menu-real-options): the choices the card note names, else two options that name the
    gate and what a tap does (the note itself proposes nothing, so "go ahead as written" would say nothing)."""
    opts = choices_in(text)
    if opts:
        return opts + [LATER, OTHER]
    gate = f" (owner gate: {gate_label})" if gate_label else ""
    return [{"label": f"Approve: go ahead{gate}"[:200],
             "description": "Your approval goes to Chief; the card's job then does the step its note names."},
            {"label": "Keep it parked", "description": "Nothing runs now; Chief leaves the card parked."},
            OTHER]


def ask_text(card, bullets, title="", head=None, options=None, gate=None, card_gate=False):
    """One Chief message with ONE ```ask block (max 5 questions; the rest are listed in the text).
    `options`: one option list for every question (else options_for per bullet); `gate`: marks each question as an
    owner gate (src/ask.ts AskQuestion.gate), so the bot never auto-decides it; `card_gate` = the one exception, a card
    gate with no real choice, which the bot approves (src/ask/card-gate.ts)."""
    # Card ask-question-truncation: never slice a question; the bot splits long questions across messages.
    qs = [{"id": f"d{i + 1}", "question": f"[{card}] {whole_note(b, card, 3000, stored_cut=False)}",
           "options": list(options) if options else options_for(b), **({"gate": gate} if gate else {}),
           **({"cardGate": True} if card_gate else {})}
          for i, b in enumerate(bullets[:MAX_Q])]
    head = head or (f"🧾 Owner decisions from the receipt of card {card}" + (f" ({title[:80]})" if title else "") + ".")
    more = ""
    if len(bullets) > MAX_Q:
        more = "\nMore decisions (answer with ✏️ Other): " + "; ".join(bullets[MAX_Q:])
    return head + more + "\n```ask\n" + json.dumps({"questions": qs}, ensure_ascii=False) + "\n```"


REFUSE = ("receipt refused: an open owner-decision section was found ({where}). Owner decisions go to the owner as an "
          "ask menu; never only in a report. Post ONE ```ask block in your own job channel (bot /post to Chief with "
          "\"pane\": \"<your Herdr pane id>\" and \"card\": \"<card>\"; the bot moves the menu to your job channel and "
          "Chief gets a one-line link), then write the receipt with --q <menu message URL>; or pass --decisions-none when nothing is open.")
