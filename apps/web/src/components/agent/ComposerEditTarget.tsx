import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { clock, playbackClock, preciseRange } from "../../lib/format";
import { isComposing } from "../../lib/hotkeys";
import type { MessageClock } from "../../lib/messageTimestamps";
import { player } from "../../lib/player";
import { usePlayerStore } from "../../stores/player";
import { useProjectStore } from "../../stores/project";
import { useRangePicker } from "../../stores/rangePicker";
import { useUiStore, type AgentContext } from "../../stores/ui";
import { scrubFrameUrl } from "../review/thumbs";
import { PreferenceSelect } from "../ui/PreferenceSelect";
import { Icon } from "../ui/primitives";
import { AimTimecode, ComposerAim } from "./ComposerAim";

export type CurrentFrame = () => { target: AgentContext; displayTime: number };

/** Only the open menu follows the playhead. Read the full precision position again when chosen. */
function FrameTime({ currentFrame }: { currentFrame: CurrentFrame }) {
  usePlayerStore(s => Math.floor(s.time));
  return <>{clock(currentFrame().displayTime)}</>;
}

function TargetPreview({ target, messageClock }: { target: AgentContext; messageClock: MessageClock }) {
  const media = useProjectStore(s => s.current?.media);
  const [failed, setFailed] = useState<string>();
  const timeline = target.version === messageClock.version ? messageClock.timeline : undefined;
  const src = timeline && media && scrubFrameUrl(undefined, timeline, media, target.time, true);
  return src && src !== failed
    ? <img className="composer-target-preview" src={src} alt="" draggable={false} onError={() => setFailed(src)} />
    : <span className="composer-target-preview"><Icon name={target.end === undefined ? "playhead" : "range"} /></span>;
}

type Choice = "whole" | "frame" | "range" | "selected";

/** A new edit may be about the video, the current frame or a selection. Existing replies own their own targets. */
export function ComposerEditTarget({ target, messageClock, currentFrame, disabled, onTarget, onClear }: {
  target: AgentContext | null;
  messageClock: MessageClock;
  currentFrame: CurrentFrame;
  disabled: boolean;
  onTarget(target: AgentContext | "whole"): void;
  onClear(): void;
}) {
  const control = useRef<HTMLDivElement>(null);
  const picking = useRangePicker(s => s.active);
  const cancel = useRangePicker(s => s.cancel);
  const owner = useUiStore(s => s.draftOwner);
  const atFrame = usePlayerStore(s => !!target && target.end === undefined && target.version === messageClock.version && target.time === s.time);
  // Leaving the workspace, changing drafts or watching another version abandons only the pending gesture.
  useLayoutEffect(() => cancel, [cancel, owner, messageClock.version]);
  useEffect(() => {
    if (!picking) return;
    const escape = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || isComposing(e) || document.querySelector(".timeline-slider[data-escape-owner]")) return;
      e.preventDefault();
      e.stopPropagation();
      cancel();
    };
    window.addEventListener("keydown", escape, true);
    return () => window.removeEventListener("keydown", escape, true);
  }, [picking, cancel]);

  if (picking) return <button type="button" className="composer-picking-range" data-escape-owner
    aria-label="Cancel range selection" title="Cancel range selection (Esc)" onClick={cancel}>
    <Icon name="range" size={15} />Selecting range<Icon name="x" size={12} />
  </button>;

  const choose = (value: Choice) => {
    if (value === "whole") return onTarget("whole");
    if (value === "range") return useRangePicker.getState().begin();
    if (value === "frame") {
      if (usePlayerStore.getState().playing) player.pause();
      onTarget(currentFrame().target);
    }
  };
  const menu = <PreferenceSelect<Choice> compact label="Edit target" disabled={disabled}
    className="composer-target-select" menuClassName="composer-target-options" attachedTo={control}
    value={!target ? "whole" : atFrame ? "frame" : "selected"} valueLabel={target ? "" : "Whole video"} valueIcon={null}
    title="Choose where to edit" onChange={choose}
    options={[
      { value: "whole", label: "Whole video", icon: <Icon name="film" size={16} /> },
      { value: "frame", label: "Current frame", icon: <Icon name="playhead" size={16} />, tag: <FrameTime currentFrame={currentFrame} /> },
      { value: "range", label: "Select range…", icon: <Icon name="range" size={16} />, divider: true },
    ]} />;
  if (!target) return <div ref={control} className="composer-timeline-label">{menu}</div>;

  const { time, end, markedRange } = target;
  const words = markedRange?.display?.words ?? (end === undefined ? clock(time) : preciseRange(time, end));
  const precise = markedRange?.display?.precise ?? (end === undefined ? playbackClock(time) : `${playbackClock(time)} – ${playbackClock(end)}`);
  const label = end === undefined ? `At ${words}` : `Range ${words}`;
  return <div ref={control} className="composer-aim-line composer-picked-target">
    <ComposerAim disabled={disabled} item={{
      key: label, name: label, onClear, clearLabel: end === undefined
        ? `Take “${label}” off: the message is about the whole video`
        : `Take the ${markedRange ? "marked " : ""}range ${words} off the message`,
      displayName: <>
        <TargetPreview target={target} messageClock={messageClock} />
        {end === undefined && <span>At</span>}
        <AimTimecode key={precise} value={words} precise={precise} />
        {menu}
      </>,
    }} />
  </div>;
}
