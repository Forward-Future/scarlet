// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { expect, it, vi } from "vitest";
import { buildDb } from "../lib/mock/fixtures";
import { useLearnStore } from "../stores/learn";
import { useStyleGuidesStore } from "../stores/styleGuides";
import { LearnPage } from "./LearnPage";

it("says what a study is saved as by the name its style has now", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const db = buildDb();
  useLearnStore.setState({ sessions: [{ ...db.learnSessions[0]!, name: "my-brand", styleGuideId: "sty_saved", savedAt: "2026-12-10T10:00:00.000Z" }], status: "ready", error: null });
  const el = document.createElement("div");
  document.body.append(el);
  const root = createRoot(el);
  const line = () => el.querySelector(".style-guide-card-meta")!.textContent;
  try {
    await act(async () => root.render(<MemoryRouter><LearnPage /></MemoryRouter>));
    // Until the styles are read, the study's own name stands for it.
    expect(line()).toContain("Saved as @my-brand");
    await act(async () => useStyleGuidesStore.getState().apply({ ...db.styleGuides[0]!, id: "sty_saved", name: "studio-look" }));
    expect(line()).toContain("Saved as @studio-look");
  } finally {
    await act(async () => root.unmount());
    el.remove();
    useLearnStore.setState(useLearnStore.getInitialState());
    useStyleGuidesStore.setState(useStyleGuidesStore.getInitialState());
    vi.unstubAllGlobals();
  }
});
