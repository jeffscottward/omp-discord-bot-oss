"""Standard work flow gates (owner 2026-10-31, card sdlc-standard-flow; doc ~/Documents/reports/web/chief/flow.md).

Used by `mc receipt` (done gate) and `mc-spawn` (task-file lint). Pure functions; tests in test_mc_flow.py.
"""
import os
import re

FLOWS = ("full", "short")
DONE_LEVELS = ("live", "tests")
FLOW_RX = re.compile(r"(?im)^\s*[-*]?\s*\**flow\**\s*:\s*\**\s*(full|short)\b(?!\s*\|)")
ACCEPT_RX = re.compile(r"(?im)^#{1,6}\s*acceptance check\b")
CI_REVIEW_RX = re.compile(
    r"(?i)(\bci\b|pipeline|/actions/runs/|/-/jobs/|/pull/\d|merge_requests/\d|\breview(ed|er)?\b)")


def task_flow(text):
    """'full' | 'short' | None from a task file's `Flow:` line."""
    m = FLOW_RX.search(text or "")
    return m.group(1).lower() if m else None


def task_lint(text):
    """Missing required parts of a task file (refused by mc-spawn)."""
    gaps = []
    if not ACCEPT_RX.search(text or ""):
        gaps.append("'## Acceptance check' section")
    if not task_flow(text):
        gaps.append("'Flow: full|short' line")
    return gaps


def flow_from_files(paths):
    """Flow from the first readable task file in paths; None when no file names one."""
    for p in paths:
        if p and os.path.isfile(p):
            try:
                f = task_flow(open(p, encoding="utf-8", errors="replace").read(200_000))
            except OSError:
                continue
            if f:
                return f
    return None


def done_gate(verified, evidence, flow):
    """Refusal message for a done receipt, or None when it passes."""
    if verified not in DONE_LEVELS:
        return (f"a done receipt needs --verified live|tests (got {verified or 'nothing'}); none/typecheck is not "
                "proof. Verify on the real target first (flow.md), or send failed/blocked.")
    if not [e for e in evidence if e.strip()]:
        return "a done receipt needs at least one --evidence (commit, file, test command, URL, live check output)."
    if flow == "full" and not any(CI_REVIEW_RX.search(e) for e in evidence):
        return ("full flow: a done receipt needs one --evidence for CI or review (pipeline/run URL, PR/MR link, "
                "or text with 'CI' or 'review'). Use --flow short only for small edits without deploy.")
    return None


# Card ux-live-proof-reply (owner pick, UX audit 2026-11-12) & card fm-ux-live-proof-research-scope (2026-11-24):
# Bot-changing UX jobs say done only with "live at <commit> since <time>" from the running build (`mc live`, bot /health
# live). Non-bot report/research/audit UX cards use served-URL live verification instead of a bot commit hash, and
# non-bot code UX cards rely on standard done_gate checks.
LIVE_PROOF_RX = re.compile(r"\blive at [0-9a-f]{7,40} since \S+", re.I)
_TAGS_RX = re.compile(r"(?im)^[ \t]*[-*]?[ \t]*\**tags\**[ \t]*:[ \t]*\**[ \t]*([^\r\n\s][^\r\n]*)$")
_REPO_LINE_RX = re.compile(r"(?im)^[ \t]*[-*]?[ \t]*\**repo\**[ \t]*(?::[ \t]*\**|\*\*[ \t]*:|[ \t]+(?=[~/]))[ \t]*([^\r\n\s][^\r\n]*)")
BOT_REPO_NAME = "omp-discord-bot"
BOT_AREAS = frozenset({"discord", "discord bot", "discord/herdr", "omp-discord-bot", "chief"})
REPORT_ONLY_TAGS = frozenset({"research", "audit", "report", "report-only"})
_NON_REPO_TOKENS = frozenset({"none", "n/a", "na", "-"})

_URL_RX = re.compile(r"https?://[^\s<>\"'`)\]}]+", re.I)
_NON_SERVED_HOSTS = frozenset({
    "discord.com", "discordapp.com", "github.com", "gitlab.com",
    "x.com", "twitter.com", "raw.githubusercontent.com",
})
_NEGATED_CHECK_RX = re.compile(
    r"(?i)(?:\b(?:not|never)\s+(?:served|checked|verified|rendered)\b"
    r"|\b(?:live\s+check|render(?:\s+check)?|served(?:\s+page)?\s+check|check)(?:\s*[:=-]\s*|\s+)(?:failed|broken|error|pending|skipped|todo|not\s+(?:run|done)|[45]\d\d)\b"
    r"|\bmobile\s+render(?:\s+check)?(?:\s*[:=-]\s*|\s+)(?:failed|broken|error|pending|skipped|todo|not\s+(?:run|done)|[45]\d\d)\b"
    r"|\bhttp(?:/[\d.]+)?\s+[45]\d\d\b"
    r"|\bstatus(?:\s+code)?\s*[:=]?\s*[45]\d\d\b)"
)
SERVED_CHECK_RX = re.compile(
    r"(?i)(?:\bhttp(?:/[\d.]+)?\s+200\b"
    r"|\bstatus(?:\s+code)?\s*[:=]?\s*200\b"
    r"|\b200\s+ok\b"
    r"|\bcurl\b[^,\n]*\b200\b"
    r"|\bserved\s+(?:page\s+)?check\b"
    r"|\bmobile\s+render\s+(?:check(?:ed)?|ok|pass(?:ed)?|clean)\b"
    r"|\brender(?:ed|ing)?\s+(?:check(?:ed)?|ok|pass(?:ed)?|clean|at\s+\d+\s*px)\b"
    r"|\blive\s+check\s+(?:ok|pass(?:ed)?|clean)\b"
    r"|\bchecked\s+live\b"
    r"|\b0\s+broken\b)"
)
REPORT_PROOF_REFUSAL = (
    "UX report card: a done receipt needs --verified live and served-URL verification in --evidence "
    "(the served http(s):// report URL plus an HTTP 200 / served page check / render check; "
    "`mc live` is not required for non-bot report cards). Not live yet: send blocked."
)


def _first_task_text(paths):
    """Text of the first readable file in paths (up to 200 KB), or ''."""
    for p in paths or ():
        if p and os.path.isfile(p):
            try:
                return open(p, encoding="utf-8", errors="replace").read(200_000)
            except OSError:
                continue
    return ""


def _norm_tag(raw):
    """Normalize a tag token: strip whitespace/backticks/#, lowercase, '_'/' ' -> '-'."""
    t = str(raw).strip().strip("`").lstrip("#").lower()
    return re.sub(r"[\s_]+", "-", t)


def _card_tags(text, item=None):
    """Normalized lowercase tags from task-file Tags: lines and board item['tags']."""
    tags = set()
    for m in _TAGS_RX.finditer(text or ""):
        for raw in re.split(r"[,\s]+", m.group(1)):
            t = _norm_tag(raw)
            if t:
                tags.add(t)
    if isinstance(item, dict) and isinstance(item.get("tags"), list):
        for raw in item["tags"]:
            if isinstance(raw, str):
                t = _norm_tag(raw)
                if t:
                    tags.add(t)
    return tags


def _task_repos(text):
    """List of (repo_token, inferred_by_autogrind) pairs from explicit Repo: headers."""
    out = []
    for m in _REPO_LINE_RX.finditer(text or ""):
        rest = m.group(1).strip()
        if not rest:
            continue
        tok = rest.split()[0].strip("`\"'*").rstrip(".,);:").strip("`\"'*")
        if not tok or tok.strip().lower() in _NON_REPO_TOKENS:
            continue
        inferred = bool(re.search(r"\(chosen by (?:fm|mc)-autogrind", rest, re.I))
        out.append((tok, inferred))
    return out


def _is_bot_repo(raw):
    """True when a repo path/name/URL targets omp-discord-bot (or its worktrees)."""
    s = (raw or "").strip().lower().rstrip("/")
    if not s:
        return False
    for part in re.split(r"[/\\:]", s):
        seg = part.removesuffix(".git")
        if seg == BOT_REPO_NAME or seg.startswith(BOT_REPO_NAME + "-wt-"):
            return True
    return False


def is_ux_card(card_id, paths, item=None):
    """True for a UX card: id ux-*, or task-file Tags: / board item['tags'] contains ux."""
    if (card_id or "").startswith("ux-"):
        return True
    return "ux" in _card_tags(_first_task_text(paths), item)


def ux_proof_mode(card_id, paths, item=None):
    """Return 'bot' | 'report' | None for the UX live-proof gate."""
    text = _first_task_text(paths)
    tags = _card_tags(text, item)
    if not ((card_id or "").startswith("ux-") or "ux" in tags):
        return None
    risk = str((item or {}).get("risk") or "").strip().lower() if isinstance(item, dict) else ""
    is_report = (risk == "research") or bool(tags & REPORT_ONLY_TAGS)

    repos = _task_repos(text)
    author_repos = [r for r, inferred in repos if not inferred]
    inferred_repos = [r for r, inferred in repos if inferred]

    # Rule 2: author-declared Repo: takes precedence for bot-changing cards; non-bot author Repo: yields to report-only
    # tags/risk or bypasses the Discord bot commit gate.
    if author_repos:
        if any(_is_bot_repo(r) for r in author_repos):
            return "bot"
        return "report" if is_report else None

    # Rule 3: report-only / research / audit UX cards use served-URL verification (overrides autogrind-inferred Repo:).
    if is_report:
        return "report"

    # Rule 4: autogrind-inferred Repo: (when not a report-only card).
    if inferred_repos:
        if any(_is_bot_repo(r) for r in inferred_repos):
            return "bot"
        return None

    # Rule 5: no Repo: line — preserve ux-* fail-closed; non-bot area/stack without Discord tags -> report; else bot.
    if (card_id or "").startswith("ux-"):
        return "bot"
    area = str((item or {}).get("area") or "").strip().lower() if isinstance(item, dict) else ""
    stack = str((item or {}).get("stack") or "").strip().lower() if isinstance(item, dict) else ""
    if (area or stack) and area not in BOT_AREAS and stack not in BOT_AREAS and not (tags & {"discord", BOT_REPO_NAME}):
        return "report"
    return "bot"


def _is_served_url(url):
    """True for an http(s):// URL pointing to a served page (excluding chat, git forge, and social-source hosts)."""
    from urllib.parse import urlparse
    cleaned = (url or "").rstrip(".,;:!?")
    try:
        parsed = urlparse(cleaned)
        host = (parsed.hostname or "").lower().rstrip(".")
    except ValueError:
        return False
    if parsed.scheme.lower() not in ("http", "https") or not host:
        return False
    if any(host == d or host.endswith("." + d) for d in _NON_SERVED_HOSTS):
        return False
    if "/-/" in (parsed.path or ""):
        return False
    return True


def has_served_url_proof(evidence):
    """True when evidence includes a served http(s):// URL and a positive, non-negated live check signal."""
    has_url = any(_is_served_url(u) for e in evidence for u in _URL_RX.findall(e or ""))
    if not has_url:
        return False
    return any(SERVED_CHECK_RX.search(e or "") and not _NEGATED_CHECK_RX.search(e or "") for e in evidence)


def live_proof_gate(verified, evidence, ux):
    """Refusal for a UX done receipt without the live proof, or None.
    ux: False/None/'' (ungated), 'report' (served-URL live check), True/'bot' (running bot commit; fail-closed)."""
    if not ux:
        return None
    if ux == "report":
        if verified != "live" or not has_served_url_proof(evidence):
            return REPORT_PROOF_REFUSAL
        return None
    hits = [m.group(0) for e in evidence for m in [LIVE_PROOF_RX.search(e)] if m]
    if hits:
        running = live_commit()
        if running and not any(running.startswith(h.split()[2].lower()) for h in hits):
            return (f"UX card: the live proof names another commit than the running bot ({running[:7]}); run `mc live` "
                    "after the restart and paste its line.")
        return None
    return ("UX card: a done receipt needs --evidence \"live at <commit> since <time>\" from the running build "
            "(run `mc live` after the restart and paste its line). Not live yet: send blocked.")


def live_commit(url=None):
    """Commit of the running bot (GET /health -> live.commit), or "" when the bot cannot be read."""
    import json, urllib.request
    url = url or os.environ.get("OMP_BOT_HEALTH_URL") or "http://127.0.0.1:47821/health"
    try:
        return ((json.load(urllib.request.urlopen(url, timeout=3)).get("live") or {}).get("commit") or "").lower()
    except Exception:
        return ""


# Card egm-visuals-gate (owner rule 2026-11-14; design docs/designs/egm-visuals-gate.md): a done receipt whose
# evidence names an EGM document (R1) needs a picture: an image file in the evidence (R2 a) or an image the document
# embeds (R3). blocked/failed pass and record pictureMissing. Same rule file and test cases as src/picturegate.ts.
# Fails open: an error is logged and the receipt goes through.
_SPLIT_RX = re.compile(r"[\s`'\"()\[\]<>{}|,]+")
_IMG_RX = re.compile(r"!\[[^\]]*\]\(\s*<?([^)\s>]+)")


def picture_rules_path():
    return os.environ.get("MC_EGM_PICTURE_RULES") or os.path.join(
        os.path.dirname(os.path.realpath(__file__)), "..", "config", "egm-picture.json")


def picture_off_file():
    return os.environ.get("OMP_EGM_PICTURE_OFF_FILE") or os.path.expanduser("~/.config/omp-discord/egm-picture-gate.off")


def picture_log_path():
    return os.environ.get("MC_EGM_PICTURE_LOG") or os.path.expanduser("~/.local/state/mc/egm-picture.log")


def load_picture_rules(path=None):
    """Compiled rules; raises on a missing or bad rule file."""
    import json
    j = json.load(open(path or picture_rules_path(), encoding="utf-8"))
    rules = {}
    for k in ("docNameRe", "docPathRe"):
        v = j.get(k)
        if not isinstance(v, list) or not v or not all(isinstance(x, str) for x in v):
            raise ValueError(f"{k} must be a non-empty string array")
        rules[k] = [re.compile(x) for x in v]
    m = j.get("magic") or {}
    for k in ("png", "jpeg", "gif", "webp"):
        if not isinstance(m.get(k), str) or not re.fullmatch(r"([0-9a-f]{2})+", m[k]):
            raise ValueError(f"magic.{k} must be hex")
    rules["magic"] = {k: bytes.fromhex(m[k]) for k in ("png", "jpeg", "gif", "webp")}
    return rules


def path_tokens(text):
    """Same split and clean-up as pathTokens() in src/picturegate.ts."""
    out = []
    for raw in _SPLIT_RX.split(text or ""):
        t = re.sub(r"^[*_~]+", "", raw)
        t = re.sub(r"[.,;:!?*_~]+$", "", t)
        t = re.sub(r":\d+(-\d+)?$", "", t)
        t = re.sub(r"[.,;:!?]+$", "", t)
        if t:
            out.append(t)
    return out


def find_egm_doc(text, rules):
    """R1: the first path token that names an EGM document, else None."""
    for t in path_tokens(text):
        name = t.split("/")[-1]
        if any(r.search(name) for r in rules["docNameRe"]) or any(r.search(t) for r in rules["docPathRe"]):
            return t
    return None


def is_picture_file(path, rules):
    """R2 (a): a non-empty PNG, JPEG, GIF or WebP file by magic bytes."""
    try:
        if not os.path.isfile(path) or os.path.getsize(path) == 0:
            return False
        with open(path, "rb") as f:
            head = f.read(12)
    except OSError:
        return False
    mg = rules["magic"]
    if head.startswith(mg["png"]) or head.startswith(mg["jpeg"]) or head.startswith(mg["gif"]):
        return True
    return head.startswith(mg["webp"]) and len(head) >= 12 and head[8:12] == b"WEBP"


def _resolve(token, base):
    p = os.path.expanduser(token[7:] if token.startswith("file://") else token)
    return p if os.path.isabs(p) else os.path.join(base, p)


def doc_embeds_picture(doc_path, rules):
    """R3: the document is readable here and embeds ![..](path) to a local image file that passes R2 (a)."""
    try:
        with open(doc_path, encoding="utf-8", errors="replace") as f:
            text = f.read(2_000_000)
    except OSError:
        return False
    base = os.path.dirname(doc_path)
    for m in _IMG_RX.finditer(text):
        src = m.group(1)
        if re.match(r"(?i)^[a-z][a-z0-9+.-]*://", src) and not src.startswith("file://"):
            continue  # remote URLs are no proof
        if is_picture_file(_resolve(src, base), rules):
            return True
    return False


def _picture_log(entry):
    import json, time
    try:
        p = picture_log_path()
        os.makedirs(os.path.dirname(p), exist_ok=True)
        with open(p, "a", encoding="utf-8") as f:
            f.write(json.dumps({"ts": time.strftime("%Y-%m-%dT%H:%M:%S%z"), "route": "receipt", **entry}) + "\n")
    except OSError:
        pass


def picture_refusal(doc):
    """F2."""
    return (f"egm-picture-missing: evidence names {doc} but has no picture. Add an image file as --evidence, or embed "
            "one in the document; or use blocked/failed.")


def egm_picture_check(status, evidence, card=None, cwd=None):
    """None when no evidence names an EGM document (or the gate is off / failed open); else
    {"doc", "picture_missing", "refuse"}: refuse for done without a picture, picture_missing for blocked/failed."""
    try:
        if os.path.exists(picture_off_file()):
            return None
        rules = load_picture_rules()
        base = cwd or os.getcwd()
        doc = None
        for e in evidence:
            doc = find_egm_doc(e, rules)
            if doc:
                break
        if not doc:
            return None
        files = [_resolve(t, base) for e in evidence for t in path_tokens(e)]
        picture = any(is_picture_file(p, rules) for p in files) or doc_embeds_picture(_resolve(doc, base), rules)
        res = {"doc": doc, "picture_missing": not picture and status in ("blocked", "failed"),
               "refuse": not picture and status == "done"}
        _picture_log({"card": card, "doc": doc, "status": status, "picture": picture,
                      "result": "pass" if picture else ("refuse" if res["refuse"] else "miss")})
        return res
    except Exception as e:  # fail open (G7)
        _picture_log({"card": card, "status": status, "result": "error", "error": str(e)[:200]})
        return None
