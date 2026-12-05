// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { expect, it, vi } from "vitest";
import * as updateStatus from "../../lib/updateStatus";
import { desktop } from "../../lib/desktop";
import { Dropdown, MenuItem, WindowActions } from "./WorkspaceNavigation";

it("omits a notification button", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(<MemoryRouter><WindowActions /></MemoryRouter>));
    expect(container.querySelector('[aria-label="Settings"]')).toBeTruthy();
    expect(container.querySelector('[aria-label^="Notifications"]')).toBeNull();
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});

it.each([false, true])("keeps window actions clean at rest and shows the update status hover card and anchored popover when ready (inSettings=%s)", async inSettings => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.spyOn(desktop, "updateChangelog").mockResolvedValue("");
  const status = vi.spyOn(updateStatus, "useUpdateStatus").mockReturnValue({ ready: null, building: null });
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  try {
    await act(async () => root.render(<MemoryRouter><WindowActions inSettings={inSettings} /></MemoryRouter>));
    expect(container.querySelector(".update-trigger")).toBeNull();
    status.mockReturnValue({ ready: "1.5.0", building: null, source: "release" });
    await act(async () => root.render(<MemoryRouter><WindowActions inSettings={inSettings} /></MemoryRouter>));
    const button = container.querySelector<HTMLButtonElement>("button.update-trigger.is-ready")!;
    expect(button.textContent).toBe("Update Scarlet");
    expect(button.title).toBe("");
    await act(async () => { button.dispatchEvent(new PointerEvent("pointerover", { bubbles: true, pointerType: "mouse" })); });
    expect(document.querySelector(".button-tip")).toBeNull();
    expect(document.querySelector(".update-hover-card")?.textContent).toContain("Update ready");
    expect(document.querySelector(".update-hover-card")?.textContent).toContain("v1.5.0");
    await act(async () => { button.dispatchEvent(new PointerEvent("pointerout", { bubbles: true, pointerType: "mouse" })); });
    expect(document.querySelector(".update-hover-card")).toBeNull();
    await act(async () => button.click());
    expect(document.querySelector('.update-popover[role="dialog"] h2')?.textContent).toBe("Scarlet updates");
    // Outside click dismisses the anchored popover cleanly.
    await act(async () => { document.body.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true })); });
    expect(document.querySelector('.update-popover[role="dialog"]')).toBeNull();
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

it("leaves alone a ↓ the page has already taken when its button has the focus, and opens its menu on one it hasn't", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  // The page steps edits with ↑ and ↓ from a listener that runs first and prevents the key's default.
  const page = (e: KeyboardEvent) => { if (e.key === "ArrowDown") e.preventDefault(); };
  try {
    await act(async () => root.render(<MemoryRouter><Dropdown label="More" button={<span>More</span>}>{close => <MenuItem onClick={close}>Export</MenuItem>}</Dropdown></MemoryRouter>));
    const button = container.querySelector<HTMLButtonElement>('[aria-haspopup="menu"]')!;
    const down = () => act(async () => { button.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true })); });
    // A menu that was used hands the focus back to its button.
    await act(async () => button.click());
    await act(async () => container.querySelector<HTMLElement>('[role="menuitem"]')!.click());
    expect(document.activeElement).toBe(button);
    window.addEventListener("keydown", page, true);
    await down();
    expect(container.querySelector('[role="menu"]')).toBeNull();
    window.removeEventListener("keydown", page, true);
    await down();
    expect(container.querySelector('[role="menu"]')).not.toBeNull();
  } finally {
    window.removeEventListener("keydown", page, true);
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});

it("takes ↑ from the menu's button to the last row of an open menu", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    for (const rows of [["Rename", "Archive", "Move to Trash"], ["Rename", "Archive"]]) {
      await act(async () => root.render(<MemoryRouter><Dropdown label="Actions" button={<span>⋯</span>}>
        {close => rows.map(row => <MenuItem key={row} onClick={close}>{row}</MenuItem>)}
      </Dropdown></MemoryRouter>));
      const button = container.querySelector<HTMLButtonElement>('[aria-haspopup="menu"]')!;
      // A menu opened from its button keeps the focus there.
      button.focus();
      await act(async () => button.click());
      expect(document.activeElement).toBe(button);
      await act(async () => { button.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true, cancelable: true })); });
      expect(document.activeElement?.textContent).toBe(rows.at(-1));
      // Close it for the next round.
      await act(async () => button.click());
    }
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});

it("opens a floating menu outside the clipped container and returns the keyboard focus on Escape", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(<Dropdown label="Edit actions" floating button={<span>More</span>}>
      {close => <MenuItem onClick={close}>Stop this edit</MenuItem>}
    </Dropdown>));
    const button = container.querySelector<HTMLButtonElement>('[aria-haspopup="menu"]')!;
    await act(async () => button.click());
    const item = document.querySelector<HTMLElement>('[role="menuitem"]')!;
    expect(item.textContent).toBe("Stop this edit");
    expect(container.contains(item)).toBe(false);
    await vi.waitFor(() => expect(document.activeElement).toBe(item));
    await act(async () => item.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    expect(document.querySelector('[role="menu"]')).toBeNull();
    expect(document.activeElement).toBe(button);
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});
