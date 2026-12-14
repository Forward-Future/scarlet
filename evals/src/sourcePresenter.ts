/** Use one steady camera crop per continuous sequence. Never download a detector during a replay. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FACE_MODEL, runFaceWorker, type Face } from "../../apps/server/dist/transcribe/faceModel.js";
import { resolveMediaFile } from "../../packages/render/dist/assetPath.js";
import { extractFrame } from "../../packages/render/dist/frame.js";
import { timelineToSource, Transform, type MediaAsset, type Project } from "../../packages/timeline/src/index.ts";
import { appSupportDir } from "./paths.ts";
import type { Piece } from "./sourceAlignment.ts";
import { fileHash } from "./sourceCaptures.ts";

async function faceAt(media: MediaAsset, t: number, root: string, model: string, temp: string) {
  const path = resolveMediaFile(root, media);
  assert(path && media.width && media.height, "Missing presenter media");
  const frame = await extractFrame(path, t, { width: Math.min(640, Math.floor(640 * media.width / media.height)),
    format: "png", fps: media.fps, indexedMp4: /\.mp4$/i.test(path),
    decoder: process.platform === "darwin" ? "videotoolbox" : undefined, signal: AbortSignal.timeout(45_000) });
  const w = frame.readUInt32BE(16), h = frame.readUInt32BE(20);
  const raw = execFileSync("ffmpeg", ["-nostdin", "-v", "error", "-threads", "1", "-filter_threads", "1",
    "-i", "pipe:0", "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1"], { input: frame, timeout: 15_000, maxBuffer: 2 ** 21 });
  assert(raw.length === w * h * 3);
  writeFileSync(temp, raw, { flag: "wx", mode: 0o600 });
  try {
    const list = (await runFaceWorker(temp, w, h, model))[0] ?? [];
    const width = (f: Face) => f.box[2] - f.box[0];
    return list.filter(f => f.score > 0.68 && width(f) > 0.04).sort((a, b) => width(b) * b.score - width(a) * a.score)[0];
  } finally { unlinkSync(temp); }
}

export async function presenterCrops(project: Project, pieces: Piece[], mediaRoot: string, stage: string) {
  const model = join(appSupportDir(), "data", "models", FACE_MODEL.name);
  const available = existsSync(model) && fileHash(model) === FACE_MODEL.sha256;
  const { fps, width, height } = project.settings;
  const groups: { cameraMediaId: string; start: number; end: number; rows: Piece[] }[] = [];
  for (const row of pieces) {
    const last = groups.at(-1);
    if (last && Math.abs(last.end - row.start) < 1 / fps && last.cameraMediaId === row.mediaId) {
      last.end = row.end;
      last.rows.push(row);
    } else groups.push({ cameraMediaId: row.mediaId, start: row.start, end: row.end, rows: [row] });
  }
  const crops = new Map<Piece, Transform>(), cameraAudit = [];
  for (const { cameraMediaId, start, end, rows } of groups) {
    const media = project.media.find(m => m.id === cameraMediaId);
    assert(media?.width && media.height);
    const span = Math.min(1, (width / height) / 3 * media.height / media.width);
    const measures: { timeline: number; source: number; box: Face["box"]; score: number }[] = [];
    const count = Math.max(3, Math.min(15, Math.ceil((end - start) / 2)));
    for (let i = 0; available && i < count; i++) {
      const t = start + (end - start) * (i + 0.5) / count;
      const row = rows.find(f => f.start <= t && t < f.end);
      if (!row) continue;
      const source = timelineToSource(row.clip, t);
      const face = await faceAt(media, source, mediaRoot, model, join(stage, "measure.rgb"));
      if (face) measures.push({ timeline: t, source, box: face.box, score: face.score });
    }
    const centers = measures.map(({ box: [l, , r] }) => (l + r) / 2).sort((a, b) => a - b);
    const midpoint = centers[Math.floor(centers.length / 2)] ?? 0.5;
    const l = Math.min(...measures.map(v => v.box[0])), r = Math.max(...measures.map(v => v.box[2]));
    const paddedL = Math.max(span / 2, r - span * 0.45), paddedR = Math.min(1 - span / 2, l + span * 0.45);
    const balanced = paddedL <= paddedR ? Math.min(paddedR, Math.max(paddedL, midpoint)) : (r + l) / 2;
    const center = Math.min(1 - span / 2, Math.max(span / 2, balanced));
    const left = center - span / 2, right = center + span / 2;
    const crop = Transform.parse({ x: 1 / 3, y: 0, scale: 1, cropLeft: Math.max(0, left), cropRight: Math.max(0, 1 - right) });
    for (const row of rows) crops.set(row, crop);
    cameraAudit.push({ cameraMediaId, start, end, method: measures.length ? "offline face bounds" : "center of source",
      measures, left, right, faceClear: measures.length ? l >= left && r <= right : null });
  }
  return { crops, cameraAudit };
}
