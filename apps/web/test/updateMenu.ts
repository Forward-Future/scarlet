import { expect } from "vitest";

/** Projects, Settings and the compact editor shortcut open the same download menu. */
export function expectDownloadMenu(percent: number) {
  const menu = document.querySelector('[role="menu"][aria-label="Update Scarlet"]')!;
  expect(menu.textContent).toContain(`This computer${percent}%`);
  const bar = menu.querySelector('[role="progressbar"][aria-label="This computer"]')!;
  expect(bar.getAttribute("aria-valuenow")).toBe(String(percent));
  expect(bar.querySelector("span")?.style.width).toBe(`${percent}%`);
  expect(menu.querySelector('a[href="/settings#updates"]')?.textContent).toBe("Update details");
  expect(menu.querySelector("button")).toBeNull();
}
