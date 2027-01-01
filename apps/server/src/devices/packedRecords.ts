import { promisify } from "node:util";
// Not by name: Node before 22.15 has no zstd, and importing a missing name would stop the engine from starting.
import zlib from "node:zlib";
import { HttpError } from "../errors.js";
import { digest } from "./files.js";
import { PACKED_HEADER, readBounded } from "./transport.js";

/**
 * A moved project's records hold every saved version of its timeline, nearly the same text again and again, further apart
 * than gzip looks back. They travel as zstd once the receiving computer has said that it can unpack them.
 */
const PACKING = "zstd";
/** The receiver couldn't unpack a list. It is sent again as plain text. */
export const UNPACK_FAILED = "move_unpack";
/** Smaller lists go as they are. */
export const MIN_PACKED_BYTES = 64 * 1024;
/** How far back repeats are found, 32 MB. The receiver holds this much while it unpacks. */
const WINDOW_LOG = 25;

/** What this computer can unpack, as it tells one that is about to send a project. */
export const unpacks = (): string[] => typeof zlib.zstdDecompress === "function" ? [PACKING] : [];

/** The list packed on zlib's own threads, or nothing when it should go as plain text. */
export async function packRecords(text: string, hash: string, theirs: unknown): Promise<RequestInit | undefined> {
  if (!Array.isArray(theirs) || !theirs.includes(PACKING) || typeof zlib.zstdCompress !== "function") return undefined;
  const plain = Buffer.from(text);
  if (plain.length < MIN_PACKED_BYTES) return undefined;
  const { constants: c } = zlib;
  try {
    const body = await promisify(zlib.zstdCompress)(plain, { params: {
      [c.ZSTD_c_compressionLevel]: 3, [c.ZSTD_c_enableLongDistanceMatching]: 1, [c.ZSTD_c_windowLog]: WINDOW_LOG,
    } });
    return { method: "POST", body, headers: { [PACKED_HEADER]: hash } };
  } catch { return undefined; } // Such as too little memory for the window.
}

/** The text of a list, packed or not. No more than `maxBytes` of it is unpacked, and text that isn't what was sent is refused. */
export async function readRecords(message: Pick<Request, "body">, packedHash: string | null, maxBytes: number): Promise<string> {
  // All of it first, so the sender hears a refusal rather than a connection that closes while it is still sending.
  const sent = await readBounded(message, maxBytes);
  if (packedHash === null) return sent.toString("utf8");
  const failed = () => new HttpError(400, UNPACK_FAILED, "The project records could not be verified.");
  if (!unpacks().length) throw failed();
  const text = await promisify(zlib.zstdDecompress)(sent, {
    chunkSize: 256 * 1024, maxOutputLength: maxBytes, params: { [zlib.constants.ZSTD_d_windowLogMax]: WINDOW_LOG },
  }).catch((error: NodeJS.ErrnoException) => {
    throw error.code === "ERR_BUFFER_TOO_LARGE" ? new HttpError(413, "device_request", "Message is too large.") : failed();
  });
  if (digest(text) !== packedHash) throw failed();
  return text.toString("utf8");
}
