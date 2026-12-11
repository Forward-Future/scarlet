// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { createMemoryRouter, RouterProvider } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LearnSession, Skill, StyleGuideRecord } from "@scarlet/shared";
import { dropTargets } from "../lib/dropTargets";
import { api } from "../lib/client";
import { buildDb } from "../lib/mock/fixtures";
import { useHostsStore } from "../stores/hosts";
import { useLearnStore } from "../stores/learn";
import { useSkillsStore } from "../stores/skills";
import { useStyleGuidesStore } from "../stores/styleGuides";
import { useUiStore } from "../stores/ui";
import { LearnEditorPage } from "./LearnEditorPage";

function mountLearn(initialPath: string) {
  const el = document.createElement("div");
  document.body.append(el);
  const root = createRoot(el);
  const router = createMemoryRouter([
    { path: "/settings", element: <div>Settings home</div> },
    { path: "/settings/learn", element: <div>Learn list</div> },
    { path: "/settings/learn/new", element: <LearnEditorPage /> },
    { path: "/settings/learn/:learnId", element: <LearnEditorPage /> },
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
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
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
      expect(view.el.textContent).toContain("Drop videos anywhere");
      expect(view.el.textContent).toContain("Or paste a YouTube link in chat.");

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
      expect(field().value).toBe("");
      await act(async () => view.router.navigate(`/settings/learn/${session.id}`));
      expect(field().value).toBe("Study this pacing");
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

  it("waits for the current skill draft and never saves the previous library version after a failed write", async () => {
    const demo = buildDb().learnSessions[0]!;
    useLearnStore.setState({ sessions: [demo], status: "ready", error: null });
    vi.spyOn(api, "learnSession").mockResolvedValue({ learnSession: demo, edits: [] });
    const update = vi.spyOn(api, "updateLearnSession").mockRejectedValueOnce(new Error("Draft write failed"));
    const save = vi.spyOn(api, "saveLearnToLibrary").mockRejectedValue(new Error("Library unavailable"));
    const view = mountLearn(`/settings/learn/${demo.id}?tab=skill`);
    try {
      await view.render();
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
      expect(view.el.textContent).toContain("Drop videos anywhere");
    } finally {
      await view.unmount();
    }
  });
});
