"""Verify the public updater, every published installer, and packaged revision."""
from base64 import b64decode
from concurrent.futures import ThreadPoolExecutor
from hashlib import blake2b, sha256
import json
import plistlib
import subprocess
import tarfile
import tempfile

BASE = "https://github.com/Forward-Future/scarlet/releases/"
CURL = ["curl", "--proto", "=https", "--proto-redir", "=https", "-fsSL",
        "--connect-timeout", "15", "--max-time", "600"]
TARGETS = {
    "darwin-aarch64": "macOS-Apple-Silicon.app.tar.gz",
    "darwin-x86_64": "macOS-Intel.app.tar.gz",
    "windows-x86_64-nsis": "Windows-x64-Setup.exe",
    "windows-x86_64-msi": "Windows-x64.msi",
    "linux-x86_64-deb": "Ubuntu-24.04-amd64.deb",
    "linux-x86_64-rpm": "Fedora-x86_64.rpm",
}


def expected_assets(version):
    names = {f"Scarlet-{version}-{suffix}": target for target, suffix in TARGETS.items()}
    for chip in ("Apple-Silicon", "Intel"):
        names[f"Scarlet-{version}-macOS-{chip}.dmg"] = None
    return names


def check(ok, message):
    if not ok:
        raise ValueError(message)


def verify(root, release, sha):
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey

    tag = release["tag_name"]
    version = tag[1:]
    check(not release["draft"] and not release["prerelease"], "Expected a public stable release")
    assets = {a["name"]: a for a in release["assets"]}
    # The deployment checkout can already be ahead of the public release.
    config = json.loads(subprocess.check_output(
        ["git", "show", sha + ":apps/desktop/src-tauri/tauri.stable.conf.json"],
        cwd=root, timeout=30))
    updater = config["plugins"]["updater"]
    pub = b64decode(b64decode(updater["pubkey"]).splitlines()[1])
    check(pub[:2] == b"Ed" and len(pub) == 42, "Invalid updater key")
    key = Ed25519PublicKey.from_public_bytes(pub[10:])
    endpoint = BASE + "latest/download/latest.json"
    check(updater["endpoints"] == [endpoint], "Check the new updater endpoint")
    raw = subprocess.check_output(CURL + [endpoint], timeout=620)
    feed = json.loads(raw)
    check(feed["version"] == version and set(feed["platforms"]) == set(TARGETS), "Feed mismatch")
    check(assets["latest.json"]["digest"] == "sha256:" + sha256(raw).hexdigest(), "Feed digest")
    names = expected_assets(version)
    check(set(assets) == set(names) | {"latest.json"}, "Unexpected asset list")

    def download(name):
        url = BASE + "download/" + tag + "/" + name
        asset = assets[name]
        check(asset["browser_download_url"] == url and asset["size"] > 0, name)
        target = names[name]
        digest, prehash = sha256(), blake2b()
        with tempfile.TemporaryFile() as stream:
            with subprocess.Popen(CURL + [url], stdout=subprocess.PIPE) as proc:
                for block in iter(lambda: proc.stdout.read(1024 * 1024), b""):
                    digest.update(block)
                    prehash.update(block)
                    stream.write(block)
                check(proc.wait() == 0, name)
            check(stream.tell() == asset["size"] and asset["digest"] == "sha256:" + digest.hexdigest(), name)
            if target:
                entry = feed["platforms"][target]
                check(entry["url"] == url, name)
                lines = b64decode(entry["signature"]).splitlines()
                sig = b64decode(lines[1])
                check(sig[:10] == b"ED" + pub[2:10] and len(sig) == 74, name)
                check(lines[2].startswith(b"trusted comment: "), name)
                comment = lines[2][len(b"trusted comment: "):]
                key.verify(b64decode(lines[3]), sig[10:] + comment)
                fields = comment.decode().split("\t")
                check("file:" + name in fields and "version:" + version in fields, name)
                key.verify(sig[10:], prehash.digest())
            if target and target.startswith("darwin-"):
                stream.seek(0)
                with tarfile.open(fileobj=stream, mode="r:gz") as tar:
                    info, = [m for m in tar if m.name.removeprefix("./") == "Scarlet.app/Contents/Info.plist"]
                    check(info.isfile() and info.size < 1000000, name)
                    plist = plistlib.loads(tar.extractfile(info).read())
                    check(plist["ScarletSourceRevision"] == sha and plist["CFBundleShortVersionString"] == version, name)
            print("Verified", name, flush=True)

    with ThreadPoolExecutor(max_workers=3) as pool:
        list(pool.map(download, names))
