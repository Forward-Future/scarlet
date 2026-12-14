"""Preview merge conflicts without changing the checkout, index or release queue."""

import argparse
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


def check(base, head, others):
    tree, paths = preview(base, head)
    if not tree:
        warn("main", paths)
        return
    # Each comparison starts with our change on main. An unrelated pair of
    # open PRs must not cause a warning against this one.
    tip = (
        git(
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
        if base != head
        else base
    )
    count = 0
    for number, sha in others:
        if subprocess.run(
            ["git", "cat-file", "-e", sha + "^{commit}"], capture_output=True
        ).returncode:
            git("fetch", "--no-tags", URL + ".git", f"refs/pull/{number}/head")
            if git("rev-parse", "FETCH_HEAD") != sha:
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
        git("fetch", "--no-tags", "origin", "main")
        base = git("rev-parse", "FETCH_HEAD")
        branch = git("branch", "--show-current")
        # stash create writes only an unreachable object. It never applies,
        # stores, pops or drops a stash and includes staged and tracked edits.
        head = git("stash", "create") or git("rev-parse", "HEAD")
    check(base, head, peers(branch, head))


if __name__ == "__main__":
    main()
