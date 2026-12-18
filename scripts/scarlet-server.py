#!/usr/bin/env python3
"""Scarlet Server. Run as the owner of the library, never as root."""
import contextlib
from datetime import datetime
import fcntl
import hashlib
import json
import os
from pathlib import Path
import platform
import plistlib
import re
import shutil
import signal
import sqlite3
import subprocess as sp
import sys
import tempfile
import time
import urllib.request

ROOT = Path.home() / ".local/share/scarlet-server"
DATA = ROOT / "data"
CURRENT = ROOT / "current"
SCRIPT = "scripts/scarlet-server.py"
PORT = 43873
REPO = "Forward-Future/scarlet"
LABEL = "com.forwardfuture.scarlet-server"
NODE = "v24.24.0"
DIGESTS = {
    "linux-arm64": "b6f6681e3560e4d61ffbcd6686e25640624276f4b6b28015647bbeee0fb9a5a8",
    "linux-x64": "dde10a3a9dc4b3a942ecd0aef322dd9ed3ad869eebe7988cfba8101efd6ea937",
    "darwin-arm64": "a729e07b7a04780eaf657544ab0a6d6c25a64a06f835cbc4caf50d9fe4126e14",
    "darwin-x64": "584e8ea7a28ae61bd74d550c23883026b6febf7c0def35588a0ff62128875272",
}


def write(file, value):
    tmp = file.with_suffix(".new")
    tmp.write_text(json.dumps(value))
    tmp.replace(file)


def point(name, dest):
    tmp = ROOT / (name + ".new")
    tmp.unlink(missing_ok=True)
    tmp.symlink_to(dest)
    tmp.replace(ROOT / name)


def run(*args, **options):
    sp.run(args, check=True, stdin=sp.DEVNULL, **options)


def number(version):
    if not re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+", version):
        raise ValueError("Not a stable version")
    return tuple(map(int, version.split(".")))


def published():
    def get(url):
        with urllib.request.urlopen(url, timeout=15) as response:
            return json.load(response)
    r = get(f"https://api.github.com/repos/{REPO}/releases/latest")
    version = r["tag_name"].removeprefix("v")
    number(version)
    sha = r["target_commitish"]
    if r["draft"] or r["prerelease"] or not re.fullmatch("[0-9a-f]{40}", sha):
        raise ValueError("Unpublished build")
    if get(f"https://github.com/{REPO}/releases/download/v{version}/latest.json")["version"] != version:
        raise ValueError("Release publication is incomplete")
    return version, sha


def target():
    arch = {"aarch64": "arm64", "arm64": "arm64", "x86_64": "x64"}.get(platform.machine(), "unsupported")
    return f"{sys.platform}-{arch}"


def runtime():
    key = target()
    root = ROOT / NODE
    if not (root / "bin/node").exists():
        with tempfile.TemporaryDirectory(dir=ROOT) as tmp:
            archive = Path(tmp) / "node.tar.gz"
            run("curl", "-fsSL", "--proto", "=https", "--max-time", "300",
                f"https://nodejs.org/dist/{NODE}/node-{NODE}-{key}.tar.gz", "-o", archive)
            if hashlib.sha256(archive.read_bytes()).hexdigest() != DIGESTS[key]:
                raise ValueError("Node download failed verification")
            run("tar", "xzf", archive, "-C", tmp)
            (Path(tmp) / f"node-{NODE}-{key}").rename(root)
    os.environ["PATH"] = str(root / "bin") + ":" + os.environ["PATH"]


def build(version, sha):
    number(version)
    dest = ROOT / version
    if dest.exists():
        if (dest / ".revision").read_text() != sha:
            raise ValueError("Release revision changed")
        return dest
    if shutil.disk_usage(ROOT).free < 5 * 1024**3:
        raise RuntimeError("Free at least 5 GB on this computer and try again.")
    runtime()
    with tempfile.TemporaryDirectory(dir=ROOT, prefix="building-") as tmp:
        tree = Path(tmp)
        def cmd(*args):
            run(*args, cwd=tree)
        cmd("git", "clone", "-q", "--depth=1", "--branch", "v" + version,
            f"https://github.com/{REPO}.git", ".")
        if sp.check_output(["git", "rev-parse", "HEAD"], cwd=tree, text=True).strip() != sha:
            raise ValueError("Release tag verification failed")
        if not (tree / SCRIPT).is_file():
            raise RuntimeError("This release does not include Scarlet Server.")
        cmd(sys.executable, "-m", "py_compile", SCRIPT)
        cmd("node", "apps/desktop/scripts/release-version.mjs", "set", version, "--tag", "v"+version)
        pm = json.loads((tree / "package.json").read_text())["packageManager"]
        if not re.fullmatch(r"pnpm@[0-9]+\.[0-9]+\.[0-9]+", pm):
            raise ValueError("Unknown package manager")
        prefix = ROOT / pm
        if not (prefix / "node_modules/.bin/pnpm").exists():
            cmd("npm", "install", "--ignore-scripts", "--no-audit", "--no-fund", "--prefix", prefix, pm)
        os.environ["PATH"] = str(prefix / "node_modules/.bin") + ":" + os.environ["PATH"]
        # pnpm's script-free bootstrap uses a shell trampoline.
        for args in (["install", "--frozen-lockfile", "--ignore-scripts"], ["build"]):
            cmd("sh", "-c", 'pnpm --filter "@scarlet/server..." "$@"', "pnpm", *args)
        native = Path("apps/desktop/src-tauri/binaries")
        if (CURRENT / native).is_dir():
            shutil.copytree(CURRENT / native, tree / native, dirs_exist_ok=True)
        cmd("node", "apps/desktop/scripts/build-net.mjs")
        cmd("node", "apps/desktop/scripts/build-whisper.mjs")
        arch = "aarch64" if target().endswith("arm64") else "x86_64"
        triple = arch + ("-apple-darwin" if sys.platform == "darwin" else "-unknown-linux-gnu")
        tools = tree / "tools"
        tools.mkdir(exist_ok=True)
        for binary in ("scarlet-net", "whisper-cli"):
            shutil.copy2(tree / native / (binary + "-" + triple), tools / binary)
        if sys.platform == "linux":
            optimized = "whisper-cli-arm64" if arch == "aarch64" else "whisper-cli"
            (tools / "whisper-cpu").mkdir()
            shutil.copy2(tree / native / "whisper-cpu" / optimized, tools / "whisper-cpu/whisper-cli")
            for folder in ("whisper-cuda", "whisper-vulkan"):
                gpu = tree / native / folder / ("whisper-cli-arm64" if arch == "aarch64" else "whisper-cli-x64")
                if gpu.is_file() and gpu.stat().st_size:
                    (tools / folder).mkdir()
                    shutil.copy2(gpu, tools / folder / "whisper-cli")
        cmd("node", "apps/server/scripts/smoke-headless.mjs")
        (tree / ".revision").write_text(sha)
        tree.rename(dest)
    return dest


def api(path, body=None, method=None):
    token = (DATA / "access-token").read_text().strip()
    request = urllib.request.Request(f"http://127.0.0.1:{PORT}/api/{path}",
        data=None if body is None else json.dumps(body).encode(), method=method,
        headers={"Authorization": "Bearer " + token, "Content-Type": "application/json"})
    with urllib.request.urlopen(request, timeout=10) as response:
        return json.load(response)


def wait_ready():
    for _ in range(45):
        try:
            return api("devices")
        except (OSError, ValueError):
            time.sleep(1)
    raise RuntimeError("Scarlet Server did not start. Check the server log.")


def busy():
    try:
        return active_work()
    except sqlite3.Error:
        # If a writer has the library locked, keep running and check again later.
        return True


def copying(job):
    """A copy keeps its worker after a file failed or the editor paused it. Neither goes on by itself."""
    return not job.get("paused") and any(not item.get("done") and not item.get("error") for item in job["items"])


def active_work():
    # Once the other computer is off, a copy or a move waits for it, and goes on from where it was after a restart too.
    near = "IN (SELECT id FROM device_peers WHERE seen > strftime('%s','now','-10 minutes')*1000)"
    checks = {
        # One in the queue starts within moments, or waits for something a restart doesn't take away.
        "tasks": "state IN ('claimed','running')",
        "renders": "state IN ('queued','running')",
        "media": "ingest_pid IS NOT NULL",
        "source_cache_requests": "worker_pid IS NOT NULL",
        "connector_imports": "worker_pid IS NOT NULL",
        "youtube_uploads": "state IN ('queued','rendering','uploading')",
        "url_imports": "worker_pid IS NOT NULL",
        "linked_outgoing": "state IN ('copying','finishing') AND peer " + near,
        "linked_incoming": "state IN ('copying','sealed') AND peer " + near,
        "linked_incoming_sends": "updated > strftime('%s','now','-10 minutes')*1000",
    }
    with contextlib.closing(sqlite3.connect(DATA / "scarlet.db")) as db:
        return (any(db.execute(f"SELECT 1 FROM {table} WHERE {condition} LIMIT 1").fetchone()
                    for table, condition in checks.items()) or
                any(copying(json.loads(job)) for (job,) in db.execute(
                    "SELECT job FROM linked_sends WHERE worker IS NOT NULL AND json_extract(job,'$.destination') " + near)))


def backup():
    tmp = ROOT / "library.new"
    tmp.unlink(missing_ok=True)
    with contextlib.closing(sqlite3.connect(DATA / "scarlet.db")) as db, \
            contextlib.closing(sqlite3.connect(tmp)) as copy:
        db.backup(copy)
        if copy.execute("PRAGMA quick_check").fetchone() != ("ok",):
            raise RuntimeError("Library backup failed")
    tmp.replace(ROOT / "library-before-update.db")

def stop(child):
    if child and child.poll() is None:
        child.terminate()
        try:
            child.wait(timeout=30)
        except sp.TimeoutExpired:
            child.kill()
            child.wait()


def healthy(since, linked):
    def fresh(host):
        stamp = host.get("lastSeenAt")
        return (host.get("online") and stamp and
                datetime.fromisoformat(stamp.replace("Z", "+00:00")).timestamp() >= since)
    return (any(fresh(host) for host in api("hosts")["hosts"]) and
            (not linked or api("devices")["state"] == "on"))


def supervise():
    pending = ROOT / "pending"
    try:
        serve(pending)
    except Exception:
        if pending.exists():
            candidate = json.loads(pending.read_text())["version"]
            if CURRENT.resolve().name == candidate:
                point("current", (ROOT / "previous").resolve(strict=True))
                (ROOT / ("failed-" + candidate)).touch()
            pending.unlink()
        raise


def serve(pending):
    runtime()
    tree = CURRENT.resolve(strict=True)
    version = tree.name
    number(version)
    env = dict(os.environ, SCARLET_MANAGED_SERVER="1", SCARLET_HOST="127.0.0.1",
               SCARLET_HOME=str(ROOT / "host"), SCARLET_BIN_DIR=str(tree / "tools"),
               SCARLET_MCP_CLI=str(tree / "packages/mcp/dist/cli.js"),
               SCARLET_SAMPLE_DIR=str(tree / "samples/first-project"))
    for key in ("SCARLET_HEADLESS", "SCARLET_ENGINE_EMBEDDED", "SCARLET_TOKEN", "SCARLET_SERVER"):
        env.pop(key, None)
    status = DATA / "server-status.json"
    action = DATA / "server-action"
    manual = ROOT / "manual"
    state = {"automatic": not manual.exists(), "phase": "ready"}
    write(status, state)
    engine = host = builder = None
    server = ["node", str(tree / "apps/server/dist/cli.js")]
    agent = ["node", str(tree / "apps/agent/dist/cli.js")]
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
    try:
        engine = sp.Popen(server + ["serve", "--data", str(DATA), "--port", str(PORT)], env=env)
        wait_ready()
        if engine.poll() is not None:
            raise RuntimeError("Engine exited")
        run(*agent, "connect", "--server", f"http://127.0.0.1:{PORT}",
            "--token-file", DATA / "access-token", env=env)
        linked = pending.exists() and json.loads(pending.read_text())["linked"]
        since = time.time()
        host = sp.Popen(agent + ["start"], env=env)
        for _ in range(30):
            time.sleep(1)
            if engine.poll() is not None or host.poll() is not None:
                raise RuntimeError("Startup failed")
            try:
                if healthy(since, linked):
                    break
            except (OSError, ValueError):
                continue
        else:
            raise RuntimeError("Task host is offline")
        pending.unlink(missing_ok=True)
        for entry in ROOT.iterdir():
            if (re.fullmatch(r"\d+\.\d+\.\d+", entry.name) and (entry / ".revision").is_file()
                    and entry not in (tree, (ROOT/"previous").resolve()) and number(entry.name)<number(version)):
                shutil.rmtree(entry)
            elif entry.name.startswith("building-"):  # Cut off when the server last stopped.
                shutil.rmtree(entry, ignore_errors=True)
        next_check = 0
        check = None
        restart = install = missed = False
        staged = None
        while engine.poll() is None and host.poll() is None:
            if action.exists():
                requested = action.read_text()
                if requested:
                    action.unlink()
                    if requested == "automatic":
                        manual.unlink(missing_ok=True)
                        next_check = 0
                    elif requested == "manual":
                        manual.touch()
                    elif requested == "restart":
                        restart = True
                    elif requested == "update":
                        install = True
                        next_check = 0
            automatic = not manual.exists()
            state["automatic"] = automatic
            report = {"version": version, "appVersion": version, "release": True}
            if check:
                report["checked"] = check
            if staged:
                report["ready"] = staged.name
            if state["phase"] == "failed":
                report["error"] = "Server update failed. Check the server log and try again."
            try:
                reply = api("devices/app-update", report, "PUT")
            except (OSError, ValueError):
                time.sleep(3)
                continue
            check = None
            if reply.get("restart") and staged and reply["restart"] == staged.name:
                install = True
            ask = reply.get("check")
            if ask or (not builder and time.monotonic() >= next_check):
                next_check = time.monotonic() + 300
                try:
                    latest, sha = published()
                    available = number(latest) > number(version)
                    if available:
                        state["available"] = latest
                    if ask:
                        check = {"id": ask, "result": "available" if available else "current"}
                    if missed:
                        state["phase"] = "ready"
                        missed = False
                    if not builder and available and (not staged or staged.name != latest):
                        blocked = (ROOT / ("failed-" + latest)).exists()
                        if blocked:
                            state["phase"] = "failed"
                        if install or ((automatic or ask) and not blocked):
                            state["phase"] = "building"
                            builder = sp.Popen([sys.executable, str(tree / SCRIPT), "build", latest, sha])
                            building = ROOT / latest
                    elif not available and not builder:
                        state.pop("available", None)
                        state["phase"] = "ready"
                        install = False
                except Exception as exc:
                    print("Could not check for updates:", type(exc).__name__, flush=True)
                    if not builder and state["phase"] != "failed":
                        state["phase"] = "failed"
                        missed = True
                    if ask:
                        check = {"id": ask, "result": "failed"}
            if builder and builder.poll() is not None:
                if builder.returncode == 0:
                    staged = building
                    state["phase"] = "ready"
                else:
                    state["phase"] = "failed"
                    install = False
                builder = None
            if not builder and (restart or (staged and (automatic or install))):
                state["phase"] = "waiting" if busy() else "restarting"
                write(status, state)
                if state["phase"] == "restarting":
                    time.sleep(3)
                    if busy():
                        continue
                    try:
                        was_linked = api("devices")["state"] == "on"
                    except (OSError, ValueError):
                        continue
                    stop(host)
                    stop(engine)
                    if staged and (automatic or install) and not busy():
                        backup()
                        point("previous", tree)
                        write(pending, {"version": staged.name, "linked": was_linked})
                        point("current", staged)
                    return
            elif state["phase"] in ("waiting", "restarting"):
                state["phase"] = "ready"
            write(status, state)
            time.sleep(3)
        raise RuntimeError("Scarlet process stopped")
    finally:
        for child in (builder, host, engine):
            stop(child)


def register():
    program = [sys.executable, str(CURRENT / SCRIPT), "run"]
    if sys.platform == "darwin":
        plist = Path.home() / "Library/LaunchAgents" / (LABEL + ".plist")
        plist.parent.mkdir(parents=True, exist_ok=True)
        log = str(ROOT / "service.log")
        plist.write_bytes(plistlib.dumps(dict(Label=LABEL, ProgramArguments=program,
            RunAtLoad=True, KeepAlive=True, StandardOutPath=log, StandardErrorPath=log)))
        domain = f"gui/{os.getuid()}"
        run("launchctl", "bootstrap", domain, plist)
    else:
        service = Path.home() / ".config/systemd/user/scarlet-server.service"
        service.parent.mkdir(parents=True, exist_ok=True)
        service.write_text("""[Unit]
Description=Scarlet Server
After=network.target
[Service]
ExecStart=/usr/bin/python3 %h/.local/share/scarlet-server/current/scripts/scarlet-server.py run
Restart=always
RestartSec=5
TimeoutStopSec=100
UMask=0077
[Install]
WantedBy=default.target
""")
        run("systemctl", "--user", "daemon-reload")
        # A per-user service needs lingering to stay up after the last SSH logout.
        if sp.run(["loginctl", "--no-ask-password", "enable-linger"], stdin=sp.DEVNULL).returncode:
            raise RuntimeError("Run loginctl enable-linger on the server, then try again.")
        run("systemctl", "--user", "enable", "--now", "scarlet-server.service")


def install(as_json):
    if os.getuid() == 0:
        raise RuntimeError("Use your regular account instead of root.")
    if sys.version_info < (3, 9) or target() not in DIGESTS:
        raise RuntimeError("Use Python 3.9 or newer on macOS or Linux (x64 or ARM64).")
    missing = [tool for tool in ("git", "curl", "cmake", "make", "c++", "ffmpeg", "ffprobe") if not shutil.which(tool)]
    if missing:
        hint = "brew install cmake ffmpeg" if sys.platform == "darwin" else "sudo apt install git curl cmake build-essential ffmpeg"
        raise RuntimeError("Missing " + ", ".join(missing) + ". Run " + hint + " and try again.")
    if not CURRENT.exists():
        version, sha = published()
        with open(ROOT / "install.log", "w") as log:
            out, err = os.dup(1), os.dup(2)
            try:
                os.dup2(log.fileno(), 1)
                os.dup2(log.fileno(), 2)
                point("current", build(version, sha))
            except sp.CalledProcessError:
                raise RuntimeError("Build failed. See ~/.local/share/scarlet-server/install.log.")
            finally:
                os.dup2(out, 1)
                os.dup2(err, 2)
                os.close(out)
                os.close(err)
    if sys.platform == "darwin":
        running = sp.run(["launchctl", "print", f"gui/{os.getuid()}/{LABEL}"], stdout=sp.DEVNULL).returncode == 0
    else:
        running = sp.run(["systemctl", "--user", "is-active", "--quiet", "scarlet-server"]).returncode == 0
    if not running:
        register()
    view = wait_ready()
    if not view.get("device", {}).get("managedServer"):
        raise RuntimeError("Another application is using the server port.")
    if view["state"] != "on":
        view = api("devices/sign-in", {})
    result = {"id": view["device"]["id"], "name": view["device"]["name"]}
    if view.get("authURL"):
        result["authURL"] = view["authURL"]
        print("Open this link on your desktop and sign in to the same Tailscale account:", file=sys.stderr)
    elif view["state"] != "on":
        raise RuntimeError("Sign-in is not ready. Run the installer again to reconnect.")
    print(json.dumps(result) if as_json else result.get("authURL", "Connected: " + result["name"]))


def main(args):
    os.umask(0o077)
    path = [str(Path.home()/".local/bin"), "/opt/homebrew/bin",
            "/usr/local/bin", "/usr/bin", "/bin", os.environ["PATH"]]
    if sys.platform == "linux":
        # Homebrew, mise, asdf and Nix: a service isn't given the shell's own PATH. Last, so a tool found elsewhere
        # stays the one that runs.
        path += ["/home/linuxbrew/.linuxbrew/bin", "/nix/var/nix/profiles/default/bin"]
        path += [str(Path.home()/folder) for folder in
                 (".linuxbrew/bin", ".local/share/mise/shims", ".asdf/shims", ".nix-profile/bin")]
    os.environ["PATH"] = ":".join(path)
    DATA.mkdir(parents=True, exist_ok=True)
    os.chdir(ROOT)
    if len(args) == 3 and args[0] == "build":
        build(args[1], args[2])
        return
    if args not in (["run"], ["install"], ["install", "--json"]):
        raise ValueError("Usage: scarlet-server.py install")
    with open(ROOT / (args[0] + ".lock"), "a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            if args == ["run"]:
                raise
            raise RuntimeError("Another installation is already running. Wait for it to finish.")
        if args == ["run"]:
            supervise()
        else:
            install("--json" in args)


if __name__ == "__main__":
    try:
        main(sys.argv[1:])
    except RuntimeError as error:
        sys.exit("SCARLET_SETUP: " + str(error))
