import { deflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { inspectImageBytes } from "./imageInspect.js";

function pngChunk(type: string, data: Buffer): Buffer {
  const header = Buffer.alloc(8);
  header.writeUInt32BE(data.length, 0);
  header.write(type, 4, 4, "ascii");
  const crc = Buffer.alloc(4);
  return Buffer.concat([header, data, crc]);
}

function makePng(opts: {
  width: number;
  height: number;
  bitDepth?: number;
  colorType: number;
  scanlines: Buffer[];
  trns?: Buffer;
}): Buffer {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(opts.width, 0);
  ihdr.writeUInt32BE(opts.height, 4);
  ihdr[8] = opts.bitDepth ?? 8;
  ihdr[9] = opts.colorType;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const chunks = [pngChunk("IHDR", ihdr)];
  if (opts.trns) chunks.push(pngChunk("tRNS", opts.trns));
  chunks.push(pngChunk("IDAT", deflateSync(Buffer.concat(opts.scanlines))));
  chunks.push(pngChunk("IEND", Buffer.alloc(0)));
  return Buffer.concat([sig, ...chunks]);
}

function makeMinimalJpeg(width: number, height: number): Buffer {
  // SOI + SOF0 (length 11: 8-bit, height, width, 1 component) + EOI
  const buf = Buffer.alloc(2 + 2 + 11 + 2);
  buf[0] = 0xff;
  buf[1] = 0xd8;
  buf[2] = 0xff;
  buf[3] = 0xc0;
  buf.writeUInt16BE(11, 4);
  buf[6] = 8;
  buf.writeUInt16BE(height, 7);
  buf.writeUInt16BE(width, 9);
  buf[11] = 1;
  buf[15] = 0xff;
  buf[16] = 0xd9;
  return buf;
}

function makeWebpVp8x(width: number, height: number, alpha: boolean): Buffer {
  const buf = Buffer.alloc(30);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(22, 4);
  buf.write("WEBP", 8, "ascii");
  buf.write("VP8X", 12, "ascii");
  buf.writeUInt32LE(10, 16);
  buf[20] = alpha ? 0x10 : 0x00;
  const w = width - 1;
  const h = height - 1;
  buf[24] = w & 0xff;
  buf[25] = (w >> 8) & 0xff;
  buf[26] = (w >> 16) & 0xff;
  buf[27] = h & 0xff;
  buf[28] = (h >> 8) & 0xff;
  buf[29] = (h >> 16) & 0xff;
  return buf;
}

function makeWebpVp8l(width: number, height: number, alpha: boolean): Buffer {
  const buf = Buffer.alloc(25);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(17, 4);
  buf.write("WEBP", 8, "ascii");
  buf.write("VP8L", 12, "ascii");
  buf.writeUInt32LE(5, 16);
  buf[20] = 0x2f;
  const bits = ((width - 1) & 0x3fff) | (((height - 1) & 0x3fff) << 14) | ((alpha ? 1 : 0) << 28);
  buf.writeUInt32LE(bits >>> 0, 21);
  return buf;
}

describe("inspectImageBytes", () => {
  it("reads RGB PNG dimensions with hasAlpha false", () => {
    const png = makePng({
      width: 2,
      height: 1,
      colorType: 2,
      scanlines: [Buffer.from([0, 255, 0, 0, 0, 255, 0])],
    });
    expect(inspectImageBytes(png)).toEqual({
      mimeType: "image/png",
      ext: ".png",
      width: 2,
      height: 1,
      hasAlpha: false,
    });
  });

  it("distinguishes RGBA PNG with all opaque pixels from RGBA PNG with transparent pixels", () => {
    const opaque = makePng({
      width: 2,
      height: 1,
      colorType: 6,
      scanlines: [Buffer.from([0, 10, 20, 30, 255, 40, 50, 60, 255])],
    });
    expect(inspectImageBytes(opaque)).toEqual({
      mimeType: "image/png",
      ext: ".png",
      width: 2,
      height: 1,
      hasAlpha: false,
    });

    const transparent = makePng({
      width: 2,
      height: 1,
      colorType: 6,
      scanlines: [Buffer.from([0, 10, 20, 30, 255, 40, 50, 60, 0])],
    });
    expect(inspectImageBytes(transparent)).toEqual({
      mimeType: "image/png",
      ext: ".png",
      width: 2,
      height: 1,
      hasAlpha: true,
    });
  });

  it("reconstructs filtered PNG scanlines (Sub and Up) accurately when scanning alpha", () => {
    // Row 0 (Sub filter=1): pixel 0 = (10,20,30,255), pixel 1 delta = (0,0,0,0) -> recon alpha=255
    // Row 1 (Up filter=2): pixel 0 delta = (0,0,0,0) -> recon alpha=255, pixel 1 delta = (0,0,0,1) -> recon alpha=0
    const filtered = makePng({
      width: 2,
      height: 2,
      colorType: 6,
      scanlines: [
        Buffer.from([1, 10, 20, 30, 255, 0, 0, 0, 0]),
        Buffer.from([2, 0, 0, 0, 0, 0, 0, 0, 1]),
      ],
    });
    expect(inspectImageBytes(filtered)?.hasAlpha).toBe(true);

    const filteredOpaque = makePng({
      width: 2,
      height: 2,
      colorType: 6,
      scanlines: [
        Buffer.from([1, 10, 20, 30, 255, 0, 0, 0, 0]),
        Buffer.from([2, 0, 0, 0, 0, 0, 0, 0, 0]),
      ],
    });
    expect(inspectImageBytes(filteredOpaque)?.hasAlpha).toBe(false);
  });

  it("detects indexed PNG transparency via tRNS", () => {
    const indexedTransparent = makePng({
      width: 1,
      height: 1,
      colorType: 3,
      trns: Buffer.from([255, 0]),
      scanlines: [Buffer.from([0, 1])],
    });
    expect(inspectImageBytes(indexedTransparent)?.hasAlpha).toBe(true);

    const indexedOpaque = makePng({
      width: 1,
      height: 1,
      colorType: 3,
      trns: Buffer.from([255, 255]),
      scanlines: [Buffer.from([0, 0])],
    });
    expect(inspectImageBytes(indexedOpaque)?.hasAlpha).toBe(false);
  });

  it("reads JPEG and WebP dimensions and alpha flags", () => {
    expect(inspectImageBytes(makeMinimalJpeg(1280, 720))).toEqual({
      mimeType: "image/jpeg",
      ext: ".jpg",
      width: 1280,
      height: 720,
      hasAlpha: false,
    });
    expect(inspectImageBytes(makeWebpVp8x(1344, 756, true))).toEqual({
      mimeType: "image/webp",
      ext: ".webp",
      width: 1344,
      height: 756,
      hasAlpha: true,
    });
    expect(inspectImageBytes(makeWebpVp8l(512, 512, false))).toEqual({
      mimeType: "image/webp",
      ext: ".webp",
      width: 512,
      height: 512,
      hasAlpha: false,
    });
  });

  it("returns undefined for non-image or truncated payloads", () => {
    expect(inspectImageBytes(Buffer.from("not an image"))).toBeUndefined();
    expect(inspectImageBytes(Buffer.alloc(0))).toBeUndefined();
    expect(inspectImageBytes(Buffer.from([0x89, 0x50, 0x4e, 0x47]))).toBeUndefined();
  });
});
