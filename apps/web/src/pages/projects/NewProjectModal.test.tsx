// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { NewProjectModal } from "./NewProjectModal";

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.clear();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("labels the linked-computer picker 'Work from' and remembers the chosen computer", async () => {
  const homes = [
    { id: "dev-local", name: "MacBook Pro" },
    { id: "dev-studio", name: "Mac Studio" },
  ];
  await act(async () => root.render(
    <MemoryRouter>
      <NewProjectModal homes={homes} initialFiles={[]} empty={false} notice="" onClose={vi.fn()} />
    </MemoryRouter>,
  ));

  const label = container.querySelector('label[for="np-home"]');
  expect(label?.textContent).toBe("Work from");
  expect(container.textContent).not.toContain("Save on");

  const trigger = container.querySelector<HTMLButtonElement>("#np-home")!;
  expect(trigger.textContent).toBe("This device");

  await act(async () => trigger.click());
  const options = [...container.querySelectorAll<HTMLElement>('[role="option"]')];
  const localOption = options.find(el => el.textContent?.trim() === "This device")!;
  const option = options.find(el => el.textContent?.trim() === "Mac Studio")!;
  expect(localOption.querySelector(".computer-icon")?.getAttribute("title")).toBe("Laptop");
  expect(localOption.querySelector(".computer-connected")).toBeNull();
  expect(option).toBeTruthy();
  expect(option.querySelector(".computer-icon")?.getAttribute("title")).toBe("Mac Studio");
  expect(option.querySelector(".computer-icon .computer-connected")).toBeNull();
  expect(option.querySelector(".computer-connected")).not.toBeNull();
  await act(async () => option.click());

  expect(trigger.textContent).toBe("Mac Studio");
  expect(trigger.querySelector(".computer-icon .computer-connected")).toBeNull();
  expect(trigger.querySelector(".computer-connected")).not.toBeNull();
  expect(localStorage.getItem("scarlet.newProjectDevice")).toBe("dev-studio");
});
