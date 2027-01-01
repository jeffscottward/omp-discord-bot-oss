#!/usr/bin/env python3
"""Tests for dmarc-watch (card gr-dmarc-quiet). Gmail, DNS and omp-notify are fakes; all reports are made up."""
import base64
import datetime
import gzip
import importlib.machinery
import importlib.util
import io
import json
import os
import tempfile
import unittest
import zipfile

PATH = os.path.join(os.path.dirname(os.path.realpath(__file__)), "dmarc-watch")
TODAY = datetime.date(2026, 12, 20)
SES, GOOGLE, SCANNER = "54.240.9.7", "209.85.220.69", "35.174.145.124"
SPF = {"_spf.google.com": "v=spf1 include:_netblocks.google.com ~all", "_netblocks.google.com": "v=spf1 ip4:209.85.128.0/17 ip6:2a00:1450:4000::/36 ~all",
       "amazonses.com": "v=spf1 ip4:54.240.0.0/18 -all", "send.exampleorg.com": "v=spf1 redirect=_spf.forge.rmta.net",
       "_spf.forge.rmta.net": "v=spf1 ip4:52.3.252.119 ip4:199.249.231.0/24 -all"}
AUTH = "mx.google.com; dkim=pass header.i=@google.com; dmarc=pass (p=REJECT) header.from=google.com"


def load():
    loader = importlib.machinery.SourceFileLoader("dmarc_watch", PATH)
    mod = importlib.util.module_from_spec(importlib.util.spec_from_loader("dmarc_watch", loader))
    loader.exec_module(mod)
    return mod


def record(ip=SCANNER, count=1, dkim="fail", spf="fail", passed=(), reason="", comment=""):
    why = f"<reason><type>{reason}</type><comment>{comment}</comment></reason>" if reason else ""
    auth = "".join(f"<dkim><domain>{d}</domain><result>pass</result></dkim>" for d in passed)
    return (f"<record><row><source_ip>{ip}</source_ip><count>{count}</count><policy_evaluated><dkim>{dkim}</dkim>"
            f"<spf>{spf}</spf>{why}</policy_evaluated></row><auth_results>{auth}</auth_results></record>")


def report(*records, day=19, domain="exampleorg.com", ns="", rid=""):
    begin = int(datetime.datetime(2026, 12, day, tzinfo=datetime.timezone.utc).timestamp())
    return (f"<feedback{ns}><report_metadata><report_id>{rid}</report_id><date_range><begin>{begin}</begin></date_range></report_metadata>"
            f"<policy_published><domain>{domain}</domain></policy_published>{''.join(records)}</feedback>").encode()


def zipped(data):
    b = io.BytesIO()
    with zipfile.ZipFile(b, "w") as z:
        z.writestr("r.xml", data)
    return b.getvalue()


class DmarcWatch(unittest.TestCase):
    def setUp(self):
        self.w = load()
        d = tempfile.TemporaryDirectory()
        self.addCleanup(d.cleanup)
        self.w.STATE = os.path.join(d.name, "s", "state.json")
        self.mail, self.sent, self.out, self.dns_down, self.send_fails = {}, [], [], False, False
        self.w.gws = self.gws
        self.w.send = self.send
        self.w.txt = lambda name: ["other=1", SPF[name]] if name in SPF and not self.dns_down else []

    def send(self, summary, action):
        if self.send_fails:
            raise RuntimeError("omp-notify failed")
        self.sent.append(f"{summary} | {action}")

    def gws(self, *path, **p):
        if path == ("list",):
            return {"messages": [{"id": i} for i in self.mail]} if self.mail else {}
        if path == ("get",):
            auth, name, _ = self.mail[p["id"]]
            return {"id": p["id"], "payload": {"headers": [{"name": "Authentication-Results", "value": auth}],
                    "parts": [{"filename": name, "body": {"attachmentId": p["id"]}}]}}
        return {"data": base64.urlsafe_b64encode(self.mail[p["messageId"]][2]).decode().rstrip("=")}

    def add(self, i, data, auth=AUTH, name="r.xml"):
        self.mail[i] = (auth, name, data)

    def tick(self, today=TODAY):
        return self.w.main(["tick"], today, self.out.append)

    def kind(self, **k):
        return self.w.judge(self.w.parse(report(record(**k)))[2][0])

    def test_own_sender_failure_alerts(self):
        for ip in (SES, GOOGLE, "2a00:1450:4864:20::52a", "::ffff:209.85.220.69", "199.249.231.9", "52.3.252.119"):
            self.assertEqual(self.kind(ip=ip), "own", ip)
        self.add("a", report(record(ip=SES, count=3)))
        self.assertEqual(self.tick(), 0)
        self.assertEqual(len(self.sent), 1)
        self.assertIn("Our own Example Org email fails", self.sent[0])
        self.assertIn("3 mails on 2026-12-19, sent from 54.240.9.7 (reported by google.com)", self.sent[0])
        self.tick()
        self.assertEqual(len(self.sent), 1, "the same report alerts once")

    def test_whose_domain_passed(self):
        self.assertEqual(self.kind(ip=GOOGLE, passed=["voxmedia.com"]), "outside")
        self.assertEqual(self.kind(ip=GOOGLE, passed=["other-com.20260707.gappssmtp.com"]), "outside")
        self.assertEqual(self.kind(ip=GOOGLE, passed=["notexampleorg.com"]), "outside")
        for d in ("exampleorg.ai", "mail.exampleorg.com", "exampleorg-com.20260707.gappssmtp.com", "amazonses.com", "send.forge.rmta.net"):
            self.assertEqual(self.kind(ip=GOOGLE, passed=[d]), "own", d)

    def test_forwarding_is_ignored(self):
        for reason in ("forwarded", "trusted_forwarder", "mailing_list"):
            self.assertEqual(self.kind(ip=GOOGLE, reason=reason), "forwarded")
        self.assertEqual(self.kind(ip=GOOGLE, reason="local_policy", comment="arc=pass"), "forwarded")
        self.assertEqual(self.kind(ip=GOOGLE, reason="local_policy", comment="other"), "own")

    def test_11_december_is_silent(self):
        self.add("outlook", gzip.compress(report(record(count=3), day=11)), name="r.xml.gz")
        self.add("google", zipped(report(record(ip=GOOGLE, count=4, passed=["voxmedia.com"], reason="local_policy",
                                                comment="arc=pass"), day=11)), name="r.zip")
        self.assertEqual(self.tick(), 0)
        self.assertEqual(self.sent, [])
        with open(self.w.STATE) as f:
            self.assertEqual(json.load(f)["outside"]["2026-12-11"]["count"], 3)

    def test_outside_limit_adds_up_over_runs(self):
        self.add("a", report(record(count=5)))
        self.tick()
        self.assertEqual(self.sent, [])
        self.add("b", report(record(ip="192.0.2.5", count=1)))
        self.tick()
        self.assertEqual(len(self.sent), 1)
        self.assertIn("Someone else may be sending email as Example Org: 6 failed mails", self.sent[0])
        self.add("c", report(record(count=9)))
        self.tick()
        self.assertEqual(len(self.sent), 1, "one alert per day of outside mail")
        self.add("d", report(record(ip=SES)))
        self.tick()
        self.assertEqual(len(self.sent), 2, "outside mail never hides our own fault")

    def test_only_both_checks_failed_counts(self):
        self.assertEqual(self.w.parse(report(record(dkim="pass"), record(spf="pass")))[2], [])

    def test_namespace(self):
        x = report(record(ip=SES), ns=' xmlns="urn:ietf:params:xml:ns:dmarc-2.0"')
        self.assertEqual(len(self.w.parse(x)[2]), 1)

    def test_dns_error_judges_later(self):
        self.add("a", report(record(ip=SES)))
        self.dns_down = True
        with self.assertRaises(RuntimeError):
            self.tick()
        self.assertFalse(os.path.exists(self.w.STATE))
        self.dns_down = False
        self.tick()
        self.assertEqual(len(self.sent), 1, "judged on the next run")

    def test_bad_content_is_skipped_and_the_rest_is_judged(self):
        good = report(record(ip=SES))
        self.add("forged", good, auth="mx.google.com; dmarc=fail header.from=google.com")
        self.add("other-server", good, auth="evil.example; dmarc=pass header.from=google.com")
        self.add("dtd", b"<!DOCTYPE x>" + good)
        self.add("utf16", good.decode().encode("utf-16"))
        self.add("zip", b"PK\x03\x04broken", name="r.zip")
        self.add("gz", gzip.compress(good)[:-12], name="r.gz")
        self.add("bomb", gzip.compress(b" " * (self.w.MAX_XML + 2)), name="r.gz")
        self.add("ip", report(record(ip="@everyone")))
        self.add("zone", report(record(ip="fe80::1%<@1> open evil.example", count=6)))
        self.add("count", report(record(ip=SES, count="9" * 4300)))
        self.add("domain", report(record(ip=SES), domain="example.com"))
        self.add("future", report(record(ip=SES), day=31))
        self.add("no-file", good, name="photo.png")
        self.assertEqual(self.tick(), 0)
        self.assertEqual(self.sent, [])
        self.assertEqual(sum("skipped" in x for x in self.out), 13)
        self.add("good", good)
        self.tick()
        self.assertEqual(len(self.sent), 1)

    def test_same_report_twice_counts_once(self):
        self.add("a", report(record(count=3), rid="42"))
        self.tick()
        self.add("b", report(record(count=3), rid="42"))
        self.tick()
        self.assertEqual(self.sent, [])
        self.add("c", report(record(count=3), rid="43"))
        self.tick()
        self.assertEqual(len(self.sent), 1)

    def test_flood_is_read_in_batches(self):
        for n in range(310):
            self.add(f"junk{n}", b"x")
        self.add("old", report(record(ip=SES)))  # Gmail lists the newest mail first
        self.tick()
        self.assertEqual(len(self.sent), 1)
        self.assertIn("300 new messages, 1 alert", self.out)
        self.tick()
        self.assertIn("11 new messages, no alert", self.out)

    def test_all_pages_are_read(self):
        pages = [{"messages": [{"id": "a"}], "nextPageToken": "t"}, {"messages": [{"id": "b"}]}]
        self.w.gws = lambda *path, **p: pages[1 if p.get("pageToken") == "t" else 0]
        self.assertEqual(self.w.list_ids(30), ["a", "b"])

    def test_failed_send_is_tried_again(self):
        self.add("a", report(record(count=6), record(ip=SES)))
        self.send_fails = True
        with self.assertRaises(RuntimeError):
            self.tick()
        self.send_fails = False
        self.tick()
        self.assertEqual(len(self.sent), 1)
        self.assertIn("Someone else", self.sent[0])
        self.assertIn("Our own", self.sent[0])

    def test_alert_fits_omp_notify(self):
        ips = [f"2001:db8:aaaa:bbbb:cccc:dddd:eeee:{n:x}" for n in range(4096, 4196)]
        self.add("a", report(*[record(ip=i) for i in ips], *[record(ip=SES)]))
        self.tick()
        self.assertIn("more", self.sent[0])
        self.assertTrue(all(len(x) <= n for x, n in zip(self.sent[0].split(" | "), (1200, 400))))

    def test_no_reports_for_long_fails_the_run(self):
        self.assertEqual(self.tick(), 0, "the first run starts the clock")
        self.assertEqual(self.tick(TODAY + datetime.timedelta(days=30)), 0)
        self.assertEqual(self.tick(TODAY + datetime.timedelta(days=31)), 1)

    def test_broken_state_fails_the_run(self):
        self.tick()
        with open(self.w.STATE, "w") as f:
            f.write("{")
        with self.assertRaises(ValueError):
            self.tick()

    def test_dry_run_writes_nothing(self):
        self.add("a", report(record(ip=SES)))
        self.assertEqual(self.w.main(["dry-run"], TODAY, self.out.append), 0)
        self.assertIn("ALERT", self.out[-1])
        self.assertEqual(self.sent, [])
        self.assertFalse(os.path.exists(self.w.STATE))


if __name__ == "__main__":
    unittest.main()
