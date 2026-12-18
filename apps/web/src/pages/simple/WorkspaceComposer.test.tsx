// @vitest-environment happy-dom
import { act, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { buildDb, PRJ } from "../../lib/mock/fixtures";
import { api } from "../../lib/client";
import { flushAppLog, startAppLog, stopAppLog } from "../../lib/appLog";
import { startUiLog, stopUiLog } from "../../lib/uiLog";
import * as markedFrame from "../../lib/markedFrame";
import { buildThreads } from "../../lib/threads";
import { useAttachmentsStore, type PendingAttachment } from "../../stores/attachments";
import { useHostsStore } from "../../stores/hosts";
import { usePictureMarksStore } from "../../stores/pictureMarks";
import { usePlayerStore } from "../../stores/player";
import { useProjectStore, type ProjectData } from "../../stores/project";
import { insertInDraft, markedRangeOf, useUiStore, withMarkedRange, type MarkedRange } from "../../stores/ui";
import * as mic from "../../components/agent/MicButton";
import { Composer } from "../../components/agent/Composer";
import { usePromptSuggestion, WorkspaceComposer } from "./WorkspaceComposer";
import { ConversationPanel } from "./Conversations";

const stores = [useProjectStore.getState(), useUiStore.getState(), usePlayerStore.getState(), useHostsStore.getState()] as const;
const db = buildDb();
const project = db.projects.find(p => p.id === PRJ)!;
const current: ProjectData = { id: PRJ, project, timeline: db.timelines[project.head!]!,
  media: project.media, notes: db.notes, changes: db.changes, tasks: db.tasks, taskEvents: db.taskEvents, renders: db.renders,
  versions: db.versions[PRJ]! };
let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  useProjectStore.setState({ current });
  usePlayerStore.setState({ time: 3.5, playing: false });
  useHostsStore.setState({ hosts: db.hosts });
  useUiStore.setState({ agentDraft: "", agentContext: null });
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  useProjectStore.setState(stores[0], true);
  useUiStore.setState(stores[1], true);
  usePlayerStore.setState(stores[2], true);
  useHostsStore.setState(stores[3], true);
  useAttachmentsStore.setState({ byProject: {} });
  usePictureMarksStore.setState({ marking: null, byProject: {} });
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
const show = (props: Partial<ComponentProps<typeof Composer>> = {}) => act(async () => root.render(
  <MemoryRouter><Composer {...props} /></MemoryRouter>,
));

const suggestion = "Tighten the pause before the last answer.";
const answered = { ...db.tasks.find(t => t.id === "task_done")!, promptSuggestion: suggestion };
function PromptBox({ tasks, ...props }: { tasks: ProjectData["tasks"] } & ComponentProps<typeof Composer>) {
  const promptSuggestion = usePromptSuggestion(tasks, true);
  return <Composer {...props} promptSuggestion={promptSuggestion} />;
}
const prompts = (tasks: ProjectData["tasks"] = [answered], props: ComponentProps<typeof Composer> = {}) =>
  act(async () => root.render(<MemoryRouter><PromptBox tasks={tasks} {...props} /></MemoryRouter>));
const field = () => container.querySelector<HTMLTextAreaElement>(".composer-input textarea")!;
async function press(key: string, init?: KeyboardEventInit) {
  const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init });
  await act(async () => { field().dispatchEvent(event); });
  return event.defaultPrevented;
}

it("explains the transfer as the editor types and confirms a queued request only after sending", async () => {
  const createTask = vi.fn().mockResolvedValue({ ...answered, state: "queued" });
  useProjectStore.setState({ createTask });
  const notice = () => container.querySelector('.composer-box [role="status"]')?.textContent;
  await show({ transfer: "pending" });
  expect(notice()).toBeUndefined();
  await act(() => useUiStore.getState().setAgentDraft("Tighten the interview"));
  expect(notice()).toBe("Send now. Scarlet will start after the transfer finishes.");
  expect(createTask).not.toHaveBeenCalled();
  await show();
  expect(notice()).toBeUndefined();
  expect(field().value).toBe("Tighten the interview");
  await show({ transfer: "pending" });
  await press("Enter");
  expect(createTask).toHaveBeenCalledOnce();
  expect(field().value).toBe("");
  expect(notice()).toBeUndefined();
  await show({ transfer: "queued" });
  expect(notice()).toBe("Request queued until the transfer finishes.");
  await show();
  expect(notice()).toBeUndefined();
});

it("keeps transfer notices out of notes, answers, revisions and queued rewrites", async () => {
  useUiStore.setState({ agentDraft: "Leave it in" });
  const notice = () => container.querySelector(".composer-transfer");
  await show({ transfer: "queued", notes: { mediaId: "video", name: "Interview", onEditInstead: vi.fn() } });
  expect(notice()).toBeNull();
  await show({ transfer: "queued", thread: buildThreads(current).find(t => t.question) });
  expect(notice()).toBeNull();
  await show({ transfer: "queued", selectedEdit: { changeId: "edit", time: 1, clipIds: [] } });
  expect(notice()).toBeNull();
  await show({ transfer: "queued", rewording: { id: "queued", text: "New words", onChange: vi.fn(), onSave: vi.fn(), onCancel: vi.fn() } });
  expect(notice()).toBeNull();
});

it("offers just the latest reply when enabled and makes Tab an editable draft, never a send", async () => {
  const createTask = vi.fn().mockResolvedValue(answered);
  useProjectStore.setState({ createTask });
  await prompts();
  expect(field()?.placeholder).not.toBe(suggestion);
  await act(() => useUiStore.setState({ promptSuggestions: true }));
  expect(field().placeholder).toBe(suggestion);
  expect(container.querySelector('button[aria-label="Use suggested prompt"]')).toBeNull();
  expect(field().value).toBe("");
  expect(useUiStore.getState().agentDraft).toBe("");
  expect(container.querySelector<HTMLButtonElement>(".composer-send")?.disabled).toBe(true);
  await act(() => field().focus());
  await press("Enter");
  expect(await press("Tab", { shiftKey: true })).toBe(false);
  expect(await press("Tab", { isComposing: true })).toBe(false);
  await press("Tab", { repeat: true });
  expect(field().value).toBe("");
  expect(await press("Tab")).toBe(true);
  expect(field().value).toBe(suggestion);
  expect(field().selectionStart).toBe(suggestion.length);
  expect(document.activeElement).toBe(field());
  expect(field()?.placeholder).not.toBe(suggestion);
  expect(createTask).not.toHaveBeenCalled();
  await act(() => useUiStore.getState().setAgentDraft("Tighten just the last pause."));
  await press("Enter");
  expect(createTask).toHaveBeenCalledWith(PRJ, expect.objectContaining({ instruction: "Tighten just the last pause." }));
  expect(field()?.placeholder).not.toBe(suggestion);
});

it("keeps suggested words out of the app log when the editor clicks the box or presses a key", async () => {
  useUiStore.setState({ promptSuggestions: true });
  await prompts();
  const lines: string[] = [];
  startAppLog(batch => { lines.push(...batch); });
  startUiLog();
  try {
    await act(() => field().click());
    await press("Tab");
    flushAppLog();
    expect(lines.join("\n")).toContain('key=Tab in="Message box"');
    expect(lines.join("\n")).not.toContain(suggestion);
  } finally {
    stopUiLog();
    stopAppLog();
  }
});

it("dismisses a suggestion before closing the conversation and accepts a new one with Tab", async () => {
  useUiStore.setState({ promptSuggestions: true });
  const thread = buildThreads(current).find(t => !t.question)!;
  const close = vi.fn();
  const render = (id: string) => act(async () => root.render(<MemoryRouter>
    <ConversationPanel thread={thread} close={close}>
      <PromptBox tasks={[{ ...answered, id }]} conversation thread={thread} />
    </ConversationPanel>
  </MemoryRouter>));
  await render("first");
  await act(() => field().focus());
  await press("Escape");
  expect(close).not.toHaveBeenCalled();
  expect(document.activeElement).toBe(field());
  expect(field()?.placeholder).not.toBe(suggestion);
  expect(await press("Tab")).toBe(false);
  // Esc that only puts away an input method's suggestions leaves the conversation open.
  await press("Escape", { keyCode: 229 });
  expect(close).not.toHaveBeenCalled();
  await press("Escape");
  expect(close).toHaveBeenCalledOnce();
  await act(() => root.render(null));
  await render("first");
  expect(field()?.placeholder).not.toBe(suggestion);
  await render("second");
  await act(() => field().focus());
  expect(await press("Tab")).toBe(true);
  expect(field().value).toBe(suggestion);
  expect(useUiStore.getState().agentContext).toBe("whole");
});

it("leaves the editor's words alone, including when a reply arrives during typing", async () => {
  useUiStore.setState({ promptSuggestions: true });
  await prompts();
  await act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field(), "My own edit");
    field().dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(field()?.placeholder).not.toBe(suggestion);
  await prompts([{ ...answered, id: "next" }]);
  expect(field().value).toBe("My own edit");
  await act(() => useUiStore.getState().setAgentDraft(""));
  expect(field()?.placeholder).not.toBe(suggestion);
  await prompts();
  expect(field()?.placeholder).not.toBe(suggestion);
});

it("never falls back to an old suggestion or interrupts an active request, including queued work", async () => {
  useUiStore.setState({ promptSuggestions: true });
  const newer = { ...answered, id: "newer", createdAt: answered.finishedAt, promptSuggestion: undefined };
  for (const state of ["done", "failed", "cancelled", "queued", "running", "waiting_for_user"] as const) {
    await prompts([{ ...newer, state }, answered]);
    expect(field()?.placeholder).not.toBe(suggestion);
  }
  await prompts([{ ...answered, state: "running" }, { ...newer, promptSuggestion: suggestion }]);
  expect(field()?.placeholder).not.toBe(suggestion);
  await prompts([answered, { ...newer, kind: "learning_check", state: "running" }]);
  expect(field().placeholder).toBe(suggestion);
  await act(() => useUiStore.setState({ promptSuggestions: false }));
  expect(field()?.placeholder).not.toBe(suggestion);
});

it("keeps suggestions out of notes, questions, queued rewrites, attachments, dictation and selected moments", async () => {
  useUiStore.setState({ promptSuggestions: true });
  let microphone!: ComponentProps<typeof mic.MicButton>;
  vi.spyOn(mic, "MicButton").mockImplementation(props => { microphone = props; return <></>; });
  await prompts([answered], { notes: { mediaId: "video", name: "Interview", onEditInstead: vi.fn() } });
  expect(field()?.placeholder).not.toBe(suggestion);
  await prompts([answered], { thread: buildThreads(current).find(t => t.question), targetTag: "Answer" });
  expect(field()?.placeholder).not.toBe(suggestion);
  await prompts([answered], { rewording: { id: "queued", text: "", onChange: vi.fn(), onSave: vi.fn(), onCancel: vi.fn() } });
  expect(field()?.placeholder).not.toBe(suggestion);
  await prompts();
  await act(() => useAttachmentsStore.setState({ mediaByProject: { [PRJ]: [project.media[0]!.id] } }));
  expect(field()?.placeholder).not.toBe(suggestion);
  await act(() => useAttachmentsStore.setState({ mediaByProject: {} }));
  await act(() => useUiStore.getState().setAgentContext({ time: 2, clipIds: [] }));
  expect(field()?.placeholder).not.toBe(suggestion);
  await act(() => useUiStore.getState().setAgentContext(null));
  expect(field().placeholder).toBe(suggestion);
  await act(() => microphone.onRecording?.(true));
  expect(field()?.placeholder).not.toBe(suggestion);
  await act(() => microphone.onRecording?.(false));
  expect(field()?.placeholder).not.toBe(suggestion);
});

const marked: MarkedRange = { start: 42, end: 51, version: project.head!, clipIds: [] };
/** What the workspace does with a stretch marked on the ruler: it aims the box, then writes its times, in one go. */
const markRange = () => act(async () => {
  const box = useUiStore.getState();
  box.setAgentContext(withMarkedRange(box.agentContext, marked));
  insertInDraft("0:42 – 0:51");
});

const timelineLabel = () => container.querySelector(".composer-actions .composer-timeline-label, .composer-actions .composer-aim-name")?.textContent;

it("shows the draft’s timeline target, keeps it while browsing and clears it without changing the words", async () => {
  const version = project.head!;
  await act(async () => root.render(<MemoryRouter><WorkspaceComposer newEdit playerVersion={version} /></MemoryRouter>));
  expect(timelineLabel()).toBe("Whole video");
  expect(container.querySelector(".composer-attach")).not.toBeNull();
  await act(() => useUiStore.setState({ agentDraft: "Punch in here", agentContext: { time: 3.5, clipIds: [], version } }));
  expect(timelineLabel()).toBe("At 0:03");
  await act(() => usePlayerStore.setState({ time: 12 }));
  expect(timelineLabel()).toBe("At 0:03");
  await act(() => container.querySelector<HTMLButtonElement>(".composer-actions .composer-aim-clear")!.click());
  expect(timelineLabel()).toBe("Whole video");
  expect(field().value).toBe("Punch in here");
  await act(() => useUiStore.getState().setAgentContext({ time: 1.12, end: 1.32, version, clipIds: [] }));
  expect(timelineLabel()).toBe("Range 0:01.120 – 0:01.320");
  await act(() => container.querySelector<HTMLButtonElement>(".composer-actions .composer-aim-clear")!.click());
  expect(timelineLabel()).toBe("Whole video");
  expect(field().value).toBe("Punch in here");
});

it("keeps an empty draft's frame when the player shows that same moment before a cut", async () => {
  const version = project.head!;
  const toView = (t: number) => t + 2;
  const clock = { duration: 120, segments: [], toView, toDisplay: (t: number) => t - 2, sample: (t: number) => ({ time: t - 2 }) };
  await act(async () => root.render(<MemoryRouter><WorkspaceComposer newEdit playerVersion="before" pointComparison={{ version, clock }} /></MemoryRouter>));
  await act(() => useUiStore.getState().setAgentContext({ time: 1.5, clipIds: [], version }));
  expect(timelineLabel()).toBe("At 0:01");
  await act(() => usePlayerStore.setState({ time: 5 }));
  expect(timelineLabel()).toBe("Whole video");
});

it("uses the attached time and the ruler’s displayed range even when they’re in the text", async () => {
  await show({ messageClock: { version: project.head!, timeline: current.timeline, duration: 120, seek: vi.fn() } });
  await act(() => useUiStore.getState().setAgentDraft("At 0:08 punch in"));
  expect(timelineLabel()).toBe("At 0:08");
  const range = { ...marked, display: { words: "0:34 – 0:43", precise: "0:34.400 – 0:43.400" } };
  await act(() => useUiStore.setState({ agentDraft: "Cut 0:34 – 0:43", agentContext: withMarkedRange(null, range) }));
  expect(timelineLabel()).toBe("Range 0:34 – 0:43");
  await act(() => container.querySelector<HTMLButtonElement>(".composer-actions .composer-aim-time")!.click());
  expect(timelineLabel()).toBe("Range 0:34.400 – 0:43.400");
  await act(() => useUiStore.getState().setAgentDraft("Cut the opening"));
  expect(timelineLabel()).toBe("Whole video");
});

it("never labels a specific revision, note, answer, conversation or queue change as the whole video", async () => {
  const thread = buildThreads(current).find(t => t.question)!;
  await show({ targetTag: "Cut at 0:08", thread });
  expect(timelineLabel()).toBeUndefined();
  expect(container.querySelector(".composer-input > .composer-aim-line")?.textContent).toContain("Cut 0:08");
  await show({ notes: { mediaId: "video", name: "Interview", onEditInstead: vi.fn() } });
  expect(timelineLabel()).toBeUndefined();
  expect(container.querySelector(".composer-attach")).toBeNull();
  await show({ thread, targetTag: "Answer" });
  expect(timelineLabel()).toBeUndefined();
  await show({ thread, conversation: true });
  expect(timelineLabel()).toBeUndefined();
  await show({ rewording: { id: "queued", text: "New words", onChange: vi.fn(), onSave: vi.fn(), onCancel: vi.fn() } });
  expect(timelineLabel()).toBeUndefined();
  expect(container.querySelector(".composer-attach")).toBeNull();
});

it.each(["Answer", "Reply"])("keeps a stretch marked on the ruler while the box says %s", async tag => {
  const threads = buildThreads(current);
  const thread = tag === "Answer" ? threads.find(t => t.question)! : threads.find(t => !t.question)!;
  await show({ thread, targetTag: tag });
  await markRange();
  const box = useUiStore.getState();
  expect(box.agentDraft).toContain("0:42 – 0:51");
  expect(markedRangeOf(box.agentContext)).toEqual(marked);
});

it("still makes a reply about the whole request once words are typed with nothing aimed", async () => {
  const thread = buildThreads(current).find(t => !t.question)!;
  await show({ thread, targetTag: "Reply" });
  await act(async () => {
    const input = container.querySelector<HTMLTextAreaElement>(".composer-input textarea")!;
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(input, "Shorter");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(useUiStore.getState().agentContext).toBe("whole");
});

it("prevents Esc from bubbling unhandled when clearing a transcript range in an empty box and restores it on ⌘Z", async () => {
  useUiStore.getState().setAgentContext({ time: 12, end: 18, version: project.head!, clipIds: [] });
  await show();
  const input = container.querySelector<HTMLTextAreaElement>(".composer-input textarea")!;
  let prevented = false;
  const onWindowKey = (e: KeyboardEvent) => { if (e.key === "Escape") prevented = e.defaultPrevented; };
  window.addEventListener("keydown", onWindowKey);
  try {
    await act(async () => {
      input.focus();
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    expect(prevented).toBe(true);
    expect(useUiStore.getState().agentContext).toBeNull();
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "z", metaKey: true, bubbles: true, cancelable: true }));
    });
    expect(useUiStore.getState().agentContext).toMatchObject({ time: 12, end: 18 });
  } finally {
    window.removeEventListener("keydown", onWindowKey);
  }
});

it("refuses twenty attached files plus a marked frame before uploading the frame", async () => {
  const frameSpy = vi.spyOn(markedFrame, "markedFramePicture").mockResolvedValue(new Blob(["png"], { type: "image/png" }));
  const upload = vi.spyOn(api, "uploadAttachment");
  const createTask = vi.fn();
  useProjectStore.setState({ createTask });
  const twenty: PendingAttachment[] = Array.from({ length: 20 }, (_, i) => ({
    key: `k${i}`, name: `shot-${i}.png`, state: "ready",
    attachment: { id: `att_${i}`, name: `shot-${i}.png`, size: 10 },
  }));
  useAttachmentsStore.setState({ byProject: { [PRJ]: twenty } });
  usePictureMarksStore.setState({
    marking: null,
    byProject: { [PRJ]: { time: 7, version: project.head!, picture: "frame://7", marks: [{ kind: "box", box: { x: 0.1, y: 0.1, w: 0.2, h: 0.2 } }] } },
  });
  useUiStore.setState({ agentDraft: "Match these shots" });
  await show();
  const input = container.querySelector<HTMLTextAreaElement>(".composer-input textarea")!;
  await act(async () => {
    input.focus();
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
  });
  expect(frameSpy).not.toHaveBeenCalled();
  expect(upload).not.toHaveBeenCalled();
  expect(createTask).not.toHaveBeenCalled();
  expect(container.querySelector('[role="alert"]')?.textContent).toBe("A message can carry 20 files, the marked frame included. Remove one.");
});

it("always leaves dictated words in the box, after the draft and focused, and sends nothing until Enter", async () => {
  let micProps!: ComponentProps<typeof mic.MicButton>;
  vi.spyOn(mic, "MicButton").mockImplementation(props => { micProps = props; return <></>; });
  const createTask = vi.fn().mockResolvedValue(db.tasks[0]);
  useProjectStore.setState({ createTask });
  vi.spyOn(api, "speechToText").mockResolvedValue({ text: "Add a title at the start" });
  await show();
  const input = () => container.querySelector<HTMLTextAreaElement>(".composer-input textarea")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(input(), "Make it punchy.");
    input().dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => { micProps.onStart?.(); });
  await act(async () => { micProps.onResult({ blob: new Blob(["voice"]), seconds: 1, mimeType: "audio/mp4" }); });
  expect(input().value).toBe("Make it punchy. Add a title at the start");
  expect(document.activeElement).toBe(input());
  expect(input().selectionStart).toBe(input().value.length);
  expect(createTask).not.toHaveBeenCalled();
  await act(async () => {
    input().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
  });
  expect(createTask).toHaveBeenCalledWith(PRJ, expect.objectContaining({ instruction: "Make it punchy. Add a title at the start" }));
});

it("leaves focus where it is when a stretch's times change with stay, and still focuses the box without it", async () => {
  useUiStore.setState({ agentDraft: "0:04 – 0:09 " });
  await show();
  const field = container.querySelector<HTMLTextAreaElement>(".composer-input textarea")!;
  const handle = document.createElement("button");
  container.append(handle);
  handle.focus();
  expect(document.activeElement).toBe(handle);
  await act(async () => insertInDraft("0:04 – 0:10", "0:04 – 0:09", true));
  expect([useUiStore.getState().agentDraft, document.activeElement === handle]).toEqual(["0:04 – 0:10 ", true]);
  // Without stay, replacing a stretch still puts the cursor in the message box.
  await act(async () => insertInDraft("0:04 – 0:11", "0:04 – 0:10"));
  expect([useUiStore.getState().agentDraft, document.activeElement === field]).toEqual(["0:04 – 0:11 ", true]);
});
