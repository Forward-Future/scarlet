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


if __name__ == "__main__":
    unittest.main()
