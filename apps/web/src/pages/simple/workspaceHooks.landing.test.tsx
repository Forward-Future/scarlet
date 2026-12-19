// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { Change } from "@scarlet/timeline";
import { useLandingTracker } from "./workspaceHooks";

it("takes the edits a version already had as there before, and lands only those applied while it is open", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  let now = 1_000_000;
  vi.spyOn(Date, "now").mockImplementation(() => now);
  const edit = (id: string, state: Change["state"] = "approved") => ({ id, state }) as Change;
  let landed: string[] = [];
  function Harness({ version, changes }: { version: string; changes: Change[] }) {
    const { justLanded } = useLandingTracker(changes, undefined, version);
    landed = changes.filter(c => justLanded(c.id)).map(c => c.id);
    return null;
  }
  const root = createRoot(document.createElement("div"));
  // A minute goes by before each look, so nothing is still landing from the one before.
  const look = async (version: string, ...changes: Change[]) => {
    now += 60_000;
    await act(async () => root.render(<Harness version={version} changes={changes} />));
    return landed;
  };
  try {
    expect(await look("main", edit("title"))).toEqual([]);
    expect(await look("main", edit("title"), edit("music"))).toEqual(["music"]);
    // Another version opens with edits of its own, one of them still waiting on the editor.
    expect(await look("short", edit("hook"), edit("crop", "ready"))).toEqual([]);
    expect(await look("short", edit("hook"), edit("crop"))).toEqual(["crop"]);
    expect(await look("short", edit("hook"), edit("crop"), edit("captions"))).toEqual(["captions"]);
    expect(await look("main", edit("title"), edit("music"))).toEqual([]);
  } finally {
    await act(async () => root.unmount());
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});
