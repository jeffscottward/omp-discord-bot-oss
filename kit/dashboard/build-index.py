#!/usr/bin/python3
"""Chief dashboard indexer (read-only on items.json).

Writes two files next to the dashboard:
  reports.json  every report under $REPORTS_WEB_DIR/* (index pages, other
                HTML, PDFs, audio/video, status/summary Markdown)
  changes.json  last-change time per item id (content hash without id/blockedBy/blocks)

Run by mc-index.path (items.json changed) and mc-index.timer (every minute).
The id function must match itemIds() in app.js.
Settings (~/.config/omp-discord/kit.env): REPORTS_WEB_DIR, MC_DIR (default $REPORTS_WEB_DIR/chief).
"""
import glob, hashlib, html, json, os, re, tempfile
from collections import defaultdict
from datetime import datetime, timezone

for _k in [k for k in os.environ if k.startswith("FM_")]:  # old-name-ok: jobs from before the rename
    os.environ["MC_" + _k[3:]] = os.environ.pop(_k)


def _kit_env():
    """Read the kit settings file (KEY=VALUE lines; the shell kit scripts read the same file).
    File: $OMP_KIT_ENV, else ~/.config/omp-discord/kit.env. A variable that is already set in the environment wins."""
    path = os.environ.get("OMP_KIT_ENV") or os.path.expanduser("~/.config/omp-discord/kit.env")
    try:
        with open(path, encoding="utf-8") as fh:
            lines = fh.read().splitlines()
    except OSError:
        return
    for line in lines:
        line = line.strip()
        if line.startswith("export "):
            line = line[7:].strip()
        key, sep, val = line.partition("=")
        key, val = key.strip(), val.strip()
        key = "MC_" + key[3:] if key.startswith("FM_") else key  # old-name-ok: a kit.env from before the rename
        if not sep or line.startswith("#") or not key.isidentifier() or key in os.environ:
            continue
        if len(val) >= 2 and val[0] == val[-1] == "'":
            val = val[1:-1]
        else:
            if len(val) >= 2 and val[0] == val[-1] == '"':
                val = val[1:-1]
            val = os.path.expanduser(os.path.expandvars(val))
        os.environ[key] = val


_kit_env()

ROOT = os.environ.get("REPORTS_WEB_DIR") or os.path.expanduser("~/.local/share/omp-discord/reports-web")
HERE = os.environ.get("MC_DIR") or os.path.join(ROOT, "chief")
KINDS = {".pdf": "pdf", ".mp3": "audio", ".m4a": "audio", ".wav": "audio", ".ogg": "audio",
         ".mp4": "video", ".webm": "video", ".html": "html", ".md": "md"}
AUDIO_PRIORITY = {".m4a": 0, ".mp3": 1, ".ogg": 2, ".wav": 3}
VIDEO_EXTS = {".mp4", ".webm"}
GENERIC_MEDIA_STEMS = {"reel", "lesson", "video", "audio", "clip", "media", "output", "final", "sample"}
GENERIC_PDF_NAMES = {"report.pdf", "index.pdf"}
GENERIC_PATH_SEGMENTS = {
    "egm", "review", "egm-review", "plans", "evidence", "chief", "media", "reports", "tasks", "docs", "final",
}
META_TAG_RE = re.compile(r"<meta\b[^>]*>", re.I | re.S)
META_REFRESH_RE = re.compile(r"""\bhttp-equiv\s*=\s*(?:["']?refresh["']?)\b""", re.I)
CRYPTIC_ID_RE = re.compile(r"^[A-Za-z0-9_-]{8,16}$")
MD_KEEP = re.compile(r"(status|summary|report|plan|findings)", re.I)
SKIP_DIRS = {"node_modules", ".git"}
LINK_FIELDS = ("id", "blockedBy", "blocks")
MAX_JSON_BYTES = 2 * 1024 * 1024

def iso(ts):
    return datetime.fromtimestamp(ts, timezone.utc).isoformat(timespec="seconds")


def slug(t):
    s = re.sub(r"[^a-z0-9]+", "-", (t or "").lower()).strip("-")[:48].strip("-")
    return s or "item"


def item_ids(items):
    seen, out = set(), []
    for i in items:
        base = i.get("id") or slug(i.get("t", ""))
        k, n = base, 2
        while k in seen:
            k, n = f"{base}-{n}", n + 1
        seen.add(k)
        out.append(k)
    return out


def content_hash(item):
    core = {k: v for k, v in item.items() if k not in LINK_FIELDS}
    return hashlib.sha1(json.dumps(core, sort_keys=True, ensure_ascii=False).encode()).hexdigest()[:16]


def write_json(path, data):
    fd, tmp = tempfile.mkstemp(dir=os.path.dirname(path), prefix=".tmp-", suffix=".json")
    with os.fdopen(fd, "w") as f:
        json.dump(data, f, ensure_ascii=False, indent=1)
    os.chmod(tmp, 0o644)
    os.replace(tmp, path)


def read_json(path, default=None):
    try:
        with open(path) as f:
            return json.load(f)
    except (OSError, ValueError):
        return default


def _read_text(path, limit=20000):
    try:
        with open(path, encoding="utf-8", errors="replace") as f:
            return f.read(limit)
    except OSError:
        return None


def _read_json_capped(path, max_bytes=MAX_JSON_BYTES):
    try:
        if os.path.getsize(path) > max_bytes:
            return None
        with open(path, encoding="utf-8", errors="replace") as f:
            return json.load(f)
    except (OSError, ValueError):
        return None


def is_redirect_stub(path, size=None):
    """Return True if an HTML file is a meta-refresh redirect to the dashboard or a tiny redirect stub."""
    head = _read_text(path, 4096)
    if not head:
        return False
    if size is None:
        try:
            size = os.path.getsize(path)
        except OSError:
            size = 0
    for m in META_TAG_RE.finditer(head):
        tag = m.group(0)
        if META_REFRESH_RE.search(tag):
            if size < 1024 or re.search(r"/reports/(?:firstmate|chief)/", tag.lower()):
                return True
    return False


def is_internal_probe(rel):
    """Return True for internal test/probe fixtures under chief/."""
    parts = rel.split("/")
    return len(parts) >= 2 and parts[0] in ("firstmate", "chief") and "probe" in parts[-1].lower()


def title_of(path, kind):
    if kind not in ("html", "md"):
        return None
    head = _read_text(path, 20000)
    if not head:
        return None
    if kind == "html":
        m = re.search(r"<title>(.*?)</title>", head, re.S | re.I)
        if not m:
            return None
        text = html.unescape(re.sub(r"\s+", " ", m.group(1)).strip())
        return text or None
    if kind == "md":
        m = re.search(r"^#\s+(.+)$", head, re.M)
        if not m:
            return None
        text = m.group(1).strip()
        return text or None
    return None


def humanize_slug(text):
    """Turn a folder/file slug into a readable title."""
    words = [w for w in re.split(r"[-_\s]+", (text or "").strip()) if w]
    if not words:
        return text or ""
    out = []
    for w in words:
        if len(w) <= 4 and w.isupper():
            out.append(w)
        else:
            out.append(w[0].upper() + w[1:] if len(w) > 1 else w.upper())
    return " ".join(out)


def _is_cryptic_media_stem(stem):
    low = stem.lower()
    if low in GENERIC_MEDIA_STEMS:
        return True
    # e.g. DeBCHBbOXCb (mixed-case IG/YT shortcode) or zgUVAMLCWGk-voice-clean
    head = stem.split("-", 1)[0]
    if CRYPTIC_ID_RE.match(head):
        has_upper = any(c.isupper() for c in head)
        has_lower = any(c.islower() for c in head)
        has_digit = any(c.isdigit() for c in head)
        if (has_upper and has_lower) or (has_digit and (has_upper or has_lower)):
            return True
    return False


def _sibling_html_title(dirpath, root):
    idx = os.path.join(dirpath, "index.html")
    if os.path.isfile(idx) and not is_redirect_stub(idx):
        t = title_of(idx, "html")
        if t:
            return t
    # If inside a media/ subfolder strictly below root, check parent index.html
    if os.path.basename(dirpath).lower() == "media":
        parent = os.path.dirname(dirpath)
        if os.path.abspath(parent) != os.path.abspath(root):
            pidx = os.path.join(parent, "index.html")
            if os.path.isfile(pidx) and not is_redirect_stub(pidx):
                t = title_of(pidx, "html")
                if t:
                    return t
    return None


def _info_json_title(dirpath, stem, files):
    candidates = [f for f in files if f.lower().endswith(".info.json")]
    if not candidates:
        return None
    chosen = None
    exact = f"{stem}.info.json"
    prefix = f"{stem.split('-', 1)[0]}.info.json"
    by_lower = {f.lower(): f for f in candidates}
    if exact.lower() in by_lower:
        chosen = by_lower[exact.lower()]
    elif prefix.lower() in by_lower:
        chosen = by_lower[prefix.lower()]
    elif len(candidates) == 1:
        chosen = candidates[0]
    if not chosen:
        return None
    data = _read_json_capped(os.path.join(dirpath, chosen))
    if not isinstance(data, dict):
        return None
    raw_title = (data.get("title") or data.get("fulltitle") or "").strip()
    uploader = (data.get("uploader") or data.get("channel") or "").strip()
    desc = (data.get("description") or "").strip()
    first_desc = ""
    for line in desc.splitlines():
        line = line.strip()
        if line and not line.startswith("#"):
            first_desc = line[:80].rstrip()
            break
    if raw_title and not re.match(r"^video\s+by\b", raw_title, re.I):
        return raw_title
    if uploader and first_desc:
        return f"{uploader}: {first_desc}"
    if uploader:
        return uploader
    if first_desc:
        return first_desc
    return None


def _transcript_title(dirpath):
    tr = os.path.join(dirpath, "transcript.md")
    if os.path.isfile(tr):
        return title_of(tr, "md")
    return None


def _folder_slug_for(dirpath, root, top):
    rel_dir = os.path.relpath(dirpath, root)
    if rel_dir in (".", ""):
        return top
    parts = [p for p in rel_dir.split(os.sep) if p and p != "."]
    if parts and parts[-1].lower() == "media" and len(parts) >= 2:
        return parts[-2]
    return parts[-1] if parts else top


def _resolve_media_title(dirpath, name, kind, rel, top, root, files, academy_titles):
    stem, ext = os.path.splitext(name)
    parts = rel.split("/")
    # 1. academy-media/<slug>/lesson.{mp4,webm}
    if kind == "video" and len(parts) == 3 and parts[0] == "academy-media" and stem.lower() == "lesson":
        slug_key = parts[1]
        entry = academy_titles.get(slug_key)
        if isinstance(entry, dict) and entry.get("title"):
            return str(entry["title"]).strip()
        return humanize_slug(slug_key)
    # 2. voices/<stem>.<ext> (direct-child Kokoro voice samples)
    if kind == "audio" and len(parts) == 2 and parts[0] == "voices":
        return f"Kokoro voice: {stem}"
    # 3. Generic/cryptic video or audio names
    if _is_cryptic_media_stem(stem):
        sib_html = _sibling_html_title(dirpath, root)
        if sib_html:
            return f"{sib_html} ({'Video' if kind == 'video' else 'Audio'})"
        info_t = _info_json_title(dirpath, stem, files)
        if info_t:
            return info_t
        tr_t = _transcript_title(dirpath)
        if tr_t:
            return tr_t
        return humanize_slug(_folder_slug_for(dirpath, root, top))
    return name


def _resolve_pdf_title(dirpath, name, top, root):
    if name.lower() in GENERIC_PDF_NAMES:
        sib_html = _sibling_html_title(dirpath, root)
        if sib_html:
            return f"{sib_html} (PDF)"
        return f"{humanize_slug(_folder_slug_for(dirpath, root, top))} (PDF)"
    return name


def _topic_for_path(path, group):
    clean = path.rstrip("/")
    parts = [p for p in clean.split("/") if p]
    # Drop filename if path is not a directory index
    dir_parts = parts if path.endswith("/") else parts[:-1]
    for seg in reversed(dir_parts):
        if seg.lower() not in GENERIC_PATH_SEGMENTS:
            return seg
    return dir_parts[-1] if dir_parts else group


def _disambiguate_titles(entries):
    by_title = defaultdict(list)
    for idx, entry in enumerate(entries):
        by_title[entry["title"]].append(idx)
    for title, idxs in by_title.items():
        if len(idxs) < 2:
            continue
        # Pass 1: prefix with topic
        proposed = {}
        for i in idxs:
            topic = _topic_for_path(entries[i]["path"], entries[i]["group"])
            proposed[i] = f"{topic} — {title}"
        # Pass 2: resolve remaining collisions within this group
        counts = defaultdict(list)
        for i, p in proposed.items():
            counts[p].append(i)
        for p, cidxs in counts.items():
            if len(cidxs) < 2:
                continue
            # Try adding stem, then kind, then rel path
            stems = [os.path.splitext(entries[i]["name"])[0] for i in cidxs]
            if len(set(stems)) == len(cidxs):
                for i, st in zip(cidxs, stems):
                    proposed[i] = f"{p} ({st})"
            else:
                kinds = [entries[i]["kind"] for i in cidxs]
                if len(set(kinds)) == len(cidxs):
                    for i, kd in zip(cidxs, kinds):
                        proposed[i] = f"{p} ({kd})"
                else:
                    for i in cidxs:
                        proposed[i] = f"{p} ({entries[i]['path']})"
        for i, new_title in proposed.items():
            entries[i]["title"] = new_title


def build_reports(root=None):
    base_root = root if root is not None else ROOT
    out = []
    if not os.path.isdir(base_root):
        return out
    academy_data = _read_json_capped(os.path.join(base_root, "academy-media", "titles.json"))
    academy_titles = academy_data.get("lessons", {}) if isinstance(academy_data, dict) else {}
    if not isinstance(academy_titles, dict):
        academy_titles = {}

    for top in sorted(os.listdir(base_root)):
        d = os.path.join(base_root, top)
        if not os.path.isdir(d) or top.startswith("."):
            continue
        if os.path.islink(d) and os.path.dirname(os.path.realpath(d)) == os.path.realpath(base_root):
            continue  # a second name of a folder beside it (scripts/mc-host-rename)
        for dirpath, dirnames, files in os.walk(d):
            dirnames[:] = [x for x in dirnames if x not in SKIP_DIRS and not x.startswith(".")]
            if dirpath.count(os.sep) - d.count(os.sep) > 2:
                dirnames[:] = []
                continue

            sorted_files = sorted(files)
            # Precompute non-silent video stems (lowercased) in this directory
            non_silent_videos = set()
            # Precompute winning audio file per exact stem (priority: .m4a > .mp3 > .ogg > .wav)
            best_audio = {}
            for fname in sorted_files:
                if fname.startswith("."):
                    continue
                fstem, fext = os.path.splitext(fname)
                fext_l = fext.lower()
                if fext_l in VIDEO_EXTS and not fstem.lower().endswith(".silent"):
                    non_silent_videos.add(fstem.lower())
                elif fext_l in AUDIO_PRIORITY:
                    prio = AUDIO_PRIORITY[fext_l]
                    prev = best_audio.get(fstem)
                    if prev is None or (prio, fname) < prev:
                        best_audio[fstem] = (prio, fname)
            winning_audios = {fname for _, fname in best_audio.values()}

            for name in sorted_files:
                stem, ext = os.path.splitext(name)
                ext_l = ext.lower()
                kind = KINDS.get(ext_l)
                if not kind or name.startswith("."):
                    continue
                full = os.path.join(dirpath, name)
                rel = os.path.relpath(full, base_root).replace(os.sep, "/")
                if rel in ("chief/index.html", "chief/index.html"):
                    continue  # the dashboard itself
                if is_internal_probe(rel):
                    continue
                if kind == "md" and (not MD_KEEP.search(name) or name.endswith("-task.md")):
                    continue
                if kind == "video" and stem.lower().endswith(".silent"):
                    base_stem = stem[:-len(".silent")].lower()
                    if base_stem in non_silent_videos:
                        continue
                if kind == "audio" and name not in winning_audios:
                    continue
                st = os.stat(full)
                if kind == "html" and is_redirect_stub(full, st.st_size):
                    continue
                path = rel[: -len("index.html")] if name == "index.html" else rel
                if kind in ("video", "audio"):
                    title = _resolve_media_title(dirpath, name, kind, rel, top, base_root, sorted_files, academy_titles)
                elif kind == "pdf":
                    title = _resolve_pdf_title(dirpath, name, top, base_root)
                else:
                    title = title_of(full, kind) or (top if name == "index.html" else name)
                out.append({"path": path, "group": top, "kind": kind, "name": name,
                            "title": title, "size": st.st_size, "mtime": iso(st.st_mtime)})
    _disambiguate_titles(out)
    out.sort(key=lambda r: r["mtime"], reverse=True)
    return out

def snapshots():
    """Older items.json copies (agents copy before editing), oldest first."""
    snaps = []
    for p in glob.glob(os.path.join(HERE, "items.json.*")):
        data = read_json(p)
        if not isinstance(data, dict) or not isinstance(data.get("items"), list):
            continue
        items = data["items"]
        snaps.append((os.stat(p).st_mtime, {k: content_hash(i) for k, i in zip(item_ids(items), items)},
                      {slug(i.get("t", "")): content_hash(i) for i in items}))
    snaps.sort(key=lambda s: s[0])
    return snaps


def seed(iid, item, h, snaps):
    """First sight of an item: estimate its last change from the backups.
    A backup is taken right before an edit, so a change happened just after the
    newest backup whose copy of the item differs."""
    st = slug(item.get("t", ""))
    differs_at, absent = None, False
    for ts, by_id, by_slug in reversed(snaps):
        old = by_id.get(iid) or by_slug.get(st)
        if old != h:
            differs_at, absent = ts, old is None
            break
    if differs_at is not None:
        rec = {"h": h, "at": iso(differs_at), "approx": True}
        if absent:
            rec["new"] = True
        return rec
    return {"h": h, "at": None, "before": iso(snaps[0][0]) if snaps else None, "approx": True}


def build_changes(items):
    path = os.path.join(HERE, "changes.json")
    prev = read_json(path, {}) or {}
    known = prev.get("items", {})
    now = iso(datetime.now(timezone.utc).timestamp())
    snaps = None
    out = {}
    for iid, item in zip(item_ids(items), items):
        h = content_hash(item)
        old = known.get(iid)
        if old and old.get("h") == h:
            out[iid] = old
        elif old:
            out[iid] = {"h": h, "at": now}
        else:
            if snaps is None:
                snaps = snapshots()
            out[iid] = seed(iid, item, h, snaps) if not prev else {"h": h, "at": now, "new": True}
    return {"first": prev.get("first", now), "checked": now, "items": out}


def main():
    data = read_json(os.path.join(HERE, "items.json"))
    reports = build_reports()
    old_reports = read_json(os.path.join(HERE, "reports.json"), {}) or {}
    if old_reports.get("reports") != reports:
        write_json(os.path.join(HERE, "reports.json"), {"built": iso(datetime.now(timezone.utc).timestamp()), "reports": reports})
    if isinstance(data, dict) and isinstance(data.get("items"), list):
        ch = build_changes(data["items"])
        old = read_json(os.path.join(HERE, "changes.json"), {}) or {}
        if old.get("items") != ch["items"]:
            write_json(os.path.join(HERE, "changes.json"), ch)


if __name__ == "__main__":
    main()
