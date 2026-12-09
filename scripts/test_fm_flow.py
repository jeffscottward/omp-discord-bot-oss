#!/usr/bin/env python3
"""Tests for scripts/fm_flow.py and the fm-spawn task lint (card sdlc-standard-flow).
Run: python3 scripts/test_fm_flow.py"""
import os, subprocess, sys, tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import fm_flow as f

n = 0
def ok(cond, msg=""):
    global n
    n += 1
    if not cond:
        sys.exit(f"FAIL {n}: {msg}")

# Card ux-live-proof-reply: UX done receipts need "live at <commit> since <time>".
ok(f.is_ux_card("ux-x", []), "ux id")
_t = tempfile.NamedTemporaryFile("w", suffix=".md", delete=False); _t.write("# T\nTags: discord, ux\n"); _t.close()
ok(f.is_ux_card("other", [_t.name]), "ux tag")
ok(not f.is_ux_card("other", []), "not ux")
ok(f.live_proof_gate("live", ["CI green"], True) is not None, "ux without proof refused")
os.environ["OMP_BOT_HEALTH_URL"] = "http://127.0.0.1:1/health"  # unreadable: regex only
ok(f.live_proof_gate("live", ["live at 1a2b3c4 since 2026-11-13T09:00:00Z"], True) is None, "ux with proof")
_lc = f.live_commit
f.live_commit = lambda url=None: "1a2b3c4dead"
ok(f.live_proof_gate("live", ["live at 1a2b3c4 since x"], True) is None, "proof matches running")
ok(f.live_proof_gate("live", ["live at 9999999 since x"], True) is not None, "proof of another commit refused")
f.live_commit = _lc
ok(f.live_proof_gate("tests", ["CI"], False) is None, "non-ux untouched")
os.unlink(_t.name)

GOOD = "# Task: x\n\nFlow: short\n\n## Acceptance check\n- grep finds the rule\n"
ok(f.task_flow(GOOD) == "short")
ok(f.task_flow("- **Flow:** full\n") == "full", "bold bullet")
ok(f.task_flow("no flow here") is None)
ok(f.task_flow("Flow: full|short\n") is None, "unedited template line")
ok(f.task_lint(GOOD) == [], f.task_lint(GOOD))
ok(len(f.task_lint("# Task\n## Acceptance\n- x\n")) == 2, "plain Acceptance and no Flow line are refused")
ok(f.task_lint("Flow: full\n### Acceptance check\n") == [])

# done gate
ok(f.done_gate("none", ["commit abc"], None) is not None, "none refused")
ok(f.done_gate("typecheck", ["commit abc"], "short") is not None, "typecheck refused")
ok(f.done_gate(None, ["commit abc"], None) is not None, "missing level refused")
ok(f.done_gate("live", [], "short") is not None, "no evidence refused")
ok(f.done_gate("tests", ["  "], None) is not None, "blank evidence refused")
ok(f.done_gate("live", ["grep output on both hosts"], "short") is None, "short passes")
ok(f.done_gate("live", ["commit abc"], None) is None, "unknown flow: no CI requirement")
ok(f.done_gate("tests", ["commit abc"], "full") is not None, "full without CI/review refused")
for e in ("https://gitlab.com/a/b/-/pipelines/123", "CI green on abc", "fresh-context review: no findings",
          "https://github.com/a/b/pull/7", "https://github.com/a/b/actions/runs/9"):
    ok(f.done_gate("live", ["commit abc", e], "full") is None, e)

# flow_from_files
with tempfile.TemporaryDirectory() as d:
    p = os.path.join(d, "t.md")
    open(p, "w").write(GOOD)
    ok(f.flow_from_files([os.path.join(d, "missing.md"), "", p]) == "short")
    ok(f.flow_from_files([os.path.join(d, "missing.md")]) is None)

    # fm-spawn refuses a task file without the Acceptance check / Flow line (before any Herdr call)
    bad = os.path.join(d, "bad.md")
    open(bad, "w").write("# Task: x\n## Target\n- a\n## Acceptance\n- verify b\n")
    r = subprocess.run([sys.executable, os.path.join(HERE, "fm-spawn"), "--label", "t", "--cwd", d, "--task", bad,
                        "--dry-run"], capture_output=True, text=True, timeout=60)
    ok(r.returncode == 5 and "refused" in r.stderr and "Acceptance check" in r.stderr, (r.returncode, r.stderr[-400:]))

    # fm receipt (rig CLI, not in this repo): `--verified none` done is refused and writes no receipt
    fm = os.path.expanduser("~/.local/bin/fm")
    if os.path.isfile(fm):
        items = os.path.join(d, "items.json")
        open(items, "w").write('{"items": [{"id": "x", "status": "running", "area": "ai", "title": "t"}]}')
        env = dict(os.environ, FM_ITEMS=items)
        r = subprocess.run([fm, "receipt", "x", "done", "s", "--verified", "none", "--evidence", "e"],
                           capture_output=True, text=True, env=env, timeout=60)
        ok(r.returncode != 0 and "live|tests" in r.stderr and not os.path.exists(os.path.join(d, "receipts", "x.json")),
           (r.returncode, r.stderr[-300:]))
        r = subprocess.run([fm, "receipt", "x", "done", "s", "--verified", "live", "--evidence", "grep ok",
                            "--decisions-none"], capture_output=True, text=True, env=env, timeout=60)
        ok(r.returncode == 0 and os.path.exists(os.path.join(d, "receipts", "x.json")), (r.returncode, r.stderr[-300:]))

# Card egm-visuals-gate: shared cases (test/fixtures/egm-picture-cases.json) + receipt check (R3, statuses, kill switch).
import json
PIC_BYTES = {"png": b"\x89PNG\r\n\x1a\n" + b"\0" * 8, "jpeg": b"\xff\xd8\xff\xe0" + b"\0" * 8, "gif": b"GIF89a" + b"\0" * 6,
             "webp": b"RIFF\0\0\0\0WEBPVP8 ", "riff": b"RIFF\0\0\0\0WAVEfmt ", "svg": b"<svg xmlns='x'/>",
             "text": b"just text, not an image", "empty": b""}
def write_pic(path, kind):
    if kind != "missing":
        open(path, "wb").write(PIC_BYTES[kind])
with tempfile.TemporaryDirectory() as d:
    os.environ["FM_EGM_PICTURE_LOG"] = os.path.join(d, "egm-picture.log")
    os.environ["OMP_EGM_PICTURE_OFF_FILE"] = os.path.join(d, "gate.off")
    rules = f.load_picture_rules()
    cases = json.load(open(os.path.join(HERE, "..", "test", "fixtures", "egm-picture-cases.json")))
    for ci, c in enumerate(cases):
        paths = []
        for i, fl in enumerate(c["files"]):
            p = os.path.join(d, f"{ci}-{i}-{fl['path']}"); write_pic(p, fl["kind"]); paths.append(p)
        ok(f.find_egm_doc(c["text"], rules) == c["expect"]["doc"], (c["name"], f.find_egm_doc(c["text"], rules)))
        ok(any(f.is_picture_file(p, rules) for p in paths) == c["expect"]["filePicture"], c["name"])
    # receipts
    os.makedirs(os.path.join(d, "docs", "designs", "img"))
    plain = os.path.join(d, "docs", "designs", "plain.md"); open(plain, "w").write("# Plan\ntext only\n")
    emb = os.path.join(d, "docs", "designs", "emb.md"); open(emb, "w").write("# Plan\n![flow](img/flow.png)\n")
    write_pic(os.path.join(d, "docs", "designs", "img", "flow.png"), "png")
    remote = os.path.join(d, "docs", "designs", "remote.md"); open(remote, "w").write("![x](https://example.com/a.png)\n")
    shot = os.path.join(d, "shot.png"); write_pic(shot, "png")
    r = f.egm_picture_check("done", ["docs/designs/plain.md", "CI green"], cwd=d)
    ok(r and r["refuse"] and r["doc"] == "docs/designs/plain.md", r)
    ok("egm-picture-missing" in f.picture_refusal(r["doc"]), "F2")
    r = f.egm_picture_check("done", ["docs/designs/plain.md", shot], cwd=d)
    ok(r and not r["refuse"] and not r["picture_missing"], ("png evidence", r))
    r = f.egm_picture_check("done", [f"design {emb} review ok"], cwd=d)
    ok(r and not r["refuse"], ("embedding doc", r))
    r = f.egm_picture_check("done", ["docs/designs/remote.md"], cwd=d)
    ok(r and r["refuse"], ("remote image is no proof", r))
    r = f.egm_picture_check("done", ["/nowhere/docs/designs/mac-only.md"], cwd=d)
    ok(r and r["refuse"], ("unreadable doc needs evidence picture", r))
    r = f.egm_picture_check("failed", ["docs/designs/plain.md"], cwd=d)
    ok(r and r["picture_missing"] and not r["refuse"], ("failed", r))
    r = f.egm_picture_check("blocked", ["docs/designs/plain.md"], cwd=d)
    ok(r and r["picture_missing"] and not r["refuse"], ("blocked", r))
    ok(f.egm_picture_check("done", ["MR !3", "CI green"], cwd=d) is None, "no doc")
    open(os.environ["OMP_EGM_PICTURE_OFF_FILE"], "w").close()
    ok(f.egm_picture_check("done", ["docs/designs/plain.md"], cwd=d) is None, "kill switch")
    os.remove(os.environ["OMP_EGM_PICTURE_OFF_FILE"])
    os.environ["FM_EGM_PICTURE_RULES"] = os.path.join(d, "nope.json")
    ok(f.egm_picture_check("done", ["docs/designs/plain.md"], cwd=d) is None, "bad rule file fails open")
    del os.environ["FM_EGM_PICTURE_RULES"]
    log = [json.loads(x) for x in open(os.environ["FM_EGM_PICTURE_LOG"])]
    ok([x["result"] for x in log][:2] == ["refuse", "pass"] and log[-1]["result"] == "error", [x["result"] for x in log])
    del os.environ["FM_EGM_PICTURE_LOG"], os.environ["OMP_EGM_PICTURE_OFF_FILE"]

# Card fm-ux-live-proof-research-scope: scope UX live-proof gate to bot-changing cards; served-URL gate for report UX.
with tempfile.TemporaryDirectory() as d:
    def wtask(name, body):
        p = os.path.join(d, name)
        open(p, "w", encoding="utf-8").write(body)
        return p

    # 1. is_ux_card 2-arg backward compatibility + 3-arg item['tags'] detection
    t_discord_ux = wtask("discord.md", "# T\nTags: discord, ux\nRepo: ~/Github/tools/omp-discord-bot\n")
    t_plain = wtask("plain.md", "# T\nFlow: full\n")
    ok(f.is_ux_card("ux-foo", []), "is_ux_card 2-arg ux- prefix")
    ok(f.is_ux_card("other", [t_discord_ux]), "is_ux_card 2-arg task Tags")
    ok(not f.is_ux_card("other", [t_plain]), "is_ux_card 2-arg non-ux")
    ok(f.is_ux_card("mq-render-small-bugs", [t_plain], {"tags": ["UX", "discord"]}), "is_ux_card 3-arg item tags")
    ok(f.is_ux_card("mq-render-small-bugs", [t_plain], {"tags": ["#ux", 123, ""]}), "is_ux_card normalizes #ux and ignores non-str")

    # 2. ux_proof_mode classification
    ok(f.ux_proof_mode("ux-foo", []) == "bot", "ux-* default bot")
    ok(f.ux_proof_mode("ux-foo", [], {"area": "discord bot", "stack": "infra"}) == "bot", "ux-* with discord bot / infra stays bot")
    ok(f.ux_proof_mode("other", [t_discord_ux]) == "bot", "author bot repo -> bot")

    t_wt = wtask("wt.md", "# T\nTags: discord, ux\nRepo: ~/Github/tools/omp-discord-bot-wt-foo\n")
    ok(f.ux_proof_mode("other", [t_wt]) == "bot", "bot worktree repo -> bot")

    t_bold = wtask("bold.md", "# T\nTags: discord, ux, audit\n- **Repo:** `~/Github/tools/omp-discord-bot`\n")
    ok(f.ux_proof_mode("other", [t_bold]) == "bot", "bold author bot repo overrides audit tag -> bot")

    t_https = wtask("https.md", "# T\nTags: discord, ux\nRepo: https://github.com/org/omp-discord-bot.git\n")
    ok(f.ux_proof_mode("other", [t_https]) == "bot", "https bot repo URL -> bot")

    t_ssh = wtask("ssh.md", "# T\nTags: discord, ux\nRepo: git@github.com:org/omp-discord-bot.git\n")
    ok(f.ux_proof_mode("other", [t_ssh]) == "bot", "ssh bot repo URL -> bot")

    t_bullet = wtask("bullet.md", "# T\nTags: discord, firstmate, ux\n- Repo ~/Github/tools/omp-discord-bot (own worktree)\n")
    ok(f.ux_proof_mode("fm-clean-channel", [t_bullet]) == "bot", "bullet without colon bot repo -> bot")

    t_research = wtask("research.md", "# T\nFlow: full\nTags: vertex, trading, ux, research\n")
    ok(f.ux_proof_mode("vertex-flow-viz-gap", [t_research], {"area": "vertex", "stack": "vertex"}) == "report", "research UX -> report")

    t_audit_auto = wtask(
        "audit-auto.md",
        "# T\nTags: discord, ux, audit\nRepo: ~/Github/tools/omp-discord-bot (chosen by fm-autogrind; worktree)\n",
    )
    ok(f.ux_proof_mode("discord-ux-audit-1112", [t_audit_auto], {"area": "discord", "stack": "discord"}) == "report",
       "audit tag overrides autogrind-inferred bot repo -> report")

    t_vertex_ux = wtask("vertex-ux.md", "# T\nTags: vertex, ux\n")
    ok(f.ux_proof_mode("v-study", [t_vertex_ux], {"area": "vertex", "stack": "vertex"}) == "report",
       "non-bot area/stack without repo -> report")
    ok(f.ux_proof_mode("v-risk", [t_vertex_ux], {"risk": "research"}) == "report", "risk=research -> report")
    t_vertex_auto = wtask(
        "vertex-auto.md",
        "# T\nTags: vertex, ux\nRepo: ~/Github/trading/vertex-research-public (chosen by fm-autogrind; worktree)\n",
    )
    ok(f.ux_proof_mode("v-risk-auto", [t_vertex_auto], {"risk": "research"}) == "report",
       "risk=research overrides autogrind-inferred non-bot repo -> report")
    ok(f.ux_proof_mode("v-code-auto", [t_vertex_auto], {"area": "vertex"}) is None,
       "non-bot autogrind repo without research -> None")

    t_harness = wtask("harness.md", "# T\nTags: self-healing, discord, ux\n- Repo ~/Github/tools/self-healing-harness, src/unitheal.ts\n")
    ok(f.ux_proof_mode("unitheal-menu-evidence", [t_harness], {"area": "infra", "stack": "infra"}) is None,
       "non-bot author repo -> None")

    t_punct_comma = wtask("punct-comma.md", "# T\nTags: discord, ux\n- **Repo:** `~/Github/tools/omp-discord-bot`, `kit/bin/fm`\n")
    ok(f.ux_proof_mode("other", [t_punct_comma]) == "bot", "backtick repo + trailing comma -> bot")
    t_punct_semi = wtask("punct-semi.md", "# T\nTags: discord, ux\nRepo: `~/Github/tools/omp-discord-bot`; worktree\n")
    ok(f.ux_proof_mode("other", [t_punct_semi]) == "bot", "backtick repo + trailing semicolon -> bot")
    t_punct_dot = wtask("punct-dot.md", "# T\nTags: discord, ux\nRepo: ~/Github/tools/omp-discord-bot. Follow-up note.\n")
    ok(f.ux_proof_mode("other", [t_punct_dot]) == "bot", "repo + trailing period -> bot")

    t_non_repo = wtask("nonrepo.md", "# T\nTags: ux\nRepo: N/A\nRepo: `none`,\nRepo: none.\nRepo: -\n")
    ok(f.ux_proof_mode("bare-ux", [t_non_repo]) == "bot", "Repo: N/A/`none`,/none./- ignored, bare ux fails closed -> bot")

    t_blank_repo = wtask("blank-repo.md", "# T\nTags: discord, ux\nRepo:\nFlow: full\n")
    ok(f.ux_proof_mode("blank-repo", [t_blank_repo]) == "bot", "blank Repo: does not capture next line -> bot")
    t_blank_repo_sp = wtask("blank-repo-sp.md", "# T\nTags: discord, ux\nRepo:   \n## Acceptance check\n")
    ok(f.ux_proof_mode("blank-repo-sp", [t_blank_repo_sp]) == "bot", "whitespace-only Repo: does not capture next line -> bot")
    t_blank_tags = wtask("blank-tags.md", "# T\nTags:\nFix ux prose\n")
    ok(not f.is_ux_card("blank-tags", [t_blank_tags]), "blank Tags: does not capture next line")
    ok(f.ux_proof_mode("blank-tags", [t_blank_tags]) is None, "blank Tags: mode is None")
    t_bold_colon_out = wtask("bold-out.md", "# T\nTags: discord, ux\n- **Repo**: `~/Github/tools/omp-discord-bot`\n")
    ok(f.ux_proof_mode("bold-out", [t_bold_colon_out]) == "bot", "- **Repo**: outside bold -> bot")

    t_report_underscore = wtask("rep-under.md", "# T\nTags: ux, report_only\n")
    ok(f.ux_proof_mode("rep-u", [t_report_underscore]) == "report", "report_only normalized -> report")

    ok(f.ux_proof_mode("mq-render-small-bugs", [t_plain], {"tags": ["ux", "discord"], "area": "discord"}) == "bot",
       "card tags without task Tags -> bot")
    ok(f.ux_proof_mode("normal-card", [t_plain], {"area": "firstmate"}) is None, "non-UX card -> None")

    # 3. live_proof_gate + has_served_url_proof
    _lc = f.live_commit
    f.live_commit = lambda url=None: "1a2b3c4dead"
    try:
        served_ev = [
            "https://omarchy-rig.example-tailnet.ts.net/reports/vertex-flow-viz-gap/",
            "served page check 2026-11-21: HTTP 200 on the tailnet URL, 44 images, 0 broken, 390 px no side scroll",
        ]
        audit_ev = ["https://omarchy-rig.example-tailnet.ts.net/reports/discord-ux-audit-1112/ (HTTP 200, mobile render checked)"]
        ok(f.live_proof_gate("live", served_ev, True) is not None, "bot UX (True) refuses served-URL-only evidence")
        ok(f.live_proof_gate("live", served_ev, "bot") is not None, "bot UX ('bot') refuses served-URL-only evidence")
        ok(f.live_proof_gate("live", served_ev, "other") is not None, "unknown truthy mode fails closed to bot")
        ok(f.live_proof_gate("live", ["live at 1a2b3c4 since 2026-11-24T00:00:00Z"], "bot") is None, "bot UX accepts matching live at")
        ok(f.live_proof_gate("live", ["live at 9999999 since 2026-11-24T00:00:00Z"], "bot") is not None, "bot UX refuses wrong commit")

        ok(f.live_proof_gate("live", served_ev, "report") is None, "report UX accepts vertex-flow-viz-gap evidence")
        ok(f.live_proof_gate("live", audit_ev, "report") is None, "report UX accepts discord-ux-audit-1112 evidence")
        ok(f.live_proof_gate("live", ["https://demo.github.io/study/", "curl -I 200"], "report") is None, "report UX accepts github.io + curl 200")
        ok(f.live_proof_gate("live", ["http://127.0.0.1:4173/page", "rendered at 375px"], "report") is None, "report UX accepts loopback + rendered px")

        for label, ver, ev in [
            ("verified tests", "tests", served_ev),
            ("missing url", "live", ["CI green", "HTTP 200"]),
            ("local file only", "live", ["/home/u/Documents/reports/web/x/index.html", "HTTP 200"]),
            ("url without check", "live", ["https://omarchy-rig.example-tailnet.ts.net/reports/x/"]),
            ("github url", "live", ["https://github.com/a/b/pull/1", "HTTP 200"]),
            ("github fqdn trailing dot", "live", ["https://github.com./a/b/pull/1", "HTTP 200"]),
            ("raw github", "live", ["https://raw.githubusercontent.com/a/b/main/x.md", "HTTP 200"]),
            ("backtick github", "live", ["`https://github.com`", "HTTP 200"]),
            ("gitlab.com url", "live", ["https://gitlab.com/a/b", "HTTP 200"]),
            ("self-hosted gitlab /-/ url", "live", ["https://omarchy-rig.example-tailnet.ts.net:8446/u/r/-/pipelines/9", "HTTP 200"]),
            ("discord url", "live", ["https://discord.com/channels/1/2/3", "HTTP 200"]),
            ("x subdomain", "live", ["https://mobile.twitter.com/u/status/1", "HTTP 200"]),
            ("malformed ipv6", "live", ["http://[invalid-ipv6/foo", "HTTP 200"]),
            ("negated not served", "live", ["https://omarchy-rig.example-tailnet.ts.net/reports/x/", "not served yet"]),
            ("negated render broken", "live", ["https://omarchy-rig.example-tailnet.ts.net/reports/x/", "mobile render broken"]),
            ("negated live check failed", "live", ["https://omarchy-rig.example-tailnet.ts.net/reports/x/", "live check failed"]),
            ("negated served check colon failed", "live", ["https://omarchy-rig.example-tailnet.ts.net/reports/x/", "served page check: failed"]),
            ("negated render check colon failed", "live", ["https://omarchy-rig.example-tailnet.ts.net/reports/x/", "render check: failed"]),
            ("negated mobile render check broken", "live", ["https://omarchy-rig.example-tailnet.ts.net/reports/x/", "mobile render check: broken"]),
            ("negated served check dash error", "live", ["https://omarchy-rig.example-tailnet.ts.net/reports/x/", "served page check - error"]),
            ("negated served check eq failed", "live", ["https://omarchy-rig.example-tailnet.ts.net/reports/x/", "served page check = failed"]),
            ("negated served check 404", "live", ["https://omarchy-rig.example-tailnet.ts.net/reports/x/", "served page check: 404"]),
            ("negated served check pending", "live", ["https://omarchy-rig.example-tailnet.ts.net/reports/x/", "served page check: pending"]),
            ("negated render check skipped", "live", ["https://omarchy-rig.example-tailnet.ts.net/reports/x/", "render check: skipped"]),
            ("negated mobile render check not run", "live", ["https://omarchy-rig.example-tailnet.ts.net/reports/x/", "mobile render check: not run"]),
            ("negated http 500", "live", ["https://omarchy-rig.example-tailnet.ts.net/reports/x/", "HTTP 500"]),
            ("mixed 200 + failed on same line", "live", ["https://omarchy-rig.example-tailnet.ts.net/reports/x/", "HTTP 200; live check failed"]),
        ]:
            ref = f.live_proof_gate(ver, ev, "report")
            ok(ref is not None and "UX report card" in ref and "Not live yet: send blocked." in ref, (label, ref))

        ok(f.live_proof_gate("tests", ["CI green"], None) is None, "None mode untouched")
    finally:
        f.live_commit = _lc

    # 4. End-to-end subprocess tests against repo kit/bin/fm with ephemeral /health server
    import http.server, threading
    repo_fm = os.path.abspath(os.path.join(HERE, "..", "kit", "bin", "fm"))
    ok(os.path.isfile(repo_fm), f"missing {repo_fm}")

    class _Health(http.server.BaseHTTPRequestHandler):
        def do_GET(self):
            body = json.dumps({"live": {"commit": "1a2b3c4dead", "since": "2026-11-24T00:00:00Z"}}).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(body)
        def log_message(self, *args):
            pass

    srv = http.server.HTTPServer(("127.0.0.1", 0), _Health)
    port = srv.server_address[1]
    th = threading.Thread(target=srv.serve_forever, daemon=True)
    th.start()
    try:
        os.makedirs(os.path.join(d, "tasks"), exist_ok=True)
        open(os.path.join(d, "tasks", "ux-research-card-task.md"), "w").write(
            "# T\nFlow: full\nTags: vertex, trading, ux, research\n## Acceptance check\n- ok\n")
        open(os.path.join(d, "tasks", "ux-bot-card-task.md"), "w").write(
            "# T\nFlow: full\nTags: discord, ux\nRepo: ~/Github/tools/omp-discord-bot\n## Acceptance check\n- ok\n")
        open(os.path.join(d, "tasks", "harness-ux-card-task.md"), "w").write(
            "# T\nFlow: full\nTags: self-healing, discord, ux\n- Repo ~/Github/tools/self-healing-harness\n## Acceptance check\n- ok\n")
        items_path = os.path.join(d, "items.json")
        open(items_path, "w").write(json.dumps({"items": [
            {"id": "ux-research-card", "t": "Research", "s": "running", "area": "vertex", "stack": "vertex", "tags": ["vertex", "ux", "research"]},
            {"id": "ux-bot-card", "t": "Bot UX", "s": "running", "area": "discord", "stack": "discord", "tags": ["discord", "ux"]},
            {"id": "harness-ux-card", "t": "Harness UX", "s": "running", "area": "infra", "stack": "infra", "tags": ["self-healing", "discord", "ux"]},
        ]}))
        env = {**os.environ, "FM_ITEMS": items_path, "OMP_KIT_ENV": os.path.join(d, "none.env"),
               "OMP_BOT_HEALTH_URL": f"http://127.0.0.1:{port}/health"}
        REVIEW_NONE = "Agent review: none (test fixture without code)"  # card safo-review-sha-gate
        def run_fm(*args):
            return subprocess.run([sys.executable, repo_fm, *args], env=env, capture_output=True, text=True)

        # Research card: refused without served URL, accepted with served URL + HTTP 200 (no fm live needed)
        r = run_fm("receipt", "ux-research-card", "done", "report ready", "--verified", "live",
                   "--evidence", "fresh-context review ok", "--evidence", REVIEW_NONE, "--decisions-none")
        ok(r.returncode != 0 and "UX report card" in r.stderr, (r.returncode, r.stderr))
        r = run_fm("receipt", "ux-research-card", "done", "report ready", "--verified", "live",
                   "--evidence", "https://omarchy-rig.example-tailnet.ts.net/reports/ux-research-card/",
                   "--evidence", "served page check: HTTP 200, 0 broken",
                   "--evidence", "fresh-context review ok", "--evidence", REVIEW_NONE, "--decisions-none")
        ok(r.returncode == 0 and os.path.exists(os.path.join(d, "receipts", "ux-research-card.json")), (r.returncode, r.stderr))

        # Bot UX card: refused with served URL only, refused with mismatched commit, accepted with matching commit
        r = run_fm("receipt", "ux-bot-card", "done", "bot updated", "--verified", "live",
                   "--evidence", "https://omarchy-rig.example-tailnet.ts.net/reports/ux-bot-card/ (HTTP 200)",
                   "--evidence", "CI green", "--evidence", REVIEW_NONE, "--decisions-none")
        ok(r.returncode != 0 and "live at <commit>" in r.stderr, (r.returncode, r.stderr))
        r = run_fm("receipt", "ux-bot-card", "done", "bot updated", "--verified", "live",
                   "--evidence", "live at 9999999 since 2026-11-24T00:00:00Z",
                   "--evidence", "CI green", "--evidence", REVIEW_NONE, "--decisions-none")
        ok(r.returncode != 0 and "1a2b3c4" in r.stderr, (r.returncode, r.stderr))
        r = run_fm("receipt", "ux-bot-card", "done", "bot updated", "--verified", "live",
                   "--evidence", "live at 1a2b3c4 since 2026-11-24T00:00:00Z",
                   "--evidence", "CI green", "--evidence", REVIEW_NONE, "--decisions-none")
        ok(r.returncode == 0 and os.path.exists(os.path.join(d, "receipts", "ux-bot-card.json")), (r.returncode, r.stderr))

        # Non-bot code UX card: accepted without fm live
        r = run_fm("receipt", "harness-ux-card", "done", "harness updated", "--verified", "tests",
                   "--evidence", "CI green", "--evidence", REVIEW_NONE, "--decisions-none")
        ok(r.returncode == 0 and os.path.exists(os.path.join(d, "receipts", "harness-ux-card.json")), (r.returncode, r.stderr))
    finally:
        srv.shutdown()
        srv.server_close()

print(f"ok {n}")
