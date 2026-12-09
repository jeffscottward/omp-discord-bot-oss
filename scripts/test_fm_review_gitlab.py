#!/usr/bin/env python3
"""Tests for `fm_review.py check-body --gitlab-mr` (GitLab MR pipeline job) and the CI re-run hints
(card safo-review-sha-ci-mr). A local fake GitLab API serves the MR. Run: python3 scripts/test_fm_review_gitlab.py"""
import contextlib
import io
import json
import os
import subprocess
import sys
import tempfile
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import fm_review as R

HEAD = "a" * 40
OLD = "b" * 40
JOB_TOKEN = "job-token-value-123"
OWN_TOKEN = "glpat-own-token-value-456"
n = 0


def ok(cond, msg=""):
    global n
    n += 1
    if not cond:
        sys.exit(f"FAIL {n}: {msg}")


class Fake:
    mr, status, raw, seen, short = {}, 200, None, [], False


class H(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def do_GET(self):
        Fake.seen.append((self.path, {k.lower(): v for k, v in self.headers.items()}))
        if Fake.status != 200:
            self.send_response(Fake.status)
            self.end_headers()
            return
        body = Fake.raw if Fake.raw is not None else json.dumps(Fake.mr).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        if Fake.short:  # a cut connection: fewer bytes than Content-Length (http.client.IncompleteRead)
            self.send_header("Content-Length", str(len(body) + 50))
            self.close_connection = True
        self.end_headers()
        self.wfile.write(body)


srv = ThreadingHTTPServer(("127.0.0.1", 0), H)
threading.Thread(target=srv.serve_forever, daemon=True).start()
API = f"http://127.0.0.1:{srv.server_address[1]}/api/v4"
CI_KEYS = ("CI_PIPELINE_SOURCE", "CI_API_V4_URL", "CI_PROJECT_ID", "CI_MERGE_REQUEST_IID", "CI_COMMIT_SHA",
           "CI_JOB_TOKEN", "FM_REVIEW_GITLAB_TOKEN", "CI_MERGE_REQUEST_SOURCE_BRANCH_SHA", "GITHUB_EVENT_PATH",
           "CI_MERGE_REQUEST_PROJECT_ID")


def env(**kw):
    e = {"CI_PIPELINE_SOURCE": "merge_request_event", "CI_API_V4_URL": API, "CI_PROJECT_ID": "50",
         "CI_MERGE_REQUEST_IID": "7", "CI_COMMIT_SHA": HEAD, "CI_JOB_TOKEN": JOB_TOKEN}
    e.update(kw)
    return {k: v for k, v in e.items() if v is not None}


def run(e, mr=None, status=200, raw=None, args=("check-body", "--gitlab-mr"), short=False):
    Fake.mr, Fake.status, Fake.raw, Fake.seen, Fake.short = mr or {}, status, raw, [], short
    base = {k: v for k, v in os.environ.items() if k not in CI_KEYS}
    out, err = io.StringIO(), io.StringIO()
    with mock.patch.dict(os.environ, {**base, **e}, clear=True), \
            contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
        code = R.main(list(args))
    return code, out.getvalue() + err.getvalue()


def mr(desc, draft=False):
    return {"description": desc, "draft": draft}


# 1. A fresh line passes; the job token goes in the JOB-TOKEN header to the MR endpoint.
code, out = run(env(), mr(f"text\n\nAgent review: {HEAD}\n"))
ok(code == 0 and "names the head" in out, f"{code} {out}")
path, headers = Fake.seen[0]
ok(path == "/api/v4/projects/50/merge_requests/7", path)
ok(headers.get("job-token") == JOB_TOKEN and "private-token" not in headers, headers)

# 2. A stale line fails and says how to run the check again on GitLab.
code, out = run(env(), mr(f"Agent review: {OLD}"))
ok(code == 1 and "stale" in out and "retry the `review-freshness` job" in out, out)

# 3. A missing line fails; the latest line counts; `none (reason)` is no head review; description null = empty.
code, out = run(env(), mr("no line here"))
ok(code == 1 and "no `Agent review:" in out, out)
code, out = run(env(), mr(f"Agent review: {HEAD}\nAgent review: {OLD}"))
ok(code == 1, "the latest line names an old head")
code, out = run(env(), mr("Agent review: none (docs only, nothing to review)"))
ok(code == 1 and "full head SHA" in out, out)
code, out = run(env(), {"description": None, "draft": False})
ok(code == 1, out)

# 4. A draft MR is checked like a ready one (GitLab starts no pipeline when it is marked ready).
code, out = run(env(), mr("", draft=True))
ok(code == 1 and "no `Agent review:" in out, out)
code, out = run(env(), mr(f"Agent review: {HEAD}", draft=True))
ok(code == 0, out)

# 5. Only the job token is used: a stray FM_REVIEW_GITLAB_TOKEN is never sent.
code, out = run(env(FM_REVIEW_GITLAB_TOKEN=OWN_TOKEN), mr(f"Agent review: {HEAD}"))
ok(code == 0, out)
h = Fake.seen[0][1]
ok(h.get("job-token") == JOB_TOKEN and "private-token" not in h and OWN_TOKEN not in str(h), h)

# 6. API errors fail (exit 1) with a retry hint: HTTP error, bad JSON, no JSON object, closed port.
for kw in ({"status": 403}, {"status": 500}, {"raw": b"not json"}, {"raw": b"[1, 2]"},
           {"mr": mr(f"Agent review: {HEAD}"), "short": True}):
    code, out = run(env(), **kw)
    ok(code == 1 and "Retry the `review-freshness` job" in out, f"{kw}: {out}")
code, out = run(env(CI_API_V4_URL="http://127.0.0.1:9/api/v4"))
ok(code == 1 and "not readable" in out, out)

# 7. Merged-results pipeline: CI_COMMIT_SHA is a merge commit; the MR head is CI_MERGE_REQUEST_SOURCE_BRANCH_SHA.
code, out = run(env(CI_COMMIT_SHA=OLD, CI_MERGE_REQUEST_SOURCE_BRANCH_SHA=HEAD), mr(f"Agent review: {HEAD}"))
ok(code == 0, out)
code, out = run(env(CI_MERGE_REQUEST_SOURCE_BRANCH_SHA=OLD), mr(f"Agent review: {HEAD}"))
ok(code == 1, out)

# 7b. A fork MR: the MR is read from its target project (CI_MERGE_REQUEST_PROJECT_ID), not the fork's CI_PROJECT_ID.
code, out = run(env(CI_PROJECT_ID="99", CI_MERGE_REQUEST_PROJECT_ID="50"), mr(f"Agent review: {HEAD}"))
ok(code == 0 and Fake.seen[0][0] == "/api/v4/projects/50/merge_requests/7", Fake.seen)

# 8. Usage (exit 2): not an MR pipeline, no MR IID, no API URL, a short head SHA.
code, out = run(env(CI_PIPELINE_SOURCE="push"))
ok(code == 2 and "not an MR pipeline" in out, out)
ok(not Fake.seen, "no API call outside an MR pipeline")
code, out = run(env(CI_MERGE_REQUEST_IID=None))
ok(code == 2, out)
code, out = run(env(CI_API_V4_URL=None))
ok(code == 2 and "missing" in out, out)
code, out = run(env(CI_JOB_TOKEN=None))
ok(code == 2 and "CI_JOB_TOKEN" in out, out)
code, out = run(env(CI_COMMIT_SHA="abc1234"), mr("Agent review: abc1234"))
ok(code == 2 and "40" in out, out)

# 9. No token value ever appears in the output.
for e, kw in ((env(), {"mr": mr("x")}), (env(), {"status": 401}), (env(), {"status": 403}),
              (env(), {"mr": mr("", True)})):
    code, out = run(e, **kw)
    ok(JOB_TOKEN not in out and OWN_TOKEN not in out, "token printed")

# 10. GitHub: a failing check says that an edit (not "Re-run") runs it again; a pass has no hint.
with tempfile.TemporaryDirectory() as d:
    ev = os.path.join(d, "event.json")

    def gh(body, draft=False):
        with open(ev, "w") as fh:
            json.dump({"pull_request": {"body": body, "draft": draft, "head": {"sha": HEAD}}}, fh)
        return run({"GITHUB_EVENT_PATH": ev}, args=("check-body", "--github-event"))

    code, out = gh(f"Agent review: {OLD}")
    ok(code == 1 and "edit the PR description" in out and "retry the `review-freshness` job" not in out, out)
    code, out = gh(f"Agent review: {HEAD}")
    ok(code == 0 and "edit the PR" not in out, out)
    code, out = gh("", draft=True)
    ok(code == 0, "GitHub drafts still pass (ready_for_review starts a new run)")

# 11. The CLI entry point works as the CI job runs it (exit code and stream).
Fake.mr, Fake.status, Fake.raw = mr(f"Agent review: {HEAD}"), 200, None
clean = {k: v for k, v in os.environ.items() if k not in CI_KEYS}
r = subprocess.run([sys.executable, os.path.join(HERE, "fm_review.py"), "check-body", "--gitlab-mr"],
                   env={**clean, **env()}, capture_output=True, text=True, timeout=30)
ok(r.returncode == 0 and "names the head" in r.stdout, r.stdout + r.stderr)

srv.shutdown()
print(f"ok: {n} checks")
