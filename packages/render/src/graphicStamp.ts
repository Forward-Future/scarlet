import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync, type Stats } from "node:fs";
import { basename, dirname, join } from "node:path";

type Stamp = Pick<Stats, "size" | "dev" | "ino" | "mtimeMs" | "ctimeMs">;
const stamp = ({ size, dev, ino, mtimeMs, ctimeMs }: Stamp): Stamp => ({ size, dev, ino, mtimeMs, ctimeMs });
const same = (a: Stamp, b: Stamp) => a.size === b.size && a.dev === b.dev && a.ino === b.ino &&
  a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
// An archive stamp with no known original identifies only a local cache entry. Its byte count and
// timestamps must never be used to verify the catalog fingerprint of the uncompressed movie.
interface LocalArchive { localArchiveKey?: string }
interface Identity { hash: string; original: Stamp & LocalArchive; current: Stamp; packed: boolean }
const cache = new Map<string, Identity | { current: Stamp }>();

function cachePath(file: string) {
  return join(dirname(dirname(file)), "proxies", basename(file) + ".identity");
}
function remember(file: string, value: Identity | { current: Stamp }) {
  if (cache.size >= 8192) cache.delete(cache.keys().next().value!);
  cache.set(file, value);
}

/** A verified round trip doesn't change pixels. Retain the old preview and render keys until the actual file changes. */
export function rememberGraphicStamp(file: string, hash: string, original: Stamp & LocalArchive, current: Stamp, packed: boolean) {
  const identity = { hash, original: { ...stamp(original), localArchiveKey: original.localArchiveKey }, current: stamp(current), packed };
  remember(file, identity);
  // This is disposable preview metadata. Losing it merely invalidates a cache.
  const target = cachePath(file);
  const temp = target + "." + randomUUID() + ".part";
  try {
    const dir = dirname(target);
    if (!lstatSync(dir, { throwIfNoEntry: false })) mkdirSync(dir);
    if (!lstatSync(dir).isDirectory()) return;
    writeFileSync(temp, JSON.stringify(identity), { flag: "wx", mode: 0o600 });
    renameSync(temp, target);
  } catch {
    try { unlinkSync(temp); } catch { /* Nothing staged. */ }
  }
}

/** Never trust a cached identity for changed or replaced media. Warm lookups reuse the caller's existing stat. */
export function graphicFileStamp(file: string, asset: { path: string; kind?: string; hash?: string; storage?: string }, stats: Stats | undefined): (Stats & LocalArchive) | undefined {
  if (asset.kind !== "graphic" || asset.storage === "linked" || !asset.hash || !/^med_[a-zA-Z0-9]+\.mov$/.test(asset.path) ||
      basename(file) !== asset.path) return stats;
  let packed: Stats | undefined;
  try {
    if (!stats) packed = lstatSync(file + ".zst", { throwIfNoEntry: false });
    // A parallel restore can publish the movie and retire the archive between the two lookups.
    if (!stats && !packed) stats = lstatSync(file, { throwIfNoEntry: false });
    const physical = packed || stats;
    if (!physical?.isFile()) return stats;
    let entry = cache.get(file);
    if (!entry || !same(entry.current, physical)) {
      entry = { current: stamp(physical) };
      const target = cachePath(file);
      const info = lstatSync(target, { throwIfNoEntry: false });
      if (info?.isFile() && info.size <= 1024 && lstatSync(dirname(target)).isDirectory()) {
        const saved = JSON.parse(readFileSync(target, "utf8")) as Identity;
        if (saved.hash === asset.hash && same(saved.current, physical) &&
            Object.values(stamp(saved.original)).every(Number.isFinite)) {
          const { localArchiveKey } = saved.original;
          if (localArchiveKey === undefined || (typeof localArchiveKey === "string" && localArchiveKey.length > 0)) {
            entry = { hash: asset.hash, current: stamp(physical), packed: saved.packed,
              original: { ...stamp(saved.original), localArchiveKey } };
          }
        }
      }
      remember(file, entry);
    }
    if ("hash" in entry && entry.hash === asset.hash && entry.packed === !stats) {
      return Object.assign(Object.create(physical), entry.original) as Stats;
    }
  } catch { /* Treat unreadable cache metadata like a cache miss. */ }
  // Keep this local key across the verified restore so a cold render can publish on its first try.
  if (packed?.isFile()) {
    const localArchiveKey = JSON.stringify(["graphic-archive", asset.hash, stamp(packed)]);
    return Object.assign(packed, { localArchiveKey });
  }
  return stats;
}
