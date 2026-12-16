// @vitest-environment happy-dom
import { act, type ComponentProps } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { clientForDevice } from "../../lib/client";
import type { ProjectTab } from "../../stores/projectTabs";
import { InstantTips } from "../ui/InstantTips";
import { ProjectTabs } from "./ProjectTabs";

const first: ProjectTab = { key: "a", id: "a", name: "Interview", pendingChanges: 2 };
const second: ProjectTab = { key: "b", id: "b", name: "Launch", activity: [{ kind: "editing" }] };
const offline: ProjectTab = { key: "c", id: "c", name: "Tour", device: "studio", offline: true, activity: [{ kind: "importing" }] };
const paused: ProjectTab = { key: "d", id: "d", name: "Outro", activity: [{ kind: "caching", paused: true }] };
const extra: ProjectTab = { key: "e", id: "e", name: "Trailer" };
let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function render(props: Partial<ComponentProps<typeof ProjectTabs>> = {}) {
  const callbacks = { onSelect: vi.fn(), onClose: vi.fn(), onReorder: vi.fn(), onGrid: vi.fn(), onProjects: vi.fn() };
  await act(async () => root.render(<>
    <ProjectTabs tabs={[first, second]} activeKey="a" grid={false}
      available={[first, second, offline, paused]} {...callbacks} {...props} />
    <InstantTips within="body" />
  </>));
  return callbacks;
}

function tabs() {
  return Array.from(container.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
}

async function press(button: HTMLElement, key: string) {
  await act(async () => { button.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })); });
}

it("shows all open projects in a single strip and differentiates active, waiting, working, offline and paused projects", async () => {
  await render({ tabs: [first, second, offline, paused, extra] });
  expect(container.querySelectorAll('[role="tablist"]')).toHaveLength(1);
  const buttons = tabs();
  expect(buttons).toHaveLength(5);
  expect(buttons.map(tab => tab.tabIndex)).toEqual([0, -1, -1, -1, -1]);
  expect(buttons[0]!.getAttribute("aria-selected")).toBe("true");
  expect(buttons[0]!.getAttribute("aria-description")).toBe("2 to review");
  expect(buttons[0]!.querySelector(".project-tab-review")?.textContent).toBe("2");
  expect(buttons[1]!.getAttribute("aria-description")).toBe("Scarlet is editing");
  expect(buttons[1]!.querySelector('[data-state="working"]')).toBeTruthy();
  expect(buttons[2]!.textContent).toContain("Offline");
  expect(buttons[3]!.getAttribute("aria-description")).toBeNull();
  expect(container.querySelectorAll('[data-state="working"]')).toHaveLength(1);
});

it("uses each computer's own frame service for tab pictures and skips offline frames", async () => {
  const reads = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("image"));
  const local = vi.spyOn(clientForDevice(), "frameUrl").mockReturnValue("/media/local/frame");
  const remote = vi.spyOn(clientForDevice("studio"), "frameUrl").mockReturnValue("/media/remote/frame");
  const poster = { mediaId: "clip", time: 5 };
  await render({ tabs: [{ ...first, poster }, { ...second, device: "studio", poster }, { ...offline, poster }] });
  expect(local).toHaveBeenCalledWith("clip", 5, 96);
  expect(remote).toHaveBeenCalledTimes(1);
  expect(container.querySelectorAll("img")).toHaveLength(2);
  expect(reads.mock.calls[0]?.[0]).toContain("priority=interactive");
  expect(container.querySelector("img")?.src).toMatch(/^blob:/);
});

it("scrolls an overflowing tab strip with an ordinary wheel, leaving horizontal trackpad gestures alone", async () => {
  await render({ tabs: [first, second, offline, paused, extra] });
  const row = container.querySelector<HTMLElement>('[role="tablist"]')!;
  Object.defineProperties(row, { scrollWidth: { value: 1100 }, clientWidth: { value: 640 } });
  const wheel = new WheelEvent("wheel", { deltaY: 70, cancelable: true });
  row.dispatchEvent(wheel);
  expect(wheel.defaultPrevented).toBe(true);
  expect(row.scrollLeft).toBe(70);
  const trackpad = new WheelEvent("wheel", { deltaY: 2, deltaX: 70, cancelable: true });
  row.dispatchEvent(trackpad);
  expect(trackpad.defaultPrevented).toBe(false);
});

it("selects, wraps with the arrow keys, and closes a background project without activating it", async () => {
  const { onSelect, onClose } = await render({ tabs: [first, second, extra] });
  const buttons = tabs();
  const a = buttons[0]!, b = buttons[1]!, c = buttons[2]!;
  await act(async () => b.click());
  expect(onSelect).toHaveBeenLastCalledWith(second);
  await press(a, "ArrowLeft");
  expect(document.activeElement).toBe(c);
  expect(onSelect).toHaveBeenLastCalledWith(extra);
  await press(c, "ArrowRight");
  expect(document.activeElement).toBe(a);
  await press(a, "End");
  expect(document.activeElement).toBe(c);
  await press(c, "Home");
  expect(document.activeElement).toBe(a);
  onSelect.mockClear();
  await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Close Launch tab"]')!.click());
  expect(onClose).toHaveBeenLastCalledWith(second);
  expect(onSelect).not.toHaveBeenCalled();
  await press(a, "Delete");
  expect(onClose).toHaveBeenLastCalledWith(first);
  expect(document.activeElement).toBe(b);
});

it("reorders with the pointer, suppresses the following click, and cancels an interrupted drag", async () => {
  const { onSelect, onReorder } = await render();
  const buttons = tabs();
  const a = buttons[0]!, b = buttons[1]!;
  vi.spyOn(a.parentElement!, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 100, 35));
  vi.spyOn(b.parentElement!, "getBoundingClientRect").mockReturnValue(new DOMRect(100, 0, 100, 35));
  const pointer = (type: string, clientX: number) => a.dispatchEvent(new PointerEvent(type, { pointerId: 1, pointerType: "mouse", clientX, bubbles: true }));
  await act(async () => {
    pointer("pointerdown", 50);
    pointer("pointermove", 150);
    pointer("pointerup", 150);
    a.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
  });
  expect(onReorder).toHaveBeenCalledWith("a", "b");
  expect(onSelect).not.toHaveBeenCalled();
  await act(async () => {
    pointer("pointerdown", 50);
    pointer("pointermove", 150);
    pointer("pointercancel", 150);
  });
  expect(onReorder).toHaveBeenCalledTimes(1);
});

it("reserves tab and plus menu spinners for active edits while keeping media details and review counts", async () => {
  const media: ProjectTab = { ...first, activity: [{ kind: "transcribing" }] };
  const linked: ProjectTab = { ...extra, device: "studio", pendingChanges: 13, activity: [{ kind: "caching" }, { kind: "importing" }] };
  await render({ tabs: [media, paused], available: [linked, second] });
  expect(tabs()[0]!.querySelector('[data-state="working"]')).toBeNull();
  expect(tabs()[0]!.getAttribute("aria-description")).toBe("Transcribing · 2 to review");
  await act(async () => container.querySelector<HTMLButtonElement>('[aria-haspopup="menu"]')!.click());
  const items = document.querySelectorAll('[role="menuitem"]');
  expect(items[2]!.querySelector('[data-state="working"]')).toBeNull();
  expect(items[2]!.querySelector(".project-tab-review")?.textContent).toBe("13");
  expect(items[3]!.querySelector('[data-state="working"]')).toBeTruthy();
});

it("opens a project from the keyboard menu, skipping open and offline choices, and links back to Projects", async () => {
  const { onSelect, onProjects } = await render();
  const open = container.querySelector<HTMLButtonElement>('[aria-haspopup="menu"]')!;
  open.focus();
  await press(open, "ArrowDown");
  await act(async () => { await new Promise(resolve => requestAnimationFrame(resolve)); });
  const items = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'));
  expect(items).toHaveLength(4);
  expect(items[0]!.textContent).toBe("New project");
  expect(items[1]!.textContent).toBe("Open existing project…");
  expect(document.activeElement).toBe(items[0]!);
  expect(items[2]!.disabled).toBe(true);
  await press(items[0]!, "ArrowDown");
  expect(document.activeElement).toBe(items[1]!);
  await press(items[1]!, "ArrowDown");
  expect(document.activeElement).toBe(items[3]!);
  await act(async () => items[3]!.click());
  expect(onSelect).toHaveBeenCalledWith(paused);
  expect(document.querySelector('[role="menu"]')).toBeNull();
  expect(document.activeElement).toBe(open);
  await act(async () => open.click());
  await act(async () => document.querySelector<HTMLButtonElement>('[role="menuitem"]')!.click());
  expect(onProjects).toHaveBeenCalledWith("new");
});

it("uses the workspace hover note once and leaves the title strip draggable outside project controls", async () => {
  await render();
  const tab = tabs()[0]!;
  expect(tab.closest("header")?.getAttribute("data-tauri-drag-region")).toBe("deep");
  expect(tab.closest("[data-tauri-drag-region]")?.getAttribute("data-tauri-drag-region")).toBe("false");
  await act(async () => { tab.dispatchEvent(new PointerEvent("pointerover", { bubbles: true, pointerType: "mouse" })); });
  expect(document.querySelectorAll(".button-tip")).toHaveLength(1);
  expect(document.querySelector(".button-tip")?.textContent).toBe("Interview · 2 to review");
  expect(tab.title).toBe("");
  await act(async () => { tab.dispatchEvent(new PointerEvent("pointerout", { bubbles: true, relatedTarget: document.body })); });
  expect(document.querySelector(".button-tip")).toBeNull();
  expect(tab.title).toBe("Interview · 2 to review");
});

it("keeps both actions when every project is open and lists other projects by latest update", async () => {
  await render({ available: [first, second] });
  const toggle = () => act(async () => container.querySelector<HTMLButtonElement>('[aria-haspopup="menu"]')!.click());
  const labels = () => Array.from(document.querySelectorAll('[role="menuitem"]'), item => item.textContent);
  await toggle();
  expect(labels()).toEqual(["New project", "Open existing project…"]);
  await toggle();
  await render({ available: [first, { ...paused, updatedAt: "2026-12-10T12:00:00Z" }, { ...extra, updatedAt: "2026-12-15T12:00:00Z" }] });
  await toggle();
  expect(labels().slice(2)).toEqual(["Trailer", "Outro"]);
});

it("keeps a long project menu outside the tab strip, inside the viewport and reachable by key", async () => {
  const available = Array.from({ length: 120 }, (_, i) => ({ key: "project-" + i, id: String(i), name: "Project " + i }));
  await render({ available });
  const open = container.querySelector<HTMLButtonElement>('[aria-haspopup="menu"]')!;
  vi.spyOn(open, "getBoundingClientRect").mockReturnValue(new DOMRect(1050, 11, 32, 32));
  await act(async () => open.click());
  await act(async () => { await new Promise(resolve => requestAnimationFrame(resolve)); });
  const panel = document.body.querySelector<HTMLElement>('[role="menu"]')!;
  expect(panel.parentElement).toBe(document.body);
  expect(panel.classList.contains("max-h-[75dvh]")).toBe(true);
  expect(panel.classList.contains("overflow-y-auto")).toBe(true);
  expect(parseFloat(panel.style.left) + parseFloat(panel.style.width)).toBeLessThan(window.innerWidth);
  expect(parseFloat(panel.style.top) + 0.75 * window.innerHeight).toBeLessThan(window.innerHeight);
  const choices = panel.querySelectorAll<HTMLButtonElement>('[role="menuitem"]');
  expect(choices).toHaveLength(122);
  await press(choices[0]!, "End");
  expect(document.activeElement?.textContent).toBe("Project 119");
  await press(choices[121]!, "Escape");
  expect(document.querySelector('[role="menu"]')).toBeNull();
  expect(document.activeElement).toBe(open);
});

it("keeps the plus menu without a tab row for one project or in grid mode", async () => {
  const actions = () => Array.from(container.querySelectorAll<HTMLButtonElement>(".project-grid-controls button"));
  const { onGrid } = await render({ tabs: [first] });
  expect(container.querySelector("header, [role=tablist]")).toBeNull();
  await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Open project in a tab"]')!.click());
  const grid = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')).find(b => b.textContent === "Grid");
  await act(async () => grid!.click());
  expect(onGrid).toHaveBeenCalledOnce();
  await render({ grid: true, tabs: [first] });
  expect(actions().map(button => button.textContent || button.getAttribute("aria-label"))).toEqual(["Back to editor", "Add project to grid"]);
  const multi = await render({ grid: true });
  expect(container.querySelector('.project-tabs, [role="tablist"]')).toBeNull();
  expect(container.querySelector('header.project-grid-controls [aria-label="Add project to grid"]')).toBeTruthy();
  expect(actions().map(button => button.textContent || button.getAttribute("aria-label"))).toEqual(["Back to editor", "Add project to grid"]);
  await act(async () => actions()[0]!.click());
  expect(multi.onGrid).toHaveBeenCalledOnce();
});
