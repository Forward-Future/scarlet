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
import time
import uuid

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
WINDOW = 120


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


def valid(pr, sha, batch=False):
    head = pr["head"]
    return (pr["state"] == "open" and not pr["draft"] and pr["user"]["login"] == OWNER
            and pr["base"]["ref"] == "main" and head["sha"] == sha
            and (head["repo"] or {}).get("full_name") == REPO
            and head["ref"].startswith(BATCH_PREFIX) == batch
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
    # Advisory only. A missing local head or offline peer must not strand
    # a verified request, and the coordinator still checks the real batch.
    try:
        from release_conflicts import check, peers
        base = run("git", "rev-parse", "--verify", pr["base"]["sha"] + "^{commit}")
        check(base, sha, peers(pr["head"]["ref"], sha))
    except (ImportError, OSError, RuntimeError, subprocess.TimeoutExpired) as error:
        print("Conflict preview unavailable:", str(error)[:200], file=sys.stderr)


def client(action, n, sha):
    require(n > 0 and re.fullmatch("[0-9a-f]{40}", sha), "Use the PR number and full approved SHA")
    identity()
    while True:
        pr = api(f"pulls/{n}")
        s = status(n, sha)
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
        print(s["state"], s["description"], s["target_url"], flush=True)
        if action != "wait" or s["state"] != "pending":
            return int(action == "wait" and s["state"] != "success")
        require(pr["head"]["sha"] == sha and (pr["state"] == "open" or pr["merged"]),
                "The PR changed or closed. Check the new revision before submitting again.")
        time.sleep(45)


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


def checks(sha, rules):
    runs = api(f"commits/{sha}/check-runs?per_page=100&filter=latest")
    require(runs["total_count"] <= 100, "Check list truncated")
    results = []
    for rule in rules:
        matches = [r for r in runs["check_runs"] if r["name"] == rule["context"]
                   and r["head_sha"] == sha and r["app"]["id"] == rule["app_id"]]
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


def save(state):
    temp = JOURNAL.with_suffix(".tmp")
    with temp.open("w") as f:
        json.dump(state, f, sort_keys=True)
        f.flush()
        os.fsync(f.fileno())
    os.replace(temp, JOURNAL)


def log(*args):
    print(dt.datetime.now().isoformat(timespec="seconds"), *args, flush=True)


def ancestor(a, b):
    return git("merge-base", a, b) == a


def compose(base, candidates):
    tip, members, conflicts = base, [], []
    for n, sha in candidates:
        git("fetch", "--no-tags", "origin", f"refs/pull/{n}/head")
        if git("rev-parse", "FETCH_HEAD") != sha or ancestor(sha, base):
            continue
        p = subprocess.run(["git", "merge-tree", "--write-tree", tip, sha], cwd=DEPLOY,
                           capture_output=True, text=True, timeout=90)
        if p.returncode == 1:
            conflicts.append([n, sha])
            continue
        require(p.returncode == 0, p.stderr)
        tree = p.stdout.splitlines()[0]
        tip = git("commit-tree", tree, "-p", tip, "-p", sha, "-m", f"Integrate Scarlet #{n}")
        members.append([n, sha])
    return tip, members, conflicts


def reject(member, reason):
    n, sha = member
    if queued(n, sha, status(n, sha)):
        post(n, sha, "error", reason)
    log(reason, n)


def split(members):
    half = len(members) // 2
    return [members[:half], members[half:]] if half else []


def create_batch(state, base, candidates, slot="active", *, sealed=False):
    tip, members, conflicts = compose(base, candidates)
    previous = state.get(slot)
    if previous:
        # A late arrival may add to a candidate, never displace a member
        # or invalidate checks when nothing compatible can be added.
        original = previous["members"]
        if members[:len(original)] != original or len(members) == len(original):
            return
        reset(state, slot=slot)
    # A preview cannot reject requests. Resolve conflicts in the normal
    # selection pass if they still exist after the current release.
    if slot == "next" and len(members) < 2:
        return
    if slot == "active" and not previous:
        for member in conflicts:
            reject(member, "Merge conflict. Resolve against the batch and resubmit the reviewed head.")
    if members:
        batch = dict(base=base, tip=tip, members=members,
                     branch=BATCH_PREFIX + uuid.uuid4().hex[:16])
        if sealed:
            batch["sealed"] = True
        if len(members) == 1:
            batch.update(number=members[0][0], tip=members[0][1])
        else:
            # A local ref keeps the candidate recoverable across a crash before push.
            git("update-ref", "refs/scarlet/" + batch["branch"], tip)
        state[slot] = batch
    save(state)


def candidate_pr(branch):
    prs = api(f"pulls?state=all&base=main&head=Forward-Future:{branch}")
    require(len(prs) <= 1, "Ambiguous batch")
    return prs[0] if prs else None


def publish_candidate(state, slot="active"):
    b = state[slot]
    branch, tip = b["branch"], b["tip"]
    ref = "refs/heads/" + branch
    remote = git("ls-remote", "origin", ref)
    if not remote:
        # An empty lease means create-only. Never replace another ref.
        git("-c", "credential.helper=", "-c", "credential.helper=!gh auth git-credential",
            "push", "--force-with-lease=" + ref + ":", "origin", f"{tip}:{ref}")
    else:
        require(remote.split()[0] == tip, "Candidate changed remotely")
    existing = candidate_pr(branch)
    body = "Approved revisions in this release:\n\n" + "\n".join(
        f"- #{n} at {sha}" for n, sha in b["members"])
    pr = existing or api("pulls", "POST", base="main", head=branch,
                         title="Release " + ", ".join(f"#{n}" for n, _ in b["members"]),
                         body=body)
    b["number"] = pr["number"]
    save(state)
    log("Combined PR", b["number"], b["members"])


def reset(state, failure=False, *, slot="active"):
    b = state[slot]
    members = b["members"]
    if len(members) > 1 and b.get("number"):
        pr = api(f"pulls/{b['number']}")
        require(not pr["merged"], "Candidate was already merged. Inspect the release.")
        if pr["state"] == "open" and valid(pr, b["tip"], True):
            api(f"pulls/{b['number']}", "PATCH", state="closed")
    if failure:
        if len(members) == 1:
            reject(members[0], "Checks failed. Fix and resubmit.")
        state["retry"] = split(members) + state["retry"]
    log("Rebuilding", b["number"], "split" if failure else "membership or base changed")
    state.pop(slot)
    save(state)
    cleanup(b)


def cleanup(b):
    if len(b["members"]) > 1:
        git("update-ref", "-d", "refs/scarlet/" + b["branch"], b["tip"])
        # GitHub normally deletes the merged branch automatically. Never delete
        # a ref that moved or a PR branch still open for inspection.
        ref = "refs/heads/" + b["branch"]
        if (git("ls-remote", "origin", ref).split()[:1] == [b["tip"]]
                and (api(f"pulls/{b['number']}")["state"] == "closed" if b.get("number")
                     else candidate_pr(b["branch"]) is None)):
            git("-c", "credential.helper=", "-c", "credential.helper=!gh auth git-credential",
                "push", "--force-with-lease=" + ref + ":" + b["tip"], "origin", ":" + ref)


def desktop_busy():
    runs = api("actions/workflows/desktop.yml/runs?branch=main&event=push&per_page=50")
    return any(r["status"] != "completed" for r in runs["workflow_runs"])


def retry_combined_checks(state):
    # Let the other shards finish. One transient failure should cost a
    # rerun of failed jobs, not a separate release for every half.
    b = state["active"]
    if len(b["members"]) < 2:
        return False
    runs = api(f"actions/workflows/pr-checks.yml/runs?event=pull_request&head_sha={b['tip']}")
    matches = [r for r in runs["workflow_runs"] if r["head_sha"] == b["tip"]
               and r["head_branch"] == b["branch"]
               and (r.get("head_repository") or {}).get("full_name") == REPO]
    if len(matches) != 1:
        return False
    run = matches[0]
    if run["status"] != "completed":
        return True
    if run["run_attempt"] != 1 or run["conclusion"] not in ("failure", "timed_out"):
        return False
    if "retry_requested" in b:
        # Allow GitHub to reflect the rerun, even after a lost response.
        return time.time() - b["retry_requested"] < 120
    b["retry_requested"] = time.time()
    save(state)
    api(f"actions/runs/{run['id']}/rerun-failed-jobs", "POST")
    log("Retrying failed checks for combined PR", b["number"], run["id"])
    return True


def ready_members(candidates, *, wait_for_window=True):
    required = rules()
    ready = []
    for n, sha in candidates:
        s = eligible(n, sha, required)
        if s:
            ready.append((s["created_at"], n, sha))
    if ready and wait_for_window:
        oldest = dt.datetime.fromisoformat(min(ready)[0].replace("Z", "+00:00"))
        if time.time() - oldest.timestamp() < WINDOW:
            return []
    return [[n, sha] for _, n, sha in sorted(ready)]


def requested(b):
    return all(queued(n, sha, status(n, sha)) and valid(api(f"pulls/{n}"), sha)
               for n, sha in b["members"])


def include_arrivals(state, slot, *, wait_for_window=True):
    b = state[slot]
    if b.get("sealed"):
        return
    # Coalesce new arrivals during a build. At the merge gate take one
    # final snapshot, then freeze membership so a busy queue cannot starve.
    existing = {n for n, _ in b["members"]}
    existing.update(n for n, _ in state["active"]["members"])
    arrivals = [m for m in discover() if m[0] not in existing]
    if arrivals:
        ready = ready_members(arrivals, wait_for_window=wait_for_window)
        if ready:
            create_batch(state, b["base"], b["members"] + ready, slot,
                         sealed=not wait_for_window)


def resume_preview(state, latest):
    b = state["next"]
    if b.get("number"):
        return
    # A crash between journaling, pushing and creating the PR can leave an
    # unnumbered preview. Never open a stale PR just to close it again.
    if latest == b["base"] and requested(b):
        publish_candidate(state, slot="next")
        return
    existing = candidate_pr(b["branch"])
    if existing:
        b["number"] = existing["number"]
    else:
        state.pop("next")
        cleanup(b)
    save(state)


def prepare_next(state, latest):
    # Only start PR checks. Never recurse into tick or advance the deployment.
    if state["retry"]:
        return
    b = state.get("next")
    if b and not b.get("number"):
        resume_preview(state, latest)
        return
    if b:
        if b["base"] == latest and requested(b):
            include_arrivals(state, "next")
            resume_preview(state, latest)
            return
        reset(state, slot="next")
    candidates = [m for m in discover() if m not in state["active"]["members"]]
    if len(candidates) < 2:
        return
    ready = ready_members(candidates)
    if len(ready) >= 2:
        create_batch(state, latest, ready, slot="next")
    if "next" in state:
        resume_preview(state, latest)


def public_build(b, merged, latest):
    # Main may have advanced while Desktop built the now-public update.
    # Tie the run, trust configuration and package checks to the same tag.
    release = api("releases/latest")
    tag = release["tag_name"]
    require(re.fullmatch(r"v\d+\.\d+\.\d+", tag), "Unexpected release tag")
    git("fetch", "origin", f"refs/tags/{tag}:refs/tags/{tag}")
    revision = git("rev-parse", tag + "^{commit}")
    if not (ancestor(revision, latest) and ancestor(merged, revision)
            and all(ancestor(s, revision) for _, s in b["members"])):
        log("Waiting for a public release containing", merged, "current tag", tag)
        return
    runs = api(f"actions/workflows/desktop.yml/runs?branch=main&event=push&head_sha={revision}")
    if not any(r["head_sha"] == revision and r["conclusion"] == "success"
               for r in runs["workflow_runs"]):
        log("Waiting for Desktop", revision)
        return
    return release, revision


def finish(state, merged):
    from verify_scarlet import verify
    b = state["active"]
    latest = refresh()
    require(ancestor(merged, latest) and all(ancestor(s, latest) for _, s in b["members"]),
            "Merged revisions missing from integrated main")
    # Keep the exact verified version across a restart or partial status write.
    # An old journal containing just a SHA needs a fresh verification.
    if not isinstance(b.get("verified"), dict):
        build = public_build(b, merged, latest)
        if not build:
            prepare_next(state, latest)
            return
        release, revision = build
        verify(DEPLOY, release, revision)
        require(ancestor(revision, refresh()), "Verified release missing from integrated main")
        b["verified"] = dict(tag=release["tag_name"], revision=revision)
        save(state)
    else:
        require(ancestor(b["verified"]["revision"], latest), "Verified release missing from integrated main")
    tag = b["verified"]["tag"]
    for n, sha in b["members"]:
        if (status(n, sha) or {}).get("state") != "success":
            post(n, sha, "success", f"Verified Scarlet {tag} via #{b['number']}", URL + "/releases/tag/" + tag)
    log("Verified", tag, b["verified"]["revision"], b["members"])
    state.pop("active")
    save(state)
    cleanup(b)


def tick(state):
    if "active" not in state and "next" in state:
        # Verification cleared the previous entry and serve reacquired the
        # locks. Refresh even if the preview checks already passed.
        latest = refresh()
        resume_preview(state, latest)
        if "next" not in state:
            return
        state["active"] = state.pop("next")
        save(state)
        if latest != state["active"]["base"]:
            reset(state)
        return
    b = state.get("active")
    if b:
        if not b.get("number"):
            publish_candidate(state)
            return
        pr = api(f"pulls/{b['number']}")
        if pr["merged"]:
            require(pr["head"]["sha"] == b["tip"], "Merged head changed")
            # Once one half has landed, a lone remaining PR no longer has a
            # failed peer to isolate it from. Let discovery group its still-live
            # GitHub request with new arrivals while this release publishes.
            # The normal preview/verification save persists both changes together.
            if len(state["retry"]) == 1 and len(state["retry"][0]) == 1:
                state["retry"] = []
            finish(state, pr["merge_commit_sha"])
            return
        if not valid(pr, b["tip"], len(b["members"]) > 1):
            # A closed temporary PR (including a crash during replacement)
            # does not withdraw the original requests.
            if len(b["members"]) == 1:
                reject(b["members"][0], "Candidate closed or changed. Review before resubmitting.")
            reset(state)
            return
        if pr["base"]["sha"] != b["base"] and refresh() != b["base"]:
            reset(state)
            return
        required = rules()
        if not requested(b):
            reset(state)
            return
        result = checks(b["tip"], required)
        if result == "failed":
            if not retry_combined_checks(state):
                reset(state, failure=True)
            return
        if result != "ready" or not reviewed(b["number"]):
            return
        if desktop_busy():
            include_arrivals(state, "active")
            return
        if refresh() != b["base"]:
            reset(state)
            return
        if not all(eligible(n, sha, required) for n, sha in b["members"]):
            reset(state)
            return
        include_arrivals(state, "active", wait_for_window=False)
        if state["active"] is not b:
            publish_candidate(state)
            return
        require(api("actions/variables/SCARLET_STABLE_RELEASES")["value"] in ("true", "macos-signed"),
                "Stable releases are disabled")
        require(api("git/ref/heads/main")["object"]["sha"] == b["base"], "Main advanced")
        final = api(f"pulls/{b['number']}")
        require(valid(final, b["tip"], len(b["members"]) > 1) and final["mergeable"] is True
                and final["base"]["sha"] == b["base"], "Check candidate mergeability or base")
        # Check the release requests again after the slower platform and review queries.
        if not requested(b):
            reset(state)
            return
        log("Merging", b["number"], b["tip"])
        result = api(f"pulls/{b['number']}/merge", "PUT", sha=b["tip"], merge_method="merge")
        require(result["merged"], "Merge declined")
        log("Merged. Holding locks until verified", result["sha"])
        return

    candidates = state["retry"][0] if state["retry"] else list(discover())
    if not candidates:
        return
    # A build outside the queue can overlap candidate checks, never a merge.
    retry = bool(state["retry"])
    ready = ready_members(candidates, wait_for_window=not retry)
    if retry:
        state["retry"].pop(0)
    if ready:
        create_batch(state, refresh(), ready, sealed=retry)
    else:
        save(state)


def serve():
    ROOT.mkdir(mode=0o700, parents=True, exist_ok=True)
    with locked([ROOT / "worker.lock"]):
        identity()
        state = json.loads(JOURNAL.read_text()) if JOURNAL.exists() else {"retry": []}
        log("Coordinator ready", hashlib.sha256(Path(__file__).read_bytes()).hexdigest()[:12])
        # Confirm the LaunchAgent can open all three macOS-protected paths without
        # taking the lock away from an older publisher during initial rollout.
        for path in LOCKS:
            with path.open("rb"):
                pass
        log("Shared locks accessible")
        while True:
            try:
                pending = state.get("active") or state.get("next") or state["retry"]
                requests = [] if pending else list(discover())
                if pending or requests:
                    log("Waiting for deployment locks", [n for n, _ in requests])
                    with locked(LOCKS):
                        log("Deployment locks acquired")
                        # A previously waiting worker must never build from the pre-lock SHA.
                        while True:
                            try:
                                tick(state)
                            except Exception as e:
                                log("Paused", str(e)[:400])
                                state = json.loads(JOURNAL.read_text()) if JOURNAL.exists() else {"retry": []}
                            if not state.get("active"):
                                break
                            time.sleep(35)
            except Exception as e:
                log("Polling error", str(e)[:400])
            time.sleep(30)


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
        print(json.dumps({"requests": list(discover()), "checks": rules(), "busy": desktop_busy()}))
        return 0
    return client(args.action, args.pr, args.sha)


if __name__ == "__main__":
    sys.exit(main())
