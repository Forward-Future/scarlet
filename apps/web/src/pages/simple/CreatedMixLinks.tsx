import { useState, type MouseEvent } from "react";
import { AspectGlyph } from "../../components/shell/VersionSwitcher";
import { StepMark } from "../../components/review/RunBundle";
import { Icon } from "../../components/ui/primitives";
import { errorMessage } from "../../lib/client";
import type { ResolvedCreatedMix } from "../../lib/createdMixes";
import { blurOnPointerClick } from "../../lib/hotkeys";

function MixTrailing({ mix, opening }: { mix: ResolvedCreatedMix; opening: boolean }) {
  if (mix.removed) return <span className="created-mix-status is-removed">Removed</span>;
  if (mix.current) return <span className="created-mix-status">Open now</span>;
  return <span className="created-mix-trailing">
    {opening ? (
      <span className="created-mix-status">Opening…</span>
    ) : mix.activity === "editing" ? (
      <span className="created-mix-badge is-editing">
        <StepMark state="working" />
        <span>Editing</span>
      </span>
    ) : mix.activity === "waiting" ? (
      <span className="created-mix-badge is-need">
        <span className="composer-ask-dot" aria-hidden="true" />
        <span>Needs your answer</span>
      </span>
    ) : mix.activity === "queued" ? (
      <span className="created-mix-badge">Queued</span>
    ) : (
      <span className="created-mix-open">Open</span>
    )}
    <span className="created-mix-chev" aria-hidden="true"><Icon name="chevron" size={12} /></span>
  </span>;
}

/**
 * Quiet monochrome link card shown in a thread whenever a request creates one or more new mixes.
 * Explicitly states that a new mix was created and links directly to it (following renames and live edit status).
 */
export function CreatedMixLinks({
  mixes,
  onOpen,
}: {
  mixes: readonly ResolvedCreatedMix[];
  onOpen?(branch: string): Promise<void> | void;
}) {
  const [openingBranch, setOpeningBranch] = useState<string | null>(null);
  const [failed, setFailed] = useState("");

  if (!mixes.length) return null;

  const open = async (e: MouseEvent<HTMLButtonElement>, branch: string) => {
    e.stopPropagation();
    blurOnPointerClick(e);
    if (!onOpen || openingBranch) return;
    setOpeningBranch(branch);
    setFailed("");
    try {
      await onOpen(branch);
    } catch (err) {
      setFailed(errorMessage(err));
    } finally {
      setOpeningBranch(null);
    }
  };

  if (mixes.length === 1) {
    const mix = mixes[0]!;
    const aspectLabel = mix.aspect && mix.aspect !== "custom" ? mix.aspect : undefined;
    const interactive = !!onOpen && !mix.removed && !mix.current && !!mix.branch;
    const content = <>
      <span className="created-mix-glyph" aria-hidden="true"><AspectGlyph aspect={mix.aspect} size={15} /></span>
      <span className="created-mix-body">
        <span className="created-mix-eyebrow">Created a new mix</span>
        <span className="created-mix-title-line">
          <span className="created-mix-name" title={interactive ? undefined : mix.name}>{mix.name}</span>
          {aspectLabel && <span className="created-mix-aspect">{aspectLabel}</span>}
        </span>
      </span>
      <MixTrailing mix={mix} opening={openingBranch === mix.branch} />
    </>;

    return <div className="created-mix-wrap">
      {interactive ? (
        <button
          type="button"
          className="created-mix-card"
          disabled={!!openingBranch}
          aria-label={`Open mix ${mix.name}`}
          title={`Open mix “${mix.name}”`}
          data-log-control="reply-open-mix"
          onClick={e => { void open(e, mix.branch!); }}
        >
          {content}
        </button>
      ) : (
        <div className={`created-mix-card is-static${mix.removed ? " is-removed" : ""}`}>
          {content}
        </div>
      )}
      {failed && <p className="simple-error created-mix-error" role="alert">Couldn’t open mix. {failed}</p>}
    </div>;
  }

  return <div className="created-mix-wrap">
    <div className="created-mix-group">
      <div className="created-mix-group-head">Created {mixes.length} new mixes</div>
      <div className="created-mix-list">
        {mixes.map(mix => {
          const aspectLabel = mix.aspect && mix.aspect !== "custom" ? mix.aspect : undefined;
          const interactive = !!onOpen && !mix.removed && !mix.current && !!mix.branch;
          const rowContent = <>
            <span className="created-mix-glyph is-compact" aria-hidden="true"><AspectGlyph aspect={mix.aspect} size={13} /></span>
            <span className="created-mix-title-line">
              <span className="created-mix-name" title={interactive ? undefined : mix.name}>{mix.name}</span>
              {aspectLabel && <span className="created-mix-aspect">{aspectLabel}</span>}
            </span>
            <MixTrailing mix={mix} opening={openingBranch === mix.branch} />
          </>;
          return interactive ? (
            <button
              key={mix.key}
              type="button"
              className="created-mix-row"
              disabled={!!openingBranch}
              aria-label={`Open mix ${mix.name}`}
              title={`Open mix “${mix.name}”`}
              data-log-control="reply-open-mix"
              onClick={e => { void open(e, mix.branch!); }}
            >
              {rowContent}
            </button>
          ) : (
            <div key={mix.key} className={`created-mix-row is-static${mix.removed ? " is-removed" : ""}`}>
              {rowContent}
            </div>
          );
        })}
      </div>
    </div>
    {failed && <p className="simple-error created-mix-error" role="alert">Couldn’t open mix. {failed}</p>}
  </div>;
}
