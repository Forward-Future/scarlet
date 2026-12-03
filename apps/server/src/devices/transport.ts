import { request as httpRequest, type IncomingMessage } from "node:http";
import { Readable, type Duplex } from "node:stream";
import { pipeline } from "node:stream/promises";
import { z } from "zod/v3";
import { HttpError } from "../errors.js";

/** Where every Scarlet listens inside the editor's Tailscale account (scarlet-net). */
export const LINK_PORT = 43872;
export const DeviceId = z.string().uuid();
/** What two Scarlets tell each other when they first meet in the account. */
export const Hello = z.object({ id: DeviceId, name: z.string().trim().min(1).max(100) });
export type Hello = z.infer<typeof Hello>;

export const forwardHeaders = (src: Headers) => {
  const out: Record<string, string> = {};
  for (const name of ["content-type", "content-length", "accept", "range", "if-none-match", "if-range", "x-scarlet-request-id"]) {
    const v = src.get(name);
    if (v) out[name] = v;
  }
  return out;
};

export async function send(socket: Duplex, path: string, init: RequestInit = {}): Promise<Response> {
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

export async function readBoundedText(req: Request, maxBytes: number): Promise<string> {
  const reader = req.body?.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  if (!reader) throw new HttpError(400, "device_request", "Missing request.");
  for (;;) {
    const part = await reader.read();
    if (part.done) break;
    bytes += part.value.length;
    if (bytes > maxBytes) {
      await reader.cancel();
      throw new HttpError(413, "device_request", "Request is too large.");
    }
    chunks.push(part.value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export async function readBoundedJson(req: Request, maxBytes: number): Promise<unknown> {
  try {
    return JSON.parse(await readBoundedText(req, maxBytes));
  } catch (err) {
    if (err instanceof HttpError) throw err;
    throw new HttpError(400, "device_request", "Invalid request body.");
  }
}

export async function readReply<T>(response: Response): Promise<T> {
  if (!response.ok) {
    const body = await response.json().catch(() => null) as { error?: { message?: string } } | null;
    throw new HttpError(response.status, "linked_device", body?.error?.message ?? "The other device couldn’t finish the request.");
  }
  return await response.json() as T;
}
