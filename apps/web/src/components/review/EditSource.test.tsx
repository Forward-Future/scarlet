// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { makeMediaClip, makeTrack, MediaAsset, Timeline, type Track } from "@scarlet/timeline";
import { desktop } from "../../lib/desktop";
import { editSounds, SourceRow } from "./EditSource";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const file = (id: string, source?: MediaAsset["source"]) => MediaAsset.parse({ id, kind: "audio", name: `${id}.mp3`, path: `${id}.mp3`, duration: 60, source });
const whoosh = file("whoosh", { url: "https://sounds.example/60026/", capturedAt: "2026-12-18T12:00:00.000Z", license: "CC0" });
const music = file("music", { url: "https://sounds.example/510948/", license: "CC BY 4.0" });
const mine = file("mine");
const media = [whoosh, music, mine];
const clip = (id: string, mediaId: string, timelineIn: number, label?: string) => makeMediaClip(mediaId, 0, 1, timelineIn, { id, ...(label && { label }) });
const track = (id: string, kind: Track["kind"], clips: Track["clips"]) => ({ ...makeTrack(kind, id, id), clips });
const timeline = Timeline.parse({ projectId: "prj_1", version: "ver_1", fps: 30, width: 1920, height: 1080, tracks: [
  track("v1", "video", [clip("camera", "mine", 0)]),
  track("a1", "audio", [clip("w1", "whoosh", 5, "Soft whoosh"), clip("w2", "whoosh", 9), clip("own", "mine", 12)]),
  track("a2", "audio", [clip("bed", "music", 0)]),
] });
const names = (kind: Parameters<typeof editSounds>[0], clips: string[], added: string[]) => editSounds(kind, clips, new Set(added), timeline, media).map(s => [s.file.id, s.name]);

it("finds the sounds from the web an edit put in, once each and in the order they play", () => {
  expect(names({ kind: "audio" }, ["w2", "w1", "bed", "own"], ["w1", "w2", "bed", "own"])).toEqual([["music", "music.mp3"], ["whoosh", "Soft whoosh"]]);
  // A sound placed with a graphic is the graphic's edit too; music a cut only moved along isn't the cut's.
  expect(names({ kind: "graphic" }, ["w1"], ["w1"])).toEqual([["whoosh", "Soft whoosh"]]);
  expect(names({ kind: "cut" }, ["camera", "bed"], [])).toEqual([]);
  expect(names({ kind: "dip" }, ["bed"], [])).toEqual([["music", "music.mp3"]]);
  // The editor's own sound, and music the edit left alone, say nothing.
  expect(names({ kind: "audio" }, ["own"], ["own"])).toEqual([]);
});

it("gives a sound's page, the day it was downloaded and its license, and its name beside others", async () => {
  const openUrl = vi.spyOn(desktop, "openUrl").mockResolvedValue(undefined);
  const container = document.createElement("div"), root = createRoot(container);
  await act(async () => root.render(<SourceRow sources={[{ file: whoosh, name: "Soft whoosh" }]} />));
  expect(container.textContent).toBe("https://sounds.example/60026/Downloaded Dec 18, 2026. License: CC0.");
  await act(async () => container.querySelector("button")!.click());
  expect(openUrl).toHaveBeenCalledWith("https://sounds.example/60026/");
  await act(async () => root.render(<SourceRow sources={[{ file: whoosh, name: "Soft whoosh" }, { file: music, name: "Calm piano" }]} />));
  expect([...container.querySelectorAll(".edit-source")].map(line => line.textContent)).toEqual([
    "Soft whooshhttps://sounds.example/60026/Downloaded Dec 18, 2026. License: CC0.", "Calm pianohttps://sounds.example/510948/License: CC BY 4.0."]);
  await act(async () => root.unmount());
});
