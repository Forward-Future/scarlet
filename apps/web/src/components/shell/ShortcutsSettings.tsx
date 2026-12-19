import { useEffect, useState } from "react";
import { isComposing, isTextEntry } from "../../lib/hotkeys";
import {
  bindingTokens,
  eventToBinding,
  FIXED_SHORTCUTS,
  formatBinding,
  GESTURE_KEYWORDS,
  isBuiltInPreset,
  isMacPlatform,
  keyLeftFor,
  modifierLabel,
  TIMELINE_MODIFIERS,
  presetBase,
  SHORTCUT_ACTIONS,
  SHORTCUT_GROUPS,
  SHORTCUT_PRESETS,
  shortcutLabel,
  useShortcutsStore,
  validateBinding,
  type ShortcutActionId,
  type ShortcutGroup,
  type WheelPanBinding,
  type WheelZoomBinding,
} from "../../stores/shortcuts";
import { PreferenceSelect } from "../ui/PreferenceSelect";
import { ConfirmDialog, Kbd } from "../ui/primitives";

type CategoryFilter = "all" | ShortcutGroup | "fixed";

interface RowNotice {
  actionId: ShortcutActionId;
  kind: "conflict" | "error" | "warning";
  binding?: string;
  conflictId?: ShortcutActionId;
  message: string;
}

const PRESET_OPTIONS: { value: string; label: string; detail: string }[] = [
  { value: "default", label: SHORTCUT_PRESETS.default.label, detail: SHORTCUT_PRESETS.default.detail },
  { value: "jkl", label: SHORTCUT_PRESETS.jkl.label, detail: SHORTCUT_PRESETS.jkl.detail },
];

function wheelZoomOptions(mac: boolean): { value: WheelZoomBinding; label: string; detail: string }[] {
  return [
    { value: "scroll", label: "Scroll", detail: "Normal vertical scroll zooms the timeline" },
    { value: "alt", label: mac ? "Option + scroll" : "Alt + scroll", detail: "Premiere / DaVinci style · normal scroll moves along timeline" },
    { value: "mod", label: mac ? "⌘ + scroll" : "Ctrl + scroll", detail: "Hold primary modifier while scrolling to zoom" },
    { value: "shift", label: "Shift + scroll", detail: "Hold Shift while scrolling to zoom" },
    { value: "off", label: "Pinch only", detail: "Only trackpad pinch zooms" },
  ];
}

function wheelPanOptions(mac: boolean): { value: WheelPanBinding; label: string; detail: string }[] {
  return [
    { value: "shift", label: "Sideways or Shift + scroll", detail: "Scarlet default · two-finger sideways or Shift + wheel" },
    { value: "scroll", label: "Normal scroll", detail: "Scroll up/down or sideways to move along the timeline" },
    { value: "alt", label: mac ? "Sideways or Option + scroll" : "Sideways or Alt + scroll", detail: "Hold modifier while scrolling to move along the timeline" },
    { value: "mod", label: mac ? "Sideways or ⌘ + scroll" : "Sideways or Ctrl + scroll", detail: "Hold primary modifier while scrolling to move along the timeline" },
    { value: "sideways", label: "Sideways only", detail: "Only horizontal scrolling moves along the timeline" },
  ];
}

const CATEGORIES: { id: CategoryFilter; label: string }[] = [
  { id: "all", label: "All" },
  { id: "playback", label: "Playback" },
  { id: "chat", label: "While typing" },
  { id: "review", label: "Review" },
  { id: "project", label: "Timeline" },
  { id: "marks", label: "Marking" },
  { id: "fixed", label: "Fixed" },
];

function StepBackField({ ms, onFocus }: { ms: number; onFocus(): void }) {
  const [draft, setDraft] = useState<string | null>(null);
  const seconds = draft === null ? ms / 1000 : Number(draft);
  return (
    <label className="inline-flex items-center gap-1.5">
      Back
      <input
        type="number"
        className="field shortcuts-step-back" data-save-on-blur=""
        aria-label="Jump back in seconds"
        min={0.001}
        step="any"
        value={draft ?? ms / 1000}
        onFocus={onFocus}
        onChange={e => setDraft(e.currentTarget.value)}
        onBlur={e => {
          useShortcutsStore.getState().setStepBackMs(Math.round(e.currentTarget.valueAsNumber * 1000));
          setDraft(null);
        }}
        onKeyDown={e => {
          if (isComposing(e.nativeEvent) || (e.key !== "Enter" && e.key !== "Escape")) return;
          e.preventDefault();
          e.stopPropagation();
          if (e.key === "Escape") e.currentTarget.value = String(ms / 1000);
          e.currentTarget.blur();
        }}
      />
      {seconds === 1 ? "second" : "seconds"}
    </label>
  );
}

export function ShortcutsSettings({ revealAction }: { revealAction?: string }) {
  const preset = useShortcutsStore(s => s.preset);
  const overrides = useShortcutsStore(s => s.overrides);
  const bindings = useShortcutsStore(s => s.bindings);
  const stepBackMs = useShortcutsStore(s => s.stepBackMs);
  const wheelZoom = useShortcutsStore(s => s.wheelZoom);
  const wheelPan = useShortcutsStore(s => s.wheelPan);
  const customPresets = useShortcutsStore(s => s.customPresets);
  const setPreset = useShortcutsStore(s => s.setPreset);
  const savePreset = useShortcutsStore(s => s.savePreset);
  const updatePreset = useShortcutsStore(s => s.updatePreset);
  const deletePreset = useShortcutsStore(s => s.deletePreset);
  const setBinding = useShortcutsStore(s => s.setBinding);
  const swapBindings = useShortcutsStore(s => s.swapBindings);
  const replaceBinding = useShortcutsStore(s => s.replaceBinding);
  const setWheelZoom = useShortcutsStore(s => s.setWheelZoom);
  const setWheelPan = useShortcutsStore(s => s.setWheelPan);
  const resetTimelineScroll = useShortcutsStore(s => s.resetTimelineScroll);
  const resetOne = useShortcutsStore(s => s.resetOne);
  const resetAll = useShortcutsStore(s => s.resetAll);

  const [category, setCategory] = useState<CategoryFilter>("all");
  const [query, setQuery] = useState("");
  // An existing filter may hide a shortcut chosen in the Settings sidebar.
  useEffect(() => {
    if (revealAction) {
      setCategory("all");
      setQuery("");
    }
  }, [revealAction]);
  const [recordingId, setRecordingId] = useState<ShortcutActionId | null>(null);
  const [notice, setNotice] = useState<RowNotice | null>(null);
  /** The name being typed for a new preset, and why the last one was refused. */
  const [naming, setNaming] = useState<{ name: string; error?: string | null } | null>(null);
  const [switchTo, setSwitchTo] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);

  const mac = isMacPlatform();
  const modifierOptions = TIMELINE_MODIFIERS.map(value => ({ value, label: modifierLabel(value, mac) }));
  const sendOptions = [
    { value: "Enter", label: "Enter", detail: "Shift+Enter starts a new line" },
    { value: "Mod+Enter", label: formatBinding("Mod+Enter", mac), detail: "Enter starts a new line" },
  ];
  const builtIn = isBuiltInPreset(preset);
  const base = presetBase(preset, customPresets);
  const keysCustomized = Object.keys(overrides).length > 0;
  const wheelCustomized = wheelZoom !== base.wheelZoom || wheelPan !== base.wheelPan;
  const stepCustomized = stepBackMs !== base.stepBackMs;
  const customized = keysCustomized || wheelCustomized || stepCustomized;
  const presetCustomized = keysCustomized || (!builtIn && customized);
  const nameOf = (id: ShortcutActionId) => shortcutLabel(id, stepBackMs);

  function pickPreset(next: string) {
    setPreset(next);
    setRecordingId(null);
    setNotice(null);
  }

  useEffect(() => {
    if (!recordingId) return;
    const onKeyDown = (e: KeyboardEvent) => {
      // A report can open while the editor is recording a new shortcut. Its text belongs to the dialog.
      if (isComposing(e) || (e.target instanceof Element && e.target.closest("dialog[open]"))) return;
      e.preventDefault();
      e.stopPropagation();
      // The press that started the recording, still held down.
      if (e.repeat) return;
      if (e.key === "Escape") {
        setRecordingId(null);
        setNotice(null);
        return;
      }
      const combo = eventToBinding(e);
      if (!combo) return;

      const currentBindings = useShortcutsStore.getState().bindings;
      if (currentBindings[recordingId] === combo) {
        setRecordingId(null);
        setNotice(null);
        return;
      }

      const check = validateBinding(currentBindings, recordingId, combo, mac);
      if (!check.ok && check.conflictId) {
        setRecordingId(null);
        setNotice({
          actionId: recordingId,
          kind: "conflict",
          binding: combo,
          conflictId: check.conflictId,
          message: check.error!,
        });
        return;
      }
      if (!check.ok) {
        setNotice({
          actionId: recordingId,
          kind: "error",
          binding: combo,
          message: check.error!,
        });
        return;
      }

      setBinding(recordingId, combo);
      setRecordingId(null);
      setNotice(check.warning ? { actionId: recordingId, kind: "warning", binding: combo, message: check.warning } : null);
    };
    // Typing in either search field must never assign a key to the last shortcut clicked.
    const stopOnTextEntry = (e: FocusEvent) => {
      if (isTextEntry(e.target)) setRecordingId(null);
    };
    window.addEventListener("focusin", stopOnTextEntry);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("focusin", stopOnTextEntry);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [recordingId, mac, setBinding]);

  const search = query.trim().toLowerCase();
  const visibleGroups = SHORTCUT_GROUPS.filter(g => category === "all" || category === g.id);
  const showFixed = category === "all" || category === "fixed";

  const filteredFixed = showFixed
    ? FIXED_SHORTCUTS.filter(item => {
        if (!search) return true;
        const keyText = bindingTokens(item.keys.join("+"), mac).join(" ").toLowerCase();
        return item.what.toLowerCase().includes(search) || item.where.toLowerCase().includes(search) || keyText.includes(search);
      })
    : [];

  const groupRows = visibleGroups.map(group => ({
    group,
    actions: SHORTCUT_ACTIONS.filter(action => {
      if (action.group !== group.id) return false;
      if (!search) return true;
      if (action.id === "chatSend" && sendOptions.some(o => o.label.toLowerCase().includes(search))) return true;
      if (action.scope === "gesture" && GESTURE_KEYWORDS.includes(search)) return true;
      const keyStr = formatBinding(bindings[action.id], mac).toLowerCase();
      return (
        nameOf(action.id).toLowerCase().includes(search)
        || (action.id === "stepBack" && action.what.toLowerCase().includes(search))
        || (action.detail?.toLowerCase().includes(search) ?? false)
        || action.where.toLowerCase().includes(search)
        || keyStr.includes(search)
      );
    }),
  })).filter(g => g.actions.length > 0);

  const nothingMatches = groupRows.length === 0 && filteredFixed.length === 0;

  return (
    <div className="space-y-4" data-escape-owner={recordingId || naming ? "" : undefined}>
      <ConfirmDialog
        open={switchTo !== null}
        onClose={() => setSwitchTo(null)}
        onConfirm={() => pickPreset(switchTo!)}
        title="Switch presets?"
        body={`Your changes to “${base.label}” aren’t saved in a preset, so switching drops them. To keep them, cancel and save them first.`}
        confirmLabel="Switch"
      />
      <ConfirmDialog
        open={deleting}
        onClose={() => setDeleting(false)}
        onConfirm={() => { deletePreset(preset); setRecordingId(null); setNotice(null); }}
        title={`Delete “${base.label}”?`}
        body="Your shortcuts go back to Scarlet default."
        confirmLabel="Delete"
        danger
      />

      <section className="card shortcuts-editor-card" aria-labelledby="shortcuts-preset-heading">
        <div className={`shortcuts-preset-card shortcuts-card-head${naming ? " is-naming" : ""}`}>
          <div className="shortcuts-card-head-row">
            <h2 id="shortcuts-preset-heading" className="sr-only">Keyboard shortcuts</h2>
            <div className="shortcuts-preset-controls">
              <div className="shortcuts-preset-field">
                <label className="shortcuts-preset-label" htmlFor="shortcut-preset">Preset</label>
                <PreferenceSelect
                  id="shortcut-preset"
                  className="shortcuts-select shortcuts-preset-select"
                  value={preset}
                  valueLabel={presetCustomized ? `${base.label} (Custom)` : undefined}
                  title={presetCustomized ? `${base.label} (Custom)` : base.label}
                  options={[...PRESET_OPTIONS, ...customPresets.map(p => ({ value: p.id, label: p.name, detail: "Saved by you · keys, jump back and scrolling" }))]}
                  onChange={next => {
                    const losesPreferences = (wheelCustomized || stepCustomized) && !(builtIn && isBuiltInPreset(next));
                    if (keysCustomized || losesPreferences) setSwitchTo(next);
                    else pickPreset(next);
                  }}
                />
              </div>
              <div className="shortcuts-preset-actions">
                {naming ? (
                  <form
                    onSubmit={e => {
                      e.preventDefault();
                      const error = savePreset(naming.name);
                      setNaming(error ? { ...naming, error } : null);
                    }}
                    onKeyDown={e => {
                      if (e.key !== "Escape" || isComposing(e.nativeEvent)) return;
                      e.stopPropagation();
                      setNaming(null);
                    }}
                  >
                    <input
                      autoFocus
                      className="field"
                      aria-label="Preset name"
                      placeholder="Preset name"
                      maxLength={60}
                      value={naming.name}
                      onChange={e => setNaming({ name: e.target.value })}
                    />
                    <button type="submit" className="btn-primary shortcuts-head-btn" disabled={!naming.name.trim()}>Save</button>
                    <button type="button" className="btn-ghost shortcuts-head-btn" onClick={() => setNaming(null)}>Cancel</button>
                  </form>
                ) : (
                  <>
                    {!builtIn && presetCustomized && <button type="button" className="btn-primary shortcuts-head-btn" onClick={updatePreset}>Save changes</button>}
                    <button type="button" className="btn-ghost shortcuts-head-btn" onClick={() => { setRecordingId(null); setNaming({ name: "" }); }}>Save as preset</button>
                    {!builtIn && <button type="button" className="btn-ghost shortcuts-head-btn" onClick={() => setDeleting(true)}>Delete</button>}
                  </>
                )}
              </div>
            </div>
          </div>
          {naming?.error && <p className="shortcuts-preset-error" role="alert">{naming.error}</p>}
        </div>

        <div className="shortcuts-toolbar">
          <div className="shortcuts-categories" role="group" aria-label="Shortcut categories">
            {CATEGORIES.map(cat => (
              <button
                key={cat.id}
                type="button"
                className="shortcuts-cat-pill"
                aria-pressed={category === cat.id}
                onClick={() => setCategory(cat.id)}
              >
                {cat.label}
              </button>
            ))}
          </div>
          <div className="shortcuts-toolbar-right">
            <input
              type="search"
              className="field shortcuts-search"
              aria-label="Filter shortcuts"
              placeholder="Filter shortcuts…"
              value={query}
              onChange={e => setQuery(e.target.value)}
            />
            <button
              type="button"
              className="btn-ghost"
              disabled={!customized}
              onClick={() => {
                resetAll();
                setRecordingId(null);
                setNotice(null);
              }}
            >
              Reset all
            </button>
          </div>
        </div>

        <div className="shortcuts-body">
          {groupRows.map(({ group, actions }) => (
            <div key={group.id} className="shortcuts-group">
              <div className="shortcuts-group-head">
                <span className="eyebrow">{group.label}</span>
              </div>
              {actions.map(action => {
                const binding = bindings[action.id];
                const isRecording = recordingId === action.id;
                const isModified = action.id in overrides || (action.id === "stepBack" && stepCustomized);
                const what = nameOf(action.id);
                const movedByPreset = !isModified && preset === "jkl" && SHORTCUT_PRESETS.jkl.bindings[action.id] !== SHORTCUT_PRESETS.default.bindings[action.id];
                const rowNotice = notice?.actionId === action.id ? notice : null;
                const tokens = bindingTokens(binding, mac);
                const detail = action.id === "chatSend" ? sendOptions.find(o => o.value === binding)?.detail : action.detail;

                return (
                  <div key={action.id} className="shortcuts-row" data-shortcut-id={action.id}>
                    <div className="shortcuts-row-main">
                      <div className="shortcuts-row-label">
                        <span className="shortcuts-row-name">
                          {action.id === "stepBack" ? (
                            <StepBackField ms={stepBackMs} onFocus={() => { setRecordingId(null); setNotice(null); }} />
                          ) : <span>{what}</span>}
                          {isModified && <span className="shortcuts-mod-dot" title="Customized" aria-hidden />}
                        </span>
                        {detail && <span className="shortcuts-row-detail"><span className="dot-sep" aria-hidden="true">· </span>{detail}</span>}
                        {movedByPreset && <span className="shortcuts-preset-tag">J/K/L</span>}
                      </div>
                      <div className="shortcuts-row-keys">
                        {isModified && !isRecording && (
                          <button
                            type="button"
                            className="shortcuts-row-reset"
                            aria-label={`Reset ${what}`}
                            title="Reset to preset default"
                            onClick={() => {
                              resetOne(action.id);
                              if (notice?.actionId === action.id) setNotice(null);
                            }}
                          >
                            ↺
                          </button>
                        )}
                        {isRecording && binding !== null && (
                          <button
                            type="button"
                            className="btn-quiet shortcuts-inline-btn"
                            onClick={() => {
                              setBinding(action.id, null);
                              setRecordingId(null);
                              setNotice(null);
                            }}
                          >
                            Clear
                          </button>
                        )}
                        {action.id === "chatSend" || action.scope === "gesture" ? (
                          <PreferenceSelect
                            label={action.scope === "gesture" ? `Modifier for ${what}` : "Send message with"}
                            className="shortcuts-select"
                            compact
                            value={binding ?? (action.scope === "gesture" ? "Shift" : "Enter")}
                            options={action.scope === "gesture" ? modifierOptions : sendOptions}
                            onChange={next => {
                              setRecordingId(null);
                              const check = validateBinding(bindings, action.id, next, mac);
                              if (check.ok) setBinding(action.id, next);
                              setNotice(check.ok ? null : { actionId: action.id, kind: "error", message: check.error! });
                            }}
                          />
                        ) : <button
                          type="button"
                          className={`shortcuts-key-btn${isRecording ? " is-recording" : ""}`}
                          aria-label={isRecording ? `Press new shortcut for ${what}` : `Change shortcut for ${what}`}
                          aria-pressed={isRecording}
                          title={isRecording ? "Press keys, or Esc to cancel" : "Click to change shortcut"}
                          // Held after it was picked, Space or Enter would press the button and record again.
                          onKeyDown={e => { if (e.repeat && (e.key === " " || e.key === "Enter")) e.preventDefault(); }}
                          onClick={() => {
                            setRecordingId(cur => (cur === action.id ? null : action.id));
                            setNotice(null);
                          }}
                        >
                          {isRecording ? (
                            <span className="shortcuts-recording-label">
                              <span className="shortcuts-rec-dot" aria-hidden />
                              Press keys…
                            </span>
                          ) : tokens.length > 0 ? (
                            <span className="inline-flex gap-1">
                              {tokens.map((t, i) => <Kbd key={`${t}-${i}`}>{t}</Kbd>)}
                            </span>
                          ) : (
                            <span className="shortcuts-unbound">Unassigned</span>
                          )}
                        </button>}
                      </div>
                    </div>

                    {rowNotice && (
                      <div className="shortcuts-notice" role={rowNotice.kind === "warning" ? "status" : "alert"}>
                        <span>{rowNotice.message}</span>
                        <div className="shortcuts-notice-actions">
                          {rowNotice.kind === "conflict" && rowNotice.conflictId && rowNotice.binding && (
                            <>
                              {keyLeftFor(bindings, action.id, rowNotice.conflictId) !== null && (
                                <button
                                  type="button"
                                  className="btn-primary shortcuts-inline-btn"
                                  onClick={() => {
                                    swapBindings(action.id, rowNotice.conflictId!, rowNotice.binding!);
                                    setNotice(null);
                                  }}
                                >
                                  Swap keys
                                </button>
                              )}
                              <button
                                type="button"
                                className="btn-ghost shortcuts-inline-btn"
                                onClick={() => {
                                  replaceBinding(action.id, rowNotice.conflictId!, rowNotice.binding!);
                                  setNotice(null);
                                }}
                              >
                                Use {formatBinding(rowNotice.binding, mac)} here
                              </button>
                            </>
                          )}
                          <button
                            type="button"
                            className="btn-quiet shortcuts-inline-btn"
                            onClick={() => setNotice(null)}
                          >
                            {rowNotice.kind === "conflict" ? "Cancel" : "Dismiss"}
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          ))}

          {filteredFixed.length > 0 && (
            <div className="shortcuts-group">
              <div className="shortcuts-group-head">
                <span className="eyebrow">Fixed system keys</span>
                <span className="shortcuts-group-detail">Stay locked so dialogs and typing always work</span>
              </div>
              {filteredFixed.map(item => (
                <div key={item.id} className="shortcuts-row is-fixed">
                  <div className="shortcuts-row-main">
                    <div className="shortcuts-row-label">
                      <span>{item.what}</span>
                    </div>
                    <span className="shortcuts-row-where">{item.where}</span>
                    <div className="shortcuts-row-keys">
                      <span className="shortcuts-fixed-tag">Fixed</span>
                      <span className="shortcuts-key-static inline-flex gap-1">
                        {bindingTokens(item.keys.join("+"), mac).map((k, i) => (
                          <Kbd key={`${k}-${i}`}>{k}</Kbd>
                        ))}
                      </span>
                    </div>
                  </div>
                </div>
              ))}
            </div>
          )}

          {nothingMatches && (
            <p className="py-6 text-center text-[12.5px] text-muted">
              No shortcuts match “{query}”.
            </p>
          )}
        </div>

        <div className="shortcuts-footer">
          <span>
            {recordingId
              ? `Listening for “${nameOf(recordingId)}” — press your new key combination, or Esc to cancel.`
              : "Click any key pill to rebind it. Changes save right away."}
          </span>
          <span>
            {SHORTCUT_ACTIONS.filter(a => bindings[a.id] !== null).length} active · {FIXED_SHORTCUTS.length} fixed
          </span>
        </div>
      </section>

      <section className="card shortcuts-scroll-card" aria-labelledby="shortcuts-scroll-heading">
        <div className="shortcuts-scroll-row">
          <div className="shortcuts-scroll-heading">
            <div className="shortcuts-scroll-title-row">
              <h2 id="shortcuts-scroll-heading">Timeline scrolling</h2>
              {wheelCustomized && (
                <button
                  type="button"
                  className="btn-quiet shortcuts-inline-btn"
                  onClick={resetTimelineScroll}
                >
                  Reset scroll
                </button>
              )}
            </div>
            <p>Trackpad pinch always zooms.</p>
          </div>
          <div className="shortcuts-scroll-fields">
            <div className="min-w-0">
              <label className="label" htmlFor="timeline-wheel-zoom">Zoom timeline</label>
              <PreferenceSelect
                id="timeline-wheel-zoom"
                className="shortcuts-select"
                value={wheelZoom}
                options={wheelZoomOptions(mac)}
                onChange={setWheelZoom}
              />
            </div>
            <div className="min-w-0">
              <label className="label" htmlFor="timeline-wheel-pan">Scroll along timeline</label>
              <PreferenceSelect
                id="timeline-wheel-pan"
                className="shortcuts-select"
                value={wheelPan}
                options={wheelPanOptions(mac)}
                onChange={setWheelPan}
              />
            </div>
          </div>
        </div>
      </section>
    </div>
  );
}
