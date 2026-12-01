import { mergeRanges, rangesOverlap, type Timeline, type TimeRange } from "@scarlet/timeline";
import { Lanes } from "./review-prep.js";
import { sourceRangeToTimeline } from "./timeline-perception.js";

/**
 * While the editor sees a pass's cuts as it goes (`cutsAsItGoes` in their settings, on by default), a first-cut save
 * holds at most this many decisions and `dialogue_scan` hands out no new page after `PAGES_PER_BATCH` until the model
 * saves, so the first cuts reach the editor while the pass reads on. Left alone, a pass read a whole recording before
 * its first save, and the editor waited for all of it (2026-11-15). Off, a pass saves when it chooses.
 */
export const FIRST_CUT_BATCH_SIZE = 12;
const PAGES_PER_BATCH = 2;

/** Whether the editor sees a pass's cuts as it goes. Read when asked, so a change applies at once; unread, it is on. */
export async function showsCutsAsItGoes(client: { settings(): Promise<{ settings: { cutsAsItGoes?: boolean } }> }): Promise<boolean> {
  return client.settings().then(r => r.settings.cutsAsItGoes !== false, () => true);
}

/** Pages actually delivered to the model on one recording, independent of background detector progress. */
export class DialogueScanBatch {
  // Concurrent page requests share the same budget. Different recordings can still be read in parallel.
  readonly reads = new Lanes(1);
  private seen: TimeRange[] = [];
  private pending: TimeRange[] = [];
  private pages = 0;
  private toldCheckpoint = false;

  private unread(from: number, to: number) {
    const gaps: TimeRange[] = [];
    for (const range of this.seen) {
      if (range.start >= to) break;
      if (from < range.start) gaps.push({ start: from, end: range.start });
      from = Math.max(from, range.end);
    }
    if (from < to) gaps.push({ start: from, end: to });
    return gaps;
  }

  delivered(from: number, to: number) {
    const added = this.unread(from, to);
    if (!added.length) return;
    this.seen = mergeRanges([...this.seen, ...added]);
    this.pending.push(...added);
    this.pages++;
  }

  get checkpoint() {
    if (this.pages < PAGES_PER_BATCH) return;
    const through = Math.max(...this.pending.map(r => r.end));
    return { through, next: `Save the settled cuts in this section with dialogue_apply_cuts so the editor can review them now. Continue editing on its continueFrom version. If nothing is ready to save, pass noCutsReadyThrough: ${through} on your next dialogue_scan. You can leave a retake open for more context.` };
  }

  /** The checkpoint a scan result carries: the whole sentence the first time on this recording, then a short one. */
  checkpointShown() {
    const checkpoint = this.checkpoint;
    if (!checkpoint) return;
    if (!this.toldCheckpoint) {
      this.toldCheckpoint = true;
      return checkpoint;
    }
    return { through: checkpoint.through, next: `Save this section's settled cuts, or pass noCutsReadyThrough: ${checkpoint.through} on your next dialogue_scan.` };
  }

  isNewPage(from: number, to: number) {
    return this.unread(from, to).length > 0;
  }

  needsSave(from: number, to: number) {
    return this.pages >= PAGES_PER_BATCH && this.isNewPage(from, to);
  }

  startRead(from: number, to: number, noCutsReadyThrough?: number) {
    const checkpoint = this.checkpoint;
    if (!checkpoint || !this.isNewPage(from, to)) return;
    if (noCutsReadyThrough !== checkpoint.through) throw new Error(checkpoint.next);
    this.closeSection();
  }

  saved(timeline: Timeline, mediaId: string, decisions: readonly TimeRange[]) {
    const touchesSection = this.pending.some(range =>
      sourceRangeToTimeline(timeline, mediaId, range.start, range.end).placed.some(placement =>
        decisions.some(decision => rangesOverlap(placement, decision))));
    if (touchesSection) this.closeSection();
  }

  private closeSection() {
    this.pending = [];
    this.pages = 0;
  }
}
