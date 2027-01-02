import importlib.util, io, os, time, urllib.error
s = importlib.util.spec_from_file_location("sc", os.path.join(os.path.dirname(__file__), "..", "..", "scripts", "stopped-cleanup.py"))
sc = importlib.util.module_from_spec(s); s.loader.exec_module(sc)
from datetime import datetime, timezone
def iso(h): return datetime.fromtimestamp(time.time() - h * 3600, timezone.utc).isoformat()
B = {"id": sc.BOT_ID}
now = time.time() * 1000
old = {"id": "1", "author": B, "content": "🛑 Stopped. To steer", "timestamp": iso(30), "message_reference": {"message_id": "0"}}
new = {"id": "2", "author": B, "content": "🛑 Stopped. x", "timestamp": iso(2)}
undo = {"id": "3", "author": B, "content": "🛑 Stopped. ↩️ Undo requested.", "timestamp": iso(30), "edited_timestamp": iso(1)}
undo_old = dict(undo, id="4", edited_timestamp=iso(25))
user = {"id": "5", "author": {"id": "9"}, "content": "🛑 Stopped", "timestamp": iso(30)}
other = {"id": "6", "author": B, "content": "Done", "timestamp": iso(30)}
r = sc.plan([old, new, undo, undo_old, user, other], now, 24)
assert [(m["id"], ref) for m, ref in r] == [("1", "0"), ("4", None)], r
print("ok")
assert sc.safe_ref({"author": {"id": "9"}, "type": 0}) and sc.safe_ref({"author": {"id": "9"}, "type": 19})
assert not sc.safe_ref({"author": B, "type": 0}) and not sc.safe_ref({"author": {"id": "9"}, "type": 21}) and not sc.safe_ref(None)
print("ok refs")

# parse_discord_error + DiscordAPIError diagnostics
assert sc.parse_discord_error(b'{"message": "Thread is archived", "code": 50083}') == (
    50083, "Thread is archived", '{"message": "Thread is archived", "code": 50083}'
)
assert sc.parse_discord_error(b"plain error") == (None, "", "plain error")
err_50083 = sc.DiscordAPIError(400, "DELETE", "/channels/1450000000255852544/messages/1450000001577058304", 50083, "Thread is archived")
assert "HTTP 400 (Discord 50083: Thread is archived) on DELETE /channels/1450000000255852544/messages/1450000001577058304" == str(err_50083)

# delete_pairs skips threads archived mid-run (HTTP 400 / Discord 50083) without aborting other channels,
# skips duplicate pairs in the same archived thread, and still skips Chief.
calls = []
def fake_delete(cid, mid):
    calls.append((cid, mid))
    if cid == "thread-archived":
        raise sc.DiscordAPIError(400, "DELETE", f"/channels/{cid}/messages/{mid}", sc.THREAD_ARCHIVED, "Thread is archived")

deleted, skipped_arch, arch_cids = sc.delete_pairs(
    [
        (sc.CHIEF_CHANNEL_ID, "mc-ref", "mc-stop"),
        ("thread-archived", "ref-1", "stop-1"),
        ("thread-archived", None, "stop-2"),
        ("chan-ok", "ref-3", "stop-3"),
    ],
    fake_delete,
)
assert deleted == 1, deleted
assert skipped_arch == 2, skipped_arch
assert arch_cids == {"thread-archived"}, arch_cids
# After thread-archived fails with 50083 on ref-1, stop-1 and stop-2 are not attempted, and chan-ok succeeds.
assert calls == [("thread-archived", "ref-1"), ("chan-ok", "ref-3"), ("chan-ok", "stop-3")], calls

# Non-50083 HTTP 400 errors MUST still raise loudly (never silently swallowed).
def fake_delete_other_400(cid, mid):
    raise sc.DiscordAPIError(400, "DELETE", f"/channels/{cid}/messages/{mid}", 50021, "Cannot execute action on a system message")

raised = False
try:
    sc.delete_pairs([("chan-bad", None, "stop-bad")], fake_delete_other_400)
except sc.DiscordAPIError as e:
    raised = (e.status == 400 and e.discord_code == 50021)
assert raised, "non-50083 HTTP 400 must raise"

# End-to-end make_api + delete_pairs against simulated urllib HTTPError responses
def make_http_err(code, body_bytes):
    return urllib.error.HTTPError("https://discord.com/api/v10/x", code, "err", {}, io.BytesIO(body_bytes))

http_calls = []
def fake_urlopen(req, timeout=30):
    http_calls.append((req.get_method(), req.full_url))
    if "/channels/arch1/" in req.full_url:
        raise make_http_err(400, b'{"message": "Thread is archived", "code": 50083}')
    if "/channels/gone1/" in req.full_url:
        raise make_http_err(404, b'{"message": "Unknown Message", "code": 10008}')
    return io.BytesIO(b"")

api = sc.make_api("tok", urlopen=fake_urlopen, sleep=lambda _s: None)
d2, s2, a2 = sc.delete_pairs(
    [("arch1", None, "m1"), ("gone1", None, "m2"), ("ok1", None, "m3")],
    lambda cid, mid: api(f"/channels/{cid}/messages/{mid}", "DELETE"),
)
assert (d2, s2, a2) == (2, 1, {"arch1"}), (d2, s2, a2)
assert http_calls == [
    ("DELETE", "https://discord.com/api/v10/channels/arch1/messages/m1"),
    ("DELETE", "https://discord.com/api/v10/channels/gone1/messages/m2"),
    ("DELETE", "https://discord.com/api/v10/channels/ok1/messages/m3"),
], http_calls

# Partial-pair 50083: ref delete succeeds, then sid hits 50083 -> thread marked archived and skipped
partial_calls = []
def fake_delete_partial(cid, mid):
    partial_calls.append((cid, mid))
    if cid == "arch-mid" and mid == "stop-1":
        raise sc.DiscordAPIError(400, "DELETE", f"/channels/{cid}/messages/{mid}", sc.THREAD_ARCHIVED, "Thread is archived")

dp, sp, ap = sc.delete_pairs(
    [("arch-mid", "ref-1", "stop-1"), ("arch-mid", None, "stop-2"), ("ok2", None, "stop-3")],
    fake_delete_partial,
)
assert (dp, sp, ap) == (1, 2, {"arch-mid"}), (dp, sp, ap)
assert partial_calls == [("arch-mid", "ref-1"), ("arch-mid", "stop-1"), ("ok2", "stop-3")], partial_calls

# GET 404 raises DiscordAPIError (unlike DELETE 404 which returns {})
get_404_raised = False
try:
    api("/channels/gone1/messages", "GET")
except sc.DiscordAPIError as e:
    get_404_raised = (e.status == 404 and e.discord_code == 10008 and e.method == "GET")
assert get_404_raised, "GET 404 must raise DiscordAPIError"

# make_api 429 retry: valid retry_after, malformed body fallback, and exhaustion
sleeps = []
attempts = {"n": 0}
def fake_429_then_ok(req, timeout=30):
    attempts["n"] += 1
    if attempts["n"] == 1:
        raise make_http_err(429, b'{"retry_after": 0.5}')
    if attempts["n"] == 2:
        raise make_http_err(429, b"not-json")
    return io.BytesIO(b'{"ok": true}')

api_429 = sc.make_api("tok", urlopen=fake_429_then_ok, sleep=sleeps.append)
assert api_429("/ping") == {"ok": True}
assert sleeps == [0.7, 2.2], sleeps

exhaust_sleeps = []
api_exhaust = sc.make_api(
    "tok",
    urlopen=lambda req, timeout=30: (_ for _ in ()).throw(make_http_err(429, b'{"retry_after": 0.1}')),
    sleep=exhaust_sleeps.append,
)
exhausted = False
try:
    api_exhaust("/always-429")
except RuntimeError as e:
    exhausted = "rate limited: /always-429" in str(e)
assert exhausted and len(exhaust_sleeps) == 8, (exhausted, exhaust_sleeps)
print("ok delete_pairs")

# Network faults (2027-01-02: DNS on the rig failed for under a minute and the hourly run failed at once)
import http.client, socket
def dns_down(): return urllib.error.URLError(socket.gaierror(-2, "Name or service not known"))
def net_api(faults, took=0):
    """api whose first calls raise `faults`; each failed attempt takes `took` s. Returns (api, tries, waits)."""
    t, tries, waits = {"now": 0.0}, [], []
    def opener(req, timeout=30):
        tries.append(req.get_method())
        if len(tries) <= len(faults):
            t["now"] += took
            raise faults[len(tries) - 1]
        return io.BytesIO(b'{"ok": true}')
    return sc.make_api("tok", urlopen=opener, sleep=waits.append, clock=lambda: t["now"]), tries, waits

# the incident: a lookup that takes 47 s to fail, then DNS is back
a, tries, waits = net_api([dns_down()], took=47)
assert a("/guilds/1/channels") == {"ok": True} and waits == [5], (tries, waits)
# a dropped connection is retried for GET and DELETE; POST only when it was never sent
for fault in (ConnectionResetError(104, "reset"), TimeoutError("timed out"), http.client.IncompleteRead(b"")):
    for method in ("GET", "DELETE"):
        a, tries, waits = net_api([fault])
        assert a("/x", method) == {"ok": True} and len(tries) == 2, (fault, method)
    a, tries, waits = net_api([fault])
    try: a("/x", "POST", {"content": "c"}); raise SystemExit("a POST that may have arrived was repeated")
    except type(fault): assert tries == ["POST"] and waits == [], (tries, waits)
a, tries, waits = net_api([dns_down()])
assert a("/x", "POST", {"content": "c"}) == {"ok": True} and len(tries) == 2
# a long outage still fails, and the budget is shared by all calls of the run
a, tries, waits = net_api([dns_down() for _ in range(50)], took=47)
for _ in range(3):
    try: a("/x"); raise SystemExit("a long outage must raise")
    except urllib.error.URLError: pass
assert len(tries) * 47 + sum(waits) < 400 and waits == [5, 10, 20], (tries, waits)
a, tries, waits = net_api([dns_down() for _ in range(50)])
try: a("/x"); raise SystemExit("a long outage must raise")
except urllib.error.URLError: assert waits == [5, 10, 20, 40, 60] and len(tries) == 6, (tries, waits)
# HTTP errors are not network faults: one try
a, tries, waits = net_api([make_http_err(500, b"oops")])
try: a("/x"); raise SystemExit("HTTP 500 must raise")
except sc.DiscordAPIError as e: assert e.status == 500 and len(tries) == 1 and waits == []
print("ok network retry")
