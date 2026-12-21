import { describe, expect, it, vi } from "vitest";
import { ScarletApiError, type PictureActivityWindow, type ScarletClient } from "@scarlet/shared";
import { emptyTimeline, makeMediaClip, type MediaAsset } from "@scarlet/timeline";
import { createSessionErrorHelpers } from "./media-state.js";
import { createSilencePictures } from "./silence-pictures.js";
import type { Silence } from "./silences.js";

const silence = (start: number, end: number): Silence => ({ start, end, seconds: end - start, voiceSeconds: 0 });
const video = (id: string) => ({ id, kind: "video", duration: 300, fps: 30 }) as MediaAsset;

/** A camera with a screen recording that began 3 s before it, whose measurements finish when a test says so. `tl` is the edit as it stands. */
function engine() {
  const tl = emptyTimeline("prj_test");
  tl.tracks[0]!.clips = [makeMediaClip("screen", 3, 203, 0)];
  tl.tracks.push({ ...tl.tracks[0]!, id: "camera", clips: [makeMediaClip("camera", 0, 200, 0)] });
  const asked: Array<{ from: number; answer(): void; fail(err: unknown): void }> = [];
  const client = {
    timeline: async () => ({ timeline: tl }),
    media: async () => ({ media: [video("screen"), video("camera")] }),
    pictureActivity: (_: string, { windows }: { windows: Array<Pick<PictureActivityWindow, "mediaId" | "from" | "to">> }) =>
      new Promise((resolve, fail) => asked.push({ from: windows.at(-1)!.from, fail,
        answer: () => resolve({ windows: windows.map(w => ({ ...w, changedFrames: 4, frames: 90, largestArea: .5, typicalArea: .1, largestAt: w.from + 1, lastChangeAt: w.to - 1 })) }) })),
  } as unknown as ScarletClient;
  const pictures = createSilencePictures({ client, projectId: "prj_test", errors: createSessionErrorHelpers() });
  return { asked, pictures, tl, of: (from: number) => asked.filter(a => a.from === from) };
}
/** The screen's change is on its own clock, 3 s ahead: a reading gives it in the camera's seconds. */
const changed = (start: number, end: number) => ["screen", "camera"].map(mediaId =>
  expect.objectContaining({ mediaId, changedFrames: 4, largestAreaPct: 50, largestAt: start + 1, lastChangeAt: end - 1 }));

describe("the pictures through a page's silences", () => {
  it("gives the short ones with their page, and the one still being read with a later page, once", async () => {
    const { asked, pictures, of } = engine();
    const page = pictures.read("camera", [silence(2, 5), silence(10, 40)], 10_000);
    await vi.waitFor(() => expect(asked).toHaveLength(2));
    of(2)[0]!.answer();
    // The long one never comes back within the page's time.
    const short = await Promise.race([page, new Promise(r => setTimeout(r, 50, "waiting"))]);
    expect(short).toBe("waiting");
    const again = await pictures.read("camera", [silence(2, 5), silence(10, 40)], 20);
    expect(again).toEqual([changed(2, 5), "measuring"]);
    expect(asked).toHaveLength(2);

    const late = pictures.waiting("camera");
    expect(late).toHaveLength(1);
    expect(pictures.waiting("screen")).toEqual([]);
    expect(await pictures.arrived(late)).toEqual([]);
    of(10)[0]!.answer();
    await page;
    expect(pictures.waiting("camera")).toEqual([]);
  });

  it("holds the last page for the ones still on their way", async () => {
    const { pictures, of } = engine();
    expect(await pictures.read("camera", [silence(60, 64), silence(10, 40)], 0)).toEqual(["measuring", "measuring"]);
    const late = pictures.waiting("camera");
    of(10)[0]!.answer();
    expect(await pictures.arrived(late)).toEqual([{ start: 10, end: 40, picture: changed(10, 40) }]);
    setTimeout(() => of(60)[0]!.answer(), 40);
    expect(await pictures.arrived(late, { budgetMs: 10_000 })).toEqual([{ start: 60, end: 64, picture: changed(60, 64) }]);
    expect(await pictures.arrived(late, { budgetMs: 10_000 })).toEqual([]);
  });

  it("gives as many as there is room for, the earliest first, and keeps the rest for the next page", async () => {
    const { pictures, asked } = engine(), quiet = [10, 20, 30, 40].map(at => silence(at, at + 4));
    await pictures.read("camera", quiet, 0);
    asked.forEach(a => a.answer());
    const late = pictures.waiting("camera");
    const one = JSON.stringify({ start: 10, end: 14, picture: await pictures.read("camera", [silence(10, 14)], 1000).then(([p]) => p) }).length;
    expect((await pictures.arrived(late, { room: one * 2.5 })).map(s => s.start)).toEqual([20, 30]);
    expect(pictures.waiting("camera")).toHaveLength(1);
    // However little room there is, a page brings one.
    expect((await pictures.arrived(late, { room: 1 })).map(s => s.start)).toEqual([40]);
    expect(pictures.waiting("camera")).toEqual([]);
  });

  it("goes by the edit as it is by then: a silence it has cut needs none, and a screen placed since is read", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const { pictures, asked, tl } = engine(), screen = tl.tracks[0]!.clips.splice(0);
      await pictures.read("camera", [silence(10, 40), silence(60, 64)], 0);
      expect(asked).toHaveLength(2);
      const late = pictures.waiting("camera");
      asked.forEach(a => a.answer());
      // The screen goes in, and the camera's stretch from 55 to 100 comes out.
      tl.tracks[0]!.clips = screen;
      tl.tracks.at(-1)!.clips = [makeMediaClip("camera", 0, 55, 0), makeMediaClip("camera", 100, 200, 55)];
      vi.setSystemTime(Date.now() + 31_000);
      expect(await pictures.arrived(late)).toEqual([]);
      expect(pictures.waiting("camera")).toHaveLength(1);
      expect(asked).toHaveLength(3);
      asked[2]!.answer();
      await vi.waitFor(async () => expect(await pictures.arrived(late)).toEqual([{ start: 10, end: 40, picture: changed(10, 40) }]));
    } finally { vi.useRealTimers(); }
  });

  it("asks again when the connection gave up on a long one, and says so when the engine can't measure one", async () => {
    const { asked, pictures, of } = engine();
    await pictures.read("camera", [silence(10, 40), silence(60, 64)], 0);
    const late = pictures.waiting("camera");
    of(10)[0]!.fail(Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("Headers Timeout Error"), { code: "UND_ERR_HEADERS_TIMEOUT" }) }));
    of(60)[0]!.fail(new ScarletApiError(404, "not_found", "No such route"));
    const told: unknown[] = [];
    await vi.waitFor(async () => { told.push(...await pictures.arrived(late)); expect(of(10)).toHaveLength(2); });
    of(10)[1]!.answer();
    await vi.waitFor(async () => { told.push(...await pictures.arrived(late)); expect(told).toHaveLength(2); });
    expect(told).toEqual([{ start: 60, end: 64, picture: "unread" }, { start: 10, end: 40, picture: changed(10, 40) }]);
    expect(pictures.waiting("camera")).toEqual([]);
    expect(asked).toHaveLength(3);
  });

  it("asks a busy engine again, and gives up on one that keeps failing", async () => {
    const { pictures, of } = engine(), told: unknown[] = [];
    await pictures.read("camera", [silence(10, 40)], 0);
    const late = pictures.waiting("camera");
    for (const attempt of [1, 2, 3]) {
      await vi.waitFor(async () => { told.push(...await pictures.arrived(late)); expect(of(10)).toHaveLength(attempt); });
      of(10)[attempt - 1]!.fail(new ScarletApiError(503, "busy", "Busy"));
    }
    await vi.waitFor(async () => { told.push(...await pictures.arrived(late)); expect(told).toEqual([{ start: 10, end: 40, picture: "unread" }]); });
    expect(of(10)).toHaveLength(3);
  });
});
