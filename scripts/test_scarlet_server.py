"""Exercise the user service without changing the developer's service manager or library."""
import importlib.util
import sqlite3
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("server", Path(__file__).with_name("scarlet-server.py"))
server = importlib.util.module_from_spec(spec)
spec.loader.exec_module(server)


class ServerTest(unittest.TestCase):
    def test_release_order(self):
        self.assertGreater(server.number("0.1.100"), server.number("0.1.99"))
        for bad in ["0.1.100-beta", "../0.1.2", "main"]:
            with self.assertRaises(ValueError):
                server.number(bad)

    def test_require_fresh_host_and_link(self):
        with patch.object(server, "api") as api:
            api.return_value = {"hosts": [{"online": True, "lastSeenAt": "2026-01-01T00:00:00Z"}]}
            self.assertFalse(server.healthy(1800000000, False))
            self.assertTrue(server.healthy(1700000000, False))
            api.side_effect = [api.return_value, {"state": "starting"}, api.return_value, {"state": "on"}]
            self.assertFalse(server.healthy(1700000000, True))
            self.assertTrue(server.healthy(1700000000, True))

    def test_failed_runtime_restores_programs(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            for version in ["1.0.0", "1.0.1"]:
                (root / version).mkdir()
            with patch.multiple(server, ROOT=root, CURRENT=root / "current"), \
                    patch.object(server, "runtime", side_effect=OSError):
                server.point("current", root / "1.0.1")
                server.point("previous", root / "1.0.0")
                server.write(root / "pending", {"version": "1.0.1", "linked": True})
                with self.assertRaises(OSError):
                    server.supervise()
                self.assertEqual((root / "current").resolve(), (root / "1.0.0").resolve())
                self.assertTrue((root / "failed-1.0.1").exists())

    def test_locked_library_defers_restart(self):
        with patch.object(server, "active_work", side_effect=sqlite3.OperationalError):
            self.assertTrue(server.busy())

    def test_manual_install_preserves_existing_programs(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            with patch.multiple(server, ROOT=root, CURRENT=root, DATA=root), \
                    patch.object(server, "build") as build, patch.object(server, "register"), \
                    patch.object(server, "wait_ready", return_value={"state": "on", "device": {"id": "local", "name": "Studio", "managedServer": True}}), \
                    patch.object(server.shutil, "which", return_value="/bin/tool"), \
                    patch.object(server.os, "getuid", return_value=501), patch.object(server.sp, "run"), \
                    patch("builtins.print") as output:
                server.install(False)
                build.assert_not_called()
                output.assert_called_with("Connected: Studio")
