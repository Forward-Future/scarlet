"""tidy-local-copies.sh on made-up copies. The pull request job finds this file by its test_release_ name."""

import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time
import unittest


@unittest.skipUnless(sys.platform == "darwin", "the script needs zsh, lsof and BSD stat")
class TidyTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name).resolve()
        # Without its optional locks, git status leaves the day-old records below as old as they are.
        self.env = dict(os.environ, HOME=str(self.root), GIT_CONFIG_GLOBAL=os.devnull, GIT_OPTIONAL_LOCKS="0",
                        **{f"GIT_{who}_{what}": "test@localhost" for who in ("AUTHOR", "COMMITTER") for what in ("NAME", "EMAIL")})
        origin = self.root / "origin"
        (origin / "scripts").mkdir(parents=True)
        # The copy keeps its lists here instead of in /tmp.
        script = Path(__file__).with_name("tidy-local-copies.sh").read_text()
        (origin / "scripts/tidy-local-copies.sh").write_text(script.replace("/tmp/scarlet", f"{self.root}/scarlet"))
        (origin / "notes.txt").write_text("saved")
        self.git("init", "-q", "-b", "main", cwd=origin)
        self.git("add", ".", cwd=origin)
        self.git("commit", "-q", "-m", "Start", cwd=origin)
        self.git("clone", "-q", str(origin), "repo")
        self.repo = self.root / "repo"

    def git(self, *args, cwd=None):
        return subprocess.run(["git", *args], cwd=cwd or self.root, env=self.env, check=True,
                              capture_output=True, text=True).stdout.strip()

    def copy(self, name, unsaved=None):
        """A copy at main that nobody has touched for a day."""
        copy = self.root / name
        self.git("worktree", "add", "-q", "-b", copy.name, str(copy), "origin/main", cwd=self.repo)
        records = self.repo / ".git/worktrees" / copy.name
        if unsaved:
            (copy / "notes.txt").write_text(unsaved)
        yesterday = time.time() - 86400
        for path in records / "HEAD", records / "index", copy:
            os.utime(path, (yesterday, yesterday))
        return copy, records

    def tidy(self, *args):
        return subprocess.run(["zsh", "-f", self.repo / "scripts/tidy-local-copies.sh", *args], env=self.env, check=True,
                              capture_output=True, text=True).stdout

    def test_a_copy_whose_changes_cannot_be_read_is_kept(self):
        clean, _ = self.copy("clean")
        edited, _ = self.copy("edited", unsaved="not saved yet")
        damaged, records = self.copy("damaged", unsaved="not saved yet")
        stamp = (records / "index").stat().st_mtime
        (records / "index").write_bytes(b"")  # What a full disk or a power cut can leave of it.
        os.utime(records / "index", (stamp, stamp))
        self.tidy()
        self.assertFalse(clean.exists())
        self.assertEqual([(copy / "notes.txt").read_text() for copy in (edited, damaged) if copy.exists()], ["not saved yet"] * 2)
        self.assertEqual(self.git("branch", "--format=%(refname:short)", cwd=self.repo).split(), ["damaged", "edited", "main"])
        self.assertIn(f"unsaved work {damaged}", (self.root / "scarlet-kept.txt").read_text())

    def test_a_dry_run_only_lists(self):
        clean, _ = self.copy("clean")
        (self.root / "drive").mkdir()
        away, _ = self.copy("drive/away")
        # The copy's drive is unplugged while someone asks for the list.
        (self.root / "drive").rename(self.root / "unplugged")
        self.assertIn(f"would remove {clean}", self.tidy("--dry-run"))
        (self.root / "unplugged").rename(self.root / "drive")
        self.assertTrue(clean.exists())
        self.assertEqual(self.git("branch", "--show-current", cwd=away), "away")

    def test_only_a_copy_deleted_by_hand_is_forgotten(self):
        deleted, record = self.copy("deleted")
        shutil.rmtree(deleted)
        self.tidy()
        self.assertFalse(record.exists())
        _, record = self.copy("away", unsaved="not saved yet")
        (record / "gitdir").write_text("/Volumes/scarlet-tidy-test/away/.git\n")
        self.tidy()
        self.assertTrue(record.exists())
        self.assertIn("drive away   /Volumes/scarlet-tidy-test/away", (self.root / "scarlet-kept.txt").read_text())

    def test_prune_caches_clears_only_stale_idle_kept_worktree_caches(self):
        old_time = time.time() - 2 * 86400
        recent_time = time.time() - 3600

        def add_caches(copy, stamp):
            for rel in ("node_modules/pkg/index.js", "apps/server/node_modules/x.js", "apps/desktop/src-tauri/target/debug/bin"):
                path = copy / rel
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text("cached")
            for rel in ("node_modules", "apps/desktop/src-tauri/target"):
                os.utime(copy / rel, (stamp, stamp))
            records = self.repo / ".git/worktrees" / copy.name
            for path in (records / "HEAD", records / "index", copy):
                os.utime(path, (stamp, stamp))

        edited, _ = self.copy("edited", unsaved="keep me")
        add_caches(edited, old_time)
        fresh, _ = self.copy("fresh", unsaved="keep me too")
        add_caches(fresh, recent_time)
        busy, _ = self.copy("busy", unsaved="active")
        add_caches(busy, old_time)

        holder = subprocess.Popen(["sleep", "30"], cwd=busy)
        try:
            # Default run does not remove caches from kept worktrees.
            self.tidy()
            self.assertTrue((edited / "node_modules").exists())

            # Dry run reports what would be pruned without deleting it.
            dry = self.tidy("--dry-run", "--prune-caches")
            self.assertIn(f"would prune {edited / 'node_modules'}", dry)
            self.assertTrue((edited / "node_modules").exists())

            # Real prune drops caches only on the stale, idle worktree and keeps its unsaved work.
            out = self.tidy("--prune-caches")
            self.assertIn("caches pruned: 3", out)
            self.assertFalse((edited / "node_modules").exists())
            self.assertFalse((edited / "apps/server/node_modules").exists())
            self.assertFalse((edited / "apps/desktop/src-tauri/target").exists())
            self.assertEqual((edited / "notes.txt").read_text(), "keep me")
            self.assertTrue((fresh / "node_modules").exists())
            self.assertTrue((busy / "node_modules").exists())
        finally:
            holder.terminate()
            holder.wait(timeout=5)


if __name__ == "__main__":
    unittest.main()
