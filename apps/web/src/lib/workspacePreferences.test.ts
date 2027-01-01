// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { desktop } from "./desktop";
import { trackSave } from "./pendingSaves";
import { restoreWorkspacePreferences, saveBeforeClosing } from "./workspacePreferences";

beforeEach(() => {
  localStorage.clear();
  vi.spyOn(desktop, "saveWorkspacePreferences").mockResolvedValue();
  vi.spyOn(desktop, "loadWorkspacePreferences").mockResolvedValue(null);
});
afterEach(() => { localStorage.clear(); vi.restoreAllMocks(); });

it("recovers an empty window after an update, without copying credentials, import paths or one-shot actions", async () => {
  const choices = {
    "scarlet.firstEditResultDismissed": "1",
    "scarlet.lastProject": "prj_example", "scarlet.lastPlace": "/p/prj_example?t=47",
    "scarlet.drafts.v1.11111111-2222-3333-4444-555555555555": "unsent",
    "scarlet.draft.files.v1": "reference", "scarlet.modelPicker.v1": "choices",
    "scarlet.timelineZoom.v1/clip": "view", "scarlet.skillDraft.v1/new": "unfinished", "scarlet.learningRule.v1/rule": "unfinished",
    "scarlet.youtubeDraft.v1/p/b/description": "", "scarlet.playerMuted": "true",
    "scarlet.showProjectTabs": "0", "scarlet.showReviewBar": "0", "scarlet.reviewBarAssetColor": "#8ab8ed", "scarlet.interfaceZoom": "120",
  };
  const excluded = { "scarlet.accessToken": "secret", "scarlet.playAfterComputerSwitch": "true",
    "scarlet.imports.v1": "/private/path", "scarlet.lastProject.opening": "prj_example", "other": "ignored" };
  for (const [key, value] of Object.entries({ ...choices, ...excluded })) localStorage.setItem(key, value);
  expect(saveBeforeClosing(true)).toBe("saving");
  await vi.waitFor(() => expect(saveBeforeClosing(false)).toBe("ready"));
  expect(desktop.saveWorkspacePreferences).toHaveBeenCalledExactlyOnceWith(choices);
  localStorage.clear();
  vi.mocked(desktop.loadWorkspacePreferences).mockResolvedValue({ ...choices, ...excluded });
  await restoreWorkspacePreferences();
  for (const [key, value] of Object.entries(choices)) expect(localStorage.getItem(key)).toBe(value);
  for (const key of Object.keys(excluded)) expect(localStorage.getItem(key)).toBeNull();
  for (const key of Object.keys(choices)) localStorage.removeItem(key);
  await restoreWorkspacePreferences();
  expect(desktop.loadWorkspacePreferences).toHaveBeenCalledTimes(1);
  expect(localStorage.getItem("scarlet.lastProject")).toBeNull();
});

it("leaves an existing profile alone, even on the first launch after upgrading", async () => {
  localStorage.setItem("scarlet.projectView", "list");
  vi.mocked(desktop.loadWorkspacePreferences).mockResolvedValue({ "scarlet.projectView": "grid", "scarlet.drafts.v1": "old" });
  await restoreWorkspacePreferences();
  expect(desktop.loadWorkspacePreferences).not.toHaveBeenCalled();
  expect(localStorage.getItem("scarlet.projectView")).toBe("list");
  expect(localStorage.getItem("scarlet.drafts.v1")).toBeNull();
});

it("waits for pending saves, then includes changes made while the safety copy is being written", async () => {
  let settle!: () => void;
  trackSave(new Promise<void>(resolve => { settle = resolve; }));
  expect(saveBeforeClosing(true)).toBe("saving");
  expect(desktop.saveWorkspacePreferences).not.toHaveBeenCalled();
  settle();
  await Promise.resolve();
  localStorage.setItem("scarlet.drafts.v1", "one");
  expect(saveBeforeClosing(false)).toBe("saving");
  localStorage.setItem("scarlet.drafts.v1", "two");
  await vi.waitFor(() => expect(saveBeforeClosing(false)).toBe("ready"));
  expect(desktop.saveWorkspacePreferences).toHaveBeenCalledTimes(2);
  expect(desktop.saveWorkspacePreferences).toHaveBeenLastCalledWith({ "scarlet.drafts.v1": "two" });
});

it("does not report success on a failed write, and tries again on the next quit", async () => {
  vi.mocked(desktop.saveWorkspacePreferences).mockRejectedValueOnce(new Error("out of space"));
  expect(saveBeforeClosing(true)).toBe("saving");
  await vi.waitFor(() => expect(saveBeforeClosing(false)).toBe("failed"));
  expect(saveBeforeClosing(true)).toBe("saving");
  await vi.waitFor(() => expect(saveBeforeClosing(false)).toBe("ready"));
});
