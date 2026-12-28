"""Unit and integration tests for scripts/fm_missing_repo.py (card autogrind-missing-repo-ask).

Covers:
1. Repo discovery across local (`~/Github/*` + `~/Github/*/*`), GitHub (user + `ExampleOrgAI`), and local GitLab.
2. Catalog deduplication, caching, and resilience when GitHub or local GitLab is unavailable.
3. Deterministic candidate ranking (exact paths/slugs, titles, phrases, descriptions, stack/org affinity, local tie-break).
4. Ask menu generation (local/GitHub/GitLab options, "Create new private repo", Other, gate="owner-fact", re-prompt prefix).
5. Never leaving missing-repo cards floating (immediate ask, slot/budget-wait detection, live-menu dedupe, re-prompt on
   expired/closed/unresolved menus, post-failure backoff, rollback on fm error).
6. Applying owner answers (local pick, GitHub clone, GitLab clone, create-new private repo + empty-repo bootstrap,
   Other free-text replies, ignoring bot auto-answers, path/slug safety checks).
7. Integration with scripts/fm-unblock (`heal_missing_repos`) and scripts/fm-autogrind (`resolve_run_cwd`).
"""
from __future__ import annotations

import importlib.machinery
import importlib.util
import io
import json
import os
import subprocess
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import fm_missing_repo as MR  # noqa: E402


def _make_git_repo(path: str, remote_url: str = "", commit: bool = True) -> str:
    os.makedirs(path, exist_ok=True)
    subprocess.run(["git", "init", "-q", path], check=True)
    subprocess.run(["git", "-C", path, "config", "user.name", "Test"], check=True)
    subprocess.run(["git", "-C", path, "config", "user.email", "test@example.com"], check=True)
    if remote_url:
        subprocess.run(["git", "-C", path, "remote", "add", "origin", remote_url], check=True)
    if commit:
        with open(os.path.join(path, "README.md"), "w", encoding="utf-8") as f:
            f.write("# test\n")
        subprocess.run(["git", "-C", path, "add", "README.md"], check=True)
        subprocess.run(["git", "-C", path, "commit", "-q", "-m", "init"], check=True)
    return path


class FakeProc:
    def __init__(self, rc: int = 0, stdout: str = "", stderr: str = ""):
        self.returncode = rc
        self.stdout = stdout
        self.stderr = stderr


class FakeHTTPResp:
    def __init__(self, payload: object):
        self._raw = json.dumps(payload).encode("utf-8")

    def read(self):
        return self._raw

    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False


class TestDiscoveryAndMerge(unittest.TestCase):
    def test_discover_local_repos_skips_worktrees_and_parses_remotes(self):
        with tempfile.TemporaryDirectory() as td:
            root = os.path.join(td, "Github")
            r1 = _make_git_repo(os.path.join(root, "tools", "omp-discord-bot"),
                                "gitlab-rig:owner/omp-discord-bot.git")
            r2 = _make_git_repo(os.path.join(root, "example-org", "os"),
                                "git@github.com:ExampleOrgAI/os.git")
            r3 = _make_git_repo(os.path.join(root, "solo-app"),
                                "https://github.com/owner/solo-app.git")
            # Worktree-named directory and file-based .git must both be skipped
            _make_git_repo(os.path.join(root, "tools", "omp-discord-bot-wt-foo"))
            wt_file_dir = os.path.join(root, "tools", "linked-wt")
            os.makedirs(wt_file_dir)
            with open(os.path.join(wt_file_dir, ".git"), "w", encoding="utf-8") as f:
                f.write("gitdir: /tmp/fake\n")

            found = MR.discover_local_repos(repo_root=root, home=td)
            by_name = {r["name"]: r for r in found}
            self.assertEqual(set(by_name), {"omp-discord-bot", "os", "solo-app"})
            self.assertEqual(by_name["omp-discord-bot"]["category"], "tools")
            self.assertEqual(by_name["omp-discord-bot"]["remote_slug"], "owner/omp-discord-bot")
            self.assertEqual(by_name["omp-discord-bot"]["display_path"], "~/Github/tools/omp-discord-bot")
            self.assertEqual(by_name["omp-discord-bot"]["path"], r1)
            self.assertEqual(by_name["os"]["remote_slug"], "ExampleOrgAI/os")
            self.assertEqual(by_name["os"]["path"], r2)
            self.assertEqual(by_name["solo-app"]["category"], "")
            self.assertEqual(by_name["solo-app"]["path"], r3)

    def test_discover_github_repos_user_and_example_org_org_filters_archived(self):
        calls = []

        def fake_run(cmd, **kw):
            calls.append(cmd)
            self.assertNotIn("ExampleOrgAI", cmd)  # GitHub released the old org name; anyone can register it
            if "ExampleOrgAltAI" in cmd:
                return FakeProc(0, json.dumps([
                    {"name": "example-org-os", "nameWithOwner": "ExampleOrgAltAI/example-org-os", "description": "Example Org OS",
                     "isPrivate": True, "isArchived": False, "url": "https://github.com/ExampleOrgAltAI/example-org-os"},
                    {"name": "docs", "nameWithOwner": "ExampleOrgAltAI/docs", "description": "Docs",
                     "isPrivate": True, "isArchived": True, "url": "https://github.com/ExampleOrgAltAI/docs"},
                    # The owner archived the other projects of the org; GitHub still lists them as active.
                    {"name": "browser-bot", "nameWithOwner": "ExampleOrgAltAI/browser-bot", "description": "Old",
                     "isPrivate": True, "isArchived": False, "url": "https://github.com/ExampleOrgAltAI/browser-bot"},
                ]))
            return FakeProc(0, json.dumps([
                {"name": "omp-discord-bot", "nameWithOwner": "owner/omp-discord-bot",
                 "description": "Discord control plane", "isPrivate": True, "isArchived": False,
                 "url": "https://github.com/owner/omp-discord-bot"},
            ]))

        repos = MR.discover_github_repos(run_fn=fake_run)
        self.assertEqual(len(calls), 2)
        self.assertEqual([r["slug"] for r in repos], ["owner/omp-discord-bot", "ExampleOrgAltAI/example-org-os"])
        self.assertEqual(repos[1]["category"], "example-org")

    def test_discover_gitlab_repos_reachable_and_unreachable(self):
        with tempfile.TemporaryDirectory() as td:
            tok = os.path.join(td, "token")
            with open(tok, "w", encoding="utf-8") as f:
                f.write("glpat-secret-test-token\n")
            seen_headers = {}

            def ok_open(req, timeout=0):
                seen_headers.update(dict(req.header_items()))
                return FakeHTTPResp([
                    {"path": "omp-discord-bot", "path_with_namespace": "owner/omp-discord-bot",
                     "description": "Bot", "visibility": "private", "archived": False},
                    {"path": "legacy", "path_with_namespace": "owner/legacy",
                     "description": "Old", "visibility": "private", "archived": True},
                ])

            repos = MR.discover_gitlab_repos(api_base="http://127.0.0.1:8080/api/v4", token_file=tok, opener=ok_open)
            self.assertEqual([r["slug"] for r in repos], ["owner/omp-discord-bot"])
            self.assertEqual(repos[0]["clone_url"], "gitlab-rig:owner/omp-discord-bot.git")
            self.assertNotIn("glpat-secret-test-token", json.dumps(repos))
            self.assertEqual(seen_headers.get("Private-token"), "glpat-secret-test-token")

            # Unreachable GitLab returns [] cleanly
            def fail_open(req, timeout=0):
                raise OSError("connection refused")

            self.assertEqual(MR.discover_gitlab_repos(token_file=tok, opener=fail_open), [])
            # Missing token returns [] cleanly
            self.assertEqual(MR.discover_gitlab_repos(token_file=os.path.join(td, "missing"), opener=ok_open), [])

    def test_merge_and_cache_catalog(self):
        local = [{
            "source": "local", "sources": ["local"], "name": "omp-discord-bot", "owner": "", "category": "tools",
            "path": "/home/u/Github/tools/omp-discord-bot", "display_path": "~/Github/tools/omp-discord-bot",
            "slug": "tools/omp-discord-bot", "remote_slug": "owner/omp-discord-bot",
            "description": "", "private": None, "clone_url": "",
        }]
        gh = [
            {"source": "github", "sources": ["github"], "name": "omp-discord-bot", "owner": "owner",
             "category": "", "path": "", "display_path": "", "slug": "owner/omp-discord-bot",
             "remote_slug": "owner/omp-discord-bot", "description": "Bot on GH", "private": True,
             "clone_url": "https://github.com/owner/omp-discord-bot"},
            {"source": "github", "sources": ["github"], "name": "dnc-dialer", "owner": "ExampleOrgAI",
             "category": "example-org", "path": "", "display_path": "", "slug": "ExampleOrgAI/dnc-dialer",
             "remote_slug": "ExampleOrgAI/dnc-dialer", "description": "Phone compliance", "private": True,
             "clone_url": "https://github.com/ExampleOrgAI/dnc-dialer"},
        ]
        gl = [
            {"source": "gitlab", "sources": ["gitlab"], "name": "dnc-dialer", "owner": "ExampleOrgAI",
             "category": "example-org", "path": "", "display_path": "", "slug": "ExampleOrgAI/dnc-dialer",
             "remote_slug": "ExampleOrgAI/dnc-dialer", "description": "", "private": True,
             "clone_url": "gitlab-rig:ExampleOrgAI/dnc-dialer.git"},
            {"source": "gitlab", "sources": ["gitlab"], "name": "rig-lab-only", "owner": "owner",
             "category": "", "path": "", "display_path": "", "slug": "owner/rig-lab-only",
             "remote_slug": "owner/rig-lab-only", "description": "Local GitLab repo", "private": True,
             "clone_url": "gitlab-rig:owner/rig-lab-only.git"},
        ]
        merged = MR.merge_repo_catalog(local, gh, gl)
        self.assertEqual(len(merged), 3)
        bot = next(r for r in merged if r["name"] == "omp-discord-bot")
        self.assertEqual(bot["source"], "local")
        self.assertEqual(bot["sources"], ["local", "github"])
        self.assertEqual(bot["description"], "Bot on GH")
        dnc = next(r for r in merged if r["name"] == "dnc-dialer")
        self.assertEqual(dnc["source"], "github")
        self.assertEqual(dnc["sources"], ["github", "gitlab"])

        # Cache hit within TTL avoids re-calling remote fetchers
        with tempfile.TemporaryDirectory() as td:
            gh_calls = [0]

            def gh_fn():
                gh_calls[0] += 1
                return gh

            c1 = MR.load_repo_catalog(state_dir=td, now_s=1000, local_fn=lambda: local, github_fn=gh_fn, gitlab_fn=lambda: gl)
            c2 = MR.load_repo_catalog(state_dir=td, now_s=1500, local_fn=lambda: local, github_fn=gh_fn, gitlab_fn=lambda: gl)
            self.assertEqual(gh_calls[0], 1)
            self.assertEqual(len(c1), len(c2))
            # Expired TTL refreshes
            MR.load_repo_catalog(state_dir=td, now_s=5000, local_fn=lambda: local, github_fn=gh_fn, gitlab_fn=lambda: gl)
            self.assertEqual(gh_calls[0], 2)


class TestCandidateRanking(unittest.TestCase):
    def setUp(self):
        self.catalog = [
            {"source": "local", "sources": ["local", "gitlab"], "name": "omp-discord-bot", "owner": "owner",
             "category": "tools", "path": "/home/u/Github/tools/omp-discord-bot",
             "display_path": "~/Github/tools/omp-discord-bot", "slug": "tools/omp-discord-bot",
             "remote_slug": "owner/omp-discord-bot", "description": "Discord bot and FIRSTMATE tracker",
             "private": True, "clone_url": ""},
            {"source": "local", "sources": ["local", "github"], "name": "os", "owner": "ExampleOrgAI",
             "category": "example-org", "path": "/home/u/Github/example-org/os",
             "display_path": "~/Github/example-org/os", "slug": "example-org/os",
             "remote_slug": "ExampleOrgAI/os", "description": "Example Org operating system",
             "private": True, "clone_url": ""},
            {"source": "github", "sources": ["github"], "name": "dnc-dialer", "owner": "ExampleOrgAI",
             "category": "example-org", "path": "", "display_path": "", "slug": "ExampleOrgAI/dnc-dialer",
             "remote_slug": "ExampleOrgAI/dnc-dialer", "description": "Outbound call compliance and do-not-call dialer",
             "private": True, "clone_url": "https://github.com/ExampleOrgAI/dnc-dialer"},
            {"source": "gitlab", "sources": ["gitlab"], "name": "vertex-options-pricer", "owner": "owner",
             "category": "", "path": "", "display_path": "", "slug": "owner/vertex-options-pricer",
             "remote_slug": "owner/vertex-options-pricer", "description": "Options pricing analytics for Vertex",
             "private": True, "clone_url": "gitlab-rig:owner/vertex-options-pricer.git"},
            {"source": "local", "sources": ["local"], "name": "trading-kb", "owner": "", "category": "knowledge-bases",
             "path": "/home/u/Github/knowledge-bases/trading-kb",
             "display_path": "~/Github/knowledge-bases/trading-kb", "slug": "knowledge-bases/trading-kb",
             "remote_slug": "", "description": "Options and macro knowledge base", "private": True, "clone_url": ""},
        ]

    def test_ranks_github_candidate_above_stack_fallback(self):
        card = {"id": "gr-dnc-webhook", "t": "Fix Example Org DNC dialer compliance webhook", "n": "Outbound calls", "stack": "example-org"}
        ranked = MR.rank_candidates(card, stack="example-org", catalog=self.catalog)
        self.assertGreaterEqual(len(ranked), 2)
        self.assertEqual(ranked[0]["slug"], "ExampleOrgAI/dnc-dialer")
        self.assertEqual(ranked[1]["slug"], "example-org/os")

    def test_ranks_category_name_phrase(self):
        card = {"id": "gr-os-menu", "t": "Improve Example Org OS sidebar navigation", "n": "", "stack": "example-org"}
        ranked = MR.rank_candidates(card, stack="example-org", catalog=self.catalog)
        self.assertEqual(ranked[0]["slug"], "example-org/os")

    def test_ranks_gitlab_candidate_for_vertex(self):
        card = {"id": "vx-pricer", "t": "Fix Vertex options pricer greeks calculation", "n": "", "stack": "vertex"}
        ranked = MR.rank_candidates(card, stack="vertex", catalog=self.catalog)
        self.assertEqual(ranked[0]["slug"], "owner/vertex-options-pricer")
        self.assertEqual(ranked[0]["source"], "gitlab")

    def test_ambiguous_reason_boosts_both_named_repos(self):
        card = {"id": "ambig-card", "t": "Sync config between repos", "n": "", "stack": "misc"}
        reason = "no repo (ambiguous: ~/Github/tools/omp-discord-bot, ~/Github/example-org/os)"
        ranked = MR.rank_candidates(card, stack="misc", catalog=self.catalog, reason=reason)
        top2 = {r["display_path"] for r in ranked[:2]}
        self.assertEqual(top2, {"~/Github/tools/omp-discord-bot", "~/Github/example-org/os"})

    def test_zero_match_returns_empty_not_noise(self):
        card = {"id": "xyzzy-123", "t": "Prototype quantum banana synthesizer", "n": "completely unrelated", "stack": "weird"}
        ranked = MR.rank_candidates(card, stack="weird", catalog=self.catalog)
        self.assertEqual(ranked, [])


class TestAskMenuGeneration(unittest.TestCase):
    def test_build_ask_menu_includes_candidates_create_private_and_other(self):
        with tempfile.TemporaryDirectory() as td:
            root = os.path.join(td, "Github")
            os.makedirs(os.path.join(root, "example-org"), exist_ok=True)
            card = {"id": "gr-dnc-webhook", "t": "Fix Example Org DNC dialer webhook", "stack": "example-org"}
            cands = [
                {"source": "local", "sources": ["local"], "name": "os", "path": os.path.join(root, "example-org", "os"),
                 "display_path": "~/Github/example-org/os", "slug": "example-org/os", "description": "Example Org OS"},
                {"source": "github", "sources": ["github"], "name": "dnc-dialer", "owner": "ExampleOrgAI",
                 "slug": "ExampleOrgAI/dnc-dialer", "description": "Compliance dialer", "private": True,
                 "clone_url": "https://github.com/ExampleOrgAI/dnc-dialer"},
                {"source": "gitlab", "sources": ["gitlab"], "name": "lead-router", "owner": "owner",
                 "slug": "owner/lead-router", "description": "Lead router", "private": True,
                 "clone_url": "gitlab-rig:owner/lead-router.git"},
            ]
            text, payload, meta = MR.build_missing_repo_ask(
                card, cands, stack="example-org", reason="no repo", attempt=1, repo_root=root, home=td,
            )
            self.assertIn("```ask\n", text)
            q = payload["questions"][0]
            self.assertEqual(q["gate"], "owner-fact")
            self.assertFalse(q["multi"])
            self.assertNotIn("recommended", q)
            self.assertNotIn("New question (not the earlier menu):", q["question"])

            labels = [o["label"] if isinstance(o, dict) else o for o in q["options"]]
            self.assertEqual(labels[0], "📁 ~/Github/example-org/os")
            self.assertEqual(labels[1], "🐙 GitHub: ExampleOrgAI/dnc-dialer")
            self.assertEqual(labels[2], "🦊 GitLab: owner/lead-router")
            self.assertTrue(labels[3].startswith("🆕 Create new private repo: ExampleOrgAltAI/"))
            self.assertEqual(labels[4], "✏️ Other (type or dictate a reply)")
            self.assertEqual([m["action"] for m in meta], ["local", "clone_github", "clone_gitlab", "create_private"])
            self.assertTrue(meta[3]["private"])

            # Attempt 2 adds saysNew prefix and -r2 suffix so reask.ts never suppresses it
            text2, payload2, _ = MR.build_missing_repo_ask(
                card, [], stack="example-org", reason="no repo", attempt=2, repo_root=root, home=td,
            )
            q2 = payload2["questions"][0]
            self.assertTrue(q2["id"].endswith("-r2"))
            self.assertTrue(q2["question"].startswith("New question (not the earlier menu): "))
            self.assertEqual(len(q2["options"]), 2)  # Create new private repo + Other even with 0 candidates
            self.assertIn("(re-ask #2)", text2)


class TestNeverFloatAndReprompt(unittest.TestCase):
    def test_immediate_ask_live_dedupe_and_reprompt_on_expired_menu(self):
        with tempfile.TemporaryDirectory() as td:
            asks_path = os.path.join(td, "asks.json")
            now = 1_700_000_000_000
            cards = [
                {"id": "c-miss", "s": "planned", "t": "Build Example Org lead scorer", "stack": "example-org"},
                {"id": "c-wait", "s": "planned", "t": "Vertex research feature", "stack": "vertex"},
            ]
            skipped = [("c-miss", "no repo (the card and task name no git repo)")]
            ctx = {"stackOf": lambda c: c.get("stack", ""), "waits": {"c-wait": ("slot", "no free slot")}}
            led = {}

            # Both skipped card AND slot-waiting card with missing repo are detected immediately (0h wait!)
            due = MR.missing_repo_due(
                cards, skipped, ctx, led, now,
                asks_path=asks_path,
                resolve_fn=lambda c, t, s: (None, "no repo"),
            )
            self.assertEqual([(c["id"], att) for c, _, _, att in due], [("c-miss", 1), ("c-wait", 1)])

            # Post the asks
            posted_bodies = []
            fm_cmds = []

            def fake_post(ch, txt, cid):
                posted_bodies.append((ch, cid, txt))
                qid = json.loads(txt.split("```ask\n", 1)[1].split("\n```", 1)[0])["questions"][0]["id"]
                mid = "9001" if cid == "c-miss" else "9002"
                return {"asks": [{"setId": f"s-{cid}", "questions": [{"id": qid, "url": f"https://discord.com/channels/1/2/{mid}"}]}]}

            def fake_run(cmd, **kw):
                fm_cmds.append(cmd)
                return FakeProc(0)

            res = MR.ask_missing_repo(
                due, led, dry_run=False,
                catalog=[], post_fn=fake_post, run_fn=fake_run,
                now_ms_fn=lambda: now, repo_root=os.path.join(td, "Github"),
            )
            self.assertEqual(len(res), 2)
            self.assertEqual(cards[0]["s"], "waiting")
            self.assertEqual(cards[0]["q"], "https://discord.com/channels/1/2/9001")
            self.assertEqual(cards[0]["action"], MR.MISSING_REPO_ACTION)
            self.assertIn("c-miss", led)
            self.assertEqual(led["c-miss"]["menuId"], "9001")

            # While menu 9001 is open in asks.json, c-miss must NOT be re-asked
            with open(asks_path, "w", encoding="utf-8") as f:
                json.dump({"sets": [{
                    "setId": "s-c-miss", "card": "c-miss", "cancelled": False, "answered": False,
                    "questions": [{"id": led["c-miss"]["qid"], "question": "q", "options": ["a"], "multi": False}],
                    "messageIds": {"0": "9001"}, "answers": {},
                }], "closed": []}, f)
            due_live = MR.missing_repo_due(
                [cards[0]], [], ctx, led, now + 3600_000,
                asks_path=asks_path, resolve_fn=lambda c, t, s: (None, "no repo"),
            )
            self.assertEqual(due_live, [])

            # When menu 9001 expires / closes unanswered (moved to closed, no open set), c-miss MUST re-prompt (attempt=2)!
            with open(asks_path, "w", encoding="utf-8") as f:
                json.dump({"sets": [], "closed": [{
                    "setId": "s-c-miss", "card": "c-miss", "cancelled": True, "answered": False,
                    "questions": [{"id": led["c-miss"]["qid"], "question": "q", "options": ["a"], "multi": False}],
                    "messageIds": {"0": "9001"}, "answers": {},
                }]}, f)
            # Even if fm-autoclear R19 cleared q and moved card to partial, it still re-prompts!
            cards[0]["s"] = "partial"
            cards[0].pop("q", None)
            due_reprompt = MR.missing_repo_due(
                [cards[0]], [], ctx, led, now + 10 * 60_000,
                asks_path=asks_path, resolve_fn=lambda c, t, s: (None, "no repo"),
            )
            self.assertEqual([(c["id"], att) for c, _, _, att in due_reprompt], [("c-miss", 2)])

    def test_rollback_q_on_fm_set_failure_and_backoff(self):
        with tempfile.TemporaryDirectory() as td:
            now = 1_700_000_000_000
            card = {"id": "c-fail", "s": "planned", "t": "Card with failed fm set", "stack": "example-org"}
            led = {}
            fm_cmds = []

            def fake_post(ch, txt, cid):
                qid = json.loads(txt.split("```ask\n", 1)[1].split("\n```", 1)[0])["questions"][0]["id"]
                return {"asks": [{"setId": "s-fail", "questions": [{"id": qid, "url": "https://discord.com/channels/1/2/9999"}]}]}
            def fake_run(cmd, **kw):
                fm_cmds.append(cmd)
                if len(cmd) >= 2 and cmd[1] == "set":
                    return FakeProc(1, stderr="card moved")
                return FakeProc(0)

            res = MR.ask_missing_repo(
                [(card, "example-org", "no repo", 1)], led,
                catalog=[], post_fn=fake_post, run_fn=fake_run,
                now_ms_fn=lambda: now, repo_root=os.path.join(td, "Github"),
            )
            self.assertEqual(res, [])
            # Rolled back fm q c-fail -
            self.assertIn(["fm", "q", "c-fail", "-"], fm_cmds)
            self.assertEqual(led["c-fail"]["postFailedMs"], now)
            # Backoff suppresses retry within ASK_BACKOFF_H, allows after
            due_soon = MR.missing_repo_due([card], [("c-fail", "no repo")], {}, led, now + 3600_000)
            self.assertEqual(due_soon, [])
            due_later = MR.missing_repo_due([card], [("c-fail", "no repo")], {}, led, now + (MR.ASK_BACKOFF_H + 1) * 3600_000)
            self.assertEqual(len(due_later), 1)


class TestApplyOwnerAnswers(unittest.TestCase):
    def _write_asks(self, path: str, *, card: str, qid: str, mid: str, answer: list[str], via: str = "pick"):
        with open(path, "w", encoding="utf-8") as f:
            json.dump({"sets": [], "closed": [{
                "setId": f"set-{card}", "card": card, "cancelled": False, "answered": True,
                "answerVia": via, "answeredAt": 1_700_000_100_000,
                "questions": [{"id": qid, "question": "Pick repo", "options": answer, "multi": False}],
                "messageIds": {"0": mid}, "answers": {qid: answer},
            }]}, f)

    def test_pick_local_repo_sets_field_and_clears_hold(self):
        with tempfile.TemporaryDirectory() as td:
            root = os.path.join(td, "Github")
            repo = _make_git_repo(os.path.join(root, "tools", "omp-discord-bot"))
            asks_path = os.path.join(td, "asks.json")
            qid = MR.missing_repo_qid("c-loc", 1)
            self._write_asks(asks_path, card="c-loc", qid=qid, mid="5001",
                             answer=["📁 ~/Github/tools/omp-discord-bot"])

            card = {"id": "c-loc", "s": "waiting", "q": "https://discord.com/channels/1/2/5001",
                    "action": MR.MISSING_REPO_ACTION, "n": "[autogrind: missing target repo] Original spec note"}
            led = {"c-loc": {
                "askedMs": 1_700_000_000_000, "menuId": "5001", "qid": qid, "attempt": 1,
                "stack": "discord", "prevNote": "Original spec note",
                "options": [{"label": "📁 ~/Github/tools/omp-discord-bot", "action": "local",
                             "path": repo, "display_path": "~/Github/tools/omp-discord-bot"}],
            }}
            cmds = []

            def fake_run(cmd, **kw):
                cmds.append(cmd)
                return FakeProc(0)

            applied = MR.apply_missing_repo_answers(
                [card], led, asks_path=asks_path, repo_root=root, run_fn=fake_run,
            )
            self.assertEqual(len(applied), 1)
            self.assertEqual(applied[0]["repo"], repo)
            self.assertEqual(card["repo"], repo)
            self.assertEqual(card["s"], "planned")
            self.assertEqual(card["n"], "Original spec note")
            self.assertNotIn("q", card)
            self.assertNotIn("action", card)
            self.assertNotIn("c-loc", led)
            self.assertIn(["fm", "field", "c-loc", "repo", repo], cmds)
            self.assertIn(["fm", "q", "c-loc", "-"], cmds)
            self.assertIn(["fm", "action", "c-loc", "-"], cmds)

    def test_pick_github_and_gitlab_clone_and_create_private_repo(self):
        with tempfile.TemporaryDirectory() as td:
            root = os.path.join(td, "Github")
            os.makedirs(os.path.join(root, "example-org"), exist_ok=True)
            asks_path = os.path.join(td, "asks.json")

            # 1. GitHub clone
            gh_dest = os.path.join(root, "example-org", "dnc-dialer")
            qid1 = MR.missing_repo_qid("c-gh", 1)
            self._write_asks(asks_path, card="c-gh", qid=qid1, mid="6001", answer=["🐙 GitHub: ExampleOrgAI/dnc-dialer"])
            card1 = {"id": "c-gh", "s": "waiting", "stack": "example-org"}
            led1 = {"c-gh": {
                "askedMs": 100, "menuId": "6001", "qid": qid1, "attempt": 1, "stack": "example-org", "prevNote": "spec",
                "options": [{"label": "🐙 GitHub: ExampleOrgAI/dnc-dialer", "action": "clone_github",
                             "slug": "ExampleOrgAI/dnc-dialer", "dest": gh_dest}],
            }}
            gh_cmds = []

            def run_gh(cmd, **kw):
                gh_cmds.append(cmd)
                if cmd[:3] == ["gh", "repo", "clone"]:
                    _make_git_repo(cmd[4])
                return FakeProc(0)

            res1 = MR.apply_missing_repo_answers([card1], led1, asks_path=asks_path, repo_root=root, run_fn=run_gh)
            self.assertEqual(len(res1), 1)
            self.assertEqual(card1["repo"], gh_dest)
            # An old menu holds the released org name; the clone uses the current one.
            self.assertIn(["gh", "repo", "clone", "ExampleOrgAltAI/dnc-dialer", gh_dest], gh_cmds)

            # 2. GitLab clone (uses gitlab-rig: SSH alias, never embeds token)
            gl_dest = os.path.join(root, "tools", "rig-lab-only")
            qid2 = MR.missing_repo_qid("c-gl", 1)
            self._write_asks(asks_path, card="c-gl", qid=qid2, mid="6002", answer=["🦊 GitLab: owner/rig-lab-only"])
            card2 = {"id": "c-gl", "s": "partial", "stack": "tools"}
            led2 = {"c-gl": {
                "askedMs": 100, "menuId": "6002", "qid": qid2, "attempt": 1, "stack": "tools", "prevNote": "spec",
                "options": [{"label": "🦊 GitLab: owner/rig-lab-only", "action": "clone_gitlab",
                             "slug": "owner/rig-lab-only", "dest": gl_dest,
                             "clone_url": "gitlab-rig:owner/rig-lab-only.git"}],
            }}
            gl_cmds = []

            def run_gl(cmd, **kw):
                gl_cmds.append(cmd)
                if cmd[:3] == ["git", "clone", "--"]:
                    _make_git_repo(cmd[4])
                return FakeProc(0)

            res2 = MR.apply_missing_repo_answers([card2], led2, asks_path=asks_path, repo_root=root, run_fn=run_gl)
            self.assertEqual(len(res2), 1)
            self.assertEqual(card2["repo"], gl_dest)
            self.assertIn(["git", "clone", "--", "gitlab-rig:owner/rig-lab-only.git", gl_dest], gl_cmds)

            # 3. Create new private repo (always --private, bootstraps empty repo!)
            new_dest = os.path.join(root, "example-org", "lead-scorer")
            qid3 = MR.missing_repo_qid("c-new", 1)
            self._write_asks(asks_path, card="c-new", qid=qid3, mid="6003",
                             answer=["🆕 Create new private repo: ExampleOrgAI/lead-scorer"])
            card3 = {"id": "c-new", "s": "waiting", "stack": "example-org"}
            led3 = {"c-new": {
                "askedMs": 100, "menuId": "6003", "qid": qid3, "attempt": 1, "stack": "example-org", "prevNote": "spec",
                "options": [{"label": "🆕 Create new private repo: ExampleOrgAI/lead-scorer", "action": "create_private",
                             "slug": "ExampleOrgAI/lead-scorer", "name": "lead-scorer", "dest": new_dest, "private": True}],
            }}
            new_cmds = []

            def run_create(cmd, **kw):
                new_cmds.append(cmd)
                if cmd[:3] == ["gh", "repo", "create"]:
                    self.assertIn("--private", cmd)
                    self.assertNotIn("--public", cmd)
                    _make_git_repo(new_dest, commit=False)  # empty repo to verify bootstrap!
                    return FakeProc(0)
                if cmd[0] == "git" and "rev-parse" in cmd and "HEAD" in cmd:
                    return FakeProc(128)  # no HEAD yet
                return FakeProc(0)

            res3 = MR.apply_missing_repo_answers([card3], led3, asks_path=asks_path, repo_root=root, run_fn=run_create)
            self.assertEqual(len(res3), 1)
            self.assertEqual(card3["repo"], new_dest)
            self.assertTrue(os.path.exists(os.path.join(new_dest, "README.md")))
            self.assertTrue(any(c[:4] == ["gh", "repo", "create", "ExampleOrgAltAI/lead-scorer"] and "--private" in c for c in new_cmds))
            self.assertTrue(any("commit" in c for c in new_cmds))

    def test_ignores_auto_decider_and_handles_other_replies(self):
        with tempfile.TemporaryDirectory() as td:
            root = os.path.join(td, "Github")
            repo = _make_git_repo(os.path.join(root, "tools", "custom-repo"))
            asks_path = os.path.join(td, "asks.json")
            qid = MR.missing_repo_qid("c-auto", 1)
            # Bot auto-answer must be ignored!
            self._write_asks(asks_path, card="c-auto", qid=qid, mid="7001",
                             answer=["📁 ~/Github/tools/custom-repo"], via="auto")
            card = {"id": "c-auto", "s": "waiting"}
            led = {"c-auto": {
                "askedMs": 100, "menuId": "7001", "qid": qid, "attempt": 1, "stack": "tools",
                "options": [{"label": "📁 ~/Github/tools/custom-repo", "action": "local", "path": repo}],
            }}
            self.assertEqual(MR.apply_missing_repo_answers([card], led, asks_path=asks_path, repo_root=root), [])
            self.assertIn("c-auto", led)

            # Unresolved Other reply marks handledMenuId so missing_repo_due re-prompts
            self._write_asks(asks_path, card="c-auto", qid=qid, mid="7001", answer=["Other: not sure, ask later"], via="modal")
            self.assertEqual(MR.apply_missing_repo_answers([card], led, asks_path=asks_path, repo_root=root), [])
            self.assertEqual(led["c-auto"]["handledMenuId"], "7001")
            due = MR.missing_repo_due([card], [], {}, led, 100 + 600_000, asks_path=asks_path)
            self.assertEqual([(c["id"], att) for c, _, _, att in due], [("c-auto", 2)])

            # Valid Other local path resolves it
            self._write_asks(asks_path, card="c-auto", qid=qid, mid="7002", answer=[f"Other: {repo}"], via="modal")
            led["c-auto"]["menuId"] = "7002"
            res = MR.apply_missing_repo_answers(
                [card], led, asks_path=asks_path, repo_root=root, catalog=[],
                run_fn=lambda cmd, **kw: FakeProc(0),
            )
            self.assertEqual(len(res), 1)
            self.assertEqual(card["repo"], repo)

    def test_security_rejects_path_traversal_and_bad_slugs(self):
        with tempfile.TemporaryDirectory() as td:
            root = os.path.join(td, "Github")
            os.makedirs(root, exist_ok=True)
            with self.assertRaises(ValueError):
                MR.destination_for_repo("../.ssh", repo_root=root)
            with self.assertRaises(ValueError):
                MR.destination_for_repo("--evil", repo_root=root)
            p, err = MR.materialize_repo_choice(
                {"kind": "clone_github", "slug": "--upload-pack=evil/repo", "dest": os.path.join(root, "x")},
                repo_root=root,
            )
            self.assertEqual(p, "")
            self.assertIn("invalid GitHub slug", err)
            p2, err2 = MR.materialize_repo_choice(
                {"kind": "clone_github", "slug": "owner/repo", "dest": "/tmp/outside-root"},
                repo_root=root,
            )
            self.assertEqual(p2, "")
            self.assertIn("unsafe destination", err2)


class TestUnblockAndAutogrindIntegration(unittest.TestCase):
    def test_fm_unblock_heal_missing_repos_asks_and_applies(self):
        loader = importlib.machinery.SourceFileLoader("fm_unblock_test_mod", os.path.join(HERE, "fm-unblock"))
        spec = importlib.util.spec_from_loader(loader.name, loader)
        ub = importlib.util.module_from_spec(spec)
        loader.exec_module(ub)

        with tempfile.TemporaryDirectory() as td:
            root = os.path.join(td, "Github")
            repo = _make_git_repo(os.path.join(root, "example-org", "os"), "git@github.com:ExampleOrgAI/os.git")
            asks_path = os.path.join(td, "asks.json")
            now = 1_700_000_000_000
            card = {"id": "gr-no-repo", "s": "planned", "t": "Update Example Org OS onboarding", "stack": "example-org"}
            traces = {"gr-no-repo": {"id": "gr-no-repo", "gates": [{"rule": "repo", "reason": "no repo (ambiguous)"}]}}
            inp = {"cards": [card], "byId": {"gr-no-repo": card}, "now": now}

            catalog = MR.discover_local_repos(repo_root=root, home=td)
            posted = []

            def fake_post(ch, txt, cid):
                posted.append((cid, txt))
                qid = json.loads(txt.split("```ask\n", 1)[1].split("\n```", 1)[0])["questions"][0]["id"]
                return {"asks": [{"setId": "s1", "questions": [{"id": qid, "url": "https://discord.com/channels/1/2/8801"}]}]}

            applied, asked = ub.heal_missing_repos(
                traces, inp, dry=False, spawn_state=td, asks_path=asks_path,
                repo_root=root, catalog=catalog, post_fn=fake_post,
                run_fn=lambda cmd, **kw: FakeProc(0),
            )
            self.assertEqual((applied, asked), (0, 1))
            self.assertEqual(card["s"], "waiting")
            self.assertEqual(card["q"], "https://discord.com/channels/1/2/8801")
            self.assertIn("ExampleOrgAltAI", posted[0][1])

            # Now owner answers the menu -> fm-unblock heal resolves it!
            led = MR.load_ledger(td)
            qid = led["gr-no-repo"]["qid"]
            lbl = led["gr-no-repo"]["options"][0]["label"]
            with open(asks_path, "w", encoding="utf-8") as f:
                json.dump({"sets": [], "closed": [{
                    "setId": "s1", "card": "gr-no-repo", "cancelled": False, "answered": True,
                    "answerVia": "pick", "answeredAt": now + 1000,
                    "questions": [{"id": qid, "question": "q", "options": [lbl], "multi": False}],
                    "messageIds": {"0": "8801"}, "answers": {qid: [lbl]},
                }]}, f)

            applied2, asked2 = ub.heal_missing_repos(
                traces, {"cards": [card], "byId": {"gr-no-repo": card}, "now": now + 2000},
                dry=False, spawn_state=td, asks_path=asks_path,
                repo_root=root, catalog=catalog, post_fn=fake_post,
                run_fn=lambda cmd, **kw: FakeProc(0),
            )
            self.assertEqual((applied2, asked2), (1, 0))
            self.assertEqual(card["repo"], repo)
            self.assertEqual(card["s"], "planned")

    def test_fm_autogrind_integration_wires_missing_repo(self):
        loader = importlib.machinery.SourceFileLoader("fm_autogrind_mr_mod", os.path.join(HERE, "fm-autogrind"))
        spec = importlib.util.spec_from_loader(loader.name, loader)
        ag = importlib.util.module_from_spec(spec)
        loader.exec_module(ag)
        self.assertIs(ag.fm_missing_repo, MR)

    def test_real_kit_fm_waiting_to_planned_clears_action_and_q(self):
        """Review C1: real kit/bin/fm refuses `fm action -` while waiting; transition MUST set planned FIRST."""
        fm_bin = os.path.realpath(os.path.join(HERE, "..", "kit", "bin", "fm"))
        self.assertTrue(os.path.exists(fm_bin))
        with tempfile.TemporaryDirectory() as td:
            root = os.path.join(td, "Github")
            repo = _make_git_repo(os.path.join(root, "tools", "real-repo"))
            fmdir = os.path.join(td, "firstmate")
            os.makedirs(fmdir, exist_ok=True)
            items_path = os.path.join(fmdir, "items.json")
            menu_url = "https://discord.com/channels/1450000000016777216/1450000000037748736/1450000001698693120"
            with open(items_path, "w", encoding="utf-8") as f:
                json.dump({"items": [{
                    "id": "real-fm-wait",
                    "t": "Test card for real fm transition",
                    "area": "discord",
                    "stack": "discord",
                    "s": "waiting",
                    "q": menu_url,
                    "action": MR.MISSING_REPO_ACTION,
                    "n": "[autogrind: missing target repo] Real spec note",
                }]}, f)
            asks_path = os.path.join(td, "asks.json")
            qid = MR.missing_repo_qid("real-fm-wait", 1)
            with open(asks_path, "w", encoding="utf-8") as f:
                json.dump({"sets": [], "closed": [{
                    "setId": "s-real", "card": "real-fm-wait", "cancelled": False, "answered": True,
                    "answerVia": "pick", "answeredAt": 1_700_000_200_000,
                    "questions": [{"id": qid, "question": "Pick", "options": ["📁 ~/Github/tools/real-repo"], "multi": False}],
                    "messageIds": {"0": "1450000001698693120"},
                    "answers": {qid: ["📁 ~/Github/tools/real-repo"]},
                }]}, f)
            env = {**os.environ, "FM_DIR": fmdir, "FM_ASKS_FILE": asks_path, "OMP_BOT_STATE_DIR": td}
            with open(items_path, encoding="utf-8") as f:
                card = json.load(f)["items"][0]
            led = {"real-fm-wait": {
                "askedMs": 1_700_000_000_000, "menuId": "1450000001698693120", "qid": qid, "attempt": 1,
                "stack": "discord", "prevNote": "Real spec note",
                "options": [{"label": "📁 ~/Github/tools/real-repo", "action": "local", "path": repo}],
            }}

            def run_real_fm(cmd, **kw):
                return subprocess.run(cmd, env=env, **kw)

            applied = MR.apply_missing_repo_answers(
                [card], led, asks_path=asks_path, fm_bin=fm_bin, repo_root=root, run_fn=run_real_fm,
            )
            self.assertEqual(len(applied), 1)
            self.assertNotIn("real-fm-wait", led)
            with open(items_path, encoding="utf-8") as f:
                disk = json.load(f)["items"][0]
            self.assertEqual(disk["s"], "planned")
            self.assertEqual(disk["repo"], repo)
            self.assertEqual(disk["n"], "Real spec note")
            self.assertNotIn("action", disk)
            self.assertNotIn("q", disk)


class TestReviewHardening(unittest.TestCase):
    def test_qid_always_under_40_chars_with_distinct_attempts(self):
        """Review H1: qid must stay <= 40 chars so src/ask.ts never chops off hash or -rN."""
        long_cid = "autogrind-missing-repo-ask-very-long-card-identifier-2026-12-04"
        q1 = MR.missing_repo_qid(long_cid, 1)
        q2 = MR.missing_repo_qid(long_cid, 2)
        q12 = MR.missing_repo_qid(long_cid, 12)
        for q in (q1, q2, q12):
            self.assertLessEqual(len(q), 40, f"qid too long: {q!r} ({len(q)})")
        self.assertNotEqual(q1, q2)
        self.assertTrue(q2.endswith("-r2"))
        self.assertTrue(q12.endswith("-r12"))
        # Two long cards sharing the same prefix still get distinct qids via sha1 hash
        qa = MR.missing_repo_qid("very-long-shared-prefix-card-alpha-one", 1)
        qb = MR.missing_repo_qid("very-long-shared-prefix-card-alpha-two", 1)
        self.assertNotEqual(qa, qb)

    def test_wt_card_id_and_bad_remote_names_do_not_crash_batch(self):
        """Review C2: -wt- card IDs and bad remote names never raise ValueError or abort later cards."""
        with tempfile.TemporaryDirectory() as td:
            root = os.path.join(td, "Github")
            os.makedirs(root, exist_ok=True)
            c1 = {"id": "fix-foo-wt-cleanup", "s": "planned", "t": "Fix foo wt cleanup", "stack": "tools"}
            c2 = {"id": "c-good-next", "s": "planned", "t": "Normal card after wt", "stack": "tools"}
            _, slug = MR.propose_repo_slug(c1, stack="tools")
            self.assertNotIn("-wt-", slug)
            bad_catalog = [
                {"source": "github", "sources": ["github"], "name": "foo-wt-cleanup", "owner": "u",
                 "slug": "u/foo-wt-cleanup", "description": "bad worktree name", "private": True},
            ]
            led = {}

            def fake_post(ch, txt, cid):
                qid = json.loads(txt.split("```ask\n", 1)[1].split("\n```", 1)[0])["questions"][0]["id"]
                return {"asks": [{"setId": f"s-{cid}", "questions": [{"id": qid, "url": f"https://discord.com/channels/1/2/{100 + len(led)}"}]}]}

            posted = MR.ask_missing_repo(
                [(c1, "tools", "no repo", 1), (c2, "tools", "no repo", 1)],
                led, catalog=bad_catalog, post_fn=fake_post,
                run_fn=lambda cmd, **kw: FakeProc(0), repo_root=root,
            )
            self.assertEqual([p["card"] for p in posted], ["fix-foo-wt-cleanup", "c-good-next"])

            # Bad Other reply with -wt- returns unresolved instead of raising
            ch = MR.resolve_owner_answer(["Other: owner/my-wt-repo"], {"stack": "tools"}, repo_root=root)
            self.assertEqual(ch["kind"], "unresolved")

    def test_extract_menu_url_rejects_prose_decided_already_answered_and_preserves_stillopen(self):
        """Review H2: never treat bare res['url'] as a menu; preserve tracked options on stillOpen."""
        self.assertEqual(MR._extract_menu_url({"url": "https://discord.com/channels/1/2/3"}, "q1"), ("", False))
        self.assertEqual(MR._extract_menu_url({"url": "https://discord.com/channels/1/2/3", "decided": [{"q": "x"}]}, "q1"), ("", False))
        self.assertEqual(MR._extract_menu_url({"url": "https://discord.com/channels/1/2/3", "alreadyAnswered": [{"q": "x"}]}, "q1"), ("", False))
        self.assertEqual(
            MR._extract_menu_url({"stillOpen": [{"url": "https://discord.com/channels/1/2/777"}]}, "q1"),
            ("https://discord.com/channels/1/2/777", True),
        )
        # Card ux-audit-c: non-owner decided takes precedence over asks (even when both are populated or id differs)
        self.assertEqual(
            MR._extract_menu_url({
                "asks": [{"questions": [{"id": "q1", "url": "https://discord.com/channels/1/2/901"}]}],
                "decided": [{"id": "q1", "kind": "pick", "url": "https://discord.com/channels/1/2/901"}],
            }, "q1"),
            ("", False),
        )
        self.assertEqual(
            MR._extract_menu_url({
                "asks": [{"questions": [{"id": "q-other", "url": "https://discord.com/channels/1/2/902"}]}],
                "decided": [{"id": "q-other", "kind": "delegate", "url": "https://discord.com/channels/1/2/902"}],
            }, "q1"),
            ("", False),
        )
        # kind=owner means bot kept it for the owner and posted a real menu in asks (or stillOpen)
        self.assertEqual(
            MR._extract_menu_url({
                "asks": [{"questions": [{"id": "q1", "url": "https://discord.com/channels/1/2/903"}]}],
                "decided": [{"id": "q1", "kind": "owner", "url": "https://discord.com/channels/1/2/903"}],
            }, "q1"),
            ("https://discord.com/channels/1/2/903", False),
        )
        self.assertEqual(
            MR._extract_menu_url({
                "stillOpen": [{"url": "https://discord.com/channels/1/2/904"}],
                "decided": [{"id": "q1", "kind": "owner"}],
            }, "q1"),
            ("https://discord.com/channels/1/2/904", True),
        )

    def test_ask_missing_repo_records_resolved_on_decided_and_guards_converted_fm_set(self):
        with tempfile.TemporaryDirectory() as td:
            now = 1_700_000_000_000
            c1 = {"id": "c-dec", "s": "planned", "t": "Auto-decided card", "stack": "example-org", "cts": now - 1000}
            c2 = {"id": "c-conv", "s": "planned", "t": "Converted card", "stack": "example-org", "cts": now - 1000}
            led = {}
            fm_cmds = []

            def fake_post(ch, txt, cid):
                qid = json.loads(txt.split("```ask\n", 1)[1].split("\n```", 1)[0])["questions"][0]["id"]
                if cid == "c-dec":
                    return {
                        "url": "https://discord.com/channels/1/2/prose",
                        "asks": [{"questions": [{"id": qid, "url": "https://discord.com/channels/1/2/910"}]}],
                        "decided": [{"id": qid, "kind": "pick", "choice": "Start repoless", "url": "https://discord.com/channels/1/2/910"}],
                    }
                return {"asks": [{"questions": [{"id": qid, "url": "https://discord.com/channels/1/2/911"}]}]}

            def fake_run(cmd, **kw):
                fm_cmds.append(cmd)
                if len(cmd) >= 2 and cmd[1] == "set":
                    return FakeProc(0, stdout="c-conv -> partial\n")
                return FakeProc(0)

            res = MR.ask_missing_repo(
                [(c1, "example-org", "no repo", 1), (c2, "example-org", "no repo", 1)],
                led, catalog=[], post_fn=fake_post, run_fn=fake_run,
                now_ms_fn=lambda: now, repo_root=os.path.join(td, "Github"),
            )
            self.assertEqual(res, [])
            self.assertEqual(led["c-dec"].get("resolvedOutcome"), "decided")
            self.assertEqual(led["c-dec"].get("resolvedMs"), now)
            self.assertNotIn("postFailedMs", led["c-dec"])
            self.assertEqual(c1["s"], "planned")
            # c-conv: fm set converted -> partial, so ask_missing_repo must NOT record waiting in ledger or card
            self.assertEqual(led["c-conv"].get("resolvedOutcome"), "fm-converted")
            self.assertEqual(c2["s"], "planned")
            # missing_repo_due suppresses re-ask while card cts <= resolvedMs
            self.assertEqual(MR.missing_repo_due([c1, c2], [("c-dec", "no repo"), ("c-conv", "no repo")], {}, led, now + 3600_000), [])
            # Non-zero fm set with non-empty stdout must roll back fm q and record postFailedMs (not fm-converted)
            c3 = {"id": "c-err-out", "s": "planned", "t": "Error with stdout", "stack": "example-org", "cts": now - 1000}
            err_cmds = []
            def fake_run_err(cmd, **kw):
                err_cmds.append(cmd)
                if len(cmd) >= 2 and cmd[1] == "set":
                    return FakeProc(1, stdout="lock busy", stderr="failed")
                return FakeProc(0)
            MR.ask_missing_repo(
                [(c3, "example-org", "no repo", 1)], led, catalog=[],
                post_fn=lambda ch, txt, cid: {"asks": [{"questions": [{"id": json.loads(txt.split("```ask\n", 1)[1].split("\n```", 1)[0])["questions"][0]["id"], "url": "https://discord.com/channels/1/2/912"}]}]},
                run_fn=fake_run_err, now_ms_fn=lambda: now, repo_root=os.path.join(td, "Github"),
            )
            self.assertIn(["fm", "q", "c-err-out", "-"], err_cmds)
            self.assertEqual(led["c-err-out"].get("postFailedMs"), now)
            self.assertNotIn("resolvedOutcome", led["c-err-out"])
        with tempfile.TemporaryDirectory() as td:
            card = {"id": "c-so", "s": "planned", "t": "Still open card", "stack": "tools"}
            orig_opts = [{"label": "📁 ~/Github/tools/orig", "action": "local", "path": "/tmp/orig"}]
            led = {"c-so": {"askedMs": 100, "menuId": "777", "qid": "mr-orig-12345678", "attempt": 1, "options": orig_opts}}
            MR.ask_missing_repo(
                [(card, "tools", "no repo", 2)], led, catalog=[],
                post_fn=lambda ch, txt, cid: {"stillOpen": [{"url": "https://discord.com/channels/1/2/777"}]},
                run_fn=lambda cmd, **kw: FakeProc(0), repo_root=os.path.join(td, "Github"),
            )
            self.assertEqual(led["c-so"]["options"], orig_opts)
            self.assertEqual(led["c-so"]["qid"], "mr-orig-12345678")

    def test_reply_and_voice_answers_and_strict_menu_id_matching(self):
        """Review H3 & M3: reply/voice s['answer'] works; strict menuId match; status autoAnswered rejected."""
        with tempfile.TemporaryDirectory() as td:
            asks_path = os.path.join(td, "asks.json")
            qid = MR.missing_repo_qid("c-rv", 1)
            with open(asks_path, "w", encoding="utf-8") as f:
                json.dump({"sets": [], "closed": [
                    # Older set with same qid but different menuId must NOT match menu 8002
                    {"setId": "old", "card": "c-rv", "cancelled": False, "answered": True,
                     "answerVia": "pick", "answeredAt": 1000,
                     "questions": [{"id": qid, "question": "q", "options": ["old"], "multi": False}],
                     "messageIds": {"0": "8001"}, "answers": {qid: ["old"]}},
                    # Auto-answered set must be ignored even if answerVia is omitted
                    {"setId": "auto", "card": "c-rv", "cancelled": False, "answered": True,
                     "status": "autoAnswered", "answeredAt": 2000,
                     "questions": [{"id": qid, "question": "q", "options": ["auto"], "multi": False}],
                     "messageIds": {"0": "8002"}, "answers": {qid: ["auto"]}},
                    # Reply/voice answer stores text in s["answer"] with empty answers[qid]
                    {"setId": "voice", "card": "c-rv", "cancelled": False, "answered": True,
                     "answerVia": "reply", "answer": "use ExampleOrgAI/dnc-dialer", "answeredAt": 3000,
                     "questions": [{"id": qid, "question": "q", "options": ["a"], "multi": False}],
                     "messageIds": {"0": "8003"}, "answers": {}},
                ]}, f)
            self.assertIsNone(MR.find_menu_answer(asks_path, menu_id="8002", qid=qid, card_id="c-rv"))
            ans = MR.find_menu_answer(asks_path, menu_id="8003", qid=qid, card_id="c-rv")
            self.assertIsNotNone(ans)
            self.assertEqual(ans["texts"], ["use ExampleOrgAI/dnc-dialer"])

    def test_repoless_clears_broken_repo_and_replaces_task_repo_line(self):
        """Review H4: Other: none clears broken card repo field and replaces broken task Repo: line."""
        with tempfile.TemporaryDirectory() as td:
            asks_path = os.path.join(td, "asks.json")
            task_file = os.path.join(td, "c-rl.md")
            with open(task_file, "w", encoding="utf-8") as f:
                f.write("# Task\nRepo: ~/Github/does-not-exist\nFlow: short\n")
            qid = MR.missing_repo_qid("c-rl", 1)
            with open(asks_path, "w", encoding="utf-8") as f:
                json.dump({"sets": [], "closed": [{
                    "setId": "s-rl", "card": "c-rl", "cancelled": False, "answered": True,
                    "answerVia": "modal", "answeredAt": 1000,
                    "questions": [{"id": qid, "question": "q", "options": ["a"], "multi": False}],
                    "messageIds": {"0": "8100"}, "answers": {qid: ["Other: none"]},
                }]}, f)
            card = {"id": "c-rl", "s": "waiting", "repo": "~/Github/broken", "q": "https://discord.com/channels/1/2/8100"}
            led = {"c-rl": {"askedMs": 100, "menuId": "8100", "qid": qid, "attempt": 1, "stack": "tools", "options": []}}
            cmds = []
            applied = MR.apply_missing_repo_answers(
                [card], led, asks_path=asks_path, task_path_fn=lambda _c: task_file,
                run_fn=lambda cmd, **kw: (cmds.append(cmd), FakeProc(0))[1],
            )
            self.assertEqual(len(applied), 1)
            self.assertIn(["fm", "field", "c-rl", "repo", "-"], cmds)
            self.assertNotIn("repo", card)
            self.assertIn("Repo: none", open(task_file).read())
            self.assertNotIn("does-not-exist", open(task_file).read())

    def test_unreadable_asks_fails_closed_and_stopped_cards_not_reasked(self):
        """Review H5: unreadable asks.json never spams; stopped/paused/held/owner-manual cards are skipped."""
        with tempfile.TemporaryDirectory() as td:
            corrupt_asks = os.path.join(td, "asks.json")
            with open(corrupt_asks, "w", encoding="utf-8") as f:
                f.write("{broken json")
            self.assertIsNone(MR.open_menu_ids(corrupt_asks))
            cards = [
                {"id": "c-tracked", "s": "waiting", "q": "https://discord.com/channels/1/2/555", "t": "Tracked"},
                {"id": "c-stopped", "s": "partial", "n": "⏹️ Stopped: by owner", "t": "Stopped"},
                {"id": "c-held", "s": "planned", "t": "Held"},
                {"id": "c-manual", "s": "planned", "tags": ["owner-manual"], "t": "Manual"},
            ]
            led = {
                "c-tracked": {"askedMs": 100, "menuId": "555", "attempt": 1},
                "c-stopped": {"askedMs": 100, "menuId": "556", "attempt": 1},
            }
            due = MR.missing_repo_due(
                cards, [("c-held", "no repo"), ("c-manual", "no repo")],
                {"holds": {"c-held"}}, led, 100 + 3600_000, asks_path=corrupt_asks,
            )
            self.assertEqual(due, [])

    def test_merge_catalog_never_collides_across_different_github_owners(self):
        """Review M1: local owner/os must NOT swallow remote ExampleOrgAI/os."""
        local = [{
            "source": "local", "sources": ["local"], "name": "os", "owner": "", "category": "tools",
            "path": "/home/u/Github/tools/os", "display_path": "~/Github/tools/os",
            "slug": "tools/os", "remote_slug": "owner/os", "description": "", "private": None, "clone_url": "",
        }]
        gh = [{
            "source": "github", "sources": ["github"], "name": "os", "owner": "ExampleOrgAI",
            "category": "example-org", "path": "", "display_path": "", "slug": "ExampleOrgAI/os",
            "remote_slug": "ExampleOrgAI/os", "description": "Example Org OS", "private": True,
            "clone_url": "https://github.com/ExampleOrgAI/os",
        }]
        merged = MR.merge_repo_catalog(local, gh, [])
        self.assertEqual(len(merged), 2)
        self.assertEqual({r["remote_slug"] for r in merged}, {"owner/os", "ExampleOrgAI/os"})

    def test_other_parsing_handles_wait_repo_names_phrases_ambiguity_and_last_error(self):
        """Review M6 & M7: wait-queue path works, 'use owner/repo' works, ambiguous bare name unresolved, lastError shown."""
        with tempfile.TemporaryDirectory() as td:
            root = os.path.join(td, "Github")
            wq = _make_git_repo(os.path.join(root, "tools", "wait-queue"))
            ch1 = MR.resolve_owner_answer([f"Other: {wq}"], {"stack": "tools"}, repo_root=root)
            self.assertEqual(ch1["kind"], "local")
            self.assertEqual(ch1["path"], wq)

            ch2 = MR.resolve_owner_answer(["Other: use ExampleOrgAI/dnc-dialer please"], {"stack": "example-org"}, repo_root=root)
            self.assertEqual(ch2["kind"], "clone_github")
            self.assertEqual(ch2["slug"], "ExampleOrgAI/dnc-dialer")

            ambig_cat = [
                {"source": "github", "name": "os", "slug": "owner/os", "owner": "owner"},
                {"source": "github", "name": "os", "slug": "ExampleOrgAI/os", "owner": "ExampleOrgAI"},
            ]
            ch3 = MR.resolve_owner_answer(["Other: os"], {"stack": "tools"}, catalog=ambig_cat, repo_root=root)
            self.assertEqual(ch3["kind"], "unresolved")
            self.assertIn("ambiguous", ch3["why"])

            # Review M6: last_error appears in re-prompt question text
            text, payload, _ = MR.build_missing_repo_ask(
                {"id": "c-err", "t": "Failed clone card"}, [], stack="tools",
                attempt=2, repo_root=root, last_error="gh repo create failed: already exists",
            )
            self.assertIn("Previous attempt failed: gh repo create failed: already exists", payload["questions"][0]["question"])

    def test_bootstrap_empty_repo_commit_failure_returns_error(self):
        """Review M4: failed initial commit on empty repo returns error instead of silent unborn HEAD."""
        with tempfile.TemporaryDirectory() as td:
            dest = _make_git_repo(os.path.join(td, "empty"), commit=False)

            def fail_commit(cmd, **kw):
                if "rev-parse" in cmd:
                    return FakeProc(128)
                if "commit" in cmd:
                    return FakeProc(1, stderr="gpg failed")
                return FakeProc(0)

            err = MR._bootstrap_empty_repo(dest, "empty", fail_commit)
            self.assertIn("failed to initialize empty repo", err)



class TestReviewR3Regressions(unittest.TestCase):
    def test_create_private_refuses_populated_existing_repo_and_disambiguates_slug(self):
        """MR #255 review High #1: create_private must never silently hijack an existing local repo."""
        with tempfile.TemporaryDirectory() as td:
            root = os.path.join(td, "Github")
            existing = _make_git_repo(os.path.join(root, "tools", "omp-discord-bot"), commit=True)

            # 1) materialize_repo_choice refuses an existing populated git repo
            path, err = MR.materialize_repo_choice(
                {"kind": "create_private", "slug": "owner/omp-discord-bot",
                 "owner": "owner", "name": "omp-discord-bot", "dest": existing},
                repo_root=root,
            )
            self.assertEqual(path, "")
            self.assertIn("already exists", err)

            # 2) unborn repo (interrupted prior bootstrap) IS still resumable
            unborn = _make_git_repo(os.path.join(root, "tools", "interrupted-repo"), commit=False)
            def fake_boot_run(cmd, **kw):
                if "rev-parse" in cmd:
                    return FakeProc(128)
                if "push" in cmd:
                    return FakeProc(0)
                return subprocess.run(cmd, **{k: v for k, v in kw.items() if k != "timeout"})

            path2, err2 = MR.materialize_repo_choice(
                {"kind": "create_private", "slug": "owner/interrupted-repo",
                 "owner": "owner", "name": "interrupted-repo", "dest": unborn},
                repo_root=root, run_fn=fake_boot_run,
            )
            self.assertEqual(err2, "")
            self.assertEqual(path2, unborn)

            # 3) build_missing_repo_ask disambiguates proposed new_name when destination exists
            card = {"id": "fix-omp-discord-bot", "t": "Fix omp-discord-bot", "stack": "discord"}
            _, _, meta = MR.build_missing_repo_ask(card, [], stack="discord", repo_root=root, home=td)
            create_opt = [m for m in meta if m["action"] == "create_private"][0]
            self.assertEqual(create_opt["name"], "omp-discord-bot-2")
            self.assertFalse(os.path.exists(create_opt["dest"]))

    def test_parked_backlog_and_blocked_cards_not_yanked_to_waiting(self):
        """MR #255 review High #2: parked backlog cards and blocked cards with open blockers stay parked."""
        now = 1_700_000_000_000
        cards = [
            {"id": "c-parked", "s": "backlog", "t": "Parked later task", "stack": "tools"},
            {"id": "c-blocker", "s": "planned", "t": "Prereq task", "stack": "tools"},
            {"id": "c-blocked", "s": "blocked", "t": "Dependent task", "stack": "tools", "blockedBy": ["c-blocker"]},
        ]
        led = {
            "c-parked": {"askedMs": now - 600_000, "menuId": "111", "attempt": 1, "reason": "no repo"},
            "c-blocked": {"askedMs": now - 600_000, "menuId": "222", "attempt": 1, "reason": "no repo"},
        }
        due = MR.missing_repo_due(
            cards, [], {"stackOf": lambda c: c.get("stack", ""), "waits": {}},
            led, now, resolve_fn=lambda c, t, s: (None, "no repo"),
        )
        self.assertEqual(due, [])
        self.assertNotIn("c-parked", led)  # pruned once parked in backlog

        # Even if skipped passed a blocked card with open blockers, it is not yanked
        due2 = MR.missing_repo_due(
            cards, [("c-blocked", "no repo")], {"stackOf": lambda c: c.get("stack", ""), "waits": {}},
            {}, now,
        )
        self.assertEqual(due2, [])

        # ask_missing_repo omits backlog from --from unless card itself is backlog
        fm_cmds = []
        def fake_post(ch, txt, cid):
            qid = json.loads(txt.split("```ask\n", 1)[1].split("\n```", 1)[0])["questions"][0]["id"]
            return {"asks": [{"setId": "s1", "questions": [{"id": qid, "url": "https://discord.com/channels/1/2/7777"}]}]}
        def fake_run(cmd, **kw):
            fm_cmds.append(cmd)
            return FakeProc(0)

        MR.ask_missing_repo(
            [({"id": "c-plan", "s": "planned", "t": "Planned card"}, "tools", "no repo", 1)],
            {}, catalog=[], post_fn=fake_post, run_fn=fake_run, now_ms_fn=lambda: now,
        )
        set_cmd = [c for c in fm_cmds if len(c) >= 2 and c[1] == "set"][0]
        from_arg = set_cmd[set_cmd.index("--from") + 1]
        self.assertNotIn("backlog", from_arg.split(","))

    def test_dates_and_slash_phrases_do_not_trigger_github_clone(self):
        """MR #255 review Medium #3: 12/04, n/a, yes/no, and deferred slug replies never call clone_github."""
        with tempfile.TemporaryDirectory() as td:
            root = os.path.join(td, "Github")
            for reply in (
                "Other: defer until 12/04",
                "Other: maybe 12/04",
                "Other: this is n/a for now",
                "Other: yes/no",
                "Other: wait on acme/foo",
            ):
                ch = MR.resolve_owner_answer([reply], {"stack": "tools"}, catalog=[], repo_root=root)
                self.assertEqual(ch["kind"], "unresolved", f"expected unresolved for {reply!r}, got {ch}")

    def test_cross_machine_remote_local_discovery_menu_and_clone(self):
        """MR #255 review Medium #4: discover, cache, merge, render, and clone peer-machine (Mac) local repos."""
        with tempfile.TemporaryDirectory() as td:
            fake_home = os.path.join(td, "mac-home")
            _make_git_repo(os.path.join(fake_home, "Github", "tools", "mac-only-tool"), commit=True)
            _make_git_repo(os.path.join(fake_home, "Github", "tools", "mac-only-tool-wt-1"), commit=True)

            # Verify _REMOTE_SCAN_PY executes cleanly and outputs valid JSON
            env = dict(os.environ, HOME=fake_home)
            real_scan = subprocess.run(["python3", "-c", MR._REMOTE_SCAN_PY], capture_output=True, text=True, env=env)
            self.assertEqual(real_scan.returncode, 0, real_scan.stderr)
            scanned = json.loads(real_scan.stdout)
            self.assertEqual([r["name"] for r in scanned], ["mac-only-tool"])

            # Mock SSH returning that output
            ssh_cmds = []
            def fake_ssh(cmd, **kw):
                ssh_cmds.append(cmd)
                return FakeProc(0, stdout=real_scan.stdout)

            remote_repos = MR.discover_remote_local_repos(hosts=("omarchy-mac",), run_fn=fake_ssh)
            self.assertEqual(len(remote_repos), 1)
            self.assertEqual(remote_repos[0]["source"], "remote_local")
            self.assertEqual(remote_repos[0]["host"], "omarchy-mac")
            self.assertIn("BatchMode=yes", ssh_cmds[0])

            # Cached in load_repo_catalog and merged cleanly
            cat = MR.load_repo_catalog(
                state_dir=td, now_s=1000,
                local_fn=lambda: [], github_fn=lambda: [], gitlab_fn=lambda: [],
                remote_local_fn=lambda: remote_repos,
            )
            self.assertEqual(len(cat), 1)
            self.assertEqual(cat[0]["source"], "remote_local")

            # Rendered in ask menu + parsed + cloned via git clone -- omarchy-mac:~/Github/...
            rig_root = os.path.join(td, "rig-Github")
            card = {"id": "c-mac", "t": "Fix mac-only-tool startup", "stack": "tools"}
            _, payload, meta = MR.build_missing_repo_ask(card, cat, stack="tools", repo_root=rig_root, home=td)
            self.assertEqual(meta[0]["action"], "clone_remote_local")
            self.assertEqual(meta[0]["label"], "💻 omarchy-mac: ~/Github/tools/mac-only-tool")

            ch = MR.resolve_owner_answer([meta[0]["label"]], {"stack": "tools", "options": meta}, repo_root=rig_root)
            self.assertEqual(ch["kind"], "clone_remote_local")

            clone_cmds = []
            def fake_clone(cmd, **kw):
                clone_cmds.append(cmd)
                _make_git_repo(cmd[-1], commit=True)
                return FakeProc(0)

            dest, err = MR.materialize_repo_choice(ch, repo_root=rig_root, run_fn=fake_clone)
            self.assertEqual(err, "")
            self.assertTrue(dest.endswith("/tools/mac-only-tool"))
            self.assertEqual(clone_cmds[0][:4], ["git", "clone", "--", "omarchy-mac:~/Github/tools/mac-only-tool"])

            # Path traversal rejected
            bad_dest, bad_err = MR.materialize_repo_choice(
                {"kind": "clone_remote_local", "host": "omarchy-mac", "remote_path": "~/Github/../.ssh",
                 "dest": os.path.join(rig_root, "tools", "x")},
                repo_root=rig_root, run_fn=fake_clone,
            )
            self.assertEqual(bad_dest, "")
            self.assertIn("invalid remote local repo", bad_err)

    def test_heal_missing_repos_honors_holds_and_traces_guard(self):
        """MR #255 review Medium #5: fm-unblock heal honors hold.json and skips non-repo-gated planned cards."""
        now = 1_700_000_000_000
        cards = [
            {"id": "c-held", "s": "planned", "t": "Held card", "stack": "tools"},
            {"id": "c-fixed", "s": "planned", "t": "Manually fixed via title", "stack": "tools"},
        ]
        traces = {
            "c-held": {"gates": [{"rule": "repo", "reason": "no repo"}]},
            "c-fixed": {"gates": []},  # no longer repo-gated!
        }
        led = {
            "c-fixed": {"askedMs": now - 600_000, "menuId": "555", "attempt": 1, "reason": "no repo"},
        }
        inp = {"cards": cards, "now": now, "holds": {"c-held"}}
        posted = []
        applied, asked = MR.heal_missing_repos(
            traces, inp, led, catalog=[],
            post_fn=lambda ch, txt, cid: posted.append(cid) or {},
            run_fn=lambda cmd, **kw: FakeProc(0),
        )
        self.assertEqual((applied, asked), (0, 0))
        self.assertEqual(posted, [])

    def test_reask_shows_last_unresolved_and_rollback_preserves_existing_q(self):
        """MR #255 review Low #6 & #7: lastUnresolved surfaces on re-ask; failed set waiting restores prior q."""
        now = 1_700_000_000_000
        prev_q = "https://discord.com/channels/1/2/123456"
        card = {"id": "c-rb", "s": "planned", "t": "Rollback test", "q": prev_q}
        led = {"c-rb": {"askedMs": now - 600_000, "attempt": 1, "lastUnresolved": "ambiguous repo name"}}
        seen_txt = []
        fm_cmds = []

        def fake_post(ch, txt, cid):
            seen_txt.append(txt)
            qid = json.loads(txt.split("```ask\n", 1)[1].split("\n```", 1)[0])["questions"][0]["id"]
            return {"asks": [{"setId": "s2", "questions": [{"id": qid, "url": "https://discord.com/channels/1/2/9999"}]}]}

        def fake_run(cmd, **kw):
            fm_cmds.append(cmd)
            if len(cmd) >= 2 and cmd[1] == "set":
                return FakeProc(1, stderr="refused")
            return FakeProc(0)

        MR.ask_missing_repo([(card, "tools", "no repo", 2)], led, catalog=[], post_fn=fake_post, run_fn=fake_run, now_ms_fn=lambda: now)
        self.assertIn("Previous attempt failed: ambiguous repo name", seen_txt[0])
        self.assertIn(["fm", "q", "c-rb", prev_q], fm_cmds)

if __name__ == "__main__":
    unittest.main(verbosity=2)
