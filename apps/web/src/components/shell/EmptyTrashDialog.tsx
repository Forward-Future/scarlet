import { useEffect, useState } from "react";
import type { DeviceIdentity } from "@scarlet/shared";
import { ScarletApiError } from "@scarlet/shared/clientTransport";
import { absTime, fmtBytes, inlineDay, plural, sameCalendarDay } from "../../lib/format";
import { errorMessage } from "../../lib/requestError";
import { ComputerIcon } from "../ui/ComputerIcon";
import { Icon, InlineError, Modal, Spinner } from "../ui/primitives";

export interface EmptyTrashSize {
  bytes: number;
  estimated?: boolean;
  sharedBytes?: number;
}

export interface EmptyTrashItem {
  key: string;
  name: string;
  updatedAt?: string;
  deletedAt: string;
  device?: DeviceIdentity;
  size?: EmptyTrashSize;
  busy?: boolean;
}

interface ComputerSummary {
  device: DeviceIdentity;
  count: number;
  bytes: number;
  measured: number;
  estimated: boolean;
}

export const ESTIMATED_HINT = "Estimated size. Shared storage can reduce the space freed.";
export const FREED_HINT = "Space freed when emptied. Original files outside Scarlet aren’t deleted.";
export const ORIGINAL_FILES_LABEL = "Original files aren’t deleted";

export function trashSizeTitle(size: EmptyTrashSize): string {
  if (size.sharedBytes) {
    return `Deletes files Scarlet created, not your original files (${fmtBytes(size.sharedBytes)}).`;
  }
  return size.estimated ? ESTIMATED_HINT : FREED_HINT;
}

export function formatTrashTotal(
  sizes: Array<EmptyTrashSize | undefined>,
  measuring: boolean,
): { label: string; freedLabel: string; estimated: boolean } | null {
  const known = sizes.filter((s): s is EmptyTrashSize => s !== undefined);
  const allMeasured = sizes.length > 0 && known.length === sizes.length;
  if (measuring && !allMeasured) return null;
  if (!known.length) return null;
  const bytes = known.reduce((sum, s) => sum + s.bytes, 0);
  const estimated = known.some((s) => s.estimated);
  const formatted = fmtBytes(bytes);
  if (allMeasured) {
    return {
      label: `${estimated ? "≈ " : ""}${formatted}`,
      freedLabel: estimated ? `Frees about ${formatted}` : `Frees ${formatted}`,
      estimated,
    };
  }
  return { label: `At least ${formatted}`, freedLabel: `Frees at least ${formatted}`, estimated };
}

/**
 * Confirmation dialog for permanently emptying Trash. Shows each project on its own row with
 * its computer (when multiple computers are linked), edited/trashed dates, and disk space,
 * plus the total space that will be freed. When any project still has active jobs, warns the
 * editor and lets them stop those jobs and delete permanently anyway.
 */
export function EmptyTrashDialog({
  open,
  items,
  measuring = false,
  onClose,
  onConfirm,
}: {
  open: boolean;
  items: EmptyTrashItem[];
  measuring?: boolean;
  onClose: () => void;
  onConfirm: (opts: { force: boolean }) => void | Promise<void>;
}) {
  const [submitting, setSubmitting] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [needsForce, setNeedsForce] = useState(false);

  // A dialog that stays mounted while closed opens clean: the last attempt's error or warning isn't this one's.
  useEffect(() => {
    if (!open) {
      setErr(null);
      setNeedsForce(false);
    }
  }, [open]);

  const knownSizes = items.map((p) => p.size).filter((s): s is EmptyTrashSize => s !== undefined);
  const allMeasured = items.length > 0 && knownSizes.length === items.length;
  const total = formatTrashTotal(items.map((p) => p.size), measuring);
  const sharedBytes = knownSizes.reduce((sum, s) => sum + (s.sharedBytes ?? 0), 0);
  const showCalculating = measuring && !allMeasured;

  const busyCount = items.filter((p) => p.busy).length;
  const hasActiveJobs = needsForce || busyCount > 0;
  const activeJobsWarning =
    items.length === 1
      ? "Active jobs are still running on this project. Deleting now will stop them."
      : busyCount > 0 && busyCount < items.length
        ? `Active jobs are still running on ${busyCount} of these projects. Deleting now will stop them.`
        : "Active jobs are still running on these projects. Deleting now will stop them.";

  const byComputer = new Map<string, ComputerSummary>();
  for (const item of items) {
    if (!item.device) continue;
    const entry = byComputer.get(item.device.id) ?? {
      device: item.device,
      count: 0,
      bytes: 0,
      measured: 0,
      estimated: false,
    };
    entry.count += 1;
    if (item.size) {
      entry.bytes += item.size.bytes;
      entry.measured += 1;
      if (item.size.estimated) entry.estimated = true;
    }
    byComputer.set(item.device.id, entry);
  }
  const computerSummaries = [...byComputer.values()];
  const showSummary = showCalculating || total !== null || computerSummaries.length > 1;
  const showRowSize = measuring || knownSizes.length > 0;

  return (
    <Modal
      open={open}
      width={500}
      // The dialog stays until its action settles, as Cancel does: closed by Esc or the ×, a failure would have nowhere to show.
      onClose={() => { if (!submitting) onClose(); }}
      title="Empty Trash?"
      footer={
        <>
          <button className="btn-ghost" onClick={onClose} disabled={submitting}>
            Cancel
          </button>
          <button
            className="btn-danger"
            disabled={submitting}
            onClick={async () => {
              const force = hasActiveJobs;
              setSubmitting(true);
              setErr(null);
              try {
                await onConfirm({ force });
                onClose();
              } catch (e) {
                if (!force && e instanceof ScarletApiError && e.code === "storage_busy") {
                  setNeedsForce(true);
                } else {
                  setErr(errorMessage(e));
                }
              } finally {
                setSubmitting(false);
              }
            }}
          >
            {submitting && <Spinner className="size-3" />}
            {hasActiveJobs ? "Delete anyway" : "Delete permanently"}
          </button>
        </>
      }
    >
      <div className="text-muted [overflow-wrap:anywhere]">
        <div>
          <p className="empty-trash-lead">
            {items.length === 1
              ? "Permanently delete this project, with its edits and imported media. This cannot be undone."
              : `Permanently delete ${plural(items.length, "project")}, with their edits and imported media. This cannot be undone.`}
          </p>

          {items.length > 0 && (
            <>
              {showSummary && (
                <div className="empty-trash-summary">
                  {(showCalculating || total !== null) && (
                    <>
                      <div className="empty-trash-summary-row">
                        <span className="empty-trash-summary-label">Space to be freed</span>
                        <span className="empty-trash-summary-value" title={total?.estimated ? ESTIMATED_HINT : undefined}>
                          {showCalculating ? (
                            <span className="empty-trash-calc">
                              <Spinner className="size-3" />
                              Calculating…
                            </span>
                          ) : (
                            total!.label
                          )}
                        </span>
                      </div>
                      {!showCalculating && sharedBytes > 0 && (
                        <p className="empty-trash-shared-note">
                          Deletes files Scarlet created, not your original files ({fmtBytes(sharedBytes)}).
                        </p>
                      )}
                    </>
                  )}
                  {computerSummaries.length > 1 && (
                    <div className="empty-trash-computers">
                      {computerSummaries.map((c) => {
                        const computerAll = c.measured === c.count;
                        const sizeText =
                          measuring && !computerAll
                            ? "…"
                            : computerAll
                              ? `${c.estimated ? "≈ " : ""}${fmtBytes(c.bytes)}`
                              : c.measured > 0
                                ? `At least ${fmtBytes(c.bytes)}`
                                : "—";
                        return (
                          <div key={c.device.id} className="empty-trash-computer-chip">
                            <span className="empty-trash-computer-left">
                              <ComputerIcon device={c.device} size={12} />
                              <span className="empty-trash-computer-name" title={c.device.name}>{c.device.name}</span>
                              <span className="empty-trash-sep" aria-hidden="true">·</span>
                              <span className="empty-trash-computer-count">{plural(c.count, "project")}</span>
                            </span>
                            <span className="empty-trash-computer-size">{sizeText}</span>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}

              <div className="empty-trash-panel">
                <ul className="empty-trash-list" aria-label="Projects to be permanently deleted">
                  {items.map((p) => {
                    const editedDay = p.updatedAt && !sameCalendarDay(p.updatedAt, p.deletedAt) ? inlineDay(p.updatedAt) : "";
                    const trashedDay = inlineDay(p.deletedAt);
                    const sizeLabel =
                      p.size !== undefined
                        ? `${p.size.estimated ? "≈ " : ""}${fmtBytes(p.size.bytes)}`
                        : measuring
                          ? "…"
                          : "—";
                    return (
                      <li key={p.key} className="empty-trash-row">
                        <div className="empty-trash-row-top">
                          <span className="empty-trash-name-group">
                            <span className="empty-trash-name" title={p.name}>
                              {p.name}
                            </span>
                            {p.busy && <span className="empty-trash-busy">Active jobs</span>}
                          </span>
                          {showRowSize && (
                            <span
                              className={`empty-trash-size${p.size && p.size.bytes > 0 ? "" : " is-dim"}`}
                              title={
                                p.size
                                  ? trashSizeTitle(p.size)
                                  : !measuring && p.device
                                    ? `Update Scarlet on ${p.device.name} to measure storage`
                                    : undefined
                              }
                            >
                              {sizeLabel}
                            </span>
                          )}
                        </div>
                        {(p.device || editedDay || trashedDay) && (
                          <div className={`empty-trash-meta${p.device ? " has-device" : ""}`}>
                            {p.device && (
                              <span className="empty-trash-device" title={p.device.name}>
                                <ComputerIcon device={p.device} size={12} />
                                <span className="empty-trash-device-name">{p.device.name}</span>
                              </span>
                            )}
                            {(editedDay || trashedDay) && (
                              <span className="empty-trash-dates">
                                {editedDay && (
                                  <time dateTime={p.updatedAt} title={`Last edited ${absTime(p.updatedAt)}`}>
                                    Edited {editedDay}
                                  </time>
                                )}
                                {editedDay && trashedDay && <span className="empty-trash-sep" aria-hidden="true">·</span>}
                                {trashedDay && (
                                  <time dateTime={p.deletedAt} title={`Moved to Trash ${absTime(p.deletedAt)}`}>
                                    Trashed {trashedDay}
                                  </time>
                                )}
                              </span>
                            )}
                          </div>
                        )}
                      </li>
                    );
                  })}
                </ul>
              </div>

              {hasActiveJobs && (
                <div role="note" aria-live="polite" className="empty-trash-warning">
                  <span className="empty-trash-warning-icon">
                    <Icon name="warning" size={14} />
                  </span>
                  <span>{activeJobsWarning}</span>
                </div>
              )}
            </>
          )}
        </div>
      </div>
      <InlineError>{err}</InlineError>
    </Modal>
  );
}
