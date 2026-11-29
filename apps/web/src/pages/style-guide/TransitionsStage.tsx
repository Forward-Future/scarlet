import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { BUILT_IN_STYLE_SOUNDS, type StyleGuideRecord, type StyleGuideTransition } from "@scarlet/shared";
import { newId, type TransitionType } from "@scarlet/timeline";
import { ConfirmDialog, Icon, InlineError } from "../../components/ui/primitives";
import { errorMessage } from "../../lib/client";
import type { StyleSoundPlayer } from "./stageAudio";

/**
 * Ready-made transitions a style can take in one press. There is no form here: anything else about a transition
 * (its name, kind, length, direction, sound, when to use it) is set by asking Scarlet in the style's chat or by
 * importing a style file (the editor's decision, 2026-11-28).
 */
const STARTERS: Array<{ label: string; preset: Omit<StyleGuideTransition, "id" | "isDefault"> }> = [
  { label: "+ Push left · Soft whoosh", preset: { name: "Section push", type: "push", duration: 0.4, direction: "left", soundId: "builtin:soft-whoosh", usageRule: "Default between sections" } },
  { label: "+ Cross dissolve · 0.5s", preset: { name: "Cross dissolve", type: "dissolve", duration: 0.5, direction: "left", usageRule: "Soft cut between B-roll shots" } },
  { label: "+ Whip pan · Airy slide", preset: { name: "Whip pan", type: "whip", duration: 0.3, direction: "left", soundId: "builtin:airy-slide", usageRule: "Fast jump to screen demo" } },
];

const TYPE_LABEL: Record<TransitionType, string> = {
  dissolve: "Dissolve",
  dip: "Dip",
  push: "Push",
  slide: "Slide",
  whip: "Whip",
  zoom: "Smooth zoom",
  blur: "Blur dissolve",
  light: "Light leak",
  burn: "Film burn",
  wipe: "Diagonal wipe",
  spin: "Whip spin",
  pack: "Custom pack",
};

function easeInOut(p: number): number {
  return p * p * (3 - 2 * p);
}

function easeQuint(p: number): number {
  return p * p * p * (p * (6 * p - 15) + 10);
}

function transitionStyles(tr: StyleGuideTransition | null, t: number): { a: CSSProperties; b: CSSProperties; dipOverlay?: CSSProperties } {
  if (!tr) return { a: { opacity: 1 }, b: { opacity: 0 } };
  const p = Math.min(1, Math.max(0, t));
  if (tr.type === "dissolve") {
    const e = easeInOut(p);
    return { a: { opacity: 1 }, b: { opacity: e } };
  }
  if (tr.type === "dip") {
    const color = tr.color ?? "#000000";
    if (p < 0.5) {
      const e = easeInOut(p * 2);
      return { a: { opacity: 1 }, b: { opacity: 0 }, dipOverlay: { background: color, opacity: e } };
    }
    const e = easeInOut((p - 0.5) * 2);
    return { a: { opacity: 0 }, b: { opacity: 1 }, dipOverlay: { background: color, opacity: 1 - e } };
  }
  const e = tr.type === "whip" ? easeQuint(p) : easeInOut(p);
  const axis = tr.direction === "left" || tr.direction === "right" ? "X" : "Y";
  const sign = tr.direction === "left" || tr.direction === "up" ? 1 : -1;
  const outPct = -sign * e * 100;
  const inPct = sign * (1 - e) * 100;
  const blurPx = tr.type === "whip" && p > 0.12 && p < 0.88 ? Math.sin(((p - 0.12) / 0.76) * Math.PI) * 10 : 0;
  const filter = blurPx > 0.2 ? `blur(${blurPx.toFixed(1)}px)` : undefined;
  return {
    a: {
      opacity: 1,
      transform: tr.type === "slide" ? undefined : `translate${axis}(${outPct.toFixed(2)}%)`,
      filter: tr.type === "slide" ? undefined : filter,
    },
    b: {
      opacity: 1,
      transform: `translate${axis}(${inPct.toFixed(2)}%)`,
      filter,
    },
  };
}

function soundLabelFor(guide: StyleGuideRecord | null, soundId?: string): string | undefined {
  if (!soundId) return undefined;
  const saved = guide?.sounds.find(s => s.id === soundId);
  if (saved) return saved.name;
  const slug = soundId.startsWith("builtin:") ? soundId.slice("builtin:".length) : soundId;
  return BUILT_IN_STYLE_SOUNDS.find(s => s.id === slug)?.name ?? soundId;
}

const PREVIEW_SAMPLE: StyleGuideTransition = {
  id: "tr_preview",
  name: "Soft push",
  type: "push",
  duration: 0.4,
  direction: "left",
  soundId: "builtin:soft-whoosh",
  usageRule: "Default between sections",
  isDefault: true,
};

export function TransitionsStage({
  guide,
  disabled,
  player,
  onSave,
}: {
  guide: StyleGuideRecord | null;
  disabled: boolean;
  player: StyleSoundPlayer;
  onSave(next: StyleGuideTransition[]): Promise<void>;
}) {
  const transitions = guide?.transitions ?? [];
  const [selectedId, setSelectedId] = useState<string | null>(() => transitions.find(t => t.isDefault)?.id ?? transitions[0]?.id ?? null);
  const [phase, setPhase] = useState(0.42);
  const [playing, setPlaying] = useState(false);
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  // The trash asks first, as every press that deletes does.
  const [removal, setRemoval] = useState<StyleGuideTransition | null>(null);

  const rafRef = useRef<number | null>(null);
  const resetTimerRef = useRef<number | null>(null);

  useEffect(() => {
    if (transitions.length === 0) {
      setSelectedId(null);
      return;
    }
    if (!selectedId || !transitions.some(t => t.id === selectedId)) {
      setSelectedId(transitions.find(t => t.isDefault)?.id ?? transitions[0]!.id);
    }
  }, [transitions, selectedId]);

  const stopAnim = useCallback(() => {
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    if (resetTimerRef.current !== null) {
      window.clearTimeout(resetTimerRef.current);
      resetTimerRef.current = null;
    }
    setPlaying(false);
  }, []);

  useEffect(() => stopAnim, [stopAnim]);

  const activeTransition = useMemo(
    () => transitions.find(t => t.id === selectedId) ?? transitions[0] ?? PREVIEW_SAMPLE,
    [transitions, selectedId],
  );

  const runPreview = useCallback((tr: StyleGuideTransition) => {
    stopAnim();
    if (tr.soundId) player.play(tr.soundId);
    const reduced = typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    if (reduced) {
      setPhase(1);
      setPlaying(false);
      return;
    }
    const durMs = Math.max(150, tr.duration * 1000);
    const started = performance.now();
    setPlaying(true);
    setPhase(0);
    const step = (now: number) => {
      const p = Math.min(1, (now - started) / durMs);
      setPhase(p);
      if (p < 1) {
        rafRef.current = requestAnimationFrame(step);
      } else {
        rafRef.current = null;
        resetTimerRef.current = window.setTimeout(() => {
          setPlaying(false);
          setPhase(0.42);
        }, 700);
      }
    };
    rafRef.current = requestAnimationFrame(step);
  }, [player, stopAnim]);

  /** Saves a starter as it is, after the saved ones. A style's first transition is its default. */
  const addStarter = async (preset: Omit<StyleGuideTransition, "id" | "isDefault">) => {
    if (!guide || disabled || saving) return;
    const item: StyleGuideTransition = { id: newId("tr"), ...preset, isDefault: transitions.length === 0 };
    setSaving(true);
    setErr(null);
    setSelectedId(item.id);
    runPreview(item);
    try {
      await onSave([...transitions, item]);
    } catch (e) {
      setErr(errorMessage(e));
    } finally {
      setSaving(false);
    }
  };

  const setAsDefault = async (id: string) => {
    setSaving(true);
    setErr(null);
    try {
      await onSave(transitions.map(t => ({ ...t, isDefault: t.id === id })));
    } catch (e) {
      setErr(errorMessage(e));
    } finally {
      setSaving(false);
    }
  };

  const removeItem = async (id: string) => {
    setSaving(true);
    setErr(null);
    try {
      await onSave(transitions.filter(t => t.id !== id));
    } catch (e) {
      setErr(errorMessage(e));
    } finally {
      setSaving(false);
    }
  };

  const styles = transitionStyles(activeTransition, phase);
  const activeSoundName = soundLabelFor(guide, activeTransition.soundId);
  const needsDirection = (type: TransitionType) => type === "push" || type === "slide" || type === "whip";
  // A starter the style already has, under the name it came with, isn't offered again.
  const starters = STARTERS.filter(s => !transitions.some(t => t.name === s.preset.name && t.type === s.preset.type));
  const starterButtons = starters.length > 0 && (
    <div className="flex flex-wrap gap-2 mt-3">
      {starters.map(s => (
        <button key={s.label} type="button" className="btn-ghost text-[12px] py-1 px-2.5" disabled={disabled || saving || !guide}
          onClick={() => void addStarter(s.preset)}>
          {s.label}
        </button>
      ))}
    </div>
  );

  return (
    <div className="sg-tab-body">
      <div className="sg-transition-stage-wrap">
        <button
          type="button"
          className="sg-ab-stage"
          onClick={() => runPreview(activeTransition)}
          aria-label={`Replay ${activeTransition.name} transition`}
          title="Click to replay A → B transition"
        >
          <div className="sg-ab-clip is-a" style={styles.a}>
            <div className="sg-ab-scene-a">
              <div className="sg-ab-silhouette" />
              <div className="sg-ab-desk" />
            </div>
            <span className="sg-ab-tag">Clip A · Studio Cam</span>
          </div>
          <div className="sg-ab-clip is-b" style={styles.b}>
            <div className="sg-ab-scene-b">
              <div className="sg-ab-window-bar" />
              <div className="sg-ab-window-grid">
                <div className="sg-ab-panel is-wide" />
                <div className="sg-ab-panel" />
                <div className="sg-ab-panel" />
              </div>
            </div>
            <span className="sg-ab-tag">Clip B · Screen Demo</span>
          </div>
          {styles.dipOverlay && <div className="sg-ab-dip" style={styles.dipOverlay} />}
          <span className="sg-ab-replay">
            <Icon name="play" size={11} />
            {playing ? "Playing…" : "Replay"}
          </span>
          <div className="sg-ab-progress" aria-hidden="true">
            <div className="sg-ab-progress-fill" style={{ width: `${Math.round(phase * 100)}%` }} />
          </div>
        </button>

        <div className="sg-stage-meta">
          <span className="text-fg font-medium">{activeTransition.name}</span>
          <span className="text-dim">·</span>
          <span>
            {TYPE_LABEL[activeTransition.type]}
            {needsDirection(activeTransition.type) ? ` ${activeTransition.direction}` : ""}
          </span>
          <span className="text-dim">·</span>
          <span className="tnum">{activeTransition.duration.toFixed(2)} s</span>
          {activeSoundName && (
            <>
              <span className="text-dim">·</span>
              <span className="sg-inline-pill"><Icon name="audio" size={11} /> {activeSoundName}</span>
            </>
          )}
          {transitions.length === 0 && <span className="sg-sample-note">Sample preview</span>}
        </div>
      </div>

      <div className="sg-section-head">
        <span className="sg-section-title">Saved transitions</span>
      </div>

      <InlineError>{err}</InlineError>
      {removal && <ConfirmDialog open danger onClose={() => setRemoval(null)} title={`Remove “${removal.name}”?`} confirmLabel="Remove"
        body="Scarlet takes this transition out of the style guide. This cannot be undone."
        onConfirm={() => removeItem(removal.id)} />}

      {transitions.length === 0 ? (
        <div className="sg-empty-card">
          <p className="text-muted text-[13px]">No transitions saved yet.</p>
          <p className="text-dim text-[12px] mt-1">
            Add a starter below or ask Scarlet in chat (for example, “use a 0.4s push left with soft whoosh between chapters”).
          </p>
          {starterButtons}
        </div>
      ) : (
        <ul className="sg-item-list" aria-label="Style guide transitions">
          {transitions.map(tr => {
            const active = tr.id === selectedId;
            const paired = soundLabelFor(guide, tr.soundId);
            return (
              <li key={tr.id} className={`sg-item-row ${active ? "is-active" : ""}`}>
                <button
                  type="button"
                  className="sg-item-main"
                  onClick={() => { setSelectedId(tr.id); runPreview(tr); }}
                >
                  <span className="sg-item-play" aria-hidden="true">
                    <Icon name="play" size={11} />
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="sg-item-title-line">
                      <span className="sg-item-name">{tr.name}</span>
                      {tr.isDefault && <span className="style-guide-default-badge">Default</span>}
                      <span className="sg-meta-chip">
                        {TYPE_LABEL[tr.type]}
                        {needsDirection(tr.type) ? ` ${tr.direction}` : ""} · {tr.duration.toFixed(2)}s
                      </span>
                      {paired && (
                        <span className="sg-meta-chip">
                          <Icon name="audio" size={10} /> {paired}
                        </span>
                      )}
                    </div>
                    {tr.usageRule && <div className="sg-item-rule">{tr.usageRule}</div>}
                  </div>
                </button>
                <div className="sg-item-actions">
                  {!tr.isDefault && (
                    <button type="button" className="btn-quiet text-[11.5px]" disabled={disabled || saving} onClick={() => void setAsDefault(tr.id)}>
                      Make default
                    </button>
                  )}
                  <button type="button" className="btn-icon hover:text-bad" aria-label={`Remove ${tr.name}`} title="Remove" disabled={disabled || saving} onClick={() => setRemoval(tr)}>
                    <Icon name="trash" size={12} />
                  </button>
                </div>
              </li>
            );
          })}
        </ul>
      )}

      {transitions.length > 0 && (
        <div className="sg-item-rule">
          <p>To add or change a transition, ask Scarlet in the chat or drop a style file.</p>
          {starterButtons}
        </div>
      )}
    </div>
  );
}
