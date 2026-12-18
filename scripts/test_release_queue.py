import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch, Mock

import release_queue as q

SHA = "a" * 40
OTHER = "b" * 40
MEMBERS = [[1, SHA], [2, OTHER]]


def pr(sha, batch=False):
    return dict(
        state="open",
        draft=False,
        user=dict(login=q.OWNER),
        merged=False,
        head=dict(
            ref="release/batch-test" if batch else "fix",
            sha=sha,
            repo=dict(full_name=q.REPO),
        ),
        base=dict(ref="main", sha="base"),
        mergeable=True,
    )


def marker(n, sha):
    return dict(
        state="pending",
        creator=dict(login=q.OWNER),
        description=q.marker(n, sha),
        context=q.context(n),
        created_at="2020-01-01T00:00:00Z",
    )


class QueueTests(unittest.TestCase):
    def setUp(self):
        root = tempfile.TemporaryDirectory()
        self.addCleanup(root.cleanup)
        self.path = Path(root.name)
        self.mock("JOURNAL", self.path / "journal.json")
        self.mock("DEPLOY", self.path)
        self.mock("PUBLISHER", self.path / "publisher.json")
        self.api = self.mock(
            "api", Mock(side_effect=AssertionError("unexpected network"))
        )
        self.mock("graphql", Mock(side_effect=AssertionError("unexpected network")))

    def mock(self, name, obj):
        p = patch.object(q, name, obj)
        self.addCleanup(p.stop)
        return p.start()

    def test_requests_bound_to_author_pr_revision(self):
        self.assertTrue(q.queued(1, SHA, marker(1, SHA)))
        for change in [
            dict(creator=dict(login="other")),
            dict(state="error"),
            dict(description="LGTM"),
            dict(context=q.context(2)),
            dict(description=q.marker(1, OTHER)),
        ]:
            self.assertFalse(q.queued(1, SHA, dict(marker(1, SHA), **change)))
        self.assertFalse(q.queued(1, SHA, None))

    def test_eligibility(self):
        for change in [
            dict(user=dict(login="other")),
            dict(base=dict(ref="dev")),
            dict(draft=True),
            dict(state="closed"),
            dict(auto_merge={"enabled": True}),
            dict(head=pr(OTHER)["head"]),
            dict(head=pr(SHA, True)["head"]),
        ]:
            self.assertFalse(q.valid(dict(pr(SHA), **change), SHA))
        fork = pr(SHA)
        fork["head"]["repo"] = None
        self.assertFalse(q.valid(fork, SHA))

    def test_check_origin_pending_and_failure(self):
        rule = dict(context="Tests", app_id=17)
        run = dict(
            head_sha=SHA,
            name="Tests",
            app=dict(id=17),
            check_suite=dict(id=1),
            status="completed",
            conclusion="success",
        )
        self.api.side_effect = None
        for changes, expected in [
            ({}, "ready"),
            ({"head_sha": OTHER}, "waiting"),
            ({"app": {"id": 3}}, "waiting"),
            ({"status": "in_progress"}, "waiting"),
            ({"conclusion": "failure"}, "failed"),
        ]:
            self.api.return_value = dict(
                total_count=1, check_runs=[dict(run, **changes)]
            )
            self.assertEqual(q.checks(SHA, [rule]), expected)

    def test_checks_run_again_on_a_reopened_pr_replace_the_earlier_ones(self):
        def suite(id, *runs, app=17):
            return [dict(head_sha=SHA, name=name, app=dict(id=app), check_suite=dict(id=id),
                         status="completed" if conclusion else "in_progress", conclusion=conclusion)
                    for name, conclusion in runs]

        good, bad, skipped = "success", "failure", "skipped"
        rules = [dict(context=name, app_id=17) for name in ("Tests", "Windows")]
        # Windows sums up its shards, so it isn't listed before they finish.
        first = suite(10, ("Tests", good), ("Shard", good), ("Windows", good))
        again = suite(12, ("Tests", good), ("Shard", good), ("Windows", good))
        closed = suite(11, ("Tests", skipped), ("platforms", skipped))
        self.api.side_effect = None
        for runs, expected in [
            (first + closed + again, "ready"),
            (suite(10, ("Tests", bad), ("Shard", "cancelled"), ("Windows", bad)) + closed + again, "ready"),
            (first + closed, "failed"),
            (first + closed + suite(12, ("Tests", None), ("Shard", good), ("Windows", good)), "waiting"),
            (first + closed + suite(12, ("Tests", bad), ("Shard", good), ("Windows", good)), "failed"),
            (first + closed + suite(12, ("Tests", good), ("Shard", None)), "waiting"),
            (first + closed + suite(12, ("Tests", good), ("Shard", bad)), "waiting"),
            (first + closed + again + suite(12, ("Windows", bad)), "failed"),
            # Another workflow or app on the commit has no say.
            (first + suite(13, ("Rules", bad)), "ready"),
            (first + suite(13, ("Tests", bad), app=3), "ready"),
        ]:
            for listed in runs, runs[::-1]:
                with self.subTest([(r["check_suite"]["id"], r["name"], r["conclusion"]) for r in listed]):
                    self.api.return_value = dict(total_count=len(listed), check_runs=listed)
                    self.assertEqual(q.checks(SHA, rules), expected)

    def test_unresolved_review_blocks_without_branch_requirement(self):
        self.mock(
            "graphql",
            Mock(
                return_value=dict(
                    pullRequest=dict(
                        reviewDecision=None,
                        reviewThreads=dict(
                            pageInfo=dict(hasNextPage=False),
                            nodes=[dict(isResolved=False)],
                        ),
                    )
                )
            ),
        )
        self.assertFalse(q.reviewed(1))
        q.graphql.return_value["pullRequest"]["reviewThreads"]["nodes"] = []
        self.api.side_effect = None
        self.api.return_value = [dict(user=dict(id=4), state="CHANGES_REQUESTED")]
        self.assertFalse(q.reviewed(1))
        self.api.return_value.append(dict(user=dict(id=4), state="APPROVED"))
        self.assertTrue(q.reviewed(1))

    def test_preview_uses_live_main_instead_of_cached_pr_base(self):
        self.api.side_effect = [dict(object=dict(sha="latest"))]
        run = self.mock("run", Mock(return_value="latest"))
        with patch("release_conflicts.check") as check:
            q.preview_request(pr(SHA), SHA)
        run.assert_called_once_with("git", "rev-parse", "--verify", "latest^{commit}")
        self.assertEqual(check.call_args.args[:2], ("latest", SHA))

    def test_enqueue_checks_again_after_a_preview(self):
        self.mock("identity", Mock())
        self.mock("status", Mock(return_value=None))
        preview = self.mock("preview_request", Mock())
        send = self.mock("post", Mock())
        self.api.side_effect = [pr(SHA), pr(OTHER)]
        with self.assertRaisesRegex(RuntimeError, "changed during"):
            q.client("enqueue", 1, SHA)
        preview.assert_called_once()
        send.assert_not_called()

    def test_preview_cannot_overwrite_a_newer_withdrawal(self):
        self.mock("identity", Mock())
        self.mock("status", Mock(side_effect=[None, dict(state="error", description="Withdrawn")]))
        self.mock("preview_request", Mock())
        send = self.mock("post", Mock())
        self.api.side_effect = [pr(SHA), pr(SHA)]
        with self.assertRaisesRegex(RuntimeError, "request changed"):
            q.client("enqueue", 1, SHA)
        send.assert_not_called()

    def test_client_repeat_enqueue_is_idempotent(self):
        self.mock("identity", Mock())
        self.api.side_effect = [pr(SHA), [marker(1, SHA) | {"target_url": "link"}]]
        self.assertEqual(q.client("enqueue", 1, SHA), 0)
        self.assertEqual(self.api.call_count, 2)

    def landing(self, requests=MEMBERS):
        self.mock("check_mode", Mock())
        self.mock("rules", lambda: ["required"])
        self.mock("checks", Mock(return_value="ready"))
        self.mock("reviewed", Mock(return_value=True))
        self.mock("discover", lambda: iter(requests))
        self.mock("status", marker)
        self.mock("post", Mock())
        self.mock("locked", Mock(side_effect=AssertionError("merge must not wait for a deployment lock")))
        self.mock("desktop_runs", Mock(side_effect=AssertionError("merge must not wait for Desktop")))
        self.mock("refresh", Mock(side_effect=AssertionError("merge must not touch the deployment checkout")))
        self.pulls = {f"pulls/{n}": pr(sha) for n, sha in requests}
        self.merged = []

        def api(path, method="GET", **data):
            if path in self.pulls:
                return self.pulls[path]
            if path == "git/ref/heads/main":
                return {"object": {"sha": "base"}}
            if method == "PUT":
                n = int(path.split("/")[1])
                sha = dict(requests)[n]
                self.assertEqual(data, dict(sha=sha, merge_method="merge"))
                self.assertEqual(q.landing_state()[str(n)]["sha"], sha)
                self.merged.append(n)
                self.pulls[f"pulls/{n}"].update(merged=True, state="closed", merge_commit_sha=f"merge{n}")
                return dict(merged=True, sha=f"merge{n}")
            self.fail(f"Unexpected request {method} {path}")

        self.api.side_effect = api

    def test_multiple_approvals_land_while_a_release_runs(self):
        self.landing()
        q.save(q.PUBLISHER, {"active": {"revision": "building"}})
        q.landing_tick()
        self.assertEqual(self.merged, [1, 2])
        self.assertEqual([c.args[2] for c in q.post.call_args_list], ["pending", "pending"])
        self.assertIn("Landed", q.post.call_args.args[3])
        self.assertEqual(q.landing_state()["2"]["merge"], "merge2")
        self.assertEqual(q.load(q.PUBLISHER), {"active": {"revision": "building"}})

    def test_mode_change_cannot_fall_back_to_publishing_every_merge(self):
        self.landing()
        q.check_mode.side_effect = RuntimeError("batch publishing disabled")
        with self.assertRaisesRegex(RuntimeError, "disabled"):
            q.landing_tick()
        self.assertEqual(self.merged, [])

    def test_blocked_head_does_not_slow_discovery_of_new_approvals(self):
        self.landing()
        self.mock("discover", Mock(side_effect=[MEMBERS[:1], MEMBERS]))
        q.checks.side_effect = lambda sha, _: "waiting" if sha == SHA else "ready"
        retry = {}
        q.landing_tick(retry)
        q.landing_tick(retry)
        self.assertEqual(self.merged, [2])
        self.assertEqual(q.checks.call_count, 2)

    def test_bad_request_does_not_hold_up_a_ready_peer(self):
        for reason in ("failed", "waiting", "review", "withdraw", "draft", "conflict", "unknown", "changed", "retargeted"):
            with self.subTest(reason=reason):
                self.landing()
                first = self.pulls["pulls/1"]
                if reason in ("failed", "waiting"):
                    q.checks.side_effect = lambda sha, _: reason if sha == SHA else "ready"
                elif reason == "review":
                    q.reviewed.side_effect = lambda n: n != 1
                elif reason == "withdraw":
                    self.mock("status", Mock(side_effect=[marker(1, SHA), None, marker(2, OTHER),
                                                          marker(2, OTHER), marker(2, OTHER)]))
                elif reason == "draft":
                    first["draft"] = True
                elif reason in ("conflict", "unknown"):
                    first["mergeable"] = False if reason == "conflict" else None
                elif reason == "changed":
                    first["head"]["sha"] = OTHER
                else:
                    first["base"]["ref"] = "other"
                q.landing_tick()
                self.assertEqual(self.merged, [2])
                if reason == "conflict":
                    self.assertEqual(q.post.call_args_list[0].args[2], "error")

    def test_cached_base_after_another_landing_does_not_block_the_approved_head(self):
        self.landing()
        self.pulls["pulls/2"]["base"]["sha"] = "old"
        q.landing_tick()
        self.assertEqual(self.merged, [1, 2])
        self.assertEqual(q.landing_state()["2"]["sha"], OTHER)

    def test_conflict_from_an_old_base_cannot_reject_an_approved_head(self):
        self.landing(MEMBERS[:1])
        first = self.pulls["pulls/1"]
        first["base"]["sha"] = "old"
        first["mergeable"] = False
        q.landing_tick()
        self.assertEqual(self.merged, [1])
        self.assertEqual(q.post.call_args.args[2], "pending")

    def test_stale_base_does_not_override_a_protected_merge_refusal(self):
        self.landing(MEMBERS[:1])
        self.pulls["pulls/1"]["base"]["sha"] = "old"
        api = self.api.side_effect

        def refuse(path, method="GET", **data):
            if method == "PUT":
                self.assertEqual(data["sha"], SHA)
                return dict(merged=False)
            return api(path, method, **data)

        self.api.side_effect = refuse
        q.landing_tick()
        self.assertEqual(self.merged, [])
        q.post.assert_not_called()
        self.assertNotIn("merge", q.landing_state()["1"])

    def refuse(self, n, message, **reads):
        """GitHub turns down merging one PR, which from then on reads as given."""
        api = self.api.side_effect

        def refused(path, method="GET", **data):
            if path != f"pulls/{n}/merge":
                return api(path, method, **data)
            self.pulls[f"pulls/{n}"].update(reads)
            # The real run() reports it, from what gh prints and its exit code.
            q.run(sys.executable, "-c", "import sys; sys.exit(sys.argv[1])", f"gh: {message} (HTTP 405)")

        self.api.side_effect = refused

    def refusals(self, n):
        return sum(c.args == (f"pulls/{n}/merge", "PUT") for c in self.api.call_args_list)

    def test_conflict_left_by_another_landing_is_reported(self):
        self.landing()
        latest = {n: marker(n, sha) for n, sha in MEMBERS}
        self.mock("status", lambda n, sha: latest[n])
        q.post.side_effect = lambda n, sha, state, description, target=None: latest[n].update(
            state=state, description=description)
        # Landing #1 leaves #2 in conflict. GitHub still shows the base from its last push.
        self.refuse(2, "Pull Request is not mergeable", mergeable=False, base=dict(ref="main", sha="old"))
        q.landing_tick()
        self.assertEqual(self.merged, [1])
        self.assertEqual((latest[2]["state"], latest[2]["description"][:18]), ("error", "Conflict with main"))
        self.assertIn("Landed #1", latest[1]["description"])
        self.assertEqual(list(q.landing_state()), ["1"])

    def test_only_a_conflict_is_reported_as_one(self):
        conflict = "Pull Request is not mergeable"
        for message, reads in [
            ("Base branch was modified. Review and try the merge again.", dict(mergeable=False)),
            ('Required status check "Check for release conflicts" is expected.', dict(mergeable=False)),
            (conflict, dict(mergeable=None)),
            (conflict, dict(mergeable=False, draft=True)),
            (conflict, dict(mergeable=False, head=pr(OTHER)["head"])),
            (conflict, "withdrawn"),
        ]:
            with self.subTest(message=message, reads=reads):
                self.landing(MEMBERS[:1])
                if reads == "withdrawn":
                    reads = dict(mergeable=False)
                    self.mock("status", lambda n, sha: None if self.refusals(1) else marker(n, sha))
                self.api.reset_mock()
                self.refuse(1, message, **reads)
                q.landing_tick()
                self.assertEqual(self.refusals(1), 1)
                q.post.assert_not_called()

    def test_refused_head_is_not_tried_on_every_poll(self):
        self.landing()
        self.refuse(1, 'Required status check "Tests" is expected.')
        retry = {}
        q.landing_tick(retry)
        q.landing_tick(retry)
        self.assertEqual(self.refusals(1), 1)
        self.assertEqual(self.merged, [2])

    def test_lost_merge_response_resumes_without_a_second_put(self):
        self.landing(MEMBERS[:1])
        api = self.api.side_effect

        def lost(path, method="GET", **data):
            result = api(path, method, **data)
            if method == "PUT":
                raise RuntimeError("connection lost")
            return result

        self.api.side_effect = lost
        with self.assertRaisesRegex(RuntimeError, "connection lost"):
            q.land({}, 1, SHA, [])
        self.mock("discover", lambda: iter([]))
        q.landing_tick()
        self.assertEqual(self.merged, [1])
        self.assertEqual(q.landing_state()["1"]["merge"], "merge1")
        self.assertEqual(q.post.call_count, 1)

    def test_reports_only_merges_in_the_verified_release_after_restart(self):
        self.landing()
        q.landing_tick()
        self.mock("discover", lambda: iter([]))
        self.mock("ancestor", lambda a, b: b == "second" or a in ("merge1", SHA))
        with patch.object(q.subprocess, "run", return_value=Mock(returncode=0)):
            q.save(q.PUBLISHER, dict(verified=dict(revision="first", tag="v1.2.3")))
            q.landing_tick()
            self.assertEqual(list(q.landing_state()), ["2"])
            self.assertEqual(q.post.call_args.args, (1, SHA, "success", "Verified Scarlet v1.2.3 via #1",
                                                    q.URL + "/releases/tag/v1.2.3"))
            q.save(q.PUBLISHER, dict(verified=dict(revision="second", tag="v1.2.4")))
            q.landing_tick()
            self.assertEqual(q.landing_state(), {})
            self.assertEqual(q.post.call_args.args[:3], (2, OTHER, "success"))
            q.landing_tick()
            self.assertEqual(q.post.call_count, 4)

    def test_cannot_upgrade_with_legacy_batch(self):
        for key in ("active", "next", "retry"):
            q.save(q.JOURNAL, {key: [1]})
            with self.assertRaisesRegex(RuntimeError, "previous coordinator"):
                q.landing_state()
        q.save(q.JOURNAL, {"retry": []})
        self.assertEqual(q.landing_state(), {})

    def publisher(self):
        self.mock("check_mode", Mock())
        self.mock("refresh", Mock(return_value=SHA))
        self.mock("ancestor", Mock(side_effect=lambda a,b: b != "old"))
        self.mock("public_release", Mock(return_value=({"tag_name": "v1.2.3"}, "old")))
        self.mock("desktop_runs", Mock(return_value=[]))
        def api(path, *args, **kwargs):
            if path == "git/ref/heads/main":
                return {"object": {"sha": q.refresh.return_value}}
            if path == "actions/runs/100":
                return q.desktop_runs.return_value[0]
            if path == "actions/runs/100/jobs?per_page=100":
                return {"jobs": [dict(name="publish", conclusion="success")]}
            if path != "dispatches":
                self.fail(path)

        self.api.side_effect = api
        self.run_info = dict(id=100, event="repository_dispatch", actor=dict(login=q.OWNER),
                             head_branch="main", head_sha=SHA, display_title="Scarlet stable " + SHA,
                             status="completed", conclusion="success", run_attempt=1)

    def dispatches(self):
        return [c for c in self.api.call_args_list if c.args == ("dispatches", "POST")]

    def test_clock_aligned_batch_skips_unchanged_and_busy_slots(self):
        self.publisher()
        state = {"slot": 1}
        self.assertEqual(q.INTERVAL, 300)
        q.publish_tick(state, 599)
        q.refresh.assert_not_called()
        q.public_release.return_value = ({"tag_name": "v1.2.3"}, SHA)
        q.publish_tick(state, 600)
        q.refresh.return_value = OTHER
        q.publish_tick(state, 899)
        self.assertEqual(self.dispatches(), [])
        q.publish_tick(state, 900)
        self.assertEqual(self.dispatches()[0].kwargs, dict(event_type="scarlet-stable",
                                                          client_payload=dict(revision=OTHER)))
        q.desktop_runs.return_value = [dict(self.run_info, status="in_progress",
                                           head_sha=OTHER, display_title="Scarlet stable " + OTHER)]
        q.refresh.return_value = "later"
        q.publish_tick(q.load(q.PUBLISHER), 1200)
        self.assertEqual(len(self.dispatches()), 1)

    def test_merged_during_build_waits_for_next_free_boundary(self):
        self.publisher()
        state = {}
        q.publish_tick(state, 300)
        q.refresh.return_value = OTHER
        q.desktop_runs.return_value = [self.run_info]
        q.public_release.return_value = ({"tag_name": "v1.2.4"}, SHA)
        with patch("verify_scarlet.verify") as verify, patch.object(q.time, "time", return_value=1000):
            q.publish_tick(state, 1000)
            verify.assert_called_once_with(q.DEPLOY, {"tag_name": "v1.2.4"}, SHA)
        self.assertEqual(q.load(q.PUBLISHER)["verified"], dict(revision=SHA, tag="v1.2.4"))
        q.publish_tick(state, 1199)
        self.assertEqual(len(self.dispatches()), 1)
        q.publish_tick(state, 1200)
        self.assertEqual(self.dispatches()[-1].kwargs["client_payload"]["revision"], OTHER)
        self.assertEqual(len(self.dispatches()), 2)

    def test_rejects_skipped_push_manual_wrong_actor_and_wrong_revision(self):
        self.publisher()
        for change in (dict(event="push"), dict(event="workflow_dispatch"), dict(head_branch="other"),
                       dict(actor=dict(login="other")), dict(display_title="ignored"), dict(head_sha=OTHER)):
            self.assertFalse(q.stable_run(dict(self.run_info, **change)))

    def test_lost_dispatch_response_never_restarts_a_running_build(self):
        self.publisher()
        self.api.side_effect = [{"object": {"sha": SHA}}, RuntimeError("lost response")]
        with self.assertRaisesRegex(RuntimeError, "lost response"):
            q.publish_tick({}, 600)
        state = q.load(q.PUBLISHER)
        self.assertEqual(state["active"]["revision"], SHA)
        q.publish_tick(state, 620)
        q.desktop_runs.return_value = [dict(self.run_info, status="in_progress")]
        q.publish_tick(state, 1200)
        self.assertEqual(len(self.dispatches()), 1)

    def test_concurrent_main_advance_at_dispatch_recovers_latest_snapshot(self):
        self.publisher()
        state = {}
        q.publish_tick(state, 300)
        q.refresh.return_value = OTHER
        q.desktop_runs.return_value = [dict(self.run_info, display_title="ignored", head_sha=OTHER)]
        q.publish_tick(state, 600)
        self.assertEqual(len(self.dispatches()), 2)
        self.assertEqual(state["active"]["revision"], OTHER)

    def test_bad_signature_wrong_tag_or_rewritten_main_holds_verification(self):
        self.publisher()
        q.publish_tick({}, 300)
        state = q.load(q.PUBLISHER)
        q.desktop_runs.return_value = [self.run_info]
        with patch("verify_scarlet.verify", side_effect=ValueError("bad signature")) as verify:
            with self.assertRaisesRegex(RuntimeError, "public tag"):
                q.publish_tick(state, 600)
            verify.assert_not_called()
            q.public_release.return_value = ({"tag_name": "v1.2.4"}, SHA)
            with self.assertRaisesRegex(ValueError, "bad signature"):
                q.publish_tick(state, 601)
            q.ancestor.side_effect = None
            q.ancestor.return_value = False
            with self.assertRaisesRegex(RuntimeError, "missing from main"):
                q.publish_tick(state, 602)
            self.assertEqual(q.load(q.PUBLISHER), state)
            self.assertNotIn("verified", state)

    def test_failed_build_waits_for_watchdog_then_allows_newer_fix(self):
        self.publisher()
        state = {}
        q.publish_tick(state, 300)
        q.desktop_runs.return_value = [dict(self.run_info, conclusion="failure")]
        q.refresh.return_value = OTHER
        q.publish_tick(state, 600)
        self.assertEqual(len(self.dispatches()), 1)
        q.desktop_runs.return_value[0]["run_attempt"] = 2
        q.publish_tick(state, 900)
        self.assertEqual(len(self.dispatches()), 2)
        self.assertEqual(state["active"]["revision"], OTHER)


    def test_cancelled_run_retries_once_and_ignores_the_old_run(self):
        self.publisher()
        state = {}
        q.publish_tick(state, 300)
        q.desktop_runs.return_value = [dict(self.run_info, conclusion="cancelled")]
        q.publish_tick(state, 600)
        self.assertEqual(len(self.dispatches()), 2)
        self.assertEqual(state["active"]["after"], 100)
        self.assertIsNone(q.tracked_run(state))
        q.desktop_runs.return_value.insert(0, dict(self.run_info, id=101, conclusion="cancelled"))
        q.publish_tick(state, 900)
        self.assertEqual(len(self.dispatches()), 2)
        self.assertEqual(q.load(q.PUBLISHER)["active"]["run_id"], 101)

    def test_signed_release_retries_a_build_that_skipped_publication(self):
        self.publisher()
        state = {}
        q.publish_tick(state, 300)
        q.desktop_runs.return_value = [self.run_info]
        original = self.api.side_effect
        self.api.side_effect = lambda path, *args, **kwargs: (
            {"jobs": [{"name": "publish", "conclusion": "skipped"}]}
            if "/jobs?" in path else original(path, *args, **kwargs))
        q.publish_tick(state, 600)
        self.assertNotIn("verified", state)
        self.assertEqual(len(self.dispatches()), 2)

    def test_recovery_polls_exact_run_even_after_it_leaves_list(self):
        self.publisher()
        state = {}
        q.publish_tick(state, 300)
        q.desktop_runs.return_value = [dict(self.run_info, status="in_progress")]
        q.publish_tick(state, 302)
        self.api.side_effect = None
        self.api.return_value = dict(self.run_info, status="in_progress")
        q.desktop_runs.return_value = []
        q.publish_tick(q.load(q.PUBLISHER), 1200)
        self.api.assert_called_with("actions/runs/100")
        self.assertEqual(len(self.dispatches()), 1)

    def test_recovery_accepts_only_a_verified_newer_public_descendant(self):
        self.publisher()
        state = {}
        q.publish_tick(state, 300)
        q.refresh.return_value = OTHER
        q.public_release.return_value = ({"tag_name": "v1.2.5"}, OTHER)
        q.desktop_runs.return_value = [self.run_info]
        with self.assertRaisesRegex(RuntimeError, "unexpected public release"):
            q.publish_tick(state, 600)
        q.desktop_runs.return_value.append(dict(self.run_info, id=102, head_sha=OTHER,
                                                display_title="Scarlet stable " + OTHER))
        with patch("verify_scarlet.verify") as verify:
            q.publish_tick(state, 601)
            verify.assert_called_once_with(q.DEPLOY, {"tag_name": "v1.2.5"}, OTHER)
        self.assertEqual(q.load(q.PUBLISHER)["verified"]["revision"], OTHER)

    def test_no_dispatch_if_main_moves_before_submission_or_signing_is_off(self):
        self.publisher()
        self.api.side_effect = None
        self.api.return_value = {"object": {"sha": OTHER}}
        with self.assertRaisesRegex(RuntimeError, "Main advanced"):
            q.publish_tick({}, 300)
        q.check_mode.side_effect = RuntimeError("disabled")
        with self.assertRaisesRegex(RuntimeError, "disabled"):
            q.publish_tick({}, 600)
        self.assertEqual(self.dispatches(), [])

    def test_release_verification_failure_does_not_prevent_new_landings(self):
        self.publisher()
        q.publish_tick({}, 300)
        q.desktop_runs.return_value = [self.run_info]
        q.public_release.return_value = ({"tag_name": "v1.2.4"}, SHA)
        with patch("verify_scarlet.verify", side_effect=ValueError("bad signature")):
            with self.assertRaisesRegex(ValueError, "bad signature"):
                q.publish_tick(q.load(q.PUBLISHER), 600)
        self.landing()
        q.landing_tick()
        self.assertEqual(self.merged, [1, 2])
        self.assertIn("active", q.load(q.PUBLISHER))

    def test_wait_reports_landed_then_released_and_retries_read_errors(self):
        self.mock("identity", Mock())
        landed = dict(marker(1, SHA), description="Landed #1 on main. Waiting for release.", target_url="main")
        released = dict(landed, state="success", description="Verified Scarlet v1.2.3 via #1")
        merged = dict(pr(SHA), merged=True, state="closed")
        self.api.side_effect = [RuntimeError("TLS timeout"), merged, [landed], merged, [released]]
        with patch.object(q.time, "sleep"), patch("builtins.print") as emit:
            self.assertEqual(q.client("wait", 1, SHA), 0)
        self.assertEqual([c.args[0] for c in emit.call_args_list[-2:]], ["pending", "success"])
        self.assertFalse(any("POST" in c.args for c in self.api.call_args_list))


    def test_dirty_checkout_never_pulls(self):
        git = self.mock(
            "git",
            Mock(
                side_effect=[
                    "main",
                    "origin/main",
                    q.URL + ".git",
                    q.URL + ".git",
                    " M file",
                ]
            ),
        )
        with self.assertRaises(RuntimeError):
            q.refresh()
        self.assertFalse(any("pull" in c.args for c in git.call_args_list))


if __name__ == "__main__":
    unittest.main()
