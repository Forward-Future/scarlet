/** Three-way merges by stable id and field: what one side changed goes onto the other, unless both changed the same thing. */
import { sameJson as equal } from "./ids.js";

export class HistoryConflict extends Error {}

export function conflict(field: string): never {
  throw new HistoryConflict(`a later edit also depends on ${field}`);
}

// An edit touching the same property group (for example caption text and word
// timing) must not be partially overwritten. Treat nested values atomically.
export function mergeFields<T extends object>(base: T, next: T, onto: T, field: string, exclude: string[] = []): T {
  const result = { ...onto };
  const changed = Object.keys({ ...base, ...next }).filter(k => !exclude.includes(k) && !equal(base[k as keyof T], next[k as keyof T]));
  const groups = [["text", "words"], ["transform", "keyframes", "mask"], ["time", "end"]];
  for (const k of changed) {
    const coupled = groups.find(g => g.includes(k)) ?? [k];
    if (coupled.some(key => !equal(base[key as keyof T], onto[key as keyof T]))) conflict(field + "." + k);
    if (k in next) result[k as keyof T] = next[k as keyof T];
    else delete result[k as keyof T];
  }
  return result;
}

export function mergeItems<T extends { id: string }>(base: T[], next: T[], onto: T[], merge: (a: T, b: T, c: T) => T): T[] {
  if (equal(base, next)) return onto;
  if (equal(base, onto)) return next;
  const before = new Map(base.map(item => [item.id, item]));
  const after = new Map(next.map(item => [item.id, item]));
  const current = new Map(onto.map(item => [item.id, item]));
  const ids = (items: T[]) => items.map(i => i.id);
  const reordered = !equal(ids(base.filter(i => after.has(i.id))), ids(next.filter(i => before.has(i.id))));
  if (reordered && !equal(ids(base), ids(onto))) conflict("item order");
  for (const a of base) {
    const b = after.get(a.id), c = current.get(a.id);
    if (equal(a, b)) continue;
    if (!c || (!b && !equal(c, a))) conflict(a.id);
    if (b) current.set(a.id, merge(a, b, c));
    else current.delete(a.id);
  }
  for (const b of next) {
    if (before.has(b.id)) continue;
    if (current.has(b.id)) conflict(b.id);
    current.set(b.id, b);
  }
  // Preserve the order on both sides, including positions of newly inserted items.
  const order = reordered ? ids(next) : ids(onto.filter(i => current.has(i.id)));
  if (!reordered) {
    let position = 0;
    for (const item of next) {
      const at = order.indexOf(item.id);
      if (at >= 0) position = at + 1;
      else if (current.has(item.id)) order.splice(position++, 0, item.id);
    }
  }
  return order.map(id => current.get(id)!);
}
