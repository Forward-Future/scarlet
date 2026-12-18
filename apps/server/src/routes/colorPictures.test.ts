import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { agreesColor, renderTimelineFrameFFmpeg, resolveFfmpeg, runCapture, spawnStats } from "@scarlet/render";
import { analyzeColor, decodeColorFrame } from "@scarlet/mcp/color-analysis";
import { ScarletClient } from "@scarlet/shared";
import { createProject, emptyTimeline, gradePixel, makeMediaClip } from "@scarlet/timeline";
import { createApp } from "../app.js";
import { accessToken } from "../auth.js";
import { storeVersion } from "../services/timeline.js";

it("shares only identical lossless color frames and refreshes replaced originals", async () => {
  const directory = await mkdtemp(join(tmpdir(), "scarlet-grade-frames-"));
  const { ctx, app } = createApp({ dataDir: directory, env: {}, log: () => {} });
  try {
    const { id } = ctx.repos.projects.insert(createProject("Color", { width: 640, height: 360, fps: 25 }));
    ctx.paths.ensureProject(id);
    const root = ctx.paths.media(id);
    const writeCamera = (color: string) => runCapture(resolveFfmpeg(), [
      "-v", "error", "-f", "lavfi", "-i", `color=${color}:s=640x360:r=25:d=2`,
      "-c:v", "libx264", "-threads", "1", "-y", join(root, "camera.mp4"),
    ]);
    await writeCamera("gray");
    ctx.repos.projects.putMedia(id, { id: "m", kind: "video", name: "camera", path: "camera.mp4", hasAudio: false,
      hasAlpha: false, width: 640, height: 360, duration: 2, fps: 25 }, "ready");
    const timeline = emptyTimeline(id);
    timeline.tracks[0]!.clips = [makeMediaClip("m", 0, 1, 0, { id: "a" }), makeMediaClip("m", 1, 2, 1, { id: "b" })];
    const version = storeVersion(ctx, id, timeline, { parent: null }).version;
    ctx.repos.projects.initializeHead(id, null, version);
    const client = new ScarletClient({ baseUrl: "https://inspection.local", token: accessToken(ctx),
      fetch: async (input, init) => app.request(input, init) });
    const read = (times: number[], clipId?: string, exposure = .4, width = 480) => client.timelineColorPictures(id, {
      version, times, width, ops: clipId ? [{ op: "updateClip", clipId, patch: {
        effects: [{ type: "grade", params: { exposure }, enabled: true }],
      } }] : undefined,
    });
    const project = ctx.repos.projects.get(id)!;
    const original = await renderTimelineFrameFFmpeg(project, timeline, { start: .2, end: .24 }, root, undefined, 480, { format: "png" });
    const start = spawnStats.ffmpeg;
    const [base, duplicate, later] = await Promise.all([read([.2, .21]), read([.22]), read([.2], "b")]);
    expect(spawnStats.ffmpeg - start).toBe(1);
    for (const frame of [...base.pictures, ...duplicate.pictures, ...later.pictures]) {
      expect(frame.time).toBe(.2);
      expect(Buffer.from(frame.png, "base64").equals(original)).toBe(true);
    }
    const { pictures: [changed] } = await read([.2], "a");
    expect(changed!.png === base.pictures[0]!.png).toBe(false);
    const warm = spawnStats.ffmpeg;
    await read([.21], "a");
    expect(spawnStats.ffmpeg).toBe(warm);
    expect((await read([.2], "a", -.4)).pictures[0]!.png === changed!.png).toBe(false);
    expect((await read([.2], undefined, .4, 320)).pictures[0]!.png === base.pictures[0]!.png).toBe(false);
    expect(spawnStats.ffmpeg - warm).toBe(2);
    const variant = (exposure: number) => [{ op: "updateClip", clipId: "a", patch: {
      effects: [{ type: "grade", params: { exposure }, enabled: true }],
    } }];
    const batchStart = spawnStats.ffmpeg;
    const request = { version, times: [.44, .45], width: 640, colorVariants: [variant(.3), variant(-.2), variant(.3)] };
    const batch = await client.timelineColorPictures(id, request);
    expect(spawnStats.ffmpeg - batchStart).toBe(1);
    const [picture, same] = batch.pictures;
    expect(same).toEqual(picture);
    const options = picture!.variants!;
    expect(options).toHaveLength(3);
    expect(options[0] === options[2]).toBe(true);
    expect(options[0] === options[1]).toBe(false);
    expect((await read([.44], "a", -.2, 640)).pictures[0]!.png === options[1]).toBe(true);
    expect(spawnStats.ffmpeg - batchStart).toBe(1);
    const revised = await client.timelineColorPictures(id, { ...request, colorVariants: [variant(-.2), variant(.8)] });
    expect(revised.pictures[0]!.variants![0] === options[1]).toBe(true);
    expect(spawnStats.ffmpeg - batchStart).toBe(2);
    await expect(client.timelineColorPictures(id, { ...request,
      colorVariants: [[{ op: "updateClip", clipId: "a", patch: { volume: 0 } }]],
    })).rejects.toThrow(/effects patches/);
    await writeCamera("red");
    expect((await read([.21])).pictures[0]!.png === base.pictures[0]!.png).toBe(false);
    expect(ctx.repos.projects.header(id)!.head).toBe(version);
  } finally {
    await ctx.close();
    await rm(directory, { recursive: true, force: true });
  }
});

// An older FFmpeg draws the edit without naming its colour, and red at full then reads a little under it.
it.skipIf(!await agreesColor())("measures as clipped what a grade takes to full, and what the recording had there already", async () => {
  const directory = await mkdtemp(join(tmpdir(), "scarlet-grade-clipping-"));
  const { ctx, app } = createApp({ dataDir: directory, env: {}, log: () => {} });
  try {
    const { id } = ctx.repos.projects.insert(createProject("Color", { width: 320, height: 180, fps: 25 }));
    ctx.paths.ensureProject(id);
    // Skin in the left half, and a lamp recorded brighter than white in the right.
    const skin = [200, 140, 110].map(v => v / 255) as [number, number, number];
    await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", "color=c=0xC88C6E:s=320x180:r=25:d=1,format=gbrp",
      "-vf", "scale=out_color_matrix=bt709:out_range=tv,format=yuv420p,geq=lum='if(lt(X,160),p(X,Y),250)':cb='if(lt(X,80),p(X,Y),128)':cr='if(lt(X,80),p(X,Y),128)',setparams=range=tv:colorspace=bt709",
      "-c:v", "libx264", "-qp", "0", join(ctx.paths.media(id), "camera.mp4")]);
    ctx.repos.projects.putMedia(id, { id: "m", kind: "video", name: "camera", path: "camera.mp4", hasAudio: false,
      hasAlpha: false, width: 320, height: 180, duration: 1, fps: 25 }, "ready");
    const timeline = emptyTimeline(id);
    timeline.tracks[0]!.clips = [makeMediaClip("m", 0, 1, 0, { id: "a" })];
    const version = storeVersion(ctx, id, timeline, { parent: null }).version;
    ctx.repos.projects.initializeHead(id, null, version);
    const client = new ScarletClient({ baseUrl: "https://inspection.local", token: accessToken(ctx), fetch: async (input, init) => app.request(input, init) });
    for (const exposure of [0, 0.001, 0.5, 1]) {
      const { pictures } = await client.timelineColorPictures(id, { version, times: [0.2], width: 320, ops: exposure ? [{ op: "updateClip", clipId: "a", patch: {
        effects: [{ type: "grade", params: { exposure }, enabled: true }],
      } }] : undefined });
      const { clipPct } = analyzeColor(decodeColorFrame(Buffer.from(pictures[0]!.png, "base64")));
      const full = gradePixel({ exposure }, skin).map(v => 50 + (v >= 1 ? 50 : 0));
      for (const [i, seen] of clipPct.highRGB.entries()) expect(Math.abs(seen - full[i]!), `exposure ${exposure}: ${clipPct.highRGB} for ${full}`).toBeLessThan(2);
      expect(Math.abs(clipPct.white - Math.min(...full)), `exposure ${exposure}: ${clipPct.white} white`).toBeLessThan(2);
    }
  } finally {
    await ctx.close();
    await rm(directory, { recursive: true, force: true });
  }
});
