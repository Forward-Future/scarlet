// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { selectOption } from "../../../test/selectOption";
import { flushSaves } from "../../lib/pendingSaves";
import { NarrationConnection } from "./NarrationConnection";

const local = vi.hoisted(() => vi.fn());
vi.mock("../../lib/client", () => ({ localRequest: local, IS_MOCK: false, errorMessage: (e: Error) => e.message }));
let element: HTMLDivElement, root: Root;
const button = (label: string) => [...element.querySelectorAll("button")].find(b => b.textContent === label)!;
const render = () => act(async () => root.render(<NarrationConnection />));
const status = { connected: true, allowExternal: false, revision: "current" };
const voices = { items: [{ id: "voice", name: "Studio" }] };
const models = { items: [{ id: "model", name: "Reader" }] };

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  local.mockReset();
  element = document.createElement("div");
  document.body.append(element);
  root = createRoot(element);
});
afterEach(async () => {
  await act(async () => root.unmount());
  element.remove();
  vi.unstubAllGlobals();
});

it("uses the local connection, clears the key and keeps paid external access off until enabled", async () => {
  local.mockResolvedValueOnce({ connected: false });
  await render();
  await act(() => button("Connect ElevenLabs").click());
  const input = element.querySelector<HTMLInputElement>('input[type="password"]')!;
  expect(input.autocomplete).toBe("off");
  input.value = "a-private-key";
  local.mockResolvedValueOnce({ status, voices, models });
  await act(async () => button("Connect").click());
  expect(local).toHaveBeenLastCalledWith("POST", "/narration/connect", { apiKey: "a-private-key" });
  expect(input.value).toBe("");
  expect(element.innerHTML).not.toContain("a-private-key");
  const toggle = element.querySelector<HTMLButtonElement>('[role="switch"]')!;
  expect(toggle.getAttribute("aria-checked")).toBe("false");
  let saved!: () => void;
  local.mockReturnValueOnce(new Promise(resolve => { saved = () => resolve({ ...status, voiceId: "voice" }); }));
  await selectOption(element.querySelector("#narration-voice")!, "Studio");
  expect(flushSaves(true)).toBe("saving");
  await act(async () => saved());
  expect(flushSaves(false)).toBe("ready");
  expect(local).toHaveBeenLastCalledWith("POST", "/narration/preferences", expect.objectContaining({ voiceId: "voice", allowExternal: false }));
  local.mockResolvedValueOnce({ ...status, voiceId: "voice", modelId: "model" });
  await selectOption(element.querySelector("#narration-model")!, "Reader");
  local.mockResolvedValueOnce({ ...status, voiceId: "voice", modelId: "model", allowExternal: true });
  await act(async () => toggle.click());
  expect(local).toHaveBeenLastCalledWith("POST", "/narration/preferences", { voiceId: "voice", modelId: "model", allowExternal: true, revision: "current" });
  expect(toggle.getAttribute("aria-checked")).toBe("true");
});

it("keeps disconnect available if ElevenLabs cannot load the choices", async () => {
  local.mockResolvedValueOnce(status).mockRejectedValueOnce(new Error("Check ElevenLabs permissions.")).mockResolvedValueOnce(models);
  await render();
  expect(element.textContent).toContain("Check ElevenLabs permissions.");
  expect(button("Disconnect").disabled).toBe(false);
  local.mockResolvedValueOnce(status).mockResolvedValueOnce(voices).mockResolvedValueOnce(models);
  await act(async () => button("Refresh connection").click());
  expect(element.textContent).not.toContain("Check ElevenLabs permissions.");
  expect(element.querySelector("#narration-voice")).toBeTruthy();
});
