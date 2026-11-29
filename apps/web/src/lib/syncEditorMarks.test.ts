// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PictureMark } from "@scarlet/shared";
import { api } from "./client";
import {
  MARKED_FRAME_DEBOUNCE_MS,
  POSITION_DEBOUNCE_MS,
  SELECTED_RANGE_DEBOUNCE_MS,
  setEditorMarksTarget,
  startEditorMarksSync,
} from "./syncEditorMarks";
import { usePictureMarksStore } from "../stores/pictureMarks";
import { usePlayerStore } from "../stores/player";
import { useProjectStore } from "../stores/project";
import { useShownCutStore } from "../stores/shownCut";
import { useUiStore } from "../stores/ui";

const PRJ = "prj_marks_1";
const OTHER = "prj_marks_2";

const boxMark: PictureMark = { kind: "box", box: { x: 0.1, y: 0.2, w: 0.3, h: 0.4 } };
const pointMark: PictureMark = { kind: "point", box: { x: 0.5, y: 0.5, w: 0, h: 0 } };

const initialMarks = usePictureMarksStore.getState();
const initialPlayer = usePlayerStore.getState();
const initialProject = useProjectStore.getState();
const initialCut = useShownCutStore.getState();
const initialUi = useUiStore.getState();

describe("syncEditorMarks", () => {
  let stop: (() => void) | undefined;

  beforeEach(() => {
    vi.useFakeTimers();
    usePictureMarksStore.setState(initialMarks, true);
    usePlayerStore.setState(initialPlayer, true);
    useProjectStore.setState(initialProject, true);
    useShownCutStore.setState(initialCut, true);
    useUiStore.setState(initialUi, true);
  });

  afterEach(() => {
    stop?.();
    stop = undefined;
    setEditorMarksTarget(PRJ, undefined);
    setEditorMarksTarget(OTHER, undefined);
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("debounces picture marks, omits local picture url, deduplicates, and flushes immediately when cleared", async () => {
    const setEditorMarks = vi.spyOn(api, "setEditorMarks").mockResolvedValue({
      markedFrame: null,
      position: null,
      selectedRange: null,
    });
    stop = startEditorMarksSync(PRJ);

    // Starting without marks does not send an update.
    usePictureMarksStore.getState().start(PRJ, { time: 4.5, version: "ver_1", picture: "/api/frame.png" });
    vi.advanceTimersByTime(MARKED_FRAME_DEBOUNCE_MS);
    expect(setEditorMarks).not.toHaveBeenCalled();

    // Rapid mark additions coalesce into a single debounced request without `picture`.
    usePictureMarksStore.getState().add(PRJ, boxMark);
    vi.advanceTimersByTime(100);
    usePictureMarksStore.getState().add(PRJ, pointMark);
    vi.advanceTimersByTime(MARKED_FRAME_DEBOUNCE_MS - 1);
    expect(setEditorMarks).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    expect(setEditorMarks).toHaveBeenCalledTimes(1);
    expect(setEditorMarks).toHaveBeenLastCalledWith(PRJ, {
      markedFrame: {
        time: 4.5,
        version: "ver_1",
        marks: [boxMark, pointMark],
      },
    });

    // Changing only the active tool does not resend identical marks.
    usePictureMarksStore.getState().setTool("point");
    vi.advanceTimersByTime(MARKED_FRAME_DEBOUNCE_MS);
    expect(setEditorMarks).toHaveBeenCalledTimes(1);

    // Marks on another project are ignored.
    usePictureMarksStore.getState().start(OTHER, { time: 9, mediaId: "med_other" });
    usePictureMarksStore.getState().add(OTHER, boxMark);
    vi.advanceTimersByTime(MARKED_FRAME_DEBOUNCE_MS);
    expect(setEditorMarks).toHaveBeenCalledTimes(1);

    // Clearing marks flushes `markedFrame: null` immediately without waiting for debounce.
    usePictureMarksStore.getState().clear(PRJ);
    expect(setEditorMarks).toHaveBeenCalledTimes(2);
    expect(setEditorMarks).toHaveBeenLastCalledWith(PRJ, { markedFrame: null });

    // A second clear is deduplicated.
    usePictureMarksStore.getState().clear(PRJ);
    expect(setEditorMarks).toHaveBeenCalledTimes(2);
  });

  it("cancels pending picture mark sync when drawn and cleared before debounce expires", () => {
    const setEditorMarks = vi.spyOn(api, "setEditorMarks").mockResolvedValue({
      markedFrame: null,
      position: null,
      selectedRange: null,
    });
    stop = startEditorMarksSync(PRJ);

    usePictureMarksStore.getState().start(PRJ, { time: 2, mediaId: "med_1" });
    usePictureMarksStore.getState().add(PRJ, boxMark);
    vi.advanceTimersByTime(100);
    usePictureMarksStore.getState().clear(PRJ);
    vi.advanceTimersByTime(MARKED_FRAME_DEBOUNCE_MS);

    expect(setEditorMarks).not.toHaveBeenCalled();
  });

  it("debounces selectedRange, strips clipIds, scopes by draftOwner, and clears to null", () => {
    const setEditorMarks = vi.spyOn(api, "setEditorMarks").mockResolvedValue({
      markedFrame: null,
      position: null,
      selectedRange: null,
    });
    useUiStore.getState().openDraft(PRJ);
    stop = startEditorMarksSync(PRJ);

    useUiStore.getState().setAgentContext({
      time: 3,
      end: 8,
      version: "ver_2",
      clipIds: ["clip_1"],
      markedRange: { start: 3, end: 8, version: "ver_2", clipIds: ["clip_1"] },
    });

    // Typing in the composer does not reset the selectedRange debounce timer.
    vi.advanceTimersByTime(150);
    useUiStore.getState().setAgentDraft("Tighten this section");
    vi.advanceTimersByTime(SELECTED_RANGE_DEBOUNCE_MS - 150);

    expect(setEditorMarks).toHaveBeenCalledTimes(1);
    expect(setEditorMarks).toHaveBeenLastCalledWith(PRJ, {
      selectedRange: { start: 3, end: 8, version: "ver_2" },
    });

    // Switching draftOwner to another project does not leak that project's range into PRJ.
    useUiStore.getState().openDraft(OTHER);
    useUiStore.getState().setAgentContext({
      time: 10,
      end: 15,
      clipIds: [],
      markedRange: { start: 10, end: 15, mediaId: "med_2" },
    });
    vi.advanceTimersByTime(SELECTED_RANGE_DEBOUNCE_MS);
    expect(setEditorMarks).toHaveBeenCalledTimes(2);
    expect(setEditorMarks).toHaveBeenLastCalledWith(PRJ, { selectedRange: null });

    // Switching back to PRJ restores PRJ's saved range.
    useUiStore.getState().openDraft(PRJ);
    vi.advanceTimersByTime(SELECTED_RANGE_DEBOUNCE_MS);
    expect(setEditorMarks).toHaveBeenCalledTimes(3);
    expect(setEditorMarks).toHaveBeenLastCalledWith(PRJ, {
      selectedRange: { start: 3, end: 8, version: "ver_2" },
    });

    // Clearing the range sends `selectedRange: null` after debounce.
    useUiStore.getState().setAgentContext(null);
    vi.advanceTimersByTime(SELECTED_RANGE_DEBOUNCE_MS);
    expect(setEditorMarks).toHaveBeenCalledTimes(4);
    expect(setEditorMarks).toHaveBeenLastCalledWith(PRJ, { selectedRange: null });
  });

  it("skips continuous playback, syncs immediately on pause, and debounces seeks/scrubs with active target", async () => {
    const setEditorMarks = vi.spyOn(api, "setEditorMarks").mockResolvedValue({
      markedFrame: null,
      position: null,
      selectedRange: null,
    });
    useProjectStore.setState({
      current: {
        id: PRJ,
        project: { id: PRJ, name: "Test", branch: "main", head: "ver_10", settings: { fps: 30, width: 1920, height: 1080, aspect: "16:9" } } as never,
        timeline: null,
        media: [],
        changes: [],
        notes: [],
        renders: [],
        tasks: [],
        taskEvents: {},
      },
    });
    stop = startEditorMarksSync(PRJ);

    // Continuous playback does not send position updates.
    usePlayerStore.setState({ playing: true, time: 1 });
    for (let t = 2; t <= 20; t++) {
      usePlayerStore.getState().setTime(t);
    }
    vi.advanceTimersByTime(1000);
    expect(setEditorMarks).not.toHaveBeenCalled();

    // Pausing playback flushes position via microtask.
    usePlayerStore.setState({ playing: false, time: 20.5 });
    await Promise.resolve();
    expect(setEditorMarks).toHaveBeenCalledTimes(1);
    expect(setEditorMarks).toHaveBeenLastCalledWith(PRJ, {
      position: { time: 20.5, version: "ver_10" },
    });

    // Pausing again at the same position is deduplicated.
    usePlayerStore.setState({ playing: true });
    usePlayerStore.setState({ playing: false });
    await Promise.resolve();
    expect(setEditorMarks).toHaveBeenCalledTimes(1);

    // Scrubbing while paused debounces updates and avoids spamming while dragging.
    const scrub = new AbortController();
    usePlayerStore.setState({ scrubGesture: scrub.signal });
    usePlayerStore.getState().setTime(22, true);
    vi.advanceTimersByTime(200);
    usePlayerStore.getState().setTime(24, true);
    vi.advanceTimersByTime(200);
    expect(setEditorMarks).toHaveBeenCalledTimes(1);

    scrub.abort();
    usePlayerStore.setState({ scrubGesture: undefined });
    vi.advanceTimersByTime(POSITION_DEBOUNCE_MS);
    expect(setEditorMarks).toHaveBeenCalledTimes(2);
    expect(setEditorMarks).toHaveBeenLastCalledWith(PRJ, {
      position: { time: 24, version: "ver_10" },
    });

    // Switching workspace target to a source clip sends mediaId instead of version.
    setEditorMarksTarget(PRJ, { mediaId: "med_raw" });
    usePlayerStore.getState().setTime(5, true);
    vi.advanceTimersByTime(POSITION_DEBOUNCE_MS);
    expect(setEditorMarks).toHaveBeenCalledTimes(3);
    expect(setEditorMarks).toHaveBeenLastCalledWith(PRJ, {
      position: { time: 5, mediaId: "med_raw" },
    });

    // Starting playback cancels a pending debounced position sync.
    usePlayerStore.getState().setTime(7, true);
    vi.advanceTimersByTime(200);
    usePlayerStore.setState({ playing: true });
    vi.advanceTimersByTime(POSITION_DEBOUNCE_MS);
    expect(setEditorMarks).toHaveBeenCalledTimes(3);
  });

  it("handles API errors, missing setEditorMarks on mocks, and cleanup silently", async () => {
    const setEditorMarks = vi.spyOn(api, "setEditorMarks").mockRejectedValue(new Error("Network down"));
    stop = startEditorMarksSync(PRJ);

    usePictureMarksStore.getState().start(PRJ, { time: 1.25 });
    usePictureMarksStore.getState().add(PRJ, boxMark);
    vi.advanceTimersByTime(MARKED_FRAME_DEBOUNCE_MS);
    await Promise.resolve();
    expect(setEditorMarks).toHaveBeenCalledTimes(1);

    // Synchronous throw from client is also caught silently.
    setEditorMarks.mockImplementation(() => {
      throw new Error("Invalid resource ID");
    });
    usePictureMarksStore.getState().clear(PRJ);
    expect(setEditorMarks).toHaveBeenCalledTimes(2);

    // Partial mock without setEditorMarks does not throw.
    const original = api.setEditorMarks;
    (api as { setEditorMarks?: unknown }).setEditorMarks = undefined;
    try {
      useUiStore.getState().setAgentContext({
        time: 1,
        end: 2,
        clipIds: [],
        markedRange: { start: 1, end: 2 },
      });
      vi.advanceTimersByTime(SELECTED_RANGE_DEBOUNCE_MS);
    } finally {
      (api as { setEditorMarks?: unknown }).setEditorMarks = original;
    }

    // Cleanup cancels pending timers and stops listening.
    setEditorMarks.mockResolvedValue({ markedFrame: null, position: null, selectedRange: null });
    usePictureMarksStore.getState().start(PRJ, { time: 6 });
    usePictureMarksStore.getState().add(PRJ, pointMark);
    stop();
    stop = undefined;
    vi.advanceTimersByTime(1000);
    expect(setEditorMarks).toHaveBeenCalledTimes(2);
  });
});
