"""Shared bullet-list formatter for watcher and bot status notifications (card bot-status-msg-bullet-links).

Owner decision 2026-12-01 (FIRSTMATE message 1450000001233125376): status messages must format
as a clean bullet list of clickable links (Discord job channel, concise ⚓ [Card ↗](<url>) link,
optional PR/MR link, and concise reason) with zero duplicate raw card slugs or `⚓ item:` tokens.
"""
from __future__ import annotations

import json
import os
import re
import urllib.parse
from collections.abc import Iterable, Sequence
from typing import Any

HOME = os.path.expanduser("~")
DEFAULT_BOT_CONFIG = os.path.join(HOME, ".config/omp-discord/config.json")
DEFAULT_AGENTS = os.path.join(HOME, ".local/share/omp-discord-bot/agents.json")

SNOWFLAKE_RE = re.compile(r"^\d{17,20}$")
PR_URL_RE = re.compile(r"https://(?:github\.com|gitlab\.[\w.]+|[\w.-]+)/[\w./-]+/(?:pull|merge_requests)/\d+")
GH_PR_RE = re.compile(r"/pull/(\d+)(?:$|[/?#])")
GL_MR_RE = re.compile(r"/merge_requests/(\d+)(?:$|[/?#])")


def _load_json(path: str, default: Any) -> Any:
    try:
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError):
        return default


def is_snowflake(val: Any) -> bool:
    return isinstance(val, str) and bool(SNOWFLAKE_RE.fullmatch(val.strip()))


def dashboard_base_url(cfg_path: str | None = None) -> str:
    """Return normalized FIRSTMATE dashboard base URL (trailing '/'), or '' if unconfigured."""
    if cfg_path is None and "FM_DASHBOARD_URL" in os.environ:
        raw = str(os.environ.get("FM_DASHBOARD_URL") or "").strip()
    else:
        path = (
            cfg_path
            or os.environ.get("FM_BOT_CONFIG")
            or os.environ.get("FM_COORD_BOT_CONFIG")
            or DEFAULT_BOT_CONFIG
        )
        cfg = _load_json(path, {})
        raw = str(cfg.get("dashboardUrl") or "").strip() if isinstance(cfg, dict) else ""
    if not raw:
        return ""
    return raw if raw.endswith("/") else raw + "/"


def card_url(card_id: str, base_url: str | None = None) -> str:
    """Deep-link URL for a tracker card, or '' when dashboardUrl is unconfigured."""
    cid = str(card_id or "").strip()
    if not cid or cid == "-":
        return ""
    base = dashboard_base_url() if base_url is None else str(base_url or "").strip()
    if not base:
        return ""
    if not base.endswith("/"):
        base += "/"
    return f"{base}?item={urllib.parse.quote(cid, safe='')}"


def card_link(card_id: str, label: str = "Card", base_url: str | None = None) -> str:
    """Concise clickable Markdown card link, or inline code fallback when dashboardUrl is absent."""
    cid = str(card_id or "").strip()
    if not cid or cid == "-":
        return ""
    url = card_url(cid, base_url=base_url)
    if url:
        return f"⚓ [{label} ↗](<{url}>)"
    return f"⚓ `{cid}`"


def _normalize_pane_ids(pane_ids: str | Iterable[str] | None) -> list[str]:
    if not pane_ids:
        return []
    raw_items = [pane_ids] if isinstance(pane_ids, str) else list(pane_ids)
    out: list[str] = []
    seen: set[str] = set()
    for item in raw_items:
        for part in re.split(r"[,\s]+", str(item or "").strip()):
            if part and part != "-" and part not in seen:
                seen.add(part)
                out.append(part)
    return out


def job_channel_id(
    pane_ids: str | Iterable[str] = (),
    agents_path: str | None = None,
) -> str | None:
    """Resolve the Discord channel snowflake for the first matching rig pane/tab in agents.json.

    Non-archived entries take priority over archived entries; `machine` defaults to 'rig'
    (matching kit/bin/fm_coord.py).
    """
    targets = _normalize_pane_ids(pane_ids)
    if not targets:
        return None
    path = (
        agents_path
        or os.environ.get("FM_SPAWN_AGENTS")
        or os.environ.get("FM_COORD_AGENTS")
        or DEFAULT_AGENTS
    )
    data = _load_json(path, [])
    entries = data if isinstance(data, list) else (data.get("entries") if isinstance(data, dict) else [])
    if not isinstance(entries, list):
        return None
    rig_entries = [
        e
        for e in entries
        if isinstance(e, dict)
        and e.get("machine", "rig") == "rig"
        and is_snowflake(e.get("channelId"))
    ]
    for include_archived in (False, True):
        for pid in targets:
            for e in rig_entries:
                if not include_archived and e.get("archived"):
                    continue
                if pid in (e.get("paneId"), e.get("tabId")):
                    return str(e["channelId"]).strip()
    return None


def extract_spawned_target(stdout: str | None) -> tuple[str | None, str | None, str | None]:
    """Parse (pane_id, tab_id, channel_id) from fm-spawn JSON stdout, returning Nones if absent."""
    if not stdout:
        return None, None, None
    candidates = [ln.strip() for ln in str(stdout).splitlines() if ln.strip().startswith("{")]
    candidates.reverse()
    raw_stripped = str(stdout).strip()
    if raw_stripped.startswith("{") and raw_stripped not in candidates:
        candidates.append(raw_stripped)
    for blob in candidates:
        try:
            obj = json.loads(blob)
        except ValueError:
            continue
        if not isinstance(obj, dict):
            continue
        pane = str(obj.get("pane") or "").strip() or None
        tab = str(obj.get("tab") or "").strip() or None
        ch_raw = str(obj.get("channel") or obj.get("channelId") or "").strip()
        ch = ch_raw if is_snowflake(ch_raw) else None
        if pane or tab or ch:
            return pane, tab, ch
    return None, None, None


def extract_pr_urls(text: Any) -> list[str]:
    """Extract unique GitHub PR and GitLab MR URLs from card link text, preserving order."""
    out: list[str] = []
    seen: set[str] = set()
    for url in PR_URL_RE.findall(str(text or "")):
        if url not in seen:
            seen.add(url)
            out.append(url)
    return out


def format_pr_link(url: str, note: str | None = None) -> str:
    """Format a single PR or MR URL as a concise clickable Markdown link."""
    u = str(url or "").strip()
    if not u:
        return ""
    m_gh = GH_PR_RE.search(u)
    m_gl = GL_MR_RE.search(u)
    if m_gh:
        label = f"PR #{m_gh.group(1)} ↗"
    elif m_gl:
        label = f"MR !{m_gl.group(1)} ↗"
    else:
        label = "PR ↗"
    link = f"[{label}](<{u}>)"
    clean_note = str(note or "").strip()
    return f"{link} ({clean_note})" if clean_note else link


def pr_links(prs: str | Sequence[Any] = ()) -> list[str]:
    """Format PR URLs or (url, status_or_tuple) pairs into clickable Markdown links."""
    if isinstance(prs, str):
        prs = (prs,)
    out: list[str] = []
    for item in prs or ():
        if isinstance(item, str):
            rendered = format_pr_link(item)
        elif isinstance(item, (tuple, list)) and len(item) >= 2:
            url, meta = str(item[0] or ""), item[1]
            if isinstance(meta, (tuple, list)) and meta:
                st = str(meta[0] or "").strip()
                note = f"CI {st}" if st and st != "none" else ""
            else:
                note = str(meta or "").strip()
            rendered = format_pr_link(url, note)
        else:
            rendered = ""
        if rendered:
            out.append(rendered)
    return out


def format_status_message(
    header: str,
    *,
    card_id: str | None = None,
    card_ids: Sequence[str] = (),
    channel_id: str | None = None,
    channel_ids: Sequence[str] = (),
    pane_id: str | None = None,
    prs: Sequence[Any] = (),
    reason: str | None = None,
    extra_bullets: Sequence[str] = (),
    base_url: str | None = None,
) -> str:
    """Build a clean bullet-list Discord status alert with clickable Job, Card, PR, and Reason lines."""
    lines: list[str] = [str(header).strip()]

    chs: list[str] = []
    for c in ([channel_id] if channel_id else []) + list(channel_ids or ()):
        cs = str(c or "").strip()
        if is_snowflake(cs) and cs not in chs:
            chs.append(cs)
    if len(chs) == 1:
        lines.append(f"- 💬 **Job:** <#{chs[0]}>")
    elif len(chs) > 1:
        lines.append(f"- 💬 **Jobs:** {' · '.join(f'<#{c}>' for c in chs)}")
    elif pane_id and str(pane_id).strip() and str(pane_id).strip() != "-":
        lines.append(f"- 💬 **Job:** pane `{str(pane_id).strip()}`")

    cids: list[str] = []
    for c in ([card_id] if card_id else []) + list(card_ids or ()):
        cs = str(c or "").strip()
        if cs and cs != "-" and cs not in cids:
            cids.append(cs)
    if len(cids) == 1:
        lines.append(f"- **Card:** {card_link(cids[0], label='Card', base_url=base_url)}")
    elif len(cids) > 1:
        links = " · ".join(card_link(c, label=c, base_url=base_url) for c in cids)
        lines.append(f"- **Cards:** {links}")

    pl = pr_links(prs)
    if pl:
        lines.append(f"- 🔀 **PR:** {' · '.join(pl)}")

    for b in extra_bullets or ():
        bs = str(b or "").strip()
        if bs:
            lines.append(bs if bs.startswith("- ") else f"- {bs}")

    rs = str(reason or "").strip()
    if rs:
        lines.append(f"- 📝 **Reason:** {rs}")

    return "\n".join(lines)
