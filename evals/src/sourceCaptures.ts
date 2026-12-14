/** Recheck sourcePass evidence against its recordings before using any pixels in an offline eval. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { resolveMediaFile } from "../../packages/render/dist/assetPath.js";
import { extractFrame } from "../../packages/render/dist/frame.js";
import { MediaAsset, type Project } from "../../packages/timeline/src/index.ts";
import { checkedPath, fileComponent, readJson } from "./paths.ts";
import { matchReel, readReelIndex } from "./publicPostReel.ts";
import type { Exclusion } from "./sourceAlignment.ts";
import { edgeMatte } from "./sourcePlacement.ts";
import { checkCues } from "./sourcePass.ts";

type Receipt = ReturnType<ReturnType<typeof matchReel>>;
type Origin = { tool: "media_frame"; mediaId: string; t: number; area: unknown };
interface Source { file: string; origin: Origin; author: string; parentFile?: string }
interface Cue { fullFrame?: boolean; group?: boolean; mediaId: string; start: number; end: number; kind: string; sources: Source[]; gap?: string }
interface Fingerprint { project: string; head: string; skill: string }
interface Evidence extends Fingerprint {
  task: string; model: string; effort: string; unchanged: boolean; cues: Cue[];
  files: Record<string, string>; publicOrigins?: Record<string, Receipt>;
  passes?: { task: string; model: string }[]; filePass?: Record<string, number>;
}
interface Input extends Fingerprint { media: { id: string; duration: number; hash: string }[] }
const digest = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
export const fileHash = (file: string) => digest(readFileSync(file));

function checkPixels(expected: Buffer, frame: Buffer) {
  assert(expected.readUInt32BE(16) === frame.readUInt32BE(16) && expected.readUInt32BE(20) === frame.readUInt32BE(20),
    "Capture geometry changed");
  if (frame.equals(expected)) return { identical: true };
  // PNG encoders and hardware decoders can differ. Compare the decoded image as well as the manifest hash.
  const gray = (input: Buffer) => execFileSync("ffmpeg", ["-v", "error", "-nostdin", "-threads", "1",
    "-filter_threads", "1", "-i", "pipe:0", "-vf", "scale=240:140:flags=area,format=gray", "-f", "rawvideo", "pipe:1"],
  { input, timeout: 20_000 });
  const a = gray(expected), b = gray(frame);
  assert(a.length === b.length && a.length === 240 * 140);
  const meanGrayError = a.reduce((sum, v, i) => sum + Math.abs(v - b[i]!), 0) / a.length;
  assert(meanGrayError < 3, "Capture differs from its cited frame");
  return { identical: false, meanGrayError };
}

export async function verifyCaptures(project: Project, duration: number, mediaRoot: string,
  dir: string, reel: string | undefined, excluded: Exclusion[]) {
  const at = (file: string) => checkedPath(dir, join(dir, fileComponent(file)));
  const input = readJson<Input>(at("input.json")), evidence = readJson<Evidence>(at("evidence.json"));
  assert(input.project && input.head && input.skill && input.project === evidence.project && input.head === evidence.head &&
    input.skill === evidence.skill && evidence.unchanged === true, "Source pass fingerprint mismatch");
  const inputs = new Map(input.media.map(m => [m.id, m]));
  assert(inputs.size === input.media.length, "Ambiguous source IDs");
  const receipt = reel && matchReel(readReelIndex(reel), input.media);
  const origins = new Map<string, Origin>();
  for (const cue of evidence.cues) for (const { file, origin } of cue.sources) {
    if (origins.has(file)) assert.deepEqual(origins.get(file), origin, "Conflicting capture origins");
    origins.set(file, origin);
  }
  const durations = new Map(input.media.map(m => [m.id, m.duration]));
  const { cues } = checkCues(evidence, durations, origins, true) as { cues: Cue[] };
  function recording(id: string) {
    const src = inputs.get(id);
    assert(src?.hash && src.duration > 0, "Unknown source recording " + id);
    const matches = project.media.filter(m => m.hash === src.hash && m.duration !== undefined && Math.abs(m.duration - src.duration) < 0.002);
    const asset = matches.find(m => m.id === id) ?? (matches.length === 1 ? matches[0] : undefined);
    assert(asset?.kind === "video", "No unambiguous shared source clock " + id);
    return asset;
  }
  const blocked = excluded.map(r => {
    assert(Number.isFinite(r.start) && Number.isFinite(r.end) && r.start >= 0 && r.start < r.end &&
      r.end <= (durations.get(r.mediaId) ?? 0), "Invalid source exclusion");
    return { ...r, mediaId: recording(r.mediaId).id };
  });
  const files = new Map<string, Source & { image: MediaAsset; data: Buffer; proof: Receipt;
    check: ReturnType<typeof checkPixels>; reading: boolean }>();
  for (const cue of cues) {
    const camera = recording(cue.mediaId);
    for (const s of cue.sources) {
      const { file, origin } = s, reading = cue.kind === "reading", old = files.get(file);
      if (old) {
        assert(old.reading === reading && old.author === s.author && old.parentFile === s.parentFile, "Conflicting source identity");
        continue;
      }
      const data = readFileSync(at(file)), hash = digest(data);
      assert(data.length > 24 && hash === evidence.files[file] && data.subarray(0, 8).toString("hex") === "89504e470d0a1a0a",
        "Invalid capture " + file);
      const { mediaId, t, area } = origin;
      assert(origin.tool === "media_frame" && Number.isFinite(t) && t >= 0 && t < (durations.get(mediaId) ?? 0) &&
        Array.isArray(area) && area.length === 4 && area.every(n => Number.isFinite(n) && n >= 0 && n <= 100) &&
        area[0] < area[2] && area[1] < area[3], "Invalid frame or crop for " + file);
      const proof = receipt ? receipt(mediaId, t) : undefined;
      assert.deepEqual(proof, evidence.publicOrigins?.[file], "Missing or mismatched origin for " + file);
      const source = proof ? undefined : recording(mediaId);
      if (reading) assert(source && source.id !== camera.id && !s.parentFile, "Expected a separate screen capture");
      assert(!blocked.some(r => r.mediaId === source?.id && r.start <= t && t < r.end), "Capture from excluded footage");
      const path = source ? resolveMediaFile(mediaRoot, source) : checkedPath(dirname(reel!), join(dirname(reel!), "public-posts.mp4"));
      assert(path, "Missing source recording");
      const [l, u, r, b] = area;
      const frame = await extractFrame(path, t, { native: true, format: "png", area: [l / 100, u / 100, r / 100, b / 100],
        fps: source ? source.fps : 4, indexedMp4: /\.mp4$/i.test(path), hdr: source?.color?.hdr, sdrLook: source?.color?.sdrLook,
        decoder: process.platform === "darwin" ? "videotoolbox" : undefined, signal: AbortSignal.timeout(45_000) });
      const check = checkPixels(data, frame);
      const id = "med_post_" + digest(file + "#" + hash).slice(0, 16);
      const pass = evidence.passes ? evidence.passes[evidence.filePass?.[file] ?? -1] : evidence;
      assert(pass?.task && pass.model, "Missing source pass for " + file);
      const image = MediaAsset.parse({ id, name: file, path: id + ".png", hash, kind: "image", duration, hasAudio: false,
        width: data.readUInt32BE(16), height: data.readUInt32BE(20), status: "ready", ...(proof && { source: { url: proof.embed } }),
        provenance: { by: "agent", taskId: pass.task, model: pass.model } });
      files.set(file, { ...s, reading, image, data, proof, check });
    }
    cue.mediaId = camera.id;
  }
  return { evidence, cues, files, blocked };
}

export function captureMatte(input: Buffer) {
  const width = input.readUInt32BE(16), height = input.readUInt32BE(20);
  const rgb = execFileSync("ffmpeg", ["-v", "error", "-nostdin", "-threads", "1", "-filter_threads", "1",
    "-i", "pipe:0", "-frames:v", "1", "-pix_fmt", "rgb24", "-f", "rawvideo", "pipe:1"],
  { input, timeout: 20_000, maxBuffer: 128 * 1024 * 1024 });
  return edgeMatte(rgb, width, height);
}
