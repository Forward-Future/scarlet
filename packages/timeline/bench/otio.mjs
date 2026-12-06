// Time the public OTIO export function.
import assert from "node:assert/strict";
import { createProject, timelineFromKeepRanges, toOtio } from "../dist/index.js";

const count = Number(process.argv[2] ?? 2400);
const sources = Number(process.argv[3] ?? 1);
assert([count, sources].every(n => Number.isSafeInteger(n) && n > 0));
const project = createProject("Interview");
project.media = Array.from({ length: sources }, (_, i) => ({ id: "cam" + i, kind: "video",
  name: "Recording" + i + ".mp4", path: "recording" + i + ".mp4", duration: count * 5 }));
const tl = timelineFromKeepRanges(project.id, "cam0", Array.from({ length: count }, (_, i) => ({ start: i * 5, end: i * 5 + 4 })));
tl.tracks[0].clips.forEach((c, i) => { c.mediaId = project.media[i % sources].id; });
function measure(label, run) {
  const samples = [];
  for (let i = 0; i < 9; i++) {
    const start = performance.now();
    const result = run();
    if (i > 1) samples.push(performance.now() - start);
    assert(result);
  }
  console.log(label, samples.sort((a, b) => a - b)[3].toFixed(2), "ms");
}
measure("OTIO export", () => toOtio(project, tl));
