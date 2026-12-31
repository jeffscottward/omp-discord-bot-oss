"""Repo routing, command index, brief/task writer, launch, and confirmation for mc-autogrind (P0-3)."""
import glob
import json
import os
import re
import subprocess
import sys
import time

import mc_boat
import mc_gates
import mc_mac
import mc_repo_route
import mc_stack_repos

from mc_autogrind_text import (
    limits_block,
    strip_self_holds,
)


def _call(deps, name, default_fn, *args, **kwargs):
    """Dispatch intra-module calls through deps so monkeypatches and pure-DI fakes both work."""
    fn = getattr(deps, name, None)
    return fn(*args, **kwargs) if fn is not None else default_fn(*args, deps=deps, **kwargs)


GENERIC_REPO_NAMES = {"docs", "web", "app", "api", "site", "tools", "scripts", "data", "notes", "test", "tests", "src",
                      "lib", "infra", "research", "reports", "trading", "dev", "bot", "server", "client", "core",
                      "config", "home", "work", "skills", "plugins", "templates", "examples", "backup", "archive"}

NO_REPO = "the card and task name no git repo"

# A named rig GitLab repo with no checkout here is a valid target: the card starts on the rig without a worktree and
# never asks the owner for a repo (cards autogrind-route-ci-config-to-rig, autogrind-ciconfig-route).
UNCLONED_GITLAB = "target rig GitLab repo "

def _uncloned_gitlab(raw, spec, remotes, *, deps):
    """The `how` text when the repo value `raw` (parsed to `spec`) is the clone URL of a rig GitLab target, else "". Also
    "" when a checkout here has the same org/repo on another host: which of the two is meant is a question."""
    _, org, name = spec
    if (getattr(deps, "mc_boat", mc_boat).rig_gitlab_target(raw) or "").lower() != f"{org}/{name}":
        return ""
    if any(tuple(r[1:3]) == (org, name) for r in remotes.values()):
        return ""
    return f"{UNCLONED_GITLAB}{org}/{name} is not cloned under ~/Github"

def _uncloned_in_text(c, text, blob, raw, spec, remotes, *, deps):
    """`_uncloned_gitlab` for a `Repo:` value in card or task text (`blob`). "" also when another `Repo:` value names
    anything else, or when the target search reads the value as evidence ("the old card: Repo: x"). Then it stays a
    question, also on a card that asks for the rig."""
    boat, slug = getattr(deps, "mc_boat", mc_boat), f"{spec[1]}/{spec[2]}"
    for val in re.split(r"(?i)\brepo[\s*]*:", blob)[1:]:
        val = re.sub(r"(?i)^[\s*`\"']*(?:rig[- ]gitlab\s+)?", "", val).split("\n")[0]
        first, _, rest = val.partition(" ")
        if (boat.rig_gitlab_target(first.rstrip(",;&+")) or "").lower() != slug:
            return ""
        if re.match(r"(?i)\s*(?:[,;&+]|and\b)\s*\S", first[len(first.rstrip(",;&+")):] + rest):  # "Repo: x, y"
            return ""
    is_target = boat.second_rig_gitlab_project(card=c, task_text=text, repo_remote="", use_host=False, only=slug)
    return _uncloned_gitlab(raw, spec, remotes, deps=deps) if is_target else ""

PARTIAL_WORD = "only a partial word"

REPO_NONE = "explicit Repo: none"

FIND_REPO_STEP = "Find the repo, the current state"

# Lines of write_task_from_card that say nothing about the repo of the work.
OWN_TASK_TEXT = re.compile(r"(?m)^1\. " + FIND_REPO_STEP + r".*|^(?:fm|mc) receipt .*|^Written by (?:fm|mc)-autogrind from the card .*"
                           r"|: left open after card \S+ ended\b")  # the title of an "orphan-pr" card

def repo_index(*, deps):
    """{folder name: repo path} for git repos (a .git FOLDER, so no worktrees) at ~/Github/<x> and ~/Github/<x>/<y>;
    names >= 3 chars, generic names (docs, web ...) left out."""
    pass  # bound via deps
    if deps._REPOS is None:
        deps._REPOS = {}
        for pat in ("*", "*/*"):
            for d in sorted(glob.glob(os.path.join(deps.REPO_ROOT, pat, ".git"))):
                top = os.path.dirname(d)
                name = os.path.basename(top).lower()
                if os.path.isdir(d) and "-wt-" not in name and len(name) >= 3 and name not in GENERIC_REPO_NAMES:
                    deps._REPOS.setdefault(name, top)
    return deps._REPOS

def remote_index(*, deps):
    """{realpath(repo): (host_kind, org, repo)} for all git repos under ~/Github/* and ~/Github/*/* (including short/generic names)."""
    pass  # bound via deps
    if deps._REMOTES is None:
        deps._REMOTES = getattr(deps, "mc_repo_route", mc_repo_route).build_remote_index(deps.REPO_ROOT)
    return deps._REMOTES

def repo_for_word(word, idx, *, deps):
    """The repo a card word names: the exact folder name, else the one repo whose name ends with -<word> or starts with
    <word>- (several: the shortest when it is a prefix of all the others, e.g. surplus -> surplus-funds-recovery)."""
    if word in idx:
        return idx[word]
    if (len(word) < 7 and "-" not in word) or word in GENERIC_REPO_NAMES:
        return None  # short plain words ("title", "bridge") name too many things
    cands = sorted((n for n in idx if n.startswith(word + "-") or ("-" in word and n.endswith("-" + word))), key=len)
    if cands and all(n == cands[0] or n.startswith(cands[0] + "-") for n in cands):
        return idx[cands[0]]
    return None

# Card no-repo-phrase-1125 & fix-overseer-card-repo-routing (2026-12-03): an explicit sentence that names the repo
# to work in (exact folder names only, skips negated clauses and `this/current job's scope is`, fails closed on
# conflicting target phrases). Shared with kit/bin/mc via scripts/mc_repo_route.py.
def explicit_repo_phrase(blob, idx, excluded=None, remotes=None, *, deps):
    """The repo an explicit phrase names ("items live in vertex-research-platform",
    "mc-overseer lives in self-healing-harness/bin/mc-overseer", "scope is market-watch-bot"), or None."""
    return getattr(deps, "mc_repo_route", mc_repo_route).explicit_target_repo(
        blob, idx, excluded=excluded, generic_names=GENERIC_REPO_NAMES, remotes=remotes
    )

def _dedup_card_body(c, text, *, deps):
    """Return `(title, body, full_dedup)` without double-counting embedded task notes or triple-counting titles.

    `write_task_from_card` embeds the card title under `# Task:` and `## Goal`, and embeds `strip_self_holds(c["n"])`
    under `## Context (card note)`. `body` excludes those generated title lines so `explicit_repo_phrase` reads note
    and task text only; `full_dedup` includes the title once plus `body`.
    """
    title = str(c.get("t") or "").strip()
    note_raw = str(c.get("n") or "").strip()
    cid = c.get("id") or None
    # Preserve pre-answer routing context after " ⏪ before: " (Repo: lines, paths, repo names, exclusions)
    # that strip_self_holds(..., is_note=True) truncates for skip/hold checks (review r3 P1).
    if note_raw.startswith("📨 answered") and " ⏪ before: " in note_raw:
        ans_head, before_tail = note_raw.split(" ⏪ before: ", 1)
        head_clean = strip_self_holds(ans_head, is_note=True, card_id=cid).strip()
        tail_clean = strip_self_holds(before_tail, is_note=False, card_id=cid).strip()
    else:
        head_clean = strip_self_holds(note_raw, is_note=True, card_id=cid).strip()
        tail_clean = ""
    note_full = f"{head_clean}\n{tail_clean}" if (head_clean and tail_clean) else (head_clean or tail_clean)
    body_text = text or ""
    if body_text:
        lines = body_text.splitlines()
        out_lines = []
        i = 0
        while i < len(lines):
            ln = lines[i]
            if i < 3 and re.match(r"^\s*#\s*(?:Task|Auto-started)\s*:", ln, re.I):
                i += 1
                continue
            if title and re.match(r"^\s*##\s*Goal\s*$", ln, re.I) and i + 1 < len(lines) and lines[i + 1].strip() == title:
                i += 2
                continue
            out_lines.append(ln)
            i += 1
        body_text = "\n".join(out_lines)
    if note_full:
        if note_full in body_text or (note_raw and note_raw in body_text):
            body = body_text
        elif head_clean and head_clean in body_text:
            body = f"{body_text}\n{tail_clean}" if (tail_clean and tail_clean not in body_text) else body_text
        else:
            # If task text has an older embedded `## Context (card note)` block and c["n"] later grew, strip the old
            # embedded block before appending the current note so earlier note mentions are not counted twice.
            body_stripped = re.sub(
                r"(?ms)^##\s*Context\s*\(card note\)\s*\n.*?(?=^##\s|\Z)",
                "",
                body_text,
            )
            body = (body_stripped + "\n" + note_full) if body_stripped.strip() else note_full
    else:
        body = body_text
    full_dedup = f"{title}\n{body}" if title and body else (title or body)
    return title, body, full_dedup

def base_for(cwd, *, deps):
    """origin/<default branch> when cwd is a git repo (mc-spawn then always makes a worktree), else None."""
    try:
        top = subprocess.run(["git", "-C", cwd, "rev-parse", "--show-toplevel"], capture_output=True, text=True,
                             timeout=10).stdout.strip()
        return deps.SP.default_base(top) if top else None
    except Exception:
        return None

def nested_index(*, deps):
    """{repo path: (parent folder, repo folder)} for every git repo at ~/Github/<x>/<y>, short and generic names included:
    a card names those as a phrase ("Example Org OS" = example-org/os, card example-org-phone-dnc-gap 2026-11-08)."""
    pass  # bound via deps
    if deps._NESTED is None:
        deps._NESTED = {}
        for d in glob.glob(os.path.join(deps.REPO_ROOT, "*", "*", ".git")):
            top = os.path.dirname(d)
            parent, name = os.path.basename(os.path.dirname(top)), os.path.basename(top)
            if os.path.isdir(d) and "-wt-" not in name:
                deps._NESTED[top] = (parent.lower(), name.lower())
    return deps._NESTED

_WORD = r"[a-z][a-z0-9]*(?:-[a-z0-9]+)*"

def command_index(*, deps):
    """{command name: repo path} for the tool commands in ~/.local/bin that are symlinks to a file in a git repo under
    ~/Github (mc-spawn -> tools/omp-discord-bot); built once per process. Card autogrind-cmd-name-routing (2026-11-14).
    Only names with a "-" count: a plain name is an English word too ("um", "longjob"; a future "cleanup"
    link would claim every title with that word). Left out also: names that are a repo folder name (the exact-name
    table counts those for that folder's repo) and commands in a trading repo (a trading repo needs its exact name)."""
    pass  # bound via deps
    if deps._COMMANDS is None:
        deps._COMMANDS = {}
        root = os.path.realpath(deps.REPO_ROOT)
        trading = os.path.join(root, "trading") + os.sep
        repos = _call(deps, "repo_index", repo_index)
        known = {os.path.realpath(t): t for t in set(repos.values()) | set(_call(deps, "nested_index", nested_index))}
        try:
            names = sorted(os.listdir(deps.BIN_DIR))
        except OSError:
            names = []
        for name in names:
            p = os.path.join(deps.BIN_DIR, name)
            if (not os.path.islink(p) or not re.fullmatch(_WORD, name) or "-" not in name or name in GENERIC_REPO_NAMES
                    or name in repos):
                continue
            target = os.path.realpath(p)
            if not os.path.isfile(target):
                continue
            repo_dir = None
            if target.startswith(root + os.sep) and not target.startswith(trading):
                repo_dir = _call(deps, "_git_top", _git_top, os.path.dirname(target))
            else:
                # Card host-code-ci-gate: installed release symlinks (~/.local/share/omp-discord-bot-live/current/...)
                # record their source repo in INSTALLED_REPO at the release root.
                cur = os.path.dirname(target)
                for _ in range(4):
                    marker = os.path.join(cur, "INSTALLED_REPO")
                    if os.path.isfile(marker):
                        try:
                            raw_repo = getattr(deps, "open", open)(marker).read().strip()
                            if raw_repo:
                                cand = os.path.realpath(raw_repo)
                                if cand.startswith(root + os.sep) and not cand.startswith(trading):
                                    repo_dir = cand
                        except OSError:
                            pass
                        break
                    nxt = os.path.dirname(cur)
                    if nxt == cur:
                        break
                    cur = nxt
            top = known.get(os.path.realpath(repo_dir or "/nonexistent"))
            if top:
                deps._COMMANDS[name] = top
    return deps._COMMANDS

# Text that mc itself writes (card autogrind-cmd-name-routing): the label "Auto-started:" of the brief header (the rest
# of that header is the card title), mc-autogrind's task-file line "Written by mc-autogrind ..." and the card note of
# mc-spawn ("mc-spawn: tab <label> (<pane>) in worktree <path> (<branch>)"). A command name in that text says nothing
# about the repo of the work: a trial that matched command names in the whole card text moved 58 cards to
# omp-discord-bot, many by the line "Written by mc-autogrind ..." alone. Words a person writes ("mc set mc-spawn max to
# 40", "(card mc-x)") are not removed: a goldfish review measured that removing them only lost real hits.
MC_OWN_TEXT = re.compile(
    r"Auto-started:\s*"
    r"|Written by (?:fm|mc)-autogrind\b[^\n]*"
    r"|(?:fm|mc)-spawn: tab\b[^\n]*?\(\w+:\w+\) in worktree [~/]\S*(?: \([^)\n]*\))?", re.I)

SPAWN_NOTE = re.compile(r"(?:fm|mc)-spawn: tab\b[^\n]{0,200}?\(\w+:\w+\) in worktree ([~/]\S{0,300})(?: \([^)\n]{0,200}\))?")

def title_commands(title, cmds, *, deps):
    """{repo: mentions} of the tool command names in a card title, after mc's own text and URLs are removed. In a
    path that starts with / or ~/ only the last part counts: ~/.local/bin/mc-spawn is the command,
    ~/.local/state/mc-audit/x is a state folder (card JEV audit judge, 2026-11-14 replay). A command name counts as a
    whole word: not after @ . or - (an @scope/ or a longer name), not before - (mc-spawn-queue)."""
    text = re.sub(r"\b[a-z][a-z0-9+.-]*://\S+", " ", MC_OWN_TEXT.sub(" ", str(title or "")).lower())
    text = re.sub(r"(?<![^\s(\[\"'`])~?/[^\s)\]\"'`]*",
                  lambda m: " " + m.group(0).rstrip(".,;:").rsplit("/", 1)[-1] + " ", text)  # "x/" ends in a folder
    out = {}
    for word in re.findall(r"(?<![\w.@-])" + _WORD + r"(?![\w-])", text):
        if word in cmds:
            out[cmds[word]] = out.get(cmds[word], 0) + 1
    return out

def _phrase(parent, name, *, deps):
    words = [w for w in re.split(r"[-_.\s]+", parent + " " + name) if w]
    return re.compile(r"(?<![\w-])" + r"[-\s/]+".join(map(re.escape, words)) + r"(?![\w-])", re.I)

def _git_top(p, *, deps):
    try:
        top = subprocess.run(["git", "-C", p, "rev-parse", "--show-toplevel"], capture_output=True, text=True,
                             timeout=10).stdout.strip()
    except Exception:
        top = ""
    if not top or "-wt-" in os.path.basename(top) or top in (deps.HOME, deps.REPO_ROOT, os.path.join(deps.HOME, "Github")):
        return ""  # never a worktree folder, ~ or ~/Github (a dotfiles repo at ~ must not count)
    return top

def stack_repo(stack, root_only=False, *, deps):
    """The git repo of the stack catalog's cwd for the stack, else "". root_only: only when that cwd IS the repo's top
    folder (a stack bound to one repo, e.g. vertex -> ~/Github/trading/vertex-research-public), not a folder inside
    one or a container of many (~/Github, ~/Github/tools)."""
    if not stack:
        return ""
    try:
        cat = json.load(getattr(deps, "open", open)(deps.SP.STACKS_FILE))
    except (OSError, ValueError):
        return ""
    for s in (cat.get("stacks") if isinstance(cat, dict) else cat) or []:
        if isinstance(s, dict) and s.get("name") == stack and isinstance(s.get("cwd"), str) and s["cwd"]:
            d = os.path.expanduser(s["cwd"])
            if not os.path.isdir(d) or d in (deps.HOME, os.path.join(deps.HOME, "Github")):
                return ""
            top = _call(deps, "_git_top", _git_top, d)
            if top and root_only and os.path.realpath(top) != os.path.realpath(d):
                return ""
            return top
    return ""

class AmbiguousRepos(str):
    """The "ambiguous: ..." answer of repo_choice. The text shows three repos, `repos` has all of them."""
    repos = ()

def _ambiguous(paths, *, deps):
    paths = sorted(paths)
    why = AmbiguousRepos("ambiguous: " + ", ".join(p.replace(deps.HOME, "~") for p in paths[:3]))
    why.repos = tuple(paths)
    return why

def repo_choice(c, text, stack, idx=None, nested=None, cmds=None, remotes=None, *, deps):
    """(repo, how) for the job's worktree: how = "task" (a Repo: line, else a cwd:/folder: line or a ~/Github repo
    path in the task or card), "stack" (the card's stack is bound to one repo: its catalog cwd is that repo's top
    folder; checked before any word), "named" (the card/task names the repo exactly: its folder name, remote org+host
    spec, or "<parent> <folder>" phrase; the most mentioned one wins; tool command names in the card title add to the
    count), "command" (the same, but the winning repo is named only by a tool command in the title, mc-spawn ->
    omp-discord-bot: started, but no Repo: line is written), "guessed" (only partial words, and only for a repo in
    the card's stack folder ~/Github/<stack>/), "stack" again as the last resort
    (the stack catalog's cwd is inside a git repo). (None, why) when a Repo: line does not resolve, nothing names a
    repo, two repos tie, a remote org/host contradicts local checkouts, or only a partial word points at a repo
    outside the stack folder. Owner rule (AGENTS.md autogrind): an auto-started job runs in a worktree of the repo
    the card names, never in a main checkout or in ~/Github (card autogrind-fixes: example-org-phone-dnc-gap was
    started in ~/Github on 2026-11-08)."""
    title, body, blob = _call(deps, "_dedup_card_body", _dedup_card_body, c, text)
    injected_scope = (idx is not None or nested is not None)
    eff_idx = _call(deps, "repo_index", repo_index) if idx is None else idx
    eff_nested = _call(deps, "nested_index", nested_index) if (nested is None and idx is None) else (nested or {})
    if remotes is None:
        if not injected_scope:
            eff_remotes = _call(deps, "remote_index", remote_index)
        else:
            eff_remotes = getattr(deps, "mc_repo_route", mc_repo_route).remotes_for_paths(list(eff_idx.values()) + list(eff_nested.keys()))
    else:
        eff_remotes = dict(remotes)

    canon_map = {}
    for p in list(eff_idx.values()) + list(eff_nested.keys()):
        if p:
            canon_map.setdefault(getattr(deps, "mc_repo_route", mc_repo_route)._norm(p), p)

    def _canon(p):
        if not p:
            return p
        return canon_map.get(getattr(deps, "mc_repo_route", mc_repo_route)._norm(p), p)

    def _rem_with(extra_paths):
        if not extra_paths or remotes is not None or not injected_scope:
            return eff_remotes
        merged = dict(eff_remotes)
        merged.update(getattr(deps, "mc_repo_route", mc_repo_route).remotes_for_paths(extra_paths))
        return merged

    def folder(raw):  # a file or a not-yet-made subfolder named in a line: its nearest existing folder
        p = os.path.expanduser(raw.rstrip(".,);:"))
        while p and not os.path.isdir(p) and p != os.path.dirname(p):
            p = os.path.dirname(p)
        return p if p and os.path.isdir(p) and p not in (deps.HOME, os.path.join(deps.HOME, "Github")) else ""

    # Card parked-card-trace-autostart (2026-11-26): a card's own `repo` field (mc add --repo, or derived from an
    # other-repo --why-not-fixed text) is the answer, like a Repo: line. A field that is no git repo holds the card.
    if str(c.get("repo") or "").strip():
        raw = str(c["repo"]).strip()
        top = _call(deps, "_git_top", _git_top, folder(raw)) if folder(raw) else ""
        if top:
            return top, "card"
        spec = getattr(deps, "mc_repo_route", mc_repo_route).parse_repo_spec(raw)
        if spec:
            rep, conf = getattr(deps, "mc_repo_route", mc_repo_route).resolve_remote_spec(
                spec[1], spec[2], eff_remotes, idx=eff_idx, host_hint=spec[0], generic_names=GENERIC_REPO_NAMES
            )
            if rep:
                return _canon(rep), "card"
            if conf:
                return None, f"its repo field {raw} is ambiguous across local checkouts"
            uncloned = _uncloned_gitlab(raw, spec, eff_remotes, deps=deps)
            if uncloned:
                return None, uncloned
        return None, f"its repo field {raw} is not a git repo"

    unfenced_blob = re.sub(r"(?s)```.*?```", "", blob)
    # An explicit `Repo:` line is the answer, or nothing is: never swap in a guessed repo (review finding 4). Every
    # Repo: line counts (the first that resolves wins); cwd:/folder:/worktree: lines are only hints.
    repo_lines = [r for r in re.findall(r"(?im)^\s*[-*]?\s*repo\s*:\s*`?([~/][^\s`]+)", unfenced_blob) if "-wt-" not in r]
    for raw in repo_lines:
        top = _call(deps, "_git_top", _git_top, folder(raw)) if folder(raw) else ""
        if top:
            return top, "task"
    if repo_lines:
        return None, f"its Repo: line {repo_lines[0].rstrip('.,);:')} is not a git repo"
    # Card autogrind-rigonly-start-folder: an explicit `Repo: none` (e.g. written by write_task_from_card for
    # rig-files-only jobs) means no git repo — do not fall back to stack_repo() or a passing ~/Github path.
    none_src = re.sub(r"(?s)```.*?```", "", text) if text else str(c.get("n") or "")
    if re.search(r"(?im)^\s*[-*]?\s*repo\s*:\s*`?(?:none|n/a|-)`?(?:\s|$|\(|[,.;)])", none_src):
        return None, REPO_NONE
    if not text and _call(deps, "card_rig_files_only", card_rig_files_only, c):
        return None, REPO_NONE

    # Card fmspawn-wrong-repo-gr-os-1214: start-of-line `Repo: <url|org/repo|[host] repo>` resolves by remote org+host
    # and fails closed with `"its Repo: line ..."` so wrong-org/uncloned specs never fall through to guessing or /tmp.
    sol_remote_hits = set()
    for raw in re.findall(r"(?im)^\s*[-*]?\s*(?:target\s+)?repo\s*:\s*([^\n]+)", unfenced_blob):
        raw_s = raw.strip()
        if not raw_s or raw_s.lstrip("`'\"").startswith(("~/", "/")):
            continue
        spec, contradicted = getattr(deps, "mc_repo_route", mc_repo_route).parse_repo_spec_detail(raw_s)
        if contradicted:
            return None, f"its Repo: line {raw_s} has contradictory host hints"
        if not spec:
            continue
        rep, conf = getattr(deps, "mc_repo_route", mc_repo_route).resolve_remote_spec(
            spec[1], spec[2], eff_remotes, idx=eff_idx, host_hint=spec[0], generic_names=GENERIC_REPO_NAMES
        )
        if conf:
            return None, f"its Repo: line {raw_s} is ambiguous across local checkouts"
        if not rep:
            uncloned = _uncloned_in_text(c, text, unfenced_blob, raw_s, spec, eff_remotes, deps=deps)
            return None, uncloned or f"its Repo: line {raw_s} does not match any local git repo"
        sol_remote_hits.add(_canon(rep))
    if len(sol_remote_hits) == 1:
        return sol_remote_hits.pop(), "task"
    if len(sol_remote_hits) > 1:
        return None, "its Repo: line is ambiguous: " + ", ".join(t.replace(deps.HOME, "~") for t in sorted(sol_remote_hits)[:3])

    def _is_excluded_repo(repo_path, excl_set):
        if not repo_path:
            return False
        rp = os.path.realpath(repo_path)
        if repo_path in excl_set or rp in excl_set:
            return True
        name = os.path.basename(rp).lower()
        r_map = _rem_with([rp])
        excl_found = getattr(deps, "mc_repo_route", mc_repo_route).find_excluded_repos(body, {name: rp}, path_map={rp: rp}, remotes=r_map)
        return rp in excl_found or repo_path in excl_found or rp in {getattr(deps, "mc_repo_route", mc_repo_route)._norm(x) for x in excl_found}

    # Explicit inline `Repo: <org/repo|url|[host] repo>` (e.g. `Follow-up ... Repo: ExampleOrgAltAI/example-org-os.` or
    # `Not fixed (other-repo): Repo: ...`): resolves by org+host before excl_proj/cands/stack_repo and fails closed.
    inline_specs = getattr(deps, "mc_repo_route", mc_repo_route).find_inline_repo_specs(unfenced_blob)
    if inline_specs:
        inline_hits = set()
        for raw_val, spec in inline_specs:
            if spec is None:
                return None, f"unresolved remote repo: {raw_val}"
            hh, org, repo_nm = spec
            rep, conf = getattr(deps, "mc_repo_route", mc_repo_route).resolve_remote_spec(
                org, repo_nm, eff_remotes, idx=eff_idx, host_hint=hh, generic_names=GENERIC_REPO_NAMES
            )
            if conf:
                return None, f"ambiguous: {raw_val} matches multiple local checkouts"
            if not rep:
                uncloned = _uncloned_in_text(c, text, unfenced_blob, raw_val, spec, eff_remotes, deps=deps)
                return None, uncloned or f"unresolved remote repo: {raw_val}"
            c_rep = _canon(rep)
            if not _is_excluded_repo(c_rep, set()):
                inline_hits.add(c_rep)
        if len(inline_hits) == 1:
            return inline_hits.pop(), "named"
        if len(inline_hits) > 1:
            return None, _ambiguous(inline_hits, deps=deps)

    # Card autogrind-route-ci-config-to-rig: a card targeting ci-config or a boat-gitlab.allow-excluded GitLab
    # project routes to that repo (if cloned under ~/Github) rather than a passing ~/Github path, downstream repo,
    # or stack default. Runs after explicit card.repo / Repo: / Repo: none.
    excl_proj = getattr(deps, "mc_boat", mc_boat).rig_only_gitlab_project(card=c, task_text=text, check_remote=False)
    if excl_proj:
        excl_org, excl_name = excl_proj.rsplit("/", 1) if "/" in excl_proj else ("", excl_proj)
        excl_top, excl_conf = getattr(deps, "mc_repo_route", mc_repo_route).resolve_remote_spec(
            excl_org.lower(), excl_name.lower(), eff_remotes, idx=eff_idx, host_hint="gitlab-rig"
        )
        if excl_conf:
            return None, f"ambiguous: {excl_proj} matches multiple local checkouts"
        if excl_top:
            excl_top = _canon(excl_top)
            if not _is_excluded_repo(excl_top, set()):
                return excl_top, "named"
        else:
            sentinel = f"/{excl_name.lower()}"
            if sentinel not in getattr(deps, "mc_repo_route", mc_repo_route).find_excluded_repos(body, {excl_name.lower(): sentinel}, path_map={sentinel: sentinel}):
                return None, f"{UNCLONED_GITLAB}{excl_proj} is not cloned under ~/Github"

    cands = re.findall(r"(?im)^\s*[-*]?\s*(?:cwd|folder|work dir|worktree)\s*:\s*`?([~/][^\s`]+)", blob)
    cands += re.findall(r"(~/Github/[\w.-]+(?:/[\w.-]+)?|/home/[\w.-]+/Github/[\w.-]+(?:/[\w.-]+)?)", blob)
    cand_tops = []
    for raw in cands:
        p = folder(raw)
        if p and "-wt-" not in os.path.basename(p):
            top = _call(deps, "_git_top", _git_top, p)
            if top:
                ntop = os.path.realpath(top)
                if ntop not in cand_tops:
                    cand_tops.append(ntop)
    cand_excluded = set()
    if cand_tops:
        cand_remotes = _rem_with(cand_tops)
        cand_by_name = {}
        for p in cand_tops:
            cand_by_name.setdefault(os.path.basename(p).lower(), []).append(p)
        cand_idx = {k: v[0] for k, v in cand_by_name.items() if len(v) == 1}
        cand_excluded = getattr(deps, "mc_repo_route", mc_repo_route).find_excluded_repos(blob, cand_idx, path_map={p: p for p in cand_tops}, remotes=cand_remotes)
        picked = getattr(deps, "mc_repo_route", mc_repo_route).resolve_multi_repo(blob, cand_tops, remotes=cand_remotes)
        if picked:
            return picked, "task"
        cand_excl_norms = {getattr(deps, "mc_repo_route", mc_repo_route)._norm(x) for x in cand_excluded}
        rem_cands = [p for p in cand_tops if p not in cand_excluded and getattr(deps, "mc_repo_route", mc_repo_route)._norm(p) not in cand_excl_norms]
        if len(rem_cands) > 1:
            return None, _ambiguous(rem_cands, deps=deps)

    # A stack bound to one repo (its catalog cwd is that repo's top folder: vertex and vertex-ui ->
    # ~/Github/trading/vertex-research-public, discord -> omp-discord-bot) runs its cards in that repo, before any
    # word in the card: the vertex card vertex-e2e-browser-fails-1103 ("assistant-chat ... browser") was started in
    # ~/Github/fun/browser-decomp-games by the partial word "browser" (card fmspawn-wrong-repo-vertex-1109, 2026-11-10).
    # Only a stack the card declares (its stack field, else its area): a stack guessed from title keywords ("discord",
    # "vertex", "chart" in a darkfactory or mc-spawn card) must not outrank the repo the card names.
    declared = str(c.get("stack") or "").strip() or deps.SP.stack_of_area(c.get("area"), None)
    if not declared and stack == "vertex" and re.search(r"(^|[^a-z0-9])vertex([^a-z0-9]|$)", str(c.get("t") or "").lower()):
        declared = "vertex"  # owner rule 2026-11-04 (router ruleRoute): a card titled "vertex ..." is vertex work
    top = _call(deps, "stack_repo", stack_repo, stack, root_only=True) if stack and declared == stack else ""
    if top and not _is_excluded_repo(top, cand_excluded):
        return top, "stack"
    # A repo the card names by its folder name ("darkfactory", "title-factory", "omp-discord-bot" ...), remote org/host,
    # or "<parent> <folder>" ("Example Org OS"): the most mentioned one wins, so the job gets a worktree of the right repo.
    nested = eff_nested
    if cmds is None:
        cmds = _call(deps, "command_index", command_index) if idx is None else {}
    exact, partial, idx = {}, {}, eff_idx
    raw_excluded = set(cand_excluded) | getattr(deps, "mc_repo_route", mc_repo_route).find_excluded_repos(body, idx, remotes=eff_remotes)
    excluded_paths = {os.path.realpath(p) for p in raw_excluded if p}

    def _excluded(repo_path):
        return bool(repo_path) and (repo_path in raw_excluded or os.path.realpath(repo_path) in excluded_paths)

    count_blob = getattr(deps, "mc_repo_route", mc_repo_route).strip_negative_spans(blob, idx=idx, remotes=eff_remotes)
    work_blob = count_blob
    remote_conflicts = []
    rejected_specs = []
    bare_peer_ties = set()

    def _mask_spans(s, spans):
        if not spans:
            return s
        chars = list(s)
        for a, b in spans:
            for k in range(max(0, a), min(len(chars), b)):
                chars[k] = " "
        return "".join(chars)

    # Pass 1: Remote URLs (`https://github.com/org/repo`, `gitlab-rig:org/repo`, `git@github.com:org/repo`, ...).
    url_spans = []
    for a, b, u_host, u_org, u_repo in getattr(deps, "mc_repo_route", mc_repo_route).extract_remote_urls(work_blob):
        url_spans.append((a, b))
        raw_url = work_blob[a:b]
        rep, conf = getattr(deps, "mc_repo_route", mc_repo_route).resolve_remote_spec(
            u_org, u_repo, eff_remotes, idx=idx, host_hint=u_host, excluded=excluded_paths, generic_names=GENERIC_REPO_NAMES
        )
        if rep:
            c_rep = _canon(rep)
            if not _excluded(c_rep):
                exact[c_rep] = exact.get(c_rep, 0) + 1
        elif conf:
            remote_conflicts.append(raw_url)
        else:
            raw_l = raw_url.lower()
            is_clone_url = raw_l.endswith(".git") or raw_l.startswith(("git@", "ssh://git@", "gitlab-rig:"))
            if is_clone_url or u_repo in idx or getattr(deps, "mc_repo_route", mc_repo_route).find_remote_peers(u_repo, eff_remotes, idx=idx):
                rejected_specs.append(raw_url)
    work_blob = _mask_spans(work_blob, url_spans)

    # Pass 2: Owner-qualified git slugs (`[host] org/repo [(host)]`, e.g. `ExampleOrgAltAI/example-org-os`, `org/group/ci-config`).
    rem_norm_map, _ = getattr(deps, "mc_repo_route", mc_repo_route)._norm_remotes(eff_remotes) if eff_remotes else ({}, {})
    slug_spans = []
    for m in getattr(deps, "mc_repo_route", mc_repo_route)._ORG_REPO_RE.finditer(work_blob):
        ns_l = m.group("ns").lower()
        repo_slug = m.group("repo").lower()
        ns_first = ns_l.split("/", 1)[0]
        hh, h_ok = getattr(deps, "mc_repo_route", mc_repo_route)._merge_host_hints(m.group("host_hint"), m.group("host_hint_after"))
        if not h_ok:
            slug_spans.append((m.start(), m.end()))
            remote_conflicts.append(m.group(0).strip())
            continue
        # Step 1: exact remote-only lookup (supports <org>/<repo>/<subpath> and 3-level GitLab subgroups).
        if eff_remotes:
            rep, conf, any_excl = getattr(deps, "mc_repo_route", mc_repo_route)._resolve_remote_only_prefix(
                ns_l, repo_slug, eff_remotes, host_hint=hh, excluded=excluded_paths
            )
            if rep:
                c_rep = _canon(rep)
                if not _excluded(c_rep):
                    exact[c_rep] = exact.get(c_rep, 0) + 1
                slug_spans.append((m.start(), m.end()))
                continue
            if conf:
                remote_conflicts.append(m.group(0).strip())
                slug_spans.append((m.start(), m.end()))
                continue
            if any_excl:
                slug_spans.append((m.start(), m.end()))
                continue
        # Step 2 & 3: local subpath or non-namespace directory. Reject & mask when an explicit host hint contradicts
        # `idx[ns_first]`'s known remote host (e.g. `GitHub omp-discord-bot/scripts/foo` on a GitLab-only checkout).
        if ns_first in idx:
            if hh and rem_norm_map:
                spec_first = rem_norm_map.get(getattr(deps, "mc_repo_route", mc_repo_route)._norm(idx[ns_first]))
                if spec_first and not getattr(deps, "mc_repo_route", mc_repo_route).host_matches(hh, spec_first[0]):
                    slug_spans.append((m.start(), m.end()))
                    rejected_specs.append(m.group(0).strip())
            continue
        if ns_first in getattr(deps, "mc_repo_route", mc_repo_route)._NON_NAMESPACE_DIRS:
            continue
        # Step 4: unmatched org — check remote-less idx fallback; reject if known remote contradicts org/host.
        slug_spans.append((m.start(), m.end()))
        rep, conf = getattr(deps, "mc_repo_route", mc_repo_route).resolve_remote_spec(
            ns_l, repo_slug, eff_remotes, idx=idx, host_hint=hh, excluded=excluded_paths, generic_names=GENERIC_REPO_NAMES
        )
        if rep:
            c_rep = _canon(rep)
            if not _excluded(c_rep):
                exact[c_rep] = exact.get(c_rep, 0) + 1
        elif conf:
            remote_conflicts.append(m.group(0).strip())
        elif repo_slug in idx or getattr(deps, "mc_repo_route", mc_repo_route).find_remote_peers(repo_slug, eff_remotes, idx=idx):
            rejected_specs.append(m.group(0).strip())
    work_blob = _mask_spans(work_blob, slug_spans)

    # Pass 3: Host-prefixed/suffixed bare repo names (`GitHub example-org-os`, `GitLab example-org-os`, `example-org-os (GitHub)`).
    hr_spans = []
    for m in getattr(deps, "mc_repo_route", mc_repo_route)._HOST_REPO_RE.finditer(work_blob):
        hh = getattr(deps, "mc_repo_route", mc_repo_route).normalize_host_hint(m.group("h1") or m.group("h2"))
        repo_nm = (m.group("r1") or m.group("r2")).lower()
        if len(repo_nm) < 3 or repo_nm in getattr(deps, "mc_repo_route", mc_repo_route)._PLATFORM_NOUNS or repo_nm in GENERIC_REPO_NAMES:
            continue
        # Only consume spans that name a known repo (by folder or remote); leave prose like `GitHub login` untouched.
        known_peers = getattr(deps, "mc_repo_route", mc_repo_route).find_remote_peers(repo_nm, eff_remotes, idx=idx)
        if not known_peers and repo_nm not in idx:
            continue
        hr_spans.append((m.start(), m.end()))
        rep, conf = getattr(deps, "mc_repo_route", mc_repo_route).resolve_remote_spec(
            "", repo_nm, eff_remotes, idx=idx, host_hint=hh, excluded=excluded_paths, generic_names=GENERIC_REPO_NAMES
        )
        if rep:
            c_rep = _canon(rep)
            if not _excluded(c_rep):
                exact[c_rep] = exact.get(c_rep, 0) + 1
        elif conf:
            remote_conflicts.append(m.group(0).strip())
        else:
            rejected_specs.append(m.group(0).strip())
    work_blob = _mask_spans(work_blob, hr_spans)

    # Pass 4: Bare words & partial words.
    trading = os.path.join(deps.REPO_ROOT, "trading") + os.sep
    remote_repo_names = {
        rr for (_, _, rr) in rem_norm_map.values()
        if len(rr) >= 3 and rr not in GENERIC_REPO_NAMES and rr not in getattr(deps, "mc_repo_route", mc_repo_route)._PLATFORM_NOUNS
    }
    # "@darkfactory/api" is a package scope (vertex-research-public has it too), not a repo name.
    # Reject `.<alnum>` suffixes (e.g. `example-org-title-factory.yml`, `ibkr-monitor.yml`) so filenames do not
    # vote as downstream repo names (card autogrind-route-ci-config-to-rig).
    word_spans = []
    for m_w in re.finditer(r"(?<![\w/.@!-])(?:[a-z][a-z0-9]*|[0-9]+[a-z][a-z0-9]*)(?:[-_.][a-z0-9]+)*(?!(?:[\w-]|\.[a-z0-9]))", work_blob.lower()):
        word = m_w.group(0)
        if word in idx or word in remote_repo_names:
            word_spans.append((m_w.start(), m_w.end()))
            peers = getattr(deps, "mc_repo_route", mc_repo_route).find_remote_peers(word, eff_remotes, idx=idx, excluded=excluded_paths) if eff_remotes else []
            if len(peers) > 1:
                narrowed = getattr(deps, "mc_repo_route", mc_repo_route).disambiguate_by_context(count_blob, peers, eff_remotes)
                if len(narrowed) == 1:
                    c_rep = _canon(narrowed[0])
                    if not _excluded(c_rep):
                        exact[c_rep] = exact.get(c_rep, 0) + 1
                else:
                    peer_set = set()
                    for p in peers:
                        c_rep = _canon(p)
                        if not _excluded(c_rep):
                            exact[c_rep] = exact.get(c_rep, 0) + 1
                            peer_set.add(c_rep)
                    if len(peer_set) > 1:
                        bare_peer_ties.add(frozenset(peer_set))
            elif len(peers) == 1:
                c_rep = _canon(peers[0])
                if not _excluded(c_rep):
                    exact[c_rep] = exact.get(c_rep, 0) + 1
            elif word in idx and (not eff_remotes or getattr(deps, "mc_repo_route", mc_repo_route)._norm(idx[word]) not in rem_norm_map):
                if not _excluded(idx[word]):
                    exact[idx[word]] = exact.get(idx[word], 0) + 1
            continue
        top = _call(deps, "repo_for_word", repo_for_word, word, idx)
        if top and top.startswith(trading):
            top = None  # a trading repo only when the card names it exactly (never by a partial word)
        if top and not _excluded(top):
            partial[top] = partial.get(top, 0) + 1
    work_blob = _mask_spans(work_blob, word_spans)

    # Pass 5: Nested `<parent> <folder>` phrases (e.g. "Example Org OS" -> example-org/os).
    for top, (parent, name) in nested.items():
        if parent in GENERIC_REPO_NAMES or parent == "trading" or _excluded(top):
            continue  # "tools scripts" / "trading api" are common words; those repos need their exact folder name
        n = len(_call(deps, "_phrase", _phrase, parent, name).findall(work_blob))
        if n:
            c_top = _canon(top)
            exact[c_top] = exact.get(c_top, 0) + n
    # A tool command in ~/.local/bin that links into a repo (mc-spawn, mc-autogrind -> omp-discord-bot) names that repo
    # like its folder name does (1 per mention, same table), but only in the card TITLE, after mc's own text is
    # removed: task files and notes mention mc commands in generated lines and in passing (card
    # autogrind-cmd-name-routing). `folders` keeps the hits without them, for the label.
    folders = dict(exact)
    for top, n in _call(deps, "title_commands", title_commands, c.get("t"), cmds).items():
        c_top = _canon(top)
        if not _excluded(c_top):
            exact[c_top] = exact.get(c_top, 0) + n
    home = os.path.join(deps.REPO_ROOT, stack) if stack else ""
    # A partial word ("browser", "chief", "surplus") is a weak signal: it never outweighs a repo the card names
    # exactly, and alone it picks only a repo in the card's own stack folder (~/Github/<stack>/). Card
    # fmspawn-wrong-repo-devops-1114: the devops card browser-tests-offload named oil and omp-discord-bot once each,
    # but "browser" 6 times (old weights 3 per name, 1 per partial word), so it started in fun/browser-decomp-games.
    guess = {t: n for t, n in partial.items() if home and t.startswith(home + os.sep)}

    def winners(hits):  # the repos with the most mentions; a tie goes to the one tied repo in the stack folder
        best = max(hits.values())
        tied = sorted(t for t in hits if hits[t] == best)
        if len(tied) > 1 and home:
            if not any(set(tied) <= pset for pset in bare_peer_ties):
                mine = [t for t in tied if t == home or t.startswith(home + os.sep)]
                tied = mine if len(mine) == 1 else tied  # the one tied repo in the card's stack folder (~/Github/<stack>)
        return tied

    # Card no-repo-phrase-1125 & fix-overseer-card-repo-routing (2026-12-03): an explicit phrase that NAMES the repo
    # to work in — "items live in vertex-research-platform", "mc-overseer lives in self-healing-harness/bin/mc-overseer",
    # "scope is market-watch-bot", "work in darkfactory" — breaks ties AND beats passing mentions whenever multiple
    # repos appear in exact hits. Read from deduplicated note/task body (never the title); fails closed on conflict.
    if len(exact) > 1 or (exact and (remote_conflicts or rejected_specs)):
        named, conflicted = getattr(deps, "mc_repo_route", mc_repo_route)._explicit_target_result(
            body, idx, excluded=excluded_paths, generic_names=GENERIC_REPO_NAMES, remotes=eff_remotes
        )
        if not named and not conflicted and title:
            named, conflicted = getattr(deps, "mc_repo_route", mc_repo_route)._explicit_target_result(
                title, idx, excluded=excluded_paths, generic_names=GENERIC_REPO_NAMES, remotes=eff_remotes
            )
        if named:
            named = _canon(named)
            how = "named" if (not folders or named in folders) else "command"
            return named, how
        if conflicted:
            return None, _ambiguous(exact, deps=deps)

    if remote_conflicts and not exact:
        return None, f"ambiguous: {remote_conflicts[0]} matches multiple local checkouts"
    if rejected_specs and not exact:
        return None, f"unresolved remote repo: {rejected_specs[0]}"

    hits = exact or guess
    if hits:
        tied = winners(hits)
        if len(tied) > 1:
            return None, _ambiguous(tied, deps=deps)
        # "named" = folder names and phrases alone pick this repo; "command" = tool command names in the title decide
        # (alone, or by breaking a tie or outvoting another folder name); "guessed" = partial words only. "command"
        # and "guessed" are not written into the task, so a passing mention or a weak guess is never locked in as a
        # Repo: line.
        if not exact:
            return tied[0], "guessed"
        return tied[0], "named" if folders and winners(folders) == tied else "command"
    top = _call(deps, "stack_repo", stack_repo, stack)
    if top and not _is_excluded_repo(top, excluded_paths):
        return top, "stack"
    if partial:
        word_repo = max(partial, key=lambda t: (partial[t], t)).replace(deps.HOME, "~")
        where = (os.path.join(deps.REPO_ROOT, stack).replace(deps.HOME, "~") + "/") if stack else "a stack folder"
        return None, f"{PARTIAL_WORD} points at {word_repo}, which is outside {where}; a guess there is not used"
    return None, NO_REPO

def stack_defaults(stack, *, deps):
    """({"code": repo, "docs": repo}, {every checkout of them}) from config/stack-default-repos.json. Only a git repo under
    REPO_ROOT counts, so a wrong path in the config keeps the owner ask. The checkouts include the clones of a default:
    the same org/repo on any host, or a slug in the config's `copies`."""
    row = mc_stack_repos.load(getattr(deps, "STACK_REPOS_FILE", None)).get(stack or "", {})
    root, out = os.path.realpath(deps.REPO_ROOT) + os.sep, {}
    for kind in ("code", "docs"):
        raw = row.get(kind) or ""
        p = os.path.realpath(os.path.join(deps.HOME, raw[2:]) if raw.startswith("~/") else raw)
        if raw and p.startswith(root) and os.path.realpath(_call(deps, "_git_top", _git_top, p) or "/") == p:
            out[kind] = p
    if not out:
        return {}, {}
    slugs = {os.path.realpath(p): f"{r[1]}/{r[2]}" for p, r in _call(deps, "remote_index", remote_index).items()}
    checkouts = {d: d for d in out.values()}
    for d in out.values():
        for p, slug in slugs.items():
            if mc_stack_repos.same_project(slug, slugs.get(d), row["copies"]):
                checkouts.setdefault(p, d)
    return out, checkouts

def _names_other_repo(title, blob, stack, own, *, deps):
    """The name of a git repo in the text that is not in `own`, or "": a repo here or in the cached GitHub/GitLab catalog
    of the missing-repo ask. The words of a name can be joined in any way ("title factory", "title_factory.yml",
    "TitleFactory"). A tool command in the title names its repo too. repo_choice drops a name that a sentence excludes,
    and lists only the repos with the most mentions."""
    names, own_names = set(), {" "}  # (name, True when a part of it counts too)
    entries = [(p, n) for n, p in _call(deps, "repo_index", repo_index).items()]
    entries += [(p, r[2]) for p, r in _call(deps, "remote_index", remote_index).items()]
    for path, (parent, name) in _call(deps, "nested_index", nested_index).items():
        entries += [(path, name)] + ([(path, f"{parent} {name}")] if parent not in GENERIC_REPO_NAMES else [])
    # The indexes above stop at ~/Github/<x>/<y>; the stack folder also has repos one level deeper (example-org/tools/*).
    deeper = glob.glob(os.path.join(glob.escape(os.path.join(deps.REPO_ROOT, stack)), "*", "*", ".git"))
    entries += [(d, os.path.basename(d)) for d in map(os.path.dirname, deeper) if "-wt-" not in d]
    for path, name in entries:
        mine = os.path.realpath(path) in own
        (own_names if mine else names).add(name.lower())
    try:
        with open(os.path.join(deps.STATE, "missing-repo-catalog.json"), encoding="utf-8") as f:
            cached = json.load(f)
        names |= {str(e["name"]).lower() for k in ("github", "gitlab", "remote_local") for e in cached.get(k) or []}
    except (AttributeError, KeyError, OSError, TypeError, ValueError):
        pass  # no catalog yet: the repos here still count
    words = re.findall(r"[a-z0-9]+", blob.lower())
    spaced, joined = f" {' '.join(words)} ", "".join(words)
    mine = "".join(f" {' '.join(re.findall(r'[a-z0-9]+', n))} " for n in own_names)
    tokens = set(words)
    # One long word is enough for a repo in the stack folder ("surplus"): repo_choice starts such a card in that repo.
    home, idx = os.path.join(deps.REPO_ROOT, stack) + os.sep, _call(deps, "repo_index", repo_index)
    for top in {_call(deps, "repo_for_word", repo_for_word, w, idx) for w in tokens} - {None}:
        if top.startswith(home) and os.path.realpath(top) not in own:
            return os.path.basename(top)
    for name in sorted(names - own_names, key=lambda n: (len(n), n)):  # a stable answer: the menu shows it
        if name in tokens and len(name) >= 3 and name not in GENERIC_REPO_NAMES:
            return name
        for part in mc_stack_repos.name_parts(name, mine):
            compact = part.replace(" ", "")
            if f" {part} " in spaced or (len(compact) >= 8 and compact in joined):
                return name
    cmds = _call(deps, "title_commands", title_commands, title, _call(deps, "command_index", command_index))
    return next((os.path.basename(p) for p in cmds if os.path.realpath(p) not in own), "")

def _default_slugs(stack, *, deps):
    """({default repo path: org/repo}, the other remotes of these repos in the config)."""
    defaults, _ = _call(deps, "stack_defaults", stack_defaults, stack)
    if not defaults:
        return {}, ()
    slugs = {os.path.realpath(p): f"{r[1]}/{r[2]}" for p, r in _call(deps, "remote_index", remote_index).items()}
    row = mc_stack_repos.load(getattr(deps, "STACK_REPOS_FILE", None)).get(stack, {})
    return {d: slugs[d] for d in defaults.values() if d in slugs}, row.get("copies", ())

def _linked_defaults(c, stack, *, deps):
    """(the default repos of the stack that the card's links are in, the generated link lines that are only such a link). A
    link into a listed copy of the repo counts too."""
    links = [v for k in ("l", "src", "q") for v in deps.links(c.get(k))]
    slugs, copies = _call(deps, "_default_slugs", _default_slugs, stack) if links else ({}, ())
    names, linked = {s.rsplit("/", 1)[-1].lower() for s in slugs.values()}, set()
    plain = set()
    for v in links if slugs else ():
        text, found = mc_stack_repos.plain_links(v, slugs, copies)
        linked |= found
        if text.lower() in names:
            plain.add(v)
    lines = _call(deps, "link_lines", link_lines, c) if plain else []
    return linked, {x for x in lines if x.partition("): ")[2] in plain}

def stack_default(c, text, stack, why, *, deps):
    """(repo, kept): the stack's default repo for a card that repo_choice would ask the owner about, or "" to keep the ask;
    `kept` then says why the default was not used, when the stack has one: the ask and the log show it (owner rule
    2026-12-19, cards fm-autogrind-stack-default-repo and autogrind-stack-default-redesign). It acts on two asks only: the
    card names no repo (or only a partial word), or it ties nothing but default repos of the stack and their clones. Any
    text that can name another repo, or a negative word next to a default's name, keeps the ask. A link of the card into a
    default repo is no such text: that repo is then the answer in place of the code or docs default (owner 2026-12-27)."""
    if c.get("id") in getattr(deps, "REPO_ANSWERED", ()) and stack in mc_stack_repos.always_stacks(getattr(deps, "STACK_REPOS_FILE", None)):
        return "", ""  # as in always_default: an owner answer that is not applied yet wins
    tied = {os.path.realpath(p) for p in getattr(why, "repos", ())}
    # A link into a listed copy that has no checkout here is a link into the default repo.
    _, _, unresolved = str(why).partition("unresolved remote repo: ")
    if unresolved and mc_stack_repos.plain_links(unresolved, *_call(deps, "_default_slugs", _default_slugs, stack))[1] & (
            _call(deps, "_linked_defaults", _linked_defaults, c, stack)[0]):
        why = NO_REPO
    if not tied and why != NO_REPO and not str(why).startswith(PARTIAL_WORD):
        return "", ""
    defaults, checkouts = _call(deps, "stack_defaults", stack_defaults, stack)
    if not defaults:
        listed = stack in mc_stack_repos.load(getattr(deps, "STACK_REPOS_FILE", None))
        return "", "it is not a git repo on this machine" if listed else ""
    if not tied <= set(checkouts):
        return "", ""
    # The links are in the task file that write_task_from_card makes: read them here too, so the answer is the same
    # before and after that file exists.
    title, body, _ = _call(deps, "_dedup_card_body", _dedup_card_body, c, text)
    linked, own = _call(deps, "_linked_defaults", _linked_defaults, c, stack)
    blob = "\n\n".join([text or "", title, body, "## Links", *_call(deps, "link_lines", link_lines, c)])
    blob = "\n".join(x for x in blob.split("\n") if x.strip() not in own)
    blob, refs = mc_stack_repos.plain_links(blob, *_call(deps, "_default_slugs", _default_slugs, stack))
    blob = OWN_TASK_TEXT.sub("", blob).replace(f"(card {c.get('id')})", "")
    # The note of mc-spawn about an earlier job of this card in a worktree of the linked default repo
    trees = tuple(x + "-wt-" for p, d in checkouts.items() if d in linked for x in (p, p.replace(deps.HOME, "~", 1)))
    blob = SPAWN_NOTE.sub(lambda m: " " if m.group(1).startswith(trees) else m.group(0), blob)
    remotes = _call(deps, "remote_index", remote_index)
    hit = mc_stack_repos.names_a_repo(mc_stack_repos.drop_host_words(blob, bool(linked)), {str(r[1]).lower() for r in remotes.values()} | {stack})
    if hit:
        return "", f"the card text \"{hit[:60]}\" can mean another repo"
    names = {os.path.basename(p) for p in checkouts} | {r[2] for p, r in remotes.items() if os.path.realpath(p) in checkouts}
    projects = {checkouts[p] for p in tied}
    if tied and linked != projects and not mc_stack_repos.is_target(title, blob, names):
        return "", "the card text does not say that the work is in it"
    if mc_stack_repos.rules_out(blob, names):
        return "", "the card text can rule it out"
    other = _call(deps, "_names_other_repo", _names_other_repo, title, blob, stack, checkouts)
    if other:
        return "", f"the card text has the name of repo {other[:60]}"
    if len(linked) > 1 or (linked and projects and linked != projects) or (refs and len(projects) > 1):
        return "", "the links and the text of the card point at different default repos of the stack"
    if linked:
        return linked.pop(), ""
    if len(projects) == 1:
        return projects.pop(), ""  # "Write the runbook for example-org-os" names the code repo
    return defaults.get("docs" if mc_stack_repos.docs_only(c) else "code", ""), ""

def _declared_repo(c, text, stack, aliases, *, deps):
    """(repo, how) of the card's `repo` field, else of the first of its `Repo:` values that resolves. Each is read alone, so
    no other text of the card can pick a repo. `aliases` is {default repo: names}: "docs" and an old folder name of a default
    count too. When nothing resolves: (None, why) for `Repo: none` or a named GitLab repo with no checkout here, else (None, "")."""
    choose = getattr(deps, "repo_choice", lambda *a, **kw: repo_choice(*a, deps=deps, **kw))
    blob = _call(deps, "_dedup_card_body", _dedup_card_body, c, text)[2]
    field, repoless = str(c.get("repo") or "").strip(), ""
    remotes = _call(deps, "remote_index", remote_index)
    # "docs" is a repo name, never a subfolder of the folder this program runs in.
    tries = [(field, field)] if field.startswith(("~", "/")) else []
    pr = re.match(r"Finish PR #\d+ \(([\w.-]+)\)", str(c.get("t") or ""))  # written by mc_orphans, not by a person
    named = (mc_stack_repos.repo_values(f"Repo: {field}")[:1] or [field]) if field else []  # cleaned like a Repo: line
    for value in named + mc_stack_repos.repo_values(blob) + ([pr.group(1)] if pr else []):
        value = re.sub(r"(?<![\w:/.@-])((?:[\w.-]+/)?\w[\w.-]*?)\.git(?![\w.-]*\w)", r"\1", value)  # "Org/name.git"; links keep it
        folder = value.split()[0].rstrip(".,);:")
        here = re.fullmatch(r"[\w.-]+/[\w.-]+", folder) and os.path.isdir(os.path.join(deps.REPO_ROOT, folder, ".git"))
        tries += [("", value)] + ([("", os.path.join(deps.REPO_ROOT, folder))] if here else [])  # "example-org/os"
    for own, value in tries:
        repo, how = choose({"id": c.get("id"), **({"repo": own} if own else {})}, "" if own else f"Repo: {value}\n", stack)
        if repo and how in ("card", "task", "named"):
            _, org, name = remotes.get(os.path.realpath(repo), ("", "", ""))
            names = {os.path.basename(repo), "/".join(repo.split(os.sep)[-2:]), name, f"{org}/{name}"}
            if own or value.startswith(("~", "/")) or mc_stack_repos.value_names(value, names):
                return repo, how
        mine = next((d for d, names in aliases.items() if mc_stack_repos.value_names(value, names)), None)
        if mine:
            return mine, "stack-default"
        if how == REPO_NONE or str(how or "").startswith(UNCLONED_GITLAB):
            repoless = repoless or how
    return None, repoless

def always_default(c, text, stack, cwd, how, *, deps):
    """(repo, how) for a card of a stack with "always": true in config/stack-default-repos.json (example-org), else None: the
    normal routing goes on. `cwd` and `how` are the answer of repo_choice. A valid repo field or Repo: line wins, then the
    docs repo for documentation work, then the code repo. (None, why) = start without a repo (`Repo: none`, or a named
    GitLab repo with no checkout here). It never ends in a which-repo ask (owner 2026-12-27 "always assume it's OS unless I
    say something about documentation", card gr-repo-always-os)."""
    row = mc_stack_repos.load(getattr(deps, "STACK_REPOS_FILE", None)).get(stack or "", {})
    if not row.get("always") or c.get("id") in getattr(deps, "REPO_ANSWERED", ()):
        return None  # an owner answer to an earlier which-repo question of this card is not applied yet: it wins
    defaults, checkouts = _call(deps, "stack_defaults", stack_defaults, stack)
    if "code" not in defaults:
        return None  # no checkout of the default repo here: ask as before
    slugs, copies = _call(deps, "_default_slugs", _default_slugs, stack)

    def names(d):
        name = os.path.basename(slugs.get(d, d))
        return {"/".join(d.split(os.sep)[-2:]), slugs.get(d, "")} | {x for x in copies if x.rsplit("/", 1)[-1] == name}

    known = {d: names(d) for d in defaults.values()}
    own = {d: {os.path.basename(d), os.path.basename(slugs.get(d, d))} for d in known}
    aliases = {d: n | own[d] | {f"{stack}/{x}" for x in own[d]} for d, n in known.items()}
    repo, declared = _call(deps, "_declared_repo", _declared_repo, c, text, stack, aliases)
    if repo or declared:
        return repo, declared
    if not text and _call(deps, "card_rig_files_only", card_rig_files_only, c):
        return None, REPO_NONE
    if "docs" not in defaults or defaults["docs"] == defaults["code"]:
        return defaults["code"], "stack-default"
    linked, _ = _call(deps, "_linked_defaults", _linked_defaults, c, stack)
    picked = {checkouts.get(os.path.realpath(cwd))} if cwd else linked
    body = OWN_TASK_TEXT.sub("", _call(deps, "_dedup_card_body", _dedup_card_body, c, text)[1])
    docs = mc_stack_repos.wants_docs(c, body, picked == {defaults["docs"]},
                                     known[defaults["code"]] | (own[defaults["code"]] - {os.path.basename(defaults["code"])}), known[defaults["docs"]])
    return defaults["docs" if docs else "code"], "stack-default"

REPO_REQUIRED_RE = re.compile(r"(?i)\b(?:kb|knowledge[- ]base|example[- ]?org|vertex)\b")

REPO_REQUIRED_STACKS = frozenset({"kb", "example-org", "vertex", "vertex-ui"})

def card_needs_repo(c, text="", stack=None, *, deps):
    """True when a card must have a git repo (matches KB, Example Org, or Vertex by stack or keyword)."""
    st = str(stack or c.get("stack") or c.get("area") or "").strip().lower()
    if st in REPO_REQUIRED_STACKS:
        return True
    blob = f"{c.get('t') or ''}\n{c.get('n') or ''}\n{text or ''}"
    return bool(REPO_REQUIRED_RE.search(blob))

def resolve_run_cwd(c, text, stack, repo_fn=None, *, deps):
    """(cwd, how) for starting a card. Uses repo_choice when a git repo is found, else the stack's default repo when
    the card names no other repo (how = "stack-default", see stack_default; always_default decides for a stack with
    "always": true); falls back to
    (DEFAULT_REPOLESS_CWD, 'repoless') when the task declares `Repo: none`, or when no repo is found
    and the card neither names a broken/unresolved/ambiguous repo nor matches a repo-required keyword/stack.
    Before that last fallback it takes the repo of the job that found the card (how = "found-by", see found_by_repo)."""
    stack = mc_stack_repos.routing_stack(c, stack, getattr(deps, "STACK_REPOS_FILE", None))
    cwd, how = (repo_fn or getattr(deps, "repo_choice", lambda *_a, **_kw: repo_choice(*_a, deps=deps, **_kw)))(c, text, stack)
    always = _call(deps, "always_default", always_default, c, text, stack, cwd, how)
    if always:
        return always if always[0] else (deps.DEFAULT_REPOLESS_CWD, "repoless")
    if cwd and how == "named":  # the name or the link of a listed copy: never start in a second clone of the linked default
        d = _call(deps, "stack_defaults", stack_defaults, stack)[1].get(os.path.realpath(cwd))
        if d and d != os.path.realpath(cwd):
            linked, own = _call(deps, "_linked_defaults", _linked_defaults, c, stack)
            words = "\n\n".join([str(c.get("t") or ""), str(c.get("n") or ""), text or ""])
            words = "\n".join(x for x in words.split("\n") if x.strip() not in own)
            # A negative word next to the name of the default (also in a URL) keeps the clone that the text names.
            mine = {"/".join(d.split(os.sep)[-2:]), _call(deps, "_default_slugs", _default_slugs, stack)[0].get(d, "")}
            if d in linked and not mc_stack_repos.rules_out(re.sub(r"\bhttps?://[^/\s]+/", "", words), mine):
                return d, how
    if cwd:
        return cwd, how
    default, kept = _call(deps, "stack_default", stack_default, c, text, stack, how)
    if default:
        return default, "stack-default"
    if kept:
        how = f"{how}{mc_stack_repos.DEFAULT_KEPT}{kept}"
    if how == REPO_NONE or str(how or "").startswith(UNCLONED_GITLAB):
        return deps.DEFAULT_REPOLESS_CWD, "repoless"
    if (
        str(how or "").startswith(("its repo field", "its Repo: line", "ambiguous:", "unresolved remote repo:"))
        or _call(deps, "card_needs_repo", card_needs_repo, c, text, stack)
    ):
        return None, how
    inherited = _call(deps, "found_by_repo", found_by_repo, c, text)
    if inherited:
        return inherited, FOUND_BY
    return deps.DEFAULT_REPOLESS_CWD, "repoless"

FOUND_BY = "found-by"  # `how` of a start in the repo of the card in the `foundBy` field

# The note of `mc add --why-not-fixed "other-repo: ..."`: the work is NOT in the repo of the job that found it.
_OTHER_REPO_NOTE = re.compile(r"(?i)\bnot fixed (?:on the spot )?\(other-repo\)")

# `Repo: none` anywhere in the text (repo_choice reads it only at the start of a line, and without bold or quotes).
_NO_REPO_NOTE = re.compile(r"(?im)\brepo[ \t*]*:[ \t*`\"']*(?:(?:none|n/a)\b(?! of\b)|-(?=[*`\"']*[ \t]*(?:$|[.,;()])))")
_SLUG = r"([a-z0-9][\w-]*)/([a-z0-9](?:[\w.-]*\w)?)"
_ORG_SLUG = re.compile(r"(?i)(?<![\w/~.@-])" + _SLUG)
_HOST_SLUG = re.compile(r"(?i)(?<![\w.-])(?:www\.)?git(?:hub|lab)\.com/" + _SLUG)  # each page of a repo, also without https://

def _names_unknown_repo(blob, *, deps):
    """True when the text names a repo with no checkout here: by URL, or as <org>/<repo> with the org of a checkout. With
    an org that is not known here, "acme/x" looks the same as a path."""
    route = getattr(deps, "mc_repo_route", mc_repo_route)
    here = {f"{r[1]}/{r[2]}".lower() for r in _call(deps, "remote_index", remote_index).values()}
    orgs = {x.split("/")[0] for x in here}
    slugs = [m.groups() for m in _ORG_SLUG.finditer(blob) if m.group(1).lower() in orgs]
    slugs += [m.groups() for m in _HOST_SLUG.finditer(blob) if m.group(1).lower() not in route._GITHUB_RESERVED_OWNERS]
    named = {"/".join(x).lower().removesuffix(".git") for x in slugs}
    blob = re.sub(r"/-/[^\s`'\"<>()\[\],;]*", "/-/tree", blob)  # one form for each page of a GitLab link
    named |= {f"{u[3]}/{u[4]}" for u in route.extract_remote_urls(blob)}  # also subgroups and the GitLab server on the rig
    return any(x not in here and not any(h.startswith(x + "/") for h in here) for x in named)  # "grp/sub" of "grp/sub/tool"

def found_by_repo(c, text, *, deps):
    """The repo of the job that filed card `c` (its `foundBy` card), or "" (card autogrind-job-inherits-repo). Used only
    in place of the start in /tmp, so when the card names no repo, or only a partial word of one. A job in /tmp cannot
    push: its clone does not exist on the host and no repo is in the scope of the push broker (card
    menu-park-answer-times, 2026-12-28).
    The repo is the `repo` field of the foundBy card, else the newest start of that card in a git repo under ~/Github. The
    first one that is a git repo there decides. "" when that is a trading repo (it needs its exact name in the card), when
    the text rules it out, says `Repo: none` or names a repo that is not here, and for an other-repo follow-up."""
    parent = str(c.get("foundBy") or "").strip()
    if not parent or ":" in parent or parent == c.get("id"):  # "pane:..." = a job without a card
        return ""
    blob = _call(deps, "_dedup_card_body", _dedup_card_body, c, text)[2]
    if _OTHER_REPO_NOTE.search(blob) or _NO_REPO_NOTE.search(blob) or _names_unknown_repo(blob, deps=deps):
        return ""
    folders = [x.get("repo") for x in deps.SP.card_list() if x.get("id") == parent]
    folders += [r.get("worktree") or r.get("cwd") for r in reversed(deps.SP.read_jsonl(deps.SP.SPAWNED)) if r.get("card") == parent]
    root = os.path.realpath(deps.REPO_ROOT) + os.sep
    for raw in dict.fromkeys(str(x) for x in folders if x):
        # mc-spawn makes a worktree next to its repo: <repo>-wt-<slug>. It can be gone already.
        path = os.path.expanduser(re.sub(r"-wt-[^/]*(?:/.*)?$", "", raw))
        top = os.path.realpath(_call(deps, "_git_top", _git_top, path) or "/") if os.path.isdir(path) else "/"
        if not top.startswith(root):
            continue
        route = getattr(deps, "mc_repo_route", mc_repo_route)
        excluded = route.find_excluded_repos(blob, {os.path.basename(top).lower(): top}, path_map={top: top},
                                             remotes=route.remotes_for_paths([top]))
        return "" if top.startswith(root + "trading" + os.sep) or excluded else top
    return ""

def start_folder_note(c, cwd, how, text, stack, *, deps):
    """The brief lines for a job that starts without a repo, or in the repo of its foundBy card; else "". They say what
    the job cannot do there, and how to get a start in the right repo: a receipt. mc-autoclear copies its summary into the
    card note, and repo_choice reads `Repo: <org>/<repo>` there. A job without a repo runs on the rig and sets the `repo`
    field first, because a `Repo: none` in its task wins over the note. A job on Boat cannot set that field.
    No card id in the text: mc_boat reads an id such as "kb-refresh" in a brief as knowledge-base work."""
    say = (f"`mc receipt {c['id']} blocked \"Wrong start folder. Repo: <org>/<repo>\" --until <ISO time 5 minutes from now>`. "
           "mc-autogrind then starts the card again in a worktree of that repo.")
    if how == FOUND_BY:
        return ("The card names no repo. mc-autogrind used the repo of the job that filed the card (its `foundBy` field): "
                f"`{cwd}`. This job can push only to that repo. When the work is in a different repo, do not write the change "
                f"here. Write this receipt with the real repo name, and stop: {say}")
    if how != "repoless":
        return ""
    why = _call(deps, "repo_choice", repo_choice, c, text, stack)[1]
    always = _call(deps, "always_default", always_default, c, text, stack, None, why)  # it decides first, as in resolve_run_cwd
    if str(always[1] if always else why).startswith(UNCLONED_GITLAB):
        return ""  # a named rig GitLab repo with no checkout here: the job prepares that change without a worktree
    no_push = ("⚠️ This job has no repo. It starts in a temporary folder without a worktree, and every push from this job is "
               "refused. Work that needs no commit in a repo goes on as normal. When the work needs a commit in a repo, do not "
               "write the change here. ")
    field = str(c.get("repo") or "none").strip()
    if _call(deps, "repo_choice", repo_choice, {"id": c["id"]}, f"Repo: {field}\n", stack)[1] != REPO_NONE:
        # A new start would end here again, without end: `Repo: none` in a stack with "always": true.
        return (f"{no_push}The `repo` field of the card is `{field}`, and that repo has no checkout on the rig. Ask the "
                f"owner which repo is meant, then write `mc receipt {c['id']} blocked \"No checkout of the repo\" --q <link of "
                "the question>`, and stop.")
    return (f"{no_push}Run `mc field {c['id']} repo <org>/<repo>` with the real repo name, then write this "
            f"receipt, and stop: {say}")

def cwd_for(c, text, stack, idx=None, nested=None, cmds=None, remotes=None, *, deps):
    """The repo the job starts in (a worktree of it), or None: never a main checkout or ~/Github."""
    return _call(deps, "repo_choice", repo_choice, c, text, stack, idx, nested, cmds, remotes=remotes)[0]

# The self-healing harness writes this line in the header of the task of a unit fix card.
_UNKNOWN_REPO = re.compile(r"\A((?:(?!##|```).*\n)*?)Repo: \(unknown: .*")

def _repo_line(repo, *, deps):
    return (f"Repo: {repo.replace(deps.HOME, '~', 1) if repo.startswith(deps.HOME + os.sep) else repo} "
            "(chosen by mc-autogrind; the job works in a worktree of it)")

def known_repo_text(text, repo, how, *, deps):
    """The task text with the chosen repo in place of `Repo: (unknown: find the repo that owns <unit> first)`, so the job
    does not search for it. Only for a stack default: any other choice for such a card is a guess from its words."""
    if how != "stack-default":
        return text
    return _UNKNOWN_REPO.sub(lambda m: m.group(1) + _repo_line(repo, deps=deps), text, count=1)

def write_repo_line(tp, repo, how="", *, deps):
    """Write the repo autogrind chose into the task file (`Repo: ~/Github/...` after the Flow:/title line), so the
    job and later runs read the same repo. (text, wrote); a task that already has a Repo: line is left alone, except for
    the unknown-repo line of the self-healing harness (known_repo_text)."""
    text = getattr(deps, "open", open)(tp, encoding="utf-8", errors="replace").read()
    new = known_repo_text(text, repo, how, deps=deps)
    if new == text:
        if re.search(r"(?im)^\s*[-*]?\s*repo\s*:", text):
            return text, False
        lines = text.split("\n")
        at = next((i + 1 for i, ln in enumerate(lines[:12]) if re.match(r"\s*Flow:", ln)), 1 if lines and lines[0].startswith("#") else 0)
        lines.insert(at, _repo_line(repo, deps=deps))
        new = "\n".join(lines)
    with getattr(deps, "open", open)(tp, "w", encoding="utf-8") as f:
        f.write(new)
    return new, True

def link_lines(c, *, deps):
    out = []
    for k, name in (("src", "Owner request (src)"), ("q", "Open question (q)"), ("l", "Report/PR (l)")):
        for v in deps.links(c.get(k)):
            out.append(f"- {name}: {v}")
    return out

# Card autogrind-host-rig-taskwriter (2026-11-29): a card that needs rig files must not go to a Boat sandbox (no ~/.omp,
# ~/.config or ~/.local of the rig). Card lessons-calendar-checklist-job failed 4 times on Boat: its written task had no
# `Host: rig` and the bare card field host=rig names no rig need, so mc-spawn sent it there (card boat-override-guard).
# Each part of the Host: value below contains a label mc_boat.named_rig_need matches ("rig files", "ssh to the Mac"),
# so mc-spawn keeps the job on the rig. (A card that must change the Mac or a read-only lessons/AGENTS.md path is
# skipped before this: skip_reason isolate-off / host-ro-path; the rig sandbox cannot do those either.)
# ~/Documents is a weak sign: code cards cite reports there as evidence or output (Boat first, owner 2026-11-26), so it
# counts only for a card with no code wording.
RIG_CARD_PATH = re.compile(r"(?<![\w/~.-])(?:~|/home/[\w.-]+)/(?:\.omp|\.config|\.local)(?:/[^\s`'\"<>()\[\],;]*)?")

DOCS_CARD_PATH = re.compile(r"(?<![\w/~.-])(?:~|/home/[\w.-]+)/Documents(?:/[^\s`'\"<>()\[\],;]*)?")

# Code work: a repo path, a code file, or a code verb/noun. Such a card keeps its Repo: line and the normal steps.
CODE_WORDS = mc_gates.CODE_WORDS_RE

_TEXT_APPEND = re.compile(r"\bappend\b|\badd (?:a |an |the |one |these |its )?(?:new )?(?:rules?|lessons?|lines?|entry|entries|notes?)\b", re.I)

_TEXT_TARGET = re.compile(r"\blessons?\b|AGENTS\.md|~/\.config/|\b[\w-]+\.md\b", re.I)

_HOST_RIG_WORDS = ("rig", "omarchy-rig", "local")

def _card_text(c, *, deps):
    """Title + note as the skip rules read them (mc_gates.mac_need_text: no URLs, quotes, receipt lines or text about
    other cards) and without self-hold notices: a report URL or a past receipt names no rig path."""
    note = strip_self_holds(str(c.get("n") or "").strip(), is_note=True, card_id=c.get("id") or None)
    return getattr(deps, "mc_gates", mc_gates).mac_need_text({"t": c.get("t"), "n": note}, include_rigneed=False)

def card_rig_only(c, *, deps):
    """True when card `c` has no code wording (CODE_WORDS): its work is rig files, not a repo."""
    return not CODE_WORDS.search(_call(deps, "_card_text", _card_text, c))

def card_rig_host(c, *, deps):
    """The `Host:` value a task written from card `c` gets, or None.
    Signs: a ~/.omp, ~/.config or ~/.local path, a lessons file (mc_gates.LESSONS_EDIT_RE), a Mac need (mc_gates.MAC_NEED_RE),
    the field host=rig; a ~/Documents path only when the card has no code wording. Value: `rig (<part>; <part>)` with
    parts "rig files: <first 3 paths>" and "ssh to the Mac (both hosts)". A card whose only sign is host=rig gets bare
    `rig`: mc-spawn then reads the card's own rigNeed, or routes it to Boat with a warning (card boat-override-guard).
    A boat-only card (owner "Boat servers ONLY", card boat-only-guard-and-watchdog) never gets one. Cards with a Mac
    need or a read-only edit are skipped before a task is written (skip_reason); their Host line serves a Chief
    start outside the sandbox."""
    if getattr(deps, "mc_boat", mc_boat).card_boat_only(c):
        return None
    blob = _call(deps, "_card_text", _card_text, c)
    found = ["~/.omp/agent/lessons"] if getattr(deps, "mc_gates", mc_gates).LESSONS_EDIT_RE.search(blob) else []
    found += [m.group(0) for m in RIG_CARD_PATH.finditer(blob)]
    if not CODE_WORDS.search(blob):
        found += [m.group(0) for m in DOCS_CARD_PATH.finditer(blob)]
    paths = list(dict.fromkeys(p.rstrip(".:").replace(deps.HOME, "~", 1) for p in found))
    parts = []
    if paths:
        parts.append("rig files: " + ", ".join(paths[:3]) + (", …" if len(paths) > 3 else ""))
    if getattr(deps, "mc_gates", mc_gates).MAC_NEED_RE.search(blob) or getattr(deps, "mc_gates", mc_gates).card_needs_mac({"rigNeed": c.get("rigNeed")}):
        parts.append("ssh to the Mac (both hosts)")
    excl_proj = getattr(deps, "mc_boat", mc_boat).rig_only_gitlab_project(card=c, check_remote=False)
    if excl_proj:
        parts.append(getattr(deps, "mc_boat", mc_boat).rig_only_gitlab_need(excl_proj))
    mc_sync = getattr(deps, "mc_boat", mc_boat).rig_chief_sync_kind(card=c)
    if mc_sync and not (mc_sync == "chief-web-sync" and any(re.search(r"Documents/reports/web/(?:firstmate|chief)", p) for p in paths)):
        parts.append(getattr(deps, "mc_boat", mc_boat).rig_chief_sync_need(mc_sync))
    if parts:
        return "rig (" + "; ".join(parts) + ")"
    return "rig" if str(c.get("host") or "").strip().lower().split("(")[0].strip() in _HOST_RIG_WORDS else None

def card_flow(c, host=None, *, deps):
    """`short` when the card note says `Flow: short`, or for a rig-only card (Host: value, no code wording) that
    appends text (a rule, lesson, line, entry or note) to lessons, AGENTS.md, a Markdown file or ~/.config; else
    `full`."""
    blob = _call(deps, "_card_text", _card_text, c)
    if re.search(r"(?i)\bflow:\s*short\b", blob):
        return "short"
    if host and _call(deps, "card_rig_files_only", card_rig_files_only, c, host) and _TEXT_APPEND.search(blob) and _TEXT_TARGET.search(blob):
        return "short"
    return "full"

def task_preview(c, *, deps):
    """The header lines write_task_from_card would write, for decisions made before the file exists (pick: lane and
    Boat route only; skip rules and the repo choice keep the empty text)."""
    host = _call(deps, "card_rig_host", card_rig_host, c)
    return f"# Task: {c.get('t')} (card {c.get('id')})\nFlow: {_call(deps, "card_flow", card_flow, c, host)}\n" + (f"Host: {host}\n" if host else "")

def card_rig_files_only(c, host=None, *, deps):
    """True when the card's work is rig files only: it orders a rig edit (a lessons file or a home path), its Host: value
    names a rig need (mc_boat.named_rig_need; a bare `rig` routes to Boat, where the stack repo is the target) and the
    card has no code wording. A bot card named by a module plus a home path ("mc_host_gate: allow ~/.local/...") is
    code work: it keeps its Repo: line and the worktree steps."""
    host = _call(deps, "card_rig_host", card_rig_host, c) if host is None else host
    blob = _call(deps, "_card_text", _card_text, c)
    ordered = getattr(deps, "mc_gates", mc_gates).LESSONS_EDIT_RE.search(blob) or getattr(deps, "mc_gates", mc_gates).HOME_EDIT_RE.search(blob)  # it orders a rig edit
    return bool(host) and bool(ordered) and bool(getattr(deps, "mc_boat", mc_boat).named_rig_need(re.sub(r"^\s*\w[\w-]*", "", host, count=1))) \
        and _call(deps, "card_rig_only", card_rig_only, c)

def write_task_from_card(c, *, deps):
    """tasks/<id>-task.md from a clear card (no task file existed). Returns the path.
    A card that needs the rig gets a `Host: rig (...)` line after `Flow:`. A rig-files-only card also gets
    `Repo: none (...)`: run() then writes no stack-default Repo: line (write_repo_line keeps an existing one,
    repo_choice returns (None, "explicit Repo: none") and resolve_run_cwd routes it to DEFAULT_REPOLESS_CWD with
    --no-worktree), and its steps say to edit the target rig files in place."""
    path = os.path.join(deps.MCDIR, "tasks", f"{c['id']}-task.md")
    note = strip_self_holds(str(c.get("n") or "").strip(), is_note=True, card_id=c.get("id") or None)
    host = _call(deps, "card_rig_host", card_rig_host, c)
    rig_only = _call(deps, "card_rig_files_only", card_rig_files_only, c, host)
    body = [f"# Task: {c.get('t')} (card {c['id']})", f"Flow: {_call(deps, "card_flow", card_flow, c, host)}"]
    if host:
        body.append(f"Host: {host}")
    if rig_only:
        body.append("Repo: none (rig files only; the folder the job starts in is only a start folder)")
    body += ["",
             f"Written by mc-autogrind from the card on {time.strftime('%Y-%m-%d')} (no task file existed; owner rule "
             f"2026-11-07: {deps.OWNER_RULE}).", "", "## Goal", str(c.get("t") or ""), "", "## Context (card note)",
             note or "(no note)", ""]
    ln = _call(deps, "link_lines", link_lines, c)
    if ln:
        body += ["## Links", *ln, ""]
    if rig_only:
        body += ["## Steps",
                 "1. Check whether the card is still needed (it may be done already: then say so with evidence).",
                 "2. This card changes files on the rig itself (Host: line above): edit the rig files the card names as "
                 "targets in place on omarchy-rig (files it only cites as sources stay as they are), with a backup next "
                 "to each changed file first (`<file>.bak-<YYYYMMDD>`). The folder the job starts in is only a start "
                 "folder: commit nothing there.",
                 "3. When the card says both hosts or the Mac: that needs a run outside the job sandbox (Chief: "
                 "mc-spawn --isolate off; a sandboxed job writes a blocked receipt instead). There: verify the host first "
                 "(`ssh omarchy-mac hostname`), back up and make the same change, adapted to that machine.",
                 "4. Anything that needs an owner decision or access the rig lacks: one ```ask block in this job's "
                 "channel and a blocked receipt with --q.", ""]
    else:
        body += ["## Steps",
                 f"1. {FIND_REPO_STEP} and whether the card is still needed (it may be done already: "
                 "then say so with evidence).",
                 "2. Do the work in a worktree, with tests; follow ~/Documents/reports/web/chief/flow.md.",
                 "3. Anything that needs an owner decision or access the rig lacks: one ```ask block in this job's "
                 "channel and a blocked receipt with --q.", ""]
    body += ["## Acceptance check",
             "- The card's goal is met and verified (tests or a live check), with evidence (commit, file or URL) in the "
             "receipt.",
             f"mc receipt {c['id']} done|failed|blocked \"<summary>\" --verified live|tests --evidence <commit/file/URL>"
             " --review-rounds <N> --ci-first-pass yes|no|na", ""]
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with getattr(deps, "open", open)(path, "w", encoding="utf-8") as f:
        f.write("\n".join(body))
    return path

def write_brief(c, stack, task, text, boat_fallback=None, pickup=None, open_blockers=None, stale_rescope=None, folder_note="", *, deps):
    """The brief mc-spawn sends: autogrind header (why it started, the card's src/q/l links, hard limits) + the
    original task text. Path: tasks/<id>-autogrind.md."""
    flow = re.search(r"(?im)^\s*Flow:\s*(full|short)\b", text or "")
    head = [f"# Auto-started: {c.get('t')} (card {c['id']})", f"Flow: {flow.group(1) if flow else 'full'}", "",
            f"mc-autogrind started this {c.get('s')} card because the {stack} stack had a free job slot (owner rule "
            f"2026-11-07: {deps.OWNER_RULE}).", f"Task file: `{task}` (full text below).", ""]
    ln = _call(deps, "link_lines", link_lines, c)
    head += (["Card links:", *ln, ""] if ln else ["Card links: none on the card.", ""])
    if getattr(deps, "mc_boat", mc_boat).rig_gitlab_target(c.get("repo")):
        head += [f"Target repo (card repo field): `{c['repo']}` on the rig GitLab. When it has no checkout under ~/Github, "
                 "the job starts without a worktree.", ""]
    if folder_note:  # card autogrind-job-inherits-repo: see start_folder_note
        head += [folder_note, ""]
    if pickup:
        # Card zero-idle-pickup: a resumed blocked job says why it restarts and where the answer is.
        head += [("▶️ Restarting with your answer: the owner answered this card's question after its blocked receipt. "
                  "Read the answer (question link above and this job's channel) and the last receipt "
                  f"(`mc get {c['id']}`), then continue the work." if pickup == "answered" else
                  "▶️ Started by the owner's Start button (trace page). Read the card's question link and last "
                  f"receipt first if it has them (`mc get {c['id']}`), then do the task below." if pickup == "start button" else
                  "▶️ Auto-started from agent-step blocked receipt (owner approval verified). Read the approval link "
                  f"above and the last receipt (`mc get {c['id']}`), then continue the work." if pickup == "agent step" else
                  "▶️ Restarting: time gate passed. Read the last receipt "
                  f"(`mc get {c['id']}`), then continue the work." if pickup == "time gate passed" else
                  "▶️ Restarting: blockers done. Every card this job waited for is done. Read the last receipt "
                  f"(`mc get {c['id']}`), check the blockers' results, then continue the work."), ""]
    if getattr(deps, "mc_gates", mc_gates).gate_auto_approved(c):
        # Card gate-menu-auto-approve: what the approval covers (no gate words here: the risk rules read the brief too).
        head += [f"🤖 Approved without a menu (owner rule 2026-12-23): {c['autoApproved']}. This covers the work the card "
                 "names, not a gated step inside it. Before such a step, and when the card names alternatives and not the "
                 "one to take, post one ask with the cost or target and the real options, and wait for the answer.", ""]
    if open_blockers:
        # Card omp-bot-post-hard-gate-contracts-false-positive: a Start press on a card that waits for other cards.
        head += [f"⚠️ Open blockers: {', '.join(open_blockers)} (not done yet). Run `mc board --stack {stack}` and "
                 "`mc get <blocker>` first; when a blocker's live job owns the same work, do not duplicate its edits.", ""]
    if boat_fallback:
        head += [f"Local rig fallback: running locally (`--boat off`) because {boat_fallback}.", ""]
    if deps.declared_risk(c, text) == "service-deploy":
        head += ["Owner 2026-11-16: no RemoteVPS restart or deploy during market hours (08:30 ET to the close on an NYSE "
                 "trading day). Right before a RemoteVPS deploy/restart run `mc market`: exit 0 = go now (also on weekends and "
                 "NYSE holidays); exit 1 = wait until the time it prints. The Vertex script infra/remotevps/"
                 "restart-when-idle.sh still counts NYSE holidays as trading days: if it refuses (exit 14), never use "
                 "--allow-market-hours (an owner decision); wait and retry after 16:00 ET, or write a blocked receipt "
                 "with --until <that time>.",
                 "Rig `mc-dashboard` deploys (card bwrap-firstmate-front-deploy-host-op): local dashboard deploys "
                 "do not wait on NYSE market hours. Run `mc-dashboard-deploy [<sha>]` (routes mirror-verified "
                 "fast-forward, confined build + v4 parity gate, audited `dist` swap, and host `mc-front.service` "
                 "/ `mc-trailbase.service` restart through the host broker); `systemctl --user "
                 "is-active|status|show|restart mc-front.service|mc-trailbase.service` is also brokered. "
                 "Verify the live dashboard over loopback at `http://127.0.0.1:8791/reports/chief/` (the rig tailnet "
                 "IP stays prohibited inside bwrap).", ""]
    if deps.declared_risk(c, text) == "ingest-install":  # also a task `Risk:` header that raises the card (review m3)
        head += ["Ingest-install sandbox (owner 2026-11-26, card fm-isolate-rig-ingest-profile): this job may read "
                 "~/.config/vertex/openbb.env and openbb-key and run `ssh remotevps` only to install and check the rig "
                 "OpenBB research ingest (run `vertex-openbb-install <sha> [--enable]`, which routes "
                 "infra/openbb/rig/install.sh through the confined host broker; plus vertex-openbb-run, the deployed "
                 "SHA, and the vertex-openbb overdue journal). Never restart, deploy or change anything on RemoteVPS (that is risk "
                 "service-deploy), never copy, print or send the key, and never use it for anything but the ingest.", ""]
    if stale_rescope:
        # Owner standing rule 2026-12-01 (card autogrind-stale-auto-rescope): auto-rescope in the worker brief.
        items = [f"- {f['what']} ({f['evidence']})" for f in stale_rescope]
        head += [
            "🔄 Auto-rescoped stale setup (owner standing rule 2026-12-01): autogrind automatically chose "
            "\"Re-scope to the current setup\" and started this card without asking the owner. Check each outdated "
            "assumption below and adapt the task to the current setup before making changes:",
            *items,
            "",
        ]
    if getattr(deps, "mc_gates", mc_gates).is_example_org(c, text, stack):  # card gr-no-trading-gates
        head += ["Example Org work: turning on real calls, texts or emails to the public is the owner's tap. Build and test it with "
                 "the switch off, then post one ask and wait for his answer.", ""]
    head += [limits_block() + "\nAnything that needs an owner decision, a secret that is not on "
             "the rig or a sign-in: one ```ask block in this job's channel, then "
             f"`mc receipt {c['id']} blocked \"<why>\" --q <url>`.",
             "Never edit a repo's main checkout: work in a git worktree (`<repo>-wt-<slug>` on `ws/<slug>` from "
             "origin/<default branch>; mc-spawn made one when it knew the repo), claim shared files, branches, PRs "
             "and services with `mc claim` first, and check `mc board --stack <stack>` for jobs on the same area "
             "(other auto-started jobs may touch the same thing).", "", "---", ""]
    path = os.path.join(deps.MCDIR, "tasks", f"{c['id']}-autogrind.md")
    with getattr(deps, "open", open)(path, "w", encoding="utf-8") as f:
        f.write("\n".join(head) + (text or ""))
    return path

def label_for(c, *, deps):
    t = re.sub(r"\s+", " ", str(c.get("t") or c.get("id"))).strip()
    t = re.sub(r"^[^:]{0,20}:\s*", "", t) if len(t) > 30 else t
    if len(t) > 29:
        t = t[:29].rsplit(" ", 1)[0].rstrip(" ,.:;-") + "…"
    return "🤖 " + t

def resume_worktree_for(text, *, deps):
    """Return an existing git worktree path from a `Resume-Worktree:` line, or None."""
    m = re.search(r"(?im)^\s*Resume-Worktree:\s*`?([~/][^\s`]+)`?", text or "")
    if not m:
        return None
    p = os.path.expanduser(m.group(1))
    if "-wt-" in os.path.basename(p.rstrip("/")) and os.path.isdir(p) and os.path.isfile(os.path.join(p, ".git")):
        return p
    return None

def launch(c, stack, cwd, brief, dry_run, ws=None, boat=None, model=None, reuse_wt=None, rig_need=None, boat_only=False, repoless=False, mac_overflow=None, *, deps):
    run_cwd = reuse_wt or cwd
    cmd = [sys.executable, os.path.join(deps.HERE, "mc-spawn"), "--label", _call(deps, "label_for", label_for, c), "--cwd", run_cwd, "--task", brief,
           "--card", c["id"], "--stack", stack]
    if model:
        cmd += ["--model", model]  # the Neon lane (card autogrind-dual-model-throughput)
    if ws:
        cmd += ["--workspace", ws]  # the workspace the tab-cap pre-check looked at (card autogrind-launch-refusal-unseen)
    if boat:
        cmd += ["--boat", boat]  # "off" too: mc-spawn's own default is auto
    if rig_need and str(boat or "").lower() == "off":
        cmd += ["--rig-need", rig_need]  # card boat-override-guard: a bare --boat off routes to Boat
    if boat_only:
        cmd += ["--boat-only"]  # card boat-only-guard-and-watchdog: no Boat route = mc-spawn refuses (exit 10), no rig start
    if mac_overflow:
        cmd += ["--mac-overflow", str(mac_overflow)]
    if reuse_wt:
        cmd += ["--no-worktree"]  # preserve existing worktree/branch from 429 requeue
    elif repoless:
        cmd += ["--no-worktree"]  # card autogrind-allow-repoless-cards: repo-less card runs in default cwd
    else:
        base = None if dry_run else _call(deps, "base_for", base_for, cwd)
        if base:
            cmd += ["--base", base]  # a fresh worktree on ws/<slug>, never the shared main checkout
        elif not dry_run:
            return False, f"refused: {cwd} is not a git repo with a default branch (no worktree = no start)"
    if dry_run:
        return True, "dry-run: " + " ".join(cmd[2:])
    if deps.LAUNCHER:
        full = [deps.LAUNCHER] + cmd
    else:
        unit = "mc-autogrind-" + re.sub(r"[^A-Za-z0-9_.-]", "-", c["id"])[:60] + f"-{int(time.time())}"
        full = ["systemd-run", "--user", "--collect", "--quiet", "--unit", unit, "-p", "KillMode=process",
                f"--setenv=PATH={os.environ.get('PATH', '')}", f"--setenv=HOME={deps.HOME}"] + [f"--setenv={k}={os.environ[k]}" for k in ("MC_SPAWN_MAX_TABS", "MC_BOAT_MODE", "MC_BOAT_SNAPSHOT", "MC_BOAT_TYPE", "MC_BOAT_TTL", "MC_BOAT_ENV_MAP", "MC_MAC_OVERFLOW", "MC_MAC_HOST", "MC_MAC_MAX_JOBS", "MC_RIG_OVERFLOW_CAP", "MC_SPAWN_STATE", "MC_CROSS_MODEL_REVIEW", "MC_PROVIDERS_JSON", "MC_NEON_LANE_JSON") if os.environ.get(k)] + cmd
    try:
        p = subprocess.run(full, capture_output=True, text=True, timeout=30)
        return p.returncode == 0, (p.stderr or p.stdout).strip()[:300]
    except Exception as e:
        return False, str(e)[:300]

def write_status(on, rows, skipped, note="", detail=None, *, deps):
    os.makedirs(deps.STATE, exist_ok=True)
    today = deps.today_starts(rows)
    d = {"on": on, "updatedMs": deps.SP._now_ms(), "note": note, "rule": deps.OWNER_RULE,
         "today": {"date": time.strftime("%Y-%m-%d"), "started": len(today),
                   "cards": [{"card": r.get("card"), "stack": r.get("stack"), "tsMs": r.get("tsMs"),
                              "result": r.get("result")} for r in today]},
         "skipped": [{"card": k, "reason": v} for k, v in skipped], "slots": detail or {}}
    tmp = deps.STATUS + ".tmp"
    with getattr(deps, "open", open)(tmp, "w", encoding="utf-8") as f:
        json.dump(d, f, ensure_ascii=False, indent=1)
    os.replace(tmp, deps.STATUS)
    return d

NO_WORK_FREE = 2  # Mac runs without any work that do not count toward maxTries, per card

def history(rows, progress=None, *, deps):
    """(recent, tries) from the ledger: recent[card] = (tsMs, result, detail, refusals in a row) of the card's last row;
    tries[card] counts its launched/started/failed/queued rows. A "refused" row (mc-spawn refused, nothing created) is
    no try (card autogrind-launch-refusal-unseen), except mc-spawn's archived-origin refusal (rc 9): it repeats until a
    person fixes the card's repo, so it counts as a try and maxTries stops it (card fm-spawn-archived-remote-worktree).
    The 4th item counts the card's refused rows since its last other row.
    A start whose Mac job went back to the rig (no usable model there: license or quota) counts for nothing: no
    try and no retry wait (card mac-worker-antigravity-license); the same for a Boat start that found no Claude login
    or no paid time (card boat-out-of-hours-rig-fallback) there, at most NO_WORK_FREE times per card (card boat-claude-login-zero-credentials). A Mac run that ended before its first tool call is no
    try either, at most NO_WORK_FREE times per card, so a card that always fails still reaches the cap."""
    recent, tries = {}, {}
    progress = progress or {}
    mac = getattr(deps, "mc_mac", mc_mac)
    moved, no_work, free = mac.ledger_panes(), mac.ledger_panes(mac.NO_WORK), {}
    not_run, left_boat = mc_boat.moved_panes(), {}
    for r in rows:
        if (r.get("card"), r.get("pane")) in moved:
            continue
        if (r.get("card"), r.get("pane")) in not_run and left_boat.get(r["card"], 0) < NO_WORK_FREE:
            left_boat[r["card"]] = left_boat.get(r["card"], 0) + 1
            continue
        streak = (recent.get(r.get("card")) or (0, None, "", 0))[3] + 1 if r.get("result") == "refused" else 0
        recent[r.get("card")] = (int(r.get("tsMs") or 0), r.get("result"), r.get("detail") or "", streak)
        # Card fm-stuck-states-forensic (c): only starts after the card's last progress count (a done/blocked receipt or
        # an owner answer resets the budget), so a job that reported progress is not "needs a person" after 2 starts.
        if int(r.get("tsMs") or 0) <= int(progress.get(r.get("card")) or 0):
            continue
        if r.get("result") in ("launched", "started", "failed", "queued") or (
                r.get("result") == "refused" and r.get("rc") == deps.SP.EXIT_ARCHIVED):
            if (r.get("card"), r.get("pane")) in no_work and free.get(r["card"], 0) < NO_WORK_FREE:
                free[r["card"]] = free.get(r["card"], 0) + 1
                continue
            tries[r.get("card")] = tries.get(r.get("card"), 0) + 1
    return recent, tries

def progress_ms(cards, receipts_dir=None, receipts=None, *, deps):
    """{card: epoch ms of its last progress}: a done receipt, a non-transient blocked receipt (structured until/window/
    blockedBy, owner q/src, or CI_WAIT), or the owner's answer (`queued`, or `triesFrom` once `mc set <id> planned`
    ended the queued badge: post-review M2). Failed and transient/unstructured blocked receipts are no progress so
    maxTries bounds repeated retries (card autogrind-auto-resume-blocked)."""
    rmap = deps.receipts_map(cards, receipts_dir=receipts_dir) if receipts is None else receipts
    out = {}
    for c in cards:
        cid = c.get("id")
        if not cid or c.get("s") == "done":
            continue
        best = max((int(c.get(k)) for k in ("queued", "triesFrom") if str(c.get(k) or "").isdigit()), default=0)
        rec = (rmap or {}).get(cid)
        if isinstance(rec, dict):
            res = rec.get("result")
            if res == "done" or (res == "blocked" and not deps.is_transient_blocked(rec)):
                ts = deps.receipt_ts_ms(rec)
                u_iso, _ = getattr(deps, "mc_gates", mc_gates).receipt_time_gate(rec) if res == "blocked" else (None, "")
                u_ts = getattr(deps, "mc_gates", mc_gates).until_ts_s(u_iso) if u_iso else None
                # Card blocked-receipt-structured-autoresume: an already-expired time-gate receipt (until <= rec_ts)
                # does not reset tries/recent, preventing immediate re-launch loops.
                if u_iso and u_ts is not None and ts > 0 and u_ts <= ts / 1000.0 and not (
                        str(rec.get("q") or "").strip() or deps.links(rec.get("blockedBy"))):
                    pass
                elif ts:
                    best = max(best, ts)
        if best:
            out[cid] = best
    return out

def refusal_for(row, refused, *, deps):
    """The newest mc-spawn refusal record (refused.jsonl) of the row's card at or after its launch, else None. A row
    with a label (mc-autogrind's own "🤖 ..." tab label) matches only that label, so a manual mc-spawn of the same card
    that mc-spawn refused (e.g. as a duplicate of this start) never marks this start refused."""
    return next((e for e in reversed(refused) if e.get("card") == row.get("card")
                 and int(e.get("tsMs") or 0) >= int(row.get("tsMs") or 0)
                 and (not row.get("label") or e.get("label") == row.get("label"))), None)

def confirm_started(rows, *, deps):
    """A launched start counts as started once spawned.jsonl records a pane for its card after the launch. When mc-spawn
    refused it instead (refused.jsonl, card autogrind-launch-refusal-unseen), the row becomes "refused" on the next run:
    no try, no start for today, a short retry wait. The first spawn after the launch is the row's own one: a Mac job that
    moved to the rig has a second one (card mac-worker-antigravity-license). A row that waited in the queue gets its
    pane when the queue starts it."""
    spawned = deps.SP.read_jsonl(deps.SP.SPAWNED)
    refused = deps.SP.read_jsonl(deps.SP.REFUSED)
    changed = False
    for r in rows:
        if r.get("result") not in ("launched", "queued") or r.get("pane"):
            continue
        hit = next((e for e in spawned if e.get("card") == r.get("card")
                    and int(e.get("tsMs") or 0) >= int(r.get("tsMs") or 0)), None)
        no = None if hit else _call(deps, "refusal_for", refusal_for, r, refused)
        if hit:
            r.update(result="started", pane=hit.get("pane"), tab=hit.get("tab"),
                     **({"channel": hit.get("channel")} if hit.get("channel") else {}))
            changed = True
            deps.log(f"confirmed {r.get('card')}: pane {hit.get('pane')}")
        elif r["result"] == "queued":
            continue
        elif no:
            r.update(result="refused", rc=no.get("rc"), detail=str(no.get("why") or "")[:300])
            changed = True
            deps.log(f"REFUSED {r.get('card')} by mc-spawn (rc {no.get('rc')}): {r['detail']}")
        elif deps.SP._now_ms() - int(r.get("tsMs") or 0) > deps.CONFIRM_S * 1000:
            # Review finding 5: systemd-run exit 0 only means the unit started; mc-spawn may have refused or queued.
            queued = any(q.get("card") == r.get("card") for q in deps.SP.read_jsonl(deps.SP.QUEUE))
            r.update(result="queued" if queued else "failed", detail=(r.get("detail") or "") + " | no pane recorded")
            changed = True
            deps.log(f"unconfirmed {r.get('card')}: no spawn after {deps.CONFIRM_S // 60} min -> {r['result']}")
    if changed:
        deps.SP.write_jsonl(deps.LEDGER, rows)
    return rows

_PURE_EXPORTS = ('GENERIC_REPO_NAMES', '_WORD', 'MC_OWN_TEXT', 'REPO_REQUIRED_RE', 'REPO_REQUIRED_STACKS', 'FOUND_BY', 'RIG_CARD_PATH', 'DOCS_CARD_PATH', 'CODE_WORDS', '_TEXT_APPEND', '_TEXT_TARGET', '_HOST_RIG_WORDS')
_STATEFUL_EXPORTS = ('repo_index', 'remote_index', 'repo_for_word', 'explicit_repo_phrase', '_dedup_card_body', 'base_for', 'nested_index', 'command_index', 'title_commands', '_phrase', '_git_top', 'stack_repo', 'repo_choice', 'stack_defaults', '_default_slugs', '_linked_defaults', '_names_other_repo', 'stack_default', '_declared_repo', 'always_default', 'card_needs_repo', 'resolve_run_cwd', 'found_by_repo', 'start_folder_note', 'cwd_for', 'known_repo_text', 'write_repo_line', 'link_lines', '_card_text', 'card_rig_only', 'card_rig_host', 'card_flow', 'task_preview', 'card_rig_files_only', 'write_task_from_card', 'write_brief', 'label_for', 'resume_worktree_for', 'launch', 'write_status', 'history', 'progress_ms', 'refusal_for', 'confirm_started')
