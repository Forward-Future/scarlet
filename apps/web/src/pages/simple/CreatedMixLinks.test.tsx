// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CREATED_MIX_OFFER, fullRenderContext, Task, type TaskEvent } from "@scarlet/shared";
import { buildDb, PRJ } from "../../lib/mock/fixtures";
import { api } from "../../lib/client";
import { player } from "../../lib/player";
import { useProjectStore, type ProjectData } from "../../stores/project";
import { useUiStore } from "../../stores/ui";
import { SimpleWorkspace } from "../SimpleWorkspace";
import { CreatedMixLinks } from "./CreatedMixLinks";

function stubMedia() {
  Object.defineProperty(HTMLMediaElement.prototype, "pause", { configurable: true, value: vi.fn() });
  Object.defineProperty(HTMLMediaElement.prototype, "play", { configurable: true, value: vi.fn(() => Promise.resolve()) });
  Object.defineProperty(HTMLMediaElement.prototype, "load", { configurable: true, value: vi.fn() });
}

describe("created mix links in threads", () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;
  const oldUi = useUiStore.getState();
  const oldProject = useProjectStore.getState();

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    stubMedia();
    localStorage.clear();
    useUiStore.setState(oldUi, true);
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    localStorage.clear();
    useUiStore.setState(oldUi, true);
    useProjectStore.setState(oldProject, true);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  /** The workspace after a request for a vertical short, whose run reports the mix it made now or before the window opened. */
  const open = async (reported: boolean) => {
    const db = buildDb();
    const project = db.projects.find(p => p.id === PRJ)!;
    const verticalSettings = { ...project.settings, aspect: "9:16" as const, width: 1080, height: 1920 };
    const shortTask = Task.parse({
      id: "tsk_short",
      projectId: PRJ,
      kind: "edit",
      agent: "claude",
      instruction: "/short",
      state: "done",
      createdBy: { type: "human", name: "Editor" },
      context: { branch: "main", message: "/short", version: project.head ?? undefined },
      reply: "I left the main edit untouched and started building the vertical short in a separate mix.",
      summary: "I left the main edit untouched and started building the vertical short in a separate mix.",
      createdAt: "2026-12-07T10:00:00.000Z",
      finishedAt: "2026-12-07T10:01:00.000Z",
    });
    const spawnedTask = Task.parse({
      id: "tsk_spawned",
      projectId: PRJ,
      kind: "edit",
      agent: "claude",
      instruction: "Build vertical short",
      state: "running",
      createdBy: { type: "human", name: "Editor" },
      context: { branch: "NSA & Cloudflare Panic Short", spawnedFromTaskId: shortTask.id },
      createdAt: "2026-12-07T10:00:30.000Z",
    });
    const event: TaskEvent = {
      id: "ev_mix_1",
      taskId: shortTask.id,
      at: "2026-12-07T10:00:30.000Z",
      type: "log",
      text: "Created mix “NSA & Cloudflare Panic Short”",
      data: {
        kind: "editor_progress",
        offer: CREATED_MIX_OFFER,
        branch: "NSA & Cloudflare Panic Short",
        branchId: "br_short",
        aspect: "9:16",
        spawnedTaskId: spawnedTask.id,
      },
    };
    const data: ProjectData = {
      id: PRJ,
      project,
      timeline: db.timelines[project.head!]!,
      media: project.media,
      changes: [],
      notes: [],
      renders: db.renders,
      tasks: reported ? [shortTask, spawnedTask] : [shortTask],
      taskEvents: reported ? { [shortTask.id]: [event] } : {},
      taskEventScopes: { [shortTask.id]: "conversation" },
      branches: [
        { name: "main", branchId: "br_main", head: project.head, settings: project.settings },
        { name: "NSA & Cloudflare Panic Short", branchId: "br_short", head: project.head, settings: verticalSettings },
      ],
      versions: db.versions[PRJ]!,
      fullRenderKeys: { context: fullRenderContext(project), preview: db.renders.find(r => r.kind === "full")!.key, delivery: "current-delivery" },
    };

    const switchBranch = vi.fn().mockResolvedValue({ ...project, branch: "NSA & Cloudflare Panic Short", branchId: "br_short", settings: verticalSettings });
    const pauseSpy = vi.spyOn(player, "pause").mockImplementation(() => {});
    useProjectStore.setState({
      current: data,
      status: "ready",
      load: vi.fn(),
      refreshHead: vi.fn(),
      loadTaskEvents: vi.fn().mockResolvedValue(undefined),
      switchBranch,
    });
    vi.spyOn(api, "renders").mockResolvedValue({ renders: [] });
    vi.spyOn(api, "preparePlayback").mockResolvedValue(undefined);
    vi.spyOn(api, "cutPlaybackFile").mockRejectedValue(new Error("Still streaming"));
    vi.spyOn(api, "sourceCaches").mockResolvedValue({ caches: [] });
    vi.spyOn(api, "settings").mockResolvedValue({ settings: db.settings, transcriptionAvailable: true });
    vi.spyOn(api, "skills").mockResolvedValue({ skills: [] });
    vi.spyOn(api, "waveform").mockResolvedValue({ mediaId: "m", from: 0, to: 10, peaks: [0.2, 0.8] });
    vi.spyOn(api, "cutReview").mockResolvedValue({ review: null });
    vi.spyOn(api, "retakes").mockResolvedValue({ groups: [] } as never);
    vi.spyOn(api, "threadEdits").mockResolvedValue({ version: project.head!, edits: [] });

    await act(async () => root.render(<MemoryRouter><SimpleWorkspace /></MemoryRouter>));

    const row = () => [...container.querySelectorAll<HTMLButtonElement>(".conversation-row")].find(b => b.textContent?.includes("/short"))!;
    const report = (e: TaskEvent) => act(async () => useProjectStore.getState().applyEvent({ type: "task.event", projectId: PRJ, taskId: shortTask.id, event: e }));
    return { row, report, event, switchBranch, pauseSpy };
  };

  it("names a new mix in the list of conversations as soon as its run reports it", async () => {
    const { row, report, event } = await open(false);
    await report({ ...event, id: "ev_0", text: "Working", data: { kind: "editor_progress" } });
    expect(row().textContent).not.toContain("Created mix");
    await report(event);
    expect(row().textContent).toContain("Created mix · NSA & Cloudflare Panic Short");
  });

  it("shows a Created a new mix link in the thread and switches directly to that mix on click", async () => {
    const { row, switchBranch, pauseSpy } = await open(true);
    expect(row().textContent).toContain("Created mix · NSA & Cloudflare Panic Short");

    await act(async () => row().click());

    const card = container.querySelector<HTMLElement>(".edit-card.is-reply")!;
    expect(card).toBeTruthy();
    expect(card.querySelector<HTMLButtonElement>('[data-log-control="reply-open-mix"]')).toBeTruthy();

    await act(async () => container.querySelector<HTMLButtonElement>(".conversation-item .conversation-chat button")!.click());
    const panel = container.querySelector<HTMLElement>("#conversation-panel")!;
    expect(panel.hidden).toBe(false);
    const mixButton = panel.querySelector<HTMLButtonElement>('[data-log-control="reply-open-mix"]')!;
    expect(mixButton).toBeTruthy();
    expect(mixButton.textContent).toContain("Created a new mix");
    expect(mixButton.textContent).toContain("NSA & Cloudflare Panic Short");
    expect(mixButton.textContent).toContain("9:16");
    expect(mixButton.textContent).toContain("Editing");
    expect(mixButton.getAttribute("aria-label")).toBe("Open mix NSA & Cloudflare Panic Short");

    await act(async () => mixButton.click());
    expect(pauseSpy).toHaveBeenCalled();
    expect(switchBranch).toHaveBeenCalledWith("NSA & Cloudflare Panic Short");
  });

  it("renders grouped multi-mix links, non-interactive removed mixes, and switch failures cleanly", async () => {
    const onOpen = vi.fn().mockRejectedValueOnce(new Error("Mix no longer exists."));
    await act(async () => root.render(
      <CreatedMixLinks
        mixes={[
          { key: "b1", branch: "Clip 1", name: "Clip 1", aspect: "9:16", removed: false, current: false, activity: "waiting" },
          { key: "b2", name: "Old Clip", aspect: "9:16", removed: true, current: false },
        ]}
        onOpen={onOpen}
      />,
    ));

    expect(container.querySelector(".created-mix-group-head")?.textContent).toBe("Created 2 new mixes");
    const buttons = container.querySelectorAll<HTMLButtonElement>('[data-log-control="reply-open-mix"]');
    expect(buttons).toHaveLength(1);
    expect(buttons[0]!.textContent).toContain("Clip 1");
    expect(buttons[0]!.textContent).toContain("Needs your answer");
    const removed = container.querySelector(".created-mix-row.is-removed")!;
    expect(removed.textContent).toContain("Old Clip");
    expect(removed.textContent).toContain("Removed");

    await act(async () => buttons[0]!.click());
    expect(onOpen).toHaveBeenCalledWith("Clip 1");
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("Couldn’t open mix. Mix no longer exists.");
  });
});
