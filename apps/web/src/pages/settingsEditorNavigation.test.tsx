// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { createMemoryRouter, RouterProvider } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { api } from "../lib/client";
import { buildDb } from "../lib/mock/fixtures";
import { useAuthStore } from "../stores/auth";
import { useStyleGuidesStore } from "../stores/styleGuides";
import { SkillEditorPage } from "./SkillEditorPage";
import { StyleGuideEditorPage } from "./StyleGuideEditorPage";
import { skillNavigation, styleNavigation } from "./settingsEditorNavigation";

const db = buildDb();
const skill = db.skills[0]!;
const now = "2026-12-01T12:00:00.000Z";
const styleGuide = { id: "sg_test", name: "test-style", description: "", instructions: "Use this style", isDefault: false,
  assets: [], transitions: [], graphics: [], sounds: [], createdAt: now, updatedAt: now };

function mount() {
  const el = document.createElement("div");
  document.body.append(el);
  const root = createRoot(el);
  const router = createMemoryRouter([
    { path: "/", element: <div>Library</div> },
    { path: "/settings/skills/:skillId", ...skillNavigation.route, element: <SkillEditorPage /> },
    { path: "/settings/styles/:styleGuideId", ...styleNavigation.route, element: <StyleGuideEditorPage /> },
  ]);
  return { el, root, router };
}
let view: ReturnType<typeof mount>;
beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  useAuthStore.setState({ status: "ready" });
  useStyleGuidesStore.setState({ styleGuides: [styleGuide], status: "ready" });
  view = mount();
  await act(async () => view.root.render(<RouterProvider router={view.router} />));
});
afterEach(async () => {
  await act(async () => view.root.unmount());
  view.router.dispose();
  view.el.remove();
  useAuthStore.setState(useAuthStore.getInitialState());
  useStyleGuidesStore.setState(useStyleGuidesStore.getInitialState());
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("keeps the list in place during a fast skill read and ignores query changes", async () => {
  let finish!: () => void;
  const read = vi.spyOn(api, "skill").mockImplementation(() => new Promise(resolve => {
    finish = () => resolve({ skill, versions: [] });
  }));
  const path = "/settings/skills/" + skill.id;
  let navigation!: Promise<void>;
  await act(async () => { navigation = view.router.navigate(path); });
  expect(view.el.textContent).toBe("Library");
  await act(async () => { finish(); await navigation; });
  expect(view.el.querySelector<HTMLInputElement>("#sk-name")!.value).toBe(skill.name);
  await act(async () => { await view.router.navigate(path + "?from=library"); });
  expect(read).toHaveBeenCalledOnce();
});

it("gives a slow style read a way back without flashing the new-chat message or making another request", async () => {
  let finish!: () => void;
  const read = vi.spyOn(api, "styleGuide").mockImplementation(() => new Promise(resolve => {
    finish = () => resolve({ styleGuide, edits: [{ ...db.tasks[0]!, state: "done", summary: "Saved changes." }] });
  }));
  await act(async () => { await view.router.navigate("/settings/styles/" + styleGuide.id); });
  expect(view.el.querySelector(".skill-editor-toolbar")).not.toBeNull();
  expect(view.el.textContent).toContain("Loading conversation");
  expect(view.el.querySelector(".style-guide-chat-empty")).toBeNull();
  await act(async () => finish());
  expect(view.el.textContent).toContain("Saved changes.");
  expect(read).toHaveBeenCalledOnce();
});

it("offers a fresh read on retry after an early failure", async () => {
  const read = vi.spyOn(api, "skill").mockRejectedValueOnce(new Error("Offline")).mockResolvedValue({ skill, versions: [] });
  await act(async () => { await view.router.navigate("/settings/skills/" + skill.id); });
  expect(view.el.textContent).toContain("Offline");
  await act(async () => [...view.el.querySelectorAll("button")].find(b => b.textContent === "Retry")!.click());
  expect(view.el.querySelector<HTMLInputElement>("#sk-name")!.value).toBe(skill.name);
  expect(read).toHaveBeenCalledTimes(2);
});
