import { blurOnPointerClick } from "../../lib/hotkeys";
import { usePlayerStore } from "../../stores/player";
import { SoundIcon } from "../../components/ui/MovingIcon";

/** Silences the player only: the video's own sound, exports and the Mac's volume stay as they are. */
export function MuteButton() {
  const muted = usePlayerStore(s => s.muted);
  const setMuted = usePlayerStore(s => s.setMuted);
  const label = muted ? "Unmute" : "Mute";
  return <button type="button" className="btn-icon" aria-label={label} title={label}
    onClick={e => { blurOnPointerClick(e); setMuted(!muted); }}>
    <SoundIcon muted={muted} />
  </button>;
}
