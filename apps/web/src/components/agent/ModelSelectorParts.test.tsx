// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, onTestFinished, vi } from "vitest";
import type { ModelChoice } from "../../stores/modelPicker";
import { abilitiesSentence, ModelRow } from "./ModelSelectorParts";

it("says in one plain sentence what a model can see and hear of the footage", () => {
  expect(abilitiesSentence({ images: true, audio: true, video: true })).toBe("Sees pictures, hears sound and watches video.");
  expect(abilitiesSentence({ images: true, audio: true, video: false })).toBe("Sees pictures and hears sound. Can’t watch video.");
  expect(abilitiesSentence({ images: true, audio: false, video: false })).toBe("Sees pictures. Can’t hear sound or watch video.");
  expect(abilitiesSentence({ images: false, audio: false, video: false })).toBe("Reads text only: can’t see pictures, hear sound or watch video.");
});

function renderRow(choice: Pick<ModelChoice, "agent" | "label"> & Partial<ModelChoice>) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  onTestFinished(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); });
  act(() => root.render(<ModelRow choice={choice} selected={false} multiProvider onPick={() => {}} />));
  return host;
}

const choice = (agent: ModelChoice["agent"], model: string, label: string): ModelChoice =>
  ({ key: `${agent}:${model}`, agent, model, name: label, label, profiles: [] });

it("marks a model that watches or hears with one quiet icon, named the moment the pointer rests on it", () => {
  const gemini = renderRow(choice("gemini", "gemini-4-neon", "Gemini 4 Neon"));
  const row = gemini.querySelector<HTMLButtonElement>('[role="radio"]')!;
  expect(row.getAttribute("aria-description")).toBe("Sees pictures, hears sound and watches video.");
  // The icons don't change the row's name or text, which the selector and its tests read.
  expect(row.textContent).toBe("Gemini 4 Neon");
  const marks = row.querySelector<HTMLElement>("[data-model-abilities]")!;
  expect(marks.querySelectorAll("svg")).toHaveLength(1);
  expect(document.querySelector(".button-tip")).toBeNull();
  act(() => { marks.dispatchEvent(new PointerEvent("pointerover", { bubbles: true, pointerType: "mouse" })); });
  expect(document.querySelector(".button-tip")?.textContent).toBe("Sees pictures, hears sound and watches video.");
  act(() => { marks.dispatchEvent(new PointerEvent("pointerout", { bubbles: true, pointerType: "mouse" })); });
  expect(document.querySelector(".button-tip")).toBeNull();

  // One that hears but doesn't watch has the waveform alone; one that only sees pictures has nothing to set it apart.
  expect(renderRow(choice("gemini", "gemini-3.8-flash", "Gemini 3.8 Flash")).querySelectorAll("[data-model-abilities] svg")).toHaveLength(1);
  const claude = renderRow(choice("claude", "opus", "Opus 5.5"));
  expect(claude.querySelector("[data-model-abilities]")).toBeNull();
  expect(claude.querySelector('[role="radio"]')!.getAttribute("aria-description")).toBe("Sees pictures. Can’t hear sound or watch video.");

  // A local model that reads text only has no icons; its row still says so to a screen reader.
  const local = renderRow(choice("ollama", "qwen3:8b", "qwen3:8b"));
  expect(local.querySelector("[data-model-abilities]")).toBeNull();
  expect(local.querySelector('[role="radio"]')!.getAttribute("aria-description")).toMatch(/^Reads text only/);

  // A saved model that isn't signed in now isn't marked.
  const missing = renderRow({ agent: "gemini", label: "Gemini 4 Neon" });
  expect(missing.querySelector("[data-model-abilities]")).toBeNull();
  expect(missing.querySelector('[role="radio"]')!.hasAttribute("aria-description")).toBe(false);
});
