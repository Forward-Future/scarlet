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
import select
import shutil
import signal
import sqlite3
import subprocess as sp
import sys
import tempfile
import threading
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

PROVIDERS = ("claude", "codex", "gemini")
PROVIDER_BINARIES = {"claude": "claude", "codex": "codex", "gemini": "agy"}
NPM_PACKAGES = {"claude": "@anthropic-ai/claude-code", "codex": "@openai/codex"}
NPM_REGISTRY = "https://registry.npmjs.org"
AGY_MANIFESTS = "https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests"
CODEX_INSTALLER_REL = "apps/desktop/src-tauri/installers/codex.sh"
CODEX_INSTALLER_SHA256 = "b698d8eb50c0fbe0214ea57b5bf2af439054108404c6d2b872989db02f4bd574"
EXTRA_CLAUDE_PROVIDERS = frozenset({"ollama", "lmstudio", "openrouter", "custom"})
PROVIDER_CHECK_EVERY = 6 * 60 * 60
PROVIDER_RETRY_EVERY = 30 * 60
PROVIDER_FORCE_COOLDOWN = 30
PROVIDER_RESULT_TTL = 5 * 60
PROVIDER_UPDATE_TIMEOUT = 45 * 60
SEMVER_RE = re.compile(r"^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$")
VERSION_RE = re.compile(r"(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)")


def parse_semver(value):
    match = SEMVER_RE.fullmatch(value or "")
    if not match:
        return None
    core = match.groups()[:3]
    if any(len(part) > 1 and part.startswith("0") for part in core):
        return None
    pre = match.group(4).split(".") if match.group(4) else []
    if any(not part or (part.isdigit() and len(part) > 1 and part.startswith("0")) for part in pre):
        return None
    return tuple(int(part) for part in core), pre


def compare_semver(left, right):
    a, b = parse_semver(left), parse_semver(right)
    if a is None or b is None:
        return None
    if a[0] != b[0]:
        return -1 if a[0] < b[0] else 1
    pa, pb = a[1], b[1]
    if not pa and not pb:
        return 0
    if not pa:
        return 1
    if not pb:
        return -1
    for i in range(max(len(pa), len(pb))):
        if i >= len(pa):
            return -1
        if i >= len(pb):
            return 1
        la, rb = pa[i], pb[i]
        if la == rb:
            continue
        if la.isdigit() and rb.isdigit():
            return -1 if int(la) < int(rb) else 1
        if la.isdigit() != rb.isdigit():
            return -1 if la.isdigit() else 1
        return -1 if la < rb else 1
    return 0


def is_semver_newer(latest, installed):
    return compare_semver(latest, installed) == 1


def is_semver_at_least(installed, target):
    if installed == target:
        return True
    cmp = compare_semver(installed, target)
    return cmp is not None and cmp >= 0


def _truncate_utf16(value, limit=500):
    out, units = [], 0
    for ch in value:
        size = 2 if ord(ch) > 0xFFFF else 1
        if units + size > limit:
            break
        out.append(ch)
        units += size
    return "".join(out)


def _valid_version(value):
    if not isinstance(value, str) or not value:
        return None
    return value if sum(2 if ord(ch) > 0xFFFF else 1 for ch in value) <= 64 else None


def _npm_prefix(binary, package):
    binary = Path(binary)
    pkg_parts = tuple(package.split("/"))
    if (binary.parent / "node_modules" / Path(*pkg_parts) / "package.json").is_file():
        return binary.parent
    try:
        real = binary.resolve(strict=True)
    except OSError:
        return None
    suffix = ("node_modules",) + pkg_parts
    for ancestor in real.parents:
        if len(ancestor.parts) >= len(suffix) and ancestor.parts[-len(suffix):] == suffix:
            node_modules = ancestor.parents[len(pkg_parts) - 1]
            lib = node_modules.parent
            if lib.name == "lib":
                return lib.parent
    return None


def _codex_home_from_release_binary(path):
    if path.name.lower() not in ("codex", "codex.exe"):
        return None
    d = path.parent
    release_dir = d.parent if d.name.lower() == "bin" else d
    if not release_dir.name or release_dir.name.lower() == "releases":
        return None
    releases = release_dir.parent
    standalone = releases.parent
    packages = standalone.parent
    if (releases.name.lower(), standalone.name.lower(), packages.name.lower()) != ("releases", "standalone", "packages"):
        return None
    home = packages.parent
    return home if str(home) else None


def detect_provider_updater(provider, binary):
    binary = Path(binary)
    if provider in ("claude", "gemini"):
        return ("self", {})
    if provider != "codex":
        return None
    prefix = _npm_prefix(binary, NPM_PACKAGES["codex"])
    if prefix is not None:
        return ("npm", {"prefix": str(prefix)})
    try:
        real = binary.resolve(strict=True)
    except OSError:
        return None
    if not real.name.lower().startswith("codex"):
        return None
    if "Cellar" in real.parts or "Caskroom" in real.parts:
        return ("homebrew", {})
    if _codex_home_from_release_binary(binary) is not None:
        return None
    codex_home = _codex_home_from_release_binary(real)
    if codex_home is None:
        return None
    parent = binary.parent
    standalone_root = codex_home / "packages" / "standalone"
    parts = [part.lower() for part in parent.parts]
    inside = any(parts[i] == "packages" and parts[i + 1] == "standalone" for i in range(len(parts) - 1))
    try:
        parent.relative_to(standalone_root)
        inside = True
    except ValueError:
        pass
    return ("standalone", {"codex_home": str(codex_home), "install_dir": None if inside else str(parent)})


def _package_manager_key(provider, binary, kind):
    if kind == "npm":
        return "npm"
    if kind == "homebrew":
        return "brew"
    if kind == "self":
        if provider in NPM_PACKAGES and _npm_prefix(binary, NPM_PACKAGES[provider]) is not None:
            return "npm"
        try:
            real = Path(binary).resolve(strict=True)
            if "Cellar" in real.parts or "Caskroom" in real.parts:
                return "brew"
        except OSError:
            pass
    return None


def _fetch_latest_provider(provider):
    if provider in NPM_PACKAGES:
        url = f"{NPM_REGISTRY}/{NPM_PACKAGES[provider]}/latest"
    elif provider == "gemini":
        os_name = {"darwin": "darwin", "linux": "linux"}.get(sys.platform)
        arch = {"aarch64": "arm64", "arm64": "arm64", "x86_64": "amd64"}.get(platform.machine())
        if not os_name or not arch:
            return None
        url = f"{AGY_MANIFESTS}/{os_name}_{arch}.json"
    else:
        return None
    try:
        with urllib.request.urlopen(url, timeout=15) as response:
            version = str(json.load(response).get("version") or "").strip()
        return version if parse_semver(version) is not None else None
    except (OSError, ValueError, TypeError):
        return None


def _read_cli_version(binary):
    try:
        env = dict(os.environ, AGY_CLI_DISABLE_AUTO_UPDATE="1", DISABLE_TELEMETRY="1")
        out = sp.run([binary, "--version"], stdin=sp.DEVNULL, capture_output=True, text=True, timeout=10, env=env)
        match = VERSION_RE.search((out.stdout or "") + "\n" + (out.stderr or ""))
        return match.group(1) if match else None
    except (OSError, sp.SubprocessError):
        return None


def _local_busy_providers():
    busy = set()
    try:
        with contextlib.closing(sqlite3.connect(DATA / "scarlet.db")) as db:
            for (agent,) in db.execute("SELECT DISTINCT agent FROM tasks WHERE state IN ('claimed','running')"):
                busy.add("claude" if agent in EXTRA_CLAUDE_PROVIDERS else agent)
    except sqlite3.Error:
        return set(PROVIDERS)
    return busy


def _read_supervisor_token(read_fd, timeout=5.0):
    chunks = bytearray()
    deadline = time.monotonic() + timeout
    try:
        while True:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                break
            ready, _, _ = select.select([read_fd], [], [], remaining)
            if not ready:
                break
            part = os.read(read_fd, 4096)
            if not part:
                break
            chunks.extend(part)
            if b"\n" in part or len(chunks) >= 8192:
                break
    except OSError:
        return None
    finally:
        try:
            os.close(read_fd)
        except OSError:
            pass
    try:
        line = chunks.decode("utf-8").splitlines()[0]
        token = json.loads(line).get("editorToken")
        return token if isinstance(token, str) and token else None
    except (IndexError, UnicodeDecodeError, ValueError, AttributeError):
        return None


class ProviderUpdater:
    """Report installed provider CLIs to the local engine and run updates asked from same-account computers."""

    def __init__(self, tree, call_api, fetch_latest=_fetch_latest_provider):
        self.tree = Path(tree)
        self.call_api = call_api
        self.fetch_latest = fetch_latest
        self._lock = threading.Lock()
        self._provider_locks = {p: threading.Lock() for p in PROVIDERS}
        self._manager_locks = {"npm": threading.Lock(), "brew": threading.Lock()}
        self._latest = {}
        self._already_tried = {}
        self._updatable_cache = {}
        self._in_flight = {}
        self._finished = {}
        self._seen_ids = {}
        self._busy_shared = set()
        self._installed = []
        self._checking = False
        self._immediate = False

    def has_active(self):
        with self._lock:
            return bool(self._in_flight)

    def consume_immediate(self):
        with self._lock:
            value = self._immediate
            self._immediate = False
            return value

    def _local_agents(self):
        try:
            hosts = (self.call_api("hosts") or {}).get("hosts") or []
        except (OSError, ValueError, AttributeError):
            return []
        for host in hosts:
            if not str(host.get("id") or "").startswith("linked_") and host.get("agents"):
                return host["agents"]
        return []

    def _is_updatable(self, provider, installed, version):
        if not installed:
            return False
        cached = self._updatable_cache.get(provider)
        if cached and cached[0] == installed and cached[1] == version:
            return cached[2]
        binary = shutil.which(PROVIDER_BINARIES[provider])
        ok = bool(binary and detect_provider_updater(provider, binary) is not None)
        self._updatable_cache[provider] = (installed, version, ok)
        return ok

    def _schedule_check(self, providers, force=False):
        now = time.monotonic()
        due = []
        with self._lock:
            if self._checking:
                return
            for provider in providers:
                entry = self._latest.get(provider)
                if entry is None:
                    due.append(provider)
                else:
                    ttl = PROVIDER_FORCE_COOLDOWN if force else (PROVIDER_CHECK_EVERY if entry[1] else PROVIDER_RETRY_EVERY)
                    if now - entry[0] >= ttl:
                        due.append(provider)
            if not due:
                return
            self._checking = True

        def worker():
            try:
                results = {p: self.fetch_latest(p) for p in due}
                stamp = time.monotonic()
                with self._lock:
                    for p, ver in results.items():
                        self._latest[p] = (stamp, ver)
                    self._immediate = True
            finally:
                with self._lock:
                    self._checking = False

        threading.Thread(target=worker, daemon=True).start()

    def build_report(self):
        agents = self._local_agents()
        if not agents:
            return None
        now = time.monotonic()
        by_id = {a.get("id"): a for a in agents if isinstance(a, dict)}
        installed_ids = [p for p in PROVIDERS if (by_id.get(p) or {}).get("installed")]
        updatable = {}
        for provider in PROVIDERS:
            agent = by_id.get(provider) or {}
            inst = bool(agent.get("installed"))
            updatable[provider] = self._is_updatable(provider, inst, agent.get("version"))
        if installed_ids:
            with self._lock:
                self._installed = list(installed_ids)
            self._schedule_check(installed_ids, force=False)
        else:
            with self._lock:
                self._installed = []
        report = {}
        with self._lock:
            for provider in list(self._finished):
                if now - self._finished[provider]["at"] >= PROVIDER_RESULT_TTL:
                    del self._finished[provider]
            for req_id in list(self._seen_ids):
                if now - self._seen_ids[req_id] >= PROVIDER_RESULT_TTL:
                    del self._seen_ids[req_id]
            for provider in PROVIDERS:
                agent = by_id.get(provider) or {}
                inst = bool(agent.get("installed"))
                active_id = self._in_flight.get(provider)
                done = self._finished.get(provider)
                updating = active_id is not None
                agent_ver = agent.get("version")
                done_ver = done and done.get("version")
                if done and done.get("outcome") == "updated" and done_ver and (not agent_ver or is_semver_newer(done_ver, agent_ver)):
                    version = _valid_version(done_ver)
                else:
                    version = _valid_version(agent_ver or done_ver)
                can_update = inst and updatable[provider]
                entry = {"installed": inst, "updatable": can_update}
                if version:
                    entry["version"] = version
                if not updating and can_update and version:
                    latest = (self._latest.get(provider) or (0, None))[1]
                    if latest and is_semver_newer(latest, version) and self._already_tried.get(provider) != latest:
                        entry["latestVersion"] = latest
                if updating:
                    entry["updating"] = True
                if active_id is not None:
                    entry["requestId"] = active_id
                elif done is not None:
                    entry["requestId"] = done["id"]
                    entry["outcome"] = done["outcome"]
                    if done.get("error"):
                        entry["error"] = _truncate_utf16(done["error"], 500)
                report[provider] = entry
        return report

    def handle_reply(self, reply):
        if not isinstance(reply, dict):
            return
        with self._lock:
            self._busy_shared = set(reply.get("busyProviders") or ())
            installed = list(self._installed)
        if reply.get("checkProviders") and installed:
            self._schedule_check(installed, force=True)
        for ask in reply.get("providerUpdates") or ():
            if not isinstance(ask, dict):
                continue
            provider = ask.get("provider")
            req_id = ask.get("id")
            if provider not in PROVIDERS or not isinstance(req_id, str) or not req_id:
                continue
            with self._lock:
                if req_id in self._seen_ids or provider in self._in_flight:
                    continue
                self._seen_ids[req_id] = time.monotonic()
                self._in_flight[provider] = req_id
                self._finished.pop(provider, None)
                self._immediate = True
            threading.Thread(
                target=self._run_update,
                args=(provider, req_id, ask.get("targetVersion")),
                daemon=True,
            ).start()

    def _is_provider_busy(self, provider):
        with self._lock:
            if provider in self._busy_shared:
                return True
        return provider in _local_busy_providers()

    def _execute_updater(self, provider, binary, kind, info):
        env = dict(os.environ, DISABLE_TELEMETRY="1", DISABLE_ERROR_REPORTING="1")
        if provider == "gemini":
            for key in list(env):
                if key.lower() == "agy_cli_disable_auto_update":
                    del env[key]
        if kind == "self":
            return sp.run([binary, "update"], cwd=str(Path.home()), env=env, stdin=sp.DEVNULL,
                          capture_output=True, text=True, timeout=PROVIDER_UPDATE_TIMEOUT)
        if kind == "npm":
            prefix = Path(info["prefix"])
            own_npm = prefix / "bin" / "npm"
            npm = str(own_npm) if own_npm.is_file() else shutil.which("npm")
            if not npm:
                return None, "Updating Codex needs Node.js, which isn’t on this computer anymore."
            env["NPM_CONFIG_PREFIX"] = str(prefix)
            env["npm_config_prefix"] = str(prefix)
            env["PATH"] = f"{prefix / 'bin'}:{env.get('PATH', '')}"
            args = [npm, "install", "--global", f"--registry={NPM_REGISTRY}", "--no-fund", "--no-audit", f"{NPM_PACKAGES[provider]}@latest"]
            return sp.run(args, cwd=str(prefix), env=env, stdin=sp.DEVNULL,
                          capture_output=True, text=True, timeout=PROVIDER_UPDATE_TIMEOUT)
        if kind == "homebrew":
            brew = shutil.which("brew")
            if not brew:
                return None, "Codex came from Homebrew, which Scarlet can’t find. Update it with Homebrew."
            return sp.run([brew, "upgrade", "codex"], cwd=str(Path.home()), env=env, stdin=sp.DEVNULL,
                          capture_output=True, text=True, timeout=PROVIDER_UPDATE_TIMEOUT)
        if kind == "standalone":
            installer = self.tree / CODEX_INSTALLER_REL
            try:
                body = installer.read_bytes()
            except OSError:
                return None, "Scarlet’s copy of the Codex installer is missing. Reinstall Scarlet and try again."
            if hashlib.sha256(body).hexdigest() != CODEX_INSTALLER_SHA256:
                return None, "Scarlet’s copy of the Codex installer failed its safety check. Reinstall Scarlet and try again."
            env["CODEX_NON_INTERACTIVE"] = "1"
            env["CODEX_HOME"] = info["codex_home"]
            if info.get("install_dir"):
                env["CODEX_INSTALL_DIR"] = info["install_dir"]
            shell = shutil.which("bash") or "/bin/sh"
            return sp.run([shell, "-s"], cwd=str(Path.home()), env=env, input=body.decode("utf-8"),
                          capture_output=True, text=True, timeout=PROVIDER_UPDATE_TIMEOUT)
        return None, "Scarlet can’t update this copy. Update it the way you installed it."

    def _finish(self, provider, req_id, outcome, version=None, error=None):
        with self._lock:
            if self._in_flight.get(provider) == req_id:
                del self._in_flight[provider]
            self._finished[provider] = {
                "id": req_id, "outcome": outcome, "version": version,
                "error": error, "at": time.monotonic(),
            }
            self._immediate = True

    def _wait_for_host_refresh(self, provider, expected_version):
        try:
            self.call_api("hosts/refresh", {"local": True, "peers": False}, "POST")
        except (OSError, ValueError):
            return
        if not expected_version:
            return
        for _ in range(20):
            for agent in self._local_agents():
                if agent.get("id") == provider and agent.get("version") == expected_version:
                    return
            time.sleep(1)

    def _run_update(self, provider, req_id, target_version):
        lock = self._provider_locks[provider]
        if not lock.acquire(blocking=False):
            self._finish(provider, req_id, "failed", error="Scarlet is already updating it.")
            return
        try:
            binary = shutil.which(PROVIDER_BINARIES[provider])
            if not binary:
                self._finish(provider, req_id, "not_installed")
                return
            before = _read_cli_version(binary)
            with self._lock:
                latest = (self._latest.get(provider) or (0, None))[1]
            has_offer = bool(latest and before and is_semver_newer(latest, before) and self._already_tried.get(provider) != latest)
            if not has_offer and target_version and before and is_semver_at_least(before, target_version):
                self._finish(provider, req_id, "current", version=before)
                return
            detected = detect_provider_updater(provider, binary)
            if detected is None:
                self._finish(provider, req_id, "failed", version=before,
                             error="Scarlet can’t update this copy. Update it the way you installed it.")
                return
            kind, info = detected
            mgr_key = _package_manager_key(provider, binary, kind)
            mgr_ctx = self._manager_locks[mgr_key] if mgr_key else contextlib.nullcontext()
            with mgr_ctx:
                if self._is_provider_busy(provider):
                    self._finish(provider, req_id, "failed", version=before,
                                 error="Scarlet is editing with it right now. Update it once that edit is done.")
                    return
                print(f"Updating {provider} ({kind})", flush=True)
                try:
                    result = self._execute_updater(provider, binary, kind, info)
                except sp.TimeoutExpired:
                    self._finish(provider, req_id, "failed", version=before,
                                 error="The update didn’t finish. Check your connection and try again.")
                    return
                except OSError:
                    self._finish(provider, req_id, "failed", version=before, error="The update couldn’t start. Try again.")
                    return
                if isinstance(result, tuple):
                    self._finish(provider, req_id, "failed", version=before, error=result[1])
                    return
                if result.returncode != 0:
                    stderr = (result.stderr or "").strip()
                    if stderr:
                        print(f"{provider} update failed (exit {result.returncode}): {stderr.splitlines()[-1][:200]}", flush=True)
                    stderr_lower = stderr.lower()
                    msg = ("Another update is already running. Try again in a moment."
                           if "update already in progress" in stderr_lower or "update is already in progress" in stderr_lower
                           else "The update didn’t finish. Check your connection and try again.")
                    self._finish(provider, req_id, "failed", version=before, error=msg)
                    return
            after = _read_cli_version(binary)
            self._updatable_cache.pop(provider, None)
            self._wait_for_host_refresh(provider, after if after != before else None)
            if after == before:
                with self._lock:
                    cur_latest = (self._latest.get(provider) or (0, None))[1]
                    if cur_latest and after and is_semver_newer(cur_latest, after):
                        self._already_tried[provider] = cur_latest
                self._finish(provider, req_id, "current", version=after)
            else:
                self._schedule_check([provider], force=False)
                self._finish(provider, req_id, "updated", version=after)
        finally:
            lock.release()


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


def api(path, body=None, method=None, token=None):
    token = token or (DATA / "access-token").read_text().strip()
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
        read_fd, write_fd = os.pipe()
        engine_env = dict(env, SCARLET_SUPERVISOR_FD=str(write_fd))
        try:
            engine = sp.Popen(server + ["serve", "--data", str(DATA), "--port", str(PORT)], env=engine_env, pass_fds=(write_fd,))
        finally:
            os.close(write_fd)
        try:
            wait_ready()
            editor_token = _read_supervisor_token(read_fd)
        except Exception:
            try:
                os.close(read_fd)
            except OSError:
                pass
            raise
        if engine.poll() is not None:
            raise RuntimeError("Engine exited")
        supervisor_api = (lambda path, body=None, method=None: api(path, body, method, editor_token)) if editor_token else api
        providers = ProviderUpdater(tree, supervisor_api) if editor_token else None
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
            if providers is not None:
                provider_report = providers.build_report()
                if provider_report is not None:
                    report["providers"] = provider_report
            try:
                reply = supervisor_api("devices/app-update", report, "PUT")
            except (OSError, ValueError):
                time.sleep(3)
                continue
            if providers is not None:
                providers.handle_reply(reply)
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
                updating_providers = providers is not None and providers.has_active()
                state["phase"] = "waiting" if (busy() or updating_providers) else "restarting"
                write(status, state)
                if state["phase"] == "restarting":
                    time.sleep(3)
                    if busy() or (providers is not None and providers.has_active()):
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
            if not (providers is not None and providers.consume_immediate()):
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
