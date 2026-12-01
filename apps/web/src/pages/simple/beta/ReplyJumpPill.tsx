import { clock as clockLabel } from "../../../lib/format";
import { blurOnPointerClick } from "../../../lib/hotkeys";

/**
 * Compact inline jump pill shown at the end of Scarlet's finished reply in the three-column layout.
 * Shows the edit's timestamp (`▶ 3:23`) when a reply made one edit, or the count (`▶ 4 edits`)
 * when it made several. Clicking opens/plays the edit and reveals/spotlights its rows in the Edits column.
 */
export function ReplyJumpPill({ count, time, active, onClick }: {
  count: number;
  time?: number;
  active?: boolean;
  onClick(): void;
}) {
  if (count <= 0) return null;
  const single = count === 1 && time !== undefined;
  const timeText = single ? clockLabel(time) : undefined;
  const label = single ? timeText! : `${count} edits`;
  const ariaLabel = single ? `See edit at ${timeText}` : `See ${count} edits`;
  const title = single
    ? (active ? "Replay on the timeline" : "Show on the timeline")
    : (active ? "Next edit from this reply" : `Show ${count} edits on the timeline`);
  return <button
    type="button"
    className={active ? "reply-jump-pill is-active" : "reply-jump-pill"}
    aria-current={single && active ? "true" : undefined}
    aria-pressed={!single && active ? true : undefined}
    aria-label={ariaLabel}
    title={title}
    data-log-control="reply-jump"
    data-log-label={single ? "Jump to edit" : "Jump to edits"}
    onClick={e => {
      e.stopPropagation();
      blurOnPointerClick(e);
      onClick();
    }}>
    <svg className="reply-jump-play" viewBox="0 0 10 10" aria-hidden="true">
      <path d="M2.2 1.4 8.6 5 2.2 8.6z" fill="currentColor" />
    </svg>
    <span>{label}</span>
  </button>;
}
