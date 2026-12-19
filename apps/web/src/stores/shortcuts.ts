import { nativePreferenceWriter } from "../lib/pendingSaves";
import { create } from "zustand";
import { desktop, isDesktop, type SavedShortcuts } from "../lib/desktop";
import { keepRecordedKeys, latinKey } from "../lib/keyLayout";
import { bindingTokens, isMacPlatform, OPEN_SETTINGS_BINDING, parseBinding, REPORT_PROBLEM_BINDING } from "../lib/shortcutLabels";
export { bindingTokens, isMacPlatform, OPEN_SETTINGS_BINDING, REPORT_PROBLEM_BINDING, shortKeyLabel } from "../lib/shortcutLabels";

export type ShortcutPresetId = "default" | "jkl";

export type ShortcutGroup = "playback" | "chat" | "review" | "project" | "marks";

export type ShortcutScope = "workspace" | "chat" | "marks" | "gesture";

export type WheelZoomBinding = "scroll" | "alt" | "mod" | "shift" | "off";
export type WheelPanBinding = "shift" | "scroll" | "alt" | "mod" | "sideways";

export const DEFAULT_WHEEL_ZOOM: WheelZoomBinding = "scroll";
export const DEFAULT_WHEEL_PAN: WheelPanBinding = "shift";
export const DEFAULT_STEP_BACK_MS = 1000;

export function stepBackLabel(ms: number) {
  return `Back ${ms / 1000} ${ms === 1000 ? "second" : "seconds"}`;
}

function validStepBackMs(ms: unknown): ms is number {
  return typeof ms === "number" && Number.isSafeInteger(ms) && ms > 0;
}

export type ShortcutActionId =
  | "playPause"
  | "shuttleBack"
  | "shuttleStop"
  | "shuttleForward"
  | "stepBack"
  | "stepForward"
  | "stepFrameBack"
  | "stepFrameForward"
  | "speedUp"
  | "speedDown"
  | "chatSend"
  | "chatBack"
  | "chatPause"
  | "chatForward"
  | "keep"
  | "revise"
  | "reject"
  | "applySuggestion"
  | "markDone"
  | "compare"
  | "prevEdit"
  | "nextEdit"
  | "zoomOut"
  | "zoomIn"
  | "zoomFit"
  | "aimChat"
  | "voiceHold"
  | "markFrame"
  | "clearRange"
  | "nudgeEdge"
  | "freeTrim"
  | "markTimeRange"
  | "markDraw"
  | "markBox"
  | "markPoint";

export interface ShortcutAction {
  id: ShortcutActionId;
  group: ShortcutGroup;
  what: string;
  /** Short hint shown beside the label in Settings. */
  detail?: string;
  where: string;
  scope: ShortcutScope;
  /** Chat-box shortcuts require a modifier so typing plain letters still works. */
  requiresModifier?: boolean;
}

export interface FixedShortcut {
  id: string;
  keys: string[];
  what: string;
  where: string;
}

export const SHORTCUT_GROUPS: { id: ShortcutGroup; label: string; detail?: string }[] = [
  { id: "playback", label: "Playback", detail: "Preview & shuttle" },
  { id: "chat", label: "While typing in chat" },
  { id: "review", label: "Reviewing edits", detail: "Edit, call & to-do cards" },
  { id: "project", label: "Project & timeline" },
  { id: "marks", label: "Frame marking", detail: "Tools while marking a frame" },
];

export const SHORTCUT_ACTIONS: ShortcutAction[] = [
  // Playback
  { id: "playPause", group: "playback", what: "Play / pause", where: "Preview", scope: "workspace" },
  { id: "shuttleBack", group: "playback", what: "Rewind (shuttle)", detail: "Tap for −1×, −2×, −4×", where: "Preview", scope: "workspace" },
  { id: "shuttleStop", group: "playback", what: "Stop / pause shuttle", detail: "Stops playback and resets to 1×", where: "Preview", scope: "workspace" },
  { id: "shuttleForward", group: "playback", what: "Play forward (shuttle)", detail: "Tap for 1×, 2×, 4×", where: "Preview", scope: "workspace" },
  { id: "stepBack", group: "playback", what: stepBackLabel(DEFAULT_STEP_BACK_MS), where: "Preview", scope: "workspace" },
  { id: "stepForward", group: "playback", what: "Forward 1 second", where: "Preview", scope: "workspace" },
  { id: "stepFrameBack", group: "playback", what: "Back 1 frame", where: "Preview", scope: "workspace" },
  { id: "stepFrameForward", group: "playback", what: "Forward 1 frame", where: "Preview", scope: "workspace" },
  { id: "speedUp", group: "playback", what: "Faster playback", detail: "From pause, plays at 1×; then fast speed, +0.5× each press up to 3×", where: "Preview", scope: "workspace" },
  { id: "speedDown", group: "playback", what: "Slower playback", detail: "3× down to 0.25×", where: "Preview", scope: "workspace" },

  // While typing in chat
  { id: "chatSend", group: "chat", what: "Send message", where: "Chat box", scope: "chat" },
  { id: "chatBack", group: "chat", what: "Rewind while typing", where: "Chat box", scope: "chat", requiresModifier: true },
  { id: "chatPause", group: "chat", what: "Play / pause while typing", where: "Chat box", scope: "chat", requiresModifier: true },
  { id: "chatForward", group: "chat", what: "Play forward while typing", where: "Chat box", scope: "chat", requiresModifier: true },

  // Reviewing edits
  { id: "keep", group: "review", what: "Keep the edit or call on screen", where: "Edit or call card", scope: "workspace" },
  { id: "revise", group: "review", what: "Revise what is on screen", where: "Edit, call or suggestion", scope: "workspace" },
  { id: "reject", group: "review", what: "Reject the edit or call on screen", where: "Edit or call card", scope: "workspace" },
  { id: "applySuggestion", group: "review", what: "Apply the suggestion on screen", detail: "Or Add on a to-do", where: "Suggestion or to-do", scope: "workspace" },
  { id: "markDone", group: "review", what: "Mark to-do done", where: "To-do card", scope: "workspace" },
  { id: "compare", group: "review", what: "Switch between Before and After", where: "Edit comparison", scope: "workspace" },
  { id: "prevEdit", group: "review", what: "Previous edit or call", where: "Edit or call card", scope: "workspace" },
  { id: "nextEdit", group: "review", what: "Next edit or call", where: "Edit or call card", scope: "workspace" },

  // Project & timeline
  { id: "zoomOut", group: "project", what: "Zoom timeline out", where: "Timeline", scope: "workspace" },
  { id: "zoomIn", group: "project", what: "Zoom timeline in", where: "Timeline", scope: "workspace" },
  { id: "zoomFit", group: "project", what: "Fit whole timeline", where: "Timeline", scope: "workspace" },
  { id: "aimChat", group: "project", what: "Type a message at the playhead", where: "In a project", scope: "workspace" },
  { id: "voiceHold", group: "project", what: "Hold to talk", where: "In a project", scope: "workspace" },
  { id: "markFrame", group: "project", what: "Mark the current frame", where: "Preview", scope: "workspace" },
  { id: "clearRange", group: "project", what: "Clear the marked range (also Esc or Delete)", where: "Timeline", scope: "workspace" },

  { id: "nudgeEdge", group: "project", what: "Move an edge 10 frames", detail: "With ← or →", where: "Edit or range handle", scope: "gesture" },
  { id: "freeTrim", group: "project", what: "Drag without snapping", detail: "Keep cuts apart", where: "Cut handle", scope: "gesture" },
  { id: "markTimeRange", group: "project", what: "Add a time or mark a range", detail: "Click or drag", where: "Timeline", scope: "gesture" },

  // Frame marking tools
  { id: "markDraw", group: "marks", what: "Draw freehand", where: "Frame marking", scope: "marks" },
  { id: "markBox", group: "marks", what: "Draw a box", where: "Frame marking", scope: "marks" },
  { id: "markPoint", group: "marks", what: "Drop a point", where: "Frame marking", scope: "marks" },
];

export const ACTION_BY_ID: Record<ShortcutActionId, ShortcutAction> = Object.fromEntries(
  SHORTCUT_ACTIONS.map(a => [a.id, a]),
) as Record<ShortcutActionId, ShortcutAction>;

export function shortcutLabel(id: ShortcutActionId, stepBackMs: number) {
  return id === "stepBack" ? stepBackLabel(stepBackMs) : ACTION_BY_ID[id].what;
}

const INTERFACE_ZOOM_BINDINGS = new Map<string, "in" | "out" | "reset">([
  ["Mod++", "in"],
  ["Mod+=", "in"],
  ["Mod+-", "out"],
  ["Mod+0", "reset"],
  // Some layouts need Shift to type the zero on the number row.
  ["Mod+Shift+0", "reset"],
]);

/** Only the platform shortcut changes the interface. Plain +, − and 0 belong to the timeline. */
export function interfaceZoomShortcut(e: KeyboardEvent, mac: boolean) {
  const modifier = mac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
  if (!modifier || e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
  return INTERFACE_ZOOM_BINDINGS.get(eventToBinding(e) ?? "");
}

export const FIXED_APP_SHORTCUTS: FixedShortcut[] = [
  { id: "openSettings", keys: OPEN_SETTINGS_BINDING.split("+"), what: "Open Settings", where: "Everywhere" },
  { id: "reportProblem", keys: REPORT_PROBLEM_BINDING.split("+"), what: "Report a problem", where: "Everywhere" },
  { id: "interfaceZoomIn", keys: ["Mod", "+"], what: "Zoom interface in", where: "Everywhere" },
  { id: "interfaceZoomOut", keys: ["Mod", "-"], what: "Zoom interface out", where: "Everywhere" },
  { id: "interfaceZoomReset", keys: ["Mod", "0"], what: "Reset interface zoom", where: "Everywhere" },
];

export const FIXED_SHORTCUTS: FixedShortcut[] = [
  ...FIXED_APP_SHORTCUTS,
  { id: "selectAll", keys: ["Mod", "A"], what: "Select all projects", where: "Projects" },
  { id: "findInSkill", keys: ["Mod", "F"], what: "Find in skill", where: "Skill Editor" },
  { id: "clearSelection", keys: ["Esc"], what: "Clear the selection", where: "Projects" },
  { id: "skillsMenu", keys: ["/"], what: "Choose an editing skill", where: "Start of an edit message" },
  { id: "closeCard", keys: ["Esc"], what: "Close what is on screen", where: "Edit, call or suggestion" },
  { id: "closeOverlay", keys: ["Esc"], what: "Close a popover or leave Settings", where: "Everywhere" },
  { id: "openHelp", keys: ["?"], what: "This list", where: "Everywhere" },
];

/** Canonical bindings that stay locked so dialogs, skills, and standard editing never break. */
export const RESERVED_BINDINGS = new Set([
  "Escape",
  "/",
  "Enter",
  "Tab",
  "?",
  OPEN_SETTINGS_BINDING,
  REPORT_PROBLEM_BINDING,
  ...INTERFACE_ZOOM_BINDINGS.keys(),
  "Mod+A",
  "Mod+C",
  "Mod+V",
  "Mod+X",
  "Mod+Z",
  "Mod+F",
]);

export type BindingMap = Record<ShortcutActionId, string | null>;

export const SHORTCUT_PRESETS: Record<ShortcutPresetId, {
  label: string;
  detail: string;
  bindings: BindingMap;
}> = {
  default: {
    label: "Scarlet default",
    detail: "Keep on K · Playback speed on L / Shift L",
    bindings: {
      playPause: "Space",
      shuttleBack: null,
      shuttleStop: null,
      shuttleForward: null,
      stepBack: "ArrowLeft",
      stepForward: "ArrowRight",
      stepFrameBack: "Shift+ArrowLeft",
      stepFrameForward: "Shift+ArrowRight",
      speedUp: "L",
      speedDown: "Shift+L",
      chatSend: "Enter",
      chatBack: "Mod+J",
      chatPause: "Mod+K",
      chatForward: "Mod+L",
      keep: "K",
      revise: "R",
      reject: "X",
      applySuggestion: "A",
      markDone: "D",
      compare: "\\",
      prevEdit: "ArrowUp",
      nextEdit: "ArrowDown",
      zoomOut: "-",
      zoomIn: "+",
      zoomFit: "0",
      aimChat: "N",
      voiceHold: "V",
      markFrame: "M",
      clearRange: "Alt+X",
      nudgeEdge: "Shift",
      freeTrim: "Shift",
      markTimeRange: "Shift",
      markDraw: "D",
      markBox: "B",
      markPoint: "P",
    },
  },
  jkl: {
    label: "Video editor (J/K/L)",
    detail: "J/K/L shuttle · Keep moves to A · Speed to [ / ]",
    bindings: {
      playPause: "Space",
      shuttleBack: "J",
      shuttleStop: "K",
      shuttleForward: "L",
      stepBack: "ArrowLeft",
      stepForward: "ArrowRight",
      stepFrameBack: "Shift+ArrowLeft",
      stepFrameForward: "Shift+ArrowRight",
      speedUp: "]",
      speedDown: "[",
      chatSend: "Enter",
      chatBack: "Mod+J",
      chatPause: "Mod+K",
      chatForward: "Mod+L",
      keep: "A",
      revise: "R",
      reject: "X",
      applySuggestion: "A",
      markDone: "D",
      compare: "\\",
      prevEdit: "ArrowUp",
      nextEdit: "ArrowDown",
      zoomOut: "-",
      zoomIn: "+",
      zoomFit: "0",
      aimChat: "N",
      voiceHold: "V",
      markFrame: "M",
      clearRange: "Alt+X",
      nudgeEdge: "Shift",
      freeTrim: "Shift",
      markTimeRange: "Shift",
      markDraw: "D",
      markBox: "B",
      markPoint: "P",
    },
  },
};

const STORAGE_KEY = "scarlet.shortcuts.v1";
const VALID_WHEEL_ZOOM = new Set<WheelZoomBinding>(["scroll", "alt", "mod", "shift", "off"]);
const VALID_WHEEL_PAN = new Set<WheelPanBinding>(["shift", "scroll", "alt", "mod", "sideways"]);

/** A preset the editor saved: every key, how far to jump back and how the timeline scrolls. */
export interface CustomPreset {
  id: string;
  name: string;
  bindings: Partial<BindingMap>;
  stepBackMs: number;
  wheelZoom: WheelZoomBinding;
  wheelPan: WheelPanBinding;
}

/** What the editor chose. `overrides` are their changes to the preset in use since it was picked or saved. */
interface ShortcutChoices {
  /** A built-in preset, or the id of one of `customPresets`. */
  preset: string;
  overrides: Partial<BindingMap>;
  stepBackMs: number;
  wheelZoom: WheelZoomBinding;
  wheelPan: WheelPanBinding;
  customPresets: CustomPreset[];
}

export const isBuiltInPreset = (id: string): id is ShortcutPresetId => Object.hasOwn(SHORTCUT_PRESETS, id);

export const GESTURE_KEYWORDS = "timeline keyframe modifier shift alt option command ctrl";
export const TIMELINE_MODIFIERS = ["Shift", "Alt", "Mod"] as const;

export function modifierLabel(binding: string | null, mac = isMacPlatform()) {
  if (binding === "Alt") return mac ? "Option" : "Alt";
  if (binding === "Mod") return mac ? "Command" : "Ctrl";
  return "Shift";
}

type ModifierState = Pick<KeyEventLike, "shiftKey" | "altKey" | "ctrlKey" | "metaKey">;

/** A gesture only takes the chosen modifier, leaving other key combinations alone. */
export function holdsModifier(event: ModifierState, binding: string | null, mac = isMacPlatform()) {
  const key = binding === "Mod" ? (mac ? "Meta" : "Control") : binding;
  return !!key && event.shiftKey === (key === "Shift") && event.altKey === (key === "Alt")
    && event.ctrlKey === (key === "Control") && event.metaKey === (key === "Meta");
}

export function edgeNudgeFrames(event: KeyEventLike, binding: string | null) {
  if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return 0;
  const direction = event.key === "ArrowLeft" ? -1 : 1;
  if (holdsModifier(event, binding)) return direction * 10;
  return event.shiftKey || event.altKey || event.ctrlKey || event.metaKey ? 0 : direction;
}

function readBindings(saved: unknown): Partial<BindingMap> {
  const out: Partial<BindingMap> = {};
  if (!saved || typeof saved !== "object") return out;
  for (const { id, scope } of SHORTCUT_ACTIONS) {
    const val = (saved as Record<string, unknown>)[id];
    if (scope === "gesture" && !TIMELINE_MODIFIERS.some(key => key === val)) continue;
    if (id === "chatSend" && val !== "Enter" && val !== "Mod+Enter") continue;
    // Earlier versions let the editor assign these now app-wide shortcuts.
    if (val === REPORT_PROBLEM_BINDING || (typeof val === "string" && INTERFACE_ZOOM_BINDINGS.has(val))) continue;
    if (val === null || (typeof val === "string" && val.length > 0)) out[id] = val;
  }
  return out;
}

function readPreferences(saved: { stepBackMs?: number; wheelZoom?: unknown; wheelPan?: unknown }) {
  const zoom = saved.wheelZoom as WheelZoomBinding, pan = saved.wheelPan as WheelPanBinding;
  return {
    stepBackMs: validStepBackMs(saved.stepBackMs) ? saved.stepBackMs : DEFAULT_STEP_BACK_MS,
    wheelZoom: VALID_WHEEL_ZOOM.has(zoom) ? zoom : DEFAULT_WHEEL_ZOOM,
    wheelPan: VALID_WHEEL_PAN.has(pan) ? pan : DEFAULT_WHEEL_PAN,
  };
}

/** Saved settings may come from another version of Scarlet: what this one can't read is left out, and the rest is kept. */
function readChoices(saved: Partial<SavedShortcuts>): ShortcutChoices {
  const customPresets = (Array.isArray(saved.customPresets) ? saved.customPresets : [])
    .filter(p => typeof p?.id === "string" && typeof p.name === "string" && !isBuiltInPreset(p.id))
    .map(p => ({ id: p.id, name: p.name, bindings: readBindings(p.bindings), ...readPreferences(p) }));
  const known = typeof saved.preset === "string" && (isBuiltInPreset(saved.preset) || customPresets.some(p => p.id === saved.preset));
  return { preset: known ? saved.preset! : "default", overrides: readBindings(saved.overrides), ...readPreferences(saved), customPresets };
}

function loadLocal(): ShortcutChoices {
  try {
    return readChoices(JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "{}") ?? {});
  } catch {
    return readChoices({});
  }
}

const saveNativeShortcuts = nativePreferenceWriter<SavedShortcuts>(saved => desktop.saveShortcuts(saved));
/**
 * The desktop app keeps these in a file of its own. The window's storage belongs to the address it was opened from and
 * can start empty after an update, so it is only a second copy.
 */
function persist({ preset, overrides, stepBackMs, wheelZoom, wheelPan, customPresets }: ShortcutChoices) {
  const saved: SavedShortcuts = { preset, overrides };
  if (stepBackMs !== DEFAULT_STEP_BACK_MS) saved.stepBackMs = stepBackMs;
  if (wheelZoom !== DEFAULT_WHEEL_ZOOM) saved.wheelZoom = wheelZoom;
  if (wheelPan !== DEFAULT_WHEEL_PAN) saved.wheelPan = wheelPan;
  if (customPresets.length > 0) saved.customPresets = customPresets;
  try {
    if (preset === "default" && Object.keys(overrides).length === 0 && Object.keys(saved).length === 2) localStorage.removeItem(STORAGE_KEY);
    else localStorage.setItem(STORAGE_KEY, JSON.stringify(saved));
  } catch { /* The native write can still succeed. */ }
  if (isDesktop()) saveNativeShortcuts(saved);
}

/**
 * `chosen` over `base`. An action the editor hasn't chosen a key for gives its own up to one they have: an update can
 * add a shortcut whose default is a key they already use.
 */
function layBindings(base: BindingMap, chosen: Partial<BindingMap>): BindingMap {
  const out = { ...base, ...chosen };
  for (const action of SHORTCUT_ACTIONS) {
    const own = out[action.id];
    if (action.id in chosen || !own) continue;
    if (SHORTCUT_ACTIONS.some(other => other.id in chosen && actionsConflict(action, other) && out[other.id] === own)) out[action.id] = null;
  }
  return out;
}

/** A preset as it was saved, before the editor's changes to it. */
export function presetBase(preset: string, customPresets: CustomPreset[]) {
  const custom = customPresets.find(p => p.id === preset);
  return {
    label: custom?.name ?? SHORTCUT_PRESETS[isBuiltInPreset(preset) ? preset : "default"].label,
    stepBackMs: custom?.stepBackMs ?? DEFAULT_STEP_BACK_MS,
    bindings: custom ? layBindings(SHORTCUT_PRESETS.default.bindings, custom.bindings) : SHORTCUT_PRESETS[isBuiltInPreset(preset) ? preset : "default"].bindings,
    wheelZoom: custom?.wheelZoom ?? DEFAULT_WHEEL_ZOOM,
    wheelPan: custom?.wheelPan ?? DEFAULT_WHEEL_PAN,
  };
}

const withBindings = (choices: ShortcutChoices) => ({
  ...choices,
  bindings: layBindings(presetBase(choices.preset, choices.customPresets).bindings, choices.overrides),
});

/** Keycap tokens for a timeline scroll-wheel action (for the ? reference sheet). */
export function wheelZoomTokens(binding: WheelZoomBinding, mac = isMacPlatform()): string[] {
  if (binding === "off") return ["Pinch"];
  if (binding === "scroll") return ["Scroll"];
  if (binding === "alt") return [mac ? "⌥" : "Alt", "Scroll"];
  if (binding === "mod") return [mac ? "⌘" : "Ctrl", "Scroll"];
  return [mac ? "⇧" : "Shift", "Scroll"];
}

/** Keycap tokens for scrolling along the timeline (for the ? reference sheet). */
export function wheelPanTokens(binding: WheelPanBinding, mac = isMacPlatform()): string[] {
  if (binding === "sideways") return ["Sideways scroll"];
  if (binding === "scroll") return ["Scroll"];
  if (binding === "alt") return [mac ? "⌥" : "Alt", "Scroll"];
  if (binding === "mod") return [mac ? "⌘" : "Ctrl", "Scroll"];
  return [mac ? "⇧" : "Shift", "Scroll"];
}

/** Human-readable label for a timeline wheel zoom binding. */
export function formatWheelZoom(binding: WheelZoomBinding, mac = isMacPlatform()): string {
  if (binding === "off") return "Pinch only";
  if (binding === "scroll") return "Scroll";
  if (binding === "alt") return mac ? "Option + scroll" : "Alt + scroll";
  if (binding === "mod") return mac ? "⌘ + scroll" : "Ctrl + scroll";
  return "Shift + scroll";
}

/** Tooltip on the timeline's zoom controls matching the current wheel zoom setting. */
export function timelineZoomWheelHint(binding: WheelZoomBinding, mac = isMacPlatform()): string {
  if (binding === "off") return "Pinch over the timeline to zoom";
  if (binding === "scroll") return "Scroll or pinch over the timeline to zoom";
  return `${formatWheelZoom(binding, mac)} or pinch over the timeline to zoom`;
}

/** Human-readable label for tooltips and badges (e.g. "K", "Shift L", "⌘ J", "Ctrl+J"). */
export function formatBinding(binding: string | null | undefined, mac = isMacPlatform()): string {
  if (!binding) return "";
  const tokens = bindingTokens(binding, mac);
  return tokens.join(mac ? " " : "+");
}

/** Standard ARIA `aria-keyshortcuts` value (e.g. "K", "Shift+L", "Meta+J Control+J"). */
export function ariaKeyShortcut(binding: string | null | undefined): string | undefined {
  if (!binding) return undefined;
  if (binding.includes("Mod+")) {
    return `${binding.replace("Mod+", "Meta+")} ${binding.replace("Mod+", "Control+")}`;
  }
  return binding;
}

/** Normalize the non-modifier key of a KeyboardEvent, handling Option/Alt dead-key characters on macOS via `code`. */
function eventMainKey(e: { key: string; code?: string; altKey: boolean }): string | null {
  // Before the keys that aren't shortcuts: macOS reports ⌥E, ⌥U, ⌥I, ⌥N and ⌥` as "Dead", and only `code` says which.
  if (e.altKey && e.code) {
    if (/^Key[A-Z]$/.test(e.code)) return e.code.slice(3);
    if (/^Digit[0-9]$/.test(e.code)) return e.code.slice(5);
    if (e.key === "Dead" && e.code === "Backquote") return "`";
  }
  if (["Meta", "Control", "Shift", "Alt", "CapsLock", "Dead", "Process", "Unidentified"].includes(e.key)) return null;
  if (e.key === " ") return "Space";
  if (e.key.length === 1) return e.key.toUpperCase();
  return e.key;
}

const SHIFT_IMPLICIT_SYMBOLS = new Set(["?", "!", "@", "#", "$", "%", "^", "&", "*", "(", ")", "_", "+", "{", "}", "|", ":", "\"", "<", ">", "~"]);

export interface KeyEventLike {
  key: string;
  code?: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
}

/** The binding a press spells by what it types, or null for modifier-only keys. */
function typedBinding(e: KeyEventLike): string | null {
  const main = eventMainKey(e);
  if (!main) return null;
  const mods: string[] = [];
  if (e.metaKey || e.ctrlKey) mods.push("Mod");
  if (e.altKey) mods.push("Alt");
  if (e.shiftKey && !SHIFT_IMPLICIT_SYMBOLS.has(main)) mods.push("Shift");
  return [...mods, main].join("+");
}

/** Whether an action was recorded with this press as it is typed ("К", or Shift+0 in French). The key is then its alone. */
function isRecorded(e: KeyEventLike): boolean {
  const typed = typedBinding(e);
  return !!typed && Object.values(useShortcutsStore.getState().bindings).includes(typed);
}
keepRecordedKeys(isRecorded);

/**
 * The press as shortcuts are written, when the keyboard in use can't type its key that way: the Latin letter, bracket or
 * backslash on a key of another alphabet, or a digit without the Shift that French needs for it. Null when it reads as typed.
 */
function byLayout(e: KeyEventLike): KeyEventLike | null {
  const { metaKey, ctrlKey, altKey, shiftKey } = e;
  // With Alt held, letters and digits already go by the key's place.
  if (altKey) return null;
  // On the number pad, and with ⌘ on a Mac, a key can report its digit either way: Shift is part of the shortcut there.
  const digit = shiftKey && !metaKey && /^[0-9]$/.test(e.key) && !!e.code?.startsWith("Digit");
  const key = digit ? e.key : latinKey(e);
  if (!key || isRecorded(e)) return null;
  return { key, metaKey, ctrlKey, altKey, shiftKey: shiftKey && !digit };
}

const SYMBOL = /^[\p{P}\p{S}]$/u;

/** Whether Option is only there to type a symbol, as a German Mac needs it for \ (⌥⇧7). Elsewhere Alt makes another shortcut. */
function typedWithOption(e: KeyEventLike): boolean {
  return e.altKey && !e.metaKey && !e.ctrlKey && SYMBOL.test(e.key) && isMacPlatform() && !isRecorded(e);
}

/** Convert a KeyboardEvent into a canonical binding string, or null for modifier-only keys. */
export function eventToBinding(e: KeyEventLike): string | null {
  // An action's symbol typed with Option stays that symbol, so Settings can say which action has it.
  if (typedWithOption(e) && Object.values(useShortcutsStore.getState().bindings).includes(e.key)) return e.key;
  return typedBinding(byLayout(e) ?? e);
}

/** True when `e` matches the canonical `binding`, by what it types first and then by `byLayout`. */
export function matchesBinding(
  e: KeyEventLike,
  binding: string | null | undefined,
): boolean {
  if (!binding) return false;
  if (matchesTyped(e, binding)) return true;
  const press = byLayout(e);
  return press ? matchesTyped(press, binding) : e.key === binding && typedWithOption(e);
}

function matchesTyped(e: KeyEventLike, binding: string): boolean {
  const { mods, main } = parseBinding(binding);
  const wantMod = mods.includes("Mod");
  const wantAlt = mods.includes("Alt");
  const wantShift = mods.includes("Shift");

  const hasMod = e.metaKey || e.ctrlKey;
  if (hasMod !== wantMod) return false;
  if (e.altKey !== wantAlt) return false;
  if (!SHIFT_IMPLICIT_SYMBOLS.has(main) && e.shiftKey !== wantShift) return false;

  const actual = eventMainKey(e);
  return actual === main;
}

/** Check whether a key event matches the active binding for `actionId`. */
export function matchesShortcut(
  e: KeyEventLike,
  actionId: ShortcutActionId,
): boolean {
  return matchesBinding(e, useShortcutsStore.getState().bindings[actionId]);
}

/**
 * True when a keyup event releases the main key of `actionId` (for push-to-talk hold keys like V), or a modifier its
 * binding needs: macOS sends no keyup for a letter while ⌘ is down, and a shifted symbol let go Shift-first reports
 * another character on its own keyup, so the modifier's keyup can be the only release there is.
 */
export function matchesShortcutRelease(
  e: Pick<KeyboardEvent, "key" | "code" | "altKey">,
  actionId: ShortcutActionId,
): boolean {
  const binding = useShortcutsStore.getState().bindings[actionId];
  if (!binding) return false;
  const { mods, main } = parseBinding(binding);
  if (e.key === "Meta" || e.key === "Control") return mods.includes("Mod");
  // On a Mac Option can be what types a symbol, as Shift is for others.
  if (e.key === "Alt") return mods.includes("Alt") || (SYMBOL.test(main) && isMacPlatform());
  if (e.key === "Shift") return mods.includes("Shift") || SHIFT_IMPLICIT_SYMBOLS.has(main);
  // A digit goes by its place too: in French the key reports another character once Shift is up.
  return eventMainKey(e) === main || latinKey(e) === main || e.code === `Digit${main}`;
}

/** True when a workspace shortcut is currently assigned to `binding`. */
function workspaceUsesBinding(bindings: BindingMap, binding: string, ignore?: ShortcutActionId): boolean {
  return SHORTCUT_ACTIONS.some(a => a.scope === "workspace" && a.id !== ignore && bindings[a.id] === binding);
}

/**
 * Match a timeline zoom key (`zoomIn`, `zoomOut`, `zoomFit`). When bound to `+` / `=` or `-` / `_`,
 * its unshifted/shifted twin on the same key also works unless another workspace shortcut claimed it.
 */
export function matchesZoomShortcut(e: KeyEventLike, id: "zoomIn" | "zoomOut" | "zoomFit"): boolean {
  const { bindings } = useShortcutsStore.getState();
  const binding = bindings[id];
  if (!binding) return false;
  if (matchesBinding(e, binding)) return true;
  const twin =
    id === "zoomIn" ? (binding === "+" ? "=" : binding === "=" ? "+" : null)
    : id === "zoomOut" ? (binding === "-" ? "_" : binding === "_" ? "-" : null)
    : null;
  return !!twin && !workspaceUsesBinding(bindings, twin, id) && matchesBinding(e, twin);
}

/** True when `a` and `b` can be active at the same time and therefore cannot share a key. */
function actionsConflict(a: ShortcutAction, b: ShortcutAction): boolean {
  // Each timeline gesture has a different target or input, so they can share a modifier.
  if (a.id === b.id || a.scope !== b.scope || a.scope === "gesture") return false;
  // Keep only appears on edit/call cards; Apply/Add and Mark done only appear on suggestion/to-do cards.
  const isKeepVsTodo =
    (a.id === "keep" && (b.id === "applySuggestion" || b.id === "markDone"))
    || (b.id === "keep" && (a.id === "applySuggestion" || a.id === "markDone"));
  return !isKeepVsTodo;
}

/** Every action that has `binding` and can't share it with `id`. Keep can share its key, so there can be two. */
function conflictingActions(bindings: BindingMap, id: ShortcutActionId, binding: string): ShortcutAction[] {
  return SHORTCUT_ACTIONS.filter(other => actionsConflict(ACTION_BY_ID[id], other) && bindings[other.id] === binding);
}

/** The key `id` would leave for `other` in a swap. Null when it has none, or an action that `other` can't share with stays on it. */
export function keyLeftFor(bindings: BindingMap, id: ShortcutActionId, other: ShortcutActionId): string | null {
  const key = bindings[id];
  return key && conflictingActions(bindings, other, key).every(a => a.id === id) ? key : null;
}

export interface BindingValidation {
  ok: boolean;
  conflictId?: ShortcutActionId;
  error?: string;
  warning?: string;
}

/** Validate assigning `binding` to `actionId` against current bindings. */
export function validateBinding(
  bindings: BindingMap,
  actionId: ShortcutActionId,
  binding: string,
  mac = isMacPlatform(),
): BindingValidation {
  const action = ACTION_BY_ID[actionId];
  if (action.scope === "gesture") return TIMELINE_MODIFIERS.some(key => key === binding)
    ? { ok: true } : { ok: false, error: "Choose a modifier from the list." };
  if (actionId === "chatSend") {
    if (binding === "Enter") return { ok: true };
    if (binding !== "Mod+Enter") return { ok: false, error: "Choose a send shortcut from the list." };
  }
  if (RESERVED_BINDINGS.has(binding)) {
    return { ok: false, error: `${formatBinding(binding, mac)} is a fixed system key and can’t be reassigned.` };
  }
  if (action.requiresModifier && !binding.includes("Mod+") && !binding.includes("Alt+")) {
    return {
      ok: false,
      error: `Shortcuts used while typing need ${mac ? "⌘ or ⌥" : "Ctrl or Alt"} so plain letters still type.`,
    };
  }
  const conflicts = conflictingActions(bindings, actionId, binding);
  if (conflicts[0]) {
    const { stepBackMs } = useShortcutsStore.getState();
    return {
      ok: false,
      // Sending has two choices. A swap could put a playback key on Send or make Enter start playback.
      conflictId: conflicts[0].id === "chatSend" || actionId === "chatSend" ? undefined : conflicts[0].id,
      error: `${formatBinding(binding, mac)} is currently used by ${conflicts.map(other => `“${shortcutLabel(other.id, stepBackMs)}”`).join(" and ")}.`,
    };
  }
  if (action.scope === "chat" && (binding === "Mod+ArrowLeft" || binding === "Mod+ArrowRight")) {
    return {
      ok: true,
      warning: mac
        ? `Saved ${formatBinding(binding, mac)}. Note: macOS normally uses ⌘ ← / ⌘ → to jump to the start or end of a line.`
        : `Saved ${formatBinding(binding, mac)}. Note: Windows and Linux normally use Ctrl+← / Ctrl+→ to jump by word.`,
    };
  }
  return { ok: true };
}

interface ShortcutsState extends ShortcutChoices {
  bindings: BindingMap;
  setPreset(preset: string): void;
  /** Save the current shortcuts and scrolling as a new preset and use it. Returns why it couldn't. */
  savePreset(name: string): string | null;
  /** Save the changes made since into the editor's preset in use. */
  updatePreset(): void;
  deletePreset(id: string): void;
  setBinding(id: ShortcutActionId, binding: string | null): void;
  setStepBackMs(ms: number): void;
  swapBindings(id: ShortcutActionId, otherId: ShortcutActionId, newBinding: string): void;
  replaceBinding(id: ShortcutActionId, otherId: ShortcutActionId, newBinding: string): void;
  setWheelZoom(next: WheelZoomBinding): void;
  setWheelPan(next: WheelPanBinding): void;
  resetTimelineScroll(): void;
  resetOne(id: ShortcutActionId): void;
  resetAll(): void;
}

export const useShortcutsStore = create<ShortcutsState>((set, get) => {
  const base = () => presetBase(get().preset, get().customPresets);
  const commit = (change: Partial<ShortcutChoices>) => {
    const { preset, overrides, stepBackMs, wheelZoom, wheelPan, customPresets } = get();
    const next = { preset, overrides, stepBackMs, wheelZoom, wheelPan, customPresets, ...change };
    persist(next);
    set(withBindings(next));
  };
  const override = (overrides: Partial<BindingMap>, stepBackMs = get().stepBackMs) => {
    const { bindings } = base();
    commit({ stepBackMs, overrides: Object.fromEntries(Object.entries(overrides).filter(([id, key]) => key !== bindings[id as ShortcutActionId])) });
  };
  /** Gives `id` a key that `otherId` has, and maybe one more action. In a swap they get the key `id` leaves, if they can. */
  const take = (id: ShortcutActionId, otherId: ShortcutActionId, key: string, swap: boolean) => {
    const { overrides, bindings } = get();
    const next = { ...overrides, [id]: key };
    for (const { id: other } of conflictingActions(bindings, id, key)) {
      const left = swap ? keyLeftFor({ ...bindings, ...next, [id]: bindings[id] }, id, other) : null;
      // One the editor never chose a key for gives its default up by itself, and has it again once it is free.
      if (left || other === otherId || other in overrides) next[other] = left;
    }
    override(next);
  };
  return {
    ...withBindings(loadLocal()),
    setPreset: (preset) => {
      const { preset: from, customPresets } = get();
      // Switching between built-ins changes only the keys, preserving the editor's jump and scrolling preferences.
      const { stepBackMs, wheelZoom, wheelPan } = presetBase(preset, customPresets);
      commit({ preset, overrides: {}, ...(isBuiltInPreset(from) && isBuiltInPreset(preset) ? {} : { stepBackMs, wheelZoom, wheelPan }) });
    },
    savePreset: (typed) => {
      const name = typed.trim();
      if (!name) return "Give the preset a name.";
      const { bindings, stepBackMs, wheelZoom, wheelPan, customPresets } = get();
      const taken = [...Object.values(SHORTCUT_PRESETS).map(p => p.label), ...customPresets.map(p => p.name)];
      if (taken.some(other => other.toLowerCase() === name.toLowerCase())) return `There is already a preset named “${name}”.`;
      const id = crypto.randomUUID();
      commit({ preset: id, overrides: {}, customPresets: [...customPresets, { id, name, bindings, stepBackMs, wheelZoom, wheelPan }] });
      return null;
    },
    updatePreset: () => {
      const { preset, bindings, stepBackMs, wheelZoom, wheelPan, customPresets } = get();
      if (isBuiltInPreset(preset)) return;
      commit({ overrides: {}, customPresets: customPresets.map(p => p.id === preset ? { ...p, bindings, stepBackMs, wheelZoom, wheelPan } : p) });
    },
    deletePreset: (id) => {
      if (get().preset === id) get().setPreset("default");
      commit({ customPresets: get().customPresets.filter(p => p.id !== id) });
    },
    setBinding: (id, binding) => override({ ...get().overrides, [id]: binding }),
    setStepBackMs: (ms) => {
      if (validStepBackMs(ms) && ms !== get().stepBackMs) commit({ stepBackMs: ms });
    },
    swapBindings: (id, otherId, newBinding) => take(id, otherId, newBinding, true),
    replaceBinding: (id, otherId, newBinding) => take(id, otherId, newBinding, false),
    setWheelZoom: (next) => {
      const { wheelZoom, wheelPan } = get();
      if (next === wheelZoom) return;
      let nextPan: WheelPanBinding = wheelPan;
      if (next !== "off" && next === wheelPan) {
        nextPan = wheelZoom === "off" ? "sideways" : wheelZoom;
      } else if (wheelZoom === "scroll" && next !== "scroll" && wheelPan === "shift") {
        nextPan = "scroll";
      }
      commit({ wheelZoom: next, wheelPan: nextPan });
    },
    setWheelPan: (next) => {
      const { wheelZoom, wheelPan } = get();
      if (next === wheelPan) return;
      let nextZoom: WheelZoomBinding = wheelZoom;
      if (next !== "sideways" && next === wheelZoom) {
        nextZoom = next === "scroll" && wheelPan === "shift"
          ? "alt"
          : wheelPan === "sideways" ? "off" : wheelPan;
      }
      commit({ wheelZoom: nextZoom, wheelPan: next });
    },
    resetTimelineScroll: () => {
      const { wheelZoom, wheelPan } = base();
      commit({ wheelZoom, wheelPan });
    },
    resetOne: (id) => {
      const { overrides, bindings } = get();
      const { bindings: saved, stepBackMs } = base();
      const restored = saved[id];
      const next = { ...overrides };
      delete next[id];
      if (restored) {
        const conflicts = conflictingActions(bindings, id, restored);
        // If resetting undoes a swap back to another action's default, restore it cleanly: one that moved there with `id` goes too.
        const along = conflicts.flatMap(({ id: other }) => {
          const own = saved[other];
          return own && own === bindings[id] ? conflictingActions(bindings, other, own).filter(a => a.id !== id) : [];
        });
        const now = { ...bindings, [id]: restored };
        const displaced = [...conflicts, ...along];
        for (const other of displaced) now[other.id] = null;
        // Each goes back to its own default when no other action has that key, and is unbound when one does, so no duplicate exists.
        for (const { id: other } of displaced) {
          const own = saved[other];
          now[other] = next[other] = own && !conflictingActions(now, other, own).length ? own : null;
        }
      }
      override(next, id === "stepBack" ? stepBackMs : get().stepBackMs);
    },
    resetAll: () => {
      const { stepBackMs, wheelZoom, wheelPan } = base();
      commit({ overrides: {}, stepBackMs, wheelZoom, wheelPan });
    },
  };
});

/** Use what the desktop app has saved. With nothing saved there yet, hand it what this window kept from an earlier version. */
export function restoreShortcuts(native: SavedShortcuts | null | undefined) {
  if (native) return useShortcutsStore.setState(withBindings(readChoices(native)));
  try {
    if (localStorage.getItem(STORAGE_KEY)) persist(useShortcutsStore.getState());
  } catch { /* Nothing was kept in this window. */ }
}

/** Reset the store cleanly in tests (also clears persisted localStorage). */
export function resetShortcutsStore() {
  const fresh = readChoices({});
  persist(fresh);
  useShortcutsStore.setState(withBindings(fresh));
}
