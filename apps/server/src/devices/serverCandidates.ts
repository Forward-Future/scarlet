import { execFile } from "node:child_process";
import { isIPv4 } from "node:net";
import { promisify } from "node:util";
import { z } from "zod/v3";
import { conflict } from "../errors.js";

// Installation uses the operating system's SSH client, so use the network it
// can actually reach. Scarlet's embedded network only routes Scarlet traffic.
const owner = z.object({ UserID: z.number().int().positive(), Tags: z.array(z.string()).nullish() });
const peer = owner.extend({
  ID: z.string().min(1), HostName: z.string().min(1).max(255), OS: z.string(), Online: z.boolean(),
  TailscaleIPs: z.array(z.string()), ShareeNode: z.boolean().optional(), AltSharerUserID: z.number().optional(),
  Expired: z.boolean().optional(), KeyExpiry: z.string().nullish(), sshHostKeys: z.array(z.string()).optional(),
});
const status = z.object({
  BackendState: z.literal("Running"), Self: owner, User: z.record(z.object({ LoginName: z.string() }).catch({ LoginName: "" })),
  Peer: z.record(z.unknown()).nullable(),
});

export function candidates(raw: unknown, account: string) {
  const { Self, User, Peer } = status.parse(raw);
  if (!account || Self.Tags?.length || User[Self.UserID]?.LoginName !== account) {
    throw conflict("tailscale_account", "Sign in to the Tailscale app with the same account as Scarlet.");
  }
  return Object.values(Peer ?? {}).flatMap(value => {
    const parsed = peer.safeParse(value);
    if (!parsed.success) return [];
    const p = parsed.data;
    if (p.UserID !== Self.UserID || p.Tags?.length || p.ShareeNode || p.AltSharerUserID || p.Expired ||
        (p.KeyExpiry && !(Date.parse(p.KeyExpiry) > Date.now())) || /^scarlet-/i.test(p.HostName) ||
        p.OS.toLowerCase() !== "linux") return [];
    const ip = p.TailscaleIPs.find(address => isIPv4(address) && /^100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(address));
    if (!ip) return [];
    return [{ id: p.ID, name: p.HostName, ip, online: p.Online, keys: p.sshHostKeys ?? [] }];
  }).sort((a, b) => a.name.localeCompare(b.name));
}

export async function serverCandidates(account: string) {
  const cli = process.platform === "darwin" ? "/Applications/Tailscale.app/Contents/MacOS/Tailscale"
    : process.platform === "win32" ? "C:\\Program Files\\Tailscale\\tailscale.exe" : "/usr/bin/tailscale";
  let raw: unknown;
  try {
    const result = await promisify(execFile)(cli, ["status", "--json"], { timeout: 5000, windowsHide: true, maxBuffer: 4 << 20 });
    raw = JSON.parse(result.stdout);
    if (!status.safeParse(raw).success) throw new Error();
  } catch {
    throw conflict("tailscale_unavailable", "To find servers, install and connect the Tailscale app on this computer.");
  }
  return candidates(raw, account);
}
