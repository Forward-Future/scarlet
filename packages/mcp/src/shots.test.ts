import { emptyTimeline, makeMediaClip, makeTrack, Transform, type ClipMask, type MediaClip, type Project, type Timeline } from "@scarlet/timeline";
import { ScarletApiError, type ScarletClient } from "@scarlet/shared";
import { expect, it } from "vitest";
import type { RecordingAreas } from "./show-area.js";
import { unframedBeside } from "./clip-framing.js";
import { framingReport } from "./framing-report.js";
import { biggerThanSaved, createShots, savedShotsSection, saveAskedShot, shotReport, type LaidShot, type ShotUse } from "./shots.js";

const mask = (x: number, width: number): ClipMask => ({ shape: "rect", x, y: 0.5, width, height: 1, feather: 0, invert: false });
const face = [0.45, 0.2, 0.61, 0.5] as [number, number, number, number], canvas = { width: 1920, height: 1080 };
const recording = (id: string, name: string) => ({ id, name, kind: "video", file: name, duration: 600, width: 3840, height: 2160, hasAudio: true });
const project = { id: "prj", settings: { ...canvas, fps: 30 }, media: [recording("cam", "camera.mp4"), recording("scr", "screen.mp4")] } as unknown as Project;
const screen = { plays: "screen", name: "Screen", fills: true, source: { width: 3840, height: 2160 } };
const shot = (name: string, layers: unknown[]) => ({ id: `shot_${name.length}`, name, when: "", duration: 20, canvas, layers });
const beside = shot("Page beside me", [
  { plays: "camera", name: "Camera", source: { width: 3840, height: 2160, face }, transform: Transform.parse({ x: 0.3335, scale: 1.003, cropLeft: 0.3635, cropRight: 0.3035 }), mask: mask(0.833464, 0.333073) },
  { ...screen, landed: [0, 0, 0.6669, 1], transform: Transform.parse({ x: -0.1665, scale: 1.003 }), mask: mask(0.333464, 0.666927) },
]);
const corner = shot("Page with me in the corner", [
  { ...screen, landed: [0, 0, 1, 1], transform: Transform.parse({ scale: 1.003 }) },
  { plays: "camera", name: "Camera", source: { width: 3840, height: 2160, face }, transform: Transform.parse({ x: 0.332, y: 0.293, scale: 0.345, cropLeft: 0.235, cropRight: 0.235, cropBottom: 0.36, cornerRadius: 0.06 }) },
]);
const video = (): Timeline => ({ ...emptyTimeline("prj"), tracks: [
  { ...makeTrack("video", "Screen", "t_scr"), clips: [makeMediaClip("scr", 0, 45, 0, { id: "s1" }), makeMediaClip("scr", 45, 80, 45, { id: "s2" })] },
  { ...makeTrack("video", "Camera", "t_cam"), clips: [makeMediaClip("cam", 0, 80, 0, { id: "c1" })] },
] });
const read: string[] = [];
function shots(areas?: RecordingAreas["areas"], reading: object = { done: true }, saved = [beside, corner]) {
  read.length = 0;
  const client = {
    activeStyleGuides: async () => ({ styleGuides: [{ id: "sg", name: "house", graphics: [], shots: saved }] }),
    get: async (path: string) => (read.push(path.match(/media\/(\w+)\/faces/)![1]!), { ...reading, spans: path.includes("/cam/") ? [{ track: 1, start: 0, end: 600, box: face, eyes: [0.5, 0.3], confidence: 1 }] : [] }),
  } as unknown as ScarletClient;
  return createShots({ client, projectId: "prj", recordingAreas: async () => ({ done: true, areas: areas ?? [], unset: [] }) });
}
const lay = (use: Partial<ShotUse> & { shot: string }, areas?: RecordingAreas["areas"], on = video()) => shots(areas).lay(on, project, { from: 40, to: 50, ...use });
const pages = (laid: LaidShot) => laid.timeline.tracks.flatMap(t => t.clips).filter((c): c is MediaClip => c.kind === "media" && c.mediaId === "scr" && c.timelineIn >= 40 && c.timelineIn < 50);
const area = ({ transform: t }: MediaClip) => [t!.cropLeft, t!.cropTop, 1 - t!.cropRight, 1 - t!.cropBottom].map(n => Math.round(n * 1000) / 10);

it("fills the page's place with the part asked for, over a cut in the footage, and says where it sits", async () => {
  const laid = await lay({ shot: "Page beside me", show: [20, 30, 60, 70] });
  expect(pages(laid).map(area)).toEqual([[20, 20, 60, 80], [20, 20, 60, 80]]);
  expect(shotReport(laid)).toMatchObject({ shot: "Page beside me", from: 40, to: 50, page: { region: [0, 0, 66.7, 100], shows: [{ from: 40, to: 50, frame: [20, 20, 60, 80] }] } });
  expect(shotReport(laid)).not.toHaveProperty("pageCut");
  // One minute of each tells the camera from the screen. Only the camera is looked at further.
  expect([read.filter(m => m === "scr").length, read.filter(m => m === "cam").length]).toEqual([1, 6]);
});

it("says when a shot was saved in a video of another shape, in the list and in what a save reports", async () => {
  const tall = { width: 1080, height: 1920 }, upright = { ...project, settings: { ...tall, fps: 30 } } as unknown as Project;
  const report = shotReport(await shots().lay(video(), upright, { shot: "Page beside me", from: 40, to: 50 }));
  expect(report.otherShape).toMatch(/^saved in a 16:9 video, and this one is 9:16\. Camera: .+% across, .+% down, where the shot has it at 66\.7–100% across, 0–100% down\. Screen: /);
  expect(shotReport(await lay({ shot: "Page beside me" }))).not.toHaveProperty("otherShape");
  const guide = { shots: [beside] } as unknown as Parameters<typeof savedShotsSection>[0];
  expect(savedShotsSection(guide, tall).join("\n")).toContain("Saved in a 16:9 video, and this one is 9:16, so it won't sit the same here");
  expect(savedShotsSection(guide, canvas)).toEqual(savedShotsSection(guide));
});

it("keeps the part asked for clear of the camera in the corner", async () => {
  const laid = await lay({ shot: "Page with me in the corner", show: [40, 40, 80, 70] }), [l, t, r, b] = area(pages(laid)[0]!) as [number, number, number, number];
  expect([l <= 40, t <= 40, r >= 80, b >= 70]).toEqual([true, true, true, true]);
  // The corner starts 69% across and 62% down: the page's part ends short of one of them.
  expect((80 - l) / (r - l) <= 0.695 || (70 - t) / (b - t) <= 0.625).toBe(true);
  expect(shotReport(laid)).not.toHaveProperty("pageCut");
});

it("shows what was there, inside what viewers may see, and says what no longer fits", async () => {
  const areas = [{ at: 0, area: [0, 0.08, 1, 1], holds: [[0, 600]] }] as unknown as RecordingAreas["areas"];
  const split = await lay({ shot: "Page beside me" }, areas);
  expect(pages(split).map(area)[0]).toEqual([19.3, 8, 80.7, 100]);
  expect(shotReport(split)).toMatchObject({ page: { shows: [{ hidden: 39 }] }, pageCut: expect.stringContaining("Give `show`") });
  // Over the whole video, the area's own shape is the only thing in the way.
  expect(area(pages(await lay({ shot: "Page with me in the corner" }, areas))[0]!)).toEqual([4, 8, 96, 100]);
  // Asked for a part so near the area's own size that keeping it clear of the camera would show more than viewers may
  // see, which no save takes (2026-12-15): it stays inside, and what the camera covers of the part is said.
  const tight = [{ at: 0, area: [0.07, 0.16, 0.93, 0.99], holds: [[0, 600]] }] as unknown as RecordingAreas["areas"];
  const under = await lay({ shot: "Page with me in the corner", show: [16, 27.5, 84, 95.5] }, tight), [l, t, r, b] = area(pages(under)[0]!) as [number, number, number, number];
  expect([l >= 7, t >= 16, r <= 93, b <= 99]).toEqual([true, true, true, true]);
  expect(shotReport(under)).toMatchObject({ page: { shows: [{ hidden: expect.any(Number) }] }, pageCut: expect.stringContaining("under the camera") });
  // Laid again it stays put: a camera over the page doesn't push it out a second time.
  const once = await lay({ shot: "Page with me in the corner", show: [40, 40, 80, 70] });
  expect(area(pages(await lay({ shot: "Page with me in the corner" }, undefined, once.timeline))[0]!)).toEqual(area(pages(once)[0]!));
});

it("plays a page drawn for the moment in the screen recording's place", async () => {
  const drawn = { id: "drawn", name: "NSA page", kind: "graphic", file: "drawn.mp4", duration: 10, width: 3840, height: 2160, hasAudio: false }, tall = { ...drawn, id: "tall", width: 1440, height: 2160 };
  const files = { ...project, media: [...project.media, drawn, tall] } as unknown as Project, only = { ...files, media: files.media.filter(m => m.id !== "scr") } as Project;
  const put = (use: Partial<ShotUse> & { shot: string }, on = video(), over = files) => shots().lay(on, over, { from: 40, to: 50, ...use });
  const shown = (laid: LaidShot) => laid.timeline.tracks.flatMap(t => t.clips).filter((c): c is MediaClip => c.kind === "media" && !!c.shot && !c.shot.recording);
  const laid = await put({ shot: "Page with me in the corner", pictures: ["drawn"] });
  expect(shown(laid).map(c => [c.mediaId, c.timelineIn, c.sourceOut])).toEqual([["drawn", 40, 10]]);
  // The recording under it is left as it was, and nothing is said of a page that shows whole.
  expect(laid.timeline.tracks.find(t => t.id === "t_scr")!.clips).toEqual(video().tracks[0]!.clips);
  expect(shotReport(laid)).not.toHaveProperty("pageCut");
  // Laid again with none it stays, and the recording given as a picture is the page it had.
  expect(shown(await put({ shot: "Page with me in the corner" }, laid.timeline)).map(c => c.mediaId)).toEqual(["drawn"]);
  const back = await put({ shot: "Page with me in the corner", pictures: ["scr"] }, laid.timeline);
  expect([shown(back).length, pages(back).length, shotReport(back).leftOut]).toEqual([0, 2, undefined]);
  // A video with no screen recording takes the shot too.
  const alone = video();
  alone.tracks.shift();
  expect(shown(await put({ shot: "Page with me in the corner", pictures: ["drawn"] }, alone, only)).length).toBe(1);
  // One in another shape says what no longer shows, and `show` picks the part that does.
  const split = await put({ shot: "Page beside me", pictures: ["drawn"] });
  expect(shotReport(split)).toMatchObject({ page: { region: [0, 0, 66.7, 100], shows: [{ hidden: 33 }] }, pageCut: expect.stringContaining("Give `show`") });
  expect(area(shown(await put({ shot: "Page beside me", pictures: ["drawn"], show: [0, 10, 60, 90] }))[0]!)).toEqual([0, 5, 60, 95]);
});

it("says which page shows when the recording and a drawn page take turns", async () => {
  const drawn = { id: "drawn", name: "NSA page", kind: "graphic", file: "drawn.mp4", duration: 4, width: 2560, height: 2160, hasAudio: false };
  const files = { ...project, media: [...project.media, drawn] } as unknown as Project;
  const report = shotReport(await shots().lay(video(), files, { shot: "Page beside me", from: 40, to: 50, pictures: ["drawn", { mediaId: "scr", from: 44 }] }));
  // The recording's own crop is not the page's: drawn in the place's shape, all of it shows.
  expect(report.page!.shows).toEqual([{ mediaId: "scr", from: 40, to: 50, frame: [16.7, 0, 83.4, 100], hidden: 33 }, { mediaId: "drawn", from: 40, to: 44, frame: [0, 0, 100, 100] }]);
  // Named where it doesn't play, it is asked for and not laid from its first second with its sound.
  const alone = video();
  alone.tracks[0]!.clips = [makeMediaClip("scr", 0, 30, 0, { id: "s1" })];
  await expect(shots().lay(alone, files, { shot: "Page with me in the corner", from: 40, to: 50, pictures: ["scr"] })).rejects.toThrow(/screen.mp4.* doesn't play at 40–50 s/);
});

it("takes the part asked for from the page and never from a picture beside it", async () => {
  // The page on the left, and a photo filling the right half under a small camera (2026-12-15: `show` cropped the photo too).
  const photo = { id: "photo", name: "Portrait", kind: "image", file: "photo.png", width: 3840, height: 2160, hasAudio: false };
  const both = shot("Page and a photo", [
    { ...screen, landed: [0, 0, 0.5, 1], transform: Transform.parse({ x: -0.25, scale: 1.003 }), mask: mask(0.25, 0.5) },
    { plays: "picture", name: "Photo", fills: true, source: { width: 3840, height: 2160 }, landed: [0.5, 0, 1, 1], transform: Transform.parse({ x: 0.25, scale: 1.003 }), mask: mask(0.75, 0.5) },
    corner.layers[1],
  ]);
  const files = { ...project, media: [...project.media, photo] } as unknown as Project;
  const of = async (use: Partial<ShotUse>, which = both) => {
    const laid = await shots(undefined, { done: true }, [which]).lay(video(), files, { from: 40, to: 50, shot: which.name, pictures: ["photo"], ...use });
    return { laid, photo: area(laid.timeline.tracks.flatMap(t => t.clips).find((c): c is MediaClip => c.kind === "media" && c.mediaId === "photo")!) };
  };
  const whole = await of({}), part = await of({ show: [0, 0, 40, 60] });
  expect([part.photo, whole.photo]).toEqual([[25, 0, 75, 100], [25, 0, 75, 100]]);
  expect(area(pages(part.laid)[0]!)).not.toEqual(area(pages(whole.laid)[0]!));
  expect(shotReport(part.laid)).toMatchObject({ page: { region: [0, 0, 50, 100], shows: [{ from: 40, to: 50 }] } });
  // With no recording in the shot, the one picture that fills a place is the page: its top left, clear of the camera.
  const alone = shot("A photo", both.layers.slice(1));
  expect((await of({ show: [0, 0, 40, 60] }, alone)).photo.slice(0, 2)).toEqual([0, 0]);
});

it("reads what viewers may see of a page Scarlet laid again over the camera", async () => {
  const over = shot("Me with the page as a card", [
    { plays: "camera", name: "Camera", source: { width: 3840, height: 2160, face }, transform: Transform.parse({ scale: 1.003 }) },
    { ...screen, landed: [0.55, 0.1, 0.95, 0.5], transform: Transform.parse({ x: 0.25, y: -0.2, scale: 0.4 }) },
  ]);
  const areas = [{ at: 0, area: [0, 0.08, 1, 1], holds: [[0, 600]] }] as unknown as RecordingAreas["areas"];
  const put = (use: Partial<ShotUse>, on: Timeline) => shots(areas, { done: true }, [over]).lay(on, project, { shot: over.name, from: 40, to: 50, ...use });
  const once = await put({}, video()), copy = (laid: LaidShot) => laid.timeline.tracks.flatMap(t => t.clips).filter((c): c is MediaClip => c.kind === "media" && c.mediaId === "scr" && !!c.shot);
  expect(copy(once).map(c => area(c)[1])).toEqual([8, 8]);
  // Asked for the top left, where the hidden top is, it stays inside. A longer stretch is covered all through.
  expect(copy(await put({ show: [0, 0, 50, 50] }, once.timeline)).every(c => area(c)[1]! >= 8)).toBe(true);
  const longer = copy(await put({ from: 38, to: 54 }, once.timeline));
  expect([longer[0]!.timelineIn, longer.at(-1)!.timelineIn + longer.at(-1)!.sourceOut - longer.at(-1)!.sourceIn]).toEqual([38, 54]);
});

it("draws a page at the size of its place, and a named design in place of the shot's own", async () => {
  const card = (name: string, part?: string, otherDesign?: boolean) => shots().card(video(), project, { shot: name, from: 40, to: 50 }, part, otherDesign);
  expect(await card("Page beside me")).toMatchObject({ part: "Page", start: 40, seconds: 10, place: { width: 1280, height: 1080 } });
  const whole = await card("Page with me in the corner");
  expect([whole.part, whole.graphicId, whole.place]).toEqual(["Page", undefined, undefined]);
  await expect(card("Page beside me", "gfx_read")).rejects.toThrow(/no picture called “gfx_read”. It has “Page”/);
  expect((await card("Page beside me", "gfx_read", true)).part).toBe("Page");
});

it("is the look the editor kept, so its framing is no news and the footage beside it isn't left unframed", async () => {
  const card = shot("Me beside a card", [{ plays: "camera", name: "Camera", source: { width: 3840, height: 2160 }, transform: Transform.parse({ x: -0.18, y: 0.09, scale: 1.18 }) }]);
  // The footage either side is either as recorded, or framed whole.
  const told = async (transform?: MediaClip["transform"]) => {
    const before = video();
    if (transform) (before.tracks[1]!.clips[0] as MediaClip).transform = transform;
    const { timeline } = await shots(undefined, { done: false, error: "No detector" }).lay(before, project, { shot: card.name, from: 40, to: 50, camera: "cam" }, { found: { guide: { id: "sg", name: "house" }, shot: card } as never });
    const byHand = structuredClone(timeline);
    for (const c of byHand.tracks.flatMap(t => t.clips)) delete c.shot;
    return [timeline, byHand].map(tl => transform ? framingReport(before, tl, project.media, canvas).length : unframedBeside(before, tl).length);
  };
  // The same framing set by hand is told of.
  expect(await told()).toEqual([0, 1]);
  expect(await told(Transform.parse({ scale: 1.003 }))).toEqual([0, 1]);
});

it("says how a picture came out bigger than the saved one, and nothing of one its size or smaller", () => {
  const saved = [0.528, 0.05, 0.971, 0.487] as [number, number, number, number], came = (...box: [number, number, number, number]) => biggerThanSaved({ mediaId: "m", box, saved, past: [] });
  expect(came(0.528, 0.05, 0.971, 0.63)).toBe("reaches 63% down, where the saved one reached 49%");
  expect(came(0.45, 0.05, 0.99, 0.5)).toBe("starts 45% across, where the saved one started 53%");
  expect([came(0.53, 0.05, 0.97, 0.3), came(...saved)]).toEqual([undefined, undefined]);
});

it("lays nothing on half a look for the presenter, and lays the saved numbers when it can't look", async () => {
  const use = { shot: "Page beside me", from: 40, to: 50 };
  await expect(shots(undefined, { done: false }).lay(video(), project, use)).rejects.toThrow(/still finding where the presenter sits in “.*same arguments/);
  const laid = await shots(undefined, { done: false, error: "No detector" }).lay(video(), project, { ...use, camera: "cam", screen: "scr" });
  expect(laid.fitted).toBeUndefined();
  expect(laid.layers.map(l => l.clipIds.length)).toEqual([1, 2]);
});

it("says what a shot took the place of, how much faster its moves play, and which of its places is empty", async () => {
  const card = shot("Me beside a card", [
    { plays: "camera", name: "Camera", source: { width: 3840, height: 2160 }, transform: Transform.parse({ x: -0.18, y: 0.09, scale: 1.18 }), keys: [{ time: 1, from: "start", transform: { x: -0.18 }, ease: "linear" }, { time: 0, from: "start", transform: { x: 0, y: 0, scale: 1 }, ease: "linear" }] },
    { plays: "picture", name: "Card", transform: Transform.parse({}) },
  ]);
  const laid = async (use: Partial<ShotUse>, on = video(), empty = true) => shots(undefined, { done: false, error: "No detector" }, [card] as never).lay(on, { ...project, media: [...project.media, { id: "img", name: "post.png", kind: "image", width: 1200, height: 900 }] } as never, { shot: card.name, from: 40, to: 50, camera: "cam", ...use }, { emptyPlaces: empty });
  await expect(laid({}, video(), false)).rejects.toThrow(/shows a picture \(Card\)/);
  const bare = shotReport(await laid({}));
  expect(bare).toMatchObject({ empty: ["Card"] });
  expect(bare).not.toHaveProperty("replaced");
  expect(bare).not.toHaveProperty("faster");
  const first = await laid({ pictures: ["img"] }), again = shotReport(await laid({ pictures: ["img"], to: 40.5, moveIn: true }, first.timeline));
  expect(again).toMatchObject({ replaced: [expect.any(String)], faster: "its moves play 2 times as fast, to fit this stretch" });
  expect(again).not.toHaveProperty("empty");
});

it("begins a shot's part again, once, when the engine no longer has the drawing begun for its card", async () => {
  const card = shot("Me beside a card", [
    { plays: "camera", name: "Camera", source: { width: 3840, height: 2160 }, transform: Transform.parse({ x: -0.18 }) },
    { plays: "picture", name: "Shade", fixed: true, graphicId: "gfx_shade", transform: Transform.parse({}) },
    { plays: "picture", name: "Card", transform: Transform.parse({}) },
  ]);
  const image = (id: string) => ({ id, name: `${id}.png`, kind: "image", width: 1920, height: 1080 });
  const withImages = { ...project, media: [...project.media, image("img"), image("shade")] } as unknown as Project;
  // The engine lets a finished drawing's job go after a quarter of an hour, and finds the drawing when it is asked for again.
  const run = (forgets: (job: string) => boolean) => {
    const asked: string[] = [];
    const client = {
      activeStyleGuides: async () => ({ styleGuides: [{ id: "sg", name: "house", graphics: [{ id: "gfx_shade", name: "Shade" }], shots: [card] }] }),
      get: async () => ({ done: false, error: "No detector" }),
      startGraphicRender: async () => (asked.push("begin"), { status: "queued", jobId: `job${asked.filter(a => a === "begin").length}`, queuePosition: 1, elapsedSeconds: 0 }),
      waitGraphicRender: async (_project: string, job: string) => {
        asked.push(job);
        if (forgets(job)) throw new ScarletApiError(404, "not_found", "graphic render job not found");
        return { media: image("shade"), missingFonts: [], problems: [] };
      },
    } as unknown as ScarletClient;
    return { asked, shots: createShots({ client, projectId: "prj", recordingAreas: async () => ({ done: true, areas: [], unset: [] }) }) };
  };
  const use = { shot: card.name, from: 40, to: 50, camera: "cam" };
  const late = run(job => job === "job1");
  await late.shots.card(video(), withImages, use);
  const [one, other] = await Promise.all([1, 2].map(() => late.shots.lay(video(), withImages, { ...use, pictures: ["img"] })));
  for (const laid of [one!, other!]) expect(laid.timeline.tracks.flatMap(t => t.clips).some(c => c.kind === "media" && c.mediaId === "shade")).toBe(true);
  // Two saves that waited for the same drawing join the same new one.
  expect(late.asked).toEqual(["begin", "job1", "job1", "begin", "job2", "job2"]);

  const never = run(() => true);
  await expect(never.shots.lay(video(), withImages, { ...use, pictures: ["img"] })).rejects.toThrow("graphic render job not found");
  expect(never.asked).toEqual(["begin", "job1", "begin", "job2"]);
});

it("saves a look the editor asked to keep, and says how to try again while the presenter is still being found", async () => {
  const waits: unknown[] = [];
  const client = { saveShot: async (_project: string, body: { name: string; wait?: number }) => {
    waits.push(body.wait);
    if (body.name === "Page") throw new ScarletApiError(409, "still_looking", "Still finding them.");
    return { shot: { id: "shot_1", name: body.name, when: "a page", layers: [] }, styleGuide: { id: "sg", name: "reviews" }, notes: [] };
  } } as unknown as ScarletClient;
  const save = (name: string) => saveAskedShot({ client, projectId: "prj", waitLeft: () => 55 }, { name, when: "a page", from: 40, to: 50 }, "v1");
  expect(await save("First")).toEqual({ shotSaved: "First", in: "@reviews", notes: [] });
  expect(await save("Page")).toEqual({ shotNotSaved: "Still finding them.", next: expect.stringContaining("`saveShot` alone") });
  expect(waits).toEqual([55, 55]);
});
