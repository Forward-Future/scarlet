import { once } from "node:events";
import http from "node:http";
import type https from "node:https";
import type { AddressInfo, LookupFunction } from "node:net";
import { expect, it, vi } from "vitest";
import { fetchPublic } from "./publicWeb.js";

/** The site's two public addresses, each standing for one here: a server answers on IPv4, and nothing on IPv6. */
const site = vi.hoisted(() => ({
  port: 0, timeout: undefined as number | undefined,
  addresses: [{ address: "2606:2800:220:1:248:1893:25c8:1946", family: 6 }, { address: "93.184.216.34", family: 4 }],
  here: (address: string) => address.includes(":") ? "::1" : "127.0.0.1",
}));
vi.mock("node:dns/promises", async original => ({ ...await original<typeof import("node:dns/promises")>(), lookup: async () => site.addresses }));
vi.mock("node:http", async original => {
  const real = await original<typeof import("node:http")>();
  const request = (options: http.RequestOptions & { lookup: LookupFunction }, answered: (res: http.IncomingMessage) => void) => {
    site.timeout = options.timeout;
    return real.request({ ...options, port: site.port, lookup: (host, asked, answer) => options.lookup(host, asked, (error, found, family) =>
      answer(error, typeof found === "string" ? site.here(found) : found.map(a => ({ ...a, address: site.here(a.address) })), family)) }, answered);
  };
  return { ...real, default: real, request };
});

// Asked to connect from an address this computer doesn't have, a connection fails while it is still being set up, as it
// does with no way to the site.
vi.mock("node:https", async original => {
  const real = await original<typeof import("node:https")>();
  const request = (options: https.RequestOptions, answered: (res: http.IncomingMessage) => void) => real.request({ ...options, localAddress: "192.0.2.1" }, answered);
  return { ...real, default: real, request };
});

it("fetches from a site's next address when the first can't be reached, and says why when none can", async () => {
  const page = http.createServer((_req, res) => res.end("hi")).listen(0, "127.0.0.1");
  await once(page, "listening");
  site.port = (page.address() as AddressInfo).port;
  try { expect((await fetchPublic("http://page.example/", { timeoutMs: 5000 })).body.toString()).toBe("hi"); }
  finally { page.close(); page.closeAllConnections(); }
  // The time to connect counts against the limit too.
  expect(site.timeout).toBe(5000);
  await expect(fetchPublic("http://page.example/")).rejects.toThrow(/^Couldn't reach that web address: connect E\w+/);
});

it("says a site can't be reached when this computer has no way there, instead of stopping the engine", async () => {
  await expect(fetchPublic("https://page.example/")).rejects.toThrow(/^Couldn't reach that web address: bind E\w+/);
});

it("lets go of a redirect at once, however much it goes on to send", async () => {
  let sending = 0;
  const page = http.createServer((req, res) => {
    if (req.url === "/moved") return void res.end("hi");
    res.writeHead(302, { location: "/moved" });
    const more = setInterval(() => res.write("x".repeat(1024)), 5);
    sending++;
    res.once("close", () => { clearInterval(more); sending--; });
  }).listen(0, "127.0.0.1");
  await once(page, "listening");
  site.port = (page.address() as AddressInfo).port;
  try {
    expect(await fetchPublic("http://page.example/")).toMatchObject({ url: "http://page.example/moved", body: Buffer.from("hi") });
    await expect.poll(() => sending, { timeout: 3000 }).toBe(0);
  } finally { page.close(); page.closeAllConnections(); }
});
