// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.resetModules();
  localStorage.clear();
  window.history.replaceState(null, "", "/");
});

it("keeps separate note, edit and revision drafts, and clears only a successfully saved one", async () => {
  const { useUiStore } = await import("./ui");
  const ui = useUiStore.getState();
  ui.openDraft("project");
  ui.setAgentDraft("Edit everything");
  ui.openDraft("project", "thread");
  ui.setAgentDraft("Revise this cut");
  ui.setAgentContext({ time: 13, clipIds: [], changeId: "cut" });
  ui.openDraft("project", "note/a");
  ui.setAgentDraft("A private note");
  ui.setAgentContext({ time: 22, clipIds: [], mediaId: "a" });
  ui.openDraft("project", "note/b");
  useUiStore.setState({ noteAsEdit: "existing_note", agentDraft: "Use these words" });
  vi.resetModules();
  const { useUiStore: reopened } = await import("./ui");
  const box = reopened.getState();
  box.openDraft("project", "note/b");
  expect(reopened.getState()).toMatchObject({ noteAsEdit: "existing_note", agentDraft: "Use these words" });
  box.openDraft("project", "note/a");
  const sent = reopened.getState();
  expect(sent).toMatchObject({ agentDraft: "A private note", agentContext: { time: 22, mediaId: "a" }, noteAsEdit: undefined });
  box.openDraft("project", "thread");
  box.clearSentDraft(sent.draftOwner, sent);
  expect(reopened.getState()).toMatchObject({ agentDraft: "Revise this cut", agentContext: { changeId: "cut" } });
  box.openDraft("project");
  expect(reopened.getState().agentDraft).toBe("Edit everything");
  box.openDraft("project", "note/a");
  expect(reopened.getState().agentDraft).toBe("");
  expect(localStorage.getItem("scarlet.drafts.v1")).not.toContain("A private note");
});

it("restores quotes with their own conversation and clears only the quote that went out", async () => {
  const { useUiStore } = await import("./ui");
  const ui = useUiStore.getState();
  ui.openDraft("project", "conversation/A");
  useUiStore.setState({ replyQuote: "Remove the opening" });
  ui.openDraft("project", "conversation/B");
  expect(useUiStore.getState().replyQuote).toBeUndefined();
  vi.resetModules();
  const { useUiStore: reopened } = await import("./ui");
  const box = reopened.getState();
  box.openDraft("project", "conversation/A");
  expect(reopened.getState().replyQuote).toBe("Remove the opening");
  box.setAgentDraft("Why?");
  const sent = reopened.getState();
  reopened.setState({ agentDraft: "Why? Also", replyQuote: "Change the music" });
  box.openDraft("project", "conversation/B");
  box.clearSentDraft(sent.draftOwner, sent);
  box.openDraft("project", "conversation/A");
  expect(reopened.getState()).toMatchObject({ agentDraft: "Also", replyQuote: "Change the music" });
  const retry = reopened.getState();
  box.setAgentDraft("Also adjust the intro");
  box.clearSentDraft(retry.draftOwner, retry);
  expect(reopened.getState().agentDraft).toBe("adjust the intro");
  expect(reopened.getState().replyQuote).toBeUndefined();
  expect(localStorage.getItem("scarlet.drafts.v1")).not.toContain("Change the music");
});

it("restores media and marked frames to their own conversation after a restart", async () => {
  const { useUiStore } = await import("./ui");
  const { useAttachmentsStore } = await import("./attachments");
  const { usePictureMarksStore } = await import("./pictureMarks");
  const { draftPartKey } = await import("./draftParts");
  useUiStore.getState().openDraft("project", "reply");
  const owner = draftPartKey("project", useUiStore.getState().draftOwner);
  useAttachmentsStore.getState().addMedia("project", "video");
  const marks = usePictureMarksStore.getState();
  marks.start(owner, { time: 3, mediaId: "video" });
  marks.add(owner, { kind: "point", box: { x: .5, y: .5, w: 0, h: 0 } });
  vi.resetModules();
  const { useUiStore: restored } = await import("./ui");
  const { useAttachmentsStore: files } = await import("./attachments");
  const { usePictureMarksStore: frames } = await import("./pictureMarks");
  const key = () => draftPartKey("project", restored.getState().draftOwner);
  restored.getState().openDraft("project", "question");
  expect(files.getState().mediaByProject[key()]).toBeUndefined();
  expect(frames.getState().byProject[key()]).toBeUndefined();
  restored.getState().openDraft("project", "reply");
  expect(files.getState().mediaByProject[key()]).toEqual(["video"]);
  expect(frames.getState().byProject[key()]?.marks).toHaveLength(1);
});

it("restores only completed attachment references, never paths or previews, and forgets removed and sent items", async () => {
  const { useAttachmentsStore } = await import("./attachments");
  const { api } = await import("../lib/client");
  const { flushSaves } = await import("../lib/pendingSaves");
  const file = { id: "att_1", name: "Logo.png", mime: "image/png", size: 45 };
  let finish!: () => void;
  vi.spyOn(api, "uploadAttachment").mockImplementation(() => new Promise(resolve => {
    finish = () => resolve({ attachment: file });
  }));
  const box = useAttachmentsStore.getState();
  box.add("a", [{ path: "/private/folder/Logo.png" }]);
  box.addMedia("a", "clip");
  box.addMedia("b", "other");
  expect(flushSaves(true)).toBe("saving");
  expect(localStorage.getItem("scarlet.draft.files.v1")).toBeNull();
  finish();
  await box.settled("a");
  expect(flushSaves(false)).toBe("ready");
  expect(JSON.parse(localStorage.getItem("scarlet.draft.files.v1")!)).toEqual({ a: [file] });
  vi.resetModules();
  const { useAttachmentsStore: restored } = await import("./attachments");
  const again = restored.getState();
  const saved = again.byProject.a![0]!;
  expect(saved).toMatchObject({ state: "ready", attachment: file });
  expect(saved.previewUrl).toBeUndefined();
  expect(again.mediaByProject).toEqual({ a: ["clip"], b: ["other"] });
  const { api: engine } = await import("../lib/client");
  vi.spyOn(engine, "uploadAttachment").mockResolvedValue({ attachment: { ...file, id: "att_2" } });
  again.add("a", [new File(["picture"], "Logo.png", { type: "image/png" })]);
  const both = await again.settled("a");
  expect(both[1]!.key).not.toBe(saved.key);
  expect(localStorage.getItem("scarlet.draft.files.v1")).not.toContain("blob:");
  again.sent("a", [saved.key], ["clip"]);
  again.remove("a", both[1]!.key);
  expect(localStorage.getItem("scarlet.draft.files.v1")).toBeNull();
  expect(JSON.parse(localStorage.getItem("scarlet.draft.media.v1")!)).toEqual({ b: ["other"] });
  again.removeMedia("b", "other");
  expect(localStorage.getItem("scarlet.draft.media.v1")).toBeNull();
});

it("moves a message's files, media and marked frame to another draft, also a file still being added", async () => {
  const { useAttachmentsStore } = await import("./attachments");
  const { usePictureMarksStore } = await import("./pictureMarks");
  const { draftOwnerKey } = await import("./draftParts");
  const { api } = await import("../lib/client");
  const reply = draftOwnerKey("project", "reply");
  const old = { id: "att_1", name: "Old.png", size: 45 }, logo = { id: "att_2", name: "Logo.png", size: 45 };
  let finish!: () => void;
  vi.spyOn(api, "uploadAttachment").mockImplementation(() => new Promise(resolve => { finish = () => resolve({ attachment: logo }); }));
  useAttachmentsStore.setState({ byProject: { [reply]: [{ key: "old", name: "Old.png", state: "ready", attachment: old }] }, mediaByProject: { [reply]: ["clip"] } });
  const box = useAttachmentsStore.getState(), marks = usePictureMarksStore.getState();
  box.add("project", [new File(["picture"], "Logo.png")]);
  box.addMedia("project", "clip");
  box.addMedia("project", "music");
  const point = (x: number) => ({ kind: "point" as const, box: { x, y: .5, w: 0, h: 0 } });
  marks.start("project", { time: 3, mediaId: "clip" });
  marks.add("project", point(.2));
  marks.add("project", point(.4));
  box.move("project", reply);
  marks.move("project", reply);
  const added = box.settled(reply);
  finish();
  await added;
  const after = useAttachmentsStore.getState(), frames = usePictureMarksStore.getState();
  expect(after.byProject[reply]!.map(file => [file.state, file.attachment])).toEqual([["ready", old], ["ready", logo]]);
  expect(after.mediaByProject[reply]).toEqual(["clip", "music"]);
  expect([after.byProject.project, after.mediaByProject.project, frames.byProject.project]).toEqual([[], [], undefined]);
  marks.undo(reply);
  expect(usePictureMarksStore.getState().byProject[reply]).toMatchObject({ time: 3, marks: [point(.2)] });
  // A message carries one marked frame. One that comes to a draft with its own stays where it was.
  marks.start("project", { time: 8, mediaId: "clip" });
  marks.add("project", point(.6));
  marks.move("project", reply);
  expect(usePictureMarksStore.getState().byProject).toMatchObject({ project: { time: 8 }, [reply]: { time: 3 } });
});

it("rebuilds a marked frame from its version with the new engine, without saving pixels or credentials", async () => {
  const { usePictureMarksStore } = await import("./pictureMarks");
  const state = usePictureMarksStore.getState();
  const box = { kind: "box" as const, box: { x: .1, y: .1, w: .2, h: .3 } };
  const format = { width: 1920, height: 1080, fps: 24 };
  const review = { bookmark: "edit-1", side: "before" as const };
  state.start("p", { time: 1.25, version: "cut", format, review, picture: "https://old.invalid/frame?token=private" });
  state.setTool("box");
  state.add("p", box);
  state.start("other", { time: 4, mediaId: "raw", picture: "blob:private" });
  state.add("other", box);
  expect(localStorage.getItem("scarlet.draft.marks.v1")).not.toContain("private");
  vi.resetModules();
  const { usePictureMarksStore: restored } = await import("./pictureMarks");
  const { sendMarks } = await import("../components/agent/ComposerAttachments");
  const { api } = await import("../lib/client");
  const drawing = await import("../lib/markedFrame");
  const draw = vi.spyOn(drawing, "markedFramePicture").mockResolvedValue(new Blob(["new frame"]));
  vi.spyOn(api, "fileUrl").mockImplementation(path => "https://current.invalid" + path);
  vi.spyOn(api, "frameUrl").mockReturnValue("https://current.invalid/raw");
  vi.spyOn(api, "uploadAttachment").mockResolvedValue({ attachment: { id: "att_frame", name: "frame.png", size: 5 } });
  const again = restored.getState();
  expect(again).toMatchObject({ marking: null, past: {}, tool: "box" });
  expect(again.byProject.p).toEqual({ time: 1.25, version: "cut", format, review, marks: [box] });
  await sendMarks("p", again.byProject.p!);
  expect(draw).toHaveBeenCalledWith("https://current.invalid/projects/p/versions/cut/frame?view=monitor&frame=30&format=1920x1080%4024", [box]);
  await sendMarks("other", again.byProject.other!);
  expect(draw).toHaveBeenLastCalledWith("https://current.invalid/raw", [box]);
  again.clear("p");
  again.undo("other");
  expect(localStorage.getItem("scarlet.draft.marks.v1")).toBeNull();
});

it("isolates linked projects and ignores damaged draft entries", async () => {
  const owner = JSON.stringify(["p", null]);
  localStorage.setItem("scarlet.drafts.v1", JSON.stringify({ [owner]: { agentDraft: "Local draft" } }));
  localStorage.setItem("scarlet.rewording.v1:p", JSON.stringify({ projectId: "p", id: "q", text: "Local wording" }));
  localStorage.setItem("scarlet.draft.media.v1", JSON.stringify({ p: ["local"] }));
  window.history.replaceState(null, "", "/p/p?device=11111111-1111-1111-1111-111111111111");
  const { useAttachmentsStore } = await import("./attachments");
  const { useUiStore } = await import("./ui");
  const wording = await import("../pages/simple/rewordingStorage");
  useUiStore.getState().openDraft("p");
  expect(useUiStore.getState().agentDraft).toBe("");
  expect(wording.savedRewording("p")).toBeUndefined();
  wording.saveRewording("p", { id: "q", text: "Remote wording" });
  useUiStore.getState().setAgentDraft("Remote draft");
  expect(useAttachmentsStore.getState().mediaByProject).toEqual({});
  useAttachmentsStore.getState().addMedia("p", "remote");
  window.history.replaceState(null, "", "/settings");
  useAttachmentsStore.getState().addMedia("p", "remote2");
  vi.resetModules();
  localStorage.setItem("scarlet.draft.files.v1", JSON.stringify({ p: [null, { id: "a", name: "hi", size: -1 }] }));
  localStorage.setItem("scarlet.draft.marks.v1", "broken");
  const { useAttachmentsStore: local } = await import("./attachments");
  const { usePictureMarksStore } = await import("./pictureMarks");
  const { useUiStore: localUi } = await import("./ui");
  const localWording = await import("../pages/simple/rewordingStorage");
  localUi.getState().openDraft("p");
  expect(localUi.getState().agentDraft).toBe("Local draft");
  expect(localWording.savedRewording("p")?.text).toBe("Local wording");
  expect(local.getState()).toMatchObject({ byProject: {}, mediaByProject: { p: ["local"] } });
  expect(usePictureMarksStore.getState().byProject).toEqual({});
});

it("warns before quitting when draft storage is full, then retries the latest words", async () => {
  const { useUiStore } = await import("./ui");
  const { flushSaves } = await import("../lib/pendingSaves");
  const store = useUiStore.getState();
  store.openDraft("p");
  vi.stubGlobal("localStorage", { setItem() { throw new Error("Storage full"); } });
  store.setAgentDraft("First words");
  store.setAgentDraft("Latest words");
  expect(flushSaves(true)).toBe("unsaved");
  vi.unstubAllGlobals();
  expect(flushSaves(true)).toBe("ready");
  vi.resetModules();
  const { useUiStore: reopened } = await import("./ui");
  reopened.getState().openDraft("p");
  expect(reopened.getState().agentDraft).toBe("Latest words");
});

it("warns if a pending attachment copy fails while quit waits", async () => {
  const { useAttachmentsStore } = await import("./attachments");
  const { api } = await import("../lib/client");
  const { flushSaves } = await import("../lib/pendingSaves");
  let fail!: (error: Error) => void;
  vi.spyOn(api, "uploadAttachment").mockImplementation(() => new Promise((_resolve, reject) => { fail = reject; }));
  useAttachmentsStore.getState().add("p", [{ path: "/private/Logo.png" }]);
  expect(flushSaves(true)).toBe("saving");
  fail(new Error("Copy failed"));
  await useAttachmentsStore.getState().settled("p");
  expect(flushSaves(false)).toBe("failed");
  expect(useAttachmentsStore.getState().byProject.p?.[0]?.state).toBe("failed");
});

it("keeps each computer's unsent message, files, marks and rewording to itself as a tab moves the window between them", async () => {
  const studio = "11111111-1111-4111-8111-111111111111";
  localStorage.setItem("scarlet.drafts.v1." + studio, JSON.stringify({ '["project",null]': { agentDraft: "Waiting on the studio", agentContext: null } }));
  const load = async () => ({
    ui: (await import("./ui")).useUiStore, files: (await import("./attachments")).useAttachmentsStore,
    marks: (await import("./pictureMarks")).usePictureMarksStore, words: await import("../pages/simple/rewordingStorage"),
    ...await import("./draftParts"),
  });
  type Window = Awaited<ReturnType<typeof load>>;
  const write = (w: Window, text: string) => {
    w.ui.getState().setAgentDraft(text);
    w.files.getState().addMedia("project", text);
    w.marks.getState().start("project", { time: 3, mediaId: text });
    w.marks.getState().add("project", { kind: "point", box: { x: .5, y: .5, w: 0, h: 0 } });
    w.words.saveRewording("project", { id: "request", text });
  };
  const written = (w: Window) => [w.ui.getState().agentDraft, w.files.getState().mediaByProject.project?.[0],
    w.marks.getState().byProject.project?.mediaId, w.words.savedRewording("project")?.text];

  const here = await load();
  here.ui.getState().openDraft("project");
  write(here, "Local");
  here.showDraftsOf(studio);
  expect(here.ui.getState()).toMatchObject({ draftOwner: null, agentDraft: "" });
  here.ui.getState().openDraft("project");
  expect(written(here)).toEqual(["Waiting on the studio", undefined, undefined, undefined]);
  write(here, "Studio");
  here.showDraftsOf("");
  // Scarlet can be open twice: what it wrote there meanwhile is the newer.
  const key = "scarlet.drafts.v1." + studio;
  localStorage.setItem(key, localStorage.getItem(key)!.replace("Studio", "Newer"));
  here.ui.getState().openDraft("project");
  expect(written(here)).toEqual(["Local", "Local", "Local", "Local"]);
  expect(here.marks.getState().past.project).toHaveLength(1);
  here.showDraftsOf(studio);
  here.ui.getState().openDraft("project");
  expect(written(here)).toEqual(["Newer", "Studio", "Studio", "Studio"]);

  // Scarlet quit, and opens again on the other computer's project.
  vi.resetModules();
  window.history.replaceState(null, "", "/p/project?device=" + studio);
  const again = await load();
  again.ui.getState().openDraft("project");
  expect(written(again)).toEqual(["Newer", "Studio", "Studio", "Studio"]);
});
