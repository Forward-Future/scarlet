import { once } from "node:events";
import { Agent, createServer, type RequestListener } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { connect } from "node:net";
import { gunzipSync, gzipSync } from "node:zlib";
import { getRequestListener } from "@hono/node-server";
import { afterEach, expect, it } from "vitest";
import { MAX_PACKED_BYTES, PACK_HEADER, packAnswer, PeerAgent, sendOverAgent, UNPACKED_HEADER } from "./transport.js";

const clean: Array<() => void> = [];
afterEach(() => { for (const f of clean.splice(0).reverse()) f(); });

async function listening(listener: RequestListener) {
  const server = createServer(listener);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const agent = new PeerAgent(async () => {
    const socket = connect((server.address() as AddressInfo).port, "127.0.0.1");
    await once(socket, "connect");
    return socket;
  });
  clean.push(() => { agent.destroy(); server.closeAllConnections(); server.close(); });
  return agent;
}
/** A computer that answers as the link's own listener does. `wire` sees each answer as it leaves. */
const computer = (answer: (req: Request) => Response, wire?: (r: Response) => void) => listening(getRequestListener(async req => {
  const out = packAnswer(req, answer(req));
  wire?.(out);
  return out;
}));
const text = JSON.stringify({ words: Array.from({ length: 20_000 }, (_, i) => `word ${i} ünï`) });
const json = (body = text, headers: Record<string, string> = {}, status = 200) => new Response(body, { status,
  headers: { "content-type": "application/json", "content-length": String(Buffer.byteLength(body)), ...headers } });

it("packs a large JSON answer and gives the reader the same bytes, length and status", async () => {
  let sent: Response | undefined;
  const agent = await computer(() => json(text, { etag: '"a"' }, 201), r => { sent = r; });
  const got = await sendOverAgent(agent, "/x", { method: "POST", body: "{}" });
  expect(sent!.headers.get(UNPACKED_HEADER)).toBe(String(Buffer.byteLength(text)));
  // scarlet-net's proxy undoes the standard encoding before an answer leaves the computer, so it is never named.
  expect(sent!.headers.has("content-encoding")).toBe(false);
  expect(got.status).toBe(201);
  expect(got.headers.get("content-type")).toBe("application/json");
  expect(got.headers.get("content-length")).toBe(String(Buffer.byteLength(text)));
  expect(got.headers.get("etag")).toBe('"a"');
  expect(got.headers.has(UNPACKED_HEADER)).toBe(false);
  expect(await got.text()).toBe(text);
});

it("sends far fewer bytes", async () => {
  const req = new Request("http://x/", { headers: { [PACK_HEADER]: "gzip" } });
  const bytes = Buffer.from(await packAnswer(req, json()).arrayBuffer());
  expect(bytes.length).toBeLessThan(Buffer.byteLength(text) / 3);
  expect(gunzipSync(bytes).toString()).toBe(text);
});

it("leaves alone what isn't large JSON of a known length", () => {
  const ask = (init: RequestInit = {}) => new Request("http://x/", { ...init, headers: { [PACK_HEADER]: "gzip" } });
  const plain = [
    json("{}"),
    json(text, { "content-type": "video/mp4" }),
    json(text, { "content-type": "text/event-stream" }),
    json(text, { "content-type": "application/x-ndjson" }),
    json(text, { "content-encoding": "br" }),
    json(text, { "content-range": "bytes 0-9/10" }, 206),
    json(text, { "content-length": String(MAX_PACKED_BYTES + 1) }),
    // A stream, such as an export that writes spaces while it works, doesn't know its length.
    new Response(new Response(text).body, { headers: { "content-type": "application/json" } }),
    new Response(null, { status: 304 }),
  ];
  for (const answer of plain) expect(packAnswer(ask(), answer)).toBe(answer);
  const large = json();
  expect(packAnswer(ask({ method: "HEAD" }), large)).toBe(large);
});

it("sends an older Scarlet, which doesn't ask, plain JSON", () => {
  const answer = json();
  expect(packAnswer(new Request("http://x/", { headers: { "accept-encoding": "gzip" } }), answer)).toBe(answer);
});

it("reads the plain JSON an older Scarlet answers with", async () => {
  const agent = await listening((_, res) => { res.setHeader("content-type", "application/json"); res.end(text); });
  expect(await (await sendOverAgent(agent, "/x")).text()).toBe(text);
});

it("doesn't ask for a packed answer to a range or HEAD request", async () => {
  const asked: unknown[] = [];
  const agent = await listening((req, res) => { asked.push(req.headers[PACK_HEADER]); res.end(); });
  await (await sendOverAgent(agent, "/x")).text();
  await (await sendOverAgent(agent, "/x", { headers: { range: "bytes=0-1" } })).text();
  await sendOverAgent(agent, "/x", { method: "HEAD" });
  expect(asked).toEqual(["gzip", undefined, undefined]);
});

const packedReply = (body: Buffer, unpacked: number | string): RequestListener => (_, res) => {
  res.writeHead(200, { "content-type": "application/json", [UNPACKED_HEADER]: String(unpacked) });
  res.end(body);
};
it("stops unpacking at the announced length, and fails on a short or damaged answer", async () => {
  const bomb = gzipSync(Buffer.alloc(8 * 1024 * 1024));
  const good = gzipSync(text), size = Buffer.byteLength(text);
  const damaged = Buffer.from(good); damaged.fill(0, damaged.length >> 1);
  for (const [body, unpacked] of [[bomb, 2048], [good, size + 1], [good.subarray(0, good.length >> 1), size], [damaged, size]] as const) {
    const agent = await listening(packedReply(body, unpacked));
    await expect((await sendOverAgent(agent, "/x")).text()).rejects.toThrow();
  }
});

it("refuses an answer that says it unpacks to more than any computer sends", async () => {
  for (const unpacked of [MAX_PACKED_BYTES + 1, "x", -1]) {
    const agent = await listening(packedReply(gzipSync(text), unpacked));
    await expect(sendOverAgent(agent, "/x")).rejects.toThrow();
  }
});

it("fails, and never ends early as if complete, when the connection drops midway", async () => {
  const good = gzipSync(text);
  let socket: Socket | undefined;
  const agent = await listening((req, res) => {
    socket = req.socket;
    res.writeHead(200, { "content-type": "application/json", [UNPACKED_HEADER]: String(Buffer.byteLength(text)) });
    res.write(good.subarray(0, good.length >> 1));
  });
  const reader = (await sendOverAgent(agent, "/x")).body!.getReader();
  await reader.read();
  socket!.destroy();
  await expect((async () => { while (!(await reader.read()).done); })()).rejects.toThrow();
});

it("stops the answer at its source when the reader leaves midway", async () => {
  let cancelled = 0;
  const chunk = new Uint8Array(64 * 1024);
  const agent = await computer(() => new Response(new ReadableStream({
    // Never ends, so only being told to stop ends it.
    async pull(c) { await new Promise(r => setTimeout(r, 1)); crypto.getRandomValues(chunk); c.enqueue(chunk.slice()); },
    cancel() { cancelled++; },
  }), { headers: { "content-type": "application/json", "content-length": String(MAX_PACKED_BYTES) } }));
  const reader = (await sendOverAgent(agent, "/x")).body!.getReader();
  await reader.read();
  await reader.cancel();
  await expect.poll(() => cancelled, { timeout: 10_000 }).toBe(1);
});

it("gives its connection back for the next request", async () => {
  let connections = 0;
  const server = createServer(getRequestListener(req => packAnswer(req, json())));
  server.on("connection", () => { connections++; });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const agent = new Agent({ keepAlive: true });
  agent.createConnection = ((_: unknown, done: (e: Error | null, s: Socket) => void) => {
    const socket = connect((server.address() as AddressInfo).port, "127.0.0.1", () => done(null, socket));
  }) as never;
  clean.push(() => { agent.destroy(); server.closeAllConnections(); server.close(); });
  for (let i = 0; i < 4; i++) {
    expect(await (await sendOverAgent(agent, "/x")).text()).toBe(text);
    await new Promise(r => setImmediate(r));
  }
  expect(connections).toBe(1);
});
