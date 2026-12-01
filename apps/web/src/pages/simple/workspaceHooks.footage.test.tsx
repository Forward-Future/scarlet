// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { emptyTimeline } from "@scarlet/timeline";
import { api } from "../../lib/client";
import { useCarryingFootage } from "./workspaceHooks";

it("loads historical footage again when an evicted version is reopened", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const base = emptyTimeline("project");
  vi.spyOn(api, "timeline").mockImplementation(async (_project, version = "head") => ({ timeline: { ...base, version } }));
  let footage: ReturnType<typeof useCarryingFootage>;
  function Harness({ wanted, version }: { wanted: string[]; version: string }) {
    footage = useCarryingFootage("project", { ...base, version }, wanted, 30);
    return null;
  }
  const root = createRoot(document.createElement("div"));
  const render = (wanted: string[], version: string) => act(async () => root.render(<Harness wanted={wanted} version={version} />));
  try {
    await render(["old"], "current");
    expect(footage!.at("old")?.version).toBe("old");
    for (let i = 0; i < 7; i++) await render([], `new-${i}`);
    expect(footage!.at("old")).toBeUndefined();
    await render(["old"], "later");
    expect(footage!.at("old")?.version).toBe("old");
  } finally {
    await act(async () => root.unmount());
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});
