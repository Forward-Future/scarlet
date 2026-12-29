// @vitest-environment happy-dom
import { afterEach, expect, it, onTestFinished, vi } from "vitest";

afterEach(() => {
  vi.restoreAllMocks();
  vi.resetModules();
});

it("starts and keeps choices for the session when the window's storage can't be read or written", async () => {
  const spies = (["getItem", "setItem", "removeItem"] as const).map(name =>
    vi.spyOn(Storage.prototype, name).mockImplementation(() => { throw new Error("Storage is disabled"); }));
  onTestFinished(() => spies.forEach(spy => spy.mockRestore()));
  vi.resetModules();
  const { useUiStore } = await import("./ui");
  const ui = useUiStore.getState();
  expect(ui).toMatchObject({ agent: { agent: "claude" }, savedDrafts: {} });
  ui.setAgent({ agent: "codex", model: "gpt-6.1-sol" });
  expect(useUiStore.getState().agent).toEqual({ agent: "codex", model: "gpt-6.1-sol" });
  expect(ui.firstEditResultDismissed).toBe(false);
  ui.dismissFirstEditResult();
  expect(useUiStore.getState().firstEditResultDismissed).toBe(true);
  expect(ui.showReviewBar).toBe(false);
  ui.setShowReviewBar(true);
  expect(useUiStore.getState().showReviewBar).toBe(true);
  expect(ui.reviewBarAssetColor).toBe("#5fb88c");
  ui.setReviewBarAssetColor("#89d2aa");
  expect(useUiStore.getState().reviewBarAssetColor).toBe("#89d2aa");
});

it("remembers dismissing the first editing result independently of the starter skills", async () => {
  const key = "scarlet.firstEditResultDismissed";
  try {
    const { useUiStore } = await import("./ui");
    expect(useUiStore.getState().firstEditResultDismissed).toBe(false);
    useUiStore.getState().dismissFirstEditResult();
    expect(localStorage.getItem(key)).toBe("1");
    vi.resetModules();
    const reopened = await import("./ui");
    expect(reopened.useUiStore.getState()).toMatchObject({ firstEditResultDismissed: true, skillSuggestionsDismissed: false });
  } finally {
    localStorage.removeItem(key);
  }
});

it("restores the review bar preferences on launch and falls back to green for an unknown color", async () => {
  const key = "scarlet.reviewBarAssetColor";
  localStorage.setItem(key, "#ff0000");
  try {
    const { useUiStore } = await import("./ui");
    expect(useUiStore.getState()).toMatchObject({ showReviewBar: false, reviewBarAssetColor: "#5fb88c" });
    useUiStore.getState().setShowReviewBar(true);
    useUiStore.getState().setReviewBarAssetColor("#bd9ee5");
    vi.resetModules();
    const saved = await import("./ui");
    expect(saved.useUiStore.getState()).toMatchObject({ showReviewBar: true, reviewBarAssetColor: "#bd9ee5" });
    saved.useUiStore.getState().setReviewBarAssetColor("#8ab8ed");
    saved.useUiStore.getState().setShowReviewBar(false);
    vi.resetModules();
    const reopened = await import("./ui");
    expect(reopened.useUiStore.getState()).toMatchObject({ showReviewBar: false, reviewBarAssetColor: "#8ab8ed" });
  } finally {
    localStorage.removeItem(key);
    localStorage.removeItem("scarlet.showReviewBar");
  }
});

it("retries the latest editor model on every quit attempt until its native copy is saved", async () => {
  vi.stubGlobal("__TAURI_INTERNALS__", {});
  try {
    const { desktop } = await import("../lib/desktop");
    const { flushSaves } = await import("../lib/pendingSaves");
    const { useUiStore } = await import("./ui");
    const save = vi.spyOn(desktop, "saveEditorModel").mockRejectedValue(new Error("disk full"));
    const choice = { agent: "codex" as const, model: "test-editor-model", effort: "high" };
    useUiStore.getState().setAgent(choice);
    await vi.waitFor(() => expect(flushSaves(false)).toBe("failed"));
    expect(flushSaves(true)).toBe("saving");
    await vi.waitFor(() => expect(flushSaves(false)).toBe("failed"));
    save.mockResolvedValue();
    expect(flushSaves(true)).toBe("saving");
    await vi.waitFor(() => expect(flushSaves(false)).toBe("ready"));
    expect(save.mock.calls).toEqual([[choice], [choice], [choice]]);
    expect(flushSaves(true)).toBe("ready");
  } finally {
    vi.unstubAllGlobals();
    localStorage.removeItem("scarlet.agent");
  }
});

it("puts words into a message where the cursor is, with a space either side, and swaps or takes out what they replace", async () => {
  const { spliceDraft } = await import("./ui");
  expect(spliceDraft("", 0, "0:09")).toEqual({ text: "0:09 ", caret: 5 });
  expect(spliceDraft("zoom in here", 7, "0:09")).toEqual({ text: "zoom in 0:09 here", caret: 13 });
  expect(spliceDraft("zoom in", 7, "0:09")).toEqual({ text: "zoom in 0:09 ", caret: 13 });
  // What it replaces is still in the message: the new words take its place, wherever the cursor is.
  expect(spliceDraft("loud 0:04 – 0:10 here", 0, "0:05 – 0:12", "0:04 – 0:10")).toEqual({ text: "loud 0:05 – 0:12 here", caret: 16 });
  // Gone from the message, the new words go where the cursor is instead.
  expect(spliceDraft("loud here", 4, "0:05 – 0:12", "0:04 – 0:10").text).toBe("loud 0:05 – 0:12 here");
  // Empty words take it out, with one of the spaces it stood between.
  expect(spliceDraft("loud 0:04 – 0:10 here", 0, "", "0:04 – 0:10").text).toBe("loud here");
  expect(spliceDraft("loud 0:04 – 0:10 ", 0, "", "0:04 – 0:10").text).toBe("loud ");
  expect(spliceDraft("loud", 2, "", "0:04 – 0:10")).toEqual({ text: "loud", caret: 2 });
});

it("picks the shot the frame shows, though its saved start is a rounding error after that frame", async () => {
  const { editTargetAt } = await import("./ui");
  const { emptyTimeline, makeMediaClip } = await import("@scarlet/timeline");
  const timeline = emptyTimeline("prj"), frame = 533 / (30_000 / 1001), start = 17.784433333333336;
  timeline.tracks[0]!.clips = [makeMediaClip("cam", 0, start, 0, { id: "before" }), makeMediaClip("cam", 20, 24, start, { id: "after" })];
  expect(editTargetAt(frame, "v1", timeline)).toMatchObject({ time: frame, clipIds: ["after"] });
  expect(editTargetAt(532 / (30_000 / 1001), "v1", timeline).clipIds).toEqual(["before"]);
});
