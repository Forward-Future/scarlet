import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { graphicCoverage } from "@scarlet/render";
import { createProject, makeTrack, placeShot, type EditOp, type MediaClip, type Project, type Timeline } from "@scarlet/timeline";
import type { StyleGuideRecord, Task, User } from "@scarlet/shared";
import { createApp, type ScarletApp } from "../app.js";
import { actorFor } from "./activity.js";
import { branchHead, createVersionBranch } from "./branches.js";
import { proposeChange } from "./changes.js";
import { faces } from "./faces.js";
import * as machine from "./machine.js";
import { answerShotOffer, offerShot, saveShot, shotOfferPicture } from "./shots.js";
import { createSkill } from "./skills.js";
import { createStyleGuide, exportStyleGuideDefinition, importStyleGuideDefinition, savedShotStretches, styleGuideAssetPaths, updateStyleGuide } from "./styleGuides.js";
import { createTask, saveTask } from "./tasks.js";
import { resolveTimeline } from "./timeline.js";

// Drawing a frame needs ffmpeg and Chrome, and finding a face the vision helper: both are stood in for.
vi.mock("@scarlet/render", async importOriginal => ({ ...await importOriginal<typeof import("@scarlet/render")>(), renderTimelineFrame: vi.fn(async () => Buffer.from("PICTURE")),
  graphicCoverage: vi.fn(async (file: string) => { const at = readFileSync(file, "utf8").split(" ").map(Number); return [{ time: 1, box: { left: at[0], top: at[1], right: at[2], bottom: at[3] }, opaqueShare: 0.2 }]; }) }));
vi.mock("./faces.js", async importOriginal => ({ ...await importOriginal<typeof import("./faces.js")>(),
  faces: vi.fn(async (_ctx, media: { id: string }, range: { from: number; to: number }) => ({ mediaId: media.id, from: range.from, to: range.to, tracks: [], done: true, readSeconds: 1,
    spans: media.id === "cam" ? [{ track: 1, start: range.from, end: range.to, box: [0.45, 0.1, 0.58, 0.42] }] : [] })) }));

const editor = { id: "usr_1", name: "Editor" } as User;
const CARD = `<!doctype html><html><head><title>Post card</title></head><body><main class="card"><h1 class="card-title">{{title}}</h1><p class="card-source">{{source}}</p><i class="side-{{side}}"></i></main><script>const DURATION = 8;</script></body></html>`;
const page = (title: string, source: string, duration: number) => CARD.replace("Post card", `Card ${title}`).replace("{{title}}", title).replace("{{source}}", source).replace("{{side}}", "right").replace("DURATION = 8", `DURATION = ${duration}`);

let directory: string, workspace: ScarletApp, project: Project, style: StyleGuideRecord;
const ctx = () => workspace.ctx;
const head = () => ctx().repos.projects.get(project.id)!;
const here = (): Timeline => resolveTimeline(ctx(), head());
const clip = (id: string) => here().tracks.flatMap(t => t.clips).find(c => c.id === id) as MediaClip;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "scarlet-shots-"));
  workspace = createApp({ dataDir: join(directory, "data"), skillsSeedDir: join(directory, "empty-seed"), log: () => {} });
  project = ctx().repos.projects.insert(createProject("Shots", { width: 1920, height: 1080, fps: 30, aspect: "16:9" }));
  style = createStyleGuide(ctx(), editor, { name: "house", isDefault: true, graphics: [{ id: "gfx_card", name: "Post card", kind: "graphic", html: CARD, editableText: true, usageRule: "" }] });
  ctx().repos.projects.putMedia(project.id, { id: "cam", name: "cam.mp4", path: "cam.mp4", kind: "video", duration: 60, width: 3840, height: 2160, hasAudio: true }, "ready");
  for (const [id, title, from] of [["card", "First post", 8], ["other", "Another post", 6]] as const) {
    const folder = join(ctx().paths.project(project.id), "graphics", id);
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "index.html"), page(title, `example.com/${id}`, from));
    ctx().repos.projects.putMedia(project.id, { id, name: `${title}.mov`, path: `${id}.mov`, kind: "video", duration: from, width: 1920, height: 1080, hasAlpha: true,
      graphic: { source: `graphics/${id}/index.html`, styleGuideId: style.id, graphicId: "gfx_card", box: [0.53, 0.05, 0.97, 0.49] } } as never, "ready");
  }
  const add = (trackId: string, id: string, mediaId: string, timelineIn: number, length: number, transform?: ReturnType<typeof tf>): EditOp =>
    ({ op: "addClip", trackId, clip: { id, kind: "media", mediaId, timelineIn, sourceIn: mediaId === "cam" ? timelineIn : 0, sourceOut: (mediaId === "cam" ? timelineIn : 0) + length, ...(transform && { transform }) } }) as EditOp;
  save([{ op: "addTrack", track: makeTrack("video", "Camera", "cam_track") }, { op: "addTrack", track: makeTrack("video", "Cards", "cards") },
    add("cam_track", "c1", "cam", 0, 10), add("cam_track", "side", "cam", 10, 8, tf(-0.18)), add("cam_track", "c2", "cam", 18, 22), add("cards", "beside", "card", 10, 8, tf(0, 0))]);
});
afterEach(async () => { await ctx().close(); await rm(directory, { recursive: true, force: true }); });

function tf(x: number, y = 0.09) { return { x, y, scale: y ? 1.18 : 1, rotation: 0, cropLeft: 0, cropRight: 0, cropTop: 0, cropBottom: 0 }; }
function save(ops: EditOp[]) {
  const { change } = proposeChange(ctx(), editor, project.id, { description: "Edit", autoApprove: true, ops });
  expect(change.state).toBe("approved");
}
const moveTo = (x: number) => save([{ op: "updateClip", clipId: "side", patch: { transform: tf(x) } }]);
function request(): Task {
  const task = createTask(ctx(), { projectId: project.id, kind: "edit", agent: "claude", instruction: "Move me over", createdBy: actorFor(editor) });
  return saveTask(ctx(), { ...task, state: "running", startedAt: new Date().toISOString() });
}
const finish = (task: Task) => saveTask(ctx(), { ...ctx().repos.tasks.get(task.id)!, state: "done", finishedAt: new Date().toISOString() } as Task);
const offers = (task: Task) => ctx().repos.tasks.get(task.id)!.shotOffers ?? [];
const shots = () => ctx().repos.styleGuides.get(style.id)!.shots;
const beside = { name: "Me beside a card", when: "a post beside me", from: 10, to: 18 };
const openMix = (name: string) => ctx().db.prepare("UPDATE projects SET branch = ?, head = ? WHERE id = ?").run(name, branchHead(ctx(), project.id, name), project.id);

it("keeps a shot the editor asked for, with its own copy of the card's design and a picture", async () => {
  const saved = await saveShot(ctx(), editor, head(), beside);
  expect(saved).toMatchObject({ shot: { name: "Me beside a card" }, styleGuide: { name: "house" } });
  const [shot] = shots();
  expect(shot!.layers.map(l => [l.plays, l.transform.x])).toEqual([["camera", -0.18], ["picture", 0]]);
  expect(shot!.layers[1]).toMatchObject({ name: "Post card", fields: { side: "right" } });
  // The words are this moment's: the design takes new ones.
  expect(shot!.designs![0]!.html).toContain("{{title}}");
  const picture = () => styleGuideAssetPaths(ctx(), ctx().repos.styleGuides.get(style.id)!).find(a => a.id === shot!.pictureAssetId)?.path;
  expect(readFileSync(picture()!, "utf8")).toBe("PICTURE");
  // The style's own card can go without taking the shot's with it.
  updateStyleGuide(ctx(), editor, ctx().repos.styleGuides.get(style.id)!, { graphics: [] });
  expect(shots()[0]!.designs![0]!.html).toContain("card-title");
  // A shot taken out takes its picture with it.
  const file = picture()!;
  updateStyleGuide(ctx(), editor, ctx().repos.styleGuides.get(style.id)!, { shots: [] });
  expect(picture()).toBeUndefined();
  await vi.waitFor(() => expect(existsSync(file)).toBe(false));
});

it("keeps a shot's picture when the style's own file, which carries none, is brought in over it", async () => {
  await saveShot(ctx(), editor, head(), beside);
  const file = JSON.stringify(await exportStyleGuideDefinition(ctx(), style.id)), id = shots()![0]!.pictureAssetId!;
  expect(file).not.toContain(id);
  await importStyleGuideDefinition(ctx(), editor, file, "house.style.json", { styleGuideId: style.id });
  expect(shots()).toMatchObject([{ name: "Me beside a card", pictureAssetId: id }]);
  const { path } = styleGuideAssetPaths(ctx(), ctx().repos.styleGuides.get(style.id)!).find(a => a.id === id)!;
  await new Promise(r => setTimeout(r, 50));
  expect(readFileSync(path, "utf8")).toBe("PICTURE");
});

it("keeps where a card's edges were, read from its file when Scarlet hadn't", async () => {
  const old = ctx().repos.projects.listMedia(project.id).find(m => m.id === "card")!, { box: _, ...graphic } = old.graphic!;
  ctx().repos.projects.putMedia(project.id, { ...old, graphic } as never, "ready");
  mkdirSync(ctx().paths.media(project.id), { recursive: true });
  writeFileSync(join(ctx().paths.media(project.id), "card.mov"), "0.5 0.1 0.95 0.6");
  await saveShot(ctx(), editor, head(), beside);
  expect(shots()[0]!.layers[1]!.landed).toEqual([0.5, 0.1, 0.95, 0.6]);

  // One that turns to a taller page is as tall as both, whichever is up at the moments read by default.
  ctx().repos.projects.putMedia(project.id, { ...old, graphic: { ...graphic, holds: [{ start: 0.5, end: 6 }, { start: 6, end: 7.5 }] } } as never, "ready");
  vi.mocked(graphicCoverage).mockImplementationOnce(async (_file, times) => times.map(time => {
    const box = { left: 0.5, top: time < 6 ? 0.1 : 0.02, right: 0.95, bottom: time < 6 ? 0.6 : 0.68 };
    return { time, box, opaqueBox: box, opaqueShare: 0.2 };
  }));
  await saveShot(ctx(), editor, head(), { ...beside, name: "Beside two pages" });
  expect(shots().at(-1)!.layers[1]!.landed).toEqual([0.5, 0.02, 0.95, 0.68]);
});

it("draws the picture the editor is asked by on a computer low on memory", async () => {
  const limits = vi.spyOn(machine, "effectiveRenderLimits").mockReturnValue({ concurrency: 1, burst: 0, lowMemory: true });
  try {
    const { offer } = await offerShot(ctx(), head(), request(), beside);
    expect(readFileSync(shotOfferPicture(ctx(), project.id, offer.id), "utf8")).toBe("PICTURE");
  } finally { limits.mockRestore(); }
});

it("waits to know which recording the presenter is in, and never guesses it", async () => {
  ctx().repos.projects.putMedia(project.id, { id: "scr", name: "scr.mp4", path: "scr.mp4", kind: "video", duration: 60, width: 3840, height: 2160, hasAudio: true }, "ready");
  save([{ op: "addClip", trackId: "cards", clip: { id: "page", kind: "media", mediaId: "scr", timelineIn: 20, sourceIn: 20, sourceOut: 40 } }] as EditOp[]);
  const page = { name: "Page", when: "a page to read", from: 20, to: 40 }, read = vi.mocked(faces), found = read.getMockImplementation()!;
  try {
    // Still at it when the time is up: the recordings aren't told apart by what isn't known yet.
    read.mockImplementation(async (...args) => ({ ...await found(...args), spans: [], done: false }));
    await expect(saveShot(ctx(), editor, head(), { ...page, wait: 0 })).rejects.toMatchObject({ code: "still_looking", message: expect.stringContaining("cam.mp4") });
    expect(read.mock.lastCall![3]).toMatchObject({ waitMs: 0 });
    read.mockImplementation(async (...args) => ({ ...await found(...args), spans: [], done: false, error: "No detector" }));
    await expect(saveShot(ctx(), editor, head(), page)).rejects.toMatchObject({ code: "name_the_camera", message: expect.stringContaining("cam.mp4") });
    expect(shots() ?? []).toHaveLength(0);
    // Named, it goes in without a face to fit another recording by.
    const { notes } = await saveShot(ctx(), editor, head(), { ...page, camera: "cam", screen: "scr" });
    expect(notes[0]).toContain("couldn't look for a face");
    expect(shots()[0]!.layers.map(l => l.plays)).toEqual(["screen"]);
  } finally { read.mockImplementation(found); }
  await saveShot(ctx(), editor, head(), page);
  expect(shots()[0]!.layers[0]).toMatchObject({ plays: "screen", fills: true });
});

it("asks about a look once: not one already saved, nor one the editor turned down", async () => {
  await saveShot(ctx(), editor, head(), beside);
  const id = shots()[0]!.id, first = request();
  // Another post in the same place is the same look.
  save([{ op: "removeClip", clipId: "beside" }, { op: "addClip", trackId: "cards", clip: { id: "beside2", kind: "media", mediaId: "other", timelineIn: 10, sourceIn: 0, sourceOut: 6, transform: tf(0, 0) } }] as EditOp[]);
  await expect(offerShot(ctx(), head(), first, beside)).rejects.toMatchObject({ code: "shot_saved" });
  moveTo(-0.24);
  const { offer } = await offerShot(ctx(), head(), first, beside);
  expect(offer.replaces).toEqual({ id, name: "Me beside a card" });
  expect(readFileSync(shotOfferPicture(ctx(), project.id, offer.id), "utf8")).toBe("PICTURE");
  finish(first);
  await answerShotOffer(ctx(), editor, head(), first.id, offer.id, false);
  expect(offers(first)[0]!.state).toBe("declined");
  expect(shots()[0]!.layers[0]!.transform.x).toBe(-0.18);
  const second = request();
  await expect(offerShot(ctx(), head(), second, beside)).rejects.toMatchObject({ code: "shot_declined" });
  // A yes gives the saved shot its new look, under the same id.
  moveTo(-0.2);
  const { offer: next } = await offerShot(ctx(), head(), second, beside);
  finish(second);
  await answerShotOffer(ctx(), editor, head(), second.id, next.id, true);
  expect(offers(second)[0]).toMatchObject({ state: "saved", saved: { styleGuideId: style.id, shotId: id } });
  expect(shots()).toHaveLength(1);
  expect(shots()[0]!.layers[0]!.transform.x).toBe(-0.2);
  await expect(answerShotOffer(ctx(), editor, head(), second.id, next.id, true)).rejects.toMatchObject({ code: "already_answered" });
});

it("keeps the screen recording in a shot offered again from where a page drawn for the moment took its place", async () => {
  ctx().repos.projects.putMedia(project.id, { id: "scr", name: "scr.mp4", path: "scr.mp4", kind: "video", duration: 60, width: 3840, height: 2160 } as never, "ready");
  ctx().repos.projects.putMedia(project.id, { id: "page", name: "Page.mov", path: "other.mov", kind: "video", duration: 10, width: 1920, height: 1080, graphic: { source: "graphics/other/index.html", fullFrame: true } } as never, "ready");
  const corner = (x: number) => ({ ...tf(x, 0.34), scale: 0.26 });
  save([{ op: "addTrack", track: makeTrack("video", "Corner", "corner") }, { op: "addClip", trackId: "corner", clip: { id: "inset", kind: "media", mediaId: "cam", timelineIn: 20, sourceIn: 20, sourceOut: 26, volume: 0, transform: corner(0.36) } },
    { op: "addClip", trackId: "cards", clip: { id: "screen", kind: "media", mediaId: "scr", timelineIn: 18, sourceIn: 18, sourceOut: 40 } }] as EditOp[]);
  const look = { name: "A page with me small in the corner", when: "a page to read", camera: "cam", screen: "scr" };
  await saveShot(ctx(), editor, head(), { ...look, from: 20, to: 26 });
  const plays = () => shots()[0]!.layers.map(l => l.plays), lay = (from: number, to: number, pictures?: { mediaId: string }[]) =>
    placeShot(here(), ctx().repos.projects.listMedia(project.id), shots()[0]!, { from, to, canvas: { width: 1920, height: 1080, fps: 30 }, camera: "cam", screen: "scr", pictures });
  expect(plays()).toEqual(["screen", "camera"]);
  save(lay(30, 36, [{ mediaId: "page" }]).ops as EditOp[]);
  // The review and its repair hear of it as the editor's own, though neither recording's own clip was framed for it.
  expect(savedShotStretches(ctx(), here())).toEqual([{ start: 30, end: 36, name: look.name, when: look.when }]);
  const task = request(), offer = { ...look, from: 30, to: 36 };
  await expect(offerShot(ctx(), head(), task, offer)).rejects.toMatchObject({ code: "shot_saved" });
  const inset = here().tracks.flatMap(t => t.clips).find(c => c.kind === "media" && c.mediaId === "cam" && c.shot && c.timelineIn === 30)!;
  save([{ op: "updateClip", clipId: inset.id, patch: { transform: corner(0.3) } }]);
  const { offer: moved } = await offerShot(ctx(), head(), task, offer);
  finish(task);
  await answerShotOffer(ctx(), editor, head(), task.id, moved.id, true);
  expect(plays()).toEqual(["screen", "camera"]);
  expect(shots()[0]!.layers[1]!.transform.x).toBe(0.3);
  expect(lay(37, 39).layers.map(l => l.plays)).toEqual(["screen", "camera"]);
});

it("keeps each yes as its own shot, though two videos called theirs the same", async () => {
  const first = request(), { offer } = await offerShot(ctx(), head(), first, beside);
  finish(first);
  // Another video's shot by that name was kept while this one waited, and neither question said it was an update.
  updateStyleGuide(ctx(), editor, ctx().repos.styleGuides.get(style.id)!, { shots: [{ ...JSON.parse(readFileSync(join(ctx().paths.project(project.id), "shot-offers", offer.id, "shot.json"), "utf8")), id: "shot_there" }] });
  expect(offer.replaces).toBeUndefined();
  const answered = await answerShotOffer(ctx(), editor, head(), first.id, offer.id, true);
  expect(shots()!.map(s => [s.id === "shot_there", s.name])).toEqual([[true, "Me beside a card"], [false, "Me beside a card 2"]]);
  expect(answered.shotOffers![0]!.name).toBe("Me beside a card 2");
});

it("keeps a shot in the editor's Default, not a style a skill names for other videos", async () => {
  const reviews = createStyleGuide(ctx(), editor, { name: "reviews" }), { id } = createSkill(ctx(), editor, { name: "hands-on", content: "Hands-on reviews use @reviews." });
  const task = saveTask(ctx(), { ...request(), context: { skillIds: [id] } });
  const { offer } = await offerShot(ctx(), head(), task, beside);
  expect(offer.styleGuide).toEqual({ id: style.id, name: "house" });
  finish(task);
  await answerShotOffer(ctx(), editor, head(), task.id, offer.id, true);
  expect([shots()!.length, ctx().repos.styleGuides.get(reviews.id)!.shots?.length ?? 0]).toEqual([1, 0]);
  // The editor's own words come first.
  const asked = saveTask(ctx(), { ...request(), instruction: "Move me over, in @reviews" });
  moveTo(-0.25);
  expect((await offerShot(ctx(), head(), asked, { ...beside, name: "Further over" })).offer.styleGuide!.name).toBe("reviews");
  // So does the one the run names for it.
  moveTo(-0.27);
  expect((await offerShot(ctx(), head(), asked, { ...beside, name: "Further still", styleGuideId: "@house" })).offer.styleGuide!.name).toBe("house");
});

it("asks nothing of an editor who turned Learnings off, and still saves a look they ask to keep", async () => {
  vi.spyOn(ctx(), "settings").mockReturnValue({ ...ctx().settings(), learningChecks: false });
  const task = request();
  await expect(offerShot(ctx(), head(), task, beside)).rejects.toMatchObject({ code: "learnings_off" });
  expect(offers(task)).toEqual([]);
  await saveShot(ctx(), editor, head(), beside, { taskId: task.id });
  expect(shots()).toHaveLength(1);
});

it("says which look is no longer asked about when a request offers more than it can hold", async () => {
  const task = request(), held: string[] = [];
  for (let n = 1; n <= 9; n++) {
    moveTo(-0.18 - n / 100);
    // Each of its own moment, as looks from across a video are.
    const { offer, dropped } = await offerShot(ctx(), head(), task, { ...beside, name: `Look ${n}` });
    held.push(offer.id);
    expect(dropped).toEqual(n === 9 ? ["Look 1"] : undefined);
    saveTask(ctx(), { ...ctx().repos.tasks.get(task.id)!, shotOffers: offers(task).map(o => o.id === offer.id ? { ...o, from: n * 100, to: n * 100 + 8 } : o) });
  }
  expect(offers(task).map(o => o.id)).toEqual(held.slice(1));
  expect(held.map(id => existsSync(shotOfferPicture(ctx(), project.id, id)))).toEqual([false, ...Array(8).fill(true)]);
});

it("looks for an offered look in the mix its request worked on, whichever is open", async () => {
  const main = head(), task = saveTask(ctx(), { ...request(), context: { branch: main.branch, branchId: main.branchId } });
  await offerShot(ctx(), head(), task, beside);
  finish(task);
  createVersionBranch(ctx(), editor, project.id, { name: "Short" });
  openMix("Short");
  moveTo(0);
  await new Promise(resolve => setTimeout(resolve, 700));
  expect(offers(task)).toHaveLength(1);
  openMix(main.branch!);
  await new Promise(resolve => setTimeout(resolve, 700));
  expect(offers(task)).toHaveLength(1);
});

it("takes the question back once the finished request's look is gone from the video", async () => {
  const task = request();
  const { offer } = await offerShot(ctx(), head(), task, beside);
  // While the request is still at work, its own changes don't.
  moveTo(0);
  await new Promise(resolve => setTimeout(resolve, 700));
  expect(offers(task)).toHaveLength(1);
  moveTo(-0.18);
  finish(task);
  await new Promise(resolve => setTimeout(resolve, 700));
  expect(offers(task)).toHaveLength(1);
  moveTo(0);
  await vi.waitFor(() => {
    expect(offers(task)).toHaveLength(0);
    expect(existsSync(shotOfferPicture(ctx(), project.id, offer.id))).toBe(false);
  }, { timeout: 3000 });
});

it("asks about the last look of a moment, not every step to it", async () => {
  const task = request(), first = await offerShot(ctx(), head(), task, beside);
  moveTo(-0.22);
  const last = await offerShot(ctx(), head(), task, beside);
  expect(offers(task).map(o => o.id)).toEqual([last.offer.id]);
  expect(existsSync(shotOfferPicture(ctx(), project.id, first.offer.id))).toBe(false);
  expect(clip("side").transform!.x).toBe(-0.22);
});
