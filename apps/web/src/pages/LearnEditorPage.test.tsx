// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { createMemoryRouter, RouterProvider, type RouteObject } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LearnSession, Skill, StyleGuideRecord, Task } from "@scarlet/shared";
import { dropTargets } from "../lib/dropTargets";
import { desktop } from "../lib/desktop";
import { api } from "../lib/client";
import { buildDb } from "../lib/mock/fixtures";
import { useAuthStore } from "../stores/auth";
import { useHostsStore } from "../stores/hosts";
import { useLearnStore } from "../stores/learn";
import { useSkillsStore } from "../stores/skills";
import { useStyleGuidesStore } from "../stores/styleGuides";
import { useUiStore } from "../stores/ui";
import { LearnEditorPage } from "./LearnEditorPage";
import { learnNavigation } from "./settingsEditorNavigation";

function mountLearn(initialPath: string, studyRoute: Pick<RouteObject, "loader" | "shouldRevalidate"> = {}) {
  const el = document.createElement("div");
  document.body.append(el);
  const root = createRoot(el);
  const router = createMemoryRouter([
    { path: "/settings", element: <div>Settings home</div> },
    { path: "/settings/learn", element: <div>Learn list</div> },
    { path: "/settings/learn/new", element: <LearnEditorPage /> },
    { path: "/settings/learn/:learnId", ...studyRoute, element: <LearnEditorPage /> },
  ], { initialEntries: [initialPath] });
  return {
    el,
    router,
    render: () => act(async () => root.render(<RouterProvider router={router} />)),
    unmount: async () => {
      await act(async () => root.unmount());
      el.remove();
      router.dispose();
    },
  };
}

type View = ReturnType<typeof mountLearn>;

const button = (view: View, label: string) => view.el.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;
const alerts = (view: View) => [...view.el.querySelectorAll('[role="alert"]')].map(el => el.textContent);
/** Waits for the page's own reads and saves to be drawn. */
const settle = () => act(async () => { await new Promise(resolve => setTimeout(resolve)); });

const action = (view: View, text: string) => [...view.el.querySelectorAll("button")].find(b => b.textContent === text);
async function openDetails(view: View) {
  const toggle = action(view, "Details") ?? action(view, "Paste a link or add instructions");
  if (toggle) await act(async () => toggle.click());
}

async function type(view: View, selector: string, words: string) {
  const box = view.el.querySelector<HTMLInputElement | HTMLTextAreaElement>(selector)!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(box), "value")!.set!.call(box, words);
    box.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

const learnTask = (over: Partial<Task>): Task =>
  ({ ...buildDb().tasks[0]!, id: "tsk_learn", kind: "learn_from_video", instruction: "Fast cuts", ...over }) as Task;

describe("LearnEditorPage", () => {
  beforeEach(() => {
    localStorage.clear();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    useHostsStore.setState({ hosts: [buildDb().hosts.find(h => h.online)!] });
    useUiStore.setState({ agent: { agent: "gemini", model: "gemini-3-pro" } });
    useUiStore.getState().setAlphaFeatures({ learnFromVideos: true });
    useLearnStore.setState({ sessions: [], status: "ready", error: null });
    useStyleGuidesStore.setState({ styleGuides: [], status: "ready", error: null });
    useSkillsStore.setState({ skills: [], status: "ready", error: null });
  });

  afterEach(() => {
    useLearnStore.setState(useLearnStore.getInitialState());
    useStyleGuidesStore.setState(useStyleGuidesStore.getInitialState());
    useSkillsStore.setState(useSkillsStore.getInitialState());
    useHostsStore.setState(useHostsStore.getInitialState());
    useUiStore.setState(useUiStore.getInitialState());
    useAuthStore.setState(useAuthStore.getInitialState());
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("studies a picker batch once, preserving all examples when adding one original", async () => {
    const demo = buildDb().learnSessions[0]!;
    let study: LearnSession = { ...demo, id: "lrn_batch", videos: [], name: "" };
    vi.spyOn(api, "createLearnSession").mockResolvedValue({ learnSession: study });
    vi.spyOn(api, "learnSession").mockImplementation(async () => ({ learnSession: study, edits: [] }));
    vi.spyOn(desktop, "pickFiles").mockResolvedValue(["/a.mov", "/b.mov", "/c.mov"]);
    vi.spyOn(desktop, "pickFile").mockResolvedValue("/original.mov");
    const upload = vi.spyOn(api, "uploadLearnVideo").mockImplementation(async (_, file) => {
      if (file instanceof Blob) throw new Error("Expected a local video");
      const id = file.path.slice(1);
      const video = { ...demo.videos[0]!, id, name: id, originalFor: file.originalFor };
      study = { ...study, videos: [...study.videos, video], needsStudy: true };
      return { video, learnSession: study };
    });
    const run = vi.spyOn(api, "runLearn").mockResolvedValue({ task: learnTask({ state: "done" }) });
    const view = mountLearn("/settings/learn/new");
    try {
      await view.render();
      await act(async () => action(view, "Choose videos")!.click());
      await settle();
      expect(run).toHaveBeenCalledExactlyOnceWith(study.id, expect.objectContaining({ videoIds: ["a.mov", "b.mov", "c.mov"] }));
      await act(async () => button(view, "Add original for b.mov").click());
      await settle();
      expect(upload).toHaveBeenLastCalledWith(study.id, { path: "/original.mov", originalFor: "b.mov" });
      expect(run).toHaveBeenCalledTimes(2);
      expect(run.mock.calls[1]![1].videoIds).toEqual(["a.mov", "b.mov", "c.mov", "original.mov"]);
      study = { ...study, needsStudy: false, review: { finishedCount: 3, choices: [
        { rule: "Open directly.", videoIds: ["a.mov", "c.mov"] },
        { rule: "Cut the setup.", videoIds: ["b.mov"], fromOriginal: true },
      ] } };
      await act(async () => view.router.navigate("/settings/learn"));
      await act(async () => view.router.navigate(`/settings/learn/${study.id}`));
      expect(view.el.textContent).toContain("3 finished videos");
      expect(view.el.textContent).toContain("2 of 3");
      expect(view.el.textContent).toContain("From original");
      expect(run).toHaveBeenCalledTimes(2);
    } finally {
      await view.unmount();
    }
  });

  it.each(["ready", "failed", "stopped"])("waits for preparation after a drop (%s)", async outcome => {
    const demo = buildDb().learnSessions[0]!;
    const study: LearnSession = { ...demo, id: "lrn_" + outcome, videos: [] };
    const video = { ...demo.videos[0]!, status: "preparing" as const };
    let latest = study;
    vi.spyOn(api, "learnSession").mockImplementation(async () => ({ learnSession: latest, edits: [] }));
    vi.spyOn(api, "uploadLearnVideo").mockImplementation(async () => {
      latest = { ...study, videos: [video], needsStudy: true };
      return { learnSession: latest, video };
    });
    const run = vi.spyOn(api, "runLearn").mockResolvedValue({ task: learnTask({ state: "done" }) });
    const view = mountLearn(`/settings/learn/${study.id}`);
    try {
      await view.render();
      vi.useFakeTimers();
      await act(async () => dropTargets.get(view.el.querySelector(".skill-editor-body")!)!.drop(["/a.mov"]));
      expect(view.el.textContent).toContain("Preparing videos");
      expect(run).not.toHaveBeenCalled();
      if (outcome === "stopped") await act(async () => action(view, "Stop")!.click());
      latest = { ...latest, videos: [{ ...video, status: outcome === "failed" ? "failed" : "ready" }] };
      await act(async () => vi.advanceTimersByTimeAsync(1600).then(() => undefined));
      expect(run).toHaveBeenCalledTimes(outcome === "ready" ? 1 : 0);
      if (outcome === "failed") expect(view.el.textContent).toContain("Remove it to continue");
    } finally {
      vi.useRealTimers();
      await view.unmount();
    }
  });

  it("ends the reason a video failed with one full stop", async () => {
    const demo = buildDb().learnSessions[0]!;
    const video = { ...demo.videos[0]!, name: "a.mov", status: "failed" as const, error: "Couldn't read that video." };
    const study: LearnSession = { ...demo, id: "lrn_stop", videos: [video], needsStudy: true };
    vi.spyOn(api, "learnSession").mockResolvedValue({ learnSession: study, edits: [] });
    const view = mountLearn(`/settings/learn/${study.id}`);
    try {
      await view.render();
      expect(alerts(view)).toEqual(["a.mov · Couldn't read that video. Remove it to continue."]);
      await openDetails(view);
      await act(async () => button(view, "Send").click());
      await settle();
      expect(alerts(view)).toEqual(["a.mov · Couldn't read that video. Remove it to continue."]);
    } finally {
      await view.unmount();
    }
  });

  it("shows the calm empty drop canvas before studying and extracts pasted URLs on send", async () => {
    const now = "2026-12-03T12:00:00.000Z";
    const created: LearnSession = {
      id: "lrn_new",
      name: "",
      videos: [],
      styleDraft: { description: "", instructions: "", transitions: [], graphics: [], sounds: [] },
      skillDraft: { description: "", instructions: "" },
      createdAt: now,
      updatedAt: now,
    };
    const withVideo: LearnSession = {
      ...created,
      videos: [{
        id: "lv_1",
        name: "YouTube reference",
        source: "url",
        sourceUrl: "https://youtu.be/demo123",
        status: "ready",
        keyFrames: [],
        createdAt: now,
      }],
    };
    vi.spyOn(api, "createLearnSession").mockResolvedValue({ learnSession: created });
    const addUrl = vi.spyOn(api, "addLearnVideoUrl").mockResolvedValue({ video: withVideo.videos[0]!, learnSession: withVideo });
    const runLearn = vi.spyOn(api, "runLearn").mockResolvedValue({
      task: { ...buildDb().tasks[0]!, id: "tsk_lrn_1", kind: "learn_from_video", state: "done", instruction: "Match pacing", summary: "Done." },
    });
    vi.spyOn(api, "learnSession").mockResolvedValue({ learnSession: withVideo, edits: [] });

    const view = mountLearn("/settings/learn/new");
    try {
      await view.render();
      expect(view.el.textContent).toContain("Drop one or more finished videos here");
      await openDetails(view);
      expect(view.el.textContent).toContain("Or paste a YouTube link in chat.");
      expect(button(view, "Dictate")).toBeTruthy();

      const box = view.el.querySelector<HTMLTextAreaElement>("textarea")!;
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box, "Match pacing from https://youtu.be/demo123");
        box.dispatchEvent(new Event("input", { bubbles: true }));
      });
      const sendBtn = view.el.querySelector<HTMLButtonElement>('button[aria-label="Send"]')!;
      await act(async () => sendBtn.click());

      expect(view.el.querySelector<HTMLTextAreaElement>("textarea")!.value).toBe("");
      expect(localStorage.getItem("scarlet.learnMessage.v1/new")).toBeNull();
      expect(localStorage.getItem("scarlet.learnMessage.v1/lrn_new")).toBeNull();
      expect(addUrl).toHaveBeenCalledWith("lrn_new", { url: "https://youtu.be/demo123" });
      expect(runLearn).toHaveBeenCalledWith("lrn_new", expect.objectContaining({ prompt: "Match pacing from", videoIds: ["lv_1"] }));
    } finally {
      await view.unmount();
    }
  });

  it("moves an unsent request into the session created for a dropped reference and preserves it after a failed send", async () => {
    const session = buildDb().learnSessions[0]!;
    vi.spyOn(api, "createLearnSession").mockResolvedValue({ learnSession: session });
    vi.spyOn(api, "learnSession").mockResolvedValue({ learnSession: session, edits: [] });
    vi.spyOn(api, "uploadLearnVideo").mockResolvedValue({ learnSession: session, video: session.videos[0]! });
    const run = vi.spyOn(api, "runLearn").mockRejectedValue(new Error("Offline"));
    const view = mountLearn("/settings/learn/new");
    const field = () => view.el.querySelector<HTMLTextAreaElement>("textarea")!;
    try {
      await view.render();
      await openDetails(view);
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field(), "Study this pacing");
        field().dispatchEvent(new Event("input", { bubbles: true }));
      });
      const zone = view.el.querySelector<HTMLElement>(".skill-editor-body[data-file-drop]")!;
      await act(async () => dropTargets.get(zone)!.drop(["/reference.mov"]));
      expect(view.router.state.location.pathname).toBe(`/settings/learn/${session.id}`);
      expect(field().value).toBe("Study this pacing");
      await act(async () => view.el.querySelector<HTMLButtonElement>('button[aria-label="Send"]')!.click());
      expect(run).toHaveBeenCalled();
      await act(async () => view.router.navigate("/settings/learn/new"));
      await openDetails(view);
      expect(field().value).toBe("");
      await act(async () => view.router.navigate(`/settings/learn/${session.id}`));
      await openDetails(view);
      expect(field().value).toBe("Study this pacing");
    } finally {
      await view.unmount();
    }
  });

  it("stays where the editor went while a new study was being made", async () => {
    const session = buildDb().learnSessions[0]!;
    let made!: () => void;
    vi.spyOn(api, "createLearnSession").mockImplementation(() => new Promise(resolve => { made = () => resolve({ learnSession: session }); }));
    const upload = vi.spyOn(api, "uploadLearnVideo").mockResolvedValue({ learnSession: session, video: session.videos[0]! });
    const view = mountLearn("/settings/learn/new");
    try {
      await view.render();
      await openDetails(view);
      const zone = view.el.querySelector<HTMLElement>(".skill-editor-body[data-file-drop]")!;
      await act(async () => dropTargets.get(zone)!.drop(["/reference.mov"]));
      await act(async () => view.router.navigate("/settings"));
      await act(async () => made());
      expect(view.router.state.location.pathname).toBe("/settings");
      // The study is still made, with the video in it.
      expect(upload).toHaveBeenCalledExactlyOnceWith(session.id, { path: "/reference.mov" });
    } finally {
      await view.unmount();
    }
  });

  it("renders Style, Compare, and Skill views and saves linked @style and /skill to library", async () => {
    const db = buildDb();
    const demo = db.learnSessions[0]!;
    useLearnStore.setState({ sessions: [demo], status: "ready", error: null });
    vi.spyOn(api, "learnSession").mockResolvedValue({ learnSession: demo, edits: [] });
    const saveSpy = vi.spyOn(api, "saveLearnToLibrary").mockResolvedValue({
      learnSession: { ...demo, styleGuideId: "sg_saved", skillId: "skl_saved", savedAt: "2026-12-03T13:00:00.000Z" },
      styleGuide: { id: "sg_saved", name: demo.name, description: demo.styleDraft.description, instructions: demo.styleDraft.instructions, isDefault: false, assets: [], transitions: [], graphics: [], sounds: [], createdAt: demo.createdAt, updatedAt: demo.updatedAt } as StyleGuideRecord,
      skill: { id: "skl_saved", name: demo.name, description: demo.skillDraft.description, content: "---\nname: studio-commentary\n---\n", scope: "team", enabled: true, version: 1, createdAt: demo.createdAt, updatedAt: demo.updatedAt } as Skill,
    });

    const view = mountLearn(`/settings/learn/${demo.id}`);
    try {
      await view.render();
      await openDetails(view);
      // Style tab active by default
      expect(view.el.textContent).toContain("Lower third");
      expect(view.el.textContent).toContain("Stat callout card");

      // Toggle Compare on and cycle frames
      const compareBtn = Array.from(view.el.querySelectorAll("button")).find(b => b.textContent?.includes("Compare"))!;
      await act(async () => compareBtn.click());
      expect(view.el.textContent).toContain("Recreated Style");
      expect(view.el.textContent).toContain("1 / 6");

      const nextBtn = view.el.querySelector<HTMLButtonElement>('button[aria-label="Next reference frame"]')!;
      await act(async () => nextBtn.click());
      expect(view.el.textContent).toContain("2 / 6");

      // Switch to Skill tab
      const skillTab = Array.from(view.el.querySelectorAll('[role="tab"]')).find(b => b.textContent === "Skill") as HTMLButtonElement;
      await act(async () => skillTab.click());
      expect(view.el.querySelector<HTMLTextAreaElement>("#learn-skill-body")?.value).toContain("@studio-commentary");

      // Save to library
      const saveBtn = Array.from(view.el.querySelectorAll("button")).find(b => b.textContent?.trim() === "Save")!;
      await act(async () => saveBtn.click());
      expect(saveSpy).toHaveBeenCalledWith(demo.id, { name: "studio-commentary" });
      expect(view.el.textContent).toContain("Saved @studio-commentary and /studio-commentary");
    } finally {
      await view.unmount();
    }
  });

  it("closes Compare on Esc only while it is in view", async () => {
    const demo = buildDb().learnSessions[0]!;
    vi.spyOn(api, "learnSession").mockResolvedValue({ learnSession: demo, edits: [] });
    const view = mountLearn(`/settings/learn/${demo.id}?compare=1`);
    const escape = () => act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
    try {
      await view.render();
      expect(view.el.textContent).toContain("Recreated Style");
      await escape();
      expect(view.el.textContent).not.toContain("Recreated Style");
      expect(view.router.state.location.pathname).toBe(`/settings/learn/${demo.id}`);
      await act(async () => view.el.querySelector<HTMLButtonElement>(".learn-compare-btn")!.click());
      await act(async () => action(view, "Skill")!.click());
      await escape();
      expect(view.router.state.location.pathname).toBe("/settings/learn");
    } finally {
      await view.unmount();
    }
  });

  it("links the saved style and skill by the names they have now", async () => {
    const db = buildDb();
    const study = { ...db.learnSessions[0]!, name: "my-brand", styleGuideId: "sty_saved", skillId: "skl_saved" };
    vi.spyOn(api, "learnSession").mockResolvedValue({ learnSession: study, edits: [] });
    const view = mountLearn(`/settings/learn/${study.id}`);
    const links = () => [...view.el.querySelectorAll<HTMLAnchorElement>(".learn-saved-link")].map(link => [link.textContent, link.title]);
    try {
      await view.render();
      await openDetails(view);
      // Until the lists are read, the study's own name stands for both.
      expect(links()).toEqual([["@my-brand", "@my-brand"], ["/my-brand", "/my-brand"]]);
      await act(async () => {
        useStyleGuidesStore.getState().apply({ ...db.styleGuides[0]!, id: "sty_saved", name: "studio-look" });
        useSkillsStore.getState().apply({ ...db.skills[0]!, id: "skl_saved", name: "studio-cuts" });
      });
      expect(links()).toEqual([["@studio-look", "@studio-look"], ["/studio-cuts", "/studio-cuts"]]);
    } finally {
      await view.unmount();
    }
  });

  it("waits for the current skill draft and never saves the previous library version after a failed write", async () => {
    const demo = buildDb().learnSessions[0]!;
    useLearnStore.setState({ sessions: [demo], status: "ready", error: null });
    vi.spyOn(api, "learnSession").mockResolvedValue({ learnSession: demo, edits: [] });
    const update = vi.spyOn(api, "updateLearnSession").mockRejectedValueOnce(new Error("Draft write failed"));
    const save = vi.spyOn(api, "saveLearnToLibrary").mockRejectedValue(new Error("Library unavailable"));
    const view = mountLearn(`/settings/learn/${demo.id}?tab=skill`);
    try {
      await view.render();
      await openDetails(view);
      const summary = view.el.querySelector<HTMLInputElement>("#learn-skill-desc")!;
      const button = Array.from(view.el.querySelectorAll("button")).find(b => b.textContent?.trim() === "Save")!;
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(summary, "New summary");
        summary.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await act(async () => {
        summary.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
        button.click();
      });
      expect(update).toHaveBeenCalledOnce();
      expect(save).not.toHaveBeenCalled();
      expect(view.el.textContent).toContain("Draft write failed");
      expect(view.el.textContent).not.toContain("Saved @");
      expect(summary.value).toBe("New summary");

      const skillDraft = { ...demo.skillDraft, description: "New summary" };
      update.mockResolvedValueOnce({ learnSession: { ...demo, skillDraft } });
      await act(async () => button.click());
      expect(update).toHaveBeenLastCalledWith(demo.id, { skillDraft });
      expect(save).toHaveBeenCalledOnce();
    } finally {
      await view.unmount();
    }
  });

  it("redirects away from Learn routes when Learn from videos is off in Alpha features", async () => {
    useUiStore.getState().setAlphaFeatures({ learnFromVideos: false });
    const createSpy = vi.spyOn(api, "createLearnSession");
    const view = mountLearn("/settings/learn/new");
    try {
      await view.render();
      expect(view.router.state.location.pathname).toBe("/settings");
      expect(view.el.textContent).toContain("Settings home");
      expect(createSpy).not.toHaveBeenCalled();
    } finally {
      await view.unmount();
    }
  });

  it("waits for saved settings before opening a Learn URL on a fresh reload", async () => {
    const db = buildDb();
    useUiStore.setState(useUiStore.getInitialState());
    vi.spyOn(api, "settings").mockResolvedValue({
      settings: { ...db.settings, alphaFeatures: { ...db.settings.alphaFeatures, learnFromVideos: true } },
      transcriptionAvailable: true,
    });
    const view = mountLearn("/settings/learn/new");
    try {
      await view.render();
      expect(view.router.state.location.pathname).toBe("/settings/learn/new");
      expect(view.el.textContent).toContain("Drop one or more finished videos here");
    } finally {
      await view.unmount();
    }
  });

  describe("a new study, whose page is read before its first run begins", () => {
    // Going to the new study's address reads it at once, as the app's route does. This answer left before the run did.
    async function sendFirstMessage(run: () => Promise<{ task: Task }>) {
      const study = { ...buildDb().learnSessions[0]!, name: "my-brand", videos: [] };
      let answer!: () => void;
      vi.spyOn(api, "createLearnSession").mockResolvedValue({ learnSession: study });
      vi.spyOn(api, "runLearn").mockImplementation(run);
      const read = vi.spyOn(api, "learnSession").mockImplementation(() => new Promise(resolve => {
        answer = () => resolve({ learnSession: study, edits: [] });
      }));
      useAuthStore.setState({ status: "ready" });
      const view = mountLearn("/settings/learn/new", learnNavigation.route);
      await view.render();
      await openDetails(view);
      await type(view, "#learn-name", "My Brand");
      await type(view, "textarea", "Fast cuts");
      await act(async () => button(view, "Send").click());
      await settle();
      expect(read).toHaveBeenCalledWith(study.id);
      await act(async () => answer());
      await settle();
      expect(view.router.state.location.pathname).toBe(`/settings/learn/${study.id}`);
      return { view, study, read };
    }

    it("keeps the message and its run in the chat, and reads the study in full when it is opened again", async () => {
      const task = learnTask({ state: "running" });
      vi.spyOn(api, "task").mockResolvedValue({ task, events: [] });
      const { view, study, read } = await sendFirstMessage(async () => ({ task }));
      try {
        expect(view.el.querySelector(".learn-user-bubble")?.textContent).toBe("Fast cuts");
        expect(view.el.querySelector(".learn-turn-stop")).not.toBeNull();
        expect(view.el.querySelector<HTMLInputElement>("#learn-name")!.value).toBe("my-brand");

        const other = { ...study, id: "lrn_other", name: "other-look" };
        const done = learnTask({ state: "done", summary: "Learned the pace." });
        read.mockImplementation(async id => id === other.id ? { learnSession: other, edits: [] } : { learnSession: study, edits: [done] });
        await act(async () => view.router.navigate(`/settings/learn/${other.id}`));
        expect(view.el.querySelector(".learn-user-bubble")).toBeNull();
        await act(async () => view.router.navigate(`/settings/learn/${study.id}`));
        await openDetails(view);
        expect(view.el.textContent).toContain("Learned the pace.");
      } finally {
        await view.unmount();
      }
    });

    it("keeps the reason its run was refused, with the message still in the box", async () => {
      const { view } = await sendFirstMessage(async () => { throw new Error("Create a project first."); });
      try {
        expect(alerts(view)).toEqual(["Create a project first."]);
        expect(view.el.querySelector("textarea")!.value).toBe("Fast cuts");
      } finally {
        await view.unmount();
      }
    });
  });

  it("adds the other dropped videos when some can't be added, and says which ones and why", async () => {
    let study: LearnSession = { ...buildDb().learnSessions[0]!, videos: [] };
    vi.spyOn(api, "learnSession").mockResolvedValue({ learnSession: study, edits: [] });
    const upload = vi.spyOn(api, "uploadLearnVideo").mockImplementation(async (_id, file) => {
      const name = (file as { path: string }).path.split("/").pop()!;
      if (name.startsWith("huge")) throw new Error("Reference videos can be up to 1.5 GB.");
      if (name.startsWith("gone")) throw new Error("video file not found");
      const video = { ...buildDb().learnSessions[0]!.videos[0]!, id: name, name };
      study = { ...study, videos: [...study.videos, video] };
      return { video, learnSession: study };
    });
    useLearnStore.setState({ sessions: [study], status: "ready", error: null });
    const view = mountLearn(`/settings/learn/${study.id}`);
    const names = () => [...view.el.querySelectorAll(".learn-video-name")].map(el => el.textContent);
    const drop = async (...paths: string[]) => {
      await act(async () => dropTargets.get(view.el.querySelector(".skill-editor-body")!)!.drop(paths));
      await settle();
    };
    try {
      await view.render();
      await openDetails(view);
      await drop("/b-roll/first.mov", "/b-roll/huge.mov", "/b-roll/second.mov", "/b-roll/gone.mov", "/b-roll/huge-too.mov", "/b-roll/third.mov");
      expect(upload).toHaveBeenCalledTimes(6);
      expect(names()).toEqual(["first.mov", "second.mov", "third.mov"]);
      expect(alerts(view)).toEqual(["huge.mov, huge-too.mov: Reference videos can be up to 1.5 GB. · gone.mov: video file not found"]);

      // A file dropped alone needs no name.
      await drop("/b-roll/huge.mov");
      expect(alerts(view)).toEqual(["Reference videos can be up to 1.5 GB."]);
    } finally {
      await view.unmount();
    }
  });

  describe("with videos still being copied in", () => {
    let study: LearnSession;
    /** Ends the copy under way of the video by this name, with it in the study or with what went wrong. */
    let copied: Map<string, (failure?: string) => void>;
    const run = () => vi.spyOn(api, "runLearn").mockResolvedValue({ task: learnTask({ state: "running" }) });
    const drop = (view: View, ...paths: string[]) =>
      act(async () => dropTargets.get(view.el.querySelector(".skill-editor-body")!)!.drop(paths));
    const finish = async (name: string, failure?: string) => {
      await act(async () => copied.get(name)!(failure));
      await settle();
    };
    const studyButton = (view: View) => [...view.el.querySelectorAll("button")].find(b => b.textContent!.startsWith("Study"))!;
    const showsWaiting = (view: View) => !!view.el.querySelector('.composer-actions [aria-label="Loading"]');
    const go = async (view: View, path: string) => {
      await act(async () => view.router.navigate(path));
      await settle();
      await openDetails(view);
    };
    beforeEach(() => {
      study = {
        ...buildDb().learnSessions[0]!,
        videos: [],
        styleDraft: { description: "", instructions: "", transitions: [], graphics: [], sounds: [] },
        skillDraft: { description: "", instructions: "" },
      };
      copied = new Map();
      vi.spyOn(api, "learnSession").mockImplementation(async () => ({ learnSession: study, edits: [] }));
      vi.spyOn(api, "task").mockResolvedValue({ task: learnTask({ state: "running" }), events: [] });
      vi.spyOn(api, "uploadLearnVideo").mockImplementation((_id, file) => new Promise((resolve, reject) => {
        const name = (file as { path: string }).path.split("/").pop()!;
        copied.set(name, failure => {
          if (failure) return reject(new Error(failure));
          const video = { ...buildDb().learnSessions[0]!.videos[0]!, id: name, name };
          study = { ...study, videos: [...study.videos, video] };
          resolve({ video, learnSession: study });
        });
      }));
    });

    it("studies them all, once the last one is in", async () => {
      const runLearn = run();
      useLearnStore.setState({ sessions: [study], status: "ready", error: null });
      const view = mountLearn(`/settings/learn/${study.id}`);
      try {
        await view.render();
        await openDetails(view);
        await drop(view, "/b-roll/first.mov", "/b-roll/second.mov", "/b-roll/third.mov");
        await finish("first.mov");
        await act(async () => studyButton(view).click());
        await finish("second.mov");
        expect(runLearn).not.toHaveBeenCalled();
        await finish("third.mov");
        expect(runLearn.mock.calls.map(([id, body]) => [id, body.videoIds])).toEqual([[study.id, ["first.mov", "second.mov", "third.mov"]]]);
      } finally {
        await view.unmount();
      }
    });

    it("doesn't study without one that can't be added, and keeps the message", async () => {
      const runLearn = run();
      useLearnStore.setState({ sessions: [study], status: "ready", error: null });
      const view = mountLearn(`/settings/learn/${study.id}`);
      try {
        await view.render();
        await openDetails(view);
        await drop(view, "/b-roll/first.mov", "/b-roll/gone.mov");
        await type(view, "textarea", "Fast cuts");
        await act(async () => button(view, "Send").click());
        await finish("first.mov");
        await finish("gone.mov", "video file not found");
        expect(runLearn).not.toHaveBeenCalled();
        expect(alerts(view)).toEqual(["gone.mov: video file not found"]);
        expect(view.el.querySelector("textarea")!.value).toBe("Fast cuts");

        // Told what is missing, the editor sends it again.
        await act(async () => button(view, "Send").click());
        expect(runLearn.mock.calls.map(([, body]) => [body.prompt, body.videoIds])).toEqual([["Fast cuts", ["first.mov"]]]);
      } finally {
        await view.unmount();
      }
    });

    it("studies the one a new study was made for", async () => {
      const runLearn = run();
      const made: Array<() => void> = [];
      const create = vi.spyOn(api, "createLearnSession").mockImplementation(() => new Promise(resolve => made.push(() => resolve({ learnSession: study }))));
      const view = mountLearn("/settings/learn/new");
      try {
        await view.render();
        await openDetails(view);
        await drop(view, "/b-roll/first.mov");
        await type(view, "textarea", "Fast cuts");
        await act(async () => button(view, "Send").click());
        await act(async () => made.forEach(done => done()));
        await finish("first.mov");
        expect(create).toHaveBeenCalledTimes(1);
        expect(runLearn.mock.calls.map(([id, body]) => [id, body.prompt, body.videoIds])).toEqual([[study.id, "Fast cuts", ["first.mov"]]]);
        expect(view.el.querySelector("textarea")!.value).toBe("");
      } finally {
        await view.unmount();
      }
    });

    it("still waits for them once the editor has left the page and come back", async () => {
      const runLearn = run();
      useLearnStore.setState({ sessions: [study], status: "ready", error: null });
      const view = mountLearn(`/settings/learn/${study.id}`);
      try {
        await view.render();
        await openDetails(view);
        await drop(view, "/b-roll/first.mov", "/b-roll/second.mov");
        await finish("first.mov");
        await go(view, "/settings/learn");
        await go(view, `/settings/learn/${study.id}`);
        expect(showsWaiting(view)).toBe(true);
        await act(async () => studyButton(view).click());
        expect(runLearn).not.toHaveBeenCalled();
        await finish("second.mov");
        expect(runLearn.mock.calls.map(([id, body]) => [id, body.videoIds])).toEqual([[study.id, ["first.mov", "second.mov"]]]);
        expect(showsWaiting(view)).toBe(false);
      } finally {
        await view.unmount();
      }
    });

    it("studies them for an editor who asked and left, and shows it on the page that is open by then", async () => {
      const runLearn = run();
      useLearnStore.setState({ sessions: [study], status: "ready", error: null });
      const view = mountLearn(`/settings/learn/${study.id}`);
      try {
        await view.render();
        await openDetails(view);
        await drop(view, "/b-roll/first.mov", "/b-roll/second.mov");
        await finish("first.mov");
        await act(async () => studyButton(view).click());
        await go(view, "/settings/learn");
        await go(view, `/settings/learn/${study.id}`);
        // Asked already, so the page doesn't offer it again.
        expect([showsWaiting(view), studyButton(view).disabled]).toEqual([true, true]);
        await finish("second.mov");
        expect(runLearn.mock.calls.map(([id, body]) => [id, body.videoIds])).toEqual([[study.id, ["first.mov", "second.mov"]]]);
        expect(view.el.querySelector(".learn-turn-stop")).not.toBeNull();
        expect(showsWaiting(view)).toBe(false);
      } finally {
        await view.unmount();
      }
    });

    it("tells an editor who left which one couldn't be added, with the message still in the box", async () => {
      const runLearn = run();
      useLearnStore.setState({ sessions: [study], status: "ready", error: null });
      const view = mountLearn(`/settings/learn/${study.id}`);
      try {
        await view.render();
        await openDetails(view);
        await drop(view, "/b-roll/first.mov", "/b-roll/gone.mov");
        await type(view, "textarea", "Fast cuts");
        await act(async () => button(view, "Send").click());
        await go(view, "/settings/learn");
        await finish("first.mov");
        await finish("gone.mov", "video file not found");
        await go(view, `/settings/learn/${study.id}`);
        expect(runLearn).not.toHaveBeenCalled();
        expect(alerts(view)).toEqual(["gone.mov: video file not found"]);
        expect(view.el.querySelector("textarea")!.value).toBe("Fast cuts");
        expect(button(view, "Send").disabled).toBe(false);
      } finally {
        await view.unmount();
      }
    });

    it("holds nothing back in another study", async () => {
      const runLearn = run();
      const other = { ...study, id: "lrn_other", videos: buildDb().learnSessions[0]!.videos };
      vi.mocked(api.learnSession).mockImplementation(async id => ({ learnSession: id === other.id ? other : study, edits: [] }));
      useLearnStore.setState({ sessions: [study, other], status: "ready", error: null });
      const view = mountLearn(`/settings/learn/${study.id}`);
      try {
        await view.render();
        await openDetails(view);
        await drop(view, "/b-roll/first.mov");
        await type(view, "textarea", "Fast cuts");
        await act(async () => button(view, "Send").click());
        await go(view, `/settings/learn/${other.id}`);
        expect(showsWaiting(view)).toBe(false);
        await act(async () => studyButton(view).click());
        expect(runLearn.mock.calls.map(([id]) => id)).toEqual([other.id]);
        await finish("first.mov");
        expect(runLearn.mock.calls.map(([id]) => id)).toEqual([other.id, study.id]);
        await go(view, `/settings/learn/${study.id}`);
        expect(view.el.querySelector(".learn-turn-stop")).not.toBeNull();
      } finally {
        await view.unmount();
      }
    });
  });

  it.each([
    ["studies", learnTask({ state: "running" })],
    ["waits for an answer", learnTask({ state: "waiting_for_user", question: "Which pace?" })],
  ])("offers to take a video again only once Scarlet no longer %s", async (_, task) => {
    // Nothing is drafted yet, so the page's canvas asks for one too.
    const study: LearnSession = {
      ...buildDb().learnSessions[0]!,
      styleDraft: { description: "", instructions: "", transitions: [], graphics: [], sounds: [] },
      skillDraft: { description: "", instructions: "" },
    };
    vi.spyOn(api, "learnSession").mockResolvedValue({ learnSession: study, edits: [task] });
    vi.spyOn(api, "task").mockResolvedValue({ task, events: [] });
    vi.spyOn(api, "cancelTask").mockResolvedValue({ task: { ...task, state: "cancelled" } });
    useLearnStore.setState({ sessions: [study], status: "ready", error: null });
    const view = mountLearn(`/settings/learn/${study.id}`);
    const zone = () => view.el.querySelector<HTMLElement>(".skill-editor-body[data-file-drop]");
    try {
      await view.render();
      await openDetails(view);
      expect(zone()).toBeNull();
      expect(button(view, "Add reference video").disabled).toBe(true);
      expect(view.el.textContent).not.toMatch(/Drop videos anywhere|paste a YouTube link/);

      await act(async () => view.el.querySelector<HTMLButtonElement>(".learn-turn-stop")!.click());
      await openDetails(view);
      expect(dropTargets.has(zone()!)).toBe(true);
      expect(button(view, "Add reference video").disabled).toBe(false);
      expect(view.el.textContent).toContain("Drop videos anywhere");
    } finally {
      await view.unmount();
    }
  });

  it("holds the other removals while one is saved, so the first can't come back", async () => {
    let study = buildDb().learnSessions[0]!;
    vi.spyOn(api, "learnSession").mockResolvedValue({ learnSession: study, edits: [] });
    let finish!: () => void;
    const update = vi.spyOn(api, "updateLearnSession").mockImplementation((_id, body) => new Promise(resolve => {
      finish = () => {
        study = { ...study, styleDraft: { ...study.styleDraft, graphics: body.styleDraft!.graphics! } };
        resolve({ learnSession: study });
      };
    }));
    useLearnStore.setState({ sessions: [study], status: "ready", error: null });
    const view = mountLearn(`/settings/learn/${study.id}`);
    try {
      await view.render();
      await openDetails(view);
      await act(async () => button(view, "Remove Lower third").click());
      await act(async () => button(view, "Remove Stat callout card").click());
      expect(update.mock.calls.map(([, body]) => body.styleDraft!.graphics!.map(g => g.name))).toEqual([["Stat callout card"]]);
      for (const name of ["Stat callout card", "caption style", "Chapter dissolve"]) expect(button(view, `Remove ${name}`).disabled, name).toBe(true);

      await act(async () => finish());
      await act(async () => button(view, "Remove Stat callout card").click());
      await act(async () => finish());
      expect(study.styleDraft.graphics).toEqual([]);
      expect(view.el.querySelector('[aria-label="Graphics"]')).toBeNull();
    } finally {
      await view.unmount();
    }
  });

  it("cuts a typed name to the length a study can have", async () => {
    const long = "A name for one study that says everything about how it was made - and why";
    const cut = "a-name-for-one-study-that-says-everything-about-how-it-was-made";
    const study = { ...buildDb().learnSessions[0]!, name: "" };
    const create = vi.spyOn(api, "createLearnSession").mockResolvedValue({ learnSession: { ...study, name: cut } });
    const update = vi.spyOn(api, "updateLearnSession").mockImplementation(async (_id, body) => ({ learnSession: { ...study, name: body.name! } }));
    const save = vi.spyOn(api, "saveLearnToLibrary").mockRejectedValue(new Error("Offline"));
    vi.spyOn(api, "learnSession").mockResolvedValue({ learnSession: study, edits: [] });
    vi.spyOn(api, "runLearn").mockRejectedValue(new Error("Offline"));
    const view = mountLearn("/settings/learn/new");
    const field = () => view.el.querySelector<HTMLInputElement>("#learn-name")!;
    try {
      await view.render();
      await openDetails(view);
      await type(view, "#learn-name", long);
      await type(view, "textarea", "Fast cuts");
      await act(async () => button(view, "Send").click());
      expect(create).toHaveBeenCalledWith({ name: cut });

      await act(async () => view.router.navigate("/settings/learn"));
      await act(async () => view.router.navigate(`/settings/learn/${study.id}`));
      await type(view, "#learn-name", long);
      await act(async () => [...view.el.querySelectorAll("button")].find(b => b.textContent?.trim() === "Save")!.click());
      expect(save).toHaveBeenCalledWith(study.id, { name: cut });
      await act(async () => { field().dispatchEvent(new FocusEvent("focusout", { bubbles: true })); });
      expect(update).toHaveBeenCalledWith(study.id, { name: cut });
      expect(field().value).toBe(cut);
    } finally {
      await view.unmount();
    }
  });
});
