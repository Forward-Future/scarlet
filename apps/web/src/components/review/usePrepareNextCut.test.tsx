// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createProject, planPlaybackSegments, timelineFromKeepRanges, type Change, type CutAssessment, type CutReview, type TimeRange } from "@scarlet/timeline";
import { ScarletApiError, type Render } from "@scarlet/shared";
import { api } from "../../lib/client";
import { player } from "../../lib/player";
import { usePlayerStore } from "../../stores/player";
import { reviewPlaybackQueue, reviewPassage, type ReviewTarget } from "./reviewPlayback";
import { callToPrepare, editToPrepare, prepareCut, type PreparedCut, usePrepareReview } from "./usePrepareNextCut";

const project = createProject("Review");
const original = { ...timelineFromKeepRanges(project.id, "camera", [{ start: 0, end: 60 }]), version: "original" };
const proposed = { ...timelineFromKeepRanges(project.id, "camera", [{ start: 0, end: 5 }, { start: 10, end: 40 }, { start: 43, end: 60 }]), version: "proposed" };
const cut = { start: 40, end: 43 };
const call: CutAssessment = { ...cut, index: 1, verdict: "ask", reason: "A different take." };
const review: CutReview = { original, proposed, firstCut: false, cuts: [{ removed: { start: 5, end: 10 }, at: 5, beforeClip: 0 }, { removed: cut, at: 35, beforeClip: 1 }] };
const target = { ...callToPrepare({} as Change, call, cut, original, review)!, key: "call-2" };
const drafts = new Map();
const plans = new Map();
function Review({ upcoming = [target], paused = false, opened }: { upcoming?: ReviewTarget[]; paused?: boolean; opened?: { version: string; removed: TimeRange; key?: string } }) {
  const parked = usePrepareReview({ ...project, mediaPaused: paused }, 0, upcoming, drafts, plans, opened);
  return <output data-next={parked?.key} data-open-file={opened?.key && plans.get(opened.key)?.after.window?.url} />;
}

let root: Root;
let host: HTMLDivElement;
beforeEach(() => {
  drafts.clear();
  plans.clear();
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  root = createRoot(host);
  usePlayerStore.setState({ time: 0, seeks: 0, scrubGesture: undefined, playing: false, playbackReady: false });
  vi.spyOn(api, "renders").mockResolvedValue({ renders: [] });
  vi.spyOn(api, "preparePlayback").mockResolvedValue(undefined);
  vi.spyOn(api, "cutPlaybackFile").mockRejectedValue(new Error("No standalone file"));
});
afterEach(async () => {
  await act(() => root.unmount());
  usePlayerStore.setState({ time: 0, seeks: 0, scrubGesture: undefined, playing: false, playbackReady: false });
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("backs off a whole pass when memory is low, then retries the skipped cuts", async () => {
  const upcoming = Array.from({ length: 100 }, (_, i) => ({
    ...target, key: "cut-" + i, before: { ...original, version: "original-" + i },
  }));
  const files = vi.mocked(api.cutPlaybackFile).mockRejectedValue(new ScarletApiError(409, "playback_deferred", "Busy"));
  await act(() => root.render(<Review upcoming={upcoming} />));
  expect(files.mock.calls.length).toBeLessThanOrEqual(4);
  expect(api.preparePlayback).not.toHaveBeenCalled();
  const skipped = files.mock.calls.length;
  await act(() => vi.advanceTimersByTimeAsync(1_999));
  expect(files).toHaveBeenCalledTimes(skipped);
  files.mockImplementation(async (_, version, range) => ({ ...range, url: version + range.start }));
  await act(() => vi.advanceTimersByTimeAsync(1));
  expect(files.mock.calls.length).toBeGreaterThan(skipped);
  expect(files.mock.calls[skipped]?.[2]).toEqual(files.mock.calls[0]?.[2]);
  expect(plans.get("cut-0")?.before.window?.url).toBeTruthy();
});

it("lets an explicitly opened card through a deferred background pass and cancels its timer on close", async () => {
  const sections = vi.mocked(api.preparePlayback).mockRejectedValue(new ScarletApiError(204, "playback_deferred", "Busy"));
  const upcoming = [{ key: "first", version: "other", times: [4] }, target];
  await act(() => root.render(<Review upcoming={upcoming} />));
  sections.mockClear();
  await act(() => root.render(<Review upcoming={upcoming} opened={{ version: original.version, key: target.key, removed: cut }} />));
  expect(sections.mock.calls.some(args => args[4] === true)).toBe(true);
  await act(() => root.render(null));
  sections.mockClear();
  await act(() => vi.advanceTimersByTimeAsync(60_000));
  expect(sections).not.toHaveBeenCalled();
});

it("warms the next join on the edited clock first, then the original footage, before the editor opens the first cut", async () => {
  await act(() => root.render(<Review />));
  expect(usePlayerStore.getState().playing).toBe(false);
  expect(vi.mocked(api.preparePlayback).mock.calls.map(([, version, times]) => [version, times])).toEqual([
    ["proposed", [33, 35, 38 - 1 / project.settings.fps]], ["original", [38, 43, 40]],
  ]);
});

it("waits for playable foreground media through a cold Play, buffering and a seek", async () => {
  const video = document.createElement("video");
  const ready = vi.spyOn(video, "readyState", "get").mockReturnValue(1);
  vi.spyOn(video, "paused", "get").mockReturnValue(false);
  player.attach(video);
  try {
    video.dispatchEvent(new Event("play"));
    video.dispatchEvent(new Event("waiting"));
    await act(() => root.render(<Review />));
    await vi.advanceTimersByTimeAsync(500);
    expect(api.preparePlayback).not.toHaveBeenCalled();

    video.dispatchEvent(new Event("seeking"));
    ready.mockReturnValue(2);
    video.dispatchEvent(new Event("seeked"));
    await vi.advanceTimersByTimeAsync(500);
    expect(api.preparePlayback).not.toHaveBeenCalled();

    ready.mockReturnValue(4);
    video.dispatchEvent(new Event("playing"));
    await vi.advanceTimersByTimeAsync(250);
    expect(api.preparePlayback).toHaveBeenCalledTimes(2);
  } finally {
    player.detach();
  }
});

it("prepares just the next call when a neighboring proposed cut would remove part of its lead-in", async () => {
  const adjacent = { ...review, cuts: [...review.cuts, { at: 34, removed: { start: 38, end: 39 }, beforeClip: 1 }] };
  const next = callToPrepare({ id: "pass" } as Change, call, cut, original, adjacent);
  const draft = { ...timelineFromKeepRanges(project.id, "camera", [{ start: 0, end: 40 }, { start: 43, end: 60 }]), version: "single" };
  const request = vi.spyOn(api, "cutReviewDraft").mockResolvedValue({ draft, ontoVersion: original.version, removed: [cut] });
  usePlayerStore.setState({ playing: true, playbackReady: true });
  await act(() => root.render(<Review upcoming={[next!]} />));
  await vi.advanceTimersByTimeAsync(250);
  expect(request).toHaveBeenCalledWith("pass", [0, 2], original.version, expect.any(AbortSignal));
  expect(vi.mocked(api.preparePlayback).mock.calls.map(([, version, times]) => [version, times])).toEqual([
    ["single", [38, 40, 43 - 1 / project.settings.fps]], ["original", [38, 43, 40]],
  ]);
});

it("cancels on pause of media processing, but allows a real viewer to take over an unfinished render", async () => {
  vi.mocked(api.preparePlayback).mockImplementation(() => new Promise(() => {}));
  usePlayerStore.setState({ playing: true, playbackReady: true });
  await act(() => root.render(<Review />));
  await vi.advanceTimersByTimeAsync(250);
  // Both sides are asked for at once.
  expect(vi.mocked(api.preparePlayback)).toHaveBeenCalledTimes(2);
  const signal = vi.mocked(api.preparePlayback).mock.calls[0]![3];
  await act(() => root.render(<Review paused />));
  expect(signal.aborted).toBe(true);
  await act(() => root.render(<Review />));
  await vi.advanceTimersByTimeAsync(250);
  const handoff = vi.mocked(api.preparePlayback).mock.calls[2]![3];
  await act(() => root.render(<Review upcoming={[]} opened={{ version: original.version, removed: cut }} />));
  expect(handoff.aborted).toBe(false);
  await vi.advanceTimersByTimeAsync(1000);
  expect(handoff.aborted).toBe(true);
});

it("plans two visible calls, warms two sides at a time and retains work across a change in review order", async () => {
  const second = { ...callToPrepare({} as Change, { ...call, index: 0 }, { start: 5, end: 10 }, original, review)!, key: "call-1" };
  const third = { ...target, key: "call-3", cut: { start: 41, end: 43 } };
  const prepare = vi.mocked(api.preparePlayback);
  const waiting: (() => void)[] = [];
  prepare.mockImplementation(() => new Promise<void>(resolve => { waiting.push(resolve); }));
  await act(() => root.render(<Review upcoming={[second, target, third]} />));
  // Both calls get a plan, but only the first call occupies the two preparation connections.
  const asked = () => prepare.mock.calls.map(([, version, times]) => [version, times[0]]);
  expect(asked()).toEqual([["proposed", 3], ["original", 3]]);
  expect(api.renders).toHaveBeenCalledTimes(2);
  expect(plans.get(second.key)?.before.version).toBe(original.version);
  expect(plans.get(target.key)?.before.version).toBe(original.version);
  await act(async () => waiting.shift()!());
  expect(asked().slice(2)).toEqual([["proposed", 33]]);
  await act(() => root.render(<Review upcoming={[target, second, third]} />));
  expect(prepare).toHaveBeenCalledTimes(3);
  expect(prepare.mock.calls.every(call => !call[3].aborted)).toBe(true);
  await act(async () => { for (const ready of waiting.splice(0)) ready(); });
  expect(asked().slice(3)).toEqual([["original", 38], ["proposed", 34]]);
  await act(async () => { for (const ready of waiting.splice(0)) ready(); });
  expect(asked().slice(5)).toEqual([["original", 39]]);
  await act(async () => waiting.shift()!());
});


it("publishes a streaming plan immediately, asks for both short files at once and upgrades each side only after its own is ready", async () => {
  const makeWindow = vi.mocked(api.cutPlaybackFile);
  const complete: (() => void)[] = [];
  makeWindow.mockImplementation(async (_, version, range) => {
    await new Promise<void>(resolve => { complete.push(resolve); });
    return { url: `file/${version}`, ...range };
  });
  const output: PreparedCut[] = [];
  const done = prepareCut(project.id, 30, target, new AbortController().signal, drafts, plan => output.push(plan));
  await vi.advanceTimersByTimeAsync(0);
  expect(output).toHaveLength(1);
  expect(output[0]?.after.window).toBeUndefined();
  expect(makeWindow.mock.calls.map(([, version, range]) => [version, range])).toEqual([
    ["proposed", { start: 976 / 30, end: 1141 / 30 }], ["original", { start: 1126 / 30, end: 1351 / 30 }],
  ]);
  complete.shift()!();
  await vi.advanceTimersByTimeAsync(0);
  expect(output[1]!.after.window?.url).toBe("file/proposed");
  expect(output[1]!.before.window).toBeUndefined();
  complete.shift()!();
  await done;
  expect(output[2]!.before.window?.url).toBe("file/original");
  expect(api.preparePlayback).not.toHaveBeenCalled();
});

it("uses a completed full file without asking the encoder for either windows or fragments", async () => {
  vi.mocked(api.renders).mockImplementation(async (_, query) => ({ renders: [
    { id: `render-${query?.version}`, key: "full", state: "done" } as Render,
  ], fullRenderKeys: { context: "context", preview: "full", delivery: "delivery" } }));
  await act(() => root.render(<Review />));
  expect(plans.get(target.key)?.after.file).toContain("/renders/render-proposed/file");
  expect(plans.get(target.key)?.before.file).toContain("/renders/render-original/file");
  expect(api.cutPlaybackFile).not.toHaveBeenCalled();
  expect(api.preparePlayback).not.toHaveBeenCalled();
});

it("promotes a full render that finishes after lookup and reuses it for a different cut on the same version", async () => {
  const nextCut = review.cuts[0]!.removed;
  const next = { ...callToPrepare({} as Change, { ...call, index: 0 }, nextCut, original, review)!, key: "call-1" };
  vi.mocked(api.cutPlaybackFile).mockImplementation(async (_, version) => ({
    url: `full/${version}`, full: true, start: 0, end: version === original.version ? 60 : 52,
  }));
  // The same cut under a third key waits for the first, then has its files without asking.
  const again = { ...target, key: "call-3" };
  await act(() => root.render(<Review upcoming={[target, next, again]} />));
  for (const key of [target.key, next.key, again.key]) {
    const cut = plans.get(key)!;
    expect([cut.before.file, cut.after.file]).toEqual(["full/original", "full/proposed"]);
    expect([cut.before.window, cut.after.window]).toEqual([undefined, undefined]);
  }
  expect(api.cutPlaybackFile).toHaveBeenCalledTimes(4);
  expect(api.preparePlayback).not.toHaveBeenCalled();
});

it("keeps long Before listens on the timeline stream and clips a file to the actual end frame", async () => {
  const selected = { start: 40, end: 59 };
  const edit = { ...timelineFromKeepRanges(project.id, "camera", [{ start: 0, end: 40 }, { start: 59, end: 60 }]), version: "long-cut" };
  const window = vi.mocked(api.cutPlaybackFile).mockImplementation(async (_, version, range) => ({ url: version, ...range }));
  await act(() => root.render(<Review upcoming={[{ key: "long", cut: selected, before: original, applied: true, after: { version: edit, removed: [selected] } }]} />));
  expect(window.mock.calls.map(([, version, range]) => [version, range])).toEqual([
    [edit.version, { start: 1126 / 30, end: 41 }],
  ]);
  expect(vi.mocked(api.preparePlayback).mock.calls.map(([, version, times]) => [version, times])).toEqual([
    [original.version, [36, 56, 40]], [original.version, [44, 48, 52]],
  ]);
});

it.each([0, 0.5])("prepares both audible ends of a staged 78-second Before, then every skipped section once (offset %s)", async offset => {
  const before = { ...timelineFromKeepRanges(project.id, "camera", [{ start: 3.7, end: 1673.56 }]), version: "earlier" };
  const cut = { start: 518.518 + offset, end: 596.162 + offset };
  await act(() => root.render(<Review upcoming={[{ key: "seekable", cut, before }]} />));
  const batches = vi.mocked(api.preparePlayback).mock.calls.map(([, , times]) => times);
  const sections = planPlaybackSegments(project, before).filter(s => s.end > cut.start - 2 && s.start < cut.end + 2);
  expect(batches.every(times => times.length <= 3)).toBe(true);
  expect(batches.flat().sort((a, b) => a - b)).toEqual(sections.map(s => s.start));
  const landing = sections.find(s => s.end > cut.end - 3)!.start;
  const join = sections.find(s => s.end > cut.end)!.start;
  expect(landing === join).toBe(offset === 0);
  expect(batches[0]!.slice(0, 2)).toEqual([sections[0]!.start, landing]);
  // Both short passages play before the editor needs any of the skipped middle.
  const audible = sections.filter(s => s.start < cut.start + 3 || s.end > cut.end - 3);
  expect(batches.flat().slice(0, audible.length).sort((a, b) => a - b)).toEqual(audible.map(s => s.start));
});

it("keeps an open cut's work through cold Play, fills it beside other decisions and cancels stale batches", async () => {
  const long = { key: "long", cut: { start: 3, end: 54 }, before: original, applied: true };
  const opened = { key: long.key, removed: long.cut, version: original.version };
  const next = { key: "next", version: "edited", times: [20] };
  const later = { key: "later", version: "edited", times: [24] };
  const waiting: (() => void)[] = [];
  const calls = vi.mocked(api.preparePlayback).mockImplementation(() => new Promise<void>(done => { waiting.push(done); }));
  await act(() => root.render(<Review upcoming={[long, next, later, { key: "last", version: "edited", times: [28] }]} opened={opened} />));
  expect(calls).toHaveBeenCalledTimes(2);
  await act(async () => usePlayerStore.setState({ playing: true, playbackReady: false }));
  expect(calls.mock.calls.every(call => !call[3].aborted)).toBe(true);
  await act(async () => { for (const done of waiting.splice(0)) done(); });
  expect(calls).toHaveBeenCalledTimes(2);
  await act(async () => usePlayerStore.setState({ playbackReady: true }));
  expect(calls.mock.calls.slice(2).map(([, version, times]) => [version, times])).toEqual([
    [original.version, [8, 12, 16]], ["edited", later.times],
  ]);
  await act(async () => usePlayerStore.setState({ playbackReady: false }));
  expect(calls.mock.calls[2]![3].aborted).toBe(false);
  await act(() => root.render(<Review upcoming={[later]} />));
  expect(calls.mock.calls[2]![3].aborted).toBe(true);
  expect(calls.mock.calls[3]![3].aborted).toBe(false);
  await act(async () => { for (const done of waiting.splice(0)) done(); });
  await act(async () => usePlayerStore.setState({ playbackReady: true }));
  expect(calls).toHaveBeenCalledTimes(4);
});

it("promotes a queued middle passage when its cut opens before a movie slot frees up", async () => {
  const long = { key: "long", cut: { start: 3, end: 54 }, before: original, applied: true };
  const opened = { key: long.key, removed: long.cut, version: original.version };
  const upcoming = [long, target];
  const waiting: (() => void)[] = [];
  vi.mocked(api.cutPlaybackFile).mockImplementation(async (_, version, range) => {
    await new Promise<void>(finish => { waiting.push(finish); });
    return { url: version, ...range };
  });
  const calls = vi.mocked(api.preparePlayback);
  await act(async () => root.render(<Review upcoming={upcoming} />));
  // Both movies for the other cut are pending. Only the long cut's ends have reached the engine.
  expect(waiting).toHaveLength(2);
  expect(calls.mock.calls.map(call => call[2])).toEqual([[0, 52, 4]]);
  await act(async () => root.render(<Review upcoming={upcoming} opened={opened} />));
  expect(calls).toHaveBeenCalledTimes(1);
  await act(async () => waiting.shift()!());
  expect(calls.mock.calls[1]?.[2]).toEqual([8, 12, 16]);
  expect(calls.mock.calls[1]?.[4]).toBe(true);
});

it("follows a settled jump before either end or After finishes, then fills forward without revisiting completed sections", async () => {
  const cut = { start: 3, end: 54 };
  const edited = { ...timelineFromKeepRanges(project.id, "camera", [{ start: 0, end: 3 }, { start: 54, end: 60 }]), version: "short" };
  const long = { key: "long", cut, before: original, applied: true, after: { version: edited, removed: [cut] } };
  const opened = { key: long.key, removed: cut, version: original.version };
  let finishAfter!: () => void;
  const files = vi.mocked(api.cutPlaybackFile).mockImplementation(async (_, version, range) => {
    await new Promise<void>(resolve => { finishAfter = resolve; });
    return { url: version, ...range };
  });
  const ready: (() => void)[] = [];
  const calls = vi.mocked(api.preparePlayback).mockImplementation(() => new Promise<void>(done => { ready.push(done); }));
  const batches = () => calls.mock.calls.map(([, , times]) => times);
  await act(() => root.render(<Review upcoming={[long]} opened={opened} />));
  expect(batches()).toEqual([[0, 52, 4]]);
  const gesture = new AbortController();
  await act(() => {
    usePlayerStore.setState({ scrubGesture: gesture.signal });
    for (let t = 11; t <= 37; t++) usePlayerStore.getState().setTime(t, true);
  });
  expect(calls).toHaveBeenCalledTimes(1);
  await act(() => usePlayerStore.setState({ scrubGesture: undefined }));
  expect(batches()).toEqual([[0, 52, 4], [36, 40]]);
  expect(files.mock.calls[0]![3].aborted).toBe(false);
  expect(calls.mock.calls[0]![3].aborted).toBe(false);
  await act(() => {
    for (let t = 37; t < 47; t += 1 / 30) usePlayerStore.getState().setTime(t);
  });
  expect(calls).toHaveBeenCalledTimes(2);
  await act(async () => ready[1]!());
  expect(batches()[2]).toEqual([44, 48]);
  await act(async () => { finishAfter(); ready[0]!(); });
  for (let n = 2; n < ready.length; n++) await act(async () => ready[n]!());
  expect(batches().flat().sort((a, b) => a - b)).toEqual(Array.from({ length: 14 }, (_, i) => i * 4));
  expect(plans.get(long.key)?.after.window?.url).toBe(edited.version);
});

it("moves one slot to a deep seek, keeps the adjacent review, and ignores repeated seeks within a running batch", async () => {
  const long = { key: "long", cut: { start: 3, end: 54 }, before: original, applied: true };
  const opened = { key: long.key, removed: long.cut, version: original.version };
  const next = { key: "next", version: "next", times: [20] };
  const calls = vi.mocked(api.preparePlayback).mockImplementation((_, version, times) =>
    version === original.version && times[0] === 0 ? Promise.resolve() : new Promise(() => {}));
  await act(() => root.render(<Review upcoming={[long, next]} opened={opened} />));
  expect(calls).toHaveBeenCalledTimes(3);
  const adjacent = calls.mock.calls.find(([, version]) => version === next.version)!;
  const old = calls.mock.calls.find(([, , times]) => times[0] === 8)!;
  await act(() => usePlayerStore.getState().setTime(33, true));
  expect(old[3].aborted).toBe(true);
  expect(adjacent[3].aborted).toBe(false);
  expect(calls.mock.calls[3]![2]).toEqual([32, 36, 40]);
  await act(() => usePlayerStore.getState().setTime(40.1, true));
  expect(calls).toHaveBeenCalledTimes(4);
  expect(calls.mock.calls[3]![3].aborted).toBe(false);
});

it("retains the next review candidate while the currently open cut gets its own file, dropping a superseded response", async () => {
  const files = vi.mocked(api.cutPlaybackFile);
  let arrive!: () => void;
  files.mockImplementationOnce(async (_, version, range) => {
    await new Promise<void>(finish => { arrive = finish; });
    return { url: version, ...range };
  }).mockImplementation(async (_, version, range) => ({ url: version, ...range }));
  const other = { ...target, key: "another" };
  await act(() => root.render(<Review upcoming={[target, other]} opened={{ key: target.key, version: original.version, removed: cut }} />));
  expect(files).toHaveBeenCalledTimes(2);
  expect(plans.get(target.key).after.window).toBeUndefined();
  await act(() => root.render(<Review upcoming={[other]} />));
  expect(files.mock.calls[0]?.[3].aborted).toBe(true);
  await act(async () => arrive());
  expect(plans.get(target.key).after.window).toBeUndefined();
  expect(plans.get(other.key).after.window.url).toBe(proposed.version);
});

it("updates an open cut with its completed file and makes the next cut available under a distinct key", async () => {
  vi.mocked(api.cutPlaybackFile).mockImplementation(async (_, version, range) => ({ url: version, ...range }));
  const next = { ...target, key: "next" };
  await act(() => root.render(<Review upcoming={[target, next]} opened={{ key: target.key, version: original.version, removed: cut }} />));
  expect(host.querySelector("output")?.dataset).toMatchObject({ next: "next", openFile: "proposed" });
  expect(api.cutPlaybackFile).toHaveBeenCalledTimes(2); // These two decisions reuse the same version, range and file.
});

it("rechecks temporary review audio when another decision needs the same passage", async () => {
  vi.mocked(api.cutPlaybackFile).mockImplementation(async (_, version, range) => ({ url: version, ...range, temporaryLevels: true }));
  const next = { ...target, key: "next" };
  await act(() => root.render(<Review upcoming={[target, next]} opened={{ key: target.key, version: original.version, removed: cut }} />));
  expect(api.cutPlaybackFile).toHaveBeenCalledTimes(4);
});

it("prepares every section once, starts the next edit before a long tail and leaves the player alone", async () => {
  const sections = Array.from({ length: 12 }, (_, i) => ({ start: i * 4, end: (i + 1) * 4 }));
  const queue = reviewPlaybackQueue(original.version, sections);
  const edit = { changeId: "title", spot: 0, label: "Title", previous: [], range: { start: 1, end: 21 } };
  queue.addPassage(reviewPassage(edit, 48));
  queue.addPassage(reviewPassage(edit, 48, edit.range, { start: 43, end: 47 }));
  queue.addPassage({ start: 4, end: 8 });
  const waiting: (() => void)[] = [];
  const calls = vi.mocked(api.preparePlayback).mockImplementation(() => new Promise<void>(done => { waiting.push(done); }));
  const upcoming = queue.finish();
  await act(() => root.render(<Review upcoming={upcoming} />));
  const starts = () => calls.mock.calls.map(([, , times]) => times);
  expect(starts()).toEqual([[0, 4, 8], [40, 44]]);
  expect(api.cutPlaybackFile).not.toHaveBeenCalled();
  expect(host.querySelector("output")?.dataset.next).toBeUndefined();
  await act(async () => usePlayerStore.setState({ playing: true, playbackReady: false }));
  expect(calls.mock.calls[0]![3].aborted).toBe(false);
  await act(async () => { for (const ready of waiting.splice(0)) ready(); });
  expect(calls).toHaveBeenCalledTimes(2);
  await act(async () => usePlayerStore.setState({ playbackReady: true }));
  expect(starts()).toEqual([[0, 4, 8], [40, 44], [12, 16, 20]]);
  await act(() => root.render(<Review upcoming={upcoming} paused />));
  expect(calls.mock.calls[2]![3].aborted).toBe(true);
});

it("keeps the next cut ready beside ordinary edits and drops sections from the previous version", async () => {
  const upcoming = (version: string) => {
    const queue = reviewPlaybackQueue(version, [{ start: 0, end: 4 }]);
    queue.addPassage({ start: 0, end: 4 });
    queue.addCut(target.key, target);
    return queue.finish();
  };
  vi.mocked(api.cutPlaybackFile).mockImplementation(async (_, version, range) => ({ url: version, ...range }));
  const calls = vi.mocked(api.preparePlayback).mockImplementation(() => new Promise(() => {}));
  await act(() => root.render(<Review upcoming={upcoming("one")} />));
  expect(host.querySelector("output")?.dataset.next).toBe(target.key);
  await act(() => root.render(<Review upcoming={upcoming("two")} />));
  expect(calls.mock.calls[0]![3].aborted).toBe(true);
  expect(calls.mock.calls.map(([, version]) => version)).toEqual(["one", "two"]);
  expect(api.cutPlaybackFile).toHaveBeenCalledTimes(2);
});

it("leaves room for the player when opening a cut already being prepared in a 70-item review", async () => {
  const before = { ...timelineFromKeepRanges(project.id, "camera", [{ start: 0, end: 900 }]), version: "before" };
  const cuts = Array.from({ length: 70 }, (_, index) => ({ start: 6 + index * 12, end: 7 + index * 12 }));
  const after = { ...timelineFromKeepRanges(project.id, "camera", [...cuts.map(({ start }, index) => ({
    start: cuts[index - 1]?.end ?? 0, end: start,
  })), { start: cuts.at(-1)!.end, end: 900 }]), version: "after" };
  const upcoming = cuts.map((cut, i) => ({ key: "call-" + i, before, cut, after: { version: after, removed: cuts } }));
  const pending: (() => void)[] = [];
  const files = vi.mocked(api.cutPlaybackFile).mockImplementation(async (_, version, range) => {
    await new Promise<void>(finish => { pending.push(finish); });
    return { url: version, ...range };
  });
  const open = (index: number) => ({ key: upcoming[index]!.key, version: before.version, removed: cuts[index]! });
  const live = () => files.mock.calls.filter(call => !call[3].aborted);
  await act(async () => root.render(<Review upcoming={upcoming} />));
  await act(async () => root.render(<Review upcoming={upcoming} opened={open(0)} />));
  // Two connections can already be carrying stills. Leave two more for the player's own sections,
  // even if neither of the review movies finishes while the editor waits.
  expect(live()).toHaveLength(2);
  expect(files).toHaveBeenCalledTimes(2);
  expect(live().map(call => call[1])).toEqual(["after", "before"]);
  await act(async () => usePlayerStore.setState({ playing: true, playbackReady: false }));
  await act(async () => { for (const finish of pending.splice(0)) finish(); });
  expect(plans.get(upcoming[0]!.key)?.after.window?.url).toBe("after");
  expect(files).toHaveBeenCalledTimes(2);
  files.mockClear();
  await act(async () => usePlayerStore.setState({ playbackReady: true }));
  expect(files).toHaveBeenCalledTimes(2);
  const reordered = [...upcoming.slice(42), ...upcoming.slice(0, 42)];
  await act(async () => root.render(<Review upcoming={reordered} opened={open(42)} />));
  expect(live()).toHaveLength(2);
  expect(live().every(call => call[4] && call[2].start > 400)).toBe(true);
  await act(async () => { for (const finish of pending.splice(0)) finish(); });
  expect(plans.get(upcoming[42]!.key)?.after.window?.url).toBe("after");
});

it("releases the other side of a failed comparison so the next decision can use both slots", async () => {
  const files = vi.mocked(api.cutPlaybackFile).mockImplementationOnce(() => new Promise(() => {}));
  vi.mocked(api.preparePlayback).mockRejectedValueOnce(new Error("Lost connection"));
  await act(() => root.render(<Review upcoming={[target]} />));
  expect(files.mock.calls[0]![1]).toBe(proposed.version);
  expect(files.mock.calls[0]![3].aborted).toBe(true);
  files.mockClear().mockImplementation(() => new Promise(() => {}));
  await act(() => root.render(<Review upcoming={[{ ...target, key: "next", cut: { start: 41, end: 43 } }]} />));
  expect(files).toHaveBeenCalledTimes(2);
});

it("never warms a deferred comparison on its saved clock", () => {
  const edit = { changeId: "trim", spot: 0, label: "Cut", range: cut, previous: [], beforeCut: { version: "old", removed: cut } };
  expect(editToPrepare({ ...edit, comparisonPending: true }, undefined, [edit])).toBeUndefined();
  expect(editToPrepare({ ...edit, beforeCut: { ...edit.beforeCut, version: "rebuilt" } }, undefined, [edit])?.before).toBe("rebuilt");
});
