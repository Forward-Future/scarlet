import { execFile } from "node:child_process";
import { tmpdir } from "node:os";
import { mkdtemp, statfs, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { z } from "zod/v3";
import { removeTemporary } from "@scarlet/render";
import { serverInstallCommand } from "@scarlet/shared";
import type { Ctx } from "../context.js";
import { conflict, notFound } from "../errors.js";
import { SCARLET_VERSION } from "../telemetry/config.js";

export const InstallHost = z.object({
  host: z.string().trim().max(254).regex(/^(?:[a-zA-Z0-9_][\w.-]*@)?[a-zA-Z0-9][a-zA-Z0-9.-]*$/),
}).strict();

const InstallResult = z.object({
  id: z.string().uuid(), name: z.string().max(100),
  authURL: z.string().regex(/^https:\/\/login\.tailscale\.com\/a\/[a-zA-Z0-9_-]+$/).optional(),
});

export async function installServer(host: string, keys: string[] = []) {
  const ssh = process.platform === "win32" ? join(process.env.SystemRoot ?? "C:\\Windows", "System32", "OpenSSH", "ssh.exe") : "/usr/bin/ssh";
  const target = InstallHost.parse({ host }).host;
  let directory: string | undefined;
  try {
    const trust: string[] = [];
    // Tailscale SSH publishes the selected machine's keys through the signed-in client.
    // With ordinary OpenSSH, keep using the existing known_hosts and SSH configuration.
    if (keys.length) {
      const ip = target.split("@")[1];
      const lines = keys.map(key => {
        if (!/^[a-zA-Z0-9@.-]+ [a-zA-Z0-9+/]+=*$/.test(key)) throw new Error("Invalid host key");
        return ip + " " + key;
      });
      directory = await mkdtemp(join(tmpdir(), "scarlet-ssh-"));
      const file = join(directory, "known_hosts");
      await writeFile(file, lines.join("\n") + "\n", { mode: 0o600 });
      trust.push('-oUserKnownHostsFile="' + file.replaceAll("\\", "/") + '"', "-oGlobalKnownHostsFile=none", "-oUpdateHostKeys=no");
    }
    // The target is one argument. No remote shell text comes from the window.
    const { stdout } = await promisify(execFile)(ssh, [
      "-T", ...trust, "-oBatchMode=yes", "-oStrictHostKeyChecking=yes", "-oConnectTimeout=12",
      "-oClearAllForwardings=yes", "-oForwardAgent=no", "-oForwardX11=no", "--", target, serverInstallCommand(SCARLET_VERSION) + " --json",
    ], { windowsHide: true, timeout: 30 * 60_000, maxBuffer: 256 * 1024, encoding: "utf8" });
    const line = stdout.trim().split("\n").at(-1);
    return InstallResult.parse(JSON.parse(line ?? ""));
  } catch (error) {
    const { code, stderr } = error as { code?: string | number; stderr?: string };
    const hint = stderr?.match(/SCARLET_SETUP: ([^\r\n]{1,240})/);
    throw conflict("setup_failed", code === 255 || code === "ENOENT"
      ? "Couldn’t connect. Check that SSH works without a password in your terminal, or use the install command."
      : hint?.[1] ?? "Couldn’t finish setup. Run the install command on that computer to see what it needs.");
  } finally {
    if (directory) await removeTemporary(directory);
  }
}

export const ServerAction = z.enum(["restart", "automatic", "manual", "update"]);
const Supervisor = z.object({
  automatic: z.boolean(), phase: z.enum(["ready", "checking", "building", "waiting", "failed", "restarting"]),
  available: z.string().max(40).optional(),
});
export const ServerStatus = Supervisor.extend({
  version: z.string().max(40), free: z.number().nonnegative(), tasks: z.number().int().nonnegative(),
  renders: z.number().int().nonnegative(), transcription: z.boolean(),
});

export async function serverControl(ctx: Ctx, action?: z.infer<typeof ServerAction>) {
  if (!ctx.options.managedServer) throw notFound("Scarlet Server");
  const root = ctx.paths.root;
  const state = Supervisor.parse(JSON.parse(await readFile(join(root, "server-status.json"), "utf8")));
  const disk = await statfs(root);
  const count = (sql: string) => (ctx.db.prepare(sql).get() as { n: number }).n;
  const status = ServerStatus.parse({
    ...state, version: SCARLET_VERSION, free: disk.bavail * disk.bsize,
    tasks: count("SELECT count(*) n FROM tasks WHERE state IN ('queued','claimed','running')"),
    renders: count("SELECT count(*) n FROM renders WHERE state IN ('queued','running')"),
    transcription: ctx.settings().transcription.provider !== "none",
  });
  if (action) {
    // Exactly one pending action. The supervisor checks for work again before a restart.
    try { await writeFile(join(root, "server-action"), action, { flag: "wx", mode: 0o600 }); }
    catch { throw conflict("server_pending", "Scarlet Server is still handling the last request. Try again in a moment."); }
  }
  return status;
}
