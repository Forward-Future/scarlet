import { execFile } from "node:child_process";
import { chmod, link, mkdtemp, rm, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { homedir, hostname, tmpdir } from "node:os";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { configPath, loadConfig, requireConfig, sameServer, saveConfig, saveHostId, scarletHome, workRoot } from "./config.js";
import { main } from "./cli.js";
import { windowsAclShell } from "./private-files.js";

afterEach(() => vi.unstubAllEnvs());

// Reading and writing the private config starts a separate ACL process on Windows.
const configFileTimeout = process.platform === "win32" ? 30_000 : undefined;

/** Who can open a file: its permission bits on POSIX, and on Windows each access rule on it, as in run.test.ts. */
const OWNER_ONLY = process.platform === "win32" ? ["current-user:FullControl:Allow"] : ["0600"];
async function whoCanOpen(path: string): Promise<string[]> {
  if (process.platform !== "win32") return [((await stat(path)).mode & 0o777).toString(8).padStart(4, "0")];
  const script = [
    "$ErrorActionPreference='Stop'",
    "$me=[System.Security.Principal.WindowsIdentity]::GetCurrent().User",
    "$acl=[System.IO.File]::GetAccessControl($env:SCARLET_CHECKED_FILE)",
    "$acl.GetAccessRules($true,$true,[System.Security.Principal.SecurityIdentifier]) | ForEach-Object {" +
      " $who = if ($_.IdentityReference -eq $me) { 'current-user' } else { $_.IdentityReference.Value };" +
      " $who + ':' + $_.FileSystemRights + ':' + $_.AccessControlType }",
  ].join(";");
  const shell = windowsAclShell();
  const { stdout } = await promisify(execFile)(shell.executable, ["-NoProfile", "-NonInteractive", "-Command", script], {
    windowsHide: true, env: { ...shell.env, SCARLET_CHECKED_FILE: path },
  });
  return stdout.split(/\r?\n/).filter(Boolean);
}

it("replaces old broad permissions and drops credentials on a destination change", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-config-"));
  const env = { SCARLET_HOME: dir };
  try {
    await writeFile(configPath(env), "{}", { mode: 0o644 });
    if (process.platform !== "win32") await chmod(dir, 0o755);
    await saveConfig({ server: "http://localhost:4000", token: "test-key", hostId: "h1" }, env);
    if (process.platform !== "win32") {
      expect((await stat(dir)).mode & 0o777).toBe(0o700);
      expect((await stat(configPath(env))).mode & 0o777).toBe(0o600);
    }
    expect(await loadConfig({ ...env, SCARLET_SERVER: "http://localhost:4000/" })).toMatchObject({ token: "test-key" });
    expect(await loadConfig({ ...env, SCARLET_SERVER: "http://localhost:4001" })).toMatchObject({ token: undefined, hostId: undefined });
    await writeFile(join(dir, "access-token"), "dummy-unrelated-token");
    vi.stubEnv("SCARLET_HOME", dir);
    vi.stubEnv("SCARLET_TOKEN", "another-destination-only");
    vi.stubEnv("SCARLET_SERVER", "");
    const network = vi.spyOn(globalThis, "fetch");
    try {
      await expect(main(["connect", "--server", "http://localhost:4001", "--data", dir])).rejects.toThrow("--token");
      if (!process.stdin.isTTY) await expect(main(["connect", "--server", "http://localhost:4001"])).rejects.toThrow("--token");
      expect(network).not.toHaveBeenCalled();
    } finally {
      network.mockRestore();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, configFileTimeout);

describe("config", () => {
  async function home(): Promise<NodeJS.ProcessEnv> {
    const dir = await mkdtemp(join(tmpdir(), "scarlet-config-"));
    onTestFinished(() => rm(dir, { recursive: true, force: true }));
    return { SCARLET_HOME: dir };
  }

  it("sameServer compares engines by address, not by how the URL was typed", () => {
    expect(sameServer("http://localhost:4000", "http://LOCALHOST:4000///")).toBe(true);
    expect(sameServer("http://example.com:80/", "http://example.com")).toBe(true);
    expect(sameServer("http://localhost:4000", "http://localhost:4001")).toBe(false);
    expect(sameServer("http://localhost:4000", "https://localhost:4000")).toBe(false);
    expect(sameServer("http://localhost:4000/team-a", "http://localhost:4000/team-b")).toBe(false);
    expect(sameServer(undefined, "http://localhost:4000")).toBe(false);
    expect(sameServer("http://localhost:4000", "")).toBe(false);
  });

  it("keeps everything under SCARLET_HOME, or ~/.scarlet without it", () => {
    expect(scarletHome({})).toBe(join(homedir(), ".scarlet"));
    expect(configPath({ SCARLET_HOME: "/srv/scarlet" })).toBe(join("/srv/scarlet", "agent.json"));
    expect(workRoot({ SCARLET_HOME: "/srv/scarlet" })).toBe(join("/srv/scarlet", "work"));
  });

  it("requireConfig says which of server and token is missing, and names the host after the machine", () => {
    expect(() => requireConfig({})).toThrow("No server configured. Run `scarlet-agent connect --server URL` or set SCARLET_SERVER.");
    expect(() => requireConfig({ server: "http://localhost:4000" })).toThrow("No token configured. Run `scarlet-agent connect` or set SCARLET_TOKEN.");
    expect(requireConfig({ server: "http://localhost:4000", token: "t", maxParallel: 2 })).toEqual({ server: "http://localhost:4000", token: "t", maxParallel: 2, name: hostname() });
    expect(requireConfig({ server: "http://localhost:4000", token: "t", name: "edit-bay" }).name).toBe("edit-bay");
  });

  it("loads from the environment alone when there is no file, and lets the environment's token win over the file's", async () => {
    const env = await home();
    expect(await loadConfig(env)).toEqual({});
    expect(await loadConfig({ ...env, SCARLET_SERVER: "http://localhost:4000", SCARLET_TOKEN: "env-token" })).toEqual({ server: "http://localhost:4000", token: "env-token", hostId: undefined });
    await saveConfig({ server: "http://localhost:4000", token: "file-token", hostId: "h1", stallMinutes: 5 }, env);
    expect(await loadConfig(env)).toEqual({ server: "http://localhost:4000", token: "file-token", hostId: "h1", stallMinutes: 5 });
    expect(await loadConfig({ ...env, SCARLET_TOKEN: "env-token" })).toMatchObject({ token: "env-token", hostId: "h1" });
  }, configFileTimeout);

  it("saves a new host id beside the file's own settings, never with an address or token from the environment", async () => {
    const env = await home();
    const paired = { server: "http://localhost:4000", token: "file-token", hostId: "h1", stallMinutes: 5 };
    await saveConfig(paired, env);
    const launched = async (over: NodeJS.ProcessEnv) => ({ ...requireConfig(await loadConfig({ ...env, ...over })), hostId: "h2" });
    await saveHostId(await launched({ SCARLET_SERVER: "http://localhost:4001", SCARLET_TOKEN: "env-token" }), env);
    expect(await loadConfig(env)).toEqual(paired);
    await saveHostId(await launched({ SCARLET_SERVER: "http://localhost:4000/", SCARLET_TOKEN: "env-token" }), env);
    expect(await loadConfig(env)).toEqual({ ...paired, hostId: "h2", name: hostname() });
  }, configFileTimeout);

  it("pairs with the first engine it is launched with when none is saved yet", async () => {
    const env = await home();
    // A token by itself belongs to no engine, so it doesn't go with this one.
    await saveConfig({ token: "leftover-token", stallMinutes: 5 }, env);
    const launched = requireConfig(await loadConfig({ ...env, SCARLET_SERVER: "http://localhost:4000", SCARLET_TOKEN: "env-token" }));
    await saveHostId({ ...launched, hostId: "h1" }, env);
    expect(await loadConfig(env)).toEqual({ server: "http://localhost:4000", token: "env-token", hostId: "h1", name: hostname(), stallMinutes: 5 });
  }, configFileTimeout);

  it("closes a config file others could read as it loads it", async () => {
    const env = await home();
    await writeFile(configPath(env), JSON.stringify({ server: "http://localhost:4000", token: "t" }), { mode: 0o644 });
    if (process.platform === "win32") {
      // A rule on the file itself, which a new access list on its folder leaves in place.
      await promisify(execFile)("icacls", [configPath(env), "/grant", "*S-1-1-0:R"], { windowsHide: true });
      expect(await whoCanOpen(configPath(env))).toContainEqual(expect.stringMatching(/^S-1-1-0:.*:Allow$/));
    } else {
      await chmod(configPath(env), 0o644);
    }
    expect(await loadConfig(env)).toMatchObject({ token: "t" });
    expect(await whoCanOpen(configPath(env))).toEqual(OWNER_ONLY);
  }, configFileTimeout);

  it("refuses a config that has a second name, so the token is never shared with another file", async () => {
    const env = await home();
    await saveConfig({ server: "http://localhost:4000", token: "t" }, env);
    await link(configPath(env), join(env.SCARLET_HOME!, "copy.json"));
    await expect(loadConfig(env)).rejects.toThrow("Expected a private agent config file");
    await rm(join(env.SCARLET_HOME!, "copy.json"));
    expect(await loadConfig(env)).toMatchObject({ token: "t" });
  }, configFileTimeout);

  it("refuses a config that is a link, so the token is never read from another file", async (ctx) => {
    const real = await home();
    await saveConfig({ server: "http://localhost:4000", token: "t" }, real);
    const linked = await home();
    // Windows lets only an elevated account, or one in Developer Mode, make a symbolic link.
    const made = await symlink(configPath(real), configPath(linked)).then(() => true, (err: NodeJS.ErrnoException) => {
      if (process.platform === "win32" && err.code === "EPERM") return false;
      throw err;
    });
    if (!made) ctx.skip();
    await expect(loadConfig(linked)).rejects.toThrow(process.platform === "win32" ? "Expected a private agent config file" : /ELOOP|EMLINK/);
  }, configFileTimeout);
});
