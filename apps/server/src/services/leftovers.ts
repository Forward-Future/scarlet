import { lstatSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { Ctx } from "../context.js";
import { INCOMING_SEND_STALE_MS } from "../devices/incomingSends.js";

const DAY = 24 * 60 * 60 * 1000;

// Names written by the speech route, cut review, recording analysis, and the two transcription providers.
function temporaryMedia(name: string) {
  return /^(?:recording|chunk|said)_[a-z0-9]{12}\.wav$/.test(name) ||
    /^wcpp_[a-z0-9]{12}\.(?:wav|json)$/.test(name) || /^speech_[a-z0-9]{12}\.[^./\\]*$/.test(name) ||
    /^(?:recording-)?[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.wav$/.test(name) ||
    /^review-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.(?:jpg|pcm)$/.test(name) ||
    // The frames a screen-text or face read was working through.
    /^(?:screen-text|faces)-[0-9a-f-]{36}\.rgb$/.test(name) ||
    // The sound a hole reread cut out, and a word alignment's answer written beside its audio.
    /^holes_[A-Za-z0-9_-]+\.wav$/.test(name) ||
    /\.wav\.[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.align\.json$/.test(name) ||
    // Temporary copies staged for linked assets, style media/SFX, backdrops, or Learn clips.
    /^(?:linked-asset|sfx|sgmedia|sg-backdrop|learn-clip)-[A-Za-z0-9_-]+/.test(name);
}

/**
 * Working files are removed by the job that made them. An engine that is killed never gets to, so the next start
 * removes what it left: temporary audio, half-written downloads and encodes, and an imported copy whose import never
 * finished. Only files untouched for a day go, so nothing a job is still writing, here or in another engine on the
 * same library, is taken from under it.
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
  const sweepDirs = (dir: string, leftover: (name: string) => boolean) => {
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
        if (!info.isDirectory() || info.isSymbolicLink() || now - info.mtimeMs < DAY) continue;
        rmSync(entry, { recursive: true, force: true });
        removed++;
      } catch { /* Another engine removed it, or it can't be read. Leave it. */ }
    }
  };
  sweep(ctx.paths.tmp, temporaryMedia);
  // A crash can interrupt a graphic draw, watch-edit clip, or preview remux before its private directory is removed.
  sweepDirs(ctx.paths.tmp, name => /^(?:graphic|preview-stream|watch-edit|folder-video)-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(name));
  // A model or downloaded tool whose download was cut off starts again under a new name.
  sweep(join(ctx.paths.root, "models"), name => name.endsWith(".part"));
  sweep(join(ctx.paths.root, "tools"), name => name.endsWith(".part"));
  // Staged resumable transfers from linked computers stay up to a week; untracked orphans go after a day.
  const deviceSendsDir = join(ctx.paths.root, "device-sends");
  if (lstatSync(deviceSendsDir, { throwIfNoEntry: false })?.isDirectory()) {
    let trackedSend: ((id: string) => unknown) | undefined;
    try {
      const stmt = ctx.db.prepare("SELECT 1 FROM linked_incoming_sends WHERE id = ?");
      trackedSend = (id: string) => stmt.get(id);
    } catch { /* Table not created yet (e.g. engine without linked devices initialized). */ }
    for (const name of readdirSync(deviceSendsDir)) {
      const match = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.part$/i.exec(name);
      if (!match) continue;
      const file = join(deviceSendsDir, name);
      try {
        const info = lstatSync(file);
        if (!info.isFile()) continue;
        const tracked = !!trackedSend?.(match[1]!);
        const maxAge = tracked ? INCOMING_SEND_STALE_MS : DAY;
        if (now - info.mtimeMs < maxAge) continue;
        rmSync(file, { force: true });
        if (tracked) {
          try { ctx.db.prepare("DELETE FROM linked_incoming_sends WHERE id = ?").run(match[1]!); } catch { /* Non-fatal. */ }
        }
        removed++;
      } catch { /* Another engine removed it, or it can't be read. Leave it. */ }
    }
  }
  const projects = join(ctx.paths.root, "projects");
  if (!lstatSync(projects, { throwIfNoEntry: false })?.isDirectory()) return removed;
  const pendingPurge = ctx.db.prepare("SELECT 1 FROM storage_purges WHERE project_id = ?");
  const known = ctx.db.prepare("SELECT 1 FROM media WHERE id = ?");
  const namedMedia = ctx.db.prepare("SELECT 1 FROM media WHERE project_id = ? AND json_extract(json, '$.path') = ?");
  const linked = ctx.db.prepare("SELECT 1 FROM media WHERE json_extract(json, '$.storage') = 'linked' AND json_extract(json, '$.path') = ?");
  const namedRecording = ctx.db.prepare("SELECT 1 FROM notes WHERE project_id = ? AND json_extract(json, '$.audioPath') = ?");
  for (const project of readdirSync(projects, { withFileTypes: true })) {
    if (!project.isDirectory()) continue;
    const id = project.name;
    // An older engine may already have deleted the rows for a source still needed by a move or a link.
    // Leave the whole folder to finishPurges, which checks those dependencies before removing anything.
    if (pendingPurge.get(id)) continue;
    sweep(ctx.paths.media(id), name => {
      const drive = /^\.drive-([a-f0-9-]{36})\.part$/i.exec(name);
      if (drive && ctx.db.prepare("SELECT 1 FROM connector_imports WHERE project_id = ? AND id = ?").get(id, drive[1])) return false;
      const url = /^\.url-([a-f0-9-]{36})\.part$/i.exec(name);
      if (url && ctx.db.prepare("SELECT 1 FROM url_imports WHERE project_id = ? AND id = ?").get(id, url[1])) return false;
      if (/^\..+\.part$/.test(name)) return true;
      // An original is copied into the project before its row is written. A copy with no row was never imported.
      const media = /^(med_[A-Za-z0-9]+)\.[A-Za-z0-9]+$/.exec(name)?.[1];
      // Locate gives a managed copy a fresh filename while preserving the original media ID. Older versions
      // could also link another project directly to this file. Neither is an abandoned import.
      if (!media || known.get(media) || namedMedia.get(id, name)) return false;
      try { return !linked.get(realpathSync.native(join(ctx.paths.media(id), name))); }
      catch { return false; }
    }, name => /^med_/.test(name));
    // Older versions saved recordings before writing their notes. Keep every recording a saved note still names.
    sweep(ctx.paths.notes(id), name => /^note_[A-Za-z0-9]+\.[A-Za-z0-9]+$/.test(name) && !namedRecording.get(id, name));
    sweep(ctx.paths.proxies(id), name => name.endsWith(".part.mp4") || name.endsWith(".part.mov") || /^color-[a-f0-9]{64}\.json\.[a-f0-9-]{36}\.part$/.test(name));
    sweepDirs(ctx.paths.proxies(id), name => name.startsWith(".clearing-"));
    // A full source cache keeps its parts in a folder of its own.
    try {
      for (const cache of readdirSync(ctx.paths.proxies(id), { withFileTypes: true })) {
        if (!cache.isDirectory()) continue;
        if (cache.name.startsWith("source-")) sweep(join(ctx.paths.proxies(id), cache.name), name => name.endsWith(".part.mp4"));
        else if (cache.name.startsWith("parts-v1-")) sweep(join(ctx.paths.proxies(id), cache.name), name => /\.(?:part\.mp4|sound\.m4a|ffconcat)$/.test(name));
      }
    } catch { /* The project has no caches. */ }
    // An export or a full preview cut off while its parts were joined: a whole video under a name nothing uses again.
    sweep(ctx.paths.renders(id), name => name.endsWith(".assembly.mp4"));
    sweepDirs(ctx.paths.renders(id), name => name.startsWith(".clearing-"));
    // A section, a mix, or a loudness measurement (`.part.json`) cut off while it was written.
    sweep(ctx.paths.segments(id), name => /\.part\.(mp4|m4a|json)$/.test(name));
    sweepDirs(ctx.paths.segments(id), name => name.startsWith(".clearing-"));
    sweep(ctx.paths.waveforms(id), name =>
      name.endsWith(".part")
      || /^(?:speakers|loudness|sound-levels)-.*\.tmp$/.test(name)
      || /\.(?:screen-text|faces|picture-cuts|screen-motion)\.json\.[0-9a-f-]{36}\.tmp$/.test(name));
  }
  if (removed) ctx.log(`[storage] removed ${removed} leftover working ${removed === 1 ? "file" : "files"} from an earlier session`);
  return removed;
}
