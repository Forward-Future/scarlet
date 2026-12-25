import { createHash } from "node:crypto";
import { Agent as HttpAgent, request as httpRequest, type ClientRequestArgs, type IncomingMessage } from "node:http";
import { Readable, Transform, type Duplex } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGunzip, createGzip } from "node:zlib";
import { computerKinds } from "@scarlet/shared";
import { z } from "zod/v3";
import { HttpError } from "../errors.js";
import type { HeldAnswer, HeldFor } from "./heldAnswers.js";

/** Where every Scarlet listens inside the editor's Tailscale account (scarlet-net). */
export const LINK_PORT = 43872;
/** How long the Scarlet that answers has been running, in ms. */
export const UPTIME_HEADER = "x-scarlet-uptime";
/**
 * Between two Scarlets a large JSON answer travels gzipped: the one asking says it can unpack it, the one answering says
 * how long it is unpacked. A Scarlet from before either knows neither, and both get plain JSON. The headers are the link's
 * own because scarlet-net's proxy (Go's) asks for and undoes the standard encoding before an answer leaves the computer.
 */
export const PACK_HEADER = "x-scarlet-pack";
export const UNPACKED_HEADER = "x-scarlet-unpacked";
/** The hash of the answer the asking computer still has, and the reply that the answer is the same one. */
export const HELD_HEADER = "x-scarlet-held";
export const SAME_HEADER = "x-scarlet-same";
/** A larger answer goes as it is, and one that says it unpacks to more is refused. */
export const MAX_PACKED_BYTES = 64 * 1024 * 1024;
const MIN_PACKED_BYTES = 1024;
/** The connection led to a Scarlet that has stopped since. Another one runs there now. */
export class EarlierRun extends Error {}
export const DeviceId = z.string().uuid();
/** What two Scarlets tell each other when they first meet in the account. */
export const Hello = z.object({ managedServer: z.boolean().optional(), id: DeviceId, name: z.string().trim().min(1).max(100),
  kind: z.enum(computerKinds).optional().catch(undefined) });
export type Hello = z.infer<typeof Hello>;

/** On a moved project's records sent packed (packedRecords.ts): the hash of the text they unpack to. */
export const PACKED_HEADER = "x-scarlet-packed-records";

export const forwardHeaders = (src: Headers) => {
  const out: Record<string, string> = {};
  for (const name of [
    "content-type", "content-length", "accept", "range", "if-none-match", "if-range",
    "x-scarlet-request-id", "x-scarlet-download", "x-scarlet-offset", PACKED_HEADER,
  ]) {
    const v = src.get(name);
    if (v) out[name] = v;
  }
  return out;
};

/** True when a caller cancelled the request (e.g., page navigation), not when a request timed out. */
export function isClientAbort(signal?: AbortSignal | null): boolean {
  return !!signal?.aborted && (signal.reason as { name?: string } | undefined)?.name !== "TimeoutError";
}

/** Persistent HTTP/1.1 keep-alive pool for one linked computer, backed by scarlet-net's CONNECT dialer. */
export class PeerAgent extends HttpAgent {
  constructor(private readonly dialer: () => Promise<Duplex>) {
    super({
      keepAlive: true,
      keepAliveMsecs: 15_000,
      maxSockets: 16,
      maxFreeSockets: 4,
      scheduling: "lifo",
    });
  }

  override createConnection(
    options: ClientRequestArgs,
    callback?: (err: Error | null, stream: Duplex) => void,
  ): Duplex | null | undefined {
    if (!callback) throw new Error("PeerAgent requires an async createConnection callback.");
    void options;
    this.dialer().then(
      socket => callback(null, socket),
      err => callback(err instanceof Error ? err : new Error(String(err)), undefined as unknown as Duplex),
    );
    return undefined;
  }
}

const hashOf = (text: Uint8Array) => createHash("sha256").update(text).digest("base64url");

/**
 * The link's answer to another computer, gzipped when that computer can read it and it is JSON large enough to gain. When
 * that computer still has the same answer, it is only told so.
 */
export async function packAnswer(req: Request, response: Response): Promise<Response> {
  // A stream has no length to give, so it is never held up here.
  const bytes = Number(response.headers.get("content-length"));
  if (req.headers.get(PACK_HEADER) !== "gzip" || req.method === "HEAD" || !response.body || response.status === 206 ||
      !(bytes >= MIN_PACKED_BYTES && bytes <= MAX_PACKED_BYTES) || response.headers.has("content-encoding") ||
      !/^application\/json(?:;|$)/i.test(response.headers.get("content-type") ?? "")) return response;
  const headers = new Headers(response.headers);
  headers.delete("content-length");
  headers.set(UNPACKED_HEADER, String(bytes));
  const held = req.method === "GET" && response.status === 200 ? req.headers.get(HELD_HEADER) : null;
  let body = response.body;
  if (held) {
    const text = new Uint8Array(await response.arrayBuffer());
    if (hashOf(text) === held) {
      headers.set(SAME_HEADER, "1");
      return new Response(null, { status: 200, headers });
    }
    body = new Response(text).body!;
  }
  const gzip = createGzip({ chunkSize: 64 * 1024 });
  // A failure on either side ends both, and the other computer sees an answer cut short.
  pipeline(Readable.fromWeb(body as never), gzip).catch(() => {});
  return new Response(Readable.toWeb(gzip) as ReadableStream<Uint8Array>, { status: response.status, headers });
}

/** Unpacks an answer to exactly the length it said, or fails. `keep` gets one that arrived whole. */
function unpack(packed: Readable, length: number, keep?: (answer: HeldAnswer) => void): Readable {
  let bytes = 0;
  const parts: Buffer[] = [], hash = createHash("sha256");
  if (keep) packed.on("data", (part: Buffer) => { parts.push(part); });
  const exact = new Transform({
    transform(chunk: Buffer, _, done) {
      bytes += chunk.length;
      if (bytes > length) done(new Error("The answer is longer than it said."));
      else {
        if (keep) hash.update(chunk);
        done(null, chunk);
      }
    },
    flush(done) {
      if (bytes !== length) { done(new Error("The answer is shorter than it said.")); return; }
      keep?.({ hash: hash.digest("base64url"), packed: Buffer.concat(parts), length });
      done();
    },
  });
  pipeline(packed, createGunzip({ chunkSize: 64 * 1024 }), exact).catch(() => {});
  return exact;
}

function toWebResponse(response: IncomingMessage, method?: string, held?: HeldAnswer, keep?: (answer: HeldAnswer) => void): Response {
  const headers = new Headers();
  for (const name of ["content-type","content-length","content-range","accept-ranges","content-disposition","cache-control","etag","last-modified","x-scarlet-next-start","x-scarlet-playback-deferred","x-scarlet-progressive","x-scarlet-playback-windows",UPTIME_HEADER]) {
    const v = response.headers[name];
    if (typeof v === "string") headers.set(name, v);
  }
  const status = response.statusCode ?? 502;
  if (method === "HEAD" || [204, 304].includes(status)) { response.resume(); return new Response(null, { status, headers }); }
  const unpacked = response.headers[UNPACKED_HEADER];
  if (unpacked === undefined) return new Response(Readable.toWeb(response) as ReadableStream<Uint8Array>, { status, headers });
  const length = Number(unpacked), same = response.headers[SAME_HEADER] === "1";
  if (!Number.isInteger(length) || length < 0 || length > MAX_PACKED_BYTES || (same && held?.length !== length)) {
    response.destroy();
    throw new HttpError(502, "linked_device", "The other device sent an answer that can’t be read.");
  }
  headers.set("content-length", String(length));
  if (same) response.resume();
  const text = same ? unpack(Readable.from([held!.packed]), length) : unpack(response, length, response.statusCode === 200 ? keep : undefined);
  return new Response(Readable.toWeb(text) as ReadableStream<Uint8Array>, { status, headers });
}

export async function send(socket: Duplex, path: string, init: RequestInit = {}): Promise<Response> {
  const response = await new Promise<IncomingMessage>((resolve, reject) => {
    const req = httpRequest({ method: init.method ?? "GET", path, headers: forwardHeaders(new Headers(init.headers)),
      createConnection: () => socket, signal: init.signal ?? undefined }, resolve);
    req.on("error", reject);
    if (init.body == null) req.end();
    else if (typeof init.body === "string" || Buffer.isBuffer(init.body)) req.end(init.body);
    else void pipeline(Readable.fromWeb(init.body as never), req).catch(reject);
  });
  return toWebResponse(response, init.method);
}

/**
 * Send a request over a peer's persistent keep-alive pool. If an idle pooled socket had gone stale and failed before
 * headers arrived, transparently retry once on a fresh socket so the caller never sees a false disconnect.
 */
export async function sendOverAgent(agent: HttpAgent, path: string, init: RequestInit = {}, answers?: HeldFor): Promise<Response> {
  const replayable = init.body == null || typeof init.body === "string" || Buffer.isBuffer(init.body);
  const headers = forwardHeaders(new Headers(init.headers));
  if (init.method !== "HEAD" && !headers.range) headers[PACK_HEADER] = "gzip";
  const remember = (init.method ?? "GET") === "GET" && headers[PACK_HEADER] ? answers : undefined;
  const held = remember?.get(path);
  if (held) headers[HELD_HEADER] = held.hash;
  const keep = remember && ((answer: HeldAnswer) => remember.put(path, answer));
  const attempt = () => new Promise<{ response: IncomingMessage } | { retry: true }>((resolve, reject) => {
    let settled = false;
    const req = httpRequest({
      agent,
      host: "scarlet.peer",
      port: LINK_PORT,
      method: init.method ?? "GET",
      path,
      headers,
      signal: init.signal ?? undefined,
    }, response => {
      if (settled) { response.resume(); return; }
      settled = true;
      resolve({ response });
    });
    req.on("error", err => {
      if (settled) return;
      settled = true;
      // One that crashed may have done what it was asked, so only its caller can ask again.
      if (req.reusedSocket && replayable && !init.signal?.aborted && !(err instanceof EarlierRun)) {
        resolve({ retry: true });
        return;
      }
      reject(err);
    });
    if (init.body == null) req.end();
    else if (typeof init.body === "string" || Buffer.isBuffer(init.body)) req.end(init.body);
    else void pipeline(Readable.fromWeb(init.body as never), req).catch(err => {
      if (!settled) { settled = true; reject(err); }
    });
  });

  const first = await attempt();
  if ("retry" in first) {
    const second = await attempt();
    if ("retry" in second) throw new HttpError(503, "device_offline", "That computer isn’t reachable right now.");
    return toWebResponse(second.response, init.method, held, keep);
  }
  return toWebResponse(first.response, init.method, held, keep);
}

/** What another computer sent, as a request or a reply: it stops reading once there is more than `maxBytes`. */
export async function readBounded(message: Pick<Request, "body">, maxBytes: number): Promise<Buffer> {
  const reader = message.body?.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  if (!reader) throw new HttpError(400, "device_request", "Missing message.");
  for (;;) {
    const part = await reader.read();
    if (part.done) break;
    bytes += part.value.length;
    if (bytes > maxBytes) {
      await reader.cancel();
      throw new HttpError(413, "device_request", "Message is too large.");
    }
    chunks.push(part.value);
  }
  return Buffer.concat(chunks);
}

const readBoundedText = async (message: Pick<Request, "body">, maxBytes: number) => (await readBounded(message, maxBytes)).toString("utf8");

export async function readBoundedJson(message: Pick<Request, "body">, maxBytes: number): Promise<unknown> {
  try {
    return JSON.parse(await readBoundedText(message, maxBytes));
  } catch (err) {
    if (err instanceof HttpError) throw err;
    throw new HttpError(400, "device_request", "Invalid message.");
  }
}

export async function readReply<T>(response: Response, maxBytes = 8 * 1024 * 1024): Promise<T> {
  if (!response.ok) {
    const body = await readBoundedJson(response, 64 * 1024).catch(() => null) as { error?: { code?: string; message?: string; details?: unknown } } | null;
    const code = typeof body?.error?.code === "string" && body.error.code ? body.error.code : "linked_device";
    throw new HttpError(response.status, code, body?.error?.message ?? "The other device couldn’t finish the request.", body?.error?.details);
  }
  return await readBoundedJson(response, maxBytes) as T;
}
