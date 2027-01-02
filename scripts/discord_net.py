"""Bounded retry for network faults of the Discord cleanup scripts (card unit-omp-discord-cleanup-fix, 2027-01-02).
A DNS failure of less than a minute on the rig made both hourly cleanup steps fail, because they retried only HTTP 429.
HTTP errors (HTTPError) are never retried here: the callers handle 429, 403 and 404."""
import errno, http.client, socket, sys, time, urllib.error

WAITS = (5, 10, 20, 40, 60)
# One budget for the whole run (failed attempts + waits), so a long outage still fails well inside the step timeout
# (archive-purge 900 s) even when a caller catches the error per channel and goes on.
BUDGET_S = 240
UNSENT_ERRNOS = {errno.ECONNREFUSED, errno.ENETUNREACH, errno.EHOSTUNREACH, errno.ENETDOWN}


def never_sent(err):
    """True when the connection was never made, so Discord cannot have seen the request."""
    reason = err.reason if isinstance(err, urllib.error.URLError) else err
    return isinstance(reason, socket.gaierror) or getattr(reason, "errno", None) in UNSENT_ERRNOS


class NetRetry:
    """call(fn, method) runs fn and retries network faults. A POST is repeated only when it was never sent."""

    def __init__(self, sleep=time.sleep, clock=time.monotonic, budget=BUDGET_S, waits=WAITS):
        self.sleep, self.clock, self.left, self.waits = sleep, clock, budget, waits

    def call(self, fn, method="GET"):
        for wait in (*self.waits, None):
            start = self.clock()
            try:
                return fn()
            except urllib.error.HTTPError:
                raise
            except (OSError, http.client.HTTPException) as e:
                self.left -= self.clock() - start
                if wait is None or self.left < wait or (method == "POST" and not never_sent(e)):
                    raise
                print(f"network fault ({e}); next try in {wait} s", file=sys.stderr)
                self.left -= wait
                self.sleep(wait)
