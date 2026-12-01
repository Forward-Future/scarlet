import { constants as cryptoConstants } from "node:crypto";
import { createSocket, type Socket } from "node:dgram";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { networkInterfaces } from "node:os";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { connect, type TLSSocket } from "node:tls";
import ipaddr from "ipaddr.js";
import { z } from "zod/v3";
import { badRequest, HttpError } from "../errors.js";

export const LINK_PORT = 43872;
const GROUP = "239.255.83.67";
export const DeviceId = z.string().uuid();
export const PeerInfo = z.object({ id: DeviceId, name: z.string().trim().min(1).max(100),
  addresses: z.array(z.string().max(253)).max(16) });
export type Identity = z.infer<typeof PeerInfo>;
export type PeerKey = { identity: string; key: string };

// This cipher requires a pre-shared key on both ends and uses ephemeral key exchange.
// Disable tickets so revoking a device also prevents it from resuming an old session.
export const linkTLS = {
  minVersion: "TLSv1.2", maxVersion: "TLSv1.2", ciphers: "ECDHE-PSK-CHACHA20-POLY1305",
  secureOptions: cryptoConstants.SSL_OP_NO_TICKET,
} as const;

export function endpoint(address: string) {
  const match = /^([a-z\d.-]+)(?::(\d{1,5}))?$/i.exec(address.trim());
  if (!match) throw badRequest("device_address", "Enter the device’s network address and port.");
  const port = Number(match[2] ?? LINK_PORT);
  if (port < 1 || port > 65535) throw badRequest("device_address", "Enter a valid network port.");
  return { host: match[1]!, port };
}

function networkRank(ip: string) {
  try {
    const parsed = ipaddr.parse(ip);
    if (parsed.kind() !== "ipv4") return 3;
    return ({ private: 0, carrierGradeNat: 1, loopback: 2, linkLocal: 2 } as Record<string, number>)[parsed.range()] ?? 3;
  } catch { return 3; }
}

export function deviceAddresses(port: number) {
  const ips = Object.values(networkInterfaces()).flatMap(network => network ?? [])
    .filter(n => n.family === "IPv4" && !n.internal && networkRank(n.address) < 3)
    .sort((a, b) => networkRank(a.address) - networkRank(b.address));
  return [...new Set(ips.map(ip => ip.address + ":" + port))].slice(0, 15);
}

export function reachableAddresses(addresses: string[], observed?: string, port?: number) {
  const remote = observed?.replace(/^::ffff:/, "");
  const all = [...addresses, ...(remote && port ? [remote + ":" + port] : [])];
  return [...new Set(all.filter(a => { try { endpoint(a); return true; } catch { return false; } }))]
    .sort((a,b) => networkRank(endpoint(a).host) - networkRank(endpoint(b).host)).slice(0, 16);
}

export async function connectPeer(addresses: string[], credential: PeerKey, signal?: AbortSignal): Promise<TLSSocket> {
  for (const address of addresses) {
    signal?.throwIfAborted();
    try {
      return await new Promise<TLSSocket>((resolve, reject) => {
        // No certificate is used in a PSK-only cipher suite. The TLS Finished messages verify the shared secret.
        const socket = connect({ ...endpoint(address), ...linkTLS, rejectUnauthorized: false,
          pskCallback: () => ({ identity: credential.identity, psk: Buffer.from(credential.key, "hex") }) });
        const abort = () => socket.destroy(new DOMException("Connection stopped", "AbortError"));
        signal?.addEventListener("abort", abort, { once: true });
        socket.once("close", () => signal?.removeEventListener("abort", abort));
        const timeout = setTimeout(() => socket.destroy(new Error("Connection timed out")), 2000);
        socket.once("error", e => { clearTimeout(timeout); reject(e); });
        socket.once("secureConnect", () => { clearTimeout(timeout); resolve(socket); });
      });
    } catch { signal?.throwIfAborted(); }
  }
  throw new HttpError(503, "device_offline", "Couldn’t connect. Check the address, the pairing code if linking, and that Scarlet is open on both devices.");
}

export const forwardHeaders = (src: Headers) => {
  const out: Record<string, string> = {};
  for (const name of ["content-type", "content-length", "accept", "range", "if-none-match", "if-range", "x-scarlet-request-id"]) {
    const v = src.get(name);
    if (v) out[name] = v;
  }
  return out;
};

export async function send(socket: TLSSocket, path: string, init: RequestInit = {}): Promise<Response> {
  const response = await new Promise<IncomingMessage>((resolve, reject) => {
    const req = httpRequest({ method: init.method ?? "GET", path, headers: forwardHeaders(new Headers(init.headers)),
      createConnection: () => socket, signal: init.signal ?? undefined }, resolve);
    req.on("error", reject);
    if (init.body == null) req.end();
    else if (typeof init.body === "string" || Buffer.isBuffer(init.body)) req.end(init.body);
    else void pipeline(Readable.fromWeb(init.body as never), req).catch(reject);
  });
  const headers = new Headers();
  for (const name of ["content-type","content-length","content-range","accept-ranges","content-disposition","cache-control","etag","last-modified"]) {
    const v = response.headers[name];
    if (typeof v === "string") headers.set(name, v);
  }
  const status = response.statusCode ?? 502;
  if (init.method === "HEAD" || [204, 304].includes(status)) { response.resume(); return new Response(null, { status, headers }); }
  return new Response(Readable.toWeb(response) as ReadableStream<Uint8Array>, { status, headers });
}

export async function readReply<T>(response: Response): Promise<T> {
  if (!response.ok) {
    const body = await response.json().catch(() => null) as { error?: { message?: string } } | null;
    throw new HttpError(response.status, "linked_device", body?.error?.message ?? "The other device couldn’t finish the request.");
  }
  return await response.json() as T;
}

// Discovery advertises only a name and addresses. The invitation is always exchanged by the editor.
export function discover(self: () => Identity, found: (value: Identity) => void): () => void {
  const sock: Socket = createSocket({ type: "udp4", reuseAddr: true });
  let timer: NodeJS.Timeout | undefined;
  let closed = false;
  function stop() {
    if (closed) return;
    closed = true;
    clearInterval(timer);
    try { sock.close(); } catch { /* Closing before bind. */ }
  }
  sock.on("error", stop);
  sock.on("message", (data, from) => {
    if (data.length > 2048 || networkRank(from.address) === 3) return;
    try {
      const packet = JSON.parse(data.toString());
      if (packet.scarlet !== 1) return;
      const peer = PeerInfo.parse(packet.device);
      if (peer.id !== self().id) found(peer);
    } catch { /* Other multicast traffic. */ }
  });
  sock.bind(LINK_PORT, () => {
    if (closed) return;
    try { sock.addMembership(GROUP); sock.setMulticastTTL(1); } catch { stop(); return; }
    const announce = () => sock.send(JSON.stringify({ scarlet: 1, device: self() }), LINK_PORT, GROUP, () => {});
    announce(); timer = setInterval(announce, 5000); timer.unref(); sock.unref();
  });
  return stop;
}

