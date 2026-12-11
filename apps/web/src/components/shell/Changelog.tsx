import { useState } from "react";
import { CHANGELOG, plainChange, type ChangelogDay } from "../../lib/changelog";
import { Icon } from "../ui/primitives";

/** How many changes from the latest day to show up front before folding the rest. */
const INITIAL_CHANGES = 5;

/** Show the latest changes up front without letting a busy day take over the page, and keep older days collapsible. */
export function Changelog({ days = CHANGELOG }: { days?: ChangelogDay[] }) {
  const [latest, ...earlier] = days;
  if (!latest) return null;

  return <section className="card about-changelog" aria-labelledby="changelog-heading">
    <div className="about-changelog-head">
      <h2 id="changelog-heading">What’s new</h2>
      <span className="about-changelog-date">{latest.date}</span>
    </div>
    <ExpandableChanges changes={latest.changes} limit={INITIAL_CHANGES} />
    {earlier.length > 0 && <details className="about-disclosure">
      <summary>Earlier changes<Icon name="chevron" size={12} /></summary>
      <div className="about-earlier-days">
        {earlier.map(day => <EarlierDay key={day.date} {...day} />)}
      </div>
    </details>}
  </section>;
}

export function ExpandableChanges({ changes, limit }: { changes: string[]; limit: number }) {
  const [expanded, setExpanded] = useState(false);
  // Don't hide a lone extra line behind a toggle; show all when at most one would fold.
  const canFold = changes.length > limit + 1;
  const visible = canFold && !expanded ? changes.slice(0, limit) : changes;
  const hiddenCount = changes.length - limit;

  return <>
    <ChangeList changes={visible} />
    {canFold && (
      <button
        type="button"
        className="about-changelog-more"
        aria-expanded={expanded}
        onClick={() => setExpanded(open => !open)}
      >
        {expanded ? "Show fewer" : `Show ${hiddenCount} more`}
      </button>
    )}
  </>;
}

function EarlierDay({ date, changes }: ChangelogDay) {
  // Most visits never open an older day. Build its list on first use and keep it
  // mounted so closing and reopening the history preserves the reader’s place.
  const [visited, setVisited] = useState(false);
  return <details className="about-release-day" onToggle={e => { if (e.currentTarget.open) setVisited(true); }}>
    <summary>
      <span className="about-release-date">{date}</span>
      <span className="about-release-meta">
        <span>{changes.length}</span>
        <Icon name="chevron" size={11} />
      </span>
    </summary>
    {visited && <ChangeList changes={changes} />}
  </details>;
}

function ChangeList({ changes }: { changes: string[] }) {
  return <ul className="about-change-list">
    {changes.map((change, index) => <li key={`${index}:${change}`}>{plainChange(change)}</li>)}
  </ul>;
}
