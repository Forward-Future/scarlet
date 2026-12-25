import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createProject, emptyTimeline, makeMediaClip, planTransitions, type Effect, type MediaAsset } from "@scarlet/timeline";
import * as nativeLooks from "./nativeLooks.js";
import { captionFonts, segmentInfo, type LutStampCache } from "./segmentKey.js";
import { segmentTimelines } from "./segmentUtils.js";

const IDENTITY_CUBE = [
  "LUT_3D_SIZE 2",
  "0 0 0",
  "1 0 0",
  "0 1 0",
  "1 1 0",
  "0 0 1",
  "1 0 1",
  "0 1 1",
  "1 1 1",
  "",
].join("\n");

const dirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

it("memoizes lutStamp per LUT name in segmentInfo without leaking LUTs into segments without them", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "scarlet-lut-memo-")));
  dirs.push(dir);
  writeFileSync(join(dir, "lutA.cube"), IDENTITY_CUBE);
  writeFileSync(join(dir, "lutB.cube"), IDENTITY_CUBE.replace("0 0 0", "0.2 0 0"));

  const asset: MediaAsset = {
    id: "cam", kind: "video", name: "cam", path: "cam.mp4", hash: "cam",
    duration: 20, fps: 30, width: 320, height: 180, hasAudio: false, hasAlpha: false,
  };
  const project = { ...createProject("LutMemo", { width: 320, height: 180, fps: 30, aspect: "16:9" }), media: [asset] };
  const media = new Map([[asset.id, asset]]);
  const lutEffect = (id: string, file: string, enabled = true): Effect => ({ id, type: "lut", enabled, params: { file } });

  const tl = emptyTimeline(project.id);
  const plainTl = emptyTimeline(project.id);
  const clips = [];
  const plainClips = [];
  for (let i = 0; i < 12; i++) {
    const effects = i < 3
      ? [lutEffect(`e${i}`, "lutA.cube")]
      : i < 6
        ? [lutEffect(`e${i}`, "lutB.cube")]
        : i < 8
          ? [lutEffect(`e${i}`, "missing.cube")]
          : i === 8
            ? [lutEffect(`e${i}`, "lutA.cube", false)]
            : [];
    clips.push(makeMediaClip("cam", i, i + 1, i, { id: `c${i}`, effects }));
    plainClips.push(makeMediaClip("cam", i, i + 1, i, { id: `c${i}`, effects: i === 8 ? [lutEffect(`e${i}`, "lutA.cube", false)] : [] }));
  }
  tl.tracks.push({ id: "v1", kind: "video", name: "V1", muted: false, hidden: false, clips });
  plainTl.tracks.push({ id: "v1", kind: "video", name: "V1", muted: false, hidden: false, clips: plainClips });

  const transitions = planTransitions(tl, media, 30);
  const plainTransitions = planTransitions(plainTl, media, 30);
  const ranges = Array.from({ length: 12 }, (_, i) => ({ start: i, end: i + 1 }));
  const parts = segmentTimelines(transitions.timeline, ranges);
  const plainParts = segmentTimelines(plainTransitions.timeline, ranges);
  const format = { quality: "preview" as const, height: 180, encoder: "libx264", pictureOnly: true, captionRenderer: "chrome" as const };
  const fonts = captionFonts({});

  const uncached = ranges.map((range, i) => segmentInfo(project, parts[i]!, range, dir, format, dir, media, transitions, undefined, fonts).key);
  const plainKeys = ranges.map((range, i) => segmentInfo(project, plainParts[i]!, range, dir, format, dir, media, plainTransitions, undefined, fonts).key);

  const stampSpy = vi.spyOn(nativeLooks, "lutStamp");
  const lutStamps: LutStampCache = new Map();
  const cached = ranges.map((range, i) => segmentInfo(project, parts[i]!, range, dir, format, dir, media, transitions, undefined, fonts, lutStamps).key);

  expect(cached).toEqual(uncached);
  // Segments with disabled LUT (8) or no LUT (9..11) match the LUT-free timeline identically.
  for (let i = 8; i < 12; i++) expect(cached[i]).toBe(plainKeys[i]);
  // Segments with LUT A / LUT B differ from the LUT-free timeline.
  for (let i = 0; i < 6; i++) expect(cached[i]).not.toBe(plainKeys[i]);
  // Only 3 distinct enabled LUT names: lutA.cube, lutB.cube, missing.cube.
  expect(stampSpy).toHaveBeenCalledTimes(3);
  expect(stampSpy.mock.calls.map(([name]) => name)).toEqual(["lutA.cube", "lutB.cube", "missing.cube"]);
});
