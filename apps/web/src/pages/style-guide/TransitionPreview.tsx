import { useCallback, useEffect, useRef, useState, type CSSProperties } from "react";
import { BUILT_IN_STYLE_SOUNDS, dbToLinearGain, type StyleGuideRecord, type StyleGuideTransition, type StyleGuideTransitionType, type TransitionPack } from "@scarlet/shared";
import { computerApi } from "../../lib/computerApi";
import { useStyleGuidesStore } from "../../stores/styleGuides";
import { isHtmlGraphic, isVideoGraphic } from "./GraphicPreview";
import { HtmlGraphicPreview } from "./HtmlGraphicPreview";
import { PreviewBackdropMedia } from "./PreviewBackdropMedia";

const TYPE_LABEL: Record<StyleGuideTransitionType, string> = {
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
  sting: "Sting",
};

/** A transition's kind in a few words, with its direction (or sting name) where it has one: "Push left", "Sting · Logo sting". */
export function transitionKind(tr: Pick<StyleGuideTransition, "type" | "direction" | "graphicId">, guide?: StyleGuideRecord | null): string {
  if (tr.type === "sting") {
    const graphic = tr.graphicId ? guide?.graphics.find(g => g.id === tr.graphicId) : undefined;
    return graphic ? `Sting · ${graphic.name}` : "Sting";
  }
  const moves = tr.type === "push" || tr.type === "slide" || tr.type === "whip";
  return `${TYPE_LABEL[tr.type]}${moves ? ` ${tr.direction}` : ""}`;
}

function easeInOut(p: number): number {
  return p * p * (3 - 2 * p);
}

function easeQuint(p: number): number {
  return p * p * p * (p * (6 * p - 15) + 10);
}

/** How far the next shot has come in when it does so only between `from` and `to` of the way through, under a blur or a flare. */
function midRamp(p: number, from: number, to: number): number {
  return easeInOut(Math.min(1, Math.max(0, (p - from) / (to - from))));
}

/** A blur of a share of the picture's height, whatever size it is drawn at. */
function soften(share: number): string | undefined {
  return share > 0.0005 ? `blur(${(share * 56.25).toFixed(2)}cqw)` : undefined;
}

/** A glow over the cut: `rgb` is how much red, green and blue there is `d` from its middle, and `at` how far along the gradient that falls. */
function glow(gradient: string, strength: number, reach: [number, number], rgb: (d: number) => number[], at: (d: number) => number): CSSProperties | undefined {
  if (strength < 0.0005) return undefined;
  const stops = Array.from({ length: 17 }, (_, i) => {
    const d = reach[0] + (reach[1] - reach[0]) * i / 16;
    return `rgb(${rgb(d).map(c => Math.round(255 * Math.min(1, c * strength))).join(" ")}) ${(at(d) * 100).toFixed(1)}%`;
  });
  return { background: `${gradient}, ${stops.join(", ")})`, mixBlendMode: "screen" };
}

const WIPE_ANGLE: Record<StyleGuideTransition["direction"], number> = { left: 256, right: 104, up: 4.5, down: 175.5, in: 256, out: 256 };

export function transitionStyles(tr: StyleGuideTransition | null, t: number): { a: CSSProperties; b: CSSProperties; dipOverlay?: CSSProperties } {
  if (!tr) return { a: { opacity: 1 }, b: { opacity: 0 } };
  const p = Math.min(1, Math.max(0, t));
  if (tr.type === "sting") {
    return p < 0.5 ? { a: { opacity: 1 }, b: { opacity: 0 } } : { a: { opacity: 0 }, b: { opacity: 1 } };
  }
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
  // These follow the renderer's own measures (packages/render/src/transitions.ts), so the picture is what a video will have.
  const bell = Math.sin(p * Math.PI);
  if (tr.type === "blur") {
    const filter = soften(bell / 28);
    return { a: { opacity: 1, filter }, b: { opacity: easeInOut(p), filter } };
  }
  // The page grows a clip once it has blurred it, and its blur with it, so that starts out smaller by as much.
  const grown = (scale: number, blur: number, turn = "") => ({ transform: `scale(${scale.toFixed(3)})${turn}`, filter: soften(blur / scale) });
  if (tr.type === "zoom") {
    const blur = bell ** 2 / 36;
    return {
      a: { opacity: 1, ...grown(tr.direction === "out" ? 1 - 0.3 * p ** 2 : 1 + 0.48 * p ** 2.2, blur) },
      b: { opacity: midRamp(p, 0.34, 0.66), ...grown(1 + 0.42 * (1 - p) ** 2.2, blur) },
    };
  }
  if (tr.type === "spin") {
    const turn = tr.direction === "right" ? 0.38 : -0.38;
    const spun = (angle: number) => grown(1 + 0.38 * bell, bell ** 2 / 34, ` rotate(${angle.toFixed(3)}rad)`);
    return {
      a: { opacity: 1, ...spun(turn * easeQuint(p)) },
      b: { opacity: midRamp(p, 0.36, 0.64), ...spun(-turn * (1 - easeQuint(p))) },
    };
  }
  if (tr.type === "wipe") {
    // The gradient runs from 7% of the picture before it to 7% past it: that is how far the edge leans.
    const stop = (edge: number) => `${((1.28 * easeInOut(p) - 0.14 + edge + 0.07) / 1.14 * 100).toFixed(1)}%`;
    const maskImage = `linear-gradient(${WIPE_ANGLE[tr.direction]}deg, #000 ${stop(-0.035)}, transparent ${stop(0.035)})`;
    return { a: { opacity: 1 }, b: { opacity: 1, maskImage, WebkitMaskImage: maskImage } };
  }
  if (tr.type === "light") {
    return {
      a: { opacity: 1 },
      b: { opacity: easeInOut(p) },
      dipOverlay: glow(`radial-gradient(100% 100% at ${(18 + 64 * easeInOut(p)).toFixed(1)}% 44%`, bell, [0, 1],
        d => [Math.exp(-3.6 * d * d), 0.8 * Math.exp(-4.6 * d * d), 0.463 * Math.exp(-6.8 * d * d)], d => d),
    };
  }
  if (tr.type === "burn") {
    const band = 1.3 * easeInOut(p) - 0.15;
    return {
      a: { opacity: 1 },
      b: { opacity: midRamp(p, 0.34, 0.66) },
      dipOverlay: glow("linear-gradient(111.4deg", bell, [-0.8, 0.8], d => {
        const core = Math.exp(-26 * d * d), halo = Math.exp(-7 * d * d);
        return [0.92 * halo + 0.35 * core, 0.42 * halo + 0.58 * core, 0.1 * halo + 0.42 * core];
      }, d => (band + d + 0.11) / 1.22),
    };
  }
  if (tr.type === "pack") {
    return { a: { opacity: 1 }, b: { opacity: tr.packMode === "screen" || tr.packMode === "luma" ? midRamp(p, 0.3, 0.7) : midRamp(p, 0.44, 0.56) } };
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
    // The style is the one with this very transition: one made from another's file keeps the same ids.
    const style = useStyleGuidesStore.getState().styleGuides.find(g => g.transitions.includes(tr)) ?? null;
    const sting = tr.type === "sting" ? style?.graphics.find(g => g.id === tr.graphicId) : undefined;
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
      // A video sting is footage the editor asked to see, so it plays either way.
      if (reduced && !(sting && isVideoGraphic(style, sting))) {
        setPhase(1);
        end();
        return;
      }
      // A sting plays whole with the cut under its middle, however long its transition says it is.
      const durMs = Math.max(150, (sting?.duration ?? tr.duration) * 1000);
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

/** WebKit on a Mac draws a see-through WebM solid, which would hide both clips. */
const drawsWebmSolid = () => /Macintosh.*AppleWebKit/.test(navigator.userAgent) && !/Chrome|Edg/.test(navigator.userAgent);

/** Whether this window shows an imported transition's see-through file as a video does. On a Mac that depends on what the file is. */
function useSeesThrough(packId: string | undefined): boolean {
  const [pack, setPack] = useState<TransitionPack>();
  const asks = Boolean(packId) && drawsWebmSolid();
  useEffect(() => {
    if (!asks) return;
    let left = false;
    computerApi().transitions()
      .then(({ packs }) => { if (!left) setPack(packs.find(p => p.id === packId)); })
      .catch(() => undefined);
    return () => { left = true; };
  }, [asks, packId]);
  return !asks || (pack?.id === packId && !(pack?.hasAlpha && /\.webm$/i.test(pack.path)));
}

/** Footage over the cut: played from its start while the transition moves, and out of the picture otherwise. */
function CutFootage({ src, moving, seconds, muted = true, volumeDb = -14, onError }: {
  src: string;
  moving: boolean;
  /** Fills the picture and plays all of it in this time, as an imported transition does in a video. */
  seconds?: number;
  muted?: boolean;
  volumeDb?: number;
  onError(): void;
}) {
  const ref = useRef<HTMLVideoElement | null>(null);

  const setPace = () => {
    const el = ref.current;
    // Browsers play at most 16 times as fast.
    if (el && seconds && Number.isFinite(el.duration)) el.playbackRate = Math.min(16, Math.max(0.1, el.duration / seconds));
  };

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.muted = muted;
    el.volume = Math.min(1, Math.max(0, dbToLinearGain(volumeDb)));
  }, [muted, volumeDb]);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (moving) {
      setPace();
      void el.play().catch(() => undefined);
    } else {
      el.pause();
      el.currentTime = 0;
    }
  }, [moving]);

  return (
    <video
      ref={ref}
      className="sg-graphic-media"
      style={{ opacity: moving ? 1 : 0, objectFit: seconds ? "cover" : undefined }}
      src={src}
      playsInline
      preload="auto"
      muted={muted}
      onLoadedMetadata={setPace}
      onError={onError}
    />
  );
}

/** Two sample clips with the transition between them, drawn as far along as `phase` says. */
export function TransitionPreview({ transition, phase, guide }: { transition: StyleGuideTransition; phase: number; guide?: StyleGuideRecord | null }) {
  const styles = transitionStyles(transition, phase);
  const moving = phase > 0 && phase < 1;
  // A black and white matte says where the next shot is and isn't seen itself. For one of those, for a file saved without
  // how it is laid over, or for one this window can't show, that shot only blends in.
  const packId = transition.type === "pack" && (transition.packMode === "alpha" || transition.packMode === "screen") ? transition.packId : undefined;
  const seesThrough = useSeesThrough(transition.packMode === "alpha" ? packId : undefined);
  const sting = transition.type === "sting" && transition.graphicId
    ? guide?.graphics.find(g => g.id === transition.graphicId)
    : undefined;
  const stingIsVideo = Boolean(sting && guide && isVideoGraphic(guide, sting));
  const stingIsHtml = Boolean(sting && !stingIsVideo && isHtmlGraphic(sting));
  const [footageFailed, setFootageFailed] = useState(false);
  const [stingHtmlFailed, setStingHtmlFailed] = useState(false);

  useEffect(() => {
    setFootageFailed(false);
    setStingHtmlFailed(false);
  }, [transition.id, sting?.id, sting?.html]);

  const stingEnvelope = Math.sin(Math.min(1, Math.max(0, phase)) * Math.PI);

  return (
    <div className="sg-ab-stage" role="img" aria-label={`${transition.name}, from clip A to clip B`}>
      <div className="sg-ab-clip is-a" style={styles.a}>
        <PreviewBackdropMedia guide={guide} />
        <span className="sg-ab-tag">
          {guide?.previewBackdrop ? `Clip A · ${guide.previewBackdrop.name}` : "Clip A · Studio Cam"}
        </span>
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
      {packId && seesThrough && !footageFailed && (
        <div className="sg-sting-overlay" style={transition.packMode === "screen" ? { mixBlendMode: "screen" } : undefined} aria-hidden="true">
          <CutFootage
            src={computerApi().transitionPackMediaUrl(packId)}
            moving={moving}
            seconds={transition.duration}
            onError={() => setFootageFailed(true)}
          />
        </div>
      )}
      {sting && guide && (
        <div className="sg-sting-overlay" aria-hidden="true">
          {stingIsVideo && sting.assetId && !footageFailed ? (
            <CutFootage
              src={computerApi().styleGuideAssetUrl(guide.id, sting.assetId)}
              moving={moving}
              muted={Boolean(transition.soundId) || !sting.hasAudio}
              volumeDb={sting.volumeDb}
              onError={() => setFootageFailed(true)}
            />
          ) : stingIsHtml && !stingHtmlFailed ? (
            <HtmlGraphicPreview
              guide={guide}
              graphic={sting}
              mode="external"
              externalTime={Math.min(1, Math.max(0, phase)) * (sting.duration ?? transition.duration)}
              onError={() => setStingHtmlFailed(true)}
            />
          ) : (
            <img
              className="sg-graphic-media"
              style={{ opacity: stingEnvelope }}
              src={computerApi().styleGuideGraphicThumbnailUrl(guide.id, sting.id, guide.updatedAt)}
              alt=""
            />
          )}
        </div>
      )}
      <div className="sg-ab-progress" aria-hidden="true">
        <div className="sg-ab-progress-fill" style={{ width: `${Math.round(phase * 100)}%` }} />
      </div>
    </div>
  );
}
