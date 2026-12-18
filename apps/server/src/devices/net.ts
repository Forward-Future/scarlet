import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { statSync } from "node:fs";
import { request } from "node:http";
import { hostname } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { isSea } from "node:sea";
import type { Duplex } from "node:stream";
import { fileURLToPath } from "node:url";
import { z } from "zod/v3";
import { HttpError } from "../errors.js";
import { LINK_PORT } from "./transport.js";

/** A computer discovered by Tailscale, as scarlet-net reports it. */
export const NetPeer = z.object({ id: z.string().min(1), name: z.string(), ips: z.array(z.string()), online: z.boolean(),
  approved: z.boolean().optional(), requiresApproval: z.boolean().optional(),
  /** What it signs in to the account with. Tailscale changes it only when somebody signs in there again. */
  key: z.string().optional(),
  lastSeen: z.string().optional(), os: z.string().optional(),
  route: z.enum(["local", "direct", "relay"]).optional().catch(undefined), relay: z.string().optional() });
export type NetPeer = z.infer<typeof NetPeer>;
export const NetStatus = z.object({ state: z.string(), authURL: z.string().optional(), account: z.string().optional(),
  tailnetEnabled: z.boolean().optional(), self: NetPeer.optional(), peers: z.array(NetPeer) });
export type NetStatus = z.infer<typeof NetStatus>;

/**
 * The editor's private network between their computers. The real one is scarlet-net (apps/desktop/net): Tailscale's
 * tsnet. The helper authenticates every caller and tags requests with its verified stable node ID. Other owners
 * and tagged nodes need explicit local approval, even when discovery is enabled.
 */
export interface LinkNet {
  /** By performance.now(). A connection made to this computer before that led to an earlier run. */
  readonly startedAt?: number;
  status(): Promise<NetStatus>;
  login(): Promise<NetStatus>;
  logout(): Promise<NetStatus>;
  setApproval(node: string, approved: boolean): Promise<NetStatus>;
  /** The helper checks that the address still belongs to the intended computer. */
  dial(ip: string, signal: AbortSignal | undefined, node: string): Promise<Duplex>;
  stop(): void;
}
export interface NetOptions { dir: string; hostname: string; token: string; forward: string; log: (line: string) => void }
export type NetFactory = (options: NetOptions) => LinkNet;

const TRIPLES: Record<string, string> = { "darwin-arm64": "aarch64-apple-darwin", "darwin-x64": "x86_64-apple-darwin",
  "linux-x64": "x86_64-unknown-linux-gnu", "linux-arm64": "aarch64-unknown-linux-gnu", "win32-x64": "x86_64-pc-windows-msvc" };

/** The bundled helper: beside the engine in the app, or where build-net.mjs leaves it in a checkout. */
export function netBinary(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const ext = process.platform === "win32" ? ".exe" : "";
  const candidates = [env.SCARLET_NET_BIN, ...[env.SCARLET_BIN_DIR, dirname(process.execPath)].map(dir => dir && join(dir, "scarlet-net" + ext))];
  const triple = TRIPLES[`${process.platform}-${process.arch}`];
  if (!isSea() && triple) candidates.push(fileURLToPath(new URL(`../../../desktop/src-tauri/binaries/scarlet-net-${triple}${ext}`, import.meta.url)));
  return candidates.find((file): file is string => !!file && (statSync(file, { throwIfNoEntry: false })?.size ?? 0) > 0);
}

/** The name the editor gave this computer ("Mac Studio"), not its network name. */
export function computerName(): string {
  if (process.platform === "darwin") {
    try {
      const name = execFileSync("scutil", ["--get", "ComputerName"], { encoding: "utf8", timeout: 2000 }).trim();
      if (name) return name.slice(0, 100);
    } catch { /* Falls back to the host name. */ }
  }
  if (process.platform === "win32" && process.env.COMPUTERNAME) return process.env.COMPUTERNAME.slice(0, 100);
  return hostname().replace(/\.local$/i, "").slice(0, 100) || "This computer";
}

/** Every Scarlet's name in the account starts with "scarlet-", which is how the others find it. */
export function netHostname(name: string): string {
  const slug = name.normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  return ("scarlet-" + (slug || "computer")).slice(0, 60).replace(/-+$/, "");
}

const NET_HELPER_ENV_ALLOWLIST = [
  "PATH", "HOME", "USER", "LOGNAME",
  "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "APPDATA", "LOCALAPPDATA", "PROGRAMDATA",
  "SYSTEMROOT", "WINDIR", "COMSPEC",
  "TMPDIR", "TEMP", "TMP",
  "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_RUNTIME_DIR",
  "SSL_CERT_FILE", "SSL_CERT_DIR",
  "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy",
  "LANG", "LC_ALL", "TZ",
  "SCARLET_NET_CONTROL_URL", "SCARLET_NET_VERBOSE", "SCARLET_NET_ALLOW_TAILNET_PEERS",
] as const;

function netHelperEnv(options: NetOptions): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of NET_HELPER_ENV_ALLOWLIST) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  env.SCARLET_NET_DIR = options.dir;
  env.SCARLET_NET_HOSTNAME = options.hostname;
  env.SCARLET_NET_TOKEN = options.token;
  env.SCARLET_NET_FORWARD = options.forward;
  env.TS_NO_LOGS_NO_SUPPORT = "true";
  return env;
}

/** scarlet-net as a child of the engine. It is started on first use and again if it stops. */
export class TailnetNet implements LinkNet {
  startedAt?: number;
  private child?: ChildProcess;
  private ready?: Promise<number>;
  private stopped = false;
  constructor(private readonly binary: string, private readonly options: NetOptions) {}

  private port(): Promise<number> {
    if (this.stopped) return Promise.reject(new HttpError(503, "devices_off", "Linking is off."));
    if (this.ready) return this.ready;
    const { log } = this.options;
    this.startedAt = performance.now();
    const child = spawn(this.binary, [], {
      env: netHelperEnv(this.options),
      stdio: ["pipe", "pipe", "pipe"], windowsHide: true,
    });
    this.child = child;
    const ready = new Promise<number>((resolve, reject) => {
      const lines = createInterface({ input: child.stdout! });
      lines.once("line", line => {
        try { resolve(z.object({ port: z.number().int().positive() }).parse(JSON.parse(line)).port); }
        catch { reject(new Error("The linking helper didn't start.")); }
      });
      child.once("error", reject);
      child.once("exit", code => reject(new Error(`The linking helper stopped (${code ?? "signal"}).`)));
    });
    createInterface({ input: child.stderr! }).on("line", line => log("[net] " + line.slice(0, 400)));
    child.once("exit", () => { if (this.child === child) { this.child = undefined; this.ready = undefined; } });
    this.ready = ready;
    ready.catch(() => { if (this.ready === ready) this.ready = undefined; });
    return ready;
  }

  private async call(method: string, path: string): Promise<NetStatus> {
    const port = await this.port();
    const response = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { authorization: "Bearer " + this.options.token },
      signal: AbortSignal.timeout(30_000) });
    const body = await response.json().catch(() => null) as { error?: { message?: string } } | null;
    if (!response.ok) throw new HttpError(502, "tailscale", body?.error?.message ?? "Tailscale didn't answer.");
    const status = NetStatus.parse(body);
    // Older helpers could discover the entire tailnet without providing per-computer grants.
    if (process.env.SCARLET_NET_ALLOW_TAILNET_PEERS === "1" && status.state === "Running" && !status.tailnetEnabled) {
      throw new HttpError(503, "devices_unavailable", "Update the linking helper to approve computers individually.");
    }
    return status;
  }
  status() { return this.call("GET", "/status"); }
  login() { return this.call("POST", "/login"); }
  logout() { return this.call("POST", "/logout"); }

  setApproval(node: string, approved: boolean) {
    return this.call("POST", (approved ? "/approve" : "/revoke") + "?id=" + encodeURIComponent(node));
  }

  async dial(ip: string, signal: AbortSignal | undefined, node: string): Promise<Duplex> {
    const port = await this.port();
    const target = (ip.includes(":") ? `[${ip}]` : ip) + ":" + LINK_PORT;
    return await new Promise<Duplex>((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port, method: "CONNECT", path: target, signal,
        headers: { authorization: "Bearer " + this.options.token, host: target, "X-Scarlet-Node": node } });
      req.once("connect", (res, socket, head) => {
        if (res.statusCode !== 200) { socket.destroy(); reject(new HttpError(503, "device_offline", "That computer isn’t reachable right now.")); return; }
        if (head.length) socket.unshift(head);
        resolve(socket);
      });
      req.once("error", reject);
      req.end();
    });
  }

  stop() {
    this.stopped = true;
    const child = this.child;
    this.child = undefined;
    this.ready = undefined;
    if (!child) return;
    child.stdin?.end();
    setTimeout(() => { if (child.exitCode === null) child.kill(); }, 3000).unref();
  }
}
