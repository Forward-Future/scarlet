import { rmSync } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import JSON5 from "json5";
import { privateDirectory, writePrivateFile } from "../private-files.js";
import { workspaceEnv } from "./types.js";

// The bridge starts in a writable task folder. Never load relative provider or sign-in paths from there.
function absolute(path: string | undefined) { return path && isAbsolute(path) ? path : undefined; }

export function openCodeAuthFile(home: string) { return join(home, "data", "opencode", "auth.json"); }

/**
 * Remove this run's copied sign-in before any other run sharing the home can start. Synchronous so no
 * interleaving run can recreate the file mid-removal. Never fails the run that is already exiting.
 */
export function removeCopiedAuth(home: string, log?: (msg: string) => void) {
  const file = openCodeAuthFile(home);
  for (let attempt = 0; attempt < 3; attempt++) {
    try { rmSync(file, { force: true }); return; } catch (err) {
      if (attempt === 2) log?.(`could not remove the copied OpenCode sign-in: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

/** Keep local endpoints and model preferences, never personal instructions, plugins, agents or permission rules. */
async function modelSettings(base: NodeJS.ProcessEnv, userHome: string) {
  const config = join(absolute(base.XDG_CONFIG_HOME) || join(userHome, ".config"), "opencode");
  const selected: Record<string, unknown> = {};
  const merge = (content: string) => {
    try {
      const settings = JSON5.parse<Record<string, unknown>>(content);
      for (const key of ["model", "small_model", "provider", "enabled_providers", "disabled_providers"]) {
        if (Object.hasOwn(settings, key)) selected[key] = settings[key];
      }
    } catch {
      // Never leak a malformed provider setting (which may contain a key) into detection or task logs.
      throw new Error("OpenCode couldn’t read the provider settings. Check the OpenCode configuration and refresh models.");
    }
  };
  for (const file of [join(config, "opencode.json"), join(config, "opencode.jsonc"), absolute(base.OPENCODE_CONFIG)]) {
    if (!file) continue;
    const content = await readFile(file, "utf8").catch(err => {
      if (err.code !== "ENOENT") throw new Error("OpenCode couldn’t read the provider settings.");
      return "";
    });
    if (content) merge(content);
  }
  if (base.OPENCODE_CONFIG_CONTENT) merge(base.OPENCODE_CONFIG_CONTENT);
  return selected;
}

/**
 * OpenCode reads its credentials from the host, but its session database, instructions, MCP servers, plugins and
 * configuration belong to this task alone. Credentials reach the child only via env vars and this private auth file
 * inside the isolated home — never the task folder or command arguments; the file is removed when OpenCode exits
 * and on the next spawn after a sign-out. OpenCode does not sandbox its shell. Only the task-scoped Scarlet MCP server
 * can run tools, even on a full edit.
 */
export async function openCodeEnv(base: NodeJS.ProcessEnv, home: string): Promise<NodeJS.ProcessEnv> {
  await privateDirectory(home);
  const env = workspaceEnv(base, undefined);
  const userHome = base.HOME || base.USERPROFILE || homedir();
  const settings = await modelSettings(base, userHome);
  const data = absolute(base.XDG_DATA_HOME) || join(userHome, ".local", "share");
  const auth = base.OPENCODE_AUTH_CONTENT || await readFile(join(data, "opencode", "auth.json"), "utf8").catch(err => {
    if (err.code !== "ENOENT") throw new Error("OpenCode couldn’t read its saved sign-in. Run opencode auth login and refresh models.");
    return "";
  });
  if (auth) await writePrivateFile(openCodeAuthFile(home), auth);
  else await rm(openCodeAuthFile(home), { force: true });
  for (const k of Object.keys(env)) if (/^(?:OPENCODE_|XDG_|HOME$|USERPROFILE$)/i.test(k)) delete env[k];
  return {
    ...env,
    HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: join(home, "config"), XDG_DATA_HOME: join(home, "data"),
    XDG_STATE_HOME: join(home, "state"), XDG_CACHE_HOME: join(home, "cache"),
    ...(auth && { OPENCODE_AUTH_CONTENT: auth }),
    OPENCODE_DISABLE_PROJECT_CONFIG: "1",
    OPENCODE_DISABLE_CLAUDE_CODE: "1",
    OPENCODE_DISABLE_EXTERNAL_SKILLS: "1",
    OPENCODE_DISABLE_AUTOUPDATE: "1",
    OPENCODE_CONFIG_CONTENT: JSON.stringify({ ...settings, share: "disabled", permission: { "*": "deny", "scarlet_*": "allow" } }),
  };
}
