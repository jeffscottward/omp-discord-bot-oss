"""Default repos of a stack (cards fm-autogrind-stack-default-repo, autogrind-stack-default-redesign; owner rule
2026-12-19: never ask which repo when the stack's default applies).

fm_autogrind_repo.stack_default uses this after the normal routing, and only when that routing ends in an ask. The text
checks here (names_a_repo, rules_out) are wide on purpose: a false hit only keeps the owner ask, a miss starts a job in
the wrong repo.

config/stack-default-repos.json: {"stacks": {<stack>: {"code": "~/Github/...", "docs": "~/Github/...",
"copies": ["org/repo"]}}}. "docs" is optional and takes the documentation-only cards. "copies" is optional and lists
the known other remotes of a default repo (a stale copy in another org). A stack that is not listed has no default: fm-autogrind asks the owner.
"""
import json
import os
import re

DEFAULTS_FILE = os.environ.get("FM_STACK_REPOS") or os.path.join(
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
    """{stack: {"code": path, "docs": path, "copies": [slug]}}; a missing or broken file, or a stack without "code", gives no default."""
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
            out[name] = {"code": row["code"].strip(),
                         "docs": docs.strip() if isinstance(docs, str) and docs.strip() else row["code"].strip(),
                         "copies": [x for x in (row.get("copies") if isinstance(row.get("copies"), list) else [])
                                    if isinstance(x, str) and "/" in x]}
    return out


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
