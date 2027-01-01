// @vitest-environment happy-dom
import { act } from "react";
import { MemoryRouter } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";
import { CREATED_MIX_OFFER, Task, type TaskEvent } from "@scarlet/shared";
import { buildDb, PRJ } from "../../lib/mock/fixtures";
import { player } from "../../lib/player";
import { useProjectStore } from "../../stores/project";
import { SimpleWorkspace } from "../SimpleWorkspace";
import { CreatedMixLinks } from "./CreatedMixLinks";
import { createWorkspaceHarness, makeProjectData, readyProjectState, stubWorkspaceApi } from "./simpleWorkspace.testkit";

describe("created mix links in threads", () => {
  const env = createWorkspaceHarness();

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
    const data = makeProjectData(db, {
      changes: [],
      notes: [],
      tasks: reported ? [shortTask, spawnedTask] : [shortTask],
      taskEvents: reported ? { [shortTask.id]: [event] } : {},
      taskEventScopes: { [shortTask.id]: "conversation" },
      branches: [
        { name: "main", branchId: "br_main", head: project.head, settings: project.settings },
        { name: "NSA & Cloudflare Panic Short", branchId: "br_short", head: project.head, settings: verticalSettings },
      ],
    });

    const switchBranch = vi.fn().mockResolvedValue({ ...project, branch: "NSA & Cloudflare Panic Short", branchId: "br_short", settings: verticalSettings });
    const pauseSpy = vi.spyOn(player, "pause").mockImplementation(() => {});
    useProjectStore.setState(readyProjectState(data, { switchBranch }));
    stubWorkspaceApi(db, { emptyThreadEdits: project.head! });

    await act(async () => env.root.render(<MemoryRouter><SimpleWorkspace /></MemoryRouter>));

    const row = () => [...env.container.querySelectorAll<HTMLButtonElement>(".conversation-row")].find(b => b.textContent?.includes("/short"))!;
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

    const card = env.container.querySelector<HTMLElement>(".edit-card.is-reply")!;
    expect(card).toBeTruthy();
    expect(card.querySelector<HTMLButtonElement>('[data-log-control="reply-open-mix"]')).toBeTruthy();

    await act(async () => env.container.querySelector<HTMLButtonElement>(".conversation-item .conversation-chat button")!.click());
    const panel = env.container.querySelector<HTMLElement>("#conversation-panel")!;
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
    await act(async () => env.root.render(
      <CreatedMixLinks
        mixes={[
          { key: "b1", branch: "Clip 1", name: "Clip 1", aspect: "9:16", removed: false, current: false, activity: "waiting" },
          { key: "b2", name: "Old Clip", aspect: "9:16", removed: true, current: false },
        ]}
        onOpen={onOpen}
      />,
    ));

    expect(env.container.querySelector(".created-mix-group-head")?.textContent).toBe("Created 2 new mixes");
    const buttons = env.container.querySelectorAll<HTMLButtonElement>('[data-log-control="reply-open-mix"]');
    expect(buttons).toHaveLength(1);
    expect(buttons[0]!.textContent).toContain("Clip 1");
    expect(buttons[0]!.textContent).toContain("Needs your answer");
    const removed = env.container.querySelector(".created-mix-row.is-removed")!;
    expect(removed.textContent).toContain("Old Clip");
    expect(removed.textContent).toContain("Removed");

    await act(async () => buttons[0]!.click());
    expect(onOpen).toHaveBeenCalledWith("Clip 1");
    expect(env.container.querySelector('[role="alert"]')?.textContent).toContain("Couldn’t open mix. Mix no longer exists.");
  });
});
