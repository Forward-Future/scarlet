import { useRef } from "react";
import type { ThreadEdit } from "@scarlet/shared";
import type { Timeline } from "@scarlet/timeline";
import { useReviewTimeline } from "../../components/review/useReviewTimeline";
import { firstKey } from "./types";

/**
 * The open edit as its cut is shown, with its request's edits. Every save lays the version before an open cut on the
 * latest video, so each one gives the cut a version the window has yet to read. Until it is in, the cut stays as it was:
 * without this the timeline was built for the video without the cut and then again for the cut, the editor's zoom went,
 * and the player changed twice, whenever Scarlet saved anything (2026-12-03).
 */
export function useSteadyCut(projectId: string, edit: ThreadEdit | undefined, edits: readonly ThreadEdit[], base: string | undefined, timeline: Timeline | null) {
  const own = edit?.rejected ? undefined : edit?.beforeCut?.version;
  const ownRead = useReviewTimeline(projectId, own, timeline);
  const baseRead = useReviewTimeline(projectId, own && base, timeline);
  const reading = !!own && ((!ownRead.timeline && !ownRead.error) || (!!base && !baseRead.timeline && !baseRead.error));
  const last = useRef<{ edit: ThreadEdit | undefined; edits: readonly ThreadEdit[] }>(undefined);
  const was = last.current;
  if (reading && was?.edit && firstKey(was.edit) === firstKey(edit!)) return was;
  // One that is still being read the first time has nothing to stay on.
  last.current = reading ? undefined : { edit, edits };
  return { edit, edits };
}
