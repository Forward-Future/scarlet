"""Install only on the designated Studio. Other Macs just use the GitHub client."""
from pathlib import Path
import argparse
import os
import plistlib
import shutil
import subprocess
import sys

from release_queue import DEPLOY, ROOT, LOCKS, PUBLISHER, identity, clean, git, landing_state, load

LABEL = "ai.forwardfuture.scarlet-release-queue"


def upgrade_verifier():
    """Update the stopped coordinator without replacing its local launch configuration."""
    service = f"gui/{os.getuid()}/{LABEL}"
    if not subprocess.run(["launchctl", "print", service], capture_output=True).returncode:
        sys.exit("Stop the idle coordinator before updating the verifier")
    if Path(__file__).resolve().parent.parent != DEPLOY.resolve() or git("rev-parse", "HEAD") != git("rev-parse", "origin/main"):
        sys.exit("Run from the freshly pulled deployment checkout on main")
    if load(PUBLISHER).get("active"):
        sys.exit("Wait until the current release is verified before upgrading")
    installed = ROOT / "verify_scarlet.py"
    if not installed.is_file():
        sys.exit("Expected an existing Studio installation")
    source = Path(__file__).with_name(installed.name)
    staged = installed.with_suffix(".py.tmp")
    shutil.copyfile(source, staged)
    os.replace(staged, installed)
    print("Updated the release verifier. Start the existing LaunchAgent to load it.")


if __name__ == "__main__":
    import cryptography  # noqa: F401 - required for production verification
    parser = argparse.ArgumentParser()
    parser.add_argument("--verifier-only", action="store_true", help="Keep the stopped Studio service and update only its verifier")
    args = parser.parse_args()
    identity()
    clean()
    landing_state()  # Refuse unfinished combined PRs from the previous service.
    if load(PUBLISHER).get("active"):
        sys.exit("Wait until the current release is verified before upgrading")
    if any(not path.is_file() for path in LOCKS):
        sys.exit("Check the existing shared lock paths")
    if subprocess.check_output(["sysctl", "-n", "hw.model"], text=True).strip() != "Mac15,14":
        sys.exit("Install the coordinator only on the designated Mac Studio")
    if args.verifier_only:
        upgrade_verifier()
        sys.exit(0)
    ROOT.mkdir(parents=True, mode=0o700, exist_ok=True)
    for name in ("release_queue.py", "verify_scarlet.py"):
        shutil.copyfile(Path(__file__).with_name(name), ROOT / (name + ".tmp"))
        os.replace(ROOT / (name + ".tmp"), ROOT / name)
    path = Path.home() / "Library/LaunchAgents" / (LABEL + ".plist")
    path.parent.mkdir(exist_ok=True)
    spec = dict(Label=LABEL, ProgramArguments=[sys.executable, "-Bu", str(ROOT / "release_queue.py"), "serve"],
                WorkingDirectory=str(ROOT), RunAtLoad=True, KeepAlive=True, ThrottleInterval=30,
                EnvironmentVariables=dict(PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin",
                                          GH_PROMPT_DISABLED="1", GIT_TERMINAL_PROMPT="0"),
                StandardOutPath=str(ROOT / "worker.log"), StandardErrorPath=str(ROOT / "error.log"))
    path.write_bytes(plistlib.dumps(spec))
    domain = f"gui/{os.getuid()}"
    if subprocess.run(["launchctl", "print", domain + "/" + LABEL], capture_output=True).returncode:
        subprocess.run(["launchctl", "bootstrap", domain, str(path)], check=True)
    else:
        print("Installed on disk. Restart the existing worker only between releases.")
