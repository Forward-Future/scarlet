// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ADD_MESSAGE, fullRenderContext, REJECT_MESSAGE, Task } from "@scarlet/shared";
import { buildDb, PRJ } from "../../lib/mock/fixtures";
import { buildThreads } from "../../lib/threads";
import { api } from "../../lib/client";
import { useProjectStore, type ProjectData } from "../../stores/project";
import { useUiStore } from "../../stores/ui";
import { SimpleWorkspace } from "../SimpleWorkspace";

function stubMedia() {
  Object.defineProperty(HTMLMediaElement.prototype, "pause", { configurable: true, value: vi.fn() });
  Object.defineProperty(HTMLMediaElement.prototype, "play", { configurable: true, value: vi.fn(() => Promise.resolve()) });
  Object.defineProperty(HTMLMediaElement.prototype, "load", { configurable: true, value: vi.fn() });
}

describe("the × on a queued request", () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;
  const oldUi = useUiStore.getState();
  const oldProject = useProjectStore.getState();

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    stubMedia();
    localStorage.clear();
    useUiStore.setState(oldUi, true);
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    localStorage.clear();
    useUiStore.setState(oldUi, true);
    useProjectStore.setState(oldProject, true);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it.each(["same box", "another project", "another conversation", "new words"])("leaves card actions out of chat and restores a removed request only to its own empty draft (%s)", async where => {
    const db = buildDb();
    const project = db.projects.find(p => p.id === PRJ)!;
    const baseApproved = db.changes.find(c => c.state === "approved") ?? db.changes[0]!;
    const change = {
      ...baseApproved, id: "chg_queue_remove", state: "approved" as const, taskId: "task_queue_remove", appliedVersion: project.head!,
      appliedReview: undefined, approvedSpots: undefined, cutChoices: undefined, noteIds: [], createdAt: "2026-11-24T10:00:00.000Z",
      description: "Added titles and a spot for B-roll.", ops: [],
    };
    const madeIt = Task.parse({
      id: "task_queue_remove", projectId: PRJ, kind: "edit", agent: "claude", instruction: "Add titles", state: "done",
      createdBy: { type: "human", name: "Editor" }, changeIds: [change.id], createdAt: "2026-11-24T10:00:00.000Z",
    });
    const threadId = buildThreads({ changes: [change], tasks: [madeIt], notes: [] })[0]!.id;
    const waiting = (id: string, minute: number, instruction: string, context: Record<string, unknown>) => Task.parse({
      id, projectId: PRJ, kind: "edit", agent: "claude", instruction, state: "queued", createdBy: { type: "human", name: "Editor" },
      changeIds: [], createdAt: `2026-11-24T10:0${minute}:00.000Z`, context,
    });
    const add = waiting("task_add", 1, "Make or find what this to-do says to add, and put it in the video there.", { threadId, changeId: change.id, editIndex: 0, message: ADD_MESSAGE });
    const reject = waiting("task_reject", 2, "Take this edit out of the video and leave the rest as it is.", { threadId, changeId: change.id, editIndex: 1, message: REJECT_MESSAGE });
    const typed = waiting("task_typed", 3, "Lower the music.", { message: "Lower the music." });
    const data: ProjectData = {
      id: PRJ, project: { ...project, editingPaused: true }, timeline: db.timelines[project.head!]!, media: project.media, changes: [change], notes: [], renders: db.renders,
      tasks: [madeIt, add, reject, typed], taskEvents: {}, versions: db.versions[PRJ]!,
      fullRenderKeys: { context: fullRenderContext(project), preview: db.renders.find(r => r.kind === "full")!.key, delivery: "current-delivery" },
    };
    const cancelTask = vi.fn().mockResolvedValue(undefined);
    useProjectStore.setState({ current: data, status: "ready", load: vi.fn(), refreshHead: vi.fn(), loadTaskEvents: vi.fn().mockResolvedValue(undefined), cancelTask });
    vi.spyOn(api, "renders").mockResolvedValue({ renders: [] });
    vi.spyOn(api, "preparePlayback").mockResolvedValue(undefined);
    vi.spyOn(api, "cutPlaybackFile").mockRejectedValue(new Error("Still streaming"));
    vi.spyOn(api, "sourceCaches").mockResolvedValue({ caches: [] });
    vi.spyOn(api, "recordEditReview").mockResolvedValue(undefined);
    vi.spyOn(api, "settings").mockResolvedValue({ settings: db.settings, transcriptionAvailable: true });
    vi.spyOn(api, "skills").mockResolvedValue({ skills: [] });
    vi.spyOn(api, "waveform").mockImplementation(async (mediaId, from, to) => ({ mediaId, from, to, peaks: [0.2, 0.8] }));
    vi.spyOn(api, "cutReview").mockResolvedValue({ review: null });
    vi.spyOn(api, "retakes").mockResolvedValue({ groups: [] } as never);
    vi.spyOn(api, "threadEdits").mockImplementation(async (_projectId, id) => ({
      version: project.head!,
      edits: id === threadId ? [
        { changeId: change.id, spot: 0, label: "B-roll of the launch", range: { start: 5, end: 8 }, previous: [], marker: true, check: "Add footage of the launch." },
        { changeId: change.id, spot: 1, label: "Opening title", range: { start: 12, end: 15 }, kind: "graphic", previous: [] },
      ] : [],
    }));

    await act(async () => root.render(<MemoryRouter><SimpleWorkspace /></MemoryRouter>));
    await act(async () => {});

    const queueRow = (words: string) => [...container.querySelectorAll<HTMLElement>('[aria-label="Queued requests"] .queue-row')]
      .find(r => r.querySelector(".queue-text")?.textContent === words);
    const draft = () => useUiStore.getState().agentDraft;
    expect(draft()).toBe("");

    // Working auto-opens for the card actions and lets the editor remove each without touching the draft.
    // The typed request is there too, first, as it is about the whole video.
    const working = [...container.querySelectorAll<HTMLLIElement>('.review-sec-body[aria-label="Working"] ol > li')];
    expect(working[0]!.textContent).toContain("Lower the music.");
    const workingRows = working.slice(1);
    expect(workingRows.map(li => li.querySelector(".simple-edit-words")?.firstChild?.textContent)).toEqual(["B-roll of the launch", "Opening title"]);
    await act(async () => workingRows[0]!.querySelector<HTMLButtonElement>(".simple-stop")!.click());
    await act(async () => {});
    expect(cancelTask).toHaveBeenLastCalledWith("task_add", true);
    expect(draft()).toBe("");
    await act(async () => workingRows[1]!.querySelector<HTMLButtonElement>(".simple-stop")!.click());
    await act(async () => {});
    expect(cancelTask).toHaveBeenLastCalledWith("task_reject", true);
    expect(draft()).toBe("");

    // Opening the typed request's conversation shows its queued bubble (and never card actions), with a pencil and × that restores words to its empty draft.
    await act(async () => working[0]!.querySelector<HTMLButtonElement>("button.simple-edit")!.click());
    await act(async () => {});
    expect([!!queueRow(ADD_MESSAGE), !!queueRow(REJECT_MESSAGE), !!queueRow("Lower the music.")]).toEqual([false, false, true]);
    expect(queueRow("Lower the music.")!.querySelector(".queue-reword")).not.toBeNull();
    let finish!: () => void;
    cancelTask.mockReturnValueOnce(new Promise<void>(resolve => { finish = resolve; }));
    const { draftOwner, openDraft, setAgentDraft } = useUiStore.getState();
    const focus = vi.spyOn(useUiStore.getState(), "focusComposer");
    await act(async () => queueRow("Lower the music.")!.querySelector<HTMLButtonElement>(".queue-remove")!.click());
    expect(cancelTask).toHaveBeenLastCalledWith("task_typed", true);
    await act(async () => {
      if (where === "another project") openDraft("prj_other");
      if (where === "another conversation") openDraft(PRJ, "conversation/other");
      if (where === "new words") setAgentDraft("Leave these words alone.");
    });
    await act(async () => finish());
    if (where !== "same box") expect(focus).not.toHaveBeenCalled();
    if (where === "another project" || where === "another conversation") {
      expect(draft()).toBe("");
      expect(useUiStore.getState().savedDrafts[draftOwner!]?.agentDraft).toBe("Lower the music.");
    } else {
      expect(draft()).toBe(where === "new words" ? "Leave these words alone." : "Lower the music.");
    }
  });

  /** One request of the editor's waiting behind the one Scarlet is on. Taken out, it is gone from the project before the engine's answer lands. */
  async function showWaiting() {
    const db = buildDb();
    const project = db.projects.find(p => p.id === PRJ)!;
    const request = (id: string, state: "running" | "queued", words: string) => Task.parse({
      id, projectId: PRJ, kind: "edit", agent: "claude", instruction: words, state, createdBy: { type: "human", name: "Editor" }, changeIds: [],
      createdAt: "2026-12-03T10:01:00.000Z", context: { message: words }, startedAt: state === "running" ? "2026-12-03T10:01:05.000Z" : undefined,
    });
    useProjectStore.setState({ current: {
      id: PRJ, project, timeline: db.timelines[project.head!]!, media: project.media, changes: [], notes: [], renders: db.renders,
      tasks: [request("task_running", "running", "Add scrolling text"), request("task_typed", "queued", "Lower the music.")],
      taskEvents: {}, versions: db.versions[PRJ]!,
      fullRenderKeys: { context: fullRenderContext(project), preview: db.renders.find(r => r.kind === "full")!.key, delivery: "current-delivery" },
    }, status: "ready", load: vi.fn(), refreshHead: vi.fn(), loadTaskEvents: vi.fn().mockResolvedValue(undefined) });
    let land!: () => void;
    const landed = new Promise<void>(resolve => { land = resolve; });
    const becomes = (over: Partial<Task>) => useProjectStore.setState(({ current }) => ({ current: { ...current!,
      tasks: current!.tasks.map(t => t.id === "task_typed" ? { ...t, ...over } : t) } }));
    const cancelTask = vi.fn(async () => { becomes({ state: "cancelled" }); await landed; });
    useProjectStore.setState({ cancelTask });
    vi.spyOn(api, "renders").mockResolvedValue({ renders: [] });
    vi.spyOn(api, "preparePlayback").mockResolvedValue(undefined);
    vi.spyOn(api, "cutPlaybackFile").mockRejectedValue(new Error("Still streaming"));
    vi.spyOn(api, "sourceCaches").mockResolvedValue({ caches: [] });
    vi.spyOn(api, "settings").mockResolvedValue({ settings: db.settings, transcriptionAvailable: true });
    vi.spyOn(api, "skills").mockResolvedValue({ skills: [] });
    vi.spyOn(api, "waveform").mockImplementation(async (mediaId, from, to) => ({ mediaId, from, to, peaks: [0.2, 0.8] }));
    vi.spyOn(api, "threadEdits").mockResolvedValue({ version: project.head!, edits: [] });
    await act(async () => root.render(<MemoryRouter><SimpleWorkspace /></MemoryRouter>));
    await act(async () => {});
    const row = [...container.querySelectorAll<HTMLLIElement>('.review-sec-body[aria-label="Working"] ol > li')]
      .find(li => li.textContent?.includes("Lower the music."))!;
    const press = async (button: string, within: ParentNode = row) => {
      await act(async () => within.querySelector<HTMLButtonElement>(button)!.click());
      await act(async () => {});
    };
    return { press, cancelTask, becomes, answer: () => act(async () => land()),
      box: () => container.querySelector<HTMLTextAreaElement>(".composer-input textarea")! };
  }

  it.each(["Remove in Working", "the × in its conversation"])("hands a waiting request's words to the box left on the page (%s)", async how => {
    const { press, cancelTask, answer, box } = await showWaiting();
    if (how === "Remove in Working") await press(".simple-stop");
    else {
      await press("button.simple-edit");
      await press('[data-queued="task_typed"] .queue-remove', container);
    }
    expect(cancelTask).toHaveBeenCalledExactlyOnceWith("task_typed", true);
    // The conversation held nothing but this request, so it closes as the request goes.
    expect(container.querySelector('[data-queued="task_typed"]')).toBeNull();
    await answer();
    expect(box().value).toBe("Lower the music.");
    expect(document.activeElement).toBe(box());
    expect(useUiStore.getState().draftOwner).toBe(JSON.stringify([PRJ, null]));
  });

  it.each(["words typed since", "it had already begun"])("only removes a waiting request from Working (%s)", async why => {
    const { press, cancelTask, becomes, answer, box } = await showWaiting();
    // The page hadn't heard yet that Scarlet began this request, and finished it.
    if (why === "it had already begun") cancelTask.mockImplementationOnce(async () => becomes({ state: "done", startedAt: "2026-12-03T10:02:00.000Z" }));
    await press(".simple-stop");
    expect(cancelTask).toHaveBeenCalledExactlyOnceWith("task_typed", true);
    if (why === "words typed since") await act(async () => useUiStore.getState().setAgentDraft("Leave these words alone."));
    await answer();
    expect(box().value).toBe(why === "words typed since" ? "Leave these words alone." : "");
    expect(useUiStore.getState().savedDrafts).toEqual({});
  });

  it("lists every request in Working: the whole-video one at work, the ones waiting behind it in order, and one that has saved and carries on", async () => {
    const db = buildDb();
    const project = db.projects.find(p => p.id === PRJ)!;
    const request = (id: string, state: "running" | "queued", minute: number, words: string, context = {}, changeIds: string[] = []) => Task.parse({
      id, projectId: PRJ, kind: "edit", agent: "claude", instruction: words, state, createdBy: { type: "human", name: "Editor" },
      changeIds, createdAt: `2026-12-03T10:0${minute}:00.000Z`, context: { message: words, ...context },
      startedAt: state === "running" ? `2026-12-03T10:0${minute}:05.000Z` : undefined,
    });
    const data: ProjectData = {
      id: PRJ, project: { ...project, editingPaused: false }, timeline: db.timelines[project.head!]!, media: project.media, changes: [], notes: [], renders: db.renders,
      tasks: [
        request("task_second", "queued", 3, "1:27 make the screenshots bigger everywhere"),
        request("task_first", "queued", 2, "Make the slide-outs smoother"),
        request("task_all", "running", 1, "Add scrolling text to every graphic"),
        request("task_saved", "running", 4, "Cut this", { time: 6, version: project.head! }, ["chg_gone"]),
      ],
      taskEvents: {}, versions: db.versions[PRJ]!,
      fullRenderKeys: { context: fullRenderContext(project), preview: db.renders.find(r => r.kind === "full")!.key, delivery: "current-delivery" },
    };
    useProjectStore.setState({ current: data, status: "ready", load: vi.fn(), refreshHead: vi.fn(), loadTaskEvents: vi.fn().mockResolvedValue(undefined) });
    vi.spyOn(api, "renders").mockResolvedValue({ renders: [] });
    vi.spyOn(api, "preparePlayback").mockResolvedValue(undefined);
    vi.spyOn(api, "cutPlaybackFile").mockRejectedValue(new Error("Still streaming"));
    vi.spyOn(api, "sourceCaches").mockResolvedValue({ caches: [] });
    vi.spyOn(api, "settings").mockResolvedValue({ settings: db.settings, transcriptionAvailable: true });
    vi.spyOn(api, "skills").mockResolvedValue({ skills: [] });
    vi.spyOn(api, "waveform").mockImplementation(async (mediaId, from, to) => ({ mediaId, from, to, peaks: [0.2, 0.8] }));
    vi.spyOn(api, "threadEdits").mockResolvedValue({ version: project.head!, edits: [] });

    await act(async () => root.render(<MemoryRouter><SimpleWorkspace /></MemoryRouter>));
    await act(async () => {});

    const rows = () => [...container.querySelectorAll<HTMLButtonElement>('.review-sec-body[aria-label="Working"] ol > li > button')];
    expect([...container.querySelectorAll(".review-sec")].map(b => b.textContent)).toContain("Working4");
    expect(rows().map(r => r.querySelector(".simple-edit-words")?.firstChild?.textContent)).toEqual([
      "Add scrolling text to every graphic",
      "Make the slide-outs smoother",
      "1:27 make the screenshots bigger everywhere",
      "Cut this",
    ]);
    expect(rows().map(r => r.querySelector(".review-work-step")?.textContent)).toEqual(["Working on your edit", "After the current edit", "After the current edit", "Working on your edit"]);
    expect(rows().map(r => !!r.querySelector(".review-work-elapsed-time")?.textContent)).toEqual([true, false, false, true]);
    // A press opens the request's conversation: its block while Scarlet is on it, its bubble while it waits.
    await act(async () => rows()[0]!.click());
    expect(container.querySelector('#conversation-panel [data-run="task_all"]')).not.toBeNull();
    await act(async () => container.querySelector<HTMLButtonElement>(".simple-header .conversation-back")!.click());
    await act(async () => rows()[1]!.click());
    expect(container.querySelector('#conversation-panel [data-queued="task_first"]')).not.toBeNull();
  });
});
