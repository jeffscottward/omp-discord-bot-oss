"""Default repos of a stack (cards fm-autogrind-stack-default-repo, autogrind-stack-default-redesign; owner rule
2026-12-19: never ask which repo when the stack's default applies).

mc_autogrind_repo.stack_default uses this after the normal routing, and only when that routing ends in an ask. The text
checks here (names_a_repo, rules_out) are wide on purpose: a false hit only keeps the owner ask, a miss starts a job in
the wrong repo.

config/stack-default-repos.json: {"stacks": {<stack>: {"code": "~/Github/...", "docs": "~/Github/...",
"copies": ["org/repo"]}}}. "docs" is optional and takes the documentation-only cards. "copies" is optional and lists
the known other remotes of a default repo (a stale copy in another org). A stack that is not listed has no default: mc-autogrind asks the owner.
"always": true (example-org) is the owner rule of 2026-12-27, card gr-repo-always-os: only a valid repo field or Repo: line
of the card beats the default, and no text check keeps the ask (mc_autogrind_repo.always_default, wants_docs here).

Owner rule 2026-12-27 (card autogrind-repo-default-offer): a link of the card into a default repo never rules that repo
out, and the missing-repo ask always has the default as its first, recommended option.
"""
import json
import os
import re

import mc_repo_route

DEFAULTS_FILE = os.environ.get("MC_STACK_REPOS") or os.path.join(
    os.path.dirname(os.path.realpath(__file__)), "..", "config", "stack-default-repos.json")

DEFAULT_KEPT = "; the default repo of the stack was not used: "  # in the reason of an owner ask

_DOCS_NOUN = r"(?:docs|documentation|runbooks?|handbook|playbooks?|sops?|user guides?)"
_LABEL = r"^\s*(?:[^:\n]{1,40}:\s+)?"
_ONLY = r"(?:docs|documentation)[- ]only"
_NOT = r"(?<!not )(?<!not a )(?<!n't )(?<!n’t )(?<!no )(?<!last )(?<!previous )\b"
_KIND = r"\s+(?:card|task|work)\b"
# The words say something about this card only as a label or before card/task/job/work: "Skip CI for docs-only PRs" and
# "the last PR was docs only" are about other work.
_TITLE_ONLY = re.compile(r"(?i)" + _LABEL + _ONLY + r"\s*:|[(\[]" + _ONLY + r"[)\]]|[-–—,:]\s*" + _ONLY + r"\s*$|" + _NOT + _ONLY + _KIND)
_NOTE_ONLY = re.compile(r"(?im)(?:^|[.!?]\s)[ \t]*(?:(?:this|(?:this |the )?(?:card|task|job|work)) is (?:a )?)?" + _ONLY
                        + r"(?:" + _KIND + r"|\s*(?:$|[.,;:]))")
_DOCS_TITLE = re.compile(
    r"(?i)^\s*(?:docs|documentation)\s*:"
    r"|" + _LABEL + r"(?:write|draft|create|update|rewrite|edit|add|expand|refresh|correct|clarify|improve)\s+"
    r"(?:(?!(?:to|for|of|in|with|from|and|on|that|which|by|into|closing|signing|loan|legal|title|deal|contract|google|role|agent)\b)[\w'’-]+\s+){0,4}?" + _DOCS_NOUN + r"\b(?=\s*(?:$|[,;:.(]|(?:for|of|about)\b))"
    r"|" + _LABEL + r"document\s+(?:the|how|why|what|which|where|when|our)\b")
# A second clause can be code work ("... and harden the parser"), so the card is unclear and gets the code repo.
_CODE_STEP = re.compile(
    r"(?i);|\b(?:and|then|plus)\b|&|(?:^\s*(?:docs|documentation)\s*:|[,+]|\.\s)\s*(?:then\s+)?(?:implement|build|code|deploy|ship"
    r"|wire|fix|repair|migrate|create|install|connect|refactor|enable|switch|run|automate|test|change|add|update|remove"
    r"|replace|move|rename|set|make)\b|\b(?:code comments?|docstrings?)\b"
    r"|^\s*(?:docs|documentation)\s*:.*\b(?:returns? \d{3}|broken|fail\w*|crash\w*|bugs?|slow|down|errors?|missing|[45]\d\d)\b")


def load(path=None):
    """{stack: {"code": path, "docs": path, "copies": [slug], "always": bool}}; a missing or broken file, or a stack without
    "code", gives no default."""
    try:
        with open(path or DEFAULTS_FILE, encoding="utf-8") as f:
            raw = json.load(f)
    except (OSError, ValueError):
        return {}
    stacks = raw.get("stacks") if isinstance(raw, dict) else None
    out = {}
    for name, row in (stacks if isinstance(stacks, dict) else {}).items():
        if isinstance(row, dict) and isinstance(row.get("code"), str) and row["code"].strip():
            docs = row.get("docs")
            out[name] = {"always": row.get("always") is True, "code": row["code"].strip(),
                         "docs": docs.strip() if isinstance(docs, str) and docs.strip() else row["code"].strip(),
                         "copies": [x for x in (row.get("copies") if isinstance(row.get("copies"), list) else [])
                                    if isinstance(x, str) and "/" in x]}
    return out


def always_stacks(path=None):
    """The stacks that never ask which repo ("always": true)."""
    return {name for name, row in load(path).items() if row["always"]}


def routing_stack(card, stack, path=None):
    """The stack whose default repo a card uses: its own stack, except for the card of a down systemd unit of an "always"
    stack. The self-healing harness files every unit-<unit name> card in the stack infra, and unit-example-org-* runs Glen
    Ross code (card autogrind-unit-card-example-org-repo). Only the card id counts: a card that mentions such a unit keeps
    its stack."""
    cid = str(card.get("id") or "").lower()
    return next((name for name in sorted(always_stacks(path)) if cid.startswith(f"unit-{name}-")), stack)


def docs_only(card):
    """True only for a clear documentation-only card (a "docs-only" tag or phrase, or a title that is a writing order).
    Everything else is code work, so an unclear card gets the code repo."""
    title = str(card.get("t") or "")
    tags = card.get("tags")
    tags = " ".join(map(str, tags)) if isinstance(tags, list) else str(tags or "")
    if {"docs-only", "documentation-only"} & set(re.split(r"[\s,#]+", tags.lower())):
        return True
    if _CODE_STEP.search(title):
        return False
    return bool(_TITLE_ONLY.search(title) or _DOCS_TITLE.search(title) or _NOTE_ONLY.search(str(card.get("n") or "")))


_DOCS_REPO = r"(?<![\w-])(?:docs?|documentation)[ -]repo(?:sitory)?(?![\w-])"
_NOT_BEFORE = re.compile(r"(?i)(?:\b(?:not|never|no|without|outside|except|leave|skip)\b|n['’]t\b)[^.;!?\n]{0,30}$")
_SOURCE_BEFORE = re.compile(r"(?i)\b(?:see|specs?|specification|sources?|reference|read|from|like)\b[^.;!?\n]{0,40}$")
_DOCS_WORD = re.compile(r"(?i)(?<![\w/-])(?:docs|documentation|runbooks?|handbook|user guides?)(?![\w/-])(?! repo)")
# Papers of a deal ("loan documentation", "send docs to the seller") and a source ("from the Delaware docs").
_PAPERS_BEFORE = re.compile(
    r"(?i)(?:\b(?:loan|title|legal|closing|signing|signed|sellers?|buyers?|offer|deal|contract|escrow|probate|lease|purchase|bank|tax"
    r"|wire|google|heirs?|attorney|notarized|docusign)|\b(?:from|per|see)(?:\s+[\w'’-]+){0,2}"
    r"|\b(?:send|e-?mail|mail|ask|request|reminder|collect|pull|chase|upload|download|receive|sign)\b[^.;!?\n]{0,30})\s+$")
_CODE_WORD = re.compile(
    r"(?i)\b(?:code|scripts?|parser|api|build|tests?|search|button|form|field|upload|portal|app|crm|sms|website|commit|branch|merge|prs?"
    r"|ci|checks?|gate|job|export|import)\b")
# A part of the app that has "docs" in its name ("Docs tab is empty"), and code work before the documentation ("Fix the
# parser and update the docs"); "Fix the CRM docs" and "Check the docs" are documentation work.
_APP_PART = re.compile(r"(?i)\s*(?:tab|viewer|preview|links?|icon|menu|widget|folder|modal|panel|list|column)\b")
# A feature of the app about documents: "Show documentation status on the deal page", "Deal page hides the documentation
# section", "Track missing documentation per lead". Only for the word "documentation", and unclear text stays documentation work.
_APP_FEATURE = re.compile(
    r"(?i)\bdocumentation\s+(?:status|collection|checklist|count|progress)\b|\b(?:shows|hides|displays|loses)\s+(?:the\s+)?documentation\b"
    r"|^(?:show|track|flag|count|list|collect)\s+(?:the\s+)?missing\s+documentation\b")
_CODE_FIRST = re.compile(_CODE_WORD.pattern + r"[^.;!?\n]*(?:,|&|\b(?:and|then|plus|to|with|in|for|from|that|so|of|on)\b)")
_BUG_WORD = re.compile(r"(?i)\b(?:returns? \d{3}|[45]\d\d|broken(?! links?\b)|fail\w*|crash\w*|bugs?|slow|down|errors? (?:in|on|when|for)|do(?:es)? not|not (?:sent|saved))\b")
_SECOND_STEP = re.compile(r"(?i)(?:;|,|\b(?:and|then|plus)\b|&)\s*(?:then\s+)?(?:implement|build|code|deploy|ship|wire|fix|repair|migrate|install|connect"
                          r"|refactor|enable|switch|run|automate|test|change|harden|schedule|remove|replace|move)\b")
_DOCS_STATEMENT = re.compile(r"(?im)(?:^|[.!?]\s)[ \t]*(?:(?:this|(?:this |the )?(?:card|task|job|work)) is (?:a )?(?:docs|documentation)[ -](?:only|work|task|job|card)\b"
                             r"|work in (?:the\s+)?" + _DOCS_REPO + ")")


def _is_paper(line, word):
    """True when "docs" or "documentation" (never a runbook, handbook or guide) means papers of a deal."""
    return word.group(0).lower().startswith("doc") and bool(_PAPERS_BEFORE.search(line[:word.start()]))


def _docs_line(line):
    """True when a title (or an order in a note) is about documentation: it has a documentation word that is not a paper of a
    deal, and nothing in it is code work. "docs for/of/about X" and "Docs: X" can name code as the topic."""
    line = re.sub(r"^[^:]{1,40}:\s+(?=.)", lambda m: m.group(0) if _DOCS_WORD.search(m.group(0)) else "", " ".join(line.split())[:500])
    m = _DOCS_WORD.search(line)
    if not m or _NOT_BEFORE.search(line[:m.start()]) or _is_paper(line, m) or _CODE_FIRST.search(line[:m.start()]):
        return False
    after = line[m.end():]
    if _APP_PART.match(after):
        return False
    topic = re.match(r"(?i)\s*(?::|for\b|of\b|about\b|on\b|to match\b|with\b)\s*(how\b)?", after)
    if m.group(0).lower() == "documentation" and _APP_FEATURE.search(line):
        return False
    if _BUG_WORD.search(after) or (not topic and _CODE_WORD.search(after)):
        return False
    return bool(topic and topic.group(1)) or not _SECOND_STEP.search(after)


def wants_docs(card, body, picked_docs, code_names, docs_names):
    """True when a card of an "always" stack belongs in the docs repo. The first of these decides: it is documentation work
    (docs_only, its title, or a statement in `body`, the note and task text); the title names one of the two repos; the note
    names the code repo; the note starts with an order to write documentation; the normal routing or the card's links point
    at the docs repo (`picked_docs`), or the note says "in/into/to <docs repo>" and does not only cite it as a source.
    The names are org/repo slugs or paths ("example-org/docs" also finds "Example Org docs")."""
    title, note = " ".join(str(card.get("t") or "").split()), _URL.sub(" ", str(card.get("n") or ""))
    word = _DOCS_WORD.search(title)
    paper = word and _is_paper(title, word)
    if (docs_only({**card, "t": title}) and not paper) or _docs_line(title) or _DOCS_STATEMENT.search(body):
        return True
    code, docs = "(?i)" + name_pattern(code_names), "(?i)(?:" + name_pattern(docs_names) + "|" + _DOCS_REPO + ")"

    def named(pattern, text, but=_NOT_BEFORE):
        return any(not but.search(text[max(0, m.start() - 60):m.start()]) for m in re.finditer(pattern, text))

    if named(docs, title) != named(code, title):
        return named(docs, title)
    if named(code, title + "\n" + note):
        return False
    first = re.split(r"[.\n]", note.strip())[0]
    if re.match(r"(?i)(?:write|draft|rewrite|update)\b", first) and _docs_line(first) and not _CODE_WORD.search(title):
        return True
    place = r"(?i)\b(?:in|inside|into|to)\s+(?:the\s+)?[`*'\"(]{0,3}(?:" + name_pattern(docs_names) + "|" + _DOCS_REPO + ")"
    return picked_docs or any(named(place, x) and named(place, x, _SOURCE_BEFORE) for x in re.split(r"[.;!?\n]", note))


# A value of "Repo:" in any wording: a list, quote or bold mark, "Target repo:", in a sentence, or the value on the next line.
_REPO_VALUE = re.compile(r"(?i)(?<![\w/-])repo(?:sitory)?(?: (?:path|url))?(?: \([^()\n]{1,30}\))?[*_`]*[ \t]*:[*_`]*[ \t]*"
                         r"(?:\n(?:[ \t]*\n)?[ \t]*(?:[-*+•][ \t]+)?)?([^\n]+)")
_NOT_USE = re.compile(r"(?i)(?:(?:\b(?:not|never)|n['’]t)\s+(?:[\w-]+\s+){0,3}"
                      r"|\b(?:wrong|old|unknown|source|reference|related|previous|error|missing)\s+)$")
_MAX_VALUES = 20  # each value costs one run of the repo search
_HOST = r"(?:(?:the|our)\s+)?(?:(?:rig[ -])?(?:github|gitlab)(?:-rig)?[\s:/]+)?"


def repo_values(text):
    """The different values of the "Repo:" declarations in the text, in order. Code fences do not count."""
    text = re.sub(r"[^\S\n]", " ", re.sub(r"(?s)```.*?```", "", text))  # a CR or a no-break space is a space
    values = [m.group(1)[:500] for m in _REPO_VALUE.finditer(text)
              if not _NOT_USE.search(text[max(0, m.start() - 60):m.start()].rpartition("\n")[2])]  # this line only
    values = [re.sub(r"\[[^\]\n]*\]\(([^)\s]+)\)", r"\1", v).strip(" \t*_`\"'<([|") for v in values]
    values = [re.sub(r"^\$(?:HOME\b|\{HOME\})", "~", v) for v in values]
    values = [re.sub(r"^(?=(?:github|gitlab|bitbucket)\.\w+/)", "https://", re.sub(r"^(\S+?)>", r"\1", v)) for v in values]
    return list(dict.fromkeys(v for v in values if v))[:_MAX_VALUES]


def value_names(value, names):
    """True when a "Repo:" value starts with one of the repo `names`, not only mentions it ("new repo like title-factory")."""
    value = re.sub(r"^(?:~|\$HOME|/(?:home|Users)/[\w.-]+)/Github/", "", value)
    return bool(re.match("(?i)" + _HOST + r"(?:\w+://[^/\s]+/|git@[^\s:/]+[:/])?" + name_pattern(names), value))


# Anything that points at a repo or a code folder: a git host, a clone URL, the word "repo", "sfr#31", a knowledge base
# (their own repo), a `cwd:` line, a worktree
# or a path in the home folder (~/Documents and dot folders hold reports and settings).
_REPO_TEXT = re.compile(
    r"(?i)/Github/|github|gitlab|bitbucket|codeberg|gitea|git@|\bgit\.|\.git\b|:8446/|-wt-|\b(?:mono)?repos?\b|\brepositor(?:y|ies)\b|\bcode[- ]?base\b|[\w./-]{0,80}\w#\d+|\bkb\b|\bknowledge[- ]?bases?\b"
    r"|\b(?:cwd|folder|work ?dir|worktree|checkout|directory)[ \t]*:"
    r"|(?:~|\$HOME|\$\{HOME\}|/home/[\w.-]{1,40}|/Users/[\w.-]{1,40})/(?!Documents\b|\.)")
_URL = re.compile(r"(?<![\w+.-])[A-Za-z][\w+.-]{0,20}://\S+")
_SLUG = re.compile(r"(?<![\w/.~$-])([\w.-]+)/([\w.-]+)")
_BEFORE_SLUG = re.compile(r"(?i)\b(?:in|into|to|from|for|of|on|at|with|and|or|fix|update|change|clone|patch|port|sync|review|see|use|bump"
                          r"|the|a|an|our|their|this)"
                          r"\s+[`'\"(]?$")


# "acme/dialer: ...", "- acme/dialer", "Code: acme/dialer" and "acme/dialer#12" (the NUL stands for the slug)
_AROUND_SLUG = re.compile(r"\s*\0:|\s*(?:[-*+•]\s*)?`?\0`?\s*(?:\n|$)|.*:[*_]*\s+[`'\"(]?\0|.*\0`?#\d", re.S)


def names_a_repo(text, orgs=()):
    """The first repo-like text ("ExampleOrgAltAI/webhooks", "Repo: county-portal", a ~/Github path), or "". "with/without" and
    "R3/R4" are prose; a pair with a known org, a "-" in its second part, a CamelCase or upper-case first part, a label, verb, preposition or
    article before it, or a line of its own can be an org/repo slug."""
    m = _REPO_TEXT.search(text)
    if m:
        return m.group(0)
    prose = _URL.sub(" ", text)
    for m in _SLUG.finditer(prose):
        org, name = m.groups()
        line = prose[max(0, m.start() - 60):m.start()].rpartition("\n")[2]
        around = _AROUND_SLUG.match(line + "\0" + prose[m.end():m.end() + 12])
        pair = {org.lower(), name.lower().rstrip(".")}
        if org.lower() not in orgs and (pair <= _FILE_TYPES or (pair <= _CHOICE_WORDS and not around and not _IN_PLACE.search(line))):
            continue
        if (org.lower() in orgs or "-" in name.strip("-.") or re.search(r"[a-z][A-Z]", org)
                or (len(org) > 2 and org.isupper() and name.islower())
                or around
                or _BEFORE_SLUG.search(prose[max(0, m.start() - 14):m.start()])):
            return m.group(0)
    return ""


# Words that rule the repo out, or that name it only as a source or an example ("the same gate as in example-org-os").
_NEGATIVE = re.compile(
    r"(?i)\b(?:not|cannot|never|no|nor|none|neither|nothing|without|avoid\w*|leave|left|outside|except|but|skip\w*|ignor\w*|exclud\w*"
    r"|instead|rather|unlike|unrelated|untouched|unchanged|forbidden|banned|frozen|retired|archived|deprecated|stale|old|older|legacy|obsolete|replac\w*|paused|on hold|reference"
    r"|stop|wrong|already|elsewhere|from|like|same|similar|port|clone|copy|copies|as (?:it )?is|out of|off[- ]?limits"
    r"|hands[- ]off|read[- ]only|other than|(?:stay|keep) (?:out|away|clear|off)|(?:do|does|did|is|are|was|wo|ca|should|have|has)nt)\b"
    r"|n['’]t\b")
_POINTS_BACK = re.compile(r"(?i)\b(?:it|its|that|this|there|them|these|those)\b")
def is_choice_pair(slug, text=""):
    """True when "PNG/JPG" or "inbound/outbound" in the text is two words for a choice. "clone voice/agent" is a repo."""
    pair = {w if w in _CHOICE_WORDS else w.removesuffix("s") for w in slug.lower().split("/")}
    before, _, after = text.partition(slug)
    in_place = (re.search(r"(?i)\bor\s+$", before[-60:])  # "docs or voice/agent" has two repos
                or (_IN_PLACE.search(before[-60:]) and re.match(r"[`'\"]?\s*(?:$|[.,;:!?)\n]|(?:repo|please|now)\b)", after)))
    return pair <= _FILE_TYPES or (pair <= _CHOICE_WORDS and not in_place)


# "PNG/JPG" and "inbound/outbound calls" are two words for a choice, not an org and its repo. A pair that stands where a
# repo stands ("in voice/agent", "Code: voice/agent") still counts, but two file types never do.
_FILE_TYPES = frozenset("png jpg jpeg webm avif word excel powerpoint heic tif tiff gif svg webp pdf csv json xml yaml html css mp3 mp4 mov wav txt doc docx xlsx".split())
_CHOICE_WORDS = _FILE_TYPES | frozenset("""inbound outbound incoming outgoing call calls text texts sms mms email emails mail
    ipados macos frontend backend dev prod staging production phone phones voice voicemail chat fax web mobile desktop ios android buyer buyers seller sellers agent agents owner owners lead leads
    deal deals name names logo logos id icon image images photo photos video audio file link yes no on off in out up down and or with
    without before after start stop open close opened closed day night week month hour minute daily weekly monthly left right light
    dark true false read write input output draft final accept approve approved reject rejected pass fail success failure add remove
    create update delete edit import export upload download login logout""".split())
_IN_PLACE = re.compile(r"(?i)\b(?:in|into|inside|from|clone|(?:push|commit|merge) to|pr (?:on|in|to|for))\s+(?:the\s+)?[`'\"(]?$")
_BULLET = re.compile(r"\s*(?:[-*+•]|\d+[.)])\s")


def _sentences(text):
    """Sentences of the text. A wrapped line continues its sentence. A sentence carries its headings, and a list item also
    carries the sentence before the list and each item above it that ends in ":" ("Do not touch:"). The "# Task: <title>"
    line of a task file is no heading."""
    out, headings, before_list, leads, para, in_list = [], [], "", "", [], False

    def flush():
        nonlocal before_list
        found = [s for s in re.split(r"(?<!e\.g)(?<!i\.e)[.!?;](?=\s)", " ".join(para)) if s.strip()]
        lead = f"{before_list} {leads}" if in_list or before_list.rstrip(" *_`").endswith(":") else ""
        out.extend(f"{' '.join(h for _, h in headings)} {lead} {s}" for s in found)
        if found and not in_list:
            before_list = found[-1] if len(found[-1]) <= 200 else f"{found[-1][:100]} {found[-1][-100:]}"
        para.clear()

    for line in text.split("\n"):
        heading, bullet = re.match(r"(#+)\s", line), bool(_BULLET.match(line))
        if heading or bullet or not line.strip():
            flush()
        if heading:
            in_list, before_list, leads = False, "", ""
            headings = [h for h in headings if h[0] < len(heading[1])]
            if re.match(r"#\s+(?:Task|Auto-started)\s*:", line):
                out.append(line)
            else:
                headings.append((len(heading[1]), line[:200]))
        elif line.strip():
            if not bullet and not para:
                in_list, leads = False, ""
            in_list = in_list or bullet
            para.append(line)
            if line.rstrip(" *_`").endswith(":"):
                flush()
                leads = f"{leads} {line}"[-200:] if bullet else leads
    flush()
    return out


def name_pattern(names):
    """A regex for any of the repo names, their words joined in any way ("example org os", "ExampleOrgOS", "example-org/os")."""
    words = {tuple(w for w in re.split(r"[\W_]+", n.lower()) if w) for n in names} - {()}
    return r"(?<![\w-])(?:" + ("|".join(r"[\s/_.-]{0,3}".join(map(re.escape, w)) for w in sorted(words)) or r"(?!)") + r")(?![\w-])"


def rules_out(text, names):
    """True when a sentence that has one of the repo `names` also has a negative word ("Do not touch: example-org-os",
    "not in example-org/os"), or the next sentence has one and points back ("It is a stale copy")."""
    name = re.compile("(?i)" + name_pattern(names))
    found = _sentences(_URL.sub(" ", text))  # "docs" in docs.google.com is no repo
    return any(name.search(s) and (_NEGATIVE.search(s) or (_NEGATIVE.search(after) and _POINTS_BACK.search(after)))
               for s, after in zip(found, found[1:] + [""]))


def is_target(title, text, names):
    """True when the title has one of the repo `names`, or the text says that something is in it ("The page is in
    example-org-os"). Any other mention says too little ("⛔ example-org-os", "example-org-os must wait")."""
    name = name_pattern(names)
    return bool(re.search("(?i)" + name, title)
                or re.search(r"(?i)\b(?:in|inside|into|on|to|of|for)\s+(?:the\s+)?[`*'\"(]{0,3}" + name, _URL.sub(" ", text)))


def name_parts(name, own=" "):
    """The wordings of a repo name that has more words: all of them, and two or more of its first or last words
    ("title factory" for example-org-title-factory). A part that is also in `own` (names of the default repos) is left out."""
    words = [w for w in re.split(r"[\W_]+", name.lower()) if w]
    cuts = [words] + [w for n in range(2, len(words)) for w in (words[:n], words[-n:])]
    return {" ".join(w) for w in cuts if len(w) > 1 and f" {' '.join(w)} " not in own}


def same_project(slug, default_slug, copies=()):
    """True when the `org/repo` slug is the default repo, whatever the host, or one of its listed copies (GitLab
    ExampleOrgAI/example-org-os of GitHub ExampleOrgAltAI/example-org-os). The same name in any other org is another project. A
    slug without an org ("GitLab example-org-os") is compared by name, but a one-word name (docs) then says too little."""
    a, b = (str(s or "").strip().strip("/").lower().removesuffix(".git") for s in (slug, default_slug))
    if not a or not b:
        return False
    name = b.rsplit("/", 1)[-1]
    if "/" not in a:
        return "-" in name and a == name
    return a == b or (a.rsplit("/", 1)[-1] == name and a in {c.strip().lower() for c in copies})


def plain_links(text, slugs, copies=()):
    """(the text with each URL and each `repo#12` of a default repo as the plain repo name, the paths of these repos). Then
    names_a_repo does not read it as another repo, and rules_out still sees "not in <URL>". `slugs` is {default repo path:
    org/repo}; a listed copy counts as its default."""
    out, at, found = [], 0, set()

    def default(slug):
        hit = next((p for p, s in slugs.items() if same_project(slug, s, copies)), None)
        found.update({hit} - {None})
        return hit

    for start, end, _, org, name in mc_repo_route.extract_remote_urls(text):
        if default(f"{org}/{name}"):
            second = re.search(r"\W(?:https?|ssh)://", text[start + 8:end])  # "<URL>|<URL>": the second link stays in the text
            out += [text[at:start], name]
            at = start + 8 + second.start() if second else end
    text = re.sub(r"(?<![\w./~$-])((?:[\w-]{1,60}/)?[\w-]{1,60})#\d+\b",
                  lambda m: m.group(1).rsplit("/", 1)[-1] if default(m.group(1)) else m.group(0), "".join(out) + text[at:])
    return text, found


# The name of a git host, not a part of a URL, a path, a longer name or a label ("GitHub: dialer").
_HOST_WORD = r"(?i)(?<![\w./:@-])(?:github|gitlab|bitbucket|codeberg|gitea)(?![\w/:@-]|\.\w|['’])"
_HOST_FEATURE = re.compile(_HOST_WORD + r"(?=[ \t]+(?:log-?in|sign-?in|oauth|sso|actions?|api|token|webhooks?|checks?|status(?:es)?|notifications?|badge"
                           r"|rate[ -]limits?|outage|ci|pipelines?|runners?)\b(?![ \t]*[:/_-]))")
_HOST_ALONE = re.compile(_HOST_WORD + r"(?![ \t]+[`'\"(*]*[\w.]*[/_#-])")


def drop_host_words(text, linked):
    """The text without the host names that point at no repo: "the GitHub login" names a feature of the host. On a card with
    a link into a default repo (`linked`) each host name goes, but not in "GitHub acme/dialer" or "GitHub dnc-dialer"."""
    return (_HOST_ALONE if linked else _HOST_FEATURE).sub(" ", text)


def _real(path):
    return os.path.realpath(os.path.expanduser(path))


def with_defaults(catalog, repo_root, slug_of):
    """The missing-repo catalog plus each default repo that is on this machine but not (yet) in the cached catalog."""
    known = {os.path.realpath(e["path"]) for e in catalog if e.get("source") == "local" and e.get("path")}
    out = list(catalog)
    for shown in dict.fromkeys(row[k] for row in load().values() for k in ("code", "docs")):
        path = _real(shown)
        if path not in known and path.startswith(os.path.realpath(repo_root) + os.sep) and os.path.isdir(os.path.join(path, ".git")):
            out.append({"source": "local", "sources": ["local"], "name": os.path.basename(path), "path": path, "display_path": shown,
                        "category": os.path.basename(os.path.dirname(path)), "slug": "/".join(path.split(os.sep)[-2:]), "remote_slug": slug_of(path)})
    return out


def offer(card, stack, catalog):
    """The catalog entry of the stack's default repo for the missing-repo ask, or None. A documentation-only card gets
    the docs default when it is on this machine. The default repo that the card's links are in comes before both."""
    row = load().get(stack or "", {})
    local = {os.path.realpath(e["path"]): e for e in catalog
             if e.get("source") == "local" and e.get("path") and os.path.isdir(os.path.join(e["path"], ".git"))}
    if not row:
        return None
    slugs = {p: local[p].get("remote_slug") for p in dict.fromkeys(_real(row[k]) for k in ("code", "docs")) if p in local}
    links = [v for k in ("l", "src", "q") for v in (card[k] if isinstance(card.get(k), list) else [card.get(k) or ""])]
    linked = plain_links("\n".join(map(str, links)), slugs, row["copies"])[1]
    if len(linked) == 1:
        return local[linked.pop()]
    kinds = ("docs", "code") if docs_only(card) else ("code",)
    return next((local[_real(row[k])] for k in kinds if _real(row[k]) in local), None)


def drop_duplicates(catalog, defaults, home=None):
    """The missing-repo catalog without other copies (local, GitHub, GitLab, other machine) of any stack's default repo."""
    h = home or os.path.expanduser("~")
    paths = {os.path.realpath(os.path.join(h, p[2:]) if p.startswith("~/") else p)
             for row in defaults.values() for p in (row["code"], row["docs"])}
    copies = [c for row in defaults.values() for c in row.get("copies", ())]
    local = {id(e): os.path.realpath(e["path"]) for e in catalog if e.get("source") == "local" and e.get("path")}
    slugs = [e.get("remote_slug") for e in catalog if local.get(id(e)) in paths and e.get("remote_slug")]
    return [e for e in catalog
            if local.get(id(e)) in paths
            or not any(same_project(e.get("remote_slug") or (e.get("slug") if e.get("source") != "local" else ""), s, copies)
                       for s in slugs)]
