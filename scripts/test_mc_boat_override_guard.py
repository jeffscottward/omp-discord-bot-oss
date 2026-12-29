"""Card boat-override-guard: rig overrides hold only with a named rig need; bare ones route to Boat."""
import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import mc_boat  # noqa: E402

GH = "git@github.com:owner/vertex-research-public.git"
KW = dict(repo_remote=GH, off_flag="", env_map={"owner/vertex-research-public": "omp-public"})


class NamedNeed(unittest.TestCase):
    def test_needs(self):
        self.assertEqual(mc_boat.named_rig_need("GPU training"), "GPU")
        self.assertEqual(mc_boat.named_rig_need("hyprland keybinds"), "desktop")
        self.assertEqual(mc_boat.named_rig_need("Herdr panes"), "Herdr")
        self.assertEqual(mc_boat.named_rig_need("ssh remotevps"), "RemoteVPS ssh")
        for t in ("Cohere Transcribe server", "speech-to-text model", "transcription server"):
            self.assertEqual(mc_boat.named_rig_need(t), "audio", t)
        for t in ("fix the transcript page", "OpenAI transcription service page"):
            self.assertIsNone(mc_boat.named_rig_need(t), t)
        self.assertEqual(mc_boat.named_rig_need("Boat fallback: lanes full"), "Boat fallback")
        self.assertEqual(mc_boat.named_rig_need("rig GitLab MR merge/close"), "rig GitLab MR")
        self.assertEqual(mc_boat.named_rig_need("rig GitLab CI: GitHub PR on GitLab-gated repo requires local rig for GitLab CI and merge"), "rig GitLab CI")
        self.assertEqual(mc_boat.named_rig_need("GitLab-gated repo"), "rig GitLab CI")
        self.assertEqual(mc_boat.named_rig_need("rig-only GitLab repo: owner/ci-config"), "rig-only GitLab repo")
        self.assertEqual(mc_boat.named_rig_need("owner/ci-config"), "rig-only GitLab repo")
        self.assertEqual(mc_boat.named_rig_need("ci-config"), "rig-only GitLab repo")
        self.assertEqual(mc_boat.named_rig_need("not in boat-gitlab.allow"), "rig-only GitLab repo")
        self.assertEqual(mc_boat.named_rig_need("scripts/legacy-sync.mjs"), "rig files")
        self.assertEqual(mc_boat.named_rig_need("legacy-sync.mjs"), "rig files")
        self.assertEqual(mc_boat.named_rig_need(mc_boat.rig_chief_sync_need("legacy-sync")), "rig files")
        self.assertEqual(mc_boat.named_rig_need(mc_boat.rig_chief_sync_need("chief-web-sync")), "rig files")
        self.assertEqual(mc_boat.named_rig_need("/home/owner/Documents/reports/web/chief"), "rig files")
        self.assertEqual(mc_boat.named_rig_need("$HOME/Documents/reports/web/chief"), "rig files")
        self.assertIsNone(mc_boat.named_rig_need("foo-legacy-sync.mjs"))
        self.assertIsNone(mc_boat.named_rig_need("legacy-sync.mjs.bak"))
        self.assertEqual(mc_boat.named_rig_need("knowledge-base work"), "knowledge-base")
        self.assertEqual(mc_boat.named_rig_need("knowledge base ingest"), "knowledge-base")
        self.assertEqual(mc_boat.named_rig_need("knowledge-bases repo"), "knowledge-base")
        self.assertEqual(mc_boat.named_rig_need("kb-build"), "knowledge-base")
        self.assertEqual(mc_boat.named_rig_need("kb-chat"), "knowledge-base")
        self.assertEqual(mc_boat.named_rig_need("kb-ingest"), "knowledge-base")
        self.assertEqual(mc_boat.named_rig_need("KB scraping"), "knowledge-base")
        self.assertEqual(mc_boat.named_rig_need("stack=kb"), "knowledge-base")
        self.assertIsNone(mc_boat.named_rig_need("128 kb buffer"))
        self.assertIsNone(mc_boat.named_rig_need("500kb limit"))
        self.assertIsNone(mc_boat.named_rig_need("64 KB stack"))
        self.assertIsNone(mc_boat.named_rig_need("16 KB index buffer"))
        self.assertIsNone(mc_boat.named_rig_need("128 KB update payload"))
        self.assertIsNone(mc_boat.named_rig_need("64-KB stack"))
        self.assertIsNone(mc_boat.named_rig_need("non-KB jobs"))
        self.assertIsNone(mc_boat.named_rig_need(""))
        for name, _ in mc_boat.RIG_NEEDS:  # review r2: a stored need name (mc derive_place) must match itself
            self.assertEqual(mc_boat.named_rig_need(name), name)
        self.assertIsNone(mc_boat.named_rig_need("run it on the rig"))
        self.assertEqual(mc_boat.named_rig_need("restart market-watch-fvg.timer"), "rig systemd units")
        # Review r1: common words are no rig need.
        for t in ("fix the unit tests on the rig", "add a service layer", "react render loop", "display name typo",
                  "update screen reader labels", "ssh key docs"):
            self.assertIsNone(mc_boat.named_rig_need(t), t)

    def test_signed_in_chrome_is_a_rig_need(self):
        """Card autogrind-desktop-job-sandbox: this text went to Boat, which has no access to the owner's Chrome."""
        for t in ("signed-in Google Chrome on the rig", "the owner's Chrome", "OMP browser relay", "logged-in Chrome for Instagram",
                  "headless checks, then the owner's signed-in Chrome"):
            self.assertEqual(mc_boat.named_rig_need(t), "desktop", t)
            self.assertEqual(mc_boat.guard_boat_off("off", t), ("off", None), t)
            env, why = mc_boat.explain_boat_route("off", None, rig_need=t, task_text="Fix it", **KW)
            self.assertIsNone(env, why)
            self.assertIsNone(mc_boat.explain_boat_route("auto", None, card={"id": "x", "host": "rig", "rigNeed": t}, task_text="Fix it", **KW)[0], t)
        for t in ("headless Chrome on the rig", "takes headless rig Chrome dark screenshots", "browser tests", "the agent viewer login",
                  "rig browser tests", "Chrome on the rig, headless", "no signed-in Chrome"):
            self.assertIsNone(mc_boat.named_rig_need(t), t)
        self.assertEqual(mc_boat.named_rig_need("headless GPU rendering in Chrome"), "GPU")
        self.assertEqual(mc_boat.named_rig_need("drive-screen"), "desktop")

    def test_free_text_of_mc_add_guesses_no_chrome_need(self):
        for t in ("Read the date in the owner's signed-in Chrome on the rig", "Fix the browser relay docs; found on the rig"):
            self.assertIsNone(mc_boat.note_rig_need(t), t)
        self.assertEqual(mc_boat.note_rig_need("Fix the waybar plugin on the rig"), mc_boat.DESKTOP_GUESS)
        self.assertEqual(mc_boat.note_rig_need("GPU test on the rig"), "GPU")


class GuardBoatOff(unittest.TestCase):
    def test_bare_off_routes_auto(self):
        mode, warn = mc_boat.guard_boat_off("off", None)
        self.assertEqual(mode, "auto")
        self.assertIn("WARNING", warn)

    def test_off_with_need_stays(self):
        self.assertEqual(mc_boat.guard_boat_off("off", "GPU benchmark"), ("off", None))
        self.assertEqual(
            mc_boat.guard_boat_off("off", mc_boat.rig_only_gitlab_need("owner/ci-config")),
            ("off", None),
        )
        self.assertEqual(mc_boat.guard_boat_off("off", "knowledge-base work"), ("off", None))
        self.assertEqual(mc_boat.guard_boat_off("off", "kb-ingest"), ("off", None))

    def test_off_with_vague_need_routes_auto(self):
        self.assertEqual(mc_boat.guard_boat_off("off", "because")[0], "auto")

    def test_other_modes_pass(self):
        self.assertEqual(mc_boat.guard_boat_off("auto", None), ("auto", None))
        self.assertEqual(mc_boat.guard_boat_off("omp-public", None), ("omp-public", None))

    def test_explain_off_names_need(self):
        env, why = mc_boat.explain_boat_route("off", None, rig_need="Herdr pane test", **KW)
        self.assertIsNone(env)
        self.assertIn("rig need: Herdr", why)


class CardOverrides(unittest.TestCase):
    def test_bare_host_rig_goes_to_boat_with_warning(self):
        env, why = mc_boat.explain_boat_route("auto", None, card={"id": "x", "host": "rig"}, **KW)
        self.assertEqual(env, "omp-public")
        self.assertIn("WARNING", why)
        self.assertIn("card host=rig names no rig need", why)

    def test_host_rig_with_rigneed_stays(self):
        env, why = mc_boat.explain_boat_route("auto", None, card={"id": "x", "host": "rig", "rigNeed": "GPU"}, **KW)
        self.assertIsNone(env)
        self.assertIn("rig need: GPU", why)

    def test_host_value_names_need(self):
        env, _ = mc_boat.explain_boat_route("auto", None, card={"id": "x", "host": "rig (tailnet-only)"}, **KW)
        self.assertIsNone(env)

    def test_host_mac_stays_local(self):
        env, why = mc_boat.explain_boat_route("auto", None, card={"id": "x", "host": "mac"}, **KW)
        self.assertIsNone(env)
        self.assertEqual(why, "card host=mac")

    def test_bare_boat_off_card_goes_to_boat(self):
        env, why = mc_boat.explain_boat_route("auto", None, card={"id": "x", "boat": "off"}, **KW)
        self.assertEqual(env, "omp-public")
        self.assertIn("card boat=off names no rig need", why)

    def test_boat_off_card_with_fallback_need(self):
        c = {"id": "x", "boat": "off", "rigNeed": "Boat fallback: previous Boat receipt hit sandbox/local-network limitation"}
        env, why = mc_boat.explain_boat_route("auto", None, card=c, **KW)
        self.assertIsNone(env)
        self.assertIn("Boat fallback", why)


class TaskHost(unittest.TestCase):
    def test_bare_task_host_rig_goes_to_boat(self):
        env, why = mc_boat.explain_boat_route("auto", None, task_text="Flow: short\nHost: rig\n", **KW)
        self.assertEqual(env, "omp-public")
        self.assertIn("task Host: rig names no rig need", why)

    def test_task_host_rig_gpu_stays(self):
        env, why = mc_boat.explain_boat_route("auto", None, task_text="Flow: short\nHost: rig (GPU)\n", **KW)
        self.assertIsNone(env)
        self.assertIn("rig need: GPU", why)

    def test_rig_bound_patterns_still_hold(self):
        env, _ = mc_boat.explain_boat_route("auto", None, task_text="run systemctl --user restart x\n", **KW)
        self.assertIsNone(env)


class RoutingCounts(unittest.TestCase):
    def test_counts(self):
        lines = [
            "2026-11-26 01:00:00 boat: local for a (--boat off)\n",
            "2026-11-27 00:30:00 boat: local for my label (risk=arming)\n",
            "2026-11-27 01:00:00 boat: Boat env base for b (GitHub repo x/y -> default Boat env base)\n",
            "2026-11-27 02:00:00 boat: local for c (card host=rig (rig need: GPU))\n",
            "2026-11-27 03:00:00 boat: Boat env base for d (x; WARNING override ignored: card host=rig names no rig need)\n",
            "2026-11-27 04:00:00 something else\n",
            "2026-11-27 05:00:00 boat: WARNING --boat off names no rig need; routing as auto (Boat first) for e\n",
        ]
        c = mc_boat.routing_counts(lines, since="2026-11-27 00:00:00")
        self.assertEqual((c["boat"], c["rig"], c["warnings"]), (2, 2, 2))
        self.assertEqual(c["reasons"], {"card host=rig [GPU]": 1, "risk=arming": 1})


if __name__ == "__main__":
    unittest.main()
