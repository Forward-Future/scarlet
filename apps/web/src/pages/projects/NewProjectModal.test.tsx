// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createProject, type MediaAsset } from "@scarlet/timeline";
import type { LibraryMediaProject } from "@scarlet/shared";
import { ScarletApiError } from "@scarlet/shared/clientTransport";
import * as client from "../../lib/client";
import * as drive from "../../lib/connectors";
import * as linkedDevices from "../../lib/linkedDevices";
import * as imports from "../../components/media/UploadDropzone";
import { useProjectStore } from "../../stores/project";
import { useUiStore } from "../../stores/ui";
import { useHostsStore } from "../../stores/hosts";
import { buildDb } from "../../lib/mock/fixtures";
import type { ScarletApi } from "../../lib/api";
import { useModelPreferences } from "../../stores/modelPicker";
import * as deviceProjects from "./deviceProjects";
import { NewProjectModal } from "./NewProjectModal";

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

function mockPeerClient(overrides: Partial<ScarletApi> = {}): ScarletApi {
  return {
    hosts: vi.fn().mockResolvedValue({ hosts: [] }),
    libraryMedia: vi.fn().mockResolvedValue({ projects: [], folderVideos: [] }),
    frameUrl: vi.fn((id: string) => `http://peer.test/media/${id}/frame`),
    folderVideoFrameUrl: vi.fn((id: string) => `http://peer.test/folder-videos/${id}/frame`),
    checkFolderVideo: vi.fn().mockResolvedValue({ ready: true }),
    createProject: vi.fn().mockResolvedValue({ project: createProject("Remote") }),
    importMedia: vi.fn(),
    updateProject: vi.fn().mockResolvedValue({ project: createProject("Remote") }),
    ...overrides,
  } as unknown as ScarletApi;
}

const flush = async () => {
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
};

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.clear();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("labels the linked-computer picker 'Work from' and remembers the chosen computer", async () => {
  const peer = mockPeerClient();
  vi.spyOn(client, "clientForDevice").mockReturnValue(peer);
  const homes = [
    { id: "dev-local", name: "MacBook Pro" },
    { id: "dev-studio", name: "Mac Studio" },
  ];
  await act(async () => root.render(
    <MemoryRouter>
      <NewProjectModal homes={homes} initialFiles={[]} empty={false} notice="" onClose={vi.fn()} />
    </MemoryRouter>,
  ));

  const label = container.querySelector('label[for="np-home"]');
  expect(label?.textContent).toBe("Work from");
  expect(container.textContent).not.toContain("Save on");

  const trigger = container.querySelector<HTMLButtonElement>("#np-home")!;
  expect(trigger.textContent).toBe("This device");

  await act(async () => trigger.click());
  const options = [...container.querySelectorAll<HTMLElement>('[role="option"]')];
  const localOption = options.find(el => el.textContent?.trim() === "This device")!;
  const option = options.find(el => el.textContent?.trim() === "Mac Studio")!;
  expect(localOption.querySelector(".computer-icon")?.getAttribute("title")).toBe("Laptop");
  expect(localOption.querySelector(".computer-connected")).toBeNull();
  expect(option).toBeTruthy();
  expect(option.querySelector(".computer-icon")?.getAttribute("title")).toBe("Mac Studio");
  expect(option.querySelector(".computer-icon .computer-connected")).toBeNull();
  expect(option.querySelector(".computer-connected")).not.toBeNull();
  await act(async () => option.click());
  await flush();

  expect(trigger.textContent).toBe("Mac Studio");
  expect(trigger.querySelector(".computer-icon .computer-connected")).toBeNull();
  expect(trigger.querySelector(".computer-connected")).not.toBeNull();
  expect(localStorage.getItem("scarlet.newProjectDevice")).toBe("dev-studio");
});

it("shows videos available on another computer, auto-names from selection, clears on device switch, and imports with best format", async () => {
  const studioProjects: LibraryMediaProject[] = [
    {
      id: "prj_new", name: "Launch Shoot", files: [
        { id: "med_a", name: "Interview A-cam.mov", kind: "video", duration: 125, size: 1024 * 1024 * 50, storage: "library", hash: "h-a" },
        { id: "med_b", name: "Screen Vertical.mp4", kind: "video", duration: 40, size: 1024 * 1024 * 12, storage: "linked", hash: "h-b" },
        { id: "med_aud", name: "Room tone.wav", kind: "audio", duration: 30, size: 5000, storage: "library" },
        { id: "med_miss", name: "Missing.mov", kind: "video", duration: 10, storage: "linked", missing: true },
        { id: "med_bad", name: "Corrupt.mov", kind: "video", duration: 10, storage: "library", failed: true },
      ],
    },
    {
      id: "prj_old", name: "Earlier Cut", files: [
        // Duplicate of med_a by hash: shown once with "+1 more".
        { id: "med_a_dup", name: "Interview A-cam.mov", kind: "video", duration: 125, size: 1024 * 1024 * 50, storage: "library", hash: "h-a" },
      ],
    },
  ];

  const created = createProject("Screen Vertical");
  const verticalAsset: MediaAsset = { id: "med_new_1", kind: "video", name: "Screen Vertical.mp4", path: "med_new_1.mp4", width: 1080, height: 1920, fps: 30, duration: 40 };
  const wideAsset: MediaAsset = { id: "med_new_2", kind: "video", name: "Interview A-cam.mov", path: "med_new_2.mp4", width: 3840, height: 2160, fps: 24, duration: 125 };
  const studioClient = mockPeerClient({
    libraryMedia: vi.fn().mockResolvedValue({ projects: studioProjects }),
    createProject: vi.fn().mockResolvedValue({ project: created }),
    importMedia: vi.fn()
      .mockResolvedValueOnce({ media: verticalAsset })
      .mockResolvedValueOnce({ media: wideAsset }),
    updateProject: vi.fn().mockResolvedValue({ project: created }),
  });
  const miniClient = mockPeerClient({ libraryMedia: vi.fn().mockResolvedValue({ projects: [] }) });
  vi.spyOn(client, "clientForDevice").mockImplementation(id => id === "dev-studio" ? studioClient : miniClient);
  const assign = vi.fn();
  const prevLocation = window.location;
  Object.defineProperty(window, "location", { value: { ...prevLocation, assign }, configurable: true });

  const homes = [
    { id: "dev-local", name: "MacBook Pro" },
    { id: "dev-studio", name: "Matthew’s Mac Studio", kind: "mac-studio" as const },
    { id: "dev-mini", name: "Mac mini", kind: "mac-mini" as const },
  ];
  localStorage.setItem("scarlet.newProjectDevice", "dev-studio");

  const prefs = useModelPreferences.getState();
  const chatModel = { agent: "gemini", model: "gemini-4-neon" } as const;
  try {
    prefs.setDefaultProjectModel(chatModel);
    await act(async () => root.render(
      <MemoryRouter>
        <NewProjectModal homes={homes} initialFiles={[]} empty={false} notice="" onClose={vi.fn()} />
      </MemoryRouter>,
    ));
    await flush();

    // Lists only available videos (skips audio, missing, failed; deduplicates by hash).
    const rows = [...container.querySelectorAll(".remote-video-row")];
    expect(rows).toHaveLength(2);
    expect(rows[0]!.textContent).toContain("Interview A-cam.mov");
    expect(rows[0]!.textContent).toContain("Launch Shoot · +1 more");
    expect(rows[0]!.textContent).toContain("2:05");
    expect(rows[0]!.querySelector("img")?.getAttribute("src")).toBe("http://peer.test/media/med_a/frame");
    expect(rows[1]!.textContent).toContain("Screen Vertical.mp4");
    expect(container.textContent).not.toContain("Room tone.wav");
    expect(container.textContent).not.toContain("Missing.mov");
    expect(container.textContent).not.toContain("Corrupt.mov");

    // Selecting the second video first auto-names the project after it.
    const boxes = [...container.querySelectorAll<HTMLInputElement>('.remote-video-row input[type="checkbox"]')];
    await act(async () => boxes[1]!.click());
    const nameInput = container.querySelector<HTMLInputElement>("#np-name")!;
    expect(nameInput.value).toBe("Screen Vertical");

    // Switching Work from to another computer clears remote selection and resets the auto-filled name.
    const trigger = container.querySelector<HTMLButtonElement>("#np-home")!;
    await act(async () => trigger.click());
    const miniOption = [...container.querySelectorAll('[role="option"]')].find(el => el.textContent?.trim() === "Mac mini") as HTMLElement;
    await act(async () => miniOption.click());
    await flush();
    expect(nameInput.value).toBe("");
    expect(container.textContent).toContain("No videos in Scarlet on Mac mini yet.");

    // Switch back to Mac Studio, select both videos (vertical first, then 4K 16:9), and create the project.
    await act(async () => trigger.click());
    const studioOption = [...container.querySelectorAll('[role="option"]')].find(el => el.textContent?.trim() === "Matthew’s Mac Studio") as HTMLElement;
    await act(async () => studioOption.click());
    await flush();

    const boxesAgain = [...container.querySelectorAll<HTMLInputElement>('.remote-video-row input[type="checkbox"]')];
    await act(async () => boxesAgain[1]!.click());
    await act(async () => boxesAgain[0]!.click());
    expect(nameInput.value).toBe("Screen Vertical");

    const submit = [...container.querySelectorAll("button")].find(b => b.textContent?.trim() === "Create project")!;
    await act(async () => submit.click());
    await flush();

    expect(studioClient.hosts).not.toHaveBeenCalled();
    expect(studioClient.createProject).toHaveBeenCalledWith({ name: "Screen Vertical", chatModel });
    expect(studioClient.importMedia).toHaveBeenCalledTimes(2);
    expect(studioClient.importMedia).toHaveBeenNthCalledWith(1, created.id, expect.objectContaining({ mediaId: "med_b", deferFormat: true }));
    expect(studioClient.importMedia).toHaveBeenNthCalledWith(2, created.id, expect.objectContaining({ mediaId: "med_a", deferFormat: true }));
    // Matches the better 16:9 4K format rather than the vertical clip selected first.
    expect(studioClient.updateProject).toHaveBeenCalledWith(created.id, {
      settings: { aspect: "16:9", width: 3840, height: 2160, fps: 24 },
      expectedFormat: { settings: created.settings, head: created.head },
    });
    expect(assign).toHaveBeenCalledWith(`/p/${created.id}?device=dev-studio&panel=media`);
  } finally {
    useModelPreferences.setState(prefs, true);
    Object.defineProperty(window, "location", { value: prevLocation, configurable: true });
  }
});

it("checks a linked computer’s own models before copying an inherited choice into a new project", async () => {
  const ui = useUiStore.getState(), local = useHostsStore.getState();
  const host = { ...buildDb().hosts[0]!, online: true };
  useUiStore.setState({ agent: { agent: "codex", model: "gpt" } });
  useHostsStore.setState({ hosts: [{ ...host, agents: [{ id: "codex", installed: true, loggedIn: true, models: ["gpt"] }] }] });
  const peer = mockPeerClient({ hosts: vi.fn().mockResolvedValue({ hosts: [{ ...host, agents: [
    { id: "codex", installed: true, loggedIn: false, models: ["gpt"] },
    { id: "gemini", installed: true, loggedIn: true, models: ["video"] },
  ] }] }) });
  vi.spyOn(client, "clientForDevice").mockReturnValue(peer);
  const previous = window.location;
  Object.defineProperty(window, "location", { value: { ...previous, assign: vi.fn() }, configurable: true });
  try {
    localStorage.setItem("scarlet.newProjectDevice", "studio");
    await showLocalProject();
    await act(async () => localButton("Create project").click());
    expect(peer.createProject).toHaveBeenCalledExactlyOnceWith({
      name: "Untitled project", chatModel: { agent: "gemini", model: "video" },
    });
  } finally {
    Object.defineProperty(window, "location", { value: previous, configurable: true });
    useUiStore.setState(ui, true);
    useHostsStore.setState(local, true);
  }
});

it("explains when the other computer needs a Scarlet update and supports mixing local and remote videos", async () => {
  const created = createProject("Combined");
  const studioClient = mockPeerClient({
    libraryMedia: vi.fn().mockResolvedValue({
      projects: [{ id: "p1", name: "Existing", files: [{ id: "med_remote", name: "Studio.mov", kind: "video", duration: 10, storage: "library" }] }],
    }),
    createProject: vi.fn().mockResolvedValue({ project: created }),
    importMedia: vi.fn()
      .mockRejectedValueOnce(new Error("provide `path`, `url`, or `attachmentId`"))
      .mockResolvedValueOnce({ media: { id: "med_new", kind: "video", name: "Studio.mov", path: "med_new.mov" } }),
  });
  vi.spyOn(client, "clientForDevice").mockReturnValue(studioClient);
  const addLocal = vi.spyOn(deviceProjects, "addDeviceFiles").mockResolvedValue("");
  const assign = vi.fn();
  const prevLocation = window.location;
  Object.defineProperty(window, "location", { value: { ...prevLocation, assign }, configurable: true });

  const homes = [
    { id: "dev-local", name: "MacBook Pro" },
    { id: "dev-studio", name: "Mac Studio" },
  ];
  localStorage.setItem("scarlet.newProjectDevice", "dev-studio");

  try {
    await act(async () => root.render(
      <MemoryRouter>
        <NewProjectModal homes={homes} initialFiles={["/local/Screen.mov"]} empty={false} notice="" onClose={vi.fn()} />
      </MemoryRouter>,
    ));
    await flush();

    // Check remote video alongside the local file.
    const box = container.querySelector<HTMLInputElement>('.remote-video-row input[type="checkbox"]')!;
    await act(async () => box.click());

    const submit = [...container.querySelectorAll("button")].find(b => b.textContent?.trim() === "Create project")!;
    await act(async () => submit.click());
    await flush();

    // First attempt shows clear update message and keeps the dialog open without sending local files yet.
    expect(container.textContent).toContain("Update Scarlet on Mac Studio to add videos from its library.");
    expect(submit.textContent?.trim()).toBe("Retry import");
    expect(addLocal).not.toHaveBeenCalled();

    // Retrying reuses the created project and same importId, then starts sending the local file.
    await act(async () => submit.click());
    await flush();

    expect(studioClient.createProject).toHaveBeenCalledTimes(1);
    const firstImportId = (studioClient.importMedia as ReturnType<typeof vi.fn>).mock.calls[0]![1].importId;
    const secondImportId = (studioClient.importMedia as ReturnType<typeof vi.fn>).mock.calls[1]![1].importId;
    expect(secondImportId).toBe(firstImportId);
    expect(addLocal).toHaveBeenCalledWith("dev-studio", created.id, ["/local/Screen.mov"]);
    expect(assign).toHaveBeenCalledWith(`/p/${created.id}?device=dev-studio&panel=media`);
  } finally {
    Object.defineProperty(window, "location", { value: prevLocation, configurable: true });
  }
});

it("shows folder videos from Scarlet and enabled folders, deduplicates against projects, and imports via folderVideoId", async () => {
  const created = createProject("Crypto2");
  const studioClient = mockPeerClient({
    libraryMedia: vi.fn().mockResolvedValue({
      projects: [
        {
          id: "prj_active",
          name: "Old Cut",
          files: [
            // Same hash as the video in Scarlet's default folder: should show once.
            { id: "med_dup", name: "Crypto2.mp4", kind: "video", duration: 90, size: 10_000, storage: "library", hash: "h-crypto" },
          ],
        },
      ],
      folderVideos: [
        { id: "fv_111111111111111111111111", name: "Crypto2.mp4", folderName: "Scarlet", isDefaultFolder: true, duration: 90, size: 10_000, hash: "h-crypto" },
        { id: "fv_222222222222222222222222", name: "Demo.mov", folderName: "Downloads", duration: 25, size: 5_000 },
      ],
    }),
    createProject: vi.fn().mockResolvedValue({ project: created }),
    importMedia: vi.fn().mockResolvedValue({
      media: { id: "med_imported", kind: "video", name: "Demo.mov", path: "med_imported.mov", width: 1920, height: 1080, fps: 30, duration: 25 },
    }),
    updateProject: vi.fn().mockResolvedValue({ project: created }),
  });
  vi.spyOn(client, "clientForDevice").mockReturnValue(studioClient);
  const assign = vi.fn();
  const prevLocation = window.location;
  Object.defineProperty(window, "location", { value: { ...prevLocation, assign }, configurable: true });

  const homes = [
    { id: "dev-local", name: "MacBook Pro" },
    { id: "dev-studio", name: "Matthew’s Mac Studio", kind: "mac-studio" as const },
  ];
  localStorage.setItem("scarlet.newProjectDevice", "dev-studio");

  try {
    await act(async () => root.render(
      <MemoryRouter>
        <NewProjectModal homes={homes} initialFiles={[]} empty={false} notice="" onClose={vi.fn()} />
      </MemoryRouter>,
    ));
    await flush();

    const rows = [...container.querySelectorAll(".remote-video-row")];
    expect(rows).toHaveLength(2);
    expect(rows[0]!.textContent).toContain("Crypto2.mp4");
    expect(rows[0]!.textContent).toContain("Scarlet");
    expect(rows[0]!.querySelector("img")?.getAttribute("src")).toBe("http://peer.test/folder-videos/fv_111111111111111111111111/frame");
    expect(rows[1]!.textContent).toContain("Demo.mov");
    expect(rows[1]!.textContent).toContain("Downloads");

    const boxes = [...container.querySelectorAll<HTMLInputElement>('.remote-video-row input[type="checkbox"]')];
    await act(async () => boxes[1]!.click());

    const submit = [...container.querySelectorAll("button")].find(b => b.textContent?.trim() === "Create project")!;
    await act(async () => submit.click());
    await flush();

    expect(studioClient.importMedia).toHaveBeenCalledWith(
      created.id,
      expect.objectContaining({ folderVideoId: "fv_222222222222222222222222" }),
    );
    expect(assign).toHaveBeenCalledWith(`/p/${created.id}?device=dev-studio&panel=media`);
  } finally {
    Object.defineProperty(window, "location", { value: prevLocation, configurable: true });
  }
});

const computers = [
  { id: "local", name: "Laptop" },
  { id: "studio", name: "Mac Studio" },
  { id: "mini", name: "Mac mini" },
];
const localButton = (label: string) => [...container.querySelectorAll("button")].find(b => b.textContent?.trim() === label)!;
const firstVideo = () => container.querySelector<HTMLInputElement>(".remote-video-row input")!;
function LocalWorkspace() {
  const { pathname, search } = useLocation();
  return <p>{pathname}{search}</p>;
}
const showLocalProject = async (homes = computers, initialFiles: string[] = []) => {
  await act(async () => root.render(<MemoryRouter><Routes>
    <Route path="/" element={<NewProjectModal homes={homes} initialFiles={initialFiles} empty={false} notice="" onClose={vi.fn()} />} />
    <Route path="/p/:id" element={<LocalWorkspace />} />
  </Routes></MemoryRouter>));
};
const studioLibrary = {
  canSendVideos: true,
  projects: [{ id: "p1", name: "Shoot", files: [
    { id: "med_take", name: "Interview.mov", kind: "video", storage: "library" },
  ] }],
};

const studioFolder = {
  projects: [], canCheckFolderVideos: true,
  folderVideos: [
    { id: "fv_a", name: "Interview.mp4", folderName: "Scarlet", size: 10_000 },
    { id: "fv_b", name: "Screen.mov", folderName: "Scarlet", size: 5_000 },
  ],
};

it("opens folders on the linked computer, previews a frame and keeps the selection across folders", async () => {
  const peer = mockPeerClient({ libraryMedia: vi.fn(async (id?: string) => ({
    projects: [], canBrowseFolders: true, canSendVideos: true,
    directories: id === "root" ? [{ name: "Home", id: "home" }] : [],
    folderVideos: id === "home" ? [{ ...studioFolder.folderVideos[0]!, id: "bv_one" }] : [],
  })) });
  vi.spyOn(client, "clientForDevice").mockReturnValue(peer);
  await showLocalProject();
  await act(async () => localButton("From another computer").click());
  await act(async () => localButton("Folders").click());
  const openHome = () => act(async () => container.querySelector<HTMLButtonElement>(".remote-folder")!.click());
  await openHome();
  await act(async () => localButton("Preview").click());
  expect(peer.folderVideoFrameUrl).toHaveBeenCalledWith("bv_one", 640, 0);
  expect(firstVideo().checked).toBe(false);
  await act(async () => firstVideo().click());
  await act(async () => localButton("Folders").click());
  expect(container.textContent).not.toContain("No longer listed");
  await openHome();
  expect(firstVideo().checked).toBe(true);
});

it("groups Finder-style places with connected drives and folds the entire drive under More locations", async () => {
  const setInput = (input: HTMLInputElement, value: string) => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  };
  let rootDirs = [
    { id: "movies", name: "Movies", icon: "film" as const },
    { id: "downloads", name: "Downloads", icon: "download" as const },
    { id: "desktop", name: "Desktop", icon: "monitor" as const },
    { id: "home", name: "Home", icon: "home" as const },
    { id: "t7", name: "Samsung T7", icon: "drive" as const, group: "drives" as const },
    { id: "disk", name: "Macintosh HD", icon: "drive" as const, group: "more" as const, detail: "Entire drive" },
  ];
  const peer = mockPeerClient({ libraryMedia: vi.fn(async (id?: string) => ({
    projects: [], canBrowseFolders: true, canSendVideos: true,
    directories: id === "root" ? rootDirs : id === "disk" ? [{ id: "users", name: "Users" }] : [],
    folderVideos: [],
  })) });
  vi.spyOn(client, "clientForDevice").mockReturnValue(peer);
  await showLocalProject();
  await act(async () => localButton("From another computer").click());
  await act(async () => localButton("Folders").click());

  expect(container.textContent).toContain("Movies");
  expect(container.textContent).toContain("Drives");
  expect(container.textContent).toContain("Samsung T7");
  expect(container.textContent).not.toContain("Macintosh HD");
  // Five visible places plus one folded location stay uncluttered without a filter bar.
  expect(container.querySelector('input[type="search"]')).toBeNull();

  const toggle = localButton("More locations");
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  await act(async () => toggle.click());
  expect(toggle.getAttribute("aria-expanded")).toBe("true");
  expect(container.textContent).toContain("Macintosh HD");
  expect(container.textContent).toContain("Entire drive");

  const diskButton = [...container.querySelectorAll<HTMLButtonElement>(".remote-folder")]
    .find(button => button.textContent?.includes("Macintosh HD"))!;
  await act(async () => diskButton.click());
  expect(container.textContent).toContain("Users");

  // Returning to Folders resets More locations to collapsed, and hiding drives removes the heading.
  rootDirs = [
    { id: "home", name: "Home", icon: "home" as const },
    { id: "disk", name: "Macintosh HD", icon: "drive" as const, group: "more" as const, detail: "Entire drive" },
  ];
  await act(async () => localButton("Folders").click());
  expect(container.textContent).not.toContain("Drives");
  expect(container.textContent).not.toContain("Macintosh HD");

  // When enough places exist to show the filter, typing finds folded locations directly.
  rootDirs = [
    { id: "movies", name: "Movies", icon: "film" as const },
    { id: "downloads", name: "Downloads", icon: "download" as const },
    { id: "desktop", name: "Desktop", icon: "monitor" as const },
    { id: "home", name: "Home", icon: "home" as const },
    { id: "t7", name: "Samsung T7", icon: "drive" as const, group: "drives" as const },
    { id: "card", name: "EOS_DIGITAL", icon: "drive" as const, group: "drives" as const },
    { id: "disk", name: "Macintosh HD", icon: "drive" as const, group: "more" as const, detail: "Entire drive" },
  ];
  await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Refresh videos on Mac Studio"]')!.click());
  const search = container.querySelector<HTMLInputElement>('input[type="search"]')!;
  await act(async () => setInput(search, "macintosh"));
  expect(container.textContent).toContain("Macintosh HD");
  expect(localButton("More locations")).toBeUndefined();
});

it("retries failed previews without disturbing the other pictures, the selection or the suggested project name", async () => {
  const peer = mockPeerClient({ libraryMedia: vi.fn().mockResolvedValue(studioFolder) });
  vi.spyOn(client, "clientForDevice").mockReturnValue(peer);
  localStorage.setItem("scarlet.newProjectDevice", "studio");
  await showLocalProject();
  await act(async () => firstVideo().click());
  const pictures = () => [...container.querySelectorAll<HTMLImageElement>(".remote-video-thumb img")];
  const [a, b] = pictures();
  expect(a!.parentElement!.querySelector('[aria-label="Loading"]')).toBeTruthy();
  await act(async () => {
    a!.dispatchEvent(new Event("error"));
    b!.dispatchEvent(new Event("load"));
  });
  expect(container.textContent).toContain("1 preview unavailable");
  expect(container.textContent).toContain("The video still opens");
  expect(peer.checkFolderVideo).toHaveBeenCalledExactlyOnceWith("fv_a", expect.any(AbortSignal));
  expect(b!.parentElement!.querySelector('[aria-label="Loading"]')).toBeNull();
  await act(async () => localButton("Retry previews").click());
  expect(pictures()[0]).not.toBe(a);
  expect(pictures()[1]).toBe(b);
  expect(peer.libraryMedia).toHaveBeenCalledOnce();
  await act(async () => pictures()[0]!.dispatchEvent(new Event("load")));
  expect(container.textContent).not.toContain("preview unavailable");
  await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Refresh videos on Mac Studio"]')!.click());
  expect(firstVideo().checked).toBe(true);
  expect(container.querySelector<HTMLInputElement>("#np-name")!.value).toBe("Interview");
  expect(peer.createProject).not.toHaveBeenCalled();
});

const folderTimeout = new ScarletApiError(503, "video_folder_unavailable", "Folder unavailable", { reason: "timeout" });
const folderDenied = new ScarletApiError(409, "video_folder_permission", "Access denied");

it("explains a denied folder listing and lets an older computer retry previews without guessing why they failed", async () => {
  const peer = mockPeerClient({
    libraryMedia: vi.fn().mockRejectedValueOnce(folderDenied).mockResolvedValue({ ...studioFolder, canCheckFolderVideos: undefined }),
  });
  vi.spyOn(client, "clientForDevice").mockReturnValue(peer);
  localStorage.setItem("scarlet.newProjectDevice", "studio");
  await showLocalProject();
  expect(container.textContent).toContain("permission to read the video folder on Mac Studio");
  await act(async () => localButton("Try again").click());
  await act(async () => container.querySelector(".remote-video-thumb img")!.dispatchEvent(new Event("error")));
  expect(peer.checkFolderVideo).not.toHaveBeenCalled();
  expect(container.textContent).not.toMatch(/permission|in time|unlock/i);
  expect(localButton("Retry previews")).toBeTruthy();
});

it("explains a shared preview failure once, and identifies different causes beside the affected videos", async () => {
  const checkFolderVideo = vi.fn().mockRejectedValue(folderTimeout);
  vi.spyOn(client, "clientForDevice").mockReturnValue(mockPeerClient({
    libraryMedia: vi.fn().mockResolvedValue(studioFolder), checkFolderVideo,
  }));
  localStorage.setItem("scarlet.newProjectDevice", "studio");
  await showLocalProject();
  const failPictures = () => act(async () => {
    for (const img of container.querySelectorAll(".remote-video-thumb img")) img.dispatchEvent(new Event("error"));
  });
  await failPictures();
  expect(container.textContent?.match(/folder didn’t respond in time/g)).toHaveLength(1);
  await act(async () => localButton("Retry previews").click());
  checkFolderVideo.mockRejectedValueOnce(folderDenied);
  await failPictures();
  const rows = container.querySelectorAll(".remote-video-row");
  expect(rows[0]!.textContent).toContain("Permission needed");
  expect(rows[1]!.textContent).toContain("Folder timed out");
});

it("ignores an old preview diagnosis after refreshing the list", async () => {
  let reject!: (error: unknown) => void;
  const checkFolderVideo = vi.fn().mockImplementation(() => new Promise((_, fail) => { reject = fail; }));
  vi.spyOn(client, "clientForDevice").mockReturnValue(mockPeerClient({
    libraryMedia: vi.fn().mockResolvedValue(studioFolder), checkFolderVideo,
  }));
  localStorage.setItem("scarlet.newProjectDevice", "studio");
  await showLocalProject();
  await act(async () => container.querySelector(".remote-video-thumb img")!.dispatchEvent(new Event("error")));
  await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Refresh videos on Mac Studio"]')!.click());
  expect(checkFolderVideo.mock.calls[0]![1].aborted).toBe(true);
  await act(async () => reject(folderDenied));
  expect(container.textContent).not.toContain("preview unavailable");
});

it("allows removing a selection that disappears after a refresh without losing the other selections", async () => {
  const peer = mockPeerClient({
    libraryMedia: vi.fn().mockResolvedValueOnce(studioFolder)
      .mockResolvedValue({ ...studioFolder, folderVideos: studioFolder.folderVideos.slice(0, 1) }),
  });
  vi.spyOn(client, "clientForDevice").mockReturnValue(peer);
  localStorage.setItem("scarlet.newProjectDevice", "studio");
  await showLocalProject();
  for (const box of container.querySelectorAll<HTMLInputElement>(".remote-video-row input")) await act(async () => box.click());
  await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Refresh videos on Mac Studio"]')!.click());
  expect(container.textContent).toContain("Screen.mov");
  expect(container.textContent).toContain("No longer listed");
  await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Remove Screen.mov from selection"]')!.click());
  expect(container.textContent).not.toContain("Screen.mov");
  expect(firstVideo().checked).toBe(true);
  expect(container.textContent).toContain("1 selected");
});

it("checks every selected folder video before creating a remote project and retries in place", async () => {
  const checkFolderVideo = vi.fn().mockResolvedValue({ ready: true })
    .mockResolvedValueOnce({ ready: true })
    .mockRejectedValueOnce(folderTimeout);
  const peer = mockPeerClient({
    libraryMedia: vi.fn().mockResolvedValue(studioFolder), checkFolderVideo,
    importMedia: vi.fn().mockResolvedValue({ media: { id: "med_a", kind: "video", name: "Interview.mp4", path: "med_a.mp4" } }),
  });
  vi.spyOn(client, "clientForDevice").mockReturnValue(peer);
  localStorage.setItem("scarlet.newProjectDevice", "studio");
  const previous = window.location;
  const assign = vi.fn();
  Object.defineProperty(window, "location", { value: { ...previous, assign }, configurable: true });
  try {
    await showLocalProject();
    const boxes = [...container.querySelectorAll<HTMLInputElement>(".remote-video-row input")];
    for (const box of boxes) await act(async () => box.click());
    await act(async () => localButton("Create project").click());
    expect(checkFolderVideo.mock.calls).toEqual([["fv_a"], ["fv_b"]]);
    expect(peer.createProject).not.toHaveBeenCalled();
    expect(peer.importMedia).not.toHaveBeenCalled();
    const alerts = container.querySelectorAll('[role="alert"]');
    expect(alerts).toHaveLength(1);
    expect(alerts[0]!.closest(".remote-video-row")).toBe(boxes[1]!.closest(".remote-video-row"));
    expect(alerts[0]!.textContent).toBe("Folder didn’t respond in time");
    expect(alerts[0]!.getAttribute("aria-label")).toContain("“Screen.mov” on Mac Studio");
    expect(container.textContent?.match(/Screen\.mov/g)).toHaveLength(1);
    expect(boxes.every(box => box.checked)).toBe(true);
    expect(container.querySelector<HTMLInputElement>("#np-name")!.disabled).toBe(false);
    await act(async () => localButton("Try again").click());
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(peer.createProject).toHaveBeenCalledOnce();
    expect(peer.importMedia).toHaveBeenCalledTimes(2);
    expect(assign).toHaveBeenCalledOnce();
  } finally {
    Object.defineProperty(window, "location", { value: previous, configurable: true });
  }
});

it.each([
  [folderDenied, "Folder access denied"],
  [new ScarletApiError(404, "not_found", "Video not found"), "File changed or no longer shared"],
  [new ScarletApiError(503, "device_offline", "Offline"), "Computer unreachable"],
  [new ScarletApiError(504, "device_timeout", "Timeout"), "Computer didn’t respond in time"],
  [new ScarletApiError(503, "video_folder_unavailable", "Folder unavailable"), "Can’t read the video folder"],
] as const)("explains an import failure after project creation (%s)", async (error, reason) => {
  const peer = mockPeerClient({
    libraryMedia: vi.fn().mockResolvedValue(studioFolder), importMedia: vi.fn().mockRejectedValue(error),
  });
  vi.spyOn(client, "clientForDevice").mockReturnValue(peer);
  localStorage.setItem("scarlet.newProjectDevice", "studio");
  await showLocalProject();
  await act(async () => firstVideo().click());
  await act(async () => localButton("Create project").click());
  const rowAlert = firstVideo().closest(".remote-video-row")!.querySelector('[role="alert"]')!;
  expect(rowAlert.textContent).toBe(reason);
  expect(rowAlert.getAttribute("aria-label")).toContain("“Interview.mp4” on Mac Studio");
  const status = container.querySelector('p[role="status"]')!;
  expect(status.textContent).toContain("Project created.");
  if (error === folderDenied) expect(status.textContent).toContain("Allow folder access on Mac Studio.");
  expect(container.textContent).not.toMatch(/unlock|folder didn’t respond in time/i);
  expect(localButton("Retry import")).toBeTruthy();
  await act(async () => firstVideo().click());
  expect(container.querySelector('[role="alert"]')).toBeNull();
});

it("shows a shared preview and import problem once, keeping both retry actions available", async () => {
  vi.spyOn(client, "clientForDevice").mockReturnValue(mockPeerClient({
    libraryMedia: vi.fn().mockResolvedValue(studioFolder), checkFolderVideo: vi.fn().mockRejectedValue(folderTimeout),
  }));
  localStorage.setItem("scarlet.newProjectDevice", "studio");
  await showLocalProject();
  await act(async () => {
    for (const img of container.querySelectorAll(".remote-video-thumb img")) img.dispatchEvent(new Event("error"));
  });
  await act(async () => firstVideo().click());
  await act(async () => localButton("Create project").click());
  expect(container.textContent?.match(/didn’t respond in time/g)).toHaveLength(1);
  expect(container.textContent).toContain("2 previews unavailable");
  expect(localButton("Retry previews")).toBeTruthy();
  expect(localButton("Try again")).toBeTruthy();
});

it("keeps the failed video identifiable even when a filter hides its row", async () => {
  const more = Array.from({ length: 6 }, (_, i) => ({ ...studioFolder.folderVideos[1], id: `fv_${i}`, name: `Screen ${i}.mov` }));
  vi.spyOn(client, "clientForDevice").mockReturnValue(mockPeerClient({
    libraryMedia: vi.fn().mockResolvedValue({ ...studioFolder, folderVideos: [studioFolder.folderVideos[0], ...more] }),
    checkFolderVideo: vi.fn().mockRejectedValue(folderTimeout),
  }));
  localStorage.setItem("scarlet.newProjectDevice", "studio");
  await showLocalProject();
  await act(async () => firstVideo().click());
  const search = container.querySelector<HTMLInputElement>('[aria-label="Filter videos on Mac Studio"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(search, "screen");
    search.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => localButton("Create project").click());
  expect(container.querySelector('[role="alert"]')?.textContent).toBe("Interview.mp4 · Folder didn’t respond in time");
  await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Clear filter"]')!.click());
  expect(container.querySelectorAll('[role="alert"]')).toHaveLength(1);
  expect(firstVideo().closest(".remote-video-row")!.querySelector('[role="alert"]')?.textContent).toBe("Folder didn’t respond in time");
});

it("keeps the project here while mixing linked libraries, and retries only the batch still needed", async () => {
  const project = createProject("Interview");
  const make = vi.spyOn(useProjectStore.getState(), "createProject").mockResolvedValue(project);
  const studio = mockPeerClient({ libraryMedia: vi.fn().mockResolvedValue(studioLibrary) });
  const mini = mockPeerClient({ libraryMedia: vi.fn().mockResolvedValue({
    canSendVideos: true, projects: [], folderVideos: [{ id: "fv_demo", name: "Demo.mp4", folderName: "Movies", size: 6000 }],
  }) });
  vi.spyOn(client, "clientForDevice").mockImplementation(id => id === "studio" ? studio : mini);
  const receive = vi.spyOn(linkedDevices, "deviceCall").mockResolvedValueOnce({ ok: true })
    .mockRejectedValueOnce(new Error("Reconnect Mac mini.")).mockResolvedValue({ ok: true });
  await showLocalProject();
  expect(studio.libraryMedia).not.toHaveBeenCalled();
  await act(async () => localButton("From another computer").click());
  await act(async () => firstVideo().click());
  expect(container.querySelector<HTMLInputElement>("#np-name")!.value).toBe("Interview");
  await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Videos from"]')!.click());
  const miniOption = [...container.querySelectorAll<HTMLElement>('[role="option"]')].find(o => o.textContent === "Mac mini")!;
  await act(async () => miniOption.click());
  expect(firstVideo().checked).toBe(false);
  await act(async () => firstVideo().click());
  expect(container.querySelector("#np-home")?.textContent).toBe("This device");
  expect(container.querySelector<HTMLInputElement>("#np-name")!.value).toBe("Interview");
  await act(async () => localButton("From another computer").click());
  expect(container.querySelector(".new-project-files")?.textContent).toContain("Interview.mov · Mac Studio");
  expect(container.querySelector(".new-project-files")?.textContent).toContain("Demo.mp4 · Mac mini");
  expect(receive).not.toHaveBeenCalled();
  await act(async () => localButton("Create project").click());
  expect(container.textContent).toContain("Your project was created. Reconnect Mac mini.");
  expect(receive).toHaveBeenNthCalledWith(1, "/receive", "POST", {
    source: "studio", projectId: project.id, videos: [{ source: "project", id: "med_take", importId: expect.any(String) }],
  });
  expect(receive).toHaveBeenNthCalledWith(2, "/receive", "POST", {
    source: "mini", projectId: project.id, videos: [{ source: "folder", id: "fv_demo", importId: expect.any(String) }],
  });
  await act(async () => localButton("Continue").click());
  expect(receive).toHaveBeenCalledTimes(3);
  expect(receive.mock.calls[2]).toEqual(receive.mock.calls[1]);
  expect(make).toHaveBeenCalledExactlyOnceWith({ name: "Interview" });
  expect(studio.createProject).not.toHaveBeenCalled();
  expect(mini.createProject).not.toHaveBeenCalled();
  expect(container.textContent).toBe(`/p/${project.id}?panel=media`);
});

it("copies videos alongside chosen files and keeps a disconnected source’s selection removable", async () => {
  const project = createProject("Local");
  const make = vi.spyOn(useProjectStore.getState(), "createProject").mockResolvedValue(project);
  const enqueue = vi.spyOn(imports, "enqueueImports").mockResolvedValue(undefined);
  const receive = vi.spyOn(linkedDevices, "deviceCall").mockResolvedValue({ ok: true });
  const studio = mockPeerClient({ libraryMedia: vi.fn().mockResolvedValue(studioLibrary) });
  vi.spyOn(client, "clientForDevice").mockReturnValue(studio);
  const files = ["/local/Local.mp4"];
  const online = computers.slice(0, 2);
  await showLocalProject(online, files);
  await act(async () => localButton("From another computer").click());
  await act(async () => firstVideo().click());
  await showLocalProject([], files);
  expect(localButton("Create project").disabled).toBe(true);
  expect(container.textContent).toContain("Mac Studio is offline");
  await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Remove Interview.mov from Mac Studio"]')!.click());
  expect(localButton("Create project").disabled).toBe(false);
  await showLocalProject(online, files);
  await act(async () => firstVideo().click());
  await act(async () => localButton("Create project").click());
  expect(make).toHaveBeenCalledExactlyOnceWith({ name: "Local" });
  expect(receive).toHaveBeenCalledOnce();
  expect(enqueue).toHaveBeenCalledWith(project.id, files, expect.anything());
  expect(container.textContent).toBe(`/p/${project.id}?panel=media`);
});

it("explains an older source before creating a project and shows its videos after an update", async () => {
  const studio = mockPeerClient({ libraryMedia: vi.fn().mockResolvedValueOnce({ projects: studioLibrary.projects })
    .mockResolvedValue(studioLibrary) });
  vi.spyOn(client, "clientForDevice").mockReturnValue(studio);
  const make = vi.spyOn(useProjectStore.getState(), "createProject");
  await showLocalProject(computers.slice(0, 2));
  await act(async () => localButton("From another computer").click());
  expect(container.textContent).toContain("Update Scarlet on Mac Studio to copy videos from it.");
  expect(firstVideo()).toBeNull();
  await act(async () => localButton("Try again").click());
  expect(firstVideo()).toBeTruthy();
  expect(make).not.toHaveBeenCalled();
});

it("lets a remote project mix its own videos, another linked computer’s videos, and local files, retrying only the failed batch", async () => {
  const created = createProject("Interview");
  const studio = mockPeerClient({
    // The project host itself does not need canSendVideos to add its own videos directly.
    libraryMedia: vi.fn().mockResolvedValue({ projects: studioLibrary.projects, folderVideos: [] }),
    createProject: vi.fn().mockResolvedValue({ project: created }),
    importMedia: vi.fn().mockResolvedValue({ media: { id: "med_1", name: "Interview.mov", kind: "video" } as MediaAsset }),
  });
  const mini = mockPeerClient({
    libraryMedia: vi.fn().mockResolvedValue({
      canSendVideos: true, projects: [], folderVideos: [{ id: "fv_demo", name: "Demo.mp4", folderName: "Movies", size: 6000 }],
    }),
  });
  vi.spyOn(client, "clientForDevice").mockImplementation(id => id === "studio" ? studio : mini);
  const receive = vi.spyOn(linkedDevices, "deviceCall")
    .mockRejectedValueOnce(new Error("Reconnect Mac mini."))
    .mockResolvedValue({ ok: true });
  const sendLocal = vi.spyOn(deviceProjects, "addDeviceFiles").mockResolvedValue("");
  const assign = vi.fn();
  const prevLocation = window.location;
  Object.defineProperty(window, "location", { value: { ...prevLocation, assign }, configurable: true });
  try {
    localStorage.setItem("scarlet.newProjectDevice", "studio");
    await showLocalProject(computers, ["/local/Screen.mov"]);
    // Starts on the chosen Work from computer and offers switching to any other online computer.
    expect(container.querySelector('[aria-label="Videos from"]')?.textContent).toContain("Mac Studio");
    await act(async () => firstVideo().click());
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Videos from"]')!.click());
    const miniOption = [...container.querySelectorAll<HTMLElement>('[role="option"]')].find(o => o.textContent === "Mac mini")!;
    await act(async () => miniOption.click());
    await flush();
    expect(container.textContent).toContain("Interview.mov · Mac Studio");
    await act(async () => firstVideo().click());
    expect(container.textContent).toContain("Videos from other computers will be copied to Mac Studio.");

    await act(async () => localButton("Create project").click());
    expect(container.textContent).toContain("Your project was created. Reconnect Mac mini.");
    expect(studio.createProject).toHaveBeenCalledOnce();
    expect(studio.importMedia).toHaveBeenCalledOnce();
    expect(receive).toHaveBeenCalledExactlyOnceWith("/receive", "POST", {
      source: "mini", destination: "studio", projectId: created.id,
      videos: [{ source: "folder", id: "fv_demo", importId: expect.any(String) }],
    });
    expect(sendLocal).not.toHaveBeenCalled();

    await act(async () => localButton("Continue").click());
    expect(studio.createProject).toHaveBeenCalledOnce();
    expect(studio.importMedia).toHaveBeenCalledOnce();
    expect(receive).toHaveBeenCalledTimes(2);
    expect(receive.mock.calls[1]).toEqual(receive.mock.calls[0]);
    expect(sendLocal).toHaveBeenCalledExactlyOnceWith("studio", created.id, ["/local/Screen.mov"]);
    expect(assign).toHaveBeenCalledWith(`/p/${created.id}?device=studio&panel=media`);
  } finally {
    Object.defineProperty(window, "location", { value: prevLocation, configurable: true });
  }
});

it("never silently creates a local project if its chosen host stops responding", async () => {
  localStorage.setItem("scarlet.newProjectDevice", "studio");
  vi.spyOn(client, "clientForDevice").mockReturnValue(mockPeerClient());
  await showLocalProject();
  await showLocalProject([]);
  expect(localButton("Create project").disabled).toBe(true);
  expect(container.textContent).toContain("Mac Studio is offline");
  await act(async () => container.querySelector<HTMLButtonElement>("#np-home")!.click());
  await act(async () => container.querySelector<HTMLElement>('[role="option"]')!.click());
  expect(localButton("Create project").disabled).toBe(false);
});

it("shows Work from while linked computers are connecting and restores the remembered computer once they arrive", async () => {
  localStorage.setItem("scarlet.newProjectDevice", "studio");
  vi.spyOn(client, "clientForDevice").mockReturnValue(mockPeerClient());
  const renderModal = async (homes: typeof computers, connecting: boolean) => {
    await act(async () => root.render(<MemoryRouter><Routes>
      <Route path="/" element={<NewProjectModal homes={homes} here={computers[0]} connecting={connecting} initialFiles={[]} empty={false} notice="" onClose={vi.fn()} />} />
      <Route path="/p/:id" element={<LocalWorkspace />} />
    </Routes></MemoryRouter>));
  };

  // Opened right after launch before linked computers finish connecting.
  await renderModal([], true);
  const picker = () => container.querySelector<HTMLButtonElement>("#np-home")!;
  expect(picker()).toBeTruthy();
  expect(picker().disabled).toBe(true);
  expect(picker().textContent).toBe("This device");
  expect(container.textContent).toContain("Connecting to your other computers…");
  expect(localButton("Create project").disabled).toBe(false);

  // Once linked computers finish connecting, Work from unlocks and restores the saved computer.
  await renderModal(computers, false);
  expect(picker().disabled).toBe(false);
  expect(picker().textContent).toBe("Mac Studio");
  expect(container.textContent).not.toContain("Connecting to your other computers…");
});

it("does not switch Work from after the editor already started creating a local project while computers were connecting", async () => {
  localStorage.setItem("scarlet.newProjectDevice", "studio");
  vi.spyOn(client, "clientForDevice").mockReturnValue(mockPeerClient());
  let resolveCreate!: (project: ReturnType<typeof createProject>) => void;
  vi.spyOn(useProjectStore.getState(), "createProject").mockImplementation(
    () => new Promise(resolve => { resolveCreate = resolve; }),
  );
  const renderModal = async (homes: typeof computers, connecting: boolean) => {
    await act(async () => root.render(<MemoryRouter><Routes>
      <Route path="/" element={<NewProjectModal homes={homes} here={computers[0]} connecting={connecting} initialFiles={[]} empty={false} notice="" onClose={vi.fn()} />} />
      <Route path="/p/:id" element={<LocalWorkspace />} />
    </Routes></MemoryRouter>));
  };

  await renderModal([], true);
  await act(async () => localButton("Create project").click());
  await renderModal(computers, false);
  expect(container.querySelector<HTMLButtonElement>("#np-home")!.textContent).toBe("This device");

  const project = createProject("Quick Local");
  await act(async () => { resolveCreate(project); });
  expect(container.textContent).toBe(`/p/${project.id}`);
});

const recording = { id: "drive-id", name: "Recording.mp4", size: 4_000_000_000 };
function mockDrive() {
  const status = vi.fn().mockResolvedValue({ configured: true, connected: true, allowLinked: true, connecting: false });
  const importFiles = vi.fn().mockResolvedValue(undefined);
  const source = vi.spyOn(drive, "connectors").mockReturnValue({
    ...drive.connectors(),
    status,
    search: vi.fn().mockResolvedValue({ files: [recording] }),
    importFiles,
  });
  return { source, status, importFiles };
}
async function chooseRecording() {
  await act(async () => localButton("Google Drive").click());
  await act(async () => container.querySelector<HTMLInputElement>('[aria-label="Google Drive files"] input')!.click());
  await act(async () => localButton("Add 1 file").click());
}

it("hides Google Drive until the selected computer allows linked imports", async () => {
  const { source, status } = mockDrive();
  status.mockResolvedValueOnce({ configured: false, connected: false, allowLinked: false });
  vi.spyOn(client, "clientForDevice").mockReturnValue(mockPeerClient());
  localStorage.setItem("scarlet.newProjectDevice", "studio");
  await showLocalProject();
  expect(container.querySelector("#np-home")?.textContent).toBe("Mac Studio");
  expect(source).toHaveBeenCalledWith("studio");
  expect(localButton("Google Drive")).toBeUndefined();
  expect(localButton("Choose from this computer…").disabled).toBe(false);

  await act(async () => { window.dispatchEvent(new Event("focus")); });
  expect(localButton("Google Drive")).toBeDefined();
  status.mockResolvedValueOnce({ connected: true, allowLinked: false });
  await act(async () => { window.dispatchEvent(new Event("focus")); });
  expect(localButton("Google Drive")).toBeUndefined();
});

it("never carries Drive access across computers, even if a previous check finishes late", async () => {
  const { status } = mockDrive();
  vi.spyOn(client, "clientForDevice").mockReturnValue(mockPeerClient());
  await showLocalProject();
  expect(localButton("Google Drive")).toBeDefined();
  const choose = async (name: string) => {
    await act(async () => container.querySelector<HTMLButtonElement>("#np-home")!.click());
    await act(async () => [...container.querySelectorAll<HTMLElement>('[role="option"]')].find(o => o.textContent === name)!.click());
  };
  let finish!: (status: drive.ConnectorStatus) => void;
  const pending = new Promise<drive.ConnectorStatus>(resolve => { finish = resolve; });
  status.mockReturnValueOnce(pending).mockRejectedValueOnce(new Error("Offline"));
  await choose("Mac Studio");
  expect(localButton("Google Drive")).toBeUndefined();
  await choose("Mac mini");
  await act(async () => finish({ configured: true, connected: true, allowLinked: true, connecting: false }));
  expect(localButton("Google Drive")).toBeUndefined();
});

it("offers local Drive sign-in from New project only when this build supports it", async () => {
  const { status } = mockDrive();
  status.mockResolvedValue({ configured: true, connected: false, allowLinked: false })
    .mockResolvedValueOnce({ configured: false, connected: false, allowLinked: false });
  await showLocalProject();
  expect(localButton("Google Drive")).toBeUndefined();
  await act(async () => { window.dispatchEvent(new Event("focus")); });
  await act(async () => localButton("Google Drive").click());
  expect(localButton("Connect Google Drive")).toBeDefined();
});

it("keeps a native file and a Drive selection in the same local project", async () => {
  const { importFiles } = mockDrive();
  const project = createProject("Interview");
  const make = vi.spyOn(useProjectStore.getState(), "createProject").mockResolvedValue(project);
  const enqueue = vi.spyOn(imports, "enqueueImports").mockResolvedValue(undefined);
  const localFiles = ["/local/Interview.mov"];
  await showLocalProject([], localFiles);
  await chooseRecording();
  expect(container.querySelector<HTMLInputElement>("#np-name")!.value).toBe("Interview");
  expect(container.querySelector('[aria-label="Selected Google Drive files"]')?.textContent).toContain(recording.name);
  await act(async () => localButton("Create project").click());
  expect(make).toHaveBeenCalledExactlyOnceWith({ name: "Interview" });
  expect(importFiles).toHaveBeenCalledExactlyOnceWith(project.id, [recording]);
  expect(enqueue).toHaveBeenCalledExactlyOnceWith(project.id, localFiles, expect.anything());
  expect(container.textContent).toBe(`/p/${project.id}?panel=media`);
});

it("clears Drive selections and their suggested name when Work from changes, then downloads directly on the chosen host", async () => {
  const { source, importFiles } = mockDrive();
  const project = createProject("Recording");
  const studio = mockPeerClient({ createProject: vi.fn().mockResolvedValue({ project }) });
  vi.spyOn(client, "clientForDevice").mockReturnValue(studio);
  const send = vi.spyOn(deviceProjects, "addDeviceFiles");
  const assign = vi.fn();
  const previous = window.location;
  Object.defineProperty(window, "location", { value: { ...previous, assign }, configurable: true });
  try {
    await showLocalProject();
    await chooseRecording();
    const name = container.querySelector<HTMLInputElement>("#np-name")!;
    expect(name.value).toBe("Recording");
    expect(importFiles).not.toHaveBeenCalled();
    await act(async () => container.querySelector<HTMLButtonElement>("#np-home")!.click());
    await act(async () => [...container.querySelectorAll<HTMLElement>('[role="option"]')].find(o => o.textContent === "Mac Studio")!.click());
    expect(name.value).toBe("");
    expect(container.querySelector('[aria-label="Selected Google Drive files"]')).toBeNull();
    await chooseRecording();
    expect(source).toHaveBeenLastCalledWith("studio");
    await act(async () => localButton("Create project").click());
    expect(source).toHaveBeenLastCalledWith("studio");
    expect(importFiles).toHaveBeenCalledExactlyOnceWith(project.id, [recording]);
    expect(send).not.toHaveBeenCalled();
    expect(assign).toHaveBeenCalledWith(`/p/${project.id}?device=studio&panel=media`);
  } finally {
    Object.defineProperty(window, "location", { value: previous, configurable: true });
  }
});

/** New project on Mac Studio, with a screen recording that is already there and a camera file from this computer. */
async function startOnStudio(overrides: Partial<ScarletApi> = {}, files = ["/local/Camera.mp4"]) {
  const project = createProject("Interview");
  const screen: MediaAsset = { id: "med_screen", kind: "video", name: "Interview.mov", path: "med_screen.mov", width: 3024, height: 1964, fps: 60 };
  const studio = mockPeerClient({
    libraryMedia: vi.fn().mockResolvedValue(studioLibrary), createProject: vi.fn().mockResolvedValue({ project }),
    importMedia: vi.fn().mockResolvedValue({ media: screen }), ...overrides,
  });
  vi.spyOn(client, "clientForDevice").mockReturnValue(studio);
  vi.spyOn(client.api, "expandMediaPaths").mockImplementation(async files => ({ files, folders: 0, emptyFolders: [] }));
  const assign = vi.fn();
  vi.spyOn(window, "location", "get").mockReturnValue({ ...window.location, assign });
  localStorage.setItem("scarlet.newProjectDevice", "studio");
  await showLocalProject(computers, files);
  await act(async () => firstVideo().click());
  return { project, studio, assign };
}

it("counts every video of a new project on another computer towards its format, wherever it comes from", async () => {
  const { importFiles } = mockDrive();
  const send = vi.spyOn(linkedDevices, "changeFileSend").mockResolvedValue(undefined);
  const { project, studio, assign } = await startOnStudio();
  await chooseRecording();
  await act(async () => localButton("Create project").click());
  // The one already there doesn't set the format alone, and is put forward only once the others are on their way.
  expect(studio.importMedia).toHaveBeenCalledExactlyOnceWith(project.id, expect.objectContaining({ mediaId: "med_take", deferFormat: true }));
  expect(studio.updateProject).toHaveBeenCalledExactlyOnceWith(project.id, {
    settings: { width: 3024, height: 1964, aspect: "custom", fps: 60 }, expectedFormat: { settings: project.settings, head: null },
  });
  const order = [importFiles, send, vi.mocked(studio.updateProject)].map(call => call.mock.invocationCallOrder[0]!);
  expect(order).toEqual([...order].sort((a, b) => a - b));
  expect(assign).toHaveBeenCalledExactlyOnceWith(`/p/${project.id}?device=studio&panel=media`);
});

it("hands files for another computer over once when New project has to be continued", async () => {
  const send = vi.spyOn(linkedDevices, "changeFileSend").mockRejectedValueOnce(new Error("Scarlet isn’t responding right now.")).mockResolvedValue(undefined);
  const { project, studio, assign } = await startOnStudio({
    updateProject: vi.fn().mockRejectedValueOnce(new Error("Reconnect Mac Studio.")).mockResolvedValue({}),
  });
  await act(async () => localButton("Create project").click());
  expect(container.textContent).toContain("Your project was created. Scarlet isn’t responding right now.");
  expect(send).toHaveBeenCalledExactlyOnceWith("POST", "", {
    destination: "studio", projectId: project.id, sources: ["/local/Camera.mp4"], importIds: [expect.any(String)],
  });
  // This computer's engine may have queued the file before its answer was lost.
  await act(async () => localButton("Continue").click());
  expect(send).toHaveBeenCalledTimes(2);
  expect(send.mock.calls[1]).toEqual(send.mock.calls[0]);
  expect(container.textContent).toContain("Your project was created. Reconnect Mac Studio.");
  // Accepted now, it isn't sent again whatever else fails.
  await act(async () => localButton("Continue").click());
  expect(send).toHaveBeenCalledTimes(2);
  expect(studio.updateProject).toHaveBeenCalledTimes(2);
  expect(assign).toHaveBeenCalledExactlyOnceWith(`/p/${project.id}?device=studio&panel=media`);
});

it.each(["Cancel", "Continue"])("matches a new project on another computer to the video it has when the file after it fails: %s", async press => {
  vi.spyOn(linkedDevices, "changeFileSend").mockRejectedValueOnce(new Error("Scarlet isn’t responding right now.")).mockResolvedValue(undefined);
  const { project, studio } = await startOnStudio();
  await act(async () => localButton("Create project").click());
  expect(container.textContent).toContain("Your project was created. Scarlet isn’t responding right now.");
  // More can still follow, and the best of them all counts.
  expect(studio.updateProject).not.toHaveBeenCalled();
  await act(async () => localButton(press).click());
  expect(studio.importMedia).toHaveBeenCalledOnce();
  expect(studio.updateProject).toHaveBeenCalledExactlyOnceWith(project.id, {
    settings: { width: 3024, height: 1964, aspect: "custom", fps: 60 }, expectedFormat: { settings: project.settings, head: null },
  });
});

it("asks nothing of the other computer when New project is cancelled before anything was made there", async () => {
  const { studio } = await startOnStudio();
  await act(async () => localButton("Cancel").click());
  expect(studio.createProject).not.toHaveBeenCalled();
  expect(studio.updateProject).not.toHaveBeenCalled();
});

it("keeps New project open when a file for another computer can't be read, and sends none until the editor has chosen again", async () => {
  const files = ["/local/Camera.mp4", "/local/Gone.mov"];
  const send = vi.spyOn(linkedDevices, "changeFileSend").mockResolvedValue(undefined)
    .mockRejectedValueOnce(new ScarletApiError(400, "file_path", "“Gone.mov” can’t be read on this computer.", { unreadable: [files[1]] }));
  const { assign } = await startOnStudio({}, files);
  await act(async () => localButton("Create project").click());
  expect(container.textContent).toContain("Your project was created. “Gone.mov” can’t be read on this computer.");
  expect(send).toHaveBeenCalledOnce();
  expect(assign).not.toHaveBeenCalled();
  await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Remove Gone.mov"]')!.click());
  await act(async () => localButton("Continue").click());
  expect(send.mock.calls.map(call => (call[2] as { sources: string[] }).sources)).toEqual([files, files.slice(0, 1)]);
  expect(assign).toHaveBeenCalledOnce();
});

it.each([
  ["a file from this computer and a video already there", true], ["a file from this computer", false],
] as const)("opens a new project on another computer without asking whether to leave, once %s went with it", async (_chosen, there) => {
  const send = vi.spyOn(linkedDevices, "changeFileSend").mockResolvedValue(undefined);
  const { project, studio, assign } = await startOnStudio();
  if (!there) await act(async () => firstVideo().click());
  // Linux asks once the form is drawn again, which is after the page was told to go.
  const leaves = () => window.dispatchEvent(new Event("beforeunload", { cancelable: true }));
  expect(leaves()).toBe(false);
  await act(async () => localButton("Create project").click());
  expect(assign).toHaveBeenCalledOnce();
  expect(leaves()).toBe(true);
  // Something else on the page can still ask. An editor who stays can carry on, and nothing goes twice.
  await act(async () => localButton("Continue").click());
  expect(assign.mock.calls).toEqual(Array(2).fill([`/p/${project.id}?device=studio&panel=media`]));
  expect(send).toHaveBeenCalledOnce();
  expect(studio.importMedia).toHaveBeenCalledTimes(there ? 1 : 0);
});

it("retries a Drive handoff without creating another project or sending a linked batch again", async () => {
  const { importFiles } = mockDrive();
  importFiles.mockRejectedValueOnce(new Error("Please reconnect Google Drive."));
  const project = createProject("Interview");
  const make = vi.spyOn(useProjectStore.getState(), "createProject").mockResolvedValue(project);
  vi.spyOn(client, "clientForDevice").mockReturnValue(mockPeerClient({ libraryMedia: vi.fn().mockResolvedValue(studioLibrary) }));
  const receive = vi.spyOn(linkedDevices, "deviceCall").mockResolvedValue({ ok: true });
  await showLocalProject(computers.slice(0, 2));
  await act(async () => localButton("From another computer").click());
  await act(async () => firstVideo().click());
  await chooseRecording();
  await act(async () => localButton("Create project").click());
  expect(container.textContent).toContain("Your project was created. Please reconnect Google Drive.");
  await act(async () => localButton("Continue").click());
  expect(make).toHaveBeenCalledExactlyOnceWith({ name: "Interview" });
  expect(receive).toHaveBeenCalledOnce();
  expect(importFiles).toHaveBeenCalledTimes(2);
  expect(importFiles.mock.calls[0]![1][0]).toBe(importFiles.mock.calls[1]![1][0]);
  expect(container.textContent).toBe(`/p/${project.id}?panel=media`);
});

it("guards an unsubmitted project selection on quit without restoring a temporary file grant", async () => {
  await act(async () => root.render(
    <MemoryRouter>
      <NewProjectModal initialFiles={["/private/Interview.mov"]} empty={false} notice="" onClose={vi.fn()} />
    </MemoryRouter>,
  ));
  expect(window.dispatchEvent(new Event("beforeunload", { cancelable: true }))).toBe(false);
  expect(JSON.stringify(localStorage)).not.toContain("Interview.mov");
  await act(async () => root.render(null));
  expect(window.dispatchEvent(new Event("beforeunload", { cancelable: true }))).toBe(true);
});
