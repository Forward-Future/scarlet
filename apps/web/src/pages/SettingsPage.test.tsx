// @vitest-environment happy-dom
import { expectDownloadMenu } from "../../test/updateMenu";
import { openOptions, selectOption } from "../../test/selectOption";
import type { LinkedDevicesView, ServerSettings } from "@scarlet/shared";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { createMemoryRouter, createRoutesFromElements, Route, RouterProvider } from "react-router-dom";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { api } from "../lib/client";
import * as client from "../lib/client";
import { flushSaves } from "../lib/pendingSaves";
import { desktop } from "../lib/desktop";
import { buildDb } from "../lib/mock/fixtures";
import { useHostsStore } from "../stores/hosts";
import { useSkillsStore } from "../stores/skills";
import { useUiStore } from "../stores/ui";
import { SettingsPage } from "./SettingsPage";
import elevenLabsWordmark from "../assets/providers/elevenlabs-wordmark.svg";

const linked = vi.hoisted(() => ({ available: false, view: null as LinkedDevicesView | null }));
vi.mock("../lib/linkedDevices", async original => ({
  ...await original<typeof import("../lib/linkedDevices")>(),
  get devicesAvailable() { return linked.available; },
  useDeviceList: () => ({ view: linked.view, peers: [], refresh: () => {}, error: "" }),
}));

const defaults = buildDb().settings;
const freshLocalSettings: ServerSettings = { ...defaults, transcription: { provider: "whispercpp", openaiModel: "whisper-1" } };
const crisperLocalSettings: ServerSettings = { ...defaults, transcription: { provider: "whispercpp", localModel: "crisperwhisper", openaiModel: "whisper-1" } };
const settings = { ...defaults, transcription: { ...defaults.transcription, provider: "openai" as const } };

let el: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.spyOn(api, "settings").mockResolvedValue({ settings, transcriptionAvailable: true });
  vi.spyOn(api, "localModelStatus").mockResolvedValue({ state: "ready" });
  el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
});
afterEach(async () => {
  await act(async () => root.unmount());
  el.remove();
  useUiStore.setState(useUiStore.getInitialState());
  linked.available = false; linked.view = null;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const open = (path = "/settings") => act(async () => root.render(<RouterProvider router={createMemoryRouter(createRoutesFromElements(<>
  <Route path="/settings" element={<SettingsPage />} /><Route path="/" element={<p>Project library</p>} />
</>), { initialEntries: [path] })} />));
// A key press goes to whatever has focus and bubbles from there.
const esc = () => act(async () => {
  (document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
});
const heading = () => el.querySelector("h1")?.textContent;
const saveButton = () => el.querySelector<HTMLButtonElement>('button[type="submit"]')!;
const transcribeWith = () => el.querySelector<HTMLButtonElement>("#tr-provider")!;
const languageSelect = () => el.querySelector<HTMLButtonElement>("#tr-lang")!;
const hardwareAccel = () => el.querySelector<HTMLButtonElement>('[role="switch"][aria-label="Hardware acceleration"]')!;
const customLocalSettings: ServerSettings = {
  ...defaults,
  transcription: { ...defaults.transcription, provider: "whispercpp", localModel: "custom", whisperModelPath: "/models/old.bin", whisperCppPath: "/adapters/old" },
};

it("saves the telemetry switch from About and keeps the filler-word model credit folded under Credits", async () => {
  const save = vi.spyOn(api, "updateSettings").mockImplementation(async patch => ({ settings: { ...settings, ...patch } }));
  const browse = vi.spyOn(desktop, "openUrl").mockResolvedValue();
  await open("/settings#about");
  const toggle = el.querySelector<HTMLButtonElement>('[role="switch"][aria-label="Send usage reports"]')!;
  expect(toggle.getAttribute("aria-checked")).toBe("true");
  await act(async () => toggle.click());
  expect(save).toHaveBeenCalledExactlyOnceWith({ telemetryEnabled: false });
  expect(toggle.getAttribute("aria-checked")).toBe("false");
  const credits = el.querySelector<HTMLDetailsElement>(".about-credits")!;
  expect(credits.open).toBe(false);
  expect(credits.querySelector("summary")?.textContent).toBe("Credits");
  await act(async () => credits.querySelector<HTMLElement>("summary")!.click());
  expect(credits.open).toBe(true);
  const credit = credits.querySelector<HTMLAnchorElement>('a[href="https://desertant.com"]')!;
  expect(credit.textContent).toBe("Uhm by Desert Ant Labs");
  await act(async () => credit.click());
  expect(browse).toHaveBeenCalledExactlyOnceWith("https://desertant.com");
});

it("explains upload visibility and cloud transcription separately from usage reporting", async () => {
  await open("/settings#about");
  const disclosure = el.querySelector(".about-telemetry-details")!.textContent!;
  expect(disclosure).toContain("public, unlisted or private");
  expect(disclosure).toContain("Video titles, descriptions, video IDs and channel details stay out");
  expect(disclosure).toContain("OpenAI or ElevenLabs, Scarlet sends audio to that service even when usage reports are off");
  expect(disclosure).toContain("microphone audio goes to ElevenLabs as you speak");
});

it("shows reporting locked off by the environment even with a saved opt-in", async () => {
  vi.mocked(api.settings).mockResolvedValue({ settings, telemetryUnavailable: "environment" });
  await open("/settings#about");
  const toggle = el.querySelector<HTMLButtonElement>('[aria-label="Send usage reports"]')!;
  expect(toggle.disabled).toBe(true);
  expect(toggle.getAttribute("aria-checked")).toBe("false");
  expect(el.textContent).toContain("Usage reports are turned off on this computer.");
});

it("saves how Scarlet talks to the editor when they leave the field, in their own words", async () => {
  const save = vi.spyOn(api, "updateSettings").mockImplementation(async patch => ({ settings: { ...settings, ...patch } }));
  await open("/settings");
  const field = el.querySelector<HTMLTextAreaElement>(".talking-to-you-field")!;
  expect(el.querySelector("#talking-to-you-heading")?.textContent).toBe("Talking to you");
  expect(field.value).toBe("");
  const type = (text: string) => act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field, text);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await type("  Say times as 1:05, not 65 seconds.\n");
  expect(save).not.toHaveBeenCalled();
  await act(async () => { field.focus(); field.blur(); });
  expect(save).toHaveBeenCalledExactlyOnceWith({ talkingToYou: "Say times as 1:05, not 65 seconds." });
  expect(field.value).toBe("Say times as 1:05, not 65 seconds.");
  // Leaving the field again with nothing changed saves nothing.
  await act(async () => { field.focus(); field.blur(); });
  expect(save).toHaveBeenCalledOnce();
});

it("keeps what the editor wrote about how Scarlet talks when the save fails, to be saved again", async () => {
  const save = vi.spyOn(api, "updateSettings").mockRejectedValueOnce(new Error("The engine is offline."))
    .mockImplementation(async patch => ({ settings: { ...settings, ...patch } }));
  await open("/settings");
  const field = el.querySelector<HTMLTextAreaElement>(".talking-to-you-field")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field, "Keep notes short.");
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => { field.focus(); field.blur(); });
  expect(el.querySelector(".talking-to-you")?.textContent).toContain("The engine is offline.");
  expect(field.value).toBe("Keep notes short.");
  await act(async () => { field.focus(); field.blur(); });
  expect(save).toHaveBeenCalledTimes(2);
  expect(field.value).toBe("Keep notes short.");
  expect(el.querySelector(".talking-to-you")?.textContent).not.toContain("The engine is offline.");
});

it("saves language and hardware acceleration on Advanced right away", async () => {
  const save = vi.spyOn(api, "updateSettings").mockImplementation(async patch => ({ settings: { ...settings, ...patch } as typeof settings }));
  await open("/settings#advanced");
  // No Save button, and internal knobs (preview quality, handle seconds, concurrency, OpenAI model, encoder list) stay out of view.
  expect(el.querySelector('button[type="submit"]')).toBeNull();
  expect(el.textContent).not.toMatch(/Preview quality|Preview height|Note cleanup|Handle seconds|Concurrency|OpenAI model|videotoolbox|nvenc/);
  expect(el.querySelector("#rd-height")).toBeNull();
  expect(languageSelect().textContent).toBe("English");
  expect(hardwareAccel().getAttribute("aria-checked")).toBe("true");

  // Choosing Auto-detect sends null so the engine clears the saved language.
  await selectOption(languageSelect(), "Auto-detect");
  const sent = JSON.parse(JSON.stringify(save.mock.calls[0]![0]));
  expect(sent).toMatchObject({ transcription: { provider: "openai", language: null } });

  await act(async () => hardwareAccel().click());
  expect(save).toHaveBeenLastCalledWith({ render: expect.objectContaining({ hwaccel: "none" }) });
  expect(hardwareAccel().getAttribute("aria-checked")).toBe("false");

  await act(async () => hardwareAccel().click());
  expect(save).toHaveBeenLastCalledWith({ render: expect.objectContaining({ hwaccel: "auto" }) });
  expect(hardwareAccel().getAttribute("aria-checked")).toBe("true");
});

it("finds the local SDR override and restores automatic HDR without changing exports", async () => {
  const save = vi.spyOn(api, "updateSettings");
  await open();
  await typeInto(settingsSearch(), "HDR preview");
  expect(results()[0]?.textContent).toBe("Always preview in SDRAdvanced");
  await searchKey("Enter");
  const toggle = () => el.querySelector<HTMLButtonElement>('[role="switch"][aria-label="Always preview in SDR"]')!;
  expect(toggle().getAttribute("aria-checked")).toBe("false");
  await act(async () => toggle().click());
  expect(localStorage.getItem("scarlet.sdrPreview")).toBe("true");
  await open("/settings#advanced");
  expect(toggle().getAttribute("aria-checked")).toBe("true");
  await act(async () => toggle().click());
  expect(localStorage.getItem("scarlet.sdrPreview")).toBe("false");
  expect(save).not.toHaveBeenCalled();
});

it("saves faster HDR exports on Mac and honors the main hardware switch", async () => {
  vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Macintosh");
  const save = vi.spyOn(api, "updateSettings").mockImplementation(async patch => ({ settings: { ...settings, ...patch } }));
  await open();
  await typeInto(settingsSearch(), "HEVC");
  expect(results()[0]?.textContent).toBe("Faster HDR exportsAdvanced");
  await searchKey("Enter");
  const hdr = el.querySelector<HTMLButtonElement>('[role="switch"][aria-label="Faster HDR exports"]')!;
  expect(el.textContent).not.toMatch(/Mac renderer|Background previews|Memory reserve/);
  expect(hdr.getAttribute("aria-checked")).toBe("false");
  await act(async () => hdr.click());
  expect(save).toHaveBeenLastCalledWith({ render: { ...settings.render, accelerateHdrExports: true } });
  await act(async () => hardwareAccel().click());
  expect(hdr.disabled).toBe(true);
  expect(hdr.getAttribute("aria-checked")).toBe("false");
  await act(async () => hardwareAccel().click());
  expect(hdr.disabled).toBe(false);
  expect(hdr.getAttribute("aria-checked")).toBe("true");
});

it("offers Scarlet’s rendering engine where the computer has it, with FFmpeg chosen", async () => {
  vi.mocked(api.settings).mockResolvedValue({ settings, scarletEngineAvailable: true });
  const save = vi.spyOn(api, "updateSettings").mockImplementation(async patch => ({ settings: { ...settings, ...patch } }));
  await open("/settings#advanced");
  await typeInto(settingsSearch(), "ffmpeg");
  expect(results()[0]?.textContent).toBe("Rendering engineAdvanced");
  await searchKey("Enter");
  const engine = () => el.querySelector<HTMLButtonElement>("#rd-engine")!;
  expect(engine().textContent).toBe("FFmpeg");
  await selectOption(engine(), "Scarlet");
  expect(save).toHaveBeenLastCalledWith({ render: { ...settings.render, engine: "scarlet" } });
  expect(engine().textContent).toBe("Scarlet");
  expect(el.querySelector("#rendering-engine p")?.textContent).toBe("Scarlet’s own engine uses this PC’s graphics card, with FFmpeg as a backup.");

  // It draws on the graphics chip, so the main switch pauses it and brings the same choice back.
  await act(async () => hardwareAccel().click());
  expect(engine().disabled).toBe(true);
  expect(engine().textContent).toBe("FFmpeg");
  await act(async () => hardwareAccel().click());
  expect(engine().disabled).toBe(false);
  expect(engine().textContent).toBe("Scarlet");
});

it("names the graphics chip on a Mac", async () => {
  vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)");
  vi.mocked(api.settings).mockResolvedValue({ settings, scarletEngineAvailable: true });
  await open("/settings#advanced");
  expect(el.querySelector("#rendering-engine p")?.textContent).toBe("Scarlet’s own engine uses this Mac’s graphics chip, with FFmpeg as a backup.");
});

it("leaves the rendering engine out where FFmpeg is the only one", async () => {
  await open("/settings#advanced");
  expect(hardwareAccel()).toBeTruthy();
  expect(el.querySelector("#rendering-engine")).toBeNull();
  await typeInto(settingsSearch(), "ffmpeg");
  expect(results()).toHaveLength(0);
});

it("hides the Mac HDR setting and search result on other computers", async () => {
  vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Windows NT");
  await open("/settings#advanced");
  expect(el.querySelector("#faster-hdr-exports")).toBeNull();
  await typeInto(settingsSearch(), "HEVC");
  expect(results()).toHaveLength(0);
});

it("keeps an uncommon saved transcription language selectable in the dropdown", async () => {
  vi.mocked(api.settings).mockResolvedValue({
    settings: { ...settings, transcription: { ...settings.transcription, language: "uk" } },
    transcriptionAvailable: true,
  });
  await open("/settings#advanced");
  expect(languageSelect().textContent).toBe("uk");
});

it("leaves Settings on Esc when nothing is unsaved", async () => {
  await open("/settings#advanced");
  await esc();
  expect(el.textContent).toBe("Project library");
});

it("keeps Settings open on Esc while custom local model paths are unsaved and moves focus to Save", async () => {
  vi.mocked(api.settings).mockResolvedValue({ settings: customLocalSettings, transcriptionAvailable: true });
  let finish!: () => void;
  const save = vi.spyOn(api, "updateSettings").mockImplementation(patch => new Promise(resolve => {
    finish = () => resolve({ settings: { ...customLocalSettings, ...patch } as typeof customLocalSettings });
  }));
  await open("/settings#advanced");
  const model = el.querySelector<HTMLInputElement>("#tr-modelpath")!;
  await act(async () => {
    model.focus();
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(model, "/models/new.bin");
    model.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(saveButton().disabled).toBe(false);
  // First Esc blurs the text field, second moves focus to Save.
  await esc();
  expect(document.activeElement).toBe(document.body);
  await esc();
  expect(heading()).toBe("Settings");
  expect(document.activeElement).toBe(saveButton());
  await esc();
  expect(heading()).toBe("Settings");
  expect(document.activeElement).toBe(saveButton());
  await act(async () => saveButton().click());
  expect(save).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ transcription: expect.objectContaining({ whisperModelPath: "/models/new.bin" }) }));
  // The change isn't saved until the engine answers.
  await esc();
  expect(heading()).toBe("Settings");
  await act(async () => finish());
  expect(saveButton().disabled).toBe(true);
  await esc();
  expect(el.textContent).toBe("Project library");
});

it("leaves Esc to an open list, which closes without leaving Settings", async () => {
  await open("/settings#media");
  await act(async () => transcribeWith().click());
  expect(document.querySelector('[role="listbox"]')).not.toBeNull();
  // Transcription can't be turned off: the list offers only the ways to run it.
  const providers = [...document.querySelectorAll('[role="option"]')].map(o => o.textContent);
  expect(providers.at(-1)).toBe("ElevenLabs (cloud)");
  expect(providers.slice(0, -1))
    .toEqual(["Whisper large-v3-turbo (default)", "CrisperWhisper 2.0", "Custom local model", "OpenAI Whisper (cloud)"]);
  await esc();
  expect(document.querySelector('[role="listbox"]')).toBeNull();
  expect(heading()).toBe("Settings");
  await esc();
  expect(el.textContent).toBe("Project library");
});

it("says who is signed in once on Providers, and has no default to pick on Media that the selector would override", async () => {
  const save = vi.spyOn(api, "updateSettings").mockImplementation(async patch => ({ settings: { ...settings, ...patch } as typeof settings }));
  vi.stubGlobal("__TAURI_INTERNALS__", {});
  vi.spyOn(desktop, "onHostStatus").mockResolvedValue(() => {});
  vi.spyOn(desktop, "hostStatus").mockResolvedValue({
    hostId: "local", agents: [], running: [], connected: true, name: "Studio",
    error: null, mcpCommand: null, configured: true,
  });
  vi.spyOn(desktop, "providerSettings").mockRejectedValue(new Error("Still connecting"));
  await open("/settings#accounts");
  expect(el.querySelector('nav[aria-label="Settings sections"] a[aria-current="page"]')?.textContent).toBe("Providers");
  expect(el.querySelector('[aria-haspopup="menu"]')).toBeNull();
  expect(el.querySelectorAll("#hosts")).toHaveLength(1);
  // A link to the sign-in card opens the section it's in.
  await act(async () => root.unmount());
  root = createRoot(el);
  await open("/settings#hosts");
  expect(el.querySelector('nav[aria-label="Settings sections"] a[aria-current="page"]')?.textContent).toBe("Providers");
  expect(el.querySelectorAll("#hosts")).toHaveLength(1);
  expect(el.querySelector("#youtube-settings")).toBeNull();
  // Existing links from Export go straight to the YouTube card in Connectors.
  await act(async () => root.unmount());
  root = createRoot(el);
  await open("/settings#youtube");
  expect(el.querySelector('nav[aria-label="Settings sections"] a[aria-current="page"]')?.textContent).toBe("Connectors");
  expect(el.querySelector("#hosts")).toBeNull();
  expect(el.querySelector("#youtube-settings")).not.toBeNull();
  await press("Media");
  // The model is picked in the selector, which a default here never changed once one was picked.
  expect(el.querySelector("form h2")?.textContent).toBe("Speech transcription");
  expect(el.querySelectorAll("form label")).toHaveLength(0);
  expect(el.querySelector("#tr-provider")?.getAttribute("aria-label")).toBe("Speech transcription");
  // The one choice left is saved as it is made, and nothing else goes with it.
  await selectOption(transcribeWith(), "Whisper large-v3-turbo (default)");
  expect(save).toHaveBeenCalledExactlyOnceWith({ transcription: expect.objectContaining({ provider: "whispercpp", localModel: "whispercpp" }) });
});

it("starts with prompt suggestions on and lets the editor turn them off and back on in General", async () => {
  const save = vi.spyOn(api, "updateSettings").mockImplementation(async patch => ({ settings: { ...settings, ...patch } }));
  await open();
  const toggle = el.querySelector<HTMLButtonElement>('[role="switch"][aria-label="Prompt suggestions"]')!;
  expect(toggle.getAttribute("aria-checked")).toBe("true");
  expect(useUiStore.getState().promptSuggestions).toBe(true);
  await act(async () => toggle.click());
  expect(save).toHaveBeenCalledExactlyOnceWith({ promptSuggestions: false });
  expect(toggle.getAttribute("aria-checked")).toBe("false");
  expect(useUiStore.getState().promptSuggestions).toBe(false);
  await act(async () => toggle.click());
  expect(save).toHaveBeenLastCalledWith({ promptSuggestions: true });
  expect(toggle.getAttribute("aria-checked")).toBe("true");
  expect(useUiStore.getState().promptSuggestions).toBe(true);
});

it("restores the saved prompt suggestion choice if a change fails", async () => {
  vi.spyOn(api, "updateSettings").mockRejectedValueOnce(new Error("The engine is offline."));
  await open();
  const toggle = el.querySelector<HTMLButtonElement>('[role="switch"][aria-label="Prompt suggestions"]')!;
  await act(async () => toggle.click());
  expect(toggle.getAttribute("aria-checked")).toBe("true");
  expect(useUiStore.getState().promptSuggestions).toBe(true);
  expect(toggle.closest("section")?.textContent).toContain("The engine is offline.");
});

it("picks how much Scarlet checks with the editor on General, saved as it is chosen", async () => {
  const save = vi.spyOn(api, "updateSettings").mockImplementation(async patch => ({ settings: { ...settings, ...patch } as typeof settings }));
  await open();
  const card = el.querySelector(".check-in-preferences")!;
  expect(card.querySelector("h2")?.textContent).toBe("Checking with you");
  // The heading names the picker: a label of its own would say the same thing twice.
  const pick = card.querySelector<HTMLElement>("#check-in")!;
  expect(pick.getAttribute("aria-label")).toBe("Checking with you");
  expect(card.querySelectorAll("label, .transcription-heading p")).toHaveLength(0);
  // Balanced until the editor says otherwise, and the line under it says which kinds of cut and repeat that step brings them (never a quota).
  expect(pick.textContent).toBe("Balanced");
  expect(card.querySelector(".transcription-status")?.textContent).toBe("Scarlet flags cuts that still sound wrong, details lost between takes and repeats that might be intentional. Flagged cuts are already applied and stay in Needs review until you keep them.");
  expect((await openOptions(pick)).map(option => option.textContent)).toEqual(["Less", "Balanced", "More"]);
  await act(async () => pick.click());
  await selectOption(pick, "More");
  expect(save).toHaveBeenCalledExactlyOnceWith({ checkIn: "more" });
  expect(pick.textContent).toBe("More");
  expect(card.querySelector(".transcription-status")?.textContent).toContain("close calls between takes and repeats you might want to cut");
  expect(card.querySelector(".transcription-status")?.textContent).not.toMatch(/one in (four|ten)|about half/);
});

it("shows no cuts-as-it-goes switch in Checking with you, and turns off learning checks in Learnings, saved as it is switched", async () => {
  const save = vi.spyOn(api, "updateSettings").mockImplementation(async patch => ({ settings: { ...settings, ...patch } as typeof settings }));
  await open();
  // Showing a pass's cuts as it goes is always on, with no switch in Checking with you.
  expect(el.querySelector(".check-in-preferences")!.querySelector('[role="switch"]')).toBeNull();
  // Learnings sits right under Checking with you, and says what a read costs while it is on.
  const learnings = el.querySelector(".learning-preferences")!;
  expect(el.querySelector(".check-in-preferences")!.nextElementSibling).toBe(learnings);
  expect(learnings.querySelector("h2")?.textContent).toBe("Learnings");
  expect(learnings.querySelector("p")?.textContent).toContain("a short model run");
  const offer = learnings.querySelector<HTMLButtonElement>('[role="switch"][aria-label="Learnings"]')!;
  expect(offer.getAttribute("aria-checked")).toBe("true");
  await act(async () => offer.click());
  expect(save).toHaveBeenLastCalledWith({ learningChecks: false });
  expect(learnings.querySelector("p")?.textContent).toBe("Scarlet offers no new rules for your skills. Any already waiting stay in Learnings.");
});

const typeInto = (field: HTMLInputElement | HTMLTextAreaElement, value: string) => act(async () => {
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")!.set!.call(field, value);
  field.dispatchEvent(new Event("input", { bubbles: true }));
});

it("shows the settings once Retry gets through after a failed load", async () => {
  vi.spyOn(api, "settings").mockRejectedValueOnce(new Error("Engine unreachable"));
  await open("/settings#advanced");
  expect(el.textContent).toContain("Couldn’t load settings");
  expect(el.textContent).toContain("Engine unreachable");
  await act(async () => [...el.querySelectorAll("button")].find(b => b.textContent?.trim() === "Retry")!.click());
  expect(el.textContent).not.toContain("Couldn’t load settings");
  expect(el.querySelector("#tr-lang")).not.toBeNull();
});

const alerts = () => [...el.querySelectorAll('[role="alert"]')].map(alert => alert.textContent);
const readAgain = () => act(async () => { window.dispatchEvent(new Event("scarlet:reconnected")); });
const promptSuggestions = () => el.querySelector<HTMLButtonElement>('[role="switch"][aria-label="Prompt suggestions"]')!;

it("clears a failed read from General's cards once a later one works, and keeps why a choice wasn't saved", async () => {
  await open();
  vi.mocked(api.settings).mockRejectedValue(new Error("Engine unreachable"));
  await readAgain();
  expect(new Set(alerts())).toEqual(new Set(["Engine unreachable"]));
  // Why this choice wasn't saved outlasts the next failed read and the one that works.
  vi.spyOn(api, "updateSettings").mockRejectedValueOnce(new Error("Couldn’t save"));
  await act(async () => promptSuggestions().click());
  await readAgain();
  vi.mocked(api.settings).mockResolvedValue({ settings, transcriptionAvailable: true });
  await readAgain();
  expect(alerts()).toEqual(["Couldn’t save"]);
});

it("leaves out a failed read that a newer choice overtook", async () => {
  vi.spyOn(api, "updateSettings").mockImplementation(async patch => ({ settings: { ...settings, ...patch } }));
  await open();
  let fail!: () => void;
  const slow = new Promise<never>((_resolve, reject) => { fail = () => reject(new Error("Engine unreachable")); });
  vi.mocked(api.settings).mockReturnValue(slow);
  await readAgain();
  await act(async () => promptSuggestions().click());
  await act(async () => fail());
  expect(promptSuggestions().getAttribute("aria-checked")).toBe("false");
  expect(promptSuggestions().closest("section")?.querySelector('[role="alert"]')).toBeNull();
});

const press = (text: string) => act(async () => {
  [...document.querySelectorAll<HTMLElement>("a, button")].find(c => c.textContent?.trim() === text)!.click();
});
const asking = () => document.querySelector("dialog[open]")?.textContent ?? "";

it("asks before a tab or the back link drops unsaved custom local model paths", async () => {
  vi.mocked(api.settings).mockResolvedValue({ settings: customLocalSettings, transcriptionAvailable: true });
  const save = vi.spyOn(api, "updateSettings").mockImplementation(async patch => ({ settings: { ...customLocalSettings, ...patch } as typeof customLocalSettings }));
  await open("/settings#advanced");
  const model = () => el.querySelector<HTMLInputElement>("#tr-modelpath")!;
  expect(model().value).toBe("/models/old.bin");
  await typeInto(model(), "/models/new.bin");
  await press("About");
  expect(asking()).toContain("These settings have unsaved changes.");
  expect(el.querySelector('[aria-current="page"]')?.textContent).toBe("Advanced");
  // Stay keeps the change where it was.
  await press("Stay");
  expect(asking()).toBe("");
  expect(model().value).toBe("/models/new.bin");
  // Discard leaves without saving, and the old value is what comes back.
  await press("About");
  await press("Discard changes");
  expect(el.querySelector('[aria-current="page"]')?.textContent).toBe("About");
  expect(save).not.toHaveBeenCalled();
  await press("Advanced");
  expect(model().value).toBe("/models/old.bin");
  // Save and leave saves first.
  await typeInto(model(), "/models/new.bin");
  await press("← Projects");
  expect(asking()).toContain("These settings have unsaved changes.");
  await press("Save and leave");
  expect(save).toHaveBeenCalledWith(expect.objectContaining({ transcription: expect.objectContaining({ whisperModelPath: "/models/new.bin" }) }));
  expect(el.textContent).toBe("Project library");
});

it("holds Restart to update while custom model paths are unsaved, as the skill editor does", async () => {
  vi.mocked(api.settings).mockResolvedValue({ settings: customLocalSettings, transcriptionAvailable: true });
  vi.spyOn(api, "updateSettings").mockImplementation(async patch => ({ settings: { ...customLocalSettings, ...patch } as typeof customLocalSettings }));
  // Restart to update asks the page first, and restarts only if nothing cancels.
  const restartAllowed = () => window.dispatchEvent(new Event("beforeunload", { cancelable: true }));
  await open("/settings#advanced");
  expect(restartAllowed()).toBe(true);
  await typeInto(el.querySelector<HTMLInputElement>("#tr-modelpath")!, "/models/new.bin");
  expect(restartAllowed()).toBe(false);
  await act(async () => saveButton().click());
  expect(saveButton().disabled).toBe(true);
  expect(restartAllowed()).toBe(true);
});

it("waits for an immediate Advanced save before switching tabs and puts the choice back if it fails", async () => {
  let fail!: () => void;
  vi.spyOn(api, "updateSettings").mockImplementation(() => new Promise((_resolve, reject) => {
    fail = () => reject(new Error("Engine unreachable"));
  }));
  await open("/settings#advanced");
  await act(async () => hardwareAccel().click());
  await press("About");
  expect(el.querySelector('[aria-current="page"]')?.textContent).toBe("Advanced");
  expect(el.textContent).toContain("Saving…");
  await act(async () => fail());
  expect(el.querySelector('[aria-current="page"]')?.textContent).toBe("Advanced");
  expect(el.querySelector('form [role="alert"]')?.textContent).toBe("Engine unreachable");
  expect(hardwareAccel().getAttribute("aria-checked")).toBe("true");
  await press("About");
  expect(el.querySelector('[aria-current="page"]')?.textContent).toBe("About");
});

it("saves a General dropdown as it is chosen, with no Save to press", async () => {
  const save = vi.spyOn(api, "updateSettings").mockImplementation(async patch => ({ settings: { ...settings, ...patch } as typeof settings }));
  await open("/settings#media");
  expect(el.querySelector('button[type="submit"]')).toBeNull();
  await selectOption(transcribeWith(), "CrisperWhisper 2.0");
  expect(save).toHaveBeenCalledExactlyOnceWith({ transcription: expect.objectContaining({ provider: "whispercpp", localModel: "crisperwhisper" }) });
  expect(transcribeWith().textContent).toContain("CrisperWhisper");
  // Put back, it is saved again, and nothing is left to ask about on the way to another tab.
  await selectOption(transcribeWith(), "OpenAI Whisper (cloud)");
  expect(save).toHaveBeenLastCalledWith({ transcription: expect.objectContaining({ provider: "openai" }) });
  await press("About");
  expect(asking()).toBe("");
  expect(el.querySelector('[aria-current="page"]')?.textContent).toBe("About");
});

it.each(["Advanced", "← Projects"])("waits for General to save before going to %s", async destination => {
  let finish!: () => void;
  const save = vi.spyOn(api, "updateSettings").mockImplementation(patch => new Promise(resolve => {
    finish = () => {
      const saved = { ...settings, ...patch };
      vi.mocked(api.settings).mockResolvedValue({ settings: saved, transcriptionAvailable: true });
      resolve({ settings: saved });
    };
  }));
  await open("/settings#media");
  await selectOption(transcribeWith(), "Whisper large-v3-turbo (default)");
  expect(save).toHaveBeenCalledOnce();
  await press(destination);
  expect(el.querySelector('[aria-current="page"]')?.textContent).toBe("Media");
  expect(el.textContent).toContain("Saving…");
  await act(async () => finish());
  expect(el.querySelector('[aria-current="page"]')?.textContent ?? el.textContent)
    .toBe(destination === "Advanced" ? destination : "Project library");
});

it("shows a General save error if the editor tried to change tabs during the save", async () => {
  let fail!: () => void;
  vi.spyOn(api, "updateSettings").mockImplementation(() => new Promise((_resolve, reject) => {
    fail = () => reject(new Error("Engine unreachable"));
  }));
  await open("/settings#media");
  await selectOption(transcribeWith(), "Whisper large-v3-turbo (default)");
  await press("Advanced");
  await act(async () => fail());
  expect(el.querySelector('[aria-current="page"]')?.textContent).toBe("Media");
  expect(el.querySelector('form [role="alert"]')?.textContent).toBe("Engine unreachable");
  expect(transcribeWith().textContent).toContain("OpenAI Whisper");
  await press("Advanced");
  expect(el.querySelector('[aria-current="page"]')?.textContent).toBe("Advanced");
});

it("defaults fresh local settings to bundled Whisper without CrisperWhisper setup", async () => {
  vi.mocked(api.settings).mockResolvedValue({ settings: freshLocalSettings, transcriptionAvailable: true });
  vi.mocked(api.localModelStatus).mockResolvedValue({ state: "ready", selected: "whispercpp", active: "whispercpp", fallback: false });
  await open("/settings#media");
  expect(transcribeWith().textContent).toBe("Whisper large-v3-turbo (default)");
  expect(el.querySelector("form details")).toBeNull();
  expect(el.querySelector("form")?.textContent).not.toContain("Set up CrisperWhisper");
});

it("shows the bundled fallback for first-install CrisperWhisper and opens its pinned model files through the desktop", async () => {
  vi.mocked(api.settings).mockResolvedValue({ settings: crisperLocalSettings, transcriptionAvailable: true });
  vi.mocked(api.localModelStatus).mockResolvedValue({ state: "ready", selected: "crisperwhisper", active: "whispercpp", fallback: true });
  const browse = vi.spyOn(desktop, "openUrl").mockResolvedValue();
  await open("/settings#media");
  expect(transcribeWith().textContent).toBe("CrisperWhisper 2.0");
  expect(el.querySelector('form [role="status"]')?.textContent).toContain("Using bundled Whisper");
  const guide = el.querySelector<HTMLDetailsElement>("form details")!;
  const summary = guide.querySelector("summary")!;
  expect(guide.open).toBe(false);
  expect(summary.textContent).toContain("Set up CrisperWhisper");
  const license = "Commercial use requires a separate license.";
  expect(el.querySelector("form")?.textContent).toContain(license);
  expect([...guide.children].filter(child => child !== summary).some(child => child.textContent?.includes(license))).toBe(false);
  await act(async () => summary.click());
  expect(guide.open).toBe(true);
  expect(guide.textContent).toContain("Python 3.12");
  expect(guide.textContent).toContain("downloads the runtime libraries");
  await press("CrisperWhisper 2.0 large model files");
  expect(browse).toHaveBeenCalledWith("https://huggingface.co/nyralabs/CrisperWhisper2.0_large/tree/f4334f6e8193f2691212d49b20fa12d370e13896");
});

it("names the bundled Whisper fallback while its download is still in progress", async () => {
  vi.mocked(api.settings).mockResolvedValue({ settings: crisperLocalSettings, transcriptionAvailable: true });
  vi.mocked(api.localModelStatus).mockResolvedValue({
    state: "downloading", selected: "crisperwhisper", active: "whispercpp", fallback: true, received: 35, total: 100,
  });
  await open("/settings#media");
  expect(transcribeWith().textContent).toContain("CrisperWhisper");
  const status = el.querySelector('form [role="status"]')?.textContent;
  expect(status).toMatch(/bundled Whisper/i);
  expect(status).toMatch(/download/i);
  expect(status).toContain("35%");
  expect(status).not.toMatch(/using bundled Whisper/i);
});

it("shows where audio goes when switching between cloud, bundled and custom transcription", async () => {
  vi.spyOn(api, "updateSettings").mockImplementation(async patch => ({ settings: { ...settings, ...patch } }));
  await open("/settings#media");
  const form = el.querySelector("form")!;
  const cloud = "Audio is sent to OpenAI for transcription.";
  const local = "Audio stays on this computer.";
  expect(form.textContent).toContain(cloud);
  expect(form.textContent).not.toContain(local);
  await selectOption(transcribeWith(), "Whisper large-v3-turbo (default)");
  expect(form.textContent).toContain(local);
  expect(form.textContent).not.toContain(cloud);
  await selectOption(transcribeWith(), "Custom local model");
  expect(form.textContent).toContain("Scarlet passes audio to the selected local runtime.");
  expect(form.textContent).not.toContain(local);
});

it("keeps ElevenLabs settings below the cloud notice and reveals them after sign-in", async () => {
  const setup = { models: [{ id: "recording", label: "Recording", numberFormat: true }], defaultModel: "recording",
    familyLabel: "Recording", canSignIn: true, connection: "disconnected" as const };
  vi.mocked(api.settings).mockResolvedValue({ settings, elevenLabsTranscription: setup, transcriptionAvailable: true });
  vi.spyOn(api, "updateSettings").mockImplementation(async patch => ({ settings: { ...settings, ...patch } }));
  const connect = vi.spyOn(api, "connectElevenLabs").mockResolvedValue({ ...setup, connection: "browser", workspaceName: "Workspace …abc123", liveDictationAvailable: true });
  const disconnect = vi.spyOn(api, "disconnectElevenLabs").mockResolvedValue({ ...setup, connection: "environment" });
  await open("/settings#media");
  const form = el.querySelector("form")!;
  const notice = () => form.querySelector(".transcription-status");
  expect(notice()?.textContent).toContain("Audio is sent to OpenAI for transcription.");
  await selectOption(transcribeWith(), "ElevenLabs Recording (cloud)");
  expect(transcribeWith().textContent).toBe("ElevenLabs Recording (cloud)");
  expect(notice()?.textContent).toContain("Audio is sent to ElevenLabs for transcription.");
  const signIn = notice()?.nextElementSibling?.querySelector<HTMLButtonElement>('button[aria-label="Sign in with ElevenLabs"]');
  expect(signIn?.textContent).toBe("Sign in with");
  expect(signIn?.querySelector("img")?.getAttribute("src")).toBe(elevenLabsWordmark);
  expect(form.querySelector("#tr-elevenlabs-model")).toBeNull();
  expect(form.querySelector('[aria-label="Live dictation"]')).toBeNull();
  expect(form.textContent).not.toContain("Infer speaker names");
  expect(form.textContent).not.toContain("Spelling hints");

  await act(async () => signIn!.click());
  expect(connect).toHaveBeenCalledOnce();
  expect(notice()?.nextElementSibling?.contains(form.querySelector("#tr-elevenlabs-model"))).toBe(true);
  expect(form.textContent).toContain("Infer speaker names");
  expect(form.textContent).toContain("Spelling hints");
  expect(form.textContent).toContain("Transcription is billed to Workspace …abc123.");
  expect(form.querySelector('button[aria-label="Switch workspace"]')?.classList.contains("btn-quiet")).toBe(true);
  const live = form.querySelector<HTMLButtonElement>('[aria-label="Live dictation"]')!;
  expect(live.getAttribute("aria-checked")).toBe("false");
  await act(async () => live.click());
  expect(api.updateSettings).toHaveBeenLastCalledWith({
    transcription: expect.objectContaining({ provider: "elevenlabs", elevenLabs: { liveDictation: true } }),
  });
  const disconnectButton = () => [...form.querySelectorAll("button")].find(button => button.textContent === "Disconnect");
  expect(disconnectButton()?.classList.contains("btn-quiet")).toBe(true);
  await act(async () => disconnectButton()!.click());
  expect(disconnect).toHaveBeenCalledOnce();
  expect(form.textContent).toContain("Connected using local credentials.");
  expect(disconnectButton()).toBeUndefined();
});

const extraLanguages = () => el.querySelector<HTMLInputElement>("#tr-other-languages")!;
const languageChip = (name: string) => el.querySelector<HTMLButtonElement>(`[aria-label="Remove ${name}"]`)!;

function useRecordingLanguages(secondaryLanguages: string[], language = "eng") {
  let saved: ServerSettings = { ...settings, transcription: { ...settings.transcription, provider: "elevenlabs",
    language, elevenLabs: { secondaryLanguages, numbersFormat: "digits" } } };
  vi.mocked(api.settings).mockImplementation(async () => ({ settings: saved, transcriptionAvailable: true,
    elevenLabsTranscription: { defaultModel: "recording", connection: "environment", canSignIn: true,
      models: [{ id: "recording", label: "Recording", languageHints: true }, { id: "basic", label: "Basic" }] } }));
  return vi.spyOn(api, "updateSettings").mockImplementation(async patch => {
    saved = { ...saved, ...patch };
    return { settings: saved };
  });
}

it("searches for languages by name and saves the selections alongside legacy language codes", async () => {
  const save = useRecordingLanguages(["spa", "es", "en", "zzz"]);
  await open("/settings#media");
  const field = extraLanguages();
  const matches = () => Array.from(document.querySelectorAll('[role="option"]'), el => el.textContent);
  const search = (text: string) => act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, text);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const key = (key: string) => act(async () => field.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })));
  expect(field.labels?.[0]?.textContent).toBe("Other languages in this recording");
  expect(languageChip("Spanish")).toBeTruthy();
  expect(languageChip("English")).toBeNull();
  expect(languageChip("Unknown language (zzz)")).toBeTruthy();
  await act(async () => field.focus());
  await key("ArrowDown");
  expect(matches()).toContain("French");
  expect(matches()).not.toContain("Spanish");
  expect(matches()).not.toContain("English");

  await search("nonsense");
  expect(matches()).toEqual([]);
  expect(field.getAttribute("aria-activedescendant")).toBeNull();
  await key("Enter");
  expect(save).not.toHaveBeenCalled();
  await esc();
  expect(field.value).toBe("");
  expect(field.getAttribute("aria-expanded")).toBe("false");

  await search("maori");
  expect(matches()).toEqual(["Māori"]);
  await key("Enter");
  expect(languageChip("Māori")).toBeTruthy();
  expect(document.activeElement).toBe(field);
  expect(save).toHaveBeenLastCalledWith({ transcription: expect.objectContaining({
    elevenLabs: { secondaryLanguages: ["spa", "zzz", "mi"], numbersFormat: "digits" },
  }) });

  await search("Cantonese");
  await act(async () => document.querySelector<HTMLElement>('[role="option"]')!.click());
  expect(languageChip("Cantonese")).toBeTruthy();
  const remove = languageChip("Spanish");
  await act(async () => { remove.focus(); remove.click(); });
  expect(languageChip("Spanish")).toBeNull();
  expect(document.activeElement).toBe(field);
  expect(save).toHaveBeenLastCalledWith({ transcription: expect.objectContaining({
    elevenLabs: { secondaryLanguages: ["zzz", "mi", "yue"], numbersFormat: "digits" },
  }) });
});

it("removes both saved forms of a language when it becomes the primary language in Advanced", async () => {
  const save = useRecordingLanguages(["eng", "en", "spa", "fra"], "deu");
  await open("/settings#advanced");
  expect(languageSelect().textContent).toBe("German");
  await selectOption(languageSelect(), "English");
  expect(save).toHaveBeenCalledExactlyOnceWith({ transcription: expect.objectContaining({
    language: "en", elevenLabs: { secondaryLanguages: ["spa", "fra"], numbersFormat: "digits" },
  }) });
  await press("Media");
  expect(languageChip("English")).toBeNull();
  expect(languageChip("Spanish")).toBeTruthy();
  expect(languageChip("French")).toBeTruthy();
});

it("keeps the language cap and only shows the picker for compatible transcription", async () => {
  const atLimit = ["es", "fr", "de", "it", "ja", "ko", "sw", "nl", "zh", "hi"];
  const save = useRecordingLanguages(atLimit);
  await open("/settings#media");
  expect(extraLanguages().disabled).toBe(true);
  expect(extraLanguages().placeholder).toBe("10 languages maximum");
  expect(save).not.toHaveBeenCalled();
  await act(async () => languageChip("French").click());
  expect(extraLanguages().disabled).toBe(false);
  await selectOption(el.querySelector<HTMLButtonElement>("#tr-elevenlabs-model")!, "Basic");
  expect(extraLanguages()).toBeNull();
  expect(save).toHaveBeenLastCalledWith({ transcription: expect.objectContaining({
    elevenLabs: { modelId: "basic", secondaryLanguages: atLimit.filter(code => code !== "fr"), numbersFormat: "digits" },
  }) });
});

const setupButton = (label: string) => [...el.querySelectorAll<HTMLButtonElement>("form details button")]
  .find(button => button.textContent?.trim() === label)!;

it("defaults to labeling speakers and restores the saved name preference when labels are turned back on", async () => {
  const transcription = { ...settings.transcription, provider: "elevenlabs" as const, elevenLabs: { inferSpeakerNames: true } };
  vi.mocked(api.settings).mockResolvedValue({
    settings: { ...settings, transcription },
    elevenLabsTranscription: { models: [], canSignIn: true, connection: "browser" },
  });
  const save = vi.spyOn(api, "updateSettings").mockImplementation(async patch => ({ settings: { ...settings, ...patch } }));
  await open("/settings#media");
  const toggle = (label: string) => el.querySelector<HTMLButtonElement>(`form [role="switch"][aria-label="${label}"]`);

  expect(toggle("Label speakers")?.getAttribute("aria-checked")).toBe("true");
  expect(toggle("Infer speaker names")?.getAttribute("aria-checked")).toBe("true");
  await act(async () => toggle("Label speakers")!.click());
  expect(toggle("Label speakers")?.getAttribute("aria-checked")).toBe("false");
  expect(toggle("Infer speaker names")).toBeNull();
  expect(save).toHaveBeenLastCalledWith({
    transcription: { ...transcription, elevenLabs: { labelSpeakers: false, inferSpeakerNames: true } },
  });

  await act(async () => toggle("Label speakers")!.click());
  expect(toggle("Infer speaker names")?.getAttribute("aria-checked")).toBe("true");
  expect(save).toHaveBeenLastCalledWith({
    transcription: { ...transcription, elevenLabs: { labelSpeakers: true, inferSpeakerNames: true } },
  });
});

const hintsField = () => el.querySelector<HTMLInputElement>('input[placeholder^="Names and terms"]')!;
/** ElevenLabs is signed in, with no hints yet, and the editor types two and leaves the field. */
const leaveHints = async () => {
  vi.mocked(api.settings).mockResolvedValue({
    settings: { ...settings, transcription: { ...settings.transcription, provider: "elevenlabs", elevenLabs: {} } },
    elevenLabsTranscription: { models: [], canSignIn: true, connection: "browser" },
  });
  await open("/settings#media");
  await typeInto(hintsField(), "Scarlet, Kubernetes");
  await act(async () => { hintsField().focus(); hintsField().blur(); });
};

it.each([
  { hints: "saved", labels: "saved" }, { hints: "refused", labels: "saved" },
  { hints: "saved", labels: "refused" }, { hints: "refused", labels: "refused" },
])("takes a switch pressed while spelling hints are being saved (hints $hints, switch $labels)", async ({ hints, labels }) => {
  const outcomes = [hints, labels];
  let held = true, answer = () => {};
  onTestFinished(() => { held = false; answer(); });
  const save = vi.spyOn(api, "updateSettings").mockImplementation(async patch => {
    const outcome = outcomes.shift();
    if (held) await new Promise<void>(resolve => { answer = resolve; });
    if (outcome === "refused") throw new Error("The engine is offline.");
    return { settings: { ...settings, ...patch } };
  });
  const speakers = () => el.querySelector('form [role="switch"][aria-label="Label speakers"]')!.getAttribute("aria-checked");
  await leaveHints();
  await act(async () => el.querySelector<HTMLButtonElement>('form [role="switch"][aria-label="Label speakers"]')!.click());
  // The answer about the hints comes after the press, and doesn't put the switch back.
  await act(async () => answer());
  expect(speakers()).toBe("false");
  expect(save).toHaveBeenLastCalledWith({ transcription: expect.objectContaining({ elevenLabs: { keyterms: ["Scarlet", "Kubernetes"], labelSpeakers: false } }) });
  await act(async () => answer());
  expect(speakers()).toBe(labels === "saved" ? "false" : "true");
  expect(el.querySelector('form [role="alert"]')?.textContent).toBe(labels === "saved" ? undefined : "The engine is offline.");
  expect(hintsField().value).toBe("Scarlet, Kubernetes");
  // Left once more, the field saves its words only if neither save kept them.
  await act(async () => { hintsField().focus(); hintsField().blur(); });
  expect(save).toHaveBeenCalledTimes(hints === "saved" || labels === "saved" ? 2 : 3);
});

it("keeps spelling hints in the field when they couldn't be saved, to be saved again", async () => {
  const save = vi.spyOn(api, "updateSettings").mockRejectedValueOnce(new Error("The engine is offline."))
    .mockImplementation(async patch => ({ settings: { ...settings, ...patch } }));
  await leaveHints();
  expect(el.querySelector('form [role="alert"]')?.textContent).toBe("The engine is offline.");
  expect(hintsField().value).toBe("Scarlet, Kubernetes");
  await act(async () => { hintsField().focus(); hintsField().blur(); });
  expect(save).toHaveBeenCalledTimes(2);
  expect(save).toHaveBeenLastCalledWith({ transcription: expect.objectContaining({ elevenLabs: { keyterms: ["Scarlet", "Kubernetes"] } }) });
  expect(el.querySelector('form [role="alert"]')).toBeNull();
  expect(hintsField().value).toBe("Scarlet, Kubernetes");
});

it("cancels the native folder picker without starting or saving an installation", async () => {
  vi.mocked(api.settings).mockResolvedValue({ settings: crisperLocalSettings, transcriptionAvailable: true });
  const pick = vi.spyOn(desktop, "pickFolder").mockResolvedValue(null);
  const install = vi.spyOn(desktop, "installCrisperModel");
  const save = vi.spyOn(api, "updateSettings");
  await open("/settings#media");
  await act(async () => el.querySelector<HTMLElement>("form summary")!.click());
  await press("Install from folder…");
  expect(pick).toHaveBeenCalledExactlyOnceWith("Choose the CrisperWhisper model folder");
  expect(install).not.toHaveBeenCalled();
  expect(save).not.toHaveBeenCalled();
  expect(setupButton("Install from folder…").disabled).toBe(false);
});

it("can retry an installation error and keeps showing a pending install when Media reopens", async () => {
  vi.mocked(api.settings).mockResolvedValue({ settings: crisperLocalSettings, transcriptionAvailable: true });
  vi.mocked(api.localModelStatus).mockResolvedValue({ state: "ready", selected: "crisperwhisper", active: "whispercpp", fallback: true });
  const pick = vi.spyOn(desktop, "pickFolder").mockResolvedValueOnce("/models/partial").mockResolvedValueOnce("/models/complete checkpoint");
  const issue = "The model folder is missing tokenizer.json.";
  let finish!: () => void;
  const install = vi.spyOn(desktop, "installCrisperModel").mockRejectedValueOnce(issue).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  await open("/settings#media");
  const expand = () => act(async () => el.querySelector<HTMLElement>("form summary")!.click());
  await expand();
  await press("Install from folder…");
  expect(el.querySelector("form details [role=alert]")?.textContent).toBe(issue);
  await press("Retry from folder…");
  expect(install.mock.calls).toEqual([["/models/partial"], ["/models/complete checkpoint"]]);
  expect(el.querySelector("form details [role=alert]")).toBeNull();
  await press("About");
  await press("Media");
  await expand();
  const pending = setupButton("Installing CrisperWhisper…");
  expect(pending.disabled).toBe(true);
  await act(async () => pending.click());
  expect(pick).toHaveBeenCalledTimes(2);
  vi.mocked(api.localModelStatus).mockResolvedValue({ state: "ready", selected: "crisperwhisper", active: "crisperwhisper", fallback: false });
  await act(async () => finish());
  expect(el.querySelector('form [role="status"]')?.textContent).toBe("CrisperWhisper is ready.");
  expect(el.querySelector("form details")).toBeNull();
});

it("hides CrisperWhisper setup while checking and when CrisperWhisper is already installed", async () => {
  vi.mocked(api.settings).mockResolvedValue({ settings: crisperLocalSettings, transcriptionAvailable: true });
  let resolveStatus!: (status: Awaited<ReturnType<typeof api.localModelStatus>>) => void;
  vi.mocked(api.localModelStatus).mockImplementation(() => new Promise(resolve => { resolveStatus = resolve; }));
  await open("/settings#media");
  expect(el.querySelector('form [role="status"]')?.textContent).toBe("Checking model…");
  expect(el.querySelector("form details")).toBeNull();
  await act(async () => resolveStatus({ state: "ready", selected: "crisperwhisper", active: "crisperwhisper", fallback: false }));
  expect(el.querySelector('form [role="status"]')?.textContent).toBe("CrisperWhisper is ready.");
  expect(el.querySelector("form details")).toBeNull();
  expect(el.querySelector("form")?.textContent).not.toContain("Set up CrisperWhisper");
});

it("can turn on the local default from a previously disabled transcription provider", async () => {
  const disabled: ServerSettings = { ...defaults, transcription: { ...defaults.transcription, provider: "none" } };
  vi.mocked(api.settings).mockResolvedValue({ settings: disabled, transcriptionAvailable: false });
  const save = vi.spyOn(api, "updateSettings").mockImplementation(async patch => ({ settings: { ...disabled, ...patch } }));
  await open("/settings#media");
  expect(transcribeWith().textContent).toBe("Transcription unavailable");
  await selectOption(transcribeWith(), "Whisper large-v3-turbo (default)");
  expect(save).toHaveBeenCalledExactlyOnceWith({ transcription: expect.objectContaining({ provider: "whispercpp", localModel: "whispercpp" }) });
});

it("uses the engine's recognized preset for older paths and explains when there is no local runtime", async () => {
  const previous = { ...defaults, transcription: { ...defaults.transcription, whisperModelPath: "/data/preset/model.safetensors" } };
  vi.mocked(api.settings).mockResolvedValue({ settings: previous, transcriptionAvailable: true });
  const reason = "CrisperWhisper is not installed and the bundled Whisper runtime is unavailable.";
  vi.mocked(api.localModelStatus).mockResolvedValue({ state: "missing", selected: "crisperwhisper", fallback: false, reason });
  await open("/settings#media");
  expect(transcribeWith().textContent).toBe("CrisperWhisper 2.0");
  expect(el.querySelector('form [role="status"]')?.textContent).toBe(reason);
});

it("discovers existing custom paths, browses for replacements and saves them across local and cloud choices", async () => {
  const paths = { whisperModelPath: "/models/old.bin", whisperCppPath: "/adapters/old" };
  let current: ServerSettings = { ...defaults, transcription: { ...defaults.transcription, ...paths } };
  vi.mocked(api.settings).mockImplementation(async () => ({ settings: current, transcriptionAvailable: true }));
  const save = vi.spyOn(api, "updateSettings").mockImplementation(async patch => {
    current = { ...current, ...patch };
    return { settings: current };
  });
  const pick = vi.spyOn(desktop, "pickFile").mockResolvedValueOnce(null).mockResolvedValueOnce("/models/my model.bin").mockResolvedValueOnce("/adapters/my adapter");
  await open("/settings#media");
  expect(transcribeWith().textContent).toBe("Custom local model");
  await press("Configure model file and adapter");
  const model = el.querySelector<HTMLInputElement>("#tr-modelpath")!;
  const adapter = el.querySelector<HTMLInputElement>("#tr-bin")!;
  expect([model.value, adapter.value]).toEqual([paths.whisperModelPath, paths.whisperCppPath]);
  const selectFile = (label: string) => act(async () => el.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!.click());
  await selectFile("Choose model file");
  expect(saveButton().disabled).toBe(true);
  await selectFile("Choose model file");
  await selectFile("Choose adapter executable");
  expect(pick.mock.calls).toEqual([["Choose model file"], ["Choose model file"], ["Choose adapter executable"]]);
  expect(save).not.toHaveBeenCalled();
  await act(async () => saveButton().click());
  const replacement = { whisperModelPath: "/models/my model.bin", whisperCppPath: "/adapters/my adapter" };
  expect(save).toHaveBeenCalledWith(expect.objectContaining({ transcription: expect.objectContaining({ ...replacement, localModel: "custom" }) }));
  await press("Media");
  await selectOption(transcribeWith(), "Whisper large-v3-turbo (default)");
  expect(save).toHaveBeenLastCalledWith({ transcription: expect.objectContaining({ ...replacement, provider: "whispercpp", localModel: "whispercpp" }) });
  await selectOption(transcribeWith(), "OpenAI Whisper (cloud)");
  expect(save).toHaveBeenLastCalledWith({ transcription: expect.objectContaining({ ...replacement, provider: "openai" }) });
  await selectOption(transcribeWith(), "Custom local model");
  await press("Configure model file and adapter");
  expect(el.querySelector<HTMLInputElement>("#tr-modelpath")?.value).toBe(replacement.whisperModelPath);
  expect(el.querySelector<HTMLInputElement>("#tr-bin")?.value).toBe(replacement.whisperCppPath);
});

it("puts a General dropdown back and says why when its choice can't be saved", async () => {
  vi.spyOn(api, "updateSettings").mockRejectedValue(new Error("Engine unreachable"));
  await open("/settings#media");
  await selectOption(transcribeWith(), "Whisper large-v3-turbo (default)");
  expect(transcribeWith().textContent).toContain("OpenAI Whisper");
  expect(el.querySelector('form [role="alert"]')?.textContent).toBe("Engine unreachable");
  // Esc still leaves: nothing here is waiting to be saved.
  await esc();
  expect(el.textContent).toBe("Project library");
});

it("counts a custom path put back as no change: Save goes dim and leaving doesn't ask", async () => {
  vi.mocked(api.settings).mockResolvedValue({ settings: customLocalSettings, transcriptionAvailable: true });
  await open("/settings#advanced");
  const model = el.querySelector<HTMLInputElement>("#tr-modelpath")!;
  await typeInto(model, "/models/other.bin");
  expect(saveButton().disabled).toBe(false);
  await typeInto(model, "/models/old.bin");
  expect(saveButton().disabled).toBe(true);
  await press("About");
  expect(asking()).toBe("");
  expect(el.querySelector('[aria-current="page"]')?.textContent).toBe("About");
});

it("leaves by a tab without asking when nothing is unsaved", async () => {
  await open();
  await press("About");
  expect(asking()).toBe("");
  expect(el.querySelector('[aria-current="page"]')?.textContent).toBe("About");
});

it("says on Models what is true signed in or not: no models until Claude Code or Codex is online", async () => {
  const hosts = useHostsStore.getState();
  const said = () => el.querySelector(".settings-page section.card p")?.textContent;
  try {
    // Signed in, on a computer that isn't connected just now. The sign-in card says signed in and the message box
    // says the model is offline, so Models doesn't say to sign in.
    const signedIn = buildDb().hosts[0]!;
    expect(signedIn.agents[0]).toMatchObject({ id: "claude", installed: true, loggedIn: true });
    useHostsStore.setState({ status: "ready", error: null, hosts: [{ ...signedIn, online: false }] });
    await open("/settings#models");
    expect(said()).toBe("Models appear when Claude Code, Codex or Gemini is online. Manage sign-in");
    // The same under the reason, when the list of computers couldn't be read.
    await act(async () => useHostsStore.setState({ status: "error", error: "Engine unreachable", hosts: [] }));
    expect(el.querySelector('[role="alert"]')?.textContent).toBe("Engine unreachable");
    expect(said()).toBe("Models appear when Claude Code, Codex or Gemini is online. Manage sign-in");
    // And with nobody signed in, where the link beside it is the way on.
    await act(async () => useHostsStore.setState({ status: "ready", error: null, hosts: [] }));
    expect(said()).toBe("Models appear when Claude Code, Codex or Gemini is online. Manage sign-in");
    expect(el.querySelector('.settings-page section.card p a')?.getAttribute("href")).toBe("/settings#accounts");
  } finally {
    await act(async () => useHostsStore.setState(hosts, true));
  }
});

it("shows disconnected provider sign-in and Switch account right inside Settings → Providers on desktop", async () => {
  const prevHosts = useHostsStore.getState();
  (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
  const claude = { id: "claude" as const, installed: true, loggedIn: true, auth: "subscription" as const, plan: "max", models: ["opus"], modelLabels: { opus: "Opus 5.5" } };
  const gemini = { id: "gemini" as const, installed: true, loggedIn: false };
  vi.spyOn(desktop, "onHostStatus").mockResolvedValue(() => {});
  vi.spyOn(desktop, "hostStatus").mockResolvedValue({
    hostId: "local",
    agents: [claude, gemini],
    running: [],
    connected: true,
    name: "Studio Mac",
    error: null,
    mcpCommand: null,
    configured: true,
  });
  vi.spyOn(desktop, "onAgentLogin").mockResolvedValue(() => {});
  vi.spyOn(desktop, "agentLoginStatus").mockResolvedValue(null);
  vi.spyOn(desktop, "providerSettings").mockResolvedValue({
    opencode: { disabled: false },
    ollama: { url: null, disabled: false },
    lmstudio: { url: null, disabled: false },
    openrouter: { hasKey: false, keyFromEnv: false, disabled: false },
    custom: { url: null, urlFromEnv: false, hasKey: false, keyFromEnv: false, disabled: false },
  });
  const startLogin = vi.spyOn(desktop, "agentLoginStart").mockResolvedValue({ agent: "gemini", state: "waiting", acceptsCode: true });
  try {
    useHostsStore.setState({ status: "ready", error: null, hosts: [{ ...buildDb().hosts[0]!, online: true, agents: [claude, gemini] }] });
    await open("/settings#accounts");
    await act(async () => {});
    expect(el.querySelector(".page-heading")?.textContent).toBe("ProvidersRefresh models");
    expect(el.querySelector('[data-provider="claude"]')?.textContent).toContain("Switch account");
    const geminiRow = el.querySelector('[data-provider="gemini"]')!;
    expect(geminiRow.textContent).toContain("Not signed in");
    const signInBtn = [...geminiRow.querySelectorAll("button")].find(b => b.textContent?.trim() === "Sign in with Google")!;
    await act(async () => signInBtn.click());
    expect(startLogin).toHaveBeenCalledWith("gemini");
  } finally {
    delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
    await act(async () => useHostsStore.setState(prevHosts, true));
  }
});

it("omits the removed dictation review and workspace layout settings", async () => {
  await open("/settings");
  expect(el.textContent).not.toContain("Review dictation before sending");
  expect(el.querySelector(".dictation-settings")).toBeNull();
  expect(el.textContent).not.toContain("Classic workspace layout");
});

it("keeps both alpha switches off by default and saves each independently", async () => {
  vi.stubGlobal("__SCARLET_RELEASE_CHANNEL__", "stable");

  await open("/settings#advanced");
  const navLabels = () => [...el.querySelectorAll('nav[aria-label="Settings sections"] a')].map(a => a.textContent);
  expect(el.querySelector("#workspace")).toBeNull();
  expect(el.querySelector('[role="switch"][aria-label="Edits and conversations"]')).toBeNull();
  const alphaCard = el.querySelector("#alpha")!;
  const learnToggle = alphaCard.querySelector<HTMLButtonElement>('[role="switch"][aria-label="Learn from videos"]')!;
  const tabsToggle = alphaCard.querySelector<HTMLButtonElement>('[role="switch"][aria-label="Project tabs and grid"]')!;
  expect(tabsToggle.getAttribute("aria-checked")).toBe("false");
  expect(alphaCard.getAttribute("aria-label")).toBe("Alpha features");
  expect(alphaCard.textContent).toContain("Alpha");
  expect(learnToggle.getAttribute("aria-checked")).toBe("false");
  expect(navLabels()).not.toContain("Learn");

  const save = vi.spyOn(api, "updateSettings").mockImplementation(async patch => ({
    settings: { ...settings, ...patch, alphaFeatures: { ...settings.alphaFeatures, ...(patch.alphaFeatures ?? {}) } },
  }));

  await act(async () => { learnToggle.click(); });
  expect(save).toHaveBeenLastCalledWith({ alphaFeatures: { learnFromVideos: true, projectTabs: false } });
  expect(learnToggle.getAttribute("aria-checked")).toBe("true");
  expect(navLabels()).toContain("Learn");

  await act(async () => { tabsToggle.click(); });
  expect(save).toHaveBeenLastCalledWith({ alphaFeatures: { learnFromVideos: true, projectTabs: true } });
  expect(tabsToggle.getAttribute("aria-checked")).toBe("true");
  await act(async () => { learnToggle.click(); });
  expect(save).toHaveBeenLastCalledWith({ alphaFeatures: { learnFromVideos: false, projectTabs: true } });
  await act(async () => { tabsToggle.click(); });
  expect(save).toHaveBeenLastCalledWith({ alphaFeatures: { learnFromVideos: false, projectTabs: false } });
  expect(tabsToggle.getAttribute("aria-checked")).toBe("false");
  expect(learnToggle.getAttribute("aria-checked")).toBe("false");
  expect(navLabels()).not.toContain("Learn");

  expect(el.querySelector('[role="switch"][aria-label="Expanded transitions & packs"]')).toBeNull();
  expect(el.querySelector('[role="switch"][aria-label="Video versions"]')).toBeNull();
});

it("saves the Imported footage storage setting on Media and updates its description", async () => {
  const save = vi.spyOn(api, "updateSettings").mockImplementation(async patch => ({ settings: { ...settings, ...patch } }));
  await open("/settings#media");
  expect(el.querySelector("#media-storage-heading")?.textContent).toBe("Imported footage");
  const select = el.querySelector<HTMLButtonElement>("#media-storage")!;
  expect(select.textContent).toContain("Automatic");
  expect(el.textContent).toContain("Takes no extra space.");

  await selectOption(select, "Leave files in place");
  expect(save).toHaveBeenCalledWith({ mediaStorage: "link" });
  expect(el.textContent).toContain("Files stay where they are.");

  await selectOption(select, "Copy to library");
  expect(save).toHaveBeenLastCalledWith({ mediaStorage: "copy" });
  expect(el.textContent).toContain("Every file is copied into Scarlet’s library");
});

it("keeps a fixed top window drag strip above the sections and above the scrolling Settings page", async () => {
  await open("/settings");
  const [sidebarStrip, pageStrip] = [...el.querySelectorAll(".window-drag-strip")];
  for (const strip of [sidebarStrip, pageStrip]) expect(strip?.getAttribute("data-tauri-drag-region")).toBe("deep");
  expect(sidebarStrip?.nextElementSibling?.querySelector('nav[aria-label="Settings sections"]')).not.toBeNull();
  expect(pageStrip?.nextElementSibling?.querySelector(".page-wrap.settings-page")).not.toBeNull();
  expect(el.querySelector("header.page-heading")?.getAttribute("data-tauri-drag-region")).toBe("deep");
});

it("lists the sections down the left in groups, with the open one named over its page", async () => {
  await open("/settings");
  const nav = el.querySelector('aside nav[aria-label="Settings sections"]')!;
  expect([...nav.querySelectorAll(".settings-nav-group")].map(group => [...group.querySelectorAll("a")].map(a => a.textContent)))
    .toEqual([["General", "Models", "Providers", "Connectors", "Media"], ["Skills", "Styles", "Shortcuts"], ["Usage", "Advanced", "Updates", "About"]]);
  expect(heading()).toBe("Settings");
  expect(el.querySelector(".settings-section-title")?.textContent).toBe("General");
  // General is how Scarlet works with the editor; models/providers and footage have sections of their own.
  for (const card of [".check-in-preferences", ".learning-preferences", "#import-export"]) expect(el.querySelector(card)).not.toBeNull();
  for (const id of ["#hosts", "#youtube-settings", "#linked-settings", "#tr-provider", "#media-storage"]) expect(el.querySelector(id)).toBeNull();
  for (const section of ["Models", "Providers"]) {
    await press(section);
    expect(el.querySelector(".settings-section-title")?.textContent).toBe(section);
    expect(nav.querySelector('a[aria-current="page"]')?.textContent).toBe(section);
  }
});

it.each([false, true])("opens Google Drive and YouTube from the top-level Connectors section with computer linking available: %s", async available => {
  linked.available = available;
  await open("/settings");
  const nav = el.querySelector('aside nav[aria-label="Settings sections"]')!;
  const link = nav.querySelector<HTMLAnchorElement>('a[href="/settings#connectors"]')!;
  expect(link.textContent).toBe("Connectors");
  expect(link.nextElementSibling?.textContent).toBe("Media");
  expect(el.querySelector('section[aria-label="Google Drive"]')).toBeNull();
  await act(async () => link.click());
  expect(link.getAttribute("aria-current")).toBe("page");
  expect(el.querySelector(".settings-section-title")?.textContent).toBe("Connectors");
  expect(el.querySelector('section[aria-label="Google Drive"] h2')?.textContent).toBe("Google Drive");
  expect(el.querySelector("#youtube-settings")).not.toBeNull();
  expect(el.querySelector("#linked-settings")).toBeNull();
  await press("Media");
  expect(el.querySelector('section[aria-label="Google Drive"]')).toBeNull();
});

it("hides the Learn section until Learn from videos is turned on in Alpha features", async () => {
  await act(async () => root.render(<RouterProvider router={createMemoryRouter(createRoutesFromElements(
    <Route path="/settings" element={<SettingsPage />}>
      <Route path="learn" element={<p>Learn gallery</p>} />
    </Route>,
  ), { initialEntries: ["/settings/learn"] })} />));
  expect(el.querySelector(".settings-section-title")?.textContent).toBe("General");
  expect(el.textContent).not.toContain("Learn gallery");

  await act(async () => useUiStore.getState().setAlphaFeatures({ learnFromVideos: true }));
  expect(el.querySelector(".settings-section-title")?.textContent).toBe("Learn");
  expect(el.textContent).toContain("Learn gallery");
});

it("gives the editor's other computers a section of their own, Linked computers, listed only where computers can be linked", async () => {
  const sections = () => [...el.querySelectorAll('nav[aria-label="Settings sections"] a')].map(a => a.textContent);
  linked.available = true;
  linked.view = { state: "off", device: { id: "11111111-1111-4111-8111-111111111111", name: "MacBook Pro" }, peers: [] } as unknown as LinkedDevicesView;
  await open("/settings#models");
  expect(sections().slice(0, 6)).toEqual(["General", "Models", "Providers", "Linked computers", "Connectors", "Media"]);
  expect(el.querySelector("#linked-settings")).toBeNull();
  await press("Linked computers");
  expect(el.querySelector(".settings-section-title")?.textContent).toBe("Linked computers");
  expect(el.querySelector("#linked-settings")).not.toBeNull();
  expect(el.querySelector("#hosts")).toBeNull();
  // A link to the card opens the section it's in.
  await act(async () => root.unmount());
  root = createRoot(el);
  await open("/settings#linked-settings");
  expect(el.querySelector(".settings-section-title")?.textContent).toBe("Linked computers");
  // When signed in with a synced peer, the heading carries Library up to date like Skills and Styles.
  await act(async () => root.unmount());
  root = createRoot(el);
  linked.view = {
    state: "on",
    account: "you@gmail.com",
    device: { id: "11111111-1111-4111-8111-111111111111", name: "MacBook Pro" },
    peers: [{ id: "22222222-2222-4222-8222-222222222222", name: "Mac Studio", online: true, projects: 1 }],
    librarySync: {
      state: "synced",
      kinds: { style: "synced", skill: "synced", transition: "synced", lut: "synced" },
      syncing: false,
      peers: [{
        id: "22222222-2222-4222-8222-222222222222",
        name: "Mac Studio",
        state: "synced",
        kinds: { style: "synced", skill: "synced", transition: "synced", lut: "synced" },
        pending: { style: [], skill: [], transition: [], lut: [] },
      }],
    },
  } as unknown as LinkedDevicesView;
  await open("/settings#connections");
  expect(el.querySelector(".page-heading .sync-status")?.textContent).toBe("Library up to date");
  // Where they can't be linked there is no empty section to open.
  await act(async () => root.unmount());
  root = createRoot(el);
  linked.view = { ...linked.view, state: "unavailable" };
  await open("/settings#connections");
  expect(sections()).not.toContain("Linked computers");
  expect(el.querySelector(".settings-section-title")?.textContent).toBe("General");
});

it("marks Skills while one was changed on two computers", async () => {
  useSkillsStore.setState({ status: "ready", skills: [{ ...buildDb().skills[0]!, name: "my-style", conflicts: [{ computer: "MacBook Pro", content: "", createdAt: "2026-12-04T10:00:00.000Z" }] }] });
  await open();
  const marked = [...el.querySelectorAll(".settings-nav a")].filter(a => a.querySelector(".settings-nav-dot"));
  expect(marked.map(a => [a.textContent, a.getAttribute("title")])).toEqual([["Skills", "“my-style” was changed on two computers"]]);
  useSkillsStore.setState(useSkillsStore.getInitialState());
});

it("marks Skills while Learn changed lines the editor changed in a skill", async () => {
  useSkillsStore.setState({ status: "ready", skills: [{ ...buildDb().skills[0]!, name: "my-brand", conflicts: [{ computer: "Learn", learnSessionId: "lrn_1", content: "", createdAt: "2026-12-04T10:00:00.000Z" }] }] });
  await open();
  const marked = [...el.querySelectorAll(".settings-nav a")].filter(a => a.querySelector(".settings-nav-dot"));
  expect(marked.map(a => [a.textContent, a.getAttribute("title")])).toEqual([["Skills", "“my-brand” was also changed in Learn"]]);
  useSkillsStore.setState(useSkillsStore.getInitialState());
});

it("opens Advanced at Requests at once from the limit suggestion", async () => {
  vi.stubGlobal("__TAURI_INTERNALS__", {});
  vi.spyOn(desktop, "requestsAtOnce").mockResolvedValue({ value: 4, default: 4, max: 12 });
  const reveal = vi.spyOn(HTMLElement.prototype, "scrollIntoView");
  await open("/settings#parallel");
  expect(el.querySelector('nav a[aria-current="page"]')?.textContent).toBe("Advanced");
  expect(el.querySelector("#requests-at-once")?.textContent).toContain("4");
  expect(el.querySelector("label[for=requests-at-once]")?.textContent).toBe("Per provider");
  expect(el.querySelector("#parallel strong")?.textContent).toBe("More at once uses your plan’s limits faster.");
  expect(reveal.mock.instances).toContain(el.querySelector("#parallel"));
});

it("keeps the old import link in view as General loads and stops following it on user input", async () => {
  let resize = () => {};
  const disconnect = vi.fn();
  vi.stubGlobal("ResizeObserver", class {
    constructor(callback: () => void) { resize = callback; }
    observe() {}
    disconnect = disconnect;
  });
  const reveal = vi.spyOn(HTMLElement.prototype, "scrollIntoView");
  await open("/settings#import-export");
  reveal.mockClear();
  resize();
  expect(reveal.mock.instances[0]).toBe(el.querySelector("#import-export"));
  window.dispatchEvent(new Event("wheel"));
  expect(disconnect).toHaveBeenCalled();
});

it("opens Usage at Storage when a change of library folder has the page drawn again, then leaves it where the editor has it", async () => {
  vi.stubGlobal("__TAURI_INTERNALS__", {});
  vi.spyOn(api, "storage").mockResolvedValue({ projects: [] });
  vi.spyOn(desktop, "measureProjectStorage").mockResolvedValue({});
  vi.spyOn(desktop, "info").mockResolvedValue({ version: "0.1.4", platform: "macos", arch: "aarch64", dataDir: "/lib", defaultDataDir: "/lib", customDataDir: false, logDir: "/logs" });
  vi.spyOn(desktop, "pickFolder").mockResolvedValue("/Volumes/Drive");
  vi.spyOn(desktop, "inspectLibraryTarget").mockResolvedValue({ kind: "empty", targetPath: "/Volumes/Drive/Scarlet Library", libraryBytes: 1, targetFreeBytes: 2, enoughSpace: true });
  let fail!: (reason: string) => void;
  vi.spyOn(desktop, "changeLibraryLocation").mockReturnValue(new Promise((_, reject) => { fail = reject; }));
  const reveal = vi.spyOn(HTMLElement.prototype, "scrollIntoView");
  const revealed = () => [...new Set(reveal.mock.instances.map(e => (e as unknown as HTMLElement).getAttribute("aria-label")))].filter(Boolean);
  const storage = () => el.querySelector('section[aria-label="Storage"]')!.textContent;
  const find = async (words: string) => { reveal.mockClear(); await typeInto(settingsSearch(), words); await searchKey("Enter"); };
  const router = createMemoryRouter(createRoutesFromElements(<Route path="/settings" element={<SettingsPage />} />), { initialEntries: ["/settings#usage"] });
  // The engine comes back on a new address, which takes the page down and draws it again where it was.
  const engineBack = async () => {
    await act(async () => root.unmount());
    root = createRoot(el);
    reveal.mockClear();
    await act(async () => root.render(<RouterProvider router={router} />));
  };
  await engineBack();
  expect(revealed()).toEqual([]);
  await find("tokens");
  expect(revealed()).toEqual(["Token usage"]);
  await press("Change folder…");
  await press("Move library");
  // It can be back before the desktop says how the change went, and again after.
  await engineBack();
  expect(revealed()).toEqual(["Storage"]);
  await act(async () => fail("No space left on device"));
  await engineBack();
  expect(revealed()).toEqual(["Storage"]);
  expect(storage()).toContain("No space left on device");
  await find("tokens");
  expect(revealed()).toEqual(["Token usage"]);

  const page = el.querySelector<HTMLElement>(".settings-scroll")!;
  page.scrollTop = 360;
  await press("Rescan");
  expect(storage()).not.toContain("No space left on device");
  expect(page.scrollTop).toBe(360);
  await engineBack();
  expect(revealed()).toEqual(["Token usage"]);
});

it("shows imported preferences immediately in General and refreshes them again after undo", async () => {
  const name = "talkingToYou";
  vi.spyOn(desktop, "pickFile").mockResolvedValue("/settings.scarlet-kit");
  vi.spyOn(api, "inspectKit").mockResolvedValue({
    name: "Writing", digest: "one", items: [], missingFonts: [],
    preferences: [{ key: name, mine: "", theirs: "Short sentences.", selected: true }],
  });
  const show = (talkingToYou: string) => vi.mocked(api.settings).mockResolvedValue({ settings: { ...settings, talkingToYou }, transcriptionAvailable: true });
  vi.spyOn(api, "importKit").mockImplementation(async () => {
    show("Short sentences.");
    return { added: 0, updated: 1 };
  });
  vi.spyOn(api, "kitHistory").mockResolvedValue({ imports: [{
    id: "one", name: "Writing", createdAt: "2026-12-04T18:00:00Z",
    items: [{ id: "setting", kind: "preference", name, action: "updated", state: "available" }],
  }] });
  vi.spyOn(api, "undoKitImport").mockImplementation(async () => {
    show("");
    return { imports: [] };
  });
  await open();
  const field = el.querySelector<HTMLTextAreaElement>(".talking-to-you-field")!;
  await press("Import…");
  await press("Import");
  expect(field.value).toBe("Short sentences.");
  await press("Import history");
  await press("Select all");
  await press("Undo selected…");
  await press("Undo changes");
  expect(field.value).toBe("");
});

it("shows the update download in Settings", async () => {
  const updateStatus = await import("../lib/updateStatus");
  const building = { revision: "1.5.0", done: 0.19, step: 0, stepStarted: 0, stepSeconds: 0 };
  vi.spyOn(updateStatus, "useUpdateStatus").mockReturnValue({ ready: null, building, source: "release" });
  await open();
  await act(async () => { el.querySelector<HTMLButtonElement>(".page-heading button.update-trigger")!.dispatchEvent(new PointerEvent("pointerover", { bubbles: true, pointerType: "mouse" })); });
  expectDownloadMenu(19);
});

it("marks Updates in the sidebar and hides the header shortcut on its destination", async () => {
  const updateStatus = await import("../lib/updateStatus");
  vi.spyOn(updateStatus, "useUpdateStatus").mockReturnValue({ ready: "1.5.0", building: null, source: "release" });
  vi.spyOn(desktop, "updateChangelog").mockResolvedValue("");
  await open();
  const headerPill = () => el.querySelector<HTMLButtonElement>(".page-heading button.update-trigger");
  expect(headerPill()?.textContent).toBe("Update Scarlet");
  expect(headerPill()?.classList.contains("is-ready")).toBe(true);
  const updatesLink = [...el.querySelectorAll(".settings-nav a")].find(a => a.textContent === "Updates")!;
  expect(updatesLink.querySelector(".settings-nav-dot.is-ok")).not.toBeNull();
  expect(updatesLink.getAttribute("title")).toBe("Scarlet v1.5.0 is ready to install");
  await act(async () => headerPill()!.click());
  await act(async () => document.querySelector<HTMLAnchorElement>('[role="menu"] a[href="/settings#updates"]')!.click());
  expect(updatesLink.getAttribute("aria-current")).toBe("page");
  expect(headerPill()).toBeNull();
  expect(el.querySelector(".computer-updates")?.textContent).toContain("→ v1.5.0");
});

const settingsSearch = () => el.querySelector<HTMLInputElement>('input[aria-label="Search settings"]')!;
const results = () => [...el.querySelectorAll<HTMLElement>('.settings-sidebar [role="option"]')];
const searchKey = (key: string, options?: KeyboardEventInit) => act(async () => {
  settingsSearch().dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...options }));
});

it.each([["Scarlet updates", ".settings-section-title"], ["release notes", ".about-changelog"]])(
  "finds %s on the Updates page", async (query, selector) => {
    await open("/settings#about");
    await typeInto(settingsSearch(), query);
    expect(results()).toHaveLength(1);
    await searchKey("Enter");
    expect(el.querySelector(".settings-section-title")?.textContent).toBe("Updates");
    expect(el.querySelector(selector)?.hasAttribute("data-settings-match")).toBe(true);
  },
);

it("lists Linked computers once and finds it by service name", async () => {
  linked.available = true;
  await open();
  for (const term of ["linked computers", "tailscale"]) {
    await typeInto(settingsSearch(), term);
    expect(results().filter(row => row.textContent === "Linked computers")).toHaveLength(1);
  }
});

it("lists Providers once and finds it by old name or provider name", async () => {
  vi.stubGlobal("__TAURI_INTERNALS__", {});
  vi.spyOn(desktop, "onHostStatus").mockResolvedValue(() => {});
  vi.spyOn(desktop, "hostStatus").mockResolvedValue({
    hostId: "local", agents: [], running: [], connected: true, name: "Studio",
    error: null, mcpCommand: null, configured: true,
  });
  vi.spyOn(desktop, "providerSettings").mockResolvedValue({
    opencode: { disabled: false },
    ollama: { url: null, disabled: false },
    lmstudio: { url: null, disabled: false },
    openrouter: { hasKey: false, keyFromEnv: false, disabled: false },
    custom: { url: null, urlFromEnv: false, hasKey: false, keyFromEnv: false, disabled: false },
  });
  await open();
  for (const term of ["providers", "accounts", "claude"]) {
    await typeInto(settingsSearch(), term);
    expect(results().filter(row => row.textContent === "Providers")).toHaveLength(1);
  }
  await searchKey("Enter");
  expect(el.querySelector(".settings-section-title")?.textContent).toBe("Providers");
});

it("no longer lists the removed Review row in Models search", async () => {
  await open();
  await typeInto(settingsSearch(), "models review");
  expect(results().some(row => row.textContent === "ReviewModels")).toBe(false);
});

it("searches across sections without leaving the open page, then reveals the selected setting as it loads", async () => {
  await open();
  await searchKey("f", { metaKey: true });
  expect(document.activeElement).toBe(settingsSearch());
  await typeInto(settingsSearch(), "live dictation");
  expect(results().map(row => row.textContent)).toEqual(["Speech transcriptionMedia"]);
  await typeInto(settingsSearch(), "  TRANSCRIPtion  ");
  expect(results().map(row => row.textContent)).toEqual(["Speech transcriptionMedia", "Transcription languageAdvanced"]);
  expect(el.querySelector(".settings-section-title")?.textContent).toBe("General");
  expect(el.querySelector("#tr-lang")).toBeNull();
  await searchKey("ArrowDown");
  expect(settingsSearch().getAttribute("aria-activedescendant")).toBe(results()[1]!.id);
  await searchKey("Enter", { isComposing: true });
  expect(el.querySelector(".settings-section-title")?.textContent).toBe("General");
  const reveal = vi.spyOn(HTMLElement.prototype, "scrollIntoView");
  await searchKey("Enter");
  expect(el.querySelector('a[aria-current="page"]')?.textContent).toBe("Advanced");
  expect(settingsSearch().value).toBe("");
  await vi.waitFor(() => expect(el.querySelector("[data-settings-match]")?.contains(languageSelect())).toBe(true));
  expect(reveal.mock.instances).toContain(document.activeElement);
});

it("finds interface zoom under General and resizes only this computer's window", async () => {
  const zoom = vi.spyOn(desktop, "setInterfaceZoom").mockResolvedValue();
  const save = vi.spyOn(api, "updateSettings");
  await open("/settings#advanced");
  await typeInto(settingsSearch(), "text size");
  expect(results().map(row => row.textContent)).toEqual(["Interface zoomGeneral"]);
  await searchKey("Enter");
  const control = el.querySelector<HTMLElement>('[aria-labelledby="interface-zoom-heading"]')!;
  expect(control.hasAttribute("data-settings-match")).toBe(true);
  const button = (label: string) => control.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;
  const value = () => control.querySelector("output")?.textContent;
  const reset = button("Reset interface zoom");
  expect(reset.disabled).toBe(true);
  try {
    await act(async () => button("Zoom interface in").click());
    expect(value()).toBe("110%");
    await act(async () => button("Zoom interface out").click());
    await act(async () => button("Zoom interface out").click());
    expect(value()).toBe("90%");
    expect(reset.disabled).toBe(false);
    await act(async () => reset.click());
    expect(value()).toBe("100%");
    expect(zoom.mock.calls).toEqual([[1.1], [1], [0.9], [1]]);
    expect(save).not.toHaveBeenCalled();
  } finally {
    localStorage.removeItem("scarlet.interfaceZoom");
    document.documentElement.style.removeProperty("--interface-zoom");
  }
});

it("finds the review bar under General and changes the asset color on this computer", async () => {
  const save = vi.spyOn(api, "updateSettings");
  await open("/settings#advanced");
  await typeInto(settingsSearch(), "asset color");
  expect(results().map(row => row.textContent)).toEqual(["Review barGeneral"]);
  await typeInto(settingsSearch(), "scrub timeline");
  expect(results().map(row => row.textContent)).toContain("Review barGeneral");
  await searchKey("Enter");
  const toggle = el.querySelector<HTMLButtonElement>('[role="switch"][aria-label="Show review bar"]')!;
  expect(el.querySelector("[data-settings-match]")?.contains(toggle)).toBe(true);
  expect(toggle.getAttribute("aria-checked")).toBe("false");
  expect(el.querySelector("#review-bar-asset-color")).toBeNull();
  try {
    await act(async () => toggle.click());
    const picker = el.querySelector<HTMLButtonElement>("#review-bar-asset-color")!;
    expect(picker.textContent).toBe("Gray");
    await selectOption(picker, "Sage");
    expect(useUiStore.getState().reviewBarAssetColor).toBe("#89d2aa");
    await selectOption(picker, "Sky");
    expect(picker.textContent).toBe("Sky");
    expect(useUiStore.getState().reviewBarAssetColor).toBe("#8ab8ed");
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    await act(async () => toggle.click());
    expect(useUiStore.getState().showReviewBar).toBe(false);
    expect(el.querySelector("#review-bar-asset-color")).toBeNull();
    await act(async () => toggle.click());
    expect(useUiStore.getState().showReviewBar).toBe(true);
    expect(el.querySelector("#review-bar-asset-color")?.textContent).toBe("Sky");
    expect(save).not.toHaveBeenCalled();
  } finally {
    localStorage.removeItem("scarlet.reviewBarAssetColor");
    localStorage.removeItem("scarlet.showReviewBar");
  }
});

it("finds Image generation by the name of the built-in generator", async () => {
  await open();
  await typeInto(settingsSearch(), "nano banana");
  expect(results().map(row => row.textContent)).toEqual(["Image generationModels"]);
});

it("goes to the search field with Ctrl+F on a keyboard that types another alphabet", async () => {
  await open();
  await searchKey("а", { code: "KeyF", ctrlKey: true });
  expect(document.activeElement).toBe(settingsSearch());
});

it("clears unsuccessful searches with Escape or the clear button and restores the same page", async () => {
  await open("/settings#media");
  const original = transcribeWith();
  await searchKey("f", { ctrlKey: true });
  await typeInto(settingsSearch(), "nothing matches this");
  expect(el.querySelector(".settings-sidebar [role=status]")?.textContent).toBe("No settings found");
  await esc();
  expect(settingsSearch().value).toBe("");
  expect(el.querySelector('a[aria-current="page"]')?.textContent).toBe("Media");
  await typeInto(settingsSearch(), "  GPU advanced");
  expect(results()[0]?.textContent).toBe("Hardware accelerationAdvanced");
  await act(async () => el.querySelector<HTMLButtonElement>('button[aria-label="Clear search"]')!.click());
  expect(settingsSearch().value).toBe("");
  expect(document.activeElement).toBe(settingsSearch());
  expect(transcribeWith()).toBe(original);
  await typeInto(settingsSearch(), "Spanish");
  expect(results()[0]?.textContent).toBe("Transcription languageAdvanced");
  el.querySelector<HTMLButtonElement>('button[aria-label="Clear search"]')!.focus();
  await esc();
  expect(document.activeElement).toBe(settingsSearch());
  expect(settingsSearch().value).toBe("");
});

it("finds Google Drive in Connectors without requiring linked computers", async () => {
  await open();
  await typeInto(settingsSearch(), "google drive");
  expect(results().map(row => row.textContent)).toEqual(["Google DriveConnectors"]);
  await searchKey("Enter");
  expect(el.querySelector('a[aria-current="page"]')?.textContent).toBe("Connectors");
  await vi.waitFor(() => expect(el.querySelector("[data-settings-match]")?.getAttribute("aria-label")).toBe("Google Drive"));
  await typeInto(settingsSearch(), "google photos");
  expect(results().map(row => row.textContent)).toEqual(["Google PhotosConnectors"]);
  await act(async () => results()[0]!.click());
  await vi.waitFor(() => expect(el.querySelector("[data-settings-match]")?.getAttribute("aria-label")).toBe("Google Photos"));
});

it.each(["current", "library", "linked"])("opens Google Photos once for the selected local project from %s Settings", async place => {
  const pickerUri = "https://photos.google.com/picker/one";
  const projects = Object.values(buildDb().summaries).slice(0, 2);
  const [first, second] = projects;
  const chosen = place === "current" ? first! : second!;
  const requests: string[] = [];
  vi.spyOn(client, "loggedFetch").mockImplementation(async (url) => {
    const path = new URL(String(url), "https://local.test").pathname;
    requests.push(path);
    const data = path.endsWith("/status") ? { configured: true, connected: path.includes("/google-photos/") }
      : { sessionId: "one", pickerUri, pollAfterMs: 1000 };
    return new Response(JSON.stringify(data));
  });
  vi.spyOn(client.localApi(), "projects").mockResolvedValue({ projects });
  vi.spyOn(desktop, "openUrl").mockResolvedValue(undefined);
  if (place !== "library") useUiStore.setState({ settingsReturnTo: `/p/${first!.id}${place === "linked" ? "?device=11111111-1111-4111-8111-111111111111" : ""}` });
  await open("/settings#connectors");
  const card = el.querySelector('[aria-label="Google Photos"]')!;
  const choose = [...card.querySelectorAll("button")].find(button => button.textContent === "Choose from Google Photos")!;
  const selector = card.querySelector<HTMLElement>('[role="combobox"]');
  if (place === "current") {
    expect(selector).toBeNull();
    expect(card.textContent).toContain(chosen.name);
  } else {
    expect(choose.disabled).toBe(true);
    await selectOption(selector!, chosen.name);
  }
  expect(desktop.openUrl).not.toHaveBeenCalled();
  await act(async () => choose.click());
  expect(desktop.openUrl).toHaveBeenCalledExactlyOnceWith(pickerUri);
  expect(requests.filter(path => path.endsWith("/picker"))).toEqual([expect.stringContaining(`/google-photos/projects/${chosen.id}/picker`)]);
  expect(requests.some(path => path.endsWith("/import"))).toBe(false);
});

it.each(["save configuration", "model configurations", "task model presets", "built-in", "custom tasks"])("finds Task models by %s", async query => {
  await open();
  await typeInto(settingsSearch(), query);
  expect(results().map(row => row.textContent)).toContain("Task modelsModels");
  await searchKey("Enter");
  await vi.waitFor(() => expect(el.querySelector("[data-settings-match]")?.contains(el.querySelector("#task-models-heading"))).toBe(true));
});

it("places the preset button and only sync warnings beside the Models heading", async () => {
  const peer = { id: "22222222-2222-4222-8222-222222222222", name: "Mac Studio", state: "offline" as const };
  linked.view = {
    state: "on",
    account: "you@gmail.com",
    device: { id: "11111111-1111-4111-8111-111111111111", name: "MacBook Pro" },
    peers: [{ id: peer.id, name: peer.name, online: false, projects: 0 }],
    librarySync: {
      state: "offline",
      kinds: { style: "offline", skill: "offline", transition: "offline", lut: "offline" },
      syncing: false,
      peers: [],
      taskModelSync: { revision: "r1", peers: [peer] },
    },
  } as unknown as LinkedDevicesView;
  await open("/settings#models");
  expect(el.querySelector(".page-heading .task-preset-trigger")?.textContent?.trim()).toBe("Save preset…");
  expect(el.querySelector(".task-models-head")).toBeNull();
  expect(el.querySelector(".page-heading .sync-status")).toBeNull();

  await act(async () => root.unmount());
  root = createRoot(el);
  linked.view = {
    ...linked.view,
    librarySync: { ...linked.view.librarySync!, taskModelSync: { revision: "r1", peers: [{ ...peer, state: "out_of_sync" }] } },
  };
  await open("/settings#models");
  expect(el.querySelector(".page-heading .sync-status")?.textContent).toBe("Task models out of sync");
});

it("finds the YouTube connection in Connectors and highlights its card", async () => {
  await open("/settings#models");
  await typeInto(settingsSearch(), "youtube");
  expect(results().map(row => row.textContent)).toEqual(["YouTubeConnectors"]);
  await searchKey("Enter");
  expect(el.querySelector('a[aria-current="page"]')?.textContent).toBe("Connectors");
  await vi.waitFor(() => expect(el.querySelector("[data-settings-match]")?.id).toBe("youtube-settings"));
});

it("honors hidden sections and still finds the setting that enables Learn", async () => {
  await open();
  await typeInto(settingsSearch(), "tailscale");
  expect(results()).toHaveLength(0);
  await typeInto(settingsSearch(), "grid");
  expect(results().map(row => row.textContent)).toContain("Alpha featuresAdvanced");
  await typeInto(settingsSearch(), "learn");
  expect(results().map(row => row.textContent)).toEqual(["LearningsGeneral", "Alpha featuresAdvanced"]);
  await act(async () => useUiStore.getState().setAlphaFeatures({ learnFromVideos: true }));
  expect(results()[0]?.textContent).toBe("Learn");
});

it("shows a shortcut even if the previous shortcut filter hid it", async () => {
  await open("/settings#shortcuts");
  await typeInto(el.querySelector<HTMLInputElement>('[aria-label="Filter shortcuts"]')!, "rewind");
  expect(el.querySelector('[data-shortcut-id="chatSend"]')).toBeNull();
  await typeInto(settingsSearch(), "send message");
  await act(async () => results()[0]!.click());
  await vi.waitFor(() => expect(el.querySelector("[data-settings-match]")?.getAttribute("data-shortcut-id")).toBe("chatSend"));
});

it("asks before leaving unsaved settings for a search result and keeps the draft on Stay", async () => {
  vi.mocked(api.settings).mockResolvedValue({ settings: customLocalSettings, transcriptionAvailable: true });
  await open("/settings#advanced");
  const field = el.querySelector<HTMLInputElement>("#tr-modelpath")!;
  await typeInto(field, "/unsaved.bin");
  await typeInto(settingsSearch(), "privacy");
  await act(async () => results()[0]!.click());
  expect(asking()).toContain("Save your settings?");
  await press("Stay");
  expect(field.value).toBe("/unsaved.bin");
  expect(settingsSearch().value).toBe("privacy");
  await searchKey("Enter");
  await press("Discard changes");
  expect(el.querySelector("[data-settings-match]")?.contains(el.querySelector("#telemetry-heading"))).toBe(true);
  expect(settingsSearch().value).toBe("");
});

it.each([
  ["/settings", ".talking-to-you-field", "Keep it brief.", { talkingToYou: "Keep it brief." }],
  ["/settings#models", ".task-model-name", "Captions", { taskModels: [expect.objectContaining({ name: "Captions" })] }],
  ["/settings#models", ".task-model-description", "New titles", { taskModels: [expect.objectContaining({ description: "New titles" })] }],
  ["/settings#media", 'input[placeholder^="Names and terms"]', "Scarlet, Kubernetes",
    { transcription: expect.objectContaining({ elevenLabs: { keyterms: ["Scarlet", "Kubernetes"] } }) }],
] as const)("commits a focused %s %s on quit and waits for the save", async (path, selector, words, patch) => {
  // Spelling hints show once ElevenLabs is chosen and connected.
  vi.mocked(api.settings).mockResolvedValue({
    settings: { ...settings, transcription: { ...settings.transcription, provider: "elevenlabs" } },
    elevenLabsTranscription: { models: [], canSignIn: true, connection: "browser" },
  });
  let finish!: () => void;
  const save = vi.spyOn(api, "updateSettings").mockImplementation(change => new Promise(resolve => {
    finish = () => resolve({ settings: { ...settings, ...change } });
  }));
  await open(path);
  const field = el.querySelector<HTMLInputElement | HTMLTextAreaElement>(selector)!;
  await act(async () => field.focus());
  await typeInto(field, words);
  expect(save).not.toHaveBeenCalled();
  await act(async () => { expect(flushSaves(true)).toBe("saving"); });
  expect(save).toHaveBeenCalledExactlyOnceWith(patch);
  expect(flushSaves(false)).toBe("saving");
  await act(async () => {
    finish();
    await new Promise(resolve => setTimeout(resolve));
    // The window can ask again before the page shows what was saved.
    expect(flushSaves(false)).toBe("ready");
  });
  expect(save).toHaveBeenCalledTimes(1);
});

it("keeps the window open with the editor's words when a quit-time save fails", async () => {
  vi.spyOn(api, "updateSettings").mockRejectedValueOnce(new Error("Offline"));
  await open();
  const field = el.querySelector<HTMLTextAreaElement>(".talking-to-you-field")!;
  await act(async () => field.focus());
  await typeInto(field, "Keep it brief.");
  await act(async () => { expect(flushSaves(true)).toBe("saving"); });
  expect(flushSaves(false)).toBe("failed");
  expect(field.value).toBe("Keep it brief.");
  expect(el.textContent).toContain("Offline");
});

it("opens a different section at the top, without carrying the old section’s scroll", async () => {
  await open("/settings#shortcuts");
  el.querySelector<HTMLElement>(".settings-scroll")!.scrollTop = 360;
  await press("General");
  expect(el.querySelector<HTMLElement>(".settings-scroll")!.scrollTop).toBe(0);
});

it("shows all the cards together when revisiting settings while a refresh is still on its way", async () => {
  await open("/settings");
  await press("Shortcuts");
  let finish!: () => void;
  const pending = new Promise<{ settings: ServerSettings }>(resolve => { finish = () => resolve({ settings }); });
  vi.mocked(api.settings).mockReturnValue(pending);
  vi.spyOn(api, "videoFolders").mockResolvedValue({
    defaultFolder: { path: "/Movies", name: "Movies", exists: true }, standardFolders: [], customFolders: [],
  });
  await press("General");
  expect(el.querySelector("#talking-to-you-heading")?.textContent).toBe("Talking to you");
  expect(el.querySelector("#review-bar-heading")?.textContent).toBe("Review bar");
  await press("Media");
  expect(transcribeWith()).not.toBeNull();
  expect(el.textContent).toContain("Imported footage");
  expect(el.textContent).toContain("Video folders");
  await press("Models");
  expect(el.querySelector("#task-models-heading")).not.toBeNull();
  await press("Advanced");
  expect(languageSelect()).not.toBeNull();
  await act(async () => finish());
});
