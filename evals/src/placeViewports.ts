/** Offline replay of source-clock crops. A correct sample proves the image at that instant only. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { resolveMediaFile } from "../../packages/render/dist/assetPath.js";
import { extractFrame } from "../../packages/render/dist/frame.js";
import { Project, Timeline } from "../../packages/timeline/src/index.ts";
import { cli, isMain, main } from "./args.ts";
import { checkedPath, fileComponent, readJson, writeJson } from "./paths.ts";
import { composeViewports, safeRect, type Viewport, type ViewportPass } from "./screenViewports.ts";

type Fingerprint = { project: string; head: string; skill: string };
type Input = Fingerprint & {
  media: { id: string; hash: string; duration: number }[];
  readings: { screen: string; ranges: { start: number; end: number }[]; viewports: boolean };
};
type Evidence = Fingerprint & {
  task: string;
  unchanged: boolean;
  screen: string;
  files: Record<string, string>;
  viewports: (Viewport & { sample: number })[];
};
const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const png = (bytes: Buffer) => bytes.length > 24 && bytes.subarray(0, 8).toString("hex") === "89504e470d0a1a0a";

function comparePixels(expected: Buffer, actual: Buffer) {
  assert(
    png(expected) &&
      png(actual) &&
      actual.readUInt32BE(16) === expected.readUInt32BE(16) &&
      actual.readUInt32BE(20) === expected.readUInt32BE(20),
    "Capture geometry changed",
  );
  if (expected.equals(actual)) return { identical: true };
  // Match the tolerance in sourceCaptures. Hardware decoders may differ by a few gray levels.
  function gray(input: Buffer) {
    return execFileSync(
      "ffmpeg",
      [
        "-v",
        "error",
        "-nostdin",
        "-threads",
        "1",
        "-filter_threads",
        "1",
        "-f",
        "image2pipe",
        "-c:v",
        "png",
        "-i",
        "pipe:0",
        "-frames:v",
        "1",
        "-vf",
        "scale=240:140:flags=area,format=gray",
        "-f",
        "rawvideo",
        "pipe:1",
      ],
      { input, timeout: 20000 },
    );
  }
  const a = gray(expected),
    b = gray(actual);
  assert(a.length === 240 * 140 && a.length === b.length);
  const meanGrayError = a.reduce((sum, n, i) => sum + Math.abs(n - b[i]!), 0) / a.length;
  assert(meanGrayError < 3, "Image differs from the cited source crop");
  return { identical: false, meanGrayError };
}
export async function verifyViewports(project: Project, mediaRoot: string, dir: string) {
  const at = (file: string) => checkedPath(dir, join(dir, fileComponent(file)));
  const input = readJson<Input>(at("input.json")),
    evidence = readJson<Evidence>(at("evidence.json"));
  assert(
    input.project &&
      input.head &&
      input.skill &&
      input.project === evidence.project &&
      input.head === evidence.head &&
      input.skill === evidence.skill &&
      evidence.unchanged === true &&
      evidence.task,
    "Source pass fingerprint mismatch",
  );
  assert(
    input.readings.viewports === true && input.readings.screen === evidence.screen && Array.isArray(input.readings.ranges),
    "Wrong screen source",
  );
  const original = input.media.filter((x) => x.id === evidence.screen);
  assert(original.length === 1 && original[0]!.hash, "Ambiguous source identity");
  const recorded = original[0]!;
  const matches = project.media.filter(
    (x) => x.kind === "video" && x.hash === recorded.hash && x.duration === recorded.duration,
  );
  assert(matches.length === 1, "No unambiguous matching recording");
  const asset = matches[0]!;
  const path = resolveMediaFile(mediaRoot, asset);
  assert(path && asset.width && asset.height, "Missing screen recording");
  assert(Array.isArray(evidence.viewports) && evidence.files && typeof evidence.files === "object");
  const files = evidence.viewports.map((v) => fileComponent(v.file));
  assert(
    new Set(files).size === files.length && files.length === Object.keys(evidence.files).length,
    "Duplicate or missing source captures",
  );
  const checks = [];
  for (const v of evidence.viewports) {
    assert(
      Number.isFinite(v.start) &&
        Number.isFinite(v.end) &&
        Number.isFinite(v.sample) &&
        0 <= v.start &&
        v.start <= v.sample &&
        v.sample < v.end &&
        v.end <= recorded.duration,
      "Capture outside the selected screen time",
    );
    assert(
      input.readings.ranges.some(
        (r) => Number.isFinite(r.start) && Number.isFinite(r.end) && r.start <= v.start && v.end <= r.end,
      ),
      "Crop outside requested source range",
    );
    safeRect(v.area, asset.width, asset.height);
    const expected = readFileSync(at(v.file)),
      hash = sha(expected);
    assert(
      png(expected) && Object.hasOwn(evidence.files, v.file) && evidence.files[v.file] === hash,
      "Source capture hash mismatch",
    );
    const [l, t, r, b] = v.area;
    const actual = await extractFrame(path, v.sample, {
      native: true,
      format: "png",
      area: [l / 100, t / 100, r / 100, b / 100],
      fps: asset.fps,
      indexedMp4: /\.mp4$/i.test(path),
      hdr: asset.color?.hdr,
      sdrLook: asset.color?.sdrLook,
      decoder: process.platform === "darwin" ? "videotoolbox" : undefined,
      signal: AbortSignal.timeout(45_000),
    });
    checks.push({
      file: v.file,
      sample: v.sample,
      area: v.area,
      sha256: hash,
      reextracted: sha(actual),
      ...comparePixels(expected, actual),
    });
  }
  const pass: ViewportPass = { screen: asset.id, viewports: evidence.viewports };
  return {
    pass,
    proof: {
      task: evidence.task,
      source: recorded.hash,
      inputSha256: sha(readFileSync(at("input.json"))),
      evidenceSha256: sha(readFileSync(at("evidence.json"))),
      checks,
    },
  };
}
const usage =
  "placeViewports.ts --project PROJECT.json --timeline TIMELINE.json --media-root DIR --pass DIR [--pass DIR] --out NEW_DIR";
if (isMain(import.meta.url))
  void main(async () => {
    const { values: v } = cli(
      {
        project: { type: "string" },
        timeline: { type: "string" },
        "media-root": { type: "string" },
        pass: { type: "string", multiple: true },
        out: { type: "string" },
      },
      usage,
    );
    assert(v.project && v.timeline && v.out && v.pass?.length && v["media-root"], usage);
    const out = resolve(v.out),
      mediaRoot = resolve(v["media-root"]);
    assert(!existsSync(out), "Choose a new output directory");
    const p = readJson<Project>(v.project),
      t = readJson<Timeline>(v.timeline);
    Project.parse(p);
    Timeline.parse(t);
    assert(p.id === t.projectId && (!p.head || p.head === t.version), "Expected a matching frozen snapshot");
    const results = [];
    for (const dir of v.pass) results.push(await verifyViewports(p, mediaRoot, resolve(dir)));
    assert(new Set(results.map((x) => x.proof.task)).size === results.length, "Duplicate input task");
    const { project, timeline, audit } = composeViewports(
      p,
      t,
      results.map((v) => v.pass),
    );
    const stage = mkdtempSync(join(dirname(out), ".viewports-"));
    try {
      writeJson(join(stage, "project.json"), project, stage);
      writeJson(join(stage, "timeline.json"), timeline, stage);
      writeJson(
        join(stage, "viewport-check.json"),
        {
          ...audit,
          baseTimelineSha256: sha(readFileSync(v.timeline)),
          timelineSha256: sha(readFileSync(join(stage, "timeline.json"))),
          mediaRoot,
          evidence: results.map((x) => x.proof),
        },
        stage,
      );
      renameSync(stage, out);
      console.log(
        JSON.stringify({
          out,
          requested: audit.requests.length,
          placed: audit.placements.length,
          dropped: audit.dropped.length,
          seconds: audit.afterSeconds,
        }),
      );
    } finally {
      rmSync(stage, { recursive: true, force: true });
    }
  });
