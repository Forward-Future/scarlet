// @vitest-environment happy-dom
import {
  fullRenderContext,
  ScarletApiError,
  type YouTubeChaptersResponse,
  type YouTubeConnectionStatus,
  type YouTubeUploadJob,
} from "@scarlet/shared";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { selectOption } from "../../../test/selectOption";
import * as client from "../../lib/client";
import { api } from "../../lib/client";
import { setThisComputer } from "../../lib/computerApi";
import { desktop } from "../../lib/desktop";
import { rememberDevice } from "../../lib/deviceScope";
import { buildDb } from "../../lib/mock/fixtures";
import { dispatchWsEvent } from "../../lib/realtime";
import { useProjectStore, type ProjectData } from "../../stores/project";
import { useYouTubeStore } from "../../stores/youtube";
import { ExportSheet } from "./ExportVideo";

let el: HTMLDivElement;
let root: Root;
let current: ProjectData;

const connectedStatus: YouTubeConnectionStatus = {
  state: "connected",
  configured: true,
  configSource: "env",
  channel: { id: "UC_1", title: "Forward Future Studio", handle: "@forwardfuture" },
  connectedAt: "2026-11-26T18:00:00.000Z",
};

const sampleChapters: YouTubeChaptersResponse = {
  version: "ver_3",
  duration: 20,
  chapters: [
    { time: 0, timestamp: "0:00", title: "Intro" },
    { time: 8, timestamp: "0:08", title: "Main Demo" },
    { time: 15, timestamp: "0:15", title: "Wrap-up" },
  ],
  chaptersText: "0:00 Intro\n0:08 Main Demo\n0:15 Wrap-up",
};

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.spyOn(api, "recordCheckpoint").mockResolvedValue();
  const db = buildDb();
  const project = db.projects[0]!;
  current = {
    id: project.id,
    project: { ...project, media: db.media[project.id] ?? [] },
    timeline: db.timelines[project.head!]!,
    media: db.media[project.id] ?? [],
    versions: db.versions[project.id] ?? [],
    changes: [],
    notes: [],
    renders: [],
    tasks: [],
    taskEvents: {},
    taskUsage: {},
    learnings: [],
  };
  useProjectStore.setState({ current });
  useYouTubeStore.setState({ status: null, loaded: false, uploads: {}, dismissed: {} });
  el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
});

afterEach(async () => {
  await act(async () => root.unmount());
  el.remove();
  localStorage.clear();
  useProjectStore.setState(useProjectStore.getInitialState());
  useYouTubeStore.setState({ status: null, loaded: false, uploads: {}, dismissed: {} });
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const mount = (initialRange?: { start: number; end: number }) => act(async () => root.render(
  <MemoryRouter>
    <ExportSheet hasCut initialRange={initialRange} onClose={() => {}} />
  </MemoryRouter>,
));
const buttonByText = (text: string) => [...el.querySelectorAll("button")].find(b => b.textContent?.trim() === text);
/** The sheet's main button, which is named as its tab is. */
const publishButton = () => [...el.querySelectorAll<HTMLButtonElement>("button:not([role='tab'])")].find(b => b.textContent?.trim() === "Publish to YouTube");
const tabByText = (text: string) => [...el.querySelectorAll('[role="tab"]')].find(b => b.textContent?.trim() === text) as HTMLButtonElement | undefined;

describe("ExportSheet — Publish to YouTube", () => {
  it("says a project has no video yet as the other tabs do", async () => {
    vi.spyOn(api, "youtubeStatus").mockResolvedValue({ status: connectedStatus });
    vi.spyOn(api, "youtubeUploads").mockResolvedValue({ uploads: [] });
    await act(async () => root.render(<MemoryRouter><ExportSheet hasCut={false} onClose={() => {}} /></MemoryRouter>));
    await act(async () => tabByText("YouTube")!.click());
    expect(el.querySelector('.export-empty[role="status"]')?.textContent).toBe("There’s no video to publish yet.");
    expect(el.querySelector('[role="alert"]')).toBeNull();
  });

  it("does not show sign-in instructions while checking a connected channel", async () => {
    let resolve!: (response: { status: YouTubeConnectionStatus }) => void;
    vi.spyOn(api, "youtubeStatus").mockReturnValue(new Promise(done => { resolve = done; }));
    vi.spyOn(api, "youtubeUploads").mockResolvedValue({ uploads: [] });
    vi.spyOn(api, "youtubeChapters").mockResolvedValue(sampleChapters);
    await mount();
    await act(async () => tabByText("YouTube")!.click());
    expect(el.textContent).not.toContain("Connect in Settings");
    expect(el.textContent).toContain("Checking YouTube");
    await act(async () => resolve({ status: connectedStatus }));
    expect(el.textContent).toContain("Forward Future Studio");
    expect(el.textContent).not.toContain("Checking YouTube");
  });

  it("offers to retry an unavailable channel check", async () => {
    vi.spyOn(api, "youtubeStatus").mockRejectedValueOnce(new Error("Offline")).mockResolvedValue({ status: connectedStatus });
    vi.spyOn(api, "youtubeUploads").mockResolvedValue({ uploads: [] });
    vi.spyOn(api, "youtubeChapters").mockResolvedValue(sampleChapters);
    await mount();
    await act(async () => tabByText("YouTube")!.click());
    expect(el.textContent).toContain("Couldn’t check YouTube");
    await act(async () => buttonByText("Retry")!.click());
    expect(el.textContent).toContain("Forward Future Studio");
  });

  it("shows where to publish a linked project without requesting the other computer's YouTube account or uploads", async () => {
    const id = "11111111-1111-4111-8111-111111111111";
    vi.spyOn(client, "activeDevice", "get").mockReturnValue(id);
    rememberDevice({ id, name: "Mac Studio" });
    useYouTubeStore.getState().applyStatus(connectedStatus);
    const status = vi.spyOn(api, "youtubeStatus").mockResolvedValue({ status: connectedStatus });
    const uploads = vi.spyOn(api, "youtubeUploads").mockResolvedValue({ uploads: [] });
    const chapters = vi.spyOn(api, "youtubeChapters").mockResolvedValue(sampleChapters);
    await mount();
    await act(async () => tabByText("YouTube")!.click());
    expect(status).not.toHaveBeenCalled();
    expect(uploads).not.toHaveBeenCalled();
    expect(chapters).not.toHaveBeenCalled();
    expect(el.querySelector('[role="tabpanel"]')!.textContent).toContain("Mac Studio");
    expect(el.textContent).not.toContain("Forward Future Studio");
    expect(el.querySelector('[role="tabpanel"] button')).toBeNull();
    expect(publishButton()).toBeUndefined();
    expect(buttonByText("Close")).toBeDefined();
    // A reconnect also refreshes these outside the tab. Settings still manages this computer's own account.
    await act(async () => {
      await useYouTubeStore.getState().loadStatus();
      await useYouTubeStore.getState().loadProjectUploads(current.id);
    });
    expect(status).not.toHaveBeenCalled();
    expect(uploads).not.toHaveBeenCalled();
    setThisComputer(true);
    try {
      await act(async () => { await useYouTubeStore.getState().loadStatus(); });
      expect(status).toHaveBeenCalledOnce();
    } finally { setThisComputer(false); }
  });

  it.each([
    { phase: "queued", visibility: "public", label: "Public", discovered: "before" },
    { phase: "rendering", visibility: "unlisted", label: "Unlisted", discovered: "after" },
    { phase: "uploading", visibility: "private", label: "Private (draft)", discovered: "before" },
  ] as const)("focuses the $visibility upload found $discovered opening a requested range", async ({ phase, visibility, label, discovered }) => {
    const upload: YouTubeUploadJob = {
      id: "ytup_sent", projectId: current.id, version: current.project.head!, context: fullRenderContext(current.project),
      phase, progress: 0.45, title: "The submitted title", visibility, createdAt: "2026-11-26T18:00:00.000Z",
    };
    if (discovered === "before") useYouTubeStore.getState().applyUpload(upload);
    vi.spyOn(api, "youtubeStatus").mockResolvedValue({ status: connectedStatus });
    vi.spyOn(api, "youtubeUploads").mockResolvedValue({ uploads: [upload] });
    const chapters = vi.spyOn(api, "youtubeChapters").mockResolvedValue(sampleChapters);
    await mount({ start: 1, end: 3 });
    if (discovered === "after") {
      expect(document.activeElement).toBe(tabByText("Video"));
      await act(async () => dispatchWsEvent({ type: "youtube.upload.updated", projectId: current.id, upload }));
    }
    expect(document.activeElement).toBe(tabByText("YouTube"));
    expect(tabByText("YouTube")!.getAttribute("aria-selected")).toBe("true");
    expect(tabByText("Video")!.disabled).toBe(true);
    const progress = el.querySelector('[data-testid="youtube-upload-progress"]')!;
    expect(progress.textContent).toContain(upload.title);
    expect(progress.textContent).toContain(label);
    expect(el.querySelector("#yt-title, #yt-description, #yt-visibility")).toBeNull();
    expect(buttonByText("Switch account")).toBeUndefined();
    expect(buttonByText("Cancel upload")).toBeDefined();
    expect(buttonByText("Continue editing")).toBeDefined();
    expect(chapters).not.toHaveBeenCalled();
    await act(async () => useYouTubeStore.getState().applyUpload({ ...upload, phase: "done", progress: 1 }));
    await act(async () => tabByText("Video")!.click());
    expect(document.activeElement).toBe(tabByText("Video"));
    expect(el.querySelector<HTMLInputElement>("#export-start")!.value).toBe("0:01.000");
    expect(el.querySelector<HTMLInputElement>("#export-end")!.value).toBe("0:03.000");
  });

  it("waits for an automatic description and locks the submitted details while YouTube is responding", async () => {
    vi.spyOn(api, "youtubeStatus").mockResolvedValue({ status: connectedStatus });
    vi.spyOn(api, "youtubeUploads").mockResolvedValue({ uploads: [] });
    let chapters!: (value: YouTubeChaptersResponse) => void;
    vi.spyOn(api, "youtubeChapters").mockReturnValue(new Promise(resolve => { chapters = resolve; }));
    let fail!: (reason: Error) => void;
    const publish = vi.spyOn(api, "youtubePublish").mockReturnValue(new Promise((_resolve, reject) => { fail = reject; }));
    await mount();
    await act(async () => tabByText("YouTube")!.click());
    expect(publishButton()!.disabled).toBe(true);
    await act(async () => publishButton()!.click());
    expect(publish).not.toHaveBeenCalled();
    await act(async () => chapters(sampleChapters));
    expect(publishButton()!.disabled).toBe(false);
    await act(async () => publishButton()!.click());
    expect(publish).toHaveBeenCalledWith(current.id, expect.objectContaining({ description: sampleChapters.chaptersText }));
    expect(el.querySelector("#yt-title")!.closest("fieldset")!.disabled).toBe(true);
    expect(el.querySelector<HTMLButtonElement>("#yt-visibility")!.disabled).toBe(true);
    expect(tabByText("Video")!.disabled).toBe(true);
    expect(buttonByText("Switch account")).toBeUndefined();
    await act(async () => fail(new Error("Try again")));
    expect(el.querySelector("#yt-title")!.closest("fieldset")!.disabled).toBe(false);
    expect(tabByText("Video")!.disabled).toBe(false);
    expect(buttonByText("Switch account")).toBeDefined();
  });

  it("lets an editor publish their own description without waiting for chapters", async () => {
    vi.spyOn(api, "youtubeStatus").mockResolvedValue({ status: connectedStatus });
    vi.spyOn(api, "youtubeUploads").mockResolvedValue({ uploads: [] });
    vi.spyOn(api, "youtubeChapters").mockReturnValue(new Promise(() => {}));
    const publish = vi.spyOn(api, "youtubePublish").mockRejectedValue(new Error("Fixture upload"));
    await mount();
    await act(async () => tabByText("YouTube")!.click());
    const field = el.querySelector<HTMLTextAreaElement>("#yt-description")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field, "Custom description");
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => publishButton()!.click());
    expect(publish).toHaveBeenCalledWith(current.id, expect.objectContaining({ description: "Custom description" }));
  });

  it("keeps upload clean with project-name title, final-cut chapters only, visibility picker, live upload progress, and YouTube Studio link", async () => {
    vi.spyOn(api, "youtubeStatus").mockResolvedValue({ status: connectedStatus });
    vi.spyOn(api, "youtubeUploads").mockResolvedValue({ uploads: [] });
    const chaptersSpy = vi.spyOn(api, "youtubeChapters").mockResolvedValue(sampleChapters);
    const context = fullRenderContext(current.project);
    const uploadingJob: YouTubeUploadJob = {
      id: "ytup_1",
      projectId: current.id,
      version: current.project.head!,
      context,
      phase: "uploading",
      progress: 0.5,
      bytesUploaded: 5 * 1024 * 1024,
      bytesTotal: 10 * 1024 * 1024,
      reusedRender: true,
      title: current.project.name,
      visibility: "unlisted",
      createdAt: "2026-11-26T18:00:00.000Z",
    };
    const publishSpy = vi.spyOn(api, "youtubePublish").mockResolvedValue({ upload: uploadingJob });
    vi.spyOn(api, "youtubeUpload").mockResolvedValue({ upload: uploadingJob });
    const open = vi.spyOn(desktop, "openUrl").mockResolvedValue();

    await mount();

    // Default tab keeps local export completely uncluttered and doesn't fetch chapters until switched.
    expect(chaptersSpy).not.toHaveBeenCalled();
    expect(tabByText("Video")?.getAttribute("aria-selected")).toBe("true");

    // Switch to YouTube
    await act(async () => tabByText("YouTube")!.click());
    expect(chaptersSpy).toHaveBeenCalledTimes(1);
    expect(el.textContent).toContain("Forward Future Studio");
    expect(el.querySelector<HTMLInputElement>("#yt-title")!.value).toBe(current.project.name);
    expect(el.querySelector<HTMLTextAreaElement>("#yt-description")!.value).toBe(sampleChapters.chaptersText);
    expect(el.querySelector<HTMLButtonElement>("#yt-visibility")!.textContent).toBe("Private (draft)");
    expect(el.textContent).toContain("Uploads as a Private draft in YouTube Studio");
    // One name for the action, the video is "the video", and the fields are plain as on Save to computer.
    expect(el.textContent).toMatch(/\d+ chapters? from the video/);
    expect(el.textContent).not.toContain("final cut");
    expect(el.textContent).not.toContain("Export & Upload");
    expect(el.querySelector("#yt-title")!.className).not.toContain("border");
    expect(el.querySelector("#yt-description")!.className).not.toContain("border");

    // No packaging suggestions (no tags, no thumbnail picker, no Redraft)
    expect(el.querySelector("#yt-tags")).toBeNull();
    expect(el.querySelector('[role="radiogroup"]')).toBeNull();
    expect(buttonByText("Redraft")).toBeUndefined();
    expect(buttonByText("Use current frame")).toBeUndefined();

    // Change visibility to Unlisted using PreferenceSelect
    await selectOption(el.querySelector<HTMLButtonElement>("#yt-visibility")!, "Unlisted");
    expect(el.querySelector<HTMLButtonElement>("#yt-visibility")!.textContent).toBe("Unlisted");

    const title = el.querySelector<HTMLInputElement>("#yt-title")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(title, "Published title");
      title.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => publishButton()!.click());
    expect(vi.mocked(api.recordCheckpoint).mock.calls).toEqual([
      [{ event: "export.opened" }], [{ event: "export.started", route: "youtube" }],
    ]);
    expect(publishSpy).toHaveBeenCalledWith(current.id, {
      version: current.project.head,
      expectedChannelId: "UC_1",
      title: "Published title",
      description: sampleChapters.chaptersText,
      visibility: "unlisted",
      quality: "delivery",
    });
    expect(el.textContent).toContain("Uploading to YouTube… · 50%");
    expect(el.textContent).toContain("Reused your last export.");
    expect(buttonByText("Cancel upload")).toBeDefined();

    // Live WebSocket completion shows Studio link
    const doneJob: YouTubeUploadJob = {
      ...uploadingJob,
      phase: "done",
      progress: 1,
      bytesUploaded: 10 * 1024 * 1024,
      videoId: "abc123XYZ",
      studioUrl: "https://studio.youtube.com/video/abc123XYZ/edit",
    };
    await act(async () => dispatchWsEvent({ type: "youtube.upload.updated", projectId: current.id, upload: doneJob }));
    expect(el.textContent).toContain("Uploaded to YouTube");
    const studioBtn = buttonByText("Open in YouTube Studio")!;
    expect(studioBtn).toBeDefined();
    await act(async () => studioBtn.click());
    expect(open).toHaveBeenCalledWith("https://studio.youtube.com/video/abc123XYZ/edit");
    await act(async () => buttonByText("Upload again")!.click());
    expect(el.querySelector<HTMLInputElement>("#yt-title")!.value).toBe(current.project.name);
  });

  it("shows plain-English upload failure with Reconnect action when auth expired and disables upload while disconnected", async () => {
    vi.spyOn(api, "youtubeStatus").mockResolvedValue({
      status: { state: "disconnected", configured: false, configSource: "none" },
    });
    vi.spyOn(api, "youtubeUploads").mockResolvedValue({ uploads: [] });
    vi.spyOn(api, "youtubeChapters").mockResolvedValue(sampleChapters);

    await mount();
    await act(async () => tabByText("YouTube")!.click());

    // Disconnected user still gets their chapters, with Connect in Settings CTA and disabled Upload button
    expect(el.textContent).toContain("Connect in Settings");
    expect(el.querySelector<HTMLInputElement>("#yt-title")!.value).toBe(current.project.name);
    expect(el.querySelector<HTMLTextAreaElement>("#yt-description")!.value).toBe(sampleChapters.chaptersText);
    expect(publishButton()!.disabled).toBe(true);

    // Failed upload error displays clearly with Reconnect in Settings
    const failedJob: YouTubeUploadJob = {
      id: "ytup_err",
      projectId: current.id,
      version: current.project.head!,
      context: fullRenderContext(current.project),
      phase: "failed",
      progress: 0.2,
      title: "Test",
      visibility: "private",
      errorCode: "youtube_reconnect_required",
      error: "Your YouTube sign-in expired or was revoked. Reconnect your account in Settings.",
      createdAt: "2026-11-26T18:00:00.000Z",
    };
    await act(async () => dispatchWsEvent({ type: "youtube.upload.updated", projectId: current.id, upload: failedJob }));
    expect(el.textContent).toContain("Your YouTube sign-in expired or was revoked");
    expect(buttonByText("Reconnect in Settings")).toBeDefined();
  });

  it("keeps a failed upload to the mix it was for, where it stays after a later edit", async () => {
    const main: ProjectData = { ...current, project: { ...current.project, branch: "main", branchId: "mix_main" } };
    const short: ProjectData = { ...main, project: { ...main.project, branch: "Short", branchId: "mix_short", head: "ver_short" } };
    const upload: YouTubeUploadJob = {
      id: "ytup_main", projectId: current.id, version: main.project.head!, context: fullRenderContext(main.project),
      phase: "queued", progress: 0, title: main.project.name, visibility: "private", createdAt: "2026-11-26T18:00:00.000Z",
    };
    const failure = "Your YouTube sign-in expired or was revoked. Reconnect your account in Settings.";
    vi.spyOn(api, "youtubeStatus").mockResolvedValue({ status: connectedStatus });
    vi.spyOn(api, "youtubeUploads").mockResolvedValue({ uploads: [] });
    vi.spyOn(api, "youtubeChapters").mockImplementation(async (_id, version) => ({ ...sampleChapters, version: version! }));
    vi.spyOn(api, "youtubePublish").mockResolvedValueOnce({ upload }).mockRejectedValue(new Error("YouTube is busy."));
    const open = async (mix: ProjectData) => {
      await act(async () => root.render(null));
      await act(async () => useProjectStore.setState({ current: mix }));
      await mount();
      await act(async () => tabByText("YouTube")!.click());
    };
    const said = () => el.querySelector('[role="alert"]')?.textContent;
    await open(main);
    await act(async () => publishButton()!.click());
    await act(async () => dispatchWsEvent({ type: "youtube.upload.updated", projectId: current.id,
      upload: { ...upload, phase: "failed", errorCode: "youtube_reconnect_required", error: failure } }));
    expect(said()).toBe(failure);
    expect(buttonByText("Retry upload")).toBeDefined();

    await open(short);
    expect(said()).toBeUndefined();
    expect(buttonByText("Retry upload")).toBeUndefined();
    // Its own refusal says why, without the other upload's way out.
    await act(async () => publishButton()!.click());
    expect(said()).toBe("YouTube is busy.");
    expect(buttonByText("Reconnect in Settings")).toBeUndefined();

    await open({ ...main, project: { ...main.project, head: "ver_later" } });
    expect(said()).toBe(failure);
    expect(buttonByText("Retry upload")).toBeDefined();
    expect(buttonByText("Reconnect in Settings")).toBeDefined();
  });

  it("says the upload stopped, and frees Save to computer, when the engine no longer has the job", async () => {
    const uploadingJob: YouTubeUploadJob = {
      id: "ytup_lost",
      projectId: current.id,
      version: current.project.head!,
      context: fullRenderContext(current.project),
      phase: "uploading",
      progress: 0.5,
      title: current.project.name,
      visibility: "private",
      createdAt: "2026-11-26T18:00:00.000Z",
    };
    vi.spyOn(api, "youtubeStatus").mockResolvedValue({ status: connectedStatus });
    vi.spyOn(api, "youtubeChapters").mockResolvedValue(sampleChapters);
    // The engine has the job when Export opens, then restarts: it lists nothing and has no job by that id.
    vi.spyOn(api, "youtubeUploads").mockResolvedValueOnce({ uploads: [uploadingJob] }).mockResolvedValue({ uploads: [] });
    const poll = vi.spyOn(api, "youtubeUpload").mockRejectedValue(new ScarletApiError(404, "not_found", "YouTube upload ytup_lost not found"));
    useYouTubeStore.getState().applyUpload(uploadingJob);
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      await mount();
      // An upload under way opens Export on its tab and holds the other tabs.
      expect(tabByText("YouTube")?.getAttribute("aria-selected")).toBe("true");
      expect(tabByText("Video")!.disabled).toBe(true);
      expect(tabByText("Captions")!.disabled).toBe(true);
      expect(tabByText("Timeline")!.disabled).toBe(true);
      expect(el.textContent).toContain("Uploading to YouTube… · 50%");

      await act(async () => { vi.advanceTimersByTime(1500); });
      await act(async () => {});
      expect(poll).toHaveBeenCalledWith("ytup_lost");
      expect(el.textContent).not.toContain("Uploading to YouTube…");
      expect(el.querySelector('[role="alert"]')?.textContent).toBe("The upload stopped before it finished.");
      expect(tabByText("Video")!.disabled).toBe(false);
      expect(buttonByText("Retry upload")).toBeDefined();
      expect(buttonByText("Cancel upload")).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps Upload again's fresh draft through a tab switch and restart", async () => {
    const doneJob: YouTubeUploadJob = {
      id: "ytup_done",
      projectId: current.id,
      version: current.project.head!,
      context: fullRenderContext(current.project),
      phase: "done",
      progress: 1,
      title: current.project.name,
      visibility: "private",
      videoId: "abc123XYZ",
      studioUrl: "https://studio.youtube.com/video/abc123XYZ/edit",
      createdAt: "2026-11-26T18:00:00.000Z",
    };
    vi.spyOn(api, "youtubeStatus").mockResolvedValue({ status: connectedStatus });
    vi.spyOn(api, "youtubeChapters").mockResolvedValue(sampleChapters);
    // The engine goes on listing the finished upload.
    vi.spyOn(api, "youtubeUploads").mockResolvedValue({ uploads: [doneJob] });

    await mount();
    await act(async () => tabByText("YouTube")!.click());
    expect(el.textContent).toContain("Uploaded to YouTube");
    await act(async () => buttonByText("Upload again")!.click());
    expect(el.textContent).not.toContain("Uploaded to YouTube");
    expect(publishButton()).toBeDefined();

    await act(async () => tabByText("Video")!.click());
    await act(async () => tabByText("YouTube")!.click());
    expect(el.textContent).not.toContain("Uploaded to YouTube");
    const title = el.querySelector<HTMLInputElement>("#yt-title")!;
    const description = el.querySelector<HTMLTextAreaElement>("#yt-description")!;
    await act(async () => {
      for (const [field, value] of [[title, "New title"], [description, "New description"]] as const) {
        Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")!.set!.call(field, value);
        field.dispatchEvent(new Event("input", { bubbles: true }));
      }
    });
    await act(async () => root.render(null));
    useYouTubeStore.setState(useYouTubeStore.getInitialState(), true);
    await mount();
    await act(async () => tabByText("YouTube")!.click());
    expect(el.querySelector<HTMLInputElement>("#yt-title")!.value).toBe("New title");
    expect(el.querySelector<HTMLTextAreaElement>("#yt-description")!.value).toBe("New description");
    expect(publishButton()).toBeDefined();
  });
});

it("publishes the current cut’s chapters when an older response arrives last", async () => {
  vi.spyOn(api, "youtubeStatus").mockResolvedValue({ status: connectedStatus });
  vi.spyOn(api, "youtubeUploads").mockResolvedValue({ uploads: [] });
  const requests: Array<(chapters: YouTubeChaptersResponse) => void> = [];
  vi.spyOn(api, "youtubeChapters").mockImplementation(() => new Promise(resolve => requests.push(resolve)));
  const publish = vi.spyOn(api, "youtubePublish").mockRejectedValue(new Error("Fixture upload"));
  await mount();
  await act(async () => tabByText("YouTube")!.click());
  await act(async () => useProjectStore.setState({ current: { ...current, project: { ...current.project, head: "later" } } }));
  expect(requests).toHaveLength(2);
  await act(async () => requests[1]!({ ...sampleChapters, version: "later", chaptersText: "0:00 Current" }));
  await act(async () => requests[0]!(sampleChapters));
  await act(async () => publishButton()!.click());
  expect(publish).toHaveBeenCalledWith(current.id, expect.objectContaining({ version: "later", description: "0:00 Current" }));
});

it("keeps edited YouTube text on this version but never reuses consent to publish publicly", async () => {
  vi.spyOn(api, "youtubeStatus").mockResolvedValue({ status: connectedStatus });
  vi.spyOn(api, "youtubeUploads").mockResolvedValue({ uploads: [] });
  vi.spyOn(api, "youtubeChapters").mockResolvedValue(sampleChapters);
  const reopen = async () => {
    await act(async () => root.render(null));
    sessionStorage.clear();
    await mount();
    await act(async () => tabByText("YouTube")!.click());
  };
  const title = () => el.querySelector<HTMLInputElement>("#yt-title")!;
  const description = () => el.querySelector<HTMLTextAreaElement>("#yt-description")!;
  await reopen();
  await act(async () => {
    for (const [field, value] of [[title(), "Working title"], [description(), "My own chapters"]] as const) {
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")!.set!.call(field, value);
      field.dispatchEvent(new Event("input", { bubbles: true }));
    }
  });
  await selectOption(el.querySelector<HTMLButtonElement>("#yt-visibility")!, "Public");
  await reopen();
  expect(title().value).toBe("Working title");
  expect(description().value).toBe("My own chapters");
  expect(el.querySelector("#yt-visibility")!.textContent).toContain("Private");
  useProjectStore.setState({ current: { ...current, project: { ...current.project, branchId: "other" } } });
  await reopen();
  expect(title().value).toBe(current.project.name);
  expect(description().value).toBe(sampleChapters.chaptersText);
});

it("resets public visibility when a live update switches the open mix", async () => {
  vi.spyOn(api, "youtubeStatus").mockResolvedValue({ status: connectedStatus });
  vi.spyOn(api, "youtubeUploads").mockResolvedValue({ uploads: [] });
  vi.spyOn(api, "youtubeChapters").mockResolvedValue(sampleChapters);
  vi.spyOn(api, "branches").mockResolvedValue({ branches: [] });
  const publish = vi.spyOn(api, "youtubePublish").mockRejectedValue(new Error("Fixture upload"));
  const project = { ...current.project, head: "later", branch: "Unreleased", branchId: "alternate", updatedAt: "2099-01-01T00:00:00.000Z" };
  vi.spyOn(api, "workspace").mockResolvedValue({ project, timeline: { ...current.timeline!, version: "later" } });
  await mount();
  await act(async () => tabByText("YouTube")!.click());
  await selectOption(el.querySelector<HTMLButtonElement>("#yt-visibility")!, "Public");
  await act(async () => useProjectStore.getState().applyEvent({ type: "project.updated", projectId: current.id, project }));
  expect(useProjectStore.getState().current!.project.branchId).toBe("alternate");
  expect(publish).not.toHaveBeenCalled();
  await act(async () => tabByText("YouTube")!.click());
  expect(el.querySelector("#yt-visibility")!.textContent).toContain("Private");
  await act(async () => publishButton()!.click());
  expect(publish).toHaveBeenCalledWith(current.id, expect.objectContaining({ visibility: "private", version: "later" }));
});
