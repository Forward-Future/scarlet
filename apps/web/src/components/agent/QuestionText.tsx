import { Fragment, useMemo, type ReactNode } from "react";
import type { TimeRange } from "@scarlet/timeline";
import { blurOnPointerClick } from "../../lib/hotkeys";
import { messageTimeSpans } from "../../lib/messageTimestamps";

export interface QuestionJumpFallback {
  label: string;
  active?: boolean;
  onOpen(): void;
  onHover?(on: boolean): void;
}

export interface QuestionTimeline {
  /** Working-cut duration in seconds, for finding clickable timestamps/ranges in the question text. */
  duration: number;
  /** The range currently highlighted on the timeline for this question, if any. */
  activeRange?: TimeRange;
  /**
   * Compact trailing jump pill shown when the question text itself names no timestamps
   * (e.g. a marked range, cut conflict, asked edit/call, or chosen moment).
   */
  fallback?: QuestionJumpFallback;
  /** Zooms, highlights, and plays a section mentioned in the question on the timeline. */
  onJump(range: TimeRange): void;
}

export function sameQuestionRange(a: TimeRange | undefined, b: TimeRange): boolean {
  return !!a && Math.abs(a.start - b.start) < 1e-3 && Math.abs(a.end - b.end) < 1e-3;
}

export function QuestionJumpPill({ label, active, trail, onClick, onHover }: {
  label: string;
  active?: boolean;
  trail?: boolean;
  onClick(): void;
  onHover?(on: boolean): void;
}) {
  const title = active ? `Replay ${label} on the timeline` : `Show ${label} on the timeline`;
  return <button
    type="button"
    className={`composer-ask-jump${trail ? " is-trail" : ""}${active ? " is-active" : ""}`}
    aria-current={active ? "true" : undefined}
    aria-label={`Show ${label} on the timeline`}
    title={title}
    data-log-control="question-jump"
    data-log-label="Jump to question section"
    onClick={e => {
      e.stopPropagation();
      blurOnPointerClick(e);
      onClick();
    }}
    onPointerEnter={onHover ? () => onHover(true) : undefined}
    onPointerLeave={onHover ? () => onHover(false) : undefined}>
    <svg className="composer-ask-jump-play" viewBox="0 0 10 10" aria-hidden="true">
      <path d="M2.2 1.4 8.6 5 2.2 8.6z" fill="currentColor" />
    </svg>
    <span>{label}</span>
  </button>;
}

/**
 * Renders Scarlet's question text with clickable inline timeline jump pills on any timestamps or ranges
 * mentioned in the question, or a compact trailing jump pill for the task's context section/edit when the
 * question text itself names no timestamps.
 */
export function QuestionText({ text, timeline }: { text: string; timeline?: QuestionTimeline }) {
  const spans = useMemo(
    () => timeline && timeline.duration > 0 ? messageTimeSpans(text, timeline.duration) : [],
    [text, timeline?.duration],
  );
  if (!timeline || (!spans.length && !timeline.fallback)) return <>{text}</>;
  if (!spans.length) {
    const fb = timeline.fallback!;
    return <>{text}{" "}<QuestionJumpPill label={fb.label} active={fb.active} trail onClick={fb.onOpen} onHover={fb.onHover} /></>;
  }
  const nodes: ReactNode[] = [];
  let cursor = 0;
  for (const span of spans) {
    if (span.start > cursor) nodes.push(<Fragment key={`t:${cursor}`}>{text.slice(cursor, span.start)}</Fragment>);
    nodes.push(
      <QuestionJumpPill
        key={`j:${span.start}`}
        label={span.text}
        active={sameQuestionRange(timeline.activeRange, span.range)}
        onClick={() => timeline.onJump(span.range)}
      />,
    );
    cursor = span.end;
  }
  if (cursor < text.length) nodes.push(<Fragment key={`t:${cursor}`}>{text.slice(cursor)}</Fragment>);
  return <>{nodes}</>;
}
