// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { useUiStore } from "../stores/ui";
import { useAppUpdate } from "./appUpdate";
import { desktop } from "./desktop";
import { clearUpdatePlace, restoreUpdatePlace } from "./updatePlace";
import { enableUpdateStatus } from "./updateStatus";

it("reopens the project bookmarked on the way to Settings when installing an update", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const project = "/p/prj_1?device=11111111-1111-4111-8111-111111111111&t=52.7&open=call%3Acut%3A3#review";
  useUiStore.setState({ settingsReturnTo: project });
  window.history.replaceState(null, "", "/settings#updates");
  enableUpdateStatus("release");
  vi.spyOn(desktop, "updateStatus").mockResolvedValue({ ready: "1.2.3", building: null, source: "release" });
  const restart = vi.spyOn(desktop, "restartForUpdate").mockResolvedValue();
  let update: ReturnType<typeof useAppUpdate>;
  function Reader() { update = useAppUpdate(); return null; }
  const root = createRoot(document.createElement("div"));
  try {
    await act(async () => root.render(<Reader />));
    await act(async () => update.install());
    expect(restart).toHaveBeenCalledExactlyOnceWith("1.2.3");
    window.history.replaceState(null, "", "/");
    restoreUpdatePlace();
    expect(window.location.pathname + window.location.search + window.location.hash).toBe(project);
  } finally {
    await act(async () => root.unmount());
    useUiStore.setState({ settingsReturnTo: null });
    clearUpdatePlace();
    window.history.replaceState(null, "", "/");
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});
