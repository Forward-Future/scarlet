import { mergeRanges, rangesOverlap, type Timeline, type TimeRange } from "@scarlet/timeline";
import { Lanes } from "./review-prep.js";
import { sourceRangeToTimeline } from "./timeline-perception.js";

/**
 * A dialogue first-cut pass is asked to show its cuts as it goes: after `PAGES_PER_BATCH` new pages `dialogue_scan`
 * says to save the settled cuts, in nearby groups of about this many, so the first cuts reach the editor while the pass
 * reads on. Left alone, a pass read a whole recording before its first save, and the editor waited for all of it
 * (2026-11-15). Until 2026-12-13 the scan refused a third page and a bigger save was refused, deciding the model's
 * pacing for it (rule 5); now it is told, and reads on when it chooses.
 */
export const FIRST_CUT_BATCH_SIZE = 12;
const PAGES_PER_BATCH = 2;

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
    return { through, next: `The editor sees cuts once they are saved: save this section's settled cuts with dialogue_apply_cuts and continue on its continueFrom version, or read on first if you need what follows. If none are ready, pass noCutsReadyThrough: ${through} on the next scan. You can leave a retake open for more context.` };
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

  /** A read past the checkpoint is never refused: one that says no cuts are ready there starts the next section. */
  startRead(from: number, to: number, noCutsReadyThrough?: number) {
    const checkpoint = this.checkpoint;
    if (checkpoint && this.isNewPage(from, to) && noCutsReadyThrough === checkpoint.through) this.closeSection();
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
