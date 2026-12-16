#!/usr/bin/env python3
"""Card backlog-burndown-autodecide (owner 2026-11-20): kit/bin/fm changes.

- `fm add` from a job pane (no --src) needs --why-not-fixed "<kind>: <why>", writes foundBy + created, prints similar
  open cards and logs found-by.jsonl; producers (FM_AUTO, FM_BY timers, bot runs) and owner adds (--src) are not guarded.
- `fm repair-cts` gives cards with cts 0/missing a real time (src snowflake, q, changed, oldest), keeps `by`, is idempotent.
- the new risk values money/paid-cost are accepted and are dangerous (lowering them needs the owner's answer).
"""
import json
import os
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.realpath(__file__))
FM = os.path.join(HERE, "..", "kit", "bin", "fm")
G = "1450000000008388608"
fails = []


def check(cond, what):
    print(("ok   " if cond else "FAIL ") + what)
    if not cond:
        fails.append(what)


def main():
    d = tempfile.mkdtemp(prefix="fm-burndown-")
    st = os.path.join(d, "state")
    os.makedirs(st)
    items = os.path.join(d, "items.json")
    with open(items, "w") as f:
        json.dump({"items": [
            {"id": "open1", "t": "Vertex CI flaky browser test timeout scale", "s": "backlog", "area": "vertex", "cts": 1795000000000},
            {"id": "old0", "t": "restored", "s": "done", "cts": 0, "by": "pre-sweep (restored)",
             "src": f"https://discord.com/channels/{G}/2/1450000000952107008"},
            {"id": "old1", "t": "restored 2", "s": "done", "changed": "2026-10-18 19:13"},
        ]}, f)
    with open(os.path.join(st, "spawned.jsonl"), "w") as f:
        f.write(json.dumps({"pane": "wB:pT", "card": "job-card-1"}) + "\n")
    base = {k: v for k, v in os.environ.items() if not k.startswith(("FM_", "OMP_GATE_RUN", "HERDR_PANE_ID"))}
    base.update({"FM_ITEMS": items, "FM_DIR": d, "FM_SPAWN_STATE": st, "FM_STATE_DIR": st, "FM_NO_HERDR": "1"})
    job = {**base, "HERDR_PANE_ID": "wB:pT"}

    def run(env, *args, cwd=None):
        return subprocess.run([sys.executable, FM, *args], env=env, cwd=cwd, capture_output=True, text=True, timeout=60)

    def card(cid):
        with open(items) as f:
            return next((i for i in json.load(f)["items"] if i.get("id") == cid), None)

    r = run(job, "add", "n1", "backlog", "vertex", "flaky browser test timeout", "--", "Found by card y")
    check(r.returncode == 2 and "--why-not-fixed" in r.stderr and card("n1") is None, "job add without a reason is refused")
    r = run(job, "add", "n1", "backlog", "vertex", "flaky browser test timeout", "--why-not-fixed", "lazy: x" * 3)
    check(r.returncode == 2 and card("n1") is None, "an unknown kind is refused")
    r = run(job, "add", "n1", "backlog", "vertex", "flaky browser test timeout", "--why-not-fixed", "too-large: x")
    check(r.returncode == 2, "a reason under 10 characters is refused")
    r = run(job, "add", "n1", "backlog", "vertex", "flaky browser test timeout scale", "--why-not-fixed",
            "too-large: needs its own review", "--", "Found by card y")
    c = card("n1") or {}
    check(r.returncode == 0 and c.get("foundBy") == "job-card-1" and "Not fixed on the spot (too-large): needs its own review" in c.get("n", ""),
          f"job add with a reason: foundBy + note ({r.stderr.strip()[:100]})")
    check(isinstance(c.get("created"), int) and c["created"] == c.get("cts"), "fm add writes created")
    check("similar card: open1" in r.stdout, "similar open cards are listed (never refused)")
    with open(os.path.join(st, "found-by.jsonl")) as f:
        rec = [json.loads(x) for x in f]
    check(rec and rec[-1]["id"] == "n1" and rec[-1]["similar"] == ["open1"], "found-by.jsonl logs the add")
    r = run({**job, "FM_FOUND_BY_GUARD": "0"}, "add", "n2", "backlog", "vertex", "x title")
    check(r.returncode == 0 and card("n2") is not None, "FM_FOUND_BY_GUARD=0 turns the guard off")
    for name, env in (("fm-autoclear (FM_AUTO)", {**base, "FM_AUTO": "x"}), ("timer FM_BY", {**base, "FM_BY": "orphanheal"}),
                      ("bot run", {**base, "OMP_GATE_RUN": "r1"}), ("owner over ssh", base)):
        cid = "p-" + str(abs(hash(name)) % 10000)
        r = run(env, "add", cid, "backlog", "vertex", "Vertex CI flaky browser test timeout scale")
        check(r.returncode == 0 and card(cid) is not None and "foundBy" not in card(cid), f"{name}: not guarded, similar title still added")
    r = run(base, "add", "n4", "backlog", "vertex", "manual add", "--why-not-fixed", "claimed: another job holds the file")
    check(r.returncode == 0 and "Not fixed on the spot (claimed): another job holds the file" in card("n4").get("n", ""),
          "a non-job add keeps a given --why-not-fixed reason in the note")
    r = run(job, "add", "n3", "backlog", "vertex", "owner asked", "--src", f"https://discord.com/channels/{G}/2/3")
    check(r.returncode == 0 and card("n3") is not None, "a job add with --src (owner request) is not guarded")
    # Card parked-card-trace-autostart: an other-repo follow-up gets repo + host fields autogrind can start it with.
    gr = os.path.join(d, "Github", "trading", "otherrepo")
    os.makedirs(gr)
    subprocess.run(["git", "init", "-q", gr], check=True)
    r = run(job, "add", "or1", "backlog", "vertex", "scoring 503 unlogged in other repo", "--why-not-fixed",
            f"other-repo: lives in {gr}. Run this card on the rig: it restarts a systemd unit")
    c = card("or1") or {}
    check(r.returncode == 0 and c.get("repo") == os.path.realpath(gr) and c.get("host") == "rig"
          and c.get("rigNeed") == "rig systemd units",
          f"other-repo add derives repo + host ({c.get('repo')}, {c.get('host')}, {r.stderr.strip()[:120]})")
    # Card boat-override-guard: "on the rig" without a named rig need sets no host (Boat first).
    r = run(job, "add", "or1b", "backlog", "vertex", "bare rig follow-up", "--why-not-fixed",
            f"other-repo: lives in {gr}. Run this card on the rig")
    c = card("or1b") or {}
    check(r.returncode == 0 and not c.get("host"), f"bare 'on the rig' sets no host ({c.get('host')})")
    r = run(job, "add", "or2", "backlog", "vertex", "explicit place card", "--why-not-fixed",
            "other-repo: the fix is in the bot repo", "--repo", gr, "--host", "mac")
    c = card("or2") or {}
    check(r.returncode == 0 and c.get("repo") == os.path.realpath(gr) and c.get("host") == "mac", "--repo/--host are stored")
    r = run(job, "add", "or3", "backlog", "vertex", "bad repo card", "--why-not-fixed", "other-repo: somewhere else x",
            "--repo", d)
    check(r.returncode != 0 and card("or3") is None, "--repo that is no git repo is refused")
    wt = os.path.join(d, "Github", "trading", "otherrepo-wt-x")
    subprocess.run(["git", "-C", gr, "commit", "-q", "--allow-empty", "-m", "i"], check=True,
                   env={**os.environ, "GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@t", "GIT_COMMITTER_NAME": "t", "GIT_COMMITTER_EMAIL": "t@t"})
    subprocess.run(["git", "-C", gr, "worktree", "add", "-q", wt], check=True)
    r = run(job, "add", "or5", "backlog", "vertex", "worktree path card", "--why-not-fixed", f"other-repo: seen in {wt}/x.py only")
    check(r.returncode == 0 and "repo" not in (card("or5") or {}), "a worktree path is never derived as repo")
    r = run(job, "add", "or6", "backlog", "vertex", "too large card", "--why-not-fixed", f"too-large: reproduced on the rig in {gr}")
    c = card("or6") or {}
    check(r.returncode == 0 and "repo" not in c and "host" not in c, "repo/host are derived only for other-repo")
    r = run(job, "add", "or4", "backlog", "vertex", "no repo card", "--why-not-fixed", "other-repo: somewhere unnamed")
    check(r.returncode == 0 and "without a repo" in r.stderr, "other-repo without a repo warns")

    # Card fix-overseer-card-repo-routing (2026-12-03): multi-repo other-repo derivation + fail-closed exclusions.
    shh = os.path.join(d, "Github", "tools", "self-healing-harness")
    bot = os.path.join(d, "Github", "tools", "omp-discord-bot")
    alpha = os.path.join(d, "Github", "tools", "repo-alpha")
    beta = os.path.join(d, "Github", "tools", "repo-beta")
    for p in (shh, bot, alpha, beta):
        os.makedirs(p, exist_ok=True)
        subprocess.run(["git", "init", "-q", p], check=True)
    git_env = {**os.environ, "GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@t",
               "GIT_COMMITTER_NAME": "t", "GIT_COMMITTER_EMAIL": "t@t"}
    subprocess.run(["git", "-C", bot, "commit", "-q", "--allow-empty", "-m", "init"], check=True, env=git_env)
    bot_wt = os.path.join(d, "Github", "tools", "omp-discord-bot-wt-test")
    subprocess.run(["git", "-C", bot, "worktree", "add", "-q", bot_wt], check=True)
    job_home = {**job, "HOME": d}

    # 1. Exact overseer-ag-disabled-fallback wording (both repos present, cwd neutral)
    r = run(job_home, "add", "mr1", "backlog", "meta-dev", "fm-overseer disabled fallback", "--why-not-fixed",
            "other-repo: fm-overseer lives in self-healing-harness/bin/fm-overseer outside the omp-discord-bot "
            "checkout in this Boat sandbox; stall-healer (kit/bin/fm-stallheal) and kit/bin/fm_panes.py are hooked "
            "in omp-discord-bot", cwd=d)
    check(r.returncode == 0 and (card("mr1") or {}).get("repo") == os.path.realpath(shh),
          f"multi-repo overseer wording derives self-healing-harness ({(card('mr1') or {}).get('repo')})")

    # 2. Single-repo excluded case fails closed (does not assign excluded repo)
    r = run(job_home, "add", "mr2", "backlog", "meta-dev", "excluded single repo", "--why-not-fixed",
            "other-repo: outside the omp-discord-bot checkout; fix in uncloned-repo", cwd=d)
    check(r.returncode == 0 and "repo" not in (card("mr2") or {}) and "without a repo" in r.stderr,
          "single-repo excluded other-repo fails closed with warning")

    # 3. `without <target>` is NOT excluded; caller_repo excludes omp-discord-bot
    r = run(job_home, "add", "mr3", "backlog", "meta-dev", "without target repo", "--why-not-fixed",
            "other-repo: sandbox has only omp-discord-bot without self-healing-harness", cwd=bot)
    check(r.returncode == 0 and (card("mr3") or {}).get("repo") == os.path.realpath(shh),
          f"without <target> not excluded + caller_repo excludes bot ({(card('mr3') or {}).get('repo')})")

    # 4. Positive `<target> checkout` is NOT excluded
    r = run(job_home, "add", "mr4", "backlog", "meta-dev", "positive checkout mention", "--why-not-fixed",
            "other-repo: fix in the self-healing-harness checkout; omp-discord-bot calls it", cwd=bot)
    check(r.returncode == 0 and (card("mr4") or {}).get("repo") == os.path.realpath(shh),
          f"positive '<target> checkout' is not excluded ({(card('mr4') or {}).get('repo')})")

    # 5. Worktree caller_repo normalized to main repo before <repo>/<subpath>
    r = run(job_home, "add", "mr5", "backlog", "meta-dev", "worktree caller repo", "--why-not-fixed",
            "other-repo: omp-discord-bot/scripts/fm-autogrind cannot invoke self-healing-harness", cwd=bot_wt)
    check(r.returncode == 0 and (card("mr5") or {}).get("repo") == os.path.realpath(shh),
          f"worktree caller_repo beats caller subpath ({(card('mr5') or {}).get('repo')})")

    # 6. Single candidate matching caller_repo fails closed
    r = run(job_home, "add", "mr6", "backlog", "meta-dev", "caller only mention", "--why-not-fixed",
            "other-repo: seen in omp-discord-bot only; target not cloned", cwd=bot)
    check(r.returncode == 0 and "repo" not in (card("mr6") or {}) and "without a repo" in r.stderr,
          "single candidate equal to caller_repo fails closed")

    # 7. True ambiguity (two non-caller repos, neutral phrasing) fails closed
    r = run(job_home, "add", "mr7", "backlog", "meta-dev", "true ambiguity", "--why-not-fixed",
            "other-repo: compare repo-alpha and repo-beta behavior", cwd=d)
    check(r.returncode == 0 and "repo" not in (card("mr7") or {}) and "without a repo" in r.stderr,
          "true multi-repo ambiguity fails closed")

    # 8. Multiple full ~/Github paths where first is excluded
    r = run(job_home, "add", "mr8", "backlog", "meta-dev", "multi full path excluded first", "--why-not-fixed",
            "other-repo: outside ~/Github/tools/omp-discord-bot; lives in ~/Github/tools/self-healing-harness/bin/fm-overseer",
            cwd=d)
    check(r.returncode == 0 and (card("mr8") or {}).get("repo") == os.path.realpath(shh),
          f"multi full-path excludes first and picks target ({(card('mr8') or {}).get('repo')})")

    # 9. Filing card repo (foundBy -> job-card-1) acts as caller_repo even with neutral cwd
    with open(items) as f:
        data = json.load(f)
    data["items"].append({"id": "job-card-1", "t": "parent", "s": "running", "area": "meta-dev",
                          "repo": os.path.realpath(bot), "cts": 1795000000001})
    with open(items, "w") as f:
        json.dump(data, f)
    r = run(job_home, "add", "mr9", "backlog", "meta-dev", "foundBy card caller repo", "--why-not-fixed",
            "other-repo: touches omp-discord-bot and self-healing-harness", cwd=d)
    check(r.returncode == 0 and (card("mr9") or {}).get("repo") == os.path.realpath(shh),
          f"foundBy card.repo acts as caller_repo ({(card('mr9') or {}).get('repo')})")

    # 10. `not in <repo>` exclusion and underscore/mixed-case repo names (review P2 + drift nit)
    u_repo = os.path.join(d, "Github", "tools", "my_repo")
    mc_repo = os.path.join(d, "Github", "tools", "MixedCaseRepo")
    for p in (u_repo, mc_repo):
        os.makedirs(p, exist_ok=True)
        subprocess.run(["git", "init", "-q", p], check=True)
    r = run(job_home, "add", "mr10", "backlog", "meta-dev", "not-in underscore exclusion", "--why-not-fixed",
            "other-repo: not in my_repo; fix in uncloned-repo", cwd=d)
    check(r.returncode == 0 and "repo" not in (card("mr10") or {}) and "without a repo" in r.stderr,
          "not in <underscore_repo> fails closed with warning")
    r = run(job_home, "add", "mr11", "backlog", "meta-dev", "mixed-case full path exclusion", "--why-not-fixed",
            "other-repo: outside ~/Github/tools/MixedCaseRepo; lives in ~/Github/tools/my_repo", cwd=d)
    check(r.returncode == 0 and (card("mr11") or {}).get("repo") == os.path.realpath(u_repo),
          f"mixed-case full path excluded + underscore repo selected ({(card('mr11') or {}).get('repo')})")
    # 11. Note exclusion applies to bare-name fallback; ambiguous full paths with duplicate basename fail closed (r2 P1)
    r = run(job_home, "add", "mr12", "backlog", "meta-dev", "why repo excluded in note", "--why-not-fixed",
            "other-repo: see repo-alpha for details", "--", "outside ~/Github/tools/repo-alpha; fix in uncloned-repo",
            cwd=d)
    check(r.returncode == 0 and "repo" not in (card("mr12") or {}) and "without a repo" in r.stderr,
          "note exclusion prevents bare-name fallback from picking excluded repo (r2 P1)")
    dup1 = os.path.join(d, "Github", "cat1", "dup-name")
    dup2 = os.path.join(d, "Github", "cat2", "dup-name")
    for p in (dup1, dup2):
        os.makedirs(p, exist_ok=True)
        subprocess.run(["git", "init", "-q", p], check=True)
    r = run(job_home, "add", "mr13", "backlog", "meta-dev", "duplicate basename full-path ambiguity", "--why-not-fixed",
            "other-repo: compare ~/Github/cat1/dup-name and ~/Github/tools/repo-alpha", cwd=d)
    check(r.returncode == 0 and "repo" not in (card("mr13") or {}) and "without a repo" in r.stderr,
          "ambiguous full paths with duplicate basename fail closed (r2 P1)")
    # 12. Card autogrind-route-ci-config-to-rig: ci-config follow-up gets host=rig + rigNeed (never downstream repo),
    #     while meta-dev follow-up card naming omp-discord-bot does NOT falsely get host=rig.
    gr_tf = os.path.join(d, "Github", "example-org", "example-org-title-factory")
    os.makedirs(gr_tf, exist_ok=True)
    subprocess.run(["git", "init", "-q", gr_tf], check=True)
    r = run(job_home, "add", "mr14", "backlog", "meta-dev",
            "Review freshness check: wire review-freshness job into example-org-title-factory.yml in owner/ci-config and land PR (Host: rig)",
            "--why-not-fixed",
            "other-repo: live CI runs from example-org-title-factory.yml in owner/ci-config (Host: rig)", cwd=d)
    c14 = card("mr14") or {}
    check(r.returncode == 0 and c14.get("host") == "rig" and "owner/ci-config" in str(c14.get("rigNeed") or "")
          and "repo" not in c14,
          f"uncloned ci-config follow-up gets host=rig + rigNeed without downstream repo ({c14})")
    ci_dir = os.path.join(d, "Github", "tools", "ci-config")
    os.makedirs(ci_dir, exist_ok=True)
    subprocess.run(["git", "init", "-q", ci_dir], check=True)
    r = run(job_home, "add", "mr15", "backlog", "meta-dev",
            "Review freshness check: wire review-freshness job into example-org-title-factory.yml in owner/ci-config (Host: rig)",
            "--why-not-fixed",
            "other-repo: wire into example-org-title-factory.yml in owner/ci-config (Host: rig)", cwd=d)
    c15 = card("mr15") or {}
    check(r.returncode == 0 and c15.get("host") == "rig" and "owner/ci-config" in str(c15.get("rigNeed") or "")
          and c15.get("repo") == os.path.realpath(ci_dir),
          f"cloned ci-config follow-up gets repo=ci-config + host=rig + rigNeed ({c15})")
    # Filed from a example-org-title-factory pane (not omp-discord-bot) so caller_repo is gr_tf, as on the real card.
    with open(items) as f:
        data = json.load(f)
    for it in data["items"]:
        if it.get("id") == "job-card-1":
            it["repo"] = os.path.realpath(gr_tf)
    with open(items, "w") as f:
        json.dump(data, f)
    r = run(job_home, "add", "mr16", "backlog", "meta-dev",
            "omp-discord-bot: fm-autogrind/fm-spawn route ci-config and boat-gitlab.allow-excluded cards to rig with rigNeed",
            "--why-not-fixed",
            "other-repo: fm-autogrind/fm-spawn live in omp-discord-bot; no access to omp-discord-bot or rig-only GitLab owner/ci-config (!owner/ci-config)",
            cwd=gr_tf)
    c16 = card("mr16") or {}
    check(r.returncode == 0 and c16.get("repo") == os.path.realpath(bot) and "host" not in c16 and "rigNeed" not in c16,
          f"meta-dev card about ci-config gets repo=omp-discord-bot and no host=rig ({c16})")
    # Review r1 P1 #2 & P2 #11: note-only ci-config target (with "Not fixed on the spot") and --host rig without --rig-need
    r = run(job_home, "add", "mr17", "backlog", "meta-dev",
            "Wire review-freshness CI job for example-org-title-factory",
            "--host", "rig",
            "--why-not-fixed",
            "other-repo: wire review-freshness into example-org-title-factory.yml in owner/ci-config",
            cwd=gr_tf)
    c17 = card("mr17") or {}
    check(r.returncode == 0 and c17.get("host") == "rig" and "owner/ci-config" in str(c17.get("rigNeed") or "")
          and c17.get("repo") == os.path.realpath(ci_dir),
          f"note-only ci-config follow-up with --host rig gets repo=ci-config + rigNeed ({c17})")
    # Card autogrind-route-legacy-sync-to-rig: fm add derive_place stamps host=rig + rigNeed on legacy-sync and
    # ~/Documents/reports/web/firstmate sync/deploy cards while keeping repo binding and sparing meta-dev cards.
    fmdb_dir = os.path.join(d, "Github", "tools", "firstmate-dashboard")
    os.makedirs(fmdb_dir, exist_ok=True)
    subprocess.run(["git", "init", "-q", fmdb_dir], check=True)
    r = run(job_home, "add", "mr18", "backlog", "dashboard",
            "Run scripts/legacy-sync.mjs in ~/Github/tools/firstmate-dashboard to pull omp-discord-bot commit 5cb1a631cd and rebuild dist/client",
            "--why-not-fixed", "other-repo: run scripts/legacy-sync.mjs in ~/Github/tools/firstmate-dashboard", cwd=bot)
    c18 = card("mr18") or {}
    check(r.returncode == 0 and c18.get("host") == "rig"
          and "scripts/legacy-sync.mjs" in str(c18.get("rigNeed") or "")
          and c18.get("repo") == os.path.realpath(fmdb_dir),
          f"legacy-sync card gets repo=firstmate-dashboard + host=rig + rigNeed ({c18})")
    r = run(job_home, "add", "mr19", "backlog", "dashboard",
            "Deploy kit/dashboard/web/app.js to ~/Documents/reports/web/firstmate/ and verify live",
            "--why-not-fixed", "other-repo: deploy ~/Documents/reports/web/firstmate from omp-discord-bot", cwd=fmdb_dir)
    c19 = card("mr19") or {}
    check(r.returncode == 0 and c19.get("host") == "rig"
          and "~/Documents/reports/web/firstmate" in str(c19.get("rigNeed") or "")
          and c19.get("repo") == os.path.realpath(bot),
          f"firstmate web deploy card gets repo=omp-discord-bot + host=rig + rigNeed ({c19})")
    r = run(job_home, "add", "mr20", "backlog", "meta-dev",
            "omp-discord-bot: fm-autogrind/fm-spawn route scripts/legacy-sync.mjs and ~/Documents/reports/web/firstmate sync/deploy cards to rig with rigNeed",
            "--why-not-fixed", "other-repo: omp-discord-bot is outside this Boat sandbox (proxy returns 403)", cwd=fmdb_dir)
    c20 = card("mr20") or {}
    check(r.returncode == 0 and c20.get("repo") == os.path.realpath(bot)
          and "host" not in c20 and "rigNeed" not in c20,
          f"meta-dev legacy-sync routing card gets repo=omp-discord-bot and no host=rig ({c20})")
    # Review r1 F4: meta-dev card mentioning scripts/legacy-sync.mjs + "on the rig"/"rig-only" in --why-not-fixed
    # must NOT fall back to host=rig + rigNeed="rig files" in derive_place.
    r = run(job_home, "add", "mr21", "backlog", "meta-dev",
            "omp-discord-bot: fm-autogrind route scripts/legacy-sync.mjs cards to rig",
            "--why-not-fixed",
            "other-repo: scripts/legacy-sync.mjs routing lives in omp-discord-bot; those cards must run on the rig (rig-only)",
            cwd=fmdb_dir)
    c21 = card("mr21") or {}
    check(r.returncode == 0 and c21.get("repo") == os.path.realpath(bot)
          and "host" not in c21 and "rigNeed" not in c21,
          f"meta-dev legacy-sync card with 'on the rig' in why-not-fixed stays off host=rig ({c21})")
    # Review r2 F3: explicit on-the-rig edit of flow.md keeps host=rig + rigNeed="rig files", while rejected
    # foo-legacy-sync.mjs and meta-context firstmate web paths do not leak host=rig.
    r = run(job_home, "add", "mr22", "backlog", "meta-dev",
            "Edit flow.md",
            "--why-not-fixed",
            "other-repo: Edit ~/Documents/reports/web/firstmate/flow.md on the rig",
            cwd=fmdb_dir)
    c22 = card("mr22") or {}
    check(r.returncode == 0 and c22.get("host") == "rig" and c22.get("rigNeed") == "rig files",
          f"explicit on-the-rig flow.md edit keeps host=rig + rigNeed=rig files ({c22})")
    r = run(job_home, "add", "mr23", "backlog", "meta-dev",
            "Check script",
            "--why-not-fixed",
            "other-repo: Check foo-legacy-sync.mjs on the rig",
            cwd=fmdb_dir)
    c23 = card("mr23") or {}
    check(r.returncode == 0 and "host" not in c23 and "rigNeed" not in c23,
          f"foo-legacy-sync.mjs substring does not leak host=rig ({c23})")

    # Card fmspawn-wrong-repo-gr-os-1214: derive_place matches org + host from remote URL, never wrong-org basename.
    gr_gh = os.path.join(d, "Github", "example-org", "os")
    gr_gl = os.path.join(d, "Github", "example-org", "example-org-os")
    for rp, url in (
        (gr_gh, "https://github.com/ExampleOrgAltAI/example-org-os.git"),
        (gr_gl, "gitlab-rig:ExampleOrgAI/example-org-os.git"),
    ):
        os.makedirs(rp, exist_ok=True)
        subprocess.run(["git", "init", "-q", rp], check=True)
        subprocess.run(["git", "-C", rp, "remote", "add", "origin", url], check=True)
    r = run(job_home, "add", "mr24", "backlog", "example-org",
            "Wire lock follow-up",
            "--why-not-fixed", "other-repo: Repo: ExampleOrgAltAI/example-org-os", cwd=bot)
    c24 = card("mr24") or {}
    check(r.returncode == 0 and c24.get("repo") == os.path.realpath(gr_gh),
          f"derive_place Repo: ExampleOrgAltAI/example-org-os picks example-org/os ({c24})")
    r = run(job_home, "add", "mr25", "backlog", "example-org",
            "Wire lock follow-up slug",
            "--why-not-fixed", "other-repo: fix lives in ExampleOrgAltAI/example-org-os", cwd=bot)
    c25 = card("mr25") or {}
    check(r.returncode == 0 and c25.get("repo") == os.path.realpath(gr_gh),
          f"derive_place lives in ExampleOrgAltAI/example-org-os picks example-org/os ({c25})")
    r = run(job_home, "add", "mr26", "backlog", "example-org",
            "Unknown org fail-closed",
            "--why-not-fixed", "other-repo: Repo: UnknownOrg/example-org-os", cwd=bot)
    c26 = card("mr26") or {}
    check(r.returncode == 0 and "repo" not in c26,
          f"derive_place Repo: UnknownOrg/example-org-os fails closed ({c26})")
    r = run(job_home, "add", "mr27", "backlog", "example-org",
            "GitLab org match",
            "--why-not-fixed", "other-repo: Repo: ExampleOrgAI/example-org-os", cwd=bot)
    c27 = card("mr27") or {}
    check(r.returncode == 0 and c27.get("repo") == os.path.realpath(gr_gl),
          f"derive_place Repo: ExampleOrgAI/example-org-os picks example-org/example-org-os ({c27})")
    # DiffReviewR1 Major #6 & #7: Repo: in -- note (not why), bare colliding example-org-os, and duplicate basename remote+remote-less.
    r = run(job_home, "add", "mr28", "backlog", "example-org",
            "Wire lock note-only Repo",
            "--why-not-fixed", "other-repo: lives in another checkout",
            "--", "Repo: ExampleOrgAltAI/example-org-os. Fix wire auto-match.", cwd=bot)
    c28 = card("mr28") or {}
    check(r.returncode == 0 and c28.get("repo") == os.path.realpath(gr_gh),
          f"derive_place falls back to Repo: in note when why lacks Repo: ({c28})")
    r = run(job_home, "add", "mr29", "backlog", "example-org",
            "Bare colliding example-org-os",
            "--why-not-fixed", "other-repo: fix lint in example-org-os", cwd=bot)
    c29 = card("mr29") or {}
    check(r.returncode == 0 and "repo" not in c29,
          f"derive_place fails closed on bare colliding example-org-os ({c29})")
    dup_a = os.path.join(d, "Github", "tools", "dup-widget")
    dup_b = os.path.join(d, "Github", "fun", "dup-widget")
    for rp in (dup_a, dup_b):
        os.makedirs(rp, exist_ok=True)
        subprocess.run(["git", "init", "-q", rp], check=True)
    subprocess.run(["git", "-C", dup_a, "remote", "add", "origin", "https://github.com/Acme/dup-widget.git"], check=True)
    r = run(job_home, "add", "mr30", "backlog", "tools",
            "Duplicate basename remote vs remote-less",
            "--why-not-fixed", "other-repo: fix bug in dup-widget", cwd=bot)
    c30 = card("mr30") or {}
    check(r.returncode == 0 and "repo" not in c30,
          f"derive_place fails closed when one duplicate basename has remote and sibling is remote-less ({c30})")

    r = run(base, "repair-cts", "--dry-run")
    check(r.returncode == 0 and "2 card(s) would change" in r.stdout and card("old0")["cts"] == 0, "repair-cts --dry-run writes nothing")
    r = run(base, "repair-cts")
    o0, o1 = card("old0"), card("old1")
    check(o0["cts"] == 1765777339924 and o0["ctsSrc"] == "src" and o0["doneAt"] == o0["cts"] and o0["by"] == "pre-sweep (restored)",
          f"cts from the src snowflake, by kept: {o0}")
    check(o1["ctsSrc"] == "changed" and o1["cts"] > 0, "cts from `changed` when there is no link")
    r = run(base, "repair-cts")
    check("0 card(s) changed" in r.stdout, "repair-cts is idempotent")

    r = run(base, "field", "open1", "risk", "paid-cost")
    check(r.returncode == 0 and card("open1")["risk"] == "paid-cost", "risk paid-cost is accepted")
    r = run(base, "field", "open1", "risk", "code")
    check(r.returncode != 0 and card("open1")["risk"] == "paid-cost", "lowering paid-cost needs the owner's answer")
    r = run(base, "field", "n2", "risk", "money")
    check(r.returncode == 0 and card("n2")["risk"] == "money", "risk money is accepted")

    print("all passed" if not fails else f"{len(fails)} FAILED")
    return 1 if fails else 0


if __name__ == "__main__":
    sys.exit(main())
