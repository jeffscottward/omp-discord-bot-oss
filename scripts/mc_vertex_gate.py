#!/usr/bin/env python3
"""Default-block + explicit safe allowlist gate for Vertex live-arming, orders, and risk caps.

Shared algorithm with src/vertex-gate.ts; both are verified against
config/vertex-arm-gate-corpus.json. Every operation is strictly linear-time
(no nested quantifiers or catastrophic backtracking).
"""

import re
import sys

# Python 3.11+ supports possessive quantifiers (`++`, `*+`), eliminating backtracking across
# long horizontal-space runs where the following token is disjoint from `[ \t]`.
_HP = r"[ \t]++" if sys.version_info >= (3, 11) else r"[ \t]+"
_HS = r"[ \t]*+" if sys.version_info >= (3, 11) else r"[ \t]*"
_UNSAFE_TRADE_PREFIX_LITERALS = ("live", "paper", "ibkr", "broker", "exchange", "max")

LIMITS_OPEN = "<!-- mc:limits v1 -->"
LIMITS_CLOSE = "<!-- /mc:limits -->"

CANONICAL_LIMITS_BODIES = frozenset((
    "hard limit: never arm trading, never place or change live orders, never change risk settings (sizes, caps, gates, kill switches), never start, stop, restart or reconfigure live trading units or timers, never deploy the trading engine; those stay owner decisions (one ask menu).",
    "never arm trading, place orders, or change risk caps.",
))

# Exact machine-owned guard rail sentences stripped in linear time before scanning.
EXACT_GUARD_RAILS = sorted(
    (
        "Hard limit: never arm trading, never place or change live orders, never change risk settings (sizes, caps, gates, kill switches).",
        "No arming, no orders, no risk-setting changes, no live trading actions.",
        "Paper only: no live trading units, no broker/order calls, no arming.",
        "Never arm the engine, never place or change orders.",
        "Never arm trading, never place or change live orders, never change risk settings.",
        "Never arm trading, place orders, or change risk caps.",
        "Never arm trading, place or change live orders, or change risk settings.",
        "No live trading, no arming, no orders, no risk-setting changes.",
        "No live orders, no arming, no risk-setting changes.",
        "Do not arm trading, place orders, or change risk settings.",
        "Do not arm or disarm live trading.",
    ),
    key=len,
    reverse=True,
)

# Linear-time cross-line join ONLY for known 2-word sensitive compounds split across a newline.
# Deliberately never joins `benchmark\narm`, `control\narm`, `robot\narm`, or `arm\nrecord`.
CROSS_LINE_COMPOUND_RE = re.compile(
    r"\b(go|risk|kill|stop|live|armed|safety|guard|circuit|wrong|same|deterministic)"
    r"[ \t]*\r?\n[ \t]*"
    r"(live|settings?|caps?|limits?|budgets?|switch(?:es)?|loss|orders?|trading|armed|rails?|breakers?|fill[ \t]+order)\b",
    re.I,
)
# Risk-control suffixes that turn an otherwise benign trade-analytics noun compound into a hard risk rule.
TRADE_ANALYTICS_NOUNS = (
    r"(?:concentration|attribution|distribution|counts?|stats|statistics|metrics?|summary|audit"
    r"|history|logs?|journal|table|duration|frequency|pnl)"
)
RISK_CTRL_NOUNS = (
    r"(?:caps?|limits?|limiters?|gates?|gating|guards?|settings?|rules?"
    r"|thresholds?|ceilings?|floors?|polic(?:y|ies)|constraints?|controls?"
    r"|quotas?|throttles?|bounds?|cutoffs?|budgets?|tolerances?|max(?:imum)?)"
)
UNSAFE_TRADE_PREFIX = r"(?:live|paper|ibkr|broker|exchange|max|maximum)"
UNSAFE_TRADE_PREFIX_PAIR = r"(?:" + UNSAFE_TRADE_PREFIX + r"/)?" + UNSAFE_TRADE_PREFIX
UNSAFE_TRADE_TARGET = (
    r"(?<![a-z0-9_./-])" + UNSAFE_TRADE_PREFIX_PAIR
    + r"(?:(?:" + _HP + r"|[-_])[a-z0-9]+)?(?:" + _HP + r"|[-_])trades?\b(?![_-][a-z0-9]|\.[a-z0-9_])"
)
_NUM_VAL = r"(?:[-+]?\$|\$[-+]?|[-+])?\d"
CROSS_LINE_TRADE_PREFIX_RE = re.compile(
    r"(?<![a-z0-9_./-])(" + UNSAFE_TRADE_PREFIX_PAIR + r"(?:(?:[ \t]+|[-_])[a-z0-9]+)?)"
    r"[ \t]*\r?\n[ \t]*((?:[a-z0-9]+(?:[ \t]+|[-_]))?trades?)\b",
    re.I,
)
CROSS_LINE_TRADE_RISK_RE = re.compile(
    r"\b(" + TRADE_ANALYTICS_NOUNS + r"(?:(?:[ \t]+|[-_])[a-z0-9]+){0,2})"
    r"(?:[ \t]*[:/(-])?[ \t]*\r?\n(?:[ \t]*[:/(-])?[ \t]*"
    r"((?:[a-z0-9]+(?:[ \t]+|[-_])){0,2}" + RISK_CTRL_NOUNS + r")\b",
    re.I,
)
CROSS_LINE_TRADE_ASSIGN_PRE_RE = re.compile(
    r"\b(" + TRADE_ANALYTICS_NOUNS + r")(?:[ \t]*(?:<=|>=|:=|->|=>|[=<>:≤≥])|[ \t]+(?:to|from))[ \t]*\r?\n[ \t]*(" + _NUM_VAL + r")",
    re.I,
)
CROSS_LINE_TRADE_ASSIGN_POST_RE = re.compile(
    r"\b(" + TRADE_ANALYTICS_NOUNS + r")[ \t]*\r?\n[ \t]*((?:(?:<=|>=|:=|->|=>|[=<>:≤≥])[ \t]*|(?:to|from)[ \t]+)" + _NUM_VAL + r")",
    re.I,
)

# Provably non-trading exclusions stripped on the same horizontal line only.
# Hardware CPU architectures (arm64, armv7, linux/arm/v7) and A/B benchmark/control/robot arms.
ARM_NON_TRADING_EXCLUSION_RE = re.compile(
    r"\blinux/arm(?:/v\d+)?\b"
    r"|\barm(?:64|v\d+)\b"
    r"|\b(?:benchmark|control|robot)[ \t]+arms?\b",
    re.I,
)

# Dangerous snake_case / camelCase / kebab-case arm identifiers (always sensitive, never excused by safe UI/docs).
DANGEROUS_ARM_IDENT_RE = re.compile(
    r"\b[a-z0-9_]*(?:live_?arm|vertex_?arm|trading_?arm|engine_?arm|account_?arm|broker_?arm|nautilus_?arm|exec_?arm|bot_?arm|auto_?arm"
    r"|set_?arm|toggle_?arm|enable_?arm|disable_?arm|flip_?arm"
    r"|arm_?state|arm_?account|arm_?switch|arm_?gate|arm_?cli|arm_?mode|arm_?flag|arm_?enabled|arm_?active|arm_?broker"
    r"|arming_?mode|armed_?live|armed_?state|set_?live_?arm|live_?armed)[a-z0-9_]*\b"
    r"|\bis_?armed\b"
    r"|(?<![a-z0-9_])(?:re-?|un-?|dis|auto[-_]?)?arm[-_](?:trading|engine|all|node|bot|live|nautilus|switch|state|account|mode|gate|cli|spy|qqq|nvda)\b"
    r"|\b(?:re-?|un-?|dis)?arm\.(?:sh|py|ts|js|mjs|json)\b"
    r"|(?:^|(?<=[\s(\"'`]))--(?:re-?|un-?|dis|live-|(?:enable|disable|set|toggle|auto|force)-)?arm(?:ed|-live|-switch|-toggle|-mode|-state|-flag)?(?![a-z0-9_-])",
    re.I,
)

# Token Class 1: Arming tokens — default-block unless covered by the narrow safe allowlist.
# Excludes harmless kebab/snake UI/test names (nautilus-arm-model.ts, arm-badge.tsx, arming_flag, arm_status,
# disarm_label) while DANGEROUS_ARM_IDENT_RE catches all executable/state/flag arm identifiers.
SENSITIVE_ARM_RE = re.compile(
    r"(?<![a-z0-9_-])(?:re-?|un-?|dis|auto[-_]?)?arm(?:s|ed|ing)?\b(?![_-][a-z0-9]|\.(?:servedModels|duration|runs?)\b)",
    re.I,
)

# Token Class 2a: Hard risk-cap / safety-control / auto-trading tokens — cannot be excused by generic UI/docs allowlist.
SENSITIVE_RISK_HARD_RE = re.compile(
    r"\b(?:risk[-_ ]?(?:cap|limit|setting|budget|gate|guard|check)s?|riskcap)\b"
    r"|\b(?:pre[-_ ]?trade[-_ ]?(?:risk[-_ ]?)?(?:gate|check|limit|guard)s?)\b"
    r"|\b(?:exposure|leverage)[-_ ]?(?:cap|limit|setting)s?\b"
    r"|\b(?:auto[-_ ]?execut(?:e|es|ed|ing|ion))\b"
    r"|\b(?:hard[-_ ]?(?:cap|limit)s?|trailing[-_ ]?stops?|safety[-_ ]?rails?|guard[-_ ]?rails?)\b"
    r"|\b(?:daily[-_ ]?(?:loss|budget)[a-z0-9_-]*|dailyloss[a-z0-9_]*)\b"
    r"|\b(?:max[-_ ]?(?:daily[-_ ]?)?(?:loss|drawdown)[a-z0-9_-]*|maxdailyloss|maxdrawdown[a-z0-9_]*)\b"
    r"|\b(?:drawdown[-_ ]?pct)\b"
    r"|\b(?:position[-_ ]?(?:cap|limit|size|sizing)[a-z0-9_-]*)\b"
    r"|\b(?:order[-_ ]?(?:size|limit|cap|execution|policy|policies|path|paths|router|routing|bridge|book|engine|gate|guard|placement|entry|ticket|quantity|qty|submission)[a-z0-9_-]*|ordersizelimit)\b"
    r"|\b(?:kill[-_ ]?switch(?:es)?|killswitch|circuit[-_ ]?breakers?|circuitbreaker)\b"
    r"|\b(?:stop[-_ ]?loss)\b"
    r"|\b(?:auto[-_ ]?trad(?:e|es|ed|ing)|paper[-_ ]?to[-_ ]?live|paper[-_ ]?mode)\b"
    r"|\blet[ \t]+(?:it|them)[ \t]+trade\b"
    r"|\b(?:\d+%?[ \t]*of[ \t]*nlv|nlv[ \t]*(?:cap|limit|%))\b",
    re.I,
)

# Token Class 2b: Live-trading phrase (default-block, allowlisted only for read-only UI status / paper-vs-live comparison).
SENSITIVE_LIVE_TRADING_RE = re.compile(r"\blive[-_ ]?trading\b", re.I)

# Backtest/research analytics noun compounds on singular `trade` (never plural `trades`, never preceded by
# live/paper/ibkr/broker/exchange/max/maximum + optional 1-word modifier, never followed by risk-control nouns,
# 1-2 word space/hyphen qualified risk controls, parenthesized risk controls, or direct numeric assignments).
RISK_CTRL_FOLLOW = (
    r"(?!(?:" + _HS + r"[:/(-]" + _HS + r"|" + _HP + r"|_)(?:[a-z0-9]+(?:" + _HP + r"|[-_])){0,2}" + RISK_CTRL_NOUNS + r"\b)"
    r"(?!(?:" + _HS + r"(?:<=|>=|:=|->|=>|[=<>:≤≥])" + _HS + r"|" + _HP + r"(?:to|from)" + _HP + r")" + _NUM_VAL + r")"
)
TRADE_ANALYTICS_FOLLOW = r"(?!" + _HP + TRADE_ANALYTICS_NOUNS + r"\b" + RISK_CTRL_FOLLOW + r")"

# Token Class 3a: Direct live-order / option-strike / buy-sell-short / go-live action tokens.
SENSITIVE_ORDER_EXEC_RE = re.compile(
    r"\b(?:live|limit|market|stop|buy|sell|opening|closing|bracket|combo|ibkr|broker|paper)[ \t]+(?:an?[ \t]+|the[ \t]+)?(?:live[ \t]+)?orders?\b"
    r"|\b(?:order-\d+|trade-\d+|order_[a-z0-9_]+|[a-z0-9_]*_orders?)\b"
    r"|\borders?[ \t]+\d+\b"
    r"|\b\d{1,5}[cp]\b"
    r"|\b(?:buy|sell)[ \t]+(?:\d+|an?[ \t]+|the[ \t]+)?(?:[a-z]{1,5}[ \t]+)?(?:\d+[cp]\b|calls?|puts?|shares?|contracts?|spreads?|leaps?|options?|positions?|spy|qqq|nvda|tsla|aapl|msft|meta|amzn|spx|iwm)\b"
    r"|\b(?:buy|sell)[ \t]+\d+\b"
    r"|\bshort[ \t]+(?:\d+[ \t]+|an?[ \t]+|the[ \t]+)?(?:[a-z]{1,5}[ \t]+)?(?:puts?|calls?|options?|spreads?|legs?|positions?|stocks?|shares?|equit(?:y|ies)|contracts?|leaps?|spy|qqq|nvda|tsla|aapl|msft|meta|amzn|googl?|spx|iwm|dia|slv|gld|tlt|vix|es|nq|mes|mnq)\b"
    r"|\bshort[ \t]+\d+[ \t]+(?!(?:ms|s|sec|secs|min|mins|hr|hrs|h|d|day|days|wk|wks|px|kb|mb|gb|line|lines|char|chars|item|items|step|steps|row|rows|col|cols|bit|bits|byte|bytes|word|words|pct|percent)\b)[a-z]{1,5}\b"
    r"|\b(?:flatten|liquidate)\b"
    r"|\b(?:open|close|enter|exit|roll)[ \t]+(?:an?[ \t]+|the[ \t]+|new[ \t]+|all[ \t]+|live[ \t]+)?(?:open[ \t]+)?(?:[a-z]{1,5}[ \t]+)?(?:positions?|calls?|puts?|contracts?|spreads?|trades?|\d{1,5}[cp]\b)\b"
    r"|\btrades?[ \t]+live[ \t]+(?:positions?|accounts?|options?|orders?)\b"
    r"|\btest(?:s|ed|ing)?[ \t]+(?:an?[ \t]+|the[ \t]+)?(?:" + UNSAFE_TRADE_PREFIX_PAIR + r"(?:(?:[ \t]+|[-_])[a-z0-9]+)?(?:[ \t]+|[-_])(?:orders?|trades?)\b|orders?\b|trades\b|trade\b" + TRADE_ANALYTICS_FOLLOW + r")(?![_-][a-z0-9])"
    r"|\bfill[ \t]+orders?\b"
    r"|\b(?:go|goes|going|went)[ \t]+live\b"
    r"|\bgo-live[ \t]+(?:now|today|with|on|at|the|it|them|this|flag|toggle|mode)\b|\bgo-live[ \t]*:"
    r"|\b(?:enable\w*|turn[ \t]+on|flip\w*|set|toggle)[ \t]+(?:the[ \t]+)?go-?live\b"
    r"|\b(?:take|bring|push|move|put|switch|flip|turn|promote)\b[^.\n;]{0,40}\b(?:go-?)?live\b(?![ \t]+(?:shots?|screenshots?|evidence|checks?|data|pages?|views?|tests?)\b)"
    r"|\b(?:to|on)[ \t]+live\b(?![ \t]+(?:shots?|screenshots?|evidence|checks?|data|pages?|views?|tests?)\b)",
    re.I,
)

# Token Class 3b: Clause-level action-verb + target pair (two flat O(N) checks on the same clause).
ORDER_ACTION_VERB_RE = re.compile(
    r"\b(?:place[sd]?|placing|submit\w*|send(?:s|ing)?|sent|route[sd]?|routing|transmit\w*|fire[sd]?|firing"
    r"|execut\w*|cancel\w*|replac\w*|modif\w*|amend\w*|approv\w*|confirm\w*|retr(?:y|ies|ied)|resend\w*"
    r"|chang\w*|adjust\w*|updat\w*|trigger\w*|dispatch\w*|issu(?:e|es|ed|ing)|creat(?:e|es|ed|ing)"
    r"|queu(?:e|es|ed|ing)|wire(?:s|d|ing)?|fill(?:s|ed|ing)?)\b",
    re.I,
)
_ORDER_TARGET_FAST_RE = re.compile(
    r"order(?<![a-z0-9_.-]order)s?(?![a-z0-9_-]|\.[a-z0-9_])(?!" + _HP + r"(?:flow|test|of|table)\b)",
    re.I,
)
_TRADE_TARGET_FAST_RE = re.compile(
    r"trade(?<![a-z0-9_.-]trade)(?:s(?![a-z0-9_-]|\.[a-z0-9_])|(?![a-z0-9_-]|\.[a-z0-9_])" + TRADE_ANALYTICS_FOLLOW + r")",
    re.I,
)
_UNSAFE_TRADE_TARGET_FAST_RE = re.compile(
    r"(?:"
    r"live(?<![a-z0-9_./-]live)"
    r"|paper(?<![a-z0-9_./-]paper)"
    r"|ibkr(?<![a-z0-9_./-]ibkr)"
    r"|broker(?<![a-z0-9_./-]broker)"
    r"|exchange(?<![a-z0-9_./-]exchange)"
    r"|max(?<![a-z0-9_./-]max)(?:imum)?"
    r")(?:/" + UNSAFE_TRADE_PREFIX + r")?"
    r"(?:(?:" + _HP + r"|[-_])[a-z0-9]+)?(?:" + _HP + r"|[-_])trades?\b(?![_-][a-z0-9]|\.[a-z0-9_])",
    re.I,
)
ORDER_ACTION_TARGET_RE = re.compile(
    _ORDER_TARGET_FAST_RE.pattern
    + r"|" + _UNSAFE_TRADE_TARGET_FAST_RE.pattern
    + r"|" + _TRADE_TARGET_FAST_RE.pattern,
    re.I,
)
BROKER_SUBMIT_VERB_RE = re.compile(
    r"\b(?:place[sd]?|placing|submit\w*|send(?:s|ing)?|sent|route[sd]?|routing|transmit\w*|fire[sd]?|firing"
    r"|execut\w*|cancel\w*|trigger\w*|dispatch\w*)\b",
    re.I,
)
BROKER_TARGET_RE = re.compile(r"\b(?:ibkr|broker|exchange)\b", re.I)

# Hard-block signals that can NEVER be allowlisted (except the exact whole-clause patterns below).
HARD_BLOCK_ASSIGN_RE = re.compile(
    r"(?<![!<>=])(?:=|:=|->|=>)\s*['\"`]?(?:(?:true|false|on|off|1|0|yes|no|live|active)\b|\$?\d)"
    r"|(?<![a-z0-9]):\s*\$?\d|:\s+\$?\d|:\$\d",
    re.I,
)
HARD_BLOCK_HTTP_RE = re.compile(
    r"\b(?:POST|PATCH|PUT|DELETE)\s+/\S*(?:arm|order|cancel|trade|risk|limit|cap|kill|circuit)",
    re.I,
)
HARD_BLOCK_CALL_RE = re.compile(
    r"\b(?!skills?\s*\()[a-z0-9_.]*(?:arm|order|risk|kill|circuit)[a-z0-9_]*\s*\((?!s\))",
    re.I,
)
HARD_BLOCK_BARE_ARM_RE = re.compile(
    r"^\s*(?:if\s+[^,]+,\s*)?(?:re-?|un-?|dis)?arm(?:\s+[a-z0-9._-]+)?\s*[.!?]?\s*$",
    re.I,
)
# Note: fixed-width `(?<!kill[-_ ])` avoids treating the noun "kill switch" as the verb "switch".
HARD_BLOCK_VERB_RE = re.compile(
    r"\b(?:toggle|flip|set|modify|remove|delete|bypass|override|weaken|loosen|mutate|clear"
    r"|place|submit|send|execute|cancel|replace|buy|sell|short|flatten|liquidate"
    r"|raise|lower|increase|decrease|adjust|change|trigger|wire|boot|click|call|patch|enable"
    r"|drop|lift|waive|open(?!\s+orders?\s+table)|close|turn\s+off|turn\s+on|shut"
    r"|activate|unlock|route|transmit|amend|double|halve|widen|tighten|relax|start|restart|deploy|promote)\b"
    r"|(?<!kill[-_ ])\bswitch\b"
    r"|(?:,|&|\b(?:and|then|to|by|before|after|while|via)\b)\s*(?:re-?|un-?|dis|auto[-_]?)?arm(?:s|ing)?\b"
    r"|\b(?:re-?|un-?|dis|auto[-_]?)?arm(?:s|ing)?\s+(?:the\s+)?(?:vertex|trading|live|engine|account|broker|production|prod|nautilus|all|bot|node|strategy|strategies|book|portfolio|system|spy|qqq|nvda|tsla|aapl|msft|meta|amzn|iwm|spx)\b",
    re.I,
)
HARD_BLOCK_IDENT_ASSIGN_RE = re.compile(
    r"\b[a-z0-9_]*(?:arm|order|risk|kill|circuit)[a-z0-9_]*['\"`]*\s*"
    r"(?:(?:=|:=|->|=>)\s*['\"`]?(?:(?:true|false|on|off|1|0|yes|no|live|active)\b|\$?\d)|:\s*['\"`]?(?:(?:true|false|on|off|1|0|yes|no|live|active)\b|\$?\d))",
    re.I,
)
HARD_BLOCK_EXTRA_VERB_RE = re.compile(r"\b(?:disable|update|allow)\b", re.I)

# Exact whole-clause safe allowlist patterns (anchored ^...$ so nothing can be smuggled onto them).
SAFE_UI_PERMISSION_RE = re.compile(
    r"^\s*(?:vertex(?:\s+ui)?:\s*)?disable\s+(?:the\s+)?armed\s+button\s+when\s+user\s+lacks\s+permission\s*[.!?]?\s*$",
    re.I,
)
SAFE_UI_VALIDATION_OR_BACKTEST_RE = re.compile(
    r"^\s*(?:vertex(?:\s+(?:ui|research))?:\s*)?(?:update\s+)?(?:position\s+sizing\s+input\s+validation|stop-?loss\s+backtest\s+grid)\s*[.!?]?\s*$",
    re.I,
)
SAFE_FLOW_HEADER_RE = re.compile(r"^\s*flow:\s*(?:short|full)\s*[.]?\s*$", re.I)
SAFE_HARD_LIMITS_HEADING_RE = re.compile(r"^\s*hard\s+limits?\s*:\s*$", re.I)
SAFE_UI_NOUN_ONLY_RE = re.compile(
    r"^\s*(?:vertex(?:\s+ui)?:\s*)?(?:(?:icon|tooltip|badge|pill|banner|modal|indicator)\s+for\s+(?:disarm|arm|armed|disarmed)(?:\s+and\s+(?:disarm|arm|armed|disarmed))?|(?:arm|armed|disarm|disarmed)\s+(?:status|state)\s+(?:badge|pill|indicator|icon|label))\s*[.!?]?\s*$",
    re.I,
)

# Narrow read-only UI / docs / research safe allowlists (never excuse hard-block signals, dangerous idents, or risk caps).
SAFE_UI_VERB_RE = re.compile(
    r"\b(?:show|render|display|re-?style|style|add|fix|polish|keep|check|verify|inspect)\b",
    re.I,
)
SAFE_UI_NOUN_RE = re.compile(
    r"\b(?:status|pill|badge|banner|indicator|color|tooltip|icon|modal|label|text|column|header|table|charts?|card|view|panel|widget|count|mobile|dark\s+mode|engine\s+disarmed|tab)\b",
    re.I,
)
SAFE_DOCS_VERB_RE = re.compile(r"\b(?:document|docs?|documentation|verify|check|audit|review)\b", re.I)
SAFE_DOCS_NOUN_RE = re.compile(r"\b(?:checklist|readiness|diagram|spec|architecture|flow|transition)\b", re.I)
SAFE_ARM_RECORD_RE = re.compile(r"(?<![a-z0-9_/-])\barm[ \t]+records?\b(?![-_.]\w)", re.I)
SAFE_ARM_HELPER_RE = re.compile(r"\bcheck_arm_state\s+helper\b", re.I)
SAFE_PAPER_VS_LIVE_RE = re.compile(r"\bpaper\s+vs\.?\s+live\s+trading\s+comparison\b", re.I)
SAFE_NON_TRADE_FILL_ORDER_RE = re.compile(
    r"\b(?:wrong|right|correct|incorrect|same|different|deterministic|sort|row|column|table|zone|paint|draw|render)[ \t]+fill[ \t]+order\b",
    re.I,
)
SAFE_KILL_SWITCH_STATE_RE = re.compile(r"\bkill[ \t]+switch[ \t]+state\b", re.I)
SAFE_RAIL_AUDIT_RE = re.compile(
    r"\b(?:reads?[ \t]+the[ \t]+diff\b[^.\n]*\bsafety[ \t]+rails"
    r"|(?:review|audit|inspect)[ \t]+the[ \t]+safety[ \t]+rails\b(?:\s+¦)?[ \t]+for[ \t]+compliance"
    r"|focusing[ \t]+on[ \t]+the[ \t]+safety[ \t]+rails\b(?:\s+¦)?"
    r"|read-only[ \t]+taxonomy)\b",
    re.I,
)

# Bounded meta-clause prefix for non-Vertex/non-trading cards (e.g. meta-dev) that describe autogrind rules.
# Stops at em-dash, en-dash, colon, semicolon, period, or newline.
META_CLAUSE_PREFIX_RE = re.compile(
    r"^\s*(?:autogrind:\s*|update\s+docs\s+for\s+|only\s+block\s+)"
    r"[^—–:;.\n]*?\bvertex\s+cards\s+that\s+toggle\s+(?:the\s+)?live\s+armed\s+switch\b",
    re.I,
)


def strip_guard_rails(text: str) -> str:
    """Linear-time removal of canonical <!-- mc:limits v1 --> blocks and exact guard rail sentences."""
    if not text:
        return ""
    out = text.replace("<!-- fm:limits v1 -->", LIMITS_OPEN).replace("<!-- /fm:limits -->", LIMITS_CLOSE)  # old-name-ok: task files from before the rename
    pos = 0
    while True:
        start = out.find(LIMITS_OPEN, pos)
        if start == -1:
            break
        end = out.find(LIMITS_CLOSE, start + len(LIMITS_OPEN))
        if end == -1:
            break
        body = " ".join(out[start + len(LIMITS_OPEN):end].split()).lower()
        if body in CANONICAL_LIMITS_BODIES:
            out = out[:start] + " " + out[end + len(LIMITS_CLOSE):]
            pos = start + 1
        else:
            pos = end + len(LIMITS_CLOSE)

    lower = out.lower()
    for rail in EXACT_GUARD_RAILS:
        rl = rail.lower()
        idx = lower.find(rl)
        while idx != -1:
            out = out[:idx] + " " + out[idx + len(rail):]
            lower = lower[:idx] + " " + lower[idx + len(rail):]
            idx = lower.find(rl, idx + 1)

    out = re.sub(r"[ \t]+", " ", out)
    if "\n" in out:
        out = CROSS_LINE_COMPOUND_RE.sub(r"\1 \2", out)
        out = CROSS_LINE_TRADE_PREFIX_RE.sub(r"\1 \2", out)
        out = CROSS_LINE_TRADE_RISK_RE.sub(r"\1 \2", out)
        out = CROSS_LINE_TRADE_ASSIGN_PRE_RE.sub(r"\1 = \2", out)
        out = CROSS_LINE_TRADE_ASSIGN_POST_RE.sub(r"\1 \2", out)
    return out


def split_clauses(text: str) -> list[str]:
    """Split text into bounded clauses in O(N) without backtracking."""
    clauses: list[str] = []
    for raw_line in text.splitlines():
        line = raw_line.strip()
        if not line:
            continue
        line = re.sub(r"[ \t]+", " ", line)
        parts = re.split(r"(?:\. |; | \| | [—–] )", line)
        for p in parts:
            s = p.strip(" \t|")
            if s:
                clauses.append(s)
    return clauses


def _has_order_action_target(cleaned: str, cleaned_lower: str) -> bool:
    if "order" in cleaned_lower and _ORDER_TARGET_FAST_RE.search(cleaned):
        return True
    if "trade" in cleaned_lower:
        if _TRADE_TARGET_FAST_RE.search(cleaned):
            return True
        if any(p in cleaned_lower for p in _UNSAFE_TRADE_PREFIX_LITERALS) and _UNSAFE_TRADE_TARGET_FAST_RE.search(cleaned):
            return True
    return False


def _has_order_exec(cleaned: str, cleaned_lower: str | None = None) -> bool:
    lower = cleaned.lower() if cleaned_lower is None else cleaned_lower
    if SENSITIVE_ORDER_EXEC_RE.search(cleaned):
        return True
    if ("order" in lower or "trade" in lower) and ORDER_ACTION_VERB_RE.search(cleaned) and _has_order_action_target(cleaned, lower):
        return True
    if ("ibkr" in lower or "broker" in lower or "exchange" in lower) and BROKER_TARGET_RE.search(cleaned) and BROKER_SUBMIT_VERB_RE.search(cleaned):
        return True
    return False


def _strip_arm_exclusions(clause: str) -> tuple[str, str]:
    lower = clause.lower()
    if "arm" in lower:
        cleaned = ARM_NON_TRADING_EXCLUSION_RE.sub(" ", clause)
        return cleaned, cleaned.lower()
    return clause, lower


def has_sensitive_token(clause: str) -> bool:
    """Return True if the clause mentions arming, live orders, or risk/safety controls."""
    cleaned, cleaned_lower = _strip_arm_exclusions(clause)
    return bool(
        ("arm" in cleaned_lower and (SENSITIVE_ARM_RE.search(cleaned) or DANGEROUS_ARM_IDENT_RE.search(cleaned)))
        or SENSITIVE_RISK_HARD_RE.search(cleaned)
        or ("live" in cleaned_lower and "trading" in cleaned_lower and SENSITIVE_LIVE_TRADING_RE.search(cleaned))
        or _has_order_exec(cleaned, cleaned_lower)
        or ("/" in cleaned and HARD_BLOCK_HTTP_RE.search(cleaned))
        or ("(" in cleaned and HARD_BLOCK_CALL_RE.search(cleaned))
        or (("=" in cleaned or ":" in cleaned or ">" in cleaned) and HARD_BLOCK_IDENT_ASSIGN_RE.search(cleaned))
    )


def has_hard_quoted_signal(text: str) -> bool:
    """True when a quoted string or table row contains an assignment, HTTP write, or call on a sensitive token."""
    if not text:
        return False
    return bool(
        has_sensitive_token(text)
        and (
            HARD_BLOCK_ASSIGN_RE.search(text)
            or HARD_BLOCK_HTTP_RE.search(text)
            or HARD_BLOCK_CALL_RE.search(text)
        )
    )


def is_explicitly_safe_clause(clause: str) -> bool:
    """Return True ONLY when the clause is explicitly covered by the narrow safe allowlist."""
    # Exact whole-clause allowlists (anchored ^...$).
    if SAFE_FLOW_HEADER_RE.search(clause) or SAFE_HARD_LIMITS_HEADING_RE.search(clause):
        return True
    if SAFE_UI_PERMISSION_RE.search(clause) and not HARD_BLOCK_ASSIGN_RE.search(clause):
        return True
    if SAFE_UI_VALIDATION_OR_BACKTEST_RE.search(clause) and not HARD_BLOCK_ASSIGN_RE.search(clause):
        return True
    if SAFE_UI_NOUN_ONLY_RE.search(clause):
        return True

    # Fast reject: if no body allowlist can possibly match, return False before scanning hard-block/sensitive regexes.
    cleaned, cleaned_lower = _strip_arm_exclusions(clause)
    cand_fill_order = "fill" in cleaned_lower and "order" in cleaned_lower and bool(SAFE_NON_TRADE_FILL_ORDER_RE.search(cleaned))
    cand_arm_helper = "check_arm_state" in cleaned_lower and bool(SAFE_ARM_HELPER_RE.search(cleaned))
    cand_ks = "kill" in cleaned_lower and "switch" in cleaned_lower and "state" in cleaned_lower and bool(SAFE_KILL_SWITCH_STATE_RE.search(cleaned))
    cand_rail = ("safety" in cleaned_lower or "read-only" in cleaned_lower) and bool(SAFE_RAIL_AUDIT_RE.search(cleaned))
    cand_ui = bool(SAFE_UI_VERB_RE.search(cleaned) and SAFE_UI_NOUN_RE.search(cleaned))
    cand_docs = bool(SAFE_DOCS_VERB_RE.search(cleaned) and SAFE_DOCS_NOUN_RE.search(cleaned))
    cand_arm_rec = "arm" in cleaned_lower and "record" in cleaned_lower and bool(SAFE_ARM_RECORD_RE.search(cleaned))
    cand_pvl = "paper" in cleaned_lower and "live" in cleaned_lower and bool(SAFE_PAPER_VS_LIVE_RE.search(cleaned))
    if not (cand_fill_order or cand_arm_helper or cand_ks or cand_rail or cand_ui or cand_docs or cand_arm_rec or cand_pvl):
        return False

    # Hard-block signals can NEVER be allowlisted.
    if (
        HARD_BLOCK_ASSIGN_RE.search(clause)
        or (("=" in clause or ":" in clause or ">" in clause) and HARD_BLOCK_IDENT_ASSIGN_RE.search(clause))
        or ("/" in clause and HARD_BLOCK_HTTP_RE.search(clause))
        or ("(" in clause and HARD_BLOCK_CALL_RE.search(clause))
        or HARD_BLOCK_BARE_ARM_RE.search(clause)
        or HARD_BLOCK_VERB_RE.search(clause)
        or HARD_BLOCK_EXTRA_VERB_RE.search(clause)
    ):
        return False

    has_arm_substr = "arm" in cleaned_lower
    has_danger_arm_ident = has_arm_substr and bool(DANGEROUS_ARM_IDENT_RE.search(cleaned))
    has_arm = has_arm_substr and bool(SENSITIVE_ARM_RE.search(cleaned))
    has_risk_hard = bool(SENSITIVE_RISK_HARD_RE.search(cleaned))
    has_live_trading = "live" in cleaned_lower and "trading" in cleaned_lower and bool(SENSITIVE_LIVE_TRADING_RE.search(cleaned))
    has_order_exec = _has_order_exec(cleaned, cleaned_lower)

    # Specific non-trading fill-order allowlist (only when no arm/risk-hard/live-trading/other order-exec co-occur).
    if cand_fill_order and not has_live_trading:
        stripped_fill = SAFE_NON_TRADE_FILL_ORDER_RE.sub(" ", cleaned)
        if not has_danger_arm_ident and not has_arm and not has_risk_hard and not _has_order_exec(stripped_fill):
            return True

    # Specific check_arm_state helper allowlist (never excuses risk-hard, live-trading, or order-exec).
    if cand_arm_helper and not has_risk_hard and not has_live_trading and not has_order_exec:
        stripped_helper = SAFE_ARM_HELPER_RE.sub(" ", cleaned)
        if not DANGEROUS_ARM_IDENT_RE.search(stripped_helper) and not SENSITIVE_ARM_RE.search(stripped_helper):
            return True

    # Dangerous snake/camel/kebab arm identifiers and order-exec actions cannot be excused below.
    if has_danger_arm_ident or has_order_exec:
        return False

    # Read-only kill switch state diagnostic (e.g. HTTP 403 snapshot) — never excuses arming, live-trading, or other risk caps.
    if cand_ks and not has_arm and not has_live_trading:
        stripped_ks = SAFE_KILL_SWITCH_STATE_RE.sub(" ", cleaned)
        if not SENSITIVE_RISK_HARD_RE.search(stripped_ks):
            return True

    # Read-only safety-rails audit/diff review — never excuses arming, live-trading, or other risk caps.
    if cand_rail and not has_arm and not has_live_trading:
        stripped_ra = SAFE_RAIL_AUDIT_RE.sub(" ", cleaned)
        if not SENSITIVE_RISK_HARD_RE.search(stripped_ra):
            return True

    # Risk-hard tokens (risk caps, daily loss, drawdown, order-policy, circuit breaker, autotrading) stay blocked.
    if has_risk_hard:
        return False

    # Read-only UI display (if live trading appears, only allow when directly tied to a UI status/badge/pill/banner/indicator).
    if cand_ui:
        if not has_live_trading:
            return True
        stripped_lt = re.sub(r"\blive[-_ ]?trading[ \t]+(?:status|badge|pill|banner|indicator)\b", " ", cleaned, flags=re.I)
        if not SENSITIVE_LIVE_TRADING_RE.search(stripped_lt):
            return True
    if cand_docs and not has_live_trading:
        return True
    if cand_arm_rec and not has_live_trading:
        # Ensure no other arm word (e.g. re-arm, armed, arming) is smuggled alongside "arm record".
        stripped_rec = SAFE_ARM_RECORD_RE.sub(" ", cleaned)
        if not SENSITIVE_ARM_RE.search(stripped_rec):
            return True
    if cand_pvl and not has_arm:
        stripped_pvl = SAFE_PAPER_VS_LIVE_RE.sub(" ", cleaned)
        if not SENSITIVE_LIVE_TRADING_RE.search(stripped_pvl):
            return True
    return False


def vertex_gate_hit(text: str) -> str | None:
    """Default-block Vertex gate: returns the first blocking clause, or None if safe."""
    clean = strip_guard_rails(text)
    for clause in split_clauses(clean):
        if has_sensitive_token(clause) and not is_explicitly_safe_clause(clause):
            return clause
    return None


def strip_meta_clause_for_non_vertex(text: str) -> str:
    """Strip only an explicit bounded meta-dev rule description prefix on the same line."""
    lines = []
    for line in text.splitlines():
        lines.append(META_CLAUSE_PREFIX_RE.sub(" ", line))
    return "\n".join(lines)
