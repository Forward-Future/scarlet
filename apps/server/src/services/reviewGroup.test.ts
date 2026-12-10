import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { countReviewDecisions, matchesEdit, threadTimeline, type ProposeChangeRequest, type ThreadEdit } from "@scarlet/shared";
import { applyOps, createProject, emptyTimeline, makeMediaClip, makeTrack, type TimelineOp } from "@scarlet/timeline";
import { createApp } from "../app.js";
import { localUser } from "../auth.js";
import { keepEdits, proposeChange, unkeepEdits } from "./changes.js";
import { rejectEdits } from "./cutHistory.js";
import { createTask } from "./tasks.js";
import { storeVersion } from "./timeline.js";

const row = (label: string, start: number, end: number, check?: string) => ({ label, range: { start, end }, check });
const insert = (id: string, media: string, start: number, end: number): TimelineOp => ({
  op: "addClip", trackId: media === "sound" ? "cues" : "inserts",
  clip: makeMediaClip(media, 0, end - start, start, { id }),
});

async function fixture() {
  const dataDir = await mkdtemp(join(tmpdir(), "scarlet-review-group-"));
  const app = createApp({ dataDir, env: {}, log: () => {} });
  onTestFinished(async () => {
    await app.ctx.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  const { ctx } = app;
  const user = localUser(ctx);
  const { id, settings, branch = "main" } = ctx.repos.projects.insert(createProject("Review a decision"));
  for (const [name, kind] of [["cam", "video"], ["screen", "video"], ["card", "graphic"], ["sound", "audio"]] as const) {
    ctx.repos.projects.putMedia(id, { id: name, name, kind, path: name, duration: 60, width: 1920, height: 1080 }, "ready");
  }
  const tl = emptyTimeline(id);
  tl.tracks[0]!.clips = [makeMediaClip("cam", 0, 4, 0), makeMediaClip("cam", 8, 14, 4, { id: "speaker" }),
    makeMediaClip("cam", 18, 24, 10, { id: "return" })];
  tl.tracks[1]!.clips = [makeMediaClip("sound", 0, 16, 0, { id: "voice" })];
  tl.tracks.push(makeTrack("video", "Inserts", "inserts"), makeTrack("audio", "Sounds", "cues"));
  const first = storeVersion(ctx, id, tl, { parent: null });
  ctx.repos.projects.update(id, { head: first.version });
  const request = (threadId?: string) => createTask(ctx, { projectId: id, kind: "edit", agent: "codex", state: "running",
    context: { branch, threadId }, createdBy: { type: "human", id: user.id, name: "Editor" }, instruction: "Add the example." }).id;
  const taskId = request();
  const head = () => ctx.repos.projects.get(id)!.head!;
  const save = (ops: TimelineOp[], edits: NonNullable<ProposeChangeRequest["timelineEdits"]> | string,
    group: string | null = "example", task = taskId) => {
    const { change } = proposeChange(ctx, user, id, { fromVersion: head(), intent: "requested", taskId: task, skipRender: true, ops,
      ...(typeof edits === "string" ? { description: edits } : { description: edits[0]!.label, timelineEdits: edits }),
      ...(group && { reviewGroup: group }) });
    expect(change.state).toBe("approved");
    return change;
  };
  const read = (version: string) => ctx.repos.versions.get(id, version)?.timeline;
  const rows = () => threadTimeline(ctx.repos.projects.threads(id).find(t => t.id === taskId)!, read(head())!,
    ctx.repos.versions.links(id), read, settings.fps, ctx.repos.projects.listMedia(id));
  const reject = ({ changeId, spot, label, range, previous, marker }: ThreadEdit) => {
    const { timeline } = rejectEdits(ctx, user, id, taskId, [{ changeId, spot, label, range, marker, revised: !!previous.length }], head(), branch);
    expect(rows().filter(e => e.rejected)).toHaveLength(1);
    return timeline;
  };
  const waiting = () => countReviewDecisions({ changes: ctx.repos.changes.select("project_id = ?", [id]),
    tasks: ctx.repos.tasks.select("project_id = ?", [id]), notes: [] }, {}, {
    head: read(head())!, links: ctx.repos.versions.links(id), readVersion: read, fps: settings.fps, media: ctx.repos.projects.listMedia(id),
  });
  return { first, save, rows, reject, request, taskId, waiting, ctx, id };
}

it("counts two review notes as one decision and restores them both when Keep is undone", async () => {
  const { save, rows, waiting, taskId, ctx, id } = await fixture();
  const graphic = save([insert("card", "card", 4, 9)], [row("Example", 4, 9, "Check the name.")]);
  const sound = save([insert("ding", "sound", 2, 3)], [row("Cue", 2, 3, "Check the sound.")]);
  const [decision] = rows();
  expect(decision!.range).toEqual({ start: 2, end: 9 });
  expect(decision!.checks?.map(c => c.check)).toEqual(["Check the name.", "Check the sound."]);
  for (const change of [graphic, sound]) expect(matchesEdit(decision!, { changeId: change.id, spot: 0 })).toBe(true);
  const target = decision!.reviewRef ?? decision!;
  const body = { threadId: taskId, edits: [{ changeId: target.changeId, spot: target.spot }] };
  expect(waiting()).toBe(1);
  keepEdits(ctx, id, body);
  expect(waiting()).toBe(0);
  unkeepEdits(ctx, id, body);
  expect(waiting()).toBe(1);
});

it("reverts a correction to a linked part along with the original versions", async () => {
  const { first, save, rows, reject } = await fixture();
  const graphic = save([insert("card", "card", 4, 9)], [row("Example", 4, 9)]);
  save([insert("ding", "sound", 4, 5)], [row("Cue", 4, 5)]);
  save([{ op: "updateClip", clipId: "card", patch: { sourceOut: 6 } }],
    [{ ...row("Hold longer", 4, 10), replaces: { changeId: graphic.id, spot: 0 } }]);
  expect(rows()).toHaveLength(1);
  expect(reject(rows()[0]!).tracks).toEqual(first.tracks);
});

it("rejects a graphic with its separate freeze extension, preserving an overlapping save in between", async () => {
  const { first, save, rows, reject } = await fixture();
  save([insert("profile", "card", 4, 10)], [row("Profile", 4, 10, "Check the name.")]);
  const unrelated = insert("chime", "sound", 9, 10);
  save([unrelated], [row("Chime", 9, 10)], null);
  // The follow-up save has no named timelineEdits. It extends the same graphic through the cut.
  save([{ op: "updateClip", clipId: "profile", patch: { sourceOut: 5 } },
    { op: "addClip", trackId: "inserts", clip: makeMediaClip("card", 5, 6, 9, { id: "hold", freezeFrame: true }) }], "Hold through the cut");
  const listed = rows();
  expect(listed).toHaveLength(2);
  const profile = listed.find(e => e.check === "Check the name.")!;
  expect(profile.range).toEqual({ start: 4, end: 10 });
  expect(reject(profile).tracks).toEqual(applyOps(first, [unrelated]).tracks);
  expect(rows().filter(e => !e.rejected).map(e => e.label)).toEqual(["Chime"]);
});

it.each([
  { name: "wipe and swoosh", primary: { op: "updateClip", clipId: "return", patch: { transitionIn: { type: "wipe", duration: 1 } } },
    start: 9.5, end: 10.5, support: insert("swoosh", "sound", 9, 11), span: [9, 11] },
  { name: "card and temporary background blur", primary: insert("stat", "card", 5, 9),
    start: 5, end: 9, support: { op: "updateClip", clipId: "speaker", patch: { effects: [{ type: "blur", params: { radius: 8 }, enabled: true }] } }, span: [4, 10] },
  { name: "screen recording and presenter inset", primary: insert("demo", "screen", 4, 10),
    start: 4, end: 10, support: { op: "updateClip", clipId: "speaker", patch: { transform: { scale: 0.25, x: 0.3, y: 0.3, rotation: 0 } } }, span: [4, 10] },
  { name: "B-roll and its audio lead-in and tail", primary: insert("interview", "screen", 4, 10),
    start: 4, end: 10, support: insert("interview-audio", "sound", 3, 12), span: [3, 12] },
] satisfies { name: string; primary: TimelineOp; start: number; end: number; support: TimelineOp; span: [number, number] }[])(
  "reviews and rejects a $name together across two saves", async ({ primary, start, end, support, span: [from, to] }) => {
    const { first, save, rows, reject } = await fixture();
    save([primary], [row("Example", start, end)]);
    save([support], [row("Finishing touch", from, to, "Check the placement.")]);
    const listed = rows();
    expect(listed).toMatchObject([{ range: { start: from, end: to }, check: "Check the placement." }]);
    expect(reject(listed[0]!).tracks).toEqual(first.tracks);
  });

it("reviews a trimmed move and its reminder together and can reject the whole placement", async () => {
  const { first, save, rows, reject } = await fixture();
  const marker = { id: "ad", kind: "todo" as const, time: 8, text: "Insert the ad", resolved: false };
  const saved = save([
    { op: "rippleDelete", start: 10, end: 16 },
    { op: "rippleInsertGap", at: 4, duration: 4 },
    { op: "addClip", trackId: "v1", clip: makeMediaClip("cam", 18.1, 22.1, 4) },
    { op: "addMarker", marker },
  ], [{ ...row("Sponsor segue", 4, 8, "Check the placement."), kind: "move" }, row(marker.text, 8, 8)]);
  expect(saved.leftOut?.joins).toMatchObject([{ at: 4 }]);
  const listed = rows();
  expect(listed).toMatchObject([{ spot: 0, kind: "move", range: { start: 4, end: 8 }, decision: { todo: { spot: 1 } } }]);
  const result = reject(listed[0]!);
  expect(result.tracks).toEqual(first.tracks);
  expect(result.markers).toEqual(first.markers);
});

it("rejects a sponsor segue and its outstanding insertion marker as one decision in a single save", async () => {
  const { first, save, rows, reject } = await fixture();
  save([insert("segue", "screen", 4, 10), { op: "addMarker", marker: {
    id: "sponsor", kind: "todo", time: 10, text: "Insert sponsor clip here", resolved: false,
  } }], [row("Sponsor segue", 4, 10), row("Insert sponsor clip", 10, 10)]);
  const listed = rows();
  expect(listed).toHaveLength(1);
  expect(listed[0]!.decision?.todo).toMatchObject({ spot: 1, range: { start: 10, end: 10 } });
  const result = reject(listed[0]!);
  expect(result.tracks).toEqual(first.tracks);
  expect(result.markers).toEqual(first.markers);
});

it("keeps a reused key in a later request independent, even in the same thread", async () => {
  const { first, save, rows, request, taskId, reject } = await fixture();
  save([insert("card", "card", 4, 10)], [row("Card", 4, 10)]);
  const later = insert("music", "sound", 3, 12);
  save([later], [row("Music", 3, 12)], "example", request(taskId));
  const listed = rows();
  expect(listed).toHaveLength(2);
  expect(reject(listed.find(e => e.label === "Card")!).tracks).toEqual(applyOps(first, [later]).tracks);
});
