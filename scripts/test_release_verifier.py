from base64 import b64encode
from hashlib import blake2b, sha256
import io
import json
from pathlib import Path
import plistlib
import struct
import subprocess
import tarfile
import tempfile
import unittest
from unittest.mock import patch

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat

import install_studio
import verify_scarlet

REPO_ROOT = Path(__file__).resolve().parent.parent


def make_minisign_pubkey(key_id: bytes, raw_public: bytes) -> str:
    payload = b"Ed" + key_id + raw_public
    text = f"untrusted comment: test key\n{b64encode(payload).decode()}\n"
    return b64encode(text.encode()).decode()


def sign_minisign(private_key: Ed25519PrivateKey, key_id: bytes, name: str, version: str, data: bytes) -> str:
    digest = blake2b(data).digest()
    prehash_sig = private_key.sign(digest)
    sig_blob = b"ED" + key_id + prehash_sig
    comment = f"timestamp:1\tfile:{name}\tversion:{version}".encode()
    global_sig = private_key.sign(sig_blob[10:] + comment)
    minisig = (
        b"untrusted comment: signature\n"
        + b64encode(sig_blob)
        + b"\ntrusted comment: "
        + comment
        + b"\n"
        + b64encode(global_sig)
        + b"\n"
    )
    return b64encode(minisig).decode()


def make_darwin_tar_gz(sha: str, version: str) -> bytes:
    buf = io.BytesIO()
    plist = plistlib.dumps({"ScarletSourceRevision": sha, "CFBundleShortVersionString": version})
    with tarfile.open(fileobj=buf, mode="w:gz") as tar:
        info = tarfile.TarInfo("Scarlet.app/Contents/Info.plist")
        info.size = len(plist)
        tar.addfile(info, io.BytesIO(plist))
    return buf.getvalue()


class ReleaseVerifierTests(unittest.TestCase):
    def test_verifier_upgrade_preserves_the_local_launcher_and_refuses_active_work(self):
        with (
            tempfile.TemporaryDirectory() as folder,
            patch.object(install_studio, "ROOT", Path(folder)),
            patch.object(install_studio, "DEPLOY", REPO_ROOT),
            patch.object(install_studio, "git", return_value="same"),
            patch.object(install_studio, "load", return_value={}) as journal,
            patch.object(install_studio.subprocess, "run") as launch,
        ):
            installed = Path(folder) / "verify_scarlet.py"
            installed.write_text("old")
            worker = Path(folder) / "release_queue.py"
            worker.write_text("local")
            launch.return_value.returncode = 0
            with self.assertRaisesRegex(SystemExit, "Stop the idle"):
                install_studio.upgrade_verifier()
            launch.return_value.returncode = 1
            journal.return_value = {"active": {"revision": "earlier"}}
            with self.assertRaisesRegex(SystemExit, "current release"):
                install_studio.upgrade_verifier()
            self.assertEqual(installed.read_text(), "old")
            journal.return_value = {}
            install_studio.upgrade_verifier()
            self.assertEqual(installed.read_bytes(), Path(verify_scarlet.__file__).read_bytes())
            self.assertEqual(worker.read_text(), "local")
            self.assertTrue(all(c.args[0][:2] == ["launchctl", "print"] for c in launch.call_args_list))

    def test_verifier_matches_updater_publisher_and_signing_workflow(self):
        script = (
            "import { updatePlatforms } from './.github/scripts/prepare-desktop-updates.mjs';"
            "import { releaseAssetNames } from './.github/scripts/publish-desktop-release.mjs';"
            "console.log(JSON.stringify({ updatePlatforms, assetNames: releaseAssetNames('0.2.0') }));"
        )
        raw = subprocess.check_output(["node", "--input-type=module", "-e", script], cwd=REPO_ROOT)
        data = json.loads(raw)
        self.assertEqual(verify_scarlet.TARGETS, data["updatePlatforms"])
        self.assertIn("linux-x86_64-rpm", verify_scarlet.TARGETS)
        self.assertEqual(verify_scarlet.TARGETS["linux-x86_64-rpm"], "Fedora-x86_64.rpm")
        self.assertEqual(
            set(verify_scarlet.expected_assets("0.2.0")) | {"latest.json"},
            set(data["assetNames"]),
        )

        desktop_yml = (REPO_ROOT / ".github/workflows/desktop.yml").read_text(encoding="utf-8")
        for suffix in verify_scarlet.TARGETS.values():
            self.assertIn(suffix, desktop_yml)

    def test_verify_accepts_complete_signed_release_with_fedora_rpm_and_rejects_omissions_or_tampering(self):
        version = "0.2.0"
        tag = f"v{version}"
        sha = "a" * 40
        private_key = Ed25519PrivateKey.generate()
        raw_public = private_key.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw)
        key_id = struct.pack("<Q", 0x1122334455667788)
        pubkey = make_minisign_pubkey(key_id, raw_public)
        endpoint = verify_scarlet.BASE + "latest/download/latest.json"
        config = json.dumps({"plugins": {"updater": {"pubkey": pubkey, "endpoints": [endpoint]}}}).encode()

        def build_fixture(omit_rpm_asset=False, omit_rpm_platform=False, tamper_rpm=False):
            payloads = {}
            platforms = {}
            for name, target in verify_scarlet.expected_assets(version).items():
                if target and target.startswith("darwin-"):
                    data = make_darwin_tar_gz(sha, version)
                elif target == "linux-x86_64-rpm":
                    data = b"\xed\xab\xee\xdb" + b"signed-rpm-payload"
                else:
                    data = f"payload:{name}".encode()
                payloads[name] = data
                if target:
                    if omit_rpm_platform and target == "linux-x86_64-rpm":
                        continue
                    platforms[target] = {
                        "url": f"{verify_scarlet.BASE}download/{tag}/{name}",
                        "signature": sign_minisign(private_key, key_id, name, version, data),
                    }

            if tamper_rpm:
                rpm_name = f"Scarlet-{version}-Fedora-x86_64.rpm"
                payloads[rpm_name] = b"\xed\xab\xee\xdb" + b"tampered-rpm-payload"

            feed_bytes = json.dumps({"version": version, "platforms": platforms}).encode()
            assets = [
                {
                    "name": "latest.json",
                    "browser_download_url": f"{verify_scarlet.BASE}download/{tag}/latest.json",
                    "size": len(feed_bytes),
                    "digest": "sha256:" + sha256(feed_bytes).hexdigest(),
                }
            ]
            for name, data in payloads.items():
                if omit_rpm_asset and name == f"Scarlet-{version}-Fedora-x86_64.rpm":
                    continue
                assets.append(
                    {
                        "name": name,
                        "browser_download_url": f"{verify_scarlet.BASE}download/{tag}/{name}",
                        "size": len(data),
                        "digest": "sha256:" + sha256(data).hexdigest(),
                    }
                )
            release = {"tag_name": tag, "draft": False, "prerelease": False, "assets": assets}
            return release, feed_bytes, payloads

        class FakeProc:
            def __init__(self, data: bytes):
                self.stdout = io.BytesIO(data)

            def __enter__(self):
                return self

            def __exit__(self, *args):
                self.stdout.close()

            def wait(self):
                return 0

        def run_verify(**kwargs):
            release, feed_bytes, payloads = build_fixture(**kwargs)
            url_map = {f"{verify_scarlet.BASE}download/{tag}/{name}": data for name, data in payloads.items()}

            def fake_check_output(cmd, **kw):
                if cmd[:2] == ["git", "show"]:
                    return config
                if cmd[-1] == endpoint:
                    return feed_bytes
                raise AssertionError(f"Unexpected command: {cmd}")

            def fake_popen(cmd, **kw):
                return FakeProc(url_map[cmd[-1]])

            with (
                patch("verify_scarlet.subprocess.check_output", side_effect=fake_check_output),
                patch("verify_scarlet.subprocess.Popen", side_effect=fake_popen),
            ):
                verify_scarlet.verify(REPO_ROOT, release, sha)

        run_verify()
        with self.assertRaises(ValueError):
            run_verify(omit_rpm_asset=True)
        with self.assertRaises(ValueError):
            run_verify(omit_rpm_platform=True)
        with self.assertRaises(Exception):
            run_verify(tamper_rpm=True)


if __name__ == "__main__":
    unittest.main()
