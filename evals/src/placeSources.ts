/** Offline sourcePass replay. No network, engine, database, new editorial decisions or original media copies. */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { resolveMediaFile } from "../../packages/render/dist/assetPath.js";
import { Project, Timeline, timelineDuration } from "../../packages/timeline/src/index.ts";
import { cli, isMain, main } from "./args.ts";
import { readJson, writeJson } from "./paths.ts";
import { alignSources, joinReadingFlashes, type Exclusion } from "./sourceAlignment.ts";
import { captureMatte, fileHash, verifyCaptures } from "./sourceCaptures.ts";
import { planSourceLayout } from "./sourceLayout.ts";
import { composeSources, sourcePanel } from "./sourcePlacement.ts";
import { presenterCrops } from "./sourcePresenter.ts";

const usage = "placeSources.ts --project PROJECT.json --timeline TIMELINE.json --media-root DIR --evidence DIR " +
  "--out NEW_DIR [--reel-index INDEX] [--excluded RANGES.json] [--reading-matte match|'#ffffff'] [--join-reading-flashes]";

if (isMain(import.meta.url)) void main(async () => {
  const { values: v } = cli({
    project: { type: "string" }, timeline: { type: "string" }, "media-root": { type: "string" },
    evidence: { type: "string" }, out: { type: "string" }, "reel-index": { type: "string" },
    excluded: { type: "string" }, "reading-matte": { type: "string" }, "join-reading-flashes": { type: "boolean" },
  }, usage);
  assert(v.project && v.timeline && v["media-root"] && v.evidence && v.out, usage);
  const matte = v["reading-matte"];
  assert(matte === undefined || matte === "match" || /^#[0-9a-f]{6}$/i.test(matte), "Expected match or a six-digit reading matte color");
  const out = resolve(v.out), mediaRoot = resolve(v["media-root"]), dir = resolve(v.evidence);
  assert(!existsSync(out), "Choose a new output directory");
  const inputProject = readJson<Project>(v.project), inputTimeline = readJson<Timeline>(v.timeline);
  const base = Project.parse(inputProject), edit = Timeline.parse(inputTimeline);
  assert(base.id === edit.projectId && (!base.head || base.head === edit.version), "Expected a matching snapshot");
  const duration = timelineDuration(edit), { width, height } = base.settings;
  const excluded = v.excluded ? readJson<Exclusion[]>(v.excluded) : [];
  const { evidence, cues, files, blocked } = await verifyCaptures(base, duration, mediaRoot, dir, v["reel-index"], excluded);
  const images = new Map([...files].map(([file, f]) => [file, f.image]));
  const sizes = new Map([...images].map(([file, image]) => [file, { width: image.width!, height: image.height! }]));
  const slots = planSourceLayout(cues, sizes, sourcePanel(width, height), { width, height });
  const { pieces: original, dropped, alignment } = alignSources(base, edit, slots, blocked);
  const mattes = new Map<string, string>();
  if (matte) for (const [file, f] of files) if (f.reading) mattes.set(file, matte === "match" ? captureMatte(f.data) : matte);
  const gaps = cues.filter(c => c.gap).map(({ mediaId, start, end, gap }) => ({ mediaId, start, end, reason: gap }));
  const { pieces, bridges } = v["join-reading-flashes"]
    ? joinReadingFlashes(edit, original, new Set([...files].filter(([, f]) => f.reading).map(([name]) => name)),
      [...blocked, ...gaps], base.settings.fps)
    : { pieces: original, bridges: [] };
  const stage = mkdtempSync(join(dirname(out), ".place-sources-"));
  try {
    // Apply the eval writer's outside-checkout guard before staging any media or temporary frames.
    const baseTimelineSha256 = fileHash(v.timeline), sourcePassSha256 = fileHash(join(dir, "evidence.json"));
    writeJson(join(stage, "input.json"), { baseTimelineSha256, sourcePassSha256 }, stage);
    const { crops: measured, cameraAudit } = await presenterCrops(base, original, mediaRoot, stage);
    const crops = new Map(pieces.map((p, i) => [p, measured.get(original[i]!)!]));
    const { project, timeline, used, placements, beforeSeconds, afterSeconds } =
      composeSources(inputProject, inputTimeline, pieces, images, crops, mattes);
    for (const original of project.media.slice(0, inputProject.media.length)) {
      const path = resolveMediaFile(mediaRoot, original);
      if (!path) {
        assert(!edit.tracks.some(t => t.clips.some(c => c.kind === "media" && c.mediaId === original.id && c.enabled)),
          "Missing used media " + original.id);
        continue;
      }
      original.storage = "linked";
      original.path = path;
    }
    mkdirSync(join(stage, "media"), { mode: 0o700 });
    for (const file of used) {
      const { image, data } = files.get(file)!;
      writeFileSync(join(stage, "media", image.path), data, { flag: "wx", mode: 0o600 });
    }
    const report = {
      version: 1, base: edit.version, composed: timeline.version, sourcePass: evidence.task, model: evidence.model,
      effort: evidence.effort, beforeSeconds, afterSeconds, baseTracksUnchanged: true, overlaysSilent: true,
      baseTimelineSha256, sourcePassSha256, alignment, gaps, dropped, cameraAudit,
      ...(v["join-reading-flashes"] && { readingBridges: bridges }),
      publicCaptures: [...files.values()].filter(f => f.proof).length,
      sourceChecks: Array.from(files, ([file, { author, check, origin, proof, image, reading }]) =>
        ({ file, author, origin, proof, check, mediaId: image.id, reading, placed: used.has(file), task: image.provenance?.taskId })),
      placements: placements.map(p => {
        const f = files.get(p.file)!;
        return { ...p, reading: f.reading, matte: mattes.get(p.file) ?? "#101012", author: f.author, parentAuthor: p.parentFile && files.get(p.parentFile)!.author,
          companionAuthor: p.companionFile && files.get(p.companionFile)!.author,
          sourceOrigin: f.origin, publicSource: f.proof };
      }),
    };
    Project.parse(project);
    writeJson(join(stage, "project.json"), project, stage);
    writeJson(join(stage, "timeline.json"), timeline, stage);
    writeJson(join(stage, "placements.json"), report, stage);
    assert.deepEqual(readJson(v.project), inputProject);
    assert.deepEqual(readJson(v.timeline), inputTimeline);
    assert.equal(fileHash(join(dir, "evidence.json")), sourcePassSha256);
    assert(!existsSync(out), "Output appeared during replay");
    renameSync(stage, out);
    if (dropped.length) console.warn(dropped.length, "source slots have no retained matching picture and speech. See placements.json.");
    console.log(JSON.stringify({ out, slots: slots.length, placed: placements.length, dropped: dropped.length, gaps: gaps.length,
      ...(v["join-reading-flashes"] && { readingBridges: bridges.length }), shown: used.size, groups: placements.filter(p => p.companionFile).length, conversations: placements.filter(p => p.parentFile).length, facesMeasured: cameraAudit.filter(r => r.measures.length).length,
      facesOutside: cameraAudit.filter(r => r.faceClear === false).length, beforeSeconds, afterSeconds, unchangedAudio: true }));
  } finally { rmSync(stage, { recursive: true, force: true }); }
});
