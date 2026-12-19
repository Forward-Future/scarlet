// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { SavedLut } from "@scarlet/shared";
import { api } from "../lib/client";
import { useAttachmentsStore } from "./attachments";
import { draftOwnerKey } from "./draftParts";
import { useLutsStore } from "./luts";
import { useUiStore } from "./ui";

const lut: SavedLut = { id: "lut_1", name: "Sony S Log3 to 709", fileName: "Sony_S-Log3_to_709.cube", path: "lut_1.cube", createdAt: "2026-11-29T00:00:00Z" };

beforeEach(() => {
  useAttachmentsStore.setState({ byProject: {} });
  useLutsStore.setState({ luts: [], status: "ready" });
  useUiStore.setState({ agentDraft: "" });
});
afterEach(() => vi.restoreAllMocks());

it("saves a LUT dropped on the message box for every project, and names it in the message instead of attaching it", async () => {
  const importLut = vi.spyOn(api, "importLut").mockResolvedValue({ lut });
  const upload = vi.spyOn(api, "uploadAttachment");
  const file = new File(["LUT_3D_SIZE 2"], "Sony_S-Log3_to_709.cube");
  useAttachmentsStore.getState().add("prj_1", [file]);
  await useAttachmentsStore.getState().settled("prj_1");
  await vi.waitFor(() => expect(useAttachmentsStore.getState().byProject.prj_1 ?? []).toEqual([]));
  expect(importLut).toHaveBeenCalledWith(file);
  expect(upload).not.toHaveBeenCalled();
  expect(useLutsStore.getState().luts).toEqual([lut]);
  expect(useUiStore.getState().agentDraft).toBe('Use the "Sony S Log3 to 709" LUT ');
});

it("says on the file's row why a LUT couldn't be saved", async () => {
  vi.spyOn(api, "importLut").mockRejectedValue(new Error("A 33-point LUT has 35937 rows of numbers; this one has 12."));
  useAttachmentsStore.getState().add("prj_1", [{ path: "/Users/me/LUTs/broken.cube" }]);
  await vi.waitFor(() => expect(useAttachmentsStore.getState().byProject.prj_1?.[0]).toMatchObject({ state: "failed", error: expect.stringMatching(/35937 rows/) }));
  expect(useUiStore.getState().agentDraft).toBe("");
});

it.each(["remove", "switch drafts"])("does not insert a pending LUT after %s", async action => {
  let finish!: (value: { lut: SavedLut }) => void;
  vi.spyOn(api, "importLut").mockReturnValue(new Promise(resolve => { finish = resolve; }));
  const box = useUiStore.getState();
  box.openDraft("first");
  const { add, remove, settled } = useAttachmentsStore.getState();
  add("first", [{ path: "/fixture/color.cube" }]);
  const done = settled("first");
  if (action === "remove") remove("first", useAttachmentsStore.getState().byProject.first![0]!.key);
  else box.openDraft("second");
  box.setAgentDraft("Current message");
  const focus = useUiStore.getState().focusComposer;
  const focused = vi.fn();
  useUiStore.setState({ focusComposer: focused });
  try {
    finish({ lut });
    await done;
    expect(useUiStore.getState().agentDraft).toBe("Current message");
    expect(focused).not.toHaveBeenCalled();
    expect(useLutsStore.getState().luts).toContainEqual(lut);
  } finally {
    useUiStore.setState({ focusComposer: focus });
    box.openDraft(null);
  }
});

it("names a pending LUT in the draft its message was moved to", async () => {
  let finish!: (value: { lut: SavedLut }) => void;
  vi.spyOn(api, "importLut").mockReturnValue(new Promise(resolve => { finish = resolve; }));
  const box = useUiStore.getState();
  box.openDraft("first");
  const { add, move, settled } = useAttachmentsStore.getState();
  add("first", [{ path: "/fixture/color.cube" }]);
  const done = settled("first");
  const reply = draftOwnerKey("first", "reply");
  box.openDraft("first", "reply");
  move("first", reply);
  box.setAgentDraft("Grade it with the");
  try {
    finish({ lut });
    await done;
    expect(useUiStore.getState().agentDraft).toBe('Grade it with the "Sony S Log3 to 709" LUT ');
    expect(useAttachmentsStore.getState().byProject[reply]).toEqual([]);
  } finally {
    box.openDraft(null);
  }
});
