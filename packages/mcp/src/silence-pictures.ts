/**
 * What the picture does through each silence of a dialogue page, for every video the edit shows there. The engine reads
 * it from the footage, which on a busy or slower computer outlasts the page's call, so a reading that isn't back in time
 * comes with a later page. Before it did, two passes over a 27-minute screen recording read all 96 of their silences as
 * still being measured, and never heard what the screen did through any of them (2026-12-15).
 */
import { ScarletApiError, type ScarletClient } from "@scarlet/shared";
import type { MediaAsset, Timeline } from "@scarlet/timeline";
import type { SessionErrorHelpers } from "./media-state.js";
import { pictureReading, pictureWindows, type Silence } from "./silences.js";
import { raceTimeout } from "./tool-result.js";

type Windows = ReturnType<typeof pictureWindows>;
/** What the pictures did, "measuring" until that is back, or "unread" where a silence given as measuring turned out not to be measurable. */
type Picture = Array<ReturnType<typeof pictureReading>> | "measuring" | "unread";
interface Late { mediaId: string; start: number; end: number }
interface Arrived { start: number; end: number; picture: Picture }

export function createSilencePictures({ client, projectId, errors: { unavailableOnce, withoutOnce } }:
  { client: ScarletClient; projectId: string; errors: SessionErrorHelpers }) {
  /** Measurements under way or done, by the windows asked, so a page read again collects them. */
  const jobs = new Map<string, Promise<Picture | undefined>>();
  /** How often the engine failed at one, which it can while it is busy. */
  const failures = new Map<string, number>();
  /** Silences a page gave as "measuring", until a later page carries their pictures. */
  const late = new Map<string, Late>();
  let playing: { tl: Timeline | null; media: MediaAsset[]; at: number } | undefined;

  // The edit as it stands says which pictures play with a recording. Read it apart from the version the agent last
  // looked at, which its own edits are proposed against.
  async function edit() {
    if (!playing || Date.now() - playing.at > 30_000) {
      const [tl, media] = await Promise.all([
        client.timeline(projectId, "head").then(r => r.timeline, (err: unknown) => {
          // A project with no edit yet shows no picture. That is not a failure.
          if (!(err instanceof ScarletApiError && err.status === 404)) unavailableOnce("failed to read the edit for the pictures through silences", err);
          return null;
        }),
        client.media(projectId).then(r => r.media, withoutOnce("failed to read the media for the pictures through silences", [] as MediaAsset[]))]);
      playing = { tl, media, at: Date.now() };
    }
    return playing;
  }

  /** One silence at a time: asked for together, a page's short ones waited for its longest. */
  function measure(windows: Windows) {
    const key = JSON.stringify(windows.map(w => [w.mediaId, w.from, w.to]));
    let job = jobs.get(key);
    if (!job) {
      job = client.pictureActivity(projectId, { windows: windows.map(({ mediaId, from, to }) => ({ mediaId, from, to })) })
        .then(r => r.windows.map((w, i) => pictureReading(w, windows[i]!.shift)), (err: unknown) => {
          const failed = (failures.get(key) ?? 0) + 1;
          failures.set(key, failed);
          // The connection gave up on a long measurement, or the engine was too busy for it. The engine keeps what it has
          // read, so a later page asks again.
          if (!(err instanceof ScarletApiError) || (err.status >= 500 && failed < 3)) {
            jobs.delete(key);
            return "measuring" as const;
          }
          // An engine without this measurement, or a source it can't decode, leaves the silence without a picture reading.
          unavailableOnce("failed to measure the pictures through silences", err);
          return undefined;
        });
      jobs.set(key, job);
    }
    return job;
  }

  /** The pictures the edit shows through a silence, its first minute at most. */
  const windowsOf = ({ tl, media }: { tl: Timeline; media: MediaAsset[] }, { mediaId, start, end }: Late) =>
    pictureWindows(tl, media, mediaId, { start, end: Math.min(end, start + 60) }).slice(0, 24);

  return {
    /** The picture through each stretch: "measuring" where it isn't back within `budgetMs`, nothing where no video shows. */
    async read(mediaId: string, stretches: Silence[], budgetMs: number): Promise<Array<Picture | undefined>> {
      if (!stretches.length) return [];
      const { tl, media } = await edit();
      if (!tl) return [];
      const until = Date.now() + budgetMs;
      return Promise.all(stretches.map(async s => {
        const windows = windowsOf({ tl, media }, { mediaId, start: s.start, end: s.end });
        if (!windows.length) return undefined;
        const picture = await raceTimeout(measure(windows), Math.max(0, until - Date.now()), "measuring" as const);
        const key = JSON.stringify([mediaId, s.start, s.end]);
        if (picture === "measuring") late.set(key, { mediaId, start: s.start, end: s.end });
        else late.delete(key);
        return picture;
      }));
    },
    /** The silences of a recording still waiting for their pictures. */
    waiting: (mediaId: string) => [...late].filter(([, s]) => s.mediaId === mediaId).map(([key]) => key),
    /**
     * The pictures of those silences that are back within `budgetMs`, each given once, in order, up to `room` characters
     * of them (one at least). The others keep waiting. The edit as it is now says which pictures those are: one that has
     * since cut the silence, or trimmed it, needs none.
     */
    async arrived(keys: string[], { budgetMs = 0, room = Infinity }: { budgetMs?: number; room?: number } = {}): Promise<Arrived[]> {
      if (!keys.length) return [];
      const { tl, media } = await edit();
      if (!tl) return [];
      const until = Date.now() + budgetMs;
      const read = await Promise.all(keys.map(async key => {
        const silence = late.get(key), windows = silence ? windowsOf({ tl, media }, silence) : [];
        if (!silence || !windows.length) { late.delete(key); return []; }
        const picture = await raceTimeout(measure(windows), Math.max(0, until - Date.now()), "measuring" as const);
        return picture === "measuring" ? [] : [{ key, start: silence.start, end: silence.end, picture: picture ?? "unread" as const }];
      }));
      const given: Arrived[] = [];
      let used = 0;
      for (const { key, ...silence } of read.flat().sort((a, b) => a.start - b.start)) {
        used += JSON.stringify(silence).length;
        if (given.length && used > room) break;
        late.delete(key);
        given.push(silence);
      }
      return given;
    },
  };
}
