// Imports nothing: the start screen reads it before the editor is loaded, and hotkeys.ts loads the player.

/**
 * True while an input method (Japanese, Chinese, Korean…) is composing. Safari
 * reports the Enter that commits a composition with isComposing false but
 * keyCode 229, so check both before treating Enter as "send".
 */
export function isComposing(e: { nativeEvent?: KeyboardEvent; keyCode?: number; isComposing?: boolean }): boolean {
  return !!(e.nativeEvent?.isComposing ?? e.isComposing) || e.keyCode === 229;
}
