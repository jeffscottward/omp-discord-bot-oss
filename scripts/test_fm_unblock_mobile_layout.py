#!/usr/bin/env python3
"""Unit tests for card-detail / hold-explainer mobile layout polish in scripts/fm-unblock."""
import importlib.machinery
import importlib.util
import pathlib
import sys
import unittest

SCRIPTS_DIR = pathlib.Path(__file__).resolve().parent
if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))


def _load_fm_unblock():
    path = SCRIPTS_DIR / "fm-unblock"
    loader = importlib.machinery.SourceFileLoader("fm_unblock_mod", str(path))
    spec = importlib.util.spec_from_loader("fm_unblock_mod", loader)
    mod = importlib.util.module_from_spec(spec)
    loader.exec_module(mod)
    return mod


fm_unblock = _load_fm_unblock()


class TestCardDetailMobileLayout(unittest.TestCase):
    def _sample_trace(self):
        return {
            "id": "sample-card",
            "title": "Sample held card for mobile layout check",
            "s": "waiting",
            "stack": "meta-dev",
            "verdict": "owner",
            "eta": None,
            "wall": "unsafe",
            "hash": "abc123",
            "waitsFor": ["dep-one"],
            "blocks": ["child-one", "child-two"],
            "chain": [],
            "gates": [
                {
                    "kind": "unsafe",
                    "rule": "risk:orders",
                    "reason": "Hard owner gate: live orders require approval (checked by fm-autogrind)",
                    "clears": "owner",
                    "matched": "note line 1 ⏎ line 2↩matched «live orders» in fm-autogrind",
                }
            ],
        }

    def _render(self, t=None):
        t = t or self._sample_trace()
        traces = {
            t["id"]: t,
            "dep-one": {"id": "dep-one", "title": "Upstream dependency card", "verdict": "starts", "gates": [], "waitsFor": [], "blocks": []},
            "child-one": {"id": "child-one", "title": "First blocked child card", "verdict": "owner", "gates": [], "waitsFor": [], "blocks": []},
            "child-two": {"id": "child-two", "title": "Second blocked child card", "verdict": "owner", "gates": [], "waitsFor": [], "blocks": []},
        }
        inp = {"now": 1_796_164_683_863, "gates": {"updatedMs": 1_796_164_600_000, "run": {}}}
        return fm_unblock.render_html(t, traces, inp, {}, [], "https://dash.example/")

    def test_vertical_metadata_list(self):
        html_out = self._render()
        self.assertIn("<div class=meta>", html_out)
        self.assertIn("<span class=meta-k>card</span>", html_out)
        self.assertIn("<span class=meta-k>state</span>", html_out)
        self.assertIn("<span class=meta-k>stack</span>", html_out)
        self.assertIn("<span class=meta-k>updated</span>", html_out)
        self.assertNotIn(" · state ", html_out)

    def test_callout_line_breaks(self):
        html_out = self._render()
        self.assertIn("Starts by itself: no.<br>Needs you:", html_out)
        self.assertIn(".<br>It starts only through its approval flow.</p>", html_out)

    def test_code_formatting_for_cli_tools(self):
        html_out = self._render()
        self.assertIn("<code>fm-autogrind</code>", html_out)
        self.assertIn("<code>gates.json</code>", html_out)
        self.assertIn("<code>items.json</code>", html_out)
        self.assertIn("<code>risk:orders</code>", html_out)

    def test_responsive_holds_table(self):
        html_out = self._render()
        self.assertIn('<table class=holds-table><thead>', html_out)
        self.assertIn('class=hold-num', html_out)
        self.assertIn('data-label="Who clears it"', html_out)
        self.assertIn('@media (max-width:600px)', html_out)

    def test_waits_for_and_blocking_other_cards_bullets(self):
        html_out = self._render()
        self.assertIn("<h2>Waits for:</h2>", html_out)
        self.assertIn("<h2>Blocking other cards:</h2>", html_out)
        self.assertNotIn("Blocking (cards that wait for this one)", html_out)
        self.assertIn('<ul class=rel-list><li><a href="child-one.html">', html_out)
        self.assertIn('<li><a href="child-two.html">', html_out)

    def test_match_markers_and_safe_area_padding(self):
        html_out = self._render()
        self.assertIn("<mark>live orders</mark>", html_out)
        self.assertNotIn("«live orders»", html_out)
        self.assertNotIn("↩", html_out)
        self.assertNotIn("⏎", html_out)
        self.assertIn("note line 1<br>line 2<br>matched", html_out)
        self.assertIn("padding:16px 16px calc(4rem + env(safe-area-inset-bottom))", html_out)


if __name__ == "__main__":
    unittest.main()
