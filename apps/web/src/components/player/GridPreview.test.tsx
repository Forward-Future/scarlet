// @vitest-environment happy-dom
import { act, useState, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { fullRenderContext } from "@scarlet/shared";
import { planPlaybackSegments, timelineDuration } from "@scarlet/timeline";
import { api, clientForDevice } from "../../lib/client";
import * as clients from "../../lib/client";
import * as cutStream from "../../lib/cutStream";
import { buildDb, PRJ } from "../../lib/mock/fixtures";
import { usePlayerStore } from "../../stores/player";
import { previewRevision } from "../../stores/projectTabs";
import { GridPreview } from "./GridPreview";

const db = buildDb();
const project = db.projects.find(p => p.id === PRJ)!;
const timeline = db.timelines[project.head!]!;
const cut = { project, timeline, playbackWindows: true };
const props = { projectId: PRJ, name: "Interview", initialTime: 2, onSelect: vi.fn(), onExpand: vi.fn(), onTime: vi.fn(), onPlaying: vi.fn() };
const fetchFrame = vi.fn<typeof fetch>(() => new Promise(() => {}));
const sessions = new Map<HTMLVideoElement, cutStream.CutStreamSession>();
let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", fetchFrame);
  vi.spyOn(api, "workspace").mockResolvedValue(cut);
  vi.spyOn(api, "renders").mockResolvedValue({ renders: [] });
  vi.spyOn(api, "waveform").mockRejectedValue(new Error("Not cached"));
  vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
  vi.spyOn(cutStream, "openCutStream").mockImplementation((el, _, start) => {
    el.currentTime = start;
    const session = { seek: vi.fn(), finishSeek: vi.fn(), sourceTime: () => el.currentTime, dispose: vi.fn(), async bufferThrough() {} };
    sessions.set(el, session);
    return session;
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  sessions.clear();
  host.remove();
  usePlayerStore.setState({ muted: false });
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

function Preview({ playing: initial = false, ...extra }: Partial<ComponentProps<typeof GridPreview>>) {
  const [playing, setPlaying] = useState(initial);
  return <GridPreview {...props} {...extra} playing={playing} onPlaying={value => {
    props.onPlaying(value);
    setPlaying(value);
  }} />;
}
const show = (extra: Partial<ComponentProps<typeof GridPreview>> = {}) => act(async () => {
  root.render(<Preview {...extra} />);
});
const click = (label: string) => act(async () => host.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!.click());
const scrub = (time: number) => act(async () => {
  const range = host.querySelector("input")!;
  range.value = String(time);
  range.dispatchEvent(new Event("input", { bubbles: true }));
  range.dispatchEvent(new Event("pointerup", { bubbles: true }));
});

it.runIf(process.platform === "darwin")("keeps grid tiles steady while loading and the scrubber directly below the fitted video", async () => {
  const examples = [];
  for (const [width, height] of [[1920, 1080], [1080, 1920], [1080, 1080]] as const) {
    const settings = { ...project.settings, width, height };
    let finish!: () => void;
    vi.mocked(api.workspace).mockReturnValueOnce(new Promise(resolve => {
      finish = () => resolve({ ...cut, project: { ...project, settings } });
    }));
    await act(async () => root.render(null));
    await show({ previewAspect: width / height });
    const loading = host.innerHTML;
    await act(async () => finish());
    examples.push({ aspect: width / height, loading, markup: host.innerHTML });
  }
  const { checkGridPreviewLayout } = await import("../../../test/gridPreviewLayout");
  checkGridPreviewLayout(examples);
}, 120_000);

it("skips waveforms and plays the video from the scrubbed position when its picture is clicked", async () => {
  const peer = clientForDevice("peer");
  vi.spyOn(peer, "workspace").mockResolvedValue(cut);
  vi.spyOn(peer, "renders").mockResolvedValue({ renders: [] });
  vi.spyOn(peer, "waveform").mockRejectedValue(new Error("Not cached"));
  const loader = vi.spyOn(cutStream, "playbackLoader");
  await show({ device: "peer", speed: 1.75 });
  await scrub(4);
  expect(api.workspace).not.toHaveBeenCalled();
  expect(peer.workspace).toHaveBeenCalledWith(PRJ);
  expect(peer.waveform).not.toHaveBeenCalled();
  expect(host.querySelector(".grid-preview-controls button, .grid-preview-track svg")).toBeNull();
  expect(host.querySelector(".grid-preview-picture")?.getAttribute("aria-label")).toBe("Play Interview");
  expect(props.onSelect).not.toHaveBeenCalled();
  const frame = new URL(String(fetchFrame.mock.calls.at(-1)![0]));
  expect(frame.pathname).toContain(`/devices/to/peer/api/projects/${PRJ}/versions/${timeline.version}/frame`);
  expect(frame.searchParams.get("frame")).toBe(String(Math.floor(4 * project.settings.fps)));
  expect(cutStream.openCutStream).not.toHaveBeenCalled();
  await click("Play Interview");
  expect(loader).toHaveBeenCalledWith(PRJ, timeline.version, project.settings.fps, peer);
  const video = host.querySelector("video")!;
  expect(video.muted).toBe(false);
  expect(video.playbackRate).toBe(1.75);
  expect(cutStream.openCutStream).toHaveBeenCalledWith(video, planPlaybackSegments(project, timeline), 4,
    expect.objectContaining({ windowFps: project.settings.fps }), expect.any(Function));
  await scrub(5);
  expect(sessions.get(video)!.seek).toHaveBeenCalledWith(5);
  expect(sessions.get(video)!.finishSeek).toHaveBeenCalledOnce();
  expect(props.onTime).toHaveBeenLastCalledWith(5);
  expect(props.onSelect).toHaveBeenCalledOnce();
  expect(host.querySelector(".grid-preview-picture")?.getAttribute("aria-label")).toBe("Pause Interview");
  await click("Pause Interview");
  expect(props.onSelect).toHaveBeenCalledTimes(2);
  expect(props.onPlaying).toHaveBeenLastCalledWith(false);
  expect(host.querySelector(".grid-preview-picture")?.getAttribute("aria-label")).toBe("Play Interview");
});

it("holds just the pressed grid video at fast speed without selecting a different project", async () => {
  await show({ speed: 1.25 });
  const picture = host.querySelector<HTMLButtonElement>(".grid-preview-picture")!;
  const video = host.querySelector("video")!;
  vi.useFakeTimers();
  try {
    for (const playing of [false, true]) {
      if (playing) await click("Play Interview");
      props.onSelect.mockClear();
      await act(async () => {
        picture.focus();
        picture.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, isPrimary: true, pointerId: 1 }));
        vi.advanceTimersByTime(350);
      });
      expect([picture.getAttribute("aria-label"), video.playbackRate]).toEqual(["Pause Interview", 1.5]);
      await act(async () => {
        picture.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerId: 1 }));
        picture.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
      });
      expect(props.onSelect).not.toHaveBeenCalled();
      expect(document.activeElement).not.toBe(picture);
      expect(picture.getAttribute("aria-label")).toBe(playing ? "Pause Interview" : "Play Interview");
      expect(video.playbackRate).toBe(1.25);
    }
  } finally { vi.useRealTimers(); }
});

it("leaves playback to the destination window when selecting a linked project reloads it", async () => {
  const switchDevice = vi.fn();
  await show({ onSwitchDevice: switchDevice });
  await click("Play Interview");
  expect(switchDevice).toHaveBeenCalledExactlyOnceWith(true);
  expect(HTMLMediaElement.prototype.play).not.toHaveBeenCalled();
  expect(cutStream.openCutStream).not.toHaveBeenCalled();
});

it("follows source cuts and stops at the edit end in the native demo", async () => {
  vi.spyOn(clients, "IS_MOCK", "get").mockReturnValue(true);
  vi.spyOn(api, "frameUrl").mockImplementation((id, time) => `/scrub/${id}-${time}.webp`);
  vi.spyOn(api, "renderFileUrl").mockReturnValue("/sample.mp4");
  await show();
  expect(host.querySelector("img")?.src).toContain("-4.5.webp");
  await click("Play Interview");
  expect(cutStream.openCutStream).not.toHaveBeenCalled();
  const video = host.querySelector("video")!;
  Object.defineProperty(video, "readyState", { value: 1 });
  await act(async () => { video.dispatchEvent(new Event("loadedmetadata")); });
  expect(video.currentTime).toBe(4.5);
  await scrub(11.25);
  expect(video.currentTime).toBe(13.75);
  video.currentTime = 14.25;
  await act(async () => { video.dispatchEvent(new Event("timeupdate")); });
  expect(video.currentTime).toBe(15.25);
  expect(props.onTime).toHaveBeenLastCalledWith(11.75);
  video.currentTime = 19.75;
  await act(async () => { video.dispatchEvent(new Event("timeupdate")); });
  expect(props.onTime).toHaveBeenLastCalledWith(16);
  expect(props.onPlaying).toHaveBeenLastCalledWith(false);
});

it("uses an existing preview at the right nonzero position and uses the stream if the file fails", async () => {
  const full = db.renders.find(r => r.kind === "full")!;
  const preview = { ...full, state: "done" as const, projectId: project.id, version: timeline.version, key: "cached", range: null };
  vi.mocked(api.renders).mockResolvedValue({
    fullRenderKeys: { context: fullRenderContext(project), preview: "cached", delivery: "delivery" },
    renders: [preview],
  });
  await show();
  await click("Play Interview");
  const video = host.querySelector("video")!;
  expect(video.src).toBe(api.renderFileUrl(preview.id));
  expect(video.muted).toBe(false);
  await act(async () => usePlayerStore.setState({ muted: true }));
  expect(video.muted).toBe(true);
  await act(async () => usePlayerStore.setState({ muted: false }));
  expect(video.muted).toBe(false);
  expect(HTMLMediaElement.prototype.play).toHaveBeenCalledOnce();
  expect(cutStream.openCutStream).not.toHaveBeenCalled();
  await scrub(5);
  Object.defineProperty(video, "readyState", { value: 1 });
  await act(async () => { video.dispatchEvent(new Event("loadedmetadata")); });
  expect(video.currentTime).toBe(5);
  await act(async () => { video.dispatchEvent(new Event("error")); });
  expect(host.textContent).toContain("Click to retry");
  await click("Play Interview");
  expect(vi.mocked(cutStream.openCutStream).mock.calls[0]![2]).toBe(5);
});

it("pauses before starting another picture in either direction and keeps each clock", async () => {
  const events: string[] = [];
  vi.mocked(HTMLMediaElement.prototype.play).mockImplementation(async function (this: HTMLMediaElement) {
    events.push("play " + this.currentTime);
  });
  vi.mocked(HTMLMediaElement.prototype.pause).mockImplementation(function (this: HTMLMediaElement) {
    events.push("pause " + this.currentTime);
  });
  const draw = (first: boolean) => act(async () => root.render(<>
    <GridPreview {...props} playing={first} />
    <GridPreview {...props} playing={!first} initialTime={5} name="Trailer" />
  </>));
  await draw(true);
  const [first, second] = host.querySelectorAll("video");
  await scrub(3);
  expect(sessions.get(first!)!.seek).toHaveBeenCalledWith(3);
  await draw(false);
  await draw(true);
  expect(events).toEqual(["play 2", "pause 3", "play 5", "pause 5", "play 3"]);
  expect(sessions.get(second!)!.seek).not.toHaveBeenCalled();
  await act(async () => root.render(null));
  expect(sessions.get(first!)!.dispose).toHaveBeenCalledOnce();
  expect(sessions.get(second!)!.dispose).toHaveBeenCalledOnce();
});

it.each([true, false])("expands on a double-click without briefly playing or reloading (linked: %s)", async linked => {
  const switchDevice = vi.fn();
  await show({ onSwitchDevice: linked ? switchDevice : undefined });
  const picture = host.querySelector(".grid-preview-picture")!;
  vi.useFakeTimers();
  try {
    await act(async () => {
      picture.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
      vi.advanceTimersByTime(120);
      picture.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 2 }));
      picture.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, detail: 2 }));
      vi.advanceTimersByTime(500);
    });
    expect(props.onExpand).toHaveBeenCalledOnce();
    expect(switchDevice).not.toHaveBeenCalled();
    expect(HTMLMediaElement.prototype.play).not.toHaveBeenCalled();
  } finally { vi.useRealTimers(); }
});

it("plays on a single pointer click and cancels a pending start on another gesture", async () => {
  await show();
  const picture = host.querySelector(".grid-preview-picture")!;
  vi.useFakeTimers();
  try {
    const press = () => picture.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
    await act(async () => {
      press();
      document.body.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
      vi.advanceTimersByTime(500);
    });
    expect(HTMLMediaElement.prototype.play).not.toHaveBeenCalled();
    await act(async () => { press(); });
    expect(props.onSelect).toHaveBeenCalledTimes(2);
    await act(async () => { vi.advanceTimersByTime(500); });
    expect(HTMLMediaElement.prototype.play).toHaveBeenCalledOnce();
    await act(async () => { press(); });
    expect(HTMLMediaElement.prototype.pause).toHaveBeenCalledOnce();
  } finally { vi.useRealTimers(); }
});

it("fits a restored preview as soon as its dimensions arrive without restarting the pending read", async () => {
  vi.mocked(api.workspace).mockReturnValueOnce(new Promise(() => {}));
  await show();
  expect(host.querySelector(".grid-preview[data-unsized]")).toBeTruthy();
  await show({ previewAspect: 9 / 16 });
  expect(host.querySelector("[data-unsized]")).toBeNull();
  expect(host.querySelector<HTMLElement>(".grid-preview-picture")?.style.getPropertyValue("--picture-aspect")).toBe(String(9 / 16));
  expect(host.querySelector(".grid-preview-controls input")).toBeNull();
  expect(api.workspace).toHaveBeenCalledOnce();
});

it("shows a returning grid picture immediately while rechecking the same cut, never across versions", async () => {
  const cache = new Map();
  const revision = previewRevision(project);
  await show({ cache, revision });
  await act(async () => root.render(null));
  vi.mocked(api.workspace).mockImplementation(() => new Promise(() => {}));
  await show({ cache, revision, initialTime: 4 });
  expect(host.querySelector('[aria-label="Play Interview"]')).toBeTruthy();
  expect(host.querySelector("input")?.value).toBe("4");
  expect(api.workspace).toHaveBeenCalledTimes(2);
  await act(async () => root.render(null));
  await show({ cache, revision: "changed" });
  expect(host.querySelector("video")).toBeNull();
});

it("keeps a playing clock stable across a new revision and follows the new edit when paused", async () => {
  await show({ revision: "before" });
  await click("Play Interview");
  const video = host.querySelector("video")!;
  vi.mocked(api.workspace).mockResolvedValue({ ...cut, timeline: { ...timeline, version: "new" } });
  await show({ revision: "after" });
  expect(api.workspace).toHaveBeenCalledOnce();
  video.currentTime = 3;
  await act(async () => { video.dispatchEvent(new Event("timeupdate")); });
  expect(props.onTime).toHaveBeenLastCalledWith(3);
  await click("Pause Interview");
  expect(sessions.get(video)!.dispose).toHaveBeenCalledOnce();
  expect(String(fetchFrame.mock.calls.at(-1)![0])).toContain("/versions/new/frame");
  await click("Play Interview");
  expect(vi.mocked(cutStream.openCutStream).mock.calls.at(-1)![2]).toBe(3);
});

it("uses the final real frame for the endpoint and restarts playback at the beginning", async () => {
  await show({ initialTime: timelineDuration(timeline) + 100 });
  const frame = new URL(String(fetchFrame.mock.calls.at(-1)![0]));
  expect(Number(frame.searchParams.get("frame"))).toBe(Math.ceil(timelineDuration(timeline) * project.settings.fps - 1e-6) - 1);
  await click("Play Interview");
  expect(vi.mocked(cutStream.openCutStream).mock.calls[0]![2]).toBe(0);
});

it("keeps an unavailable or empty project selectable and leaves it out of playback", async () => {
  vi.mocked(api.workspace).mockRejectedValueOnce(new Error("Disconnected"))
    .mockResolvedValueOnce({ project: { ...project, media: [] }, timeline: null });
  await show({ playing: true });
  expect(host.textContent).toContain("Preview unavailable");
  await act(async () => host.querySelector<HTMLButtonElement>(".grid-preview-retry")!.click());
  expect(host.textContent).toContain("Blank project");
  expect(host.querySelector("video")).toBeNull();
  expect(cutStream.openCutStream).not.toHaveBeenCalled();
  await click("Select Interview");
  expect(props.onSelect).toHaveBeenCalledOnce();
});

it("reloads the grid preview when another mix has the same head at a different size", async () => {
  const horizontal = { ...project, settings: { ...project.settings, width: 1920, height: 1080 } };
  const vertical = { ...project, settings: { ...project.settings, width: 1080, height: 1920 } };
  vi.mocked(api.workspace).mockResolvedValueOnce({ ...cut, project: horizontal }).mockResolvedValueOnce({ ...cut, project: vertical });
  await show({ revision: previewRevision(horizontal) });
  await show({ revision: previewRevision(vertical) });
  expect(api.workspace).toHaveBeenCalledTimes(2);
  expect(host.querySelector<HTMLElement>(".grid-preview-picture")!.style.getPropertyValue("--picture-aspect")).toBe(String(1080 / 1920));
});

it("retries a failed grid poster on reconnect without reloading a healthy workspace", async () => {
  fetchFrame.mockRejectedValueOnce(new Error("Network disconnected"));
  await show({ revision: previewRevision(project) });
  expect(host.textContent).toContain("Preview unavailable");
  expect(fetchFrame).toHaveBeenCalledTimes(1);
  await act(async () => { window.dispatchEvent(new Event("scarlet:reconnected")); });
  expect(fetchFrame).toHaveBeenCalledTimes(2);
  expect(api.workspace).toHaveBeenCalledOnce();
  expect(host.textContent).not.toContain("Preview unavailable");
});

it("shares the two still connections across grid posters and frees a turn on failure", async () => {
  let fail!: () => void;
  fetchFrame.mockImplementationOnce(() => new Promise((_, reject) => { fail = () => reject(new Error("Offline")); }));
  await act(async () => root.render(<>
    {[1, 2, 3, 4].map(time => <GridPreview key={time} {...props} playing={false} initialTime={time} />)}
  </>));
  expect(fetchFrame).toHaveBeenCalledTimes(2);
  await act(async () => fail());
  expect(fetchFrame).toHaveBeenCalledTimes(3);
});
