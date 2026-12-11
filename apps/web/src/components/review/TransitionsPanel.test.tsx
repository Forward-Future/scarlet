// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SavedLut, TransitionPack } from "@scarlet/shared";
import { api } from "../../lib/client";
import { dropTargets } from "../../lib/dropTargets";
import { editDetail, editTransitionWord } from "../../lib/editDetail";
import { useLutsStore } from "../../stores/luts";
import { useProjectStore } from "../../stores/project";
import { useUiStore } from "../../stores/ui";
import { TransitionsPanel } from "./TransitionsPanel";

const pack: TransitionPack = {
  id: "txp_1",
  name: "Ink sweep",
  fileName: "ink_sweep.mov",
  path: "txp_1.mov",
  mode: "alpha",
  duration: 0.6,
  width: 1920,
  height: 1080,
  fps: 30,
  hasAlpha: true,
  size: 102400,
  createdAt: "2026-11-28T00:00:00Z",
};

describe("TransitionsPanel and clear transition labels", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    useUiStore.setState({ agentDraft: "", composerFocus: 0 });
    useProjectStore.setState({ current: null });
    useLutsStore.setState({ luts: [], status: "idle" });
    vi.spyOn(api, "luts").mockResolvedValue({ luts: [] });
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  const buttonByText = (pattern: RegExp) =>
    [...host.querySelectorAll<HTMLButtonElement>("button")].find(b => pattern.test(b.textContent ?? ""));

  it("keeps a stable first tile and shows a status for packs and LUTs still being read", async () => {
    let resolve!: (response: { packs: TransitionPack[] }) => void;
    let resolveLuts!: (response: { luts: SavedLut[] }) => void;
    vi.spyOn(api, "transitions").mockReturnValue(new Promise(done => { resolve = done; }));
    vi.mocked(api.luts).mockReturnValue(new Promise(done => { resolveLuts = done; }));
    await act(async () => root.render(<TransitionsPanel onClose={() => {}} />));
    const first = () => host.querySelector(".tx-tile .tx-name")?.textContent;
    const initial = first();
    await act(async () => buttonByText(/^Packs$/)!.click());
    expect(host.querySelector('.tx-body [role="status"]')).toBeTruthy();
    await act(async () => buttonByText(/^LUTs$/)!.click());
    expect(host.querySelector('.tx-body [role="status"]')).toBeTruthy();
    await act(async () => buttonByText(/^All$/)!.click());
    await act(async () => { resolveLuts({ luts: [] }); resolve({ packs: [pack] }); });
    expect(first()).toBe(initial);
    expect(host.textContent).toContain("Ink sweep");
  });

  it("lists all built-in transitions, filters categories, and inserts the chosen transition into chat", async () => {
    vi.spyOn(api, "transitions").mockResolvedValue({ packs: [pack] });
    vi.spyOn(api, "transitionPackMediaUrl").mockImplementation(id => `/api/transitions/${id}/media`);
    const onClose = vi.fn();

    await act(async () => {
      root.render(<TransitionsPanel onClose={onClose} />);
      await Promise.resolve();
    });

    expect(host.textContent).toContain("Ink sweep");
    expect(host.textContent).toContain("Whip pan");
    expect(host.textContent).toContain("Smooth zoom");
    expect(host.textContent).toContain("Film burn");
    expect(host.textContent).toContain("Diagonal wipe");

    // Filter to Light shows Light leak and Film burn, hides Whip pan.
    await act(async () => { buttonByText(/^Light$/)?.click(); });
    expect(host.textContent).toContain("Light leak");
    expect(host.textContent).toContain("Film burn");
    expect(host.textContent).not.toContain("Whip pan");

    // Clicking Film burn fills the composer draft, focuses it, and closes the popover.
    await act(async () => { buttonByText(/Film burn/)?.click(); });
    expect(useUiStore.getState().agentDraft).toBe("Add a film burn transition");
    expect(useUiStore.getState().composerFocus).toBeGreaterThan(0);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("imports a LUT beside the packs, shows it on the footage and names it in the message, and deletes it after asking", async () => {
    vi.spyOn(api, "transitions").mockResolvedValue({ packs: [] });
    const lut: SavedLut = { id: "lut_1", name: "Teal orange", fileName: "Teal_orange.cube", path: "lut_1.cube", createdAt: "2026-11-29T00:00:00Z" };
    const importSpy = vi.spyOn(api, "importLut").mockResolvedValue({ lut });
    const deleteSpy = vi.spyOn(api, "deleteLut").mockResolvedValue({});
    const onClose = vi.fn();
    await act(async () => { root.render(<TransitionsPanel onClose={onClose} />); await Promise.resolve(); });

    await act(async () => { buttonByText(/^LUTs$/)?.click(); });
    expect(host.textContent).toContain("No LUTs yet.");
    const input = host.querySelector<HTMLInputElement>('input[type="file"]')!;
    expect(input.accept).toContain(".cube");
    const file = new File(["LUT_3D_SIZE 2"], "Teal_orange.cube");
    await act(async () => {
      Object.defineProperty(input, "files", { value: [file], configurable: true });
      input.dispatchEvent(new Event("change", { bubbles: true }));
      await Promise.resolve();
    });
    expect(importSpy).toHaveBeenCalledWith(file);
    expect(buttonByText(/^LUTs 1$/)).toBeTruthy();
    expect(host.textContent).toContain("Teal orange");

    await act(async () => { buttonByText(/Teal orange/)?.click(); });
    expect(useUiStore.getState().agentDraft).toBe('Use the "Teal orange" LUT ');
    expect(onClose).toHaveBeenCalledTimes(1);

    await act(async () => { host.querySelector<HTMLButtonElement>('button[aria-label="Remove Teal orange"]')!.click(); await Promise.resolve(); });
    const dialog = () => document.querySelector<HTMLDialogElement>("dialog[open]");
    expect(dialog()?.textContent).toContain("Every project shares this LUT");
    const button = (name: string) => [...dialog()!.querySelectorAll("button")].find(b => b.textContent?.trim() === name)!;
    await act(async () => { button("Delete").dispatchEvent(new MouseEvent("pointerdown", { bubbles: true })); button("Delete").click(); await Promise.resolve(); await Promise.resolve(); });
    expect(deleteSpy).toHaveBeenCalledWith("lut_1");
    expect(host.textContent).not.toContain("Teal orange");
  });

  it("imports and deletes custom transition packs inside the popover", async () => {
    vi.spyOn(api, "transitions").mockResolvedValue({ packs: [] });
    vi.spyOn(api, "transitionPackMediaUrl").mockImplementation(id => `/api/transitions/${id}/media`);
    const importSpy = vi.spyOn(api, "importTransitionPack").mockResolvedValue({ pack });
    const deleteSpy = vi.spyOn(api, "deleteTransitionPack").mockResolvedValue({});

    await act(async () => {
      root.render(<TransitionsPanel onClose={() => {}} />);
      await Promise.resolve();
    });

    const input = host.querySelector<HTMLInputElement>('input[type="file"]')!;
    const file = new File([new Uint8Array([1, 2, 3])], "ink_sweep.mov", { type: "video/quicktime" });
    await act(async () => {
      Object.defineProperty(input, "files", { value: [file], configurable: true });
      input.dispatchEvent(new Event("change", { bubbles: true }));
      await Promise.resolve();
    });

    expect(importSpy).toHaveBeenCalledWith(file);
    expect(host.textContent).toContain("Ink sweep");

    const removeBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Remove Ink sweep"]')!;
    await act(async () => {
      removeBtn.click();
      await Promise.resolve();
    });
    // The × asks first: every project shares the pack. Cancel keeps it and the panel stays open.
    expect(deleteSpy).not.toHaveBeenCalled();
    const dialog = () => document.querySelector<HTMLDialogElement>("dialog[open]");
    expect(dialog()?.textContent).toContain("Delete “Ink sweep”?");
    const button = (name: string) => [...dialog()!.querySelectorAll("button")].find(b => b.textContent?.trim() === name)!;
    await act(async () => { button("Cancel").dispatchEvent(new MouseEvent("pointerdown", { bubbles: true })); button("Cancel").click(); await Promise.resolve(); });
    expect(dialog()).toBeNull();
    expect(deleteSpy).not.toHaveBeenCalled();
    expect(host.textContent).toContain("Ink sweep");
    await act(async () => { host.querySelector<HTMLButtonElement>('button[aria-label="Remove Ink sweep"]')!.click(); await Promise.resolve(); });
    await act(async () => { button("Delete").dispatchEvent(new MouseEvent("pointerdown", { bubbles: true })); button("Delete").click(); await Promise.resolve(); await Promise.resolve(); });
    expect(deleteSpy).toHaveBeenCalledWith("txp_1");
    expect(host.textContent).not.toContain("Ink sweep");
  });

  it("takes a file dropped on it in the desktop app as a pack, by where it is on disk", async () => {
    vi.spyOn(api, "transitions").mockResolvedValue({ packs: [] });
    vi.spyOn(api, "transitionPackMediaUrl").mockImplementation(id => `/api/transitions/${id}/media`);
    const importSpy = vi.spyOn(api, "importTransitionPack").mockResolvedValue({ pack });
    await act(async () => {
      root.render(<TransitionsPanel onClose={() => {}} />);
      await Promise.resolve();
    });
    // The desktop app gives a dropped file to the drop zone under the pointer: the panel is one.
    const panel = host.querySelector<HTMLElement>(".tx-panel")!;
    expect(panel.hasAttribute("data-file-drop")).toBe(true);
    await act(async () => { dropTargets.get(panel)!.drop(["/Users/me/Movies/ink_sweep.mov"]); await Promise.resolve(); });
    expect(importSpy).toHaveBeenCalledWith({ path: "/Users/me/Movies/ink_sweep.mov" });
    expect(host.textContent).toContain("Ink sweep");
  });

  it("lists each imported pack as it lands, and says why the one that failed didn't", async () => {
    vi.spyOn(api, "transitions").mockResolvedValue({ packs: [] });
    vi.spyOn(api, "transitionPackMediaUrl").mockImplementation(id => `/api/transitions/${id}/media`);
    const second: TransitionPack = { ...pack, id: "txp_2", name: "Glitch", fileName: "glitch.mov", path: "txp_2.mov" };
    const importSpy = vi.spyOn(api, "importTransitionPack")
      .mockResolvedValueOnce({ pack })
      .mockRejectedValueOnce(new Error("Scarlet couldn't read broken.mov"))
      .mockResolvedValueOnce({ pack: second });

    await act(async () => {
      root.render(<TransitionsPanel onClose={() => {}} />);
      await Promise.resolve();
    });

    const input = host.querySelector<HTMLInputElement>('input[type="file"]')!;
    const drop = async (files: File[]) => {
      await act(async () => {
        Object.defineProperty(input, "files", { value: files, configurable: true });
        input.dispatchEvent(new Event("change", { bubbles: true }));
        await new Promise(done => setTimeout(done));
      });
    };
    const good = new File([new Uint8Array([1])], "ink_sweep.mov", { type: "video/quicktime" });
    const broken = new File([new Uint8Array([2])], "broken.mov", { type: "video/quicktime" });
    await drop([good, broken]);

    // The first pack is saved on the engine, so it is listed although the second file failed.
    expect(importSpy).toHaveBeenCalledTimes(2);
    expect(host.querySelector('button[aria-label="Remove Ink sweep"]')).not.toBeNull();
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("Scarlet couldn't read broken.mov");
    expect(buttonByText(/^Import$/)?.disabled).toBe(false);

    // The next import that works adds to the list and clears the reason.
    await drop([new File([new Uint8Array([3])], "glitch.mov", { type: "video/quicktime" })]);
    expect(host.querySelector('[role="alert"]')).toBeNull();
    const names = [...host.querySelectorAll<HTMLButtonElement>('button[aria-label^="Remove "]')].map(b => b.getAttribute("aria-label"));
    expect(names).toEqual(["Remove Glitch", "Remove Ink sweep"]);
  });

  it("resolves specific transition names for rows, cards, and timeline badges", () => {
    const change = {
      ops: [
        { op: "updateClip", clipId: "c1", patch: { transitionIn: { type: "whip", duration: 0.3, direction: "left" } } },
        { op: "updateClip", clipId: "c2", patch: { transitionIn: { type: "pack", duration: 0.6, direction: "left", packId: "txp_1", packName: "Ink sweep", packMode: "alpha" } } },
      ],
    };
    const timeline = {
      version: "v1", parent: null, projectId: "p1", name: "Main", background: "#000000", markers: [],
      tracks: [{
        id: "v1", kind: "video" as const, name: "V1", muted: false, hidden: false,
        clips: [
          { id: "c1", kind: "media" as const, mediaId: "m1", sourceIn: 0, sourceOut: 10, timelineIn: 25, timelineOut: 35, speed: 1, volume: 1, opacity: 1, enabled: true, audioFadeIn: 0, audioFadeOut: 0, videoFadeIn: 0, videoFadeOut: 0, effects: [] },
          { id: "c2", kind: "media" as const, mediaId: "m1", sourceIn: 10, sourceOut: 20, timelineIn: 48, timelineOut: 58, speed: 1, volume: 1, opacity: 1, enabled: true, audioFadeIn: 0, audioFadeOut: 0, videoFadeIn: 0, videoFadeOut: 0, effects: [] },
        ],
      }],
    };
    expect(editTransitionWord({ kind: "transition", range: { start: 25, end: 25 } }, change, timeline)).toBe("Whip pan");
    expect(editDetail(change, { kind: "transition", range: { start: 25, end: 25 } }, { timeline, media: [] })).toBe("Whip pan left, 0.3 s");
    expect(editTransitionWord({ kind: "transition", range: { start: 48, end: 48 } }, change, timeline)).toBe("Ink sweep");
    expect(editDetail(change, { kind: "transition", range: { start: 48, end: 48 } }, { timeline, media: [] })).toBe("Ink sweep, 0.6 s");

    // Server-located transition edits pad `range` by ±1.5s for playback and carry the exact join in `at`.
    const locatedWhip = { changeId: "chg_1", spot: 0, label: "Whip cut", kind: "transition" as const, previous: [], range: { start: 23.5, end: 26.5 }, at: 25 };
    const locatedPack = { changeId: "chg_1", spot: 1, label: "Ink cut", kind: "transition" as const, previous: [], range: { start: 46.5, end: 49.5 }, at: 48 };
    expect(editTransitionWord(locatedWhip, change, timeline)).toBe("Whip pan");
    expect(editTransitionWord(locatedPack, change, timeline)).toBe("Ink sweep");
    expect(editDetail(change, locatedWhip, { timeline, media: [] })).toBe("Whip pan left, 0.3 s");
    expect(editDetail(change, locatedPack, { timeline, media: [] })).toBe("Ink sweep, 0.6 s");
  });
});
