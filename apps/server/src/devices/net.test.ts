import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { TailnetNet } from "./net.js";

it("requires approval support on opt-in and pins helper calls to the verified stable ID", async () => {
  const calls: Array<[string, string, string | undefined]> = [];
  const id = "nStudioCN";
  let current = false;
  const helper = createServer((req, res) => {
    calls.push([req.method!, req.url!, req.headers.authorization]);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ state: "Running", ...(current && { tailnetEnabled: true }), peers: [
      { id, name: "scarlet-studio", ips: ["100.64.0.1"], online: true,
        ...(current && { requiresApproval: true, approved: req.url?.startsWith("/approve") }) },
    ] }));
  });
  helper.on("connect", (req, socket) => {
    calls.push([req.method!, String(req.headers["x-scarlet-node"]), req.headers.authorization]);
    socket.end("HTTP/1.1 200 Connection Established\r\n\r\n");
  });
  helper.listen(0, "127.0.0.1");
  await once(helper, "listening");
  const net = new TailnetNet("", { dir: "", token: "secret", hostname: "scarlet-test", forward: "", log: () => {} });
  vi.spyOn(net as unknown as { port(): Promise<number> }, "port").mockResolvedValue((helper.address() as AddressInfo).port);
  try {
    vi.stubEnv("SCARLET_NET_ALLOW_TAILNET_PEERS", "1");
    await expect(net.status()).rejects.toMatchObject({ code: "devices_unavailable" });
    current = true;
    expect(await net.setApproval(id, true)).toMatchObject({ tailnetEnabled: true, peers: [{ id, approved: true, requiresApproval: true }] });
    (await net.dial("100.64.0.1", undefined, id)).destroy();
    expect(await net.setApproval(id, false)).toMatchObject({ peers: [{ id, approved: false }] });
    expect(calls).toEqual([
      ["GET", "/status", "Bearer secret"],
      ["POST", "/approve?id=" + id, "Bearer secret"],
      ["CONNECT", id, "Bearer secret"],
      ["POST", "/revoke?id=" + id, "Bearer secret"],
    ]);
  } finally {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    helper.closeAllConnections();
    helper.close();
  }
});

// Windows can't start a script by its first line.
it.skipIf(process.platform === "win32")("counts its running time from the last start of the helper, so connections to one that crashed can be told apart", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-net-"));
  const helper = join(dir, "helper");
  await writeFile(helper, `#!/usr/bin/env node
    const server = require("node:http").createServer((req, res) => res.end('{"state":"Running","peers":[]}', () => process.exit(1)));
    server.listen(0, "127.0.0.1", () => console.log(JSON.stringify(server.address())));`, { mode: 0o700 });
  const net = new TailnetNet(helper, { dir, token: "secret", hostname: "scarlet-test", forward: "", log: () => {} });
  try {
    await net.status();
    const first = net.startedAt!;
    expect(performance.now() - first).toBeGreaterThan(0);
    await vi.waitFor(async () => {
      await net.status();
      expect(net.startedAt).toBeGreaterThan(first);
    }, { timeout: 10_000 });
  } finally {
    net.stop();
    await rm(dir, { recursive: true, force: true });
  }
});
