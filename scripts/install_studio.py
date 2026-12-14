"""Install only on the designated Studio. Other Macs just use the GitHub client."""
from pathlib import Path
import os
import plistlib
import shutil
import subprocess
import sys

from release_queue import ROOT, LOCKS, PUBLISHER, identity, clean, landing_state, load

LABEL = "ai.forwardfuture.scarlet-release-queue"
if __name__ == "__main__":
    import cryptography  # noqa: F401 - required for production verification
    identity()
    clean()
    landing_state()  # Refuse unfinished combined PRs from the previous service.
    if load(PUBLISHER).get("active"):
        sys.exit("Wait until the current release is verified before upgrading")
    if any(not path.is_file() for path in LOCKS):
        sys.exit("Check the existing shared lock paths")
    if subprocess.check_output(["sysctl", "-n", "hw.model"], text=True).strip() != "Mac15,14":
        sys.exit("Install the coordinator only on the designated Mac Studio")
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
