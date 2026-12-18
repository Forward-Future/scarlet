"""Exercise the user service without changing the developer's service manager or library."""
import contextlib
import importlib.util
import json
import sqlite3
import tempfile
import time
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

    def test_second_install_says_that_one_is_running(self):
        with tempfile.TemporaryDirectory() as tmp, patch.multiple(server, ROOT=Path(tmp), DATA=Path(tmp) / "data"), \
                patch.object(server, "install") as install, patch.object(server.os, "umask"), patch.object(server.os, "chdir"), \
                patch.dict(server.os.environ), open(Path(tmp) / "install.lock", "a") as lock:
            server.fcntl.flock(lock, server.fcntl.LOCK_EX)
            with self.assertRaisesRegex(RuntimeError, "Another installation is already running"):
                server.main(["install", "--json"])
            install.assert_not_called()

    def test_tools_from_homebrew_mise_asdf_and_nix_are_found_on_linux(self):
        def path(system):
            with tempfile.TemporaryDirectory() as tmp, patch.multiple(server, ROOT=Path(tmp), DATA=Path(tmp) / "data"), \
                    patch.object(server, "supervise"), patch.object(server.os, "umask"), patch.object(server.os, "chdir"), \
                    patch.object(server.sys, "platform", system), \
                    patch.dict(server.os.environ, HOME="/home/sam", PATH="/usr/bin:/snap/bin"):
                server.main(["run"])
                return server.os.environ["PATH"].split(":")
        known = ["/home/sam/.local/bin", "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/bin", "/snap/bin"]
        self.assertEqual(path("darwin"), known)
        # A service isn't given the shell's own PATH. They come last, so a tool found elsewhere stays the one that runs.
        self.assertEqual(path("linux"), known + [
            "/home/linuxbrew/.linuxbrew/bin", "/nix/var/nix/profiles/default/bin", "/home/sam/.linuxbrew/bin",
            "/home/sam/.local/share/mise/shims", "/home/sam/.asdf/shims", "/home/sam/.nix-profile/bin"])

    def busy_with(self, *rows, seen=0):
        """`seen`: how many minutes ago the laptop last answered."""
        with tempfile.TemporaryDirectory() as tmp:
            with contextlib.closing(sqlite3.connect(Path(tmp) / "scarlet.db")) as db:
                db.executescript("""CREATE TABLE tasks(state); CREATE TABLE renders(state); CREATE TABLE media(ingest_pid);
                    CREATE TABLE source_cache_requests(worker_pid); CREATE TABLE connector_imports(worker_pid);
                    CREATE TABLE youtube_uploads(state); CREATE TABLE url_imports(worker_pid); CREATE TABLE device_peers(id, seen);
                    CREATE TABLE linked_outgoing(state, peer); CREATE TABLE linked_incoming(state, peer);
                    CREATE TABLE linked_sends(job, worker); CREATE TABLE linked_incoming_sends(updated);""")
                for table, *values in (*rows, ("device_peers", "laptop", (time.time() - seen * 60) * 1000)):
                    db.execute(f"INSERT INTO {table} VALUES({','.join('?' * len(values))})", values)
                db.commit()
            with patch.object(server, "DATA", Path(tmp)):
                return server.busy()

    def test_request_that_waits_in_the_queue_does_not_hold_a_restart(self):
        self.assertFalse(self.busy_with(("tasks", "queued")))
        self.assertTrue(self.busy_with(("tasks", "queued"), ("tasks", "running")))

    def test_only_a_copy_with_files_left_to_send_holds_a_restart(self):
        def copy(*items, paused=False):
            return "linked_sends", json.dumps({"destination": "laptop", "paused": paused, "items": items}), 4242
        self.assertFalse(self.busy_with(copy({"done": True}, {"error": "The file changed."})))
        self.assertFalse(self.busy_with(copy({"sent": 5}, paused=True)))
        self.assertTrue(self.busy_with(copy({"done": True}, {"sent": 5})))

    def test_copy_or_move_holds_a_restart_only_while_the_other_computer_is_there(self):
        send = json.dumps({"destination": "laptop", "paused": False, "items": [{"sent": 5}]})
        for row in [("linked_sends", send, 4242), ("linked_outgoing", "copying", "laptop"), ("linked_outgoing", "finishing", "laptop"),
                    ("linked_incoming", "copying", "laptop"), ("linked_incoming", "sealed", "laptop")]:
            with self.subTest(row=row):
                self.assertTrue(self.busy_with(row, seen=1))
                self.assertFalse(self.busy_with(row, seen=11))

    def serve(self, root, *checks, actions=(), built=0):
        """Run the real loop with its processes, network and clock replaced. Each round is one check for a new version."""
        clock, rounds = [0], [len(checks)]

        class Child:
            returncode = built

            def __init__(self, args, **_):
                self.builds = "build" in args

            def poll(self):
                return 0 if self.builds or not rounds[0] else None

            def terminate(self):
                pass

            def wait(self, timeout=None):
                return 0

        def published():
            if not checks[-rounds[0]]:
                raise OSError("No network")
            return checks[-rounds[0]], "a" * 40

        def sleep(seconds):
            if seconds == 3:
                clock[0] += 301
                rounds[0] -= 1
                for after, action in actions:
                    if after == len(checks) - rounds[0]:
                        (root / "data/server-action").write_text(action)

        with patch.multiple(server, ROOT=root, CURRENT=root / "current", DATA=root / "data", runtime=lambda: None,
                            run=lambda *_, **__: None, wait_ready=lambda: None, healthy=lambda *_: True, busy=lambda: True,
                            api=lambda *_: {}, published=published), \
                patch.object(server.sp, "Popen", Child), patch.object(server.signal, "signal"), \
                patch.object(server.time, "monotonic", lambda: clock[0]), patch.object(server.time, "sleep", sleep):
            server.point("current", root / "1.0.1")
            with self.assertRaisesRegex(RuntimeError, "Scarlet process stopped"):
                server.serve(root / "pending")
        return json.loads((root / "data/server-status.json").read_text())["phase"]

    @contextlib.contextmanager
    def programs(self, *folders):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            for folder in ("1.0.1", "data", *folders):
                (root / folder).mkdir()
            yield root

    def test_start_removes_a_build_that_was_cut_off(self):
        with self.programs("building-cut_off") as root:
            self.serve(root, "1.0.1")
            self.assertEqual({p.name for p in root.iterdir()}, {"1.0.1", "current", "data"})

    def test_missed_check_is_forgotten_once_one_gets_through(self):
        with self.programs() as root:
            (root / "manual").touch()
            self.assertEqual(self.serve(root, "1.0.2", None), "failed")
            self.assertEqual(self.serve(root, "1.0.2", None, None, "1.0.2"), "ready")

    def test_failed_update_still_shows_after_a_missed_check(self):
        with self.programs() as root:
            (root / "manual").touch()
            self.assertEqual(self.serve(root, *["1.0.2"] * 2, None, "1.0.2", actions=[(1, "update")], built=1), "failed")
            (root / "failed-1.0.2").touch()
            self.assertEqual(self.serve(root, "1.0.2", None, "1.0.2"), "failed")

    def test_update_that_waits_stops_waiting_with_automatic_updates_off(self):
        with self.programs() as root:
            self.assertEqual(self.serve(root, *["1.0.2"] * 3), "waiting")
            self.assertEqual(self.serve(root, *["1.0.2"] * 5, actions=[(3, "manual")]), "ready")
