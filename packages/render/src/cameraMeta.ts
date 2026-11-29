/**
 * A camera's own word on its picture's colour, where ffprobe doesn't show it. Sony cameras write their Log curve and
 * gamut in an XML description of the clip (NonRealTimeMeta): inside the MP4's movie box, and beside it on the card as
 * `C0001M01.XML`. Its `CaptureGammaEquation` and `CaptureColorPrimaries` say "s-log3-cine" and "s-gamut3-cine".
 */
import { open, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { logName, type PictureColor } from "./hdr.js";
import { GAMUTS, gamutId } from "./logConversion.js";

/** The most of one box read looking for the description: a movie box is a few megabytes even for an hour's take. */
const MOST_BOX_BYTES = 32 * 1024 * 1024;
const MOST_SIDECAR_BYTES = 1024 * 1024;
const LOOKED_IN = new Set(["moov", "meta", "udta", "uuid", "xml "]);

/** The curve and gamut a camera's XML description names, when it names a Log curve. */
export function cameraXmlColor(xml: string): Pick<PictureColor, "log" | "gamut"> | undefined {
  const item = (name: string) => new RegExp(`name="${name}"[^>]*?value="([^"]*)"`, "i").exec(xml)?.[1]
    ?? new RegExp(`value="([^"]*)"[^>]*?name="${name}"`, "i").exec(xml)?.[1];
  const gamma = item("CaptureGammaEquation");
  const log = gamma ? logName([gamma]) : undefined;
  if (!log) return undefined;
  // Sony names S-Log3 shot in S-Gamut3.Cine "s-log3-cine" when it leaves the primaries out.
  const gamut = gamutId(item("CaptureColorPrimaries")) ?? (/cine/i.test(gamma!) ? "sgamut3cine" : undefined);
  return { log, ...(gamut && { gamut: GAMUTS[gamut].name }) };
}

/** The XML descriptions in an MP4 or MOV's top-level boxes, read without reading its pictures. */
async function embeddedXml(file: string, signal?: AbortSignal): Promise<string | undefined> {
  const handle = await open(file, "r");
  try {
    const { size } = await handle.stat();
    const header = Buffer.alloc(16);
    let offset = 0;
    for (let boxes = 0; boxes < 256 && offset + 8 <= size; boxes++) {
      signal?.throwIfAborted();
      const { bytesRead } = await handle.read(header, 0, 16, offset);
      if (bytesRead < 8) return undefined;
      let length = header.readUInt32BE(0), start = 8;
      const type = header.toString("latin1", 4, 8);
      if (length === 1) {
        if (bytesRead < 16) return undefined;
        length = Number(header.readBigUInt64BE(8));
        start = 16;
      } else if (length === 0) length = size - offset;
      if (length < start) return undefined;
      if (LOOKED_IN.has(type) && length - start <= MOST_BOX_BYTES) {
        const body = Buffer.alloc(length - start);
        await handle.read(body, 0, body.length, offset + start);
        const at = body.indexOf("NonRealTimeMeta");
        if (at >= 0) {
          const end = body.indexOf("</NonRealTimeMeta>", at);
          return body.toString("utf8", Math.max(0, at - 1), end > at ? end + 18 : Math.min(body.length, at + 256 * 1024));
        }
      }
      offset += length;
    }
    return undefined;
  } finally { await handle.close(); }
}

/** The description a Sony card keeps beside a clip: C0001.MP4's is C0001M01.XML. */
async function sidecarXml(file: string): Promise<string | undefined> {
  const base = file.slice(0, -path.extname(file).length);
  for (const name of [`${base}M01.XML`, `${base}M01.xml`]) {
    const info = await stat(name).catch(() => undefined);
    if (info?.isFile() && info.size <= MOST_SIDECAR_BYTES) return readFile(name, "utf8");
  }
  return undefined;
}

/**
 * The Log curve and gamut a camera wrote about a clip in its own metadata: the MP4's embedded description, else the
 * one beside it. Undefined when neither names a Log curve or the file can't be read.
 */
export async function cameraColor(file: string, signal?: AbortSignal): Promise<Pick<PictureColor, "log" | "gamut"> | undefined> {
  try {
    const embedded = await embeddedXml(file, signal);
    const found = embedded && cameraXmlColor(embedded);
    if (found) return found;
    const beside = await sidecarXml(file);
    return beside ? cameraXmlColor(beside) : undefined;
  } catch {
    signal?.throwIfAborted();
    return undefined;
  }
}
