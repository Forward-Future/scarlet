// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { createMemoryRouter, RouterProvider } from "react-router-dom";
import { expect, it, vi } from "vitest";
import { LearnPage } from "../pages/LearnPage";
import { useLearnStore } from "../stores/learn";
import { api } from "./client";
import { dropTargets } from "./dropTargets";
import { useEscapeToLeave } from "./uiHooks";

it("takes a file on a page that had to load before it drew its drop zone", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  let loaded!: () => void;
  vi.spyOn(api, "learnSessions").mockReturnValue(new Promise(resolve => { loaded = () => resolve({ learnSessions: [] }); }));
  const el = document.createElement("div");
  document.body.append(el);
  const root = createRoot(el);
  const router = createMemoryRouter([
    { path: "/settings/learn", element: <LearnPage /> },
    { path: "/settings/learn/new", element: <p>New study</p> },
  ], { initialEntries: ["/settings/learn"] });
  try {
    await act(async () => root.render(<RouterProvider router={router} />));
    expect(el.textContent).toContain("Loading Learn studies…");
    await act(async () => loaded());
    await act(async () => dropTargets.get(el.querySelector("[data-file-drop]")!)?.drop(["/Users/me/reference.mov"]));
    expect(router.state.location).toMatchObject({ pathname: "/settings/learn/new", state: { initialFiles: [{ path: "/Users/me/reference.mov" }] } });
  } finally {
    await act(async () => root.unmount());
    el.remove();
    router.dispose();
    useLearnStore.setState(useLearnStore.getInitialState());
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

it("keeps the caret in a field when Esc only puts away an input method's suggestions", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const leave = vi.fn();
  const Page = () => { useEscapeToLeave(leave); return <input />; };
  const el = document.createElement("div");
  document.body.append(el);
  const root = createRoot(el);
  try {
    await act(async () => root.render(<Page />));
    const field = el.querySelector("input")!;
    const esc = (keyCode?: number) => act(async () => { document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", keyCode, bubbles: true })); });
    field.focus();
    await esc(229);
    expect(document.activeElement).toBe(field);
    await esc();
    expect(document.activeElement).not.toBe(field);
    expect(leave).not.toHaveBeenCalled();
    await esc();
    expect(leave).toHaveBeenCalledOnce();
  } finally {
    await act(async () => root.unmount());
    el.remove();
    vi.unstubAllGlobals();
  }
});
