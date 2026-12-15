/**
 * dialogue_check_repeats' reading of a version: the engine's repeat check, with whether recordings of the same event
 * stay in line and what the picture does, and the pairs it heard, which dialogue_apply_cuts removes by id.
 */
import { ScarletApiError, type RepeatEvidence, type ScarletClient, type Task } from "@scarlet/shared";
import { BRIEF_PICTURE_SECONDS, briefPictures, graphicEndsBeforeCut, graphicHoldsDuringReturn } from "./brief-pictures.js";
import { cameraMotions } from "./camera-motion.js";
import type { MediaSession } from "./media-session.js";
import type { SessionErrorHelpers } from "./media-state.js";
import { OFF_PICTURE_NEXT } from "./framing-report.js";
import { pictureFindings } from "./picture-check.js";
import type { PerceptionApi, ProposePipeline } from "./propose-pipeline.js";
import { returnFramings } from "./return-framing.js";
import { syncSummary, timelineSync, type PairSync } from "./timeline-sync.js";
import { syncRate } from "./audio-sync.js";

export interface DialogueRepeatCheckDeps {
  client: ScarletClient;
  projectId: string;
  taskId?: string;
  task?: Task;
  session: MediaSession;
  errors: SessionErrorHelpers;
  proposePipeline: ProposePipeline;
  getPerception(): PerceptionApi;
  /** The longest passage of the edit this run hears at once, when it hears at all: the check then lists the joins not heard. */
  listenSeconds?: number;
}

export function createDialogueRepeatCheck(deps: DialogueRepeatCheckDeps) {
  const { client, projectId, taskId, task, session, errors, proposePipeline, getPerception } = deps;
  const { getHeader, getProject, peekTimeline, readPrepared } = session;
  const { without } = errors;
  const { framedOn } = proposePipeline;

  let checkedVersion: string | undefined;
  const checkedRepeats = new Map<string, RepeatEvidence>();
  const syncChecks = new Map<string, Promise<{ pairs: Array<PairSync & { outOfLineCount?: number }>; summary?: string } | undefined>>();
  /** Whether recordings of the same event stay in line through this version: placements, then their sound at a few spots. */
  const syncLevels = new Map<string, Promise<number[]>>();
  function checkSync(version: string) {
    let job = syncChecks.get(version);
    if (!job) {
      job = (async () => {
        const [{ project }, timeline] = await Promise.all([getProject(), peekTimeline(version)]);
        // Each new version is checked again; the recordings' levels don't change, so they are read once.
        const levels = (mediaId: string, from: number, to: number) => {
          const key = `${mediaId}/${from}/${to}`;
          let read = syncLevels.get(key);
          if (!read) {
            read = readPrepared(mediaId, "waveform", () => client.waveform(mediaId, from, to, Math.round((to - from) * syncRate), true)).then(w => w.peaks);
            read.catch(() => syncLevels.delete(key));
            syncLevels.set(key, read);
          }
          return read;
        };
        const fps = project.settings.fps;
        const pairs = await timelineSync(timeline, project.media, fps, levels);
        if (!pairs.length) return undefined;
        const summary = syncSummary(pairs, new Map(project.media.map(m => [m.id, m.name])), fps);
        // A badly placed track can be out of line at every cut: the first 20 stretches say enough to fix it.
        return { pairs: pairs.map(p => p.outOfLine.length > 20 ? { ...p, outOfLine: p.outOfLine.slice(0, 20), outOfLineCount: p.outOfLine.length } : p), summary };
      })();
      // Only an answer is kept: a read that failed (a waveform still being prepared) is made again at the next check.
      const made = job;
      made.catch(() => { if (syncChecks.get(version) === made) syncChecks.delete(version); });
      syncChecks.set(version, job);
    }
    return job.catch(without("the sync check", undefined));
  }

  // The silence, piece, text-size, return-framing and brief-picture bars the model last asked the check for: the checks Scarlet runs after a save count by them too.
  let silencesAsked: number | undefined, piecesAsked: number | undefined, smallTextAsked: number | undefined, returnFramingAsked: number | undefined, picturesAsked: number | undefined;
  /**
   * What the picture does on a version, for the closing check: brief pictures, quick framing shifts or jump cuts after
   * returning from full-screen overlays, off-picture stretches, glides across screen changes, clipped text, content
   * under an inset, small unreadable text, and blank/loading screens.
   */
  const pictureChecks = new Map<string, Promise<{ version: string; findings: ReturnType<typeof pictureFindings>; unread?: string[] } | undefined>>();
  function checkPictures(version: string, smallTextUnder?: number, returnFramingUnder?: number, picturesUnder?: number) {
    const key = `${version}@${smallTextUnder ?? ""}@${returnFramingUnder ?? ""}@${picturesUnder ?? ""}`;
    let job = pictureChecks.get(key);
    if (!job) {
      job = (async () => {
        const [{ project }, tl] = await Promise.all([getProject(), peekTimeline(version)]);
        const [framed, cuts] = await Promise.all([framedOn(null, tl, smallTextUnder),
          getPerception().cutsOn(tl, project, { wait: 10 }).catch(without("where the recordings cut", undefined))]);
        const brief = briefPictures(tl, project.media, project.settings, picturesUnder ?? BRIEF_PICTURE_SECONDS, cuts?.cuts);
        const returns = returnFramings(tl, project.media, project.settings, { windowSeconds: returnFramingUnder, existingBrief: brief });
        const motions = cameraMotions(tl, project.media, project.settings);
        const graphicEnds = graphicEndsBeforeCut(tl, project.media, project.settings, brief);
        const graphicReturnHolds = graphicHoldsDuringReturn(tl, project.media, project.settings);
        const unread = [...new Set([...framed.unread, ...cuts?.unread ?? []])];
        return { version: tl.version, findings: pictureFindings(tl, brief, framed.framed, framed.words, returns, graphicEnds, graphicReturnHolds, motions), ...(unread.length && { unread }) };
      })();
      // "head" names a different version after each save: only a named one is kept, and only an answer, so a read
      // that failed or had unread screen perception is made again at the next check.
      const made = job;
      made.then(res => { if (res?.unread?.length && pictureChecks.get(key) === made) pictureChecks.delete(key); })
        .catch(() => { if (pictureChecks.get(key) === made) pictureChecks.delete(key); });
      if (version !== "head") pictureChecks.set(key, job);
    }
    return job.catch(without("what the picture does", undefined));
  }

  async function checkRepeats(version: string | undefined, keep?: Array<{ id: string; reason: string }>, offset?: number, asked?: number, piecesUnderAsked?: number, smallTextUnderAsked?: number, returnFramingUnderAsked?: number, picturesUnderAsked?: number) {
    if (asked !== undefined) silencesAsked = asked;
    if (piecesUnderAsked !== undefined) piecesAsked = piecesUnderAsked;
    if (smallTextUnderAsked !== undefined) smallTextAsked = smallTextUnderAsked;
    if (returnFramingUnderAsked !== undefined) returnFramingAsked = returnFramingUnderAsked;
    if (picturesUnderAsked !== undefined) picturesAsked = picturesUnderAsked;
    const silencesFrom = silencesAsked, piecesUnder = piecesAsked, smallTextUnder = smallTextAsked, returnFramingUnder = returnFramingAsked, picturesUnder = picturesAsked;
    if (!taskId) throw new Error("Check repeated dialogue from an editing task.");
    if (keep?.length && !version) throw new Error("Give the version these were heard on: what you keep is what plays there.");
    // The check reads the edit as it is now unless it keeps something heard on the version named: the picture too.
    const read = async (again = false): Promise<{ found: Awaited<ReturnType<typeof client.checkDialogueRepeats>>; pictures: Awaited<ReturnType<typeof checkPictures>> }> => {
      const pictures = await checkPictures(keep?.length ? version! : "head", smallTextUnder, returnFramingUnder, picturesUnder);
      const now = keep?.length ? version : pictures?.version ?? version ?? (await getHeader()).project.head;
      if (!now) throw new Error("The timeline has no footage yet.");
      try {
        return { pictures, found: await client.checkDialogueRepeats(projectId, taskId!, { version: now,
          keep, offset, silencesFrom, piecesUnder, startedAt: task?.startedAt, ...(deps.listenSeconds && { listenSeconds: deps.listenSeconds }), ...(pictures && { pictures: { version: pictures.version, findings: pictures.findings } }) }) };
      } catch (err) {
        // A save sent beside the check moved the video on while it read: it reads the video as that save left it (26 checks
        // in 16 runs came back empty-handed for this, to 2026-12-14).
        if (again || keep?.length || !(err instanceof ScarletApiError && err.code === "cut_changed")) throw err;
        return read(true);
      }
    };
    const { found, pictures } = await read();
    const sync = offset ? undefined : await checkSync(found.version);
    const result = { ...found, ...(sync && { sync }), ...(pictures?.unread?.length && { pictureUnread: pictures.unread }),
      ...(found.pictures?.some(p => p.kind === "offPicture") && { offPictureNext: OFF_PICTURE_NEXT }) };
    if (checkedVersion !== result.version) checkedRepeats.clear();
    checkedVersion = result.version;
    for (const k of keep ?? []) checkedRepeats.delete(k.id);
    return { ...result, repeats: result.repeats.map(r => {
      checkedRepeats.set(r.id, r);
      const { occurrences, ...words } = r;
      return { ...words, removable: Object.keys(occurrences) };
    }) };
  }

  return {
    checkRepeats,
    /** The pairs the last check heard, by id, on `checkedVersion()`. */
    checkedRepeats,
    checkedVersion: () => checkedVersion,
    /** The silence length the model last asked the check for. */
    silencesAsked: () => silencesAsked,
    /** The short-piece length the model last asked the check for. */
    piecesAsked: () => piecesAsked,
  };
}
