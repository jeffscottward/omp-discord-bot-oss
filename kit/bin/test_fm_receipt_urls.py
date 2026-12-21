#!/usr/bin/env python3
"""Tests for URL-safe evidence/summary capping and truncated Discord URL rejection in kit/bin/fm."""
import importlib.machinery
import importlib.util
import os
import unittest

FM_PATH = os.path.join(os.path.dirname(os.path.realpath(__file__)), "fm")


def _load_fm_helpers():
    with open(FM_PATH) as f:
        src = f.read()
    # Extract helper definitions without executing CLI entrypoint.
    marker = "ANSWER_URL_RE = "
    end_marker = "def _append_answer("
    start = src.index(marker)
    end = src.index(end_marker)
    ns = {"re": __import__("re"), "OLD_TAILNET": "tail000000.ts.net", "time": __import__("time")}
    exec(src[start:end], ns)
    return ns


class FmReceiptUrlTests(unittest.TestCase):
    def setUp(self):
        self.ns = _load_fm_helpers()

    def test_fit_url_safe_never_cuts_mid_url(self):
        fit = self.ns["_fit_url_safe"]
        prefix = "x" * 280 + " tailnet: "
        url = "https://omarchy-rig.example-tailnet.ts.net/reports/yt-voice-zgUVAMLCWGk/"
        out = fit(prefix + url, 300)
        self.assertIn(url, out)
        self.assertTrue(out.endswith(url))

    def test_fit_url_safe_preserves_long_discord_url(self):
        fit = self.ns["_fit_url_safe"]
        prefix = "a" * 980 + " Discord "
        url = "https://discord.com/channels/1450000000008388608/1450000000268435456/1450000001463812096"
        out = fit(prefix + url, 1000)
        self.assertIn(url, out)

    def test_safe_answer_url_rejects_truncated_discord_url(self):
        safe = self.ns["_safe_answer_url"]
        self.assertEqual(
            safe("https://discord.com/channels/1450000000008388608/1450000000268435456/1581"),
            "",
        )
        full = "https://discord.com/channels/1450000000008388608/1450000000268435456/1450000001463812096"
        self.assertEqual(safe(full), full)
        dm = "https://discord.com/channels/@me/1450000000268435456/1450000001463812096"
        self.assertEqual(safe(dm), dm)


if __name__ == "__main__":
    unittest.main()
