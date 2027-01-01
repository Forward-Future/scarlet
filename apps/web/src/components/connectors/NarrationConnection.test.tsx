// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { openOptions, selectOption } from "../../../test/selectOption";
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
  expect(element.textContent).toContain("Not connected");
  await act(() => button("Connect ElevenLabs").click());
  const input = element.querySelector<HTMLInputElement>('input[type="password"]')!;
  expect(input.autocomplete).toBe("off");
  input.value = "a-private-key";
  local.mockResolvedValueOnce({ status, voices, models });
  await act(async () => button("Connect").click());
  expect(local).toHaveBeenLastCalledWith("POST", "/narration/connect", { apiKey: "a-private-key" });
  expect(input.value).toBe("");
  expect(element.textContent).not.toContain("Not connected");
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

const saved = { ...status, voiceId: "aZ9voice", modelId: "aZ9model" };
const chosen = () => ["voice", "model"].map(field => element.querySelector("#narration-" + field)!.textContent);
const page = (item?: { id: string; name: string }, nextCursor?: string) => ({ items: item ? [item] : [], nextCursor });

it("names the saved voice and speech model, reading on to the page the voice is on", async () => {
  let load!: (first: ReturnType<typeof page>) => void;
  local.mockResolvedValueOnce(saved).mockReturnValueOnce(new Promise(resolve => { load = resolve; }))
    .mockResolvedValueOnce(page({ id: "aZ9model", name: "Reader" })).mockResolvedValueOnce(page({ id: "aZ9voice", name: "Narrator" }, "third"));
  await render();
  expect(chosen()).toEqual(["Loading…", "Loading…"]);
  await act(async () => load(page(voices.items[0], "second")));
  expect(chosen()).toEqual(["Narrator", "Reader"]);
  expect(local.mock.calls.slice(3)).toEqual([["POST", "/narration/options", { list: "voices", revision: "current", cursor: "second" }, expect.anything()]]);
});

it("never shows the ID of a saved voice or speech model it can't name", async () => {
  local.mockResolvedValueOnce(saved).mockRejectedValue(new Error("Couldn’t reach ElevenLabs."));
  await render();
  expect(chosen()).toEqual(["Saved voice", "Saved speech model"]);
  // Both were taken off the account since, and it has more voices than are worth reading through for one name.
  local.mockReset().mockImplementation(async (_method, path) => path.endsWith("status") ? saved : page(undefined, "more"));
  await act(async () => button("Refresh connection").click());
  expect(chosen()).toEqual(["Saved voice", "Saved speech model"]);
  expect(local.mock.calls.filter(([, , body]) => body?.list === "voices")).toHaveLength(10);
});

it("leaves the card in use while it reads on for the saved voice's name", async () => {
  const later: { body: { revision: string; cursor: string }; signal: AbortSignal; load(next: ReturnType<typeof page>): void }[] = [];
  local.mockImplementation((_method, path, body, options) => path.endsWith("status") ? Promise.resolve(saved)
    : path.endsWith("preferences") ? Promise.resolve({ ...saved, ...body, revision: "changed" })
    : body.list === "models" ? Promise.resolve(page({ id: "aZ9model", name: "Reader" }))
    : body.cursor ? new Promise(load => later.push({ body, signal: options.signal, load })) : Promise.resolve(page(voices.items[0], "second")));
  await render();
  const toggle = element.querySelector<HTMLButtonElement>('[role="switch"]')!;
  const fields = ["#narration-voice", "#narration-model"].map(id => element.querySelector<HTMLButtonElement>(id)!);
  expect(chosen()).toEqual(["Loading…", "Reader"]);
  expect([button("Disconnect"), toggle, ...fields].map(control => control.disabled)).toEqual([false, false, false, false]);
  // Saving a choice changes the connection, so it stops for that and reads with the new one.
  await act(async () => toggle.click());
  expect(toggle.getAttribute("aria-checked")).toBe("true");
  expect(later.map(({ body, signal }) => [body.revision, body.cursor, signal.aborted])).toEqual([["current", "second", true], ["changed", "second", false]]);
  await act(async () => later[1]!.load({ items: [{ id: "other", name: "Other" }, { id: "aZ9voice", name: "Narrator" }], nextCursor: "third" }));
  expect(chosen()).toEqual(["Narrator", "Reader"]);
  // The list is as it was, with the saved voice at its end: nothing else moves into the place of More voices.
  expect((await openOptions(fields[0]!)).map(option => option.textContent)).toEqual(["Choose per request", "Studio", "Narrator", "More voices"]);
});

it("drops the voice it read on for when that account is disconnected", async () => {
  local.mockImplementation(async (_method, path, body) => path.endsWith("status") ? saved
    : path.endsWith("/disconnect") ? { connected: false }
    : path.endsWith("/connect") ? { status, voices, models }
    : body.list === "models" ? models : body.cursor ? page({ id: "aZ9voice", name: "Narrator" }) : page(voices.items[0], "second"));
  await render();
  expect(chosen()[0]).toBe("Narrator");
  await act(async () => button("Disconnect").click());
  await act(async () => element.querySelector<HTMLButtonElement>("dialog .btn-primary")!.click());
  await act(async () => button("Connect ElevenLabs").click());
  element.querySelector<HTMLInputElement>('input[type="password"]')!.value = "another-key";
  await act(async () => button("Connect").click());
  expect((await openOptions(element.querySelector("#narration-voice")!)).map(option => option.textContent)).toEqual(["Choose per request", "Studio"]);
});
