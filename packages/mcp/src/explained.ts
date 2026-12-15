/**
 * The words that explain a reply's measurements, given in full the first time and again now and then. A long edit saves
 * dozens of times and each reply carried them all (2026-12-14: 4,700 of 12,400 characters), which is what a harness then
 * squeezes the edit's memory over. A squeeze can lose the first copy, so they come back.
 */
export function createExplained(every = 10) {
  const given = new Map<string, number>();
  return <T extends Record<string, unknown>>(reply: T): T => Object.fromEntries(Object.entries(reply).filter(([key, value]) => {
    if (!key.endsWith("Next") || typeof value !== "string") return true;
    const times = given.get(value) ?? 0;
    given.set(value, times + 1);
    return times % every === 0;
  })) as T;
}
export type Explained = ReturnType<typeof createExplained>;
