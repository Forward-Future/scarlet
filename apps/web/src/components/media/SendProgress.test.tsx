// @vitest-environment happy-dom
import type { FileSend } from "@scarlet/shared";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const changeFileSend = vi.hoisted(() => vi.fn(async () => {}));
vi.mock("../../lib/linkedDevices", () => ({ changeFileSend, cachedComputer: () => ({ name: "Mac Studio" }) }));
const { SendProgress } = await import("./SendProgress");

const send: FileSend = { id: "s1", projectId: "p1", destination: "d1", state: "sending", name: "a.mp4", file: 1, files: 2,
  sent: 1024 ** 3, total: 4 * 1024 ** 3, rate: 1024 ** 3 / 60 };
let el: HTMLDivElement, root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
});
afterEach(async () => { await act(async () => root.unmount()); el.remove(); vi.unstubAllGlobals(); });
const show = (patch: Partial<FileSend> = {}) => act(async () => root.render(<SendProgress send={{ ...send, ...patch }} />));
const press = (label: string) => act(async () => [...el.querySelectorAll("button")].find(b => b.textContent === label)!.click());

it("says how far the files are and how long is left, and pauses, resumes, retries and cancels", async () => {
  await show();
  expect(el.textContent).toContain("Sending file 1 of 2");
  expect(el.querySelector('[role="status"]')!.textContent).toBe("25% · 1.00 GB of 4.00 GB · About 3 min left");
  await press("Pause");
  expect(changeFileSend).toHaveBeenLastCalledWith("PUT", "s1", { paused: true });
  await press("Cancel");
  expect(changeFileSend).toHaveBeenLastCalledWith("DELETE", "s1", undefined);

  await show({ state: "paused", rate: undefined });
  expect(el.querySelector('[role="status"]')!.textContent).toBe("Paused · 25% · 1.00 GB of 4.00 GB");
  await press("Resume");
  expect(changeFileSend).toHaveBeenLastCalledWith("PUT", "s1", { paused: false });

  await show({ state: "waiting", rate: undefined });
  expect(el.querySelector('[role="status"]')!.textContent).toContain("Waiting for Mac Studio");
  await show({ state: "failed", error: "a.mp4: No space left" });
  expect(el.textContent).not.toContain("Sending");
  expect(el.querySelector('[role="alert"]')!.textContent).toBe("a.mp4: No space left");
  await press("Retry");
  expect(changeFileSend).toHaveBeenLastCalledWith("PUT", "s1", { paused: false });
});
