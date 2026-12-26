import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { LIBRARY_PROJECT_ID, type WsEvent } from "@scarlet/shared";
import { MockClient } from "./MockClient";
import { PRJ } from "./fixtures";

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});

it("asks for a token before a call reaches the demo's state", async () => {
  const api = new MockClient(() => undefined);
  await expect(api.createNote(PRJ, { time: 1, text: "Tighten this up." })).rejects.toMatchObject({ status: 401 });
  await expect(api.cutReview("chg_missing")).rejects.toMatchObject({ status: 401 });
  await expect(api.releaseRender("rnd_missing", "owner")).rejects.toMatchObject({ status: 401 });
});

it("opens a new demo project with the model it was given", async () => {
  const api = new MockClient(() => "mock");
  const chatModel = { agent: "ollama", model: "qwen3:8b" } as const;
  const created = api.createProject({ name: "Interview", chatModel });
  await vi.advanceTimersByTimeAsync(250);
  const { project } = await created;
  expect(project.chatModel).toEqual(chatModel);
  const reopened = api.workspace(project.id);
  await vi.advanceTimersByTimeAsync(180);
  expect((await reopened).project.chatModel).toEqual(chatModel);
});

it("answers a note after the demo's pretend latency, and sends its events through the client's emitter", async () => {
  const api = new MockClient(() => "mock");
  const events: WsEvent[] = [];
  api.events.on(e => events.push(e));
  let settled = false;
  const call = api.createNote(PRJ, { time: 1, text: "Tighten this up." }).then(r => (settled = true, r));
  await vi.advanceTimersByTimeAsync(199);
  expect(settled).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  expect((await call).note).toMatchObject({ projectId: PRJ, text: "Tighten this up.", state: "open" });

  const { project } = await Promise.all([api.updateProject(PRJ, { name: "Renamed" }), vi.advanceTimersByTimeAsync(120)]).then(([r]) => r);
  expect(project.name).toBe("Renamed");
  expect(events.some(e => e.type === "project.updated" && e.project.name === "Renamed")).toBe(true);
});

it("hands back the media an import already made rather than importing it twice", async () => {
  const api = new MockClient(() => "mock");
  const first = api.importMedia(PRJ, { url: "https://example.com/take.mp4", importId: "imp_1" });
  await vi.advanceTimersByTimeAsync(400);
  const { media } = await first;
  expect(media).toMatchObject({ importId: "imp_1", name: "take.mp4", status: "ingesting" });
  const again = await api.importMedia(PRJ, { url: "https://example.com/take.mp4", importId: "imp_1" });
  expect(again.media.id).toBe(media.id);
  expect((await Promise.all([api.media(PRJ), vi.advanceTimersByTimeAsync(120)]))[0].media.filter(m => m.importId === "imp_1")).toHaveLength(1);
});

it("keeps a background mix's ID and its notes through a rename and rejects a replacement with the same head", async () => {
  const api = new MockClient(() => "mock");
  async function finish<T>(request: Promise<T>, ms = 350) {
    await vi.advanceTimersByTimeAsync(ms);
    return request;
  }
  const main = (await finish(api.workspace(PRJ))).project;
  const alternate = (await finish(api.switchBranch(PRJ, "Other", main.head, "main", "ver_3"))).project;
  expect(alternate.branchId).toBeTruthy();
  expect(alternate.branchId).not.toBe(main.branchId);
  const back = await finish(api.switchBranch(PRJ, "main", alternate.head, "Other"));
  expect(back.project.branchId).toBe(main.branchId);
  expect((await api.branches(PRJ)).branches.find(b => b.name === "Other")?.branchId).toBe(alternate.branchId);
  const aim = { branch: "Other", branchId: alternate.branchId };
  const { note } = await finish(api.createNote(PRJ, { ...aim, text: "File this here", time: 2 }));
  expect(note).toMatchObject({ branch: "Other", version: "ver_3" });
  const { task } = await finish(api.createTask(PRJ, { kind: "edit", agent: "claude", instruction: "Tighten", context: { ...aim, time: 1, version: "head" } }));
  expect(task.context).toMatchObject({ ...aim, version: "ver_3" });
  await finish(api.renameBranch(PRJ, "Other", "Draft"));
  expect((await api.branches(PRJ)).branches.find(b => b.name === "Draft")?.branchId).toBe(alternate.branchId);
  expect((await finish(api.notes(PRJ))).notes.find(n => n.id === note.id)?.branch).toBe("Draft");
  // An in-flight send carrying the old name + persistent ID follows the rename; a bare old name is refused.
  expect((await finish(api.createNote(PRJ, { ...aim, time: 0, text: "In flight" }))).note)
    .toMatchObject({ branch: "Draft", branchId: alternate.branchId });
  await expect(api.createNote(PRJ, { branch: "Other", time: 0, text: "Old name only" })).rejects.toMatchObject({ code: "branch_deleted" });
  const stale = { ...aim, branch: "Draft" };
  await finish(api.deleteBranch(PRJ, "Draft"), 90);
  const replacement = (await finish(api.switchBranch(PRJ, "Draft", main.head, "main", "ver_3"), 90)).project;
  expect(replacement.branchId).not.toBe(alternate.branchId);
  const staleError = { status: 409, code: "branch_changed" };
  await expect(api.createNote(PRJ, { ...stale, time: 0, text: "Old ID" })).rejects.toMatchObject(staleError);
  await expect(api.createTask(PRJ, { kind: "edit", agent: "claude", instruction: "Stale", context: stale })).rejects.toMatchObject(staleError);
  await expect(api.reviseChange("chg_ready", { branch: "main", branchId: alternate.branchId, text: "Stale" })).rejects.toMatchObject(staleError);
  expect((await finish(api.reviseChange("chg_ready", { branch: "main", branchId: main.branchId, text: "Try again" }))).task?.context)
    .toMatchObject({ branch: "main", branchId: main.branchId });
});

it("starts skill, style, and Learn chat tasks without any projects", async () => {
  const api = new MockClient(() => "mock");
  const list = api.projects();
  await vi.advanceTimersByTimeAsync(250);
  for (const project of (await list).projects) {
    const del = api.deleteProject(project.id);
    await vi.advanceTimersByTimeAsync(250);
    await del;
  }
  const skillReq = api.createSkill({ name: "solo-skill", content: "# Solo" });
  const styleReq = api.createStyleGuide({ name: "solo-style" });
  const learnReq = api.createLearnSession({ name: "solo-learn" });
  await vi.advanceTimersByTimeAsync(300);
  const { skill } = await skillReq;
  const { styleGuide } = await styleReq;
  const { learnSession } = await learnReq;

  const skillEdit = api.editSkill(skill.id, { prompt: "Tighten." });
  const styleEdit = api.editStyleGuide(styleGuide.id, { prompt: "Warm look." });
  const learnRun = api.runLearn(learnSession.id, { prompt: "Draft pace." });
  await vi.advanceTimersByTimeAsync(300);
  expect((await skillEdit).task.projectId).toBe(LIBRARY_PROJECT_ID);
  expect((await styleEdit).task.projectId).toBe(LIBRARY_PROJECT_ID);
  expect((await learnRun).task.projectId).toBe(LIBRARY_PROJECT_ID);
});
