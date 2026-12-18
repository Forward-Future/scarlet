// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Learning, ShotOffer, Task, ThreadEdit } from "@scarlet/shared";
import { buildDb, PRJ } from "../../lib/mock/fixtures";
import { LINGER_MS } from "../../lib/reviewTabs";
import { useProjectStore, type ProjectData } from "../../stores/project";
import { useSkillsStore } from "../../stores/skills";
import { FromNowOn, fromNowOnItems } from "./FromNowOn";
import { RailStore, type RailRow } from "./railStore";

const oldProject = useProjectStore.getState(), oldSkills = useSkillsStore.getState();
let root: Root, container: HTMLDivElement, current: ProjectData;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  const db = buildDb(), project = db.projects.find(p => p.id === PRJ)!;
  current = { id: PRJ, project, timeline: db.timelines[project.head!]!, media: project.media, notes: [], changes: [], tasks: [], taskEvents: {}, renders: [], versions: [] };
  useProjectStore.setState({ current });
  useSkillsStore.setState({ skills: [{ ...db.skills[0]!, id: "skl_mine", name: "matt-talking-head", enabled: true }], status: "ready", error: null });
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  useProjectStore.setState(oldProject, true);
  useSkillsStore.setState(oldSkills, true);
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const at = (minute: number) => `2026-12-14T10:${String(minute).padStart(2, "0")}:00.000Z`;
const offer = (id: string, over: Partial<ShotOffer> = {}): ShotOffer => ({
  id, name: "Me beside a card", when: "a post beside me while I talk about it", version: "ver_3", from: 6, to: 16, at: 11, state: "offered", createdAt: at(5), ...over,
});
const request = (id: string, over: Partial<Task> = {}): Task => ({
  id, projectId: PRJ, kind: "edit", agent: "claude", instruction: "move me over to the left more", context: { version: "ver_3", clipIds: [] }, state: "done",
  createdBy: { type: "user", id: "usr_editor", name: "Demo Editor" }, changeIds: ["chg"], question: null, summary: null, createdAt: at(0), ...over,
} as Task);
const rule = (id: string, over: Partial<Learning> = {}): Learning => ({
  id, projectId: PRJ, rule: "Leave open space beside my head.", said: "too close to my head", taskId: "tsk", skillId: "skl_mine", state: "suggested", createdAt: at(5), ...over,
});
const row = (over: Partial<RailRow> = {}, edit: Partial<Omit<ThreadEdit, "at">> = {}): RailRow => ({
  key: "chg/0", threadId: "t1", threadOrder: 0, at: 6, displayAt: 6, place: "you", label: "More space beside you", rawLabel: "More space beside you", editKind: "graphic",
  stretch: { start: 6, end: 20 }, combinable: true, value: "Graphic", needs: true, asks: false, isAskingCurrent: false, pending: false, busy: false, revised: false,
  decided: false, rejected: false, skipped: false, countsAsNeed: true, hasNeedNest: false, on: false, version: 0, logControl: "open-edit", logLabel: "Edit",
  members: [{ threadId: "t1", edit: { changeId: "chg", spot: 0, label: "More space beside you", range: { start: 6, end: 20 }, previous: [], kind: "graphic", ...edit } }],
  nests: [], open: vi.fn(), ...over,
});

const show = (over: Partial<Parameters<typeof FromNowOn>[0]> = {}) => act(async () => root.render(<div data-workspace=""><FromNowOn projectId={PRJ} {...over} /></div>));
const put = (over: Partial<ProjectData>) => act(async () => { current = { ...current, ...over }; useProjectStore.setState({ current }); });
const question = () => container.querySelector(".from-now-on-ask > span")?.textContent;
const button = (label: string) => [...container.querySelectorAll("button")].find(b => b.textContent === label);
const press = (label: string) => act(async () => button(label)!.click());

it("asks about what finished requests left, the latest first, and nothing a request is still working on", () => {
  const tasks = [
    request("tsk_early", { shotOffers: [offer("shot_early", { createdAt: at(1) }), offer("shot_no", { state: "declined" }), offer("shot_yes", { state: "saved" })] }),
    request("tsk_late", { shotOffers: [offer("shot_late", { createdAt: at(9) })] }),
    request("tsk_working", { state: "running", shotOffers: [offer("shot_working", { createdAt: at(10) })] }),
    // Picked up again after a pause: what the first attempt settled waits for the one at work.
    request("tsk_paused", { state: "done", shotOffers: [offer("shot_paused", { createdAt: at(11) })] }),
    request("tsk_again", { state: "running", createdAt: at(12), resumeRootId: "tsk_paused" }),
    request("tsk_stopped", { state: "cancelled", shotOffers: [offer("shot_stopped")] }),
  ];
  const learnings = [rule("lrn_mid", { taskId: "tsk_early", createdAt: at(4) }), rule("lrn_working", { taskId: "tsk_working" }), rule("lrn_no", { taskId: "tsk_early", state: "declined" }),
    // Its request has gone from this list: the rule still waits.
    rule("lrn_alone", { taskId: "tsk_gone", createdAt: at(2) })];
  expect(fromNowOnItems(tasks, learnings).map(i => i.id)).toEqual(["shot_late", "lrn_mid", "lrn_alone", "shot_early"]);
  expect(fromNowOnItems([], undefined)).toEqual([]);
});

it("asks once the edit it came from has been let stand: not while it waits, is with Scarlet, or was rejected", async () => {
  const rail = new RailStore();
  const list = (r: RailRow) => act(async () => { rail.report("t1", { threadOrder: 0, listLoaded: true, rows: [r] }); });
  await put({ tasks: [request("tsk", { shotOffers: [offer("shot")] })] });
  await list(row());
  await show({ rail });
  expect(question()).toBeUndefined();
  // A revision in flight.
  await list(row({ place: "working", needs: false, busy: true, pending: true }));
  expect(question()).toBeUndefined();
  await list(row({ place: "done", needs: false, decided: true, rejected: true, decision: "Rejected" }));
  expect(question()).toBeUndefined();
  // Kept.
  await list(row({ place: "done", needs: false, decided: true, decision: "Kept" }));
  expect(question()).toBe("Use this shot from now on?");
  // An edit applied without needing a look isn't waited for.
  await list(row({ place: "optional", needs: false, countsAsNeed: false }));
  expect(question()).toBe("Use this shot from now on?");
});

it("is held only by the edit at the shot's place, a revised version of it included", async () => {
  const rail = new RailStore();
  const list = (r: RailRow) => act(async () => { rail.report("t1", { threadOrder: 0, listLoaded: true, rows: [r] }); });
  await put({ tasks: [request("tsk", { changeIds: ["chg_all"], shotOffers: [offer("shot")] })] });
  // Another edit of the same request, elsewhere in the video.
  await list(row({ stretch: { start: 90, end: 98 } }, { changeId: "chg_all" }));
  await show({ rail });
  expect(question()).toBe("Use this shot from now on?");
  await list(row({}, { changeId: "chg_new", previous: [{ changeId: "chg_all", spot: 0 }] }));
  expect(question()).toBeUndefined();
  // Saved without naming the version it replaces, it still waits for the edit it was sent about.
  await list(row());
  expect(question()).toBe("Use this shot from now on?");
  await put({ tasks: [request("tsk", { changeIds: ["chg_all"], context: { version: "ver_3", clipIds: [], changeId: "chg", editIndex: 0 }, shotOffers: [offer("shot")] })] });
  expect(question()).toBeUndefined();
});

it("holds a rule for the edit it was said about, and one about the whole video for none", async () => {
  const rail = new RailStore();
  await act(async () => { rail.report("t1", { threadOrder: 0, listLoaded: true, rows: [row()] }); });
  await put({ tasks: [request("tsk")], learnings: [rule("lrn")] });
  await show({ rail });
  expect(question()).toBe("Do this from now on?");
  await put({ tasks: [request("tsk", { context: { version: "ver_3", clipIds: [], changeId: "chg", editIndex: 0 } })] });
  expect(question()).toBeUndefined();
});

it("keeps a shot on Yes: the question stays until it has gone through, says where it went, then asks the next", async () => {
  let done!: () => void;
  const answerShotOffer = vi.fn(async (taskId: string, offerId: string) => {
    // The engine's word that it was answered arrives before its reply does.
    await put({ tasks: current.tasks.map(t => t.id === taskId ? { ...t, shotOffers: t.shotOffers!.map(o => o.id === offerId ? { ...o, state: "saved" as const } : o) } : t) });
    await new Promise<void>(resolve => { done = resolve; });
    // Another shot has the name already, so it is kept under the next one.
    return request("tsk", { shotOffers: [offer("shot", { name: "Me beside a card 2", state: "saved" })] });
  });
  await put({ tasks: [request("tsk", { shotOffers: [offer("shot")] }), request("tsk_b")], learnings: [rule("lrn", { taskId: "tsk_b", createdAt: at(1) })] });
  useProjectStore.setState({ answerShotOffer });
  await show();
  expect(container.querySelector(".from-now-on")!.textContent).toBe("Use this shot from now on?1 of 2A post beside me while I talk about itYesNo");
  expect(container.querySelector("img")!.getAttribute("src")).toContain("shot");
  await press("Yes");
  expect(answerShotOffer).toHaveBeenCalledWith("tsk", "shot", true);
  expect(question()).toBe("Use this shot from now on?");
  expect([button("Yes")!.disabled, button("No")!.disabled]).toEqual([true, true]);
  await act(async () => done());
  expect(container.querySelector('[role="status"]')!.textContent).toBe("Saved as “Me beside a card 2”");
  expect(button("Yes")).toBeUndefined();
  await act(async () => vi.advanceTimersByTime(LINGER_MS));
  expect(container.querySelector(".from-now-on")!.textContent).toBe("Do this from now on?“Leave open space beside my head.”YesNo");
});

it("asks to update a shot by its name, and leaves nothing behind on No", async () => {
  const answerShotOffer = vi.fn(async (taskId: string) => { await put({ tasks: current.tasks.map(t => t.id === taskId ? { ...t, shotOffers: [] } : t) }); return undefined; });
  await put({ tasks: [request("tsk", { shotOffers: [offer("shot", { name: "Me beside a post", replaces: { id: "shot_old", name: "Me beside a card" } })] })] });
  useProjectStore.setState({ answerShotOffer });
  await show();
  expect(question()).toBe("Update “Me beside a card” to look like this?");
  await press("No");
  expect(answerShotOffer).toHaveBeenCalledWith("tsk", "shot", false);
  expect(container.querySelector(".from-now-on")).toBeNull();
});

it("says why an answer failed and takes it again", async () => {
  const answerShotOffer = vi.fn().mockRejectedValueOnce(new Error("Scarlet is offline.")).mockResolvedValue(undefined);
  await put({ tasks: [request("tsk", { shotOffers: [offer("shot")] })] });
  useProjectStore.setState({ answerShotOffer });
  await show();
  await press("Yes");
  expect(container.querySelector('[role="alert"]')!.textContent).toBe("Couldn’t save that. Scarlet is offline.");
  expect([question(), button("Yes")!.disabled]).toEqual(["Use this shot from now on?", false]);
  await press("Yes");
  expect(container.querySelector('[role="alert"]')).toBeNull();
  expect(container.querySelector('[role="status"]')!.textContent).toBe("Saved as “Me beside a card”");
});

it("turns a rule down on No, and opens Learnings at one with something to settle", async () => {
  const declineLearning = vi.fn().mockResolvedValue(undefined), onReview = vi.fn();
  await put({ tasks: [request("tsk")], learnings: [rule("lrn")] });
  useProjectStore.setState({ declineLearning });
  await show({ onReview });
  // Its words open it in Learnings, where they can be changed.
  await press("“Leave open space beside my head.”");
  expect(onReview).toHaveBeenLastCalledWith("lrn");
  await press("No");
  expect(declineLearning).toHaveBeenCalledWith("lrn");
  await put({ learnings: [rule("lrn_asks", { clarification: { question: "Should this replace the rule about cards?", context: [] } as unknown as Learning["clarification"] })] });
  expect([button("Yes"), button("Review")?.textContent]).toEqual([undefined, "Review"]);
  await put({ learnings: [rule("lrn_moved", { skillId: "skl_gone" })] });
  await press("Review");
  expect(onReview).toHaveBeenCalledTimes(2);
  // One that couldn't be saved says so, and where to see why.
  await put({ learnings: [rule("lrn_failed", { error: "It already says that." })] });
  expect(container.querySelector('[role="alert"]')!.textContent).toBe("Not saved. See why");
  await press("See why");
  expect(onReview).toHaveBeenCalledTimes(3);
});

it("asks in a conversation only about what its own requests left", async () => {
  await put({ tasks: [request("tsk", { shotOffers: [offer("shot")] }), request("tsk_b", { shotOffers: [offer("shot_b", { name: "Full page", replaces: { id: "x", name: "Full page" }, createdAt: at(1) })] })] });
  await show({ about: id => id === "tsk_b" });
  expect(container.querySelector(".from-now-on")!.textContent).toBe("Update “Full page” to look like this?A post beside me while I talk about itYesNo");
  await show({ about: () => false });
  expect(container.querySelector(".from-now-on")).toBeNull();
});
