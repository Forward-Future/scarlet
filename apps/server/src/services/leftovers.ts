import { lstatSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Ctx } from "../context.js";

const DAY = 24 * 60 * 60 * 1000;
const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}";
const TEMPORARY_DIR = new RegExp(`^(?:graphic|watch-edit|learn-clip|learn-audio|learn-thumb)-${UUID}$|^linked-asset-[A-Za-z0-9_-]+$`);
const OS_TEMP_DIR = /^(?:scarlet-chrome|scarlet-web-video|scarlet-web-video-part|scarlet-graph|scarlet-concat|scarlet-sound|scarlet-loudness|scarlet-cap-host)-/;

// Names written by the speech route, voice notes, style guide uploads, cut review, recording analysis, and transcription providers.
function temporaryMedia(name: string) {
  return /^(?:recording|chunk|voice)_[a-z0-9]{12}\.wav$/.test(name) ||
    /^wcpp_[a-z0-9]{12}\.(?:wav|json)$/.test(name) || /^speech_[a-z0-9]{12}\.[^./\\]*$/.test(name) ||
    new RegExp(`^(?:recording-)?${UUID}\\.wav$`).test(name) ||
    new RegExp(`^review-${UUID}\\.(?:jpg|pcm)$`).test(name) ||
    new RegExp(`^(?:sfx|sgmedia|sg-backdrop)-${UUID}\\.[^./\\\\]*$`).test(name) ||
    // The frames a screen-text or face read was working through.
    /^(?:screen-text|faces)-[0-9a-f-]{36}\.rgb$/.test(name) ||
    // The sound a hole reread cut out, and a word alignment's answer written beside its audio.
    /^holes_[A-Za-z0-9_-]+\.wav$/.test(name) ||
    new RegExp(`\\.wav\\.${UUID}\\.align\\.json$`).test(name);
}

/** Newest modification time across a directory and its regular descendants (no symlink traversal). */
export function latestTreeMtime(dir: string, depth = 0): number {
  let newest = 0;
  let info;
  try {
    info = lstatSync(dir);
    if (info.isSymbolicLink()) return 0;
    newest = info.mtimeMs;
    if (!info.isDirectory() || depth >= 4) return newest;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue;
      const child = join(dir, entry.name);
      if (entry.isDirectory()) {
        newest = Math.max(newest, latestTreeMtime(child, depth + 1));
      } else if (entry.isFile()) {
        const cinfo = lstatSync(child, { throwIfNoEntry: false });
        if (cinfo) newest = Math.max(newest, cinfo.mtimeMs);
      }
    }
  } catch { /* Another engine removed it, or it can't be read. */ }
  return newest;
}

/**
 * Remove crashed Scarlet scratch directories left in the OS temp folder (e.g. headless Chrome profiles,
 * web-video staging dirs, ffmpeg concat/filter dirs) that haven't been touched for at least a day.
 */
export function sweepOsTempLeftovers(log?: (line: string) => void, now = Date.now(), dir = tmpdir()): number {
  let removed = 0;
  let entries;
  try {
    if (!lstatSync(dir).isDirectory()) return 0;
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink() || !OS_TEMP_DIR.test(entry.name)) continue;
    const full = join(dir, entry.name);
    try {
      const info = lstatSync(full);
      if (!info.isDirectory() || info.isSymbolicLink()) continue;
      const touched = latestTreeMtime(full);
      if (touched === 0 || now - touched < DAY) continue;
      rmSync(full, { recursive: true, force: true });
      removed++;
    } catch { /* Another process holds or removed it. Leave it. */ }
  }
  if (removed && log) {
    log(`[storage] removed ${removed} leftover temporary ${removed === 1 ? "folder" : "folders"} from an earlier session`);
  }
  return removed;
}

/**
 * Working files are removed by the job that made them. An engine that is killed never gets to, so the next start
 * removes what it left: temporary audio, half-written downloads and encodes, abandoned proxy checkpoints, and an
 * imported copy whose import never finished. Only files untouched for a day go, so nothing a job is still writing,
 * here or in another engine on the same library, is taken from under it.
 */
export function sweepLeftovers(ctx: Ctx, now = Date.now()): number {
  let removed = 0;
  /** `copied`: an imported original, which keeps its source's modified time and so can look old the moment it lands. */
  const sweep = (dir: string, leftover: (name: string) => boolean, copied?: (name: string) => boolean) => {
    let names: string[];
    try {
      if (!lstatSync(dir).isDirectory()) return;
      names = readdirSync(dir);
    } catch {
      return;
    }
    for (const name of names) {
      if (!leftover(name)) continue;
      const file = join(dir, name);
      try {
        const info = lstatSync(file);
        // A copy's age is from when it landed: its change time is set when it is written or given times, and nothing
        // sets it back.
        const touched = copied?.(name) ? Math.max(info.mtimeMs, info.ctimeMs) : info.mtimeMs;
        if (!info.isFile() || now - touched < DAY) continue;
        rmSync(file, { force: true });
        removed++;
      } catch { /* Another engine removed it, or it can't be read. Leave it. */ }
    }
  };
  const sweepDirs = (dir: string, leftover: (name: string) => boolean, minAge = DAY) => {
    let names: string[];
    try {
      if (!lstatSync(dir).isDirectory()) return;
      names = readdirSync(dir);
    } catch {
      return;
    }
    for (const name of names) {
      if (!leftover(name)) continue;
      const entry = join(dir, name);
      try {
        const info = lstatSync(entry);
        if (!info.isDirectory() || info.isSymbolicLink()) continue;
        const touched = latestTreeMtime(entry);
        if (touched === 0 || now - touched < minAge) continue;
        rmSync(entry, { recursive: true, force: true });
        removed++;
      } catch { /* Another engine removed it, or it can't be read. Leave it. */ }
    }
  };
  sweep(ctx.paths.tmp, temporaryMedia);
  // Graphic, watch-edit, learn, and linked-asset working directories cut off by a crash.
  sweepDirs(ctx.paths.tmp, name => TEMPORARY_DIR.test(name));
  // Linked-computer export handoff staging directories untouched for a day.
  if (lstatSync(ctx.paths.tmp, { throwIfNoEntry: false })?.isDirectory()) {
    sweepDirs(join(ctx.paths.tmp, "linked-handoffs"), name => /^[A-Za-z0-9_-]{8,}$/.test(name));
  }
  // A model whose download was cut off starts again under a new name. The old part is hundreds of megabytes.
  sweep(join(ctx.paths.root, "models"), name => name.endsWith(".part"));
  const projects = join(ctx.paths.root, "projects");
  if (!lstatSync(projects, { throwIfNoEntry: false })?.isDirectory()) return removed;
  const known = ctx.db.prepare("SELECT 1 FROM media WHERE id = ?");
  const namedRecording = ctx.db.prepare("SELECT 1 FROM notes WHERE project_id = ? AND json_extract(json, '$.audioPath') = ?");
  const pendingCache = ctx.db.prepare("SELECT 1 FROM source_cache_requests r JOIN media m ON m.id = r.media_id WHERE m.project_id = ? LIMIT 1");
  for (const project of readdirSync(projects, { withFileTypes: true })) {
    if (!project.isDirectory()) continue;
    const id = project.name;
    sweep(ctx.paths.media(id), name => {
      if (/^\..+\.part$/.test(name)) return true;
      // An original is copied into the project before its row is written. A copy with no row was never imported.
      const media = /^(med_[A-Za-z0-9]+)\.[A-Za-z0-9]+$/.exec(name)?.[1];
      return !!media && !known.get(media);
    }, name => /^med_/.test(name));
    if (lstatSync(ctx.paths.media(id), { throwIfNoEntry: false })?.isDirectory()) {
      sweep(join(ctx.paths.media(id), "luts"), name => name.endsWith(".part"));
      sweep(join(ctx.paths.media(id), "looks"), name => name.endsWith(".part"));
    }
    // A voice note's recording is saved before its words are read and its note written. One no note names never became one.
    sweep(ctx.paths.notes(id), name => /^note_[A-Za-z0-9]+\.[A-Za-z0-9]+$/.test(name) && !namedRecording.get(id, name));
    const proxiesDir = ctx.paths.proxies(id);
    if (lstatSync(proxiesDir, { throwIfNoEntry: false })?.isDirectory()) {
      sweep(proxiesDir, name => name.endsWith(".part.mp4"));
      let hasPendingCache = false;
      try { hasPendingCache = !!pendingCache.get(id); } catch { hasPendingCache = false; }
      try {
        for (const cache of readdirSync(proxiesDir, { withFileTypes: true })) {
          if (cache.isSymbolicLink() || !cache.isDirectory()) continue;
          const sub = join(proxiesDir, cache.name);
          if (cache.name.startsWith("source-")) {
            sweep(sub, name => name.endsWith(".part.mp4"));
            try {
              const info = lstatSync(sub);
              if (readdirSync(sub).length === 0 && now - info.mtimeMs >= DAY) {
                rmSync(sub, { recursive: true, force: true });
                removed++;
              }
            } catch { /* Ignore. */ }
          } else if (cache.name.startsWith("parts-v1-")) {
            // Sweep half-written parts/manifests inside encoder subdirectories first.
            try {
              for (const enc of readdirSync(sub, { withFileTypes: true })) {
                if (enc.isDirectory() && !enc.isSymbolicLink()) {
                  sweep(join(sub, enc.name), name => name.endsWith(".part.mp4") || name.endsWith(".sound.m4a") || name.endsWith(".ffconcat"));
                }
              }
            } catch { /* Ignore. */ }
            // Abandoned checkpoint folders (no pending cache request for >1d, or paused >7d) hold 30s MP4 chunks.
            const maxAge = hasPendingCache ? 7 * DAY : DAY;
            const touched = latestTreeMtime(sub);
            if (touched > 0 && now - touched >= maxAge) {
              try {
                rmSync(sub, { recursive: true, force: true });
                removed++;
              } catch { /* Ignore. */ }
            }
          }
        }
      } catch { /* The project has no caches. */ }
    }
    // An export or a full preview cut off while its parts were joined: a whole video under a name nothing uses again.
    sweep(ctx.paths.renders(id), name => name.endsWith(".assembly.mp4"));
    // A section, a mix, or a loudness measurement (`.part.json`) cut off while it was written.
    sweep(ctx.paths.segments(id), name => /\.part\.(mp4|m4a|json)$/.test(name));
    sweep(ctx.paths.waveforms(id), name =>
      name.endsWith(".part") ||
      /^speakers-.*\.tmp$/.test(name) ||
      /^(?:loudness|sound-levels)-[0-9a-f]{32}\.json\.\d+\.tmp$/.test(name) ||
      /\.(?:screen-text|faces)\.json\.[0-9a-f-]{36}\.tmp$/.test(name));
  }
  if (removed) ctx.log(`[storage] removed ${removed} leftover working ${removed === 1 ? "file" : "files"} from an earlier session`);
  return removed;
}
