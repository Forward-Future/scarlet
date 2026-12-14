import type { ThreadEdit } from "@scarlet/shared";
import { editKey, editStretch } from "../../lib/editMoments";
import type { TimelineCue } from "../../components/review/TimelineActivity";
import type { LoadedList } from "../../components/review/threadEditState";
import type { RailRow } from "./railStore";

function parts(edit: ThreadEdit) {
  const removed = edit.beforeCut?.removed;
  return edit.affected ?? [{ ...editStretch(edit), changeId: edit.changeId, kind: removed ? "cut" : edit.kind,
    removedSeconds: removed && removed.end - removed.start }];
}

/** Only draw positions on the mix currently visible. A request without a known target stays in Working. */
export function timelineCues(
  head: string,
  working: readonly Pick<RailRow, "busy" | "stretch" | "asks" | "sendingRevision" | "key" | "members">[],
  threads: readonly { id: string }[],
  projection: (id: string) => LoadedList | undefined,
  arrival: (id: string) => number | undefined,
): TimelineCue[] {
  const cues = new Map<string, TimelineCue>();
  const edits = (id: string) => {
    const list = projection(id);
    return list?.head === head ? list.edits ?? [] : [];
  };
  for (const row of working) {
    if (row.sendingRevision) continue;
    // A combined row can be showing a queued neighbor while another member runs.
    if (!row.members.length && row.busy && !row.asks && row.stretch) {
      cues.set(row.key, { id: row.key, kind: "working", ...row.stretch });
    }
    for (const member of row.members) {
      if (!member.busy) continue;
      const edit = edits(member.threadId).find(e => editKey(e) === editKey(member.edit));
      if (!edit) continue;
      parts(edit).forEach(({ start, end }, i) => {
        const id = `working/${editKey(edit)}/${i}`;
        cues.set(id, { id, kind: "working", start, end });
      });
    }
  }
  for (const thread of threads) for (const edit of edits(thread.id)) {
    if (edit.rejected || edit.marker || edit.onlyCheck) continue;
    parts(edit).forEach(({ kind, start, end, removedSeconds, changeId }, i) => {
      const landedAt = arrival(changeId ?? edit.changeId);
      if (landedAt === undefined) return;
      const id = `landed/${editKey(edit)}/${i}`;
      const cut = kind === "cut" && start === end;
      cues.set(id, { id, kind: cut ? "cut" : "edit", start, end: cut ? start + (removedSeconds ?? 0) : end, landedAt });
    });
  }
  return [...cues.values()];
}
