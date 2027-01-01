// @vitest-environment happy-dom
import { act } from "react";
import { MemoryRouter } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";
import { ScarletApiError } from "@scarlet/shared";
import { api } from "../../lib/client";
import { SimpleWorkspace } from "../SimpleWorkspace";
import { createWorkspaceHarness, openRocketBrollBatch } from "./simpleWorkspace.testkit";

vi.mock("../../components/agent/AgentChip", async importOriginal => ({
  ...await importOriginal<typeof import("../../components/agent/AgentChip")>(),
  useAgentAvailability: () => ({ effective: { agent: "claude", model: "opus" }, available: [], none: false, unavailableReason: "" }),
  useModelsConnecting: () => false,
}));

describe("Reject edit sent from a safe edit", () => {
  const env = createWorkspaceHarness({ hosts: true });

  it("closes the card to show the timeline instead of moving on when Scarlet is asked to reject a safe edit", async () => {
    const { batchChange, createTask, aim } = await openRocketBrollBatch(
      env.container,
      () => act(async () => env.root.render(<MemoryRouter><SimpleWorkspace /></MemoryRouter>)),
    );

    // The engine can't put it back itself: Scarlet is asked, and the row is Working's by the time the request is in.
    const rejectEdits = vi.spyOn(api, "rejectEdits").mockRejectedValue(new ScarletApiError(409, "needs_scarlet", "This edit can’t be put back as it was."));
    const reject = env.container.querySelector<HTMLButtonElement>(".edit-card-reject")!;
    await act(async () => reject.click());
    await act(async () => {});
    await act(async () => {});
    expect(rejectEdits).toHaveBeenCalledTimes(1);
    expect(createTask).toHaveBeenCalledTimes(1);
    expect(createTask.mock.calls[0]![1].context).toMatchObject({ changeId: batchChange.id, editIndex: 1 });

    // The card closes to show the timeline instead of moving to the next safe edit or up to Needs review.
    expect(env.container.querySelector(".edit-card")).toBeNull();
    expect(aim()).toBe("");
    expect(aim()).not.toContain("Hum taken out");
    expect(aim()).not.toContain("Sponsor segment");
  });
});
