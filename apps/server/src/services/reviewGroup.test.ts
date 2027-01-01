import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { countReviewDecisions, editRevisionCount, matchesEdit, threadTimeline, type ProposeChangeRequest, type ThreadEdit } from "@scarlet/shared";
import { applyOps, createProject, emptyTimeline, makeMediaClip, makeTrack, type TimelineOp } from "@scarlet/timeline";
import { createApp } from "../app.js";
import { localUser } from "../auth.js";
import { sharedVersions } from "../repo/versions.js";
import { keepEdits, proposeChange, unkeepEdits } from "./changes.js";
import { rejectEdits } from "./cutHistory.js";
import { expandDecisions, rejectionContext, rejectionPeers, replacedTodo } from "./rejection.js";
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
  const reject = (edit: ThreadEdit) => {
    const { changeId, spot, label, range, marker } = edit;
    const { timeline } = rejectEdits(ctx, user, id, taskId, [{ changeId, spot, label, range, marker, revised: editRevisionCount(edit) > 0 }], head(), branch);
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

const todo = (text: string, time: number): TimelineOp => ({ op: "addMarker", marker: { id: "todo", kind: "todo", time, text, resolved: false } });
const done: TimelineOp = { op: "updateMarker", markerId: "todo", patch: { resolved: true } };

it("takes out what a decision added for a to-do, and the to-do is open again", async () => {
  const { first, save, rows, request, taskId, reject } = await fixture();
  const asked = save([todo("Show the checkout", 5)], [row("Checkout", 5, 5)], null);
  const reworded = save([{ op: "updateMarker", markerId: "todo", patch: { text: "Show the new checkout" } }],
    [{ ...row("New checkout", 5, 5), replaces: { changeId: asked.id, spot: 0 } }], null, request(taskId));
  const add = request(taskId);
  save([insert("shot", "screen", 5, 9), done], [{ ...row("New checkout", 5, 9), replaces: { changeId: reworded.id, spot: 0 } }], "example", add);
  save([insert("ding", "sound", 5, 6)], [row("Cue", 5, 6)], "example", add);
  expect(rows()).toHaveLength(1);
  const result = reject(rows()[0]!);
  expect(result.tracks).toEqual(first.tracks);
  expect(result.markers).toMatchObject([{ id: "todo", text: "Show the new checkout", resolved: false }]);
});

it("takes out what was added for a to-do when the request that left it also changed the footage there", async () => {
  const { first, save, rows, request, taskId, reject } = await fixture();
  const zoom: TimelineOp = { op: "updateClip", clipId: "speaker", patch: { transform: { scale: 1.2 } } };
  save([zoom], [row("Punch in", 0, 20)], null);
  const asked = save([todo("Show the checkout", 5)], [row("Checkout", 5, 5)], null);
  save([insert("shot", "screen", 5, 9), done], [{ ...row("Checkout", 5, 9), replaces: { changeId: asked.id, spot: 0 } }], null, request(taskId));
  const result = reject(rows().find(e => e.label === "Checkout")!);
  expect(result.tracks).toEqual(applyOps(first, [zoom]).tracks);
  expect(result.markers).toMatchObject([{ id: "todo", resolved: false }]);
});

it("leaves what was added for a to-do to Scarlet when its own request also changed the footage there", async () => {
  const { save, rows, request, taskId, reject } = await fixture();
  const asked = save([todo("Show the checkout", 5)], [row("Checkout", 5, 5)], null);
  const add = request(taskId);
  save([{ op: "updateClip", clipId: "speaker", patch: { transform: { scale: 1.2 } } }], [row("Make room", 4, 10)], null, add);
  save([insert("shot", "screen", 5, 9), done], [{ ...row("Checkout", 5, 9), replaces: { changeId: asked.id, spot: 0 } }], null, add);
  expect(() => reject(rows().find(e => e.label === "Checkout")!)).toThrow("This edit can’t be put back as it was.");
});

it.each([
  { key: "example", reworded: false }, { key: null, reworded: false }, { key: "example", reworded: true }, { key: null, reworded: true },
])("leaves an edit whose to-do stood in an earlier shot's place to Scarlet (%j)", async ({ key, reworded }) => {
  const { save, rows, request, taskId, reject } = await fixture();
  const shot = save([insert("shot", "screen", 5, 9)], [row("Checkout", 5, 9)], null);
  let asked = save([todo("Use your own recording", 5)], [{ ...row("Your recording", 5, 5), replaces: { changeId: shot.id, spot: 0 } }], null, request(taskId));
  // This save doesn't say which edit it rewords. The list knows it by its marker.
  if (reworded) asked = save([{ op: "updateMarker", markerId: "todo", patch: { text: "Use your new recording" } }], [row("Your new recording", 5, 5)], null, request(taskId));
  save([{ op: "updateClip", clipId: "shot", patch: { mediaId: "card" } }, done],
    [{ ...row("Your recording", 5, 9), replaces: { changeId: asked.id, spot: 0 } }], key, request(taskId));
  const [listed] = rows();
  expect(listed!.previous).toHaveLength(reworded ? 3 : 2);
  // The list numbers it as a first version, but with it out the first shot would play again.
  expect(editRevisionCount(listed!)).toBe(0);
  expect(() => reject(listed!)).toThrow("This edit can’t be put back as it was.");
});

it("leaves a decision that also revised a shot to Scarlet, though that shot came with a to-do of its own", async () => {
  const { save, rows, request, taskId, reject } = await fixture();
  const asked = save([todo("Show the checkout", 5)], [row("Checkout", 5, 5)], null);
  const segue = save([insert("segue", "screen", 10, 14), { op: "addMarker", marker: { id: "sponsor", kind: "todo", time: 12, text: "Insert the sponsor", resolved: false } }],
    [row("Sponsor segue", 10, 14)], null, request(taskId));
  const add = request(taskId);
  save([insert("shot", "screen", 5, 9), done], [{ ...row("Checkout", 5, 9), replaces: { changeId: asked.id, spot: 0 } }], "example", add);
  save([{ op: "updateClip", clipId: "segue", patch: { sourceOut: 3 } }],
    [{ ...row("Shorter segue", 10, 13), replaces: { changeId: segue.id, spot: 0 } }], "example", add);
  const listed = rows().find(e => e.decision)!;
  expect([listed.label, editRevisionCount(listed)]).toEqual(["Checkout + Shorter segue", 0]);
  expect(() => reject(listed)).toThrow("This edit can’t be put back as it was.");
});

it("tells the model that room made for a shot belongs to the edit, though a to-do stood in the shot's place since", async () => {
  const { save, request, taskId, ctx, id } = await fixture();
  const shot = save([insert("shot", "screen", 5, 9)], [row("Checkout", 5, 9)], null);
  save([{ op: "updateClip", clipId: "speaker", patch: { transform: { scale: 0.6 } } }], [row("Make room", 4, 10)], null);
  const asked = save([todo("Use your own recording", 5)], [{ ...row("Your recording", 5, 5), replaces: { changeId: shot.id, spot: 0 } }], null, request(taskId));
  const filled = save([{ op: "updateClip", clipId: "shot", patch: { mediaId: "card" } }, done],
    [{ ...row("Your recording", 5, 9), replaces: { changeId: asked.id, spot: 0 } }], null, request(taskId));
  const project = ctx.repos.projects.withMedia(ctx.repos.projects.get(id)!);
  const context = rejectionContext(ctx, project, ctx.repos.versions.get(id, project.head!)!.timeline, filled, 0);
  expect(JSON.parse(context.split("\n").find(line => line.includes("Make room"))!)).toMatchObject({ sameRun: true });
});

it("reads a request's edits once to take out a section of shots it saved one by one", async () => {
  const { first, save, rows, taskId, ctx, id } = await fixture();
  for (const at of [4, 5, 6, 7]) save([insert(`shot-${at}`, "screen", at, at + 1)], [row(`Shot ${at}`, at, at + 1)], null);
  const edits = rows().map(({ changeId, spot, label, range }) => ({ changeId, spot, label, range }));
  expect(edits).toHaveLength(4);
  const { head, branch = "main" } = ctx.repos.projects.get(id)!;
  const lists = vi.spyOn(ctx.repos.projects, "threads");
  const { timeline } = rejectEdits(ctx, localUser(ctx), id, taskId, edits, head!, branch);
  expect(timeline.tracks).toEqual(first.tracks);
  // On a long video each reading takes a while, and nothing else gets an answer meanwhile.
  expect(lists).toHaveBeenCalledTimes(1);
});

it("shares version links and cached timelines across rejectionPeers, expandDecisions and rejectionContext", async () => {
  const { save, request, taskId, ctx, id } = await fixture();
  const threads = [taskId, request(), request()];
  const standalone = threads.flatMap((thread, t) => [0, 1].map(i => {
    const start = t * 4 + i * 1.5;
    return save([insert(`shot_${t}_${i}`, "screen", start, start + 1)], [row(`Shot ${t}-${i}`, start, start + 1)], null, thread);
  }));
  const groupTask = request();
  const groups = [0, 1].map(g => {
    const start = 12 + g * 2;
    const card = save([
      insert(`card_${g}`, "card", start, start + 1),
      { op: "addMarker", marker: { id: `todo_g_${g}`, kind: "todo", time: start + 0.5, text: `Check ${g}`, resolved: false } },
    ], [row(`Card ${g}`, start, start + 1)], `group_${g}`, groupTask);
    const cue = save([insert(`cue_${g}`, "sound", start, start + 0.5)], [row(`Cue ${g}`, start, start + 0.5)], `group_${g}`, groupTask);
    return { card, cue, start };
  });
  // Also exercise replacedTodo inside rejectionPeers using thread changes already in memory.
  const asked = save([todo("Fill inset", 1)], [row("Fill inset", 1, 1)], null, threads[0]);
  const filled = save([insert("filled", "screen", 1, 2), done],
    [{ ...row("Fill inset", 1, 2), replaces: { changeId: asked.id, spot: 0 } }], null, request(threads[0]));

  const warm = sharedVersions(ctx.repos.versions, id);
  for (const link of ctx.repos.versions.links(id)) warm(link.version);
  const project = ctx.repos.projects.withMedia(ctx.repos.projects.get(id)!);
  const head = ctx.repos.versions.get(id, project.head!)!.timeline;

  const links = vi.spyOn(ctx.repos.versions, "links");
  const getVersion = vi.spyOn(ctx.repos.versions, "get");
  const getChange = vi.spyOn(ctx.repos.changes, "get");

  const peers = rejectionPeers(ctx, project, head);
  for (const change of [...standalone, filled]) peers(change, new Set([0]));
  expect(links).toHaveBeenCalledTimes(1);
  expect(getVersion).not.toHaveBeenCalled();
  expect(getChange).not.toHaveBeenCalled();

  links.mockClear();
  getVersion.mockClear();
  getChange.mockClear();
  const expanded = expandDecisions(ctx, project, head, groups.flatMap(({ card, cue, start }, g) => [
    { changeId: card.id, spot: 0, label: `Card ${g}`, range: { start, end: start + 1 } },
    { changeId: cue.id, spot: 0, label: `Cue ${g}`, range: { start, end: start + 0.5 } },
  ]));
  expect(expanded).toHaveLength(6);
  expect(links).toHaveBeenCalledTimes(1);
  expect(getVersion).not.toHaveBeenCalled();
  expect(getChange).toHaveBeenCalledTimes(2);

  links.mockClear();
  getVersion.mockClear();
  rejectionContext(ctx, project, head, groups[0]!.card, 0);
  expect(links).toHaveBeenCalledTimes(1);
  expect(getVersion).not.toHaveBeenCalled();
});

it("reuses supplied read and changeOf helpers across recursive replacedTodo lookups", async () => {
  const { save, request, taskId, ctx, id } = await fixture();
  const asked = save([todo("Show checkout", 5)], [row("Checkout", 5, 5)], null, taskId);
  const reworded = save([{ op: "updateMarker", markerId: "todo", patch: { text: "Show billing" } }],
    [{ ...row("Billing", 5, 5), replaces: { changeId: asked.id, spot: 0 } }], null, request(taskId));
  const finalTodo = save([{ op: "updateMarker", markerId: "todo", patch: { text: "Show invoice" } }],
    [{ ...row("Invoice", 5, 5), replaces: { changeId: reworded.id, spot: 0 } }], null, request(taskId));

  const shot = save([insert("orig", "screen", 10, 12)], [row("Orig", 10, 12)], null, taskId);
  const shotTodo = save([{ op: "addMarker", marker: { id: "todo_shot", kind: "todo", time: 10, text: "Replace", resolved: false } }],
    [{ ...row("Replace", 10, 10), replaces: { changeId: shot.id, spot: 0 } }], null, request(taskId));
  const shotReword = save([{ op: "updateMarker", markerId: "todo_shot", patch: { text: "Replace now" } }],
    [{ ...row("Replace now", 10, 10), replaces: { changeId: shotTodo.id, spot: 0 } }], null, request(taskId));

  const warm = sharedVersions(ctx.repos.versions, id);
  for (const link of ctx.repos.versions.links(id)) warm(link.version);
  const allChanges = new Map(ctx.repos.changes.select("project_id = ?", [id]).map(c => [c.id, c]));
  const project = ctx.repos.projects.get(id)!;

  const repoVersions = vi.spyOn(ctx.repos.versions, "get");
  const repoChanges = vi.spyOn(ctx.repos.changes, "get");
  const read = vi.fn((version: string) => warm(version));
  const changeOf = vi.fn((changeId: string) => allChanges.get(changeId) ?? null);

  expect(replacedTodo(ctx, project, { changeId: finalTodo.id, spot: 0 }, { read, changeOf })).toBe(true);
  expect(changeOf.mock.calls.map(([cid]) => cid)).toEqual([finalTodo.id, reworded.id, asked.id]);
  expect(read.mock.calls.length).toBeGreaterThanOrEqual(6);
  expect(replacedTodo(ctx, project, { changeId: shotReword.id, spot: 0 }, { read, changeOf })).toBe(false);
  expect(repoVersions).not.toHaveBeenCalled();
  expect(repoChanges).not.toHaveBeenCalled();
});
