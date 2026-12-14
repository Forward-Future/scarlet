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

## Landing and publishing

A request approves one pull request at one commit. The Studio checks for requests every
ten seconds and rechecks the author, open state, main branch, current head, approval,
review and required checks before merging the original PR. Blocked heads are checked
less often so a slow PR cannot hold up another one. Resolve a merge conflict on the
source branch and submit the reviewed replacement head. The coordinator never relaxes
branch protection or opens an extra combined PR.

The client reports two milestones. **Landed** means the approved change is on main.
The ship status remains pending until a verified public release includes both its merge
and approved commit. **Verified Scarlet** gives the released version. The Studio records
merge intent before calling GitHub, so a restart or a lost reply cannot lose a landed PR.
If you lose your connection, run the same wait command again.

A separate loop in the same Studio service checks main on five-minute clock boundaries
(for example 10:00, 10:05 and 10:10). It takes the shared deployment locks, refreshes the
clean deployment checkout, and skips unchanged main. When there is new work, it requests
one stable Desktop build of the latest integrated revision. All platform checks run on
that revision before publication. A release takes more than five minutes. While it runs,
PRs still land and all intermediate snapshots coalesce into the next free boundary.
A push racing a dispatch cannot silently change its revision.

Publication holds the locks through verification. The Studio matches the exact Desktop run,
resolves the public tag, confirms the released commit is still on main, checks the feed,
all seven package digests and five updater signatures, and verifies the revision in both
Mac bundles. Newer main commits never delay an earlier release confirmation. The watchdog
retries a failed build once, then alerts on persistent failures. A newer fix can still land
and ship. A failed verification never marks a request released.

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

For upgrades wait until the publisher is idle. Stop the existing service between releases
with `launchctl bootout "gui/$(id -u)/ai.forwardfuture.scarlet-release-queue"`. Check for
active work again. Install only from a clean, freshly pulled deployment checkout on main.
The installer starts the service when stopped. Check the running fingerprint and inspect
the queue. Preserve both journals in `~/.codex/scarlet-release`. The landing loop owns
`queue.json` and the publishing loop owns `publisher.json`. Never clear a journal or
release a lock to force a later change through.

For the initial transition, let the existing push workflow publish and verify the new
coordinator before enabling it. Drain the previous coordinator's active, next and retry
batches, stop it, confirm the old Desktop build is finished and main is public, then set
the repository variable `SCARLET_BATCH_RELEASES=true` and install the reviewed service.
With this flag enabled only the Studio's revision-matched `scarlet-stable` dispatch can
start a stable release. Leave `SCARLET_STABLE_RELEASES` at the configured signing level.
