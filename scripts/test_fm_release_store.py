#!/usr/bin/env python3
"""Tests for the host-only release store (card bwrap-elevated-profile-release-store)."""
import fcntl
import itertools
import json
import os
import shutil
import sys
import tempfile
import threading
import time
import unittest
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import fm_release_store as rs  # noqa: E402
import fm_start_policy  # noqa: E402


class ReleaseStoreTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.dir = os.path.join(self.tmp, "releases")
        p = mock.patch.object(rs, "releases_dir", lambda home=None: self.dir)
        p.start()
        self.addCleanup(p.stop)
        os.environ.pop("FM_ISOLATE_ACTIVE", None)

    _real_dir = staticmethod(rs.releases_dir)

    def test_risk_change_revokes_old_profile(self):
        rs.set_host_risk("c1", "service-deploy")
        rs.sync_card(self.card())
        rs.sync_card(self.card(risk="ingest-install"), grant_ok=False)
        self.assertFalse(rs.is_released("c1", "service-deploy"))
        self.assertFalse(rs.is_released("c1", "ingest-install"))
        rs.set_host_risk("c1", "ingest-install")
        rs.sync_card(self.card(risk="ingest-install"))
        self.assertTrue(rs.is_released("c1", "ingest-install"))
        rs.sync_card(self.card(risk="code"))
        self.assertFalse(rs.is_released("c1", "ingest-install"))

    def test_risk_change_never_grants(self):
        # A job wrote autostart into items.json; a later host `fm field risk` must not create the record.
        self.assertEqual(rs.sync_card(self.card(), grant_ok=False), "")
        self.assertFalse(rs.is_released("c1", "service-deploy"))

    def test_hardlinked_record_rejected(self):
        p = rs.grant("c1", "service-deploy")
        os.link(p, os.path.join(self.tmp, "hl"))
        self.assertFalse(rs.is_released("c1", "service-deploy"))

    def card(self, **kw):
        c = {"id": "c1", "risk": "service-deploy", "autostart": "1"}
        c.update(kw)
        return c

    def test_fields_alone_do_not_release(self):
        self.assertFalse(rs.card_profile_released(self.card(), "service-deploy"))
        self.assertFalse(fm_start_policy.released(self.card(), "service-deploy"))

    def test_tag_alone_does_not_release(self):
        c = self.card(autostart=None, tags=["autostart"])
        rs.grant("c1", "service-deploy")
        self.assertFalse(fm_start_policy.released(c, "service-deploy"))

    def test_grant_releases_only_that_profile(self):
        rs.grant("c1", "service-deploy")
        self.assertTrue(rs.card_profile_released(self.card(), "service-deploy"))
        self.assertFalse(rs.card_profile_released(self.card(risk="ingest-install"), "ingest-install"))
        self.assertFalse(rs.card_profile_released(self.card(id="c2"), "service-deploy"))

    def test_record_needs_autostart_field(self):
        rs.grant("c1", "service-deploy")
        self.assertFalse(rs.card_profile_released(self.card(autostart=None), "service-deploy"))

    def test_sandbox_cannot_grant_or_revoke(self):
        with mock.patch.dict(os.environ, {"FM_ISOLATE_ACTIVE": "1"}):
            with self.assertRaises(PermissionError):
                rs.grant("c1", "service-deploy")
            note = rs.sync_card(self.card())
            self.assertIn("NOT ", note)
        self.assertFalse(rs.is_released("c1", "service-deploy"))

    def test_readonly_dir_blocks_grant(self):
        os.makedirs(self.dir, mode=0o700)
        rs.set_host_risk("c1", "service-deploy")
        os.chmod(self.dir, 0o500)
        self.addCleanup(os.chmod, self.dir, 0o700)
        if os.access(self.dir, os.W_OK):
            self.skipTest("running as root")
        self.assertIn("NOT written", rs.sync_card(self.card()))
        self.assertFalse(rs.is_released("c1", "service-deploy"))

    def test_job_written_risk_is_not_granted(self):
        # A job wrote risk service-deploy into items.json; a later host autostart 1 must not grant it.
        self.assertIn("NOT recorded", rs.sync_card(self.card()))
        self.assertFalse(rs.is_released("c1", "service-deploy"))
        rs.set_host_risk("c1", "code")
        self.assertIn("NOT recorded", rs.sync_card(self.card()))
        rs.set_host_risk("c1", "service-deploy")
        rs.sync_card(self.card())
        self.assertTrue(rs.is_released("c1", "service-deploy"))

    def test_sandbox_cannot_set_marker(self):
        with mock.patch.dict(os.environ, {"FM_ISOLATE_ACTIVE": "1"}):
            self.assertIn("NOT written", rs.set_host_risk("c1", "service-deploy"))
        self.assertEqual(rs.host_risk("c1"), "")

    def test_sync_card_grants_and_revokes(self):
        rs.set_host_risk("c1", "service-deploy")
        rs.sync_card(self.card())
        self.assertTrue(rs.is_released("c1", "service-deploy"))
        rs.sync_card(self.card(autostart=None))
        self.assertFalse(rs.is_released("c1", "service-deploy"))

    def test_clearing_autostart_records_the_hold_time(self):
        self.assertEqual(rs.held_at("c1"), 0)
        rs.sync_card(self.card(autostart=None), grant_ok=False)  # `fm field risk` on an unreleased card is no hold
        self.assertEqual(rs.held_at("c1"), 0)
        with mock.patch.object(rs.time, "time", return_value=5.5):
            rs.sync_card(self.card(autostart=None))
        self.assertEqual(rs.held_at("c1"), 5500)
        with mock.patch.object(rs.time, "time", return_value=6), mock.patch("builtins.print"):
            self.assertEqual(rs.main(["revoke", "c1"]), 0)
        self.assertEqual(rs.held_at("c1"), 6000)
        os.chmod(os.path.join(self.dir, "c1.held"), 0o666)  # not trusted: every pick is held
        self.assertEqual(rs.held_at("c1"), float("inf"))
        with mock.patch.dict(os.environ, {"FM_ISOLATE_ACTIVE": "1"}):
            self.assertIn("NOT written", rs.sync_card(self.card(id="c2", autostart=None)))
        self.assertEqual(rs.held_at("c2"), 0)

    def test_granted_at_is_the_time_of_a_trusted_record(self):
        self.assertEqual(rs.granted_at("c1"), 0)
        with mock.patch.object(rs.time, "time", return_value=5.5):
            p = rs.grant("c1", "service-deploy")
        self.assertEqual(rs.granted_at("c1"), 5999)
        with open(p, "w", encoding="utf-8") as f:
            json.dump({"card": "c1", "profile": "service-deploy", "at": "x"}, f)
        self.assertEqual(rs.granted_at("c1"), 0)
        self.assertTrue(rs.is_released("c1", "service-deploy"))
        rs.revoke("c1")
        self.assertEqual(rs.granted_at("c1"), 0)

    def test_risk_change_that_drops_a_release_is_a_hold(self):
        rs.set_host_risk("c1", "service-deploy")
        rs.sync_card(self.card())
        self.assertEqual(rs.held_at("c1"), 0)
        with mock.patch.object(rs.time, "time", return_value=7):
            rs.sync_card(self.card(risk="code"), grant_ok=False)
        self.assertEqual(rs.held_at("c1"), 7000)

    def test_risk_change_without_autostart_holds_the_used_pick(self):
        # A sandboxed job cleared autostart, so the record is still there. A host `fm field risk` drops the record: picks
        # up to its grant time stay used, and a newer pick (one that autogrind is applying or retries) still counts.
        off = self.card(autostart=None)
        with mock.patch.object(rs.time, "time", return_value=5.5):
            rs.grant("c1", "service-deploy")
        with mock.patch.object(rs.time, "time", return_value=9):
            rs.sync_card(off, grant_ok=False)
            self.assertFalse(rs.is_released("c1", "service-deploy"))
            self.assertEqual(rs.held_at("c1"), 5999)
            rs.sync_card(off, grant_ok=False)  # nothing left to drop: the time stays
            self.assertEqual(rs.held_at("c1"), 5999)

    def test_hold_at_the_grant_time_never_moves_a_later_hold_back(self):
        with mock.patch.object(rs.time, "time", return_value=20):
            rs.hold("c1")
        with mock.patch.object(rs.time, "time", return_value=5):
            rs.grant("c1", "service-deploy")
        rs.sync_card(self.card(autostart=None), grant_ok=False)
        self.assertEqual(rs.held_at("c1"), 20000)
        os.chmod(os.path.join(self.dir, "c1.held"), 0o666)  # not trusted: every pick stays held
        rs.grant("c1", "service-deploy")
        rs.sync_card(self.card(autostart=None), grant_ok=False)
        self.assertEqual(rs.held_at("c1"), float("inf"))

    def test_record_stays_when_the_hold_cannot_be_written(self):
        rs.grant("c1", "service-deploy")
        off = self.card(autostart=None)
        with mock.patch.object(rs, "_write_marker", side_effect=OSError("disk full")):
            self.assertIn("NOT written", rs.sync_card(off, grant_ok=False))
        self.assertGreater(rs.granted_at("c1"), 0)  # the used pick stays used, and the next run repairs it
        rs.sync_card(off, grant_ok=False)
        self.assertFalse(rs.is_released("c1", "service-deploy"))
        self.assertGreater(rs.held_at("c1"), 0)

    def test_lowered_risk_holds_from_now(self):
        """Card autogrind-risk-lowering-holds-pick: the owner lowers the risk; with or without a record and autostart."""
        for rec, autostart, new, was in itertools.product((True, False), ("1", None), ("code", "", "ingest-install"),
                                                          (("service-deploy", ""), ("code", "service-deploy"))):
            with self.subTest(rec=rec, autostart=autostart, new=new, was=was):
                shutil.rmtree(self.dir, ignore_errors=True)
                if rec:
                    with mock.patch.object(rs.time, "time", return_value=5):
                        rs.grant("c1", "service-deploy")
                with mock.patch.object(rs.time, "time", return_value=9):
                    rs.sync_card(self.card(risk=new, autostart=autostart), grant_ok=False, was=was)
                self.assertEqual(rs.held_at("c1"), 9000)
                self.assertFalse(rs.is_released("c1", "service-deploy"))

    def test_raised_or_unchanged_risk_is_no_hold(self):
        for was in (("code", ""), ("code", "code"), ("service-deploy", ""), ("service-deploy", "service-deploy"), ("", "")):
            rs.sync_card(self.card(autostart=None), grant_ok=False, was=was)
            self.assertEqual(rs.held_at("c1"), 0, was)

    def test_step_of_a_release_pick_is_no_new_hold(self):
        with mock.patch.dict(os.environ, {rs.RELEASE_STEP_ENV: "1"}):
            rs.sync_card(self.card(autostart=None), grant_ok=False, was=("service-deploy", "ingest-install"))
        self.assertEqual(rs.held_at("c1"), 0)

    def test_failed_hold_still_drops_the_records_of_other_profiles(self):
        for autostart, grant_ok in (("1", False), (None, False), (None, True)):
            with self.subTest(autostart=autostart, grant_ok=grant_ok):
                rs.grant("c1", "service-deploy")
                with mock.patch.object(rs, "_write_marker", side_effect=OSError("disk full")):
                    note = rs.sync_card(self.card(risk="code", autostart=autostart), grant_ok=grant_ok, was=("service-deploy", ""))
                self.assertIn("hold NOT written (disk full)", note)
                self.assertFalse(rs.is_released("c1", "service-deploy"))
        rs.grant("c1", "service-deploy")
        with mock.patch.object(rs, "_write_marker", side_effect=OSError("disk full")):
            rs.sync_card(self.card(autostart=None))  # `autostart -`: the release ends in any case
        self.assertFalse(rs.is_released("c1", "service-deploy"))

    def test_pick_held(self):
        for held, at, want in ((0, "5", False), (0, "0", False), (7, "", False), (7, "7", True), (7, "8", False), (7, "x", True)):
            with self.subTest(held=held, at=at), mock.patch.object(rs, "held_at", return_value=held), \
                    mock.patch.dict(os.environ, {rs.PICK_AT_ENV: at}):
                self.assertIs(rs.pick_held("c1"), want)

    def test_revoke_command_waits_for_the_tracker_lock(self):
        d = os.path.join(self.tmp, "Documents", "reports", "web", "firstmate")
        os.makedirs(d)
        with mock.patch.dict(os.environ, {"HOME": self.tmp}), open(os.path.join(d, "items.json.lock"), "a+") as lk:
            fcntl.flock(lk, fcntl.LOCK_EX)
            with mock.patch.object(rs, "revoke") as revoke:
                t = threading.Thread(target=rs.main, args=(["revoke", "c1"],))
                t.start()
                t.join(0.3)
                self.assertFalse(revoke.called)
                fcntl.flock(lk, fcntl.LOCK_UN)
                t.join(5)
                self.assertTrue(revoke.called)

    def test_dropped_record_without_a_grant_time_holds_from_now(self):
        p = rs.grant("c1", "service-deploy")
        with open(p, "w", encoding="utf-8") as f:
            json.dump({"card": "c1", "profile": "service-deploy", "at": "x"}, f)
        with mock.patch.object(rs.time, "time", return_value=9):
            rs.sync_card(self.card(autostart=None), grant_ok=False)
        self.assertEqual(rs.held_at("c1"), 9000)

    def test_symlink_and_foreign_records_rejected(self):
        os.makedirs(self.dir, mode=0o700)
        real = os.path.join(self.tmp, "real.json")
        with open(real, "w") as f:
            f.write('{"card":"c1","profile":"service-deploy"}')
        os.symlink(real, os.path.join(self.dir, "c1.service-deploy.json"))
        self.assertFalse(rs.is_released("c1", "service-deploy"))
        os.unlink(os.path.join(self.dir, "c1.service-deploy.json"))
        with open(os.path.join(self.dir, "c1.service-deploy.json"), "w") as f:
            f.write('{"card":"c9","profile":"service-deploy"}')
        self.assertFalse(rs.is_released("c1", "service-deploy"))
        rs.grant("c1", "service-deploy")
        os.chmod(os.path.join(self.dir, "c1.service-deploy.json"), 0o666)
        self.assertFalse(rs.is_released("c1", "service-deploy"))

    def test_profile_for_card_needs_record(self):
        import fm_isolate

        c = self.card()
        self.assertEqual(fm_isolate.profile_for_card(c), "autogrind")
        self.assertEqual(fm_isolate.resume_profile("service-deploy", c), "autogrind")
        self.assertEqual(fm_isolate.resolve_profile("auto", card=c, label="🤖 x"), "autogrind")
        rs.grant("c1", "service-deploy")
        self.assertEqual(fm_isolate.profile_for_card(c), "service-deploy")
        self.assertEqual(fm_isolate.profile_for_card(self.card(risk="ingest-install")), "autogrind")

    def test_bad_ids_rejected(self):
        for cid in ("../x", "", "a/b"):
            self.assertFalse(rs.is_released(cid, "service-deploy"))
            with self.assertRaises(ValueError):
                rs.grant(cid, "service-deploy")
        with self.assertRaises(ValueError):
            rs.grant("c1", "autogrind")

    def test_store_is_readonly_in_bwrap_profile(self):
        import fm_isolate

        self.assertIn(".local/state/fm-spawn", fm_isolate.HOME_RW_EXCEPT_RO_RELS)
        with mock.patch.dict(os.environ, {"FM_RELEASES_DIR": "/tmp/evil"}):
            self.assertEqual(self._real_dir("/h"), "/h/.local/state/fm-spawn/releases")


class FmCliTest(unittest.TestCase):
    """kit/bin/fm field: only setting autostart on the host grants; a risk change on a card whose autostart a job
    wrote into items.json does not (diff review)."""

    def test_fm_field_grant_rules(self):
        import json
        import subprocess

        home = tempfile.mkdtemp()
        fmdir = os.path.join(home, "fm")
        os.makedirs(fmdir)
        with open(os.path.join(fmdir, "items.json"), "w") as f:
            json.dump({"items": [{"id": "c1", "s": "planned", "t": "x", "autostart": "1"}]}, f)
        fm = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "kit", "bin", "fm")
        env = {k: v for k, v in os.environ.items() if k not in ("FM_ISOLATE_ACTIVE", "FM_ITEMS")}
        env.update(HOME=home, FM_DIR=fmdir)

        def fm_run(*a):
            return subprocess.run([sys.executable, fm, *a], env=env, capture_output=True, text=True, timeout=60)

        # A test tracker keeps its records next to items.json, never in the live store under HOME.
        rel = os.path.join(fmdir, ".local", "state", "fm-spawn", "releases", "c1.service-deploy.json")
        r = fm_run("field", "c1", "risk", "service-deploy")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertFalse(os.path.exists(rel), "a risk change must not grant")
        r = fm_run("field", "c1", "autostart", "1")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertTrue(os.path.exists(rel), r.stderr)  # risk was set by this host fm (marker)
        fm_run("field", "c1", "autostart", "-")
        # A job writes risk straight into items.json: no marker change, so autostart 1 records nothing new.
        items = os.path.join(fmdir, "items.json")
        d = json.load(open(items))
        d["items"][0]["risk"] = "ingest-install"
        json.dump(d, open(items, "w"))
        fm_run("field", "c1", "autostart", "1")
        self.assertFalse(os.path.exists(rel.replace("service-deploy", "ingest-install")), "job-written risk granted")
        d["items"][0]["risk"] = "service-deploy"
        json.dump(d, open(items, "w"))
        fm_run("field", "c1", "autostart", "1")
        self.assertTrue(os.path.exists(rel))
        r = fm_run("field", "c1", "autostart", "-")
        self.assertFalse(os.path.exists(rel))
        self.assertFalse(os.path.exists(os.path.join(home, ".local", "state", "fm-spawn", "releases")))
        # fm-spawn's task-line Risk raise (FM_RISK_NO_MARKER=1) changes the field, never the host marker.
        d = json.load(open(items))
        d["items"].append({"id": "c2", "s": "planned", "t": "y", "autostart": "1"})
        json.dump(d, open(items, "w"))
        r = subprocess.run([sys.executable, fm, "field", "c2", "risk", "service-deploy"], env={**env, "FM_RISK_NO_MARKER": "1"},
                           capture_output=True, text=True, timeout=60)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertFalse(os.path.exists(rel.replace("c1.", "c2.")), "task-line risk granted")
        fm_run("field", "c2", "autostart", "1")
        self.assertFalse(os.path.exists(rel.replace("c1.", "c2.")), "task-line risk granted on a later autostart")
        # A job clears autostart in items.json, then the host runs `fm field risk`: the hold is the grant time.
        fm_run("field", "c1", "autostart", "1")
        with open(rel, encoding="utf-8") as f:
            granted = json.load(f)["at"]
        d = json.load(open(items))
        d["items"][0].pop("autostart")
        json.dump(d, open(items, "w"))
        held = os.path.join(os.path.dirname(rel), "c1.held")
        os.unlink(held)  # written by the `autostart -` runs above
        r = fm_run("field", "c1", "risk", "service-deploy")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertFalse(os.path.exists(rel))
        with open(held, encoding="utf-8") as f:
            self.assertEqual(int(f.read()), granted * 1000 + 999)
        # Card autogrind-risk-lowering-holds-pick: the owner lowers the risk, no record exists: the hold is the current time.
        os.unlink(held)
        before = int(time.time() * 1000)
        r = fm_run("field", "c1", "risk", "code", "--owner-answer", "https://discord.com/channels/1/2/3")
        self.assertEqual(r.returncode, 0, r.stderr)
        with open(held, encoding="utf-8") as f:
            self.assertGreaterEqual(int(f.read()), before)
        env["FM_ISOLATE_ACTIVE"] = "1"
        r = fm_run("field", "c1", "autostart", "1")
        self.assertFalse(os.path.exists(rel), "the sandbox must not grant")


if __name__ == "__main__":
    unittest.main()
