// @vitest-environment happy-dom
import { act } from "react";
import { MemoryRouter } from "react-router-dom";
import { describe, expect, it } from "vitest";
import { useUiStore } from "../../stores/ui";
import { SimpleWorkspace } from "../SimpleWorkspace";
import { createWorkspaceHarness, openDoneEdits, openRocketBrollBatch, setupBatchEditWorkspace } from "./simpleWorkspace.testkit";

describe("a revision sent from a safe edit", () => {
  const env = createWorkspaceHarness({ hosts: true });
  const render = () => act(async () => env.root.render(<MemoryRouter><SimpleWorkspace /></MemoryRouter>));

  async function sendRevision(text: string) {
    await act(async () => { useUiStore.getState().setAgentDraft(text); });
    await act(async () => {});
    const send = env.container.querySelector<HTMLButtonElement>(".composer-send")!;
    expect(send.disabled).toBe(false);
    await act(async () => send.click());
    await act(async () => {});
    await act(async () => {});
  }

  it("revises the selected applied edit in Done and closes its card", async () => {
    const { batchChange, createTask } = setupBatchEditWorkspace(changeId => [
      { changeId, spot: 0, label: "Haiku title", range: { start: 25, end: 28 }, kind: "graphic", previous: [] },
      { changeId, spot: 1, label: "Sonnet title", range: { start: 60, end: 63 }, kind: "graphic", previous: [] },
      { changeId, spot: 2, label: "Hydrogen title", range: { start: 100, end: 103 }, kind: "graphic", previous: [] },
      { changeId, spot: 3, label: "Neon title", range: { start: 140, end: 143 }, kind: "graphic", previous: [] },
    ]);

    await render();
    await act(async () => {});

    const { appliedRows } = await openDoneEdits(env.container);
    // Every title is a row of its own: open the second, "Sonnet title".
    expect(appliedRows().map(r => r.querySelector(".simple-pass-words")?.firstChild?.textContent)).toEqual(["Haiku title", "Sonnet title", "Hydrogen title", "Neon title"]);
    await act(async () => appliedRows()[1]!.click());
    await act(async () => {});
    expect(env.container.querySelector(".composer-aim-row")?.textContent).toContain("Sonnet title");

    await sendRevision("Make it bolder");
    expect(createTask).toHaveBeenCalledTimes(1);
    expect(createTask.mock.calls[0]![1].context).toMatchObject({ changeId: batchChange.id, editIndex: 1 });

    // The card closes cleanly and keeps the editor right at that spot instead of jumping away to another edit.
    expect(env.container.querySelector(".edit-card")).toBeNull();
    expect(env.container.querySelector(".composer-aim-row")).toBeNull();
  });

  it("closes the card cleanly without jumping to another safe edit or up to Needs review", async () => {
    const { batchChange, createTask, aim } = await openRocketBrollBatch(env.container, render);

    await sendRevision("Use a different shot");
    expect(createTask).toHaveBeenCalledTimes(1);
    expect(createTask.mock.calls[0]![1].context).toMatchObject({ changeId: batchChange.id, editIndex: 1 });

    // The card closes cleanly instead of jumping to another safe edit or up to Needs review.
    expect(env.container.querySelector(".edit-card")).toBeNull();
    expect(aim()).toBe("");
    expect(aim()).not.toContain("Hum taken out");
    expect(aim()).not.toContain("Sponsor segment");
  });
});
