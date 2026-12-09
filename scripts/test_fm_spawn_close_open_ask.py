#!/usr/bin/env python3
"""Tests: fm-spawn --close-finished keeps a tab whose job waits on an open owner menu (card ask-answer-wrong-session).

2026-11-14 07:31:17 local: the tab cap ran close-finished and closed wB:t1S7 (pane wB:p251, card egm-visuals-gate)
because Herdr marked it done, 68 s after it posted an ask menu in its channel. The owner's answer then ran in a fresh
side session (side-<channel>) instead of the asking pane.

Run: python3 scripts/test_fm_spawn_close_open_ask.py"""
import atexit, json, os, shutil, tempfile, unittest
from unittest import mock
from importlib.machinery import SourceFileLoader
from importlib.util import module_from_spec, spec_from_loader

HERE = os.path.dirname(os.path.abspath(__file__))
TMP = tempfile.mkdtemp(prefix="fm-close-ask-test-")
atexit.register(shutil.rmtree, TMP, True)
os.environ.update({"FM_SPAWN_STATE": os.path.join(TMP, "state"), "FM_SPAWN_ITEMS": os.path.join(TMP, "items.json"),
                   "FM_SPAWN_AGENTS": os.path.join(TMP, "agents.json"), "FM_SPAWN_ASKS": os.path.join(TMP, "asks.json"),
                   "FM_COORD": os.path.join(TMP, "coord.json"), "OMP_BOT_STACKS": os.path.join(TMP, "no-stacks.json")})
loader = SourceFileLoader("fm_spawn_close_ask_test", os.path.join(HERE, "fm-spawn"))
m = module_from_spec(spec_from_loader(loader.name, loader))
loader.exec_module(m)

TAB = {"tab_id": "wB:t1S7", "label": "refuse plan", "agent_status": "done"}
PANE = {"tab_id": "wB:t1S7", "pane_id": "wB:p251", "agent_status": "done", "agent": "omp"}
ITEMS = [{"id": "egm-visuals-gate", "s": "partial"}]


def write(name, obj):
    with open(os.path.join(TMP, name), "w") as f:
        json.dump(obj, f)


def decide(asks):
    write("agents.json", [{"paneId": "wB:p251", "tabId": "wB:t1S7", "channelId": "c1", "machine": "rig"}])
    if asks is None:
        p = os.path.join(TMP, "asks.json")
        with open(p, "w") as f:
            f.write("{broken")
    else:
        write("asks.json", {"sets": asks})
    with mock.patch.object(m, "dead_tab", return_value=None), mock.patch.object(m, "_receipt", return_value={}):
        [(_, close, why)] = m.plan_close([TAB], [PANE], ITEMS, {"wB:t1S7": "egm-visuals-gate"})
    return close, why


class CloseOpenAsk(unittest.TestCase):
    def test_open_menu_keeps_tab(self):
        close, why = decide([{"setId": "s1", "channelId": "c1", "createdAt": 1}])
        self.assertFalse(close)
        self.assertIn("open owner question", why)

    def test_answered_menu_allows_close(self):
        close, _ = decide([{"setId": "s1", "channelId": "c1", "answered": True, "closedAt": 2}])
        self.assertTrue(close)

    def test_menu_in_other_channel_allows_close(self):
        close, _ = decide([{"setId": "s1", "channelId": "c2"}])
        self.assertTrue(close)

    def test_unreadable_asks_keeps_tab(self):
        close, why = decide(None)
        self.assertFalse(close)
        self.assertIn("asks.json", why)


if __name__ == "__main__":
    unittest.main()
