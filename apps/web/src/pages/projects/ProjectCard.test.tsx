// @vitest-environment happy-dom
import type { LinkedDevicesView } from "@scarlet/shared";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { buildDb, PRJ } from "../../lib/mock/fixtures";

const state = vi.hoisted(() => ({ reply: null as LinkedDevicesView | null, calls: [] as (string | undefined)[] }));
vi.mock("../../lib/linkedDevices", () => ({
  deviceCall: vi.fn(),
  reconnectDevice: vi.fn(async (id?: string) => { state.calls.push(id); return state.reply; }),
}));
const { ProjectCard } = await import("./ProjectCard");

const studio = { id: "22222222-2222-4222-8222-222222222222", name: "Mac Studio" };
const here = { id: "11111111-1111-4111-8111-111111111111", name: "MacBook Pro" };
let el: HTMLDivElement;
let root: Root;
const button = (text: string) => [...el.querySelectorAll("button")].find(b => b.textContent?.trim() === text);

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  state.calls = []; state.reply = null;
  el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
});
afterEach(async () => {
  await act(async () => root.unmount());
  el.remove();
  vi.unstubAllGlobals();
});

it("keeps a project on an offline computer listed, dimmed, with Reconnect instead of disappearing", async () => {
  const project = { ...buildDb().summaries[PRJ]!, poster: null, pendingChanges: 2, device: studio, offline: true };
  const refresh = vi.fn();
  const show = (offline: boolean) => act(async () => root.render(<MemoryRouter>
    <ProjectCard p={{ ...project, offline }} here={here} homes={[here]} refresh={refresh} notice="" selected={false} selecting={false} onSelect={() => {}} />
  </MemoryRouter>));
  await show(true);
  expect(el.textContent).toContain(project.name);
  expect(el.textContent).toContain("Mac Studio · Offline");
  expect(el.querySelector(".device-offline")).not.toBeNull();
  // It can't be opened while its computer is away, and its review count gives way to Reconnect.
  expect(el.querySelector("a.project-link")).toBeNull();
  expect(el.textContent).not.toContain("2 need you");
  const reconnect = button("Reconnect")!;
  expect(reconnect.getAttribute("aria-label")).toBe("Reconnect to Mac Studio");
  state.reply = { state: "on", device: here, peers: [{ ...studio, online: false }] };
  await act(async () => reconnect.click());
  expect(state.calls).toEqual([studio.id]);
  expect(el.textContent).toContain("Still offline");
  expect(refresh).not.toHaveBeenCalled();
  state.reply = { state: "on", device: here, peers: [{ ...studio, online: true }] };
  await act(async () => button("Reconnect")!.click());
  expect(refresh).toHaveBeenCalledOnce();
  // Back online: it opens again, with its review count and no Reconnect.
  await show(false);
  expect(button("Reconnect")).toBeUndefined();
  expect(el.querySelector("a.project-link")).not.toBeNull();
  expect(el.textContent).toContain("2 need you");
});
