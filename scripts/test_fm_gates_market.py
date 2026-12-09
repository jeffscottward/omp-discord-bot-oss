"""NYSE calendar and market windows in fm_gates (card flow-unblock-engine, owner 2026-11-26).

config/nyse-calendar.json is the one runtime table for scripts/fm_gates.py and src/marketcal.ts (test/marketcal.test.ts
runs the same cases on the TypeScript reader).
"""
import datetime
import json
import os
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import fm_gates  # noqa: E402

TABLE = os.path.join(HERE, "..", "config", "nyse-calendar.json")
D = datetime.datetime


def reload(path=None):
    """Read the table again (optionally another file)."""
    if path is None:
        os.environ.pop("FM_NYSE_CALENDAR", None)
    else:
        os.environ["FM_NYSE_CALENDAR"] = path
    fm_gates._CAL = None


class Table(unittest.TestCase):
    def setUp(self):
        reload()

    def test_table_covers_the_tested_years(self):
        """Fixed years, so CI never turns red on a date; fm-unblock --heal files a card when the next year is missing."""
        self.assertTrue({2025, 2026, 2027, 2028} <= fm_gates.calendar()["years"])

    def test_table_days_are_weekdays_and_disjoint(self):
        cal = fm_gates.calendar()
        self.assertTrue(cal["holidays"] and cal["early"])
        self.assertTrue(all(d.weekday() < 5 for d in cal["holidays"] | cal["early"]))
        self.assertFalse(cal["holidays"] & cal["early"])

    def test_known_days(self):
        self.assertIsNone(fm_gates.close_min(datetime.date(2026, 11, 26)))  # Thanksgiving
        self.assertIsNone(fm_gates.close_min(datetime.date(2026, 11, 28)))  # Saturday
        self.assertEqual(fm_gates.close_min(datetime.date(2026, 11, 27)), fm_gates.EARLY_CLOSE_MIN)
        self.assertEqual(fm_gates.close_min(datetime.date(2026, 11, 30)), fm_gates.CLOSE_MIN)
        self.assertIsNone(fm_gates.close_min(datetime.date(2025, 1, 9)))  # national day of mourning

    def test_unreadable_table_fails_closed(self):
        with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False) as f:
            f.write("{not json")
        try:
            reload(f.name)
            self.assertTrue(fm_gates.market_hours(D(2026, 11, 26, 11, 0)))  # Thanksgiving counts as a trading day
            self.assertFalse(fm_gates.service_start_ok(D(2026, 11, 26, 11, 0)))
        finally:
            os.unlink(f.name)
            reload()

    def test_day_outside_table_is_a_16h_trading_day(self):
        self.assertEqual(fm_gates.close_min(datetime.date(2035, 11, 22)), fm_gates.CLOSE_MIN)  # Thanksgiving 2035


class Windows(unittest.TestCase):
    def setUp(self):
        reload()

    def test_market_hours(self):
        mh = fm_gates.market_hours
        self.assertFalse(mh(D(2026, 11, 26, 11, 0)))  # Thanksgiving
        self.assertTrue(mh(D(2026, 11, 27, 12, 59)))
        self.assertFalse(mh(D(2026, 11, 27, 13, 0)))  # early close
        self.assertFalse(mh(D(2026, 11, 30, 8, 29)))
        self.assertTrue(mh(D(2026, 11, 30, 8, 30)))  # 1 h before the open
        self.assertFalse(mh(D(2026, 11, 30, 16, 0)))
        self.assertFalse(mh(D(2026, 11, 28, 11, 0)))  # Saturday

    def test_market_closed_window(self):
        card = {"id": "x", "window": "market-closed"}
        self.assertFalse(fm_gates.window_closed(card, D(2026, 11, 26, 12, 5)))  # holiday: open at once
        self.assertTrue(fm_gates.window_closed(card, D(2026, 11, 30, 10, 0)))
        self.assertTrue(fm_gates.window_closed(card, D(2026, 11, 30, 9, 0)))  # pre-open buffer
        self.assertFalse(fm_gates.window_closed(card, D(2026, 11, 30, 8, 0)))
        self.assertIsNone(fm_gates.time_gate(card, D(2026, 11, 26, 12, 5)))

    def test_service_window(self):
        ok = fm_gates.service_start_ok
        self.assertTrue(ok(D(2026, 11, 26, 12, 5)))  # holiday: any time
        self.assertTrue(ok(D(2026, 4, 3, 10, 0)))  # Good Friday
        self.assertFalse(ok(D(2026, 11, 27, 12, 59)))
        self.assertTrue(ok(D(2026, 11, 27, 13, 0)))  # early close
        self.assertFalse(ok(D(2026, 11, 27, 2, 0)))  # first morning after the holiday
        self.assertFalse(ok(D(2026, 11, 30, 2, 0)))  # Monday morning after the weekend (as before)
        self.assertTrue(ok(D(2026, 12, 1, 2, 0)))
        self.assertFalse(ok(D(2026, 12, 1, 7, 36)))
        self.assertTrue(ok(D(2026, 11, 28, 12, 0)))  # Saturday
        self.assertFalse(ok(D(2026, 1, 20, 2, 0)))  # Tuesday after the MLK Day holiday

    def test_aware_epoch_inputs_across_dst(self):
        tz = fm_gates._et(0).tzinfo
        at = lambda *a: D(*a, tzinfo=tz).timestamp()
        self.assertTrue(fm_gates.market_hours(at(2026, 7, 2, 12, 59)))  # EDT (-04:00)
        self.assertFalse(fm_gates.market_hours(at(2026, 7, 3, 12, 0)))  # Independence Day observed
        self.assertTrue(fm_gates.service_start_ok(at(2026, 3, 10, 2, 0)))  # Tuesday after the DST change
        self.assertFalse(fm_gates.service_start_ok(at(2026, 3, 9, 2, 0)))  # Monday morning
        utc = datetime.timezone.utc
        self.assertFalse(fm_gates.market_hours(D(2026, 11, 27, 18, 0, tzinfo=utc)))  # 13:00 ET, early close
        self.assertTrue(fm_gates.market_hours(D(2026, 11, 27, 17, 59, tzinfo=utc)))

    def test_unknown_window_fails_closed(self):
        self.assertTrue(fm_gates.window_closed({"window": "nope"}, D(2026, 11, 26, 12, 0)))

    def test_next_window_open(self):
        tz = fm_gates._et(0).tzinfo
        at = lambda *a: D(*a, tzinfo=tz).timestamp()
        self.assertTrue(fm_gates.next_window_open("market-closed", at(2026, 11, 26, 12, 5)).startswith("2026-11-26T12:05"))
        self.assertTrue(fm_gates.next_window_open("remote-vps-deploy", at(2026, 11, 26, 12, 5)).startswith("2026-11-26T12:05"))
        self.assertTrue(fm_gates.next_window_open("market-closed", at(2026, 11, 27, 10, 7)).startswith("2026-11-27T13:00:00"))
        self.assertTrue(fm_gates.next_window_open("remote-vps-deploy", at(2026, 11, 27, 10, 7)).startswith("2026-11-27T13:00:00"))
        self.assertTrue(fm_gates.next_window_open("market-closed", at(2026, 11, 30, 10, 7)).startswith("2026-11-30T16:00:00"))


if __name__ == "__main__":
    unittest.main()
