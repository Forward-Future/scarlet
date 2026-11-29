import type { EditorMarksState, UpdateEditorMarksRequest } from "@scarlet/shared";

const marksByProject = new Map<string, EditorMarksState>();

function emptyEditorMarks(): EditorMarksState {
  return { markedFrame: null, position: null, selectedRange: null };
}

/** Return the live editor marks, playhead position, and selected range for a project. */
export function getEditorMarks(projectId: string): EditorMarksState {
  const existing = marksByProject.get(projectId);
  return existing ? { ...existing } : emptyEditorMarks();
}

/** Merge a partial live marks update (`undefined` keeps, `null` clears, object sets) and stamp `updatedAt`. */
export function updateEditorMarks(projectId: string, patch: UpdateEditorMarksRequest): EditorMarksState {
  const current = marksByProject.get(projectId) ?? emptyEditorMarks();
  const next: EditorMarksState = {
    markedFrame: patch.markedFrame === undefined ? current.markedFrame : patch.markedFrame,
    position: patch.position === undefined ? current.position : patch.position,
    selectedRange: patch.selectedRange === undefined ? current.selectedRange : patch.selectedRange,
    updatedAt: new Date().toISOString(),
  };
  marksByProject.set(projectId, next);
  return { ...next };
}

/** Remove all cached live editor marks for a project. */
export function clearEditorMarks(projectId: string): void {
  marksByProject.delete(projectId);
}
