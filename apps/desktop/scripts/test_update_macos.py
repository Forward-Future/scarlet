import contextlib
import importlib.util
import json
import os
import plistlib
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest.mock import patch


if sys.platform == "darwin":
    spec = importlib.util.spec_from_file_location("updater", Path(__file__).with_name("update-macos.py"))
    updater = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(updater)


class Clock:
    """Stands in for the updater's clock, so hours of its five-minute checks take no time."""

    def __init__(self):
        self.now = 0.0
        self.reads = 0

    def monotonic(self):
        self.reads += 1
        if self.reads > 100000:
            raise AssertionError("The updater keeps going around without waiting")
        return self.now

    def sleep(self, seconds):
        if seconds < 0:
            raise ValueError("sleep length must be non-negative")
        self.now += seconds


class Timed:
    """The real clock, for a run of the worker's loop that must end even when the test goes wrong."""

    def __init__(self, seconds):
        self.until = time.monotonic() + seconds
        self.time, self.sleep = time.time, time.sleep

    def monotonic(self):
        now = time.monotonic()
        if now > self.until:
            raise AssertionError("The updater's loop was still running when the test should have been over")
        return now


def exchange(address, message, *, wait_for_listener=False):
    """Only the first connection may race bind/listen. Send each request exactly once."""
    deadline = time.monotonic() + 2
    while True:
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as client:
            client.settimeout(2)
            try:
                client.connect(str(address))
            except (FileNotFoundError, ConnectionRefusedError):
                if not wait_for_listener or time.monotonic() >= deadline:
                    raise
            else:
                client.sendall((message + "\n").encode())
                return client.recv(64).decode().strip()
        time.sleep(0.01)


@unittest.skipUnless(sys.platform == "darwin", "uses macOS code signing and directory exchange")
class UpdateTest(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        root = Path(folder.name)
        replacements = patch.multiple(updater, APP=root / "Scarlet.app", PENDING=root / "pending", LOG=root, CACHE=root,
                                      AGENT=root / "agent.plist", HELPER=root / "helper.py", FAILED={})
        replacements.start()
        self.addCleanup(replacements.stop)
        # Use a real signature and a test-only requirement for fixtures without the private release key.
        self.release_requirement = updater.SIGNING_REQUIREMENT
        requirement = patch.object(updater, "SIGNING_REQUIREMENT", 'identifier "com.forwardfuture.scarlet"')
        requirement.start()
        self.addCleanup(requirement.stop)
        for bundle, commit in [(updater.APP, "a" * 40), (updater.PENDING, "b" * 40)]:
            contents = bundle / "Contents"
            (contents / "MacOS").mkdir(parents=True)
            info = {"CFBundleIdentifier": "com.forwardfuture.scarlet", "CFBundleExecutable": "scarlet-desktop",
                    "CFBundlePackageType": "APPL", "ScarletSourceRevision": commit, "CFBundleShortVersionString": "0.1.1"}
            (contents / "Info.plist").write_bytes(plistlib.dumps(info))
            shutil.copy("/usr/bin/true", contents / "MacOS/scarlet-desktop")
            subprocess.run(["codesign", "--force", "--sign", "-", bundle], check=True, stderr=subprocess.DEVNULL)

    def test_only_the_scarlet_developer_id_can_build_an_update(self):
        identity = "Developer ID Application: Forward Future, Inc. (7QD2M4T98P)"
        other = '  1) ' + 'A' * 40 + ' "Developer ID Application: Someone Else (ZZZZZZZZZZ)"'
        development = '  2) ' + 'B' * 40 + ' "Apple Development: Local (7QD2M4T98P)"'
        with patch.object(updater, "output", return_value=other + "\n" + development), \
                patch.object(updater, "stop_service") as stop, self.assertRaisesRegex(ValueError, "Developer ID"):
            updater.configure(True)
        stop.assert_not_called()
        with patch.object(updater, "output", return_value=other + '\n  3) ' + 'C' * 40 + f' "{identity}"'):
            self.assertEqual(updater.signing_identity(), identity)

    def test_ad_hoc_update_is_rejected_even_when_its_signature_is_intact(self):
        with patch.object(updater, "SIGNING_REQUIREMENT", self.release_requirement), \
                patch.object(updater, "busy", return_value=False), self.assertRaisesRegex(ValueError, "Developer ID"):
            updater.install()
        self.assertEqual(updater.revision(updater.APP), "a" * 40)
        self.assertFalse(updater.PENDING.exists())

    def test_an_untrusted_release_cannot_stop_the_old_updater(self):
        with patch.object(updater, "SIGNING_REQUIREMENT", self.release_requirement), \
                patch.object(updater, "stop_service") as stop, self.assertRaisesRegex(ValueError, "Developer ID"):
            updater.configure(True, updater.PENDING)
        stop.assert_not_called()
        self.assertTrue(updater.PENDING.exists())

    @contextlib.contextmanager
    def launchd(self, bootout, listed):
        """Stands in for launchctl: bootout answers with that code, and the service is listed that many times after it."""
        calls, looks = [], iter([0] * (1 + listed))

        def run(args, check=False, **_):
            self.assertEqual(args[0], "launchctl")
            calls.append(args[1])
            code = bootout if args[1] == "bootout" else next(looks, 113)
            if check and code:
                raise subprocess.CalledProcessError(code, args)
            return subprocess.CompletedProcess(args, code)

        with patch.object(subprocess, "run", side_effect=run), patch.object(updater, "time", Clock()), patch.object(updater, "log"):
            yield calls

    def test_switching_off_waits_for_a_build_that_is_still_ending(self):
        updater.AGENT.touch()
        with self.launchd(bootout=36, listed=3) as calls:
            updater.configure(False)
        self.assertFalse(updater.AGENT.exists())
        self.assertEqual(calls, ["print", "bootout"] + ["print"] * 4)

    def test_a_service_that_does_not_stop_keeps_its_login_item(self):
        for code in (0, 5, 36):
            with self.subTest(code=code):
                updater.AGENT.touch()
                with self.launchd(bootout=code, listed=10_000) as calls, self.assertRaises((subprocess.SubprocessError, ValueError)):
                    updater.configure(False)
                self.assertTrue(updater.AGENT.exists())
                # A refusal is said at once. Only a stop under way is waited for.
                self.assertLess(len(calls), 4 if code == 5 else 200)

    @staticmethod
    def stamp_release(commit="b" * 40, version="0.1.2"):
        info = updater.PENDING / "Contents/Info.plist"
        info.write_bytes(plistlib.dumps(dict(plistlib.loads(info.read_bytes()), ScarletStableRelease=True,
                                            ScarletSourceRevision=commit, CFBundleShortVersionString=version)))
        subprocess.run(["codesign", "--force", "--sign", "-", updater.PENDING], check=True, stderr=subprocess.DEVNULL)

    def release_commands(self, opened):
        run = subprocess.run

        def command(args, **kwargs):
            if args[0] == "/usr/bin/open":
                opened.append((updater.revision(updater.APP), updater.AGENT.exists()))
            elif args[0] == "/usr/bin/lipo":
                # The system fixture has an arm64e slice, while Scarlet ships plain arm64.
                self.assertEqual(args[2:], ["-verify_arch", updater.platform.machine()])
            elif args[0] not in ("/usr/sbin/spctl", "launchctl"):
                return run(args, **kwargs)
            return subprocess.CompletedProcess(args, 0)

        return patch.object(subprocess, "run", side_effect=command)

    def test_switch_on_quit_never_builds_and_removes_login_item(self):
        self.stamp_release()
        opened = []
        with self.release_commands(opened), patch.object(updater, "stop_service"), patch.object(updater, "check") as check, \
                patch.object(updater, "busy", return_value=False), patch.object(updater.signal, "signal"), patch.dict(os.environ):
            updater.configure(True, updater.PENDING)
            agent = plistlib.loads(updater.AGENT.read_bytes())
            self.assertEqual(agent["KeepAlive"], {"SuccessfulExit": False})
            self.assertEqual(agent["ProgramArguments"][-2:], ["watch", "b" * 40])
            updater.watch("b" * 40)
            check.assert_not_called()
        self.assertTrue(updater.installed("b" * 40, True))
        self.assertFalse(updater.AGENT.exists())
        self.assertFalse(updater.PENDING.exists())
        self.assertEqual(opened, [])

    def test_switch_on_restart_even_at_the_same_revision(self):
        commit = updater.revision(updater.APP)
        self.stamp_release(commit, "0.1.1")
        updater.AGENT.touch()
        intent = updater.CACHE / "restart"
        intent.write_text(commit)
        opened = []
        with self.release_commands(opened), patch.object(updater, "busy", return_value=False):
            updater.handoff(updater.Attendant(), intent, commit)
        self.assertTrue(updater.installed(commit, True))
        self.assertFalse(intent.exists())
        self.assertEqual(opened, [(commit, False)])

    def test_switch_rejects_local_builds_and_rollbacks(self):
        with self.release_commands([]), patch.object(updater, "stop_service") as stop:
            with self.assertRaisesRegex(ValueError, "stable release"):
                updater.configure(True, updater.PENDING)
            self.stamp_release(version="0.1.0")
            with self.assertRaisesRegex(ValueError, "older"):
                updater.configure(True, updater.PENDING)
            stop.assert_not_called()

    def test_failed_handoff_retires_instead_of_restarting_forever(self):
        updater.AGENT.touch()
        with patch.object(updater.signal, "signal"), patch.dict(os.environ), patch.object(updater, "log") as log:
            updater.watch("c" * 40)
        self.assertFalse(updater.AGENT.exists())
        self.assertIn("Stage a verified release again", log.call_args.args[0])
        self.assertEqual(updater.revision(updater.APP), "a" * 40)

    def test_same_revision_is_not_current_with_a_different_signer(self):
        self.stamp_release()
        shutil.rmtree(updater.APP)
        shutil.copytree(updater.PENDING, updater.APP)
        with patch.object(updater, "SIGNING_REQUIREMENT", self.release_requirement):
            self.assertFalse(updater.installed("b" * 40, True))
            self.assertFalse(updater.installed("b" * 40))

    def test_release_is_verified_again_at_install(self):
        self.stamp_release()
        updater.AGENT.touch()
        with patch.object(updater, "SIGNING_REQUIREMENT", self.release_requirement), \
                patch.object(updater, "busy", return_value=False), self.assertRaisesRegex(ValueError, "Developer ID"):
            updater.install("b" * 40)
        self.assertEqual(updater.revision(updater.APP), "a" * 40)
        self.assertTrue(updater.AGENT.exists())

    def watch(self):
        """The worker's loop, kept from taking over this process's signals and environment."""
        with patch.object(updater.signal, "signal"), patch.dict(os.environ):
            updater.watch()

    def test_local_build_skips_link_time_optimization(self):
        def check(attend):
            self.assertEqual(os.environ["CARGO_PROFILE_RELEASE_LTO"], "off")
            self.assertEqual(os.environ["CARGO_PROFILE_RELEASE_CODEGEN_UNITS"], "16")
            raise StopIteration

        with patch.dict(os.environ, CARGO_PROFILE_RELEASE_LTO="thin", CARGO_PROFILE_RELEASE_CODEGEN_UNITS="1"), \
                patch.object(updater, "check", check), self.assertRaises(StopIteration):
            self.watch()

    def test_waits_for_regular_helpers_but_review_can_stay_open(self):
        review = str(updater.APP.with_name("Scarlet Episode Review.app") / "Contents/MacOS/scarlet-desktop")
        helper = str(updater.APP / "Contents/MacOS/ffmpeg")
        engine = str(updater.APP / "Contents/MacOS/scarlet-engine")

        def running(*rows):
            return patch.object(updater, "output", return_value="\n".join(f"{pid:>5} {parent:>5} {path}" for pid, parent, path in rows))

        with running((10, 1, review)):
            self.assertFalse(updater.busy())
        with running((10, 1, review), (20, 1, engine), (21, 20, helper)):
            self.assertEqual(updater.app_processes(), {"scarlet-engine", "ffmpeg"})
        with running((21, 1, helper)):  # Its engine is gone, and it may still be writing the editor's media.
            self.assertTrue(updater.busy())

    def test_a_media_tool_another_program_borrowed_does_not_hold_up_installation(self):
        helper = str(updater.APP / "Contents/MacOS/ffmpeg")
        engine = str(updater.APP / "Contents/MacOS/scarlet-engine")
        rows = "  300     1 /opt/homebrew/bin/node\n  301   300 " + helper
        with patch.object(updater, "output", return_value=rows):
            self.assertFalse(updater.busy())
        # The app and its engine always count, however they were started.
        with patch.object(updater, "output", return_value=rows + "\n  302   300 " + engine):
            self.assertEqual(updater.app_processes(), {"scarlet-engine"})

    def test_trim_only_the_engine_and_its_private_runtime_copies(self):
        binaries = updater.CACHE / "binaries"
        engine = binaries / ("scarlet-engine-" + updater.mac_target())
        speaker = binaries / "speaker-runtime/libonnxruntime.dylib"
        uhm = binaries / "uhm-runtime/bin/napi-v6/darwin/arm64/libonnxruntime.1.22.0.dylib"
        for file in [engine, speaker, uhm, binaries / "chrome-headless-shell/libEGL.dylib",
                     binaries / "speaker-runtime/sherpa-onnx.node", binaries / "ffmpeg"]:
            file.parent.mkdir(parents=True, exist_ok=True)
            file.touch()
        (speaker.parent / "alias.dylib").symlink_to(speaker)
        commands = []
        updater.trim_engine(lambda *args: commands.append(args), engine)
        self.assertEqual(commands, [("/usr/bin/strip", "-x", engine, speaker, uhm),
                                    ("/usr/bin/codesign", "--force", "--sign", "-", engine, speaker, uhm)])

    def test_compact_copy_is_verified_before_installation(self):
        original = updater.PENDING / "Contents/MacOS/scarlet-desktop"
        contents = original.read_bytes()
        inode = original.stat().st_ino
        steps = []

        def run(*args):
            steps.append(args)
            subprocess.run(args, check=True)

        updater.compact_bundle(run, updater.PENDING)
        copy, verify = steps
        self.assertEqual(copy[:4], ("/usr/bin/ditto", "--noclone", "--hfsCompression", updater.PENDING))
        self.assertEqual(verify, ("/usr/bin/codesign", "--verify", "--deep", "--strict", copy[-1]))
        self.assertNotEqual(original.stat().st_ino, inode)
        self.assertEqual(original.read_bytes(), contents)
        with patch.object(updater, "busy", return_value=False):
            updater.install()
        self.assertEqual((updater.APP / "Contents/MacOS/scarlet-desktop").read_bytes(), contents)

    def test_invalid_compact_copy_falls_back_only_to_a_verified_original(self):
        def run(*args):
            if args[0] == "/usr/bin/ditto":
                shutil.copytree(args[-2], args[-1])
                (args[-1] / "Contents/MacOS/scarlet-desktop").write_bytes(b"broken copy")
            else:
                subprocess.run(args, check=True, stderr=subprocess.DEVNULL)

        executable = updater.PENDING / "Contents/MacOS/scarlet-desktop"
        contents = executable.read_bytes()
        updater.compact_bundle(run, updater.PENDING)
        self.assertEqual(executable.read_bytes(), contents)
        executable.write_bytes(b"broken original")
        with self.assertRaises(subprocess.CalledProcessError):
            updater.compact_bundle(run, updater.PENDING)
        self.assertEqual(updater.revision(updater.APP), "a" * 40)

    def test_quit_installs_at_same_path_and_cleans_candidate(self):
        with patch.object(updater, "busy", return_value=True):
            updater.install()
        self.assertEqual(updater.revision(updater.APP), "a" * 40)
        self.assertTrue(updater.PENDING.exists())
        with patch.object(updater, "busy", return_value=False):
            updater.install()
        self.assertEqual(updater.revision(updater.APP), "b" * 40)
        self.assertEqual(list(updater.APP.parent.iterdir()), [updater.APP])
        subprocess.run(["codesign", "--verify", "--deep", "--strict", updater.APP], check=True)

    def test_damaged_update_preserves_installation(self):
        (updater.PENDING / "Contents/MacOS/scarlet-desktop").write_bytes(b"damaged")
        with self.assertRaisesRegex(ValueError, "damaged update"):
            updater.install()
        self.assertFalse(updater.PENDING.exists())
        self.assertEqual(updater.revision(updater.APP), "a" * 40)

    def test_click_claims_only_the_offered_revision_then_installs_and_reopens(self):
        commit = "b" * 40
        address = updater.CACHE / "ready.sock"
        intent = updater.CACHE / "restart"

        with patch.object(updater, "busy", return_value=True):
            attend = updater.Attendant()
            self.addCleanup(attend.close)
            worker = threading.Thread(target=updater.offer_update, args=(attend, time.monotonic() + 5))
            worker.start()
            try:
                self.assertEqual(exchange(address, "ready", wait_for_listener=True), commit)
                self.assertEqual(exchange(address, "restart " + "c" * 40), "stale")
                self.assertFalse(intent.exists())
                with patch.object(updater, "app_processes", return_value={"ffmpeg", "whisper-cli"}):
                    self.assertEqual(exchange(address, "restart " + commit), "accepted")
            finally:
                worker.join(6)
        self.assertFalse(address.exists())
        self.assertEqual(intent.read_text(), commit)
        run = subprocess.run
        opened = []

        def capture_open(args, **kwargs):
            if args[0] == "/usr/bin/open":
                opened.append((args[1], updater.revision(updater.APP)))
                return subprocess.CompletedProcess(args, 0)
            return run(args, **kwargs)

        with patch.object(updater, "busy", return_value=False), patch.object(subprocess, "run", side_effect=capture_open):
            updater.finish_restart(intent)
        self.assertEqual(opened, [(str(updater.APP), commit)])
        self.assertFalse(intent.exists())

    def test_new_head_keeps_the_verified_build_until_a_newer_one_is(self):
        head = "c" * 40
        with patch.object(updater, "output", return_value=head + "\trefs/heads/main"), \
                patch.object(updater, "build", side_effect=OSError("failed build")) as build, self.assertRaises(OSError):
            updater.check(updater.Attendant())
        self.assertEqual(build.call_args.args[1], head)
        self.assertEqual(updater.revision(updater.PENDING), "b" * 40)
        self.assertEqual(updater.revision(updater.APP), "a" * 40)
        # Once main is installed, a build it has moved past is of no use.
        with patch.object(updater, "output", return_value="a" * 40 + "\trefs/heads/main"):
            self.assertFalse(updater.check(updater.Attendant()))
        self.assertFalse(updater.PENDING.exists())

    def test_a_head_that_failed_to_build_waits_longer_each_time_and_a_new_head_builds_at_once(self):
        clock = Clock()
        attend = updater.Attendant()
        main, outcomes, built, said = ["c" * 40], [], [], []
        failure = subprocess.CalledProcessError(1, "pnpm")

        def build(transcript, head, worker):
            self.assertIs(worker, attend)
            built.append((head[0], int(clock.now / 60)))
            outcome = outcomes.pop(0) if outcomes else failure
            if outcome:
                raise outcome

        def check_every_five_minutes(times):
            for _ in range(times):
                try:
                    updater.check(attend)
                except (subprocess.CalledProcessError, updater.Restarting):
                    pass
                clock.now += 300

        with patch.object(updater, "time", clock), patch.object(updater, "log", side_effect=said.append), \
                patch.object(updater, "output", side_effect=lambda *args, **_: main[0] + "\trefs/heads/main"), \
                patch.object(updater, "build", side_effect=build):
            # Six hours with main at a head that fails: built again after 5 minutes, then 30, then every 2 hours.
            check_every_five_minutes(72)
            self.assertEqual(built, [("c", 0), ("c", 5), ("c", 35), ("c", 155), ("c", 275)])
            # Each wait is said once, however many checks pass during it.
            waits = [line for line in said if "again in" in line]
            self.assertEqual(len(waits), 4)
            self.assertIn("c" * 40, waits[0])
            self.assertIn("again in 25 minutes", waits[0])
            # A new head builds at the next check, and its failures are counted from one.
            main[0] = "d" * 40
            del built[:]
            check_every_five_minutes(2)
            self.assertEqual(built, [("d", 360), ("d", 365)])
            # A build that succeeds leaves nothing to wait for: the next failure is the first again.
            main[0] = "e" * 40
            del built[:]
            outcomes[:] = [failure, failure, None]
            check_every_five_minutes(2)
            clock.now += 1800
            check_every_five_minutes(3)
            self.assertEqual(built, [("e", 370), ("e", 375), ("e", 410), ("e", 415), ("e", 420)])
            # A build the editor stopped to restart is no failure: it starts again at the next check.
            main[0] = "f" * 40
            del built[:]
            outcomes[:] = [failure, updater.Restarting()]
            check_every_five_minutes(3)
            self.assertEqual(built, [("f", 425), ("f", 430), ("f", 435)])
            self.assertEqual(len([line for line in said if line.startswith("Stopped the build to restart Scarlet")]), 1)
            # Nor is GitHub not answering: the head is built when its half hour is over.
            with patch.object(updater, "output", side_effect=subprocess.CalledProcessError(128, "git")):
                check_every_five_minutes(5)
            check_every_five_minutes(1)
            self.assertEqual(built, [("f", 425), ("f", 430), ("f", 435), ("f", 465)])

    def test_settings_finding_a_new_head_wakes_the_worker_while_an_update_is_showing(self):
        ready, newer = "b" * 40, "c" * 40
        requests = iter([("ready", ready), ("check " + ready, "ok"), ("check " + newer, "ok")])
        poll = updater.Offer.poll

        def from_window(offer, timeout):
            message, reply = next(requests)
            with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as client:
                client.settimeout(2)
                client.connect(str(offer.address))
                client.sendall((message + "\n").encode())
                action = poll(offer, timeout)
                self.assertEqual(client.recv(64).decode().strip(), reply)
                return action

        class BuildStarted(Exception):
            pass

        with patch.object(updater.time, "sleep", side_effect=AssertionError("worker went back to sleep")), \
                patch.object(updater, "busy", return_value=True), patch.object(updater.Offer, "poll", from_window), \
                patch.object(updater, "output", side_effect=[ready + "\trefs/heads/main", newer + "\trefs/heads/main"]), \
                patch.object(updater, "build", side_effect=BuildStarted) as build, self.assertRaises(BuildStarted):
            self.watch()
        self.assertEqual(list(requests), [])
        self.assertEqual(build.call_args.args[1], newer)
        self.assertEqual(updater.revision(updater.PENDING), ready)
        self.assertFalse((updater.CACHE / "restart").exists())

    def test_build_reports_how_far_along_it_is_from_the_last_build_times(self):
        status = updater.CACHE / "status.json"
        first = updater.Progress("c" * 40)
        first.start("source")
        report = json.loads(status.read_text())
        self.assertEqual((report["state"], report["revision"], report["done"]), ("building", "c" * 40, 0))
        total = sum(updater.STEP_SECONDS.values())
        first.start("app")
        report = json.loads(status.read_text())
        self.assertAlmostEqual(report["done"], sum(v for k, v in updater.STEP_SECONDS.items() if k in ("source", "install", "engine", "bundle", "media")) / total)
        self.assertAlmostEqual(report["step"], updater.STEP_SECONDS["app"] / total)
        self.assertEqual(report["stepSeconds"], updater.STEP_SECONDS["app"])
        # The next build expects each part to take as long as it did this time.
        first.began -= 100
        first.finish()
        second = updater.Progress("d" * 40)
        self.assertAlmostEqual(second.expected["app"], 100, delta=1)
        self.assertEqual(second.expected["verify"], updater.STEP_SECONDS["verify"])
        (updater.CACHE / "build-times.json").write_text("not json")
        self.assertEqual(updater.Progress("d" * 40).expected, updater.STEP_SECONDS)
        updater.write_status(None)
        self.assertFalse(status.exists())

    def test_restart_during_a_build_stops_it_and_keeps_the_verified_build(self):
        commit = "b" * 40
        address = updater.CACHE / "ready.sock"
        marker = updater.CACHE / "finished"
        replies = []

        def click():
            replies.append(exchange(address, "ready", wait_for_listener=True))
            replies.append(exchange(address, "restart " + commit))

        attend = updater.Attendant()
        window = threading.Thread(target=click)
        sleep_secs = f"30.125{os.getpid() % 10000:04d}"
        with patch.object(updater, "busy", return_value=True), (updater.CACHE / "build.log").open("w") as transcript:
            window.start()
            started = time.monotonic()
            try:
                with self.assertRaises(updater.Restarting):
                    updater.run_step(["/bin/sh", "-c", f"sleep {sleep_secs}; touch {marker}"], transcript, attend)
            finally:
                attend.close()
                window.join(5)
        self.assertLess(time.monotonic() - started, 10)
        self.assertEqual(replies, [commit, "accepted"])
        self.assertEqual((updater.CACHE / "restart").read_text(), commit)
        self.assertFalse(address.exists())
        self.assertEqual(updater.revision(updater.PENDING), commit)
        # What the command started stops with it.
        for _ in range(100):
            left = [line for line in subprocess.run(["/bin/ps", "-axww", "-o", "args="], capture_output=True, text=True).stdout.splitlines()
                    if line.strip() == f"sleep {sleep_secs}"]
            if not left:
                break
            time.sleep(0.05)
        self.assertEqual(left, [])
        self.assertFalse(marker.exists())

    def test_quit_during_a_build_installs_the_verified_build_and_the_build_goes_on(self):
        marker = updater.CACHE / "finished"
        attend = updater.Attendant()
        with patch.object(updater, "busy", return_value=False), (updater.CACHE / "build.log").open("w") as transcript:
            try:
                updater.run_step(["/bin/sh", "-c", f"sleep 1; touch {marker}"], transcript, attend)
            finally:
                attend.close()
        self.assertTrue(marker.exists())
        self.assertEqual(updater.revision(updater.APP), "b" * 40)
        self.assertFalse(updater.PENDING.exists())
        with (updater.CACHE / "build.log").open("w") as transcript, self.assertRaises(subprocess.CalledProcessError):
            updater.run_step(["/usr/bin/false"], transcript, attend)

    def test_a_command_run_while_the_window_is_answered_gives_only_what_it_printed(self):
        looked = []

        def attend(timeout):
            looked.append(timeout)
            time.sleep(0.01)

        # What it warns of goes where the worker's own words do, to its log, and not into the answer.
        with tempfile.TemporaryFile() as log:
            stderr = os.dup(2)
            os.dup2(log.fileno(), 2)
            try:
                answer = updater.output("/bin/sh", "-c", "sleep 0.1; echo main; echo warning >&2", attend=attend)
            finally:
                os.dup2(stderr, 2)
                os.close(stderr)
            log.seek(0)
            self.assertEqual((answer, log.read()), ("main", b"warning\n"))
        self.assertTrue(looked)
        with self.assertRaises(subprocess.CalledProcessError):
            updater.output("/usr/bin/false", attend=attend)
        # A command that gives no answer in its time is stopped.
        started = time.monotonic()
        with (updater.CACHE / "build.log").open("w") as transcript, self.assertRaises(subprocess.TimeoutExpired):
            updater.run_step(["/bin/sleep", "5.375"], transcript, attend, limit=0.2)
        self.assertLess(time.monotonic() - started, 10)

    def test_outside_a_build_the_attendant_offers_the_build_and_leaves_installing_it_to_the_worker(self):
        def output(*args, attend, **options):
            attend(0.01)  # The window is answered while git waits on GitHub.
            return "b" * 40 + "\trefs/heads/main"

        # Scarlet is closed. The build is on offer while GitHub is asked, and doesn't go in before the answer.
        attend = updater.Attendant()
        self.addCleanup(attend.close)
        with patch.object(updater, "busy", return_value=False) as busy, patch.object(updater, "output", side_effect=output):
            self.assertFalse(updater.check(attend))
        self.assertTrue((updater.CACHE / "ready.sock").exists())
        busy.assert_not_called()
        # Nor does it go in while the worker waits for its next check: Scarlet closing ends the wait.
        waiting = updater.Attendant()
        self.addCleanup(waiting.close)
        with patch.object(updater, "busy", side_effect=[True, False]):
            updater.offer_update(waiting, time.monotonic() + 0.05)
        self.assertEqual((updater.revision(updater.APP), updater.revision(updater.PENDING)), ("a" * 40, "b" * 40))
        # With nothing to offer, a wait that ran out while it was measured is no wait.
        shutil.rmtree(updater.PENDING)
        updater.Attendant().answer(-0.01)

    def test_build_migrates_a_shallow_clone_to_full_main_history(self):
        root = updater.CACHE.resolve()
        origin, source = root / "upstream", root / "source"

        def git(*args, cwd=origin):
            return subprocess.check_output(["git", "-c", "user.name=Test", "-c", "user.email=test@example.invalid",
                                            "-c", "commit.gpgsign=false", "-c", "core.hooksPath=", *args],
                                           cwd=cwd, stderr=subprocess.DEVNULL, text=True).strip()

        origin.mkdir()
        git("init", "-b", "main")
        git("commit", "--allow-empty", "-m", "First")
        previous = git("rev-parse", "HEAD")
        git("commit", "--allow-empty", "-m", "Second")
        expected = git("rev-parse", "HEAD")
        git("clone", "--depth=1", origin.as_uri(), str(source))
        self.assertEqual(git("rev-parse", "--is-shallow-repository", cwd=source), "true")

        def assemble(run, progress, commit, candidate):
            self.assertEqual(expected, commit)
            self.assertEqual(git("rev-parse", "--is-shallow-repository", cwd=source), "false")
            self.assertEqual(git("rev-parse", "FETCH_HEAD^", cwd=source), previous)

        with patch.multiple(updater, REPO=origin.as_uri(), SOURCE=source, node_bin=lambda: source, assemble=assemble), \
                (root / "build.log").open("w") as transcript:
            updater.build(transcript, expected, lambda seconds: time.sleep(min(0.02, seconds)))

    def test_assemble_verifies_stamped_version_and_keeps_the_clean_checkout(self):
        root = updater.CACHE.resolve()
        source = root / "source"
        def git(*args):
            return subprocess.check_output(["git", "-c", "user.name=Test", "-c", "user.email=test@example.invalid",
                                            "-c", "commit.gpgsign=false", "-c", "core.hooksPath=", *args],
                                           cwd=source, stderr=subprocess.DEVNULL, text=True).strip()

        fixture_root = Path(__file__).resolve().parents[3]
        files = [".gitignore", "apps/server/.gitignore", "package.json", "apps/desktop/src-tauri/Cargo.toml", "apps/desktop/src-tauri/Cargo.lock",
                 "apps/desktop/src-tauri/Info.plist", "apps/desktop/src-tauri/tauri.conf.json", "apps/desktop/src-tauri/tauri.local-media.conf.json",
                 "apps/server/src/telemetry/config.ts", "apps/agent/src/modelCatalog.ts", "packages/mcp/src/server.ts",
                 updater.VERSION_SCRIPT]
        files += [str(pack.relative_to(fixture_root)) for scope in ("packages", "apps")
                  for pack in (fixture_root / scope).glob("*/package.json")]
        for file in files:
            destination = source / file
            destination.parent.mkdir(exist_ok=True, parents=True)
            shutil.copy(fixture_root / file, destination)
        git("init", "-b", "main")
        git("add", ".")
        git("commit", "-m", "Baseline")
        git("commit", "--allow-empty", "-m", "Release")
        rev = git("rev-parse", "HEAD")
        node = Path(shutil.which("node"))
        version = subprocess.check_output([node, updater.VERSION_SCRIPT, "for-commit"], cwd=source, text=True).strip()
        candidate = root / "candidate.app"
        progress = updater.Progress(rev)
        info = source / "apps/desktop/src-tauri/Info.plist"
        info.write_bytes(plistlib.dumps(dict(plistlib.loads(info.read_bytes()), ScarletSourceRevision=rev)))
        # Leave the previous helper for build-net to verify, but discard interrupted builds and stale engines.
        binaries = info.parent / "binaries"
        binaries.mkdir()
        triple = updater.mac_target()
        helper = f"scarlet-net-{triple}"
        cached = {helper, f".{helper}.receipt", "scarlet-net-notices.txt"}
        other = "scarlet-net-x86_64-apple-darwin" if triple.startswith("aarch64") else "scarlet-net-aarch64-apple-darwin"
        for name in cached | {helper + ".partial", f"scarlet-engine-{triple}", other, f".{other}.receipt"}:
            (binaries / name).write_text(name)
        catalog_cache = source / "apps/server/build/elevenlabs-sources"
        catalog_cache.mkdir(parents=True)
        (catalog_cache / "pinned").write_text("cached-source")

        def run(*args):
            if args[0] == "git" or args[:2] == ("node", updater.VERSION_SCRIPT):
                subprocess.run(args, cwd=source, check=True, stdout=subprocess.DEVNULL)
            elif "tauri" in args:
                config = json.loads(args[args.index("--config") + 1])
                self.assertEqual(config["bundle"]["macOS"]["signingIdentity"], "Test Developer ID")
                self.assertIn("binaries/ffmpeg", config["bundle"]["externalBin"])
                self.assertEqual({f.name: f.read_text() for f in binaries.glob("*")}, {name: name for name in cached})
                self.assertEqual((catalog_cache / "pinned").read_text(), "cached-source")
                config = json.loads((source / "apps/desktop/src-tauri/tauri.conf.json").read_text())
                self.assertEqual(config["version"], version)
                (candidate / "Contents").mkdir(parents=True)
                metadata = dict(plistlib.loads(info.read_bytes()), CFBundleIdentifier=updater.APP_ID,
                                CFBundleShortVersionString=version)
                (candidate / "Contents/Info.plist").write_bytes(plistlib.dumps(metadata))

        with patch.multiple(updater, SOURCE=source, node_bin=lambda: node.parent, compact_bundle=lambda run, app: None,
                            signing_identity=lambda: "Test Developer ID", verify_signer=lambda app: None,
                            swap_in=lambda a, b: a.rename(root / "done.app")):
            updater.assemble(run, progress, rev, candidate)
            self.assertEqual(git("status", "--porcelain"), "")
            self.assertFalse((updater.CACHE / "build-version.json").exists())
            (source / "personal.txt").write_text("save this")
            with self.assertRaisesRegex(ValueError, "other changes"):
                updater.assemble(run, progress, rev, candidate)
            self.assertEqual((source / "personal.txt").read_text(), "save this")

    def test_a_move_stopped_partway_is_undone_and_other_changes_are_still_kept(self):
        source = updater.CACHE.resolve() / "source"
        source.mkdir()

        def git(*args):
            return subprocess.check_output(["git", "-c", "user.name=Test", "-c", "user.email=test@example.invalid",
                                            "-c", "commit.gpgsign=false", "-c", "core.hooksPath=", *args],
                                           cwd=source, stderr=subprocess.DEVNULL, text=True).strip()

        def commit(text):
            for name in ("a", "z"):
                (source / f"{name}.txt").write_text(text)
            git("add", "--all")
            git("commit", "-m", text)
            return git("rev-parse", "HEAD")

        class Built(Exception):
            """The checkout is at the new commit, and the build goes on from there."""

        def run(*args):
            if "-ffdx" in args:
                raise Built()
            subprocess.run(args, cwd=source, check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

        git("init", "-b", "main")
        (source / ".gitattributes").write_text("z.txt filter=stop")
        first = commit("one")
        (source / "new.txt").write_text("two")
        second = commit("two")
        (source / "new.txt").unlink()
        third = commit("three")
        for name, value in {"clean": "cat", "smudge": "cat", "required": "true"}.items():
            git("config", f"filter.stop.{name}", value)
        with patch.multiple(updater, SOURCE=source):
            for after in second, third:  # Main may have moved on by the next check.
                git("reset", "--hard", first)
                # git stops at the file whose filter fails, with the ones before it written.
                git("config", "filter.stop.smudge", "false")
                with self.assertRaises(subprocess.CalledProcessError):
                    updater.assemble(run, None, second, updater.CACHE / "candidate.app")
                git("config", "filter.stop.smudge", "cat")
                self.assertEqual([(source / f"{name}.txt").read_text() for name in ("a", "new")], ["two", "two"])
                (source / ".git/index.lock").touch()  # A computer that shuts down leaves this too.
                with self.assertRaises(Built):
                    updater.assemble(run, None, after, updater.CACHE / "candidate.app")
                self.assertEqual((git("rev-parse", "HEAD"), git("status", "--porcelain")), (after, ""))
            (source / "personal.txt").write_text("save this")
            with self.assertRaisesRegex(ValueError, "other changes"):
                updater.assemble(run, None, second, updater.CACHE / "candidate.app")
            self.assertEqual((source / "personal.txt").read_text(), "save this")

    def test_a_build_runs_under_the_workers_attendant_and_leaves_the_verified_build_on_offer(self):
        address = updater.CACHE / "ready.sock"
        source = updater.CACHE / "source"
        source.mkdir()
        attend = updater.Attendant()
        self.addCleanup(attend.close)
        steps = []

        def run_step(args, transcript, attendant, **options):
            steps.append(args[1])
            attendant(0.01)

        def output(*args, cwd=None):
            return str(source) if "--show-toplevel" in args else "c" * 40

        def assemble(run, progress, commit, candidate):
            """The first build is verified and takes the place of the one that was waiting. The next one fails."""
            if steps[1:]:
                raise OSError("failed build")
            info = updater.PENDING / "Contents/Info.plist"
            info.write_bytes(plistlib.dumps(dict(plistlib.loads(info.read_bytes()), ScarletSourceRevision=commit)))

        with patch.multiple(updater, SOURCE=source, run_step=run_step, output=output, node_bin=lambda: source,
                            busy=lambda: True, assemble=assemble), \
                (updater.CACHE / "build.log").open("w") as transcript:
            updater.build(transcript, "c" * 40, attend)
            self.assertEqual((steps, attend.offer.commit), (["fetch"], "b" * 40))
            # The new build is the one on offer from the next poll, not three seconds later.
            attend.answer(0.01)
            self.assertEqual(attend.offer.commit, "c" * 40)
            # A build that fails leaves the verified one on offer as well.
            with self.assertRaises(OSError):
                updater.build(transcript, "d" * 40, attend)
            self.assertTrue(address.exists())
        self.assertFalse((updater.CACHE / "status.json").exists())
        # It is the worker's attendant that holds the offer.
        attend.close()
        self.assertFalse(address.exists())

    def test_quit_installs_the_verified_build_while_github_cannot_be_reached(self):
        class Idle(Exception):
            """Nothing is left for the worker to do until its next check."""

        clock = Clock()
        said, naps = [], []

        def check(*attend):
            clock.now += 90  # How long git waits for GitHub before it gives up.
            raise subprocess.CalledProcessError(128, "git")

        def sleep(seconds):
            naps.append(seconds)
            raise Idle()

        clock.sleep = sleep
        with patch.object(updater, "time", clock), patch.object(updater, "log", side_effect=said.append), \
                patch.object(updater, "check", side_effect=check), patch.object(updater, "busy", return_value=False), \
                self.assertRaises(Idle):
            self.watch()
        self.assertEqual(updater.revision(updater.APP), "b" * 40)
        self.assertFalse(updater.PENDING.exists())
        self.assertEqual([line.split()[0] for line in said], ["Update", "Update", "Installed"])
        # GitHub is asked again a whole interval later, however long the failed check took.
        self.assertEqual(naps, [updater.INTERVAL])

    def test_worker_checks_builds_offers_and_installs_in_turn(self):
        class Done(Exception):
            pass

        clock = Clock()
        did, offers = [], []
        # What the build will make. Main moves to it five minutes in, and Scarlet is open until 950 seconds in.
        made = updater.CACHE / "made"
        updater.PENDING.rename(made)

        def output(*args, **options):
            if args[0] == "/bin/ps":
                return f"  100     1 {updater.APP}/Contents/MacOS/scarlet-desktop" if clock.now < 950 else ""
            did.append(f"{clock.now:g} asks GitHub")
            if len([line for line in did if line.endswith("asks GitHub")]) == 7:
                raise Done()
            return ("b" if clock.now >= 300 else "a") * 40 + "\trefs/heads/main"

        def build(transcript, head, *attend):
            clock.now += 200
            made.rename(updater.PENDING)

        def sleep(seconds):
            did.append(f"{clock.now:g} sleeps {seconds:g}")
            Clock.sleep(clock, seconds)

        class Offer:
            """Stands in for the socket: no window asks, and each poll takes its time on the clock."""

            def __init__(self, commit):
                self.commit = commit
                offers.append(f"{clock.now:g} opens for {commit[0]}")

            def poll(self, timeout):
                if not did[-1].endswith("offers " + self.commit[0]):
                    did.append(f"{clock.now:g} offers {self.commit[0]}")
                clock.now += max(0.01, timeout)
                return False

            def close(self):
                offers.append(f"{clock.now:g} closes with {updater.revision(updater.APP)[0]} installed")

        clock.sleep = sleep
        with patch.object(updater, "time", clock), patch.object(updater, "output", side_effect=output), \
                patch.object(updater, "build", side_effect=build), patch.object(updater, "Offer", Offer), \
                patch.object(updater, "log", side_effect=lambda message: did.append(f"{clock.now:g} {message.split()[0]}")), \
                self.assertRaises(Done):
            self.watch()
        self.assertEqual(did, [
            "0 asks GitHub", "0 sleeps 300",  # Main is what is installed.
            "300 asks GitHub", "300 Building",  # Main has moved.
            "500 asks GitHub", "500 offers b",  # Verified. Main may have moved during the build, and Scarlet is open.
            "800 asks GitHub", "800 offers b",
            "950 asks GitHub", "950 Installed", "950 sleeps 150",  # The editor quit. Main may have moved since the last check.
            "1100 asks GitHub", "1100 sleeps 300", "1400 asks GitHub"])
        self.assertEqual(updater.revision(updater.APP), "b" * 40)
        self.assertFalse(updater.PENDING.exists())
        # The build stays on offer from when it is verified, also each time GitHub is asked, until it is about to go in.
        self.assertEqual(offers, ["500 opens for b", "950 closes with a installed"])

    def test_nothing_stays_on_offer_while_the_worker_rests_or_once_it_stops(self):
        class Rest(Exception):
            pass

        address = updater.CACHE / "ready.sock"
        clock = Clock()
        offered = []

        def output(*args, attend, **options):
            attend(0.01)  # The window is answered while git waits on GitHub, so the build is on offer by now.
            offered.append(address.exists())
            return "b" * 40 + "\trefs/heads/main"

        def sleep(seconds):
            offered.append(address.exists())
            raise Rest()

        def worker(busy, ends):
            del offered[:]
            with patch.object(updater, "time", clock), patch.object(updater, "log"), \
                    patch.object(updater, "busy", side_effect=busy), patch.object(updater, "output", side_effect=output), \
                    self.assertRaises(ends):
                self.watch()
            return offered + [address.exists()]

        clock.sleep = sleep
        # It can't tell whether Scarlet is open, and waits five minutes to look again.
        self.assertEqual(worker(subprocess.CalledProcessError(1, "ps"), Rest), [True, False, False])
        # launchd stops the worker.
        self.assertEqual(worker([True, SystemExit(0)], SystemExit), [True, False])
        # The build turns out to be installed already, and is cleared away.
        shutil.rmtree(updater.APP)
        shutil.copytree(updater.PENDING, updater.APP)
        self.assertEqual(worker([], Rest), [True, False, False])
        self.assertFalse(updater.PENDING.exists())

    def test_restart_stays_on_offer_while_github_is_asked(self):
        class Reopened(Exception):
            pass

        commit = "b" * 40
        address = updater.CACHE / "ready.sock"
        intent = updater.CACHE / "restart"
        # Hold both Git requests open until the window has got its answer from the worker.
        tools = updater.CACHE / "tools"
        tools.mkdir()
        first = updater.CACHE / "first-request"
        release = updater.CACHE / "release-first"
        second = updater.CACHE / "second-request"
        (tools / "git").write_text(
            f"#!/bin/sh\nif [ -f '{first}' ]; then\n  touch '{second}'\n  exec sleep 30\nfi\n"
            f"touch '{first}'\nwhile [ ! -f '{release}' ]; do sleep 0.02; done\n"
            f"printf '{commit}\\trefs/heads/main\\n'\n")
        (tools / "git").chmod(0o755)
        during, between, clicks, opened, said = [], [], [], [], []
        run = subprocess.run

        def ask(message):
            try:
                return exchange(address, message)
            except OSError:
                return "no answer"

        def window():
            """Keeps asking whether an update is ready, into the worker's second check of GitHub, then clicks Restart."""
            deadline = time.monotonic() + 20
            while not first.exists() and time.monotonic() < deadline:
                time.sleep(0.01)
            during.append(exchange(address, "ready", wait_for_listener=True))
            release.touch()
            while not second.exists() and time.monotonic() < deadline:
                between.append(ask("ready"))
                time.sleep(0.01)
            if second.exists():
                during.extend(ask("ready") for _ in range(3))
                clicks.append(ask("restart " + commit))

        def capture_open(args, **kwargs):
            if args[0] == "/usr/bin/open":
                opened.append((args[1], updater.revision(updater.APP)))
                raise Reopened()
            return run(args, **kwargs)

        scarlet = threading.Thread(target=window)
        # Scarlet stays open until its restart is accepted. Main is at the verified build, so there is nothing to build.
        with patch.object(updater, "time", Timed(30)), patch.object(updater, "INTERVAL", 0.4), \
                patch.object(updater, "log", side_effect=said.append), \
                patch.object(updater, "busy", side_effect=lambda: not intent.exists()), \
                patch.object(updater, "build", side_effect=AssertionError("Nothing to build")), \
                patch.object(subprocess, "run", side_effect=capture_open), \
                patch.dict(os.environ, PATH=f"{tools}:{os.environ['PATH']}"):
            scarlet.start()
            try:
                with self.assertRaises(Reopened):
                    self.watch()
            finally:
                scarlet.join(25)
        self.assertEqual(during, [commit] * 4)
        self.assertEqual([answer for answer in between if answer != commit], [])
        self.assertEqual(clicks, ["accepted"])
        self.assertEqual(opened, [(str(updater.APP), commit)])
        self.assertFalse(address.exists())
        self.assertEqual(said, [f"Installed {commit} at {updater.APP}."])

    def test_offer_answers_ready_socket_while_main_thread_is_busy(self):
        commit, newer = "b" * 40, "c" * 40
        offer = updater.Offer(commit)
        self.addCleanup(offer.close)
        # Main thread never calls poll() while the desktop app checks status multiple times and requests a restart.
        for _ in range(5):
            self.assertEqual(exchange(offer.address, "ready"), commit)
        self.assertEqual(exchange(offer.address, "check " + newer), "ok")
        self.assertEqual(exchange(offer.address, "restart " + commit), "accepted")
        # Restart takes priority over an earlier check action and is delivered on the next poll.
        self.assertEqual(offer.poll(0.01), "restart")
        self.assertEqual((updater.CACHE / "restart").read_text(), commit)

    def test_offer_handles_corrupt_pending_plist_on_restart_without_exiting_socket_thread(self):
        commit = "b" * 40
        offer = updater.Offer(commit)
        self.addCleanup(offer.close)
        (updater.PENDING / "Contents/Info.plist").write_bytes(b"not a plist")
        self.assertEqual(exchange(offer.address, "restart " + commit), "stale")
        self.assertEqual(exchange(offer.address, "ready"), commit)

    def test_build_passes_local_youtube_secret_only_to_build_sea(self):
        root = updater.CACHE.resolve()
        origin, source = root / "upstream", root / "source"

        def git(*args, cwd=origin):
            return subprocess.check_output(["git", "-c", "user.name=Test", "-c", "user.email=test@example.invalid",
                                            "-c", "commit.gpgsign=false", "-c", "core.hooksPath=", *args],
                                           cwd=cwd, stderr=subprocess.DEVNULL, text=True).strip()

        origin.mkdir()
        git("init", "-b", "main")
        git("commit", "--allow-empty", "-m", "Init")
        head = git("rev-parse", "HEAD")
        git("clone", origin.as_uri(), str(source))
        secret_file = root / "youtube-client-secret"
        secret_file.write_text("test-youtube-client-secret\n", encoding="utf-8")
        seen = []

        def fake_run_step(args, transcript, attend, limit=updater.BUILD_STEP_TIMEOUT, **options):
            seen.append((args, options.get("env", {}).get("SCARLET_YOUTUBE_CLIENT_SECRET")))
            if args[0] == "git":
                subprocess.run(args, cwd=source, check=True, stdout=subprocess.DEVNULL)

        def fake_assemble(run, progress, commit, candidate):
            run("pnpm", "install", "--frozen-lockfile")
            run("pnpm", "--filter", "@scarlet/server", "build:sea", "--out", str(root / "engine"))
            run("pnpm", "desktop:ffmpeg")

        with patch.multiple(updater, REPO=origin.as_uri(), SOURCE=source, YOUTUBE_CLIENT_SECRET=secret_file,
                            node_bin=lambda: source, run_step=fake_run_step, assemble=fake_assemble), \
                patch.dict(os.environ, {}, clear=False), \
                (root / "build.log").open("w") as transcript:
            os.environ.pop("SCARLET_YOUTUBE_CLIENT_SECRET", None)
            updater.build(transcript, head, lambda seconds: time.sleep(min(0.02, seconds)))

        by_step = {args[0] if "build:sea" not in args else "build:sea": secret for args, secret in seen if args[0] != "git"}
        self.assertEqual(by_step["build:sea"], "test-youtube-client-secret")
        self.assertIsNone(by_step["pnpm"])


if __name__ == "__main__":
    unittest.main()
