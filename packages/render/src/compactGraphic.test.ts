import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { compactGraphicMovie } from "./compactGraphic.js";
import { resolveFfmpeg, resolveFfprobe, runCapture } from "./exec.js";

let dir: string, moving: string, solid: string;
const sha = (data: Buffer) => createHash("sha256").update(data).digest("hex");

async function fixture(name: string, change: boolean) {
  const path = join(dir, name);
  const filter = "color=c=red@0.5:s=96x64:r=30000/1001,format=yuva444p10le" +
    (change ? ",drawbox=x=6:y=12:w=21:h=7:color=blue:t=fill:enable='between(n,3,7)'" : "");
  await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", filter, "-frames:v", "12",
    "-c:v", "prores_ks", "-profile:v", "4444", "-q:v", "1", "-pix_fmt", "yuva444p10le", "-alpha_bits", "16", "-threads:v", "1", path]);
  return path;
}

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "scarlet-compact-"));
  moving = await fixture("moving.mov", true);
  solid = await fixture("solid.mov", false);
});
afterAll(async () => { await rm(dir, { recursive: true, force: true }); });

async function packets(file: string) {
  const { stdout } = await runCapture(resolveFfprobe(), ["-v", "error", "-show_packets", "-show_data_hash", "sha256",
    "-show_entries", "packet=pts,dts,duration,size,data_hash:stream=codec_tag_string,pix_fmt,time_base,duration_ts,nb_frames", "-of", "json", file]);
  return JSON.parse(stdout.toString());
}

async function frames(file: string, start?: number) {
  const { stdout } = await runCapture(resolveFfmpeg(), ["-v", "error", ...(start ? ["-ss", String(start)] : []),
    "-i", file, "-pix_fmt", "yuva444p10le", "-f", "framemd5", "pipe:1"]);
  return stdout.toString();
}

it("keeps every packet, timestamp, alpha frame and seek into a hold while sharing identical packets", async () => {
  const output = join(dir, "compact.mov");
  const before = await readFile(moving);
  let verified: string | undefined;
  expect(await compactGraphicMovie(moving, output, { sourceHash: sha(before), onHash: hex => { verified = hex; } })).toBe(true);
  expect(await readFile(moving)).toEqual(before);
  const result = await readFile(output);
  expect(result.length).toBeLessThan(before.length / 2);
  expect(verified).toBe(sha(result));
  const original = await packets(moving);
  expect(original.packets).toHaveLength(12);
  expect(new Set(original.packets.map((p: { data_hash: string }) => p.data_hash)).size).toBe(2);
  expect(await packets(output)).toEqual(original);
  expect(await frames(output)).toBe(await frames(moving));
  expect(await frames(output, 0.17)).toBe(await frames(moving, 0.17));
  const again = join(dir, "again.mov");
  expect(await compactGraphicMovie(output, again)).toBe(false);
  await expect(stat(again)).rejects.toMatchObject({ code: "ENOENT" });
});

// Exercise a large MOV's extended mdat and 64-bit offsets using the same single chunk as the tiny fixture.
function extendedMovie(src: Buffer) {
  const wide = src.indexOf("wide") - 4;
  const stco = src.indexOf("stco") - 4;
  expect(src.readUInt32BE(wide)).toBe(8);
  expect(src.readUInt32BE(stco + 12)).toBe(1);
  const result = Buffer.concat([src.subarray(0, stco + 16), Buffer.alloc(4), src.subarray(stco + 16)]);
  result.writeUInt32BE(1, wide);
  result.write("mdat", wide + 4);
  result.writeBigUInt64BE(BigInt(src.readUInt32BE(wide + 8) + 8), wide + 8);
  result.write("co64", stco + 4);
  for (const kind of ["moov", "trak", "mdia", "minf", "stbl", "co64"]) {
    const at = result.indexOf(kind) - 4;
    result.writeUInt32BE(result.readUInt32BE(at) + 4, at);
  }
  return result;
}

it("preserves a uniform-size single-chunk movie with extended offsets", async () => {
  const input = join(dir, "large.mov"), output = join(dir, "large.compact.mov");
  const bytes = extendedMovie(await readFile(solid));
  expect(bytes.readUInt32BE(bytes.indexOf("stsz") + 8)).toBeGreaterThan(0);
  await writeFile(input, bytes);
  expect(await compactGraphicMovie(input, output)).toBe(true);
  expect((await readFile(output)).includes("co64")).toBe(true);
  expect(await packets(output)).toEqual(await packets(input));
  expect(await frames(output)).toBe(await frames(input));
});

it("compares the full packet even if every size matches", async () => {
  const input = join(dir, "distinct.mov"), output = join(dir, "distinct.compact.mov");
  const data = await readFile(solid);
  const size = data.readUInt32BE(data.indexOf("stsz") + 8);
  const start = data.indexOf("mdat") + 4;
  for (let i = 0; i < 12; i++) data[start + (i + 1) * size - 1] = i;
  await writeFile(input, data);
  expect(await compactGraphicMovie(input, output)).toBe(false);
  await expect(stat(output)).rejects.toMatchObject({ code: "ENOENT" });
});

it("declines malformed or unsupported sources without creating an output", async () => {
  const input = join(dir, "bad.mov"), output = join(dir, "bad.compact.mov");
  const original = await readFile(solid);
  const badOffset = Buffer.from(original);
  badOffset.writeUInt32BE(0, badOffset.indexOf("stco") + 12);
  const wrongCodec = Buffer.from(original);
  wrongCodec.write("avc1", wrongCodec.indexOf("ap4h"));
  const hugeCount = Buffer.from(original);
  hugeCount.writeUInt32BE(0xffffffff, hugeCount.indexOf("stsz") + 12);
  for (const sample of [Buffer.alloc(8), original.subarray(0, -1), badOffset, wrongCodec, hugeCount]) {
    await writeFile(input, sample);
    expect(await compactGraphicMovie(input, output)).toBe(false);
    await expect(stat(output)).rejects.toMatchObject({ code: "ENOENT" });
  }
});

it("cleans up a stale source hash, cancellation or failed handoff and never overwrites another file", async () => {
  const output = join(dir, "owned.mov");
  const original = await readFile(moving);
  const fail = () => { throw new Error("handoff failed"); };
  expect(await compactGraphicMovie(moving, output, { sourceHash: "0".repeat(64), onHash: fail })).toBe(false);
  await expect(stat(output)).rejects.toMatchObject({ code: "ENOENT" });
  await expect(compactGraphicMovie(moving, output, { signal: AbortSignal.abort() })).rejects.toMatchObject({ name: "AbortError" });
  await expect(compactGraphicMovie(moving, output, { onHash: fail })).rejects.toThrow("handoff failed");
  await expect(stat(output)).rejects.toMatchObject({ code: "ENOENT" });
  await writeFile(output, "leave me alone");
  await expect(compactGraphicMovie(moving, output)).rejects.toMatchObject({ code: "EEXIST" });
  expect(await readFile(output, "utf8")).toBe("leave me alone");
  expect(await readFile(moving)).toEqual(original);
});
