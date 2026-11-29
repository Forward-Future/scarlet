import { useEffect, useState, type ReactNode } from "react";
import type { StyleGuideRecord, StyleGuideSound, StyleGuideTransition, UpdateStyleGuideRequest } from "@scarlet/shared";
import { ConfirmDialog, Icon, InlineError, type IconName } from "../../components/ui/primitives";
import { api, errorMessage } from "../../lib/client";
import { ColorLookPreview, colorLookReadouts } from "./ColorLookPreview";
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

function Row({
  name,
  active,
  icon = "play",
  hint,
  pressed,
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
  /** What a press does, said on hover. */
  hint: string;
  pressed?: boolean;
  chips: ReactNode;
  rule?: string;
  detail?: string;
  locked: boolean;
  onPress(): void;
  onRemove(): void;
}) {
  return (
    <li className={`sg-item-row ${active ? "is-active" : ""}`}>
      <button type="button" className="sg-item-main" title={hint} aria-pressed={pressed} onClick={onPress}>
        <span className="sg-item-play" aria-hidden="true">
          <Icon name={icon} size={11} />
        </span>
        <div className="min-w-0 flex-1">
          <div className="sg-item-title-line">
            <span className="sg-item-name">{name}</span>
            {chips}
          </div>
          {rule && <div className="sg-item-rule">{rule}</div>}
          {detail && <div className="sg-item-rule tnum">{detail}</div>}
        </div>
      </button>
      <div className="sg-item-actions">
        <button type="button" className="btn-icon hover:text-bad" aria-label={`Remove ${name}`} title="Remove" disabled={locked} onClick={onRemove}>
          <Icon name="x" size={12} />
        </button>
      </div>
    </li>
  );
}

/**
 * A style's picture and, under it, one list of everything else the style holds, grouped by kind under quiet headings:
 * its transitions, its sounds and its color look. A press on a row plays or shows it in the picture, and its × takes it out of the style. Nothing is set
 * here by hand: adding or changing any of it is asked of Scarlet in the style's chat or comes from a style file (the
 * editor's decision, 2026-11-29, in place of a tab for each kind).
 */
export function StyleStage({
  guide,
  disabled,
  player,
  graphics,
  onSave,
  onGuideUpdated,
}: {
  guide: StyleGuideRecord | null;
  disabled: boolean;
  player: StyleSoundPlayer;
  /** The style's graphics preview, which the picture shows whenever no row is playing or showing in it. */
  graphics: ReactNode;
  onSave(patch: Pick<UpdateStyleGuideRequest, "transitions" | "sounds" | "colorLook">): Promise<void>;
  onGuideUpdated(next: StyleGuideRecord): void;
}) {
  const transitions = guide?.transitions ?? [];
  const sounds = guide?.sounds ?? [];
  const look = guide?.colorLook;
  const playback = useTransitionPlayback(player.play);
  const [lookShown, setLookShown] = useState(false);
  /** The sound row that started the sound playing, so a transition's own sound doesn't light a row. */
  const [soundRow, setSoundRow] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [query, setQuery] = useState("");
  const [err, setErr] = useState<string | null>(null);
  // A transition's × and an uploaded sound's × ask first, as every press that deletes does; a starter sound comes back from the chat.
  const [removal, setRemoval] = useState<{ kind: "transition"; item: StyleGuideTransition } | { kind: "sound"; item: StyleGuideSound } | null>(null);

  useEffect(() => {
    if (!look) setLookShown(false);
  }, [look]);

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

  const playTransition = (tr: StyleGuideTransition) => {
    setSoundRow(null);
    player.stop();
    playback.play(tr);
  };

  const toggleSound = (sound: StyleGuideSound) => {
    playback.stop();
    if (soundRow === sound.id && player.playingId === sound.id) {
      player.stop();
      setSoundRow(null);
      return;
    }
    setSoundRow(sound.id);
    player.play(sound.id);
  };

  const toggleLook = () => {
    playback.stop();
    setLookShown(shown => !shown);
  };

  const removeTransition = (tr: StyleGuideTransition) => save(async () => {
    if (playback.transition?.id === tr.id) playback.stop();
    const rest = transitions.filter(t => t.id !== tr.id);
    // A style with transitions keeps a default: the first one left takes it over.
    const next = tr.isDefault && !rest.some(t => t.isDefault) ? rest.map((t, i) => (i === 0 ? { ...t, isDefault: true } : t)) : rest;
    await onSave({ transitions: next });
  });

  const removeSound = (sound: StyleGuideSound) => save(async () => {
    if (player.playingId === sound.id) player.stop();
    if (sound.source === "asset" && sound.assetId) {
      const res = await api.deleteStyleGuideAsset(guide!.id, sound.assetId);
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

  const showingLook = lookShown && !!look && !playback.transition;
  const holds = transitions.length + sounds.length + (look ? 1 : 0);

  // One group for each kind the style holds, under a quiet heading; a kind it has none of has no heading.
  const searching = holds > SEARCH_FROM && query.trim() !== "";
  const shown = (kind: string, words: (string | undefined)[]) => !searching || matches(query, [kind, ...words]);
  const transitionRows = transitions.filter(tr => shown("Transitions", [tr.name, tr.usageRule, transitionKind(tr), soundLabelFor(guide, tr.soundId)])).map(tr => {
    const paired = soundLabelFor(guide, tr.soundId);
    return (
      <Row
        key={tr.id}
        name={tr.name}
        active={playback.transition?.id === tr.id}
        hint="Play this transition"
        chips={
          <>
            {tr.isDefault && <span className="style-guide-default-badge">Default</span>}
            <span className="sg-meta-chip">{transitionKind(tr)} · {tr.duration.toFixed(2)}s</span>
            {paired && (
              <span className="sg-meta-chip">
                <Icon name="audio" size={10} /> {paired}
              </span>
            )}
          </>
        }
        rule={tr.usageRule}
        locked={locked}
        onPress={() => playTransition(tr)}
        onRemove={() => setRemoval({ kind: "transition", item: tr })}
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
        icon={playing ? "stop" : "play"}
        hint={playing ? "Stop" : "Play this sound"}
        chips={
          <span className="sg-meta-chip tnum">
            {sound.duration !== undefined ? `${sound.duration.toFixed(2)}s · ` : ""}{level(sound.volumeDb)}
          </span>
        }
        rule={sound.usageRule}
        locked={locked}
        onPress={() => toggleSound(sound)}
        onRemove={() => (sound.source === "asset" ? setRemoval({ kind: "sound", item: sound }) : void removeSound(sound))}
      />
    );
  });
  const lookRow = look && shown("Color look", [look.name || "Camera look", look.notes, look.lutName]) && (
    <Row
      key="look"
      name={look.name || "Camera look"}
      active={showingLook}
      icon={showingLook ? "stop" : "play"}
      hint={showingLook ? "Back to the graphics" : "Show before and after"}
      pressed={showingLook}
      chips={look.lutName && (
        <span className="sg-meta-chip">
          <Icon name="file" size={10} /> <span className="truncate max-w-[240px]">{look.lutName}</span>
        </span>
      )}
      rule={look.notes}
      detail={showingLook ? colorLookReadouts(look).map(r => `${r.label} ${r.value}`).join(" · ") : undefined}
      locked={locked}
      onPress={toggleLook}
      onRemove={() => void removeLook()}
    />
  );
  const groups = [
    { name: "Transitions", rows: transitionRows },
    { name: "Sounds", rows: soundRows },
    { name: "Color look", rows: lookRow ? [lookRow] : [] },
  ].filter(group => group.rows.length > 0);

  return (
    <div className="sg-stage-shell">
      <div className="style-guide-preview-stage">
        {playback.transition
          ? <TransitionPreview transition={playback.transition} phase={playback.phase} />
          : showingLook
            ? <ColorLookPreview look={look} />
            : graphics}
        {guide?.description && <p className="style-guide-preview-caption">{guide.description}</p>}
      </div>

      <InlineError>{err}</InlineError>
      {removal && (
        <ConfirmDialog
          open
          danger
          onClose={() => setRemoval(null)}
          title={`Remove “${removal.item.name}”?`}
          confirmLabel="Remove"
          body={removal.kind === "sound"
            ? "Scarlet deletes the style guide's copy of this file. This cannot be undone."
            : "Scarlet takes this transition out of the style guide. This cannot be undone."}
          onConfirm={() => (removal.kind === "sound" ? removeSound(removal.item) : removeTransition(removal.item))}
        />
      )}

      {/* The picture stays where it is and only the list scrolls, so a row far down a long list still plays in view. */}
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
              if (e.key === "Escape" && query) {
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
            <h3 className="sg-item-group-name">{group.name}</h3>
            <ul className="sg-item-list">{group.rows}</ul>
          </section>
        ))}

        <p className="sg-stage-hint">
          {holds > 0
            ? "To add or change anything, ask Scarlet in the chat or drop a file."
            : "Transitions, sounds and a color look show here once this style has them. Ask Scarlet in the chat or drop a file."}
        </p>
      </div>
    </div>
  );
}
