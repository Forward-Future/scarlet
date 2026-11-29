import { useRef } from "react";
import { useComparisonShortcut } from "../../lib/hotkeys";
import { ariaKeyShortcut, shortKeyLabel, useShortcutsStore } from "../../stores/shortcuts";

interface BeforeToggleProps {
  on: boolean;
  toggle(): void;
  shortcutActive: boolean;
  disabled?: boolean;
  flash?: boolean;
  /** Why this edit has no Before to play. The pill stays, dimmed, and says so on hover. */
  unavailable?: string;
}

/**
 * The current comparison owns both the button and its keyboard shortcut. It is one soft pill that reads Before and
 * After, the side playing lit, with its key at the end; a press anywhere on it, or the key, switches sides. An edit
 * with no Before keeps the pill, dimmed: it can still be pointed at and reached by keyboard, so its hover says why.
 */
export function BeforeToggle({ on, toggle, shortcutActive, disabled, flash, unavailable }: BeforeToggleProps) {
  const button = useRef<HTMLButtonElement>(null);
  const compareBinding = useShortcutsStore(s => s.bindings.compare);
  const keyLabel = shortKeyLabel(compareBinding);
  useComparisonShortcut(shortcutActive && !disabled && !unavailable, toggle, button);

  return (
    <button
      ref={button}
      type="button"
      className={flash ? "edit-card-before is-flash" : "edit-card-before"}
      data-log-control="toggle-before"
      aria-label="Before"
      aria-pressed={on && !unavailable}
      aria-disabled={unavailable ? true : undefined}
      aria-keyshortcuts={unavailable ? undefined : ariaKeyShortcut(compareBinding)}
      title={unavailable ? unavailable : on ? (keyLabel ? `Back to After (${keyLabel})` : "Back to After") : (keyLabel ? `Play Before (${keyLabel})` : "Play Before")}
      disabled={disabled}
      onClick={e => {
        // Give Space back to the player after a pointer click. Inside a dialog, keep shortcuts in that dialog.
        if (e.detail && !e.currentTarget.closest("dialog[open]")) e.currentTarget.blur();
        if (!unavailable) toggle();
      }}
    >
      <span className={on && !unavailable ? "edit-card-side-word is-on" : "edit-card-side-word"} aria-hidden>Before</span>
      <span className={on && !unavailable ? "edit-card-side-word" : "edit-card-side-word is-on"} aria-hidden>After</span>
      {keyLabel && <kbd aria-hidden>{keyLabel}</kbd>}
    </button>
  );
}
