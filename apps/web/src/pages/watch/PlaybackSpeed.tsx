import { useId, useRef, useState } from "react";
import { player } from "../../lib/player";
import { usePopoverDismiss } from "../../lib/uiHooks";
import { SPEED_UP_RATES, usePlayerStore, type SpeedUpRate } from "../../stores/player";
import { ariaKeyShortcut, formatBinding, useShortcutsStore } from "../../stores/shortcuts";
import { PreferenceSelect } from "../../components/ui/PreferenceSelect";
import { Icon, Kbd } from "../../components/ui/primitives";

export const MIN_RATE = 0.25;
export const MAX_RATE = 3;
export const RATE_STEP = 0.25;
/** Fast speed applied by clicking the 1-click speed toggle from 1×. */
export const QUICK_TOGGLE_RATE = 2;

export const SPEED_UP_OPTIONS: { value: SpeedUpRate; label: string }[] = SPEED_UP_RATES.map(rate => ({
  value: rate,
  label: `${rate}×`,
}));

export function stepPlaybackRate(direction: -1 | 1, wrap = false) {
  const rate = usePlayerStore.getState().rate;
  let next = rate + direction * RATE_STEP;
  // Shift+L wraps from the slowest speed to the fastest.
  if (wrap && next > MAX_RATE) next = MIN_RATE;
  else if (wrap && next < MIN_RATE) next = MAX_RATE;
  next = Math.min(MAX_RATE, Math.max(MIN_RATE, next));
  if (next !== rate) player.setRate(next);
}

/** Each further L press adds this much speed once the fast speed is on. */
export const SPEED_UP_STEP = 0.5;

/** Plain L (or the user's speed-up shortcut) jumps from 1× to the editor's chosen fast speed (1.5× by default), and
 *  each press after that adds 0.5×. Past the fastest speed it comes back to 1×. */
export function toggleFastPlaybackRate() {
  const { rate, speedUpRate } = usePlayerStore.getState();
  const next = rate < speedUpRate ? speedUpRate : rate >= MAX_RATE ? 1 : Math.min(MAX_RATE, rate + SPEED_UP_STEP);
  if (next !== rate) player.setRate(next);
}

/** L from pause plays at 1×, whatever speed was left set. While playing, it speeds up as `toggleFastPlaybackRate`. */
export function playOrSpeedUp() {
  if (player.isPlaying()) return toggleFastPlaybackRate();
  if (usePlayerStore.getState().rate !== 1) player.setRate(1);
  player.play();
}

/** One-click speed button toggles between 1× and 2×; any other active speed or shuttle returns to 1×. */
export function toggleQuickPlaybackRate() {
  const { rate, shuttleRate } = usePlayerStore.getState();
  player.setRate(shuttleRate === 0 && rate === 1 ? QUICK_TOGGLE_RATE : 1);
}

export function PlaybackSpeed({ playable }: { playable: boolean }) {
  const rate = usePlayerStore(s => s.rate);
  const shuttleRate = usePlayerStore(s => s.shuttleRate);
  const speedUpRate = usePlayerStore(s => s.speedUpRate);
  const setSpeedUpRate = usePlayerStore(s => s.setSpeedUpRate);
  const speedDown = useShortcutsStore(s => s.bindings.speedDown);
  const speedUp = useShortcutsStore(s => s.bindings.speedUp);
  const [open, setOpen] = useState(false);
  const control = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const pointerSelect = useRef(false);
  const panelId = useId();
  const shortcutId = useId();

  usePopoverDismiss(open, control, trigger, () => setOpen(false));

  const shownRate = shuttleRate !== 0
    ? (shuttleRate < 0 ? `−${Math.abs(shuttleRate)}×` : `${shuttleRate}×`)
    : `${rate}×`;
  const active = shuttleRate !== 0 || rate !== 1;
  const toggleHint = active ? "Back to 1×" : `Play at ${QUICK_TOGGLE_RATE}×`;
  const downHint = speedDown === "Shift+L" ? "Shift L" : formatBinding(speedDown);
  const upHint = formatBinding(speedUp);

  return <div ref={control} className="playback-speed" data-active={active || undefined} data-open={open || undefined} onClick={e => {
    // A pointer adjustment hands Space back to the player. Keyboard users keep their place.
    // Don't blur the shortcut picker on click or its portaled listbox closes immediately on blur.
    if (e.detail > 0 && e.target instanceof Element && !e.target.closest('[role="combobox"], [role="listbox"]')) {
      e.target.closest("button")?.blur();
    }
  }}>
    <button type="button" className="btn-icon playback-speed-toggle"
      disabled={!playable}
      data-active={active || undefined}
      aria-pressed={active}
      aria-label={`Playback speed, ${shownRate}. ${toggleHint}`}
      title={toggleHint}
      onClick={() => {
        setOpen(false);
        toggleQuickPlaybackRate();
      }}>{shownRate}</button>
    <span className="playback-speed-sep" aria-hidden="true" />
    <button type="button" className="btn-icon playback-speed-trigger" ref={trigger}
      aria-label="More playback speeds" title="More speeds" aria-expanded={open} aria-controls={open ? panelId : undefined}
      onClick={() => setOpen(shown => !shown)}><Icon name="down" size={10} /></button>
    {open && <div className="playback-speed-panel" id={panelId} role="group" aria-label="Playback speed" data-escape-owner>
      <div className="playback-speed-stepper">
        <button type="button" className="btn-icon" aria-label="Decrease playback speed" aria-keyshortcuts={ariaKeyShortcut(speedDown)} title={downHint ? `Decrease playback speed (${downHint})` : "Decrease playback speed"}
          disabled={!playable || rate <= MIN_RATE} onClick={() => stepPlaybackRate(-1)}>−</button>
        <output>{rate}×</output>
        <button type="button" className="btn-icon" aria-label="Increase playback speed" title="Increase playback speed"
          disabled={!playable || rate >= MAX_RATE} onClick={() => stepPlaybackRate(1)}>+</button>
      </div>
      <div className="playback-speed-shortcut"
        onPointerDown={() => { pointerSelect.current = true; }}
        onKeyDown={() => { pointerSelect.current = false; }}>
        <label className="playback-speed-shortcut-label" htmlFor={shortcutId}>{upHint ? <><Kbd>{upHint}</Kbd> plays at</> : "Fast speed"}</label>
        <PreferenceSelect id={shortcutId} compact label="Speed-up shortcut speed" value={speedUpRate} options={SPEED_UP_OPTIONS}
          onChange={setSpeedUpRate}
          onClose={() => {
            if (pointerSelect.current) {
              pointerSelect.current = false;
              document.getElementById(shortcutId)?.blur();
            }
          }} />
      </div>
    </div>}
  </div>;
}
