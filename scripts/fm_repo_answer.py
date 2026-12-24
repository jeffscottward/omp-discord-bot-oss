"""Reads which repo the owner's free-text answer to the missing-repo menu means (card autogrind-repo-answer-docs-misread).

The answer is often dictated: "ExampleOrg OS, everything is ExampleOrg OS unless I say otherwise, like you know, put this in
docs repo" means example-org/os: "docs" is only an example of an exception. A start in the wrong repo costs more than a
second menu, so a repo counts only when the part of the reply that names it is plain and positive. Two repos, a question, a
"not now" or a request for a new repo give no repo.
"""
import re

from fm_stack_repos import name_pattern

_EXCEPTION = re.compile(r"(?i)(?<![\w/~-])(?:unless|except|apart from|other than|otherwise"
                        r"|(?:if|when|until|whenever) i (?:say|tell|ask|name|mention|want|specify)\w*)(?![\w/-])")
# An exception ends here; the text after it is about this card again ("... unless I say otherwise, this one is docs").
_EXCEPTION_END = re.compile(r"(?i)[,)]|\botherwise\b|(?=\b(?:and|but|so)\s+(?:this|that|it|for|now|here|put|use)\b)")
# "like" is an example at a clause start or before an example clause. "it looks like docs" and "like I said" are none, and
# "like," is a filler word, except after an exception.
_EXAMPLE = (r"(?<![\w/~-])(?:for example|for instance|e\.g\.?|such as)(?![\w/-])"
            r"|(?:^|[,;:(–—]|\s-|\.\.|…)\s*like\b(?![\w/-]|\s+i\s+(?:said|told|mentioned){filler})"
            r"|\blike\s+(?:you know|if|when|say|put)\b")
_EXAMPLES = {False: re.compile("(?i)" + _EXAMPLE.replace("{filler}", r"|\s*,")),
             True: re.compile("(?i)" + _EXAMPLE.replace("{filler}", ""))}
_SENTENCE_END = re.compile(r"(?i)(?<!e\.g\.)(?<!i\.e\.)(?<=[.!?;…])\s+|\n+")

_CLAUSE_END = re.compile(r"(?i)[,;:!?()\n…]|\.(?=\s|$|\.)|\s[–—-]\s|\b(?:because|since|cause)\b"
                         r"|(?<!anything )(?<!everything )(?<!anywhere )(?<!everywhere )(?<!nothing )(?<!all )\bbut\b")
# "not docs", "don't put it in docs", "instead of the docs repo": only the next name is ruled out.
_NEGATED = re.compile(r"(?i)(?:\b(?:not|never|no|without|avoid|cannot|instead of|rather than)|n['’]t|\b(?:do|does|is|ca)nt)"
                      r"(?:\s+(?:put|use|using|start|run|work|go|goes|going|belong|touch|change|pick|choose|be|do|it|this|that|them"
                      r"|these|anything|in|into|inside|on|to|for|under|with|the|a|our|my|repo))*\s+[`'\"]*$")
_ALSO = re.compile(r"(?i)(?:[\s,]*\b(?:or|nor|and)\b|\s*/)\s*(?:the\s+)?[`'\"]*")  # "not docs or title-factory"
# A spoken name counts only when the rest of its clause has these words. A list of bad words always misses one ("keep it
# out of ...", "... is being rebuilt", "same setup as ...").
_FILLER = frozenset("""put use using go goes going run start work do add place keep it its it's this that these those one card cards task
    tasks job jobs stuff everything all always usually normally mostly generally typically default defaults by the a an in into inside
    to on for at with under is are was be should must shall can could would will gonna i i'm i'd i'll said say mean meant want
    think guess believe please just simply so and or then ok okay yes yeah yep uh um hmm oh hey well sure again already repo
    repository repos folder project now here there definitely obviously probably maybe of course example org you we us my our your
    looks like something pick choose select take try answer correct right belongs belong lives live only
    that's let's lets fine good thanks move switch pls plz existing main""".split())
# In the clause of a path or `org/repo`, which is exact, only these words make the answer unclear.
_UNCLEAR = re.compile(r"(?i)\b(?:not|cannot|never|no|nor|nothing|none|neither|without|wrong|outside|separate|separately|unrelated"
                      r"|avoid\w*|stop|quit|leave|out of|away from|instead of|rather than|(?:any|every)(?:thing|where) but|all but"
                      r"|next to|later|hold off|hold on|wait|idk)\b"
                      r"|n['’]t\b|\b(?:do|does|did|is|are|was|ca|wo|should|could|would|have|has)nt\b")
_ASKS = re.compile(r"(?i)^\s*(?:(?:what|which|why|where|who|how)\b|(?:should|shall|is|are|does|did|can|could) (?:i|we|it|this|that|the)\b)")
# A clause without a known repo name that takes the answer back, or that can name another place ("Example Org OS, the dialer").
_OTHER_PLACE = re.compile(r"(?i)^\s*(?:(?:no|or|maybe|and)\s+)*the\b|\brepo\b|\b(?:in|into|to) the runbooks?\b(?! folder)")
_TAKES_BACK = re.compile(r"(?i)\b(?:this|sorry|i mean|i meant|kidding|or maybe|on hold|pause|that one|hold on|hang on"
                         r"|hold off|wait|cancel|scratch|never ?mind|idk|not sure|no idea|unsure|let me|later|not now|not yet|wrong|saying|actually)\b|\b(?:do not|don['’]?t) (?:know|start)\b")
# "Docs? No way.", "docs, absolutely not", "docs, I don't think so": a clause with a "no" and else only filler or these words
# refuses the repo before it. "docs, no hurry" and "docs, don't break anything" say something else.
_NO = re.compile(r"(?i)\b(?:no|nope|nah|naw|not|never|negative|nothing|none|cannot|forget|wrong|never ?mind)\b|n['’]t\b|\b(?:do|does|did|is|are|was|ca|wo|should)nt\b")
_REFUSAL_WORDS = (_FILLER - {"main"}) | frozenset("""no nope nah naw not never negative nothing none cannot forget do does did don't dont doesn't doesnt didn't
    isn't isnt aren't arent wasn't can't cant won't wont shouldn't shouldnt wouldn't way thank really chance hell heck earth god absolutely
    certainly totally rather by means ever happen happening today ideal great idea fan likely quite exactly wrong place mind nevermind yet even close sir fit man dude bro""".split())
# "... like Example Org OS" compares, except in "looks like docs", "I'd like docs" and "put it in like docs".
_COMPARED = re.compile(r"(?i)(?<=\w)" + "".join(rf"(?<!\b{w})" for w in (
    "looks", "look", "something", "i", "i['’]d", "would", "uh", "um", "so", "well", "mean", "yeah", "maybe", "probably", "think", "guess", "ok", "okay",
    "seems", "sounds", "feels", "really", "in", "into", "to", "with")) + r"\s+like\b")
# Clear phrases with a word that is loose elsewhere, in the clause of the repo name (the name itself is blank here): "needs to
# go in docs", "set it to docs", "docs works for this", "the runbook goes in docs".
_PLAIN = re.compile(r"(?i)\bneeds to(?= (?:go|be|live|run)\b)|\bset(?= (?:(?:it|this|that|them|(?:the )?repo) )?(?:to|as)\b)"
                    r"|^\s*(?:(?:the|repo|yes|yeah|yep|ok|okay|i think)\s+)*works\b(?=\s*$|\s+(?:fine|good|for)\b)"
                    r"|\brunbooks?(?= (?:goes|go|belongs?|should|is|in|into|to)\b)")
_YES = frozenset("works work sounds perfect great exactly absolutely correct".split())  # "Docs? That works."
_PLACES = re.compile(r"(?i)\b(?:use|put|needs?|or|go(?:es)?|belongs?|move)\b")  # before the name of a second repo
_HEDGE = re.compile(r"(?i)\b(?:usually|normally|mostly|generally|typically|by default|but)\b")
# Words that say nothing about a repo: "Don't ask me again it is Example Org OS", "No put it in docs", "I told you this already".
_HARMLESS = re.compile(r"(?i)\b(?:please )?(?:do not|don['’]?t|stop|quit) ask\w*(?: me)?(?: again| this| that| anymore)*"
                       r"|\bwhy (?:do|are|would|did) you (?:even |keep )?ask\w*(?: me)?(?: again| this| that)*\s*\??"
                       r"|\b(?:like )?i(?:['’]ve)? (?:already )?told you(?: this| that| already| before| again)*"
                       r"|\bno (?:rush|problem|worries|doubt|question)\b"
                       r"|\bno(?=\s+(?:just\s+)?(?:put|use|go|it|its|let['’]?s|this|that|i|we|you|should|just|make)\b)"
                       r"|\b(?:do not|don['’]?t) forget(?: it| this| that)?\b")
_NOT_NOW = re.compile(r"(?i)\s*(?:not now|not yet|hold off|hold on|skip|later|ask (?:me )?later|wait (?:for|until|till)|wait,? i)\b(?!-)")
_QUESTION = re.compile(r"\?\s*$")
_TAG_QUESTION = re.compile(r"(?i)\b(?:ok|okay|right|yes|alright|please|got it|understood)\s*\?\s*$")
_NEW_REPO = re.compile(r"(?i)\b(?:(?:new|own|separate|different|another|fresh)\s+(?:(?:private|public|git|github)\s+)*repo"
                       r"|(?:make|create|start|set up|needs?|wants?|get|give me|(?:i['’]d|would) like)\s+(?:a|an)\s+(?:(?:private|public|git|github)\s+)*repo"
                       r"|(?:a|an|one|some)\s+(?:\w+\s+)?repo(?:sitory)?\s+(?:just\s+|exactly\s+)?like\b"
                       r"|(?:want|need|make|create|build|(?:i['’]d|would) like)s?\s+(?:me\s+)?(?:one|something|it|this)\s+(?:just\s+|exactly\s+)?like\b"
                       r"|(?:want|need|make|create|build)\s+(?:me\s+)?one\s*$)")
_NO_NEW_REPO = re.compile(r"(?i)(?:\bno|(?:\bnot|n['’]?t)(?:\s+(?:need|want|make|create|start))?|\bwithout)(?:\s+(?:a|any))?\s*$")
_EXPLICIT = re.compile(r"(?<![^\s`'\"(\[])[^\s`'\"(\[]*/[^\s`'\"]*\w")  # a path or `org/repo`, without the punctuation around it


def clean(text):
    """The reply without phrases that say nothing about a repo."""
    return _HARMLESS.sub(" ", str(text or ""))


def split_asides(text):
    """(main, aside, exception, used): the reply without its exceptions and examples, its examples, True when it has an
    exception ("unless ...", "except ..."), and True when the exception is about this card ("except this one")."""
    main, aside, exception, used = [], [], False, False
    todo = [s for s in _SENTENCE_END.split(str(text or "")) if s and s.strip()]
    todo.reverse()
    while todo:
        part = todo.pop()
        out, example = _EXCEPTION.search(part), _EXAMPLES[exception].search(part)
        if out and (not example or out.start() <= example.start()):
            exception = True
            main.append(part[:out.start()])
            word = out.group(0).lower()
            end = None if word.endswith("otherwise") else _EXCEPTION_END.search(part, out.end())
            rest = part[out.end():] if word.endswith("otherwise") else part[end.end():] if end else ""
            used = used or bool(re.search(r"(?i)\b(?:this|saying)\b", part[out.start():len(part) - len(rest)]))
            if rest.strip():
                todo.append(rest.lstrip(" ,"))
        elif example:
            main.append(part[:example.start()])
            aside.append(part[example.start():])
        else:
            main.append(part)
    return "\n".join(main), "\n".join(aside), exception, used


def asks_for_no_repo_yet(text):
    """True for a question, a "not now" or a request for a new repo: no repo in the reply is a clear answer then."""
    new = any(not _NO_NEW_REPO.search(text[max(0, m.start() - 60):m.start()]) for m in _NEW_REPO.finditer(text))
    return bool((_QUESTION.search(text) and not _TAG_QUESTION.search(text)) or _NOT_NOW.match(text)
                or new)


def _patterns(item, stopwords, generic, min_len, is_default):
    """The regexes that name a catalog item: its folder name, all its words ("title factory"), "<parent> <folder>"."""
    name = str(item.get("name") or "").lower()
    if not name:
        return []
    out = []
    if name not in stopwords and len(name) >= min_len:
        out.append(r"(?<![\w/~-])(?<!\w\.)" + re.escape(name) + r"(?![\w/-]|\.\w)")
    elif is_default:  # "put it in OS", "the OS repo"; "the Mac OS app" is no repo
        out.append(r"(?<![\w/~-])(?<!\w\.)(?<!mac )(?<!chrome )" + re.escape(name)
                   + r"(?=\s*(?:$|[.,;:!?)\n]|(?:repo|please|for this|not|and|or)\b))")
    if len(re.findall(r"[a-z0-9]+", name)) > 1:
        out.append(name_pattern([name]))
    parent = str(item.get("category") or "").lower()
    if item.get("source") == "local" and parent and parent not in generic and parent != "trading":
        out.append(name_pattern([f"{parent} {name}"]))
    return [p.replace("glen[", "glenn?[") for p in out]  # speech-to-text writes "Example Org" and "Glenn Ross"


def named_repos(text, catalog, *, strict=False, stopwords=frozenset(), generic=frozenset(), defaults=()):
    """(explicit, items, ruled_out, doubt): the paths and `org/repo` words of the text, the catalog items that it names, True
    when a "not X" rules one out, and True when some part of the text is not plain, so that a spoken name is no clear answer.
    `strict` (the reply has an exception): each part without a repo name must be filler words. `defaults` has the paths of
    the stack's default repos: their name counts in a longer reply too when it is short ("OS"). The longest name wins:
    "Example Org docs" is no mention of another repo that is called docs."""
    min_len = 2 if len(text.split()) == 1 else 3
    spans = [(m.start(), m.end(), -1) for m in _EXPLICIT.finditer(text)]
    prose = _EXPLICIT.sub(lambda m: "/" * len(m.group(0)), text)
    found = {(m.start(), -m.end(), i) for i, item in enumerate(catalog)
             for p in _patterns(item, stopwords, generic, min_len, item.get("path") in defaults)
             for m in re.finditer("(?i)" + p, prose)}
    reach, reach_start = 0, 0
    for start, end, i in sorted(found):  # the longest name first at each place
        if -end > reach or (start, -end) == (reach_start, reach):
            spans.append((start, -end, i))
            reach, reach_start = -end, start
    spans.sort()
    positive, ruled_out, since, negated, plain = [], set(), 0, False, prose
    for n, (start, end, i) in enumerate(spans):
        if not n or start != spans[n - 1][0]:
            between = prose[since:start]
            m = _NEGATED.search(between)
            negated = bool(m) or (negated and bool(_ALSO.fullmatch(between)))
            if m:  # "Example Org OS not docs": the "not" is about docs only
                plain = plain[:since + m.start()] + " " * (end - since - m.start()) + plain[end:]
        if negated:
            ruled_out.add(text[start:end].lower() if i < 0 else i)
        else:
            positive.append((start, end, i))
        since = max(since, end)
    explicit, items, unplain, other_repo, doubt, asked = [], {}, set(), set(), False, False
    refused = any((text[start:end].lower() if i < 0 else i) in ruled_out for start, end, i in positive)  # "Docs? It isn't docs."
    strict = strict or bool(_HEDGE.search(plain))
    rest = list(plain)
    for start, end, _ in positive:
        rest[start:end] = " " * (end - start)
    rest, at = "".join(rest), 0
    cuts = [0] + [x for m in _CLAUSE_END.finditer(plain) for x in m.span()] + [len(plain)]
    for left, right in zip(cuts, cuts[1:]):
        clause, here = rest[left:right], []
        while at < len(positive) and positive[at][0] < right:
            here.append(positive[at])
            at += 1
        said = _PLAIN.sub(" ", clause) if here else clause
        words = re.findall(r"[a-z0-9]+(?:'[a-z]+)?", said.lower().replace("’", "'"))
        filler = _FILLER.issuperset(words)
        if not here:
            other = strict or (_OTHER_PLACE.search(clause) and not _NEW_REPO.search(clause))  # "not a new repo, ..." is fine
            # After "docs?" only a plain yes keeps the repo: "Docs? Bad idea." and "Docs? Not even close." refuse it.
            refused = refused or bool(at and _NO.search(clause) and _REFUSAL_WORDS.issuperset(words)) or (asked and not (_FILLER | _YES).issuperset(words))
            doubt = doubt or bool(_TAKES_BACK.search(clause) or refused
                                  or (other and not filler and not _CLAUSE_END.fullmatch(clause)))
        asked = plain[right:right + 1] == "?" if here else asked and not words
        asks, like = here and _ASKS.search(clause), here and _COMPARED.search(clause)
        for start, end, i in here:
            if asks or (like and like.end() <= start - left) or (_UNCLEAR.search(clause) if i < 0 else not filler):
                unplain.add(i)
                if i >= 0 and _PLACES.search(clause):
                    other_repo.add(i)
            elif i < 0:
                explicit.append(text[start:end])
            else:
                items[i] = catalog[i]
    slugs = {e.lower().rstrip("/").rsplit("/", 1)[-1] for e in explicit}
    if refused or any(str(catalog[i].get("name") or "").lower() not in slugs for i in other_repo - set(items)):  # "ExampleOrgAltAI/docs? No way.", "ExampleOrgAltAI/docs, no let's use title factory"
        explicit = []
    return explicit, list(items.values()), bool(ruled_out), refused or doubt or bool(unplain - set(items))
