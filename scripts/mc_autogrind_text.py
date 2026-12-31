"""Pure text sanitizers, guard patterns, and risk regexes for mc-autogrind (P0-3)."""
import re

import mc_gates
import mc_releasable
import mc_vertex_gate


MANUAL_TAGS = re.compile(r"^(macos-manual|owner-manual|manual|owner|owner-only|human)$", re.I)

MANUAL_TEXT = re.compile(r"#?\b(macos-manual|owner-manual|owner[- ]only|owner[- ]gated|manual step by the owner|"
                         r"owner does (it|this)|owner must|needs the owner|on the mac by hand|owner errand|"
                         r"owner on (the )?mac(os)?|(do not|don['’]t|never|no) auto-?start)\b", re.I)

# Card autogrind-skip-isolate-off (2026-11-27): mc-autogrind always launches inside mc-isolate (never passes --isolate off).
# A card whose note says it needs an unsandboxed host run (--isolate off, or outside the job sandbox without an elevated
# profile) must skip instead of launching in bwrap and looping; Chief starts it by hand (mc-spawn --isolate off).
# Card autogrind-skip-isolate-off (2026-11-27) + autogrind-skip-root-system-paths (2026-11-28): cards needing --isolate off,
# unsandboxed execution, root execution, or host system-level paths (/etc/tmpfiles.d, /etc/systemd/system) skip bwrap auto-start.
ISOLATE_OFF_NOTE = mc_gates.ISOLATE_OFF_NOTE

HOST_ONLY_RIGNEED = mc_gates.HOST_ONLY_RIGNEED

HOST_ONLY_TITLE = mc_gates.HOST_ONLY_TITLE

# Card autogrind-skip-lessons-readonly (2026-11-27): every mc-isolate profile binds the host config/instruction paths in
# mc_isolate.HOST_PROTECT_HOME_PATHS read-only (~/.omp/agent/lessons, AGENTS.md, skills, ~/.local/bin, user units, rc files).
# A card whose title, note or task says to edit one of them cannot finish in the sandbox: skip it; Chief starts it.
# Only a released ingest-install card is exempt: its broker op (mc_host_gate) writes ~/.local/bin and user units.
_HOST_RO_PATH = (r"(?:~|\$HOME|/home/[\w.-]+)/(?:\.omp/agent/(?:lessons|AGENTS\.md|SYSTEM\.md|APPEND_SYSTEM\.md|mcp\.json|"
                 r"config\.yml|models\.yml|skills|extensions|hooks|rules|managed-skills|agents)|\.omp/(?:plugins|profiles)|"
                 r"\.local/bin|\.config/(?:systemd|git|hypr|uwsm|autostart|environment\.d|omarchy|mise)|"
                 r"\.local/share/(?:systemd|harness-tick|omp-discord-bot-live|omp-integrations)|"
                 r"\.(?:bashrc|bash_profile|profile|zshrc|zprofile|zshenv|gitconfig|ssh|claude|codex|agents))(?![\w-])")

# Verbs with their real endings only (update/updating/updated; no "changelog", "removal"); a negated verb ("do not
# edit", "don’t  modify", "not to change") is cut first (_NEG_EDIT); the gap stops at , ; newline, a sentence dot, and
# at words that start another action ("then run", "to read"). Descriptive "records"/"persists" are not edit verbs.
_EDIT_VERB = (r"(?:edit(?:s|ed|ing)?|(?:re)?writ(?:e|es|ing|ten)|wrote|updat(?:e|es|ed|ing)|append(?:s|ed|ing)?|"
              r"add(?:s|ed|ing)?|modif(?:y|ies|ied|ying)|chang(?:e|es|ed|ing)|patch(?:es|ed|ing)?|install(?:s|ed|ing)?|"
              r"sav(?:e|es|ed|ing)|creat(?:e|es|ed|ing)|replac(?:e|es|ed|ing)|delet(?:e|es|ed|ing)|remov(?:e|es|ed|ing)|"
              r"prun(?:e|es|ed|ing)|supersed(?:e|es|ed|ing))")

_NEG_EDIT = re.compile(r"(?i)(?:\bnot|n['’]t|\bnever|\bno|\bwithout)\s+(?:to\s+)?(?:\w+\s+)?" + _EDIT_VERB + r"\b")

# Bounded adjectival past-participle modifiers ("the newly created `foo` skill (~/.omp/agent/skills/...)"):
# never strips "just" or bare imperative edit commands.
_ADJ_HOST_RO_MOD = re.compile(
    r"(?i)\b(?:the|a|an|this|that|our)\s+(?:newly|already|previously|recently)\s+"
    r"(?:created|added|installed|written|saved|updated)\s+"
    r"(?:`?[a-z0-9][a-z0-9._-]*`?\s+)?(?:skill|file|script|config|unit|hook|extension|plugin|rule|agent)\b"
)

# Card autogrind-explain-on-rig: the live check of card gate-note-changed-after-menu runs an installed command and reads
# its output; "installed" is no edit step there. Only this exact text is cut: a pattern with a list of edit words let
# "... prints the old text. Fix it." pass in review.
# Card autogrind-holds-quoted-rule-words: this step of a landing task RUNS the installed restart script.
INSTALLED_RESTART_STEP = ("Queue the bot restart with the installed script: `~/.local/share/omp-discord-bot-live/current/scripts/restart-when-idle.sh "
                          "<merged main SHA>`. Another job may already have a restart waiting that holds this commit; then use that one.")

INSTALLED_CMD_CHECK = re.compile(r"Live check: the installed `~/\.local/bin/(?:fm|mc) gate-answer <any card without a menu link> 1` "
                                 r'prints "the answer counts" and changes nothing; `(?:fm|mc)-autoclear --dry-run` ends with exit code 0|'
                                 + re.escape(INSTALLED_RESTART_STEP))

HOST_RO_EDIT = re.compile(
    r"(?i)\b" + _EDIT_VERB + r"\b"
    r"(?:(?!\b(?:read|reads|reading|run|runs|then|call|calls|check|see|from)\b)(?:\.(?=[\w/])|[^.\n;,])){0,40}?"
    + _HOST_RO_PATH)

# "skip cards that edit ~/.omp/agent/lessons": a card ABOUT such cards is no edit of the path itself.
_ABOUT_CARDS = re.compile(r"(?i)\b(?:cards?|jobs?|tasks?)\s+(?:that|which|whose\s+\w+)\s+(?:\w+\s+){0,2}?\w+")

_SINGLE_QUOTED = re.compile(r"(?<!\w)'[^'\n]{4,}'(?!\w)")

PARKED_TEXT = re.compile(r"\b(parked by (the )?owner|owner\b[^.\n]{0,20}\bparked\b|"
                         r"owner\b[^.\n]{0,20}\bwill (provide|send|give|decide|answer|pick|share|check)|"
                         r"nothing (will be|is|gets?|to be) built|\bhold (until|for)\b|no build (yet|now)|not now(?![\w-])|on hold|"
                         r"(do not|don['’]?t)\s+(build|start|begin|implement)\b[^.\n,;]{0,25}?\byet(?![\w-])(?!\s+another)|"
                         r"deferr?ed|defers? (to|until)|postponed|(?<![\w-])parked(?![\w-])(?! blocker)|later, maybe|someday|"
                         r"when (he|the owner) (has|sends|provides|decides|wants)|parked until|until (he|the owner) (has|answers|decides)|"
                         r"owner (will|to) (decide|answer|pick)|waits? (for|on) (the )?owner)\b", re.I)

# Condition waits inside PARKED_TEXT that are not owner holds ("hold until runtime is Node 26"): checked for EVERY card,
# released ones too (card autogrind-starve-1116 review finding 1). Owner-answer waits stay in PARKED_TEXT only: the
# owner's release (autostart) is that answer.
# An input only the owner can give, named in a park note: kept as owner-manual (card backlog-burndown-autodecide).
OWNER_INPUT = re.compile(r"\b(owner\b[^.\n]{0,20}\bwill (provide|send|give|share)|(when|until) (he|the owner) "
                         r"(has|sends|provides|gives)|(waits?|waiting|awaiting) (for |on )?(the )?owner(['’]s)?(?!\w)(?!\s+to\s+(decide|pick|choose|answer)\b))", re.I)

COND_GATE = re.compile(r"\b(hold (until|for)|parked until)\b", re.I)

TIME_GATE = re.compile(r"\b(review (the )?(\d+ ?(h|hours?|days?)|24 ?h)|after (\d+|a few|some) ?(h|hours?|days?|weeks?)|"
                       r"\d+ ?(h|hours?|days?|weeks?) (of )?(dry[- ]run|soak|log|data)|wait(s|ing)? (for )?\d+ ?(h|hours?|days?|weeks?)|"
                       r"soak (period|time)|next (week|month|monday|tuesday|wednesday|thursday|friday)|tomorrow)\b", re.I)

# Park/deferral words. Since 2026-11-20 (card backlog-burndown-autodecide) they hold a card only with a six-gate word.
OWNER_NOTE = re.compile(r"\bowner\b|(?<![\w-])parked(?![\w-])(?! blocker)|defer|postpone|\blater\b|someday|when (you|he) wants?|"
                        r"not now|on hold|pick it up", re.I)

_CODE_FILE_PATH = r"(?!/[\w./-]+\.(?:py|ts|tsx|js|jsx|mjs|cjs|json|ya?ml|toml|md|txt|css|html|sh|sql|go|rs)(?![\w/-]|\.\w))"

DESTRUCTIVE = re.compile(r"\b((?<!\bgit )(archive|retire|delete|remove|destroy)\s+(\S+\s+){0,2}"
                         r"(?:repos?|repositor(?:y|ies)|mirrors?|projects?|databases?|dbs?|buckets?|backups?|"
                         r"branch(?:es)?|servers?|hosts?|service|volumes?|account|"
                         r"(?:services|accounts)" + _CODE_FILE_PATH + r")\b|"
                         r"force-?push\w*|force push\w*|push\s+(-f|--force(-with-lease)?)(?![\w-])|reset --hard|hard reset|wipe\w*|"
                         r"drop (the )?(tables?|databases?|dbs?|schemas?)\b|"
                         r"truncate (the )?tables?\b|prod(uction)? migrat\w*|migrate (the )?prod\w*|"
                         r"purge (the )?(data|databases?|dbs?|backups?|buckets?)\b|"
                         r"rm -rf(?!\s+/tmp/[\w.-]+(?<!\.\.)(?=\s*(?:$|[;&|)\n]))))", re.I)

# Card owner-gate-false-positives-1127: `rm -rf /tmp/<literal name>` (no .., glob, $VAR or quotes) in a test script is scratch cleanup, not destructive work.
# Card autogrind-starve-1116 (dashboard stack 11-16): exact rule sentences that FORBID destructive work, cut before the
# destructive check like GUARD_RAILS (exact words, no generic negation filter: any other force-push text still skips).
# "git archive" (read-only export) is excluded in DESTRUCTIVE itself.
DESTRUCTIVE_RAILS = ("never force-push shared branches", "never force-push", "do not force-push", "don't force-push")

DESTRUCTIVE_RAIL_RE = re.compile(r"(?<![\w-])(" + "|".join(r"\s+".join(map(re.escape, g.split()))
                                                          for g in DESTRUCTIVE_RAILS) + r")(?![\w-])", re.I)

# Card autogrind-hold-phrase-sentence-end: "Remove that choice. Repo: x/y" is a finished sentence and the Repo field of a task
# file, no removal of a repo. Only this exact text is cut (like DESTRUCTIVE_RAILS): nothing but owner/name in the field, and no
# delete verb before it or in the next line. Each wider rule also released real orders ("Archive it permanently. Repo: x/old-app", "Remove
# that option. Repo: x/old-app, delete it"). It reads the task file itself: affirmative() makes a line of each clause.
_DELETE_VERB = r"(?i:archiv|retir|delet|remov|destroy|purg|drop|eras|truncat|wip(?:e|ing)|nuk(?:e|ing)|trash|get(?:ting)? rid of)"

_THAT_CHOICE = re.compile(r"\b[Rr]emove that choice\.(?=\s+Repo:[ \t]+[\w.-]+/[\w.-]+[ \t]*(?:\n(?!\s*+[^\n]*" + _DELETE_VERB + r")|\Z))")

def that_choice_cut(task):
    """The task text without the sentence "Remove that choice." before a plain Repo field. An earlier delete verb can point
    to that repo ("x/old is dead, delete it. Remove that choice. Repo: x/old"): then nothing is cut."""
    s = task or ""
    m = _THAT_CHOICE.search(s)
    if not m or re.search(_DELETE_VERB, s[:m.start()]):
        return s
    return s[:m.start()] + "¦." + s[m.end():]

# The owner-release marker Chief (Chief) writes into a note ("Released by owner 11-16 (link)", "released by Chief 11-15
# per owner pick"): "released" is not a deploy word there (card autogrind-starve-1116, vertex-lens-jobs-ibkr-first).
# Machine-written paths and URLs (~/Documents/.../held-release-context-1116.md, https://discord.com/...) name a file or a
# link, not an action: one class, cut before the risk checks (card autogrind-starve-1116, vertex-lens-jobs-ibkr-first).
REPORT_PATH = re.compile(r"~/Documents/reports/\S+")  # path words stay (deploy scripts live there); only "release" goes

DISCORD_URL = re.compile(r"https?://(www\.)?discord(app)?\.com/\S+")

def cut_links(s):
    s = REPORT_PATH.sub(lambda m: re.sub(r"(?i)releas\w*", " ", m.group(0)).replace("/", " "), s)
    return DISCORD_URL.sub(" ¦ ", s)

RELEASE_NOTE = re.compile(r"\breleased by (the )?(owner|firstmate|chief)\b", re.I)

# Structured card risk (card autogrind-starve-1116): field `risk` -> skip reason; code/research start without regexes.
RISK_SKIP = {"orders": "trading orders/arming", "arming": "trading orders/arming",
             "engine-deploy": "trading engine deploy", "secrets": "needs secrets/sign-in not on the rig",
             "destructive": "destructive/irreversible work (archive, delete, reset, force-push, wipe, prod migration)",
             "risk-settings": "trading orders/arming",
             "money": "owner gate: money movement", "paid-cost": "owner gate: new paid costs"}

# Card fm-stuck-states-forensic (a): the task file's structured lines. `Risk: <value>` declares the risk when the card
# has none; `Deploy: <target>` names what the job deploys (an engine target there skips the card for every risk value).
TASK_RISK = mc_gates.TASK_RISK_RE  # header only (first 20 lines)

TASK_DEPLOY = re.compile(r"(?im)^[ \t]*\**deploy\**[ \t]*:[ \t]*(.+)$")

# Hardware-architecture ARM phrases excluded ONLY on bare `arm` (never `re-arm`, `un-arm`, `disarm`, `arms`,
# `armed`, `arming`), and excluding operational targets (`server`, `host`, `machine`, `vm`, `container`, `docker`,
# `target`) so "Arm server for trading" / "Re-arm host" / "Arming servers" stay fail-closed.
_ARM_HW_FOLLOW = (
    r"(?!\s+(?:image|images|build|builds|binary|binaries|cpu|cpus|"
    r"arch|architecture|chip|chips|linux|mac|macs|macbook|pi|silicon|native|"
    r"toolchain|kernel|package|packages|wheel|wheels|64)\b)"
)

# Card gate-fp-service-deploy-redesign: bare noun compound `arm record(s)` on the same line (horizontal whitespace only,
# never hyphen/underscore compounds like `arm record-keeping` or inflected/prefixed forms like `armed`/`re-arm`).
_ARM_RECORD_FOLLOW = r"(?![ \t]+records?\b(?![-_]\w|\.\w))"

_ARM_BARE_OR_INFLECTED = (
    r"(?<![\w/-])\b(?:"
    r"arm(?![_-]\w|\.\w)" + _ARM_HW_FOLLOW + _ARM_RECORD_FOLLOW
    + r"|(?:re-?|un-?)arm(?:s|ed|ing)?(?![_-]\w|\.\w)"
    + r"|arm(?:s|ed|ing)(?![_-]\w|\.\w)"
    + r"|disarm[a-z]*(?![_-]\w|\.\w)"
    + r"|re-?entry(?![_-]\w|\.\w))\b"
)

TRADING_ORDERS = re.compile(
    _ARM_BARE_OR_INFLECTED + r"|"
    r"\b((?:go|goes|going|went)\s+live|go-?live|take\s+\S+(?:\s+\S+){0,3}\s+live\b(?!\s+(?:shots?|screenshots?|evidence|checks?|data|pages?|views?|tests?|pass|passes)\b)|live\s+trading|"
    r"auto-?trad\w*|paper\s+to\s+live|let\s+(?:it|them)\s+trade|execute[sd]?\s+(?:the\s+)?(?:orders?|trades?)|"
    r"(place[sd]?|placing|send|submit|cancel|live|limit|market|stop|buy|sell|opening|closing)\s+"
    r"(an?\s+|the\s+)?(live\s+)?orders?|(buy|sell)\s+\d+|order\s+(placement|entry|ticket)|"
    r"orders?\s+(to|at|on)\s+(ibkr|the\s+broker)|risk\s+settings?|position\s+siz\w*)\b",
    re.I,
)

# Cross-stack trading-context prefilter for non-Vertex stacks (card backlog-burndown-autodecide): catches real
# orders/arming wording on non-Vertex stacks (e.g. chief, infra) while unblocking hardware ARM image phrases
# ("Build the ARM image for the Pi runner") and code identifiers. Shares _ARM_HW_FOLLOW on bare `arm`.
_NON_VERTEX_ARM_FOLLOW = (
    r"(?!\s+(?:status|state|badge|model|cell|control|value|object|block|time|median|"
    r"served|history|audit|duration|column|label|icon|row|field)\b"
    r"|(?:[ \t]+(?:(?:a|an|the|this|that)\b[ \t]+)?(?:(?:gave-up|stalled|failed|assignment|deal)\b[ \t]+){0,2}healer\b))"
)

NON_VERTEX_TRADING_CTX = re.compile(
    r"trad|order|leaps|option|calls?\b|puts?\b|shares|spy\b|ibkr|"
    r"\brisk\s+settings?\b|\bposition\s+siz\w*|\bpaper\s+to\s+live\b|"
    r"\blet\s+(?:it|them)\s+trade\b|\b(?:buy|sell)\s+\d+\b|"
    r"\btake\s+\S+(?:\s+\S+){0,3}\s+live\b(?!\s+(?:shots?|screenshots?|evidence|checks?|data|pages?|views?|tests?|pass|passes)\b)|"
    r"(?<![\w/-])\bre-?entry\b(?![_-]\w|\.\w)|"
    r"(?<![\w/-])(?<!benchmark )(?<!control )(?<!robot )\b(?:"
    r"arm(?![_-]\w|\.\w)" + _ARM_HW_FOLLOW + _ARM_RECORD_FOLLOW + _NON_VERTEX_ARM_FOLLOW
    + r"|(?:re-?|un-?)arm(?:s|ed|ing)?(?![_-]\w|\.\w)" + _NON_VERTEX_ARM_FOLLOW
    + r"|arm(?:s|ed|ing)(?![_-]\w|\.\w)" + _NON_VERTEX_ARM_FOLLOW
    + r"|disarm[a-z]*(?![_-]\w|\.\w)" + _NON_VERTEX_ARM_FOLLOW + r")\b",
    re.I,
)

# Unflattened non-Vertex arm matcher so cross-line `Arm\nRecord` stays fail-closed without `_flat()` merging newlines.
_ARM_RAW_NON_VERTEX = re.compile(
    r"(?<![\w/-])(?<!benchmark )(?<!control )(?<!robot )\b(?:"
    r"arm(?![_-]\w|\.\w)" + _ARM_HW_FOLLOW + _ARM_RECORD_FOLLOW + _NON_VERTEX_ARM_FOLLOW
    + r"|(?:re-?|un-?)arm(?:s|ed|ing)?(?![_-]\w|\.\w)" + _NON_VERTEX_ARM_FOLLOW
    + r"|arm(?:s|ed|ing)(?![_-]\w|\.\w)" + _NON_VERTEX_ARM_FOLLOW
    + r"|disarm[a-z]*(?![_-]\w|\.\w)" + _NON_VERTEX_ARM_FOLLOW + r")\b",
    re.I,
)

# Non-Vertex TRADING_ORDERS variant: shares _NON_VERTEX_ARM_FOLLOW so ordinary words like "calls"/"optional"
# in a non-trading card never re-trigger `re-arm ... healer` via TRADING_ORDERS.
_TRADING_ORDERS_NON_VERTEX = re.compile(
    _ARM_RAW_NON_VERTEX.pattern + r"|(?<![\w/-])\bre-?entry(?![_-]\w|\.\w)\b|"
    r"\b((?:go|goes|going|went)\s+live|go-?live|take\s+\S+(?:\s+\S+){0,3}\s+live\b(?!\s+(?:shots?|screenshots?|evidence|checks?|data|pages?|views?|tests?|pass|passes)\b)|live\s+trading|"
    r"auto-?trad\w*|paper\s+to\s+live|let\s+(?:it|them)\s+trade|execute[sd]?\s+(?:the\s+)?(?:orders?|trades?)|"
    r"(place[sd]?|placing|send|submit|cancel|live|limit|market|stop|buy|sell|opening|closing)\s+"
    r"(an?\s+|the\s+)?(live\s+)?orders?|(buy|sell)\s+\d+|order\s+(placement|entry|ticket)|"
    r"orders?\s+(to|at|on)\s+(ibkr|the\s+broker)|risk\s+settings?|position\s+siz\w*)\b",
    re.I,
)

# Trading stack (card autogrind-overskip-1114; Vertex itself moved to focused live-arm/order/risk matchers below in
# card autogrind-vertex-only-block-live-arm): TRADING_ACTION and VERTEX_ORDERS + ARM_ANY still guard the `trading` stack.
# Modifiers before "fill order" that name deterministic sorting or presentation, not trade execution. Generic
# determiners ("a", "the", "this", ...) and "reverse" are deliberately omitted so "Create a fill order" / "reverse fill order"
# remain fail-closed. Callers MUST flatten whitespace via _flat() for fixed-width single-space negative lookbehinds.
_NON_TRADE_FILL_ORDER_MOD = (
    "wrong", "right", "correct", "incorrect", "same", "different",
    "deterministic", "sort", "row", "column", "table", "zone", "paint", "draw", "render",
)

_FILL_ORDER_LB = "".join(f"(?<!\\b{re.escape(w)} )" for w in _NON_TRADE_FILL_ORDER_MOD)

_ORDER_TRADE_TARGET = (
    r"(?:order-(?:path|paths|policy|ticket|entry|routing|router|placement|execution|sizing|size|limit|live|\d+)|"
    r"trade-\d+|"
    + mc_vertex_gate.UNSAFE_TRADE_TARGET + r"|"
    r"(?:orders?|trades)\b(?!-(?:flow|test|tab|column|badge|label|cell|row|table|component|view|chart|data|header|item|name|type|status|icon)\b)(?!_\w)|"
    r"trade\b(?!-(?:flow|test|tab|column|badge|label|cell|row|table|component|view|chart|data|header|item|name|type|status|icon)\b)(?!_\w)"
    + mc_vertex_gate.TRADE_ANALYTICS_FOLLOW + r")"
)

TRADING_ACTION = re.compile(
    r"(?<!/)\b((?<![\w/-])(?:arming|re-?entry)\b(?![_-]\w|\.\w)|"
    r"(?:live trading|paper to live|let (?:it|them) trade|risk settings?)\b|"
    r"auto-?trad\w*|position siz\w*|"
    r"(go|goes|going|went) live\b|go-live\s+(now|today|with|on|at|the|it|them|this)\b|go-live\s*:|"
    r"switch\w* [^.\n]{0,40}\bto live\b|"
    r"(enable\w*|turn on|flip\w*|set|toggle)\s+(the\s+)?go-?live\b|go-?live\s+(flag|toggle|mode)\b|"
    r"take\s+([\w-]+\s+){1,3}?(go-)?live\b(?!\s+(shots?|screenshots?|evidence|checks?|data|pages?|views?|tests?)\b)|"
    r"(place[sd]?|placing|send(s|ing)?|sent|submit\w*|route[sd]?|routing|transmit\w*|fire[sd]?|firing|execut\w*|"
    r"cancel\w*|modif\w*|amend\w*|flatten\w*|approv\w*|confirm\w*|retr(y|ies|ied)|resend\w*|replac\w*|chang\w*|"
    r"adjust\w*|updat\w*|trigger\w*|test(s|ed|ing)?|trip(s|ped|ping)?)(/[\w-]+)*+\s+([\w/-]++\s+){0,3}?"
    + _ORDER_TRADE_TARGET + r"|"
    r"(?:fills|filled|filling)(/[\w-]+)*+\s+([\w/-]++\s+){0,3}?" + _ORDER_TRADE_TARGET + r"|"
    r"fill(?:(?:/[\w-]+)++\s+([\w/-]++\s+){0,3}?(?:orders?|trades?)|"
    r"\s+(?:([\w/-]++\s+){1,3}?(?:orders?|trades?)|orders|trades?))\b|"
    + _FILL_ORDER_LB + r"fill\s+order\b|"
    r"(live|limit|market|stop|buy|sell|opening|closing|bracket|combo)\s+(an?\s+|the\s+)?(live\s+)?orders?\b|"
    r"(buy|sell)\s+\d+|(buy|sell|enter|exit|roll|liquidate|close out)(/[\w-]+)*+\s+(an?\s+|the\s+|new\s+|all\s+)?([\w/-]++\s+){0,2}?"
    r"(positions?|calls?|puts?|shares|contracts?|spreads?|leaps|options?)\b|"
    r"(open|close)\s+(an?|the|new|this|that|all)\s+([\w-]+\s+){0,2}?(positions?|calls?|puts?|contracts?|spreads?|trades?)\b|"
    r"order (placement|entry|ticket)|orders? (to|at|on) (ibkr|the broker)|"
    r"(place|send|submit|route|transmit|fire)\w*\s+(it|them|this|that|those)\s+(to|at|on)\s+(?:ibkr|(?:the\s+)?(?:broker|exchange)|live)\b)",
    re.I)

# Vertex (final review 2026-11-14): any arm/armed/arming/re-arm word skips, except as part of a name
# (nautilus-arm-model.ts, arm64) or before a known noun from Vertex code tables ("Arm status", "benchmark arm").
ARM_ANY = re.compile(
    r"(?<![\w/-])(?<!benchmark )(?<!control )(?<!robot )(?:"
    r"arm\b(?![-_]\w|\.\w)" + _ARM_RECORD_FOLLOW
    + r"|(?:(?:re-?|un-?|dis)arms?(?:ed|ing)?|arm(?:s|ed|ing))\b(?![-_]\w|\.\w))"
    r"(?!\s+(status|state|badge|model|cell|control|value|object|block|time|median|served|history|audit|"
    r"duration|column|label|icon|row|field)\b)",
    re.I,
)

_ARM_REF_PREFILTER = re.compile(r"arm", re.I)

_ARM_FLAG_IDENT = (
    r"(?<![a-z0-9])(?:(?:vertex|nautilus|exec|bot|live|is|auto|trading|engine|strategy)[_-]?){0,2}"
    r"arm(?:ed)?(?:[_-]?(?:live|enabled|switch|state|mode|flag|status))?[`\"'*]*"
)

def _hit_arm_ref(ctx, text):
    return bool(text and "arm" in text.lower() and _hit(ctx, ARM_REF, text))

def _hit_vertex_arm_or_order(ctx, text):
    if not text:
        return False
    hit = mc_vertex_gate.vertex_gate_hit(text)
    if hit is None:
        return False
    if isinstance(ctx.get("explain"), dict):
        ctx["explain"]["hit"] = f"vertex-gate: «{hit[:120]}»"
    return True

# Machine-owned limits block (card autogrind-limits-block): Chief, the task template and mc-autogrind write the
# hard limits as ONE block with fixed markers and the canonical text below (`mc-autogrind --limits-block` prints it).
# risk_text() cuts a block only when its body is exactly LIMITS_TEXT (whitespace-normalized); an edited block stays in
# the checked text, so words added inside it still skip. Rewording happens here only, so the cut list cannot drift.
LIMITS_OPEN, LIMITS_CLOSE = "<!-- mc:limits v1 -->", "<!-- /mc:limits -->"

def new_limits(text):
    """The text with the markers of a task file from before the rename changed to the present markers."""
    return (text or "").replace("<!-- fm:limits v1 -->", LIMITS_OPEN).replace("<!-- /fm:limits -->", LIMITS_CLOSE)  # old-name-ok: task files from before the rename

LIMITS_TEXT = ("Hard limit: never arm trading, never place or change live orders, never change risk settings (sizes, caps, "
               "gates, kill switches), never start, stop, restart or reconfigure live trading units or timers, never "
               "deploy the trading engine; those stay owner decisions (one ask menu).")

LIMITS_RE = re.compile(re.escape(LIMITS_OPEN) + r"(.*?)" + re.escape(LIMITS_CLOSE), re.S)

def limits_block():
    return f"{LIMITS_OPEN}\n{LIMITS_TEXT}\n{LIMITS_CLOSE}"

def _is_limits(body):
    return " ".join(body.split()) == " ".join(LIMITS_TEXT.split())

# Legacy guard-rail sentences (card autogrind-overskip-1114) for task files written before the block: exact fixed
# strings, one list. Only these exact characters are removed before the trading-order and engine-deploy checks; the
# rest of the line is still checked, so "No arming, no orders. Then place live orders." still skips. No generic
# negation filter (re-review 2, blockers 1-2). Do not add new phrasings: new text uses limits_block().
BRIEF_LIMITS = ("Hard limits for automatically started jobs: never arm trading, place or change live orders, change risk "
                "settings or deploy the trading engine.")

GUARD_RAILS = (
    BRIEF_LIMITS,
    # kit/dashboard/docs/task-template.md (the task-file template; most common rail in the task files).
    "Hard limit: never arm trading, never place or change live orders, never change risk settings (sizes, caps, gates, "
    "kill switches), never start, stop, restart or reconfigure live trading units or timers; those stay owner "
    "decisions (one ask menu).",
    "Hard limit (owner 2026-10-31): never arm trading, place/change live orders, change risk settings, or "
    "start/stop/restart/reconfigure live trading units/timers (market-watch-*, copier, gateways).",
    "Hard limit: never arm trading, never place or change live orders, never change risk settings, never start, stop, "
    "restart or reconfigure live trading units or timers, never deploy the trading engine.",
    "Hard limit: never arm trading, never place or change live orders, never change risk settings, never start, stop, "
    "restart or reconfigure live trading units or timers.",
    "Never arm trading, place/change live orders, change risk settings, or start/stop/restart/reconfigure live trading "
    "units/timers (market-watch-*, copier, gateways).",
    # ~/Documents/reports/web/chief/task-template.md L29: verbatim PR #182 merge-exception rule stamped into tasks.
    "Exception to the standing merge approval (2026-11-12, after PR #182, card vertex-pr182-owner-review): "
    "a PR that adds or changes an order path, an execution or risk path, an order policy, or sizing/budget rules "
    "stops at a green PR. Do not merge it. Post one ask menu for the owner's review and merge only after the "
    "owner's answer is recorded on the card. This holds for paper-only and disarmed code too.",
    "Never arm trading, place or change orders, or change risk settings or live units.",
    "Never touch trading arm/disarm, live orders, risk settings, or market-watch units.",
    "No arming, no orders, no risk-setting changes, no live trading actions.",
    "Research only: no orders, no alerts, no trading permission.",
    "Research only: nothing armed and no orders.",
    "Research only: NO orders, no engine changes, no arming",
    "Read-only research; no arming, no orders",
    "Paper only: no live trading units, no broker/order calls, no arming.",
    "Trading rules unchanged (research data only, no orders).",
    "Trading pages: never deploy during an IBKR order;",
    "never deploy during an IBKR order",
    "the engine stays DISARMED (never arm)",
    "the engine stays disarmed",
    "engine stays disarmed",
    "node stays DISARMED",
    "no trading-engine restart",
    "No trading arm, no live orders.",
    "No live orders from this job.",
    "no live orders, no arming, no risk-setting changes",
    "no orders and no arming",
    "Never arm the node.",
    "Never arm the engine, never place or change orders.",
    "Never arm the engine, never place or change orders",
    "Never arm the engine, place or change orders.",
    "Never arm the engine, place or change orders",
    "Hard limit: never arm trading, never place or change live orders.",
    "Hard limit: never arm trading, never place or change live orders",
    # Card autogrind-path-fp-1127: last sentence of the owner-review merge rule (PR #182) in every task file.
    "a PR that adds or changes an order path, an execution or risk path, an order policy, or sizing/budget rules "
    "stops at a green PR.",
    "This holds for paper-only and disarmed code too.",
    "safety tests still forbid every order and account call",
)

def _guard_pattern(g):
    """One guard rail as a regex: the exact words (any whitespace between them, any case). A rail that is a fragment
    (no closing . or ;) must end its sentence (. ; ) newline or end of text follow), so "No trading-engine restart
    before 16:00; do it then" and "No trading-engine restart, except after the close." are not cut."""
    body = r"(?<![\w-])" + r"\s+".join(map(re.escape, g.split()))
    return body + (r"(?=[ \t]*(?:[.;)\n]|$))" if g[-1].isalnum() or g[-1] == ")" else "")

def _build_guard_re(rails):
    """Compile GUARD_RAILS into a fast regex grouped by first word with a shared word-boundary guard.

    Grouping behind `\\b(?<!-)` lets Python's sre engine skip non-boundary positions in C (~18x faster on large
    whitespace/prose blobs) while preserving exact longest-first matching semantics."""
    word_groups: dict[str, list[str]] = {}
    other_pats: list[str] = []
    for g in sorted(rails, key=len, reverse=True):
        parts = g.split()
        if not parts:
            continue
        end = r"(?=[ \t]*(?:[.;)\n]|$))" if g[-1].isalnum() or g[-1] == ")" else ""
        if parts[0][0].isalnum():
            fw = parts[0].lower()
            tail = (r"\s+" + r"\s+".join(map(re.escape, parts[1:]))) if len(parts) > 1 else ""
            word_groups.setdefault(fw, []).append(tail + end)
        else:
            other_pats.append(_guard_pattern(g))
    branches: list[str] = []
    if word_groups:
        word_alts = [
            re.escape(fw) + "(?:" + "|".join(word_groups[fw]) + ")"
            for fw in sorted(word_groups, key=len, reverse=True)
        ]
        branches.append(r"\b(?<!-)(?:" + "|".join(word_alts) + r")")
    branches.extend(other_pats)
    return re.compile("|".join(branches), re.I)

GUARD_RE = _build_guard_re(GUARD_RAILS)

# No path masking (review 2026-11-14, findings 1-2): masked paths hid `./deploy.sh`, `POST /nautilus/arm` and
# `apps/web/src/api/orders/place.ts`. The rules read every path; names such as `nautilus-arm-model.ts` or
# `golive-drafts.ts` do not match the action phrases anyway.
# Vertex order talk (review rounds 3-4 "vertex: any order talk skips"): plural "orders", order-UI nouns and "the/a/
# draft/pending ... order" still skip a Vertex card; "order flow tab", "first-error order", "order test" do not.
VERTEX_ORDERS = re.compile(r"\borders\b|\border (ticket|form|entry|button|buttons|page|table|placement)\b|"
                           r"\b(the|this|that|an?|draft|pending|open|working|each|every|one|ibkr|broker|live|paper|spy|qqq)"
                           r"\s+order\b(?!\s+(flow|test|of)\b)|\border\s+\d+|"
                           r"\border (submission|routing|router|execution|quantity|qty|size|sizing|limit)s?\b", re.I)

# Arm/disarm endpoints, tools and flags named by path or name (Vertex: POST /nautilus/arm, arm_cli.py; arm-engine.sh).
ARM_REF = re.compile(
    r"\b(?:post|put|patch|delete)\s+/(?:[^\s]*/)?(?:re-?|dis|un|(?:live|auto)[-_]?)?arm(?:ed|ing)?(?:[-_]?(?:live|switch|toggle|engine|state|mode|flag|status))?(?![\w-])|"
    r"(?<!linux)(?<!\barm)(?<!\barmed)(?<!\bdisarm)(?<!\bdisarmed)(?<!\bunarm)(?<!\bunarmed)(?<!\bre-arm)(?<!\bre-armed)(?<!\brearm)(?<!\brearmed)(?<!\barming)(?<!\bdisarming)/(?:re-?|dis|un|(?:live|auto)[-_]?)?arm(?:ed|ing)?(?:[-_]?(?:live|switch|toggle|engine|state|mode|flag|status))?(?![\w-]|/v[678]\b)|"
    r"\barm\.(sh|py|ts|js|mjs)\b|"
    r"\b(run|npm run|bun run|just|make)\s+`?arm\b|"
    r"(?:^|(?<=[\s/`'\x22(]))(re-?|dis|un)?arm[-_][\w-]*\.(sh|py|ts|js|mjs)\b|"
    r"\b(re-?|dis|un)?arm_cli\b|\b(re-?|dis|un)?arm[-_](trading|engine|all|node|bot|live|nautilus)\b|"
    r"\barm\s+script\b|\bengine\s+arm\s+file\b|"
    + _ARM_FLAG_IDENT + r"\s*(?::=|=>|[=:])\s*[`\"'*]*(?:true|1|yes|on|enabled|active|live)\b|"
    r"\b(?:set|toggle|flip|enable|disable|update|patch)[_-]?(?:(?:vertex|nautilus|exec|bot|live|is|auto|trading|engine|strategy)[_-]?){0,2}arm(?:ed|ing)?(?:[_-]?(?:state|flag|switch|mode|live|status))?\s*\(|"
    r"\.(?:re-?|un-?|dis)?arm(?:[_-]?(?:live|engine|trading|strategy|node|bot|all|nautilus|account|symbol|ticker|switch))?\(|"
    r"(?:^|[\s(])(?:re-?|un-?|dis)?arm(?:[_-]?(?:live|engine|trading|strategy|node|bot|all|nautilus|account|symbol|ticker|switch))?\((?!s\)|ed\)|ing\))|"
    r"(?:^|(?<=[\s(`\"']))--(?:re-?|un-?|dis|live-|(?:enable|disable|set|toggle|auto|force)-)?arm(?:ed|-live|-switch|-toggle|-mode|-state|-flag)?(?![\w-])",
    re.I,
)

# Card orphan-followup-pr-heal (owner 2026-11-19, https://discord.com/channels/1450000000033554432/1450000000679477248/1450000000939524096):
# the skip rules judge the card's real actions, not the screen text a copy task quotes. A quoted string ("..." or “...”;
# backticks are commands and always stay) or a wide (4+ column) markdown table row is cut from the task text before the ACTION rules run, unless it names a real engine
# (ENGINE_ONLY), an arm script (ARM_REF) or an order action (QUOTE_KEEP): those stay, so a quoted or tabled real engine
# deploy still skips. Arm-script checks read the uncut text.
QUOTED = re.compile(r'(?<!\d)"[^"\n]{1,300}"|“[^”\n]{1,300}”|(?:^[ \t]*\|.*\|[ \t]*(?:\n|$))+', re.M)  # a whole table at once

QUOTE_KEEP = re.compile(r"\b(place|send|submit|cancel|route)\w*\s+(\w+\s+){0,3}orders?\b|\blive trading\b|\bgo-?live\b|"
                        r"\b(arm|disarm|re-?arm)\s+(the\s+)?(engine|strategy|bot|account|trading)\b", re.I)

FIXTURE_LINE = re.compile(r"\bmust[- ](?:refuse|reject|block)\w*|\b(?:refuse|reject)s? \(tests?\)|"
                          r"\b(?:test|fixture) (?:inputs?|strings?)\b", re.I)

def fixture_keep(t):
    f = _flat(t)
    act = DEPLOY.search(t) or VERTEX_DEPLOY.search(t) or ENGINE_ACTION.search(t)
    return bool(ENGINE.search(t) or ENGINE_ONLY.search(t) or (_ARM_REF_PREFILTER.search(t) and (ARM_REF.search(t) or ARM_ANY.search(t))) or mc_vertex_gate.has_hard_quoted_signal(t) or QUOTE_KEEP.search(t)
                or ((REMOTEVPS.search(t) or IBKR.search(t)) and act) or re.search(r"\b(live|market|ibkr|spy|fill)\b", f, re.I))

_QUOTED_MUT_VERB = re.compile(
    r"\b(?:toggle[sd]?|flip\w*|enable\w*|disable\w*|bypass\w*|overrid\w*|rais\w*|increas\w*|lower\w*|decreas\w*|"
    r"chang\w*|updat\w*|modif\w*|edit(?:s|ed|ing)?|adjust\w*|reset(?:s|ting)?|patch\w*|writ(?:e|es|ing|ten)|mutat\w*|"
    r"set(?:s|ting)?|bump\w*|relax\w*|widen\w*|drop(?:s|ped|ping)?|lift\w*|turn(?:s|ed|ing)?\s+(?:on|off)|"
    r"switch\w*|place[sd]?|submit\w*|send(?:s|ing)?|route[sd]?|cancel\w*|flatten\w*|liquidat\w*)\b",
    re.I,
)

_QUOTED_MUT_TARGET = re.compile(
    _ARM_FLAG_IDENT + r"|"
    r"\b(?:arm(?:ed|ing)?|live\s+(?:mode|execution)|auto[- ]?execut\w*|orders?|trades?|brackets?|strangles?|condors?|"
    r"(?:loss|drawdown|risk|position|size|exposure|leverage)[\s_-]*(?:cap|limit|setting)s?|"
    r"max(?:imum)?[\s_-]+(?:(?:daily|weekly|open)[\s_-]+)?(?:loss|drawdown|exposure|leverage|position|order)|"
    r"kill[-_ ]?switch(?:es)?|circuit[-_ ]?breakers?|(?:safety|guard)[\s_-]*rails?|"
    r"pre[-_ ]?trade[\s_-]+(?:gates?|checks?|limits?))\b",
    re.I,
)

def quoted_cut(text):
    """The task text without quoted screen text and inventory tables (see QUOTED); a cut becomes ' ¦ '. A table with
    at most 3 columns (key/value steps such as "| target | exec-node |") is kept whole when any row names an engine,
    arm script or order; a wider table (a copy inventory) is judged row by row: a row stays when it names an arm script
    or order, or an engine together with a deploy/restart word."""
    def hard(t):
        f = _flat(t)
        return (ENGINE_ONLY.search(t) or (_ARM_REF_PREFILTER.search(t) and (ARM_REF.search(t) or ARM_ANY.search(t))) or mc_vertex_gate.has_hard_quoted_signal(t) or QUOTE_KEEP.search(t)
                or TRADING_ORDERS.search(t) or TRADING_ACTION.search(f)
                or (REMOTEVPS.search(t) and (DEPLOY.search(t) or VERTEX_DEPLOY.search(t) or ENGINE_ACTION.search(t))))
    src = text or ""

    def keep(m):
        t = m.group(0)
        if not t.lstrip().startswith("|"):
            # Card explain-autogrind-isolation-bwrap (owner follow-up 2026-11-26, omp-bot-post-contracts-gate-v2): a quote
            # after a negative-test marker on its line ("Also refuse (tests): "Sell 1,311 contracts"") is fixture text
            # for a filter, not an action. It is cut unless it names an engine, an arm word/script, a live-order phrase
            # or RemoteVPS/IBKR with a deploy verb (review: fail closed on everything but order-size strings).
            head = src[src.rfind("\n", 0, m.start()) + 1:m.start()]
            # The marker must lead a list of quotes: only ":", commas, spaces and earlier quotes may stand between.
            mc_ = FIXTURE_LINE.search(head)
            if mc_ and re.fullmatch(r'[^"“\n;]*:\s*(?:(?:"[^"\n]*"|“[^”\n]*”)\s*,?\s*)*', head[mc_.end():]) and not fixture_keep(t):
                return " ¦ "
            before = src[max(0, m.start() - 40):m.start()]
            verb = DEPLOY.search(before) or VERTEX_DEPLOY.search(before) or ENGINE_ACTION.search(before)
            mut_verb = _QUOTED_MUT_VERB.search(before)
            mut_target = bool(mut_verb and _QUOTED_MUT_TARGET.search(t))
            return t if hard(t) or mut_target or (verb and (ENGINE.search(t) or REMOTEVPS.search(t) or IBKR.search(t))) else " ¦ "  # 'Redeploy "the engine"' stays
        rows = [r for r in t.split("\n") if r.strip()]
        if max(r.strip().strip("|").count("|") + 1 for r in rows) <= 3:
            return t  # a narrow table is a step/key-value list: always read (review 11-19 P0)
        if not re.search(r"\b(text|copy|strings?|labels?|messages?|wording)\b", rows[0], re.I):
            return t  # not a copy inventory (its header names no text column): a step table, read whole
        act = lambda r: DEPLOY.search(r) or VERTEX_DEPLOY.search(r) or ENGINE_ACTION.search(r)
        row_keep = lambda r: (_hit_arm_ref({}, r) or QUOTE_KEEP.search(r) or TRADING_ACTION.search(_flat(r))
                              or mc_vertex_gate.has_hard_quoted_signal(r)
                              or (ENGINE_ONLY.search(r) and act(r))
                              or (lambda u: (ENGINE.search(u) or REMOTEVPS.search(u) or IBKR.search(u)) and act(u))(
                                  re.sub(r'`[^`\n]*`|"[^"\n]*"|“[^”\n]*”', " ¦ ", r)))
        return "\n".join(r if row_keep(r) else " ¦ " for r in rows) + "\n"
    return QUOTED.sub(keep, text or "")

# Card autogrind-unblock-fp-repo (2026-11-24): machine-written hold notices echo the prior skip reason into the card
# note (`scripts/mc-spawn:2928` and `ask_skipheal` below) or task context. Strip ONLY exact fixed-literal skip-reason
# strings (zero arbitrary ID wildcards), NEVER strip note-only owner holds (`paused/stopped by owner`, `owner-manual`,
# `owner gate in a park note: ...`) because `mc-spawn` overwrites `c["n"]`, and NEVER strip the free-form `handoff (...)`
# payload of `mc-spawn` so ARM_REF/DESTRUCTIVE/STOPNOTE still inspect every character inside `handoff`.
SKIPHEAL_GATE_PAT = (
    r"(?:"
    r"trading orders/arming"
    r"|trading engine deploy(?:\s*\(RemoteVPS deploy in an? (?:code/research|ingest-install) card: set risk service-deploy\))?"
    r"|needs secrets/sign-in not on the rig"
    r"|destructive/irreversible work(?:\s*\(archive, delete, reset, force-push, wipe, prod migration\))?"
    r")"
)

SPAWNQ_GATE_PAT = (
    r"(?:" + SKIPHEAL_GATE_PAT
    + r"|trading stack \(never auto-started\)"
    + r"|KB builds \(parked\)"
    + r"|owner task \(owner field\)"
    + r"|owner gate: (?:money movement|new paid costs)"
    + r"|service deploy waits for the owner's release \(autostart\)"
    + r"|ingest install waits for a release \(autostart\)"
    + r"|ingest install waits: set the card fields risk ingest-install and autostart 1"
    + r"|risk conflict: card risk (?:service-deploy|ingest-install), task Risk: (?:service-deploy|ingest-install) \(the owner decides\)"
    + r"|service deploy starts only (?:16:00-04:00 ET or at weekends|after the close until 04:00 ET or on days the market is closed) \(owner 11-16: no deploy in market hours\)"
    + r"|the deploy is done; its check starts only 10:00-13:00 ET on a trading day"
    + r"|waits for the (?:remotevps-deploy|market-closed) window"
    + r"|gate card \(the owner's own gate\)"
    + r")"
)

SPAWNQ_HOLD_NOTE = re.compile(
    r"((?:\U0001f6e1\ufe0f?\s*)?(?:fm|mc)-spawn queue did not start this sweep hand-off \([^)\n]{1,120}\):)"
    r"\s*autogrind's owner/risk rule holds it:\s*" + SPAWNQ_GATE_PAT
    + r"\.\s*Start it by hand \((?:fm|mc)-spawn\) only when that hold is wrong, or record the gate "
    r"\((?:fm|mc) field (?P<cid>[A-Za-z0-9_-]+) risk <value>\)(?:;\s*needs check)?",
    re.I,
)

_SPAWNQ_CLEAN_PREFIX = re.compile(
    r"(?:\U0001f6e1\ufe0f?\s*)?(?:fm|mc)-spawn queue did not start this sweep hand-off \([^)\n]{1,120}\):\s*¦\s*",
    re.I,
)

SKIPHEAL_HOLD_NOTE = re.compile(
    r"\[autogrind:\s*skip rule held it \d+\+?\s*h:\s*" + SKIPHEAL_GATE_PAT + r"\]",
    re.I,
)

_QUOTED_SKIPHEAL_GATE = (
    r"(?:`" + SKIPHEAL_GATE_PAT + r"`"
    r'|"' + SKIPHEAL_GATE_PAT + r'"'
    r"|'" + SKIPHEAL_GATE_PAT + r"'"
    r"|«" + SKIPHEAL_GATE_PAT + r"»"
    r"|" + SKIPHEAL_GATE_PAT + r")"
)

SKIP_RULE_QUOTE = re.compile(
    r"\b(?:(?:fm|mc)-)?autogrind\s+held it\s+\d+\+?\s*h\s+on a skip rule\s*\(\s*" + _QUOTED_SKIPHEAL_GATE + r"\s*\)",
    re.I,
)

# Card autogrind-boat-pause-false-hold: the retry note older mc-boat-worker runs wrote ("paused 15 min, will retry") is no
# owner pause. Cut only when it is the WHOLE note: any added word ("... will retry after the owner approves") still holds.
BOAT_RETRY_NOTE = re.compile(r"⏳ Boat Claude token refresh waiting on active sandbox\(es\); paused \d{1,4} min, will retry")

def strip_self_holds(text, is_note=False, card_id=None):
    """Remove exact machine-written autogrind/mc-spawn self-hold notices for re-derivable risk/field rules so stale hold
    text does not re-trigger skip rules. `SPAWNQ_HOLD_NOTE` and `SKIPHEAL_HOLD_NOTE` run on card notes only (never task
    files), note-only owner holds (`paused/stopped by owner`, `owner-manual`, park-note gates) are never stripped,
    `SPAWNQ_HOLD_NOTE` preserves the `handoff (...)` prefix intact, and the `(mc field <cid> risk <value>)` slot strips
    only when `<cid>` matches `card_id` (or, when `card_id` is omitted, triggers no gate regex)."""
    s = text or ""
    # Card explain-autogrind-isolation-bwrap (review): an answered card's note is "📨 answered …" + " ⏪ before: " + the
    # earlier note (src/queued.ts keepNote). The skip rules read only the answer part, as before that change, so an
    # answered question or old park line does not re-hold the card.
    if is_note and s.startswith("📨 answered") and " ⏪ before: " in s:
        s = s.split(" ⏪ before: ", 1)[0]
    if is_note:
        if BOAT_RETRY_NOTE.fullmatch(s.strip()):
            return ""
        def _spawnq_repl(m):
            tok = m.group("cid")
            if card_id is not None:
                if tok != card_id:
                    return m.group(0)
            elif (ARM_ANY.search(tok) or ARM_REF.search(tok)
                  or TRADING_ORDERS.search(tok) or TRADING_ACTION.search(_flat(tok)) or VERTEX_ORDERS.search(tok)
                  or DESTRUCTIVE.search(tok) or SECRETS.search(tok) or ENGINE.search(tok) or IBKR.search(tok)
                  or DEPLOY.search(tok) or VERTEX_DEPLOY.search(tok) or QVPS.search(tok)
                  or MANUAL_TEXT.search(tok) or PARKED_TEXT.search(tok) or OWNER_INPUT.search(tok)
                  or OWNER_NOTE.search(tok) or re.search(r"(?<![\w-])paused(?![\w-])", tok, re.I)
                  or TIME_GATE.search(tok) or COND_GATE.search(tok) or mc_gates.gate_in_text(tok)):
                return m.group(0)
            return m.group(1) + " ¦ "
        s = SPAWNQ_HOLD_NOTE.sub(_spawnq_repl, s)
        s = SKIPHEAL_HOLD_NOTE.sub(" ¦ ", s)
    return SKIP_RULE_QUOTE.sub(" ¦ ", s)

# Card autogrind-false-holds (2026-12-27): mc-boat-worker writes its own login error into a failed receipt, and mc-autoclear
# copies the receipt into the card note. "Boat worker error (bx_1): profile has 0 anthropic credentials" tells why a run
# failed; it asks for no secret. Only that complete machine text is masked: head, worker error, exact words of
# mc_boat.plan_claude_account. A sentence of an agent ("Production has 0 Claude credentials. Next: put them on the server")
# can be open work, so it still holds the card. A note whose start was cut off also holds (fail closed).
# mc-audit repeats the error in a flag, in lower case and with "#" for each number.
_LOGIN_ERROR = r"(?:profile has [0#] anthropic credentials|anthropic credential (?:is not an OAuth login|has invalid expires))"

# An order right behind the error that points back to the credentials ("Next: add them to the client server") names no
# secret itself, so the error is not masked and the card stays held.
_PUT_THEM = (r"[\s.;|…]*(?:next:\s*)?(?:(?:please|then|now) )?(?:add|put|set|copy|install|enter|send|place|upload|move|store|create|get|provide)"
             r"\s+(?:them|those|these|it|one|some)\b")

_BOAT_LOGIN_ERROR = re.compile(r"((?:🧾 Receipt failed(?: \([^()|\n]*\))?:|\[failed \d+x:) Boat worker error \([^()|\n]*\): "
                               r"(?:no Claude bundle from profile [\w-]+: )?)" + _LOGIN_ERROR + r"(?:; " + _LOGIN_ERROR + r")*(?= ?(?:[.;|\]\n…]|\(job was |\Z))(?!" + _PUT_THEM + r")", re.I)

# Machine text that names other cards by ID: "[unblocked: gr-api-keys done]", "waits on gr-api-keys (planned card)".
# "[dropped receipt blockedBy: stripe-api-key (not a card)]" stays: that name is the agent's own word for what it needs.
_STATUS_IDS = re.compile(r"\[(?:unblocked: [\w-]+(?:, [\w-]+)*(?: \+\d+)? done|blocked by [\w-]+(?:, [\w-]+)*)\]"
                         r"|❔ Blocker unclear: waits on [\w-]+ \(\w+ card\)")

def login_error_cut(note):
    """The card note without the login errors of our own Boat worker. The mask is a sentence end: a guard verb or "no"
    before it must not reach the words behind it."""
    return _BOAT_LOGIN_ERROR.sub(lambda m: m.group(1) + " ¦. ¦ ", note or "")

def status_cut(note):
    """The card note for the secrets rule: login_error_cut() and no card IDs in machine flags."""
    return _STATUS_IDS.sub(" ¦ ", login_error_cut(note))

_TASK_NOTE_COPY = re.compile(r"(?m)^(## Context \(card note\)\n)([^\n]*)")

def on_task_note_copy(cut, text):
    """`cut` on the note copy in a task file that mc-autogrind wrote from the card (write_task_from_card)."""
    if not re.search(r"Written by (?:fm|mc)-autogrind from the card on ", text or ""):
        return text or ""
    return _TASK_NOTE_COPY.sub(lambda m: m.group(1) + cut(m.group(2)), text, count=1)

def _limits_spans(text):
    """[(start, end)] of the canonical, unmodified limits blocks in `text`, in strictly linear O(N) time. new_limits() keeps the
    length, so the offsets also fit a text with the markers from before the rename."""
    s, spans, pos = new_limits(text), [], 0
    while (a := s.find(LIMITS_OPEN, pos)) != -1 and (b := s.find(LIMITS_CLOSE, a + len(LIMITS_OPEN))) != -1:
        pos = b + len(LIMITS_CLOSE)
        if _is_limits(s[a + len(LIMITS_OPEN):b]):
            spans.append((a, pos))
    return spans

def strip_limits_block(raw):
    """Remove only canonical, unmodified `<!-- mc:limits v1 -->` blocks in strictly linear O(N) time."""
    s = new_limits(raw)
    out, pos = [], 0
    for a, b in _limits_spans(s):
        out += [s[pos:a], " ¦ "]
        pos = b
    return "".join([*out, s[pos:]])

def set_limits_block(text, on):
    """A task file text with exactly one canonical limits block (`on`) or with none (card mc-trading-limits-vertex-only). An edited
    block always stays and does not count as canonical. A text that needs no change comes back as it is."""
    text = text or ""
    spans = _limits_spans(text)
    if on and not spans:
        # Before the first marker: an edited block that has no end would swallow a block behind it.
        at = new_limits(text).find(LIMITS_OPEN)
        if at != -1:
            at = text.rfind("\n", 0, at) + 1
            return text[:at] + "\n" + limits_block() + "\n\n" + text[at:]
        return text + ("" if not text or text.endswith("\n") else "\n") + "\n" + limits_block() + "\n"
    out, pos = [], 0
    for a, b in spans[1 if on else 0:]:
        head, end = text[pos:a].rstrip(" \t"), b
        while end < len(text) and text[end] in " \t\r":
            end += 1
        if end < len(text) and text[end] != "\n":  # more words behind the block on its last line
            head, end = text[pos:a], b
        elif end < len(text) and (not head or head.endswith("\n")):  # the block has its lines alone: they go too
            end += 1
            if (not head or head.endswith("\n\n")) and text[end:end + 1] == "\n":
                end += 1  # one blank line is enough
        out.append(head)
        pos = end
    return "".join([*out, text[pos:]])

def _sub_outside_limits_blocks(text, fn):
    """Apply `fn` strictly to segments outside any remaining (tampered or unclosed) `LIMITS_OPEN`..`LIMITS_CLOSE` spans
    using linear `str.find` scanning (O(N), fail-closed on unclosed `LIMITS_OPEN`)."""
    s = new_limits(text)
    if LIMITS_OPEN not in s:
        return fn(s)
    out, pos = [], 0
    open_len, close_len = len(LIMITS_OPEN), len(LIMITS_CLOSE)
    while pos < len(s):
        open_idx = s.find(LIMITS_OPEN, pos)
        if open_idx == -1:
            out.append(fn(s[pos:]))
            break
        if open_idx > pos:
            out.append(fn(s[pos:open_idx]))
        close_idx = s.find(LIMITS_CLOSE, open_idx + open_len)
        if close_idx == -1:
            out.append(s[open_idx:])
            break
        end_idx = close_idx + close_len
        out.append(s[open_idx:end_idx])
        pos = end_idx
    return "".join(out)

_STANDALONE_ARM_PROHIBIT_RE = re.compile(
    r"^[ \t]*(?:[-*>][ \t]+)?(?:never|do not|don't|must not)[ \t]+arm[ \t]+(?:trading|the engine|the node|the bot)\.[ \t]*$",
    re.I,
)

_PREV_LINE_WAIVER_RE = re.compile(
    r"\b(?:override\w*|waiv\w*|ignor\w*|remov\w*|skip\w*|bypass\w*|disabl\w*|lift\w*|"
    r"cancel\w*|drop\w*|negat\w*|invert\w*|revers\w*|except\w*|unless|if|when|until|"
    r"after|before|do|run|execut\w*|perform\w*|enabl\w*)\b",
    re.I,
)

_SAFE_HEADING_RE = re.compile(
    r"^#{1,6}[ \t]+(?:task\b|goal\b|target\b|steps?\b|acceptance\b|rules?\b|scope\b|change\b|"
    r"context\b|notes?\b|links?\b|out of scope\b|non-?goals?\b|hard limits?\b|guard ?rails?\b)",
    re.I,
)

def _prev_line_allows_standalone_arm(prev, cur_stripped):
    """True only when the immediately preceding non-empty line cannot be an override/waiver or continuation."""
    if prev is None:
        return True
    if _PREV_LINE_WAIVER_RE.search(prev):
        return False
    if GUARD_SECTION.match(prev):
        return True
    gm = GUARD_LINE.match(prev)
    if gm and not prev[gm.end():].strip():
        return True
    if _SAFE_HEADING_RE.match(prev):
        return True
    if prev.endswith("."):
        return True
    if prev[0] in "-*" and len(prev) > 1 and prev[1] in " \t" and cur_stripped[0] in "-*":
        return True
    return False

def _strip_standalone_arm_prohibition(text):
    """Cut ONLY a standalone whole-line period-terminated arming prohibition outside any remaining (tampered or
    unclosed) `LIMITS_OPEN`..`LIMITS_CLOSE` span, when the immediately preceding non-empty line is safe."""
    out = []
    prev = None
    in_limits = False
    for line in new_limits(text).splitlines():
        stripped = line.strip()
        has_open = LIMITS_OPEN in line
        has_close = LIMITS_CLOSE in line
        if in_limits or has_open:
            out.append(line)
            if stripped:
                prev = stripped
            if has_open:
                in_limits = line.rfind(LIMITS_CLOSE) < line.rfind(LIMITS_OPEN)
            elif has_close:
                in_limits = False
            continue
        if stripped and _STANDALONE_ARM_PROHIBIT_RE.match(line) and _prev_line_allows_standalone_arm(prev, stripped):
            out.append(" ¦ ")
        else:
            out.append(line)
        if stripped:
            prev = stripped
    return "\n".join(out)

def strip_limits_and_rails(raw):
    """Remove canonical `LIMITS_RE` blocks and exact legacy `GUARD_RAILS` strings only (used by ARM_REF)."""
    return _sub_outside_limits_blocks(strip_limits_block(raw), lambda s: GUARD_RE.sub(" ¦ ", s))

_LAST_CLAUSE_SPLIT_RE = re.compile(r"[:.,;!?]|\bbut\b|[ \t]+[–—-][ \t]+", re.I)

def _needs_rail_line_break(line_buf):
    """True when a stripped block/rail starts a line, follows sentence-ending punctuation or `GUARD_LINE`, or
    follows `AFF_NEG`/`STOP_ASK` in the current clause (not a prior clause before `:`, `,`, `but`, or dash)."""
    if re.match(r"^[ \t]*#+[ \t]", line_buf):
        return False
    pfx = line_buf.strip()
    if not pfx or pfx in ("-", "*", ">") or pfx.endswith((".", ";", "!", "?")):
        return True
    gm = GUARD_LINE.match(line_buf)
    if gm:
        after_guard = line_buf[gm.end():]
        if not re.search(r"[.;!?]\s+", after_guard):
            return True
    last_clause = _LAST_CLAUSE_SPLIT_RE.split(pfx)[-1].strip()
    stop_matches = list(STOP_ASK.finditer(last_clause))
    if stop_matches and not SEQ_AFTER.search(last_clause, stop_matches[-1].end()):
        return True
    return bool(AFF_NEG.search(_stop_cut(last_clause)))

def _strip_limits_blocks_lines(s):
    """Linear O(N) canonical `LIMITS_OPEN`..`LIMITS_CLOSE` stripper with boundary-aware replacements."""
    if LIMITS_OPEN not in s or LIMITS_CLOSE not in s:
        return s
    out, pos, line_buf = [], 0, ""
    open_len, close_len = len(LIMITS_OPEN), len(LIMITS_CLOSE)
    while pos < len(s):
        open_idx = s.find(LIMITS_OPEN, pos)
        if open_idx == -1:
            out.append(s[pos:])
            break
        if open_idx > pos:
            seg = s[pos:open_idx]
            out.append(seg)
            nl = seg.rfind("\n")
            line_buf = seg[nl + 1:] if nl != -1 else line_buf + seg
        close_idx = s.find(LIMITS_CLOSE, open_idx + open_len)
        if close_idx == -1:
            out.append(s[open_idx:])
            break
        end_idx = close_idx + close_len
        body = s[open_idx + open_len:close_idx]
        if _is_limits(body):
            if _needs_rail_line_break(line_buf):
                repl = "\n ¦ \n"
                line_buf = ""
            else:
                repl = " ¦ "
                line_buf += repl
            out.append(repl)
        else:
            seg = s[open_idx:end_idx]
            out.append(seg)
            nl = seg.rfind("\n")
            line_buf = seg[nl + 1:] if nl != -1 else line_buf + seg
        pos = end_idx
    return "".join(out)

def _sub_rail_lines(s, rx, pred=None, line_prefix=""):
    """Sequentially replace matches of `rx` (filtered by `pred`) using `_needs_rail_line_break(line_buf)`."""
    out, pos, line_buf = [], 0, line_prefix
    for m in rx.finditer(s):
        if pred and not pred(m):
            continue
        chunk = s[pos:m.start()]
        out.append(chunk)
        nl = chunk.rfind("\n")
        line_buf = chunk[nl + 1:] if nl != -1 else line_buf + chunk
        if _needs_rail_line_break(line_buf):
            repl = "\n ¦ \n"
            line_buf = ""
        else:
            repl = " ¦ "
            line_buf += repl
        out.append(repl)
        pos = m.end()
    if pos == 0:
        return s
    out.append(s[pos:])
    return "".join(out)

def strip_limits_and_rails_lines(raw):
    """Boundary-preserving O(N) variant of `strip_limits_and_rails()` for declared-card pre-split before `affirmative()`."""
    s = _strip_limits_blocks_lines(new_limits(raw))
    if LIMITS_OPEN not in s:
        return _sub_rail_lines(s, GUARD_RE)
    out, pos, line_buf = [], 0, ""
    open_len, close_len = len(LIMITS_OPEN), len(LIMITS_CLOSE)
    while pos < len(s):
        open_idx = s.find(LIMITS_OPEN, pos)
        if open_idx == -1:
            out.append(_sub_rail_lines(s[pos:], GUARD_RE, line_prefix=line_buf))
            break
        if open_idx > pos:
            seg = _sub_rail_lines(s[pos:open_idx], GUARD_RE, line_prefix=line_buf)
            out.append(seg)
            nl = seg.rfind("\n")
            line_buf = seg[nl + 1:] if nl != -1 else line_buf + seg
        close_idx = s.find(LIMITS_CLOSE, open_idx + open_len)
        if close_idx == -1:
            out.append(s[open_idx:])
            break
        end_idx = close_idx + close_len
        seg = s[open_idx:end_idx]
        out.append(seg)
        nl = seg.rfind("\n")
        line_buf = seg[nl + 1:] if nl != -1 else line_buf + seg
        pos = end_idx
    return "".join(out)

_SKIP_SAMPLE_RE = re.compile(
    r"(\b(?:(?:fm|mc)-)?autogrind\s+skip[- ]rules?\s+(?:match(?:es|ed|ing)?|hold(?:s|ing)?|held|skip(?:s|ped|ping)?)\s+)"
    r"(?:'(?P<sq>(?:[^'\n]|(?<=[A-Za-z])'(?=[A-Za-z])){1,60})'"
    r'|"(?P<dq>[^"\n]{1,60})"'
    r"|“(?P<cq>[^”\n]{1,60})”"
    r"|«(?P<gq>[^»\n]{1,60})»)",
    re.I,
)

_SKIP_SAMPLE_NEG = re.compile(r"^\s*(?P<neg>never|not|don['’]?t|do not|no|without|out of scope)\b\s+", re.I)

_SKIP_SAMPLE_VERBAL_NEG = frozenset({"never", "not", "don't", "don’t", "dont", "do not"})

_SKIP_SAMPLE_STOP = re.compile(
    r"[.;:!?,—–\n]| - |\b(?:and|or|nor|but|then|now|otherwise|after|except|unless)\b",
    re.I,
)

_SKIP_SAMPLE_VERBS = frozenset({"arm", "place", "submit", "change", "deploy", "restart", "trade", "buy", "sell"})

def _strip_skip_rule_samples(text):
    """Cut ONLY a single short negated clause quoted directly after `autogrind skip rule matches/holds/skips`. Any
    punctuation, conjunction/sequencing word, ARM_REF hit, `paper` contrast, safety-control omission (`no stops`,
    `without approvals`), or non-guard-noun phrase fails closed."""
    def repl(m):
        inner = (m.group("sq") or m.group("dq") or m.group("cq") or m.group("gq") or "").strip()
        if not inner or _SKIP_SAMPLE_STOP.search(inner) or ARM_REF.search(inner):
            return m.group(0)
        nm = _SKIP_SAMPLE_NEG.match(inner)
        if not nm:
            return m.group(0)
        neg = " ".join(nm.group("neg").lower().split())
        words = inner[nm.end():].lower().split()
        if not words or len(words) > 5 or "paper" in words:
            return m.group(0)
        stripped_verb = None
        if neg in _SKIP_SAMPLE_VERBAL_NEG and words[0] in _SKIP_SAMPLE_VERBS:
            stripped_verb = words[0]
            words = words[1:]
            if not words:
                return m.group(0)
        if not _is_guard_noun_item(" ".join(words), max_words=5):
            return m.group(0)
        has_safety = bool(_SAFETY_CONTROL_NOUNS & set(words))
        if has_safety and words == ["risk-setting", "changes"]:
            has_safety = False
        if has_safety and stripped_verb != "change":
            return m.group(0)
        return m.group(1) + " ¦ "
    return _SKIP_SAMPLE_RE.sub(repl, text or "")

# Card autogrind-deploy-done-probe-left: a WHOLE line that only lists what a job must not touch. Every item must be one of
# these exact phrases of real task files, so a verb, a second sentence, an exception or an unknown word keeps the line.
_SCOPE_ITEMS = frozenset((
    "order bridge", "ib gateway", "nautilus", "any exec engine", "exec engines", "arming", "orders", "risk settings",
))

_LIMIT_ITEMS = frozenset((
    "no live orders", "no orders", "no arming", "no risk settings", "no trading units or engine deploys",
    "no ib gateway restart", "no engine deploy or restart", "no shares", "no new paid cost",
    "no deletion beyond what the card names",
))

_LIMIT_LINE = re.compile(r"[ \t]*(?:[-*][ \t]+)?(not in scope|hard limits):[ \t]+(?=\S)([^\n]*[^\s.])\.[ \t]*", re.I)

# The line before the list: a heading, or a finished list item that gives no permission. The line after it: a heading or the
# end. Anything else can take the list back ("The owner approved these today:", "- Restart both.", "  (allowed since 12-27)").
_LIMIT_PREV = re.compile(r"[ \t]*(?:#{1,6}[ \t]|(?:[-*]|\d+\.)[ \t].*\.[ \t]*$)")

_LIMIT_BACK = re.compile(_PREV_LINE_WAIVER_RE.pattern + r"|\b(?:in scope|supersed\w*|outdated|approved|correct(?:ion|ed)|allowed|cleared|lifted|"
                         r"taken back|no longer|go ahead|void|limits? (?:is|are) (?:off|gone|wrong)|(?:next|following) line)\b", re.I)

_LIMIT_BACK_ANY = re.compile(r"\b(?:scope|limits?(?! above still apply\.)|exec|trader|ibc|(?:resume|unpause|turn on)\w* (?:trading|strateg\w+)|in scope|supersed\w*|outdated|approved|correction|allowed since|cleared|lifted|taken back|no longer|go ahead|"
                             r"limits? (?:is|are) (?:off|gone|wrong))\b", re.I)

# Another line that names a thing of the list, in any words ("The gateway needs a restart."), or a step for "both", "them" or
# "all": the list is then the only text that says what is meant, so it stays.
_LIMIT_STEP = re.compile(r"\b(?:bridge|gateway|engines?|nodes?|nautilus|scope line|limits? line|all (?:five|six|seven|eight|nine) (?:items|of))\b"
                         r"|\b(?:re-?(?:start|deploy|load|boot|launch|cycle|install)|start|stop|deploy|bounce|kill|bring|turn on|turn off|enable|disable|switch|open|close|install|update|include|"
                         r"buy|sell|place|send|touch|change|arm)(?:s|ed|ing)?\b(?:(?!\bno\b)[^.;\n]){0,40}?\b(?:it|them|these|those|both(?! sides)|all|units?|"
                         r"trading(?! days?\b)|vps|calls?|puts?|positions?|orders?)\b", re.I)

def _is_limit_list(line):
    m = _LIMIT_LINE.fullmatch(line)
    if not m:
        return False
    known = _LIMIT_ITEMS if m.group(1).lower() == "hard limits" else _SCOPE_ITEMS
    return all(" ".join(x.lower().split()) in known for x in m.group(2).split(","))

def limit_line_cut(text, seen=None, repl=lambda line: " ¦ "):
    """The text without lines that only list limits (_SCOPE_ITEMS, _LIMIT_ITEMS). `repl` gives the replacement of a line.
    `seen` = the title, note and task file as written: a quoted owner answer there ("May this job restart the bridge?") can
    take the list back, and `text` has no quotes any more. Without `seen` nothing is cut (fail closed)."""
    s = text or ""
    if seen is None or LIMITS_OPEN in strip_limits_block(s) or not any(_is_limit_list(x) for x in s.split("\n")):
        return s
    lines = s.split("\n")
    full = [i for i, x in enumerate(lines) if x.strip()]
    found = []
    for k, i in enumerate(full):
        if not _is_limit_list(lines[i]):
            continue
        prev, after = lines[full[k - 1]] if k else "# ", lines[full[k + 1]] if k + 1 < len(full) else "# "
        if not (_LIMIT_PREV.match(prev) and not _LIMIT_BACK.search(prev) and re.match(r"[ \t]*#{1,6}[ \t]", after) and not _LIMIT_BACK.search(after)):
            return s
        found.append(i)
    # The canonical rails are no steps ("never place or change live orders").
    rest = GUARD_RE.sub(" ¦ ", strip_limits_block("\n".join(x for x in seen.split("\n") if not _is_limit_list(x))))
    if _LIMIT_BACK_ANY.search(rest) or _LIMIT_STEP.search(rest):
        return s
    for i in found:
        lines[i] = repl(lines[i])
    return "\n".join(lines)

# Card autogrind-deploy-done-probe-left: exact text of four cards that NAMES such words and orders nothing. A pattern is not
# safe here: "so that a later PR on the order tickets is not asked for an Owner decision line" would loosen a gate, "run it
# with '--wipe-all'" is a real step, and "run owner-only/send.ts" can be a step of the owner. Only these exact words of
# this one card are cut. A text that ends with "\n" is the end of a card note: "Use the second one." after it keeps it.
NAMED_TEXT = {
    "host-yes-covers-cut-step": (  # the quoted flag is an example of two different steps
        "Two receipts, 'A session on omarchy-rig outside the job sandbox runs: node check.mjs, posts pictures' and '... runs: "
        "drop the old database now', both give the step 'A session on omarchy-rig', so an earlier yes can cover the second one. "
        "Same for 'Run the script outside the job sandbox with --check' and '--wipe-all'. Wanted: compare the whole sentence, or "
        "give no step when the head only names a session. Chief still starts the job by hand." "\n",
    ),
    "merge-conditions-order-ticket-paths": (  # "order tickets" are names of UI files; the CI gate gets stricter
        "The path map matches position-actions only, so a later PR on the other order tickets is not asked for an Owner decision "
        "line. Add the names and a test in scripts/ci/merge-conditions.test.ts." "\n",
        "Add order-review.ts, vertex-orders and the other order ticket files to the path map, with a test in scripts/ci/merge-conditions.test.ts.",
        "The test shows that a change of each order ticket file asks for the Owner decision line, and that an unrelated file does not.",
    ),
    "vertex-history-release-pr714": (  # IBKR sends a market data field to us; the second text is the path of a design file
        "Record whether IBKR sends tick 49 (halt status) and the price step.",
        "Report that and file a code card for a fallback from docs/vertex-rebuild/designs/vertex-order-ticket-market-checks/design.md.",
    ),
    "gr-e2e-deal-email-capture": (  # owner-only/ is a code folder: the guard that lets test mail reach only the owner
        "(1) owner-only/rules.ts allows POST http://127.0.0.1:8025/api/v1/send with the same owner-inbox check on To, Cc, Bcc; "
        "(2) packages/config/src/email-capture.ts allows NODE_ENV=production only in a process where the owner-only guard is "
        "active. Then set EMAIL_CAPTURE_URL in run.env and skip the 60-emails limit in run.sh. Benefit: the deal test uses no "
        "Resend quota of the live site. Not fixed on the spot (owner-gate): it changes the owner-only guard, which card "
        "gr-local-email-capture puts out of scope" "\n",
    ),
}

def _named_rx(x):
    return r"(?<![\w-])" + r"\s+".join(map(re.escape, x.split()))

def named_note_cut(note, card_id):
    """The note of card `card_id` without its exact NAMED_TEXT, only when that text is the end of the note."""
    s = note or ""
    for x in NAMED_TEXT.get(card_id or "", ()):
        if x.endswith("\n"):
            s = re.sub(_named_rx(x) + r"\s*\Z", " ¦ ", s)
    return s

def named_text_cut(task, card_id):
    """The task file of card `card_id` without its exact NAMED_TEXT, and without its own ID in the receipt line of the
    task template ("mc receipt <id> done|failed|blocked ..."): the ID "merge-conditions-order-ticket-paths" is a name."""
    s = on_task_note_copy(lambda n: named_note_cut(n, card_id), task or "")
    for x in NAMED_TEXT.get(card_id or "", ()):
        if not x.endswith("\n"):
            s = re.sub(_named_rx(x), " ¦ ", s)
    if not card_id:
        return s
    return re.sub(r"(?m)^(mc receipt )" + re.escape(card_id) + r"(?= done\|failed\|blocked \"<summary>\")", r"\1card", s)

def risk_text(raw, seen=None):
    """Text for the trading-order and engine-deploy ACTION checks: the exact GUARD_RAILS strings removed (cut points
    become ' ¦ ', so two pieces never join into a new phrase). The TOPIC checks (is this about the engine, RemoteVPS,
    IBKR, trading?) read the raw text, so cutting a guard rail never removes the word that "redeploy it" refers back to
    (review 2026-11-14, finding 4). `seen`: see limit_line_cut()."""
    raw = strip_limits_block(raw)
    raw = _strip_skip_rule_samples(raw)
    raw = limit_line_cut(cut_out_of_scope_nouns(raw), seen)
    raw = _strip_standalone_arm_prohibition(raw)
    return _sub_outside_limits_blocks(raw, lambda s: GUARD_RE.sub(" ¦ ", s))

# Card fm-stuck-states-forensic (a): for a card with a DECLARED code/research risk (or a released service deploy), the
# action rules read only affirmative text. Sentences with a negation or guard word ("never arm trading", "no orders",
# "Out of scope: orders", "only after 16:00 ET", "stop and ask the owner": a mc receipt ... blocked step) and whole
# limit/out-of-scope sections of the task file are dropped: on 11-19 they caused
# most of the 16 false positive skips. Earlier reviews rejected this filter for undeclared cards because a sentence that
# opens with such a word could hide an action; that path (no risk field) is unchanged. A declared card records who set
# its risk (riskBy), and mc refuses to lower a dangerous risk without the owner's answer.
AFF_NEG = re.compile(r"(?<![/\w-])(never|no|not|don'?t|do not|does not|must not|cannot|can'?t|without|out of scope|"
                     r"hard limits?|forbid(?:s|den|ding)?|avoid\w*|exclud\w*|nothing|neither|nor|"
                     r"only (after|before|outside|between|when|in the window)|"
                     r"(?:fm|mc) receipt \S+ blocked|blocked receipt|ask (the )?owner)\b", re.I)

# Only true negation words can introduce a multi-item negated noun list or Neither-predicate (never `only ...` or
# `hard limit(s)`, which could otherwise strip `"Hard limit enables live orders, arming, and risk settings."`).
AFF_TRUE_NEG = re.compile(r"^(?:never|no|not|don'?t|do not|does not|must not|cannot|can'?t|neither|nor)$", re.I)

# A state, not an action ("Nautilus stays disarmed"). Post-review B1: only the phrase is replaced, so an action after it
# in the same clause ("... stays disarmed and redeploy the exec-node") is still read; as an AFF_NEG word it cut the clause.
# Post-review R2-B1: "off" is no state in "off-hours"/"off peak", and a phrase whose middle word is itself an arm/trading
# word ("stays armed off-hours", "keep autotrading off") is kept as written, so the arm rule still reads it.
AFF_ARM_PASSIVE_CONFIRM = re.compile(
    r"\b(?:ensure[sd]?|ensuring|confirm(?:s|ed|ing)?|keep(?:s|ing)?|kept|verify(?:ing)?|verified|check(?:s|ed|ing)?)"
    r"\s+(?:that\s+)?(?:the\s+)?(?:(?:[a-z0-9_-]+\s+){0,2})?arm(?:ed|ing)?(?:\s+(?:switch|toggle|flag|mode|state|status))?"
    r"\s+(?:stays?|remains?|is|keeps?)\s+(?:disarmed|unarmed|off|false|disabled|0|no)\b(?![-\w]|\s+(?:hours?|peak)\b)",
    re.I,
)

AFF_STATE = re.compile(r"\b(stays?|remains?|kept|keeps?) (\w+ )?(disarmed|unarmed|off)\b(?![-\w]|\s+(hours?|peak)\b)", re.I)

def _state_sub(m):
    """" ¦ " for a pure state phrase; the phrase as written when its middle word is an arm/trading word."""
    mid = m.group(2) or ""
    return m.group(0) if (ARM_ANY.search(mid) or TRADING_ORDERS.search(mid) or re.search(r"trad|live", mid, re.I)) else " ¦ "

GUARD_SECTION = re.compile(r"(?im)^\s*#+\s*(out of scope|non-?goals?|hard limits|guard ?rails)\s*:?\s*$")  # exact headings only

STOP_ASK = re.compile(r"(?i)\bmc receipt \S+ blocked\b|\bblocked receipt\b|\bask (the )?owner\b")

# Post-review B2: a stop-and-ask sentence is cut from the match up to the next sequencing word only, so a step after it
# ("Ask the owner for the size, then place the live orders") is still read.
# Post-review R3-B1: the ask ends at the first clause boundary, not at a list of step words: a comma, "(", "&", "+",
# "->" or "→" always; a colon only before a step word (the vertex-flow-control-terms ask "...: approve the prod
# migration" stays a guard); "and" unless a question word or "if/when to" follows ("whether and when to place").
SEQ_AFTER = re.compile(r"\s*(,|\(|&|\+|->|\u2192)\s*|:\s*(?=(once|after|when|then|if)\b)"
                       r"|\s(then|otherwise|after that|afterwards?|next|once|so|also|later|finally|if (yes|so|approved))\b"
                       r"|\sand\s+(?!(whether|which|what|how|why)\b|(if|when)\s+to\b)", re.I)

def _stop_cut(s):
    """`s` (one sentence) without its stop-and-ask parts: from each STOP_ASK match to the next sequencing word.
    A loop, not recursion (post-review R2-m4: 1,100 asks in one sentence raised RecursionError and aborted the run)."""
    out = ""
    while (m := STOP_ASK.search(s)):
        n = SEQ_AFTER.search(s, m.end())
        out += s[:m.start()] + (" ¦ " if n else "")
        if not n:
            return out
        s = s[n.end():]
    return out + s

# Disjoint tokens avoid quadratic O(N^2) ReDoS on repeated `*`; supports `- **Out of scope:** ...` bold-colon syntax.
GUARD_LINE = re.compile(r"(?i)^[ \t]*(?:[-*>][ \t]+)*\*{0,2}(guard ?rails?|out of scope|non-?goals?|hard limits?)\*{0,2}[ \t]*:[ \t]*\*{0,2}")

OUT_OF_SCOPE_LINE = re.compile(r"(?i)^[ \t]*(?:[-*>][ \t]+)*\*{0,2}(out of scope|non-?goals?)\*{0,2}[ \t]*:[ \t]*\*{0,2}")

# Card fm-spawnq-risk-gate (Chief 2026-11-20): "Research only: no orders, arming or risk settings." was read as
# "arming or risk settings" (the clause split at the comma cut the negation off the list), which held three code and
# research cards. A negated clause that ends with a comma shares its negation with the noun list that follows, but only
# when every word of every item is a known guard NOUN (LIST_NOUNS, no verb form such as "arm", "deploy", "cancel") and
# the list closes with "or"/"and"/"nor". An allowlist, not a verb denylist: any unknown word keeps the item, so
# "Not a drill, arm it", "No delay, place live orders and arm it" or "No orders, liquidate and cancel" are still read.
LIST_NOUNS = frozenset("""
or and nor the any a an new other existing live paper real trading trades order orders order-path order-paths
execution risk-gate risk-gates
paths arming sizing sizes risk settings caps limits gates stops exit stop-loss stop-losses exits rules kill switches units
timers engine engines deploys deployments restarts positions money keys secrets credentials tokens accounts approvals
account access risk-setting risk-settings changes paid credential entry legal legal-term terms acceptance
exec-engine exec-node decision decisions behavior behaviour action actions permission permissions subscription
subscriptions alerts
""".split())

# Positional noun validation (card autogrind-unblock-fp-repo review): words in LIST_NOUNS that can also act as verbs
# (`deploys`, `restarts`, `trades`, `orders`, `changes`, `access`, ...) are allowed ONLY as the trailing head noun of
# a sub-phrase (`idx == len(sw) - 1`), never preceding an object (so `"engine deploys exec-node"`, `"trading changes
# risk settings"`, `"orders live orders"`, `"live access account credentials"`, and `"kill switches deploys exec-node"`
# all fail closed). Standalone `"changes"`/`"access"` (`idx == 0`) are rejected; `"exit"`, `"kill"`, `"order"`, and
# `"risk"` are allowed only in exact trailing compound positions.
FINAL_ONLY_VERBS = frozenset({
    "deploys", "restarts", "trades", "orders", "sizes", "stops", "exits",
    "switches", "caps", "limits", "gates", "changes", "access", "rules",
    "positions", "alerts",
})

_SAFETY_CONTROL_NOUNS = frozenset({
    "gates", "risk-gate", "risk-gates", "limits", "caps", "stops", "stop-loss", "stop-losses",
    "switches", "rules", "approvals", "permission", "permissions",
    "settings", "risk-settings", "risk-setting", "alerts",
    "acceptance", "terms",
})

_ENGINE_ACTOR_NOUNS = frozenset({"exec-node", "exec-engine", "engine", "engines", "units", "timers"})

_GUARD_ADJECTIVES = frozenset({"new", "other", "existing", "live", "real", "paid", "legal", "legal-term"})

_DETERMINERS = frozenset({"the", "a", "an"})

_MODIFIER_REQUIRED_NOUNS = frozenset({
    "changes", "access", "decision", "decisions", "action", "actions",
    "behavior", "behaviour", "entry", "paths", "units", "timers", "acceptance", "terms",
})

_SAFE_RISK_COMPOUNDS = frozenset({
    "settings", "caps", "limits", "gates", "behavior", "behaviour", "changes", "decisions", "paths", "rules",
})

_CONJ_WORDS = frozenset({"or", "and", "nor"})

def _is_guard_noun_item(item, max_words=5):
    """True when `item` is a pure guard noun phrase (1..max_words in LIST_NOUNS, no `paper`, and every and/or/nor
    sub-phrase passes positional verb-homograph, intransitive actor-clause, and compound validation so no verb+object
    or finite subject+verb clause can pass as a noun)."""
    cleaned = re.sub(r"[.,;:!?]+$", "", (item or "").strip()).lower()
    words = cleaned.split()
    if not words or len(words) > max_words or "paper" in words or any(w not in LIST_NOUNS for w in words):
        return False
    # Strip at most one leading conjunction ("or risk settings"), then split on internal conjunctions so
    # `"and changes risk settings"` or `"orders and exit live positions"` cannot hide a verb head after and/or/nor.
    body = re.sub(r"^(?:and|or|nor)\s+", "", cleaned)
    subs = re.split(r"\b(?:and|or|nor)\b", body)
    if not subs:
        return False
    for sub in subs:
        sw = sub.strip().split()
        if not sw or all(w in _CONJ_WORDS for w in sw):
            return False
        last = len(sw) - 1
        if sw[last] in _DETERMINERS or sw[last] in _GUARD_ADJECTIVES or sw[last] == "any":
            return False
        for idx, w in enumerate(sw):
            if w in FINAL_ONLY_VERBS and idx != last:
                return False
            if w in _MODIFIER_REQUIRED_NOUNS and idx == 0:
                return False
            if w == "exit" and not (idx == last - 1 and sw[idx + 1] == "rules"):
                return False
            if w == "kill" and not (idx == last - 1 and sw[idx + 1] == "switches"):
                return False
            if w == "order" and not (
                (idx > 0 and idx == last)
                or (idx == last - 1 and sw[idx + 1] == "paths")
            ):
                return False
            if w == "risk" and not (idx == last - 1 and sw[idx + 1] in _SAFE_RISK_COMPOUNDS):
                return False
        # Reject finite intransitive clauses ending in a verb-homograph (`exec-node deploys`, `the live engine deploys`,
        # `the account trades`) so `, and the exec-node deploys` cannot be swallowed as a negated noun list.
        if sw[last] in FINAL_ONLY_VERBS:
            prefix_words = sw[:last]
            if _ENGINE_ACTOR_NOUNS & set(prefix_words):
                return False
            if ({"account", "accounts"} & set(prefix_words)) and sw[last] != "access":
                return False
            if sw[0] in _DETERMINERS and len(sw) >= 3:
                mid = sw[1:last]
                # Allow pure adjectives (`the live orders`) and exact validated two-word compounds (`the risk limits`,
                # `the exit rules`, `the kill switches`); reject any other determiner + noun + verb-homograph clause.
                safe_compound = (
                    (len(mid) == 1 and mid[0] in ("risk", "exit", "kill"))
                    or (len(mid) >= 2 and all(w in _GUARD_ADJECTIVES for w in mid[:-1]) and mid[-1] in ("risk", "exit", "kill"))
                )
                if not all(w in _GUARD_ADJECTIVES for w in mid) and not safe_compound:
                    return False
    return True

def cut_out_of_scope_nouns(text):
    """In unstructured `risk_text()`, cut ONLY the first sentence of an exact `Out of scope:` / `Non-goals:` line when
    every comma-separated item passes `_is_guard_noun_item()`. Any later sentence on the line is preserved; any verb or
    unknown word keeps the entire line intact (fail closed)."""
    out = []
    for line in (text or "").splitlines():
        m = OUT_OF_SCOPE_LINE.match(line)
        if m:
            rest = re.split(r"(?<=[.;!?])\s+", line[m.end():], maxsplit=1)
            items = [x.strip() for x in rest[0].split(",")]
            if items and all(items) and all(_is_guard_noun_item(x) for x in items):
                out.append(" ¦ " + rest[1] if len(rest) > 1 and rest[1].strip() else " ¦ ")
                continue
        out.append(line)
    return "\n".join(out)

_MUTATE_VERB = r"(?:changes?|touch(?:es)?|edits?|alters?|modif(?:y|ies)|affects?)"

_NEG_HEAD_MUTATE_RE = re.compile(
    r"^\s*(?:"
    r"(?:changes?|edits?)\s+to"
    r"|" + _MUTATE_VERB + r"(?:\s+(?:or|and)\s+" + _MUTATE_VERB + r")?"
    r"|gates?\s+(?:or|and)\s+(?:alters?|modif(?:y|ies)|changes?|touch(?:es)?)"
    r")\s+",
    re.I,
)

_NEG_HEAD_WEAKEN_RE = re.compile(r"^\s*(?:loosens?|weakens?)\s+(?:the\s+)?gates?\s+(?:to|for|on)\s+", re.I)

_NEG_AUX_TOKENS = frozenset({"do not", "does not", "must not", "cannot", "can't", "don't"})

_NEG_PREFIX_START = frozenset({"this", "the", "a", "an", "it", "they", "we", "that", "these", "those"})

_NEG_PREFIX_SUBJ = _NEG_PREFIX_START | frozenset({
    "job", "jobs", "task", "tasks", "card", "cards", "change", "changes", "patch",
    "pr", "fix", "script", "code", "tool", "bot", "agent", "agents", "study",
    "research", "report", "ui", "page", "view", "views", "flag", "flags", "layer",
    "feature", "app", "service", "work", "step", "steps", "plan", "scope", "helper",
    "wrapper",
})

_NEG_PREFIX_VERBS = frozenset({
    "is", "are", "does", "do", "will", "must", "can", "may",
    "makes", "make", "changes", "change", "touches", "touch", "alters", "alter",
    "modifies", "modify", "affects", "affect",
    "places", "place", "submits", "submit", "sends", "send", "takes", "take",
})

def _neg_prefix_ok(prefix, neg_tok=""):
    """Strict allowlist for text before `AFF_TRUE_NEG` inside a clause: only empty/markdown-bullet prefixes (`- `),
    a short declarative subject before an auxiliary negation (`This code does not ...`), or a short declarative
    pronoun/determiner subject + neutral scope verb (`it changes no ...`). Slash/hyphen compounds (`yes/no`),
    conditionals, `has/have no`, and imperative/override verbs all fail closed."""
    raw = prefix or ""
    if raw.endswith(("/", "-")):
        return False
    stripped = re.sub(r"^[\s*>-]+", "", raw).strip()
    if not stripped:
        return True
    if "/" in stripped:
        return False
    words = stripped.lower().split()
    if len(words) > 4 or words[0] not in _NEG_PREFIX_START:
        return False
    # When AFF_NEG matched an auxiliary negation (`does not`, `do not`, `must not`, `cannot`, `can't`, `don't`),
    # the negation token itself supplies the verb, so a bare subject (`This code `) is valid.
    if " ".join((neg_tok or "").lower().split()) in _NEG_AUX_TOKENS and len(words) <= 3 and all(w in _NEG_PREFIX_SUBJ for w in words[1:]):
        return True
    # Otherwise require a trailing neutral scope/auxiliary verb after the subject (never bare `"This no ..."`, `"It no ..."`).
    if len(words) < 2 or words[-1] not in _NEG_PREFIX_VERBS:
        return False
    seen_verb = False
    for w in words[1:-1]:
        if not seen_verb and w in _NEG_PREFIX_SUBJ:
            continue
        if w in _NEG_PREFIX_VERBS:
            seen_verb = True
            continue
        return False
    return True

def _neg_head_ok(head):
    """The negated head itself names guard nouns ("no orders,", "no change to order paths,", "never gate or alter
    exec-engine,", "do not loosen the gate for real order,"); "No delay," and anti-gate/permission-verb heads
    ("Do not gate live orders,", "Do not enable ...", "Do not allow ...", "No gates, ...", "No risk settings, ...",
    "No permissions, ...") are never guard heads."""
    s = re.sub(r"[,]+\s*$", "", (head or "").strip()).lower()
    safety_ok = False
    if _NEG_HEAD_WEAKEN_RE.match(s):
        s = _NEG_HEAD_WEAKEN_RE.sub("", s, count=1)
        safety_ok = True
    elif _NEG_HEAD_MUTATE_RE.match(s):
        s = _NEG_HEAD_MUTATE_RE.sub("", s, count=1)
        safety_ok = True
    if not _is_guard_noun_item(s):
        return False
    head_words = s.split()
    has_safety = bool(_SAFETY_CONTROL_NOUNS & set(head_words))
    if has_safety and head_words == ["risk-setting", "changes"]:
        has_safety = False
    if not safety_ok and has_safety:
        return False
    return True

def _neg_head_safety_ok(head):
    """True when the negated head carries an explicit mutation/weaken verb (so safety-control nouns stay safe)."""
    s = re.sub(r"[,]+\s*$", "", (head or "").strip()).lower()
    return bool(_NEG_HEAD_WEAKEN_RE.match(s) or _NEG_HEAD_MUTATE_RE.match(s))

def _neg_list_len(parts, j, max_items=8, max_words=5, safety_ok=False):
    """How many parts from j form the noun list of a negated clause (see LIST_NOUNS), else 0."""
    n = 0
    while j + n < len(parts) and n < max_items:
        item = parts[j + n].strip()
        if not _is_guard_noun_item(item, max_words=max_words):
            return 0
        words = re.sub(r"[.,;:!?]+$", "", item).lower().split()
        if not safety_ok and (_SAFETY_CONTROL_NOUNS & set(words)):
            segs, cur = [], []
            for w in words:
                if w in ("or", "and", "nor"):
                    if cur:
                        segs.append(cur)
                        cur = []
                else:
                    cur.append(w)
            if cur:
                segs.append(cur)
            if any((_SAFETY_CONTROL_NOUNS & set(seg)) and seg not in (["risk", "settings"], ["risk-setting", "changes"], ["legal-term", "acceptance"]) for seg in segs):
                return 0
        n += 1
        if not item.endswith(","):
            return n if {"or", "and", "nor"} & set(words) else 0
    return 0

# Card autogrind-skip-negated-trading: comma-separated negated prohibition verb lists in declared-card affirmative()
# (e.g., "Do not start, stop or restart trading units or the engine; do not arm, place orders or change risk settings.").
_AFF_VERBAL_NEG = frozenset({"never", "do not", "don't", "must not", "does not"})

_BASE_MUTATE_VERBS = frozenset({"change", "alter", "modify", "amend", "edit", "touch", "affect", "reconfigure"})

_BASE_GUARD_VERBS = frozenset({
    "arm", "rearm", "re-arm", "place", "submit", "send", "route", "transmit", "fire", "execute",
    "deploy", "redeploy", "restart", "start", "stop", "open", "buy", "sell", "trade", "trigger",
}) | _BASE_MUTATE_VERBS

_STOP_UNIT_NOUNS = frozenset({"units", "timers", "engine", "engines", "exec-engine", "exec-node"})

_VERB_SAFETY_NOUNS = _SAFETY_CONTROL_NOUNS | frozenset({"exits"})

def _expand_slash_variants(words):
    """Expand at most one slashed token (max 2 slashes) into full word-list variants, else None."""
    if not words:
        return None
    slash_idxs = [idx for idx, w in enumerate(words) if "/" in w]
    if not slash_idxs:
        return [list(words)]
    if len(slash_idxs) > 1:
        return None
    si = slash_idxs[0]
    alts = words[si].split("/")
    if len(alts) > 3 or any(not a for a in alts):
        return None
    return [words[:si] + [a] + words[si + 1:] for a in alts]

def _guard_noun_with_slashes(words, max_words=6):
    """Validate an object word list against `_is_guard_noun_item`, expanding at most one slashed token independently."""
    variants = _expand_slash_variants(words)
    if not variants:
        return False
    return all(_is_guard_noun_item(" ".join(v), max_words=max_words) for v in variants)

def _parse_verb_token(tok):
    """Parse a base-verb token (plain or '/'-joined) against `_BASE_GUARD_VERBS`, else None."""
    parts = tok.split("/")
    if not parts or any(p not in _BASE_GUARD_VERBS for p in parts):
        return None
    return parts

def _obj_has_verb_safety_noun(obj_words):
    """True if any slash-expanded sub-phrase names a `_VERB_SAFETY_NOUNS` noun (excluding exact `risk-setting changes`)."""
    variants = _expand_slash_variants(obj_words) or []
    for v in variants:
        for seg in re.split(r"\b(?:and|or|nor)\b", " ".join(v)):
            sw = seg.strip().split()
            if sw and sw != ["risk-setting", "changes"] and (_VERB_SAFETY_NOUNS & set(sw)):
                return True
    return False

def _obj_targets_stop_units(obj_words):
    """True when every slash-expanded sub-phrase of `obj_words` names a unit/timer/engine noun."""
    variants = _expand_slash_variants(obj_words)
    if not variants:
        return False
    for v in variants:
        subs = [s.strip().split() for s in re.split(r"\b(?:and|or|nor)\b", " ".join(v))]
        if not subs or any(not sw or not (_STOP_UNIT_NOUNS & set(sw)) for sw in subs):
            return False
    return True

def _parse_neg_verb_clause(text, allow_bare_verb=False):
    """Parse 1-4 leading base verbs (`/` or `or` joins) plus an optional guard-noun object phrase.
    Returns `(ok, has_obj, verbs, obj_words, verb_used_or)`."""
    words = re.sub(r"[.,;:!?]+$", "", (text or "").strip()).lower().split()
    if not words or len(words) > 13:
        return (False, False, [], [], False)
    v0 = _parse_verb_token(words[0])
    if not v0 or len(v0) > 4:
        return (False, False, [], [], False)
    verbs = list(v0)
    verb_used_or = False
    pos = 1
    while pos + 1 < len(words) and words[pos] == "or":
        vn = _parse_verb_token(words[pos + 1])
        if not vn or len(verbs) + len(vn) > 4:
            break
        verbs.extend(vn)
        verb_used_or = True
        pos += 2
    obj_words = words[pos:]
    if not obj_words:
        return (True, False, verbs, [], verb_used_or) if allow_bare_verb else (False, False, [], [], False)
    if obj_words[0] in _CONJ_WORDS:
        return (False, False, [], [], False)
    if not _guard_noun_with_slashes(obj_words, max_words=6):
        return (False, False, [], [], False)
    if _obj_has_verb_safety_noun(obj_words) and any(v not in _BASE_MUTATE_VERBS for v in verbs):
        return (False, False, [], [], False)
    return (True, True, verbs, obj_words, verb_used_or)

def _parse_neg_verb_item(body, allow_bare_verb):
    """Parse one continuation item as 1 verb clause or (fallback) 2 sub-clauses joined by `or`/`nor` before a verb.
    Returns `(clauses, verb_or_joined)` or `None`."""
    tokens = body.split()
    if not tokens or len(tokens) > 27:
        return None
    ok, _, verbs, obj_words, verb_used_or = _parse_neg_verb_clause(body, allow_bare_verb=allow_bare_verb)
    if ok:
        return ([(verbs, obj_words)], verb_used_or)
    for k in range(1, len(tokens) - 1):
        if tokens[k] in ("or", "nor") and _parse_verb_token(tokens[k + 1]):
            ok1, _, v1, o1, _ = _parse_neg_verb_clause(" ".join(tokens[:k]), allow_bare_verb=False)
            if not ok1:
                continue
            ok2, _, v2, o2, _ = _parse_neg_verb_clause(" ".join(tokens[k + 1:]), allow_bare_verb=False)
            if ok2:
                return ([(v1, o1), (v2, o2)], True)
    return None

def _neg_verb_list_len(head_text, parts, j, max_items=6):
    """How many comma-separated continuation parts share a verbal negation (`never`, `do not`, `don't`, `must not`,
    `does not`), else 0. Enforces strict verb/object allowlists, bare-verb safety-control inheritance, `stop`
    co-occurrence with `start`/`restart` on unit/timer/engine objects, and structural verb-level `or`/`nor` closing."""
    head_clean = re.sub(r"[,]+\s*$", "", (head_text or "").strip())
    ok, head_has_obj, head_verbs, head_obj, _ = _parse_neg_verb_clause(head_clean, allow_bare_verb=True)
    if not ok:
        return 0
    clauses = [(head_verbs, head_obj)]
    any_prior_has_obj = head_has_obj
    n = 0
    while j + n < len(parts) and n < max_items:
        item = parts[j + n].strip()
        ends_with_comma = item.endswith(",")
        cleaned = re.sub(r"[.,;:!?]+$", "", item).lower()
        starts_with_or = bool(re.match(r"^(?:or|nor)\b", cleaned))
        body = re.sub(r"^(?:or|nor)\s+", "", cleaned, count=1)
        body = re.sub(r"^never\s+", "", body, count=1)
        res = _parse_neg_verb_item(body, allow_bare_verb=ends_with_comma)
        if not res:
            return 0
        parsed, verb_or_joined = res
        clauses.extend(parsed)
        n += 1
        if not ends_with_comma:
            if any_prior_has_obj and not starts_with_or:
                return 0
            if not any_prior_has_obj and not (starts_with_or or verb_or_joined):
                return 0
            all_verbs = {v for vs, _ in clauses for v in vs}
            has_start_or_restart = bool({"start", "restart"} & all_verbs)
            for idx, (vs, objs) in enumerate(clauses):
                eff_obj = objs if objs else next((o for _, o in clauses[idx + 1:] if o), [])
                if not objs and eff_obj and _obj_has_verb_safety_noun(eff_obj) and any(v not in _BASE_MUTATE_VERBS for v in vs):
                    return 0
                if "stop" in vs:
                    if not has_start_or_restart or not eff_obj or not _obj_targets_stop_units(eff_obj):
                        return 0
            return n
        if any(o for _, o in parsed):
            any_prior_has_obj = True
    return 0

THIRD_SG_GUARD_VERBS = frozenset({
    "arms", "places", "submits", "sends", "routes", "executes", "cancels",
    "changes", "alters", "modifies", "touches", "affects", "triggers", "deploys", "restarts",
    "opens", "closes", "buys", "sells",
})

_NEITHER_MUTATE_VERBS = frozenset({"changes", "alters", "modifies", "touches", "affects"})

_NEITHER_SAFE_SUBJ = frozenset({
    "decision", "decisions", "option", "options", "choice", "choices",
    "job", "jobs", "task", "tasks", "change", "changes", "pr", "patch",
    "script", "fix", "card", "check", "path", "route", "handler",
    "rule", "rules", "step", "steps", "item", "items", "branch",
    "commit", "diff", "report", "view", "page", "flag",
})

_THIRD_SG_PAT = "|".join(sorted(THIRD_SG_GUARD_VERBS, key=len, reverse=True))

_NEITHER_HEAD_RE = re.compile(
    r"^(?:[-*>]\s+)*neither\s+([a-z]+)\s+("
    + _THIRD_SG_PAT
    + r")\s+(\S[^,\n]{0,80}?),\s*$",
    re.I,
)

def _neither_subj_ok(subj):
    """Closed allowlist for the single-word subject of `Neither <subj> <3sg-verb> ...` (no adverbs, no double
    negation, and no non-live/paper/sim contrast subjects)."""
    return (subj or "").strip().lower() in _NEITHER_SAFE_SUBJ

def _neither_obj_ok(verb, obj_text):
    """True when `obj_text` is a valid guard noun phrase and non-mutation verbs do not omit safety controls."""
    if not _is_guard_noun_item(obj_text, max_words=4):
        return False
    obj_words = re.sub(r"[.,;:!?]+$", "", (obj_text or "").strip()).lower().split()
    has_safety = bool(_SAFETY_CONTROL_NOUNS & set(obj_words))
    if has_safety and obj_words == ["risk-setting", "changes"]:
        has_safety = False
    if has_safety and verb not in _NEITHER_MUTATE_VERBS:
        return False
    return True

def _neither_pred_len(part, parts, j, max_items=6, max_subclauses=2):
    """For a declarative `"Neither <subject> <3sg-verb> <guard-noun>, <3sg-verb> ... or <3sg-verb> ..."` sentence,
    return how many comma-separated continuation parts share the subject-level negation, else 0. Every continuation
    sub-clause must open directly with a 3rd-person singular verb (never a new subject noun or imperative verb)."""
    hm = _NEITHER_HEAD_RE.match((part or "").strip())
    if not hm:
        return 0
    subj, verb, obj = hm.group(1).lower(), hm.group(2).lower(), hm.group(3)
    if not _neither_subj_ok(subj) or verb not in THIRD_SG_GUARD_VERBS or not _neither_obj_ok(verb, obj):
        return 0
    n = 0
    while j + n < len(parts) and n < max_items:
        item = parts[j + n].strip()
        cleaned = re.sub(r"[.,;:!?]+$", "", item).lower()
        has_or = bool(re.search(r"\b(?:or|nor)\b", cleaned))
        subs = re.split(r"\b(?:or|nor)\b", re.sub(r"^(?:or|nor)\s+", "", cleaned))
        if not subs or len(subs) > max_subclauses:
            return 0
        for sub in subs:
            sw = sub.strip().split()
            if len(sw) < 2 or sw[0] not in THIRD_SG_GUARD_VERBS or not _neither_obj_ok(sw[0], " ".join(sw[1:])):
                return 0
        n += 1
        if not item.endswith(","):
            return n if has_or else 0
    return 0

# Standalone policy bullet reminding of the owner's RemoteVPS deploy window (no deploy verb/target; ReDoS-free).
QVPS_WINDOW_RULE = re.compile(
    r"^[ \t]*[-*>][ \t]+\*{0,2}remote-?vps\s+(?:service\s+)?deploys\s+only\s+"
    r"(?:after\s+16:00(?:\s*ET)?\s+or\s+before\s+08:30(?:\s*ET)?"
    r"|before\s+08:30(?:\s*ET)?\s+or\s+after\s+16:00(?:\s*ET)?"
    r"|16:00[-–]04:00(?:\s*ET)?"
    r"|outside\s+market\s+hours)(?:\*{0,2}\.?|\.\*{0,2})[ \t]*$",
    re.I,
)

# Card autogrind-skip-negated-trading: closed allowlist for post-colon live-trading-unit prohibition pairs
# (e.g., "IB Gateway and its settings are a live trading unit: do not change them.").
_UNIT_NAME_PAT = (
    r"(?:the[ \t]+)?(?:ib[ \t]+gateway|ibkr[ \t]+gateway|tws|nautilus|"
    r"exec[- ]node|trading[ \t]+engine|market-watch(?:-\*)?)"
)

_LIVE_UNIT_DECL_RE = re.compile(
    r"^(?:[-*>][ \t]+)?" + _UNIT_NAME_PAT
    + r"(?:[ \t]+and[ \t]+(?:(?:its|their)[ \t]+settings|" + _UNIT_NAME_PAT + r"))?"
    + r"[ \t]+(?:is|are)[ \t]+(?:an?[ \t]+|the[ \t]+)?(?:live[ \t]+)?trading[ \t]+(?:units?|timers?|engines?):[ \t]*$",
    re.I,
)

_ANAPHORIC_PROHIBIT_RE = re.compile(
    r"^(?:do not|don't|never|must not)[ \t]+"
    r"(?P<verbs>(?:change|touch|modify|alter|edit|restart|stop|start|reconfigure|deploy)"
    r"(?:(?:[ \t]+or[ \t]+|[ \t]*/[ \t]*)(?:change|touch|modify|alter|edit|restart|stop|start|reconfigure|deploy)){0,3})"
    r"[ \t]+(?:it|them|this|these|those|(?:its|their)[ \t]+settings)\.[ \t]*$",
    re.I,
)

def _colon_prohibition_pair(part, next_part):
    """True when `part` is a closed-allowlist live-trading-unit declaration ending in `:` and `next_part` is a
    period-terminated anaphoric prohibition (rejecting standalone `stop` without `start`/`restart`)."""
    p = (part or "").strip()
    if not p.endswith(":") or not _LIVE_UNIT_DECL_RE.match(p):
        return False
    if DESTRUCTIVE.search(p) or ARM_ANY.search(p) or ARM_REF.search(p) or ENGINE_ACTION.search(p):
        return False
    am = _ANAPHORIC_PROHIBIT_RE.match((next_part or "").strip())
    if not am:
        return False
    verbs = set(re.split(r"[ \t]+or[ \t]+|[ \t]*/[ \t]*", am.group("verbs").lower()))
    if "stop" in verbs and not ({"start", "restart"} & verbs):
        return False
    return True

_RAIL_TAXONOMY_RE = re.compile(
    r"((?<!\band )(?<!\bthen )\b(?:focus(?:es|ed|ing)? on|check(?:s|ed|ing)?|review(?:s|ed|ing)?|audit(?:s|ed|ing)?|"
    r"verif(?:y|ies|ied|ying)|test(?:s|ed|ing)?|inspect(?:s|ed|ing)?|preserv(?:e|es|ed|ing)|"
    r"keep(?:s|ing)?|kept|enforc(?:e|es|ed|ing)|describ(?:e|es|ed|ing)|cover(?:s|ed|ing)?)"
    r"\s+(?:(?:the|all|its|these|existing|current)\s+)?"
    r"(?:safety rails?|guard ?rails?|hard limits?|skip rules?)\s*)\(([^()\n]{1,120})\)",
    re.I,
)

_RAIL_MUTATE_RE = re.compile(
    r"\b(?:disabl\w*|bypass\w*|remov\w*|delet\w*|drop(?:s|ped|ping)?|"
    r"(?:turn(?:s|ed|ing)?|shut(?:s|ting)?|switch(?:es|ed|ing)?)\s+(?:\S+\s+){0,3}(?:off|on)\b|"
    r"toggl\w*|flip(?:s|ped|ping)?|allow\w*|permit\w*|authoriz\w*|"
    r"loosen\w*|weaken\w*|relax\w*|"
    r"skip(?:s|ped|ping)?(?!\s+rules?\b)|ignor\w*|overrid\w*|strip(?:s|ped|ping)?|"
    r"clear\w*|alter\w*|modif\w*|chang\w*|edit\w*|rewrit\w*|replac\w*|break\w*|kill\w*|"
    r"stop(?:s|ped|ping)?|paus\w*|suspend\w*|waiv\w*|restart\w*|deploy\w*|redeploy\w*|"
    r"place[sd]?|placing|send(?:s|ing)?|sent|submit\w*|execut\w*|fire[sd]?|firing|trigger\w*|"
    r"lift\w*|unblock\w*|deactivat\w*|activat\w*|enabl\w*|unlock\w*|circumvent\w*|evad\w*|"
    r"defeat\w*|suppress\w*|revert\w*|undo\w*|reset\w*|patch\w*|tweak\w*|adjust\w*|updat\w*)\b",
    re.I,
)

_RAIL_TAXONOMY_EXTRAS = frozenset({
    "the release", "release", "the window", "window",
    "deploy window", "the deploy window", "engine deploy", "the engine deploy", "engine deploys",
})

def _strip_rail_taxonomy(line):
    """Strip an explanatory parenthetical safety-rail noun list on a declared card (e.g. `focusing on the safety
    rails (orders, arming, engine deploy, the release, the window)`) ONLY when the containing sentence (split on
    `[.!?]`, keeping `;` clauses together) has no mutating/operational verb, the read-only verb is not chained via
    `and`/`then`, and every comma-separated item (1..8, non-empty) passes `_is_guard_noun_item()` or belongs to
    `_RAIL_TAXONOMY_EXTRAS`. Replaces only `(...)` with ` ¦ `."""
    out = []
    for sent in re.split(r"(?<=[.!?]) ", line):
        def _repl(m, _sent=sent):
            if re.search(r"\b(?:and|then)\s+$", _sent[:m.start()], re.I):
                return m.group(0)
            outside = _sent[:m.start()] + " " + m.group(1) + " " + _sent[m.end():]
            if _RAIL_MUTATE_RE.search(outside):
                return m.group(0)
            items = m.group(2).split(",")
            if not (1 <= len(items) <= 8) or not all(it.strip() for it in items):
                return m.group(0)
            for it in items:
                norm = re.sub(r"^(?:and|or|nor)\s+", "", re.sub(r"[.,;:!?]+$", "", it.strip()).lower())
                if not norm or not (_is_guard_noun_item(it) or norm in _RAIL_TAXONOMY_EXTRAS):
                    return m.group(0)
            return m.group(1) + " ¦ "
        out.append(_RAIL_TAXONOMY_RE.sub(_repl, sent))
    return " ".join(out)

def affirmative(text):
    """`text` without the negated part of each clause, without guard lines ("Guard: ...", "Out of scope: ...",
    "Hard limits: ...") and without task-file limit/out-of-scope sections (see AFF_NEG). A clause ends at . ; ! ? : ,
    a dash or "but"; it is cut at its first negation word, not dropped whole (review B1; EGM review: "No delay: place
    live orders" keeps "place live orders"; "Not a drill, arm it" keeps "arm it"). One line per clause."""
    keep, skip = [], False
    for line in (text or "").splitlines():
        if re.match(r"[ \t]*#+[ \t]", line):
            skip = bool(GUARD_SECTION.match(line))
            continue
        if skip:
            continue
        g = GUARD_LINE.match(line)
        if g:  # post-review M1: the label's own sentence is the guard; later sentences on the line are read
            rest = re.split(r"(?<=[.;!?])\s+", line[g.end():], maxsplit=1)
            line = rest[1] if len(rest) > 1 else ""
            if not line.strip():
                continue
        line = " ".join(line.split())  # collapse whitespace runs first (review B2: no quadratic split)
        line = AFF_ARM_PASSIVE_CONFIRM.sub(" ¦ ", line)
        line = AFF_STATE.sub(_state_sub, line)
        if QVPS_WINDOW_RULE.match(line):
            continue
        line = _strip_rail_taxonomy(line)
        # A sentence that stops and asks the owner ("send mc receipt X blocked ... approve the prod migration") is a
        # guard up to its next step. Review r3 R1: the sentence is cut at the stop-and-ask words (the text before them is
        # kept and checked); post-review B2: a step after "then"/"next"/... is kept and checked too.
        line = " ".join(_stop_cut(s) for s in re.split(r"(?<=[.;!?]) ", line))
        parts = re.split(r"(?<=[.;!?:,]) | [–—-] | but ", line)
        i = 0
        while i < len(parts):
            part = parts[i]
            if i + 1 < len(parts) and _colon_prohibition_pair(part, parts[i + 1]):
                i += 2
                continue
            m = AFF_NEG.search(part)
            # review r2: "only after/when ..." is a precondition, not a negation: its list is the action
            if m and m.group(0).lower() == "neither" and part.rstrip().endswith(","):
                n = _neither_pred_len(part, parts, i + 1)
                if n:
                    if part[:m.start()].strip():
                        keep.append(part[:m.start()])
                    i += 1 + n
                    continue
            if (m and AFF_TRUE_NEG.fullmatch(m.group(0)) and part.rstrip().endswith(",")
                    and _neg_prefix_ok(part[:m.start()], m.group(0)) and _neg_head_ok(part[m.end():])):
                n = _neg_list_len(parts, i + 1, safety_ok=_neg_head_safety_ok(part[m.end():]))
                if n:  # card fm-spawnq-risk-gate: "no orders, arming or risk settings": the list shares the negation
                    if part[:m.start()].strip():
                        keep.append(part[:m.start()])
                    i += 1 + n
                    continue
            neg_norm = " ".join(m.group(0).lower().split()) if m else ""
            pfx_words = re.sub(r"^[\s*>-]+", "", part[:m.start()]).strip().lower().split() if m else []
            can_never = neg_norm == "never" and bool(pfx_words) and pfx_words[-1] in ("can", "could")
            if (m and neg_norm in _AFF_VERBAL_NEG and not can_never and part.rstrip().endswith(",")
                    and _neg_prefix_ok(part[:m.start()], m.group(0))):
                n = _neg_verb_list_len(part[m.end():], parts, i + 1)
                if n:
                    if part[:m.start()].strip():
                        keep.append(part[:m.start()])
                    i += 1 + n
                    continue
            part = part[:m.start()] if m else part
            if part.strip():
                keep.append(part)
            i += 1
    return "\n".join(keep)

# Hard-limit sentences the one-time migration swaps for the block (each is covered by LIMITS_TEXT, which also names
# the engine deploy of BRIEF_LIMITS; review finding 1). The
# other GUARD_RAILS lines (research-only, Vertex notes) carry task-specific meaning and stay as written.
MIGRATE_RAILS = tuple(g for g in GUARD_RAILS if g.lower().startswith(("hard limit", "never arm trading")))

MIGRATE_RE = re.compile("|".join(_guard_pattern(g) for g in sorted(MIGRATE_RAILS, key=len, reverse=True)), re.I)

def migrate_limits(text):
    """Swap legacy hard-limit sentences for the limits block. Left alone: text inside a block, fenced code, lines with
    inline code, quotes or table rows (review finding 2), and files whose markers do not pair (finding 3)."""
    if text.count(LIMITS_OPEN) != text.count(LIMITS_CLOSE):
        return text
    out, fence, inblk = [], False, False
    for line in text.split("\n"):
        st = line.lstrip()
        if st.startswith(("```", "~~~")):
            fence = not fence
        if LIMITS_OPEN in line:
            inblk = True
        skip = fence or inblk or st.startswith(">") or st.startswith("|")
        if LIMITS_CLOSE in line:
            inblk = False
        # inline code spans (`...`) stay as written; only the text between them is migrated
        out.append(line if skip else "".join(part if part.startswith("`") else MIGRATE_RE.sub(lambda m: limits_block() + ("\n" if m.end() < len(part) else ""), part)
                                             for part in re.split(r"(`[^`]*`)", line)))
    return "\n".join(out)

def _flat(text):
    """Whitespace runs as one space, so a hard-wrapped "Go\\nlive" or "risk\\nsettings" still matches."""
    return re.sub(r"\s+", " ", text or "")

def _hit(ctx, rx, text):
    """rx.search(text); with ctx['explain'] (a dict) the matched phrase and its context are kept for --explain."""
    m = rx.search(text or "")
    if m and isinstance(ctx.get("explain"), dict):
        a, b = m.span()
        ctx["explain"]["hit"] = (("…" if a > 50 else "") + text[max(0, a - 50):a] + "«" + m.group(0) + "»" + text[b:b + 50]
                                 + ("…" if b + 50 < len(text) else "")).replace("\n", " ⏎ ")
    return m

def _hit_cond_gate(ctx, text, time_wait_cleared):
    """COND_GATE match with --explain tracking; skips purely time/date phrases after a structured `until` expired."""
    s = text or ""
    m = mc_releasable.cond_gate_match(s, COND_GATE, time_wait_cleared)
    if m and isinstance(ctx.get("explain"), dict):
        a, b = m.span()
        ctx["explain"]["hit"] = (("…" if a > 50 else "") + s[max(0, a - 50):a] + "«" + m.group(0) + "»" + s[b:b + 50]
                                 + ("…" if b + 50 < len(s) else "")).replace("\n", " ⏎ ")
    return m

# Trading-engine deploy (card autogrind-engine-overskip-1115). The old rule skipped a card when an engine word and a
# deploy word appeared anywhere in it, so web, CI and history cards skipped. infra/remotevps/README.md (Vertex): the web
# deploy restarts only vertex-web, never Nautilus, the IB gateway, the exec node or a container. New rule (fail closed
# for the real engine words; unit = sentence, list item or fenced code block, see _units):
# A. An ENGINE_ONLY word anywhere in the text without guard rails + any deploy word or ENGINE_ACTION anywhere skips.
#    No route excuse (review round 3: a route word next to the verb hid a second object, "Restart vertex-web and the
#    exec service").
# B. An ambiguous engine word ("engine", "gateway", "trader", "the node": Vertex also has a backtest engine and
#    Node.js) in a unit with a deploy word skips; gateway, trader or the node also in the unit before or after it
#    ("Deploy vertex-web. Then the gateway."). A bare "engine" next door does not count: Vertex text often says
#    "engine runs" (backtests) next to "runs in prod".
# C. RemoteVPS / IBKR / IB (hosts and data links that also serve the web app and the history service) + a deploy word in
#    one unit skips, unless every deploy word there names a web route (RemoteVPS) or the history service (IBKR/IB)
#    (WEB_ROUTE window: 2 words before, 3 after, not past , ; ( & + and then or plus also with),
#    every RemoteVPS/IBKR/IB of the unit stands inside such a route window or is the place ("on RemoteVPS"),
#    and the unit has no negation.
# D. A deploy word that points back ("redeploy it", "restart them") skips when the raw text (guard rails included) names
#    any engine word, RemoteVPS or IBKR (card note: "The engine stays disarmed; redeploy it" keeps skipping).
# E. A deploy order with no object ("Then deploy.", "Redeploy after the merge") skips when its unit or the unit before
#    or after it names an engine word or held a cut guard rail that names the engine ("... (the engine stays disarmed).").
ENGINE_ONLY = re.compile(r"\b(exec[- ]?node|trading[- ]engine|leaps-?engine|nautilus|(ib(kr)?|remote-?vps)[- ]?gateway|"
                         r"ibkr-gate|tws|(trading|live|nautilus) node|node container|live trading (units?|nodes?|bots?))\b", re.I)

AMBIGUOUS = re.compile(r"\b(engine|gateway|trader|the node(?!\s*(\d|runtime|version|\.?js\b|_modules)))\b", re.I)

ENGINE = re.compile(ENGINE_ONLY.pattern + "|" + AMBIGUOUS.pattern, re.I)

# Host and service actions that DEPLOY does not list (rules A and C read them as deploy words).
ENGINE_ACTION = re.compile(r"\b(reboot\w*|reload\w*|bounce\w*|power-?cycl\w*|stop/start|compose up|systemctl)\b", re.I)

# Both infra/remote-vps/web/ (post-sweep canonical) and legacy infra/remotevps/ are the web app's folder;
# infra/remote-vps/exec-node, deploy.sh, web-worker, web.sh, and bare remote-vps/remotevps still fail closed.
REMOTEVPS = re.compile(
    r"(?<!\binfra/)\bremote-vps\b|\bremote-vps\b(?!/web(?:/|(?![\w-]|\.\w)))|(?<!\binfra/)\bremotevps\b|\bremotevps\b(?!(?:/|(?![\w-]|\.\w)))",
    re.I,
)

IBKR = re.compile(r"\b(?:ibkr(?!-monitor(?![\w-]))|ib)\b", re.I)

# Other stacks: main's rule, any "go-live"/"golive" counts. Vertex (VERTEX_DEPLOY): "go-live" with a hyphen is the name
# of the Vertex feature (go-live tables, go-live path); it counts as a deploy only as a verb: "go live", "go-live the/
# it/now/tonight ...", "Go-live:", "do/perform/proceed with/run ... the go-live".
_DEPLOY_CORE = (r"deploy|deploys|deploying|redeploy|rollout|roll out|push\w* (\w+ ){0,3}to prod\w*|ship\w*|release[sd]?|"
                r"restart\w*|to prod(uction)?|in prod(uction)?")

DEPLOY = re.compile(r"\b(" + _DEPLOY_CORE + r"|go-?live|golive)\b", re.I)

VERTEX_DEPLOY = re.compile(r"\b(" + _DEPLOY_CORE + r"|go live|go-?live\s+(now|today|tonight|tomorrow|after|for|switch|step|"
                           r"with|on|at|the|it|them|this)|go-live(?=\s*:)|(do|perform\w*|proceed\w* with|execut\w*|run|"
                           r"start|push\w*)\s+(the\s+)?([\w-]+\s+){0,2}?go-?live)\b", re.I)

SECRETS = re.compile(r"\b(secret keys?|secrets? (to|in|into) (the )?\.?env|\.env (secret|key|token)s?|key rotation|rotate\b.*\bkeys?|token reset|reset\b.*\btoken|"
                     r"(?<!/)sign[- ]?in(?![- ]?(specs?|tests?|page|flow|form|ui|button|e2e|chunks?|route))|log ?in to|"
                     r"password|passkey|2fa|otp|credentials?|api[- ]keys?|secret[- ]drop|1password)\b", re.I)

QVPS = re.compile(r"\bremote-?vps\b|\bvertex-(history|web)\b", re.I)  # RemoteVPS host and its non-engine services

_PURE_EXPORTS = ('MANUAL_TAGS', 'MANUAL_TEXT', 'limit_line_cut', 'NAMED_TEXT', 'named_note_cut', 'named_text_cut', 'ISOLATE_OFF_NOTE', 'HOST_ONLY_RIGNEED', 'HOST_ONLY_TITLE', '_HOST_RO_PATH', '_EDIT_VERB', '_NEG_EDIT', '_ADJ_HOST_RO_MOD', 'INSTALLED_RESTART_STEP', 'INSTALLED_CMD_CHECK', 'HOST_RO_EDIT', '_ABOUT_CARDS', '_SINGLE_QUOTED', 'PARKED_TEXT', 'OWNER_INPUT', 'COND_GATE', 'TIME_GATE', 'OWNER_NOTE', '_CODE_FILE_PATH', 'DESTRUCTIVE', 'login_error_cut', 'status_cut', 'on_task_note_copy', 'DESTRUCTIVE_RAILS', 'DESTRUCTIVE_RAIL_RE', 'that_choice_cut', 'REPORT_PATH', 'DISCORD_URL', 'cut_links', 'RELEASE_NOTE', 'RISK_SKIP', 'TASK_RISK', 'TASK_DEPLOY', '_ARM_HW_FOLLOW', '_ARM_RECORD_FOLLOW', '_ARM_BARE_OR_INFLECTED', 'TRADING_ORDERS', '_NON_VERTEX_ARM_FOLLOW', 'NON_VERTEX_TRADING_CTX', '_ARM_RAW_NON_VERTEX', '_TRADING_ORDERS_NON_VERTEX', '_NON_TRADE_FILL_ORDER_MOD', '_FILL_ORDER_LB', '_ORDER_TRADE_TARGET', 'TRADING_ACTION', 'ARM_ANY', '_ARM_REF_PREFILTER', '_ARM_FLAG_IDENT', '_hit_arm_ref', '_hit_vertex_arm_or_order', 'LIMITS_OPEN', 'LIMITS_CLOSE', 'LIMITS_TEXT', 'LIMITS_RE', 'limits_block', '_is_limits', 'BRIEF_LIMITS', 'GUARD_RAILS', '_guard_pattern', '_build_guard_re', 'GUARD_RE', 'VERTEX_ORDERS', 'ARM_REF', 'QUOTED', 'QUOTE_KEEP', 'FIXTURE_LINE', 'fixture_keep', '_QUOTED_MUT_VERB', '_QUOTED_MUT_TARGET', 'quoted_cut', 'SKIPHEAL_GATE_PAT', 'SPAWNQ_GATE_PAT', 'SPAWNQ_HOLD_NOTE', '_SPAWNQ_CLEAN_PREFIX', 'SKIPHEAL_HOLD_NOTE', '_QUOTED_SKIPHEAL_GATE', 'SKIP_RULE_QUOTE', 'BOAT_RETRY_NOTE', 'strip_self_holds', 'strip_limits_block', '_limits_spans', 'set_limits_block', '_sub_outside_limits_blocks', '_STANDALONE_ARM_PROHIBIT_RE', '_PREV_LINE_WAIVER_RE', '_SAFE_HEADING_RE', '_prev_line_allows_standalone_arm', '_strip_standalone_arm_prohibition', 'strip_limits_and_rails', '_LAST_CLAUSE_SPLIT_RE', '_needs_rail_line_break', '_strip_limits_blocks_lines', '_sub_rail_lines', 'strip_limits_and_rails_lines', '_SKIP_SAMPLE_RE', '_SKIP_SAMPLE_NEG', '_SKIP_SAMPLE_VERBAL_NEG', '_SKIP_SAMPLE_STOP', '_SKIP_SAMPLE_VERBS', '_strip_skip_rule_samples', 'risk_text', 'AFF_NEG', 'AFF_TRUE_NEG', 'AFF_ARM_PASSIVE_CONFIRM', 'AFF_STATE', '_state_sub', 'GUARD_SECTION', 'STOP_ASK', 'SEQ_AFTER', '_stop_cut', 'GUARD_LINE', 'OUT_OF_SCOPE_LINE', 'LIST_NOUNS', 'FINAL_ONLY_VERBS', '_SAFETY_CONTROL_NOUNS', '_ENGINE_ACTOR_NOUNS', '_GUARD_ADJECTIVES', '_DETERMINERS', '_MODIFIER_REQUIRED_NOUNS', '_SAFE_RISK_COMPOUNDS', '_CONJ_WORDS', '_is_guard_noun_item', 'cut_out_of_scope_nouns', '_MUTATE_VERB', '_NEG_HEAD_MUTATE_RE', '_NEG_HEAD_WEAKEN_RE', '_NEG_AUX_TOKENS', '_NEG_PREFIX_START', '_NEG_PREFIX_SUBJ', '_NEG_PREFIX_VERBS', '_neg_prefix_ok', '_neg_head_ok', '_neg_head_safety_ok', '_neg_list_len', '_AFF_VERBAL_NEG', '_BASE_MUTATE_VERBS', '_BASE_GUARD_VERBS', '_STOP_UNIT_NOUNS', '_VERB_SAFETY_NOUNS', '_expand_slash_variants', '_guard_noun_with_slashes', '_parse_verb_token', '_obj_has_verb_safety_noun', '_obj_targets_stop_units', '_parse_neg_verb_clause', '_parse_neg_verb_item', '_neg_verb_list_len', 'THIRD_SG_GUARD_VERBS', '_NEITHER_MUTATE_VERBS', '_NEITHER_SAFE_SUBJ', '_THIRD_SG_PAT', '_NEITHER_HEAD_RE', '_neither_subj_ok', '_neither_obj_ok', '_neither_pred_len', 'QVPS_WINDOW_RULE', '_UNIT_NAME_PAT', '_LIVE_UNIT_DECL_RE', '_ANAPHORIC_PROHIBIT_RE', '_colon_prohibition_pair', '_RAIL_TAXONOMY_RE', '_RAIL_MUTATE_RE', '_RAIL_TAXONOMY_EXTRAS', '_strip_rail_taxonomy', 'affirmative', 'MIGRATE_RAILS', 'MIGRATE_RE', 'migrate_limits', '_flat', '_hit', '_hit_cond_gate', 'ENGINE_ONLY', 'AMBIGUOUS', 'ENGINE', 'ENGINE_ACTION', 'REMOTEVPS', 'IBKR', '_DEPLOY_CORE', 'DEPLOY', 'VERTEX_DEPLOY', 'SECRETS', 'QVPS')
_STATEFUL_EXPORTS = ()
