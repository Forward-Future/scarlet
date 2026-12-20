// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, onTestFinished, vi } from "vitest";
import type { ModelChoice } from "../../stores/modelPicker";
import { abilitiesSentence, describeHelperModels, helperModelsLine, ModelRow, scopeModels } from "./ModelSelectorParts";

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

it("finds hyphenated model names with spaces in the shared picker", () => {
  const model = choice("codex", "gpt-2.10-example", "GPT-2.10-Example");
  const other = choice("codex", "gpt-2.1-example", "GPT-2.1-Example");
  for (const query of ["gpt 2.10 example", "GPT-2.10-Example", "  Codex   GPT 2.10  "]) {
    expect(scopeModels([other, model], [], query, "claude").scoped).toEqual([model]);
  }
});

it("uses refreshed inputs for the row and the sampled Vision helper", () => {
  const selected = choice("codex", "example", "Example");
  const profile = { efforts: [], speeds: [], inputModalities: ["image", "audio"] };
  const row = renderRow({ ...selected, profiles: [profile] });
  expect(row.querySelector('[role="radio"]')?.getAttribute("aria-description")).toBe("Sees pictures and hears sound. Reviews video using timestamped frames.");
  expect(row.querySelector("[data-model-abilities]")).not.toBeNull();
  const agents = [{ id: selected.agent, models: ["example"], modelLabels: {} }];
  const hosts = [{ id: "host", userId: "user", name: "Local", platform: "darwin", online: true,
    agents: [{ id: selected.agent, installed: true, models: ["example"], modelOptions: { example: profile } }] }];
  expect(describeHelperModels(selected, agents, { listening: "codex:removed" }, { hosts }))
    .toEqual({ text: "Vision · example", warn: false });
  expect(helperModelsLine({ agent: "claude" }, agents, {}, hosts)).toBe("Hearing & vision · example");
});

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

it("summarizes which Hearing and Vision helpers cover what the chosen main editor model lacks", () => {
  const label = (name: string) => ({ name, custom: false });
  const agents: Parameters<typeof helperModelsLine>[1] = [
    { id: "claude", models: ["opus"], modelLabels: {} },
    { id: "codex", models: ["gpt-6.2-sol", "gpt-6-astra-audio"], modelLabels: { "gpt-6-astra-audio": label("GPT-6 Astra Audio") } },
    { id: "gemini", defaultModel: "gemini-4-neon", models: ["gemini-4-neon", "gemini-3.8-flash"], modelLabels: { "gemini-4-neon": label("Gemini 4 Neon"), "gemini-3.8-flash": label("Gemini 3.8 Flash") } },
  ];
  // Main model that already hears and watches video needs no helper line.
  expect(helperModelsLine({ agent: "gemini", model: "gemini-4-neon" }, agents)).toBeUndefined();
  // Main model that lacks both: same model covers both.
  expect(helperModelsLine({ agent: "claude", model: "opus" }, agents)).toBe("Hearing & vision · Gemini 4 Neon");
  // Separate Hearing and Vision models.
  expect(helperModelsLine({ agent: "claude", model: "opus" }, agents, { listening: "gemini:gemini-3.8-flash", watching: "gemini:gemini-4-neon" }))
    .toBe("Hearing · Gemini 3.8 Flash · Vision · Gemini 4 Neon");
  // Main model that already hears on its own only needs Vision.
  expect(helperModelsLine({ agent: "gemini", model: "gemini-3.8-flash" }, agents)).toBe("Vision · Gemini 4 Neon");
  expect(helperModelsLine({ agent: "gemini", model: "gemini-3.8-flash" }, agents, { watching: "off" })).toBe("Vision off");
  // One off, one on; or both off; or none signed in.
  expect(helperModelsLine({ agent: "claude", model: "opus" }, agents, { listening: "off", watching: "auto" })).toBe("Hearing off · Vision · Gemini 4 Neon");
  expect(helperModelsLine({ agent: "claude", model: "opus" }, agents, { listening: "off", watching: "off" })).toBe("Hearing & vision off");
  expect(helperModelsLine({ agent: "claude", model: "opus" }, [agents[0]!])).toBe("No hearing or vision model");
});

it("highlights explicitly selected or signed-out Hearing and Vision helpers in amber", () => {
  const agents: Parameters<typeof describeHelperModels>[1] = [
    { id: "claude", models: ["opus"], modelLabels: {} },
  ];
  const explicit = describeHelperModels(
    { agent: "claude", model: "opus" },
    agents,
    { watching: "gemini:gemini-4-neon", listening: "auto" },
    {
      computerName: "Mac Studio",
      hosts: [{
        id: "hst_studio",
        userId: "usr_local",
        name: "Mac Studio",
        platform: "darwin",
        lastSeenAt: "2026-12-06T00:00:00Z",
        online: true,
        agents: [
          { id: "claude", installed: true, loggedIn: true, models: ["opus"] },
          { id: "gemini", installed: true, loggedIn: false, models: [] },
        ],
      }],
    },
  );
  expect(explicit?.warn).toBe(true);
  expect(explicit?.text).toBe("Vision · gemini-4-neon (signed out on Mac Studio)");
  expect(explicit?.title).toContain("Gemini is signed out on Mac Studio");

  const automaticSignedOut = describeHelperModels(
    { agent: "claude", model: "opus" },
    agents,
    { watching: "auto", listening: "auto" },
    {
      hosts: [{
        id: "hst_local",
        userId: "usr_local",
        name: "Local",
        platform: "darwin",
        lastSeenAt: "2026-12-06T00:00:00Z",
        online: true,
        agents: [
          { id: "claude", installed: true, loggedIn: true, models: ["opus"] },
          { id: "gemini", installed: true, loggedIn: false, models: [] },
        ],
      }],
    },
  );
  expect(automaticSignedOut).toEqual({
    text: "Optional · Add Vision & hearing",
    warn: false,
    optional: true,
    title: "Sign in to Gemini so Scarlet can also watch video and hear audio.",
  });

  const automaticNotInstalled = describeHelperModels(
    { agent: "claude", model: "opus" },
    agents,
    { watching: "auto", listening: "auto" },
    {
      hosts: [{
        id: "hst_local",
        userId: "usr_local",
        name: "Local",
        platform: "darwin",
        lastSeenAt: "2026-12-06T00:00:00Z",
        online: true,
        agents: [
          { id: "claude", installed: true, loggedIn: true, models: ["opus"] },
          { id: "gemini", installed: false, models: [] },
        ],
      }],
    },
  );
  expect(automaticNotInstalled?.warn).toBe(false);
  expect(automaticNotInstalled?.optional).toBe(true);
  expect(automaticNotInstalled?.text).toBe("Optional · Add Vision & hearing");

  const turnedOff = describeHelperModels(
    { agent: "claude", model: "opus" },
    agents,
    { watching: "off", listening: "off" },
    {
      hosts: [{
        id: "hst_local",
        userId: "usr_local",
        name: "Local",
        platform: "darwin",
        lastSeenAt: "2026-12-06T00:00:00Z",
        online: true,
        agents: [{ id: "claude", installed: true, loggedIn: true, models: ["opus"] }],
      }],
    },
  );
  expect(turnedOff).toEqual({ text: "Hearing & vision off", warn: false });
});
