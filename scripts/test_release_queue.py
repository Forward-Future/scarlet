import json
from pathlib import Path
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

    def test_real_merge_tree_skip_conflict_and_keep_ancestry(self):
        git = q.git
        git("init", "-b", "main")
        git("config", "user.name", "Queue Test")
        git("config", "user.email", "test@example.org")
        git("config", "commit.gpgsign", "false")
        git("commit", "--allow-empty", "-m", "base")
        base = git("rev-parse", "HEAD")
        heads = []
        for n, name in enumerate(["same", "same", "different"], 1):
            git("switch", "-c", f"work{n}", base)
            (self.path / name).write_text(str(n))
            git("add", name)
            git("commit", "-m", name)
            heads.append([n, git("rev-parse", "HEAD")])
            git("update-ref", f"refs/pull/{n}/head", heads[-1][1])
        git("switch", "main")
        git("remote", "add", "origin", str(self.path))
        tip, accepted, conflicts = q.compose(base, heads)
        self.assertEqual(accepted, [heads[0], heads[2]])
        self.assertEqual(conflicts, [heads[1]])
        self.assertTrue(all(q.ancestor(s, tip) for _, s in accepted))
        self.assertFalse(q.ancestor(heads[1][1], tip))
        self.assertEqual(git("status", "--porcelain"), "")
        self.assertEqual(git("rev-parse", "HEAD"), base)

    def test_batch_window_and_busy_release(self):
        self.mock("discover", lambda: iter(MEMBERS))
        self.mock("rules", lambda: ["required"])
        self.mock("eligible", lambda n, s, _: marker(n, s))
        self.mock("refresh", lambda: "base")
        create = self.mock("create_batch", Mock())
        busy = self.mock("desktop_busy", Mock(return_value=True))
        with patch.object(q.time, "time", return_value=1577836919) as clock:
            q.tick({"retry": []})
            busy.return_value = False
            q.tick({"retry": []})
            create.assert_not_called()
            clock.return_value += 1
            q.tick({"retry": []})
            create.assert_called_once_with({"retry": []}, "base", MEMBERS)

    def setup_batch(self):
        state = {
            "active": dict(members=MEMBERS, base="base", tip="tip", number=3),
            "retry": [],
        }
        self.mock("cleanup", Mock())
        self.mock("rules", lambda: ["required"])
        self.mock("status", marker)
        self.mock("checks", Mock(return_value="ready"))
        self.mock("reviewed", lambda n: True)
        self.mock("desktop_busy", lambda: False)
        self.mock("refresh", lambda: "base")

        def api(path, method="GET", **args):
            if method == "PUT":
                self.assertEqual(args, {"sha": "tip", "merge_method": "merge"})
                return dict(merged=True, sha="merged")
            return {
                "pulls/3": pr("tip", True),
                "pulls/1": pr(SHA),
                "pulls/2": pr(OTHER),
                "git/ref/heads/main": dict(object=dict(sha="base")),
                "actions/variables/SCARLET_STABLE_RELEASES": dict(value="macos-signed"),
            }[path]

        self.api.side_effect = api
        return state

    def test_overlap_starts_only_one_pr_and_cannot_merge_until_verified(self):
        state = self.setup_batch()
        active = state["active"]
        active.update(members=[[9, "old"]], number=9)
        self.mock("ancestor", lambda *args: True)
        self.mock("discover", lambda: iter(MEMBERS))
        self.mock("eligible", lambda n, sha, rules: marker(n, sha))
        self.mock("compose", Mock(return_value=("tip", MEMBERS, [])))
        self.mock("git", Mock(return_value=""))
        api = self.api.side_effect

        def building(path, method="GET", **args):
            if path.startswith("actions/workflows"):
                return dict(workflow_runs=[dict(head_sha="base", status="in_progress", conclusion=None)])
            if path in ("pulls/1", "pulls/2"):
                return api(path)
            if path.startswith("pulls?"):
                return []
            if path == "pulls":
                return dict(number=3)
            self.fail(f"Unexpected {method} {path}")

        self.api.side_effect = building
        q.finish(state, "merged")
        state = json.loads(q.JOURNAL.read_text())
        q.finish(state, "merged")
        self.assertEqual(state["active"], active)
        self.assertEqual(state["next"]["number"], 3)
        self.assertEqual(q.compose.call_count, 1)
        self.assertEqual(sum("POST" in c.args for c in self.api.call_args_list), 1)
        self.mock("git", lambda *args: "base")
        self.mock("post", Mock())
        self.api.side_effect = lambda path: (
            dict(tag_name="v1.2.3") if path == "releases/latest"
            else dict(workflow_runs=[dict(head_sha="base", conclusion="success")])
        )
        with patch("verify_scarlet.verify", side_effect=ValueError("bad signature")):
            with self.assertRaises(ValueError):
                q.finish(state, "merged")
        self.assertEqual(state["active"], active)
        with patch("verify_scarlet.verify"):
            q.finish(state, "merged")
        self.assertNotIn("active", state)
        self.api.side_effect = api
        q.tick(state)
        self.assertNotIn("next", state)
        self.assertFalse(any("PUT" in c.args for c in self.api.call_args_list))
        q.tick(state)
        self.assertEqual(sum("PUT" in c.args for c in self.api.call_args_list), 1)

    def test_restart_drops_unpublished_preview_after_main_moves(self):
        state = self.setup_batch()
        preview = state.pop("active")
        del preview["number"]
        preview["branch"] = "release/batch-test"
        state["next"] = preview
        self.mock("refresh", lambda: "new")
        self.mock("git", Mock())
        self.api.side_effect = [[]]
        q.tick(state)
        self.assertEqual(state, {"retry": []})
        self.assertEqual(json.loads(q.JOURNAL.read_text()), state)
        q.cleanup.assert_called_once_with(preview)
        q.git.assert_not_called()

    def test_lost_preview_response_resumes_without_a_second_push(self):
        state = self.setup_batch()
        active = state["active"]
        state["next"] = dict(members=MEMBERS, branch="release/batch-test", base="base", tip="tip")
        self.mock("git", Mock(return_value="tip refs/heads/release/batch-test"))
        self.api.side_effect = [pr(SHA), pr(OTHER), [dict(pr("tip", True), number=3)]]
        q.prepare_next(state, "base")
        self.assertIs(state["active"], active)
        self.assertEqual(state["next"]["number"], 3)
        self.assertEqual(json.loads(q.JOURNAL.read_text()), state)
        self.assertEqual(q.git.call_count, 1)
        self.assertTrue(all(len(call.args) == 1 for call in self.api.call_args_list))

    def test_preview_rechecks_base_and_withdrawals_under_new_lock(self):
        for stale in (True, False):
            state = self.setup_batch()
            state["next"] = state.pop("active")
            if stale:
                self.mock("refresh", lambda: "new-main")
            else:
                self.mock("status", lambda n, sha: None)
            q.tick(state)
            if not stale:
                q.tick(state)
            self.assertEqual(state, {"retry": []})
            self.assertFalse(any("PUT" in c.args for c in self.api.call_args_list))

    def test_preview_never_rejects_conflicts_or_reserves_a_singleton(self):
        state = self.setup_batch()
        self.mock("compose", Mock(return_value=("tip", MEMBERS[:1], MEMBERS[1:])))
        q.create_batch(state, "base", MEMBERS, slot="next")
        self.assertNotIn("next", state)
        self.api.assert_not_called()

    def test_withdrawal_and_stale_base(self):
        for stale in (True, False):
            state = self.setup_batch()
            if stale:
                self.mock("refresh", lambda: "new-main")
            else:
                self.mock("status", lambda n, s: marker(n, s) if n == 1 else None)
            q.tick(state)
            self.assertNotIn("active", state)
            self.assertFalse(any("PUT" in c.args for c in self.api.call_args_list))

    def test_failed_batch_retries_halves(self):
        state = self.setup_batch()
        q.checks.return_value = "failed"
        q.tick(state)
        self.assertEqual(state["retry"], [[MEMBERS[0]], [MEMBERS[1]]])
        self.assertEqual(json.loads(q.JOURNAL.read_text()), state)

    def test_single_merge_and_restart_after_lost_response(self):
        state = self.setup_batch()
        q.save(state)
        q.tick(state)
        self.assertEqual(sum("PUT" in c.args for c in self.api.call_args_list), 1)
        finish = self.mock("finish", Mock())
        self.api.side_effect = None
        self.api.return_value = dict(
            pr("tip", True), merged=True, merge_commit_sha="merged"
        )
        q.tick(json.loads(q.JOURNAL.read_text()))
        finish.assert_called_once_with(state, "merged")
        self.assertEqual(sum("PUT" in c.args for c in self.api.call_args_list), 1)

    def test_recover_batch_after_push_without_duplicate_pr(self):
        state = self.setup_batch()
        b = state["active"]
        b.update(branch="release/batch-test")
        del b["number"]
        self.mock("git", Mock(return_value="tip refs/heads/release/batch-test"))
        self.api.side_effect = None
        self.api.return_value = [dict(pr("tip", True), number=3)]
        q.publish_candidate(state)
        self.assertEqual(state["active"]["number"], 3)
        self.assertEqual(self.api.call_count, 1)
        self.assertEqual(q.git.call_count, 1)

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

    def test_late_withdrawal_prevents_merge(self):
        state = self.setup_batch()
        self.mock(
            "status",
            Mock(
                side_effect=[
                    marker(1, SHA),
                    marker(2, OTHER),
                    marker(1, SHA),
                    marker(2, OTHER),
                    None,
                ]
            ),
        )
        q.tick(state)
        self.assertNotIn("active", state)
        self.assertFalse(any("PUT" in c.args for c in self.api.call_args_list))

    def test_failed_verification_preserves_journal_and_never_reports_success(self):
        state = self.setup_batch()
        q.save(state)
        self.mock("ancestor", lambda a, b: True)
        self.mock("git", lambda *args: "base")
        send = self.mock("post", Mock())
        self.api.side_effect = lambda path: (
            dict(tag_name="v1.2.3")
            if path == "releases/latest"
            else dict(workflow_runs=[dict(head_sha="base", conclusion="success")])
        )
        with patch("verify_scarlet.verify", side_effect=ValueError("bad signature")):
            with self.assertRaises(ValueError):
                q.finish(state, "merged")
        self.assertEqual(json.loads(q.JOURNAL.read_text()), state)
        send.assert_not_called()
        with patch("verify_scarlet.verify"):
            q.finish(state, "merged")
        self.assertEqual(send.call_count, 2)
        for call in send.call_args_list:
            self.assertEqual(call.args[2], "success")
            self.assertIn("v1.2.3", call.args[3])
        self.assertNotIn("active", json.loads(q.JOURNAL.read_text()))

    def test_wrong_source_rejected_even_after_release(self):
        state = self.setup_batch()
        self.mock("ancestor", lambda a, b: a != OTHER)
        with self.assertRaisesRegex(RuntimeError, "missing"):
            q.finish(state, "merged")
        self.api.assert_not_called()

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

    def test_last_retry_joins_fresh_requests_while_its_peer_publishes(self):
        state = self.setup_batch()
        state["active"] = dict(members=[[9, "old"]], tip="old", number=9, base="previous")
        state["retry"] = [MEMBERS[:1]]
        q.save(state)
        original = self.api.side_effect
        self.api.side_effect = lambda path: (
            dict(pr("old"), merged=True, merge_commit_sha="merged")
            if path == "pulls/9" else original(path))
        self.mock("discover", lambda: iter(MEMBERS))
        self.mock("compose", lambda base, candidates: ("tip", candidates, []))
        self.mock("git", Mock())
        self.mock("publish_candidate", Mock())
        self.mock("finish", lambda queued, merged: q.prepare_next(queued, "base"))
        q.tick(json.loads(q.JOURNAL.read_text()))
        saved = json.loads(q.JOURNAL.read_text())
        self.assertEqual(saved["active"], state["active"])
        self.assertEqual(saved["retry"], [])
        self.assertEqual(saved["next"]["members"], MEMBERS)
        q.publish_candidate.assert_called_once_with(saved, slot="next")
        self.assertFalse(any("PUT" in c.args for c in self.api.call_args_list))

    def test_unresolved_split_groups_stay_separate(self):
        for retries in ([MEMBERS[:1], MEMBERS[1:]], [MEMBERS]):
            state = self.setup_batch()
            state["retry"] = retries.copy()
            self.api.side_effect = None
            self.api.return_value = dict(pr("tip", True), merged=True, merge_commit_sha="merged")
            finish = self.mock("finish", Mock())
            q.tick(state)
            finish.assert_called_once_with(state, "merged")
            self.assertEqual(state["retry"], retries)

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
