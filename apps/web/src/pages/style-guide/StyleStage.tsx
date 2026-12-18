import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import type { StyleGuideGraphic, StyleGuideRecord, StyleGuideShot, StyleGuideSound, StyleGuideTransition, UpdateStyleGuideRequest } from "@scarlet/shared";
import { ConfirmDialog, Icon, InlineError, type IconName } from "../../components/ui/primitives";
import { errorMessage } from "../../lib/client";
import { computerApi } from "../../lib/computerApi";
import { isComposing } from "../../lib/hotkeys";
import { ColorLookPreview, colorLookReadouts } from "./ColorLookPreview";
import { GRAPHIC_KIND_LABEL, GraphicPreview, isVideoGraphic } from "./GraphicPreview";
import { PreviewBackdropBar } from "./PreviewBackdropBar";
import { SOUND_WAVEFORM_BARS, useStyleSoundWaveforms } from "./soundWaveform";
import type { StyleSoundPlayer } from "./stageAudio";
import { soundLabelFor, TransitionPreview, transitionKind, useTransitionPlayback } from "./TransitionPreview";

/** A level as the mixer writes it: "−14 dB". */
function level(db: number): string {
  return `${String(db).replace("-", "−")} dB`;
}

/** A list longer than this gets a little search box over it. */
const SEARCH_FROM = 8;

/** Whether a row's words hold every word of the search, in any order and case. */
function matches(query: string, words: (string | undefined)[]): boolean {
  const said = words.filter(Boolean).join(" ").toLowerCase();
  return query.toLowerCase().split(/\s+/).filter(Boolean).every(word => said.includes(word));
}

/** Targets that keep the active stage item selected when clicked (rows, stage previews, search, dialogs, menus). */
const KEEP_SELECTION_SELECTOR = [
  ".sg-item-row",
  ".sg-color-stage",
  ".sg-graphic-stage",
  ".sg-shot-stage",
  ".sg-ab-stage",
  ".sg-backdrop-bar-wrap",
  ".sg-stage-search",
  "dialog",
  '[role="menu"]',
  '[role="listbox"]',
].join(", ");

function targetElement(target: EventTarget | null): Element | null {
  if (target instanceof Element) return target;
  if (target instanceof Node) return target.parentElement;
  return null;
}

function isScrollbarClick(e: MouseEvent): boolean {
  const el = e.target;
  if (!(el instanceof HTMLElement)) return false;
  const rect = el.getBoundingClientRect();
  if (rect.width === 0 || rect.height === 0) return false;
  const rightEdge = rect.left + el.clientLeft + el.clientWidth;
  const bottomEdge = rect.top + el.clientTop + el.clientHeight;
  return (el.scrollHeight > el.clientHeight && e.clientX > rightEdge)
    || (el.scrollWidth > el.clientWidth && e.clientY > bottomEdge);
}

function GraphicThumb({
  guide,
  graphic,
}: {
  guide: StyleGuideRecord;
  graphic: StyleGuideGraphic;
}) {
  const [broken, setBroken] = useState(false);
  const src = computerApi().styleGuideGraphicThumbnailUrl(guide.id, graphic.id, guide.updatedAt);
  useEffect(() => { setBroken(false); }, [src]);
  const alpha = graphic.hasAlpha !== false && graphic.kind !== "intro" && graphic.kind !== "outro";
  return (
    <span className={`sg-item-thumb ${alpha ? "is-alpha" : ""}`} aria-hidden="true">
      {!broken ? (
        <img src={src} alt="" loading="lazy" onError={() => setBroken(true)} />
      ) : (
        <span className="sg-item-thumb-fallback">
          <Icon name="image" size={11} />
        </span>
      )}
      <span className="sg-item-thumb-badge">
        <Icon name="play" size={7} />
      </span>
    </span>
  );
}

/** A saved shot's picture, in the list and whole in the viewer. */
function ShotPicture({ guide, shot, whole }: { guide: StyleGuideRecord; shot: StyleGuideShot; whole?: boolean }) {
  const [broken, setBroken] = useState(false);
  const src = shot.pictureAssetId ? computerApi().styleGuideAssetUrl(guide.id, shot.pictureAssetId) : undefined;
  useEffect(() => { setBroken(false); }, [src]);
  const picture = src && !broken && <img src={src} alt={whole ? shot.name : ""} loading={whole ? undefined : "lazy"} onError={() => setBroken(true)} />;
  if (whole) return <div className="style-guide-preview-frame sg-shot-stage">{picture || <p className="sg-stage-empty">This shot has no picture. It still works in videos.</p>}</div>;
  return (
    <span className="sg-item-thumb" aria-hidden="true">
      {picture || <span className="sg-item-thumb-fallback"><Icon name="image" size={11} /></span>}
    </span>
  );
}

const WAVE_BAR_WIDTH = 2;
const WAVE_BAR_STEP = 4;
const WAVE_WIDTH = SOUND_WAVEFORM_BARS * WAVE_BAR_STEP - (WAVE_BAR_STEP - WAVE_BAR_WIDTH);
const WAVE_HEIGHT = 28;
const WAVE_MID_Y = WAVE_HEIGHT / 2;
const WAVE_MAX_BAR_HEIGHT = 24;

function SoundWaveform({
  bars,
  playing,
  progress,
}: {
  bars?: readonly number[];
  playing: boolean;
  progress: number;
}) {
  const clipId = useId();
  const count = bars?.length ?? SOUND_WAVEFORM_BARS;
  const clamped = Math.min(1, Math.max(0, progress));
  const playheadX = clamped * WAVE_WIDTH;
  const rects = Array.from({ length: count }, (_, i) => {
    const amp = bars ? Math.min(1, Math.max(0, bars[i] ?? 0)) : 0;
    const quiet = !bars || amp < 0.025;
    const h = !bars
      ? 2
      : quiet
        ? 1.5
        : Math.max(2.5, Math.min(WAVE_MAX_BAR_HEIGHT, amp * WAVE_MAX_BAR_HEIGHT));
    return {
      x: i * WAVE_BAR_STEP,
      y: WAVE_MID_Y - h / 2,
      h,
      quiet,
    };
  });

  return (
    <span
      className="sg-sound-wave"
      aria-hidden="true"
      data-loaded={bars ? "true" : "false"}
      data-playing={playing ? "true" : "false"}
    >
      <svg className="sg-sound-wave-svg" viewBox={`0 0 ${WAVE_WIDTH} ${WAVE_HEIGHT}`} preserveAspectRatio="none">
        {playing && (
          <defs>
            <clipPath id={clipId}>
              <rect x={0} y={0} width={playheadX} height={WAVE_HEIGHT} />
            </clipPath>
          </defs>
        )}
        <line className="sg-sound-wave-axis" x1={0} y1={WAVE_MID_Y} x2={WAVE_WIDTH} y2={WAVE_MID_Y} />
        {rects.map((bar, i) => (
          <rect
            key={i}
            x={bar.x}
            y={bar.y}
            width={WAVE_BAR_WIDTH}
            height={bar.h}
            rx={1}
            className={bar.quiet ? "sg-sound-wave-bar is-quiet" : "sg-sound-wave-bar"}
          />
        ))}
        {playing && (
          <>
            <g clipPath={`url(#${clipId})`}>
              {rects.map((bar, i) => (
                <rect
                  key={i}
                  x={bar.x}
                  y={bar.y}
                  width={WAVE_BAR_WIDTH}
                  height={bar.h}
                  rx={1}
                  className={bar.quiet ? "sg-sound-wave-bar is-played is-quiet" : "sg-sound-wave-bar is-played"}
                />
              ))}
            </g>
            <rect
              className="sg-sound-wave-playhead"
              x={Math.max(0, Math.min(WAVE_WIDTH - 1.5, playheadX - 0.75))}
              y={1}
              width={1.5}
              height={WAVE_HEIGHT - 2}
              rx={0.75}
            />
          </>
        )}
      </svg>
    </span>
  );
}

function Row({
  name,
  active,
  icon = "play",
  leading,
  trailing,
  hint,
  pressed,
  badge,
  chips,
  rule,
  detail,
  locked,
  onPress,
  onRemove,
}: {
  name: string;
  active: boolean;
  icon?: IconName;
  leading?: ReactNode;
  trailing?: ReactNode;
  /** What a press does, said on hover. */
  hint: string;
  pressed?: boolean;
  /** A small tag beside the name, such as Default. */
  badge?: ReactNode;
  /** The row's facts (kind, length, level, sound), read as one quiet line under the name. */
  chips?: ReactNode;
  rule?: string;
  detail?: string;
  locked: boolean;
  onPress(): void;
  onRemove(): void;
}) {
  return (
    <li className={`sg-item-row ${active ? "is-active" : ""}`}>
      <button type="button" className="sg-item-main" title={hint} aria-pressed={pressed} onClick={onPress}>
        {leading ?? (
          <span className="sg-item-play" aria-hidden="true">
            <Icon name={icon} size={12} />
          </span>
        )}
        <div className="sg-item-text">
          <div className="sg-item-title-line">
            <span className="sg-item-name">{name}</span>
            {badge}
          </div>
          {chips && <div className="sg-item-meta">{chips}</div>}
          {rule && <div className="sg-item-rule">{rule}</div>}
          {detail && <div className="sg-item-rule is-detail tnum">{detail}</div>}
        </div>
        {trailing}
      </button>
      <div className="sg-item-actions">
        <button type="button" className="btn-icon hover:text-bad" aria-label={`Remove ${name}`} title="Remove" disabled={locked} onClick={onRemove}>
          <Icon name="x" size={12} />
        </button>
      </div>
    </li>
  );
}

function affectedTransitionsNote(affected: readonly StyleGuideTransition[]): string {
  if (!affected.length) return "";
  if (affected.length === 1) return `${affected[0]!.name} goes back to a plain cut. `;
  if (affected.length === 2) return `${affected[0]!.name} and ${affected[1]!.name} go back to plain cuts. `;
  return `${affected[0]!.name}, ${affected[1]!.name} and ${affected.length - 2} more go back to plain cuts. `;
}

/**
 * A style's picture and, under it, one list of everything else the style holds, grouped by kind under quiet headings:
 * the shots the editor kept, its transitions, its graphics, its sounds and its color look. A press on a row plays or shows it in the picture, and
 * its × takes it out of the style. Nothing is set here by hand: adding or changing any of it is asked of Scarlet in the
 * style's chat or comes from a style file (the editor's decision, 2026-11-29, in place of a tab for each kind).
 */
export function StyleStage({
  guide,
  disabled,
  player,
  graphics,
  glowUrl,
  zoomable = false,
  onSave,
  onGuideUpdated,
}: {
  guide: StyleGuideRecord | null;
  disabled: boolean;
  player: StyleSoundPlayer;
  /** The style's graphics preview, which the picture shows whenever no row is playing or showing in it. */
  graphics: ReactNode;
  /** The style's preview picture, blurred behind the viewer's picture as a soft light in the style's own colours. */
  glowUrl?: string;
  /** Whether a click on the overview opens it full size, which the viewer says while the overview shows. */
  zoomable?: boolean;
  onSave(patch: Pick<UpdateStyleGuideRequest, "shots" | "transitions" | "graphics" | "sounds" | "colorLook">): Promise<void>;
  onGuideUpdated(next: StyleGuideRecord): void;
}) {
  const shots = guide?.shots ?? [];
  const transitions = guide?.transitions ?? [];
  const graphicItems = guide?.graphics ?? [];
  const sounds = guide?.sounds ?? [];
  const soundWaveforms = useStyleSoundWaveforms(guide);
  const look = guide?.colorLook;
  const shellRef = useRef<HTMLDivElement>(null);
  const pressedInsideRef = useRef(false);
  const playback = useTransitionPlayback(player.play);
  const [shownShotId, setShownShotId] = useState<string | null>(null);
  const [shownGraphicId, setShownGraphicId] = useState<string | null>(null);
  const [graphicPlayNonce, setGraphicPlayNonce] = useState(0);
  const [lookShown, setLookShown] = useState(false);
  /** The sound row that started the sound playing, so a transition's own sound doesn't light a row. */
  const [soundRow, setSoundRow] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [query, setQuery] = useState("");
  const [err, setErr] = useState<string | null>(null);
  // A shot's ×, a transition's ×, a graphic's ×, and an uploaded sound's × ask first, as every press that deletes does; a starter sound comes back from the chat.
  const [removal, setRemoval] = useState<
    | { kind: "shot"; item: StyleGuideShot }
    | { kind: "transition"; item: StyleGuideTransition }
    | { kind: "graphic"; item: StyleGuideGraphic }
    | { kind: "sound"; item: StyleGuideSound }
    | null
  >(null);

  useEffect(() => {
    if (!look) setLookShown(false);
  }, [look]);

  useEffect(() => {
    if (shownGraphicId && !graphicItems.some(g => g.id === shownGraphicId)) {
      setShownGraphicId(null);
    }
  }, [shownGraphicId, graphicItems]);

  const locked = disabled || busy;
  const save = async (work: () => Promise<void>) => {
    if (!guide || locked) return;
    setBusy(true);
    setErr(null);
    try {
      await work();
    } catch (e) {
      setErr(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  const selectShot = (shot: StyleGuideShot) => {
    playback.stop();
    setSoundRow(null);
    player.stop();
    setShownGraphicId(null);
    setLookShown(false);
    setShownShotId(shot.id);
  };

  const playTransition = (tr: StyleGuideTransition) => {
    setSoundRow(null);
    setShownShotId(null);
    setShownGraphicId(null);
    player.stop();
    playback.play(tr);
  };

  const selectGraphic = (item: StyleGuideGraphic) => {
    playback.stop();
    setSoundRow(null);
    player.stop();
    setShownShotId(null);
    setLookShown(false);
    if (shownGraphicId === item.id) {
      if (isVideoGraphic(guide, item)) setGraphicPlayNonce(n => n + 1);
      return;
    }
    setGraphicPlayNonce(0);
    setShownGraphicId(item.id);
  };

  const playSound = (sound: StyleGuideSound) => {
    playback.stop();
    setShownShotId(null);
    setShownGraphicId(null);
    setLookShown(false);
    setSoundRow(sound.id);
    player.play(sound.id);
  };

  const selectLook = () => {
    playback.stop();
    setSoundRow(null);
    player.stop();
    setShownShotId(null);
    setShownGraphicId(null);
    setLookShown(true);
  };

  const removeShot = (shot: StyleGuideShot) => save(async () => {
    if (shownShotId === shot.id) setShownShotId(null);
    await onSave({ shots: shots.filter(s => s.id !== shot.id) });
  });

  const removeTransition = (tr: StyleGuideTransition) => save(async () => {
    if (playback.transition?.id === tr.id) playback.stop();
    const rest = transitions.filter(t => t.id !== tr.id);
    // A style with transitions keeps a default: the first one left takes it over.
    const next = tr.isDefault && !rest.some(t => t.isDefault) ? rest.map((t, i) => (i === 0 ? { ...t, isDefault: true } : t)) : rest;
    await onSave({ transitions: next });
  });

  /** Whether what's left of the style uses a file. A graphic's page links it by its path, which has the file's id in it. */
  const fileInUse = (assetId: string, graphicsLeft: readonly StyleGuideGraphic[], soundsLeft: readonly StyleGuideSound[]) =>
    graphicsLeft.some(g => g.assetId === assetId || g.html?.includes(assetId))
    || soundsLeft.some(s => s.source === "asset" && s.assetId === assetId)
    || look?.lutAssetId === assetId
    || !!look?.references?.some(ref => ref.assetId === assetId);

  const isOwnedGraphicFile = (item: StyleGuideGraphic) => Boolean(
    item.assetId
    && !item.html?.trim()
    && !fileInUse(item.assetId, graphicItems.filter(g => g.id !== item.id), sounds),
  );

  const isOwnedSoundFile = (item: StyleGuideSound) => Boolean(
    item.source === "asset"
    && item.assetId
    && !fileInUse(item.assetId, graphicItems, sounds.filter(s => s.id !== item.id)),
  );

  const removeGraphic = (item: StyleGuideGraphic) => save(async () => {
    if (shownGraphicId === item.id) setShownGraphicId(null);
    if (playback.transition?.graphicId === item.id) playback.stop();
    if (isOwnedGraphicFile(item) && item.assetId) {
      const res = await computerApi().deleteStyleGuideAsset(guide!.id, item.assetId);
      onGuideUpdated(res.styleGuide);
      return;
    }
    const nextGraphics = graphicItems.filter(g => g.id !== item.id);
    let lostDefault = false;
    let changedTransitions = false;
    let nextTransitions = transitions
      .filter(t => {
        if (t.type === "sting" && t.graphicId === item.id) {
          changedTransitions = true;
          if (t.isDefault) lostDefault = true;
          return false;
        }
        return true;
      })
      .map(t => {
        if (t.graphicId === item.id) {
          changedTransitions = true;
          return { ...t, graphicId: undefined };
        }
        return t;
      });
    if (lostDefault && nextTransitions.length > 0 && !nextTransitions.some(t => t.isDefault)) {
      nextTransitions = nextTransitions.map((t, i) => (i === 0 ? { ...t, isDefault: true } : t));
    }
    await onSave(changedTransitions ? { graphics: nextGraphics, transitions: nextTransitions } : { graphics: nextGraphics });
  });

  const removeSound = (sound: StyleGuideSound) => save(async () => {
    if (player.playingId === sound.id) player.stop();
    if (isOwnedSoundFile(sound) && sound.assetId) {
      const res = await computerApi().deleteStyleGuideAsset(guide!.id, sound.assetId);
      onGuideUpdated(res.styleGuide);
      return;
    }
    const next = sounds.filter(s => s.id !== sound.id);
    // Transitions paired with it lose the pairing in the same save, as they do when an uploaded sound's file is deleted.
    if (transitions.some(t => t.soundId === sound.id)) {
      await onSave({ sounds: next, transitions: transitions.map(t => (t.soundId === sound.id ? { ...t, soundId: undefined } : t)) });
    } else {
      await onSave({ sounds: next });
    }
  });

  const removeLook = () => save(async () => {
    setLookShown(false);
    await onSave({ colorLook: null });
  });

  const shownShot = !playback.transition && shots.find(s => s.id === shownShotId) || null;
  const shownGraphic = !playback.transition && !shownShot && shownGraphicId
    ? graphicItems.find(g => g.id === shownGraphicId) ?? null
    : null;
  const showingLook = lookShown && !!look && !playback.transition && !shownShot && !shownGraphic;
  const playingSound = Boolean(soundRow && player.playingId === soundRow);
  const hasSelection = Boolean(playback.transition || shownShot || shownGraphic || showingLook || playingSound);
  const holds = shots.length + transitions.length + graphicItems.length + sounds.length + (look ? 1 : 0);
  /** What the picture shows, said at the viewer's top. */
  const showingName = playback.transition?.name ?? shownShot?.name ?? shownGraphic?.name ?? (showingLook ? look?.name || "Camera look" : "Overview");
  const showingOverview = !playback.transition && !shownShot && !shownGraphic && !showingLook;
  const backdropPosterUrl = guide?.previewBackdrop
    ? computerApi().styleGuidePreviewBackdropUrl(guide.id, "poster", guide.previewBackdrop.updatedAt)
    : undefined;

  const handleBackdropChanged = (updated: StyleGuideRecord, changed: "set" | "clear") => {
    onGuideUpdated(updated);
    // When setting custom footage while on the static overview, jump straight into a preview that shows it in action.
    if (changed === "set" && showingOverview) {
      const overlayGraphic = updated.graphics.find(g => g.hasAlpha !== false && g.kind !== "intro" && g.kind !== "outro");
      if (overlayGraphic) {
        setShownGraphicId(overlayGraphic.id);
      } else if (updated.colorLook) {
        setLookShown(true);
      } else if (updated.transitions[0]) {
        playTransition(updated.transitions[0]);
      }
    }
  };

  const clearSelectionRef = useRef<() => void>(() => {});
  clearSelectionRef.current = () => {
    const stopAudio = Boolean(playback.transition || playingSound);
    playback.stop();
    setShownShotId(null);
    setShownGraphicId(null);
    setLookShown(false);
    setSoundRow(null);
    if (stopAudio) player.stop();
  };

  // Clicking an active item again keeps it selected (or replays it); clicking outside any item in the preview pane deselects it.
  useEffect(() => {
    if (!hasSelection) {
      pressedInsideRef.current = false;
      return;
    }
    const isProtected = (target: EventTarget | null) => {
      const el = targetElement(target);
      if (!el) return true;
      if (el.closest(KEEP_SELECTION_SELECTOR)) return true;
      const pane = shellRef.current?.closest(".style-guide-preview-pane");
      if (pane) return !pane.contains(el);
      return Boolean(el.closest(".skill-chat, .skill-editor-toolbar"));
    };
    const onPointerDown = (e: Event) => {
      pressedInsideRef.current = isProtected(e.target);
    };
    const onPointerCancel = () => {
      pressedInsideRef.current = false;
    };
    const onClick = (e: MouseEvent) => {
      const wasProtected = pressedInsideRef.current;
      pressedInsideRef.current = false;
      if (wasProtected || isProtected(e.target) || isScrollbarClick(e)) return;
      clearSelectionRef.current();
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("pointercancel", onPointerCancel, true);
    document.addEventListener("click", onClick);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("pointercancel", onPointerCancel, true);
      document.removeEventListener("click", onClick);
    };
  }, [hasSelection]);

  // One group for each kind the style holds, under a quiet heading; a kind it has none of has no heading.
  const searching = holds > SEARCH_FROM && query.trim() !== "";
  const shown = (kind: string, words: (string | undefined)[]) => !searching || matches(query, [kind, ...words]);
  const shotRows = guide ? shots.filter(shot => shown("Shots", [shot.name, shot.when])).map(shot => (
    <Row
      key={shot.id}
      name={shot.name}
      active={shownShot?.id === shot.id}
      leading={<ShotPicture guide={guide} shot={shot} />}
      hint="See this shot"
      pressed={shownShot?.id === shot.id}
      rule={shot.when && shot.when[0]!.toLocaleUpperCase() + shot.when.slice(1)}
      locked={locked}
      onPress={() => selectShot(shot)}
      onRemove={() => setRemoval({ kind: "shot", item: shot })}
    />
  )) : [];
  const transitionRows = transitions.filter(tr => {
    const sting = tr.type === "sting" && tr.graphicId ? graphicItems.find(g => g.id === tr.graphicId) : undefined;
    return shown("Transitions", [tr.name, tr.usageRule, transitionKind(tr, guide), sting?.name, soundLabelFor(guide, tr.soundId)]);
  }).map(tr => {
    const sting = tr.type === "sting" && tr.graphicId ? graphicItems.find(g => g.id === tr.graphicId) : undefined;
    const paired = soundLabelFor(guide, tr.soundId);
    return (
      <Row
        key={tr.id}
        name={tr.name}
        active={playback.transition?.id === tr.id}
        hint="Play this transition"
        badge={tr.isDefault && <span className="style-guide-default-badge">Default</span>}
        chips={
          <>
            <span className="sg-meta-chip tnum">{transitionKind(tr, guide)} · {tr.duration.toFixed(2)}s</span>
            {paired ? (
              <span className="sg-meta-chip">
                <Icon name="audio" size={10} /> {paired}
              </span>
            ) : sting?.hasAudio ? (
              <span className="sg-meta-chip">
                <Icon name="audio" size={10} /> own sound
              </span>
            ) : null}
          </>
        }
        rule={tr.usageRule}
        locked={locked}
        onPress={() => playTransition(tr)}
        onRemove={() => setRemoval({ kind: "transition", item: tr })}
      />
    );
  });
  const graphicRows = graphicItems.filter(item =>
    shown("Graphics", [
      item.name,
      GRAPHIC_KIND_LABEL[item.kind],
      item.placement,
      item.usageRule,
      item.editableText ? "words change each time" : undefined,
    ]),
  ).map(item => {
    const active = shownGraphic?.id === item.id;
    const isVideo = isVideoGraphic(guide, item);
    const meta = [
      GRAPHIC_KIND_LABEL[item.kind],
      item.placement,
      item.duration !== undefined ? `${item.duration.toFixed(2)}s` : undefined,
      item.hasAlpha ? "alpha" : undefined,
    ].filter(Boolean).join(" · ");
    return (
      <Row
        key={item.id}
        name={item.name}
        active={active}
        leading={guide ? <GraphicThumb guide={guide} graphic={item} /> : undefined}
        hint={isVideo ? "Play this graphic" : "Preview this graphic"}
        pressed={active}
        chips={
          <>
            <span className="sg-meta-chip tnum">{meta}</span>
            {item.editableText && <span className="sg-meta-chip">Words change each time</span>}
            {item.hasAudio && (
              <span className="sg-meta-chip tnum">
                <Icon name="audio" size={10} /> {item.volumeDb !== undefined ? level(item.volumeDb) : "Audio"}
              </span>
            )}
          </>
        }
        rule={item.usageRule}
        locked={locked}
        onPress={() => selectGraphic(item)}
        onRemove={() => setRemoval({ kind: "graphic", item })}
      />
    );
  });
  const soundRows = sounds.filter(sound => shown("Sounds", [sound.name, sound.usageRule])).map(sound => {
    const playing = soundRow === sound.id && player.playingId === sound.id;
    return (
      <Row
        key={sound.id}
        name={sound.name}
        active={playing}
        icon="play"
        hint="Play this sound"
        chips={
          <span className="sg-meta-chip tnum">
            {sound.duration !== undefined ? `${sound.duration.toFixed(2)}s · ` : ""}{level(sound.volumeDb)}
          </span>
        }
        rule={sound.usageRule}
        trailing={<SoundWaveform bars={soundWaveforms[sound.id]} playing={playing} progress={playing ? player.progress : 0} />}
        locked={locked}
        onPress={() => playSound(sound)}
        onRemove={() => (sound.source === "asset" ? setRemoval({ kind: "sound", item: sound }) : void removeSound(sound))}
      />
    );
  });
  const lookRow = look && shown("Color look", [look.name || "Camera look", look.notes, look.lutName]) && (
    <Row
      key="look"
      name={look.name || "Camera look"}
      active={showingLook}
      icon="play"
      hint="Show before and after"
      pressed={showingLook}
      chips={look.lutName && (
        <span className="sg-meta-chip">
          <Icon name="file" size={10} /> <span className="truncate max-w-[240px]">{look.lutName}</span>
        </span>
      )}
      rule={look.notes}
      detail={showingLook ? colorLookReadouts(look).map(r => `${r.label} ${r.value}`).join(" · ") : undefined}
      locked={locked}
      onPress={selectLook}
      onRemove={() => void removeLook()}
    />
  );
  const groups = [
    { name: "Shots", rows: shotRows },
    { name: "Transitions", rows: transitionRows },
    { name: "Graphics", rows: graphicRows },
    { name: "Sounds", rows: soundRows },
    { name: "Color look", rows: lookRow ? [lookRow] : [] },
  ].filter(group => group.rows.length > 0);

  const removalBody = (() => {
    if (!removal) return "";
    if (removal.kind === "sound") {
      const lead = isOwnedSoundFile(removal.item)
        ? "Scarlet deletes this style's copy of this file."
        : "Scarlet takes this sound out of this style.";
      return `${lead} This cannot be undone.`;
    }
    if (removal.kind === "shot") {
      return "Scarlet takes this shot out of this style and won't start from it again. Videos already edited keep it. This cannot be undone.";
    }
    if (removal.kind === "graphic") {
      const affected = transitions.filter(t => t.graphicId === removal.item.id);
      const lead = isOwnedGraphicFile(removal.item)
        ? "Scarlet deletes this style's copy of this file."
        : "Scarlet takes this graphic out of this style.";
      return `${lead} ${affectedTransitionsNote(affected)}Videos already edited keep it. This cannot be undone.`;
    }
    return "Scarlet takes this transition out of this style. This cannot be undone.";
  })();

  return (
    <div ref={shellRef} className={`sg-stage-shell ${holds > 0 ? "has-list" : ""}`}>
      {/* A viewer round the picture: what it shows at the top, the picture as large as fits, lit softly by the style's
          own preview, and the style's description and preview footage at its foot (the editor chose it on 2026-12-03). */}
      <div className="style-guide-preview-stage sg-viewer">
        <div className="sg-viewer-head">
          <span className="sg-viewer-showing">{showingName}</span>
          {zoomable && showingOverview && <span className="sg-viewer-tip">Click the picture to see it full size</span>}
        </div>
        <div className="sg-viewer-mid">
          <div className="sg-viewer-pic">
            {glowUrl && <img className="sg-viewer-glow" src={glowUrl} alt="" aria-hidden="true" />}
            <div className="sg-viewer-frame">
              {playback.transition
                ? <TransitionPreview transition={playback.transition} phase={playback.phase} guide={guide} />
                : shownShot && guide
                  ? <ShotPicture key={shownShot.id} guide={guide} shot={shownShot} whole />
                : shownGraphic && guide
                  ? <GraphicPreview guide={guide} graphic={shownGraphic} playNonce={graphicPlayNonce} onEnded={() => setShownGraphicId(null)} />
                  : showingLook
                    ? <ColorLookPreview look={look} backdropUrl={backdropPosterUrl} />
                    : graphics}
            </div>
          </div>
        </div>
        {guide && (
          <div className="sg-viewer-foot">
            {guide.description && <p className="style-guide-preview-caption">{guide.description}</p>}
            <PreviewBackdropBar
              guide={guide}
              disabled={locked}
              onBackdropChanged={handleBackdropChanged}
            />
          </div>
        )}
      </div>

      <InlineError>{err}</InlineError>
      {removal && (
        <ConfirmDialog
          open
          danger
          onClose={() => setRemoval(null)}
          title={`Remove “${removal.item.name}”?`}
          confirmLabel="Remove"
          body={removalBody}
          onConfirm={() => (
            removal.kind === "sound"
              ? removeSound(removal.item)
              : removal.kind === "graphic"
                ? removeGraphic(removal.item)
                : removal.kind === "shot"
                  ? removeShot(removal.item)
                  : removeTransition(removal.item)
          )}
        />
      )}

      {/* The picture stays where it is and only the list scrolls, so a row far down a long list still plays in view.
          In a wide pane the list stands beside the picture; in a narrow one, under it. */}
      <div className="sg-stage-side">
        {holds > SEARCH_FROM && (
          <div className="sg-stage-search">
            <Icon name="search" size={12} />
            <input
              className="field"
              type="search"
              placeholder="Search this style…"
              aria-label="Search this style"
              value={query}
              spellCheck={false}
              onChange={e => setQuery(e.target.value)}
              onKeyDown={e => {
                if (e.key === "Escape" && query && !isComposing(e)) {
                  e.stopPropagation();
                  setQuery("");
                }
              }}
            />
          </div>
        )}

        <div className="sg-stage-list">
          {searching && groups.length === 0 && <p className="sg-stage-empty">Nothing in this style matches “{query.trim()}”.</p>}
          {groups.map(group => (
            <section key={group.name} className="sg-item-group" aria-label={group.name}>
              <div className="sg-item-group-head">
                <h3 className="sg-item-group-name">{group.name}</h3>
                <span className="sg-item-group-count tnum" aria-hidden="true">{group.rows.length}</span>
              </div>
              <ul className="sg-item-list">{group.rows}</ul>
            </section>
          ))}

          <p className="sg-stage-hint">
            {holds > 0
              ? "To add or change anything, ask Scarlet in the chat or drop a file."
              : "Shots you keep, transitions, graphics, sounds and a color look show here once this style has them. Ask Scarlet in the chat or drop a file."}
          </p>
        </div>
      </div>
    </div>
  );
}
