import type { RequestsAtOnce } from "../../lib/desktop";

const STEPS = [1, 2, 3, 4, 6, 8, 10, 12];

/** The choices up to the most allowed, with the saved value among them even when it isn't a usual step. */
export function requestsAtOnceChoices({ value, default: fallback, max }: RequestsAtOnce) {
  const values = [...new Set([...STEPS.filter(n => n <= max), value])].sort((a, b) => a - b);
  return values.map(n => ({ value: n, label: String(n), ...(n === fallback && { tag: "Default" }) }));
}
