import type { Change } from "@scarlet/timeline";
import type { EditCheck, EditRef, ThreadEdit } from "./threadEdits.js";

/** A key names one decision within one request. A save without a request can only group its own parts. */
export function reviewGroupKey(c: Change): string | undefined {
  return c.reviewGroup && JSON.stringify([c.projectId, c.taskId ?? c.id, c.reviewGroup]);
}

const ref = ({ changeId, spot }: EditRef): EditRef => ({ changeId, spot });
const unique = (texts: (string | undefined)[]) => [...new Set(texts.filter((s): s is string => !!s))];

/**
 * When the last doubt the editor settled about an edit was raised, over the parts it was saved in: one Keep is recorded on
 * the part whose doubt they were shown, and settles what was raised about any part until then. "" when nothing was kept.
 * `before` goes by the Keeps of doubts raised earlier than it alone.
 */
export function settledUntil(parts: Iterable<{ change: Change; spot?: number }>, until = "", before?: string): string {
  for (const { change, spot } of parts) {
    for (const keep of change.kept ?? []) {
      if (spot !== undefined && keep.spot !== spot || keep.threadId !== change.threadId) continue;
      const raised = keep.recheck ?? change.createdAt ?? "";
      if (raised > until && (before === undefined || raised < before)) until = raised;
    }
  }
  return until;
}

/**
 * Resolve ownership after placing each part on today's timeline. This preserves displaced, trimmed
 * and non-overlapping parts, and leaves the original per-spot records addressable for revisions.
 * A revision (including the record of a rejection) follows the decision it replaced.
 */
export function groupReviewEdits(edits: ThreadEdit[], changes: readonly Change[]): ThreadEdit[] {
  if (!changes.some(c => c.reviewGroup)) return edits;
  const byId = new Map(changes.map(c => [c.id, c]));
  const groups = new Map<string, ThreadEdit[]>();
  const result: ThreadEdit[] = [];
  for (const edit of edits) {
    // Filling a reminder is a new creative decision. The marker's own rejection
    // still belongs with the placement that created it.
    const previous = edit.rejected ? edit.previous : edit.previous.slice(edit.priorMarkers ?? 0);
    const source = [...previous, edit].map(r => byId.get(r.changeId)).find(c => c?.reviewGroup);
    if (!source || edit.elsewhere) { result.push(edit); continue; }
    const key = JSON.stringify([reviewGroupKey(source), !!edit.rejected]);
    const members = groups.get(key) ?? [];
    members.push(edit);
    groups.set(key, members);
  }
  // The original placement names the decision even when its supporting audio starts earlier.
  const savedAt = (e: ThreadEdit) => byId.get((e.previous[0] ?? e).changeId)?.createdAt ?? "";
  // What a part asks came with the save that asks it, or was raised about it later.
  const raisedAt = (e: ThreadEdit, at: string | undefined) => at ?? byId.get((e.reviewRef ?? e).changeId)?.createdAt ?? "";
  for (const parts of groups.values()) {
    parts.sort((a, b) => savedAt(a).localeCompare(savedAt(b)) || a.spot - b.spot);
    const first = parts.find(e => !e.marker && !e.onlyCheck) ?? parts[0]!;
    const todo = parts.find(e => e.marker);
    const row: ThreadEdit = { ...first, decision: {
      members: parts.map(ref),
      ...(todo && todo !== first && { todo: { ...ref(todo), label: todo.label, text: todo.todo ?? todo.check ?? todo.label,
        range: todo.at === undefined ? todo.range : { start: todo.at, end: todo.at } } }),
    } };
    result.push(row);
    if (parts.length === 1) continue;
    // Trims inferred from the unused ends of a moved take belong to the decision, but
    // shouldn't title it or stretch its preview from the destination to the old location.
    const shown = first.kind === "move" ? parts.filter(e => e.changeId !== first.changeId || !e.beforeCut ||
      e.spot < (byId.get(e.changeId)?.timelineEdits?.length ?? 0)) : parts;
    row.affected = shown.filter(e => !e.marker && !e.onlyCheck).flatMap(e => {
      const spans = e.affected ?? [{
        start: e.at ?? e.range.start, end: e.at ?? e.range.end, kind: e.beforeCut ? "cut" : e.kind,
        ...(e.beforeCut && { removedSeconds: e.beforeCut.removed.end - e.beforeCut.removed.start }),
      }];
      // A linked save can land later. Only its own spans should light up on the timeline.
      return e.changeId === first.changeId ? spans : spans.map(span => ({ ...span, changeId: e.changeId }));
    });
    const labels = unique(shown.map(e => e.label));
    const title = labels.length > 3 ? `${labels.slice(0, 2).join(" + ")} + ${labels.length - 2} more` : labels.join(" + ");
    row.label = title.length <= 180 ? title : `${title.slice(0, 179).trimEnd()}…`;
    row.range = {
      start: Math.min(...shown.map(e => e.at ?? e.range.start)),
      end: Math.max(...shown.map(e => e.at ?? e.range.end)),
    };
    row.joined = [...first.joined ?? [], ...parts.filter(e => e !== first).flatMap(e => [ref(e), ...e.previous, ...e.joined ?? []])];
    if (row.range.end > row.range.start) {
      delete row.at;
      delete row.beforeCut;
      delete row.savedCut;
    } else row.range = first.range;
    const why = unique(parts.map(e => e.reason)).join(" ");
    if (why) row.reason = why;
    if (parts.some(e => e.wasCheck)) row.wasCheck = true;
    // The doubt raised last is the one the row asks, whichever part it is about: one about an earlier part, raised once the
    // editor had kept the edit, stayed hidden behind the one they had settled. What they settled before it isn't asked again.
    const asking = parts.filter(e => e.check).sort((a, b) => raisedAt(a, a.recheck).localeCompare(raisedAt(b, b.recheck)));
    const latest = asking.at(-1);
    if (latest) {
      const until = settledUntil(parts.flatMap(e => (e.reviewRef ? [e, e.reviewRef] : [e]).flatMap(({ changeId, spot }) => {
        const change = byId.get(changeId);
        return change ? [{ change, spot }] : [];
      })), "", raisedAt(latest, latest.recheck));
      const own = (e: ThreadEdit): EditCheck => ({ check: e.check!, ...(e.recheck && { at: e.recheck }), reviewRange: e.reviewRange, reviewSays: e.reviewSays });
      const cues = asking.flatMap(e => (e.checks ?? [own(e)]).map(cue => ({ cue, raised: raisedAt(e, cue.at) })))
        .filter(({ raised }) => raised > until).sort((a, b) => a.raised.localeCompare(b.raised)).map(({ cue }) => cue);
      row.check = latest.check;
      row.checks = cues.length ? cues : [own(latest)];
      row.reviewRange = latest.reviewRange;
      row.reviewSays = latest.reviewSays;
      row.recheck = latest.recheck;
      row.reviewRef = latest.reviewRef ?? (latest !== first ? ref(latest) : first.reviewRef);
    }
  }
  return result;
}
