#!/usr/bin/env python3
"""Python conformance + ReDoS test for the shared Vertex arming gate corpus."""

import json
import os
import sys
import time
import unittest

HERE = os.path.dirname(os.path.realpath(__file__))
ROOT = os.path.dirname(HERE)
sys.path.insert(0, HERE)
import fm_vertex_gate  # noqa: E402

CORPUS_PATH = os.path.join(ROOT, "config", "vertex-arm-gate-corpus.json")


def eval_case(case: dict) -> bool:
    risk = str(case.get("risk") or "").strip().lower()
    if risk in ("arming", "orders", "risk-settings"):
        return True
    stack = str(case.get("stack") or "").strip().lower()
    area_root = str(case.get("area") or "").strip().lower().split(":", 1)[0].strip()
    is_vertex = stack in ("vertex", "vertex-ui") or area_root in ("vertex", "vertex-ui")
    prose = "\n".join(x for x in (case.get("t", ""), case.get("action", ""), case.get("n", "")) if x)
    if not prose:
        prose = str(case.get("cardId") or case.get("id") or "")
    if is_vertex:
        return fm_vertex_gate.vertex_gate_hit(prose) is not None
    if "vertex" in prose.lower():
        return fm_vertex_gate.vertex_gate_hit(fm_vertex_gate.strip_meta_clause_for_non_vertex(prose)) is not None
    return False


class TestVertexGateCorpus(unittest.TestCase):
    def test_shared_corpus(self):
        with open(CORPUS_PATH, "r", encoding="utf-8") as fh:
            corpus = json.load(fh)
        cases = corpus["cases"]
        self.assertGreaterEqual(len(cases), 70)
        for case in cases:
            with self.subTest(id=case["id"]):
                got = eval_case(case)
                self.assertEqual(
                    got,
                    case["expectBlocked"],
                    f"case {case['id']} ({case.get('t')!r}): got {got}, expected {case['expectBlocked']}",
                )

    def test_redos_200kb_whitespace_is_linear(self):
        # 200 KB adversarial whitespace/newline payload that previously took 39.7s in SOFT_UNWRAP_RE
        payload = (" " * 200 + "\n") * 1000 + "Vertex UI: show armed status pill on strategy header"
        t0 = time.perf_counter()
        hit = fm_vertex_gate.vertex_gate_hit(payload)
        elapsed_ms = (time.perf_counter() - t0) * 1000.0
        self.assertIsNone(hit)
        self.assertLess(elapsed_ms, 50.0, f"ReDoS regression: took {elapsed_ms:.1f}ms")

    def test_redos_200kb_single_line_spaces_and_tokens(self):
        for payload, want_hit in (
            ("take " + " " * 200_000 + "live", True),
            ("a" * 200_000, False),
            ("arm " * 20_000, True),
            (" " * 200_000 + "Vertex UI: show armed status pill", False),
            ("execution delay " * 10_000, False),
            ("trade concentration " * 10_000, False),
            ("Update " + "trade concentration " * 10_000, False),
        ):
            t0 = time.perf_counter()
            hit = fm_vertex_gate.vertex_gate_hit(payload)
            elapsed_ms = (time.perf_counter() - t0) * 1000.0
            self.assertEqual(hit is not None, want_hit)
            self.assertLess(elapsed_ms, 250.0, f"ReDoS regression on {payload[:20]!r}: {elapsed_ms:.1f}ms")

    def test_redos_raw_has_sensitive_token_spaces(self):
        # Stress lookaheads directly without strip_guard_rails collapsing whitespace.
        for payload, want_hit in (
            ("Update trade" + " " * 200_000 + "concentration" + " " * 200_000 + "audit", False),
            ("Update trade concentration" + " " * 200_000 + "x", False),
            ("Update trade concentration" + " " * 200_000 + "cap", True),
            ("Update trade concentration to" + " " * 200_000 + "x", False),
            ("Update trade concentration -" + " " * 200_000 + "x", False),
        ):
            t0 = time.perf_counter()
            got = fm_vertex_gate.has_sensitive_token(payload)
            elapsed_ms = (time.perf_counter() - t0) * 1000.0
            self.assertEqual(got, want_hit)
            self.assertLess(elapsed_ms, 250.0, f"Raw ReDoS regression on {payload[:28]!r}: {elapsed_ms:.1f}ms")


if __name__ == "__main__":
    unittest.main()
