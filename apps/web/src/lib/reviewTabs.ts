/**
 * A request with something for the editor to review lists its edits and calls under three tabs: Needs review, Working and
 * Done (the editor chose this on 2026-11-23). Every row is in exactly one place: waiting on the editor, optional (a low
 * risk edit: one Scarlet didn't flag that the editor hasn't decided, in Needs review's list once included, or under Low
 * risk below Needs review's rows in the new layout's column of edits), with Scarlet, or decided.
 * The chat draws its lists from this and ↑ ↓ and Keep step by it, so the two can't disagree about a tab's rows.
 */
export type RowPlace = "you" | "optional" | "working" | "done";
export type ReviewTab = "you" | "working" | "done";

/** The tab a request's open list shows. Needs review is the one shown until another is pressed, low risk edits included or not. */
export const tabShown = (open: string | undefined): ReviewTab => open === "working" || open === "done" ? open : "you";

/**
 * Where one row is. A row can stand for several edits (an edit made in several places, a moment): it waits while any
 * of them does, is with Scarlet while any of them is, and is decided only once they all are.
 */
export function rowPlace<E>(row: readonly E[], is: { waits(e: E): boolean; sent(e: E): boolean; kept(e: E): boolean }): RowPlace {
  if (row.some(is.waits)) return "you";
  if (row.some(is.sent)) return "working";
  return row.every(is.kept) ? "done" : "optional";
}

/** How a list orders its rows. A pass's lists go by time, or by number while `numbers` and every row has one. Any other list keeps the order given. */
export type ListOrder = { numbers: boolean } | undefined;

export function inListOrder<R extends { at: number; num?: number }>(rows: readonly R[], order: ListOrder): R[] {
  if (!order) return [...rows];
  const sorted = [...rows].sort((a, b) => a.at - b.at);
  return order.numbers && sorted.every(r => r.num !== undefined) ? sorted.sort((a, b) => a.num! - b.num!) : sorted;
}

/**
 * The rows of the tab shown, top to bottom: Needs review's waiting rows, with the low risk ones among them while included,
 * or after them all with `optionalAfter` (the new layout).
 */
export function rowsOfTab<R extends { place: RowPlace; at: number; num?: number }>(rows: readonly R[], tab: ReviewTab, optionalOpen: boolean, order: ListOrder, optionalAfter = false): R[] {
  if (optionalAfter && tab === "you") {
    const of = (place: RowPlace) => inListOrder(rows.filter(r => r.place === place), order);
    return [...of("you"), ...(optionalOpen ? of("optional") : [])];
  }
  const shown = (place: RowPlace) => tab === "you" ? place === "you" || (optionalOpen && place === "optional") : place === tab;
  return inListOrder(rows.filter(r => shown(r.place)), order);
}

/** Where a row is in its list when it isn't one of the list's rows: by number in a list that goes by numbers, else by time. */
function fromHere<R extends { at: number; num?: number }>(list: readonly R[], where: { at: number; num?: number }, order: ListOrder) {
  const byNumber = !!order?.numbers && where.num !== undefined && list.every(r => r.num !== undefined);
  return (r: R) => byNumber ? r.num! - where.num! || r.at - where.at : r.at - where.at;
}

/**
 * The row ↑ or ↓ reaches from `current` in `list`. From a row that isn't in the list (the tab shown doesn't hold it,
 * or it has just left) they step to the row after or before `where` it is.
 */
export function rowBeside<R extends { at: number; num?: number }>(list: readonly R[], current: R | undefined, where: { at: number; num?: number }, delta: number, order: ListOrder): R | undefined {
  const here = current ? list.indexOf(current) : -1;
  if (here >= 0) return list[here + delta];
  const after = fromHere(list, where, order);
  return delta > 0 ? list.find(r => after(r) >= 0) : list.findLast(r => after(r) < 0);
}

/** The next row of `list` after `current`, without wrapping to earlier rows. */
export function rowNext<R extends { at: number; num?: number }>(list: readonly R[], current: R | undefined, where: { at: number; num?: number }, order: ListOrder): R | undefined {
  const here = current ? list.indexOf(current) : -1;
  if (here >= 0) return list[here + 1];
  const after = fromHere(list, where, order);
  return list.find(r => after(r) > 0);
}

/** Where Keep goes from `current`: the next row of `list` after it, wrapping to the earlier ones. */
export function rowAfter<R extends { at: number; num?: number }>(list: readonly R[], current: R | undefined, where: { at: number; num?: number }, order: ListOrder): R | undefined {
  return rowNext(list, current, where, order) ?? (current && list[0] === current ? undefined : list[0]);
}

/**
 * One stop of a request's lists as ↑ ↓ and Keep go through them: a row of edits (one edit, an edit made in several
 * places, a moment) or a call. A rejected edit is neither: it is counted for how its list is ordered, and stepped past.
 */
export type ReviewStop<E, C> = { place: RowPlace; at: number; num?: number; row?: readonly E[]; call?: C };

/** A request's stops, in the order its lists are built from: its rows of edits, its calls, then what was rejected. */
export function reviewStops<E extends { at?: number; range: { start: number } }, C>(of: {
  rows: readonly (readonly E[])[]; place(row: readonly E[]): RowPlace; num?(edit: E): number | undefined;
  calls?: readonly { call: C; at: number; num?: number; place: RowPlace }[];
  gone?: readonly { at: number; num?: number }[];
}): ReviewStop<E, C>[] {
  return [
    ...of.rows.map(row => ({ row, place: of.place(row), at: Math.min(...row.map(e => e.at ?? e.range.start)), num: row.length === 1 ? of.num?.(row[0]!) : undefined })),
    ...(of.calls ?? []),
    ...(of.gone ?? []).map(gone => ({ ...gone, place: "done" as const })),
  ];
}

/** The stops of the tab shown that ↑ and ↓ step through, top to bottom as the chat lists them (`optionalAfter` as for `rowsOfTab`). */
export function stopsShown<E, C>(stops: readonly ReviewStop<E, C>[], open: string | undefined, order: ListOrder, optionalAfter = false) {
  return rowsOfTab(stops, tabShown(open), open === "all", order, optionalAfter).filter(stop => !!stop.row || !!stop.call);
}

/** How long a row the editor has just acted on stays where it was with its new word, and how long it then takes to fade. */
export const LINGER_MS = 2500;
export const LINGER_FADE_MS = 300;

export type HeldFrom = "you" | "optional" | "done";
/** The rows one draw began to hold. They share one timer, so they fade and leave together and the list changes once for them all. */
type HeldTogether = { rows: Set<Held>; timer?: ReturnType<typeof setTimeout> };
type Held = { key: string; from: HeldFrom; leaving: boolean; busy: boolean; together: HeldTogether };

/**
 * The rows the editor has just acted on. Kept, rejected or sent back, a row of Needs review belongs to Done or Working at
 * once, and one sent back from Done belongs to Working at once; either stays where it was for a moment with its new
 * state before it fades and leaves, so the list doesn't jump under the pointer. Held by the turn, which outlives its
 * block moving between the conversation and the place above the message box.
 */
export class ReviewLinger {
  /** Where each row was at the last draw; "unseen" (with `bySeen`) for a low risk row while those weren't on screen. */
  private places = new Map<string, RowPlace | "unseen">();
  private held = new Map<string, Held>();
  /** The rows the draw under way has begun to hold. */
  private starting: HeldTogether = { rows: new Set() };
  private listeners = new Set<() => void>();
  private version = 0;
  /**
   * Whether Needs review's low risk switch was on when Needs review was last the tab shown. Working and Done have no switch, so
   * it is kept here for the way back: Needs review pressed leaves the switch as it was.
   */
  lowRisk = false;

  /**
   * With `bySeen` (the new layout's column of edits) a low risk row the editor acts on is held if it was on screen when
   * last drawn among its rows, even once they are folded; without it, only while they are shown.
   */
  constructor(private readonly bySeen = false) {}

  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  snapshot = () => this.version;

  private changed() { this.version++; for (const listener of this.listeners) listener(); }
  private drop(key: string) {
    const held = this.held.get(key);
    if (!held) return;
    this.held.delete(key);
    held.together.rows.delete(held);
    if (!held.together.rows.size) clearTimeout(held.together.timer);
  }

  /**
   * Where each row is now. One that was listed in Needs review (`optionalShown`: its optional rows were too; see `bySeen`)
   * and has gone to Working or Done is held. One that was in Done (`doneShown`: Done is shown, or it was still held in Needs review as
   * kept/done) and has gone to Working is held where it is so it shows Scarlet at work before fading out. `was` names
   * the rows it took the place of: a rejected edit is a new row for the old. `busy` says Scarlet is actively working
   * on it now. Called as the list draws, so a row that has just moved is still in the list in that same draw.
   */
  track(
    rows: readonly { key: string; place: RowPlace; was?: readonly string[]; busy?: boolean }[],
    optionalShown: boolean,
    doneShown = false,
    preserve?: (key: string) => boolean,
  ) {
    const next = new Map<string, RowPlace | "unseen">();
    const together: HeldTogether = this.starting = { rows: new Set() };
    for (const { key, place, was = [], busy = false } of rows) {
      // A row seen among the low risk ones stays seen while they are off screen a moment, as while the list loads again.
      const unseen = this.bySeen && place === "optional" && !optionalShown && this.places.get(key) !== "optional";
      next.set(key, unseen ? "unseen" : place);
      const earlier = [key, ...was].find(k => this.places.has(k));
      const from = earlier === undefined ? undefined : this.places.get(earlier);
      // A row an earlier one became keeps what was held for it.
      const carried = earlier !== undefined && earlier !== key ? this.held.get(earlier) : undefined;
      if (carried && !this.held.has(key)) { this.held.delete(earlier!); carried.key = key; this.held.set(key, carried); }
      const current = this.held.get(key);
      if (place === "you" || place === "optional" || current?.from === place) {
        this.drop(key);
      } else if (from === "done" && place === "working") {
        // Moving from Done (or a just-kept row still lingering in Needs review) to Working: stay in place,
        // start showing Scarlet at work, then fade out and leave.
        if (doneShown) {
          this.drop(key);
          this.hold(key, "done", busy);
        } else if (current && (current.from === "you" || (current.from === "optional" && optionalShown))) {
          this.drop(key);
          this.hold(key, current.from, busy);
        }
      } else if ((from === "you" || (from === "optional" && (this.bySeen || optionalShown))) && !current) {
        this.hold(key, from, busy);
      } else if (current && !current.leaving && place === "working" && busy && !current.busy) {
        // The revision was queued when first held and Scarlet just began working on it: restart the linger
        // window so the editor sees it actively working for a full moment before it fades out.
        this.drop(key);
        this.hold(key, current.from, true);
      }
    }
    if (preserve) {
      for (const [key, prev] of this.places) {
        if (!next.has(key) && preserve(key)) next.set(key, prev);
      }
    }
    for (const key of [...this.held.keys()]) if (!next.has(key)) this.drop(key);
    this.places = next;
    if (!together.rows.size) return;
    // One timer for every row this draw began to hold: a batch kept at once fades and leaves as one.
    const leave = () => {
      for (const held of together.rows) if (this.held.get(held.key) === held) this.held.delete(held.key);
      together.rows.clear();
      this.changed();
    };
    together.timer = setTimeout(() => {
      // With motion reduced they leave at once, with no fade.
      if (typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return leave();
      for (const held of together.rows) held.leaving = true;
      this.changed();
      together.timer = setTimeout(leave, LINGER_FADE_MS);
    }, LINGER_MS);
  }

  private hold(key: string, from: HeldFrom, busy = false) {
    const held: Held = { key, from, leaving: false, busy, together: this.starting };
    this.starting.rows.add(held);
    this.held.set(key, held);
  }

  /** Whether a row is held in the list it has left: `from` says which, and `leaving` that it is fading out. */
  of(key: string): { from: HeldFrom; leaving: boolean } | undefined { return this.held.get(key); }

  dispose() {
    for (const held of this.held.values()) clearTimeout(held.together.timer);
    this.held.clear();
    this.places.clear();
  }
}
