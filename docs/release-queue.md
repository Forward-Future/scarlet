# Shipping Scarlet from either Mac

Use the queue only for the maintainer’s own changes after an explicit request to ship.
Both Macs use the same GitHub repository. Only the designated Mac Studio publishes.
No web server, personal token file, shared filesystem or direct connection between Macs is required.

## Check for conflicts early

Run `python3 scripts/release_conflicts.py` during development and before submission.
Use Git 2.38 or newer. Stage new files first. The command includes tracked local edits
and compares them with current main and individual open maintainer branches, including drafts.
It leaves your working files, index, stashes and queue unchanged. GitHub also shows advisory
warnings on new and updated maintainer PRs. The queue client repeats this preview for the
exact submitted commit when it is available locally. Compare the named files with the other thread.
A clean preview cannot guarantee that a larger batch will merge.

## Submit and follow a change

Use Python 3.9 or newer and the GitHub CLI signed in as the maintainer.
After checking the exact revision locally, reviewing it and confirming required checks, run these commands.
Replace PR and SHA with the number and the full 40-character revision you checked.

```sh
python3 scripts/release_queue.py enqueue PR SHA
python3 scripts/release_queue.py wait PR SHA
```

Use `status PR SHA` for a single poll or `withdraw PR SHA` to withdraw a pending request before merge.
Inspect the open queue with `python3 scripts/release_queue.py inspect`.
After merge the request stays pending until the public release is verified.
Use the original SHA to check the result after GitHub closes the source PR.
A new commit needs a new review and submission. Never enable GitHub auto-merge for these requests.

The request is a public GitHub commit status scoped to this PR and revision.
The coordinator accepts only an exact request created by the maintainer on their own
open, non-draft, same-repository PR targeting main. Keep all account credentials private.
Do not run untrusted code with the maintainer’s credentials or grant those credentials to CI.

## How batching works

The Studio waits two minutes from the oldest eligible request. While Desktop builds a merged
release, the same worker can start checks for one more combined PR on integrated main.
This requires at least two compatible requests. The preview follows changes to main and
can pick up more compatible requests in two-minute groups. A preview can neither merge
nor reject a request. Only after the public release verifies does
the worker release and reacquire the shared locks, refresh the clean deployment checkout,
and recheck the base, requests, reviews and protected checks. It combines the approved commits
in request order without editing the checkout. Multiple requests use one temporary pull request
with all original commits as ancestors. A single request uses its original pull request.
Both paths require the live protected checks and a review check. A base change invalidates the
candidate. If a Desktop build started independently, candidate checks can still run.
The coordinator waits for Desktop to finish before merging.

Immediately before merging, the Studio checks once more for eligible arrivals. If it can add
any, it creates a combined PR, freezes that group and requires fresh checks and review.
Later requests stay queued so an ongoing stream of arrivals cannot postpone the merge forever.
The coordinator never relaxes branch protection.

A conflicting change gets an error on its original status. Once the other changes land,
resolve the conflict on the source branch and verify the revised change before submitting again.
If combined checks fail, the Studio waits for the workflow to finish and retries just the
failed jobs once on the same combined revision. A persistent failure splits the group into
smaller candidates, each checked separately without adding new requests.
A failed release after merge stays under the same locks while the release watchdog runs.
Inspect and repair the existing Desktop run if necessary. Do not start a second deployment.

Only a merge to main starts publication. The coordinator resolves the public stable tag and
checks that its commit contains the merge and every approved head, and is still on main.
It verifies the successful Desktop run for that commit, the public feed, all seven package
digests, all five updater signatures using that revision's key, and the source revision in
both Mac bundles. Newer commits on main do not delay confirmation. The journal records the
verified tag and commit so interrupted status updates can resume against the same release.

### After a split

Keep unresolved groups separate. Once a group lands and a single PR remains in the
retry list, the Studio can check that PR together with fresh approvals while the
previous release publishes. GitHub remains the source of approval for every revision.
A withdrawal or a change of revision still excludes that request.

## Studio operations

The installed coordinator runs as a per-user LaunchAgent and needs the Studio awake with
the publishing account logged in. Requests persist on GitHub while it is offline.
Keep the existing shared deployment checkout on main with origin/main as upstream.
The installer checks the Studio model, account, checkout, existing locks and Python cryptography
dependency. Review the local paths in `scripts/release_queue.py` before moving the service.

```sh
python3 -B scripts/test_release_queue.py
python3 -B scripts/test_release_conflicts.py
python3 -B scripts/install_studio.py
launchctl print "gui/$(id -u)/ai.forwardfuture.scarlet-release-queue"
tail -n 20 ~/.codex/scarlet-release/{worker,error}.log
```

For upgrades wait until there is no active batch, install the reviewed files, then use
`launchctl kickstart -k "gui/$(id -u)/ai.forwardfuture.scarlet-release-queue"`.
To stop between releases use `launchctl bootout "gui/$(id -u)/ai.forwardfuture.scarlet-release-queue"`.
Keep the journal in `~/.codex/scarlet-release/queue.json`. After an interruption the worker
uses it to find the existing candidate or merged commit and resume verification.
Never discard the journal or unlock a deployment to force a later one through.
