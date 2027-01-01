// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SavedLut, TransitionPack } from "@scarlet/shared";
import * as client from "../../lib/client";
import { api } from "../../lib/client";
import { dropTargets } from "../../lib/dropTargets";
import { editDetail, editTransitionWord } from "../../lib/editDetail";
import * as linkedDevices from "../../lib/linkedDevices";
import { useLutsStore } from "../../stores/luts";
import { useProjectStore, type ProjectData } from "../../stores/project";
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

  it("says the packs couldn't be read, not that there are none, and lists them on Retry", async () => {
    vi.spyOn(api, "transitions").mockRejectedValueOnce(new Error("Couldn’t reach Scarlet’s engine.")).mockResolvedValue({ packs: [pack] });
    vi.spyOn(api, "transitionPackMediaUrl").mockImplementation(id => `/api/transitions/${id}/media`);
    await act(async () => root.render(<TransitionsPanel onClose={() => {}} />));
    await act(async () => buttonByText(/^Packs$/)!.click());
    const body = () => host.querySelector(".tx-body")!.textContent;
    expect(body()).toBe("Couldn’t load packs. Retry");
    await act(async () => buttonByText(/^Retry$/)!.click());
    expect(body()).toContain("Ink sweep");
    expect(host.querySelector('[role="alert"]')).toBeNull();
  });

  it("reads the LUTs again each time it opens, after an earlier read worked or failed", async () => {
    vi.spyOn(api, "transitions").mockResolvedValue({ packs: [] });
    const lut: SavedLut = { id: "lut_1", name: "Teal orange", fileName: "Teal_orange.cube", path: "lut_1.cube", createdAt: "2026-11-29T00:00:00Z" };
    vi.mocked(api.luts).mockResolvedValue({ luts: [lut] });
    for (const status of ["ready", "error"] as const) {
      useLutsStore.setState({ luts: [], status });
      await act(async () => root.render(<TransitionsPanel onClose={() => {}} />));
      expect(host.textContent).toContain("Teal orange");
      await act(async () => root.render(null));
    }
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

  it("imports and deletes a pack on this computer with a project on another one open", async () => {
    // The link to the project's computer only reads its packs. The two share them by themselves.
    const refused = () => Promise.reject(new Error("Do this on Mac Studio."));
    vi.spyOn(api, "importTransitionPack").mockImplementation(refused);
    vi.spyOn(api, "deleteTransitionPack").mockImplementation(refused);
    vi.spyOn(api, "transitions").mockResolvedValue({ packs: [] });
    vi.spyOn(api, "transitionPackMediaUrl").mockImplementation(id => `/api/transitions/${id}/media`);
    const here = { importTransitionPack: vi.fn().mockResolvedValue({ pack }), deleteTransitionPack: vi.fn().mockResolvedValue({}) };
    vi.spyOn(client, "localApi").mockReturnValue(here as unknown as ReturnType<typeof client.localApi>);
    await act(async () => { root.render(<TransitionsPanel onClose={() => {}} />); await Promise.resolve(); });

    await act(async () => { dropTargets.get(host.querySelector<HTMLElement>(".tx-panel")!)!.drop(["/Users/me/Movies/ink_sweep.mov"]); await Promise.resolve(); });
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(here.importTransitionPack).toHaveBeenCalledWith({ path: "/Users/me/Movies/ink_sweep.mov" });
    await act(async () => { host.querySelector<HTMLButtonElement>('button[aria-label="Remove Ink sweep"]')!.click(); await Promise.resolve(); });
    const remove = [...document.querySelectorAll<HTMLButtonElement>("dialog[open] button")].find(b => b.textContent?.trim() === "Delete")!;
    await act(async () => { remove.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true })); remove.click(); await Promise.resolve(); await Promise.resolve(); });
    expect(here.deleteTransitionPack).toHaveBeenCalledWith("txp_1");
    expect(host.textContent).not.toContain("Ink sweep");
  });

  /** The panel over a project on another computer, `show`n with the packs and LUTs the two still have to share. */
  function onStudio() {
    const studio = { id: "11111111-1111-4111-8111-111111111111", name: "Mac Studio" };
    vi.spyOn(client, "activeDevice", "get").mockReturnValue(studio.id);
    const refresh = vi.fn(), devices = vi.spyOn(linkedDevices, "useDeviceList");
    const show = (transition: string[] = [], lut: string[] = []) => act(async () => {
      const kinds = { style: "synced", skill: "synced", transition: transition.length ? "syncing" : "synced", lut: lut.length ? "syncing" : "synced" } as const;
      const state = transition.length || lut.length ? "syncing" : "synced";
      devices.mockReturnValue({ peers: [], refresh, error: "", view: { state: "on", device: { id: "here", name: "Laptop" }, peers: [{ ...studio, online: true }],
        librarySync: { state, kinds, syncing: state === "syncing", peers: [{ ...studio, state, kinds, pending: { style: [], skill: [], transition, lut } }] } } });
      root.render(<TransitionsPanel onClose={() => {}} />);
      await Promise.resolve();
    });
    return { refresh, show };
  }

  it("lists the packs again once the project's computer has what was imported and deleted here", async () => {
    const { show } = onStudio();
    const there = vi.spyOn(api, "transitions").mockResolvedValue({ packs: [{ ...pack, id: "txp_0", name: "Glitch" }] });
    await show(["txp_0", "txp_1"]);
    expect(host.textContent).toContain("Glitch");
    there.mockResolvedValue({ packs: [pack] });
    await show();
    expect(host.textContent).toContain("Ink sweep");
    expect(host.textContent).not.toContain("Glitch");
  });

  it("asks for the picture of a pack and a LUT imported here again once the project's computer has them", async () => {
    const { refresh, show } = onStudio();
    const lut: SavedLut = { id: "lut_1", name: "Teal orange", fileName: "Teal_orange.cube", path: "lut_1.cube", createdAt: "2026-11-29T00:00:00Z" };
    vi.spyOn(client, "localApi").mockReturnValue({ importTransitionPack: async () => ({ pack }), importLut: async () => ({ lut }) } as unknown as ReturnType<typeof client.localApi>);
    useProjectStore.setState({ current: { media: [{ id: "med_1", kind: "video", duration: 10 }] } as unknown as ProjectData });
    vi.spyOn(api, "transitions").mockResolvedValue({ packs: [] });
    await show();
    await act(async () => { dropTargets.get(host.querySelector<HTMLElement>(".tx-panel")!)!.drop(["/Users/me/ink_sweep.mov", "/Users/me/Teal_orange.cube"]); await new Promise(done => setTimeout(done)); });
    const video = () => host.querySelector('[data-tx="pack"] video'), still = () => host.querySelector('[data-tx="lut"] img');
    const early = [video(), still()];
    expect(early).not.toContain(null);
    await act(async () => { for (const picture of early) picture!.dispatchEvent(new Event("error")); });
    await show(["txp_1"], ["lut_1"]);
    // The LUT arrives first.
    await show(["txp_1"]);
    expect(still()).not.toBe(early[1]);
    expect(still()).not.toBeNull();
    vi.mocked(api.transitions).mockResolvedValue({ packs: [pack] });
    await show();
    expect(video()).not.toBe(early[0]);
    expect(video()).not.toBeNull();
    // The panel looked at the sync after each file, or it could have missed it.
    expect(refresh).toHaveBeenCalledTimes(2);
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

  it("imports the rest of a drop after the files it can't use, and names those with what is wrong", async () => {
    vi.spyOn(api, "transitions").mockResolvedValue({ packs: [] });
    vi.spyOn(api, "transitionPackMediaUrl").mockImplementation(id => `/api/transitions/${id}/media`);
    const refusal = "Choose a video file (.mov, .mp4, .webm, or .mkv) for a transition pack.", badLut = "This LUT has no size.";
    const asked: string[] = [];
    vi.spyOn(api, "importTransitionPack").mockImplementation(async file => {
      const { path } = file as { path: string };
      asked.push(path);
      if (!path.endsWith(".mov")) throw new Error(refusal);
      return { pack: { ...pack, id: path, name: path.slice(path.lastIndexOf("/") + 1, -".mov".length) } };
    });
    vi.spyOn(api, "importLut").mockRejectedValue(new Error(badLut));
    await act(async () => {
      root.render(<TransitionsPanel onClose={() => {}} />);
      await Promise.resolve();
    });
    const panel = host.querySelector<HTMLElement>(".tx-panel")!;
    const drop = (paths: string[]) => act(async () => { dropTargets.get(panel)!.drop(paths); await new Promise(done => setTimeout(done)); });
    const problem = () => host.querySelector('[role="alert"]')?.textContent;

    // A downloaded pack with its read-me, its license and a LUT that is empty among the videos.
    await drop(["/packs/Wipe.mov", "/packs/Read me.txt", "/packs/Look.cube", "C:\\packs\\License.txt", "/packs/Burn.mov"]);
    expect(asked).toEqual(["/packs/Wipe.mov", "/packs/Read me.txt", "C:\\packs\\License.txt", "/packs/Burn.mov"]);
    const names = [...host.querySelectorAll<HTMLButtonElement>('button[aria-label^="Remove "]')].map(b => b.getAttribute("aria-label"));
    expect(names).toEqual(["Remove Burn", "Remove Wipe"]);
    expect(problem()).toBe(`Read me.txt, License.txt: ${refusal} Look.cube: ${badLut}`);
    expect(buttonByText(/^Import$/)?.disabled).toBe(false);

    // A file dropped by itself is the one it is about.
    await drop(["/packs/Read me.txt"]);
    expect(problem()).toBe(refusal);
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
