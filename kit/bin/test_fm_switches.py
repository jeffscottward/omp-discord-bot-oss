import os, sys, tempfile, unittest
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import fm_switches as S
ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

class T(unittest.TestCase):
    def test_tick_commented(self):
        with tempfile.NamedTemporaryFile("w", delete=False) as f:
            f.write("#jobguard   60      300   2     nice x\nautogrind  120     120   2     y\n")
        st = S.tick_steps(f.name)
        self.assertEqual(st, {"jobguard": False, "autogrind": True})
        self.assertEqual(S.switch_state({"kind": "tick", "step": "jobguard"}, {}, st)[0], "OFF")
        self.assertEqual(S.switch_state({"kind": "tick", "step": "prwatch"}, {}, st)[0], "MISSING")

    def test_file_and_env(self):
        d = tempfile.mkdtemp(); p = os.path.join(d, "x.off")
        sw = {"kind": "file", "path": p}
        self.assertEqual(S.switch_state(sw, {}, {})[0], "ON")
        open(p, "w").close()
        self.assertEqual(S.switch_state(sw, {}, {})[0], "OFF")
        e = {"kind": "env", "var": "FM_FOUND_BY_GUARD", "off_value": "0"}
        self.assertEqual(S.switch_state(e, {"FM_FOUND_BY_GUARD": "0"}, {})[0], "OFF")
        self.assertEqual(S.switch_state(e, {}, {})[0], "ON")

    def test_repo_checks_exist(self):
        # Every enforcing check that names a repo file must point at a real file.
        for rule, chk in S.RULES:
            if chk and not chk.startswith(("~", "vertex")):
                for part in chk.split(":")[0].split(" + "):
                    self.assertTrue(os.path.exists(os.path.join(ROOT, part.strip())), (rule, part))

    def test_space_comment_and_dead_rule(self):
        with tempfile.NamedTemporaryFile("w", delete=False) as f:
            f.write("# jobguard   60      300   2     nice x\n")
        st = S.tick_steps(f.name)
        self.assertEqual(st, {"jobguard": False})
        r = {x["rule"]: x for x in S.report({}, st)["rules"]}
        self.assertFalse(r["Job running 4 h sends a blocked receipt"]["enforced"])

    def test_render(self):
        out = S.render(S.report({}, {"jobguard": False}))
        self.assertIn("jobguard", out); self.assertIn("text only", out)

    def test_cross_model_review_rule_and_switch(self):
        d = tempfile.mkdtemp()
        r_on = {x["rule"]: x for x in S.report({"FM_SPAWN_STATE": d}, {})["rules"]}
        self.assertTrue(r_on["Step 6 cross-model review wired on rig full-flow jobs"]["enforced"])
        r_off = {x["rule"]: x for x in S.report({"FM_SPAWN_STATE": d, "FM_CROSS_MODEL_REVIEW": "0"}, {})["rules"]}
        self.assertFalse(r_off["Step 6 cross-model review wired on rig full-flow jobs"]["enforced"])
        open(os.path.join(d, "cross-model-review.off"), "w").close()
        r_foff = {x["rule"]: x for x in S.report({"FM_SPAWN_STATE": d}, {})["rules"]}
        self.assertFalse(r_foff["Step 6 cross-model review wired on rig full-flow jobs"]["enforced"])

unittest.main()
