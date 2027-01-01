/**
 * What live updates reported about a list while reads of it were on their way: newer than those reads. Each read
 * records from when it starts, so a change reported while two reads overlap is laid over both. `null` is removed.
 */
export function changedDuringLoad<T extends { id: string }>() {
  const open = new Set<Map<string, T | null>>();
  return {
    /** Starts recording for one read. Its `merge` lays what was reported since over what the read returned; `end` stops recording. */
    begin() {
      const changed = new Map<string, T | null>();
      open.add(changed);
      return {
        merge: (read: T[]) => {
          const seen = new Set<string>();
          const out: T[] = [];
          for (const item of read) {
            if (changed.has(item.id)) {
              seen.add(item.id);
              const next = changed.get(item.id);
              if (next) out.push(next);
            } else {
              out.push(item);
            }
          }
          for (const [id, item] of changed) {
            if (!seen.has(id) && item) out.push(item);
          }
          return out;
        },
        end: () => { open.delete(changed); },
      };
    },
    set(id: string, item: T | null) { for (const changed of open) changed.set(id, item); },
  };
}
