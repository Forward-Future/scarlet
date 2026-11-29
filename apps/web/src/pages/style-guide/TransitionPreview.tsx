import { useCallback, useEffect, useRef, useState, type CSSProperties } from "react";
import { BUILT_IN_STYLE_SOUNDS, type StyleGuideRecord, type StyleGuideTransition } from "@scarlet/shared";
import type { TransitionType } from "@scarlet/timeline";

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

/** A transition's kind in a few words, with its direction where it has one: "Push left". */
export function transitionKind(tr: Pick<StyleGuideTransition, "type" | "direction">): string {
  const moves = tr.type === "push" || tr.type === "slide" || tr.type === "whip";
  return `${TYPE_LABEL[tr.type]}${moves ? ` ${tr.direction}` : ""}`;
}

function easeInOut(p: number): number {
  return p * p * (3 - 2 * p);
}

function easeQuint(p: number): number {
  return p * p * p * (p * (6 * p - 15) + 10);
}

export function transitionStyles(tr: StyleGuideTransition | null, t: number): { a: CSSProperties; b: CSSProperties; dipOverlay?: CSSProperties } {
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

/** The name of the sound a transition plays with: a saved sound of the style, or one of Scarlet's own. */
export function soundLabelFor(guide: StyleGuideRecord | null, soundId?: string): string | undefined {
  if (!soundId) return undefined;
  const saved = guide?.sounds.find(s => s.id === soundId);
  if (saved) return saved.name;
  const slug = soundId.startsWith("builtin:") ? soundId.slice("builtin:".length) : soundId;
  return BUILT_IN_STYLE_SOUNDS.find(s => s.id === slug)?.name ?? soundId;
}

/** A beat on clip A before it moves, and on clip B once it has, so both are seen. */
const LEAD_MS = 250;
const HOLD_MS = 700;

export interface TransitionPlayback {
  /** The transition playing now, or null once it is over. */
  transition: StyleGuideTransition | null;
  /** How far along it is, 0 to 1. */
  phase: number;
  play(transition: StyleGuideTransition): void;
  stop(): void;
}

/** Plays a transition once from clip A to clip B, with its sound, and then lets go of it. */
export function useTransitionPlayback(playSound: (soundKey: string) => void): TransitionPlayback {
  const [transition, setTransition] = useState<StyleGuideTransition | null>(null);
  const [phase, setPhase] = useState(0);
  const rafRef = useRef<number | null>(null);
  const timerRef = useRef<number | null>(null);
  const playSoundRef = useRef(playSound);
  playSoundRef.current = playSound;

  const stop = useCallback(() => {
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    setTransition(null);
    setPhase(0);
  }, []);

  useEffect(() => stop, [stop]);

  const play = useCallback((tr: StyleGuideTransition) => {
    stop();
    setTransition(tr);
    const end = () => {
      timerRef.current = window.setTimeout(() => {
        timerRef.current = null;
        setTransition(null);
        setPhase(0);
      }, HOLD_MS);
    };
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      if (tr.soundId) playSoundRef.current(tr.soundId);
      const reduced = typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
      if (reduced) {
        setPhase(1);
        end();
        return;
      }
      const durMs = Math.max(150, tr.duration * 1000);
      const started = performance.now();
      const step = (now: number) => {
        const p = Math.min(1, (now - started) / durMs);
        setPhase(p);
        if (p < 1) {
          rafRef.current = requestAnimationFrame(step);
        } else {
          rafRef.current = null;
          end();
        }
      };
      rafRef.current = requestAnimationFrame(step);
    }, LEAD_MS);
  }, [stop]);

  return { transition, phase, play, stop };
}

/** Two sample clips with the transition between them, drawn as far along as `phase` says. */
export function TransitionPreview({ transition, phase }: { transition: StyleGuideTransition; phase: number }) {
  const styles = transitionStyles(transition, phase);
  return (
    <div className="sg-ab-stage" role="img" aria-label={`${transition.name}, from clip A to clip B`}>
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
      <div className="sg-ab-progress" aria-hidden="true">
        <div className="sg-ab-progress-fill" style={{ width: `${Math.round(phase * 100)}%` }} />
      </div>
    </div>
  );
}
