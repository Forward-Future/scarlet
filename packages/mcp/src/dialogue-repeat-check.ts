/**
 * dialogue_check_repeats' reading of a version: the engine's repeat check, with whether recordings of the same event
 * stay in line and what the picture does, and the pairs it heard, which dialogue_apply_cuts removes by id.
 */
import { ScarletApiError, type RepeatEvidence, type ScarletClient, type Task } from "@scarlet/shared";
import { BRIEF_PICTURE_SECONDS, briefPictures, graphicEndsBeforeCut, graphicHoldsDuringReturn } from "./brief-pictures.js";
import { cameraMotions } from "./camera-motion.js";
import { askThrough, CarriedWork } from "./carried-work.js";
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
  /** Seconds a wait inside the call under way may take, less `margin` (`waitLeft` in server.ts). */
  waitLeft(margin: number, most?: number): number;
}

/** A check its call couldn't wait out: it goes on, and `next` says how its findings are collected. */
export interface StillReading { version: string | undefined; status: "reading"; next: string }

/** Said with the first slips, and now and then after (`createExplained`). */
const SLIPS_NEXT = "slips: a listener that hasn't read the transcript wrote down the finished edit word for word, and heard each of these words break off: a false start left in, a word cut short, or someone breaking off as people do when they talk. `at` is in timeline seconds; `source` is the word in its recording, or the space between the words either side when the transcript lacks it, and `word` its index there. The transcript joins a false start to the line said after it (“All— the major labs” reads “All the major labs”), so its words can't settle one: hear each as the edit plays it, then cut it, or keep it by its id with why.";
/** Said with slips kept unheard, the same way. */
const KEPT_UNHEARD_NEXT = "keptUnheard: you kept these without having heard the edit play them, and a listener heard each one break off. They stay kept. Hearing one as the edit plays it (source_audio over it, then playback_confirm) settles it, and the final review is shown any left unheard.";

export function createDialogueRepeatCheck(deps: DialogueRepeatCheckDeps) {
  const { client, projectId, taskId, task, session, errors, proposePipeline, getPerception, waitLeft } = deps;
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

  // The silence, piece, text-size, return-framing and shortest-hold bars the model last asked the check for: the checks Scarlet runs after a save count by them too.
  let silencesAsked: number | undefined, piecesAsked: number | undefined, smallTextAsked: number | undefined, returnFramingAsked: number | undefined, holdsAsked: number | undefined;
  /**
   * What the picture does on a version, for the closing check: brief pictures, quick framing shifts or jump cuts after
   * returning from full-screen overlays, off-picture stretches, glides across screen changes, clipped text, content
   * under an inset, small unreadable text, and blank/loading screens.
   */
  const pictureChecks = new Map<string, Promise<{ version: string; findings: ReturnType<typeof pictureFindings>; unread?: string[] } | undefined>>();
  function checkPictures(version: string, smallTextUnder?: number, returnFramingUnder?: number, holdsUnder?: number) {
    const key = `${version}@${smallTextUnder ?? ""}@${returnFramingUnder ?? ""}@${holdsUnder ?? ""}`;
    let job = pictureChecks.get(key);
    if (!job) {
      job = (async () => {
        const [{ project }, tl] = await Promise.all([getProject(), peekTimeline(version)]);
        const [framed, cuts] = await Promise.all([framedOn(null, tl, smallTextUnder),
          getPerception().cutsOn(tl, project, { wait: 10 }).catch(without("where the recordings cut", undefined))]);
        const brief = briefPictures(tl, project.media, project.settings, holdsUnder ?? BRIEF_PICTURE_SECONDS, cuts?.cuts);
        // A stretch no frame shows is nothing to report, as a brief picture or as anything else.
        const known = briefPictures(tl, project.media, project.settings, BRIEF_PICTURE_SECONDS, cuts?.cuts, true);
        const returns = returnFramings(tl, project.media, project.settings, { windowSeconds: returnFramingUnder, existingBrief: known });
        const motions = cameraMotions(tl, project.media, project.settings, { holdUnder: holdsUnder });
        const graphicEnds = graphicEndsBeforeCut(tl, project.media, project.settings, known);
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

  async function checkRepeats(version: string | undefined, keep?: Array<{ id: string; reason: string }>, offset?: number, asked?: number, piecesUnderAsked?: number, smallTextUnderAsked?: number, returnFramingUnderAsked?: number, holdsUnderAsked?: number, hear = false) {
    if (asked !== undefined) silencesAsked = asked;
    if (piecesUnderAsked !== undefined) piecesAsked = piecesUnderAsked;
    if (smallTextUnderAsked !== undefined) smallTextAsked = smallTextUnderAsked;
    if (returnFramingUnderAsked !== undefined) returnFramingAsked = returnFramingUnderAsked;
    if (holdsUnderAsked !== undefined) holdsAsked = holdsUnderAsked;
    const silencesFrom = silencesAsked, piecesUnder = piecesAsked, smallTextUnder = smallTextAsked, returnFramingUnder = returnFramingAsked, holdsUnder = holdsAsked;
    if (!taskId) throw new Error("Check repeated dialogue from an editing task.");
    if (keep?.length && !version) throw new Error("Give the version these were heard on: what you keep is what plays there.");
    // Only a check the model asks for has the edit listened to, on its first page. The call as a whole keeps to its wait.
    // One that keeps something starts the listening and goes on: a save beside it would lose what it keeps.
    const hearUntil = hear && !offset ? Date.now() + (keep?.length ? 0 : waitLeft(20) * 1000) : undefined;
    // The check reads the edit as it is now unless it keeps something heard on the version named: the picture too.
    const read = async (again = false): Promise<{ found: Awaited<ReturnType<typeof client.checkDialogueRepeats>>; pictures: Awaited<ReturnType<typeof checkPictures>> }> => {
      const pictures = await checkPictures(keep?.length ? version! : "head", smallTextUnder, returnFramingUnder, holdsUnder);
      const now = keep?.length ? version : pictures?.version ?? version ?? (await getHeader()).project.head;
      if (!now) throw new Error("The timeline has no footage yet.");
      try {
        return { pictures, found: await askThrough(() => client.checkDialogueRepeats(projectId, taskId!, { version: now,
          keep, offset, silencesFrom, piecesUnder, startedAt: task?.startedAt, ...(deps.listenSeconds && { listenSeconds: deps.listenSeconds }),
          ...(hearUntil && { hearSeconds: Math.max(0, (hearUntil - Date.now()) / 1000) }), ...(pictures && { pictures: { version: pictures.version, findings: pictures.findings } }) })) };
      } catch (err) {
        // A save sent beside the check moved the video on while it read: it reads the video as that save left it (26 checks
        // in 16 runs came back empty-handed for this, to 2026-12-14). A reading its call no longer waits for stops here.
        if (again || keep?.length || !waitLeft(0) || !(err instanceof ScarletApiError && err.code === "cut_changed")) throw err;
        return read(true);
      }
    };
    const { found, pictures } = await read();
    const sync = offset ? undefined : await checkSync(found.version);
    const result = { ...found, ...(sync && { sync }), ...(pictures?.unread?.length && { pictureUnread: pictures.unread }),
      ...(found.pictures?.some(p => p.kind === "offPicture") && { offPictureNext: OFF_PICTURE_NEXT }),
      ...(found.slips?.length && proposePipeline.explained({ slipsNext: SLIPS_NEXT })),
      ...(found.keptUnheard?.length && proposePipeline.explained({ keptUnheardNext: KEPT_UNHEARD_NEXT })) };
    if (checkedVersion !== result.version) checkedRepeats.clear();
    checkedVersion = result.version;
    for (const k of keep ?? []) checkedRepeats.delete(k.id);
    return { ...result, repeats: result.repeats.map(r => {
      checkedRepeats.set(r.id, r);
      const { occurrences, ...words } = r;
      return { ...words, removable: Object.keys(occurrences) };
    }) };
  }

  type Checked = Awaited<ReturnType<typeof checkRepeats>>;
  const checks = new CarriedWork<Checked>();
  const afterSave = (version: string | undefined) => JSON.stringify(["saved", version]);

  /** The check the model asks for. */
  async function askRepeats(...asked: Parameters<typeof checkRepeats>): Promise<Checked | StillReading> {
    const [version, keep] = asked;
    // The edit as it is now is part of what was asked: once it moves on, the same words ask for another reading.
    const now = keep?.length ? version : (await getHeader()).project.head ?? undefined;
    const key = JSON.stringify(["asked", now, ...asked]);
    // What it keeps is no longer to be listed, by this check or by one still under way. Asked again for its answer, it is that check.
    if (keep?.length) checks.forget(key);
    return await checks.collect(key, async () => {
      // The check a save's receipt left running reads the same sound: this one goes on from what it read, not beside it.
      await checks.ended(afterSave(now));
      return checkRepeats(...asked);
    }, waitLeft(5) * 1000)
      ?? { version: now, status: "reading", next: "Scarlet is still reading the finished edit and goes on. Call again with the same arguments, keep included, for what it finds." };
  }

  /** The check Scarlet runs after a save. The save's receipt doesn't wait past its own call for it. */
  async function recheckRepeats(version: string): Promise<Checked | StillReading> {
    return await checks.collect(afterSave(version), () => checkRepeats(version), waitLeft(10) * 1000)
      ?? { version, status: "reading", next: "The edit was saved. Its sound is still being read: call dialogue_check_repeats for what plays on it." };
  }

  return {
    askRepeats,
    recheckRepeats,
    /** The pairs the last check heard, by id, on `checkedVersion()`. */
    checkedRepeats,
    checkedVersion: () => checkedVersion,
    /** The silence length the model last asked the check for. */
    silencesAsked: () => silencesAsked,
    /** The short-piece length the model last asked the check for. */
    piecesAsked: () => piecesAsked,
  };
}
