/** Applied edits retain their own status internally and appear alongside kept edits in Done. */
export type RowPlace = "you" | "optional" | "working" | "done";
export type ReviewTab = "you" | "working" | "done";

/** The tab a request's open list shows. Needs review is the one shown until another is pressed. */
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

/** A dialogue pass mixes calls and edits by time. Other requests can keep the order of the original list. */
export type ListOrder = "time" | "listed";

export function inListOrder<R extends { at: number }>(rows: readonly R[], order: ListOrder): R[] {
  return order === "time" ? [...rows].sort((a, b) => a.at - b.at) : [...rows];
}

export function rowsOfTab<R extends { place: RowPlace; at: number }>(rows: readonly R[], tab: RowPlace, order: ListOrder): R[] {
  return inListOrder(rows.filter(r => r.place === tab), order);
}

/**
 * The row ↑ or ↓ reaches from `current` in `list`. From a row that isn't in the list (the tab shown doesn't hold it,
 * or it has just left) they step to the row after or before `where` it is.
 */
export function rowBeside<R extends { at: number }>(list: readonly R[], current: R | undefined, where: { at: number }, delta: number): R | undefined {
  const here = current ? list.indexOf(current) : -1;
  if (here >= 0) return list[here + delta];
  return delta > 0 ? list.find(r => r.at >= where.at) : list.findLast(r => r.at < where.at);
}

/** The next row of `list` after `current`, without wrapping to earlier rows. */
export function rowNext<R extends { at: number }>(list: readonly R[], current: R | undefined, where: { at: number }): R | undefined {
  const here = current ? list.indexOf(current) : -1;
  if (here >= 0) return list[here + 1];
  return list.find(r => r.at > where.at);
}

/** Where Keep goes from `current`: the next row of `list` after it, wrapping to the earlier ones. */
export function rowAfter<R extends { at: number }>(list: readonly R[], current: R | undefined, where: { at: number }): R | undefined {
  return rowNext(list, current, where) ?? (current && list[0] === current ? undefined : list[0]);
}

/** A rejected edit is never a stop for review navigation. */
export type ReviewStop<E, C> = { place: RowPlace; at: number } & ({ row: readonly E[]; call?: never } | { call: C; row?: never });

export function reviewStops<E extends { at?: number; range: { start: number } }, C>(of: {
  rows: readonly (readonly E[])[]; place(row: readonly E[]): RowPlace;
  calls?: readonly { call: C; at: number; place: RowPlace }[];
}): ReviewStop<E, C>[] {
  return [
    ...of.rows.map(row => ({ row, place: of.place(row), at: Math.min(...row.map(e => e.at ?? e.range.start)) })),
    ...(of.calls ?? []),
  ];
}

/** How long a row the editor has just acted on stays where it was with its new word, and how long it then takes to fade. */
export const LINGER_MS = 2500;
export const LINGER_FADE_MS = 300;

/** Rows resolved together share one timer so they leave Needs review in the same draw. */
type HeldTogether = { rows: Set<Held>; timer?: ReturnType<typeof setTimeout> };
type Held = { key: string; leaving: boolean; together: HeldTogether };

/** Keep a newly decided row in Needs review briefly. Revisions move straight to Working. */
export class ReviewLinger {
  private places = new Map<string, RowPlace>();
  private held = new Map<string, Held>();
  private listeners = new Set<() => void>();
  private version = 0;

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

  /** A rejected edit can replace an earlier row. Carry its timer across the change of key. */
  track(
    rows: readonly { key: string; place: RowPlace; was?: readonly string[] }[],
    preserve?: (key: string) => boolean,
  ) {
    const next = new Map<string, RowPlace>();
    const together: HeldTogether = { rows: new Set() };
    for (const { key, place, was = [] } of rows) {
      next.set(key, place);
      const earlier = this.places.has(key) ? key : was.find(k => this.places.has(k));
      if (earlier !== undefined && earlier !== key && !this.held.has(key)) {
        const carried = this.held.get(earlier);
        if (carried) {
          this.held.delete(earlier);
          carried.key = key;
          this.held.set(key, carried);
        }
      }
      if (place !== "done") {
        this.drop(key);
      } else if (earlier !== undefined && this.places.get(earlier) === "you" && !this.held.has(key)) {
        const held = { key, leaving: false, together };
        together.rows.add(held);
        this.held.set(key, held);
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

  of(key: string): { leaving: boolean } | undefined { return this.held.get(key); }

  dispose() {
    for (const held of this.held.values()) clearTimeout(held.together.timer);
    this.held.clear();
    this.places.clear();
  }
}
