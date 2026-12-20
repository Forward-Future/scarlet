import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { createProject, makeMediaClip, Transform, type MediaAsset, type MediaClip, type Timeline } from "@scarlet/timeline";
import * as exec from "./exec.js";
import { extractFrame, renderTimelineFramesFFmpeg } from "./frame.js";
import { buildFilterGraph } from "./graph.js";
import { isUnreadableTiff, probeMedia, probeToAssetFields } from "./probe.js";
import { segmentKey } from "./segmentKey.js";

/** A made-up picture with a red, a green, a blue and a yellow quarter, as a phone saves a photo: a HEIC in 512-pixel
 * tiles, stored on its side with the turn beside them. It is 1023 by 767, as one cropped on the phone can be. */
const TILED = Buffer.from(
  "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", "base64");
/** A JPEG's own tag for a picture stored on its side: APP1 EXIF, little-endian TIFF with orientation 6. */
const TURNED = Buffer.from("ffe1002245786966000049492a0008000000010012010300010000000600000000000000", "hex");

let dir: string;
/** The size this FFmpeg draws the tiled photo at. None from one before such photos, which can't open it and so already stops its import. */
let made: string | undefined;
const range = { start: 0, end: 1 / 30 };
const project = createProject("Photos", { width: 320, height: 180, fps: 30, aspect: "custom" });
const ff = async (...args: string[]) => (await exec.runCapture(exec.resolveFfmpeg(), ["-v", "error", "-y", ...args])).stdout;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "scarlet-phone-photo-"));
  for (const name of ["tiled.heic", "tiled.jpg", "tiled.heif", "unsaid.heic"]) await writeFile(join(dir, name), TILED);
  // The same tiles cropped to a strip, 200 by 1023 as stored: less of a picture than one tile is.
  await writeFile(join(dir, "narrow.heic"), Buffer.from(TILED.toString("hex").replace("000002ff000003ff", "000000c8000003ff").replace("010102ff03ff", "010100c803ff"), "hex"));
  made = await ff("-i", join(dir, "tiled.heic"), "-filter_complex", "[0:g:0]null[photo]", "-map", "[photo]", "-frames:v", "1", "-f", "framecrc", "-")
    .then(text => /^#dimensions 0: (.*)/m.exec(text.toString())?.[1], () => undefined);
  const side = await ff("-f", "lavfi", "-i", "color=c=blue:s=320x180", "-frames:v", "1", "-c:v", "mjpeg", "-f", "image2pipe", "-");
  for (const name of ["turned.jpg", "again.jpg"]) await writeFile(join(dir, name), Buffer.concat([side.subarray(0, 2), TURNED, side.subarray(2)]));
  await ff("-f", "lavfi", "-i", "color=c=red:s=320x180:r=30:d=1", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", join(dir, "under.mp4"));
});
afterEach(() => { vi.restoreAllMocks(); });
afterAll(async () => { await rm(dir, { recursive: true, force: true }); });

/** One letter for the colour at each point of a picture `width` across: r, g, b, y or a dot for black. */
const colours = (rgb: Buffer, width: number, points: Array<[number, number]>) => points.map(([x, y]) => {
  const [r, g, b] = [...rgb.subarray((y * width + x) * 3, (y * width + x) * 3 + 3)].map(value => value > 170 ? 1 : value < 85 ? 0 : 9);
  return ({ 100: "r", 10: "g", 1: "b", 110: "y", 0: "." } as Record<number, string>)[r! * 100 + g! * 10 + b!] ?? "?";
}).join("");

/** The first frame of a photo laid over a clip, once in each place, and what it was drawn from. */
async function drawn(photo: MediaAsset, places: Array<Partial<Transform> | undefined> = [undefined]) {
  project.media = [{ id: "under", kind: "video", name: "under", path: "under.mp4", duration: 1, fps: 30, width: 320, height: 180, hasAudio: false, hasAlpha: false }, photo];
  const timeline = edit(whole("under"), ...places.map(place => whole(photo.id, place)));
  const graph = await buildFilterGraph(project, timeline, range, { mediaRoot: dir, pictureOnly: true });
  try { return { inputs: graph.inputs.map(file => basename(file)), rgb: await ff(...graph.args, "-pix_fmt", "rgb24", "-f", "rawvideo", "-") }; }
  finally { await graph.cleanup(); }
}
const whole = (mediaId: string, place?: Partial<Transform>) => makeMediaClip(mediaId, 0, 1, 0, place && { transform: Transform.parse(place) });
/** Each clip on a track of its own, over the ones before it. */
const edit = (...clips: MediaClip[]): Timeline => ({
  version: "draft", parent: null, projectId: project.id, name: "Main", background: "#000000", markers: [],
  tracks: clips.map((clip, i) => ({ id: `V${i}`, kind: "video", name: `V${i}`, muted: false, hidden: false, clips: [clip] })),
});
const photo = (name: string, probe: Awaited<ReturnType<typeof probeMedia>>): MediaAsset =>
  ({ id: name, kind: "image", name, path: name, hash: name, ...probeToAssetFields(probe) });

it("reads and draws all of a photo its file keeps in tiles, the right way up", async ctx => {
  if (!made) return ctx.skip();
  const file = join(dir, "tiled.heic");
  // As a project from before Scarlet read how a still's file keeps it saved the photo.
  const older: MediaAsset = { id: "older", kind: "image", name: "older", path: "tiled.heic", hash: "older", width: 512, height: 512, hasAlpha: false };
  if (made === "512x512") {
    // One tile, which is never passed off as the photo. The editor is told what to do.
    await expect(probeMedia(file)).rejects.toThrow(/one corner of this photo/);
    await expect(extractFrame(file, 0)).rejects.toThrow(/one corner of this photo/);
    return expect(drawn(older)).rejects.toThrow(/one corner of this photo/);
  }
  const probe = await probeMedia(file);
  const quarters: Array<[number, number]> = [[20, 20], [220, 20], [20, 160], [220, 160]];
  const read = async (name: string) => {
    const jpeg = await extractFrame(join(dir, name), 0, { width: 240 });
    const { stdout } = await exec.runCapture(exec.resolveFfmpeg(), ["-v", "error", "-f", "image2pipe", "-c:v", "mjpeg", "-i", "pipe:0", "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1"], { stdin: jpeg });
    return [stdout.length / 3 / 240, colours(stdout, 240, quarters)];
  };
  const video = async (asset: MediaAsset) => colours((await drawn(asset)).rgb, 320, quarters.map(([x, y]) => [x + 40, y]));
  expect({ size: [probe.width, probe.height], tile: probe.tileSize, read: await read("tiled.heic"), video: await video(photo("tiled.heic", probe)), older: await video(older) })
    .toEqual({ size: made.split("x").map(Number), tile: { width: 512, height: 512 }, read: [180, "rgby"], video: "rgby", older: "rgby" });
  // In two places at once. FFmpeg joins the tiles for one of two clips that share an input, and gives the other a tile.
  const twice = await drawn(photo("tiled.heic", probe), [{ scale: 0.5, x: -0.25 }, { scale: 0.5, x: 0.25 }]);
  const halves = [20, 180].map(left => colours(twice.rgb, 320, quarters.map(([x, y]) => [left + x / 2, 45 + y / 2])));
  expect(halves).toEqual(["rgby", "rgby"]);
  // A photo is known by its contents: one saved from a message or a website is often named .jpg.
  for (const name of ["tiled.jpg", "tiled.heif"]) expect([name, ...await read(name)]).toEqual([name, 180, "rgby"]);
});

it("draws each of two looks at a photo in tiles by itself", async ctx => {
  if (!made || made === "512x512") return ctx.skip();
  // From one shared input, the second look came back as a single tile.
  project.media = [photo("tiled.heic", await probeMedia(join(dir, "tiled.heic")))];
  const looks = [undefined, { scale: 0.9 }].map(place => edit(whole("tiled.heic", place)));
  expect(await renderTimelineFramesFFmpeg(project, looks, range, dir, undefined, 320)).toBeUndefined();
});

it("saves a photo in tiles at the size it is drawn when FFmpeg doesn't say that it is turned", async ctx => {
  if (!made || made === "512x512") return ctx.skip();
  // FFmpeg 8.1 joins the tiles and turns the photo upright like a later one, and reports the size alone.
  const capture = exec.runCapture;
  vi.spyOn(exec, "ffmpegMajor").mockResolvedValue(8);
  vi.spyOn(exec, "runCapture").mockImplementation(async (bin, args, opts) => {
    const read = await capture(bin, args, opts);
    return args.includes("-show_stream_groups") ? { ...read, stdout: Buffer.from(read.stdout.toString().replaceAll('"rotation"', '"unsaid"')) } : read;
  });
  const probe = await probeMedia(join(dir, "unsaid.heic"));
  expect([probe.width, probe.height, probe.tiles]).toEqual([...made.split("x").map(Number), 0]);
});

it("reads the turn of a photo in tiles wherever FFmpeg says it", async ctx => {
  if (!made || made === "512x512") return ctx.skip();
  // FFmpeg 9.0 says it with the photo's tiles, 9.1 with the group they are in.
  const capture = exec.runCapture;
  for (const [name, inGroup] of [["tiles.heic", false], ["group.heic", true]] as const) {
    await writeFile(join(dir, name), TILED);
    vi.spyOn(exec, "ffmpegMajor").mockResolvedValue(9);
    vi.spyOn(exec, "runCapture").mockImplementation(async (bin, args, opts) => {
      const read = await capture(bin, args, opts);
      if (!args.includes("-show_stream_groups")) return read;
      const said = JSON.parse(read.stdout.toString()) as { stream_groups: Array<{ side_data_list?: unknown; components: Array<{ side_data_list?: unknown }> }> };
      for (const group of said.stream_groups) {
        const turn = [{ side_data_type: "Display Matrix", rotation: -90 }];
        delete group.side_data_list;
        for (const component of group.components) delete component.side_data_list;
        (inGroup ? group : group.components[0]!).side_data_list = turn;
      }
      return { ...read, stdout: Buffer.from(JSON.stringify(said)) };
    });
    const probe = await probeMedia(join(dir, name));
    vi.restoreAllMocks();
    expect([name, probe.width, probe.height]).toEqual([name, ...made.split("x").map(Number)]);
  }
});

it("refuses a photo in tiles when FFmpeg draws one of them as the photo, even one with less area than a tile", async ctx => {
  if (!made) return ctx.skip();
  const capture = exec.runCapture;
  vi.spyOn(exec, "ffmpegMajor").mockResolvedValue(8);
  vi.spyOn(exec, "runCapture").mockImplementation(async (bin, args, opts) => {
    const read = await capture(bin, args, opts);
    return args.includes("framecrc") ? { ...read, stdout: Buffer.from("#dimensions 0: 512x512\n") } : read;
  });
  await expect(probeMedia(join(dir, "narrow.heic"))).rejects.toThrow(/one corner of this photo/);
});

it("saves a photo turned by its own tag at the size it is shown, and keeps the clip it leaves in view", async () => {
  const probe = await probeMedia(join(dir, "turned.jpg"));
  const frame = await drawn(photo("turned.jpg", probe));
  expect({ size: [probe.width, probe.height], inputs: frame.inputs, across: colours(frame.rgb, 320, [[20, 90], [160, 90], [300, 90]]) })
    .toEqual({ size: [180, 320], inputs: ["under.mp4", "turned.jpg"], across: "rbr" });
});

it("leaves a photo unread when the read of its own tag fails, so its turn is asked for again", async () => {
  const capture = exec.runCapture;
  let failed = false;
  vi.spyOn(exec, "runCapture").mockImplementation((bin, args, opts) => {
    if (failed || !args.includes("-show_frames")) return capture(bin, args, opts);
    failed = true;
    return Promise.reject(new Error("The drive didn't answer."));
  });
  const read = async () => { const { width, height, still } = probeToAssetFields(await probeMedia(join(dir, "again.jpg"))); return { width, height, still }; };
  expect(await read()).toEqual({ width: 320, height: 180, still: undefined });
  expect(await read()).toEqual({ width: 180, height: 320, still: { turned: true } });
});

it("draws again only the stretches exported while a tiled or a turned photo was read wrong", () => {
  const key = (asset: Partial<MediaAsset>, previousClipSound?: true) => {
    project.media = [{ id: "photo", kind: "image", name: "photo", path: "photo.heic", hash: "photo", hasAlpha: false, ...asset }];
    // Every section was drawn again once, when they all took one colour space. This is about what else sets one apart.
    return segmentKey(project, edit(whole("photo")), range, { quality: "delivery", previousSectionColor: true, previousClipSound });
  };
  const before = key({ width: 512, height: 512 });
  expect(key({ width: 512, height: 512, still: {} })).toBe(before);
  for (const still of [{ tiled: true }, { turned: true }]) {
    expect(key({ width: 1024, height: 768, still })).not.toBe(before);
    // An export that the update interrupted is still checked by the key it was queued with.
    expect(key({ width: 1024, height: 768, still }, true)).toBe(before);
  }
});

it("refuses a scan kept as JPEG data or in tiles, which FFmpeg draws as one flat colour without an error", async () => {
  // Both are red on the left and blue on the right.
  const scans = {
    "copier.tif": "SUkqAE4AAAD/2P/AABEIABAAIANSEQBHEQBCEQD/2gAMA1IARwBCAAA/APf6+f6+f6KKK+AKK+/6KKK+/wCivgCiiivgCivv+iiiv//ZDAAAAQMAAQAAACAAAAABAQMAAQAAABAAAAACAQMAAwAAAOQAAAADAQMAAQAAAAcAAAAGAQMAAQAAAAIAAAARAQQAAQAAAAgAAAASAQMAAQAAAAEAAAAVAQMAAQAAAAMAAAAWAQMAAQAAABAAAAAXAQQAAQAAAEYAAAAcAQMAAQAAAAEAAABbAQcAIQEAAOoAAAAAAAAACAAIAAgA/9j/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/xAAfAAABBQEBAQEBAQAAAAAAAAAAAQIDBAUGBwgJCgv/xAC1EAACAQMDAgQDBQUEBAAAAX0BAgMABBEFEiExQQYTUWEHInEUMoGRoQgjQrHBFVLR8CQzYnKCCQoWFxgZGiUmJygpKjQ1Njc4OTpDREVGR0hJSlNUVVZXWFlaY2RlZmdoaWpzdHV2d3h5eoOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4eLj5OXm5+jp6vHy8/T19vf4+fr/2Q==",
    "tiles.tif": "TU0AKgAAACp4nPvPwPB/FI2ikYoAGAD/AXicY2D4zzCKRtFIRQAZ4v8BAAwBAAADAAAAAQAgAAABAQADAAAAAQAQAAABAgADAAAAAwAAAMABAwADAAAAAQAIAAABBgADAAAAAQACAAABEgADAAAAAQABAAABFQADAAAAAQADAAABHAADAAAAAQABAAABQgADAAAAAQAQAAABQwADAAAAAQAQAAABRAAEAAAAAgAAAMYBRQADAAAAAgARABEAAAAAAAgACAAIAAAACAAAABk=",
  };
  for (const [name, data] of Object.entries(scans)) {
    await writeFile(join(dir, name), Buffer.from(data, "base64"));
    await expect(probeMedia(join(dir, name)), name).rejects.toThrow("Scarlet couldn’t read this picture. Save it as a PNG or JPEG and try again.");
  }
  // One kept in rows is read.
  await ff("-i", join(dir, "turned.jpg"), join(dir, "rows.tif"));
  expect(await probeMedia(join(dir, "rows.tif"))).toMatchObject({ videoCodec: "tiff", isStillImage: true });
  // A camera's raw photo is a TIFF as well, and FFmpeg does read its tiles.
  const raw = Buffer.from(scans["tiles.tif"], "base64"), tags = raw.readUInt32BE(4);
  raw.writeUInt16BE(50706, tags + 2 + (raw.readUInt16BE(tags) - 1) * 12);
  await writeFile(join(dir, "raw.dng"), raw);
  expect(await isUnreadableTiff(join(dir, "raw.dng"))).toBe(false);
});
