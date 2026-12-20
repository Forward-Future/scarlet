import { useEffect, useMemo, useRef, useState } from "react";
import type { StorageCleanup } from "@scarlet/shared";
import { errorMessage } from "../../lib/client";
import { computerApi } from "../../lib/computerApi";
import { desktop, isDesktop, type DesktopInfo, type DeveloperStorage, type LibraryTargetInfo } from "../../lib/desktop";
import { fmtBytes, plural, trashedLine } from "../../lib/format";
import { useDeviceList } from "../../lib/linkedDevices";
import { clearLibraryOutcome, freedSpace, invalidateStorageScan, lastStorageScan, scanStorage, useLibraryOutcome, type MeasuredProject } from "../../lib/storage";
import { useAuthStore } from "../../stores/auth";
import { forgetOpenProject, useProjectStore } from "../../stores/project";
import { ConfirmDialog, Icon, InlineError } from "../ui/primitives";
import { EmptyTrashDialog, ORIGINAL_FILES_LABEL, trashSizeTitle } from "./EmptyTrashDialog";
import { trashChanged } from "./TrashView";

const INITIAL_STORAGE_ROWS = 6;

const sumBytes = (rows: { bytes: number }[]) => rows.reduce((sum, r) => sum + r.bytes, 0);
const totalLabel = (rows: { bytes: number }[]) => fmtBytes(sumBytes(rows));

function cacheBreakdown(p: MeasuredProject) {
  const previewExport = (p.segmentBytes ?? 0) + (p.renderBytes ?? 0);
  const proxy = p.proxyBytes ?? 0;
  const graphic = p.graphicBytes ?? 0;
  if (previewExport + proxy + graphic === 0 && p.bytes > 0) {
    return { previewExport: p.bytes, proxy: 0, graphic: 0 };
  }
  return { previewExport, proxy, graphic };
}

function cacheSubtitle(p: MeasuredProject): string {
  if (p.busy) return "Cleanup paused during active work";
  if (p.missingSource) return "Reconnect missing media to clear this cache";
  const parts: string[] = [];
  const previewExport = (p.segmentBytes ?? 0) + (p.renderBytes ?? 0);
  if (previewExport > 0) parts.push(`${fmtBytes(previewExport)} previews & exports`);
  if ((p.proxyBytes ?? 0) > 0) parts.push(`${fmtBytes(p.proxyBytes!)} proxies`);
  if ((p.graphicBytes ?? 0) > 0) parts.push(`${fmtBytes(p.graphicBytes!)} unused graphics`);
  return parts.length ? parts.join(" · ") : `${p.files} ${p.files === 1 ? "cached file" : "cached files"}`;
}

function DeveloperCaches() {
  const [rows, setRows] = useState<DeveloperStorage[]>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");

  const load = async () => {
    setLoading(true);
    setError("");
    try {
      setRows(await desktop.developerStorage());
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setLoading(false);
    }
  };

  return (
    <details className="card usage-dev" aria-label="Developer caches">
      <summary className="usage-dev-summary">
        <span className="flex items-center gap-2 min-w-0">
          <span className="font-medium text-fg">Developer caches</span>
          <span className="text-[12px] text-dim truncate">Build and test folders</span>
        </span>
        <Icon name="chevron" size={12} />
      </summary>
      <div className="usage-dev-body">
        <div className="flex items-center justify-between gap-3">
          <p className="text-[12px] text-muted">Registered development folders. Compiler totals cover intermediate build files.</p>
          <button type="button" className="btn-quiet usage-row-action shrink-0" disabled={loading} onClick={() => void load()}>
            {loading ? "Scanning…" : "Scan folders"}
          </button>
        </div>
        {error && <div className="mt-2"><InlineError>{error}</InlineError></div>}
        {rows?.length === 0 && <p className="mt-3 text-[12.5px] text-dim">No build or test folders registered yet.</p>}
        {rows && rows.length > 0 && (
          <div className="usage-storage-list mt-3">
            {rows.map(r => (
              <div className="usage-storage-row" key={r.kind + r.path}>
                <div className="min-w-0 flex-1">
                  <div className="text-[13px] font-medium text-fg">{r.kind === "cargo" ? "Compiler cache" : "Test workspace"}</div>
                  <div className="break-all text-[11.5px] text-dim font-mono mt-0.5">{r.path}</div>
                </div>
                <span className="text-[13px] font-medium tabular-nums text-fg shrink-0">
                  {r.estimated ? "≈ " : ""}{fmtBytes(r.bytes)}
                </span>
                <button
                  type="button"
                  className="btn-quiet usage-row-action shrink-0"
                  onClick={() => void desktop.revealPath(r.path).catch(e => setError(errorMessage(e)))}
                >
                  Show in folder
                </button>
              </div>
            ))}
          </div>
        )}
      </div>
    </details>
  );
}

type PendingLibraryChange =
  | { kind: "move"; info: LibraryTargetInfo }
  | { kind: "switch"; info: LibraryTargetInfo }
  | { kind: "reset"; defaultDir: string };

export function StorageSettings() {
  const { view: devices } = useDeviceList();
  const thisComputer = useMemo(
    () => (devices && devices.peers.some((d) => d.id !== devices.device.id) ? devices.device : undefined),
    [devices],
  );
  const [scan, setScan] = useState(lastStorageScan);
  const [loading, setLoading] = useState(true);
  const [scanError, setScanError] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const outcome = useLibraryOutcome();
  const [showAllCache, setShowAllCache] = useState(false);
  const [selection, select] = useState<{ kind: StorageCleanup["kind"]; rows: MeasuredProject[] }>();
  const [desktopInfo, setDesktopInfo] = useState<DesktopInfo>();
  const [libraryAction, setLibraryAction] = useState<PendingLibraryChange>();
  const [movingLibrary, setMovingLibrary] = useState(false);

  async function refresh() {
    setLoading(true);
    setError("");
    setScanError("");
    try {
      setScan(await scanStorage());
    } catch (e) {
      setScanError(errorMessage(e));
    } finally {
      setLoading(false);
    }
  }

  async function refreshDesktopInfo() {
    if (!isDesktop()) return;
    try {
      setDesktopInfo(await desktop.info());
    } catch {
      /* Desktop info unavailable outside native shell. */
    }
  }

  useEffect(() => {
    void refresh();
    void refreshDesktopInfo();
  }, []);

  // What a library change came to stays until the next scan, or until the editor leaves. The engine coming back takes the
  // page down too, and the one drawn after that still has to say it.
  const page = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const here = page.current!;
    // Strict mode also runs this as the page opens, with the page still there.
    return () => { if (!here.isConnected && useAuthStore.getState().status === "ready") clearLibraryOutcome(); };
  }, []);

  async function chooseLibraryFolder() {
    setError("");
    setNotice("");
    clearLibraryOutcome();
    try {
      const picked = await desktop.pickFolder("Choose where Scarlet stores your library");
      if (!picked) return;
      const info = await desktop.inspectLibraryTarget(picked);
      if (info.kind === "same") {
        setNotice("Scarlet is already saving your library in that folder.");
        return;
      }
      if (info.kind === "empty" && !info.enoughSpace) {
        setError(`That drive has ${fmtBytes(info.targetFreeBytes)} free, which isn’t enough to copy your ${fmtBytes(info.libraryBytes)} library. Pick a drive with more space or clear cached files first.`);
        return;
      }
      setLibraryAction({ kind: info.kind === "existing_library" ? "switch" : "move", info });
    } catch (e) {
      setError(errorMessage(e));
    }
  }

  async function applyLibraryChange(action: PendingLibraryChange) {
    setMovingLibrary(true);
    setError("");
    setNotice("");
    useLibraryOutcome.setState({ changing: true, error: "", notice: "" });
    try {
      const target = action.kind === "reset" ? action.defaultDir : action.info.targetPath;
      const mode = action.kind === "reset" ? "reset" : action.kind;
      const updatedPath = await desktop.changeLibraryLocation(target, mode);
      if (action.kind !== "move") forgetOpenProject();
      await refreshDesktopInfo();
      invalidateStorageScan();
      void useProjectStore.getState().loadList();
      await refresh();
      useLibraryOutcome.setState({
        notice: action.kind === "move"
          ? `Library moved to ${updatedPath}.`
          : action.kind === "reset"
            ? "Switched back to the default library folder."
            : `Switched library to ${updatedPath}.`,
      });
    } catch (e) {
      useLibraryOutcome.setState({ error: errorMessage(e) });
      throw e;
    } finally {
      setMovingLibrary(false);
      useLibraryOutcome.setState({ changing: false });
    }
  }

  const trash = useMemo(
    () => [...(scan?.projects.filter(p => p.deletedAt) ?? [])].sort((a, b) => b.bytes - a.bytes || a.name.localeCompare(b.name)),
    [scan],
  );
  const active = useMemo(
    () => [...(scan?.projects.filter(p => !p.deletedAt) ?? [])].sort((a, b) => b.bytes - a.bytes || a.name.localeCompare(b.name)),
    [scan],
  );
  const eligible = useMemo(() => scan?.projects.filter(p => (p.deletedAt ? true : !p.busy && !p.missingSource)) ?? [], [scan]);
  const eligibleCache = useMemo(() => active.filter(p => !p.busy && !p.missingSource && p.files > 0), [active]);
  const eligibleCacheBreakdowns = useMemo(() => {
    let previewExport = 0;
    let proxy = 0;
    let graphic = 0;
    for (const p of eligible) {
      if (p.deletedAt) continue;
      const b = cacheBreakdown(p);
      previewExport += b.previewExport;
      proxy += b.proxy;
      graphic += b.graphic;
    }
    return { previewExport, proxy, graphic };
  }, [eligible]);
  const eligibleTrashBytes = sumBytes(eligible.filter(p => p.deletedAt));
  const eligibleTotalBytes =
    eligibleCacheBreakdowns.previewExport +
    eligibleCacheBreakdowns.proxy +
    eligibleCacheBreakdowns.graphic +
    eligibleTrashBytes;

  const notableCache = useMemo(
    () => active.filter(p => p.files > 0 || p.bytes > 0),
    [active],
  );
  const cleanCacheCount = active.length - notableCache.length;
  const cacheTotalBytes = sumBytes(active);
  const trashTotalBytes = sumBytes(trash);

  const visibleCache = showAllCache ? notableCache : notableCache.slice(0, INITIAL_STORAGE_ROWS);
  // Sizes that couldn't be read again can't be trusted. A folder that can't be used says nothing about them.
  const lock = loading || movingLibrary || !!scanError;
  // The question says itself why a change failed, for as long as it is open.
  const folderError = error || (libraryAction ? "" : outcome.error);

  const cacheConfirmBody = selection && selection.kind === "cache"
    ? selection.rows.length === 1
      ? `Remove cached previews, finished exports, playback proxies, and unused graphic drafts for ${selection.rows[0]!.name}? Your edits, footage, and active graphics stay safe.`
      : `Remove cached previews, finished exports, playback proxies, and unused graphic drafts for ${plural(selection.rows.length, "project")}? ${freedSpace(selection.rows) ? `This frees ${freedSpace(selection.rows)}. ` : ""}Your edits, footage, and active graphics stay safe.`
    : "";

  const libraryDialogCopy = libraryAction
    ? libraryAction.kind === "move"
      ? {
          title: "Move library to this folder?",
          body: `Move your Scarlet library (${fmtBytes(libraryAction.info.libraryBytes)}) to ${libraryAction.info.targetPath}? Your projects, footage, and settings stay intact. Scarlet will pause briefly while copying.`,
          confirmLabel: "Move library",
        }
      : libraryAction.kind === "switch"
        ? {
            title: "Switch to existing library?",
            body: `Scarlet found an existing library at ${libraryAction.info.targetPath}. Switch to it now? Your current library stays untouched at its old location.`,
            confirmLabel: "Switch library",
          }
        : {
            title: "Use default library folder?",
            body: `Switch back to Scarlet’s default library folder (${libraryAction.defaultDir})? Your current folder stays untouched where it is.`,
            confirmLabel: "Use default",
          }
    : undefined;

  return (
    <div ref={page} className="usage-stack">
      <section className="card usage-card" aria-label="Storage">
        <div className="usage-band" aria-label="Storage overview">
          <div className="usage-head">
            <h3>Storage</h3>
            <button type="button" className="btn-quiet usage-refresh" disabled={loading || movingLibrary} onClick={() => { clearLibraryOutcome(); void refresh(); }}>
              <span className={loading ? "inline-flex animate-spin" : "inline-flex"}>
                <Icon name="refresh" size={13} />
              </span>
              <span>{loading ? "Scanning…" : "Rescan"}</span>
            </button>
          </div>

          <div className="usage-storage-hero">
            <div className="usage-eyebrow">Space you can free</div>
            <div className="usage-figure">{scan ? totalLabel(eligible) : "—"}</div>
            <p className="usage-meta">
              {!scan && loading
                ? "Scanning project storage…"
                : eligible.some(p => p.estimated)
                  ? "Estimated cleanup size. Shared storage can reduce the space freed."
                  : "Safe to clear without losing your edits or footage."}
            </p>

            {scan?.disk && !scan.disk.low && (
              <p className="usage-disk-line">
                {fmtBytes(scan.disk.freeBytes)} free of {fmtBytes(scan.disk.totalBytes)} on library drive
              </p>
            )}

            {scan?.disk?.low && (
              <p role="alert" className="usage-disk-warn">
                Low disk space ({fmtBytes(scan.disk.freeBytes)} free on library drive). Clear cached files below or move your library to another drive.
              </p>
            )}

            {eligibleTotalBytes > 0 && (
              <div className="usage-mix">
                <div className="usage-mix-bar" aria-hidden="true">
                  {eligibleCacheBreakdowns.previewExport > 0 && (
                    <span
                      className="usage-mix-seg is-input"
                      style={{ flexGrow: eligibleCacheBreakdowns.previewExport }}
                      title={`Previews & exports: ${fmtBytes(eligibleCacheBreakdowns.previewExport)}`}
                    />
                  )}
                  {eligibleCacheBreakdowns.proxy > 0 && (
                    <span
                      className="usage-mix-seg is-cache-write"
                      style={{ flexGrow: eligibleCacheBreakdowns.proxy }}
                      title={`Playback proxies: ${fmtBytes(eligibleCacheBreakdowns.proxy)}`}
                    />
                  )}
                  {eligibleCacheBreakdowns.graphic > 0 && (
                    <span
                      className="usage-mix-seg is-cache-read"
                      style={{ flexGrow: eligibleCacheBreakdowns.graphic }}
                      title={`Unused graphics: ${fmtBytes(eligibleCacheBreakdowns.graphic)}`}
                    />
                  )}
                  {eligibleTrashBytes > 0 && (
                    <span
                      className="usage-mix-seg is-warn"
                      style={{ flexGrow: eligibleTrashBytes }}
                      title={`Trash: ${fmtBytes(eligibleTrashBytes)}`}
                    />
                  )}
                </div>
                <div className="usage-mix-legend">
                  {eligibleCacheBreakdowns.previewExport > 0 && (
                    <span className="usage-legend-item">
                      <span className="usage-legend-dot is-input" aria-hidden="true" />
                      <span className="text-muted">Previews &amp; exports</span>
                      <span className="font-medium text-fg tabular-nums">{fmtBytes(eligibleCacheBreakdowns.previewExport)}</span>
                    </span>
                  )}
                  {eligibleCacheBreakdowns.proxy > 0 && (
                    <span className="usage-legend-item">
                      <span className="usage-legend-dot is-cache-write" aria-hidden="true" />
                      <span className="text-muted">Playback proxies</span>
                      <span className="font-medium text-fg tabular-nums">{fmtBytes(eligibleCacheBreakdowns.proxy)}</span>
                    </span>
                  )}
                  {eligibleCacheBreakdowns.graphic > 0 && (
                    <span className="usage-legend-item">
                      <span className="usage-legend-dot is-cache-read" aria-hidden="true" />
                      <span className="text-muted">Unused graphics</span>
                      <span className="font-medium text-fg tabular-nums">{fmtBytes(eligibleCacheBreakdowns.graphic)}</span>
                    </span>
                  )}
                  {eligibleTrashBytes > 0 && (
                    <span className="usage-legend-item">
                      <span className="usage-legend-dot is-warn" aria-hidden="true" />
                      <span className="text-muted">Trash</span>
                      <span className="font-medium text-fg tabular-nums">{fmtBytes(eligibleTrashBytes)}</span>
                    </span>
                  )}
                </div>
              </div>
            )}
          </div>

          {scanError && <div className="mt-3"><InlineError>{scanError}</InlineError></div>}
          {folderError && <div className="mt-3"><InlineError>{folderError}</InlineError></div>}
          {(notice || outcome.notice) && (
            <p role="status" className="usage-notice">
              <span className="text-ok inline-flex shrink-0"><Icon name="check" size={13} /></span>
              <span className="min-w-0 [overflow-wrap:anywhere]">{notice || outcome.notice}</span>
            </p>
          )}
        </div>

        {desktopInfo?.dataDir && (
          <section className="usage-band" aria-label="Library folder">
            <div className="usage-subhead-row">
              <div className="usage-head-title">
                <h3 className="usage-subhead">Library folder</h3>
                {desktopInfo.customDataDir && <span className="usage-pill">Custom</span>}
              </div>
              <div className="usage-lib-actions">
                <button
                  type="button"
                  className="btn-quiet usage-row-action"
                  disabled={movingLibrary}
                  onClick={() => void desktop.openPath(desktopInfo.dataDir).catch(e => setError(errorMessage(e)))}
                >
                  Open folder
                </button>
                <button
                  type="button"
                  className="btn-quiet usage-row-action"
                  disabled={movingLibrary}
                  onClick={() => void chooseLibraryFolder()}
                >
                  {movingLibrary ? "Moving…" : "Change folder…"}
                </button>
                {desktopInfo.customDataDir && desktopInfo.defaultDataDir && (
                  <button
                    type="button"
                    className="btn-quiet usage-row-action"
                    disabled={movingLibrary}
                    onClick={() => setLibraryAction({ kind: "reset", defaultDir: desktopInfo.defaultDataDir! })}
                  >
                    Use default
                  </button>
                )}
              </div>
            </div>
            <code className="usage-lib-path" title={desktopInfo.dataDir}>{desktopInfo.dataDir}</code>
            <p className="usage-lib-note">
              Projects, cached previews, and graphics are saved here. Move to another drive if your main disk is tight.
            </p>
          </section>
        )}

        <section className="usage-band" aria-label="Cached files">
          <div className="usage-subhead-row">
            <div className="usage-head-title">
              <h3 className="usage-subhead">Cached files</h3>
              {scan && (
                <span className="usage-head-meta tabular-nums">
                  {notableCache.length > 0
                    ? `${plural(notableCache.length, "project")} · ${fmtBytes(cacheTotalBytes)}`
                    : "Clean"}
                </span>
              )}
            </div>
            {eligibleCache.length > 1 && (
              <button
                type="button"
                className="btn-quiet usage-row-action"
                disabled={lock}
                onClick={() => select({ kind: "cache", rows: eligibleCache })}
              >
                Clear all
              </button>
            )}
          </div>

          {scan && !active.length && <p className="usage-empty">No projects in this library.</p>}
          {scan && active.length > 0 && !notableCache.length && (
            <p className="usage-empty">No cached files across {plural(active.length, "project")}.</p>
          )}

          {visibleCache.length > 0 && (
            <div className="usage-storage-list">
              {visibleCache.map(p => {
                const barPct = cacheTotalBytes > 0 && p.bytes > 0
                  ? Math.max(1.5, Math.min(100, (p.bytes / cacheTotalBytes) * 100))
                  : 0;
                return (
                  <div key={p.id} className="usage-storage-item">
                    <div className="usage-storage-row">
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-[13px] font-medium text-fg">{p.name}</div>
                        <div className={`text-[11.5px] mt-0.5 ${!p.busy && p.missingSource ? "text-warn" : "text-muted"}`}>
                          {cacheSubtitle(p)}
                        </div>
                      </div>
                      <span className="text-[13px] font-medium tabular-nums text-fg shrink-0">
                        {p.estimated ? "≈ " : ""}{fmtBytes(p.bytes)}
                      </span>
                      <button
                        type="button"
                        className="btn-quiet usage-row-action shrink-0"
                        disabled={lock || p.busy || p.missingSource || !p.files}
                        onClick={() => select({ kind: "cache", rows: [p] })}
                      >
                        Clear cache
                      </button>
                    </div>
                    {barPct > 0 && (
                      <div className="usage-row-bar" aria-hidden="true">
                        <span className="usage-row-bar-fill" style={{ width: `${barPct}%` }} />
                      </div>
                    )}
                  </div>
                );
              })}

              {notableCache.length > INITIAL_STORAGE_ROWS && (
                <button
                  type="button"
                  className="usage-expand-btn"
                  onClick={() => setShowAllCache(v => !v)}
                >
                  {showAllCache ? "Show fewer" : `Show all ${notableCache.length}`}
                </button>
              )}
            </div>
          )}

          {notableCache.length > 0 && cleanCacheCount > 0 && (
            <p className="usage-clean-note">
              {plural(cleanCacheCount, "other project")} with no cached files.
            </p>
          )}
        </section>

        <section className="usage-band" aria-label="Trash">
          <div className="usage-subhead-row">
            <div className="usage-head-title">
              <h3 className="usage-subhead">Trash</h3>
              {trash.length > 0 && (
                <span className="usage-head-meta tabular-nums">
                  {plural(trash.length, "project")} · {totalLabel(trash)}
                </span>
              )}
            </div>
            {trash.length > 0 && (
              <button
                type="button"
                className="btn-danger usage-row-action"
                disabled={lock}
                onClick={() => select({ kind: "trash", rows: trash })}
              >
                Empty Trash
              </button>
            )}
          </div>

          {scan && !trash.length && <p className="usage-empty">Trash is empty.</p>}

          {trash.length > 0 && (
            <>
              <p className="usage-trash-note">
                Projects stay here for 30 days. Emptying Trash permanently removes their edits and imported media.
              </p>
              <div className="usage-storage-list">
                {trash.map(p => {
                  const barPct = trashTotalBytes > 0 && p.bytes > 0
                    ? Math.max(1.5, Math.min(100, (p.bytes / trashTotalBytes) * 100))
                    : 0;
                  return (
                    <div key={p.id} className="usage-storage-item">
                      <div className="usage-storage-row">
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-2 min-w-0">
                            <span className="truncate text-[13px] font-medium text-fg">{p.name}</span>
                            {p.busy && <span className="empty-trash-busy">Active jobs</span>}
                          </div>
                          <div className="text-[11.5px] text-muted mt-0.5">
                            {trashedLine(p.deletedAt!, p.purgeAt)}
                          </div>
                        </div>
                        <span className="trash-row-size shrink-0" title={trashSizeTitle(p)}>
                          <span className="text-[13px] font-medium text-fg">
                            {p.estimated ? "≈ " : ""}{fmtBytes(p.bytes)}
                          </span>
                          {!!p.sharedBytes && (
                            <span className="trash-row-shared">{ORIGINAL_FILES_LABEL}</span>
                          )}
                        </span>
                      </div>
                      {barPct > 0 && (
                        <div className="usage-row-bar" aria-hidden="true">
                          <span className="usage-row-bar-fill is-warn" style={{ width: `${barPct}%` }} />
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </>
          )}
        </section>
      </section>

      {import.meta.env.DEV && <DeveloperCaches />}

      {selection && selection.kind === "trash" && (
        <EmptyTrashDialog
          open
          items={selection.rows.map((r) => ({
            key: r.id,
            name: r.name,
            updatedAt: r.updatedAt,
            deletedAt: r.deletedAt!,
            device: thisComputer,
            size: { bytes: r.bytes, estimated: r.estimated, ...(r.sharedBytes && { sharedBytes: r.sharedBytes }) },
            busy: r.busy,
          }))}
          onClose={() => select(undefined)}
          onConfirm={async ({ force }) => {
            // What the last cleanup said doesn't stand beside this one's failure.
            setNotice("");
            clearLibraryOutcome();
            try {
              await computerApi().cleanStorage({
                kind: "trash",
                projects: selection.rows.map(({ id, deletedAt }) => ({ id, deletedAt })),
                ...(force && { force: true }),
              });
              setNotice("Trash emptied.");
            } finally {
              invalidateStorageScan();
              // Projects stays open under Settings and lists the Trash too.
              trashChanged();
              await refresh();
            }
          }}
        />
      )}

      {selection && selection.kind === "cache" && (
        <ConfirmDialog
          open
          onClose={() => select(undefined)}
          title="Clear cached files?"
          body={cacheConfirmBody}
          confirmLabel="Clear cache"
          onConfirm={async () => {
            // What the last cleanup said doesn't stand beside this one's failure.
            setNotice("");
            clearLibraryOutcome();
            try {
              await computerApi().cleanStorage({
                kind: "cache",
                projects: selection.rows.map(({ id, deletedAt }) => ({ id, deletedAt })),
              });
              setNotice("Cached files cleared.");
            } finally {
              invalidateStorageScan();
              await refresh();
            }
          }}
        />
      )}

      {libraryAction && libraryDialogCopy && (
        <ConfirmDialog
          open
          onClose={() => {
            setLibraryAction(undefined);
            // The question has said why it failed. What a finished change says stays.
            useLibraryOutcome.setState({ error: "" });
          }}
          title={libraryDialogCopy.title}
          body={libraryDialogCopy.body}
          confirmLabel={libraryDialogCopy.confirmLabel}
          onConfirm={() => applyLibraryChange(libraryAction)}
        />
      )}
    </div>
  );
}
