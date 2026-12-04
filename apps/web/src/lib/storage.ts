import type { CacheLimitGb, StorageDisk, StorageProject, StorageResponse } from "@scarlet/shared";
import type { ScarletApi } from "./api";
import { IS_DESKTOP } from "./client";
import { computerApi } from "./computerApi";
import { desktop, type StorageSize } from "./desktop";
import { fmtBytes } from "./format";

export type MeasuredProject = Omit<StorageProject, "segments" | "renders" | "proxies" | "unusedGraphics"> & StorageSize;
export interface StorageScan {
  projects: MeasuredProject[];
  disk?: StorageDisk;
  cacheLimitGb?: CacheLimitGb;
  cacheLimitBytes?: number | null;
  at: number;
}
let current: StorageScan | undefined;
let pending: Promise<StorageScan> | undefined;
let owner: ScarletApi | undefined;

/** What a permanent delete gives back, for its confirmation. Empty when nothing was measured. */
export function freedSpace(sizes: Pick<StorageSize, "bytes" | "estimated">[]): string {
  const bytes = sizes.reduce((sum, s) => sum + s.bytes, 0);
  return bytes ? (sizes.some(s => s.estimated) ? "about " : "") + fmtBytes(bytes) : "";
}

export function lastStorageScan() { return owner === computerApi() ? current : undefined; }

export function invalidateStorageScan() {
  pending = undefined;
  current = undefined;
}

export function scanStorage(
  catalog?: StorageProject[],
  diskOverride?: StorageDisk,
  cacheMeta?: Pick<StorageResponse, "cacheLimitGb" | "cacheLimitBytes">,
): Promise<StorageScan> {
  if (owner !== computerApi()) {
    owner = computerApi();
    invalidateStorageScan();
  }
  if (pending) return pending;
  const client = computerApi();
  const job = (async () => {
    const response: StorageResponse = catalog
      ? { projects: catalog, disk: diskOverride, ...cacheMeta }
      : await client.storage();
    const { projects, disk, cacheLimitGb, cacheLimitBytes } = response;
    const sizes = await desktop.measureProjectStorage(projects);
    const rows = projects.map(({ id, name, deletedAt, purgeAt, busy, missingSource }) => {
      const size = sizes[id];
      if (!size) throw new Error("Project storage changed. Rescan to refresh.");
      return { id, name, deletedAt, purgeAt, busy, missingSource, ...size };
    });
    return {
      at: Date.now(),
      projects: rows,
      ...(disk && { disk }),
      ...(cacheLimitGb !== undefined && { cacheLimitGb }),
      ...(cacheLimitBytes !== undefined && { cacheLimitBytes }),
    };
  })();
  pending = job;
  // Settled here before any caller waiting on the job carries on, so a scan asked for right after one is a new one.
  void job.then(scan => {
    if (pending !== job) return;
    pending = undefined;
    if (client === computerApi()) current = scan;
  }, () => {
    if (pending === job) pending = undefined;
  });
  return job;
}

/** Warm the inventory when the desktop has idle time. All automatic work is read-only. */
export function scheduleStorageScan() {
  if (!IS_DESKTOP) return;
  let idle: number | undefined;
  const schedule = () => {
    if (document.hidden) return;
    const scan = () => {
      const client = computerApi();
      if (pending || document.hidden) return;
      void client.storage().then(({ projects, disk, cacheLimitGb, cacheLimitBytes }) => {
        if (client === computerApi() && !projects.some(p => p.busy)) {
          return scanStorage(projects, disk, { cacheLimitGb, cacheLimitBytes });
        }
      }).catch(() => {});
    };
    if (window.requestIdleCallback) idle = window.requestIdleCallback(scan);
    else scan();
  };
  const first = window.setTimeout(schedule, 15_000);
  const interval = window.setInterval(schedule, 6 * 60 * 60 * 1000);
  return () => {
    window.clearTimeout(first);
    window.clearInterval(interval);
    if (idle !== undefined) window.cancelIdleCallback(idle);
  };
}
