from contextlib import redirect_stdout
import hashlib
from io import BytesIO, StringIO, TextIOWrapper
import json
import os
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

from install import default_data_dir, ensure_runtime, install, main, verify_checkpoint


def stand_in_model(home):
    """The setup files and a one-file checkpoint they know the hash of."""
    setup, source = home / "setup", home / "source"
    setup.mkdir()
    source.mkdir()
    (source / "model.safetensors").write_bytes(b"weights")
    (setup / "crisper_cli.py").write_text("adapter")
    (setup / "checkpoint.json").write_text(json.dumps(
        {"sha256": {"model.safetensors": hashlib.sha256(b"weights").hexdigest()}}))
    return setup, source


class SetupTest(unittest.TestCase):
    @patch("install.sys.platform", "linux")
    def test_linux_setup_uses_the_desktop_data_directory(self):
        absolute = Path.home() / "custom-data"
        default = Path.home() / ".local" / "share"
        for setting, parent in [(str(absolute), absolute), ("", default), ("relative", default)]:
            with self.subTest(setting=setting), patch.dict(os.environ, {"XDG_DATA_HOME": setting}):
                self.assertEqual(default_data_dir(), parent / "com.forwardfuture.scarlet/data")

    def test_checks_local_checkpoint_content(self):
        with TemporaryDirectory() as directory:
            model = Path(directory)
            (model / "sample").write_bytes(b"example")
            expected = {"sample": hashlib.sha256(b"example").hexdigest()}
            verify_checkpoint(model, expected)
            (model / "sample").write_bytes(b"changed")
            with self.assertRaisesRegex(ValueError, "SHA-256"):
                verify_checkpoint(model, expected)

    def test_restores_an_existing_environment_after_failed_repair(self):
        with TemporaryDirectory() as directory:
            env = Path(directory) / "venv"
            env.mkdir()
            (env / "pyvenv.cfg").write_text("old")
            with patch("install.runtime_ready", return_value=False), \
                    patch("install.prepare_runtime", side_effect=RuntimeError("test failure")):
                with self.assertRaisesRegex(RuntimeError, "test failure"):
                    ensure_runtime(env)
            self.assertEqual((env / "pyvenv.cfg").read_text(), "old")
            self.assertEqual(list(env.parent.iterdir()), [env])

    def test_clears_the_model_copies_that_stopped_setups_left(self):
        with TemporaryDirectory() as directory:
            setup, source = stand_in_model(Path(directory))
            root = Path(directory) / "data/models/crisperwhisper"
            (root / ".setup-stopped/model").mkdir(parents=True)
            (root / ".setup-stopped/model/model.safetensors").write_bytes(b"weights")
            (root / ".setup-again").mkdir()
            with patch("install.HERE", setup), patch("install.ensure_runtime"), redirect_stdout(StringIO()):
                install(source, Path(directory) / "data")
            self.assertEqual(sorted(entry.name for entry in root.iterdir()), [".setup.lock", "crisper_cli.py", "model"])

    def test_installs_from_the_copy_a_stopped_setup_left(self):
        for elsewhere in [False, True]:
            with self.subTest(elsewhere=elsewhere), TemporaryDirectory() as directory:
                home = Path(directory).resolve()
                setup, source = stand_in_model(home)
                models = home / "data/models"
                if elsewhere:  # The library's models folder is a link to a bigger disk.
                    (home / "disk").mkdir()
                    models.parent.mkdir()
                    models.symlink_to(home / "disk", target_is_directory=True)
                left = models / "crisperwhisper/.setup-stopped/model"
                left.parent.mkdir(parents=True)
                source.rename(left)
                with patch("install.HERE", setup), patch("install.ensure_runtime"), redirect_stdout(StringIO()):
                    install(left.resolve(), home / "data")  # Setup resolves the folder it is given.
                self.assertEqual((models / "crisperwhisper/model/model.safetensors").read_bytes(), b"weights")
                self.assertTrue(left.is_dir())

    @unittest.skipUnless(sys.version_info[:2] == (3, 12), "setup runs on Python 3.12")
    def test_finishes_in_a_folder_the_computers_code_page_has_no_letters_for(self):
        with TemporaryDirectory() as directory:
            setup, source = stand_in_model(Path(directory))
            # Scarlet discards what setup prints. Python writes that on Windows in the computer's code page.
            output = TextIOWrapper(BytesIO(), encoding="cp1252")
            with patch("install.HERE", setup), patch("install.ensure_runtime"), patch("sys.stdout", output), \
                    patch("sys.argv", ["install.py", "--model", str(source), "--data-dir", str(Path(directory) / "Иван")]):
                main()
            output.flush()
            self.assertIn(b"CrisperWhisper is ready in", output.buffer.getvalue())

    def test_leaves_an_unrelated_directory_in_place(self):
        with TemporaryDirectory() as directory:
            env = Path(directory) / "venv"
            env.mkdir()
            with self.assertRaisesRegex(ValueError, "unrelated"):
                ensure_runtime(env)
            self.assertTrue(env.is_dir())


if __name__ == "__main__":
    unittest.main()
