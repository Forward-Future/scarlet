// node packages/render/bench/native-coverage.mjs [--data DIR] [--project ID] [--version ID] [--preview-height 540]
// Count complete render sections, using originals. No GPU, cache writes, audio mix or encode.
import { parseArgs } from "node:util";
import { planPlaybackSegments, planTransitions, timelineDuration } from "@scarlet/timeline";
import { nativePlan } from "../dist/nativePlan.js";
import { outputSize, snapRange } from "../dist/render.js";
import { pictureTimeline } from "../dist/segmentKey.js";
import { exportPictureRanges } from "../dist/segments.js";
import { segmentTimelines } from "../dist/segmentUtils.js";
import { integer, readFixture } from "./native-fixture.mjs";

async function coverage() {
  const string = { type: "string" };
  const { values } = parseArgs({ options: { data: string, project: string, version: string, "preview-height": string } });
  const previewHeight = values["preview-height"] === undefined ? undefined : integer(values["preview-height"], 8192);
  if (previewHeight !== undefined && previewHeight < 2) throw new Error();
  const { project, timeline, mediaRoot, fps } = await readFixture(values);
  const picture = pictureTimeline(project, timeline);
  const transitions = planTransitions(picture, new Map(project.media.map(asset => [asset.id, asset])), fps);

  async function summarize(ranges, quality) {
    const size = outputSize(project.settings, quality, previewHeight);
    const parts = segmentTimelines(transitions.timeline, ranges);
    const result = { ...size, sections: ranges.length, frames: 0, eligibleSections: 0, eligibleFrames: 0,
      fallbackSections: 0, fallbackFrames: 0, firstFallbackReason: {} };
    for (const [i, range] of ranges.entries()) {
      const { start, end } = snapRange(range, fps);
      const count = Math.round((end - start) * fps);
      result.frames += count;
      let reason = "unsupported";
      const plan = await nativePlan(project, parts[i], { ...size, start, count, mediaRoot, format: "bgra",
        singleFrame: false, transitions, onFallback: value => { reason = value; } });
      if (plan) {
        result.eligibleSections++;
        result.eligibleFrames += count;
      } else {
        result.fallbackSections++;
        result.fallbackFrames += count;
        const bucket = result.firstFallbackReason[reason] ??= { sections: 0, frames: 0 };
        bucket.sections++;
        bucket.frames += count;
      }
    }
    return result;
  }

  return { mode: "planner eligibility on original media", platform: process.platform, arch: process.arch,
    playback: await summarize(planPlaybackSegments(project, timeline), "preview"),
    export: await summarize(exportPictureRanges(project, picture, timelineDuration(timeline)), "delivery") };
}

// Never print a private path, clip label, project ID, or saved version, even on a failed probe.
try { console.log(JSON.stringify(await coverage(), null, 2)); }
catch {
  console.error("Coverage failed. Check the library, project, saved version, preview height and render build.");
  process.exitCode = 1;
}
