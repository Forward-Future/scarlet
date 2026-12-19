#!/usr/bin/env python3
"""Scarlet's two-Mac release client and single-writer coordinator."""
import argparse
import contextlib
import hashlib
import datetime as dt
import fcntl
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import threading
import time

REPO = "Forward-Future/scarlet"
URL = "https://github.com/" + REPO
OWNER = "mberman84"
HOME = Path.home()
ROOT = HOME / ".codex/scarlet-release"
DEPLOY = HOME / ".codex/deployment-checkouts/scarlet-main-26604"
LOCKS = [HOME / ".codex/deployment-locks/scarlet.lock",
         HOME / "Desktop/scarlet/.git/scarlet-deployment.lock",
         DEPLOY / ".git/scarlet-deployment.lock"]
JOURNAL = ROOT / "queue.json"
BATCH_PREFIX = "release/batch-"
PUBLISHER = ROOT / "publisher.json"
INTERVAL = 5 * 60


def require(condition, message):
    if not condition:
        raise RuntimeError(message)


def run(*args, cwd=None, timeout=90, data=None):
    p = subprocess.run(args, cwd=cwd, input=data, text=True, capture_output=True, timeout=timeout)
    require(not p.returncode, f"{args[0]}: {p.stderr.strip() or p.stdout[:300]}")
    return p.stdout.strip()


def api(path, method="GET", **body):
    args = ["gh", "api", "--hostname", "github.com", "--method", method,
            "repos/" + REPO + "/" + path]
    if body:
        args.extend(["--input", "-"])
    return json.loads(run(*args, data=json.dumps(body) if body else None) or "null")


def graphql(query, **params):
    args = ["gh", "api", "--hostname", "github.com", "graphql", "-f",
            'query=' + query]
    for k, v in params.items():
        args.extend(["-F", f"{k}={v}"])
    result = json.loads(run(*args))
    require(not result.get("errors"), "Incomplete GitHub response")
    return result["data"]["repository"]


def identity():
    require(run("gh", "api", "--hostname", "github.com", "user", "--jq", ".login") == OWNER,
            "Sign in to GitHub as the Scarlet maintainer")


def valid(pr, sha):
    head = pr["head"]
    return (pr["state"] == "open" and not pr["draft"] and pr["user"]["login"] == OWNER
            and pr["base"]["ref"] == "main" and head["sha"] == sha
            and (head["repo"] or {}).get("full_name") == REPO
            and not head["ref"].startswith(BATCH_PREFIX)
            and not pr.get("auto_merge"))


def context(n):
    return f"scarlet/ship/{n}"


def marker(n, sha):
    return f"Ship #{n} at {sha}"


def status(n, sha):
    # Newest first. A withdrawal supersedes an older request, even on restart.
    for s in api(f"commits/{sha}/statuses?per_page=100"):
        if s["context"] == context(n):
            return s if s["creator"]["login"] == OWNER else None
    return None


def post(n, sha, state, description, target=None):
    return api(f"statuses/{sha}", "POST", state=state, description=description,
               context=context(n), target_url=target or f"{URL}/pull/{n}")


def queued(n, sha, s):
    return bool(s and s["state"] == "pending" and s["description"] == marker(n, sha)
                and s["creator"]["login"] == OWNER and s["context"] == context(n))


def preview_request(pr, sha):
    # This preview is advisory. GitHub rechecks the actual merge against main.
    try:
        from release_conflicts import check, peers
        latest = api("git/ref/heads/main")["object"]["sha"]
        base = run("git", "rev-parse", "--verify", latest + "^{commit}")
        check(base, sha, peers(pr["head"]["ref"], sha))
    except (ImportError, OSError, RuntimeError, subprocess.TimeoutExpired) as error:
        print("Conflict preview unavailable:", str(error)[:200], file=sys.stderr)


def client(action, n, sha):
    require(n > 0 and re.fullmatch("[0-9a-f]{40}", sha), "Use the PR number and full approved SHA")
    identity()
    previous = None
    while True:
        try:
            pr = api(f"pulls/{n}")
            s = status(n, sha)
        except (RuntimeError, OSError, subprocess.TimeoutExpired) as error:
            if action != "wait":
                raise
            print("Retrying GitHub read:", str(error)[:180], file=sys.stderr)
            time.sleep(15)
            continue
        if action == "enqueue":
            require(valid(pr, sha), "Expected your open, same-repository, non-draft PR at its approved head")
            if not queued(n, sha, s):
                preview_request(pr, sha)
                require(valid(api(f"pulls/{n}"), sha), "The PR changed during the conflict preview")
                require(status(n, sha) == s, "The release request changed during the conflict preview")
                s = post(n, sha, "pending", marker(n, sha))
        if action == "withdraw":
            require(queued(n, sha, s) and not pr["merged"], "No pending request for this revision")
            s = post(n, sha, "error", "Withdrawn")
        require(s, "No release request for this revision")
        if s != previous:
            print(s["state"], s["description"], s["target_url"], flush=True)
            previous = s
        if action != "wait" or s["state"] != "pending":
            return int(action == "wait" and s["state"] != "success")
        require(pr["head"]["sha"] == sha and (pr["state"] == "open" or pr["merged"]),
                "The PR changed or closed. Check the new revision before submitting again.")
        time.sleep(15 if not pr["merged"] else 45)


DISCOVER = """query($cursor:String){
  repository(owner:"Forward-Future",name:"scarlet"){
    pullRequests(states:OPEN,baseRefName:"main",first:50,after:$cursor){
      pageInfo{hasNextPage endCursor}
      nodes{number headRefOid author{login} commits(last:1){nodes{commit{
        oid status{contexts{context state}}
      }}}}
    }
  }
}"""


def discover():
    cursor = None
    while True:
        page = graphql(DISCOVER, **({"cursor": cursor} if cursor else {}))["pullRequests"]
        for pr in page["nodes"]:
            if (pr["author"] or {}).get("login") != OWNER:
                continue
            n, sha = pr["number"], pr["headRefOid"]
            for node in pr["commits"]["nodes"]:
                c = node["commit"]
                if c["oid"] == sha and any(s["context"] == context(n) and s["state"] == "PENDING"
                                            for s in (c["status"] or {}).get("contexts", [])):
                    yield [n, sha]
        if not page["pageInfo"]["hasNextPage"]:
            return
        cursor = page["pageInfo"]["endCursor"]


def newest(runs, name):
    # Reopening a PR runs its workflow again on the same commit, in a suite of its own. The
    # newest suite decides, as on GitHub. Suite ids follow that order. Run ids don't.
    # A job that waits for others isn't listed at first. Its earlier success must not stand in
    # for it, so the newest suite is the last to repeat anything that ran beside the check.
    listed = {r["check_suite"]["id"] for r in runs if r["name"] == name}
    beside = {r["name"] for r in runs if r["check_suite"]["id"] in listed}
    last = max((r["check_suite"]["id"] for r in runs if r["name"] in beside), default=None)
    return [r for r in runs if r["name"] == name and r["check_suite"]["id"] == last]


def checks(sha, rules):
    runs = api(f"commits/{sha}/check-runs?per_page=100&filter=latest")
    require(runs["total_count"] <= 100, "Check list truncated")
    results = []
    for rule in rules:
        matches = newest([r for r in runs["check_runs"] if r["head_sha"] == sha
                          and r["app"]["id"] == rule["app_id"]], rule["context"])
        if not matches or any(r["status"] != "completed" for r in matches):
            results.append("waiting")
        elif any(r["conclusion"] != "success" for r in matches):
            return "failed"
    return "waiting" if results else "ready"


def rules():
    required = api("branches/main/protection/required_status_checks")["checks"]
    require(required and all(r.get("app_id") for r in required), "Inspect changed branch protection")
    return required


def reviewed(n):
    pr = graphql("""query($n:Int!){repository(owner:"Forward-Future",name:"scarlet"){
      pullRequest(number:$n){reviewDecision reviewThreads(first:100){
        pageInfo{hasNextPage} nodes{isResolved}
      }}
    }}""", n=n)["pullRequest"]
    threads = pr["reviewThreads"]
    if (pr["reviewDecision"] not in (None, "APPROVED") or threads["pageInfo"]["hasNextPage"]
            or any(not t["isResolved"] for t in threads["nodes"])):
        return False
    # Repositories with zero mandatory reviews may return a null reviewDecision.
    reviews = api(f"pulls/{n}/reviews?per_page=100")
    decisions = {}
    for review in reviews:
        if review["state"] in ("APPROVED", "CHANGES_REQUESTED", "DISMISSED"):
            decisions[review["user"]["id"]] = review["state"]
    return len(reviews) < 100 and "CHANGES_REQUESTED" not in decisions.values()


def eligible(n, sha, required):
    s = status(n, sha)
    if not queued(n, sha, s) or not valid(api(f"pulls/{n}"), sha):
        return None
    if checks(sha, required) != "ready" or not reviewed(n):
        return None
    return s


def git(*args):
    return run("git", *args, cwd=DEPLOY, timeout=180)


def clean():
    require(git("symbolic-ref", "--short", "HEAD") == "main"
            and git("rev-parse", "--abbrev-ref", "@{u}") == "origin/main"
            and git("remote", "get-url", "origin") == URL + ".git"
            and git("remote", "get-url", "--push", "origin") == URL + ".git"
            and not git("status", "--porcelain"), "Stop: inspect the deployment checkout")


def refresh():
    clean()
    git("fetch", "--prune", "origin")
    git("pull", "--ff-only")
    clean()
    base = git("rev-parse", "HEAD")
    require(base == git("rev-parse", "origin/main"), "Deployment checkout is ahead or diverged")
    return base


@contextlib.contextmanager
def locked(paths):
    with contextlib.ExitStack() as stack:
        for path in paths:
            f = stack.enter_context(path.open("a+"))
            fcntl.flock(f, fcntl.LOCK_EX)
        yield


def load(path):
    return json.loads(path.read_text()) if path.exists() else {}


def save(path, state):
    temp = path.with_suffix(".tmp")
    with temp.open("w") as f:
        json.dump(state, f, sort_keys=True)
        f.flush()
        os.fsync(f.fileno())
    os.replace(temp, path)


def log(*args):
    print(dt.datetime.now().isoformat(timespec="seconds"), *args, flush=True)


def ancestor(a, b):
    return git("merge-base", a, b) == a


def check_mode():
    require(api("actions/variables/SCARLET_BATCH_RELEASES")["value"] == "true",
            "Five-minute releases are not enabled")
    require(api("actions/variables/SCARLET_STABLE_RELEASES")["value"] in ("true", "macos-signed"),
            "Stable releases are disabled")


# Only this loop writes queue.json and the PR statuses. It never waits on a
# deployment lock, a Desktop run or a package download.
def landing_state():
    state = load(JOURNAL)
    require(not any(state.get(key) for key in ("active", "next", "retry")),
            "Finish the previous coordinator's batches before upgrading")
    return state.setdefault("landings", {})


def report_conflict(n, sha):
    if queued(n, sha, status(n, sha)):
        post(n, sha, "error", "Conflict with main. Resolve and resubmit the reviewed revision.")


def land(landings, n, sha, required):
    if not eligible(n, sha, required):
        return
    pr = api(f"pulls/{n}")
    if not valid(pr, sha) or pr["mergeable"] is None:
        return
    # GitHub can retain the previous base and test merge long after main advances.
    # Only a conflict against current main is conclusive. The protected merge
    # endpoint checks the live branch and the exact approved head atomically.
    if pr["mergeable"] is False and pr["base"]["sha"] == api("git/ref/heads/main")["object"]["sha"]:
        return report_conflict(n, sha)
    if not queued(n, sha, status(n, sha)):
        return
    # The request stops appearing in discovery as soon as GitHub merges it.
    # Journal the intent before the PUT, including across a lost response.
    key = str(n)
    landings[key] = dict(sha=sha)
    save(JOURNAL, dict(landings=landings))
    try:
        result = api(f"pulls/{n}/merge", "PUT", sha=sha, merge_method="merge")
    except RuntimeError as refusal:
        # That endpoint judges current main, whatever base GitHub still shows. It refuses for
        # other reasons too, such as a check that is missing or a base that moved meanwhile.
        if re.search("not mergeable|merge conflict", str(refusal), re.IGNORECASE):
            pr = api(f"pulls/{n}")
            if valid(pr, sha) and pr["mergeable"] is False:
                return report_conflict(n, sha)
        raise
    require(result["merged"], "GitHub declined the merge")
    landings[key]["merge"] = result["sha"]
    save(JOURNAL, dict(landings=landings))
    log("Landed", n, result["sha"])


def report_landing(n, entry, verified):
    """Return true only when this entry no longer needs tracking."""
    sha = entry["sha"]
    if "merge" not in entry:
        pr = api(f"pulls/{n}")
        if pr["head"]["sha"] != sha:
            return True
        if not pr["merged"]:
            # A still-open, approved head will be retried by discovery.
            return pr["state"] != "open" or not queued(n, sha, status(n, sha))
        entry["merge"] = pr["merge_commit_sha"]
    merge = entry["merge"]
    if not entry.get("announced"):
        s = status(n, sha)
        if queued(n, sha, s):
            post(n, sha, "pending", f"Landed #{n} on main. Waiting for release.", URL + "/commit/" + merge)
        elif not (s and s["state"] == "pending" and s["description"].startswith("Landed #")):
            return True
        entry["announced"] = True
    if not verified or verified["revision"] == entry.get("checked"):
        return False
    revision = verified["revision"]
    # Newer merges may not even be present in the deployment checkout yet.
    if subprocess.run(["git", "cat-file", "-e", merge + "^{commit}"], cwd=DEPLOY,
                      capture_output=True, timeout=30).returncode:
        return False
    if not ancestor(merge, revision):
        entry["checked"] = revision
        return False
    require(ancestor(sha, revision), "Approved head missing from verified release")
    tag = verified["tag"]
    if (status(n, sha) or {}).get("state") != "success":
        post(n, sha, "success", f"Verified Scarlet {tag} via #{n}", URL + "/releases/tag/" + tag)
    log("Released", n, tag)
    return True


def landing_tick(retry_after=None):
    landings = landing_state()
    try:
        requests = list(discover())
        if retry_after is not None:
            now = time.monotonic()
            for key in list(retry_after):
                if retry_after[key] <= now:
                    del retry_after[key]
            requests = [(n, sha) for n, sha in requests if (n, sha) not in retry_after]
        if requests:
            check_mode()
            required = rules()
            for n, sha in requests:
                if retry_after is not None:
                    retry_after[n, sha] = now + 30
                try:
                    land(landings, n, sha, required)
                except Exception as e:
                    log("Landing paused", n, str(e)[:400])
    finally:
        # Report releases even if discovery or another PR is unavailable.
        verified = load(PUBLISHER).get("verified")
        for key, entry in list(landings.items()):
            before = entry.copy()
            try:
                if report_landing(int(key), entry, verified):
                    del landings[key]
                if landings.get(key) != before:
                    save(JOURNAL, dict(landings=landings))
            except Exception as e:
                log("Status update paused", key, str(e)[:400])


def stable_run(run):
    return (run["event"] == "repository_dispatch" and run["head_branch"] == "main"
            and (run.get("actor") or {}).get("login") == OWNER
            and run["display_title"] == "Scarlet stable " + run["head_sha"])


def desktop_runs(revision=None):
    path = "actions/workflows/desktop.yml/runs?branch=main&event=repository_dispatch&per_page=100"
    if revision:
        path += "&head_sha=" + revision
    return api(path)["workflow_runs"]


def tracked_run(state):
    active = state["active"]
    revision = active["revision"]
    if "run_id" in active:
        run = api(f"actions/runs/{active['run_id']}")
        require(stable_run(run) and run["head_sha"] == revision, "Unexpected release run")
        return run
    # Dispatch returns no ID. Match the approved revision and ignore previous
    # cancelled attempts, then use the exact run even if it leaves the first page.
    for run in desktop_runs(revision):
        if (stable_run(run) and run["head_sha"] == revision
                and run["id"] > active.get("after", 0)):
            active["run_id"] = run["id"]
            save(PUBLISHER, state)
            return run


def desktop_busy():
    return any(stable_run(r) and r["status"] != "completed" for r in desktop_runs())


def public_release(latest):
    release = api("releases/latest")
    tag = release["tag_name"]
    require(re.fullmatch(r"v\d+\.\d+\.\d+", tag), "Unexpected release tag")
    git("fetch", "origin", f"refs/tags/{tag}:refs/tags/{tag}")
    revision = git("rev-parse", tag + "^{commit}")
    require(ancestor(revision, latest), "Public revision missing from main")
    return release, revision


def publish_tick(state, now):
    """One pass with all deployment locks held. Only a free five-minute slot can dispatch."""
    from verify_scarlet import verify
    slot = int(now // INTERVAL)
    active = state.get("active")
    run = None
    if not active and slot <= state.get("slot", -1):
        return
    if active:
        run = tracked_run(state)
        if run and run["status"] != "completed":
            return
        if not run and now - active["requested"] < INTERVAL:
            return
    latest = refresh()
    release, public = public_release(latest)
    if active:
        revision = active["revision"]
        require(ancestor(revision, latest), "Release candidate missing from main")
        if public != revision and ancestor(revision, public):
            # A newer public build can cover an interrupted older one.
            revision = public
            run = next((r for r in desktop_runs(public) if stable_run(r)
                        and r["head_sha"] == public and r["conclusion"] == "success"), None)
            require(run, "Inspect the unexpected public release")
        if run and run["conclusion"] == "success" and public == revision:
            verify(DEPLOY, release, revision)
            require(ancestor(revision, refresh()), "Verified release missing from main")
            state["verified"] = dict(revision=revision, tag=release["tag_name"])
            del state["active"]
            state["slot"] = int(time.time() // INTERVAL)
            save(PUBLISHER, state)
            log("Verified", release["tag_name"], revision)
            return
        require(public != revision, "Inspect the unverified public release")
        if run and run["conclusion"] in ("failure", "timed_out"):
            # Only the watchdog retries failed jobs. Once exhausted, leave
            # this revision blocked but let a newer fix through on schedule.
            if latest == revision or run["run_attempt"] < 2:
                return
        if run and run["conclusion"] == "success":
            jobs = api(f"actions/runs/{run['id']}/jobs?per_page=100")["jobs"]
            require(any(j["name"] == "publish" and j["conclusion"] == "skipped" for j in jobs),
                    "Waiting for the public tag for the successful build")
        if slot <= state["slot"]:
            return
        if latest == revision and active.get("retried"):
            log("Inspect repeated missing or cancelled release", revision)
            return
    check_mode()
    runs = [r for r in desktop_runs() if stable_run(r)]
    if any(r["status"] != "completed" for r in runs):
        return
    # A restart or lost response can never turn a completed release into a
    # second dispatch. Do not start an older revision after a newer one.
    if latest == public:
        state["slot"] = slot
        state.pop("active", None)
        save(PUBLISHER, state)
        return
    require(api("git/ref/heads/main")["object"]["sha"] == latest, "Main advanced before dispatch")
    state["slot"] = slot
    state["active"] = dict(revision=latest, requested=now,
                           after=max((r["id"] for r in runs if r["head_sha"] == latest), default=0),
                           retried=bool(active and active["revision"] == latest and run))
    save(PUBLISHER, state)
    log("Requesting stable release", latest)
    api("dispatches", "POST", event_type="scarlet-stable", client_payload=dict(revision=latest))


def publisher_loop():
    # Wall-clock slots, not five minutes after the last build completed.
    # A busy slot is coalesced into the next one. Do not queue stale snapshots.
    while True:
        try:
            state = load(PUBLISHER)
            if "active" not in state:
                time.sleep(INTERVAL - time.time() % INTERVAL)
            with locked(LOCKS):
                while True:
                    try:
                        publish_tick(state, time.time())
                    except Exception as e:
                        log("Publication paused", str(e)[:400])
                        state = load(PUBLISHER)
                    if "active" not in state:
                        break
                    time.sleep(30)
        except Exception as e:
            log("Publisher error", str(e)[:400])
            time.sleep(15)


def serve():
    ROOT.mkdir(mode=0o700, parents=True, exist_ok=True)
    with locked([ROOT / "worker.lock"]):
        identity()
        landing_state()
        check_mode()
        for path in LOCKS:
            with path.open("rb"):
                pass
        log("Coordinator ready", hashlib.sha256(Path(__file__).read_bytes()).hexdigest()[:12])
        log("Shared locks accessible")
        publisher = threading.Thread(target=publisher_loop, daemon=True)
        publisher.start()
        retry_after = {}
        while publisher.is_alive():
            try:
                landing_tick(retry_after)
            except Exception as e:
                log("Landing poll paused", str(e)[:400])
            time.sleep(10)
        raise RuntimeError("Publisher stopped")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="action", required=True)
    for action in ("enqueue", "withdraw", "status", "wait"):
        p = sub.add_parser(action)
        p.add_argument("pr", type=int)
        p.add_argument("sha")
    sub.add_parser("serve")
    sub.add_parser("inspect")
    args = parser.parse_args()
    if args.action == "serve":
        return serve()
    if args.action == "inspect":
        identity()
        print(json.dumps({"requests": list(discover()), "checks": rules(), "busy": desktop_busy(),
                          "landed": landing_state() if JOURNAL.exists() else {},
                          "publisher": load(PUBLISHER)}))
        return 0
    return client(args.action, args.pr, args.sha)


if __name__ == "__main__":
    sys.exit(main())
