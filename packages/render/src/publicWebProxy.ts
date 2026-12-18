/**
 * Public-web IP validation and an ephemeral loopback HTTP/CONNECT proxy that pins every outbound connection to a
 * verified public IP address. Used to isolate headless Chrome web captures and yt-dlp downloads from loopback,
 * RFC1918 LAN, Tailscale/CGNAT, link-local metadata, and DNS-rebinding attacks.
 */
import type { LookupAddress } from "node:dns";
import { lookup } from "node:dns/promises";
import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from "node:http";
import { BlockList, connect, isIP, type AddressInfo, type LookupFunction } from "node:net";
import { pipeline, type Duplex } from "node:stream";

const NON_PUBLIC_V4 = new BlockList();
for (const [net, bits] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const) NON_PUBLIC_V4.addSubnet(net, bits, "ipv4");

const GLOBAL_UNICAST_V6 = new BlockList();
GLOBAL_UNICAST_V6.addSubnet("2000::", 3, "ipv6");

const NON_PUBLIC_V6 = new BlockList();
for (const [net, bits] of [
  ["2001::", 32],       // Teredo
  ["2001:2::", 48],     // Benchmarking
  ["2001:10::", 28],    // ORCHID
  ["2001:20::", 28],    // ORCHIDv2
  ["2001:db8::", 32],   // Documentation
  ["2002::", 16],       // 6to4
  ["3fff::", 20],       // Documentation (RFC 9637)
] as const) NON_PUBLIC_V6.addSubnet(net, bits, "ipv6");

/** True only for globally routable public unicast IPv4/IPv6 addresses. */
export function isPublicIp(raw: string): boolean {
  const ip = raw.trim().replace(/^\[|\]$/g, "");
  if (!ip || ip.includes("%")) return false;
  const family = isIP(ip);
  if (family === 4) return !NON_PUBLIC_V4.check(ip, "ipv4");
  // Requiring 2000::/3 also excludes ::, ::1, ::ffff:0:0/96 (IPv4-mapped), 64:ff9b::/96 (NAT64), fc00::/7, fe80::/10, ff00::/8.
  if (family === 6) return GLOBAL_UNICAST_V6.check(ip, "ipv6") && !NON_PUBLIC_V6.check(ip, "ipv6");
  return false;
}

/** True for hostnames reserved for the local machine or private networks. */
export function isForbiddenHostname(raw: string): boolean {
  const host = raw.trim().replace(/^\[|\]$/g, "").toLowerCase().replace(/\.+$/, "");
  if (!host) return true;
  return host === "localhost"
    || host.endsWith(".localhost")
    || host.endsWith(".local")
    || host.endsWith(".internal")
    || host.endsWith(".home.arpa");
}

async function lookupWithSignal(host: string, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const pending = lookup(host, { all: true });
  if (!signal) return pending;
  return new Promise<Awaited<typeof pending>>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    pending.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

/** Resolve `rawHost` and verify every returned address is globally routable on the public internet. */
export async function resolvePublicHost(rawHost: string, signal?: AbortSignal): Promise<LookupAddress[]> {
  const host = rawHost.trim().replace(/^\[|\]$/g, "");
  if (isForbiddenHostname(host)) throw new Error("Only public pages on the web can be reached.");
  const literal = isIP(host);
  if (literal === 4 || literal === 6) {
    if (!isPublicIp(host)) throw new Error("Only public pages on the web can be reached.");
    return [{ address: host, family: literal }];
  }
  const addresses = await lookupWithSignal(host, signal).catch(() => {
    throw new Error(`${host} doesn't resolve to an address.`);
  });
  if (!addresses.length || addresses.some(a => !isPublicIp(a.address))) {
    throw new Error("Only public pages on the web can be reached.");
  }
  return addresses;
}

/**
 * Connection options that reach these addresses and no others: Node looks nothing up itself, and goes on to the next
 * address when one can't be reached, as a site's IPv6 ones can't on some networks.
 */
export function pinnedTo(addresses: LookupAddress[]) {
  // Answered a moment later, as the system would. With no way to the site a connection fails as soon as it has an
  // address, and before it is fully set up nobody hears that failure, which stops the engine.
  const lookup: LookupFunction = (_host, options, answer) => queueMicrotask(() =>
    options.all ? answer(null, addresses) : answer(null, addresses[0]!.address, addresses[0]!.family));
  // Left to itself, Node drops an address for good after a quarter of a second, too soon for a site far away.
  return { lookup, autoSelectFamily: true, autoSelectFamilyAttemptTimeout: 2_000 };
}

/**
 * Synchronous pre-check for Chrome CDP `Fetch.enable`: allows `about:blank`, inline `data:`/`blob:`, and
 * `http(s)` URLs whose hostname is not a local/private literal. DNS resolution and IP pinning are enforced
 * by `startPublicWebProxy` for every network connection.
 */
export function isAllowedPublicRequestUrl(raw: string): boolean {
  if (raw === "about:blank") return true;
  let url: URL;
  try { url = new URL(raw); } catch { return false; }
  if (url.protocol === "data:" || url.protocol === "blob:") return true;
  if (url.protocol !== "http:" && url.protocol !== "https:") return false;
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (isForbiddenHostname(host)) return false;
  if (isIP(host)) return isPublicIp(host);
  return true;
}

export interface PublicWebProxy {
  url: string;
  port: number;
  close: () => Promise<void>;
}

const HOP_BY_HOP = new Set([
  "proxy-connection", "proxy-authenticate", "proxy-authorization",
  "connection", "keep-alive", "transfer-encoding", "upgrade", "te", "trailer",
]);

function parseConnectTarget(authority: string): { host: string; port: number } | undefined {
  let parsed: URL, port: number;
  try {
    parsed = new URL(`http://${authority}`);
    // A web address leaves out the port its kind uses anyway, so an 80 only shows in a secure one.
    port = Number(parsed.port || new URL(`https://${authority}`).port);
  } catch { return undefined; }
  if (!parsed.hostname) return undefined;
  if (!Number.isInteger(port) || port < 1 || port > 65535) return undefined;
  return { host: parsed.hostname.replace(/^\[|\]$/g, ""), port };
}

/**
 * Start an ephemeral loopback HTTP/CONNECT proxy that validates every destination host via DNS and connects
 * directly to the pinned public IP address, blocking loopback, private LAN, CGNAT/Tailscale, and metadata ranges.
 */
export async function startPublicWebProxy(): Promise<PublicWebProxy> {
  const sockets = new Set<Duplex>();
  const track = (socket: Duplex) => {
    sockets.add(socket);
    socket.on("error", () => undefined);
    socket.once("close", () => sockets.delete(socket));
  };

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    void (async () => {
      let target: URL;
      try { target = new URL(req.url ?? ""); } catch {
        res.writeHead(400, { connection: "close" });
        res.end("Bad proxy request");
        return;
      }
      if (target.protocol !== "http:") {
        res.writeHead(403, { connection: "close" });
        res.end("Forbidden");
        return;
      }
      let peers: LookupAddress[];
      try { peers = await resolvePublicHost(target.hostname); } catch {
        res.writeHead(403, { connection: "close" });
        res.end("Forbidden");
        return;
      }
      const headers: Record<string, string | string[]> = {};
      for (const [k, v] of Object.entries(req.headers)) {
        if (v !== undefined && !HOP_BY_HOP.has(k.toLowerCase())) headers[k] = v;
      }
      headers.host = target.host;
      const upstream = httpRequest({
        host: target.hostname,
        port: target.port ? Number(target.port) : 80,
        ...pinnedTo(peers),
        // Counts the time to connect too. The limit set below starts after that.
        timeout: 30_000,
        method: req.method,
        path: target.pathname + target.search,
        headers,
        agent: false,
      }, upstreamRes => {
        // A page can answer with a status that isn't one ("000"), which `writeHead` refuses. Nothing catches a throw
        // from this callback, so it would stop the engine.
        try { res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers); }
        catch (error) { upstream.destroy(error as Error); return; }
        // A page that stops halfway cuts the reader off too, so it fails instead of waiting for the rest.
        pipeline(upstreamRes, res, () => undefined);
      });
      upstream.setTimeout(30_000, () => upstream.destroy(new Error("Upstream timed out")));
      const failed = () => {
        if (!res.headersSent) { res.writeHead(502, { connection: "close" }); res.end("Bad gateway"); }
        else res.destroy();
      };
      upstream.on("error", failed);
      // A page that switches to another protocol gives neither an answer nor an error.
      upstream.on("upgrade", (_res, socket) => { socket.destroy(); failed(); });
      req.on("error", () => upstream.destroy());
      res.once("close", () => { if (!res.writableEnded) upstream.destroy(); });
      req.pipe(upstream);
    })();
  });

  server.headersTimeout = 15_000;
  server.requestTimeout = 0; // Streaming video downloads can take minutes.

  server.on("connection", track);
  server.on("clientError", (_err, socket) => {
    if (!socket.destroyed) socket.destroy();
  });
  server.on("connect", (req: IncomingMessage, clientSocket: Duplex, head: Buffer) => {
    track(clientSocket);
    clientSocket.on("error", () => undefined);
    void (async () => {
      const target = parseConnectTarget(req.url ?? "");
      if (!target) {
        clientSocket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
        return;
      }
      let peers: LookupAddress[];
      try { peers = await resolvePublicHost(target.host); } catch {
        clientSocket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
        return;
      }
      if (clientSocket.destroyed) return;
      const upstream = connect({ host: target.host, port: target.port, ...pinnedTo(peers) });
      track(upstream);
      upstream.setTimeout(30_000, () => upstream.destroy());
      upstream.once("connect", () => {
        upstream.setTimeout(0);
        if (clientSocket.destroyed) { upstream.destroy(); return; }
        clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head.length) upstream.write(head);
        clientSocket.pipe(upstream).pipe(clientSocket);
      });
      upstream.on("error", () => {
        if (!clientSocket.destroyed) {
          clientSocket.end("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n");
        }
      });
      clientSocket.once("close", () => upstream.destroy());
      upstream.once("close", () => clientSocket.destroy());
    })();
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => { server.removeListener("error", reject); resolve(); });
  });
  const port = (server.address() as AddressInfo).port;
  return {
    port,
    url: `http://127.0.0.1:${port}`,
    close: async () => {
      for (const s of sockets) s.destroy();
      await new Promise<void>(resolve => server.close(() => resolve()));
    },
  };
}
