"""Preview merge conflicts without changing the checkout, index or release queue."""

import argparse
from concurrent.futures import ThreadPoolExecutor
import json
import os
import subprocess

from release_queue import BATCH_PREFIX, OWNER, REPO, URL, run


def git(*args):
    return run("git", *args)


def preview(left, right):
    result = subprocess.run(
        ["git", "merge-tree", "--write-tree", "--name-only", "-z", left, right],
        capture_output=True,
        timeout=90,
    )
    if result.returncode not in (0, 1):
        raise RuntimeError(result.stderr.decode(errors="replace"))
    fields = result.stdout.partition(b"\0\0")[0].split(b"\0")
    if result.returncode:
        return None, [os.fsdecode(path) for path in fields[1:] if path]
    return fields[0].decode(), []


def warn(label, paths):
    message = f"Merge conflict with {label} in " + (
        ", ".join(map(ascii, paths)) or "the combined tree"
    )
    if os.environ.get("GITHUB_ACTIONS"):
        message = "::warning::" + message.replace("%", "%25")
    print(message, flush=True)


def peers(branch, head):
    pages = json.loads(
        run(
            "gh",
            "api",
            "--hostname",
            "github.com",
            "--paginate",
            "--slurp",
            f"repos/{REPO}/pulls?state=open&base=main&per_page=100",
        )
    )
    for page in pages:
        for pr in page:
            ref = pr["head"]
            if (
                (pr["user"] or {}).get("login") == OWNER
                and (ref["repo"] or {}).get("full_name") == REPO
                and not ref["ref"].startswith(BATCH_PREFIX)
                and ref["ref"] != branch
                and ref["sha"] != head
            ):
                yield int(pr["number"]), ref["sha"]


def missing_commits(shas):
    unique = list(dict.fromkeys(shas))
    if not unique:
        return set()
    result = subprocess.run(
        ["git", "cat-file", "--batch-check=%(objectname) %(objecttype)"],
        input="\n".join(sha + "^{commit}" for sha in unique) + "\n",
        text=True,
        capture_output=True,
        timeout=90,
    )
    if result.returncode != 0:
        raise RuntimeError(result.stderr.strip() or "git cat-file failed")
    missing = set()
    for sha, line in zip(unique, result.stdout.splitlines(), strict=True):
        if line != f"{sha} commit":
            missing.add(sha)
    return missing


def fetch_peers(missing):
    if not missing:
        return
    refs = [f"refs/pull/{number}/head" for number, _ in missing]
    try:
        git("fetch", "--no-tags", URL + ".git", *refs)
        return
    except RuntimeError:
        if len(refs) == 1:
            raise
    for number, _ in missing:
        git("fetch", "--no-tags", URL + ".git", f"refs/pull/{number}/head")


def check(base, head, others):
    others = list(others)
    if base == head:
        print(
            f"Compared with main and {len(others)} open Scarlet PRs. The release queue checks each PR against main."
        )
        return
    tree, paths = preview(base, head)
    if not tree:
        warn("main", paths)
        return
    # Each comparison starts with our change on main. An unrelated pair of
    # open PRs must not cause a warning against this one.
    tip = git(
        "-c",
        "user.name=Release preview",
        "-c",
        "user.email=preview@localhost",
        "commit-tree",
        tree,
        "-p",
        base,
        "-p",
        head,
        "-m",
        "Preview on main",
    )
    absent = missing_commits(sha for _, sha in others)
    to_fetch = [(number, sha) for number, sha in others if sha in absent]
    if to_fetch:
        fetch_peers(to_fetch)
        absent = missing_commits(sha for _, sha in to_fetch)
    count = 0
    for number, sha in others:
        if sha in absent:
            print(f"Skipped changed PR #{number}")
            continue
        # A peer already broken on main is not evidence of a collision.
        if preview(base, sha)[0]:
            merged, paths = preview(tip, sha)
            if not merged:
                warn(f"#{number}", paths)
        count += 1
    print(
        f"Compared with main and {count} open Scarlet PRs. The release queue checks each PR against main."
    )


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--pr-head", help="Check a committed PR head in CI")
    args = parser.parse_args()
    if args.pr_head:
        branch = os.environ["GITHUB_HEAD_REF"]
        head = git("rev-parse", "--verify", args.pr_head + "^{commit}")
        base = git("rev-parse", "HEAD")
    else:
        branch = git("branch", "--show-current")
        # stash create writes only an unreachable object. It never applies,
        # stores, pops or drops a stash and includes staged and tracked edits.
        head = git("stash", "create") or git("rev-parse", "HEAD")
        with ThreadPoolExecutor(max_workers=2) as pool:
            fetch_main = pool.submit(git, "fetch", "--no-tags", "origin", "main")
            peer_list = list(peers(branch, head))
            fetch_main.result()
        base = git("rev-parse", "FETCH_HEAD")
        check(base, head, peer_list)
        return
    check(base, head, peers(branch, head))


if __name__ == "__main__":
    main()
