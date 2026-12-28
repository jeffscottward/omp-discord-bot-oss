#!/usr/bin/env python3
"""Unit and independent edge-case tests for kit/dashboard/build-index.py (card dashboard-reports-cleanup)."""
import importlib.util
import json
import os
import tempfile
import unittest

SCRIPT = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "build-index.py")


def _load_mod():
    spec = importlib.util.spec_from_file_location("build_index_under_test", SCRIPT)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def _write(root, rel, content=""):
    full = os.path.join(root, rel)
    os.makedirs(os.path.dirname(full), exist_ok=True)
    mode = "wb" if isinstance(content, bytes) else "w"
    kwargs = {} if isinstance(content, bytes) else {"encoding": "utf-8"}
    with open(full, mode, **kwargs) as fh:
        fh.write(content)
    return full


class TestBuildIndex(unittest.TestCase):
    def setUp(self):
        self.mod = _load_mod()
        self.tmp = tempfile.TemporaryDirectory(prefix="test-build-index-")
        self.root = self.tmp.name

    def tearDown(self):
        self.tmp.cleanup()

    def test_excludes_redirect_stubs_and_internal_probes(self):
        _write(self.root, "bots/index.html",
               '<!doctype html><meta http-equiv="refresh" content="0;url=/reports/chief/?tab=services">')
        _write(self.root, "tiny-redir/index.html",
               "<META CONTENT='0;url=/somewhere' HTTP-EQUIV='Refresh'>")
        _write(self.root, "big-dash-redir/index.html",
               ("<!-- " + "x" * 1500 + " -->\n")
               + '<meta content="0;url=/reports/chief/?tab=running" http-equiv=refresh>')
        _write(self.root, "chief/index.html", "<title>Dashboard</title>")
        _write(self.root, "chief/darkbg-probe.html", "<title>white</title>")
        _write(self.root, "chief/sub/theme-PROBE.html", "<title>probe</title>")
        _write(self.root, "chief/reports/real.html", "<title>Real Report &amp; Notes</title>")

        entries = self.mod.build_reports(self.root)
        paths = {e["path"] for e in entries}
        self.assertEqual(paths, {"chief/reports/real.html"})
        self.assertEqual(entries[0]["title"], "Real Report & Notes")

    def test_excludes_silent_video_only_when_non_silent_sibling_exists(self):
        _write(self.root, "academy-media/titles.json", json.dumps({
            "lessons": {"delta-calls": {"title": "Use 95-delta calls instead of shares"}}
        }))
        _write(self.root, "academy-media/delta-calls/lesson.mp4", b"\x00\x00\x00\x18ftyp")
        _write(self.root, "academy-media/delta-calls/lesson.silent.mp4", b"\x00\x00\x00\x18ftyp")
        # Cross-extension and case-insensitive silent skip
        _write(self.root, "clip-dir/demo.webm", b"webm")
        _write(self.root, "clip-dir/demo.SILENT.MP4", b"mp4")
        # Standalone silent video with NO non-silent sibling is kept
        _write(self.root, "solo-dir/only.silent.mp4", b"mp4")
        # Fallback to humanized slug when missing from titles.json
        _write(self.root, "academy-media/new-lesson-slug/lesson.mp4", b"mp4")

        entries = self.mod.build_reports(self.root)
        by_path = {e["path"]: e for e in entries}
        self.assertIn("academy-media/delta-calls/lesson.mp4", by_path)
        self.assertNotIn("academy-media/delta-calls/lesson.silent.mp4", by_path)
        self.assertEqual(by_path["academy-media/delta-calls/lesson.mp4"]["title"],
                         "Use 95-delta calls instead of shares")
        self.assertEqual(by_path["academy-media/new-lesson-slug/lesson.mp4"]["title"],
                         "New Lesson Slug")
        self.assertIn("clip-dir/demo.webm", by_path)
        self.assertNotIn("clip-dir/demo.SILENT.MP4", by_path)
        self.assertIn("solo-dir/only.silent.mp4", by_path)

    def test_deduplicates_audio_format_twins_by_priority(self):
        # .m4a > .mp3 > .ogg > .wav
        _write(self.root, "voices/af_alloy.ogg", b"ogg")
        _write(self.root, "voices/af_alloy.m4a", b"m4a")
        _write(self.root, "voices/bf_emma.wav", b"wav")
        _write(self.root, "voices/bf_emma.ogg", b"ogg")
        _write(self.root, "yt-voice-zgUVAMLCWGk/index.html",
               "<title>Isolated Voice Sample — zgUVAMLCWGk</title>")
        _write(self.root, "yt-voice-zgUVAMLCWGk/zgUVAMLCWGk-voice-clean.wav", b"wav")
        _write(self.root, "yt-voice-zgUVAMLCWGk/zgUVAMLCWGk-voice-clean.mp3", b"mp3")

        entries = self.mod.build_reports(self.root)
        by_path = {e["path"]: e for e in entries}
        self.assertIn("voices/af_alloy.m4a", by_path)
        self.assertNotIn("voices/af_alloy.ogg", by_path)
        self.assertEqual(by_path["voices/af_alloy.m4a"]["title"], "Kokoro voice: af_alloy")
        self.assertIn("voices/bf_emma.ogg", by_path)
        self.assertNotIn("voices/bf_emma.wav", by_path)
        self.assertIn("yt-voice-zgUVAMLCWGk/zgUVAMLCWGk-voice-clean.mp3", by_path)
        self.assertNotIn("yt-voice-zgUVAMLCWGk/zgUVAMLCWGk-voice-clean.wav", by_path)
        self.assertEqual(
            by_path["yt-voice-zgUVAMLCWGk/zgUVAMLCWGk-voice-clean.mp3"]["title"],
            "Isolated Voice Sample — zgUVAMLCWGk (Audio)",
        )

    def test_media_title_fallbacks_info_json_parent_html_and_transcript(self):
        # 1. info.json with generic "Video by ..." -> uploader + first non-hashtag desc line
        _write(self.root, "reel-abc/reel.mp3", b"mp3")
        _write(self.root, "reel-abc/reel.info.json", json.dumps({
            "title": "Video by spreadstrader",
            "uploader": "Harry | Spreads Trading",
            "description": "#options\nTake this spread setup",
        }))
        # 2. cryptic IG shortcode + info.json
        _write(self.root, "exampleorg-reel/DeBCHBbOXCb.m4a", b"m4a")
        _write(self.root, "exampleorg-reel/DeBCHBbOXCb.info.json", json.dumps({
            "title": "Video by millee.md",
            "uploader": "Michael Ly",
            "description": "Do you agree with the list?",
        }))
        # 3. media/ subfolder falls back to parent index.html (and ignores redirect-stub index.html)
        _write(self.root, "gex-topic/index.html", "<title>GEX Context Analysis</title>")
        _write(self.root, "gex-topic/media/reel.mp4", b"mp4")
        # 4. transcript.md fallback when no index.html and no info.json
        _write(self.root, "talk-dir/reel.mp4", b"mp4")
        _write(self.root, "talk-dir/transcript.md", "# Deep Dive on Volatility\nbody")
        # 5. redirect-stub index.html must be ignored so info.json wins
        _write(self.root, "stub-dir/index.html",
               '<meta http-equiv="refresh" content="0;url=/reports/chief/">')
        _write(self.root, "stub-dir/reel.mp4", b"mp4")
        _write(self.root, "stub-dir/reel.info.json", json.dumps({"title": "Actual Reel Title"}))

        entries = self.mod.build_reports(self.root)
        by_path = {e["path"]: e for e in entries}
        self.assertEqual(by_path["reel-abc/reel.mp3"]["title"],
                         "Harry | Spreads Trading: Take this spread setup")
        self.assertEqual(by_path["exampleorg-reel/DeBCHBbOXCb.m4a"]["title"],
                         "Michael Ly: Do you agree with the list?")
        self.assertEqual(by_path["gex-topic/media/reel.mp4"]["title"],
                         "GEX Context Analysis (Video)")
        self.assertEqual(by_path["talk-dir/reel.mp4"]["title"], "Deep Dive on Volatility")
        self.assertEqual(by_path["stub-dir/reel.mp4"]["title"], "Actual Reel Title")

    def test_generic_pdf_titles(self):
        _write(self.root, "vertex-golive/index.html", "<title>Vertex Go-Live Readiness</title>")
        _write(self.root, "vertex-golive/report.pdf", b"%PDF-1.7\n")
        _write(self.root, "orphan-pdf-topic/report.pdf", b"%PDF-1.7\n")
        _write(self.root, "custom-pdf/my-custom-doc.pdf", b"%PDF-1.7\n")

        entries = self.mod.build_reports(self.root)
        by_path = {e["path"]: e for e in entries}
        self.assertEqual(by_path["vertex-golive/report.pdf"]["title"], "Vertex Go-Live Readiness (PDF)")
        self.assertEqual(by_path["orphan-pdf-topic/report.pdf"]["title"], "Orphan Pdf Topic (PDF)")
        self.assertEqual(by_path["custom-pdf/my-custom-doc.pdf"]["title"], "my-custom-doc.pdf")

    def test_disambiguates_duplicate_titles_across_and_within_folders(self):
        _write(self.root, "proj-a/egm/review/critic_report.md", "# Stage 7: Critic Review\n")
        _write(self.root, "proj-b/egm/review/critic_report.md", "# Stage 7: Critic Review\n")
        # Same folder collision with different stems
        _write(self.root, "same-dir/report-a.md", "# Shared Heading\n")
        _write(self.root, "same-dir/report-b.md", "# Shared Heading\n")
        # Unique title stays untouched
        _write(self.root, "solo/summary.md", "# Completely Unique Title\n")

        entries = self.mod.build_reports(self.root)
        by_path = {e["path"]: e for e in entries}
        self.assertEqual(by_path["proj-a/egm/review/critic_report.md"]["title"],
                         "proj-a — Stage 7: Critic Review")
        self.assertEqual(by_path["proj-b/egm/review/critic_report.md"]["title"],
                         "proj-b — Stage 7: Critic Review")
        self.assertEqual(by_path["same-dir/report-a.md"]["title"],
                         "same-dir — Shared Heading (report-a)")
        self.assertEqual(by_path["same-dir/report-b.md"]["title"],
                         "same-dir — Shared Heading (report-b)")
        self.assertEqual(by_path["solo/summary.md"]["title"], "Completely Unique Title")

    def test_malformed_json_and_binary_resilience(self):
        _write(self.root, "academy-media/titles.json", "{not valid json")
        _write(self.root, "academy-media/some-slug/lesson.mp4", b"\xff\xfe\x00\x01")
        _write(self.root, "bad-info/reel.mp4", b"\xff\xfe")
        _write(self.root, "bad-info/reel.info.json", "[1, 2, 3]")
        # Multiple ambiguous info.json files with no stem match -> falls back to folder slug
        _write(self.root, "multi-info/reel.mp4", b"mp4")
        _write(self.root, "multi-info/a.info.json", json.dumps({"title": "A"}))
        _write(self.root, "multi-info/b.info.json", json.dumps({"title": "B"}))

        entries = self.mod.build_reports(self.root)
        by_path = {e["path"]: e for e in entries}
        self.assertEqual(by_path["academy-media/some-slug/lesson.mp4"]["title"], "Some Slug")
        self.assertEqual(by_path["bad-info/reel.mp4"]["title"], "Bad Info")
        self.assertEqual(by_path["multi-info/reel.mp4"]["title"], "Multi Info")
        # title_of must not open binary files
        self.assertIsNone(self.mod.title_of("/nonexistent/binary.mp4", "video"))
        self.assertIsNone(self.mod.title_of("/nonexistent/doc.pdf", "pdf"))

    def test_a_second_name_of_a_folder_is_listed_once(self):
        """Card chief-internal-rename: `chief` is a link to `chief` after scripts/mc-host-rename."""
        _write(self.root, "chief/archive/a.html", "<title>A</title>" + "x" * 2000)
        _write(self.root, "chief/index.html", "<title>Dashboard</title>" + "x" * 2000)
        os.symlink("chief", os.path.join(self.root, "firstmate"))  # old-name-ok: link
        self.assertEqual([e["path"] for e in self.mod.build_reports(self.root)], ["chief/archive/a.html"])


if __name__ == "__main__":
    unittest.main()
