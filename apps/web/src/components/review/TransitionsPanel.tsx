import { PageCovered } from "../../lib/pageVisibility";
import { useContext, useEffect, useMemo, useRef, useState } from "react";
import { BUILTIN_TRANSITIONS, type BuiltinTransitionInfo, type TransitionCategory } from "@scarlet/timeline";
import { isLutFileName, type SavedLut, type SharedLibraryKind, type TransitionPack } from "@scarlet/shared";
import { activeDevice, api, errorMessage, localApi } from "../../lib/client";
import { fileBaseName } from "../../lib/fileName";
import { isComposing } from "../../lib/hotkeys";
import { describeLibrarySync } from "../../lib/librarySync";
import { useDeviceList } from "../../lib/linkedDevices";
import { useFileDropTarget } from "../../lib/uiHooks";
import { lutMention, useLutsStore } from "../../stores/luts";
import { useProjectStore } from "../../stores/project";
import { insertInDraft, useUiStore } from "../../stores/ui";
import { interactiveFrameUrl } from "./thumbs";
import { ConfirmDialog, Icon } from "../ui/primitives";
import { SyncStatusView } from "../ui/SyncStatus";

type Filter = "all" | TransitionCategory | "packs" | "luts";

const MODE_LABEL: Record<TransitionPack["mode"], string> = {
  alpha: "Alpha",
  screen: "Screen",
  luma: "Matte",
};

const formatSec = (d: number) => `${Math.round(d * 10) / 10} s`;

/**
 * Transitions popover: opens under the chat header from `⋯ → Transitions` (same floating card pattern as Learnings).
 * Hover any tile to preview the transition live on the current project's footage; click to insert it into the message
 * box; drop or click Import to add global custom video transition packs (.mov, .mp4, .webm), or LUTs (.cube, .3dl),
 * which are saved for every project beside them, shown on the project's own footage, and named in a message with a click.
 */
export function TransitionsPanel({ onClose }: { onClose(): void }) {
  const media = useProjectStore(s => s.current?.media);
  const timeline = useProjectStore(s => s.current?.timeline);
  const [filter, setFilter] = useState<Filter>("all");
  const [packs, setPacks] = useState<TransitionPack[]>([]);
  const [loading, setLoading] = useState(true);
  const [readFailed, setReadFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [importing, setImporting] = useState(false);
  const [error, setError] = useState("");
  // The pack the editor pressed × on, until they say whether it goes: every project shares it.
  const [removing, setRemoving] = useState<TransitionPack>();
  const [removingLut, setRemovingLut] = useState<SavedLut>();
  const asking = useRef(false);
  asking.current = !!removing || !!removingLut;
  const luts = useLutsStore(s => s.luts);
  const lutStatus = useLutsStore(s => s.status);
  const loadLuts = useLutsStore(s => s.load);
  const { view: devices, refresh: checkSync } = useDeviceList();
  // Read anew each time the panel opens, as the packs are: another computer can have shared one since, and a read that
  // failed earlier is tried again.
  useEffect(() => { void loadLuts(); }, [loadLuts]);
  // The desktop app hands a dropped file to the drop zone under the pointer, by its path: the panel is one, so a
  // file dropped on it becomes a pack here and not footage in the project or a file on the next message.
  const { over: dragging, dropProps } = useFileDropTarget(
    paths => void importFiles(paths.map(path => ({ path }))),
  );
  const panel = dropProps.ref;
  const fileInput = useRef<HTMLInputElement>(null);

  const covered = useContext(PageCovered);
  const close = useRef(onClose);
  close.current = onClose;

  useEffect(() => {
    let live = true;
    setLoading(true);
    setReadFailed(false);
    api.transitions().then(res => {
      if (live) { setPacks(res.packs); setLoading(false); }
    }).catch(err => {
      if (live) { setError(errorMessage(err)); setReadFailed(true); setLoading(false); }
    });
    return () => { live = false; };
  }, [attempt]);

  // A linked project's packs and pictures come from its computer, which has what is imported or deleted here once the two
  // have synced. They are asked for again then.
  const there = (kind: SharedLibraryKind, itemId?: string) => !!activeDevice
    && describeLibrarySync({ devices, kinds: [kind], itemId, peerId: activeDevice })?.state === "synced";
  const packsThere = there("transition");
  const packsWereThere = useRef(packsThere);
  useEffect(() => {
    if (packsThere && !packsWereThere.current) api.transitions().then(res => setPacks(res.packs), () => {});
    packsWereThere.current = packsThere;
  }, [packsThere]);

  useEffect(() => {
    panel.current?.focus();
  }, []);
  useEffect(() => {
    if (covered) return;
    const press = (e: PointerEvent) => {
      const at = e.target as Element | null;
      // The question about removing a pack is the panel's own: a press in it, or on its backdrop, leaves the panel open.
      if (!panel.current?.contains(at) && !at?.closest("dialog")) close.current();
    };
    const key = (e: KeyboardEvent) => {
      // Esc closes that question first, and the dialog sees to it.
      if (e.key !== "Escape" || isComposing(e) || asking.current) return;
      e.preventDefault();
      e.stopPropagation();
      close.current();
    };
    document.addEventListener("pointerdown", press);
    window.addEventListener("keydown", key, true);
    return () => {
      document.removeEventListener("pointerdown", press);
      window.removeEventListener("keydown", key, true);
    };
  }, [covered]);

  // Pull two distinct frames from the project's actual footage so previews show the editor's own video.
  const frames = useMemo((): { a?: string; b?: string; look?: { mediaId: string; t: number } } => {
    const videos = (media ?? []).filter(m => m.kind === "video" && (m.duration ?? 0) > 0);
    if (!videos.length) return {};
    const mediaById = new Map(videos.map(v => [v.id, v]));
    const vTrack = timeline?.tracks.find(t => t.kind === "video");
    const clips = (vTrack?.clips ?? []).filter(c => c.kind === "media" && mediaById.has(c.mediaId));
    if (clips.length >= 2) {
      const c1 = clips[0]!;
      const c2 = clips[Math.min(clips.length - 1, Math.max(1, Math.floor(clips.length / 2)))]!;
      if (c1.kind === "media" && c2.kind === "media") {
        const t1 = c1.sourceIn + Math.max(0.2, (c1.sourceOut - c1.sourceIn) * 0.45);
        const t2 = c2.sourceIn + Math.max(0.2, (c2.sourceOut - c2.sourceIn) * 0.45);
        return {
          a: interactiveFrameUrl(api.frameUrl(c1.mediaId, t1, 320)),
          b: interactiveFrameUrl(api.frameUrl(c2.mediaId, t2, 320)),
          look: { mediaId: c1.mediaId, t: t1 },
        };
      }
    }
    if (videos.length >= 2) {
      const v1 = videos[0]!;
      const v2 = videos[1]!;
      return {
        a: interactiveFrameUrl(api.frameUrl(v1.id, Math.min(3, (v1.duration ?? 4) * 0.25), 320)),
        b: interactiveFrameUrl(api.frameUrl(v2.id, Math.min(3, (v2.duration ?? 4) * 0.35), 320)),
        look: { mediaId: v1.id, t: Math.min(3, (v1.duration ?? 4) * 0.25) },
      };
    }
    const v = videos[0]!;
    const d = v.duration ?? 6;
    return {
      a: interactiveFrameUrl(api.frameUrl(v.id, d * 0.16, 320)),
      b: interactiveFrameUrl(api.frameUrl(v.id, d * 0.72, 320)),
      look: { mediaId: v.id, t: d * 0.16 },
    };
  }, [media, timeline]);

  const [brokenFrames, setBrokenFrames] = useState(false);
  const frameA = brokenFrames ? undefined : frames.a;
  const frameB = brokenFrames ? undefined : frames.b;

  function pickTransition(label: string, isPack = false) {
    const ui = useUiStore.getState();
    const draft = ui.agentDraft.trim();
    if (!draft) {
      if (isPack) {
        ui.setAgentDraft(`Add the "${label}" transition`);
      } else {
        const lower = label.toLowerCase();
        const article = /^[aeiou]/i.test(lower) ? "an" : "a";
        ui.setAgentDraft(`Add ${article} ${lower} transition`);
      }
    } else {
      insertInDraft(isPack ? `"${label}" transition` : `${label.toLowerCase()} transition`);
    }
    ui.focusComposer();
    onClose();
  }

  /** The editor picked a saved LUT: the message names it, as picking one from the / list does. */
  function pickLut(lut: SavedLut) {
    const ui = useUiStore.getState();
    if (ui.agentDraft.trim()) insertInDraft(lutMention(lut));
    else ui.setAgentDraft(`Use the ${lutMention(lut)} `);
    ui.focusComposer();
    onClose();
  }

  /** A file the editor picked or dropped: its bytes, or in the desktop app where it is on disk. A LUT is saved as one. */
  async function importFiles(files: FileList | (File | { path: string })[]) {
    const list = [...files];
    if (!list.length) return;
    setImporting(true);
    setError("");
    // The files that failed, by what was wrong. A downloaded pack can hold its read-me: the files after it still come in.
    const failed = new Map<string, string[]>();
    for (const file of list) {
      const name = "path" in file ? file.path : file.name;
      try {
        if (isLutFileName(name)) {
          await useLutsStore.getState().add(file);
          checkSync(); // Now, or a quick sync could start and end between two looks.
          if (filter !== "all") setFilter("luts");
          continue;
        }
        // Saved on this computer, which shares it: the link to another one only reads its packs.
        const { pack } = await localApi().importTransitionPack(file);
        checkSync();
        // Listed as it lands: a file after it that fails leaves this one saved on the engine.
        setPacks(prev => [pack, ...prev.filter(p => p.id !== pack.id)]);
        if (filter !== "all") setFilter("packs");
      } catch (err) {
        const why = errorMessage(err);
        failed.set(why, [...failed.get(why) ?? [], fileBaseName(name)]);
      }
    }
    if (failed.size) setError([...failed].map(([why, names]) => list.length > 1 ? `${names.join(", ")}: ${why}` : why).join(" "));
    setImporting(false);
    if (fileInput.current) fileInput.current.value = "";
  }

  async function removePack(pack: TransitionPack) {
    setError("");
    await localApi().deleteTransitionPack(pack.id);
    setPacks(prev => prev.filter(p => p.id !== pack.id));
  }

  const builtins = useMemo(() => {
    if (filter === "packs") return [];
    if (filter === "all") return BUILTIN_TRANSITIONS;
    return BUILTIN_TRANSITIONS.filter(t => t.category === filter);
  }, [filter]);

  const showPacks = filter === "all" || filter === "packs";
  const showLuts = filter === "all" || filter === "luts";

  const tabs: { id: Filter; label: string }[] = [
    { id: "all", label: "All" },
    { id: "motion", label: "Motion" },
    { id: "smooth", label: "Smooth" },
    { id: "light", label: "Light" },
    { id: "packs", label: packs.length ? `Packs ${packs.length}` : "Packs" },
    { id: "luts", label: luts.length ? `LUTs ${luts.length}` : "LUTs" },
  ];

  return (
    <div
      className={`learn-panel tx-panel${dragging ? " is-dropping" : ""}`}
      role={covered ? undefined : "dialog"}
      aria-label="Transitions"
      tabIndex={-1}
      data-shortcut-overlay={covered ? undefined : ""}
      {...dropProps}
    >
      <div className="tx-head">
        <h2 className="learn-heading tx-title">Transitions</h2>
        <div className="tx-head-actions">
          <button
            type="button"
            className="tx-import-btn"
            disabled={importing}
            title="Import custom video transitions (.mov, .mp4, .webm) or LUTs (.cube, .3dl)"
            onClick={() => fileInput.current?.click()}
          >
            <Icon name="plus" size={11} />
            {importing ? "Importing…" : "Import"}
          </button>
          <button
            type="button"
            className="edit-card-icon"
            aria-label="Close transitions"
            title="Close (Esc)"
            onClick={onClose}
          >
            <Icon name="x" size={12} />
          </button>
        </div>
        <input
          ref={fileInput}
          type="file"
          accept=".mov,.mp4,.m4v,.webm,.mkv,video/*,.cube,.3dl"
          multiple
          hidden
          onChange={e => { if (e.target.files?.length) void importFiles(e.target.files); }}
        />
      </div>

      <div className="tx-tabs" role="group" aria-label="Transition categories">
        {tabs.map(t => (
          <button
            key={t.id}
            type="button"
            className="tx-tab"
            aria-pressed={filter === t.id}
            onClick={() => setFilter(t.id)}
          >
            {t.label}
          </button>
        ))}
      </div>

      {error && <p className="learn-problem tx-error" role="alert">{error}</p>}

      <div className="tx-body">
        {/* Imports arrive asynchronously. Keep the available tiles in place while their lists load. */}
        {builtins.length > 0 && (
          <div className="tx-section">
            {filter === "all" && <div className="tx-section-label">Built-in</div>}
            <div className="tx-grid">
              {builtins.map(tx => (
                <BuiltinTile
                  key={tx.id}
                  tx={tx}
                  frameA={frameA}
                  frameB={frameB}
                  onFrameError={() => setBrokenFrames(true)}
                  onPick={() => pickTransition(tx.name, false)}
                />
              ))}
            </div>
          </div>
        )}

        {filter === "packs" && loading && !packs.length && <div className="tx-wait" role="status">Loading packs…</div>}
        {filter === "luts" && (lutStatus === "idle" || lutStatus === "loading") && !luts.length &&
          <div className="tx-wait" role="status">Loading LUTs…</div>}
        {showPacks && packs.length > 0 && (
          <div className="tx-section">
            {filter === "all" && <div className="tx-section-label">Imported packs</div>}
            <div className="tx-grid">
              {packs.map(pack => (
                <PackTile
                  key={pack.id}
                  pack={pack}
                  there={there("transition", pack.id)}
                  onPick={() => pickTransition(pack.name, true)}
                  onDelete={() => setRemoving(pack)}
                />
              ))}
            </div>
          </div>
        )}

        {filter === "packs" && readFailed && !packs.length && <div className="tx-wait" role="alert">
          Couldn’t load packs. <button type="button" className="simple-link" onClick={() => { setError(""); setAttempt(n => n + 1); }}>Retry</button>
        </div>}
        {filter === "packs" && !loading && !readFailed && packs.length === 0 && (
          <div className="tx-empty">
            <p className="tx-empty-title">No custom packs yet.</p>
            <p className="tx-empty-copy">
              Drop or import .mov alpha swipes, .mp4 light leaks &amp; film burns, or black-and-white luma matte videos.
            </p>
            <button type="button" className="tx-import-btn" disabled={importing} onClick={() => fileInput.current?.click()}>
              <Icon name="plus" size={11} />
              Import video pack
            </button>
          </div>
        )}

        {showLuts && luts.length > 0 && (
          <div className="tx-section">
            {filter === "all" && <div className="tx-section-label">LUTs</div>}
            <div className="tx-grid">
              {luts.map(lut => (
                <LutTile
                  key={lut.id}
                  lut={lut}
                  frame={frames.look && !brokenFrames ? interactiveFrameUrl(api.frameUrl(frames.look.mediaId, frames.look.t, 320, lut.path)) : undefined}
                  there={there("lut", lut.id)}
                  onPick={() => pickLut(lut)}
                  onDelete={() => setRemovingLut(lut)}
                />
              ))}
            </div>
          </div>
        )}

        {filter === "luts" && lutStatus === "error" && !luts.length && <div className="tx-wait" role="alert">
          Couldn’t load LUTs. <button type="button" className="simple-link" onClick={() => void loadLuts()}>Retry</button>
        </div>}
        {filter === "luts" && lutStatus === "ready" && luts.length === 0 && (
          <div className="tx-empty">
            <p className="tx-empty-title">No LUTs yet.</p>
            <p className="tx-empty-copy">
              Drop or import a .cube or .3dl file: a camera's conversion or a colour look. Every project can use it.
            </p>
            <button type="button" className="tx-import-btn" disabled={importing} onClick={() => fileInput.current?.click()}>
              <Icon name="plus" size={11} />
              Import LUT
            </button>
          </div>
        )}
      </div>

      <div className="tx-foot">
        <span>Hover to preview · Click to use in chat</span>
        {(() => {
          const showCustom = packs.length > 0 || luts.length > 0 || filter === "packs" || filter === "luts";
          if (!showCustom) return null;
          const display = describeLibrarySync({
            devices,
            kinds: ["transition", "lut"],
            peerId: activeDevice || undefined,
            remoteHost: !!activeDevice,
            subject: "Imported packs and LUTs",
          });
          if (!display) return null;
          const label = display.state === "synced"
            ? (activeDevice ? "Imported packs & LUTs synced with this computer" : "Imported packs & LUTs synced across your computers")
            : display.state === "syncing"
              ? "Syncing imported packs & LUTs…"
              : display.state === "out_of_sync"
                ? "Imported packs & LUTs out of sync"
                : `Imported packs & LUTs · ${display.label.toLowerCase()}`;
          return <SyncStatusView display={display} label={label} />;
        })()}
      </div>
      <ConfirmDialog
        open={!!removing}
        onClose={() => setRemoving(undefined)}
        onConfirm={() => removePack(removing!)}
        title={`Delete “${removing?.name ?? ""}”?`}
        body="Every project shares this transition. A join that uses it plays without it from then on."
        confirmLabel="Delete"
        danger
      />
      <ConfirmDialog
        open={!!removingLut}
        onClose={() => setRemovingLut(undefined)}
        onConfirm={async () => { setError(""); await useLutsStore.getState().remove(removingLut!.id); }}
        title={`Delete “${removingLut?.name ?? ""}”?`}
        body="Every project shares this LUT. A clip that uses it plays without it from then on."
        confirmLabel="Delete"
        danger
      />
    </div>
  );
}

/** The address of a picture that failed to load, until the project's computer has the file (`there`). */
function useMissing(there: boolean) {
  const [missing, setMissing] = useState<string>();
  useEffect(() => { if (there) setMissing(undefined); }, [there]);
  return [missing, setMissing] as const;
}

/** A saved LUT, on a frame of the project's own footage with the LUT drawn on it. */
function LutTile({ lut, frame, there, onPick, onDelete }: { lut: SavedLut; frame?: string; there: boolean; onPick(): void; onDelete(): void }) {
  const [missing, setMissing] = useMissing(there);
  return (
    <div className="tx-pack-wrap">
      <button type="button" className="tx-tile" data-tx="lut" title={`${lut.name} (${lut.fileName})`} onClick={onPick}>
        <span className="tx-stage tx-stage-pack" aria-hidden="true">
          {frame && frame !== missing ? <img className="tx-video" src={frame} alt="" draggable={false} onError={() => setMissing(frame)} />
            : <span className="tx-fallback tx-fallback-a" />}
          <span className="tx-mode-badge">LUT</span>
        </span>
        <span className="tx-meta">
          <span className="tx-name">{lut.name}</span>
        </span>
      </button>
      <button
        type="button"
        className="tx-pack-del"
        aria-label={`Remove ${lut.name}`}
        title={`Remove ${lut.name}`}
        onClick={e => { e.stopPropagation(); onDelete(); }}
      >
        <Icon name="x" size={10} />
      </button>
    </div>
  );
}

function BuiltinTile({
  tx,
  frameA,
  frameB,
  onFrameError,
  onPick,
}: {
  tx: BuiltinTransitionInfo;
  frameA?: string;
  frameB?: string;
  onFrameError(): void;
  onPick(): void;
}) {
  return (
    <button
      type="button"
      className="tx-tile"
      data-tx={tx.id}
      title={tx.description}
      onClick={onPick}
    >
      <span className="tx-stage" aria-hidden="true">
        <span className="tx-layer tx-a">
          {frameA ? <img src={frameA} alt="" draggable={false} onError={onFrameError} /> : <span className="tx-fallback tx-fallback-a" />}
        </span>
        <span className="tx-layer tx-b">
          {frameB ? <img src={frameB} alt="" draggable={false} onError={onFrameError} /> : <span className="tx-fallback tx-fallback-b" />}
        </span>
        <span className="tx-fx" />
      </span>
      <span className="tx-meta">
        <span className="tx-name">{tx.name}</span>
        <span className="tx-dur">{formatSec(tx.defaultDuration)}</span>
      </span>
    </button>
  );
}

function PackTile({
  pack,
  there,
  onPick,
  onDelete,
}: {
  pack: TransitionPack;
  there: boolean;
  onPick(): void;
  onDelete(): void;
}) {
  const video = useRef<HTMLVideoElement>(null);
  const src = api.transitionPackMediaUrl(pack.id);
  const [missing, setMissing] = useMissing(there);

  function start() {
    const el = video.current;
    if (!el) return;
    el.currentTime = 0;
    void el.play().catch(() => {});
  }

  function stop() {
    const el = video.current;
    if (!el) return;
    el.pause();
    try { el.currentTime = Math.min(pack.duration * 0.45, Math.max(0, pack.duration - 0.05)); } catch { /* ignore */ }
  }

  return (
    <div className="tx-pack-wrap">
      <button
        type="button"
        className="tx-tile"
        data-tx="pack"
        title={`${pack.name} (${MODE_LABEL[pack.mode]}, ${formatSec(pack.duration)})`}
        onPointerEnter={start}
        onPointerLeave={stop}
        onFocus={start}
        onBlur={stop}
        onClick={onPick}
      >
        <span className="tx-stage tx-stage-pack" aria-hidden="true">
          {src !== missing && <video
            ref={video}
            className="tx-video"
            src={src}
            muted
            loop
            playsInline
            preload="metadata"
            onLoadedMetadata={e => {
              const el = e.currentTarget;
              try { el.currentTime = Math.min((el.duration || pack.duration) * 0.45, Math.max(0, (el.duration || pack.duration) - 0.05)); } catch { /* ignore */ }
            }}
            onError={() => setMissing(src)}
          />}
          <span className="tx-mode-badge">{MODE_LABEL[pack.mode]}</span>
        </span>
        <span className="tx-meta">
          <span className="tx-name">{pack.name}</span>
          <span className="tx-dur">{formatSec(pack.duration)}</span>
        </span>
      </button>
      <button
        type="button"
        className="tx-pack-del"
        aria-label={`Remove ${pack.name}`}
        title={`Remove ${pack.name}`}
        onClick={e => { e.stopPropagation(); onDelete(); }}
      >
        <Icon name="x" size={10} />
      </button>
    </div>
  );
}
