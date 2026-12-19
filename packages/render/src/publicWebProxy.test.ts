import { once } from "node:events";
import http from "node:http";
import net, { type AddressInfo, type Socket } from "node:net";
import { afterEach, expect, it, vi } from "vitest";
import { startPublicWebProxy } from "./publicWebProxy.js";

/**
 * The proxy reaches public addresses only, so each one it dials stands for one here: a server that plays the web page
 * on IPv4, and nothing on IPv6.
 */
const site = vi.hoisted(() => {
  const v4 = { address: "93.184.216.34", family: 4 }, v6 = { address: "2606:2800:220:1:248:1893:25c8:1946", family: 6 };
  const local = (address: string) => address === v4.address ? "127.0.0.1" : address === v6.address ? "::1" : address;
  const site = {
    v4, v6, port: 0, addresses: [v4], dialled: undefined as net.TcpNetConnectOpts | undefined,
    here<T extends { host?: string | null; lookup?: net.LookupFunction }>(options: T): T {
      site.dialled = options as unknown as net.TcpNetConnectOpts;
      return { ...options, port: site.port, host: local(options.host!), lookup: (host, asked, answer) => options.lookup!(host, asked, (error, found, family) =>
        answer(error, typeof found === "string" ? local(found) : found.map(a => ({ ...a, address: local(a.address) })), family)) };
    },
  };
  return site;
});
vi.mock("node:dns/promises", async original => ({
  ...await original<typeof import("node:dns/promises")>(),
  lookup: async () => site.addresses,
}));
vi.mock("node:http", async original => {
  const real = await original<typeof import("node:http")>();
  const request = (options: http.RequestOptions, answered: (res: http.IncomingMessage) => void) => real.request(site.here(options), answered);
  return { ...real, default: real, request };
});
vi.mock("node:net", async original => {
  const real = await original<typeof import("node:net")>();
  return { ...real, default: real, connect: (options: net.TcpNetConnectOpts) => real.connect(site.here(options)) };
});

const closing: Array<() => Promise<unknown> | void> = [];
afterEach(async () => { site.addresses = [site.v4]; for (const close of closing.splice(0).reverse()) await close(); });

/** The port of a proxy to `page.example`, whose page answers with `answer`. */
async function proxied(answer: (socket: Socket) => void): Promise<number> {
  const page = net.createServer(socket => {
    socket.on("error", () => undefined);
    socket.once("data", () => answer(socket));
  }).listen(0, "127.0.0.1");
  closing.push(() => { page.close(); });
  await once(page, "listening");
  site.port = (page.address() as AddressInfo).port;
  const proxy = await startPublicWebProxy();
  closing.push(() => proxy.close());
  return proxy.port;
}

/** What a browser reading `http://page.example/` through the proxy gets when the page answers with `answer`. */
async function read(answer: (socket: Socket) => void): Promise<{ status?: number; body: string; whole: boolean }> {
  const req = http.request({ host: "127.0.0.1", port: await proxied(answer), path: "http://page.example/", agent: false }).end();
  const [res] = await once(req, "response") as [http.IncomingMessage];
  let body = "";
  res.setEncoding("utf8").on("data", chunk => { body += chunk; }).on("error", () => undefined);
  await new Promise(resolve => res.once("close", resolve));
  return { status: res.statusCode, body, whole: res.complete };
}

it("passes a page through", async () => {
  expect(await read(socket => socket.end("HTTP/1.1 404 Not Found\r\nContent-Length: 4\r\n\r\ngone"))).toEqual({ status: 404, body: "gone", whole: true });
});

it("answers a status that isn't one with a bad gateway instead of stopping the engine", async () => {
  expect(await read(socket => socket.end("HTTP/1.1 000 Nothing\r\nContent-Length: 0\r\n\r\n"))).toMatchObject({ status: 502, whole: true });
});

it("answers a page that switches to another protocol with a bad gateway instead of leaving the reader waiting", async () => {
  expect(await read(socket => socket.write("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n")))
    .toMatchObject({ status: 502, whole: true });
});

it("cuts the reader off when a page stops halfway, so it fails instead of waiting", async () => {
  expect(await read(socket => {
    socket.write("HTTP/1.1 200 OK\r\nContent-Length: 1000\r\n\r\nhalf");
    setTimeout(() => socket.destroy(), 20);
  })).toEqual({ status: 200, body: "half", whole: false });
});

it("reads a site from its next address when the first can't be reached", async () => {
  site.addresses = [site.v6, site.v4];
  const answer = (socket: Socket) => socket.end("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nhi");
  expect(await read(answer)).toEqual({ status: 200, body: "hi", whole: true });
  // An address far away gets longer than Node's quarter of a second, and one that never answers is given up on: a limit
  // set on the request alone starts once it is connected.
  expect(site.dialled).toMatchObject({ autoSelectFamilyAttemptTimeout: 2_000, timeout: 30_000 });
  const req = http.request({ host: "127.0.0.1", port: await proxied(answer), method: "CONNECT", path: "page.example:443", agent: false }).end();
  const [res, tunnel] = await once(req, "connect") as [http.IncomingMessage, Socket];
  tunnel.destroy();
  expect(res.statusCode).toBe(200);
});

it("opens a tunnel to a site's port 80, which a page's plain live connection asks for", async () => {
  const tunnel = async (target: string) => {
    const req = http.request({ host: "127.0.0.1", port: await proxied(() => undefined), method: "CONNECT", path: target, agent: false }).end();
    const [res, socket] = await once(req, "connect") as [http.IncomingMessage, Socket];
    socket.destroy();
    return res.statusCode;
  };
  expect(await tunnel("page.example:80")).toBe(200);
  expect(site.dialled).toMatchObject({ host: "page.example", port: 80 });
  // One that names no port is still no tunnel, and one to a private address still isn't opened.
  site.dialled = undefined;
  expect(await tunnel("page.example")).toBe(400);
  site.addresses = [{ address: "192.168.1.20", family: 4 }];
  expect(await tunnel("page.example:80")).toBe(403);
  expect(site.dialled).toBeUndefined();
});

it("reaches none of a site's addresses when one of them is private", async () => {
  site.addresses = [site.v4, { address: "192.168.1.20", family: 4 }];
  site.dialled = undefined;
  expect(await read(socket => socket.end())).toMatchObject({ status: 403 });
  expect(site.dialled).toBeUndefined();
});
