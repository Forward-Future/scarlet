import json
import runpy
import subprocess
import unittest
from pathlib import Path
from unittest.mock import patch

notarize = runpy.run_path(str(Path(__file__).resolve().parents[1] / "scripts" / "notarize.py"))["notarize"]
ID = "00112233-4455-6677-8899-aabbccddeeff"
AUTH = ["--apple-id", "test", "--password", "private", "--team-id", "team"]
FORMAT = ["--output-format", "json"]


def reply(status=None, error="", submission=ID):
    data = {"id": submission, "status": status, "message": "Processing complete"}
    return subprocess.CompletedProcess([], int(bool(error)), json.dumps(data), error)


class NotarizationTest(unittest.TestCase):
    def setUp(self):
        patcher = patch("subprocess.run")
        self.run_tool = patcher.start()
        self.addCleanup(patcher.stop)
        self.args = ["notarytool", "submit", "Scarlet.zip", *FORMAT, "--wait", *AUTH]

    @patch("time.sleep")
    @patch("builtins.print")
    def test_resumes_the_same_review_and_returns_apples_result(self, output, sleep):
        accepted = reply("Accepted")
        self.run_tool.side_effect = [reply(), reply(error="NSURLErrorDomain Code=-1001"),
                                     reply(error="NSURLErrorDomain Code=-1009"), accepted]
        notarize(self.args)
        upload = ["/usr/bin/xcrun", "notarytool", "submit", "Scarlet.zip", *FORMAT, *AUTH]
        wait = ["/usr/bin/xcrun", "notarytool", "wait", ID, *FORMAT, *AUTH]
        self.assertEqual([call.args[0] for call in self.run_tool.call_args_list], [upload, wait, wait, wait])
        self.assertEqual(sleep.call_count, 2)
        output.assert_called_with(accepted.stdout)
        self.assertNotIn("private", str(output.call_args_list))

    @patch("time.sleep")
    @patch("builtins.print")
    def test_gives_up_after_repeated_network_errors_without_another_upload(self, output, sleep):
        self.run_tool.side_effect = [reply()] + [reply(error="NSURLErrorDomain Code=-1009")] * 8
        with self.assertRaises(SystemExit):
            notarize(self.args)
        self.assertEqual(sleep.call_count, 7)
        self.assertEqual([call.args[0][2] for call in self.run_tool.call_args_list], ["submit"] + ["wait"] * 8)

    def test_never_retries_a_failed_upload_or_bad_credentials(self):
        for calls in ([reply(error="NSURLErrorDomain Code=-1009")], [reply(), reply(error="HTTP 401")]):
            self.run_tool.reset_mock()
            self.run_tool.side_effect = calls
            with self.assertRaises(SystemExit):
                notarize(self.args)
            self.assertEqual(self.run_tool.call_count, len(calls))

    def test_rejection_and_mismatched_id_stop_packaging(self):
        self.run_tool.side_effect = [reply(), reply("Invalid"), reply()]
        with self.assertRaises(SystemExit):
            notarize(self.args)
        self.assertEqual(self.run_tool.call_args.args[0][2:4], ["log", ID])
        self.run_tool.side_effect = [reply(), reply("Accepted", submission="0" * 32)]
        with self.assertRaises(SystemExit):
            notarize(self.args)

    @patch("os.execv", side_effect=SystemExit)
    def test_other_commands_pass_through(self, execute):
        args = ["stapler", "staple", "Scarlet.app"]
        with self.assertRaises(SystemExit):
            notarize(args)
        execute.assert_called_once_with("/usr/bin/xcrun", ["/usr/bin/xcrun", *args])
        self.run_tool.assert_not_called()


if __name__ == "__main__":
    unittest.main()
