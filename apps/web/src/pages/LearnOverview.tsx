import { hasLearnDraftContent, type LearnSession, type LearnVideo } from "@scarlet/shared";
import { Icon, InlineError, Spinner } from "../components/ui/primitives";
import { computerApi } from "../lib/computerApi";
import { clock } from "../lib/format";

/** Why a study can't go on. The engine's reason often ends its own sentence. */
export function failedVideoMessage(video: LearnVideo): string {
  const why = (video.error || "Couldn’t read video").trim();
  return `${video.name} · ${why}${/[.!?…]$/.test(why) ? "" : "."} Remove it to continue.`;
}

interface Props {
  session: LearnSession | null;
  saved: boolean;
  pending: string | undefined;
  error: string | null;
  stopped: boolean;
  disabled: boolean;
  onChoose: (finished?: LearnVideo) => void;
  onRemove: (video: LearnVideo) => void;
  onStudy: () => void;
  onStop?: () => void;
  onDetails: () => void;
}

function Example({ study, video, disabled, onChoose, onRemove }: Pick<Props, "onChoose" | "onRemove" | "disabled"> & {
  study: LearnSession;
  video: LearnVideo;
}) {
  const original = study.videos.find(v => v.originalFor === video.id);
  const frame = video.keyFrames[0];
  const image = frame ? computerApi().learnVideoKeyFrameUrl(study.id, video.id, frame.id, video.posterUpdatedAt)
    : video.posterUpdatedAt ? computerApi().learnVideoPosterUrl(study.id, video.id, video.posterUpdatedAt) : undefined;
  return (
    <li>
      <div className="learn-example">
        {image ? <img alt="" src={image} /> : video.status === "preparing" ? <Spinner /> : <Icon name="film" />}
        {video.duration !== undefined && <span>{clock(video.duration)}</span>}
        {!disabled && (
          <button type="button" title={original ? "Remove video and its original from this study" : "Remove video from this study"}
            aria-label={`Remove ${video.name}`} onClick={() => onRemove(video)}>
            <Icon name="x" size={13} />
          </button>
        )}
      </div>
      <div className="truncate mt-2" title={video.name}>{video.name.replace(/\.(mp4|mov|mkv|webm|m4v|avi|mpg|mpeg)$/i, "")}</div>
      {video.status === "failed" ? <span className="text-bad text-[13px]">Couldn’t read video</span> : original ? (
        <div className="flex items-center gap-1 text-[13px]" title={original.name}>
          <span className={original.status === "failed" ? "truncate text-bad" : "truncate"}>{original.status === "failed" ? "Original failed" : "✓ Original added"}</span>
          {!disabled && <button type="button" className="simple-link" aria-label={`Remove original for ${video.name}`}
            title={`Remove ${original.name} from this study`} onClick={() => onRemove(original)}><Icon name="x" size={12} /></button>}
        </div>
      ) : !disabled && (
        <button type="button" className="simple-link text-[13px]" aria-label={`Add original for ${video.name}`}
          onClick={() => onChoose(video)}>+ Add original</button>
      )}
    </li>
  );
}

function Choices({ study, finished }: { study: LearnSession; finished: LearnVideo[] }) {
  const { choices, finishedCount = 0 } = study.review ?? {};
  return (
    <>
      <h2>What I learned</h2>
      {choices?.length ? (
        <ul className="learn-review-rules">
          {choices.map(({ rule, videoIds, fromOriginal }, index) => (
            <li key={index}>
              <Icon name="check" size={14} />
              <span>{rule}</span>
              {(fromOriginal || finishedCount > 1) && (
                <small title={finished.filter(v => videoIds.includes(v.id)).map(v => v.name).join("\n")}>
                  {fromOriginal ? "From original" : `${videoIds.length} of ${finishedCount}`}
                </small>
              )}
            </li>
          ))}
        </ul>
      ) : (
        <p>{study.skillDraft.description || study.styleDraft.description || "Open Details to review your style and skill."}</p>
      )}
      {study.review?.note && <p>{study.review.note}</p>}
    </>
  );
}

export function LearnOverview({ session, saved, pending, error, stopped, disabled, onChoose, onRemove, onStudy, onStop, onDetails }: Props) {
  const videos = session?.videos ?? [];
  const finished = videos.filter(v => !v.originalFor);
  const failed = videos.find(v => v.status === "failed");
  const hasDraft = session && hasLearnDraftContent(session);
  return (
    <main className="learn-stage-pane learn-overview" aria-label="Learn from videos">
      {!finished.length && !hasDraft && !pending ? (
        <div className="learn-empty-inner">
          <span className="learn-empty-icon"><Icon name="upload" size={20} /></span>
          <h2>Drop one or more finished videos here</h2>
          <p>Scarlet will look for the editing choices you repeat.<br />You can add original recordings later.</p>
          <button type="button" className="btn-primary mt-2" disabled={disabled} onClick={() => onChoose()}>Choose videos</button>
          <button type="button" className="simple-link text-[13px]" onClick={onDetails}>Paste a link or add instructions</button>
          <InlineError>{error}</InlineError>
        </div>
      ) : (
        <div className="learn-study">
          {session && finished.length > 0 && (
            <section>
              <div className="flex items-center justify-between gap-3">
                <h2>{finished.length} finished {finished.length === 1 ? "video" : "videos"}</h2>
                {!disabled && <button type="button" className="simple-link text-[13px]" onClick={() => onChoose()}>+ Add videos</button>}
              </div>
              <ul className="learn-examples">
                {finished.map(video => <Example key={video.id} study={session} {...{ video, onChoose, onRemove, disabled }} />)}
              </ul>
            </section>
          )}
          <section>
            <InlineError>{error || (failed ? failedVideoMessage(failed) : null)}</InlineError>
            {pending ? (
              <div className="flex items-center gap-3" role="status">
                <Spinner className="size-4" />{pending}
                {onStop && <button type="button" className="simple-link ml-auto" onClick={onStop}>Stop</button>}
              </div>
            ) : saved ? (
              <div role="status">
                <h2>Saved for future videos</h2>
                <p>Your style and skill are ready to use together.</p>
              </div>
            ) : !failed && (session?.needsStudy || !hasDraft || stopped) ? (
              <button type="button" className="btn-primary" disabled={disabled} onClick={onStudy}>
                {stopped ? "Try again" : finished.length === 1 ? "Study video" : "Study videos"}
              </button>
            ) : session && hasDraft && !failed ? <Choices study={session} finished={finished} /> : null}
          </section>
        </div>
      )}
    </main>
  );
}
