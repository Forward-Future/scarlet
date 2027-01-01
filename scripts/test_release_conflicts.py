import contextlib
import io
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import release_conflicts as conflicts


class ConflictTests(unittest.TestCase):
    def test_reports_only_real_conflicts_without_touching_local_edits(self):
        with tempfile.TemporaryDirectory() as directory:
            previous = os.getcwd()
            try:
                os.chdir(directory)
                git = conflicts.git
                git("init", "-b", "main")
                git("config", "user.email", "test@localhost")
                git("config", "user.name", "Test")
                git("config", "commit.gpgsign", "false")
                path = Path("one\n::error::two%0A")
                path.write_text("base")
                git("add", ".")
                git("commit", "-m", "base")
                base = git("rev-parse", "HEAD")
                path.write_text("peer")
                peer = git("stash", "create")
                path.write_text("local")
                Path("new").write_text("staged")
                git("add", "new")
                before = git("status", "--porcelain")
                head = git("stash", "create")
                output = io.StringIO()
                with (
                    contextlib.redirect_stdout(output),
                    patch.dict(os.environ, GITHUB_ACTIONS="true"),
                ):
                    conflicts.check(base, head, [(4, peer), (5, base)])
                    conflicts.check(peer, head, [])
                warnings = output.getvalue().splitlines()
                self.assertEqual(len(warnings), 3)
                self.assertIn("with #4", warnings[0])
                self.assertIn("two%250A", warnings[0])
                self.assertIn("with main", warnings[2])
                self.assertEqual(git("status", "--porcelain"), before)
                self.assertEqual(git("stash", "list"), "")
                self.assertEqual(path.read_text(), "local")
                self.assertEqual(git("show", ":new"), "staged")
            finally:
                os.chdir(previous)

    def test_skips_external_own_and_generated_branches(self):
        def pr(n, branch, user=conflicts.OWNER, repo=conflicts.REPO):
            return dict(
                number=n,
                user=dict(login=user),
                head=dict(repo=dict(full_name=repo), ref=branch, sha=str(n)),
            )

        pages = [
            [
                pr(1, "here"),
                pr(2, "fork", repo="outside/scarlet"),
                pr(3, "release/batch-one"),
            ],
            [pr(4, "peer"), pr(5, "other", user="other"), pr(6, "same-head")],
        ]
        with patch.object(conflicts, "run", return_value=json.dumps(pages)):
            self.assertEqual(list(conflicts.peers("here", "6")), [(4, "4")])

    def test_skips_fetches_when_head_matches_base(self):
        output = io.StringIO()
        with (
            contextlib.redirect_stdout(output),
            patch.object(conflicts, "git") as git_mock,
            patch.object(conflicts, "preview") as preview_mock,
        ):
            conflicts.check("abc", "abc", [(10, "def"), (11, "123")])
        git_mock.assert_not_called()
        preview_mock.assert_not_called()
        self.assertIn("2 open Scarlet PRs", output.getvalue())

    def test_batches_missing_peer_fetches_and_skips_moved_pr(self):
        missing_calls = iter([{"sha1", "sha2"}, {"sha2"}])
        output = io.StringIO()
        with (
            contextlib.redirect_stdout(output),
            patch.object(conflicts, "preview", return_value=("tree", [])),
            patch.object(conflicts, "missing_commits", side_effect=missing_calls),
            patch.object(conflicts, "git", return_value="tip") as git_mock,
        ):
            conflicts.check("base", "head", [(7, "sha1"), (8, "sha2"), (9, "sha3")])
        fetch_calls = [c.args for c in git_mock.call_args_list if c.args and c.args[0] == "fetch"]
        self.assertEqual(
            fetch_calls,
            [("fetch", "--no-tags", conflicts.URL + ".git", "refs/pull/7/head", "refs/pull/8/head")],
        )
        self.assertIn("Skipped changed PR #8", output.getvalue())
        self.assertIn("2 open Scarlet PRs", output.getvalue())

    def test_fetch_peers_falls_back_individually_on_batch_error(self):
        calls = []

        def fake_git(*args):
            calls.append(args)
            if len(args) > 4:
                raise RuntimeError("one ref disappeared")
            return ""

        with patch.object(conflicts, "git", side_effect=fake_git):
            conflicts.fetch_peers([(1, "a"), (2, "b")])
        self.assertEqual(len(calls), 3)
        self.assertEqual(calls[1][-1], "refs/pull/1/head")
        self.assertEqual(calls[2][-1], "refs/pull/2/head")


if __name__ == "__main__":
    unittest.main()
